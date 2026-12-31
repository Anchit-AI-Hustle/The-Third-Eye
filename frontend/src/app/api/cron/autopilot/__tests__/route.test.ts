import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;
let tables: Record<string, Row[]> = {};

// Enough of lib/db's builder for the cron route: filters, insert, and conditional updates.
function from(table: string) {
  const filters: ((r: Row) => boolean)[] = [];
  let patch: Row | null = null;
  const rows = () => (tables[table] ??= []).filter((r) => filters.every((f) => f(r)));
  const apply = () => { const hit = rows(); if (patch) for (const r of hit) Object.assign(r, patch); return hit; };
  const q: any = {
    select: () => q,
    limit: () => q,
    eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q; },
    in: (c: string, v: unknown[]) => { filters.push((r) => v.includes(r[c])); return q; },
    is: (c: string, v: unknown) => { filters.push((r) => (r[c] ?? null) === v); return q; },
    update: (p: Row) => { patch = p; return q; },
    insert: async (r: Row) => { (tables[table] ??= []).push({ ...r }); return { data: null, error: null }; },
    then: (res: (v: unknown) => unknown) => res({ data: apply(), error: null }),
  };
  return q;
}
vi.mock("@/lib/db", () => ({ getDb: () => ({ from }) }));
let llm = "ok";
vi.mock("@/lib/llmCascade", () => ({ llmStatus: async () => ({ status: llm, providers: {} }) }));
vi.mock("@/lib/whatsapp", () => ({ applySideEffects: vi.fn(async () => ({ applied: 0, failed: [] })) }));

