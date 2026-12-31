import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
let rows: Row[] = [];
const logged: Row[] = [];

function reminders() {
  const filters: [string, string, unknown][] = [];
  let patch: Row | null = null;
  let want = false;
  const match = () => rows.filter((r) => filters.every(([op, k, v]) => (op === "eq" ? r[k] === v : String(r[k]) <= String(v))));
  const q = {
    select: () => { want = true; return q; },
    update: (p: Row) => { patch = p; return q; },
    eq: (k: string, v: unknown) => { filters.push(["eq", k, v]); return q; },
    lte: (k: string, v: unknown) => { filters.push(["lte", k, v]); return q; },
    limit: () => q,
    then: (ok: (v: unknown) => void) => {
      const hit = match();
      if (patch) hit.forEach((r) => Object.assign(r, patch));
      ok({ data: patch && !want ? null : hit.map((r) => ({ ...r })), error: null });
    },
  };
  return q;
}

vi.mock("@/lib/db", () => ({}));
vi.mock("@/lib/crypto", () => ({ decrypt: () => null }));
vi.mock("@/lib/google", () => ({
  refreshAccessTokenDetailed: async () => ({ token: null, reason: "Google refused the stored grant (invalid_grant) - this account has to reconnect Google" }),
  gmailAddressFor: async () => null,
  sendGmailDetailed: async () => ({ ok: false, reason: "Gmail refused the send (403: insufficient scope)" }),
}));
vi.mock("@/lib/serverIdentity", () => ({ isEmailIdentity: () => true }));
let pushOk = true;
const pushes: string[] = [];
let pushThrows = false;
vi.mock("@/lib/push", () => ({
  sendPushDetailed: async (_u: string, title: string) => {
    pushes.push(title);
    if (pushThrows) throw new Error("push service exploded");
    return pushOk ? { ok: true, reason: null } : { ok: false, reason: "this account has no push subscription" };
  },
}));
vi.mock("@/lib/whatsapp", () => ({ notifyWhatsApp: async () => false }));

const sb = {
  from: (t: string) => t === "reminders" ? reminders() : {
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }),
    insert: (r: Row) => { logged.push(r); return { select: () => ({ maybeSingle: async () => ({}) }) }; },
  },
} as never;

const past = new Date(Date.now() - 60_000).toISOString();
// The sweep runs every 15 minutes; a retry lands just before one of those
// boundaries so the sweep at it finds the row due.
const onSweepBoundary = (iso: unknown) => (new Date(String(iso)).getTime() + 5_000) % (15 * 60_000) === 0;
beforeEach(() => {
  pushOk = true;
  pushThrows = false;
  pushes.length = 0;
  logged.length = 0;
  rows = [
    { id: "a", user_id: "me@x.com", title: "Call mom", status: "pending", fire_at: past, recurrence: null },
    { id: "b", user_id: "other@x.com", title: "Theirs", status: "pending", fire_at: past, recurrence: "daily" },
  ];
});

describe("runReminders", () => {
  it("delivers only the signed-in user's due reminders when scoped", async () => {
    const { runReminders } = await import("@/lib/reminders");
    expect(await runReminders(sb, "me@x.com")).toMatchObject({ fired: 1 });
    expect(pushes).toEqual(["Call mom"]);
    expect(rows[0].status).toBe("sent");
    expect(rows[1].status).toBe("pending");
  });

  it("moves a recurring reminder to its next time", async () => {
    const { runReminders } = await import("@/lib/reminders");
    await runReminders(sb, "other@x.com");
    expect(new Date(rows[1].fire_at as string).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
  });

  it("does not send a reminder twice when two runs overlap", async () => {
    const { runReminders } = await import("@/lib/reminders");
    await Promise.all([runReminders(sb, "me@x.com"), runReminders(sb, "me@x.com")]);
    expect(pushes).toEqual(["Call mom"]);
  });

  it("keeps an undelivered reminder pending and retries it later", async () => {
    pushOk = false;
    const { runReminders } = await import("@/lib/reminders");
    expect(await runReminders(sb, "me@x.com")).toMatchObject({ fired: 0 });
    expect(rows[0].status).toBe("pending");
    expect(new Date(rows[0].fire_at as string).getTime()).toBeGreaterThan(Date.now());
    // The email row is written even though nothing could be sent, and it says
    // why: a token that cannot be decrypted is the person's cue to reconnect.
    const emails = logged.filter((l) => l.channel === "email");
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ kind: "reminder", status: "failed" });
    expect(String(emails[0].detail)).toMatch(/Google account is connected|reconnect Google/);
    // Push is the other channel that could have reached them, so its refusal is
    // on the row too rather than being invisible.
    const pushesLogged = logged.filter((l) => l.channel === "push");
    expect(pushesLogged[0]).toMatchObject({ status: "failed" });
    expect(String(rows[0].last_error)).toMatch(/push: this account has no push subscription/);
    // The row carries the attempt and the reason, and retries in a minute
    // rather than sliding forward in silence.
    expect(rows[0].attempts).toBe(1);
    expect(String(rows[0].last_error)).toMatch(/Google/);
    expect(onSweepBoundary(rows[0].fire_at)).toBe(true);
    expect(new Date(rows[0].fire_at as string).getTime()).toBeGreaterThan(Date.now());
  });

  it("stops retrying after the cap and keeps the reason", async () => {
    pushOk = false;
    rows[0].attempts = 23; // one short of MAX_DELIVERY_ATTEMPTS
    const { runReminders } = await import("@/lib/reminders");
    await runReminders(sb, "me@x.com");
    // It gave up rather than re-arming: the sweep only looks at pending rows, so
    // the status is what stops the loop, and the reason stays for the card.
    expect(rows[0].status).toBe("undelivered");
    expect(rows[0].attempts).toBe(24);
    expect(String(rows[0].last_error)).toMatch(/Google/);
    // And it says so once, where a person can read it.
    const said = logged.filter((l) => /gave up after 24 attempts/.test(String(l.detail)));
    expect(said).toHaveLength(1);
    // The status is what stops the loop, not the clock: put it back in the past
    // and the sweep still leaves it alone.
    rows[0].fire_at = new Date(Date.now() - 1000).toISOString();
    expect(await runReminders(sb, "me@x.com")).toMatchObject({ fired: 0 });
    expect(rows[0].attempts).toBe(24);
  });

  it("backs off further on each failed attempt, and clears on delivery", async () => {
    pushOk = false;
    const { runReminders } = await import("@/lib/reminders");
    await runReminders(sb, "me@x.com");
    expect(rows[0].attempts).toBe(1);
    rows[0].fire_at = new Date(Date.now() - 1000).toISOString();
    await runReminders(sb, "me@x.com");
    expect(rows[0].attempts).toBe(2);
    expect(onSweepBoundary(rows[0].fire_at)).toBe(true);
    expect(new Date(rows[0].fire_at as string).getTime()).toBeGreaterThan(Date.now());
    // Once something gets through, the reminder advances and the failure state goes.
    pushOk = true;
    rows[0].fire_at = new Date(Date.now() - 1000).toISOString();
    await runReminders(sb, "me@x.com");
    expect(rows[0].status).toBe("sent");
    expect(rows[0].attempts).toBe(0);
    expect(rows[0].last_error).toBeNull();
  });
});

