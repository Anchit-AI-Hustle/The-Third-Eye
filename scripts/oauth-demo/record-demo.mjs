#!/usr/bin/env node
// Records the Google OAuth verification demo for The Third Eye on a Mac:
// drives real Chrome through the live app, screen-records it with ffmpeg
// (the whole screen, so the address bar and client_id are in frame — a
// browser-only recording would crop them out), then adds spoken narration,
// burned-in captions and a zoom on the consent screen's address bar.
//
// From the repo root (installs, signs in once, then records):
//   TEST_EMAIL=you.test@gmail.com RECIPIENT=other@gmail.com npm run demo
// or the two halves: `npm run demo:setup`, then `npm run demo:record`.
//
// Needs: macOS, Google Chrome, `brew install ffmpeg`, and Terminal allowed under
// System Settings → Privacy & Security → Screen Recording. Any step the script
// cannot click on its own pauses and asks you to click it; the recording keeps
// running, so the take stays continuous. Passwords are only ever typed in
// `setup`, which is not recorded.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { chromium } from "playwright-core";
import { validEmail, readDemoSettings, resolveDemoSettings, saveDemoSettings } from "./demo-config.mjs";
import { clickConnectAndObserveGoogle, finishGoogleConsent, safePageLocation } from "./oauth-navigation.mjs";
import { parseSignalStats, usableCaptureFrame } from "./capture-quality.mjs";
import { parseGoogleAuthorizationRequest, checkRequestedFeatureScopes, consentTextHints } from "./scope-evidence.mjs";

const MODE = process.argv[2];
const AUTO = process.env.DEMO_AUTONOMOUS !== "0";
function foregroundChrome() {
  // macOS can keep Terminal in front after a Playwright tab switch. Activate
  // Chrome at the OS window level as well as calling page.bringToFront().
  if (process.platform !== "darwin") return;
  const activate = spawnSync("osascript", ["-e",
    'tell application "Google Chrome" to activate'], { encoding: "utf8" });
  if (activate.status !== 0) {
    log("macOS could not activate Chrome automatically. Verify Apple Events permissions if the captured display is wrong.");
    return;
  }
  const front = spawnSync("osascript", ["-e",
    'tell application "System Events" to get name of first application process whose frontmost is true'], { encoding: "utf8" });
  if (front.status === 0 && !/Google Chrome/i.test(front.stdout.trim())) {
    need(false, `Screen recording would show "${front.stdout.trim()}" rather than Google Chrome. Activate Chrome and check macOS automation/recording permissions.`);
  }
  if (front.status !== 0) log("macOS frontmost-window check unavailable; the FFmpeg capture and final MP4 still require visual QA.");
}
const APP = (process.env.APP_URL ?? "https://the-third-eye.anchit-tandon.com").replace(/\/$/, "");
let TEST_EMAIL = "";
let RECIPIENT = "";
let CALENDAR_EVENT = "";
const RUN_STARTED_MS = Date.now();
const RUN_TAG = new Date(RUN_STARTED_MS).toISOString().replace(/[:.]/g, "-");
const INBOX_SUBJECT = process.env.DEMO_INBOX_SUBJECT ?? `The Third Eye OAuth review evidence ${RUN_TAG}`;
const EXPECTED_CLIENT_PREFIX = process.env.EXPECTED_CLIENT_PREFIX ?? "529553308976-";
const REQUIRED_FEATURE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events.owned.readonly",
];
const VOICE = process.env.VOICE ?? "Samantha";
// Keep files beside this script, regardless of the shell working directory.
const OUT = resolve(process.env.OUT ?? join(dirname(fileURLToPath(import.meta.url)), "out"));
const PROFILE = process.env.PROFILE ?? join(homedir(), ".third-eye-demo-chrome");
const SETTINGS_PATH = join(PROFILE, "oauth-demo-settings.json");
// Address-bar region to enlarge on the consent screen, as fractions of the screen: x,y,w,h.
const ZOOM_BOX = (process.env.ZOOM_BOX ?? "0,0.03,0.6,0.09").split(",").map(Number);

const LINES = {
  intro: "This is The Third Eye, a personal assistant at the-third-eye dot anchit-tandon dot com. This video shows the OAuth consent flow and every Google permission the app uses: Gmail read-only, Gmail send, and read-only access to events on calendars I own.",
  signin: "The Third Eye signs users in with their Google identity. Gmail and Calendar access are requested separately, only when a user chooses Connect Google in Account and Connections.",
  connect: "In Settings, under Connections, I click Connect Google. This opens the OAuth consent screen under review.",
  clientId: "This is the live Google OAuth authorization for the Third Eye Google Cloud project 5 2 9 5 5 3 3 0 8 9 7 6. The video records the actual Google permission screen, not a mockup.",
  consent: "This is the actual Google authorization screen. The Third Eye requests Gmail read only, Gmail send, and read only events on calendars I own. I will approve the requested permissions here, then confirm which permissions Google actually granted after returning to the app.",
  connected: "Back in the app, Settings shows Google connected with the three permissions that were granted.",
  sourceMail: "To demonstrate Gmail reading with a reproducible test, the assistant has sent an action-item email to my own Google inbox. Here is that newly received message, including the task and its deadline.",
  scan: "Gmail read only powers the Task Tracker. Scan now reads this newly received email and turns the action item from its body into an actual task. Gmail metadata does not provide message bodies and cannot extract this task.",
  search: "gmail dot readonly also lets the Assistant search my mail when I ask. That uses Gmail search queries, which gmail dot metadata does not allow. The app never modifies or deletes mail, and it does not store message bodies.",
  sendAsk: "gmail dot send lets the Assistant send an email I ask for. It drafts the message and shows me the recipient, subject and body.",
  sendConfirm: "Nothing is sent until I press Confirm.",
  sent: "Here is the effect on my Google account. The message is now in my Gmail Sent folder, sent from my own address. The app also uses gmail dot send to email me reminders and a daily task briefing I switch on. gmail dot send is the narrowest scope that can send.",
  calendarSource: "Here is a genuine event in the test account Google Calendar. The event is created and displayed in Google Calendar itself. Next, The Third Eye reads the same event using its separate read only permission.",
  calendar: "calendar dot events dot owned dot readonly lets the Assistant answer questions about my schedule. It lists events on calendars I own, with titles, times and locations, which free busy data does not include. It is read-only. The app never creates, edits or deletes events.",
  revoke: "Users can disconnect at any time using this control. If they choose to disconnect, the app revokes the grant at Google and deletes the locally stored token. For this demonstration, I am leaving the test account connected so reviewers can inspect it. Thank you.",
};

