import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { generationFailure, geminiToolsToOpenAI, llmCascade, resetCooldowns, toolCallCascade, userFacingOutage } from "@/lib/llmCascade";
import { forgetSeenHealth, resetHealthCache } from "@/lib/providerHealth";

// A provider that just failed on quota grounds should be skipped on the next
// call within the cooldown window, instead of paying for another failed
// round-trip (or a full timeout, for a provider that hangs rather than
// fast-fails) before falling through the cascade to a working one.

const ENV_KEYS = [
  "OPENAI_API_KEY", "OPENAI_API_KEY_2", "OPENAI_API_KEY_3", "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "GROQ_API_KEY",
  "CEREBRAS_API_KEY", "OPENROUTER_API_KEY", "MISTRAL_API_KEY", "OLLAMA_ENABLED", "LLM_PRIMARY_PROVIDER",
];

function clearKeys() {
  for (const k of ENV_KEYS) delete process.env[k];
}

// Exact hostname match via URL parsing, not substring matching — a substring
// check on a raw URL string can false-positive on an attacker- or
// coincidentally-controlled path/query containing the same text elsewhere in
// the string (flagged by CodeQL: incomplete URL substring sanitization).
function hostIs(url: string, host: string): boolean {
  try { return new URL(url).hostname === host; } catch { return false; }
}
const GEMINI_HOST = "generativelanguage.googleapis.com";
const GROQ_HOST = "api.groq.com";

beforeEach(() => {
  clearKeys();
  resetCooldowns();
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearKeys();
  resetCooldowns();
});

function fetchStub(handlers: { match: (url: string) => boolean; status: number; body: unknown }[]) {
  const calls: string[] = [];
  const fn = vi.fn(async (url: string) => {
    calls.push(url);
    const h = handlers.find((h) => h.match(url));
    if (!h) throw new Error(`unhandled url: ${url}`);
    return {
      ok: h.status < 400,
      status: h.status,
      json: async () => h.body,
      text: async () => JSON.stringify(h.body),
    };
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
}

describe("llmCascade: per-provider cooldown after a quota error", () => {
  // Gemini goes first here so its failure is what the cooldown acts on.
  beforeEach(() => { process.env.LLM_PRIMARY_PROVIDER = "gemini"; });

  it("skips a recently-quota-exhausted provider on the next call, without a new fetch", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-key";
    process.env.GROQ_API_KEY = "test-groq-key";

    const { calls } = fetchStub([
      { match: (u) => hostIs(u, GEMINI_HOST), status: 429, body: { error: { message: "RESOURCE_EXHAUSTED" } } },
      { match: (u) => hostIs(u, GROQ_HOST), status: 200, body: { choices: [{ message: { content: "groq answer" } }] } },
    ]);

    const first = await llmCascade({ messages: [{ role: "user", content: "hi" }] });
    expect(first.provider).toBe("groq");
    const geminiCallsAfterFirst = calls.filter((u) => hostIs(u, GEMINI_HOST) && u.includes("gemini-3.1-flash-lite:")).length;
    expect(geminiCallsAfterFirst).toBe(1);

    const second = await llmCascade({ messages: [{ role: "user", content: "hi again" }] });
    expect(second.provider).toBe("groq");
    // Still just the one Gemini call from before — the second run skipped it
    // via the cooldown instead of hitting the (still-429) endpoint again.
    const geminiCallsAfterSecond = calls.filter((u) => hostIs(u, GEMINI_HOST) && u.includes("gemini-3.1-flash-lite:")).length;
    expect(geminiCallsAfterSecond).toBe(1);

    const geminiAttempt = second.attempts.find((a) => a.provider === "gemini");
    expect(geminiAttempt?.reason).toMatch(/cooling down/);
  });

  it("retries a provider again once the cooldown is cleared", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-key";
    process.env.GROQ_API_KEY = "test-groq-key";

    const { calls } = fetchStub([
      { match: (u) => hostIs(u, GEMINI_HOST), status: 429, body: { error: { message: "RESOURCE_EXHAUSTED" } } },
      { match: (u) => hostIs(u, GROQ_HOST), status: 200, body: { choices: [{ message: { content: "groq answer" } }] } },
    ]);

    await llmCascade({ messages: [{ role: "user", content: "hi" }] });
    resetCooldowns();
    await llmCascade({ messages: [{ role: "user", content: "hi again" }] });

    const geminiCalls = calls.filter((u) => hostIs(u, GEMINI_HOST) && u.includes("gemini-3.1-flash-lite:")).length;
    expect(geminiCalls).toBe(2);
  });

  it("does not cool down a provider for a non-quota failure", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-key";
    process.env.GROQ_API_KEY = "test-groq-key";

    const { calls } = fetchStub([
      { match: (u) => hostIs(u, GEMINI_HOST), status: 500, body: { error: { message: "internal error" } } },
      { match: (u) => hostIs(u, GROQ_HOST), status: 200, body: { choices: [{ message: { content: "groq answer" } }] } },
    ]);

    await llmCascade({ messages: [{ role: "user", content: "hi" }] });
    await llmCascade({ messages: [{ role: "user", content: "hi again" }] });

    // A 500 isn't a quota error, so no cooldown — Gemini gets tried both times.
    const geminiCalls = calls.filter((u) => hostIs(u, GEMINI_HOST) && u.includes("gemini-3.1-flash-lite:")).length;
    expect(geminiCalls).toBe(2);
  });
});

