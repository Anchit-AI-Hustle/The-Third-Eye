"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { KeyRound, LogIn, Share2, X } from "lucide-react";
import { OAuthAppSetup } from "@/components/settings/OAuthAppSetup";

type SocialAppId = "meta" | "threads" | "x" | "linkedin" | "reddit";

interface PlatformRow {
  id: string;
  name: string;
  available: boolean;
  source?: "server" | "user" | "none";
  appId?: SocialAppId;
  callbackUrl?: string;
  portalUrl?: string;
  hint?: string;
  accounts: { id: string; name: string }[];
}

const NOTE: Record<string, string> = {
  connected: "Connected.",
  none: "Signed in, but there was nothing to post to. Facebook and Instagram need a Facebook Page (and an Instagram business or creator account linked to it).",
  error: "The sign-in didn't finish. Try again.",
  not_set_up: "Set up OAuth sign-in for this platform first, then connect.",
};

// Each person's own social accounts, which the assistant posts to only when asked.
export function SocialAccountsCard() {
  const params = useSearchParams();
  const [rows, setRows] = useState<PlatformRow[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [setupFor, setSetupFor] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await fetch("/api/social").then((x) => x.json()).catch(() => null);
    setRows(Array.isArray(r?.platforms) ? r.platforms : []);
  }, []);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const status = params.get("social");
    if (!status) return;
    const key = status.replace(/^[a-z]+_/, "");
    setNote(NOTE[key] ?? null);
    if (typeof window !== "undefined") {
      const clean = new URL(window.location.href);
      clean.searchParams.delete("social");
      if (!clean.searchParams.get("tab")) clean.searchParams.set("tab", "account");
      window.history.replaceState({}, "", clean.toString());
    }
  }, [params]);

  const disconnect = async (platform: string, account: string) => {
    await fetch("/api/social", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ platform, account }) });
    void load();
  };

  return (
    <div className="rounded-card border border-border-default bg-background-surface/40 p-4 space-y-3">
      <div className="flex items-center gap-2"><Share2 size={15} className="text-[#4FC3F7]" /><span className="hud-label text-[#4FC3F7]">Social accounts</span></div>
      <p className="text-sm text-text-secondary">Connect your own accounts by signing in and JARVIS can post for you when you ask, like &ldquo;post this on LinkedIn and X&rdquo;. Nothing is posted without your say-so.</p>
      {note && <p className="text-xs text-[#4FC3F7]">{note}</p>}
      {rows === null ? <p className="text-xs text-text-muted">Loading…</p> : (
        <ul className="divide-y divide-border-default">
          {rows.map((p) => (
            <li key={p.id} className="py-2.5 space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm text-text-primary">{p.name}</p>
                  {p.accounts.map((a) => (
                    <p key={a.id} className="text-xs text-text-muted flex items-center gap-1.5">
                      {a.name}
                      <button onClick={() => void disconnect(p.id, a.id)} aria-label={`Disconnect ${a.name}`} className="hover:text-accent-red"><X size={11} /></button>
                    </p>
                  ))}
                  {!p.available && (
                    <p className="text-xs text-text-muted">OAuth sign-in needs app keys (server env or your own app below).</p>
                  )}
                  {p.available && p.source === "user" && (
                    <p className="text-[11px] text-text-muted">Using your saved OAuth app.</p>
                  )}
                </div>
                {p.available ? (
                  <a
                    href={`/api/connect/social/${p.id}`}
                    className="flex-none inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input text-xs font-semibold text-[#07070F] bg-[#4FC3F7] hover:brightness-110 transition-all"
                  >
                    <LogIn size={12} />
                    {p.accounts.length ? "Add / refresh" : "Sign in"}
                  </a>
                ) : p.appId ? (
                  <button
                    type="button"
                    onClick={() => setSetupFor((cur) => (cur === p.id ? null : p.id))}
                    className="flex-none inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input text-xs font-medium text-[#4FC3F7] bg-[#4FC3F7]/10 border border-[#4FC3F7]/30 hover:bg-[#4FC3F7]/20 transition-colors"
                  >
                    <KeyRound size={12} />
                    {setupFor === p.id ? "Close setup" : "Set up sign-in"}
                  </button>
                ) : null}
              </div>

              {!p.available && setupFor === p.id && p.appId && p.callbackUrl && p.portalUrl && (
                <OAuthAppSetup
                  appId={p.appId}
                  label={p.name}
                  callbackUrl={p.callbackUrl}
                  extraCallbackUrl={p.appId === "meta" ? p.callbackUrl.replace("/api/connect/social/facebook/callback", "/api/connect/whatsapp/callback") : undefined}
                  portalUrl={p.portalUrl}
                  hint={p.hint}
                  onSaved={() => {
                    setSetupFor(null);
                    void load();
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
