import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_ACTION_REPLY } from "@/lib/actionClaims";

// The reply is what the user acts on, so this file pins the rule at the reply:
// a sentence saying a task (or any other record) was created is only sent when
// a tool actually returned it in that turn.
const llmCascade = vi.fn();
const toolCallCascade = vi.fn();

vi.mock("@/lib/llmCascade", () => ({
  llmCascade: (...a: unknown[]) => llmCascade(...a),
  toolCallCascade: (...a: unknown[]) => toolCallCascade(...a),
  geminiToolsToOpenAI: () => [],
  cascadeOrder: () => ["groq"],
  nativeGeminiFirst: () => false,
  userFacingOutage: () => "No AI provider is available right now.",
  modelFor: () => "gemini-2.5-flash",
  LlmCascadeError: class LlmCascadeError extends Error { attempts: unknown[] = []; },
}));
vi.mock("@/lib/serverIdentity", () => ({ identify: async () => ({ email: "+919999999999", source: "browser" }) }));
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

const toolCall = (name: string, args: unknown) => ({
  id: "c1",
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

beforeEach(() => {
  vi.resetModules();
  llmCascade.mockReset();
  toolCallCascade.mockReset();
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("an action is only reported when a tool returned it", () => {
  it("refuses the request in the server's own words when no tool can run at all", async () => {
    // Every tool-capable provider is down, so the text-only cascade is next.
    // This is the path that answered "Task … created and assigned to Anchit"
    // for a row that never existed.
    toolCallCascade.mockRejectedValue(new Error("groq 429"));
    llmCascade.mockResolvedValue({ text: "Task Follow up on the verification run created and assigned to Anchit.", provider: "gemini-lite" });

    const r = await chat("create a task called Follow up on the verification run, assigned to Anchit");

    expect(r.text).toBe(NO_ACTION_REPLY);
    expect(r.text).not.toMatch(/created and assigned/i);
    expect(r.done).toMatchObject({ stop_reason: "no_action_tools" });
    // The model was never asked: a text-only model cannot be trusted to say no.
    expect(llmCascade).not.toHaveBeenCalled();
  });

  it("still answers a question the text-only cascade can answer honestly", async () => {
    toolCallCascade.mockRejectedValue(new Error("groq 429"));
    llmCascade.mockResolvedValue({ text: "The three largest planets are Jupiter, Saturn and Uranus.", provider: "gemini-lite" });

    const r = await chat("which planets are the biggest?");

    expect(r.text).toContain("Jupiter");
    expect(r.done).toMatchObject({ stop_reason: "fallback" });
  });

  it("replaces a tool-capable model's claim when it never called the tool", async () => {
    toolCallCascade.mockResolvedValue({ content: "Task Follow up created and assigned to Anchit.", provider: "groq", model: "openai/gpt-oss-120b" });

    const r = await chat("create a task called Follow up, assigned to Anchit");

    expect(r.text).toBe(NO_ACTION_REPLY);
    expect(r.done.sideEffects ?? []).toHaveLength(0);
  });

  it("keeps the reply when the tool really created the task", async () => {
    toolCallCascade
      .mockResolvedValueOnce({
        content: null,
        provider: "groq",
        model: "openai/gpt-oss-120b",
        tool_calls: [toolCall("manage_tasks", { action: "create", title: "Follow up on the verification run", assignee: "Anchit" })],
      })
      .mockResolvedValueOnce({ content: "Created the task \"Follow up on the verification run\" and assigned it to Anchit.", provider: "groq", model: "openai/gpt-oss-120b" });

    const r = await chat("create a task called Follow up on the verification run, assigned to Anchit");

    expect(r.text).toContain("Created the task");
    expect(r.done.sideEffects).toContainEqual({
      type: "task_create",
      data: expect.objectContaining({ title: "Follow up on the verification run", assignee: "Anchit" }),
    });
  });

  it("corrects the reply when the write tool refused", async () => {
    toolCallCascade
      .mockResolvedValueOnce({
        content: null,
        provider: "groq",
        model: "openai/gpt-oss-120b",
        // No title: the tool refuses, so nothing is written.
        tool_calls: [toolCall("manage_tasks", { action: "create" })],
      })
      .mockResolvedValueOnce({ content: "Created the task and assigned it to Anchit.", provider: "groq", model: "openai/gpt-oss-120b" });

    const r = await chat("create a task assigned to Anchit");

    // The refusal, followed by the route's own "Not completed" list naming the
    // tool that failed - never the model's sentence.
    expect(r.text).toContain(NO_ACTION_REPLY);
    expect(r.text).toMatch(/Not completed/);
    expect(r.text).not.toMatch(/Created the task/);
    expect(r.done.sideEffects ?? []).toHaveLength(0);
  });
});