const rl = createInterface({ input: process.stdin, output: process.stdout });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`\x1b[36m▶ ${m}\x1b[0m`);

function need(cond, msg) {
  if (!cond) throw new Error(`✗ ${msg}`);
}

async function launch() {
  return chromium.launchPersistentContext(PROFILE, {
    channel: "chrome",
    headless: false,
    viewport: null,
    // Playwright's default --no-sandbox puts a warning bar across every frame.
    chromiumSandbox: true,
    // Pre-granted so Chrome's site-permission prompts never cover the demo.
    permissions: ["microphone", "camera", "geolocation", "notifications"],
    // Google refuses sign-in in a browser that announces automation.
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--start-maximized", "--disable-blink-features=AutomationControlled", "--no-first-run", "--no-default-browser-check"],
  });
}

// ─── setup: sign in to Google once, by hand, off camera ─────────────────────

// Previous versions required TEST_EMAIL/RECIPIENT again on every run, despite
// setup having already completed. Store only these non-secret demo preferences
// in the private Chrome profile, not in the repository or a tracked .env.
async function emailFromExistingAppSession() {
  if (!existsSync(PROFILE)) return "";
  let context;
  try {
    context = await launch();
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(APP, { waitUntil: "domcontentloaded", timeout: 12000 });
    const response = await page.request.get(`${APP}/api/auth/session`, { timeout: 8000 });
    if (!response.ok()) return "";
    const account = (await response.json())?.user?.email;
    return validEmail(account) ? account.trim() : "";
  } catch {
    return "";
  } finally {
    await context?.close().catch(() => {});
  }
}

async function prepareDemoSettings({ requireCalendar = false } = {}) {
  const saved = readDemoSettings(SETTINGS_PATH);
  const defaults = resolveDemoSettings(process.env, saved);
  TEST_EMAIL = defaults.testEmail;
  RECIPIENT = defaults.recipient;
  CALENDAR_EVENT = defaults.calendarEvent;

  if (!TEST_EMAIL) {
    TEST_EMAIL = await emailFromExistingAppSession();
    if (TEST_EMAIL) {
      log(`Detected existing authenticated The Third Eye account: ${TEST_EMAIL}`);
      RECIPIENT = process.env.RECIPIENT?.trim() || TEST_EMAIL;
    }
  }
  if (!TEST_EMAIL) {
    TEST_EMAIL = (await rl.question("Google test account email (saved for future recordings): ")).trim();
    RECIPIENT = process.env.RECIPIENT?.trim() || TEST_EMAIL;
  }
  need(validEmail(TEST_EMAIL), "Enter a real Google test account email. You can also set TEST_EMAIL=your@gmail.com.");
  if (!RECIPIENT) RECIPIENT = TEST_EMAIL;
  need(validEmail(RECIPIENT), "RECIPIENT must be a real inbox, not an example.com placeholder.");

  if (requireCalendar && !CALENDAR_EVENT) {
    CALENDAR_EVENT = (await rl.question("Title of an existing test event visible on your Google Calendar this week: ")).trim();
  }
  if (requireCalendar) need(CALENDAR_EVENT.length >= 3,
    "Provide DEMO_EVENT_TITLE for an actual visible event on the test account's primary Google Calendar this week.");

  saveDemoSettings(SETTINGS_PATH, { testEmail: TEST_EMAIL, recipient: RECIPIENT, calendarEvent: CALENDAR_EVENT });
  log(`Demo account: ${TEST_EMAIL}; recipient: ${RECIPIENT}. Settings stored locally: ${SETTINGS_PATH}`);
}

async function setup() {
  await prepareDemoSettings();
  const ctx = await launch();
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto("https://accounts.google.com/");
  log(`Sign in to Google as ${TEST_EMAIL} in the Chrome window (password + any prompts).`);
  log("Use only the dedicated Google test account in this separate Chrome profile. Gmail and Calendar /u/0 must point to that account.");
  log("Do not revoke existing Google grants just for the recording: the app's Connect Google flow requests prompt=consent explicitly.");
  log("Use only the approved test account, and finish Google sign-in before continuing.");
  await rl.question("Press Enter here when done… ");
  await ctx.close();
  log(`Saved. Chrome profile: ${PROFILE}`);
  // An open readline keeps stdin alive, so `npm run demo` would never reach the record step.
  rl.close();
}

