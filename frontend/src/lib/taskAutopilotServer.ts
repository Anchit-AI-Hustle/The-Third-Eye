import type { Db } from "@/lib/db";
import { logActivity } from "@/lib/activity";
import { askInChat } from "@/lib/askInChat";
import { applySideEffects } from "@/lib/whatsapp";
import { judgeRun, NO_PROVIDER, STALE_MS, type AutopilotRun, type AutopilotStatus, type AutopilotTask } from "@/lib/taskAutopilot";
import { NO_ACTION_REPLY } from "@/lib/actionClaims";
import { dropSentencesContaining, stripUnsupportedClaims, toolSucceeded, unsupportedClaims } from "@/lib/claimEvidence";

// Claiming a task and recording a run's outcome, shared by the browser path
// (/api/tasks/autopilot) and the scheduled server run (/api/cron/autopilot).

const SOURCE = "Autopilot";
type Effect = { type: string; data?: Record<string, unknown> };
export type TaskRow = Record<string, any>;

export const TASK_COLUMNS = "id, title, description, due_date, priority, status, all_updates, autopilot_status, autopilot_at, autopilot_report, source_type";

/** Takes a task for one run. Conditional on the status read, so two runners never both win. */
export async function claimTask(sb: Db, email: string, task: TaskRow): Promise<AutopilotTask | null> {
  const running = task.autopilot_status === "running" && Date.now() - new Date(task.autopilot_at ?? 0).getTime() < STALE_MS;
  if (running || task.status === "done" || task.status === "cancelled") return null;
  const q = sb.from("tasks").update({ autopilot_status: "running", autopilot_at: new Date().toISOString() }).eq("user_id", email).eq("id", task.id);
  const { data } = await (task.autopilot_status == null ? q.is("autopilot_status", null) : q.eq("autopilot_status", task.autopilot_status)).select("id");
  if (!Array.isArray(data) || !data.length) return null;
  return { id: task.id, title: task.title, description: task.description, due_date: task.due_date, priority: task.priority, retry: task.autopilot_status === "running" };
}

