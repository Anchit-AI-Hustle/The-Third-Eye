"use client";

import { useEffect, useState, useCallback } from "react";
import { Mic, Smartphone, Keyboard, Sparkles, Check, AudioLines, ShieldCheck, Cpu } from "lucide-react";
import { deviceReducesMotion, motionPref, setMotionPref } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { LISTENER_HERE } from "@/components/lifelog/LifeLogRecorder";
import { useActivationConfig } from "@/hooks/useActivationConfig";
import { maybeRequestShake } from "@/hooks/useJarvisTriggers";
import {
  WAKE_PRESETS,
  formatHotkey,
  reservedHotkey,
  type GestureId,
  type Hotkey,
} from "@/lib/activation";
import { CONFIRM_ACTIONS_KEY, confirmActionsOn } from "@/lib/explicitRequest";
import { LOCAL_AI_KEY, loadLocalModel, localModelOn, localModelProgress, localModelSupported } from "@/lib/localModel";
import { loadNaturalVoice, NATURAL_VOICE_KEY, naturalVoiceOn, naturalVoiceProgress, naturalVoiceSupported } from "@/lib/naturalVoice";

const GESTURES: { id: GestureId; label: string; desc: string }[] = [
  { id: "shake", label: "Device Shake", desc: "Shake your phone firmly twice" },
  { id: "swipe_up", label: "Swipe Up from Nav", desc: "Swipe up from the bottom assistant orb" },
  { id: "double_tap", label: "Two-Finger Tap", desc: "Tap anywhere on the screen with two fingers" },
];

