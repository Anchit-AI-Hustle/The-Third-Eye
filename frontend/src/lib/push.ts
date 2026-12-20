import { sendNotification, setVapidDetails } from "web-push";
import { getDb } from "@/lib/db";

let configured = false;

function ensureConfigured(): boolean {
  const pub = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || "mailto:admin@jarvis.app";
  if (!pub || !priv) return false;
  if (!configured) {
    setVapidDetails(subject, pub, priv);
    configured = true;
  }
  return true;
}

// A push that reaches nobody says why. The reminders table used to record only
// that nothing was delivered, which is indistinguishable from not trying.
export type PushResult = { ok: boolean; reason: string | null };

export async function sendPush(userId: string, title: string, body: string, url = "/assistant"): Promise<boolean> {
  return (await sendPushDetailed(userId, title, body, url)).ok;
}

export async function sendPushDetailed(userId: string, title: string, body: string, url = "/assistant"): Promise<PushResult> {
  if (!ensureConfigured()) return { ok: false, reason: "push is not configured on this deployment (no VAPID keys)" };
  const sb = getDb();
  if (!sb) return { ok: false, reason: "push needs the database and it is not configured" };
  const { data } = await sb.from("push_subscriptions").select("*").eq("user_id", userId);
  if (!data?.length) return { ok: false, reason: "this account has no push subscription" };

  const payload = JSON.stringify({ title, body, url });
  let anySent = false;
  await Promise.all(
    data.map(async (s) => {
      try {
        await sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          payload,
        );
        anySent = true;
      } catch (err: any) {
        // Prune dead subscriptions.
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          await sb.from("push_subscriptions").delete().eq("id", s.id);
        }
      }
    }),
  );
  return anySent
    ? { ok: true, reason: null }
    : { ok: false, reason: "every push subscription refused the notification" };
}
