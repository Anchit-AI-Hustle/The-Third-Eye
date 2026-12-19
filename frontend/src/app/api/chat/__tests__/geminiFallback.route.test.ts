import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// When the free tool-calling cascade is down, the assistant used to drop to a
// text-only answer - describing work instead of doing it. Gemini speaks
// function calling too, so its loop is the fallback: this pins that a Groq
// outage still creates the task.
let geminiTurn = 0;
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return {
        generateContentStream: async () => {
          geminiTurn++;
          const parts = geminiTurn === 1
            ? [{ functionCall: { name: "manage_tasks", args: { action: "create", title: "Book the venue", assignee: "Anchit" } } }]
            : [{ text: "Created the task \"Book the venue\" and assigned it to Anchit." }];
          return { stream: (async function* () { yield { candidates: [{ content: { parts } }] }; })() };
        },
      };
    }
  },
}));
// The free tool-calling cascade is down; nothing else about the provider layer
// is faked, so the fallback under test is the real one in the route.
vi.mock("@/lib/llmCascade", async (orig) => {
  const real = await orig<typeof import("@/lib/llmCascade")>();
  return {
    ...real,
    nativeGeminiFirst: () => false,
    cascadeOrder: () => ["groq"],
    toolCallCascade: async () => { throw new Error("groq 429"); },
    geminiToolsToOpenAI: (d: unknown) => d,
  };
});
vi.mock("@/lib/serverIdentity", () => ({ identify: async () => ({ email: "u@x.com", source: "browser" }) }));
vi.mock("@/lib/agentGuard", () => ({ isAgentKilled: async () => false, logAgentAction: async () => {} }));
vi.mock("@/lib/usage", () => ({ consume: async () => ({ allowed: true, tier: "premium", limit: 0, limits: { chatModel: "gemini" } }) }));
vi.mock("@/lib/memoryStore", () => ({ loadMemory: async () => ({}), saveMemory: async () => {} }));
vi.mock("@/lib/cortex", () => ({ retrieveMemories: async () => [], searchChunks: async () => [], rememberExchange: async () => {} }));
vi.mock("@/lib/mcp/client", () => ({ mcpToolDeclarations: async () => [], isMcpTool: () => false, callMcpTool: async () => "" }));
vi.mock("@/lib/googleToken", async (orig) => ({ ...(await orig<typeof import("@/lib/googleToken")>()), getGoogleAccessToken: async () => null }));

async function chat(message: string) {
  const { POST } = await import("@/app/api/chat/route");
  const res = await POST(new Request("https://x.test/api/chat", { method: "POST", body: JSON.stringify({ message }) }) as never);
  const events = (await res.text()).split("\n\n").filter(Boolean).map((block) => {
    const [ev, data] = block.split("\n");
    return { event: ev.slice(7), data: JSON.parse(data.slice(6)) };
  });
  return {
    events,
    done: events.find((e) => e.event === "done")?.data,
    text: events.filter((e) => e.event === "text").map((e) => e.data.text).join(""),
  };
}

beforeEach(() => {
  vi.resetModules();
  geminiTurn = 0;
  vi.stubEnv("GEMINI_API_KEY", "x".repeat(39));
  vi.stubEnv("GROQ_API_KEY", "gsk_test");
  // Every free tool-calling provider is rate-limited.
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url).endsWith("/models")) return new Response(JSON.stringify({ data: [] }));
    return new Response(JSON.stringify({ error: { message: "Rate limit reached" } }), { status: 429 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("Gemini as the tool fallback", () => {
  it("creates the task through Gemini when the free cascade is rate-limited", async () => {
    const r = await chat("create a task called Book the venue, assigned to Anchit");

    expect(r.text).toBe("__show_me__");
    expect(geminiTurn).toBeGreaterThan(1);
    expect(r.events.some((e) => e.event === "tool" && e.data.name === "manage_tasks")).toBe(true);
    expect(r.text).toContain("Created the task");
    expect(r.text).not.toContain("tools that create and change things are down");
    expect(r.done.sideEffects).toContainEqual({
      type: "task_create",
      data: expect.objectContaining({ title: "Book the venue", assignee: "Anchit" }),
    });
  });
});
