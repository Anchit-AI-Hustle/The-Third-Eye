import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerLocally, fitMessages, loadLocalModel, localModelOn, localSystemPrompt, resetLocalModel } from "@/lib/localModel";

function fakeEngine(words: string[]) {
  return {
    interruptGenerate: vi.fn(),
    chat: { completions: { create: vi.fn(async () => (async function* () { for (const w of words) yield { choices: [{ delta: { content: w } }] }; })()) } },
  };
}

beforeEach(() => { resetLocalModel(); vi.stubGlobal("navigator", { gpu: {}, userAgent: "Mozilla/5.0 (Macintosh)" }); localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("the on-device model", () => {
  it("streams an answer when no cloud provider can", async () => {
    const importer = async () => ({ CreateMLCEngine: async () => fakeEngine(["Dear ", "Sir,"]) });
    let text = "";
    expect(await answerLocally([{ role: "user", content: "write a mail" }], (d) => { text += d; }, undefined, importer)).toBe(true);
    expect(text).toBe("Dear Sir,");
  });

  it("falls back to the smaller model when the first does not load", async () => {
    const tried: string[] = [];
    const importer = async () => ({ CreateMLCEngine: async (m: string) => { tried.push(m); if (tried.length === 1) throw new Error("out of memory"); return fakeEngine(["ok"]); } });
    expect(await loadLocalModel(importer)).not.toBeNull();
    expect(tried).toHaveLength(2);
  });

  it("reports false, never throws, where it cannot run", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0" });
    expect(await answerLocally([{ role: "user", content: "hi" }], () => {}, undefined, async () => { throw new Error("blocked"); })).toBe(false);
    resetLocalModel();
    vi.stubGlobal("navigator", { gpu: {}, userAgent: "Mozilla/5.0" });
    expect(await answerLocally([{ role: "user", content: "hi" }], () => {}, undefined, async () => { throw new Error("blocked"); })).toBe(false);
  });

  it("is on by default on a computer, off on a phone, and follows the setting", () => {
    expect(localModelOn()).toBe(true);
    vi.stubGlobal("navigator", { gpu: {}, userAgent: "Mozilla/5.0 (iPhone)" });
    expect(localModelOn()).toBe(false);
    localStorage.setItem("te_local_ai", "1");
    expect(localModelOn()).toBe(true);
  });

  it("keeps the latest turns that fit the model's window", () => {
    const turns = [
      { role: "user" as const, content: "a".repeat(5000) },
      { role: "assistant" as const, content: "b".repeat(3000) },
      { role: "user" as const, content: "write the mail" },
    ];
    const out = fitMessages(localSystemPrompt("JARVIS", "Anchit"), turns, 4000);
    expect(out[0].role).toBe("system");
    expect(out[out.length - 1].content).toBe("write the mail");
    expect(out.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(4200);
  });
});
