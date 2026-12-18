import { randomUUID } from "crypto";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { originFromRequest } from "@/lib/googleToken";
import { resolveOAuthApp } from "@/lib/oauthApps";
import { removeWhatsAppBusinessConnection } from "@/lib/whatsappBusiness";

export const runtime = "nodejs";

// Starts Meta OAuth sign-in for the user's own WhatsApp Business Account
// (WhatsApp Cloud API). Shares the Meta App credentials with Facebook/Instagram.
export async function GET(req: Request) {
  const base = originFromRequest(req);
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return NextResponse.redirect(`${base}/auth/signin`);

  const cfg = await resolveOAuthApp(email, "meta");
  if (!cfg) return NextResponse.redirect(`${base}/settings?tab=account&whatsapp=not_set_up`);

  const state = randomUUID();
  const params = new URLSearchParams({
    client_id: cfg.id,
    redirect_uri: `${base}/api/connect/whatsapp/callback`,
    response_type: "code",
    scope: "whatsapp_business_management,whatsapp_business_messaging,business_management",
    state,
  });

  const res = NextResponse.redirect(`https://www.facebook.com/v21.0/dialog/oauth?${params.toString()}`);
  res.cookies.set("wa_connect_state", state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 600,
    path: "/",
  });
  return res;
}

export async function DELETE() {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  const ok = await removeWhatsAppBusinessConnection(email);
  return NextResponse.json({ ok }, { headers: { "Cache-Control": "no-store" } });
}