export function ActivationSettings() {
  const { config, update } = useActivationConfig();
  const [saved, setSaved] = useState(false);
  const [customOn, setCustomOn] = useState(() => !WAKE_PRESETS.includes(config.selectedWakeWord as typeof WAKE_PRESETS[number]));
  const [customDraft, setCustomDraft] = useState(() => customOn ? config.selectedWakeWord : "");
  const [recording, setRecording] = useState(false);

  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 2000);
    return () => clearTimeout(t);
  }, [saved]);

  const set = useCallback(<K extends keyof typeof config>(key: K, value: (typeof config)[K]) => {
    update(key, value);
    setSaved(true);
  }, [update]);

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") { setRecording(false); return; }
      if (e.repeat) return;
      const key = e.key === " " ? " " : e.key.length === 1 ? e.key.toLowerCase() : "";
      if (!key) return;
      if (!e.metaKey && !e.ctrlKey && !e.altKey) return;
      const next: Hotkey = {
        mod: e.metaKey || e.ctrlKey,
        alt: e.altKey,
        shift: e.shiftKey,
        key,
      };
      if (reservedHotkey(next)) return;
      set("hotkey", next);
      setRecording(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, set]);


  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between pb-1">
        <div>
          <h2 className="text-sm font-semibold text-text-primary flex items-center gap-2">
            <Sparkles size={15} className="text-accent-blue" />
            Assistant activation
          </h2>
          <p className="text-xs text-text-muted mt-0.5">
            Wake word, phone gestures, and a desktop hotkey - from any screen.
          </p>
        </div>
        {saved && (
          <span className="text-xs text-success flex items-center gap-1 font-mono">
            <Check size={13} /> Saved
          </span>
        )}
      </div>

      <section className="bg-background-surface border border-border-default rounded-card p-5 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-input bg-accent-blue/10 text-accent-blue">
              <Mic size={16} />
            </div>
            <div>
              <h3 className="text-sm font-medium text-text-primary">Voice activation</h3>
              <p className="text-xs text-text-muted">Always-on wake word</p>
            </div>
          </div>
          <Toggle enabled={config.wakeWordEnabled} onChange={(v) => set("wakeWordEnabled", v)} />
        </div>

        {config.wakeWordEnabled && (
          <div className="pt-3 border-t border-border-default space-y-3">
            <div>
              <p className="text-xs text-text-muted mb-1.5">Wake phrase</p>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {WAKE_PRESETS.map((phrase) => (
                  <button
                    key={phrase}
                    type="button"
                    onClick={() => { setCustomOn(false); set("selectedWakeWord", phrase); }}
                    className={cn(
                      "py-2 px-3 rounded-input text-xs font-medium border transition-colors",
                      !customOn && config.selectedWakeWord === phrase
                        ? "bg-accent-blue/15 border-accent-blue/50 text-accent-blue"
                        : "bg-background-elevated border-border-default text-text-muted hover:text-text-primary"
                    )}
                  >
                    “{phrase}”
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setCustomOn(true)}
                  className={cn(
                    "py-2 px-3 rounded-input text-xs font-medium border transition-colors",
                    customOn
                      ? "bg-accent-blue/15 border-accent-blue/50 text-accent-blue"
                      : "bg-background-elevated border-border-default text-text-muted hover:text-text-primary"
                  )}
                >
                  Custom
                </button>
              </div>
              {customOn && (
                <input
                  value={customDraft}
                  onChange={(e) => setCustomDraft(e.target.value)}
                  onBlur={() => { const v = customDraft.trim(); if (v) set("selectedWakeWord", v); }}
                  onKeyDown={(e) => { if (e.key === "Enter") { const v = customDraft.trim(); if (v) set("selectedWakeWord", v); } }}
                  placeholder="Your phrase"
                  className="mt-2 w-full bg-background-base border border-border-default rounded-input px-3 py-2 text-sm text-text-primary outline-none focus:border-accent-blue/50"
                />
              )}
            </div>

            <div>
              <div className="flex justify-between text-xs text-text-muted mb-1">
                <span>Mic sensitivity</span>
                <span className="font-mono">{Math.round(config.wakeWordSensitivity * 100)}%</span>
              </div>
              <input
                type="range"
                min="0.2"
                max="1.0"
                step="0.05"
                value={config.wakeWordSensitivity}
                onChange={(e) => set("wakeWordSensitivity", parseFloat(e.target.value))}
                className="w-full h-1.5 bg-background-elevated rounded-input appearance-none cursor-pointer accent-[#4FC3F7]"
              />
            </div>
            <ClosedAppWake />
          </div>
        )}
      </section>

      <section className="bg-background-surface border border-border-default rounded-card p-5 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-input bg-accent-blue/10 text-accent-blue">
              <Smartphone size={16} />
            </div>
            <div>
              <h3 className="text-sm font-medium text-text-primary">Gesture activation</h3>
              <p className="text-xs text-text-muted">Motion and touch on mobile</p>
            </div>
          </div>
          <Toggle
            enabled={config.gestureEnabled}
            onChange={(v) => {
              set("gestureEnabled", v);
              if (v) maybeRequestShake({ ...config, gestureEnabled: v });
            }}
          />
        </div>

        {config.gestureEnabled && (
          <div className="pt-3 border-t border-border-default space-y-3">
            <div className="space-y-2">
              {GESTURES.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => {
                    set("selectedGesture", g.id);
                    if (g.id === "shake") maybeRequestShake({ ...config, selectedGesture: g.id });
                  }}
                  className={cn(
                    "flex items-start justify-between w-full p-3 rounded-input border text-left transition-colors",
                    config.selectedGesture === g.id
                      ? "bg-accent-blue/10 border-accent-blue/40 text-text-primary"
                      : "bg-background-elevated border-border-default text-text-secondary hover:text-text-primary"
                  )}
                >
                  <div>
                    <span className="text-xs font-semibold block">{g.label}</span>
                    <span className="text-[11px] text-text-muted">{g.desc}</span>
                  </div>
                  {config.selectedGesture === g.id && <Check size={14} className="text-accent-blue flex-none mt-0.5" />}
                </button>
              ))}
            </div>
            <div className="flex items-center justify-between pt-1">
              <span className="text-xs text-text-muted">Haptic vibration on trigger</span>
              <Toggle enabled={config.hapticFeedback} onChange={(v) => set("hapticFeedback", v)} />
            </div>
          </div>
        )}
      </section>

      <section className="bg-background-surface border border-border-default rounded-card p-5 space-y-3">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-input bg-accent-blue/10 text-accent-blue">
            <Keyboard size={16} />
          </div>
          <div>
            <h3 className="text-sm font-medium text-text-primary">Keyboard shortcut</h3>
            <p className="text-xs text-text-muted">Quick launch on desktop - Cmd+K is the command palette</p>
          </div>
        </div>
        <div className="flex items-center justify-between pt-1">
          <span className="text-xs text-text-muted">Global activation hotkey</span>
          <button
            type="button"
            onClick={() => setRecording(true)}
            className={cn(
              "px-3 py-1.5 rounded-input border font-mono text-xs font-semibold",
              recording
                ? "bg-accent-blue/15 border-accent-blue/50 text-accent-blue"
                : "bg-background-elevated border-border-default text-accent-blue hover:border-accent-blue/40"
            )}
          >
            {recording ? "Press a shortcut…" : formatHotkey(config.hotkey)}
          </button>
        </div>
      </section>

      <NaturalVoice />
      <OnDeviceModel />
      <Animations />
      <AskBeforeActing />
    </div>
  );
}

