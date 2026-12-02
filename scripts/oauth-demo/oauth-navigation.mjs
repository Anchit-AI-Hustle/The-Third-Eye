// Playwright sometimes reports a failed click when the same click has already
// navigated away from The Third Eye to Google's cross-origin OAuth UI.
// Treat successful Google navigation as the only proof; never retry the click.
export function isGoogleOAuthPage(value) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    return url.protocol === "https:" && url.hostname === "accounts.google.com";
  } catch {
    return false;
  }
}

export function safePageLocation(value) {
  try {
    const u = value instanceof URL ? value : new URL(value);
    // OAuth URLs can contain one-time codes, state, account selectors and tokens.
    // Never print query strings or hashes into terminal logs or crash reports.
    return `${u.origin}${u.pathname}`;
  } catch {
    return "(invalid page URL)";
  }
}

export async function clickConnectAndObserveGoogle(page, link, { timeoutMs = 30000 } = {}) {
  let clickError;
  try {
    // Do not await full Google page loads as part of clicking a link that
    // immediately leaves the origin; observe that navigation separately.
    await link.click({ noWaitAfter: true, timeout: 10000 });
  } catch (error) {
    clickError = error;
  }

  // The click may have thrown *after* Google was already reached.
  if (!isGoogleOAuthPage(page.url())) {
    try {
      await page.waitForURL((url) => isGoogleOAuthPage(url), {
        timeout: timeoutMs,
        waitUntil: "domcontentloaded",
      });
    } catch {
      const location = safePageLocation(page.url());
      throw new Error(
        `Connect Google did not open the genuine accounts.google.com OAuth page. Last page: ${location}. ` +
        (clickError ? "The click also failed before a successful navigation." : "The link did not navigate as expected.")
      );
    }
  }

  // The page is now on Google. Even if the click API threw during cross-origin
  // navigation, the intended transition has actually happened.
  return { reachedGoogle: true, clickReportedError: !!clickError };
}
