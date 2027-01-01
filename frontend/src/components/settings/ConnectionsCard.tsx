"use client";

import { useEffect, useState } from "react";
import { Mail, Calendar, MessageSquare, Check, AlertCircle, Link2, RefreshCw, Unlink, KeyRound } from "lucide-react";
import { OAuthAppSetup } from "@/components/settings/OAuthAppSetup";

interface Status {
  connected: boolean;
  scopes?: string[];
  available?: boolean;
  updatedAt?: string | null;
  expired?: boolean;
  problem?: string | null;
  needsReconsent?: boolean;
}

function scopeLabels(scopes: string[]): string[] {
  const out = new Set<string>();
  for (const s of scopes) {
    if (s.includes("gmail.send")) out.add("Gmail - send");
    else if (s.includes("gmail")) out.add("Gmail - read");
    if (s.includes("calendar")) out.add("Calendar");
  }
  return [...out];
}

export function ConnectionsCard() {
  const [status, setStatus] = useState<Status | null>(null);
  const [github, setGithub] = useState<{ connected: boolean; login?: string | null; configured?: boolean; oauthSource?: "server" | "user" | "none"; callbackUrl?: string; expired?: boolean } | null>(null);
  const [banner, setBanner] = useState<
    "connected" | "error" | "store_error" | "disconnected" | "no_scopes" | "pending" | "github_connected" | "github_error" | "github_store_error" | "github_disconnected" | "github_not_configured" | null
  >(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [patInput, setPatInput] = useState("");
  const [savingPat, setSavingPat] = useState(false);
  const [showPatInput, setShowPatInput] = useState(false);
  const [showGithubOAuthSetup, setShowGithubOAuthSetup] = useState(false);
  const [patError, setPatError] = useState<string | null>(null);

  const loadGithub = () => {
    fetch("/api/connect/github/status")
      .then((r) => r.json())
      .then(setGithub)
      .catch(() => setGithub({ connected: false }));
  };

  const savePat = async () => {
    if (!patInput.trim()) return;
    setSavingPat(true);
    setPatError(null);
    try {
      const r = await fetch("/api/connect/github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: patInput.trim() }),
      });
      const j = await r.json().catch(() => null);
      if (r.ok && j?.ok) {
        setGithub({ connected: true, login: j.login, configured: true });
        setBanner("github_connected");
        setPatInput("");
        setShowPatInput(false);
      } else {
        setPatError(j?.error || "Failed to verify GitHub token");
      }
    } catch (e) {
      setPatError(e instanceof Error ? e.message : "Network error");
    } finally {
      setSavingPat(false);
    }
  };

  useEffect(() => {
    // Reflect the result of the OAuth round-trip.
    const q = new URLSearchParams(window.location.search).get("connect");
    if (q === "google_connected") setBanner("connected");
    else if (q === "google_no_scopes") setBanner("no_scopes");
    else if (q === "google_error") setBanner("error");
    else if (q === "google_store_error") setBanner("store_error");
    else if (q === "google_pending") setBanner("pending");
    else if (q === "github_connected") setBanner("github_connected");
    else if (q === "github_error") setBanner("github_error");
    else if (q === "github_store_error") setBanner("github_store_error");
    else if (q === "github_not_configured") setBanner("github_not_configured");
    if (q) {
      const clean = new URL(window.location.href);
      clean.searchParams.delete("connect");
      if (!clean.searchParams.get("tab")) clean.searchParams.set("tab", "account");
      window.history.replaceState({}, "", clean.toString());
    }

    fetch("/api/connect/google/status")
      .then((r) => r.json())
      .then(setStatus)
      .catch(() => setStatus({ connected: false }));
    loadGithub();
  }, []);

  const connected = !!status?.connected;
  const labels = scopeLabels(status?.scopes ?? []);

  async function disconnect() {
    if (!confirm("Disconnect Google? The assistant will lose access to your mail and calendar, and the permission is revoked at Google.")) return;
    setDisconnecting(true);
    try {
      const r = await fetch("/api/connect/google", { method: "DELETE" });
      const j = await r.json().catch(() => null);
      setBanner(j?.ok ? "disconnected" : "error");
      if (j?.ok) setStatus({ connected: false, scopes: [] });
    } catch {
      setBanner("error");
    } finally {
      setDisconnecting(false);
    }
  }

  return (
    <div className="holo-card rounded-card p-5 mt-5">
      <div className="flex items-center gap-2 mb-1">
        <Link2 size={14} className="text-[#4FC3F7]" />
        <span className="hud-label text-[#4FC3F7]">Connections</span>
      </div>
      <h2 className="font-display text-lg font-semibold text-text-primary">Google account</h2>
      <p className="text-text-muted text-xs mt-1 mb-4">
        Connect Gmail &amp; Calendar so the assistant can read/summarise mail, send email, check your schedule, and turn emails into tasks.
      </p>

      {banner === "connected" && (
        <div className="flex items-center gap-2 mb-4 text-xs text-success">
          <Check size={13} /> Google connected successfully.
        </div>
      )}
      {banner === "disconnected" && (
        <div className="flex items-center gap-2 mb-4 text-xs text-success">
          <Check size={13} /> Disconnected. Access was revoked at Google and the stored token deleted.
        </div>
      )}
      {banner === "pending" && (
        <div className="flex items-center gap-2 mb-4 text-xs text-text-muted">
          <AlertCircle size={13} /> Google connection is currently limited to approved test accounts while verification is pending. The account you signed in with is not allowed to start this consent flow. Use the reviewer test account supplied to Google or add this account to GOOGLE_CONNECT_USERS on the production deployment.
        </div>
      )}
      {banner === "no_scopes" && (
        <div className="flex items-start gap-2 mb-4 text-xs text-warning">
          <AlertCircle size={13} className="mt-px shrink-0" />
          <span>
            Nothing was connected - none of the Gmail or Calendar boxes were ticked on
            Google&apos;s screen. Any access you had already granted is untouched. Try again and
            allow at least one.
          </span>
        </div>
      )}
      {banner === "store_error" && (
        <div className="flex items-start gap-2 mb-4 text-xs text-accent-red">
          <AlertCircle size={13} className="mt-px shrink-0" />
          <span>Google approved access, but the app couldn&apos;t save it on its side. Nothing is wrong with your Google account; this needs fixing in the app before connecting again will work.</span>
        </div>
      )}
      {banner === "error" && (
        <div className="flex items-center gap-2 mb-4 text-xs text-accent-red">
          <AlertCircle size={13} /> Couldn&apos;t connect - the sign-in was cancelled or the app isn&apos;t authorised for these scopes yet.
        </div>
      )}

      {status?.expired && (
        <div className="flex items-start gap-2 mb-4 text-xs text-warning">
          <AlertCircle size={13} className="mt-px shrink-0" />
          <span>Google&apos;s permission has expired or was revoked, so Gmail and Calendar aren&apos;t working. Reconnect below to restore them.</span>
        </div>
      )}
      {!status?.expired && status?.problem && (
        <div className="flex items-start gap-2 mb-4 text-xs text-accent-red">
          <AlertCircle size={13} className="mt-px shrink-0" />
          <span>Google access isn&apos;t working right now ({status.problem}). Try Reconnect below.</span>
        </div>
      )}
      {connected && status?.needsReconsent && (
        <div className="flex items-start gap-2 mb-4 text-xs text-text-muted">
          <AlertCircle size={13} className="mt-px shrink-0" />
          <span>Some Gmail or Calendar permissions weren&apos;t granted. Reconnect and allow them for every feature to work.</span>
        </div>
      )}

      <div className="flex items-center gap-3 mb-4">
        {connected ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-mono text-success">
            <Check size={13} /> Connected
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-xs font-mono text-text-muted">
            <AlertCircle size={13} /> Not connected
          </span>
        )}
        {connected && labels.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {labels.map((l) => (
              <span key={l} className="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded-badge bg-[#4FC3F7]/10 text-[#4FC3F7] border border-[#4FC3F7]/20">
                {l.startsWith("Gmail") ? <Mail size={9} /> : l === "Calendar" ? <Calendar size={9} /> : <MessageSquare size={9} />}
                {l}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {status?.available === false ? (
          <span className="text-xs text-warning" role="status">Google connection is limited to approved accounts during verification. Use the reviewer test account specified in the verification reply.</span>
        ) : <a
          href="/api/connect/google"
          className="inline-flex items-center gap-2 px-4 py-2 rounded-input bg-[#4FC3F7]/10 border border-[#4FC3F7]/30 text-[#4FC3F7] text-sm font-medium hover:bg-[#4FC3F7]/20 transition-colors"
        >
          {connected || status?.expired || status?.problem ? <><RefreshCw size={14} /> Reconnect / update permissions</> : <><Link2 size={14} /> Connect Google</>}
        </a>}
        {connected && (
          <button
            type="button"
            onClick={disconnect}
            disabled={disconnecting}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-input bg-accent-red/10 border border-accent-red/30 text-accent-red text-sm font-medium hover:bg-accent-red/20 transition-colors disabled:opacity-50"
          >
            <Unlink size={14} /> {disconnecting ? "Disconnecting…" : "Disconnect"}
          </button>
        )}
      </div>

      <p className="text-text-muted text-[11px] mt-3 leading-relaxed">
        Sign-in does not grant mail. Connect here when you want the assistant to read or send it.
        Disconnecting revokes the permission at Google and deletes the token stored here.
      </p>

      <div className="mt-6 pt-5 border-t border-border-default">
        <h2 className="font-display text-lg font-semibold text-text-primary flex items-center gap-2">
          <Link2 size={16} /> GitHub
        </h2>
        <p className="text-text-muted text-xs mt-1 mb-4">
          Connect GitHub so the assistant can read your repositories, issues, pull requests and code.
        </p>
        {banner === "github_connected" && (
          <div className="flex items-center gap-2 mb-3 text-xs text-success"><Check size={13} /> GitHub connected{github?.login ? ` as ${github.login}` : ""}.</div>
        )}
        {banner === "github_disconnected" && (
          <div className="flex items-center gap-2 mb-3 text-xs text-success"><Check size={13} /> GitHub disconnected.</div>
        )}
        {banner === "github_store_error" && (
          <div className="flex items-start gap-2 mb-3 text-xs text-accent-red"><AlertCircle size={13} className="mt-px shrink-0" /> <span>GitHub approved access, but the app couldn&apos;t save it on its side. Nothing is wrong with your GitHub account; this needs fixing in the app before connecting again will work.</span></div>
        )}
        {banner === "github_error" && (
          <div className="flex items-center gap-2 mb-3 text-xs text-accent-red"><AlertCircle size={13} /> Couldn&apos;t connect GitHub.</div>
        )}
        {banner === "github_not_configured" && (
          <div className="flex items-center gap-2 mb-3 text-xs text-warning"><AlertCircle size={13} /> Add your GitHub OAuth App Client ID &amp; Secret below (or set GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET on the server) to enable one-click GitHub sign-in.</div>
        )}
        {github?.expired && (
          <div className="flex items-start gap-2 mb-3 text-xs text-warning"><AlertCircle size={13} className="mt-px shrink-0" /> <span>GitHub no longer accepts the saved access (revoked or expired). Reconnect below.</span></div>
        )}
        <div className="flex items-center gap-3 mb-4">
          {github?.connected ? (
            <span className="inline-flex items-center gap-1.5 text-xs font-mono text-success"><Check size={13} /> Connected{github.login ? ` · ${github.login}` : ""}</span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-xs font-mono text-text-muted"><AlertCircle size={13} /> Not connected</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {github?.configured !== false ? (
            <a href="/api/connect/github" className="inline-flex items-center gap-2 px-4 py-2 rounded-input bg-[#4FC3F7]/10 border border-[#4FC3F7]/30 text-[#4FC3F7] text-sm font-medium hover:bg-[#4FC3F7]/20 transition-colors">
              <Link2 size={14} /> {github?.connected ? "Reconnect GitHub (Sign in)" : "Sign in with GitHub"}
            </a>
          ) : (
            <button
              type="button"
              onClick={() => setShowGithubOAuthSetup((v) => !v)}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-input bg-[#4FC3F7]/10 border border-[#4FC3F7]/30 text-[#4FC3F7] text-sm font-medium hover:bg-[#4FC3F7]/20 transition-colors"
            >
              <KeyRound size={14} /> Set up GitHub Sign-in (OAuth)
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowPatInput(!showPatInput)}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-input bg-white/5 border border-border-default text-text-secondary text-sm font-medium hover:text-text-primary hover:bg-white/10 transition-colors"
          >
            <Link2 size={14} /> {github?.connected ? "Update Access Token" : "Connect with Token (PAT)"}
          </button>
          {github?.connected && (
            <button
              type="button"
              onClick={async () => {
                const r = await fetch("/api/connect/github", { method: "DELETE" });
                const j = await r.json().catch(() => null);
                if (j?.ok) { setGithub({ ...github, connected: false }); setBanner("github_disconnected"); }
                else setBanner("github_error");
              }}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-input bg-accent-red/10 border border-accent-red/30 text-accent-red text-sm font-medium hover:bg-accent-red/20 transition-colors"
            >
              <Unlink size={14} /> Disconnect
            </button>
          )}
        </div>

        {showGithubOAuthSetup && github?.configured === false && (
          <OAuthAppSetup
            appId="github"
            label="GitHub"
            callbackUrl={github.callbackUrl || `${typeof window !== "undefined" ? window.location.origin : ""}/api/connect/github/callback`}
            portalUrl="https://github.com/settings/developers"
            hint="Create a GitHub OAuth App and paste the Authorization callback URL below."
            onSaved={() => {
              setShowGithubOAuthSetup(false);
              loadGithub();
            }}
          />
        )}

        {showPatInput && (
          <div className="mt-3 p-3 rounded-card bg-surface-subtle border border-border-default space-y-2">
            <p className="text-xs text-text-secondary font-mono">
              Enter a GitHub Personal Access Token (classic or fine-grained with <code className="text-[#4FC3F7]">repo</code> and <code className="text-[#4FC3F7]">read:user</code> scopes):
            </p>
            <div className="flex gap-2">
              <input
                type="password"
                value={patInput}
                onChange={(e) => setPatInput(e.target.value)}
                placeholder="ghp_... or github_pat_..."
                className="flex-1 px-3 py-1.5 rounded-input bg-surface-card border border-border-default text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:border-[#4FC3F7]"
              />
              <button
                type="button"
                onClick={savePat}
                disabled={savingPat || !patInput.trim()}
                className="px-4 py-1.5 rounded-input bg-[#4FC3F7] text-black text-sm font-medium hover:bg-[#4FC3F7]/90 transition-colors disabled:opacity-50"
              >
                {savingPat ? "Connecting…" : "Save Token"}
              </button>
            </div>
            {patError && (
              <p className="text-xs text-accent-red font-mono flex items-center gap-1.5">
                <AlertCircle size={12} /> {patError}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
