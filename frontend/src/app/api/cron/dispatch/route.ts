import type { NextRequest } from "next/server";
import { getDb, type Db } from "@/lib/db";
import { sendGmailDetailed } from "@/lib/google";
import { sendPush } from "@/lib/push";
import { leadRecommendation } from "@/lib/digest";
import { dispatchDaily } from "@/lib/music/daily";
import { probeProviders } from "@/lib/llmCascade";
import { syncStaleChats } from "@/lib/chatTasks";
import { notifyWhatsApp } from "@/lib/whatsapp";
import { notifyNewFeaturePRs } from "@/lib/featureRequests";
import { escapeHtml, logNotification, mailboxFor, runReminders, type MailboxCache } from "@/lib/reminders";
import { cronAuthorized } from "@/lib/cron";

export const runtime = "nodejs";
export const maxDuration = 60;

// Fired by Vercel Cron. Sends due reminders + a once-daily task digest, over
// email (Gmail, on the user's behalf) and web push, then starts each user's
// daily song (lib/music/daily.ts). No-ops cleanly when the
// service-role key / Google client / encryption key are unconfigured.
export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) return new Response("Unauthorized", { status: 401 });
  const sb = getDb();
  if (!sb) return json({ error: "Database not configured" }, 501);

  const job = new URL(req.url).searchParams.get("job") ?? "all";
  const out: Record<string, unknown> = {};
  // One job failing must not stop the ones after it. The provider probe runs
  // last, so before this a throw in the song dispatch meant the health table
  // silently stopped being refreshed - a scheduled step that did not happen and
  // left nothing behind saying so.
  const run = async (name: string, fn: () => Promise<unknown>) => {
    const started = Date.now();
    try {
      out[name] = await fn();
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      out[name] = { error: reason };
      console.error(`cron dispatch: ${name} failed: ${reason}`);
    }
    // The invocation has a fixed budget, so how long each job took is part of
    // what happened: without it, "the probe did not run" has no explanation.
    const ms = Date.now() - started;
    out[`${name}Ms`] = ms;
    // A row per job, so "it ran and there was nothing to change" is provable
    // rather than inferred from a table that only moves when something changes.
    const detail = out[name];
    const ok = !(detail && typeof detail === "object" && "error" in (detail as Record<string, unknown>));
    const text = (() => {
      try { return (JSON.stringify(detail) ?? String(detail)).slice(0, 500); } catch { return String(detail).slice(0, 500); }
    })();
    const { error } = await sb.from("cron_runs").insert({ job: name, ok, ms, detail: text });
    if (error) {
      // A recorder that fails quietly is no better than no recorder. The failure
      // goes where the other cron failures go, so it can be read back.
      console.error(`cron dispatch: could not record ${name}: ${error.message}`);
      await sb.from("notification_log").insert({
        user_id: "system",
        kind: "cron_run",
        ref_id: name,
        channel: "internal",
        status: "failed",
        detail: `cron_runs insert failed: ${error.message}`.slice(0, 500),
      });
    }
  };
  // Cheap and load-bearing first. The provider probe and the digests used to sit
  // behind the song dispatch, which makes up to eight model calls per user - it
  // could spend the whole budget and leave the health table stale with nothing
  // recording why.
  if (job === "all" || job === "reminders") await run("reminders", () => runReminders(sb));
  if (job === "all" || job === "providers") await run("providers", () => probeProviders());
  if (job === "all" || job === "digest") await run("digest", () => runDigest(sb));
  if (job === "all" || job === "features") await run("featurePRs", () => notifyNewFeaturePRs().catch(() => 0));
  if (job === "all" || job === "music") await run("music", () => dispatchDaily(sb));
  // Its own cron entry: up to 8 model calls would crowd the 60s budget of "all".
  if (job === "chat_tasks") out.chatTasks = await syncStaleChats(sb);
  return json(out);
}

