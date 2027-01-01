// Whether a reply is allowed to say an action happened.
//
// Every record the assistant makes - a task, a reminder, a note, a goal, an
// automation - is made by a tool. A sentence saying it was made is only true
// when a tool returned a successful result for it in the same reply. Two paths
// used to break that rule: the text-only cascade (reached when every
// tool-capable provider is rate-limited) can write "Task X created and assigned
// to Anchit" for work that never ran, and a tool-capable model can answer in
// prose without calling anything at all.
//
// The reply is what the user acts on, so the check lives at the reply, not at
// the model: nothing that claims a write is sent unless a write tool came back
// successful in that turn. Pure functions, so the route and its tests share one
// definition of "claims a write".

/** Tools whose successful run means a record was actually written. */
const WRITE_ACTIONS: Record<string, string[] | "*"> = {
  manage_tasks: ["create", "update", "delete"],
  manage_notes: ["create", "update", "delete"],
  manage_goals: ["create", "update", "delete"],
  manage_expenses: ["add", "create", "update", "delete"],
  manage_reminders: ["set", "cancel"],
  manage_contacts: ["add", "create", "update", "delete"],
  manage_routines: ["add", "create", "update", "delete"],
  automate: ["schedule"],
  social_post: "*",
  request_feature: "*",
  save_file: "*",
  remember: "*",
  log_activity: "*",
  create_asset: "*",
  // Deliberately absent: communicate, manage_calendar, book_reservation, pay,
  // open_app, navigate. They hand the user a link or a draft to finish
  // themselves, so "sent"/"booked"/"added to your calendar" after one of them
  // is still a claim with nothing behind it.
};

/**
 * Whether this tool call, if it came back successful, wrote something the user
 * keeps. Actions a tool takes without one (a search, a list, a summary) do not
 * count: a reply may not say "created" because a list was read.
 */
export function isWriteCall(name: string, args: unknown): boolean {
  const allowed = WRITE_ACTIONS[name];
  if (!allowed) return false;
  if (allowed === "*") return true;
  const action = String((args as { action?: unknown } | null)?.action ?? "").toLowerCase();
  // A tool with write actions is only evidence when it named one of them; a
  // manage_tasks call with no action is a search.
  return allowed.includes(action);
}

/** Nouns for things the user keeps. */
const RECORD =
  /\b(task|to-?do|reminder|note|goal|expense|event|meeting|appointment|contact|routine|automation|file|message|e-?mail|conversation|record|entry|list)\b/i;

/** Verbs that assert something was carried out. */
const DONE_VERB =
  /\b(created|added|saved|scheduled|reminded|logged|recorded|booked|sent|posted|deleted|removed|cancell?ed|updated|changed|marked|completed|assigned|renamed|moved|set up|stored|wrote|set (?:a|the) reminder)\b/i;

/** Second-person reporting about the user's own records ("You completed 3 tasks"). */
const ABOUT_USER = /\byou\b/i;
const ABOUT_SELF = /\bI\b|\bI've\b|\bI have\b|\bI'd\b|\bme\b|\bmy\b/i;

/**
 * Sentences in `text` that assert the assistant carried out an action.
 *
 * "Task Follow up on the verification run created and assigned to Anchit." is
 * the shape that got through before: telegraphic, no "I", a record noun and a
 * completion verb. A sentence that only reports on the user's own records
 * ("You completed two tasks yesterday") is not a claim about the assistant.
 */
export function writeClaims(text: string): string[] {
  const claims: string[] = [];
  for (const raw of String(text ?? "").split(/(?<=[.!?])\s+|\n+/)) {
    const sentence = raw.trim();
    if (!sentence || !DONE_VERB.test(sentence)) continue;
    if (ABOUT_USER.test(sentence) && !ABOUT_SELF.test(sentence)) continue;
    if (RECORD.test(sentence) || ABOUT_SELF.test(sentence)) claims.push(sentence.slice(0, 200));
  }
  return claims;
}

/** True when the reply says an action was carried out. */
export function claimsRecordWrite(text: string): boolean {
  return writeClaims(text).length > 0;
}

/**
 * Whether the user's message asks for something to be made or changed, so a
 * reply has to come from a tool rather than from the model's own words.
 *
 * Deliberately narrow: it matches a write verb next to the kind of record it
 * writes, or a send verb, so "write me a poem" and "plan my week" (which the
 * text-only cascade can answer honestly) are not treated as actions.
 */
const WRITE_REQUEST = [
  // create/change/remove a record
  /\b(create|add|make|save|set|schedule|log|record|update|change|edit|rename|delete|remove|cancel|mark|complete|assign|move|file|start|open a)\b[^.!?\n]{0,50}\b(task|to-?do|reminder|note|goal|expense|event|meeting|appointment|contact|routine|automation|project|entry)\b/i,
  // remind me ...
  /\bremind me\b/i,
  // send something to someone
  /\b(send|shoot|fire off|post|dm)\b/i,
  /\b(e-?mail|mail|whatsapp|text)\b[^.!?\n]{0,30}\bto\b/i,
  // book, pay, automate
  /\bbook\b[^.!?\n]{0,40}\b(ride|cab|taxi|table|room|ticket|flight|appointment)\b/i,
  /\bpay\b[^.!?\n]{0,30}\b(₹|rs\.?|rupees|\d)/i,
  /\b(set up|create|schedule|add)\b[^.!?\n]{0,30}\bautomation\b/i,
];

// "How do I create a task?" is a question about the app, not a request to make
// one. "Can you create a task called X?" is a request, so only the explanatory
// openers are excluded.
const HOW_TO = /^(how|what|where|why|when|who|which|is|are|does|do)\b/i;

export function asksForRecordWrite(message: string): boolean {
  const text = String(message ?? "").trim();
  if (!text) return false;
  if (HOW_TO.test(text) && /\?\s*$/.test(text)) return false;
  return WRITE_REQUEST.some((re) => re.test(text));
}

/** Sent instead of a model reply when the turn cannot run tools and the user asked for an action. */
export const NO_ACTION_REPLY =
  "I couldn't do that: the tools that create and change things are down right now, so nothing was created or changed. Ask me again in a minute and I'll do it for real.";

/** Appended after streamed text that claimed an action nothing backed. */
export const NO_ACTION_CORRECTION =
  "**Correction:** that action didn't run - nothing was created, changed or sent. Ask me again and I'll do it for real.";