// On: animations and 3D effects run even when the device asks for reduced motion.
function Animations() {
  const [full, setFull] = useState(false);
  const [deviceReduces, setDeviceReduces] = useState(false);
  useEffect(() => { setFull(motionPref() === "full"); setDeviceReduces(deviceReducesMotion()); }, []);
  const toggle = (v: boolean) => { setFull(v); setMotionPref(v ? "full" : "device"); };
  return (
    <section className="bg-background-surface border border-border-default rounded-card p-5 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-input bg-accent-blue/10 text-accent-blue">
            <Sparkles size={16} />
          </div>
          <div>
            <h3 className="text-sm font-medium text-text-primary">Always show animations</h3>
            <p className="text-xs text-text-muted">
              Motion, 3D effects and page transitions, even when this device has Reduce Motion on.
              {deviceReduces ? " Reduce Motion is on here, so they are paused unless this is on." : " Reduce Motion is off here, so they already run."}
            </p>
          </div>
        </div>
        <Toggle enabled={full} onChange={toggle} />
      </div>
    </section>
  );
}

// Off: what you ask for directly (send this email, build this app) runs at
// once. On: every send, post and publish waits for your Confirm.
function AskBeforeActing() {
  const [on, setOn] = useState(false);
  useEffect(() => { setOn(confirmActionsOn()); }, []);
  const toggle = (v: boolean) => {
    setOn(v);
    try { localStorage.setItem(CONFIRM_ACTIONS_KEY, v ? "1" : "0"); } catch { /* private mode */ }
  };
  return (
    <section className="bg-background-surface border border-border-default rounded-card p-5 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-input bg-accent-blue/10 text-accent-blue">
            <ShieldCheck size={16} />
          </div>
          <div>
            <h3 className="text-sm font-medium text-text-primary">Confirm before acting</h3>
            <p className="text-xs text-text-muted">
              Off: when you tell JARVIS to send, post or publish something, it does it straight away. On: every one waits for your Confirm.
              Either way, anything JARVIS decides on its own, or picks up from an email or web page, still asks first.
            </p>
          </div>
        </div>
        <Toggle enabled={on} onChange={toggle} />
      </div>
    </section>
  );
}

// Free neural voice that runs in the browser (lib/naturalVoice.ts).
function NaturalVoice() {
  const [on, setOn] = useState(false);
  const [supported, setSupported] = useState(true);
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => { setOn(naturalVoiceOn()); setSupported(naturalVoiceSupported()); }, []);

  async function toggle(v: boolean) {
    setOn(v);
    try { localStorage.setItem(NATURAL_VOICE_KEY, v ? "1" : "0"); } catch { /* private mode: stays off next visit */ }
    if (!v) { setStatus(null); return; }
    setStatus("Downloading the voice (about 86 MB, once)…");
    const tick = setInterval(() => setStatus(`Downloading the voice… ${Math.round(naturalVoiceProgress() * 100)}%`), 500);
    const ready = await loadNaturalVoice();
    clearInterval(tick);
    setStatus(ready ? "Ready. Replies read aloud use the natural voice." : "Couldn't load it here, so the system voice is used.");
  }

  return (
    <section className="bg-background-surface border border-border-default rounded-card p-5 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-input bg-accent-blue/10 text-accent-blue">
            <AudioLines size={16} />
          </div>
          <div>
            <h3 className="text-sm font-medium text-text-primary">Natural voice</h3>
            <p className="text-xs text-text-muted">A natural, human-sounding voice. It runs on your device, so nothing you hear is sent anywhere</p>
          </div>
        </div>
        <Toggle enabled={on} onChange={(v) => void toggle(v)} />
      </div>
      {!supported && <p className="text-xs text-warning">This browser has no WebGPU, so the system voice is used. Recent Chrome or Edge on a computer has it.</p>}
      {status && <p className="text-xs text-text-secondary">{status}</p>}
    </section>
  );
}

