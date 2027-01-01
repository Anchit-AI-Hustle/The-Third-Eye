import { describe, expect, it } from "vitest";
import { dueForRun, failedAttempts, MAX_ATTEMPTS, recordRun, RETRY_AFTER_MS } from "@/lib/taskAutopilotServer";
import { NO_PROVIDER, STALE_MS, workOrder } from "@/lib/taskAutopilot";
import { NO_ACTION_REPLY } from "@/lib/actionClaims";

const now = Date.parse("2026-10-17T12:00:00Z");
const ago = (ms: number) => new Date(now - ms).toISOString();
const failedLine = "[2026-10-17 06:00 · Autopilot] JARVIS couldn't work on it: providers down";

describe("which tasks the autopilot takes", () => {
  it("takes a task it has never worked", () => {
    expect(dueForRun({ status: "todo", autopilot_status: null }, now)).toBe(true);
  });

  it("takes back a run cut off mid-way only once it is stale", () => {
    expect(dueForRun({ status: "todo", autopilot_status: "running", autopilot_at: ago(STALE_MS - 1000) }, now)).toBe(false);
    expect(dueForRun({ status: "todo", autopilot_status: "running", autopilot_at: ago(STALE_MS + 1000) }, now)).toBe(true);
  });

  it("retries a failed run after a wait, up to the attempt limit", () => {
    const failed = { status: "todo", autopilot_status: "failed", all_updates: failedLine };
    expect(dueForRun({ ...failed, autopilot_at: ago(RETRY_AFTER_MS - 1000) }, now)).toBe(false);
    expect(dueForRun({ ...failed, autopilot_at: ago(RETRY_AFTER_MS + 1000) }, now)).toBe(true);
    const spent = { ...failed, all_updates: Array(MAX_ATTEMPTS).fill(failedLine).join("\n"), autopilot_at: ago(RETRY_AFTER_MS + 1000) };
    expect(failedAttempts(spent)).toBe(MAX_ATTEMPTS);
    expect(dueForRun(spent, now)).toBe(false);
  });

  it("retries a run stopped by a provider outage on the next run, without using up an attempt", () => {
    const waiting = { status: "todo", autopilot_status: "failed", autopilot_report: `${NO_PROVIDER}, so JARVIS will try again.`, autopilot_at: ago(60_000), all_updates: Array(5).fill("JARVIS is waiting for a free AI provider").join("\n") };
    expect(dueForRun(waiting, now)).toBe(true);
  });

  it("takes in-progress tasks it has not worked yet", () => {
    expect(dueForRun({ status: "in_progress", autopilot_status: null }, now)).toBe(true);
  });

  it("re-works a 'needs you' run where nothing was verified, up to the attempt limit", () => {
    const empty = { status: "in_progress", autopilot_status: "needs_you", autopilot_report: "Sure.\n\nNo step could be verified, so this is not marked done.", all_updates: "JARVIS worked on it; needs you: Sure." };
    expect(dueForRun(empty, now)).toBe(true);
    expect(dueForRun({ ...empty, all_updates: Array(MAX_ATTEMPTS).fill(empty.all_updates).join("\n") }, now)).toBe(false);
  });

  it("continues a planned checklist that verified nothing, up to the same limit", () => {
    // The shape a run actually produced on 2026-12-30: it planned three steps,
    // ran out of time and verified none of them. That is the same "nothing was
    // done" case as the other wording, so the next fire continues it - bounded,
    // so a task that cannot fit is parked rather than looping.
    const planned = {
      status: "in_progress", autopilot_status: "needs_you",
      autopilot_report: "**Checklist: 0/3 verified.** Still open: - 1. Search ... I've reached the time limit for this run.",
      all_updates: "JARVIS worked on it; needs you: **Checklist: 0/3 verified.**",
    };
    expect(dueForRun(planned, now)).toBe(true);
    expect(dueForRun({ ...planned, all_updates: Array(MAX_ATTEMPTS).fill(planned.all_updates).join("\n") }, now)).toBe(false);
  });

  it("leaves tasks that need the user, finished tasks and its own follow-ups alone", () => {
    expect(dueForRun({ status: "in_progress", autopilot_status: "needs_you", autopilot_report: "Verified:\n- Draft: saved\n\nWaiting for your approval:\n- Send" }, now)).toBe(false);
    expect(dueForRun({ status: "done", autopilot_status: "done" }, now)).toBe(false);
    expect(dueForRun({ status: "todo", autopilot_status: null, source_type: "Autopilot" }, now)).toBe(false);
  });

  it("works urgent and overdue tasks first", () => {
    const order = workOrder([
      { id: "low", priority: "low", due_date: "2026-01-01" },
      { id: "urgent-later", priority: "urgent", due_date: "2026-12-01" },
      { id: "high", priority: "high", due_date: null },
      { id: "urgent-overdue", priority: "urgent", due_date: "2026-09-01" },
    ]).map((t) => t.id);
    expect(order).toEqual(["urgent-overdue", "urgent-later", "high", "low"]);
  });
});

