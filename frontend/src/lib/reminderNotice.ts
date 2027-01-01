// Reminder delivery rules shared by the cron and the screens that show them.
// Pure functions only: the automations card is a client component.

// Backoff for a reminder nobody could reach: 1, 5, 15, 30 minutes, then hourly.
// The old fixed ten minutes was a silent loop that hid the failure and spent the
// cron budget on a channel that was never going to work.
export const BACKOFF_MINUTES = [1, 5, 15, 30, 60];

/** Minutes to wait after `attempts` failed deliveries (1-based). */
export function backoffMinutes(attempts: number): number {
  const i = Math.min(Math.max(Math.trunc(attempts) || 1, 1), BACKOFF_MINUTES.length) - 1;
  return BACKOFF_MINUTES[i];
}

// A reminder nothing can deliver stops after this many attempts. The backoff
// tops out at an hour, so this is about a day of trying - long enough to ride
// out a provider having a bad day, short enough that a dead grant is not
// retried for weeks. Past it the row keeps its reason and says it gave up,
// instead of looping quietly until someone notices the attempt counter.
export const MAX_DELIVERY_ATTEMPTS = 24;

/** True once a reminder has failed this many times and should stop retrying. */
export function deliveryGaveUp(attempts: number): boolean {
  return Math.trunc(attempts) >= MAX_DELIVERY_ATTEMPTS;
}

// The sweep runs at :00, :15, :30 and :45. A retry time between two sweeps
// waits for the next one whatever it says, and one that lands a second AFTER a
// sweep has already gone waits a full quarter hour - at the hourly step that
// repeats, so a stuck reminder silently loses an hour each time. Observed: a
// row set to 04:15:53.461 was skipped by the sweep that ran at 04:15:52.363.
// So a retry is aimed at a boundary and lands just before it, where the sweep
// at that boundary finds it due.
export const SWEEP_MINUTES = 15;
/** Lands this much before the boundary, so clock skew cannot miss the sweep. */
export const SWEEP_LEAD_MS = 5_000;

/** When to try a reminder again: the next sweep boundary at or after the backoff. */
export function retryAt(attempts: number, nowMs = Date.now()): string {
  const target = nowMs + backoffMinutes(attempts) * 60_000;
  const step = SWEEP_MINUTES * 60_000;
  const boundary = Math.ceil(target / step) * step;
  const at = boundary - SWEEP_LEAD_MS;
  // A target sitting on a boundary (or inside the lead) moves to the next one,
  // so the retry is always in the future.
  return new Date(at <= nowMs ? boundary + step - SWEEP_LEAD_MS : at).toISOString();
}

/**
 * What the app tells the person about a reminder it could not deliver, in plain
 * words, or null when there is nothing to report. The reason itself comes from
 * the token or mail layer; a dead grant is the one they can act on.
 */
export function undeliveredNotice(lastError: string | null | undefined): string | null {
  if (!lastError) return null;
  if (/reconnect Google|decrypt|invalid_grant/i.test(lastError)) return "Couldn't reach you. Reconnect Google and this will send.";
  if (/no Google account is connected/i.test(lastError)) return "Couldn't reach you. Connect Google and this will send.";
  return `Couldn't reach you: ${lastError}`;
}

// THE USER ID IS NOT ALWAYS AN ADDRESS. It is whatever sign-in put in
// session.user.email, and under phone sign-in that is an E.164 number — so
// addressing mail To: it produced messages to "+919876543210" that Gmail
// refused. The recipient here is always the user's own mailbox and we hold a
// token for it, so when the id is not an email the mailbox is asked its name.
