import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { llmStatus } from "@/lib/llmCascade";

export const runtime = "nodejs";
// Must reflect the running deployment, not the build that prerendered it -
// the `commit` field below is how CI proves which code is actually live.
export const dynamic = "force-dynamic";

// Probes all LLM providers + key services. Returns a snapshot of what's
// configured + a quick "any" flag the dashboard uses to surface a banner.
// Also reports the git commit this deployment was built from, so a stalled
// Vercel Git integration is detectable in one request instead of by eye.

// A probe must never wait on the thing it is probing. Every call below is
// bounded, so this endpoint always answers: a health check that hangs is worse
// than none, because every page that reads it then shows the wrong state (the
// AI Models page sat on "Checking…" for as long as the provider table took).
const PROBE_TIMEOUT_MS = 2500;
const SESSION_TIMEOUT_MS = 1500;

function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    work.catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

export async function GET() {
  const env = process.env;
  const clean = (s?: string) => (s ?? "").replace(/[​‎‏﻿]/g, "").trim();

  const providers = {
    openai:    [env.OPENAI_API_KEY, env.OPENAI_API_KEY_2, env.OPENAI_API_KEY_3].map(clean).filter(Boolean).length,
    gemini:    !!(clean(env.GEMINI_API_KEY) || clean(env.GOOGLE_API_KEY)),
    grok:      !!clean(env.XAI_API_KEY),
    groq:      !!clean(env.GROQ_API_KEY),
    cerebras:  !!clean(env.CEREBRAS_API_KEY),
    openrouter: !!clean(env.OPENROUTER_API_KEY),
    mistral:    !!clean(env.MISTRAL_API_KEY),
    huggingface: !!clean(env.HF_TOKEN),
    anthropic: !!clean(env.ANTHROPIC_API_KEY),
    ollama:    env.OLLAMA_ENABLED === "1",
  };

  const services = {
    serper:        !!clean(env.SERPER_API_KEY),
    openweather:   !!clean(env.OPENWEATHER_API_KEY),
    database:      !!clean(env.DATABASE_URL),
    google_oauth:  !!(clean(env.GOOGLE_CLIENT_ID) && clean(env.GOOGLE_CLIENT_SECRET)),
    token_encryption: !!clean(env.TOKEN_ENCRYPTION_KEY),
  };

  const llm_available = Object.values(providers).some(Boolean);

  // VERCEL_GIT_COMMIT_SHA is a system env var, so it is only populated when the
  // Git integration built the deployment. CLI deploys pass the sha in as a
  // build env var instead — written out in full here because Next.js inlines
  // NEXT_PUBLIC_* by literal text match, not through the `env` alias above.
  const commit = clean(env.VERCEL_GIT_COMMIT_SHA) || clean(process.env.NEXT_PUBLIC_BUILD_SHA);
  const summary = { ok: llm_available, ai: llm_available, llm_available, commit, commit_short: commit.slice(0, 7), timestamp: new Date().toISOString() };
  // Which providers and services are set up, and how each is doing, is only
  // for signed-in people: to anyone else it is a map of what to attack.
  const session = await within(getServerSession(authOptions), SESSION_TIMEOUT_MS);
  const signedIn = !!session?.user?.email;
  const detail = signedIn ? {
    providers,
    llm: await within(llmStatus(), PROBE_TIMEOUT_MS),
    probe_timeout_ms: PROBE_TIMEOUT_MS,
    services,
    branch: clean(env.VERCEL_GIT_COMMIT_REF),
    deployment_id: clean(env.VERCEL_DEPLOYMENT_ID),
  } : {};

  return new Response(JSON.stringify({ ...summary, ...detail }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// A liveness check that cannot hang: it probes nothing.
export async function HEAD() {
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}
