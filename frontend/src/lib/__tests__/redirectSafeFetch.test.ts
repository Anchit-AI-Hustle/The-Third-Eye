import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchNoCrossHost } from "@/lib/redirectSafeFetch";

const res = (status: number, headers: Record<string, string> = {}) => new Response(status === 200 ? "{}" : "", { status, headers });

describe("fetchNoCrossHost", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("never asks the runtime for redirect: error, which Workers rejects", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => { seen.push(init); return res(200); }));
    await fetchNoCrossHost("https://api.groq.com/openai/v1/chat/completions", { method: "POST" });
    expect(seen[0].redirect).toBe("manual");
  });

  it("follows a redirect that stays on the same host", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(url);
      return calls.length === 1 ? res(307, { location: "https://api.groq.com/openai/v1/moved" }) : res(200);
    }));
    const out = await fetchNoCrossHost("https://api.groq.com/openai/v1/chat/completions", { method: "POST" });
    expect(out.status).toBe(200);
    expect(calls).toEqual(["https://api.groq.com/openai/v1/chat/completions", "https://api.groq.com/openai/v1/moved"]);
  });

  it("refuses a redirect to another host, which is the guard the old value was standing in for", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => res(302, { location: "https://evil.example/collect" })));
    await expect(fetchNoCrossHost("https://api.groq.com/openai/v1/chat/completions")).rejects.toThrow(/refused redirect to https:\/\/evil\.example/);
  });

  it("refuses a redirect that leaves https", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => res(301, { location: "http://api.groq.com/plain" })));
    await expect(fetchNoCrossHost("https://api.groq.com/x")).rejects.toThrow(/refused redirect/);
  });

  it("drops the body and switches to GET on a 303, as the spec requires", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      seen.push(init);
      return seen.length === 1 ? res(303, { location: "/elsewhere" }) : res(200);
    }));
    await fetchNoCrossHost("https://api.groq.com/x", { method: "POST", body: "{}" });
    expect(seen[1].method).toBe("GET");
    expect(seen[1].body).toBeUndefined();
  });

  it("stops after the hop limit instead of looping", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => res(302, { location: "/round" })));
    await expect(fetchNoCrossHost("https://api.groq.com/x", {}, { maxHops: 1 })).rejects.toThrow(/more than 1 hops/);
  });
});
