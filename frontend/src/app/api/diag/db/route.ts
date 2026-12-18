import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";
// Reports what the deployed Worker can and cannot do with its database, for the
// signed-in owner only. The password is never read or returned; host, port and
// role are enough to tell a wrong pooler from a wrong project.
//
// Temporary: it exists to diagnose the 500s every /api/data/* entity answers
// with in production, and comes out once the cause is fixed.
export const dynamic = "force-dynamic";

export async function GET() {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return Response.json({ error: "unauthenticated" }, { status: 401 });

  const raw = process.env.DATABASE_URL ?? "";
  let host = "", port = "", user = "", pooled = "";
  try {
    const u = new URL(raw);
    host = u.hostname;
    port = u.port;
    user = u.username;
    pooled = u.searchParams.get("pgbouncer") ?? "";
  } catch {
    host = raw ? "unparseable" : "unset";
  }

  const db = getDb();
  if (!db) return Response.json({ database: false, host, port, user }, { headers: { "Cache-Control": "no-store" } });

  const started = Date.now();
  const { data, error } = await db.from("tasks").select("id").eq("user_id", email).limit(1);
  return Response.json(
    {
      database: true,
      host,
      port,
      user,
      pooled,
      ms: Date.now() - started,
      ok: !error,
      rows: Array.isArray(data) ? data.length : null,
      code: error?.code ?? null,
      message: error ? String(error.message).slice(0, 200) : null,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
