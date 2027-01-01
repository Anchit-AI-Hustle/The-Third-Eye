import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { originFromRequest } from "@/lib/googleToken";
import {
  OAUTH_APPS,
  OAUTH_APP_IDS,
  deleteUserOAuthApp,
  isOAuthAppId,
  listUserOAuthApps,
  saveUserOAuthApp,
  serverOAuthApp,
} from "@/lib/oauthApps";

export const runtime = "nodejs";

// Lets a signed-in user inspect which OAuth apps are ready on this deployment
// and optionally save their own encrypted OAuth Client ID + Secret for any
// platform not yet configured globally on the server.
export async function GET(req: Request) {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const origin = originFromRequest(req);
  const userApps = await listUserOAuthApps(email);
  const apps = OAUTH_APP_IDS.map((id) => {
    const meta = OAUTH_APPS[id];
    const hasServer = !!serverOAuthApp(id);
    const hasUser = userApps.has(id);
    return {
      id,
      label: meta.label,
      source: hasServer ? "server" : hasUser ? "user" : "none",
      callbackUrl: `${origin}${meta.callbackPath}`,
      portalUrl: meta.portalUrl,
      hint: meta.hint,
      env: meta.env,
    };
  });
  return Response.json({ apps }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request) {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { app?: unknown; clientId?: unknown; clientSecret?: unknown } | null;
  if (!isOAuthAppId(body?.app)) return Response.json({ error: "Unknown OAuth platform." }, { status: 400 });
  const clientId = typeof body?.clientId === "string" ? body.clientId.trim() : "";
  const clientSecret = typeof body?.clientSecret === "string" ? body.clientSecret.trim() : "";
  if (!clientId || !clientSecret) return Response.json({ error: "Both Client ID and Client Secret are required." }, { status: 400 });
  if (clientId.length > 500 || clientSecret.length > 1000) return Response.json({ error: "Credential value is too long." }, { status: 400 });
  const ok = await saveUserOAuthApp(email, body.app, clientId, clientSecret);
  if (!ok) return Response.json({ error: "Could not save OAuth app credentials. Check database and TOKEN_ENCRYPTION_KEY." }, { status: 500 });
  return Response.json({ ok: true, app: body.app, source: "user" }, { headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(req: Request) {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { app?: unknown } | null;
  if (!isOAuthAppId(body?.app)) return Response.json({ error: "Unknown OAuth platform." }, { status: 400 });
  const ok = await deleteUserOAuthApp(email, body.app);
  return Response.json({ ok }, { headers: { "Cache-Control": "no-store" } });
}
