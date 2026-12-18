import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { appBaseUrl, originFromRequest } from "@/lib/googleToken";
import { OAUTH_APPS, listUserOAuthApps, serverOAuthApp } from "@/lib/oauthApps";
import { PLATFORMS, PROVIDERS, listAccounts, oauthAppForPlatform, removeAccount, type Platform } from "@/lib/social";

export const runtime = "nodejs";

// The person's social platforms: which can be connected here, and what is.
export async function GET(req?: Request) {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return Response.json({ error: "unauthenticated" }, { status: 401 });
  const origin = req ? originFromRequest(req) : appBaseUrl();
  const [accounts, userApps] = await Promise.all([listAccounts(email), listUserOAuthApps(email)]);
  return Response.json({
    platforms: PLATFORMS.map((p) => {
      const appId = oauthAppForPlatform(p);
      const meta = OAUTH_APPS[appId];
      const source = serverOAuthApp(appId) ? "server" : userApps.has(appId) ? "user" : "none";
      return {
        id: p,
        name: PROVIDERS[p].name,
        available: source !== "none",
        source,
        appId,
        callbackUrl: `${origin}${meta.callbackPath}`,
        portalUrl: meta.portalUrl,
        hint: meta.hint,
        accounts: accounts.filter((a) => a.platform === p).map((a) => ({ id: a.accountId, name: a.name })),
      };
    }),
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(req: Request) {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return Response.json({ error: "unauthenticated" }, { status: 401 });
  const b = (await req.json().catch(() => null)) as { platform?: string; account?: string } | null;
  if (!b?.platform || !PLATFORMS.includes(b.platform as Platform) || !b.account) return Response.json({ error: "platform and account required" }, { status: 400 });
  return Response.json({ ok: await removeAccount(email, b.platform as Platform, b.account) });
}
