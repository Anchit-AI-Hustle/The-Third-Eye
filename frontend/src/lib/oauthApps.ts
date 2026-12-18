import { getDb } from "@/lib/db";
import { decrypt, encrypt } from "@/lib/crypto";

// OAuth developer-app credentials (client ID + secret) for third-party
// connectors. Server environment variables always win when configured by the
// deployer; when they aren't set on the deployment yet, a signed-in user can
// save their own app's Client ID and Secret (encrypted in user_provider_keys)
// so OAuth sign-in works immediately without waiting for a server redeploy.

export type OAuthAppId = "github" | "meta" | "threads" | "x" | "linkedin" | "reddit";

export interface OAuthAppMeta {
  id: OAuthAppId;
  label: string;
  env: [string, string];
  callbackPath: string;
  portalUrl: string;
  hint: string;
}

export const OAUTH_APPS: Record<OAuthAppId, OAuthAppMeta> = {
  github: {
    id: "github",
    label: "GitHub",
    env: ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"],
    callbackPath: "/api/connect/github/callback",
    portalUrl: "https://github.com/settings/developers",
    hint: "Create a GitHub OAuth App and set the Authorization callback URL below.",
  },
  meta: {
    id: "meta",
    label: "Meta (Facebook, Instagram & WhatsApp)",
    env: ["META_APP_ID", "META_APP_SECRET"],
    callbackPath: "/api/connect/social/facebook/callback",
    portalUrl: "https://developers.facebook.com/apps/",
    hint: "Create a Meta App with Facebook Login for Business. Add both the Facebook callback URL and /api/connect/whatsapp/callback to Valid OAuth Redirect URIs.",
  },
  threads: {
    id: "threads",
    label: "Threads",
    env: ["THREADS_APP_ID", "THREADS_APP_SECRET"],
    callbackPath: "/api/connect/social/threads/callback",
    portalUrl: "https://developers.facebook.com/apps/",
    hint: "Add the Threads API use case in Meta Developers and whitelist the Redirect Callback URL below.",
  },
  x: {
    id: "x",
    label: "X (Twitter)",
    env: ["X_CLIENT_ID", "X_CLIENT_SECRET"],
    callbackPath: "/api/connect/social/x/callback",
    portalUrl: "https://developer.x.com/en/portal/dashboard",
    hint: "Enable OAuth 2.0 (Web App) in User authentication settings with Read and Write permissions.",
  },
  linkedin: {
    id: "linkedin",
    label: "LinkedIn",
    env: ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET"],
    callbackPath: "/api/connect/social/linkedin/callback",
    portalUrl: "https://www.linkedin.com/developers/apps",
    hint: "Add 'Sign In with LinkedIn using OpenID Connect' and 'Share on LinkedIn' products.",
  },
  reddit: {
    id: "reddit",
    label: "Reddit",
    env: ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET"],
    callbackPath: "/api/connect/social/reddit/callback",
    portalUrl: "https://www.reddit.com/prefs/apps",
    hint: "Create a 'web app' script/app and paste the Redirect URI below.",
  },
};

export const OAUTH_APP_IDS = Object.keys(OAUTH_APPS) as OAuthAppId[];

export function isOAuthAppId(v: unknown): v is OAuthAppId {
  return typeof v === "string" && OAUTH_APP_IDS.includes(v as OAuthAppId);
}

const storageKey = (app: OAuthAppId) => `oauth_app:${app}`;

export interface OAuthCredentials {
  id: string;
  secret: string;
  source: "server" | "user";
}

export function serverOAuthApp(app: OAuthAppId): OAuthCredentials | null {
  const [idEnv, secretEnv] = OAUTH_APPS[app].env;
  const id = process.env[idEnv]?.trim();
  const secret = process.env[secretEnv]?.trim();
  return id && secret ? { id, secret, source: "server" } : null;
}

export async function getUserOAuthApp(email: string, app: OAuthAppId): Promise<OAuthCredentials | null> {
  if (!email) return null;
  const db = getDb();
  if (!db || typeof db.from !== "function") return null;
  try {
    const { data } = await db
      .from("user_provider_keys")
      .select("key_enc")
      .eq("user_id", email)
      .eq("provider", storageKey(app))
      .maybeSingle();
    const enc = (data as { key_enc?: string } | null)?.key_enc;
    if (!enc) return null;
    const plain = decrypt(enc);
    if (!plain) return null;
    const parsed = JSON.parse(plain) as { id?: unknown; secret?: unknown };
    const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
    const secret = typeof parsed.secret === "string" ? parsed.secret.trim() : "";
    return id && secret ? { id, secret, source: "user" } : null;
  } catch {
    return null;
  }
}

/** Server env vars take precedence; falls back to this user's own saved OAuth app. */
export async function resolveOAuthApp(email: string | null | undefined, app: OAuthAppId): Promise<OAuthCredentials | null> {
  const server = serverOAuthApp(app);
  if (server) return server;
  if (!email) return null;
  return getUserOAuthApp(email, app);
}

export async function listUserOAuthApps(email: string): Promise<Set<OAuthAppId>> {
  const out = new Set<OAuthAppId>();
  if (!email) return out;
  const db = getDb();
  if (!db || typeof db.from !== "function") return out;
  try {
    const keys = OAUTH_APP_IDS.map(storageKey);
    const { data } = await db
      .from("user_provider_keys")
      .select("provider, key_enc")
      .eq("user_id", email)
      .in("provider", keys);
    for (const row of (data ?? []) as { provider?: string; key_enc?: string }[]) {
      if (!row.provider || !row.key_enc) continue;
      const appId = row.provider.replace(/^oauth_app:/, "");
      if (isOAuthAppId(appId) && decrypt(row.key_enc)) out.add(appId);
    }
  } catch {
    // Table not migrated or mock DB
  }
  return out;
}

export async function saveUserOAuthApp(email: string, app: OAuthAppId, clientId: string, clientSecret: string): Promise<boolean> {
  const id = clientId.trim();
  const secret = clientSecret.trim();
  if (!email || !id || !secret) return false;
  const db = getDb();
  if (!db) return false;
  const enc = encrypt(JSON.stringify({ id, secret }));
  if (!enc) return false;
  const { error } = await db.from("user_provider_keys").upsert(
    { user_id: email, provider: storageKey(app), key_enc: enc, updated_at: new Date().toISOString() },
    { onConflict: "user_id,provider" },
  );
  return !error;
}

export async function deleteUserOAuthApp(email: string, app: OAuthAppId): Promise<boolean> {
  if (!email) return false;
  const db = getDb();
  if (!db) return false;
  const { error } = await db
    .from("user_provider_keys")
    .delete()
    .eq("user_id", email)
    .eq("provider", storageKey(app));
  return !error;
}
