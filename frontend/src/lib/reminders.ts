import type { Db } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { refreshAccessTokenDetailed, gmailAddressFor, sendGmailDetailed } from "@/lib/google";
import { isEmailIdentity } from "@/lib/serverIdentity";
import { sendPushDetailed } from "@/lib/push";
import { notifyWhatsApp } from "@/lib/whatsapp";
import { backoffMinutes, deliveryGaveUp } from "@/lib/reminderNotice";

// Re-exported so callers and tests have one place to look for the reminder rules.
export { backoffMinutes, deliveryGaveUp, MAX_DELIVERY_ATTEMPTS, undeliveredNotice } from "@/lib/reminderNotice";

// Cache one access token, one delivery address and, when there is no token, the
// reason there is none - so a failed send can say why instead of just "failed".
type Mailbox = { token: string | null; to: string | null; reason: string | null };
export type MailboxCache = Map<string, Mailbox>;

// A claim is a short lease, not a retry window: it only stops the cron and an
// open tab from both sending the same reminder. The retry time on a failure is
// set from the backoff below, which is where the row says what went wrong.
const CLAIM_MS = 60_000;

export async function mailboxFor(sb: Db, cache: MailboxCache, userId: string): Promise<Mailbox> {
  const hit = cache.get(userId);
  if (hit) return hit;
  const { data } = await sb
    .from("google_tokens")
    .select("refresh_token_enc, email")
    .eq("user_id", userId)
    .maybeSingle();
  const row = data as { refresh_token_enc?: string | null; email?: string | null } | null;
  if (!row) {
    const box: Mailbox = { token: null, to: null, reason: "no Google account is connected for this user" };
    cache.set(userId, box);
    return box;
  }
  let reason: string | null = null;
  let refresh: string | null = null;
  if (row.refresh_token_enc) {
    refresh = decrypt(row.refresh_token_enc);
    // A decrypt that yields nothing means the stored token was written under a
    // key this deployment no longer has (TOKEN_ENCRYPTION_KEY was rotated or
    // replaced). Nothing here can recover it; the account has to reconnect.
    if (!refresh) reason = "the stored Google token could not be decrypted with this deployment's key - this account has to reconnect Google";
  } else {
    reason = "the stored Google connection has no refresh token - this account has to reconnect Google";
  }
  let token: string | null = null;
  if (refresh) {
    const r = await refreshAccessTokenDetailed(refresh);
    token = r.token;
    reason = r.reason;
  }
  // The address recorded when they connected is the reliable one. Asking Gmail
  // is the fallback for grants stored before that column existed, and it only
  // works on a scope that can read the mailbox — getProfile refuses a send-only
  // grant, which is why the stored value comes first.
  const to = isEmailIdentity(userId)
    ? userId
    : (row.email as string | undefined) || (token ? await gmailAddressFor(token) : null);
  if (!to && !reason) reason = "the Google connection has no mailbox address to send to";
  const box: Mailbox = { token, to, reason };
  cache.set(userId, box);
  return box;
}

