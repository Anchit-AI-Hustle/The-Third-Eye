import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = {};
let failOn: string | null = null;

// The query builder surface applySideEffects uses. `failOn` makes the next write
// to that table come back with a Postgres error, which is what a missing column
// or a constraint violation looks like to the caller.
function from(table: string) {
  const filters: [string, unknown][] = [];
  let patch: Row | null = null;
  const rows = () => (tables[table] ??= []).filter((r) => filters.every(([k, v]) => r[k] === v));
  const write = () => (failOn === table ? { error: { message: "column \"assignee\" does not exist" } } : { error: null });
  const q = {
    select: () => q,
    eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
    update: (p: Row) => { patch = p; return q; },
    delete: () => q,
    insert: async (r: Row) => {
      const res = write();
      if (!res.error) (tables[table] ??= []).push(r);
      return res;
    },
    maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
    then: (ok: (v: unknown) => void) => {
      const res = write();
      if (!res.error && patch) rows().forEach((r) => Object.assign(r, patch));
      ok({ data: rows(), error: res.error });
    },
  };
  return q;
}

vi.mock("@/lib/db", () => ({ getDb: () => ({ from }) }));

import { applySideEffects } from "@/lib/whatsapp";

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k];
  failOn = null;
});

// The WhatsApp/bridge path has no browser to apply the assistant's writes, so
// this is the only place they land. It used to ignore every result: a rejected
// insert was reported to the user as "Done.".

describe("applySideEffects", () => {
  it("stores a task and says it applied", async () => {
    const out = await applySideEffects("me@x.com", [{ type: "task_create", data: { title: "Book flights" } }]);
    expect(out).toEqual({ applied: 1, failed: [] });
    expect(tables.tasks[0]).toMatchObject({ user_id: "me@x.com", title: "Book flights", status: "todo" });
  });

  it("names a write the database refused instead of counting it", async () => {
    failOn = "tasks";
    const out = await applySideEffects("me@x.com", [
      { type: "task_create", data: { title: "Book flights", assignee: "Kyle" } },
      { type: "note_create", data: { title: "Notes" } },
    ]);
    expect(out.applied).toBe(1);
    expect(out.failed).toEqual(['task "Book flights"']);
  });

  it("skips effects that name nothing to write", async () => {
    expect(await applySideEffects("me@x.com", [{ type: "task_create", data: {} }])).toEqual({ applied: 0, failed: [] });
  });
});
