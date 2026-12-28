import type { NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { scrapeGmailForUser } from "@/lib/ingest";
import { cronAuthorized, connectedGoogleUsers } from "@/lib/cron";

export const runtime = "nodejs";
export const maxDuration = 60;

// Vercel Cron: scan each connected user's recent unread Gmail, extract tasks,
// and dual-write via the dedup/merge path. Opt-in — only runs for users who
// granted gmail.readonly through /api/connect/google.
//
// The scan does not dispatch the daily song: music is its own job in the same
// trigger, and calling it here dispatched the drop twice per fire.
export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) return new Response("Unauthorized", { status: 401 });
  const sb = getDb();
  if (!sb) return Response.json({ error: "Database not configured" }, { status: 501 });

  // The quarter-hour trigger carries this route all day; the scan itself is a
  // three-hourly job, so it runs only on the hour that is a multiple of three.
  const cron = req.headers.get("x-te-cron") ?? "";
  if (cron.startsWith("*/15")) {
    const now = new Date();
    if (now.getUTCHours() % 3 !== 2 || now.getUTCMinutes() > 5) {
      return Response.json({ skipped: "not the three-hourly scan slot" });
    }
  }
  const started = Date.now();
  // The row goes in before the work, not after it: an invocation that is killed
  // mid-scan leaves this row saying "started" and nothing else, which is the only
  // way to tell a cut-off scan from one that ran and found nothing.
  const { data: row } = await sb.from("cron_runs").insert({ job: "scrape-gmail", ok: false, ms: 0, detail: "started" }).select("id").maybeSingle();
  const users = await connectedGoogleUsers(sb);
  const summary: Record<string, unknown> = {};
  for (const email of users) {
    try {
      summary[email] = await scrapeGmailForUser(sb, email);
    } catch (e) {
      summary[email] = { error: e instanceof Error ? e.message : String(e) };
    }
  }
  // The scan used to leave no record at all, so a fire cut off before it looked the
  // same as one that found nothing, and its share of the invocation was unmeasurable.
  const failed = Object.values(summary).some((v) => v && typeof v === "object" && "error" in (v as Record<string, unknown>));
  if (row?.id) {
    await sb.from("cron_runs").update({
      ok: !failed,
      ms: Date.now() - started,
      detail: JSON.stringify({ users: users.length, summary }).slice(0, 500),
    }).eq("id", row.id);
  }
  return Response.json({ users: users.length, summary });
}