/** Sends every due reminder (or only one user's), advancing each that reached the user. */
export async function runReminders(sb: Db, userId?: string) {
  const now = new Date().toISOString();
  let q = sb.from("reminders").select("*").eq("status", "pending").lte("fire_at", now);
  if (userId) q = q.eq("user_id", userId);
  const { data: due } = await q.limit(200);
  if (!due?.length) return { fired: 0 };

  const cache: MailboxCache = new Map();
  let fired = 0;

  for (const r of due) {
    // Claim the row first: the cron and an open tab can both find it due, and
    // only the run whose update still matched this fire_at sends it. Pushing
    // fire_at out (rather than a "sending" status) means a run that dies here
    // leaves it to be retried, not stuck.
    const { data: claimed } = await sb.from("reminders").update({ fire_at: new Date(Date.now() + CLAIM_MS).toISOString() })
      .eq("id", r.id).eq("status", "pending").eq("fire_at", r.fire_at).select("id");
    if (!claimed?.length) continue;

    // A throw anywhere in here used to leave the row claimed with no record of
    // the attempt - a lost delivery with nothing to show for it. Whatever goes
    // wrong, the row keeps the attempt and the reason.
    try {
      const subject = `⏰ Reminder: ${r.title}`;
      const html = `<div style="font-family:system-ui,sans-serif"><h2>${escapeHtml(r.title)}</h2>${r.body ? `<p>${escapeHtml(r.body)}</p>` : ""}<p style="color:#888;font-size:12px">- JARVIS</p></div>`;

      const { token, to, reason } = await mailboxFor(sb, cache, r.user_id);
      const sent = token && to ? await sendGmailDetailed(token, to, subject, html) : { ok: false, reason: null };
      const emailed = sent.ok;
      const push = await sendPushDetailed(r.user_id, r.title, r.body ?? "Reminder", "/assistant");
      const pushed = push.ok;
      const whatsapped = await notifyWhatsApp(r.user_id, `⏰ Reminder: ${r.title}${r.body ? `\n${r.body}` : ""}`);

      const emailFailure = sent.reason ?? reason ?? "no Google token to send with";
      // Both dead channels, in one line, so the row explains the reminder rather
      // than only the email half of it.
      const failure = pushed ? emailFailure : `${emailFailure}; push: ${push.reason}`;
      if (token && to) {
        await logNotification(sb, r.user_id, "reminder", r.id, "email", emailed ? "sent" : "failed", emailed ? null : emailFailure);
      } else {
        await logNotification(sb, r.user_id, "reminder", r.id, "email", "failed", emailFailure);
      }
      if (pushed) await logNotification(sb, r.user_id, "reminder", r.id, "push", "sent");
      else await logNotification(sb, r.user_id, "reminder", r.id, "push", "failed", push.reason);
      if (whatsapped) await logNotification(sb, r.user_id, "reminder", r.id, "whatsapp", "sent");

      // Nothing reached them. The reminder stays pending - it must still fire once
      // a channel works again - but the row now carries the attempt count and the
      // reason, and the next try backs off instead of re-arming in ten minutes.
      if (!(emailed || pushed || whatsapped)) {
        const attempts = (Number(r.attempts) || 0) + 1;
        // Past the cap it stops retrying. The status is what keeps the sweep
        // away; last_error stays so the card can still say why, and a person
        // who fixes the cause retries it from there.
        const gaveUp = deliveryGaveUp(attempts);
        await sb.from("reminders").update({
          attempts,
          last_error: failure,
          ...(gaveUp ? { status: "undelivered" } : { fire_at: new Date(Date.now() + backoffMinutes(attempts) * 60_000).toISOString() }),
        }).eq("id", r.id);
        if (gaveUp) {
          // Said once, where a person can find it, rather than only in a counter.
          await logNotification(sb, r.user_id, "reminder", r.id, "email", "failed", `gave up after ${attempts} attempts: ${failure}`);
        }
        continue;
      }
      const next = nextOccurrence(r.fire_at, r.recurrence, now);
      if (next) {
        await sb.from("reminders").update({ fire_at: next, attempts: 0, last_error: null }).eq("id", r.id);
      } else {
        await sb.from("reminders").update({ status: "sent", sent_at: now, attempts: 0, last_error: null }).eq("id", r.id);
      }
      fired++;
    } catch (e) {
      const attempts = (Number(r.attempts) || 0) + 1;
      await sb.from("reminders").update({
        attempts,
        last_error: e instanceof Error ? e.message : String(e),
        ...(deliveryGaveUp(attempts) ? { status: "undelivered" } : { fire_at: new Date(Date.now() + backoffMinutes(attempts) * 60_000).toISOString() }),
      }).eq("id", r.id);
    }
  }
  return { due: due.length, fired };
}

export async function logNotification(sb: Db, userId: string, kind: string, refId: string, channel: string, status: string, detail: string | null = null) {
  await sb.from("notification_log").insert({ user_id: userId, kind, ref_id: refId, channel, status, detail }).select().maybeSingle();
}

export function nextOccurrence(fireAt: string, recurrence: string | null, nowIso: string): string | null {
  if (!recurrence || recurrence === "none") return null;
  const step = (d: Date) => {
    if (recurrence === "daily") d.setUTCDate(d.getUTCDate() + 1);
    else if (recurrence === "weekly") d.setUTCDate(d.getUTCDate() + 7);
    else if (recurrence === "monthly") d.setUTCMonth(d.getUTCMonth() + 1);
    else return false;
    return true;
  };
  const now = new Date(nowIso).getTime();
  const d = new Date(fireAt);
  // Skip past any missed intervals (cron downtime) so we don't re-fire on catch-up.
  for (let i = 0; i < 1000; i++) {
    if (!step(d)) return null;
    if (d.getTime() > now) return d.toISOString();
  }
  return d.toISOString();
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
