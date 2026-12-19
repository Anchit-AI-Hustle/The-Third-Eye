import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Temporary. One question per request, so the Worker never runs several socket
// timeouts at once and gets killed (that is what turned this route into a 1101
// HTML page): what does the application's own pool do on the build that is
// serving this request, and which configuration is present by name.
//
// Removed once the data API answers.

function envKeys(): string[] {
  return Object.keys(process.env)
    .filter((k) => /SUPABASE|DATABASE|POSTGRES|SERVICE|ANON|KEY|SECRET|CLOUDFLARE/i.test(k))
    .sort();
}

const timeout = (ms: number) =>
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout " + ms + "ms")), ms));

export async function GET() {
  try {
    const email = (await getServerSession(authOptions))?.user?.email;
    if (!email) return Response.json({ error: "unauthenticated" }, { status: 401 });

    const started = Date.now();
    const db = getDb();
    let result: Record<string, unknown>;
    if (!db) {
      result = { ok: false, message: "getDb() returned null: DATABASE_URL is not set" };
    } else {
      try {
        const q = Promise.resolve(db.from("tasks").select("*", { count: "exact" }).limit(1));
        const r = await Promise.race([q, timeout(3_000)]);
        result = { ok: !r.error, count: r.count, error: r.error ?? null };
      } catch (e) {
        const x = e as { message?: string; code?: string };
        result = { ok: false, code: x.code ?? "", message: String(x.message ?? e).slice(0, 300) };
      }
    }
    return Response.json(
      { buildMarker: "app-pool-only-v1", envKeys: envKeys(), ms: Date.now() - started, result },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    const x = e as { message?: string };
    return Response.json({ ok: false, message: String(x.message ?? e).slice(0, 300) }, { status: 500 });
  }
}
