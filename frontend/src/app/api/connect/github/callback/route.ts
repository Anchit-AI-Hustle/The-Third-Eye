import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { originFromRequest } from "@/lib/googleToken";
import { storeGithubToken } from "@/lib/github";
import { resolveOAuthApp } from "@/lib/oauthApps";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const base = originFromRequest(req);
  const session = await getServerSession(authOptions);
  const email = session?.user?.email;
  if (!email) return NextResponse.redirect(`${base}/auth/signin`);

  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookieState = req.headers
    .get("cookie")
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith("gh_connect_state="))
    ?.split("=")[1];

  if (!code || !state || !cookieState || state !== cookieState) {
    return NextResponse.redirect(`${base}/settings?connect=github_error`);
  }

  const cfg = await resolveOAuthApp(email, "github");
  if (!cfg) {
    const fail = NextResponse.redirect(`${base}/settings?tab=account&connect=github_not_configured`);
    fail.cookies.delete("gh_connect_state");
    return fail;
  }

  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_id: cfg.id,
      client_secret: cfg.secret,
      code,
      redirect_uri: `${base}/api/connect/github/callback`,
    }),
  });
  const tok = (await res.json().catch(() => ({}))) as { access_token?: string };
  if (!res.ok || !tok.access_token) {
    const fail = NextResponse.redirect(`${base}/settings?connect=github_error`);
    fail.cookies.delete("gh_connect_state");
    return fail;
  }

  let login: string | null = null;
  try {
    const me = await fetch("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${tok.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "the-third-eye" },
    });
    if (me.ok) login = ((await me.json()) as { login?: string }).login ?? null;
  } catch { /* login is display-only */ }

  const stored = await storeGithubToken(email, tok.access_token, login);
  const done = NextResponse.redirect(`${base}/settings?connect=${stored ? "github_connected" : "github_store_error"}`);
  done.cookies.delete("gh_connect_state");
  return done;
}
