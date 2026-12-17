"use client";

import { useEffect, useState } from "react";

// What the dashboard says about the system, read from /api/health instead of
// written into the page. null until it answers.
export interface SystemHealth {
  ai: "ok" | "degraded" | "down";
  /** The provider chat uses first, e.g. "Groq". */
  aiProvider: string | null;
  database: boolean;
  google: boolean;
}

const NAMES: Record<string, string> = {
  groq: "Groq", "gemini-lite": "Gemini Flash-Lite", gemini: "Gemini", cerebras: "Cerebras", openrouter: "OpenRouter",
  mistral: "Mistral", openai: "OpenAI", grok: "Grok",
};

export function useSystemHealth(): SystemHealth | null {
  const [health, setHealth] = useState<SystemHealth | null>(null);
  useEffect(() => {
    let live = true;
    let attempts = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      attempts += 1;
      fetch("/api/health", { cache: "no-store" }).then((r) => r.json()).then((d) => {
        if (!live) return;
        // A 401 or 500 answers with a JSON body too, and reading that as "everything
        // is down" latched the dashboard into "AI Engine Offline" right after sign-in.
        // A payload with no health fields means "not ready yet", so ask once more.
        if (!d || (!d.llm && !d.services && typeof d.llm_available !== "boolean")) {
          if (attempts < 2) retry = setTimeout(read, 1500);
          return;
        }
        const providers = (d.llm?.providers ?? {}) as Record<string, string>;
        const first = Object.entries(providers).find(([, s]) => s === "ok")?.[0] ?? null;
        setHealth({
          ai: !d.llm_available || !first ? "down" : d.llm?.status === "ok" ? "ok" : "degraded",
          aiProvider: first ? NAMES[first] ?? first : null,
          database: !!d.services?.database,
          google: !!d.services?.google_oauth,
        });
      }).catch(() => { if (live && attempts < 2) retry = setTimeout(read, 1500); });
    };
    read();
    return () => { live = false; if (retry) clearTimeout(retry); };
  }, []);
  return health;
}
