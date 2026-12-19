// Adds the HYPERDRIVE binding to the wrangler config the Cloudflare build
// generates, so every deploy carries it.
//
// Why this exists: this Worker's build command decodes its wrangler.jsonc from a
// masked build-time variable and then runs `npx wrangler deploy`. That variable
// cannot be read, so the binding cannot be added there without dropping the rest
// of the config (the cron triggers, the asset settings). Instead the deploy
// command runs this script first: it loads the generated config, adds the
// binding if it is not already present, and writes it back. The binding then
// lives in the repo, next to the code that uses it.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

// The build writes the config next to the project root, but the deploy step's
// working directory is not guaranteed to be the same one, so look in the
// plausible places rather than assuming.
const CANDIDATES = ["wrangler.jsonc", "frontend/wrangler.jsonc", "../wrangler.jsonc"];
const CONFIG = CANDIDATES.find((f) => existsSync(f));
// `remote: true` tells wrangler to use the real Hyperdrive configuration rather
// than a local emulation. Without it, `opennextjs-cloudflare deploy` fails with
// "When developing locally, you should use a local Postgres connection string",
// because wrangler takes that path whenever the binding has no remote flag and no
// local connection string.
const BINDING = { binding: "HYPERDRIVE", id: "6490e75e936940aaae7a6c50184844ee", remote: true };

function fail(message) {
  console.error(`hyperdrive-binding: ${message}`);
  process.exit(1);
}

if (!CONFIG) fail(`no wrangler config in ${process.cwd()} (looked for ${CANDIDATES.join(", ")})`);
const raw = readFileSync(CONFIG, "utf8");

// wrangler.jsonc is JSON with comments; strip them so it can be parsed, and keep
// the original text if anything is unparseable rather than shipping a config we
// do not understand.
const stripped = raw
  .replace(/^\s*\/\/.*$/gm, "")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/,(\s*[}\]])/g, "$1");

let config;
try {
  config = JSON.parse(stripped);
} catch (e) {
  fail(`could not parse ${CONFIG}: ${e.message}`);
}

const existing = Array.isArray(config.hyperdrive) ? config.hyperdrive : [];
const already = existing.some((b) => b && b.binding === BINDING.binding);
if (!already) existing.push(BINDING);
config.hyperdrive = existing;

writeFileSync(CONFIG, JSON.stringify(config, null, 2) + "\n");
console.log(
  already
    ? `hyperdrive-binding: ${BINDING.binding} already present`
    : `hyperdrive-binding: added ${BINDING.binding} -> ${BINDING.id}`,
);
