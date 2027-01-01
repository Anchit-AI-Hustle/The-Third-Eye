"use client";

import { useState } from "react";
import { AlertCircle, Check, Copy, ExternalLink, KeyRound, Loader2 } from "lucide-react";

interface Props {
  appId: "github" | "meta" | "threads" | "x" | "linkedin" | "reddit";
  label: string;
  callbackUrl: string;
  extraCallbackUrl?: string;
  portalUrl: string;
  hint?: string;
  onSaved: () => void;
}

export function OAuthAppSetup({
  appId,
  label,
  callbackUrl,
  extraCallbackUrl,
  portalUrl,
  hint,
  onSaved,
}: Props) {
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!clientId.trim() || !clientSecret.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const r = await fetch("/api/connect/oauth-app", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: appId, clientId: clientId.trim(), clientSecret: clientSecret.trim() }),
      });
      const j = await r.json().catch(() => null);
      if (r.ok && j?.ok) {
        setClientId("");
        setClientSecret("");
        onSaved();
      } else {
        setError(j?.error || "Couldn't save OAuth credentials.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setSaving(false);
    }
  }

  function copy(value: string) {
    void navigator.clipboard.writeText(value);
    setCopied(value);
    setTimeout(() => setCopied((c) => (c === value ? null : c)), 2000);
  }

  return (
    <form onSubmit={save} className="mt-2.5 p-3 rounded-card bg-background-base/60 border border-border-default space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-primary">
          <KeyRound size={12} className="text-[#4FC3F7]" /> Enable {label} OAuth sign-in
        </span>
        <a
          href={portalUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[11px] text-[#4FC3F7] hover:underline"
        >
          Developer portal <ExternalLink size={10} />
        </a>
      </div>

      {hint && <p className="text-[11px] text-text-muted leading-relaxed">{hint}</p>}

      <div className="space-y-1">
        <p className="text-[10px] font-mono uppercase tracking-wider text-text-muted">Callback URL</p>
        {[callbackUrl, ...(extraCallbackUrl ? [extraCallbackUrl] : [])].map((url) => (
          <div key={url} className="flex items-center gap-1.5">
            <code className="flex-1 min-w-0 truncate rounded-input border border-border-default bg-background-base px-2 py-1 text-[11px] text-text-secondary">
              {url}
            </code>
            <button
              type="button"
              onClick={() => copy(url)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-input border border-border-default text-[11px] text-text-secondary hover:text-text-primary"
            >
              {copied === url ? <Check size={11} className="text-success" /> : <Copy size={11} />}
              {copied === url ? "Copied" : "Copy"}
            </button>
          </div>
        ))}
      </div>

      <div className="grid sm:grid-cols-2 gap-2">
        <input
          type="text"
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          placeholder="Client ID / App ID"
          required
          autoComplete="off"
          className="px-2.5 py-1.5 rounded-input bg-background-base border border-border-default text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-[#4FC3F7]"
        />
        <input
          type="password"
          value={clientSecret}
          onChange={(e) => setClientSecret(e.target.value)}
          placeholder="Client Secret / App Secret"
          required
          autoComplete="off"
          className="px-2.5 py-1.5 rounded-input bg-background-base border border-border-default text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-[#4FC3F7]"
        />
      </div>

      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={saving || !clientId.trim() || !clientSecret.trim()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input bg-[#4FC3F7] text-[#07070F] text-xs font-semibold hover:brightness-110 disabled:opacity-50"
        >
          {saving && <Loader2 size={11} className="animate-spin" />}
          Save &amp; enable sign-in
        </button>
        <span className="text-[10px] text-text-muted">Encrypted on your account; never shown again.</span>
      </div>

      {error && (
        <p className="text-xs text-accent-red flex items-center gap-1.5">
          <AlertCircle size={12} /> {error}
        </p>
      )}
    </form>
  );
}
