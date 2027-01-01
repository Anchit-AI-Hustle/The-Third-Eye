"use client";

import { useEffect, useRef, useState } from "react";
import { Check, KeyRound, Loader2, LogIn, MessageCircle, Smartphone, Trash2, Unlink, Upload } from "lucide-react";
import { OAuthAppSetup } from "@/components/settings/OAuthAppSetup";

interface SyncedChat { id: string; title: string; createdAt: string | null }
interface State {
  configured: boolean;
  jarvisNumber: string | null;
  linked: boolean;
  phone: string | null;
  notify: boolean;
  metaAvailable?: boolean;
  metaSource?: "server" | "user" | "none";
  metaCallbackUrl?: string;
  metaPortalUrl?: string;
  business?: { displayPhoneNumber: string; verifiedName: string | null; connectedAt: string } | null;
  phoneCompanion?: { active: boolean; seenAt: string | null };
  syncedChats?: { count: number; items: SyncedChat[] };
}
interface Pending { code: string; link: string | null; jarvisNumber: string | null }

const WA_BANNER: Record<string, string> = {
  connected: "WhatsApp Business connected. JARVIS can now send WhatsApp messages directly from your account.",
  no_account: "Signed in with Meta, but no WhatsApp Business phone number was found on your Meta Business account.",
  error: "WhatsApp Meta sign-in didn't finish. Try again.",
  store_error: "Meta approved WhatsApp access, but the app couldn't save it. Check database and encryption config.",
  not_set_up: "Configure Meta OAuth app credentials below to enable WhatsApp Business sign-in.",
};

