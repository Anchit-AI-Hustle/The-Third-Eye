import { beforeEach, describe, expect, it, vi } from "vitest";

const marked: string[] = [];
const extract = vi.fn();

const tokenState = vi.fn(async (_email?: string) => ({ state: "ok", accessToken: "t", scope: "gmail.readonly" }) as Record<string, unknown>);
vi.mock("@/lib/googleToken", () => ({ refreshGoogleToken: (email: string) => tokenState(email) }));
vi.mock("@/lib/extract", () => ({ extractEmailTasks: (...a: unknown[]) => extract(...a) }));
vi.mock("@/lib/tasks", () => ({ saveExtractedTasks: async () => ({ inserted: 1, merged: 0 }) }));
vi.mock("@/lib/activity", () => ({ logActivity: async () => {} }));
vi.mock("@/lib/cron", () => ({
  alreadyProcessed: async () => false,
  markProcessed: async (_sb: unknown, _e: string, _s: string, id: string) => { marked.push(id); },
}));

const ids = Array.from({ length: 12 }, (_, i) => `m${i}`);
beforeEach(() => {
  marked.length = 0;
  extract.mockReset();
  tokenState.mockResolvedValue({ state: "ok", accessToken: "t", scope: "gmail.readonly" });
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    new Response(JSON.stringify(url.includes("/messages?") ? { messages: ids.map((id) => ({ id })) } : { snippet: "hi", payload: { headers: [] } }))));
});

describe("Gmail scan under provider outages", () => {
  it("stops at the first unavailable model and leaves that email for the next run", async () => {
    extract.mockResolvedValueOnce({ summary: null, isActionable: false, tasks: [] }).mockResolvedValue(null);
    const { scrapeGmailForUser } = await import("@/lib/ingest");
    const out = await scrapeGmailForUser({} as never, "me@x.com");
    expect(extract).toHaveBeenCalledTimes(2);
    expect(marked).toEqual(["m0"]);
    expect(out).toMatchObject({ processed: 1, capped: true });
  });

  it("reads at most 8 emails per run", async () => {
    extract.mockResolvedValue({ summary: null, isActionable: false, tasks: [] });
    const { scrapeGmailForUser } = await import("@/lib/ingest");
    const out = await scrapeGmailForUser({} as never, "me@x.com");
    expect(extract).toHaveBeenCalledTimes(8);
    expect(out).toMatchObject({ processed: 8, capped: true });
  });
});

describe("the scan says which Google state it is in", () => {
  it("names a refused grant instead of calling it not connected", async () => {
    tokenState.mockResolvedValue({ state: "expired", reason: "invalid_grant: Token has been expired or revoked." });
    const { scrapeGmailForUser } = await import("@/lib/ingest");
    const out = await scrapeGmailForUser({} as never, "me@x.com");
    expect(out).toEqual({ error: expect.stringMatching(/expired or was revoked.*reconnect Google/) });
  });

  it("says when no Google account is stored at all", async () => {
    tokenState.mockResolvedValue({ state: "none" });
    const { scrapeGmailForUser } = await import("@/lib/ingest");
    const out = await scrapeGmailForUser({} as never, "me@x.com");
    expect(out).toEqual({ skipped: expect.stringMatching(/no Google account is connected/) });
  });

  it("says when Google could not be reached", async () => {
    tokenState.mockResolvedValue({ state: "error", reason: "Google could not be reached" });
    const { scrapeGmailForUser } = await import("@/lib/ingest");
    const out = await scrapeGmailForUser({} as never, "me@x.com");
    expect(out).toEqual({ error: expect.stringMatching(/could not be renewed \(Google could not be reached\).*reconnect Google/) });
  });

  it("says when the stored grant cannot read Gmail", async () => {
    tokenState.mockResolvedValue({ state: "ok", accessToken: "t", scope: "https://www.googleapis.com/auth/calendar.events.owned.readonly" });
    const { scrapeGmailForUser } = await import("@/lib/ingest");
    const out = await scrapeGmailForUser({} as never, "me@x.com");
    expect(out).toEqual({ skipped: expect.stringMatching(/without Gmail read access/) });
  });
});
