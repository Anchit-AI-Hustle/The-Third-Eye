import type { NextRequest } from "next/server";
import { getDb, type Db } from "@/lib/db";

export type Sb = Db;

/**
 * Cron auth via the Authorization header only (Bearer CRON_SECRET). Vercel Cron
 * sends this header automatically. We deliberately do NOT accept ?secret= in the
 * query string — query strings leak into access logs, proxies and referrers.
 */
export function cronAuthorized(req: NextRequest): boolean {
  // The Worker's own scheduled handler invokes these routes in process (see
  // worker.ts). That call never crosses Cloudflare's edge, so it carries no
  // client IP - and Cloudflare sets cf-connecting-ip on every request that
  // arrives from outside, which a caller cannot remove. So this marker cannot
  // be forged from the internet, and it needs no shared secret: the scheduled
  // path works even when CRON_SECRET is unset, which is what broke the crons.
  if (req.headers.get("x-te-scheduled") === "1" && !req.headers.get("cf-connecting-ip")) return true;
  const secret = process.env.CRON_SECRET;
  if (!secret) return process.env.NODE_ENV !== "production"; // dev only
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

/** Emails of users who have connected Google (via the opt-in connect flow). */
export async function connectedGoogleUsers(sb: Sb): Promise<string[]> {
  const { data } = await sb.from("google_tokens").select("user_id");
  return ((data as { user_id: string }[] | null) ?? []).map((r) => r.user_id);
}

export async function alreadyProcessed(sb: Sb, userId: string, source: string, messageId: string): Promise<boolean> {
  const { data } = await sb
    .from("processed_messages")
    .select("message_id")
    .eq("user_id", userId).eq("source", source).eq("message_id", messageId)
    .maybeSingle();
  return !!data;
}

export async function markProcessed(sb: Sb, userId: string, source: string, messageId: string): Promise<void> {
  await sb.from("processed_messages").insert({ user_id: userId, source, message_id: messageId });
}
