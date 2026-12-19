import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getDb, type Db } from "@/lib/db";
import { ASK_CHAT_ID } from "@/lib/askChatId";

export const runtime = "nodejs";

/**
 * Per-user data API for the client hooks (tasks, notes, goals, knowledge, team).
 *
 * The browser never talks to the database. The client calls here; we
 * authenticate with the NextAuth session and always constrain queries to
 * `user_id = <session email>`, so a user can only ever touch their own rows.
 *
 * Status codes the client relies on:
 *   401 → not signed in            (client uses local storage)
 *   501 → database not configured  (client uses local storage)
 *   200 → handled server-side
 */

interface EntityCfg {
  table: string;
  order?: Array<{ col: string; asc?: boolean }>;
  /** Blocks POST — for entities that must only ever be created through their own gated flow (e.g. entitlement-checked). */
  noCreate?: boolean;
  /** When set, PATCH may only touch these columns — for entities whose other columns are entitlement-sensitive. */
  patchFields?: string[];
  /** POST replaces the row on this conflict target instead of failing on a repeat id. */
  upsertOn?: string;
  /** Columns a list read returns; a read with ?id= returns the whole row. For rows too big to list in full. */
  listColumns?: string;
}

const ENTITIES: Record<string, EntityCfg> = {
  tasks: { table: "tasks", order: [{ col: "created_at", asc: false }], listColumns: "id,title,description,status,priority,due_date,start_date,completed_at,created_at,updated_at,assignee,agent,workspace,autopilot_status,autopilot_at,source_type,source_link,source_detail,growth_pillar,rationale,tags,spoc,spoc_contact,date_given" },
  team_members: { table: "team_members" },
  notes: { table: "notes", order: [{ col: "pinned", asc: false }, { col: "updated_at", asc: false }] },
  goals: { table: "goals", order: [{ col: "created_at", asc: false }] },
  knowledge_docs: { table: "knowledge_docs", order: [{ col: "created_at", asc: false }] },
  expenses: { table: "expenses", order: [{ col: "spent_on", asc: false }, { col: "created_at", asc: false }] },
  music_tracks: { table: "music_tracks", order: [{ col: "created_at", asc: false }] },
  // Every feature's outputs (lib/generations.ts); listed without the output, opened one at a time.
  generations: { table: "generations", order: [{ col: "created_at", asc: false }], upsertOn: "user_id,id", listColumns: "id,app,tool,app_label,title,kind,input_text,created_at" },
  // One row per local day, re-saved as the day goes on.
  lifelog_days: { table: "lifelog_days", order: [{ col: "date", asc: false }], upsertOn: "user_id,id" },
  // Assistant chat history: listed without messages, opened one at a time.
  conversations: { table: "conversations", order: [{ col: "updated_at", asc: false }], upsertOn: "user_id,id", listColumns: "id,title,project_id,updated_at" },
  projects: { table: "projects", order: [{ col: "updated_at", asc: false }], upsertOn: "user_id,id" },
  // Synced from the iPhone photo library; thumbnails are read one row at a time.
  device_photos: { table: "device_photos", order: [{ col: "taken_at", asc: false }], upsertOn: "user_id,id", listColumns: "id,taken_at,width,height,lat,lon,favorite" },
  // Pause/resume/delete for automations (lib/automations.ts) and plain reminders —
  // listing with joined last-run status is server-computed at /api/automations.
  // Creation and any change to what fires (body/fire_at/recurrence) must go
  // through the chat tool's set_reminder handler, which enforces the free-tier
  // activeReminders cap and the Premium-only recurring gate — this route only
  // exposes the pause/resume toggle those entitlement checks don't apply to.
  reminders: { table: "reminders", order: [{ col: "fire_at", asc: true }], noCreate: true, patchFields: ["status"] },
  // ── Job Agent (all user-owned; RLS-backed) ──
  job_agent_profiles: { table: "job_agent_profiles", order: [{ col: "updated_at", asc: false }] },
  career_preferences: { table: "career_preferences", order: [{ col: "updated_at", asc: false }] },
  candidate_documents: { table: "candidate_documents", order: [{ col: "created_at", asc: false }] },
  candidate_facts: { table: "candidate_facts", order: [{ col: "created_at", asc: false }] },
  saved_jobs: { table: "saved_jobs", order: [{ col: "created_at", asc: false }] },
  job_matches: { table: "job_matches", order: [{ col: "created_at", asc: false }] },
  resume_documents: { table: "resume_documents", order: [{ col: "updated_at", asc: false }] },
  cover_letters: { table: "cover_letters", order: [{ col: "updated_at", asc: false }] },
  answer_library: { table: "answer_library", order: [{ col: "updated_at", asc: false }] },
  applications: { table: "applications", order: [{ col: "updated_at", asc: false }] },
  application_answers: { table: "application_answers", order: [{ col: "created_at", asc: false }] },
  application_events: { table: "application_events", order: [{ col: "created_at", asc: false }] },
  agent_runs: { table: "agent_runs", order: [{ col: "created_at", asc: false }] },
  job_agent_settings: { table: "job_agent_settings", order: [{ col: "updated_at", asc: false }] },
  job_agent_audit: { table: "job_agent_audit", order: [{ col: "created_at", asc: false }] },
};

