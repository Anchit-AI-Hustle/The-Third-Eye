import { describe, expect, it } from "vitest";
import { stripUnsupportedClaims, toolSucceeded, unsupportedClaims } from "@/lib/claimEvidence";

describe("a claim needs a tool result", () => {
  it("drops a claim nothing backed", () => {
    expect(unsupportedClaims('I sent the SMS "CCBLOCK 3226" to 5676732.', [])).toEqual(['I sent the SMS "CCBLOCK 3226" to 5676732.']);
    expect(unsupportedClaims("The card is paid and the call was placed.", [])).toHaveLength(1);
  });

  it("keeps a claim a successful tool result backs", () => {
    const results = [{ name: "send_sms", result: "SMS sent to 5676732." }];
    expect(unsupportedClaims("I sent the SMS to 5676732.", results)).toEqual([]);
  });

  it("drops a claim whose tool result reports trouble", () => {
    const results = [{ name: "send_sms", result: "send_sms failed: no carrier route. Nothing was sent." }];
    expect(toolSucceeded(results[0])).toBe(false);
    expect(unsupportedClaims("I sent the SMS to 5676732.", results)).toHaveLength(1);
  });

  it("treats a blocked card as a claim like any other", () => {
    expect(unsupportedClaims("Blocked the card.", [])).toEqual(["Blocked the card."]);
    expect(unsupportedClaims("Blocked the card.", [{ name: "block_card", result: "Card 3226 blocked." }])).toEqual([]);
  });

  it("does not touch a sentence that claims nothing external", () => {
    const text = "I read the notes and drafted a plan. Nothing else to do.";
    expect(unsupportedClaims(text, [])).toEqual([]);
    expect(stripUnsupportedClaims(text, []).text).toBe(text);
  });

  it("removes only the unsupported sentences from the report", () => {
    const text = "I called the bank. The account page says the card is active.";
    const out = stripUnsupportedClaims(text, []);
    expect(out.dropped).toEqual(["I called the bank."]);
    expect(out.text).toBe("The account page says the card is active.");
  });
});

describe("the chat boundary", () => {
  it("flags an external action with nothing behind it", async () => {
    const { unbackedExternalClaims } = await import("@/lib/claimEvidence");
    expect(unbackedExternalClaims("I sent the SMS to your bank.", [])).toHaveLength(1);
    expect(unbackedExternalClaims("The card is blocked now.", [])).toHaveLength(1);
  });

  it("leaves ordinary work alone, because those writes have their own guard", async () => {
    const { unbackedExternalClaims } = await import("@/lib/claimEvidence");
    expect(unbackedExternalClaims("I created a task for it and saved the note.", [])).toEqual([]);
    expect(unbackedExternalClaims("I deleted the duplicate and closed the thread.", [])).toEqual([]);
  });

  it("keeps the claim when a tool result in the turn backs it", async () => {
    const { unbackedExternalClaims } = await import("@/lib/claimEvidence");
    expect(unbackedExternalClaims("I called the bank.", [{ name: "place_call", result: "Call placed." }])).toEqual([]);
  });
});

describe("the fallback refusal line", () => {
  it("goes when a tool in the same turn succeeded, and stays when none did", async () => {
    const { dropSentencesContaining } = await import("@/lib/claimEvidence");
    const { NO_ACTION_REPLY } = await import("@/lib/actionClaims");
    const text = `${NO_ACTION_REPLY} Call initiated to 1800 10 888.`;
    expect(dropSentencesContaining(text, NO_ACTION_REPLY)).toBe("Call initiated to 1800 10 888.");
    expect(dropSentencesContaining("I drafted the plan.", NO_ACTION_REPLY)).toBe("I drafted the plan.");
  });
});

describe("a prepared intent is not a completed action", () => {
  it("does not treat the confirm-card result as backing", async () => {
    const { toolSucceeded, unsupportedClaims } = await import("@/lib/claimEvidence");
    const proposed = { name: "make_call", result: "Proposed to the user for confirmation: Call 1800 10 888. Awaiting their approval - do not claim it is done." };
    expect(toolSucceeded(proposed)).toBe(false);
    expect(unsupportedClaims("Call initiated to 1800 10 888.", [proposed])).toHaveLength(1);
  });
});
