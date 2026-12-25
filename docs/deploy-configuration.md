# How this Worker is built and deployed

The Worker `the-third-eye` is built by Cloudflare's Workers Builds from the GitHub
repo `Anchit-AI-Hustle/The-Third-Eye`, branch `main`. The config it deploys
with is committed at `frontend/wrangler.jsonc`: the Hyperdrive binding, the three
cron triggers and the compatibility settings all live in the repo.

## Where the configuration comes from

The build runs with **root directory `frontend/`** and these commands (dashboard:
Worker > Settings > Builds > Build configuration):

```
Build command
  npm install --legacy-peer-deps && npm install --no-save --legacy-peer-deps @opennextjs/cloudflare@latest wrangler@latest \
    && echo $OC | base64 -d > open-next.config.ts \
    && echo $WJ | base64 -d > wrangler.jsonc \
    && echo $CW | base64 -d > cron-worker.mjs \
    && npx opennextjs-cloudflare build

Deploy command
  npx wrangler deploy --keep-vars
```

`OC`, `WJ` and `CW` are **build-time variables** set in the dashboard. They are
masked: they can be replaced but not read. `WJ` decodes to `wrangler.jsonc`, and
that file is what `wrangler deploy` uses — including the three cron triggers.

Consequence: **a binding added in the dashboard is not durable.** The next deploy
runs wrangler against the regenerated config, so anything not in that config is
gone.

## Current arrangement (2026-12-19)

The Hyperdrive binding is added to the generated config by a script that runs at
the end of the **build** command, where the config was just written and node is
already in use:

```
Build command (changed part, appended)
  ... && npx opennextjs-cloudflare build && node scripts/hyperdrive-binding.mjs

Deploy command (unchanged)
  npx wrangler deploy --keep-vars
```

`frontend/scripts/hyperdrive-binding.mjs` reads `wrangler.jsonc` (looking in the
working directory, `frontend/`, and the parent directory), adds
`hyperdrive: [{ binding: "HYPERDRIVE", id: "6490e75e936940aaae7a6c50184844ee" }]`
if it is missing, and writes it back. It fails loudly if the config is missing or
unparseable rather than deploying without the binding.

To put the previous behaviour back: remove `&& node scripts/hyperdrive-binding.mjs`
from the build command. The deploy command was never changed.

## Why Hyperdrive at all

Supabase's Postgres endpoint presents a certificate from Supabase's own CA.
Cloudflare's outbound TLS validates public roots only and cannot be given a custom
CA, so a raw TLS socket from the Worker cannot reach it — this was confirmed in
production for STARTTLS, direct negotiation, the transaction pooler, the session
pooler and the direct host. Hyperdrive terminates that TLS on Cloudflare's side
and hands the Worker a plaintext connection on a private host, which the Worker
can use. The app reads the connection string from the `HYPERDRIVE` binding and
falls back to `DATABASE_URL` everywhere else (local dev, CI, migrations).

## The scheduled handler (2026-12-20)

The three cron triggers had nothing to answer them: `main` was the plain
OpenNext worker, and the `cron-worker.mjs` the build wrote was never referenced
by anything. Nothing the crons do - the nightly digest, due reminders, the Gmail
scan, the task autopilot - ran on a schedule; reminders only fired when the app
was open.

`main` is now `./worker.ts`: it imports `.open-next/worker.js`, keeps its fetch
handler, and exports `scheduled`, which invokes `/api/cron/dispatch`,
`/api/cron/scrape-gmail` and `/api/cron/autopilot` in process (no network hop, no
bearer token). The routes recognise that call with `cronAuthorized()`: it carries
the marker header and no `cf-connecting-ip`, which only a call from inside the
Worker can do.

To undo: set `main` back to `.open-next/worker.js`.

## Cron triggers: three, not five (2026-12-25)

This Worker gets **three** cron triggers. That was established the hard way: a
fourth (`*/15 * * * *` added alongside the three daily ones) was rejected at
deploy - the Workers build failed and nothing shipped - not read off a quota
page. Any future scheduling decision has to live inside three.

Current layout, chosen so each invocation fits its budget:

| Trigger | Runs |
| --- | --- |
| `*/15 * * * *` | the due-reminder sweep, nothing else |
| `15 2 * * *` | the digest (8.2s alone), provider probe, feature PR check, song dispatch |
| `45 2 * * *` | the Gmail scan and the task autopilot (up to 50s) |

Why the split: one invocation has a fixed subrequest budget, and every query,
push and Gmail call spends it. Before the split, the 01:30Z fire wrote its
reminders and its provider probe, started the digests, and then stopped - no
digest row, no music, nothing saying why. `cron_runs` records one row per job
per fire, which is what made that visible.

## The destination

That change is made (see Committed config below): `frontend/wrangler.jsonc` carries
the binding itself and the build no longer generates the file, so the deploy
does not depend on a dashboard value that only one person knows.

## Committed config (2026-12-19)

`frontend/wrangler.jsonc` is now the source of truth: name, main
`.open-next/worker.js`, compatibility date `2026-11-04`, the flags `nodejs_compat`
and `global_fetch_strictly_public`, the `ASSETS` binding on `.open-next/assets`,
the `HYPERDRIVE` binding (`6490e75e936940aaae7a6c50184844ee`, `remote: true`) and
the three cron triggers. Every value was read back from the deployed Worker
before it was written, so the file describes what production actually runs.

Build command (dashboard: Worker > Settings > Builds) now runs without the
`WJ` decode:

```
npm install --legacy-peer-deps && npm install --no-save --legacy-peer-deps @opennextjs/cloudflare@latest wrangler@latest && echo $OC | base64 -d > open-next.config.ts && echo $CW | base64 -d > cron-worker.mjs && npx opennextjs-cloudflare build && node scripts/hyperdrive-binding.mjs
```

Why: the binding used to be added after the build decoded a masked variable that
only the account owner can read. If that variable or the build settings change,
the binding disappears and the app cannot reach Postgres, with nothing in the
repo to explain it. Now it sits in the repo next to the code that uses it.

To undo: put `echo $WJ | base64 -d > wrangler.jsonc && ` back in the build
command before the `echo $CW` step. The deploy command was never changed.

Still generated from a masked variable: `open-next.config.ts` (from `OC`) and
`cron-worker.mjs` (from `CW`). The binding is no longer one of them.