export async function recordRun(sb: Db, email: string, task: TaskRow, run: AutopilotRun, effects: Effect[], agentName?: string): Promise<{ status: AutopilotStatus; report: string; followUpFailures: string[]; toolsDown?: boolean }> {
  const now = new Date().toISOString();
  // An external action is only reported when a tool result from this run did it.
  // The status the run judged itself is not evidence, and neither is a checklist.
  const toolResults = run.toolResults ?? [];
  // A tool that did run in this turn makes the chat's "nothing was created or
  // changed" fallback line stale, and leaving it in produced a report that denied
  // and claimed the same action. With no successful tool result the line stands.
  const rawText = String(run.text ?? "");
  const text = toolResults.some(toolSucceeded) ? dropSentencesContaining(rawText, NO_ACTION_REPLY) : rawText;
  const { text: backedText, dropped } = stripUnsupportedClaims(text, toolResults);
  const steps = (Array.isArray(run.checklist) ? run.checklist : []).map((step) =>
    step.status === "done" && unsupportedClaims(`${step.title} ${step.evidence ?? ""}`, toolResults).length
      ? { ...step, status: "pending" as const, note: "no tool result backs this step" }
      : step,
  );
  const judged = judgeRun({
    text: backedText,
    checklist: steps,
    confirms: Array.isArray(run.confirms) ? run.confirms : [],
    // Passed through so a step that says it stored something can be checked
    // against what the tools actually returned in this run.
    toolResults,
    stopReason: run.stopReason,
    error: run.error,
  });
  const { status } = judged;
  const report = dropped.length
    ? `${judged.report}\n\nNot reported as done: ${dropped.length} claim${dropped.length === 1 ? "" : "s"} had no tool result behind ${dropped.length === 1 ? "it" : "them"}, so ${dropped.length === 1 ? "it is" : "they are"} not repeated here.`
    : judged.report;
  // A run whose tool path died did no work. Annotating the task for that turns his
  // list into a log of our outages: the status changed, a line appeared, and he is
  // left with a task that looks half-done and a failure he did not cause. Leave the
  // task exactly as it was found and put the failure in the run's own record.
  // The canned refusal means no tool path existed, whatever the run's own checklist
  // claims: on 2026-12-27 a run whose text was that refusal still emitted a checklist
  // saying an SMS was sent and a call placed, and the task was marked done on it -
  // a false "done" telling him a card was blocked. The text decides, not the steps.
  const refused = String(run.text ?? "").includes(NO_ACTION_REPLY.slice(0, 60));
  // A tool that ran in this turn means the refusal line was the fallback talking,
  // not the run: the run did something, so it is not a tools-down run.
  const toolsDown = refused && effects.length === 0 && !toolResults.some(toolSucceeded);
  if (toolsDown) {
    await sb.from("tasks").update({ autopilot_status: task.autopilot_status ?? null, autopilot_at: task.autopilot_at ?? null }).eq("user_id", email).eq("id", task.id);
    await sb.from("cron_runs").insert({
      job: "autopilot",
      ok: false,
      ms: 0,
      detail: `tool path down; left "${task.title}" untouched`.slice(0, 500),
    });
    // toolsDown tells the caller to stop the batch: the next task would fail the same way.
    return { status: "failed", report: NO_ACTION_REPLY, followUpFailures: [], toolsDown: true };
  }

  // Follow-ups it creates are tagged so the autopilot does not work them in turn.
  const followUps = await applySideEffects(email, effects.filter((e) => !(e.type === "task_update" && e.data?.id === task.id) && !(e.type === "task_delete" && e.data?.id === task.id)), SOURCE);
  for (const f of effects.filter((e) => e.type === "file" && typeof e.data?.content === "string")) {
    const { error } = await sb.from("knowledge_docs").insert({
      id: crypto.randomUUID(), user_id: email, title: String(f.data!.filename ?? task.title), content: String(f.data!.content),
      file_type: String(f.data!.mime ?? "text/plain"), file_size_bytes: String(f.data!.content).length, chunk_count: 1,
      processing_status: "ready", created_at: now,
    });
    if (error) console.error(`autopilot: file for "${task.title}" was not saved: ${error.message}`);
  }
  const agent = agentName?.trim() ? agentName.trim().slice(0, 40) : "JARVIS";
  const label = status === "done" ? `Done by ${agent}` : status === "needs_you" ? `${agent} worked on it; needs you`
    : report.startsWith(NO_PROVIDER) ? `${agent} is waiting for a free AI provider` : `${agent} couldn't work on it`;
  const line = `[${now.slice(0, 16).replace("T", " ")} · ${SOURCE}] ${label}: ${report.split("\n")[0].slice(0, 200)}`;
  const patch: Record<string, unknown> = {
    autopilot_status: status, autopilot_report: report, autopilot_at: now, updated_at: now,
    all_updates: task.all_updates ? `${task.all_updates}\n${line}` : line,
  };
  if (status === "done") { patch.status = "done"; patch.completed_at = now.slice(0, 10); }
  else if (status === "needs_you" && task.status === "todo") patch.status = "in_progress";
  // The run's own outcome has to be stored, or the task keeps its claim until it
  // goes stale and the work is done again. A refused update is an error here, not
  // a silent success: the caller reports it instead of claiming the run landed.
  const { error: recordError } = await sb.from("tasks").update(patch).eq("user_id", email).eq("id", task.id);
  if (recordError) {
    console.error(`autopilot: could not record the run for "${task.title}": ${recordError.message}`);
    throw new Error(`Could not record the run for "${task.title}": ${recordError.message}`);
  }
  void logActivity(email, "autopilot", `${label}: ${task.title}`, {
    detail: report.slice(0, 300),
    status: status === "done" ? "done" : status === "needs_you" ? "needs_you" : "failed",
  }).catch(() => {});
  // What it needs is asked in chat, where the answer lets it carry on.
  if (status === "needs_you") await askInChat(sb, email, `About your task **${task.title}** - I've done what I can; here's what I need from you:\n\n${String(run.text ?? "").trim() || report}`).catch(() => {});
  return { status, report, followUpFailures: followUps.failed };
}

export const MAX_ATTEMPTS = 3;
export const RETRY_AFTER_MS = 6 * 60 * 60_000;

/** How many runs of this task failed outright (provider down, network), from its update log. */
export function failedAttempts(task: TaskRow): number {
  return (String(task.all_updates ?? "").match(/couldn't work on it/g) ?? []).length;
}

export const OPEN_STATUSES = ["todo", "in_progress"];

/**
 * Open tasks a run should take: never worked, interrupted mid-run, stopped by a
 * provider outage, failed outright and due a retry (at most MAX_ATTEMPTS,
 * RETRY_AFTER_MS apart), or "needs you" with nothing verified (at most MAX_ATTEMPTS).
 * Other "needs you" tasks are left for the user, and follow-ups the autopilot made are skipped.
 */
export function dueForRun(task: TaskRow, now = Date.now()): boolean {
  if (!OPEN_STATUSES.includes(task.status) || task.source_type === SOURCE) return false;
  const at = new Date(task.autopilot_at ?? 0).getTime();
  const report = String(task.autopilot_report ?? "");
  if (task.autopilot_status == null) return true;
  if (task.autopilot_status === "running") return now - at > STALE_MS;
  if (task.autopilot_status === "failed") return report.startsWith(NO_PROVIDER) || (failedAttempts(task) < MAX_ATTEMPTS && now - at > RETRY_AFTER_MS);
  if (task.autopilot_status === "needs_you") {
    // A run that verified nothing did no work, so the next fire should continue
    // it - bounded by MAX_ATTEMPTS so a task that cannot fit is parked with its
    // reason instead of looping. A planned checklist reports its shortfall as
    // "Checklist: 0/3 verified", which says the same thing as the other shape.
    const nothingDone = report.includes("No step could be verified") || /Checklist: 0\/\d+ verified/.test(report);
    return nothingDone && (String(task.all_updates ?? "").match(/needs you/g) ?? []).length < MAX_ATTEMPTS;
  }
  return false;
}
