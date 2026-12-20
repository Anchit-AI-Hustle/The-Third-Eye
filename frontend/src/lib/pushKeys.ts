import { generateVAPIDKeys } from "web-push";
import { encrypt, decrypt } from "@/lib/crypto";
import { getDb } from "@/lib/db";

// Web push needs a VAPID key pair. The pair is generated, not issued: it costs
// nothing and needs no account, so the deployment does not have to depend on
// someone remembering to set two variables in a dashboard. Environment
// variables still win when they are set; otherwise the pair lives in the
// database, with the private half encrypted by the app's own key.
export type VapidKeys = { publicKey: string; privateKey: string; source: "env" | "database" };

const ROW_ID = "vapid";

export async function resolveVapidKeys(): Promise<{ keys: VapidKeys | null; reason: string | null }> {
  const envPub = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const envPriv = process.env.VAPID_PRIVATE_KEY;
  if (envPub && envPriv) return { keys: { publicKey: envPub, privateKey: envPriv, source: "env" }, reason: null };

  const sb = getDb();
  if (!sb) return { keys: null, reason: "push needs the database and it is not configured" };

  const { data } = await sb.from("push_keys").select("public_key, private_key").eq("id", ROW_ID).maybeSingle();
  const row = data as { public_key?: string; private_key?: string } | null;
  if (row?.public_key && row.private_key) {
    const priv = decrypt(row.private_key);
    if (priv) return { keys: { publicKey: row.public_key, privateKey: priv, source: "database" }, reason: null };
    // The stored pair was written under a key this deployment no longer has.
    // Push is not worth a broken state: make a fresh pair and let the devices
    // re-subscribe, which the client does on its next load.
  }

  const made = generateVAPIDKeys();
  const enc = encrypt(made.privateKey);
  if (!enc) return { keys: null, reason: "a push key could not be stored securely (no encryption key on this deployment)" };
  const { error } = await sb.from("push_keys").upsert(
    { id: ROW_ID, public_key: made.publicKey, private_key: enc },
    { onConflict: "id" },
  );
  if (error) return { keys: null, reason: `the push key could not be saved (${error.message})` };
  return { keys: { publicKey: made.publicKey, privateKey: made.privateKey, source: "database" }, reason: null };
}

/** The public half, for the browser to subscribe with. */
export async function publicVapidKey(): Promise<string | null> {
  return (await resolveVapidKeys()).keys?.publicKey ?? null;
}
