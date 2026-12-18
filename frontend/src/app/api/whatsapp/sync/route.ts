import { randomUUID } from "crypto";
import { getServerSession } from "next-auth";
import type { NextRequest } from "next/server";
import { authOptions } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { cortexEnabled, ingestDocument } from "@/lib/cortex";
import { parseWhatsAppExport } from "@/lib/whatsappSync";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_BYTES = 4 * 1024 * 1024;
const TITLE_PREFIX = "WhatsApp: ";

export async function GET() {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const db = getDb();
  if (!db) return Response.json({ items: [] });

  const { data } = await db
    .from("knowledge_docs")
    .select("id, title, file_size_bytes, created_at")
    .eq("user_id", email)
    .like("title", `${TITLE_PREFIX}%`)
    .order("created_at", { ascending: false })
    .limit(25);

  const items = ((data ?? []) as { id: string; title: string; file_size_bytes?: number; created_at?: string }[]).map((r) => ({
    id: r.id,
    title: r.title.replace(/^WhatsApp:\s*/, ""),
    bytes: r.file_size_bytes ?? 0,
    createdAt: r.created_at ?? null,
  }));
  return Response.json({ items }, { headers: { "Cache-Control": "no-store" } });
}

// Syncs a WhatsApp exported chat (.txt upload or pasted transcript) into the
// user's private Knowledge base so JARVIS can search, summarize, and act on it.
export async function POST(req: NextRequest) {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const db = getDb();
  if (!db) return Response.json({ error: "Storage not configured" }, { status: 501 });

  let rawText = "";
  let chatLabel = "";
  const ct = req.headers.get("content-type") ?? "";
  if (ct.includes("multipart/form-data")) {
    const form = await req.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) return Response.json({ error: "Choose an exported WhatsApp .txt file." }, { status: 400 });
    if (file.size > MAX_BYTES) return Response.json({ error: "Chat export exceeds 4 MB. Export without media or split it." }, { status: 413 });
    rawText = await file.text();
    chatLabel = String(form?.get("name") || file.name || "");
  } else {
    const body = (await req.json().catch(() => null)) as { text?: unknown; name?: unknown } | null;
    rawText = typeof body?.text === "string" ? body.text : "";
    chatLabel = typeof body?.name === "string" ? body.name : "";
    if (Buffer.byteLength(rawText, "utf8") > MAX_BYTES) {
      return Response.json({ error: "Chat transcript exceeds 4 MB." }, { status: 413 });
    }
  }

  if (!rawText.trim()) return Response.json({ error: "WhatsApp chat text is empty." }, { status: 400 });

  const parsed = parseWhatsAppExport(rawText, chatLabel || undefined);
  const title = `${TITLE_PREFIX}${parsed.chatName}`.slice(0, 140);
  const id = randomUUID();
  const bytes = Buffer.byteLength(parsed.transcript, "utf8");

  // Replace any older sync of the exact same chat name so re-syncing stays fresh.
  await db.from("knowledge_docs").delete().eq("user_id", email).eq("title", title);
  const { error } = await db.from("knowledge_docs").insert({
    id,
    user_id: email,
    title,
    content: parsed.transcript,
    file_type: "whatsapp",
    file_size_bytes: bytes,
    chunk_count: 0,
    processing_status: "ready",
  });
  if (error) return Response.json({ error: "Couldn't save synced WhatsApp chat." }, { status: 500 });

  if (cortexEnabled()) {
    await ingestDocument(email, id, title, parsed.transcript).catch(() => null);
  }

  return Response.json(
    {
      ok: true,
      id,
      title: parsed.chatName,
      participants: parsed.participants,
      messageCount: parsed.messageCount,
      dateRange: parsed.dateRange,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function DELETE(req: NextRequest) {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const db = getDb();
  if (!db) return Response.json({ error: "Storage not configured" }, { status: 501 });
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return Response.json({ error: "id required" }, { status: 400 });
  const { error } = await db.from("knowledge_docs").delete().eq("user_id", email).eq("id", id).like("title", `${TITLE_PREFIX}%`);
  return Response.json({ ok: !error }, { headers: { "Cache-Control": "no-store" } });
}