// Free language model that runs in the browser (lib/localModel.ts).
function OnDeviceModel() {
  const [on, setOn] = useState(false);
  const [supported, setSupported] = useState(true);
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => { setOn(localModelOn()); setSupported(localModelSupported()); }, []);

  async function toggle(v: boolean) {
    setOn(v);
    try { localStorage.setItem(LOCAL_AI_KEY, v ? "1" : "0"); } catch { /* private mode: stays off next visit */ }
    if (!v) { setStatus(null); return; }
    setStatus("Downloading the model (about 2 GB, once)…");
    const tick = setInterval(() => setStatus(`Downloading the model… ${Math.round(localModelProgress() * 100)}%`), 500);
    const ready = await loadLocalModel();
    clearInterval(tick);
    setStatus(ready ? "Ready. It answers whenever no cloud AI can." : "Couldn't load it on this device, so replies need a cloud AI.");
  }

  return (
    <section className="bg-background-surface border border-border-default rounded-card p-5 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-input bg-accent-blue/10 text-accent-blue">
            <Cpu size={16} />
          </div>
          <div>
            <h3 className="text-sm font-medium text-text-primary">On-device AI</h3>
            <p className="text-xs text-text-muted">A free model that runs on this device and answers when no cloud AI is available. It writes and explains; it cannot send, open or search</p>
          </div>
        </div>
        <Toggle enabled={on} onChange={(v) => void toggle(v)} />
      </div>
      {!supported && <p className="text-xs text-warning">This browser has no WebGPU, so it can&apos;t run here. Recent Chrome or Edge on a computer has it.</p>}
      {status && <p className="text-xs text-text-secondary">{status}</p>}
    </section>
  );
}

function Toggle({ enabled, onChange }: { enabled: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      onClick={() => onChange(!enabled)}
      className={cn(
        "w-9 h-5 rounded-full relative transition-colors flex-none",
        enabled ? "bg-accent-blue" : "bg-background-elevated border border-border-default"
      )}
    >
      <span className={cn(
        "absolute top-0.5 w-4 h-4 rounded-full bg-white transition-transform",
        enabled ? "translate-x-4" : "translate-x-0.5"
      )} />
    </button>
  );
}

type WakeNative = {
  setWakeWord: (o: { on: boolean }) => Promise<unknown>;
  listeningStatus: () => Promise<{ wake?: boolean; wakeReady?: boolean; error?: string | null }>;
};
const capacitor = () => (globalThis as { Capacitor?: { getPlatform?: () => string; Plugins?: Record<string, unknown> } }).Capacitor;

