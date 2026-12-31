import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";

/**
 * Try a reminder again after it gave up.
 *
 * /api/data/reminders only patches `status`, because what fires and when must go
 * through the entitlement-checked chat handler. A reminder that stopped after
 * too many failed deliveries needs both the attempt count cleared and a fresh
 * fire time, so that lives here, scoped to the signed-in user's own row.
 */
export async function POST(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const session = await getServerSession(authOptions);
  const email = session?.user?.email;
  if (!email) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const sb = getDb();
  if (!sb) return Response.json({ error: "Storage not configured" }, { status: 501 });
  if (!id) return Response.json({ error: "id required" }, { status: 400 });

  const { error } = await sb
    .from("reminders")
    .update({ status: "pending", attempts: 0, fire_at: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", email);
  if (error) {
    console.error("reminder retry:", error.message);
    return Response.json({ error: "Could not retry that reminder" }, { status: 500 });
  }
  return Response.json({ ok: true });
}
