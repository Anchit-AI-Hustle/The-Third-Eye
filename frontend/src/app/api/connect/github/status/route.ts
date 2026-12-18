import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getGithubAccessToken } from "@/lib/github";
import { appBaseUrl, originFromRequest } from "@/lib/googleToken";
import { OAUTH_APPS, resolveOAuthApp } from "@/lib/oauthApps";

export const runtime = "nodejs";

// Connected means GitHub still accepts the stored token, not just that one is
// on file: a revoked or expired token read "Connected" while every call failed.
export async function GET(req?: Request) {
  const session = await getServerSession(authOptions);
  const email = session?.user?.email;
  if (!email) return NextResponse.json({ connected: false }, { status: 401 });
  const [grant, oauth] = await Promise.all([
    getGithubAccessToken(email).catch(() => null),
    resolveOAuthApp(email, "github").catch(() => null),
  ]);
  const check = grant
    ? await fetch("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${grant.token}`, Accept: "application/vnd.github+json", "User-Agent": "the-third-eye" },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    : null;
  const expired = check?.status === 401;
  const origin = req ? originFromRequest(req) : appBaseUrl();
  return NextResponse.json(
    {
      connected: !!grant && !expired,
      expired,
      login: grant?.login ?? null,
      configured: !!oauth,
      oauthSource: oauth?.source ?? "none",
      callbackUrl: `${origin}${OAUTH_APPS.github.callbackPath}`,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