// ─── narration: rendered before recording so each line's length is known ────
function renderVoice() {
  need(spawnSync("which", ["say"]).status === 0, "macOS `say` not found — run this on a Mac.");
  const dir = join(OUT, "voice");
  mkdirSync(dir, { recursive: true });
  const dur = {};
  for (const [key, text] of Object.entries(LINES)) {
    const aiff = join(dir, `${key}.aiff`);
    spawnSync("say", ["-v", VOICE, "-r", "175", "-o", aiff, text], { stdio: "inherit" });
    const p = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", aiff], { encoding: "utf8" });
    dur[key] = Math.ceil(parseFloat(p.stdout) * 1000);
  }
  return dur;
}

function screenDevice() {
  const p = spawnSync("ffmpeg", ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""], { encoding: "utf8" });
  const m = (p.stderr ?? "").match(/\[(\d+)\] Capture screen 0/);
  need(m, "No screen capture device. Allow Terminal under Privacy & Security → Screen Recording, then reopen Terminal.");
  return process.env.SCREEN ?? m[1];
}

function startRecorder(file) {
  const device = screenDevice();
  log(`Starting FFmpeg screen capture from display ${device} → ${file}`);
  const ff = spawn("ffmpeg", ["-hide_banner", "-y", "-f", "avfoundation", "-capture_cursor", "1", "-framerate", "30",
    "-i", `${device}:none`, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p", file],
  { stdio: ["pipe", "ignore", "pipe"] });
  return new Promise((ok, fail) => {
    let started = false;
    let errors = "";
    ff.stderr.on("data", (d) => {
      const chunk = String(d);
      errors = (errors + chunk).slice(-8000);
      if (!started && /frame=\s*[1-9]\d*/.test(errors)) {
        started = true;
        log("FFmpeg reported captured frames (this alone does not prove that the screen is visible).");
        ok({ ff, t0: Date.now() });
      }
    });
    ff.on("error", (err) => { if (!started) fail(new Error(`Unable to start FFmpeg: ${err.message}`)); });
    ff.on("exit", (c) => {
      if (!started) fail(new Error(`FFmpeg exited ${c} before capturing a frame. Check macOS Screen Recording permission, display selection and FFmpeg:\n${errors}`));
    });
  });
}

async function stopRecorder(ff) {
  if (ff.exitCode !== null) return;
  const done = new Promise((resolve) => ff.once("exit", resolve));
  ff.stdin.write("q");
  await done;
}

function previewRecording(videoPath, previewPath) {
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=width,height,duration", "-of", "json", videoPath], { encoding: "utf8" });
  need(probe.status === 0, `Screen capture is not a playable video: ${probe.stderr || videoPath}`);
  const streams = JSON.parse(probe.stdout || "{}").streams ?? [];
  need(streams[0]?.width > 0 && streams[0]?.height > 0,
    "FFmpeg did not produce a playable display image. Check Screen Recording permissions.");
  const still = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", videoPath,
    "-frames:v", "1", previewPath], { encoding: "utf8" });
  need(still.status === 0 && existsSync(previewPath),
    `Could not extract a screen preview: ${still.stderr || "unknown ffmpeg error"}`);
  return previewPath;
}

function verifyCaptureQuality(videoPath) {
  const quality = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "info",
    "-i", videoPath, "-vf", "signalstats,metadata=mode=print",
    "-frames:v", "1", "-f", "null", "-"], { encoding: "utf8" });
  need(quality.status === 0, "Unable to inspect the screen-capture frame for blankness.");
  const stats = parseSignalStats(quality.stderr);
  need(usableCaptureFrame(stats),
    `Screen capture is black, blank or not measurable: ${JSON.stringify(stats)}. Check Terminal screen recording permission or SCREEN display index; no misleading video will be produced.`);
  return stats;
}

