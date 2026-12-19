# How this Worker is built and deployed

The Worker `the-third-eye` is built by Cloudflare's Workers Builds from the GitHub
repo `Anchit-AI-Hustle/The-Third-Eye`, branch `main`. **There is no committed
`wrangler.jsonc`.** The build generates one, which matters when anything about
the deploy has to change.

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

## The destination

This script is a bridge. The durable form is a committed `wrangler.jsonc` that
carries the binding itself, with the build no longer generating it — so the deploy
does not depend on a dashboard value that only one person knows. That change is
worth making once the app is confirmed working, not during an outage.
