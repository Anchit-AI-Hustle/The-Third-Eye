import type { NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { scrapeGmailForUser } from "@/lib/ingest";
import { cronAuthorized, connectedGoogleUsers } from "@/lib/cron";
import { ensureKeyProbe, probeState } from "@/lib/keyProbe";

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
  // ok means the job ran and finished, not that every user could be served: a
  // scan that did its work and found two connections it could not renew is not a
  // failed job, and a row that says failed every day is a row nobody reads. What
  // each user got goes in the detail as counts and ids, short enough that thirty
  // users fit without the string being cut mid-name.
  const failed = Object.entries(summary).filter(([, v]) => v && typeof v === "object" && "error" in (v as Record<string, unknown>)).map(([email]) => email);
  // A key rotation announces itself here on the next fire: the probe written at
  // deploy stops decrypting, or starts decrypting under a different candidate.
  const key = probeState(await ensureKeyProbe(sb));
  if (key && !key.decrypts) console.error("cron scrape-gmail: the key probe no longer decrypts - the encryption key changed");
  const detail = JSON.stringify({
    users: users.length,
    scanned: users.length - failed.length,
    failed: failed.length,
    failed_ids: failed,
    key: key ? { decrypts: key.decrypts, index: key.index, tokenKeySet: key.tokenKeySet } : "unavailable",
  });
  if (failed.length) console.error(`cron scrape-gmail: could not scan ${failed.join(", ")}`);
  if (row?.id) {
    await sb.from("cron_runs").update({ ok: key ? key.decrypts : true, ms: Date.now() - started, detail }).eq("id", row.id);
  }
  return Response.json({ users: users.length, summary });
}
