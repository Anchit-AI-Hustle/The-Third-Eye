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

const JOBS = [
  "/api/cron/dispatch?job=all",
  "/api/cron/scrape-gmail",
  "/api/cron/autopilot",
] as const;

type ScheduledController = { cron?: string; scheduledTime?: number };
type ExecutionContext = { waitUntil(promise: Promise<unknown>): void };

export default {
  fetch: openNextWorker.fetch as (req: Request, env: unknown, ctx: unknown) => Promise<Response>,
  async scheduled(_controller: ScheduledController, env: unknown, ctx: ExecutionContext) {
    for (const path of JOBS) {
      const started = Date.now();
      try {
        const res = await openNextWorker.fetch(
          new Request(`https://the-third-eye.internal${path}`, { headers: { "x-te-scheduled": "1" } }),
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
