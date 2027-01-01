import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { originFromRequest } from "@/lib/googleToken";
import { resolveOAuthApp } from "@/lib/oauthApps";
import { exchangeWhatsAppBusinessOAuth, saveWhatsAppBusinessConnection } from "@/lib/whatsappBusiness";

export const runtime = "nodejs";

const readCookie = (req: Request, name: string) =>
  req.headers
    .get("cookie")
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1);

export async function GET(req: Request) {
  const base = originFromRequest(req);
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return NextResponse.redirect(`${base}/auth/signin`);

  const back = (status: string) => {
    const r = NextResponse.redirect(`${base}/settings?tab=account&whatsapp=${status}`);
    r.cookies.delete("wa_connect_state");
    return r;
  };

  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cfg = await resolveOAuthApp(email, "meta");
  if (!cfg || !code || !state || readCookie(req, "wa_connect_state") !== state) {
    return back("error");
  }

  try {
    const conn = await exchangeWhatsAppBusinessOAuth(code, `${base}/api/connect/whatsapp/callback`, cfg);
    if (!conn) return back("no_account");
    const saved = await saveWhatsAppBusinessConnection(email, conn);
    return back(saved ? "connected" : "store_error");
  } catch (e) {
    console.error("whatsapp meta connect failed:", e instanceof Error ? e.message : e);
    return back("error");
  }
}
