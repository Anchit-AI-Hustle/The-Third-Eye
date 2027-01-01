import { describe, expect, it } from "vitest";
import { parseWhatsAppExport } from "@/lib/whatsappSync";

describe("parseWhatsAppExport", () => {
  it("parses Android WhatsApp exports, preserves multi-line messages, and drops noise", () => {
    const raw = [
      "18/12/2026, 09:15 - Messages and calls are end-to-end encrypted. No one outside of this chat can read them.",
      "18/12/2026, 09:16 - Priya: Hey! Can we review the Q1 deck at 4pm?",
      "Also bring the budget sheet.",
      "18/12/2026, 09:17 - Anchit: <Media omitted>",
      "18/12/2026, 09:18 - Anchit: Sure, I'll send the draft before 3pm.",
    ].join("\n");

    const parsed = parseWhatsAppExport(raw, "WhatsApp Chat with Priya.txt");
    expect(parsed.chatName).toBe("Priya");
    expect(parsed.participants).toEqual(["Priya", "Anchit"]);
    expect(parsed.messageCount).toBe(2);
    expect(parsed.dateRange).toEqual({ start: "18/12/2026, 09:16", end: "18/12/2026, 09:18" });
    expect(parsed.transcript).toContain("Also bring the budget sheet.");
    expect(parsed.transcript).not.toContain("end-to-end encrypted");
    expect(parsed.transcript).not.toContain("<Media omitted>");
  });

  it("parses iOS WhatsApp exports with unicode marks and infers chat name from participants", () => {
    const raw = [
      "\u200e[18/12/26, 2:58:14\u202fAM] Mom: Remember to pick up groceries",
      "\u200e[18/12/26, 2:59:01\u202fAM] Anchit: On my way!",
    ].join("\n");

    const parsed = parseWhatsAppExport(raw, "_chat.txt");
    expect(parsed.chatName).toBe("Mom, Anchit");
    expect(parsed.participants).toEqual(["Mom", "Anchit"]);
    expect(parsed.messageCount).toBe(2);
    expect(parsed.transcript).toContain("Remember to pick up groceries");
    expect(parsed.transcript).toContain("On my way!");
  });
});
