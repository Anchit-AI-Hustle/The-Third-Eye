import type { NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { mintToken } from "@/lib/gatewayAuth";
import { originFromRequest } from "@/lib/googleToken";
import { llmStatus } from "@/lib/llmCascade";
import { NO_PROVIDER, runThroughChat, workOrder } from "@/lib/taskAutopilot";
import { claimTask, dueForRun, OPEN_STATUSES, recordRun, TASK_COLUMNS, type TaskRow } from "@/lib/taskAutopilotServer";
import { cronAuthorized } from "@/lib/cron";

export const runtime = "nodejs";
export const maxDuration = 60;

// Works the task tracker with no tab open: every five minutes (GitHub Actions,
// scheduled-jobs.yml) it takes the most urgent open tasks across all users and
// runs each through /api/chat as its owner, with a single-use chat token.
// A run cut off by the time limit is picked up again once it goes stale.
// While no AI provider is free it works nothing and says so ("waiting"), so
// the scheduled loop stops instead of spending tasks on an outage.

// One task per fire. The 02:45 run took 52.2s of its 50s budget on two tasks and the
// second one died on the timeout, so three in a batch is a promise the budget cannot
// keep. One task done properly beats three attempted, and the next fire is 24h away.
const PER_RUN = 1;
// How long one task may take. It was 50s by accident, and a real task spent all
// of it planning and verified nothing (2026-12-30: 43440ms, checklist 0/3). The
// route's own ceiling is 285s and this cron entry runs alone, so 150s is the
// room a task actually needs to get somewhere.
const RUN_MS = 150_000;
const MIN_RUN_MS = 15_000;
// Told to /api/chat so it stops starting rounds in time to finish the one it is
// in and report it. Without this the route planned for its own 285s and the run
// was cut mid-round at 50s, losing every step it had already verified.
const WRAP_UP_MS = 14_000;

export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const sb = getDb();
  const origin = (process.env.NEXTAUTH_URL || originFromRequest(req)).replace(/\/$/, "");
  if (!sb || !origin) return Response.json({ error: "Autopilot needs the database and a public origin." }, { status: 501 });

  const started = Date.now();
  // Every fire leaves one row here, including the fires that do nothing: without
  // it a run that took no task is indistinguishable from a fire that never
  // happened, and the monitor cannot tell an idle day from a cut-off one.
  const record = (ok: boolean, detail: string) =>
    sb.from("cron_runs").insert({ job: "autopilot", ok, ms: Date.now() - started, detail: detail.slice(0, 500) });

  const waiting = `${NO_PROVIDER} right now; tasks wait for the next run.`;
  if ((await llmStatus()).status === "down") {
    await record(false, "no provider free; took no task");
    return Response.json({ worked: [], waiting });
  }

  const { data } = await sb.from("tasks").select(`user_id, ${TASK_COLUMNS}`).in("status", OPEN_STATUSES).limit(2000);
  const picked = workOrder(((data ?? []) as TaskRow[]).filter((t) => dueForRun(t))).slice(0, PER_RUN);

  // One task at a time: parallel runs trip free tiers' per-minute limits all at
  // once. Each run gets what is left of the time budget, and the batch stops at
  // the first task that has to wait for a provider.
  const deadline = Date.now() + RUN_MS;
  const results: { id: string; status: string }[] = [];
  let recorded = false;
  for (const task of picked) {
    if (deadline - Date.now() < MIN_RUN_MS) break;
    const email = String(task.user_id);
    const claimed = await claimTask(sb, email, task);
    if (!claimed) { results.push({ id: task.id, status: "skipped" }); continue; }
    const { token, hash } = mintToken();
    const { error: tokenError } = await sb.from("gateway_tokens").insert({ user_id: email, name: "autopilot (single run)", token_hash: hash, scopes: ["chat"] });
    if (tokenError) {
      results.push({ id: task.id, status: "error" });
      console.error(`autopilot: no token for "${task.title}": ${tokenError.message}`);
      continue;
    }
    try {
      const { run, effects } = await runThroughChat(claimed, undefined, {
        url: `${origin}/api/chat`,
        headers: { Authorization: `Bearer ${token}` },
        timezone: process.env.WHATSAPP_TIMEZONE || "Asia/Kolkata",
        signal: AbortSignal.timeout(deadline - Date.now()),
        budgetMs: Math.max(MIN_RUN_MS, deadline - Date.now() - WRAP_UP_MS),
      });
      const rec = await recordRun(sb, email, task, run, effects);
      results.push({ id: task.id, status: rec.report.startsWith(NO_PROVIDER) ? "waiting" : rec.status });
      // A run whose tool path died would die the same way for every task after it:
      // stop the batch instead of spending the rest of the list on an outage.
      if (rec.toolsDown) { recorded = true; break; }
    } catch (e) {
      // One task failing must not take the batch with it: the rest still run, and
      // the failure is reported in the response instead of ending the loop.
      console.error(`autopilot: run for "${task.title}" failed: ${(e as Error).message}`);
      results.push({ id: task.id, status: "error" });
    } finally {
      await sb.from("gateway_tokens").update({ revoked_at: new Date().toISOString() }).eq("token_hash", hash);
    }
    if (results.at(-1)!.status === "waiting") break;
  }
  // A run that could not work its task writes its own row above; anything else
  // gets the fire's summary, so one row per fire, always.
  if (!recorded) {
    const failed = results.some((r) => r.status === "error" || r.status === "waiting");
    await record(!failed, results.length ? JSON.stringify(results) : "nothing due; took no task");
  }
  return Response.json({ worked: results, ...(results.some((r) => r.status === "waiting") ? { waiting } : {}) });
}