type Ctx =
  | { ok: true; email: string; cfg: EntityCfg; sb: Db }
  | { ok: false; status: number; error: string };

async function resolve(entity: string): Promise<Ctx> {
  const cfg = ENTITIES[entity];
  if (!cfg) return { ok: false, status: 400, error: "Unknown entity" };
  const session = await getServerSession(authOptions);
  const email = session?.user?.email;
  if (!email) return { ok: false, status: 401, error: "Not authenticated" };
  const sb = getDb();
  if (!sb) return { ok: false, status: 501, error: "Storage not configured" };
  return { ok: true, email, cfg, sb };
}

function fail(c: Extract<Ctx, { ok: false }>) {
  return Response.json({ error: c.error }, { status: c.status });
}

// Client rows must never set their own user_id — it's always the session email.
function scrub(row: Record<string, unknown>, email: string) {
  const { user_id: _drop, ...rest } = row;
  // `id` is NOT NULL with no database default on these tables, so an insert that
  // does not bring one is rejected whole ("null value in column id"). The client
  // usually sends one, but nothing should depend on that.
  const id = typeof rest.id === "string" && rest.id ? rest.id : crypto.randomUUID();
  return { ...rest, id, user_id: email };
}

export async function GET(req: NextRequest, props: { params: Promise<{ entity: string }> }) {
  const params = await props.params;
  const c = await resolve(params.entity);
  if (!c.ok) return fail(c);
  const id = new URL(req.url).searchParams.get("id");
  let q = c.sb.from(c.cfg.table).select(id ? "*" : c.cfg.listColumns ?? "*").eq("user_id", c.email);
  if (id) q = q.eq("id", id);
  for (const o of c.cfg.order ?? []) q = q.order(o.col, { ascending: o.asc ?? true });
  const { data, error } = await q;
  if (error) {
    console.error(`data GET ${c.cfg.table}:`, error.message);
    return Response.json({ error: "Read failed" }, { status: 500 });
  }
  return Response.json({ rows: data ?? [] });
}

