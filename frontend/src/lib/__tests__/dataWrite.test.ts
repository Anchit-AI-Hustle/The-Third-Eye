import { afterEach, describe, expect, it, vi } from "vitest";
import { dataDelete, dataInsert, dataList, dataUpdate } from "@/lib/dataClient";

afterEach(() => vi.unstubAllGlobals());

// A rejected write is a failure, not a save. These functions used to answer
// `!isLocalOnly(res)`, so any 5xx counted as success: a task insert the database
// refused (a column it did not have, a constraint) left the row on screen as
// though it had been stored, and the assistant's "created" was never true.

const reply = (status: number, body: unknown = null) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

describe("dataInsert", () => {
  it("is true only when the server stored the row", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { ok: true })));
    expect(await dataInsert("tasks", { title: "a" })).toBe(true);
  });

  it("is false when the database rejects the row", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(500, { error: "column assignee does not exist" })));
    expect(await dataInsert("tasks", { title: "a", assignee: "x" })).toBe(false);
  });

  it("is false when signed out (the caller keeps its local copy) and when offline", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(401)));
    expect(await dataInsert("tasks", { title: "a" })).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    expect(await dataInsert("tasks", { title: "a" })).toBe(false);
  });
});

describe("dataUpdate / dataDelete", () => {
  it("report a rejected change as a failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(500)));
    expect(await dataUpdate("tasks", "t1", { status: "done" })).toBe(false);
    expect(await dataDelete("tasks", "t1")).toBe(false);
  });

  it("report an applied change as a success", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { ok: true })));
    expect(await dataUpdate("tasks", "t1", { status: "done" })).toBe(true);
    expect(await dataDelete("tasks", "t1")).toBe(true);
  });
});

describe("dataList", () => {
  it("marks a failed read instead of reporting an empty account", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(500)));
    const out = await dataList("tasks");
    expect(out).toMatchObject({ remote: true, rows: [], failed: true });
  });

  it("marks a 200 with no rows array as failed rather than empty", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { unexpected: true })));
    expect(await dataList("tasks")).toMatchObject({ rows: [], failed: true });
  });

  it("returns the rows when the read worked", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { rows: [{ id: "a" }] })));
    expect(await dataList("tasks")).toEqual({ remote: true, rows: [{ id: "a" }] });
  });
});
