// Prove the actual requested scope list from Google's OAuth authorization URL.
// Google's visible consent-copy changes and may wrap or localize Calendar
// descriptions; it must not be treated as the authoritative scope identifier.
// OAuth client ID and scope names may be kept for internal audit, but never
// persist authorization URLs, one-time state parameters or codes.
export function parseGoogleAuthorizationRequest(value) {
  let url;
  try { url = value instanceof URL ? value : new URL(value); }
  catch { return null; }
  if (url.protocol !== "https:" || url.hostname !== "accounts.google.com")
    return null;
  const clientId = url.searchParams.get("client_id");
  const rawScopes = url.searchParams.get("scope");
  if (!clientId || !rawScopes) return null;
  const requestedScopes = [...new Set(rawScopes.split(/\s+/).filter(Boolean))];
  return { clientId, requestedScopes };
}

export function checkRequestedFeatureScopes(requestedScopes, requiredScopes) {
  const requested = new Set(requestedScopes ?? []);
  const missing = requiredScopes.filter((scope) => !requested.has(scope));
  return { valid: missing.length === 0, missing };
}

/**
 * At most a presentational hint about Google's changing consent text.
 * A missing hint MUST NOT override verified scope IDs from Google's
 * request or the backend's actual granted-scope result. The required
 * visual review checks the captured, genuine screen independently.
 */
export function consentTextHints(text) {
  const body = String(text ?? "");
  return {
    gmailRead: /(?:read|view|see)[^\r\n]{0,140}(?:gmail|email)|(?:gmail|email)[^\r\n]{0,140}(?:read|view|see)/i.test(body),
    gmailSend: /send[^\r\n]{0,140}(?:gmail|email)|(?:gmail|email)[^\r\n]{0,140}send/i.test(body),
    calendar: /calendar|events|schedule/i.test(body),
  };
}