export async function POST(req: NextRequest, props: { params: Promise<{ entity: string }> }) {
  const params = await props.params;
  const c = await resolve(params.entity);
  if (!c.ok) return fail(c);
  if (c.cfg.noCreate) return Response.json({ error: "Not creatable via this route" }, { status: 403 });
  let body: unknown;
  try { body = await req.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const rows = Array.isArray(body) ? body : [body];
  if (rows.length === 0) return Response.json({ rows: [] });
  let scrubbed = rows.map((r) => scrub(r as Record<string, unknown>, c.email));
  if (c.cfg.table === "lifelog_days") scrubbed = await mergeStoredDays(c.sb, c.email, scrubbed);
  if (c.cfg.table === "conversations") scrubbed = await keepAskedQuestions(c.sb, c.email, scrubbed);
  const t = c.sb.from(c.cfg.table);
  const { data, error } = await (c.cfg.upsertOn ? t.upsert(scrubbed, { onConflict: c.cfg.upsertOn }) : t.insert(scrubbed)).select("*");
  if (error) {
    console.error(`data POST ${c.cfg.table}:`, error.message);
    return Response.json({ error: "Insert failed" }, { status: 500 });
  }
  return Response.json({ rows: data ?? [] });
}

export async function PATCH(req: NextRequest, props: { params: Promise<{ entity: string }> }) {
  const params = await props.params;
  const c = await resolve(params.entity);
  if (!c.ok) return fail(c);
  let body: { id?: string; patch?: Record<string, unknown> };
  try { body = await req.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (!body.id || !body.patch) return Response.json({ error: "id and patch required" }, { status: 400 });
  const { user_id: _drop, id: _dropId, ...patch } = body.patch;
  if (c.cfg.patchFields && Object.keys(patch).some((k) => !c.cfg.patchFields!.includes(k))) {
    return Response.json({ error: "Field not patchable via this route" }, { status: 403 });
  }
  const { error } = await c.sb.from(c.cfg.table).update(patch).eq("id", body.id).eq("user_id", c.email);
  if (error) {
    console.error(`data PATCH ${c.cfg.table}:`, error.message);
    return Response.json({ error: "Update failed" }, { status: 500 });
  }
  return Response.json({ ok: true });
}

export async function DELETE(req: NextRequest, props: { params: Promise<{ entity: string }> }) {
  const params = await props.params;
  const c = await resolve(params.entity);
  if (!c.ok) return fail(c);
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return Response.json({ error: "id required" }, { status: 400 });
  const { error } = await c.sb.from(c.cfg.table).delete().eq("id", id).eq("user_id", c.email);
  if (error) {
    console.error(`data DELETE ${c.cfg.table}:`, error.message);
    return Response.json({ error: "Delete failed" }, { status: 500 });
  }
  return Response.json({ ok: true });
}

type Row = Record<string, unknown>;
const unionById = (stored: unknown, incoming: unknown, order: string) => {
  const all = [...(Array.isArray(stored) ? stored : []), ...(Array.isArray(incoming) ? incoming : [])] as Row[];
  return [...new Map(all.map((x) => [String(x.id), x])).values()].sort((a, b) => Number(a[order] ?? 0) - Number(b[order] ?? 0));
};

// A day is written whole by each device, but other devices (the phone's
// service, the computer listener) add recordings to it on the server. Merging
// keeps theirs: recordings and diary entries from both sides are kept, and a
// device's empty timeline or summary never blanks the stored one.
async function mergeStoredDays<T extends Row>(sb: Db, email: string, days: T[]): Promise<T[]> {
  const ids = days.map((d) => String(d.id));
  const { data } = await sb.from("lifelog_days").select("id, segments, diary, events, summary").eq("user_id", email).in("id", ids);
  const stored = new Map(((data ?? []) as Row[]).map((r) => [String(r.id), r]));
  return days.map((d) => {
    const s = stored.get(String(d.id));
    if (!s) return d;
    return {
      ...d,
      segments: unionById(s.segments, d.segments, "startTs"),
      diary: unionById(s.diary, d.diary, "ts"),
      events: Array.isArray(d.events) && d.events.length ? d.events : s.events,
      summary: d.summary || s.summary,
    };
  });
}

// The "JARVIS needs you" chat gets questions added on the server while a
// device may have it open with an older copy; saving that copy must not drop
// them. Messages the device doesn't have are kept, after its own.
async function keepAskedQuestions<T extends Row>(sb: Db, email: string, chats: T[]): Promise<T[]> {
  const ask = chats.find((c) => c.id === ASK_CHAT_ID);
  if (!ask || !Array.isArray(ask.messages)) return chats;
  const { data } = await sb.from("conversations").select("messages").eq("user_id", email).eq("id", ASK_CHAT_ID).maybeSingle();
  const have = new Set((ask.messages as Row[]).map((m) => String(m.id)));
  const missing = (((data as { messages?: Row[] } | null)?.messages) ?? []).filter((m) => !have.has(String(m.id)));
  if (!missing.length) return chats;
  const merged = {
    ...ask,
    messages: [...(ask.messages as Row[]), ...missing],
    history: [...(Array.isArray(ask.history) ? ask.history : []), ...missing.map((m) => ({ role: m.role, content: m.content }))],
  };
  return chats.map((c) => (c === ask ? merged : c));
}