async function runDigest(sb: Db) {
  const today = new Date().toISOString().slice(0, 10);
  // One digest per user per day: only users with a stored token, skip if already sent today.
  const { data: users } = await sb.from("google_tokens").select("user_id").limit(500);
  if (!users?.length) return { sent: 0 };

  const cache: MailboxCache = new Map();
  let sent = 0;

  for (const u of users) {
    const email = u.user_id;
    // Skip only when the digest actually reached them today. A row that says
    // "failed" is not delivery: the next fire tries again, which is also what
    // makes a reconnect take effect the same day instead of the next one.
    const { data: already } = await sb
      .from("notification_log")
      .select("id")
      .eq("user_id", email)
      .eq("kind", "daily_digest")
      .eq("ref_id", today)
      .eq("status", "sent")
      .maybeSingle();
    if (already) continue;

    const { data: tasks } = await sb
      .from("tasks")
      .select("title, status, priority, due_date")
      .eq("user_id", email)
      .not("status", "in", "(done,cancelled)")
      .limit(50);
    const { data: goals } = await sb.from("goals").select("title, current, target, unit").eq("user_id", email).limit(20);

    const html = digestHtml(tasks ?? [], goals ?? [], today);
    const { token, to, reason } = await mailboxFor(sb, cache, email);
    const delivery = token && to ? await sendGmailDetailed(token, to, `🗓️ Your JARVIS daily briefing - ${today}`, html) : { ok: false, reason: null };
    const ok = delivery.ok;
    // The push is what actually reaches them, so lead with the recommendation
    // rather than a count they'd have to open the app to act on.
    const lead = leadRecommendation(tasks ?? [], goals ?? [], today);
    await sendPush(
      email,
      "Daily briefing ready",
      lead ? lead.text : `${(tasks ?? []).length} open tasks today`,
      "/dashboard",
    );
    const top = (tasks ?? []).slice(0, 5).map((t) => `• ${t.title}${t.due_date ? ` (due ${t.due_date})` : ""}`).join("\n");
    const whatsapped = await notifyWhatsApp(email, `🗓️ Daily briefing - ${today}\n${lead ? `${lead.text}\n` : ""}${top || "No open tasks - clear runway."}`);
    await logNotification(sb, email, "daily_digest", today, "email", ok ? "sent" : "failed", ok ? null : (delivery.reason ?? reason ?? "no Google token to send with"));
    if (whatsapped) await logNotification(sb, email, "daily_digest", today, "whatsapp", "sent");
    if (ok || whatsapped) sent++;
  }
  return { users: users.length, sent };
}

function digestHtml(tasks: any[], goals: any[], date: string): string {
  const overdue = tasks.filter((t) => t.due_date && t.due_date < date);
  const lead = leadRecommendation(tasks, goals, date);
  const taskRows = tasks.length
    ? tasks.map((t) => `<li><b>[${t.priority}]</b> ${escapeHtml(t.title)}${t.due_date ? ` · due ${t.due_date}` : ""} · ${t.status}</li>`).join("")
    : "<li>No open tasks - clear runway.</li>";
  const goalRows = goals.length
    ? `<h3>Goals</h3><ul>${goals.map((g) => `<li>${escapeHtml(g.title)}: ${g.current}/${g.target} ${g.unit ?? ""}</li>`).join("")}</ul>`
    : "";
  const leadBlock = lead
    ? `<p style="margin:16px 0;padding:14px 16px;background:#f3f6fa;border-left:3px solid #4FC3F7;border-radius:4px;font-size:15px">${lead.html}</p>`
    : "";
  return `<div style="font-family:system-ui,sans-serif;max-width:560px">
    <h2>Good morning. Here's your day.</h2>
    <p style="color:#666">${overdue.length ? `<b>${overdue.length} overdue</b> · ` : ""}${tasks.length} open task(s)</p>
    ${leadBlock}
    <h3>Tasks</h3><ul>${taskRows}</ul>${goalRows}
    <p style="color:#888;font-size:12px">- JARVIS · reply in the app to act on any of these</p>
  </div>`;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
