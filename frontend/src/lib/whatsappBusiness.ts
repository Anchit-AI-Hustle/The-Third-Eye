import { getDb } from "@/lib/db";
import { decrypt, encrypt } from "@/lib/crypto";

// Per-user WhatsApp Business Cloud API credentials obtained via Meta OAuth
// sign-in (/api/connect/whatsapp). Encrypted in user_provider_keys under
// "whatsapp_business" so users can sign in with Meta and use their own
// WhatsApp Business number directly in JARVIS without server-wide keys.

const PROVIDER_KEY = "whatsapp_business";
const GRAPH = "https://graph.facebook.com/v21.0";

export interface WhatsAppBusinessConnection {
  token: string;
  phoneNumberId: string;
  displayPhoneNumber: string;
  verifiedName: string | null;
  wabaId: string;
  connectedAt: string;
}

export interface WhatsAppBusinessSummary {
  displayPhoneNumber: string;
  verifiedName: string | null;
  connectedAt: string;
}

export async function getWhatsAppBusinessConnection(email: string | null | undefined): Promise<WhatsAppBusinessConnection | null> {
  if (!email) return null;
  const db = getDb();
  if (!db || typeof db.from !== "function") return null;
  try {
    const { data } = await db
      .from("user_provider_keys")
      .select("key_enc")
      .eq("user_id", email)
      .eq("provider", PROVIDER_KEY)
      .maybeSingle();
    const enc = (data as { key_enc?: string } | null)?.key_enc;
    if (!enc) return null;
    const plain = decrypt(enc);
    if (!plain) return null;
    const parsed = JSON.parse(plain) as Partial<WhatsAppBusinessConnection>;
    if (!parsed.token || !parsed.phoneNumberId || !parsed.wabaId) return null;
    return {
      token: parsed.token,
      phoneNumberId: parsed.phoneNumberId,
      displayPhoneNumber: parsed.displayPhoneNumber || parsed.phoneNumberId,
      verifiedName: parsed.verifiedName ?? null,
      wabaId: parsed.wabaId,
      connectedAt: parsed.connectedAt || new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export async function saveWhatsAppBusinessConnection(email: string, conn: WhatsAppBusinessConnection): Promise<boolean> {
  if (!email || !conn.token || !conn.phoneNumberId) return false;
  const db = getDb();
  if (!db) return false;
  const enc = encrypt(JSON.stringify(conn));
  if (!enc) return false;
  const { error } = await db.from("user_provider_keys").upsert(
    { user_id: email, provider: PROVIDER_KEY, key_enc: enc, updated_at: new Date().toISOString() },
    { onConflict: "user_id,provider" },
  );
  return !error;
}

export async function removeWhatsAppBusinessConnection(email: string): Promise<boolean> {
  if (!email) return false;
  const db = getDb();
  if (!db) return false;
  const { error } = await db
    .from("user_provider_keys")
    .delete()
    .eq("user_id", email)
    .eq("provider", PROVIDER_KEY);
  return !error;
}

async function graphJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || data.error) {
    const err = data.error as { message?: string } | string | undefined;
    const msg = typeof err === "string" ? err : err?.message ?? `HTTP ${res.status}`;
    throw new Error(String(msg).slice(0, 300));
  }
  return data;
}

interface RawPhone { id?: string; display_phone_number?: string; verified_name?: string }
interface RawWaba { id?: string; name?: string; phone_numbers?: { data?: RawPhone[] } }
interface RawBusiness {
  owned_whatsapp_business_accounts?: { data?: RawWaba[] };
  client_whatsapp_business_accounts?: { data?: RawWaba[] };
}

/**
 * Exchanges a Meta OAuth code for a long-lived user access token and locates
 * the first WhatsApp Business Account phone number accessible to the user.
 */
export async function exchangeWhatsAppBusinessOAuth(
  code: string,
  redirectUri: string,
  cfg: { id: string; secret: string },
): Promise<WhatsAppBusinessConnection | null> {
  const shortParams = new URLSearchParams({
    client_id: cfg.id,
    client_secret: cfg.secret,
    redirect_uri: redirectUri,
    code,
  });
  const shortTok = await graphJson(`${GRAPH}/oauth/access_token?${shortParams}`);
  const shortAccess = String(shortTok.access_token ?? "");
  if (!shortAccess) throw new Error("Meta did not return an access token.");

  const longParams = new URLSearchParams({
    grant_type: "fb_exchange_token",
    client_id: cfg.id,
    client_secret: cfg.secret,
    fb_exchange_token: shortAccess,
  });
  const longTok = await graphJson(`${GRAPH}/oauth/access_token?${longParams}`).catch(() => ({ access_token: shortAccess }));
  const token = String((longTok as { access_token?: string }).access_token || shortAccess);

  const fields = "id,name,owned_whatsapp_business_accounts{id,name,phone_numbers{id,display_phone_number,verified_name}},client_whatsapp_business_accounts{id,name,phone_numbers{id,display_phone_number,verified_name}}";
  const biz = await graphJson(`${GRAPH}/me/businesses?${new URLSearchParams({ fields, access_token: token })}`);
  const businesses = (biz.data as RawBusiness[] | undefined) ?? [];

  for (const b of businesses) {
    const wabas = [
      ...(b.owned_whatsapp_business_accounts?.data ?? []),
      ...(b.client_whatsapp_business_accounts?.data ?? []),
    ];
    for (const w of wabas) {
      const phone = w.phone_numbers?.data?.find((p) => p.id);
      if (w.id && phone?.id) {
        // Subscribe the WABA to this app's webhook best-effort so inbound replies work.
        await fetch(`${GRAPH}/${w.id}/subscribed_apps`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null);
        return {
          token,
          phoneNumberId: phone.id,
          displayPhoneNumber: phone.display_phone_number || phone.id,
          verifiedName: phone.verified_name ?? w.name ?? null,
          wabaId: w.id,
          connectedAt: new Date().toISOString(),
        };
      }
    }
  }
  return null;
}