// ─── record ──────────────────────────────────────────────────────────────────
async function record() {
  need(existsSync(PROFILE), "Chrome demo profile is missing. Run npm run demo:setup once to sign in to Google.");
  await prepareDemoSettings({ requireCalendar: !AUTO });
  need(spawnSync("which", ["ffmpeg"]).status === 0, "Install ffmpeg: brew install ffmpeg");
  mkdirSync(OUT, { recursive: true });
  // Preserve the previous output rather than confusing it with this run.
  const finalPath = join(OUT, "the-third-eye-oauth-demo.mp4");
  if (existsSync(finalPath)) {
    const archive = join(OUT, `previous-demo-${RUN_TAG}.mp4`);
    renameSync(finalPath, archive);
    log(`Archived old video to ${archive}; a new final MP4 will exist only after this run passes.`);
  }
  // Autonomous runs discover or create an explicit disposable test event later,
  // through the real Google Calendar website. No Calendar write OAuth scope is added.
  if (!AUTO) need(CALENDAR_EVENT.trim().length >= 3,
    "Set DEMO_EVENT_TITLE to a current-week event on your primary Calendar.");
  log("Rendering narration…");
  const dur = renderVoice();

  const ctx = await launch();
  const app = ctx.pages()[0] ?? (await ctx.newPage());
  app.on("dialog", (d) => d.accept());
  await app.goto(APP);
  await sleep(1500);

  // The app's one-time "Activate Assistant" permissions dialog would cover the first scenes.
  try { await app.getByRole("button", { name: /^Skip$/ }).first().click({ timeout: 4000 }); } catch { /* already answered */ }

  // Fully automatic preflight: capture and inspect actual FFmpeg frames.
  // No Preview app is opened (which could otherwise cover Chrome while filming).
  await app.bringToFront();
  foregroundChrome();
  await sleep(1000);
  const warmupPath = join(OUT, "warmup.mp4");
  const warm = await startRecorder(warmupPath);
  log("FFmpeg is capturing the display; no macOS recording toolbar is expected.");
  await sleep(1600);
  await stopRecorder(warm.ff);
  const previewPath = previewRecording(warmupPath, join(OUT, "capture-preview.png"));
  const stats = verifyCaptureQuality(warmupPath);
  log(`Automatic capture preflight passed: ${previewPath} (luma ${stats.yavg.toFixed(1)}; range ${(stats.ymax - stats.ymin).toFixed(1)}).`);
  if (!AUTO) {
    spawnSync("open", [previewPath], { stdio: "ignore" });
    const approval = (await rl.question("Does the screenshot clearly show the correct Chrome tab? Type YES: ")).trim().toUpperCase();
    need(approval === "YES", "The capture preview was not approved.");
  }
  await app.bringToFront();
  foregroundChrome();
  await sleep(700);

  const raw = join(OUT, "raw.mp4");
  const { ff, t0 } = await startRecorder(raw);
  log(`RECORDING LIVE — full display is being written to ${raw}. Do not close the terminal.`);
  const timeline = [];
  const marks = {};
  const now = () => Date.now() - t0;
  const evidence = [];
  const mark = (scene, detail) => evidence.push({ scene, seconds: +(now() / 1000).toFixed(2), detail });
  const say = async (key) => {
    need(ff.exitCode === null, `FFmpeg stopped before scene "${key}". Partial recording: ${raw}`);
    timeline.push({ key, at: now() });
    await sleep(dur[key] + 400);
    need(ff.exitCode === null, `FFmpeg stopped during scene "${key}". Partial recording: ${raw}`);
  };

  // Never accept Enter in place of a required click: the previous recorder
  // continued filming even if the actual action never happened.
  const click = async (page, label, ...locs) => {
    for (const l of locs) {
      try {
        await l.first().waitFor({ state: "visible", timeout: 6000 });
        await l.first().click();
        return;
      } catch { /* test next supported selector */ }
    }
    const shot = join(OUT, `failed-click-${Date.now()}.png`);
    try { await page.screenshot({ path: shot }); } catch { /* page may be closed */ }
    throw new Error(`Could not click the required real UI action "${label}" at ${safePageLocation(page.url())}. Screenshot: ${shot}. Recording aborted instead of skipping evidence.`);
  };
  // For screens Google shows only sometimes (account chooser, re-consent).
  const maybe = async (loc, ms = 5000) => {
    try { await loc.first().waitFor({ state: "visible", timeout: ms }); await loc.first().click(); } catch { /* not shown */ }
  };
  const waitFor = async (page, label, loc, timeout = 45000) => {
    try {
      await loc.first().waitFor({ state: "visible", timeout });
    } catch {
      const shot = join(OUT, `failed-scene-${Date.now()}.png`);
      try { await page.screenshot({ path: shot }); } catch { /* page may be closed */ }
      throw new Error(`Required screen "${label}" did not appear at ${safePageLocation(page.url())}. Screenshot (local only): ${shot}. Recording stopped rather than fabricating evidence.`);
    }
  };
  const assertSignedIn = async () => {
    let observedEmail = "";
    for (let i = 0; i < 40; i++) {
      const response = await app.request.get(`${APP}/api/auth/session`).catch(() => null);
      if (response?.ok()) {
        const body = await response.json().catch(() => ({}));
        observedEmail = String(body?.user?.email ?? "").toLowerCase();
        if (observedEmail === TEST_EMAIL.toLowerCase()) return;
        if (observedEmail) throw new Error(`The app signed in as ${observedEmail}, but TEST_EMAIL is ${TEST_EMAIL}. Use the same Google test account in Chrome and the app.`);
      }
      await sleep(1500);
    }
    throw new Error(`The Third Eye Google sign-in never completed for ${TEST_EMAIL}. Finish the real sign-in in Chrome before recording consent. Current page: ${safePageLocation(app.url())}`);
  };
  const goAccountSettings = async () => {
    await app.goto(`${APP}/settings?tab=account`);
    const accountTab = app.getByRole("button", { name: /Account & Connections/i });
    await waitFor(app, "Account & Connections tab", accountTab, 20000);
    await accountTab.click();
    const googleCard = app.getByRole("heading", { name: "Google account" });
    await waitFor(app, "Google account connection card", googleCard, 20000);
    await googleCard.scrollIntoViewIfNeeded();
    return googleCard;
  };
  const ask = async (text) => {
    await app.goto(`${APP}/assistant`);
    const box = app.getByPlaceholder(/Ask The Third Eye|Message JARVIS|Or type here/);
    await waitFor(app, "Assistant message box", box);
    await box.click();
    await box.pressSequentially(text, { delay: 35 });
    await box.press("Enter");
  };

  try {
    // 1 — the app
    log("Scene 1: the app");
    await app.mouse.wheel(0, 900); await sleep(1200); await app.mouse.wheel(0, -900);
    await say("intro");

    // 2 — sign-in, identity only. Never pretend to demonstrate a sign-in
    // button if the real Chrome session is already authenticated.
    log("Scene 2: sign-in");
    const existing = await app.request.get(`${APP}/api/auth/session`).catch(() => null);
    const existingSession = existing?.ok() ? await existing.json().catch(() => ({})) : {};
    const existingEmail = String(existingSession?.user?.email ?? "").toLowerCase();
    if (existingEmail && existingEmail !== TEST_EMAIL.toLowerCase()) {
      throw new Error(`The current The Third Eye browser session belongs to ${existingEmail}, not TEST_EMAIL ${TEST_EMAIL}. Sign out of the app before capturing.`);
    }
    if (existingEmail === TEST_EMAIL.toLowerCase()) {
      log("Existing test-account session detected: showing authenticated account settings rather than clicking a nonexistent Sign in button.");
      await goAccountSettings();
    } else {
      await app.goto(`${APP}/auth/signin`);
      await click(app, "Continue with Google", app.getByRole("button", { name: /Continue with Google/ }));
      await maybe(app.getByText(TEST_EMAIL, { exact: false }));
      await maybe(app.getByRole("button", { name: /^(Continue|Allow)$/ }));
      await assertSignedIn();
    }
    await say("signin");
    // The app intentionally executes explicitly requested sends directly unless
    // "Ask before acting" is ON (frontend/src/lib/explicitRequest.ts). A review
    // video must visibly show a confirmation card BEFORE every Gmail send.
    const confirmationEnabled = await app.evaluate(() => {
      localStorage.setItem("jarvis_confirm_actions", "1");
      return localStorage.getItem("jarvis_confirm_actions") === "1";
    });
    need(confirmationEnabled, "Could not enable the real app's Ask before acting preference. A Gmail confirmation card must be shown for review.");
    log("Enabled the app's Ask before acting preference for this dedicated demo browser profile.");
    mark("app_identity", { account: TEST_EMAIL, preExistingSession: existingEmail === TEST_EMAIL.toLowerCase(), askBeforeActing: true });
    log(`Verified The Third Eye is signed in as ${TEST_EMAIL}.`);

    // 3 — the consent flow under review
    log("Scene 3: consent");
    await goAccountSettings();
    const statusBefore = await app.request.get(`${APP}/api/connect/google/status`);
    need(statusBefore.ok(), "Unable to read Google connector status before consent.");
    const gate = await statusBefore.json();
    need(gate.available !== false,
      `The test account ${TEST_EMAIL} is excluded by GOOGLE_CONNECT_USERS. Add the account to the production verification allowlist before recording.`);
    // /api/connect/google already forces prompt=consent, even for connected
    // accounts. Never revoke a working grant merely to demonstrate the flow.
    let observedOauthClientId = "";
    let observedRequestedScopes = [];
    app.on("request", (request) => {
      // Capture Google's *real* original authorization request before its
      // consent UI transitions to a URL without readable scope identifiers.
      const proof = parseGoogleAuthorizationRequest(request.url());
      if (proof?.clientId.startsWith(EXPECTED_CLIENT_PREFIX)) {
        observedOauthClientId = proof.clientId;
        observedRequestedScopes = proof.requestedScopes;
      }
    });
    await say("connect");
    const connectLink = app.getByRole("link", { name: /Connect Google|Reconnect/ });
    await waitFor(app, "Connect Google link", connectLink, 15000);
    const navigation = await clickConnectAndObserveGoogle(app, connectLink.first());
    log("Connect Google opened the real accounts.google.com authorization flow." +
      (navigation.clickReportedError ? " Playwright reported a navigation-race click error, but the verified Google page was reached." : ""));
    // Select the correct pre-authenticated Google account only on an actual
    // account chooser. Never click the displayed account email on a consent
    // screen, which could open an unrelated account management route.
    const chooserVisible = await app.getByText(/Choose an account|Select an account/i).first()
      .isVisible({ timeout: 3500 }).catch(() => false);
    if (chooserVisible) {
      await click(app, "Select the approved test account",
        app.getByText(TEST_EMAIL, { exact: false }));
    }
    const passwordPrompt = app.locator('input[type="password"], input[name="Passwd"]');
    if (await passwordPrompt.first().isVisible().catch(() => false)) {
      throw new Error("Google requires fresh account authentication. Sign in to the approved test account using npm run demo:setup, then rerun. Credentials and security challenges are never bypassed.");
    }
    // Unverified apps get Google's "hasn't verified this app" notice first: Advanced → Go to … (unsafe).
    if (await app.getByText(/hasn.t verified this app/i).first().isVisible({ timeout: 5000 }).catch(() => false)) {
      await click(app, "Advanced", app.getByText(/^Advanced$/));
      await click(app, "Go to the-third-eye… (unsafe)", app.getByText(/^Go to .*\(unsafe\)$/), app.getByRole("button", { name: /^Continue$/ }));
    }
    await waitFor(app, "the consent screen", app.getByText(/wants (access|additional access)|Select all|Send email on your behalf/i));
    // Preserve the original, genuine Google consent screen with the app name
    // before scrolling to its permission descriptions. Never fake the UI.
    await app.screenshot({ path: join(OUT, "evidence-google-consent-overview.png") });
    // Google's URL changes while it renders consent and may remove client_id.
    // Preserve the true OAuth authorization request before that navigation.
    const consentUrl = new URL(app.url());
    const directProof = parseGoogleAuthorizationRequest(consentUrl);
    const consentClientId = observedOauthClientId || directProof?.clientId;
    need(consentUrl.hostname === "accounts.google.com" && !!consentClientId?.startsWith(EXPECTED_CLIENT_PREFIX),
      "Consent proof missing: real accounts.google.com consent and the jarvis-anchit client ID must both be observed. Stop and correct OAuth configuration.");
    const scopesFromGoogle = observedRequestedScopes.length ? observedRequestedScopes : (directProof?.requestedScopes ?? []);
    const requestCheck = checkRequestedFeatureScopes(scopesFromGoogle, REQUIRED_FEATURE_SCOPES);
    need(requestCheck.valid,
      `The actual Google authorization request is missing required scope IDs: ${requestCheck.missing.join(", ") || "unavailable"}. Check live OAuth scope configuration before filming.`);
    log("Verified original Google authorization request, matching client ID and all three requested scope identifiers.");
    marks.zoomFrom = now();
    await say("clientId");
    marks.zoomTo = now();
    for (const t of [/See all|Show all|more services/i]) {
      const more = app.getByText(t);
      if (await more.first().isVisible().catch(() => false)) await more.first().click();
    }
    // Google's consent page lists the permissions below the fold; scroll so each is read on camera.
    await app.mouse.wheel(0, 500); await sleep(1500);
    const selectAll = app.getByRole("checkbox", { name: /Select all/i });
    if (await selectAll.first().isVisible().catch(() => false)) await selectAll.first().check();
    for (const t of [/View your email messages|Read.*email/i, /Send email on your behalf/i, /events on Google calendars you own|calendars you own/i]) {
      const line = app.getByText(t);
      if (await line.first().isVisible().catch(() => false)) { await line.first().scrollIntoViewIfNeeded(); await line.first().hover(); await sleep(2200); }
    }
    // Capture the genuine Google UI. Permission labels can be rephrased,
    // localized, wrapped across DOM elements or omitted on a re-consent screen.
    // Treat text as a visual-review hint, never as proof that the OAuth scope
    // itself is absent. The real requested and *granted* scope IDs are checked.
    const consentText = await app.locator("body").innerText();
    const visibleTextHints = consentTextHints(consentText);
    if (!visibleTextHints.gmailRead || !visibleTextHints.gmailSend || !visibleTextHints.calendar) {
      log("Google permission wording differs from the recorder's text hints. Continuing only because Google's requested scope IDs match; inspect the genuine consent capture for visual approval.");
    }
    await app.screenshot({ path: join(OUT, "evidence-google-consent.png") });
    mark("oauth_consent", {
      clientId: consentClientId,
      scopes: scopesFromGoogle.filter((scope) => REQUIRED_FEATURE_SCOPES.includes(scope)),
      visibleTextHints,
      manualVisualReviewRequired: true,
    });
    await say("consent");
    const consentReturn = await finishGoogleConsent(app, APP);
    log(`Real Google consent returned to the application after ${consentReturn.steps} confirmed Google Continue/Allow step(s).`);
    // Verify the actual backend grant, not just a success banner or a page redirect.
    const statusRes = await app.request.get(`${APP}/api/connect/google/status`);
    need(statusRes.ok(), "Cannot read Google connection status after consent.");
    const status = await statusRes.json();
    const missingScopes = REQUIRED_FEATURE_SCOPES.filter((s) => !status.scopes?.includes(s));
    need(status.connected && missingScopes.length === 0,
      `Google did not save a usable grant for all three scopes. Missing: ${missingScopes.join(", ") || "none"}; reason: ${status.problem ?? "unknown"}`);
    log("Verified all three Google scopes are granted and the refresh token is usable.");
    mark("oauth_granted", { scopes: status.scopes, connected: status.connected });
    // Exact match: the "Google connected successfully" banner alone doesn't prove the grant was saved.
    await waitFor(app, "Connected", app.getByText("Connected", { exact: true }));
    await app.getByRole("heading", { name: "Google account" }).scrollIntoViewIfNeeded().catch(() => {});
    await say("connected");

    // 4 — create a CURRENT-RUN Gmail fixture using the app's real gmail.send
    // permission, then demonstrate gmail.readonly on that exact message.
    // No stale Q3-report mail or manual test-message setup is required.
    log("Scene 4: create test email and Gmail read-only proof");
    await ask(`Send an email to ${TEST_EMAIL} with subject "${INBOX_SUBJECT}" and this body: "Please complete and submit the OAuth review evidence by tomorrow. This is a test task for the Google permission review."`);
    await waitFor(app, "confirm the test email to the source Gmail account",
      app.getByText("Confirm before I act"), 60000);
    await say("sendAsk");
    await say("sendConfirm");
    await click(app, "Confirm test email", app.getByRole("button", { name: /Confirm & do it/ }));
    const mail = await ctx.newPage();
    await mail.goto("https://mail.google.com/mail/u/0/#sent");
    const fixtureSent = mail.locator("tr.zA").filter({ hasText: INBOX_SUBJECT });
    await waitFor(mail, "the newly sent test email in the source Gmail Sent folder", fixtureSent, 60000);
    await fixtureSent.first().click();
    mark("gmail_send", { subject: INBOX_SUBJECT, recipient: TEST_EMAIL, purpose: "fresh Gmail read-only fixture" });
    await mail.screenshot({ path: join(OUT, "evidence-gmail-fixture-sent.png") });
    await mail.goto(`https://mail.google.com/mail/u/0/#search/${encodeURIComponent(`subject:"${INBOX_SUBJECT}" in:inbox`)}`);
    const row = mail.locator("tr.zA").filter({ hasText: INBOX_SUBJECT });
    await waitFor(mail, "the newly delivered source-account inbox message", row, 60000);
    await row.first().click();
    await say("sourceMail");
    await click(mail, "Mark as unread", mail.getByRole("button", { name: /Mark as unread/i }));
    await app.bringToFront();
    await app.goto(`${APP}/tasks`);
    const panel = app.getByText("Live Capture & Sources");
    await waitFor(app, "Live Capture & Sources", panel);
    if (!(await app.getByRole("button", { name: /Scan now/ }).first().isVisible().catch(() => false))) await panel.first().click();
    await click(app, "Scan now", app.getByRole("button", { name: /Scan now/ }));
    const successfulScan = app.getByText(/Gmail: [1-9]\d* new/);
    await successfulScan.first().waitFor({ state: "visible", timeout: 45000 });
    log("Verified the test Gmail inbox produced at least one new task.");
    const taskExpected = process.env.DEMO_TASK_TEXT?.trim() || "OAuth review evidence";
    await waitFor(app, `extracted task containing "${taskExpected}"`,
      app.getByText(taskExpected, { exact: false }), 45000);
    mark("gmail_read", { subject: INBOX_SUBJECT, result: await successfulScan.first().innerText() });
    await app.screenshot({ path: join(OUT, "evidence-gmail-task.png") });
    await say("scan");
    await app.mouse.wheel(0, 600); await sleep(2500);
    await ask(`Do I have any email about ${INBOX_SUBJECT}? Summarise it.`);
    await sleep(4000);
    await say("search");

    // 5 — gmail.send, then the Sent folder as proof in the account
    log("Scene 5: gmail.send");
    const sendSubject = `The Third Eye OAuth verification send ${RUN_TAG}`;
    await ask(`Email ${RECIPIENT} with subject "${sendSubject}" saying this is an authorized Google OAuth verification test message.`);
    await waitFor(app, "the Confirm card", app.getByText("Confirm before I act"));
    await say("sendAsk");
    await say("sendConfirm");
    await click(app, "Confirm & do it", app.getByRole("button", { name: /Confirm & do it/ }));
    await sleep(5000);
    await mail.bringToFront();
    await mail.goto("https://mail.google.com/mail/u/0/#sent");
    const sentRow = mail.locator("tr.zA").filter({ hasText: sendSubject });
    await sentRow.first().waitFor({ state: "visible", timeout: 30000 });
    await sentRow.first().click();
    log("Verified a message with the unique current-run subject in the source Google account Sent folder.");
    mark("gmail_send", { subject: sendSubject, recipient: RECIPIENT });
    await mail.screenshot({ path: join(OUT, "evidence-gmail-sent.png") });
    await say("sent");

    // 6 — calendar.events.owned.readonly, fully self-navigated.
    log("Scene 6: Calendar owned-event read");
    await mail.goto("https://calendar.google.com/calendar/u/0/r/week", { waitUntil: "domcontentloaded" });
    await waitFor(mail, "the real Google Calendar week view", mail.locator("body"), 30000);
    await sleep(2200);

    let eventTitle = CALENDAR_EVENT.trim();
    let calendarText = await mail.locator("body").innerText();
    if (!eventTitle || !calendarText.toLowerCase().includes(eventTitle.toLowerCase())) {
      // A previously saved event may belong to an old week. In autonomous mode
      // create a clearly labeled throwaway event in the test account's calendar
      // using Google's first-party UI; the app itself still only READS events.
      need(AUTO, `Calendar event "${eventTitle}" is not visible in this week. Set DEMO_EVENT_TITLE or use autonomous mode.`);
      eventTitle = `The Third Eye OAuth review test ${RUN_TAG}`;
      log(`Creating a current-week Google Calendar test fixture in the authorized test account: ${eventTitle}`);
      const create = mail.getByRole("button", { name: /^Create$/i })
        .or(mail.getByRole("button", { name: /Create event/i }));
      await click(mail, "Google Calendar Create", create);
      const eventChoice = mail.getByRole("menuitem", { name: /^Event$/i })
        .or(mail.getByText(/^Event$/));
      if (await eventChoice.first().isVisible().catch(() => false))
        await click(mail, "Calendar Event option", eventChoice);
      const titleInput = mail.getByRole("textbox", { name: /title|event name/i })
        .or(mail.getByPlaceholder(/Add title|Title/i));
      await waitFor(mail, "new Calendar event title field", titleInput, 20000);
      await titleInput.first().fill(eventTitle);
      await click(mail, "Save test Calendar event", mail.getByRole("button", { name: /^Save$/i }));
      // Wait for the actual source Calendar to render it before claiming it.
      await waitFor(mail, "newly created Calendar event", mail.getByText(eventTitle, { exact: false }), 30000);
      CALENDAR_EVENT = eventTitle;
      saveDemoSettings(SETTINGS_PATH, { testEmail: TEST_EMAIL, recipient: RECIPIENT, calendarEvent: CALENDAR_EVENT });
    }
    calendarText = await mail.locator("body").innerText();
    need(calendarText.toLowerCase().includes(eventTitle.toLowerCase()),
      `Google Calendar did not visibly display real test event "${eventTitle}".`);
    await mail.screenshot({ path: join(OUT, "evidence-calendar-source.png") });
    await say("calendarSource");
    await app.bringToFront();
    foregroundChrome();
    await ask("What's on my calendar this week? Include the exact event titles.");
    await waitFor(app, `Assistant read-only Calendar result containing "${eventTitle}"`,
      app.getByText(eventTitle, { exact: false }), 60000);
    mark("calendar_read", { eventTitle });
    await app.screenshot({ path: join(OUT, "evidence-calendar-assistant.png") });
    await say("calendar");

    // 7 — show user control without revoking a real account during review.
    log("Scene 7: disconnect control");
    await goAccountSettings();
    await waitFor(app, "Disconnect control", app.getByRole("button", { name: /^Disconnect$/ }), 20000);
    await say("revoke");
  } catch (err) {
    // Preserve an on-device screenshot of the actual failed scene. Do not upload
    // OAuth query parameters, account cookies, or other secrets to GitHub.
    const shot = join(OUT, `failed-autonomous-step-${Date.now()}.png`);
    try { await app.screenshot({ path: shot }); } catch { /* browser may have closed */ }
    log(`Autonomous run stopped without publishing a final video. Raw capture and local diagnostic: ${raw}, ${shot}`);
    throw err;
  } finally {
    await stopRecorder(ff);
    log(`Partial or full raw capture saved to: ${raw}`);
    await ctx.close();
    rl.close();
  }

  writeFileSync(join(OUT, "timeline.json"), JSON.stringify({ timeline, marks, evidence }, null, 2));
  writeFileSync(join(OUT, "evidence-manifest.json"), JSON.stringify({ runTag: RUN_TAG, startedAt: new Date(RUN_STARTED_MS).toISOString(), generatedAt: new Date().toISOString(), app: APP, expectedScopes: REQUIRED_FEATURE_SCOPES, evidence }, null, 2));
  need(evidence.some((e) => e.scene === "oauth_consent") && evidence.some((e) => e.scene === "gmail_read") && evidence.some((e) => e.scene === "gmail_send") && evidence.some((e) => e.scene === "calendar_read"), "Required OAuth verification evidence is incomplete. Final video will not be assembled.");
  assemble(timeline, marks);
}

