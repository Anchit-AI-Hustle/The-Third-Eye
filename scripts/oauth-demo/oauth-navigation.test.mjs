import test from "node:test";
import assert from "node:assert/strict";
import {
  clickConnectAndObserveGoogle,
  clickConsentAndObserveApp,
  finishGoogleConsent,
  isApplicationSettings,
  isGoogleOAuthPage,
  safePageLocation,
} from "./oauth-navigation.mjs";

test("recognizes genuine Google HTTPS authorization host only", () => {
  assert.equal(isGoogleOAuthPage("https://accounts.google.com/signin/oauth/id?client_id=123"), true);
  assert.equal(isGoogleOAuthPage("https://accounts.google.com/o/oauth2/v2/auth"), true);
  assert.equal(isGoogleOAuthPage("http://accounts.google.com/signin/oauth/id"), false);
  assert.equal(isGoogleOAuthPage("https://accounts.google.com.evil.test/signin/oauth/id"), false);
  assert.equal(isGoogleOAuthPage("https://the-third-eye.anchit-tandon.com/settings"), false);
});

test("a click that throws after reaching Google is not a failed OAuth transition", async () => {
  let url = "https://the-third-eye.anchit-tandon.com/settings?tab=account";
  let waitForUrlCalls = 0;
  const page = {
    url: () => url,
    waitForURL: async () => { waitForUrlCalls++; },
  };
  const link = {
    click: async ({ noWaitAfter }) => {
      assert.equal(noWaitAfter, true);
      url = "https://accounts.google.com/signin/oauth/id?state=REDACT-ME&client_id=529553308976-abc";
      throw new Error("Page navigation interrupted click");
    },
  };
  const result = await clickConnectAndObserveGoogle(page, link);
  assert.deepEqual(result, { reachedGoogle: true, clickReportedError: true });
  assert.equal(waitForUrlCalls, 0);
});

test("the click may complete first and the navigation later", async () => {
  let url = "https://the-third-eye.anchit-tandon.com/settings?tab=account";
  const page = {
    url: () => url,
    waitForURL: async (predicate) => {
      url = "https://accounts.google.com/o/oauth2/v2/auth?client_id=529553308976-abc";
      assert.equal(predicate(new URL(url)), true);
    },
  };
  const link = { click: async () => {} };
  const result = await clickConnectAndObserveGoogle(page, link);
  assert.deepEqual(result, { reachedGoogle: true, clickReportedError: false });
});

test("a click failure without real Google navigation must stop with a redacted error", async () => {
  const page = {
    url: () => "https://the-third-eye.anchit-tandon.com/settings?connect=google_pending&state=secret",
    waitForURL: async () => { throw new Error("timeout"); },
  };
  const link = { click: async () => { throw new Error("not actionable"); } };
  await assert.rejects(
    clickConnectAndObserveGoogle(page, link),
    (error) => {
      assert.match(error.message, /did not open the genuine accounts\.google\.com/);
      assert.doesNotMatch(error.message, /state=secret|connect=google_pending/);
      return true;
    },
  );
});

test("OAuth URLs containing codes/state are never printed with their sensitive query", () => {
  const value = "https://accounts.google.com/signin/oauth/id?state=sensitive&code=abc#token";
  assert.equal(safePageLocation(value), "https://accounts.google.com/signin/oauth/id");
});

test("Google Allow can throw after the real app callback has already landed", async () => {
  let url = "https://accounts.google.com/signin/oauth/id";
  const page = {
    url: () => url,
    waitForURL: async () => { throw new Error("should not wait again"); },
  };
  const allow = { click: async () => {
    url = "https://the-third-eye.anchit-tandon.com/settings?connect=google_connected&state=hidden";
    throw new Error("navigation interrupted click");
  } };
  const result = await clickConsentAndObserveApp(page, allow,
    "https://the-third-eye.anchit-tandon.com");
  assert.deepEqual(result, { returnedToApp: true, clickReportedError: true });
});

test("Google Allow can complete before the app callback, which must be observed", async () => {
  const page = {
    url: () => "https://accounts.google.com/signin/oauth/id",
    waitForURL: async (pred) => assert.equal(pred(new URL("https://the-third-eye.anchit-tandon.com/settings?connect=google_connected")), true),
  };
  const result = await clickConsentAndObserveApp(page, { click: async () => {} },
    "https://the-third-eye.anchit-tandon.com");
  assert.equal(result.returnedToApp, true);
});

test("an unrelated or fake return URL cannot pass OAuth callback validation", async () => {
  assert.equal(isApplicationSettings("https://not-the-third-eye.anchit-tandon.com/settings", "https://the-third-eye.anchit-tandon.com"), false);
  assert.equal(isApplicationSettings("https://the-third-eye.anchit-tandon.com/settings", "https://the-third-eye.anchit-tandon.com"), true);
  const page = {
    url: () => "https://accounts.google.com/signin/oauth/id?code=SECRET",
    waitForURL: async () => { throw new Error("timeout"); },
  };
  await assert.rejects(clickConsentAndObserveApp(page, { click: async () => {} },
    "https://the-third-eye.anchit-tandon.com"),
    (error) => !error.message.includes("SECRET") && error.message.includes("did not return"));
});

test("self-navigates multiple genuine Continue and Allow pages until app callback", async () => {
  let url = "https://accounts.google.com/signin/oauth/id";
  let steps = 0;
  const locator = {
    waitFor: async () => {},
    click: async () => {
      steps++;
      if (steps === 1) url = "https://accounts.google.com/signin/oauth/id?part=second";
      if (steps === 2) {
        url = "https://the-third-eye.anchit-tandon.com/settings?connect=google_connected";
        throw new Error("navigation race during callback");
      }
    },
  };
  const page = {
    url: () => url,
    getByRole: () => ({ first: () => locator }),
    waitForURL: async () => { throw new Error("no direct return from first Continue"); },
  };
  const result = await finishGoogleConsent(page, "https://the-third-eye.anchit-tandon.com");
  assert.deepEqual(result, { returnedToApp: true, steps: 2 });
});

test("self-navigation refuses to claim consent on a non-Google or missing permission page", async () => {
  const page = {
    url: () => "https://phishing.example.com/permission",
    getByRole: () => ({ first: () => { throw new Error("should not click"); } }),
  };
  await assert.rejects(finishGoogleConsent(page,
    "https://the-third-eye.anchit-tandon.com"), /trusted Google authorization origin/);
});
