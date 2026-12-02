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

export function isApplicationSettings(value, appOrigin) {
  try {
    const u = value instanceof URL ? value : new URL(value);
    return u.protocol === "https:" && u.origin === new URL(appOrigin).origin &&
      u.pathname === "/settings";
  } catch { return false; }
}

export async function clickConsentAndObserveApp(page, button, appOrigin, { timeoutMs = 60000 } = {}) {
  let clickError;
  try {
    await button.click({ noWaitAfter: true, timeout: 10000 });
  } catch (error) {
    clickError = error;
  }
  if (!isApplicationSettings(page.url(), appOrigin)) {
    try {
      await page.waitForURL((url) => isApplicationSettings(url, appOrigin), {
        timeout: timeoutMs, waitUntil: "domcontentloaded",
      });
    } catch {
      throw new Error(
        `Google consent did not return to the application's Settings page. Last page: ${safePageLocation(page.url())}.` +
        (clickError ? " The consent click also reported an error." : "")
      );
    }
  }
  return { returnedToApp: true, clickReportedError: !!clickError };
}

/**
 * Google's consent UI can have more than one Continue/Allow page. Advance only
 * visible genuine Google buttons, capped at three actions. Observe the real
 * callback rather than trusting a click return value. No credentials, CAPTCHA,
 * or second-factor controls are automated.
 */
export async function finishGoogleConsent(page, appOrigin, { maxSteps = 3, returnWaitMs = 8000 } = {}) {
  for (let i = 0; i < maxSteps; i++) {
    if (isApplicationSettings(page.url(), appOrigin)) return { returnedToApp: true, steps: i };
    if (!isGoogleOAuthPage(page.url()))
      throw new Error(`Consent left the trusted Google authorization origin without reaching the app: ${safePageLocation(page.url())}`);
    const action = page.getByRole("button", { name: /^(Continue|Allow)$/ }).first();
    try { await action.waitFor({ state: "visible", timeout: 15000 }); }
    catch { throw new Error(`No visible Google Continue/Allow button at ${safePageLocation(page.url())}; this may require an interactive Google security challenge.`); }
    try { await action.click({ noWaitAfter: true, timeout: 10000 }); }
    catch {
      // Playwright can throw during the legitimate Google → app redirect.
      // Check the navigation rather than retrying the same action.
    }
    if (isApplicationSettings(page.url(), appOrigin))
      return { returnedToApp: true, steps: i + 1 };
    try {
      await page.waitForURL((url) => isApplicationSettings(url, appOrigin), {
        timeout: returnWaitMs, waitUntil: "domcontentloaded",
      });
    } catch { /* Google may have moved to its next legitimate consent page */ }
    if (isApplicationSettings(page.url(), appOrigin))
      return { returnedToApp: true, steps: i + 1 };
  }
  throw new Error(`Google consent did not return to the app after ${maxSteps} verified Continue/Allow steps. Last page: ${safePageLocation(page.url())}`);
}