export function WhatsAppCard() {
  const [s, setS] = useState<State | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [showMetaSetup, setShowMetaSetup] = useState(false);

  // WhatsApp Chat Sync state
  const fileRef = useRef<HTMLInputElement>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [showPaste, setShowPaste] = useState(false);
  const [pasteName, setPasteName] = useState("");
  const [pasteText, setPasteText] = useState("");

  const load = () => fetch("/api/whatsapp/link").then((r) => r.json()).then(setS).catch(() => setS(null));
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("whatsapp");
    if (q) {
      setBanner(WA_BANNER[q] ?? null);
      const clean = new URL(window.location.href);
      clean.searchParams.delete("whatsapp");
      if (!clean.searchParams.get("tab")) clean.searchParams.set("tab", "account");
      window.history.replaceState({}, "", clean.toString());
    }
    void load();
  }, []);

  async function call(method: string, body?: unknown) {
    setBusy(true); setNote(null);
    const r = await fetch("/api/whatsapp/link", { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).catch(() => null);
    const j = await r?.json().catch(() => ({}));
    setBusy(false);
    if (!r?.ok) setNote(j?.error ?? "Something went wrong.");
    return r?.ok ? j : null;
  }

  async function startLink() {
    const j = await call("POST");
    if (j) setPending(j);
  }

  async function unlink() {
    if (await call("DELETE")) { setPending(null); void load(); }
  }

  async function toggle(notify: boolean) {
    if (await call("PATCH", { notify })) setS((x) => (x ? { ...x, notify } : x));
  }

  async function disconnectBusiness() {
    setBusy(true);
    const r = await fetch("/api/connect/whatsapp", { method: "DELETE" }).catch(() => null);
    setBusy(false);
    if (r?.ok) {
      setBanner("Disconnected WhatsApp Business.");
      void load();
    }
  }

  async function syncFile(file: File) {
    setSyncing(true); setSyncNote(null);
    const fd = new FormData();
    fd.append("file", file);
    const r = await fetch("/api/whatsapp/sync", { method: "POST", body: fd }).catch(() => null);
    const j = await r?.json().catch(() => ({}));
    setSyncing(false);
    if (fileRef.current) fileRef.current.value = "";
    if (!r?.ok) {
      setSyncNote(j?.error ?? "Couldn't sync that WhatsApp export.");
      return;
    }
    setSyncNote(`Synced "${j.title}" (${j.messageCount || 0} messages) into Knowledge — JARVIS can now search and summarize it.`);
    void load();
  }

  async function syncPasted(e: React.FormEvent) {
    e.preventDefault();
    if (!pasteText.trim()) return;
    setSyncing(true); setSyncNote(null);
    const r = await fetch("/api/whatsapp/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: pasteName.trim() || undefined, text: pasteText }),
    }).catch(() => null);
    const j = await r?.json().catch(() => ({}));
    setSyncing(false);
    if (!r?.ok) {
      setSyncNote(j?.error ?? "Couldn't sync that chat transcript.");
      return;
    }
    setPasteName("");
    setPasteText("");
    setShowPaste(false);
    setSyncNote(`Synced "${j.title}" (${j.messageCount || 0} messages) into Knowledge.`);
    void load();
  }

  async function deleteSynced(id: string) {
    await fetch(`/api/whatsapp/sync?id=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
    void load();
  }

  const syncedItems = s?.syncedChats?.items ?? [];

  return (
    <section className="rounded-card border border-border-default bg-background-surface/30 p-4 sm:p-5 space-y-4">
      <div>
        <div className="flex items-center gap-2 mb-1">
          <MessageCircle size={15} className="text-success" />
          <h2 className="font-semibold text-text-primary text-sm flex-1">WhatsApp</h2>
          {s?.business && <span className="text-xs text-success">Business · {s.business.displayPhoneNumber}</span>}
          {!s?.business && s?.linked && <span className="text-xs text-success">Linked · {s.phone}</span>}
        </div>
        <p className="text-xs text-text-muted">
          Connect WhatsApp to send messages directly from JARVIS, chat from WhatsApp, get reminders &amp; briefings, and sync chat history into Knowledge.
        </p>
      </div>

      {banner && <p className="text-xs text-[#4FC3F7]">{banner}</p>}

      {!s ? (
        <div className="flex items-center gap-2 text-xs text-text-muted"><Loader2 size={12} className="animate-spin" /> Loading…</div>
      ) : (
        <>
          {/* 1. Sign in with Meta (WhatsApp Business Cloud API) */}
          <div className="space-y-2">
            <p className="text-xs font-medium text-text-primary">Sign in with Meta (WhatsApp Business)</p>
            {s.business ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-mono text-success">
                  <Check size={12} /> Connected{s.business.verifiedName ? ` · ${s.business.verifiedName}` : ""} ({s.business.displayPhoneNumber})
                </span>
                <a
                  href="/api/connect/whatsapp"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input bg-[#4FC3F7]/10 border border-[#4FC3F7]/30 text-[#4FC3F7] text-xs font-medium hover:bg-[#4FC3F7]/20"
                >
                  <LogIn size={12} /> Reconnect
                </a>
                <button
                  type="button"
                  onClick={() => void disconnectBusiness()}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input bg-accent-red/10 border border-accent-red/30 text-accent-red text-xs font-medium hover:bg-accent-red/20 disabled:opacity-50"
                >
                  <Unlink size={12} /> Disconnect
                </button>
              </div>
            ) : s.metaAvailable ? (
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href="/api/connect/whatsapp"
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-input bg-success/15 border border-success/30 text-success text-xs font-semibold hover:bg-success/25 transition-colors"
                >
                  <LogIn size={12} /> Sign in with Meta (WhatsApp Business)
                </a>
                <span className="text-[11px] text-text-muted">Direct sending &amp; webhook delivery via your own WhatsApp Business number.</span>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowMetaSetup((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input bg-success/15 border border-success/30 text-success text-xs font-medium hover:bg-success/25 transition-colors"
                  >
                    <KeyRound size={12} /> {showMetaSetup ? "Close Meta setup" : "Set up Meta sign-in for WhatsApp"}
                  </button>
                  <span className="text-[11px] text-text-muted">One Meta App enables WhatsApp Business, Facebook Pages &amp; Instagram sign-in.</span>
                </div>
                {showMetaSetup && s.metaCallbackUrl && s.metaPortalUrl && (
                  <OAuthAppSetup
                    appId="meta"
                    label="Meta (WhatsApp, Facebook & Instagram)"
                    callbackUrl={s.metaCallbackUrl}
                    extraCallbackUrl={s.metaCallbackUrl.replace("/api/connect/whatsapp/callback", "/api/connect/social/facebook/callback")}
                    portalUrl={s.metaPortalUrl}
                    hint="Create a Meta App with Facebook Login for Business & WhatsApp product, then whitelist both callback URLs below."
                    onSaved={() => {
                      setShowMetaSetup(false);
                      void load();
                    }}
                  />
                )}
              </div>
            )}
          </div>

          {/* 2. Deployment Bot Link (LINK <code>) & Phone Companion status */}
          <div className="pt-3 border-t border-border-default/60 space-y-2">
            {s.configured ? (
              s.linked ? (
                <div className="space-y-2.5">
                  <label className="flex items-center gap-2 text-sm text-text-secondary">
                    <input type="checkbox" checked={s.notify} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
                    Send reminders and briefings to WhatsApp ({s.phone})
                  </label>
                  <button type="button" onClick={() => void unlink()} disabled={busy}
                    className="px-3 py-1.5 rounded-input border border-border-default text-xs text-text-secondary hover:text-accent-red disabled:opacity-50">Unlink</button>
                </div>
              ) : pending ? (
                <div className="space-y-2 text-sm text-text-secondary">
                  <p>Send this from your WhatsApp{pending.jarvisNumber ? <> to <span className="font-mono">+{pending.jarvisNumber}</span></> : null} within 15 minutes:</p>
                  <p className="text-lg text-text-primary">LINK {pending.code}</p>
                  <div className="flex items-center gap-2">
                    {pending.link && (
                      <a href={pending.link} target="_blank" rel="noreferrer"
                        className="px-3 py-1.5 rounded-input bg-success/15 border border-success/30 text-success text-xs font-medium">Open WhatsApp</a>
                    )}
                    <button type="button" onClick={() => void load()} className="px-3 py-1.5 text-xs text-text-muted hover:text-text-secondary">I&apos;ve sent it</button>
                  </div>
                </div>
              ) : (
                <button type="button" onClick={() => void startLink()} disabled={busy}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input bg-success/15 border border-success/30 text-success text-xs font-medium disabled:opacity-50">
                  {busy && <Loader2 size={12} className="animate-spin" />} Link my WhatsApp number
                </button>
              )
            ) : (
              <div className="flex items-start gap-2 text-xs text-text-muted">
                <Smartphone size={13} className="mt-0.5 shrink-0 text-[#4FC3F7]" />
                <span>
                  {s.phoneCompanion?.active
                    ? "Phone companion active: WhatsApp sends from Assistant automatically route to your phone (and auto-send when Accessibility is enabled on Android)."
                    : "Direct usage ready: asking JARVIS to WhatsApp any contact opens WhatsApp pre-filled (or routes to your phone once signed into the mobile app)."}
                </span>
              </div>
            )}
          </div>

          {/* 3. WhatsApp Chat Sync into JARVIS Knowledge */}
          <div className="pt-3 border-t border-border-default/60 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm text-text-primary font-medium">Sync WhatsApp chats to JARVIS</p>
              {syncedItems.length > 0 && (
                <span className="text-[11px] font-mono text-success">{syncedItems.length} synced</span>
              )}
            </div>
            <p className="text-xs text-text-muted">
              In WhatsApp, open any chat → <strong>Export chat</strong> (Without Media) and upload the <span className="font-mono">.txt</span> file (or paste messages). JARVIS indexes it in your private Knowledge base so you can search, summarize, or extract tasks from your WhatsApp history.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileRef}
                type="file"
                accept=".txt,text/plain"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void syncFile(f);
                }}
              />
              <button
                type="button"
                disabled={syncing}
                onClick={() => fileRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input bg-[#4FC3F7]/10 border border-[#4FC3F7]/30 text-[#4FC3F7] text-xs font-medium hover:bg-[#4FC3F7]/20 disabled:opacity-50"
              >
                {syncing ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
                Upload WhatsApp export (.txt)
              </button>
              <button
                type="button"
                onClick={() => setShowPaste((v) => !v)}
                className="px-3 py-1.5 rounded-input border border-border-default text-xs text-text-secondary hover:text-text-primary"
              >
                {showPaste ? "Cancel paste" : "Paste chat text"}
              </button>
            </div>

            {showPaste && (
              <form onSubmit={syncPasted} className="space-y-2 pt-1">
                <input
                  type="text"
                  value={pasteName}
                  onChange={(e) => setPasteName(e.target.value)}
                  placeholder="Chat name (optional, e.g. Mom or Work Group)"
                  className="w-full px-2.5 py-1.5 rounded-input bg-background-base border border-border-default text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-[#4FC3F7]"
                />
                <textarea
                  rows={4}
                  required
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder="Paste WhatsApp exported lines here..."
                  className="w-full px-2.5 py-1.5 rounded-input bg-background-base border border-border-default text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-[#4FC3F7]"
                />
                <button
                  type="submit"
                  disabled={syncing || !pasteText.trim()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input bg-[#4FC3F7] text-[#07070F] text-xs font-semibold disabled:opacity-50"
                >
                  {syncing && <Loader2 size={11} className="animate-spin" />} Sync chat
                </button>
              </form>
            )}

            {syncNote && <p className="text-xs text-[#4FC3F7]">{syncNote}</p>}

            {syncedItems.length > 0 && (
              <ul className="space-y-1 pt-1">
                {syncedItems.map((c) => (
                  <li key={c.id} className="flex items-center justify-between gap-2 text-xs text-text-secondary rounded-input border border-border-default/60 bg-background-base/40 px-2.5 py-1.5">
                    <span className="truncate">{c.title}</span>
                    <button
                      type="button"
                      onClick={() => void deleteSynced(c.id)}
                      aria-label={`Remove synced chat ${c.title}`}
                      className="text-text-muted hover:text-accent-red flex-none"
                    >
                      <Trash2 size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
      {note && <p className="text-xs text-warning">{note}</p>}
      <OpenClawBridge />
    </section>
  );
}

// OpenClaw already runs on the user's own WhatsApp; this token lets it hand
// messages to JARVIS (POST /api/bridge/message) without Meta's API.
function OpenClawBridge() {
  const [active, setActive] = useState<boolean | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    fetch("/api/bridge/token").then((r) => r.json()).then((j) => setActive(!!j.active)).catch(() => setActive(false));
  }, []);

  async function call(method: "POST" | "DELETE") {
    setBusy(true);
    const j = await fetch("/api/bridge/token", { method }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    setBusy(false);
    if (!j) return;
    setToken(j.token ?? null);
    setActive(method === "POST");
  }

  return (
    <div className="pt-4 border-t border-border-default/60 space-y-2">
      <p className="text-sm text-text-primary font-medium">Use your own number through OpenClaw</p>
      <p className="text-xs text-text-muted">
        Install the <span className="font-mono">jarvis</span> skill from <span className="font-mono">integrations/openclaw</span> and give it this token as <span className="font-mono">JARVIS_TOKEN</span>. OpenClaw then passes your WhatsApp messages to JARVIS and sends back its replies.
      </p>
      {token && (
        <div className="space-y-1">
          <p className="text-xs text-warning">Copy it now - it won&apos;t be shown again.</p>
          <div className="flex items-center gap-2">
            <code className="flex-1 min-w-0 truncate rounded-input border border-border-default bg-background-base px-2 py-1.5 text-xs text-text-primary">{token}</code>
            <button type="button" onClick={() => { void navigator.clipboard.writeText(token); setCopied(true); }}
              className="px-3 py-1.5 rounded-input border border-border-default text-xs text-text-secondary hover:text-text-primary">{copied ? "Copied" : "Copy"}</button>
          </div>
        </div>
      )}
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => { setCopied(false); void call("POST"); }} disabled={busy || active === null}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input bg-success/15 border border-success/30 text-success text-xs font-medium disabled:opacity-50">
          {busy && <Loader2 size={12} className="animate-spin" />} {active ? "Replace token" : "Create OpenClaw token"}
        </button>
        {active && (
          <button type="button" onClick={() => { setToken(null); void call("DELETE"); }} disabled={busy}
            className="px-3 py-1.5 rounded-input border border-border-default text-xs text-text-secondary hover:text-accent-red disabled:opacity-50">Revoke</button>
        )}
      </div>
    </div>
  );
}