// ─── assembly: narration, captions, address-bar zoom ────────────────────────
const srtTime = (ms) => {
  const h = String(Math.floor(ms / 3600000)).padStart(2, "0");
  const m = String(Math.floor(ms / 60000) % 60).padStart(2, "0");
  const s = String(Math.floor(ms / 1000) % 60).padStart(2, "0");
  return `${h}:${m}:${s},${String(ms % 1000).padStart(3, "0")}`;
};

function captions(timeline, durOf) {
  // One caption per sentence, timed across the line's spoken length.
  let n = 0;
  return timeline.flatMap(({ key, at }) => {
    const parts = LINES[key].match(/[^.]+[.]?/g).map((s) => s.trim()).filter(Boolean);
    const total = parts.reduce((a, p) => a + p.length, 0);
    let t = at;
    return parts.map((p) => {
      const len = Math.round((durOf(key) * p.length) / total);
      const block = `${++n}\n${srtTime(t)} --> ${srtTime(t + len)}\n${p.replace(/ dot /g, ".").replace(/(\d) (?=\d)/g, "$1")}\n`;
      t += len;
      return block;
    });
  }).join("\n");
}

function assemble(timeline, marks) {
  const voice = join(OUT, "voice");
  const durOf = (key) => {
    const p = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(voice, `${key}.aiff`)], { encoding: "utf8" });
    return Math.round(parseFloat(p.stdout) * 1000);
  };
  writeFileSync(join(OUT, "captions.srt"), captions(timeline, durOf));

  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", join(OUT, "raw.mp4")], { encoding: "utf8" });
  const [W, H] = probe.stdout.trim().split(",").map(Number);
  const [zx, zy, zw, zh] = ZOOM_BOX;
  const cw = Math.round(W * zw), ch = Math.round(H * zh);
  const outW = Math.round(W * 0.9), outH = Math.round((ch * outW) / cw / 2) * 2;
  const a = (marks.zoomFrom ?? 0) / 1000, b = (marks.zoomTo ?? 0) / 1000 + 2;

  const inputs = ["-i", "raw.mp4", ...timeline.flatMap(({ key }) => ["-i", join("voice", `${key}.aiff`)])];
  const delays = timeline.map(({ at }, i) => `[${i + 1}:a]adelay=${at}|${at}[a${i}]`).join(";");
  const mix = `${timeline.map((_, i) => `[a${i}]`).join("")}amix=inputs=${timeline.length}:duration=longest:normalize=0[aout]`;
  const video = [
    "[0:v]split[base][src]",
    `[src]crop=${cw}:${ch}:${Math.round(W * zx)}:${Math.round(H * zy)},scale=${outW}:${outH}[zoom]`,
    `[base][zoom]overlay=x=(W-w)/2:y=(H-h)/2:enable='between(t,${a.toFixed(2)},${b.toFixed(2)})'[zoomed]`,
    "[zoomed]scale=1920:-2,subtitles=captions.srt:force_style='FontName=Helvetica,FontSize=16,BorderStyle=3,Outline=1,Shadow=0,MarginV=36'[vout]",
  ].join(";");
  const args = ["-hide_banner", "-y", ...inputs, "-filter_complex", `${video};${delays};${mix}`,
    "-map", "[vout]", "-map", "[aout]", "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "160k", "the-third-eye-oauth-demo.mp4"];
  log("Assembling the final video…");
  const r = spawnSync("ffmpeg", args, { cwd: OUT, stdio: "inherit" });
  need(r.status === 0, "ffmpeg assembly failed (see above).");
  const final = join(OUT, "the-third-eye-oauth-demo.mp4");
  need(existsSync(final) && statSync(final).size > 100_000, "Final MP4 is missing or unexpectedly tiny.");
  const media = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", final], { encoding: "utf8" });
  need(media.status === 0, `Cannot probe assembled video: ${media.stderr}`);
  const info = JSON.parse(media.stdout || "{}");
  need(Number(info.format?.duration) > 45 && info.streams?.some((s) => s.codec_type === "video") && info.streams?.some((s) => s.codec_type === "audio"), "Finished file must contain real video, narration and adequate duration.");
  const qc = spawnSync("node", [join(dirname(fileURLToPath(import.meta.url)), "validate-demo.mjs")], { cwd: OUT, stdio: "inherit" });
  need(qc.status === 0, "Video quality-control checks failed. Do not upload the MP4 to Google.");
  log(`Done: ${join(OUT, "the-third-eye-oauth-demo.mp4")}`);
  log("Watch it once, then upload to YouTube as Unlisted and paste the link into Data Access and your reply.");
}

if (MODE === "setup") await setup();
else if (MODE === "record") await record();
else if (MODE === "assemble") {
  const { timeline, marks } = JSON.parse(readFileSync(join(OUT, "timeline.json"), "utf8"));
  assemble(timeline, marks);
  rl.close();
} else {
  console.log("Usage: node record-demo.mjs setup | record | assemble");
  rl.close();
}