describe("a throw while delivering", () => {
  it("still records the attempt instead of leaving the row claimed with nothing", async () => {
    pushOk = false;
    pushThrows = true;
    const { runReminders } = await import("@/lib/reminders");
    await runReminders(sb, "me@x.com");
    expect(rows[0].attempts).toBe(1);
    expect(String(rows[0].last_error)).toMatch(/push service exploded/);
    expect(rows[0].status).toBe("pending");
    expect(onSweepBoundary(rows[0].fire_at)).toBe(true);
    expect(new Date(rows[0].fire_at as string).getTime()).toBeGreaterThan(Date.now());
  });
});

describe("what the app says about a reminder it could not deliver", () => {
  it("names the reconnect when the grant is the problem", async () => {
    const { undeliveredNotice } = await import("@/lib/reminderNotice");
    expect(undeliveredNotice("the stored Google token could not be decrypted with this deployment's key - this account has to reconnect Google")).toMatch(/Reconnect Google/);
    expect(undeliveredNotice("Google refused the stored grant (invalid_grant: Token has been expired or revoked) - this account has to reconnect Google")).toMatch(/Reconnect Google/);
  });

  it("says nothing when there is nothing to report, and keeps other reasons as they came", async () => {
    const { undeliveredNotice, backoffMinutes } = await import("@/lib/reminderNotice");
    expect(undeliveredNotice(null)).toBeNull();
    expect(undeliveredNotice("Gmail refused the send (403: insufficient scope)")).toMatch(/Couldn't reach you: Gmail refused the send/);
    expect([1, 2, 3, 4, 5, 9].map(backoffMinutes)).toEqual([1, 5, 15, 30, 60, 60]);
  });
});

describe("retryAt", () => {
  it("aims every retry at a sweep boundary, just before it", async () => {
    const { retryAt } = await import("@/lib/reminderNotice");
    const step = 15 * 60_000;
    for (const now of [Date.UTC(2026, 11, 29, 4, 14, 53), Date.UTC(2026, 11, 29, 4, 0, 2), Date.UTC(2026, 11, 29, 4, 15, 0)]) {
      for (const attempts of [1, 2, 5, 24]) {
        const at = new Date(retryAt(attempts, now)).getTime();
        expect((at + 5_000) % step).toBe(0);
        expect(at).toBeGreaterThan(now);
        expect(at - now).toBeLessThanOrEqual(60 * 60_000 + step);
      }
    }
  });

  it("does not leave an hourly retry sitting a second past the sweep that would take it", async () => {
    const { retryAt } = await import("@/lib/reminderNotice");
    // The observed miss: a row set to 04:15:53.461 was skipped by the sweep at
    // 04:15:52.363. Aimed at a boundary, the same attempt lands at 05:14:55.
    const at = new Date(retryAt(24, Date.UTC(2026, 11, 29, 4, 14, 53, 461))).toISOString();
    expect(at).toBe("2026-12-29T05:14:55.000Z");
  });
});
