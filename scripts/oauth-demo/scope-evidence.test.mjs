import test from "node:test";
import assert from "node:assert/strict";
import {
  parseGoogleAuthorizationRequest,
  checkRequestedFeatureScopes,
  consentTextHints,
} from "./scope-evidence.mjs";

const REQUIRED = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events.owned.readonly",
];

test("original Google authorization request proves all three feature-scope IDs", () => {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", "529553308976-abc.apps.googleusercontent.com");
  url.searchParams.set("scope", [...REQUIRED, "openid", "email", "profile"].join(" "));
  url.searchParams.set("state", "CONFIDENTIAL-STATE-DO-NOT-LOG");
  const found = parseGoogleAuthorizationRequest(url);
  assert.equal(found.clientId, "529553308976-abc.apps.googleusercontent.com");
  assert.equal(found.requestedScopes.length, 6);
  assert.equal(checkRequestedFeatureScopes(found.requestedScopes, REQUIRED).valid, true);
  assert.equal(JSON.stringify(found).includes("CONFIDENTIAL"), false);
});

test("a genuinely absent owned-Calendar scope fails, even if the DOM says Calendar", () => {
  const found = checkRequestedFeatureScopes(REQUIRED.slice(0, 2), REQUIRED);
  assert.equal(found.valid, false);
  assert.deepEqual(found.missing, [REQUIRED[2]]);
});

test("Google rephrasing the Calendar permission does not falsely negate a real scope", () => {
  // Reworded text may contain zero instances of the phrase 'calendars you own'.
  const hints = consentTextHints("Read the messages in your mailbox. Send messages as you. View the dates in my agenda.");
  assert.equal(hints.calendar, false);
  assert.equal(checkRequestedFeatureScopes(REQUIRED, REQUIRED).valid, true);
});

test("authorization must be on the real HTTPS Google domain", () => {
  const url = "https://accounts.google.com/o/oauth2/v2/auth?client_id=529553308976-X&scope=" + encodeURIComponent(REQUIRED.join(" "));
  assert.ok(parseGoogleAuthorizationRequest(url));
  assert.equal(parseGoogleAuthorizationRequest(url.replace("https://", "http://")), null);
  assert.equal(parseGoogleAuthorizationRequest(url.replace("accounts.google.com", "accounts.google.com.evil.example")), null);
  assert.equal(parseGoogleAuthorizationRequest("not a URL"), null);
});

test("repeated scope IDs are normalized and exact scope IDs are required", () => {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.searchParams.set("client_id", "529553308976-X");
  u.searchParams.set("scope", `${REQUIRED[0]} ${REQUIRED[0]} ${REQUIRED[1]} ${REQUIRED[2].replace(".owned.", ".")}`);
  const found = parseGoogleAuthorizationRequest(u);
  assert.equal(found.requestedScopes.length, 3);
  assert.deepEqual(checkRequestedFeatureScopes(found.requestedScopes, REQUIRED).missing, [REQUIRED[2]]);
});
