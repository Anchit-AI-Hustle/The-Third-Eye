import { sendNotification, setVapidDetails } from "web-push";
import { getDb } from "@/lib/db";
import { resolveVapidKeys } from "@/lib/pushKeys";

// The VAPID pair is the same for every send, so it is resolved once per instance
// and remembered. It comes from the environment when set, otherwise from the
// database (see lib/pushKeys.ts).
let vapid: { publicKey: string; privateKey: string } | null = null;

async function ensureConfigured(): Promise<{ ok: boolean; reason: string | null }> {
  if (vapid) return { ok: true, reason: null };
  const { keys, reason } = await resolveVapidKeys();
  if (!keys) return { ok: false, reason: reason ?? "push has no VAPID key" };
  setVapidDetails(process.env.VAPID_SUBJECT || "mailto:admin@jarvis.app", keys.publicKey, keys.privateKey);
  vapid = { publicKey: keys.publicKey, privateKey: keys.privateKey };
  return { ok: true, reason: null };
}

// A push that reaches nobody says why. The reminders table used to record only
// that nothing was delivered, which is indistinguishable from not trying.
export type PushResult = { ok: boolean; reason: string | null };

export async function sendPush(userId: string, title: string, body: string, url = "/assistant"): Promise<boolean> {
  return (await sendPushDetailed(userId, title, body, url)).ok;
}

export async function sendPushDetailed(userId: string, title: string, body: string, url = "/assistant"): Promise<PushResult> {
  const ready = await ensureConfigured();
  if (!ready.ok) return { ok: false, reason: `push is not configured: ${ready.reason}` };
  const sb = getDb();
  if (!sb) return { ok: false, reason: "push needs the database and it is not configured" };
  const { data } = await sb.from("push_subscriptions").select("*").eq("user_id", userId);
  if (!data?.length) return { ok: false, reason: "this account has no push subscription" };

  const payload = JSON.stringify({ title, body, url });
  let anySent = false;
  await Promise.all(
    data.map(async (s) => {
      try {
        await sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          payload,
        );
        anySent = true;
      } catch (err: any) {
        // Prune dead subscriptions. 403 is a subscription made with a different
        // VAPID key (the pair was replaced), which can never work again - the
        // device re-subscribes with the current key on its next load.
        if (err?.statusCode === 403 || err?.statusCode === 404 || err?.statusCode === 410) {
          await sb.from("push_subscriptions").delete().eq("id", s.id);
        }
      }
    }),
  );
  if (anySent) return { ok: true, reason: null };
  // Nothing was accepted, so none of these can deliver. Dropping them is what
  // lets the device build a fresh subscription on its next load instead of
  // re-registering one the push service will refuse forever.
  await sb.from("push_subscriptions").delete().eq("user_id", userId).catch(() => null);
  return { ok: false, reason: "every push subscription refused the notification (they were dropped so the device can re-subscribe)" };
}
