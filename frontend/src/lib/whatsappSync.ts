// Parses standard WhatsApp "Export chat" transcripts (.txt) from both iOS and
// Android so users can sync their WhatsApp conversations directly into JARVIS
// Knowledge for search, summaries, and task extraction — with zero server setup.

export interface ParsedWhatsAppMessage {
  timestamp: string;
  sender: string;
  text: string;
}

export interface ParsedWhatsAppChat {
  chatName: string;
  participants: string[];
  messageCount: number;
  dateRange: { start: string; end: string } | null;
  transcript: string;
}

// iOS format:     [18/12/26, 2:58:14 AM] Alice: Hello
// Android format: 18/12/2026, 14:58 - Alice: Hello  (or 12/18/26, 2:58 PM - Alice: Hello)
const IOS_LINE = /^\[(\d{1,4}[\/.\-]\d{1,2}[\/.\-]\d{2,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[APap][Mm])?)\]\s+([^:]+):\s*(.*)$/;
const ANDROID_LINE = /^(\d{1,4}[\/.\-]\d{1,2}[\/.\-]\d{2,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[APap][Mm])?)\s+[-–]\s+([^:]+):\s*(.*)$/;
const SYSTEM_NOISE = /(messages and calls are end-to-end encrypted|created group|added you|changed the subject|changed this group's icon|joined using this group's invite link|security code changed)/i;
const MEDIA_ONLY = /^(<media omitted>|image omitted|video omitted|audio omitted|sticker omitted|gif omitted|document omitted|this message was deleted|you deleted this message)$/i;

const MAX_TRANSCRIPT_CHARS = 80_000;

function stripMarks(line: string): string {
  return line.replace(/[\u200e\u200f\u202a-\u202e\ufeff]/g, "").replace(/\u202f/g, " ");
}

function cleanFileName(fileName?: string): string {
  if (!fileName) return "";
  return fileName
    .replace(/\.[^.]+$/, "")
    .replace(/^whatsapp chat with\s+/i, "")
    .replace(/^_chat$/i, "")
    .replace(/[_-]+/g, " ")
    .trim();
}

export function parseWhatsAppExport(raw: string, fileName?: string): ParsedWhatsAppChat {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const messages: ParsedWhatsAppMessage[] = [];

  for (const rawLine of lines) {
    const line = stripMarks(rawLine);
    const match = line.match(IOS_LINE) || line.match(ANDROID_LINE);
    if (match) {
      const [, timestamp, rawSender, rawText] = match;
      const sender = rawSender.trim();
      const text = rawText.trim();
      if (!text || SYSTEM_NOISE.test(text) || MEDIA_ONLY.test(text)) continue;
      messages.push({ timestamp: timestamp.trim(), sender, text });
    } else if (messages.length > 0 && line.trim()) {
      // Continuation line of the previous message
      const prev = messages[messages.length - 1];
      if (!SYSTEM_NOISE.test(line)) prev.text = `${prev.text}\n${line.trim()}`;
    }
  }

  const participants = [...new Set(messages.map((m) => m.sender))];
  const fromFile = cleanFileName(fileName);
  const chatName =
    fromFile ||
    (participants.length === 1
      ? participants[0]
      : participants.length > 1
        ? participants.slice(0, 3).join(", ")
        : "Synced Chat");

  const dateRange =
    messages.length > 0
      ? { start: messages[0].timestamp, end: messages[messages.length - 1].timestamp }
      : null;

  // Keep the most recent messages if the export is very large so JARVIS always
  // sees the latest context within storage and embedding budgets.
  const formatted: string[] = [];
  let totalChars = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const entry = `[${m.timestamp}] ${m.sender}: ${m.text}`;
    if (totalChars + entry.length + 1 > MAX_TRANSCRIPT_CHARS && formatted.length > 0) break;
    formatted.push(entry);
    totalChars += entry.length + 1;
  }
  formatted.reverse();

  const header = [
    `WhatsApp Chat: ${chatName}`,
    participants.length ? `Participants: ${participants.join(", ")}` : "",
    dateRange ? `Period: ${dateRange.start} to ${dateRange.end}` : "",
    `Messages synced: ${formatted.length}${formatted.length < messages.length ? ` (latest of ${messages.length})` : ""}`,
    "",
  ]
    .filter((v, i, arr) => v !== "" || i === arr.length - 1)
    .join("\n");

  const transcript = formatted.length
    ? `${header}${formatted.join("\n")}`
    : `${header}${stripMarks(raw).trim().slice(0, MAX_TRANSCRIPT_CHARS)}`;

  return {
    chatName,
    participants,
    messageCount: messages.length,
    dateRange,
    transcript,
  };
}
