// The Worker entry: the OpenNext fetch handler, plus the scheduled handler the
// cron triggers need.
//
// The triggers were declared in wrangler.jsonc but nothing answered them - the
// deployed entry was the plain OpenNext worker, and the generated cron-worker.mjs
// was written to disk and never referenced. So every nightly digest, reminder
// sweep and Gmail scan silently did not run, and reminders only fired when the
// app was open.
//
// The scheduled handler calls the app's own cron routes in process: the same
// functions, the same code, no network hop and no bearer token. The routes
// recognise it because that call never crosses Cloudflare's edge, so it carries
// no client IP - see cronAuthorized().
// @ts-ignore - .open-next/worker.js is produced by the build, not in the repo
import openNextWorker from "./.open-next/worker.js";

// One invocation has a fixed subrequest budget, and every database query, push
// and Gmail call spends it. Running every job from every trigger meant the
// heavier ones were cut off mid-run: on 2026-12-24 the 01:30Z fire wrote its
// reminders and its provider probe, started the digests, and then stopped -
// no digest row, no music, no feature PRs, and nothing saying why. Each trigger
// now runs the jobs that fit in it, so a fire that overruns loses nothing else.
// Three triggers is what this Worker has, so each one carries a group that fits
// in a single invocation. The reminder sweep needs the frequent slot: a reminder
// set for 3pm waiting for the next day's sweep is not a reminder. The autopilot
// can run for up to fifty seconds on its own, so it gets the late slot to itself:
// anything in front of it spends the invocation it needs, which is how the
// 02:15 fire lost its autopilot before this. The Gmail scan moved to the earlier
// slot, next to the digest and the probe it has to share a budget with.
const PLANS: Record<string, readonly string[]> = {
  // Every quarter hour: the due reminders, and the Gmail scan on its three-hourly
  // boundary. The scan was the one job that kept being killed mid-run, because it
  // started after everything else had spent the invocation; here it starts first.
  "*/15 * * * *": ["/api/cron/dispatch?job=reminders", "/api/cron/scrape-gmail"],
  // 02:15 UTC: the digest, which is the heaviest single job, the cheap ones, and
  // the Gmail scan. If the scan's measured cost pushes this over, music moves
  // out - a duplicated dispatch is the cheapest thing here to lose.
  "15 2 * * *": [
    "/api/cron/dispatch?job=digest",
    "/api/cron/dispatch?job=providers",
    "/api/cron/dispatch?job=features",
    "/api/cron/dispatch?job=music",
  ],
  // 02:45 UTC: the task autopilot, alone, because its own budget is fifty seconds.
  "45 2 * * *": ["/api/cron/autopilot"],
};

// A trigger we do not recognise still gets everything, in the cheap-first order.
const JOBS = [
  "/api/cron/dispatch?job=reminders",
  "/api/cron/dispatch?job=providers",
  "/api/cron/dispatch?job=digest",
  "/api/cron/dispatch?job=features",
  "/api/cron/dispatch?job=music",
  "/api/cron/scrape-gmail",
  "/api/cron/autopilot",
] as const;

type ScheduledController = { cron?: string; scheduledTime?: number };
type ExecutionContext = { waitUntil(promise: Promise<unknown>): void };

export default {
  fetch: openNextWorker.fetch as (req: Request, env: unknown, ctx: unknown) => Promise<Response>,
  async scheduled(controller: ScheduledController, env: unknown, ctx: ExecutionContext) {
    const jobs = (controller.cron && PLANS[controller.cron]) || JOBS;
    for (const path of jobs) {
      const started = Date.now();
      try {
        const res = await openNextWorker.fetch(
          new Request(`https://the-third-eye.internal${path}`, {
            // Which trigger this is, so a job can place itself in the right slot.
            headers: { "x-te-scheduled": "1", "x-te-cron": controller.cron ?? "" },
          }),
          env,
          ctx,
        );
        const body = await res.text().catch(() => "");
        // The result is the only record a scheduled run leaves, so it goes to
        // the log whether it worked or not.
        console.log(`scheduled ${path} -> ${res.status} in ${Date.now() - started}ms ${body.slice(0, 500)}`);
        if (!res.ok) console.error(`scheduled ${path} failed: ${res.status} ${body.slice(0, 500)}`);
      } catch (e) {
        console.error(`scheduled ${path} threw: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  },
};