describe("geminiToolsToOpenAI: converts Gemini function declarations to OpenAI tool schema", () => {
  it("lowercases nested JSON-schema type names and preserves structure", () => {
    const openAiTools = geminiToolsToOpenAI([
      {
        name: "manage_tasks",
        description: "Unified task manager",
        parameters: {
          type: "OBJECT",
          properties: {
            action: { type: "STRING", enum: ["create", "update"] },
            tags: { type: "ARRAY", items: { type: "STRING" } },
          },
          required: ["action"],
        },
      },
    ]);

    expect(openAiTools).toEqual([
      {
        type: "function",
        function: {
          name: "manage_tasks",
          description: "Unified task manager",
          parameters: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["create", "update"] },
              tags: { type: "array", items: { type: "string" } },
            },
            required: ["action"],
          },
        },
      },
    ]);
  });
});

describe("toolCallCascade: tool-capable fallback (Groq/Cerebras/Mistral)", () => {
  it("returns tool_calls from the first provider with a key, so live actions keep working when Gemini is down", async () => {
    process.env.GROQ_API_KEY = "test-groq-key";

    fetchStub([
      {
        match: (u) => hostIs(u, GROQ_HOST),
        status: 200,
        body: { choices: [{ message: { content: null, tool_calls: [{ id: "1", type: "function", function: { name: "manage_tasks", arguments: "{\"action\":\"search\"}" } }] } }] },
      },
    ]);

    const out = await toolCallCascade({
      messages: [{ role: "user", content: "show my tasks" }],
      tools: geminiToolsToOpenAI([{ name: "manage_tasks", parameters: { type: "OBJECT", properties: {} } }]),
    });

    expect(out.provider).toBe("groq");
    expect(out.tool_calls?.[0]?.function.name).toBe("manage_tasks");
  });

  it("falls through to the next tool-capable provider on a quota error", async () => {
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.CEREBRAS_API_KEY = "test-cerebras-key";

    fetchStub([
      { match: (u) => hostIs(u, GROQ_HOST), status: 429, body: { error: "rate limited" } },
      { match: (u) => hostIs(u, "api.cerebras.ai"), status: 200, body: { choices: [{ message: { content: "done" } }] } },
    ]);

    const out = await toolCallCascade({ messages: [{ role: "user", content: "hi" }], tools: [] });
    expect(out.provider).toBe("cerebras");
    expect(out.content).toBe("done");
  });

  it("throws when no tool-capable provider is configured", async () => {
    await expect(toolCallCascade({ messages: [{ role: "user", content: "hi" }], tools: [] })).rejects.toThrow(/no key/);
  });
});