// "Hey JARVIS" with the app closed. Android spots the name on the phone in the
// background; iOS lets only Siri listen while apps are closed; a computer runs
// the small helper from /wake, which opens talk mode when it hears the name.
function ClosedAppWake() {
  const [platform, setPlatform] = useState<"android" | "ios" | "desktop" | null>(null);
  const [on, setOn] = useState(false);
  const [ready, setReady] = useState(true);
  const native = () => capacitor()?.Plugins?.DeviceControl as Partial<WakeNative> | undefined;

  useEffect(() => {
    const p = capacitor()?.getPlatform?.();
    if (p === "android" && native()?.setWakeWord) setPlatform("android");
    else if (p === "ios" || /iPhone|iPad|iPod/i.test(navigator.userAgent)) setPlatform("ios");
    else if (!/Android|Mobile/i.test(navigator.userAgent)) setPlatform("desktop");
  }, []);

  useEffect(() => {
    if (platform !== "android") return;
    const poll = () => void native()?.listeningStatus?.().then((st) => { setOn(!!st.wake); setReady(st.wakeReady !== false); }).catch(() => {});
    poll();
    const t = setInterval(poll, 4_000);
    return () => clearInterval(t);
  }, [platform]);

  if (!platform) return null;
  const host = typeof location !== "undefined" ? location.origin : "";
  return (
    <div className="pt-3 border-t border-border-default space-y-2">
      <p className="text-xs font-medium text-text-primary">When the app is closed</p>
      {platform === "android" && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-text-muted">
            {on && !ready ? "Getting the on-device voice model ready (36 MB, once)…" : "Listen for “Hey JARVIS” on this phone, screen off or app closed. Only the name is recognised, on the phone itself."}
          </p>
          <Toggle enabled={on} onChange={(v) => { setOn(v); void native()?.setWakeWord?.({ on: v }); }} />
        </div>
      )}
      {platform === "ios" && (
        <p className="text-xs text-text-muted">
          iPhone lets only Siri listen while apps are closed. Say <span className="text-text-primary">“Hey Siri, talk to Jarvis”</span> and The Third Eye opens ready to talk.
        </p>
      )}
      {platform === "desktop" && <ComputerListener host={host} />}
    </div>
  );
}

// The install command carries a token that lets this computer file its Life
// Log chunks (transcribe + lifelog scopes only), so it logs the day with the
// browser closed, as well as answering to "Hey JARVIS".
function ComputerListener({ host }: { host: string }) {
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const mint = async () => {
    setBusy(true);
    const j = await fetch("/api/listener/token", { method: "POST" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    setBusy(false);
    if (!j?.token) { setNote("Couldn't create the command. Try again."); return; }
    setToken(j.token);
    // Only this computer then checks for its listener (lifelog/LifeLogRecorder).
    try { localStorage.setItem(LISTENER_HERE, "1"); } catch { /* storage blocked: tab may log too */ }
  };
  const revoke = async () => {
    const ok = await fetch("/api/listener/token", { method: "DELETE" }).then((r) => r.ok).catch(() => false);
    setToken(null);
    setNote(ok ? "Computers stopped logging. “Hey JARVIS” still works there." : "Couldn't stop them. Try again.");
  };
  const arg = token ?? "";
  return (
    <div className="space-y-1.5">
      <p className="text-xs text-text-muted">
        Install the listener once and this computer listens all day with no tab open: “Hey JARVIS” opens talk mode, and what you say is logged to your Life Log, where tasks and reminders are picked up. The name is spotted offline; speech is sent for transcription in 45-second pieces, silence skipped.
      </p>
      {!token ? (
        <div className="flex gap-2">
          <button type="button" disabled={busy} onClick={() => void mint()}
            className="px-3 py-1.5 rounded-input text-xs font-medium bg-accent-blue/15 border border-accent-blue/50 text-accent-blue disabled:opacity-50">
            {busy ? "Creating…" : "Set up this computer"}
          </button>
          <button type="button" onClick={() => void revoke()}
            className="px-3 py-1.5 rounded-input text-xs border border-border-default text-text-muted hover:text-text-primary">
            Stop logging on computers
          </button>
        </div>
      ) : (
        <>
          <p className="text-xs text-text-muted">Mac - paste in Terminal (shown once; it holds this computer&apos;s key):</p>
          <code className="block text-[11px] bg-background-base border border-border-default rounded-input px-2 py-1.5 text-text-primary break-all select-all">
            curl -fsSL {host}/wake/install-mac.sh | bash -s -- {arg}
          </code>
          <p className="text-xs text-text-muted">Windows - paste in PowerShell:</p>
          <code className="block text-[11px] bg-background-base border border-border-default rounded-input px-2 py-1.5 text-text-primary break-all select-all">
            {"& ([scriptblock]::Create((irm " + host + "/wake/install-windows.ps1))) " + arg}
          </code>
        </>
      )}
      {note && <p className="text-xs text-text-muted">{note}</p>}
    </div>
  );
}
