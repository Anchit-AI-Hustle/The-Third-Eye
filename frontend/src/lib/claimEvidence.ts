// A claim only counts if a tool result backs it.
//
// The autopilot's report is built from what the run said, and a model can say a
// message was sent or a card was blocked with nothing behind it. On 2026-12-27 a
// run whose own text was the outage refusal still emitted a checklist claiming an
// SMS and a call, and the task was marked done on it. Judging that against the
// run's status did not catch it, so the check lives here instead: an external
// action is only reported when a successful tool result from the same run did it.

export interface ToolResult {
  name: string;
  result: string;
}

/** A tool result that reports trouble in its own words (the executors all do). */
const FAILED = /failed|did not complete|was not run|not signed in|could not|couldn't|error|unavailable|declined|refused|timed out|no result|awaiting their approval|proposed to the user for confirmation|do not claim it is done/i;

export function toolSucceeded(r: ToolResult): boolean {
  return !!r.name && !FAILED.test(r.result ?? "");
}

interface Claim {
  /** How a report says the action happened. */
  claim: RegExp;
  /** Tools that could have done it. */
  tools: RegExp;
}

const CLAIMS: Claim[] = [
  { claim: /\b(sent|sending)\b.{0,20}\b(sms|text|message|whatsapp|dm)\b|\b(sms|text message)\b.{0,20}\bsent\b|\btexted\b/i, tools: /sms|text|message|whatsapp|imessage|send/i },
  { claim: /\b(called|phoned|dialed|dialled)\b|\bcall (was )?(placed|initiated|started|made)\b|\bplaced (a|the) call\b|\binitiated (a|the) call\b/i, tools: /call|phone|dial/i },
  { claim: /\b(paid|payment|charged|transferred|checkout|purchased|ordered)\b/i, tools: /pay|purchase|order|checkout|book|transfer|card/i },
  { claim: /\b(sent|sending)\b.{0,20}\bemail\b|\bemailed\b/i, tools: /email|gmail|send/i },
  { claim: /\b(booked|reserved)\b/i, tools: /book|reserv|calendar|appointment/i },
  { claim: /\b(posted|published|shared)\b/i, tools: /post|publish|share|slack|github|drive/i },
  // State changes on an account or a card, the shape the Dec 27 false done took.
  { claim: /\b(blocked|unblocked|froze|frozen|cancell?ed|closed|deleted|removed)\b/i, tools: /block|card|bank|cancel|close|delete|remove/i },
];

/** Sentences in the report that claim an external action with no tool result behind it. */
export function unsupportedClaims(text: string, results: ToolResult[] = [], claims: Claim[] = CLAIMS): string[] {
  const sentences = String(text ?? "").split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const out: string[] = [];
  for (const sentence of sentences) {
    for (const c of claims) {
      if (!c.claim.test(sentence)) continue;
      const backed = results.some((r) => toolSucceeded(r) && c.tools.test(r.name));
      if (!backed) out.push(sentence);
      break;
    }
  }
  return out;
}

/** The report without the sentences nothing backs, and what was dropped. */
export function stripUnsupportedClaims(text: string, results: ToolResult[] = []): { text: string; dropped: string[] } {
  const dropped = unsupportedClaims(text, results);
  if (!dropped.length) return { text, dropped };
  let kept = String(text ?? "");
  for (const sentence of dropped) kept = kept.replace(sentence, "").replace(/\n{2,}/g, "\n").trim();
  return { text: kept.trim(), dropped };
}

/**
 * The chat boundary, deliberately narrower than the autopilot's rule: only an
 * external action - an SMS, a call, a payment, a booking, a post, a blocked card -
 * and only when no tool result in that turn backs it. "Created" and "saved" are
 * left alone here on purpose: their writes have their own guard, and stripping a
 * legitimate sentence out of a conversation costs more than the sentence removes.
 * Deleting and closing are left out for the same reason.
 */
const EXTERNAL_CLAIMS: Claim[] = [
  { claim: /\b(sent|sending)\b.{0,20}\b(sms|text|message|whatsapp|dm)\b|\b(sms|text message)\b.{0,20}\bsent\b|\btexted\b/i, tools: /sms|text|message|whatsapp|imessage|send/i },
  { claim: /\b(called|phoned|dialed|dialled)\b|\bcall (was )?(placed|initiated|started|made)\b|\bplaced (a|the) call\b|\binitiated (a|the) call\b/i, tools: /call|phone|dial/i },
  { claim: /\b(paid|payment|charged|transferred|checkout|purchased|ordered)\b/i, tools: /pay|purchase|order|checkout|book|transfer|card/i },
  { claim: /\b(sent|sending)\b.{0,20}\bemail\b|\bemailed\b/i, tools: /email|gmail|send/i },
  { claim: /\b(booked|reserved)\b/i, tools: /book|reserv|calendar|appointment/i },
  { claim: /\b(posted|published|shared)\b/i, tools: /post|publish|share|slack|github|drive/i },
  { claim: /\b(blocked|unblocked|froze|frozen|cancell?ed)\b/i, tools: /block|card|bank|cancel/i },
];

export function unbackedExternalClaims(text: string, results: ToolResult[] = []): string[] {
  return unsupportedClaims(text, results, EXTERNAL_CLAIMS);
}

/**
 * Drops the sentences that carry a given phrase. The chat emits its "tools are
 * down, nothing was created or changed" line when it falls back to a text-only
 * model, and that fallback can happen after an earlier tool in the same turn did
 * run - on 2026-12-28 a report carried both that line and a verified call in the
 * same breath. When a tool result from the run succeeded, the line is stale and
 * goes; when nothing succeeded it stays, and the run counts as having done nothing.
 */
export function dropSentencesContaining(text: string, phrase: string): string {
  const full = phrase.trim();
  if (!full) return text;
  // The refusal is two sentences, so the whole phrase goes first; the second pass
  // catches a variant that only carries its opening words.
  const head = full.slice(0, 40);
  return String(text ?? "")
    .split(full).join(" ")
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => !sentence.includes(head))
    .join(" ")
    .replace(/\s{2,}/g, " ")
    .trim();
}