describe("userFacingOutage", () => {
  it("does not tell someone an empty balance will clear in a couple of minutes", () => {
    const raw = "openai 429 insufficient_quota billing | gemini RESOURCE_EXHAUSTED";
    expect(userFacingOutage(raw)).toBe("The configured AI providers are out of credits or need billing attention. Check the provider keys and billing settings, then try again.");
    expect(userFacingOutage(raw)).not.toMatch(/couple of minutes/);
  });

  it("when every free limit is used up, says when the first one resets, in the person's time", () => {
    const raw = "groq  skipped: cooling down after a recent quota error gemini-lite  skipped: quota until 04:27 UTC gemini  skipped: quota until 23:59 UTC";
    const now = new Date("2026-10-18T03:54:00Z");
    expect(userFacingOutage(raw, "Asia/Kolkata", now)).toBe("My free AI limits are used up for now. The first one resets at about 9:57 AM. Please try again then.");
    expect(userFacingOutage(raw, "UTC", new Date("2026-10-18T05:00:00Z"))).toMatch(/at about 11:59 PM/);
  });

  it("treats a plain rate limit as a short wait", () => {
    expect(userFacingOutage("RESOURCE_EXHAUSTED 429")).toMatch(/about a minute/);
  });
});

describe("llmCascade: when every provider fails", () => {
  afterEach(() => { delete process.env.GEMINI_MODEL; });

  it("says which provider failed and why, instead of 'all providers unavailable'", async () => {
    process.env.GEMINI_API_KEY = "k1";
    process.env.GROQ_API_KEY = "k2";
    fetchStub([
      { match: (u) => hostIs(u, GEMINI_HOST), status: 404, body: { error: { message: "models/gemini-x is not found" } } },
      { match: (u) => hostIs(u, GROQ_HOST), status: 401, body: { error: { message: "Invalid API Key" } } },
    ]);
    const err = await llmCascade({ messages: [{ role: "user", content: "hi" }] }).catch((e) => e);
    const msg = generationFailure(err);
    expect(msg).toContain("gemini 404 model not found");
    expect(msg).toContain("groq 401 key rejected");
    // Provider bodies can echo part of the key; only the category reaches the user.
    expect(msg).not.toContain("Invalid API Key");
    expect(msg).not.toContain("gemini-x");
  });

  it("uses the model named in the environment, so a retired model is a settings change", async () => {
    process.env.GEMINI_API_KEY = "k1";
    process.env.GEMINI_MODEL = "gemini-flash-latest";
    const { calls } = fetchStub([{ match: (u) => hostIs(u, GEMINI_HOST), status: 200, body: { candidates: [{ content: { parts: [{ text: "ok" }] } }] } }]);
    const out = await llmCascade({ preferProvider: "gemini", messages: [{ role: "user", content: "hi" }] });
    expect(calls[0]).toContain("/models/gemini-flash-latest:");
    expect(out.model).toBe("gemini-flash-latest");
  });

  it("says so when no provider key is configured at all", async () => {
    const err = await llmCascade({ messages: [{ role: "user", content: "hi" }] }).catch((e) => e);
    expect(generationFailure(err)).toContain("no AI provider key is configured");
  });
});

describe("llmCascade: waiting out a rate limit", () => {
  afterEach(() => { vi.useRealTimers(); forgetSeenHealth(); resetHealthCache(); });

  it("waits for the only provider's per-minute limit to lift instead of failing", async () => {
    process.env.GROQ_API_KEY = "test-groq-key";
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!hostIs(url, GROQ_HOST) || url.endsWith("/models")) return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
      const limited = n++ === 0;
      const body = limited ? { error: "rate limited" } : { choices: [{ message: { content: "after the wait" } }] };
      return { ok: !limited, status: limited ? 429 : 200, json: async () => body, text: async () => JSON.stringify(body) };
    }));

    await expect(llmCascade({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow();
    await expect(llmCascade({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow();
    expect(n).toBe(1);

    vi.useFakeTimers();
    const answer = llmCascade({ messages: [{ role: "user", content: "hi" }], patienceMs: 180_000 });
    await vi.advanceTimersByTimeAsync(180_000);
    expect((await answer).text).toBe("after the wait");
  });

  it("does not wait on a provider that is out of credit", async () => {
    process.env.GROQ_API_KEY = "test-groq-key";
    const { fn } = fetchStub([{ match: (u) => hostIs(u, GROQ_HOST), status: 402, body: { error: "payment required" } }]);
    await expect(llmCascade({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow();
    const calls = fn.mock.calls.length;
    await expect(llmCascade({ messages: [{ role: "user", content: "hi" }], patienceMs: 180_000 })).rejects.toThrow();
    expect(fn.mock.calls.length).toBe(calls);
  });
});