const sse = (events: [string, unknown][]) => events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}`).join("\n\n");
const { GET } = await import("@/app/api/cron/autopilot/route");
const call = (auth = "Bearer s3cret") => GET(new Request("https://x.test/api/cron/autopilot", { headers: { authorization: auth } }) as never);

beforeEach(() => {
  llm = "ok";
  vi.stubEnv("CRON_SECRET", "s3cret");
  vi.stubEnv("NEXTAUTH_URL", "https://app.test");
  tables = {
    gateway_tokens: [],
    knowledge_docs: [],
    cron_runs: [],
    tasks: [
      { user_id: "a@x.test", id: "t-low", title: "Tidy desk", priority: "low", status: "todo", autopilot_status: null },
      { user_id: "a@x.test", id: "t-urgent", title: "Draft the board update", priority: "urgent", due_date: "2026-10-01", status: "todo", autopilot_status: null },
      { user_id: "b@x.test", id: "t-needs", title: "Sign lease", priority: "urgent", status: "in_progress", autopilot_status: "needs_you" },
    ],
  };
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("/api/cron/autopilot", () => {
  it("refuses a caller without the cron secret", async () => {
    expect((await call("Bearer nope")).status).toBe(401);
  });

  it("works open tasks as their owner with a single-use chat token, and records the outcome", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>).Authorization;
      const live = tables.gateway_tokens.some((t) => !t.revoked_at && auth.startsWith("Bearer te_gw_"));
      expect(live).toBe(true);
      return new Response(sse([
        ["text", { text: "Drafted it and saved it to Knowledge." }],
        // The tick claims the draft was saved, so a write tool has to have run:
        // an artifact claimed with nothing stored is not a verified step.
        ["toolResult", { name: "save_knowledge", result: "Saved to Knowledge: board update (id: k1)" }],
        ["done", { sideEffects: [], checklist: [{ id: "1", title: "Draft", status: "done", evidence: "saved" }] }],
      ]));
    });
    vi.stubGlobal("fetch", fetchMock);

    const body = await (await call()).json();
    // One task per fire: the batch budget only covers a single run.
    expect(body.worked.map((w: Row) => w.id)).toEqual(["t-urgent"]);
    expect(fetchMock).toHaveBeenCalledWith("https://app.test/api/chat", expect.anything());
    // The run tells the route how long it will wait, so the route stops starting
    // rounds inside that budget instead of planning for its own 285s and being
    // cut mid-round at 50s with every verified step lost.
    const sent = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(sent.budgetMs).toBeGreaterThanOrEqual(15_000);
    expect(sent.budgetMs).toBeLessThan(150_000);
    const urgent = tables.tasks.find((t) => t.id === "t-urgent")!;
    expect(urgent).toMatchObject({ status: "done", autopilot_status: "done" });
    expect(urgent.all_updates).toMatch(/Done by JARVIS/);
    expect(tables.tasks.find((t) => t.id === "t-needs")!.autopilot_status).toBe("needs_you");
    expect(tables.gateway_tokens).toHaveLength(1);
    expect(tables.gateway_tokens.every((t) => t.revoked_at && t.scopes.join() === "chat" && !("token" in t))).toBe(true);
  });

  it("marks a run that could not reach the assistant as failed, not done", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "All providers busy" }), { status: 503 })));
    await call();
    const urgent = tables.tasks.find((t) => t.id === "t-urgent")!;
    expect(urgent).toMatchObject({ status: "todo", autopilot_status: "failed" });
    expect(urgent.all_updates).toMatch(/couldn't work on it/);
  });

  it("waits without touching a task while every AI provider is out", async () => {
    llm = "down";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const body = await (await call()).json();
    expect(body).toMatchObject({ worked: [], waiting: expect.any(String) });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(tables.tasks.find((t) => t.id === "t-urgent")!.autopilot_status).toBeNull();
    // The fire still leaves a record: without one it looks like a trigger that never ran.
    expect(tables.cron_runs).toEqual([expect.objectContaining({ job: "autopilot", ok: false, detail: "no provider free; took no task" })]);
  });

  it("stops the batch loop when a run hits a provider outage, and leaves the task due", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sse([["text", { text: "Live actions are unavailable." }], ["done", { stop_reason: "fallback", sideEffects: [] }]]))));
    const body = await (await call()).json();
    expect(body.waiting).toEqual(expect.any(String));
    const urgent = tables.tasks.find((t) => t.id === "t-urgent")!;
    expect(urgent).toMatchObject({ status: "todo", autopilot_status: "failed" });
    expect(urgent.all_updates).toMatch(/waiting for a free AI provider/);
    expect(urgent.all_updates).not.toMatch(/couldn't work on it/);
  });

  it("records chat's every-provider-failed error as waiting, not a failed attempt", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sse([["error", { message: "All AI providers are busy.", code: "no_provider" }]]))));
    const body = await (await call()).json();
    expect(body.waiting).toEqual(expect.any(String));
    const urgent = tables.tasks.find((t) => t.id === "t-urgent")!;
    expect(urgent.autopilot_status).toBe("failed");
    expect(urgent.all_updates).toMatch(/waiting for a free AI provider/);
  });

  it("works one task at a time, so a free tier's per-minute limit is not hit by parallel runs", async () => {
    let inFlight = 0, peak = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return new Response(sse([["done", { sideEffects: [], checklist: [{ id: "1", title: "Do", status: "done", evidence: "ok" }] }]]));
    }));
    const body = await (await call()).json();
    expect(body.worked).toHaveLength(1);
    expect(peak).toBe(1);
  });

  it("stops at the first task that has to wait for a provider and leaves the rest untouched", async () => {
    const fetchMock = vi.fn(async () => new Response(sse([["error", { message: "busy", code: "no_provider" }]])));
    vi.stubGlobal("fetch", fetchMock);
    const body = await (await call()).json();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(body.worked).toEqual([{ id: "t-urgent", status: "waiting" }]);
    expect(tables.tasks.find((t) => t.id === "t-low")!.autopilot_status).toBeNull();
  });

  it("records a fire that found nothing due, so an idle day is distinguishable from a dead trigger", async () => {
    tables.tasks = [];
    const body = await (await call()).json();
    expect(body.worked).toEqual([]);
    expect(tables.cron_runs).toEqual([expect.objectContaining({ job: "autopilot", ok: true, detail: "nothing due; took no task" })]);
  });

  it("records what it worked when the batch ran", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sse([["done", { sideEffects: [], checklist: [{ id: "1", title: "Do", status: "done", evidence: "ok" }] }]]))));
    await call();
    const row = tables.cron_runs[0];
    expect(row).toMatchObject({ job: "autopilot", ok: true });
    expect(String(row.detail)).toContain("t-urgent");
  });
});
