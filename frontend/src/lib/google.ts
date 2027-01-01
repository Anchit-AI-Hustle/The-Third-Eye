import { encodeMailHeader } from "@/lib/google/api";
// Server-side Google helpers for the cron dispatcher: exchange a stored refresh
// token for an access token, then send Gmail on the user's behalf.

// A refresh either yields a token or says why it did not. The "why" is what a
// failed digest or reminder puts on its notification row: a bare `failed` left
// whoever read it unable to tell a dead grant (the person must reconnect) from
// a bad key (we must fix the deployment).
export type RefreshResult = { token: string | null; reason: string | null };

/**
 * Google's refusal, in one line the person can act on.
 *
 * `invalid_grant` is the one that matters: the grant was revoked, expired or
 * issued to a different client, and no amount of retrying fixes it - the
 * account has to connect Google again.
 */
export function refreshRefusal(status: number, body: string): string {
  const code = body.match(/"error"\s*:\s*"([^"]+)"/)?.[1] ?? "";
  const detail = (body.match(/"error_description"\s*:\s*"([^"]+)"/)?.[1] ?? "")
    .replace(/\\\//g, "/")
    .replace(/\\"/g, '"')
    .trim();
  if (code === "invalid_grant" || /expired or revoked/i.test(detail)) {
    return `Google refused the stored grant (invalid_grant${detail ? `: ${detail}` : ""}) - this account has to reconnect Google`;
  }
  if (status === 401 || code === "invalid_client" || /unauthorized_client/i.test(code)) {
    return `Google rejected the deployment's OAuth client (${status}${code ? ` ${code}` : ""}) - the Google client id/secret need fixing, not the user`;
  }
  const said = detail || code || body.slice(0, 160).replace(/\s+/g, " ").trim();
  return `Google refused the token refresh (${status}${said ? `: ${said}` : ""})`;
}

export async function refreshAccessTokenDetailed(refreshToken: string): Promise<RefreshResult> {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return { token: null, reason: "the deployment has no Google client id/secret configured" };
  try {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });
    if (!res.ok) return { token: null, reason: refreshRefusal(res.status, await res.text().catch(() => "")) };
    const data = await res.json();
    if (!data.access_token) return { token: null, reason: "Google accepted the refresh but returned no access token" };
    return { token: data.access_token, reason: null };
  } catch (e) {
    return { token: null, reason: `Google's token endpoint could not be reached (${e instanceof Error ? e.message : String(e)})` };
  }
}

export async function accessTokenFromRefresh(refreshToken: string): Promise<string | null> {
  return (await refreshAccessTokenDetailed(refreshToken)).token;
}

/**
 * The address of the mailbox this token belongs to.
 *
 * Needed because the app's identity key is not always an email: under phone
 * sign-in it is an E.164 number, and the cron used it directly as the `To:` for
 * reminders and the daily digest, which produced messages addressed to
 * `+919876543210`. The recipient in those cases is the user's own mailbox, and we
 * are already holding a token for it, so the mailbox can say what it is called.
 */
export async function gmailAddressFor(accessToken: string): Promise<string | null> {
  try {
    const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { emailAddress?: string };
    return json.emailAddress ?? null;
  } catch {
    return null;
  }
}

export type SendResult = { ok: boolean; reason: string | null };

export async function sendGmail(
  accessToken: string,
  to: string,
  subject: string,
  html: string,
): Promise<boolean> {
  return (await sendGmailDetailed(accessToken, to, subject, html)).ok;
}

export async function sendGmailDetailed(
  accessToken: string,
  to: string,
  subject: string,
  html: string,
): Promise<SendResult> {
  const raw = [
    `To: ${to}`,
    `Subject: ${encodeMailHeader(subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/html; charset=utf-8",
    "",
    html,
  ].join("\r\n");
  const encoded = Buffer.from(raw).toString("base64url");
  try {
    const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ raw: encoded }),
    });
    if (res.ok) return { ok: true, reason: null };
    const body = await res.text().catch(() => "");
    const said = (body.match(/"message"\s*:\s*"([^"]{0,160})"/)?.[1] ?? body.slice(0, 160)).replace(/\s+/g, " ").trim();
    return { ok: false, reason: `Gmail refused the send (${res.status}${said ? `: ${said}` : ""})` };
  } catch (e) {
    return { ok: false, reason: `Gmail could not be reached (${e instanceof Error ? e.message : String(e)})` };
  }
}