// A run whose tool path died did no work. It must leave the task exactly as it
// found it and record the failure in its own record, not on his task list.
function fakeDb() {
  const writes: { table: string; payload: Record<string, unknown> }[] = [];
  const chain: { eq: () => unknown; is: () => unknown } = { eq: () => chain, is: () => chain };
  const sb = {
    from: (table: string) => ({
      update: (payload: Record<string, unknown>) => { writes.push({ table, payload }); return chain; },
      insert: (payload: Record<string, unknown>) => { writes.push({ table, payload }); return chain; },
    }),
  };
  return { sb: sb as never, writes };
}

describe("a run whose tool path died", () => {
  const run = { text: NO_ACTION_REPLY, checklist: [], confirms: [], stopReason: "end_turn" };

  it("leaves the task as it found it and records the failure on its own row", async () => {
    const { sb, writes } = fakeDb();
    const task = { id: "t1", title: "Fix failing tests", status: "todo", autopilot_status: null, autopilot_at: null, all_updates: null };
    const out = await recordRun(sb, "a@b.c", task, run, []);
    expect(out.status).toBe("failed");
    expect(out.toolsDown).toBe(true);
    const taskWrite = writes.find((w) => w.table === "tasks")!;
    expect(taskWrite.payload).toEqual({ autopilot_status: null, autopilot_at: null });
    const runRow = writes.find((w) => w.table === "cron_runs")!;
    expect(runRow.payload.job).toBe("autopilot");
    expect(runRow.payload.ok).toBe(false);
  });

  it("puts back the claim a task already carried", async () => {
    const { sb, writes } = fakeDb();
    const at = "2026-12-24T02:45:00.000Z";
    const task = { id: "t2", title: "Review access", status: "in_progress", autopilot_status: "needs_you", autopilot_at: at, all_updates: "[2026-11-12 10:43 · Autopilot] JARVIS is waiting for a free AI provider" };
    await recordRun(sb, "a@b.c", task, run, []);
    expect(writes.find((w) => w.table === "tasks")!.payload).toEqual({ autopilot_status: "needs_you", autopilot_at: at });
  });

  it("is not a done run when the text is the outage refusal, even with a checklist claiming work", async () => {
    const { sb, writes } = fakeDb();
    const run = {
      text: NO_ACTION_REPLY,
      checklist: [
        { id: 1, title: 'Send SMS "CCBLOCK 3226" to 5676732', verify: "SMS sent", needsTool: true, status: "done" as const, evidence: 'SMS "CCBLOCK 3226" sent to 5676732.' },
        { id: 2, title: "Call 1800 10 888 to block the card", verify: "call placed", needsTool: true, status: "done" as const, evidence: "Call placed to 1800 10 888." },
      ],
      confirms: [],
      stopReason: "end_turn",
    };
    const task = { id: "t3", title: "If charge unauthorized, block card", status: "todo", autopilot_status: null, autopilot_at: null, all_updates: null };
    const out = await recordRun(sb, "a@b.c", task, run, []);
    expect(out.status).toBe("failed");
    expect(out.toolsDown).toBe(true);
    // Nothing about the claim reaches the task or its report.
    const taskWrite = writes.find((w) => w.table === "tasks")!;
    expect(taskWrite.payload).toEqual({ autopilot_status: null, autopilot_at: null });
    expect(out.report).toBe(NO_ACTION_REPLY);
    expect(out.report).not.toMatch(/sent|placed/i);
  });

  it("is not a run at all when the refusal text arrives with open steps or an approval request", async () => {
    for (const run of [
      { text: NO_ACTION_REPLY, checklist: [{ id: 1, title: "Send the SMS", verify: "sent", needsTool: true, status: "pending" as const }], confirms: [], stopReason: "end_turn" },
      { text: NO_ACTION_REPLY, checklist: [], confirms: [{ summary: "Send the SMS" }], stopReason: "end_turn" },
    ]) {
      const { sb, writes } = fakeDb();
      const out = await recordRun(sb, "a@b.c", { id: "t4", title: "Block the card", status: "todo", autopilot_status: null, autopilot_at: null }, run, []);
      expect(out.toolsDown).toBe(true);
      expect(out.report).toBe(NO_ACTION_REPLY);
      expect(writes.find((w) => w.table === "tasks")!.payload).toEqual({ autopilot_status: null, autopilot_at: null });
    }
  });

  it("will not report a step as done when no tool result backs what it claims", async () => {
    const { sb } = fakeDb();
    const run = {
      text: "Blocked the card.",
      checklist: [{ id: 1, title: "Call 1800 10 888 to block the card", verify: "call placed", needsTool: true, status: "done" as const, evidence: "Call placed to 1800 10 888." }],
      confirms: [],
      stopReason: "end_turn",
      toolResults: [],
    };
    const out = await recordRun(sb, "a@b.c", { id: "t5", title: "Block the card", status: "todo", autopilot_status: null, autopilot_at: null }, run, []);
    expect(out.status).not.toBe("done");
    expect(out.report).not.toMatch(/Call placed|Blocked the card/);
    expect(out.report).toMatch(/no tool result/i);
  });

  it("reports the same step when the tool result says it happened", async () => {
    const { sb } = fakeDb();
    const run = {
      text: "Blocked the card.",
      checklist: [{ id: 1, title: "Call 1800 10 888 to block the card", verify: "call placed", needsTool: true, status: "done" as const, evidence: "Call placed to 1800 10 888." }],
      confirms: [],
      stopReason: "end_turn",
      toolResults: [{ name: "place_call", result: "Call placed to 1800 10 888." }],
    };
    const out = await recordRun(sb, "a@b.c", { id: "t6", title: "Block the card", status: "todo", autopilot_status: null, autopilot_at: null }, run, []);
    expect(out.status).toBe("done");
    expect(out.report).toMatch(/Call placed/);
  });

  it("drops the stale refusal line when a tool in the turn actually ran", async () => {
    const { sb } = fakeDb();
    const run = {
      text: `${NO_ACTION_REPLY} Call initiated to 1800 10 888.`,
      checklist: [{ id: 1, title: "Call 1800 10 888 to block the card", verify: "call initiated", needsTool: true, status: "done" as const, evidence: "Call initiated to 1800 10 888." }],
      confirms: [],
      stopReason: "fallback",
      toolResults: [{ name: "place_call", result: "Call initiated to 1800 10 888." }],
    };
    const out = await recordRun(sb, "a@b.c", { id: "t7", title: "Block the card", status: "todo", autopilot_status: null, autopilot_at: null }, run, []);
    expect(out.report).not.toMatch(/nothing was created or changed/);
    expect(out.report).toMatch(/Call initiated/);
  });

  it("does not report a call as verified when the tool only proposed it to the user", async () => {
    const { sb } = fakeDb();
    const run = {
      text: "I prepared the call.",
      checklist: [{ id: 1, title: "Call 1800 10 888 to block the card", verify: "call placed", needsTool: true, status: "done" as const, evidence: "Call initiated to 1800 10 888." }],
      confirms: [],
      stopReason: "end_turn",
      toolResults: [{ name: "make_call", result: "Proposed to the user for confirmation: Call 1800 10 888. Awaiting their approval - do not claim it is done." }],
    };
    const out = await recordRun(sb, "a@b.c", { id: "t8", title: "Block the card", status: "todo", autopilot_status: null, autopilot_at: null }, run, []);
    expect(out.status).not.toBe("done");
    expect(out.report).toMatch(/no tool result backs this step/);
  });
});
