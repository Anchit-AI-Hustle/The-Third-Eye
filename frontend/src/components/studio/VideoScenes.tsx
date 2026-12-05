"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Clapperboard, Loader2, Film, Download, AlertTriangle, Mic, Tv, Layers } from "lucide-react";
import { recordGeneration } from "@/lib/generations";
import { assembleEpisode, type Aspect, type Soundtrack } from "@/lib/episodeVideo";
import { saveMedia } from "@/lib/mediaFile";
import { SoundtrackPicker } from "@/components/studio/SoundtrackPicker";
import { AiFieldBar } from "@/components/studio/AiFieldBar";
const POLL_LIMIT_MS = 10 * 60_000;

interface Scene { n: number; title: string; seconds: number; prompt: string; narration: string }
type JobState = { status: "idle" | "rendering" | "done" | "error"; url?: string; msg?: string };
type Episode = { status: "idle" | "building" | "done" | "error"; progress?: number; url?: string; ext?: string; msg?: string };

// Turns a finished Video Studio script into real clips, then into one episode
// file. Clips are paid renders, so nothing starts on its own: each shot has its
// own Render button, and "Render all" says how many paid jobs it is about to
// start and asks first. Assembling the episode happens in the browser.
export function VideoScenes({ script, title, accent, aspect = "16:9", seconds, tool = "video" }: { script: string; title: string; accent: string; aspect?: Aspect; seconds?: number; tool?: string }) {
  const [scenes, setScenes] = useState<Scene[] | null>(null);
  const [planning, setPlanning] = useState(false);
  const [providerConfigured, setProviderConfigured] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clips, setClips] = useState<Record<number, JobState>>({});
  const [voices, setVoices] = useState<Record<number, JobState>>({});
  const [episode, setEpisode] = useState<Episode>({ status: "idle" });
  const [soundtrack, setSoundtrack] = useState<Soundtrack | null>(null);
  const [queueing, setQueueing] = useState(false);
  const polls = useRef<Record<string, ReturnType<typeof setInterval>>>({});

  useEffect(() => { setScenes(null); setClips({}); setVoices({}); setEpisode({ status: "idle" }); setError(null); }, [script, aspect, seconds]);

  const stopPoll = useCallback((key: string) => {
    const t = polls.current[key];
    if (t) { clearInterval(t); delete polls.current[key]; }
  }, []);

  useEffect(() => {
    const active = polls.current;
    return () => { for (const t of Object.values(active)) clearInterval(t); };
  }, []);

  useEffect(() => () => { if (episode.url) URL.revokeObjectURL(episode.url); }, [episode.url]);

  async function plan() {
    setPlanning(true); setError(null);
    try {
      const res = await fetch("/api/tools/video", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ script, seconds }),
      });
      const d = await res.json();
      if (!res.ok) { setError(d.error ?? `HTTP ${res.status}`); return; }
      setScenes(d.scenes ?? []);
      setProviderConfigured(d.configured === true);
    } catch {
      setError("Network error - please try again.");
    } finally { setPlanning(false); }
  }

  // Clips and voice-overs are the same submit-then-poll job; only the payload and
  // where the result lands differ.
  async function submit(
    kind: "clip" | "voice",
    scene: Scene,
    set: typeof setClips,
    onDone?: (url: string, jobId: string) => void,
  ) {
    const key = `${kind}:${scene.n}`;
    set((p) => ({ ...p, [scene.n]: { status: "rendering" } }));
    const fail = (msg: string) => set((p) => ({ ...p, [scene.n]: { status: "error", msg } }));
    try {
      const res = await fetch("/api/tools/video", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(kind === "clip" ? { scene: { prompt: scene.prompt, seconds: scene.seconds, aspect } } : { narration: scene.narration }),
      });
      const d = await res.json();
      if (!res.ok || !d.jobId) return fail(d.error ?? `HTTP ${res.status}`);
      stopPoll(key);
      const giveUp = Date.now() + POLL_LIMIT_MS;
      const charged = kind === "clip" ? "&charged=video.render" : "";
      polls.current[key] = setInterval(async () => {
        if (Date.now() > giveUp) { stopPoll(key); return fail("Still not finished after 10 minutes. The provider may be stuck; try again."); }
        try {
          const r = await fetch(`/api/tools/video?id=${encodeURIComponent(d.jobId)}${charged}`);
          const s = await r.json();
          if (s.status === "succeeded" && s.url) {
            stopPoll(key);
            set((p) => ({ ...p, [scene.n]: { status: "done", url: s.url } }));
            onDone?.(s.url, d.jobId);
          } else if (s.status === "succeeded" && !s.url) {
            stopPoll(key);
            fail(s.error || "The render finished without a media file.");
          } else if (s.status === "failed" || s.status === "canceled" || s.error) {
            stopPoll(key);
            fail(s.error || "Render failed.");
          }
        } catch { /* keep polling */ }
      }, 4000);
    } catch {
      fail("Network error.");
    }
  }

  const renderClip = (scene: Scene) =>
    submit("clip", scene, setClips, (url, jobId) =>
      recordGeneration({
        app: "video", appLabel: tool === "reel" ? "Reel Studio · Clip" : "Video Studio · Clip", tool,
        title: `${title} - ${scene.n}. ${scene.title}`,
        kind: "video",
        inputs: [{ label: "Shot prompt", value: scene.prompt }, { label: "Length", value: `${scene.seconds}s` }],
        output: url,
        meta: { scene: scene.n, jobId },
      }));

  const ready = scenes?.filter((s) => clips[s.n]?.status === "done") ?? [];
  const idle = (m: Record<number, JobState>, n: number) => !m[n] || m[n].status === "idle" || m[n].status === "error";
  const pendingClips = scenes?.filter((s) => idle(clips, s.n)) ?? [];
  const pendingVoices = scenes?.filter((s) => s.narration && idle(voices, s.n)) ?? [];

  async function renderAll() {
    const jobs = pendingClips.length + pendingVoices.length;
    if (!jobs || !confirm(`Start ${pendingClips.length} clip render${pendingClips.length === 1 ? "" : "s"}${pendingVoices.length ? ` and ${pendingVoices.length} voice-over${pendingVoices.length === 1 ? "" : "s"}` : ""}? Each one is a paid render.`)) return;
    setQueueing(true);
    try {
      // Staggered, not simultaneous: the provider throttles bursts of new jobs.
      for (const s of pendingClips) { await renderClip(s); await new Promise((r) => setTimeout(r, 1500)); }
      for (const s of pendingVoices) { await submit("voice", s, setVoices); await new Promise((r) => setTimeout(r, 1500)); }
    } finally { setQueueing(false); }
  }

  async function buildEpisode() {
    if (!scenes) return;
    // Client-side mux only — AI clip renders were already charged per shot.
    setEpisode({ status: "building", progress: 0 });
    try {
      const { blob, ext } = await assembleEpisode({
        title,
        aspect,
        soundtrack: soundtrack ?? undefined,
        // A shot with no rendered clip is drawn in code for its planned length.
        shots: scenes.map((s) => ({
          title: s.title,
          clipUrl: clips[s.n]?.status === "done" ? clips[s.n].url : undefined,
          seconds: s.seconds,
          narration: s.narration,
          voiceUrl: voices[s.n]?.status === "done" ? voices[s.n].url : undefined,
        })),
        onProgress: (p) => setEpisode((e) => (e.status === "building" ? { ...e, progress: p } : e)),
      });
      setEpisode({ status: "done", url: URL.createObjectURL(blob), ext });
    } catch (e) {
      setEpisode({ status: "error", msg: e instanceof Error ? e.message : "Could not build the episode." });
    }
  }

  const drawnCount = scenes ? scenes.length - ready.length : 0;
  const fileName = `${title.replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "episode"}.${episode.ext ?? "webm"}`;

  return (
    <div className="border-t border-border-default p-5 space-y-4">
      <div className="flex items-center gap-2 flex-wrap">
        <Clapperboard size={15} style={{ color: accent }} />
        <span className="hud-label" style={{ color: accent }}>Render episode</span>
        {!scenes && (
          <button onClick={plan} disabled={planning}
            className="ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-input border border-border-default text-[11px] text-text-secondary hover:text-text-primary disabled:opacity-50">
            {planning ? <Loader2 size={12} className="animate-spin" /> : <Film size={12} />}
            {planning ? "Breaking down…" : "Build shot list"}
          </button>
        )}
        {scenes && providerConfigured && (pendingClips.length + pendingVoices.length > 0 || queueing) && (
          <button onClick={renderAll} disabled={queueing}
            className="ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-input text-[11px] font-semibold text-[#07070F] hover:brightness-110 disabled:opacity-50"
            style={{ background: accent }}>
            {queueing ? <Loader2 size={12} className="animate-spin" /> : <Layers size={12} />}
            {queueing ? "Starting renders…" : `Render all (${pendingClips.length + pendingVoices.length})`}
          </button>
        )}
      </div>

      {!scenes && !planning && (
        <p className="text-xs text-text-muted">
          Build a shot list, add a soundtrack, and export an animated {aspect === "9:16" ? "reel" : "episode"} in this browser without paying for AI clips or voice-over. If available, those are optional paid renders.
        </p>
      )}

      {scenes && !providerConfigured && (
        <p role="status" className="text-xs text-text-muted">
          AI clips and voice-over are unavailable. You can still export animated shots with subtitles and an optional soundtrack.
        </p>
      )}

      {error && (
        <p className="flex items-start gap-1.5 text-xs text-warning">
          <AlertTriangle size={13} className="flex-none mt-0.5" />{error}
        </p>
      )}

      {scenes?.map((s) => {
        const c = clips[s.n] ?? { status: "idle" as const };
        const v = voices[s.n] ?? { status: "idle" as const };
        return (
          <div key={s.n} className="rounded-input border border-border-default bg-background-base p-3 space-y-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold text-text-primary">{s.n}. {s.title}</span>
              <span className="text-[10px] font-mono text-text-muted">{s.seconds}s</span>
              {providerConfigured && <div className="ml-auto flex items-center gap-1.5">
                {s.narration && (
                  <button onClick={() => submit("voice", s, setVoices)} disabled={v.status === "rendering"}
                    className="flex items-center gap-1.5 px-2.5 py-1 rounded-input border border-border-default text-[11px] text-text-secondary hover:text-text-primary disabled:opacity-50">
                    {v.status === "rendering" ? <Loader2 size={11} className="animate-spin" /> : <Mic size={11} />}
                    {v.status === "rendering" ? "Voicing…" : v.status === "done" ? "Re-voice (paid)" : "Voice (paid)"}
                  </button>
                )}
                <button onClick={() => renderClip(s)} disabled={c.status === "rendering"}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded-input text-[11px] font-semibold text-[#07070F] hover:brightness-110 disabled:opacity-50"
                  style={{ background: accent }}>
                  {c.status === "rendering" ? <Loader2 size={11} className="animate-spin" /> : <Film size={11} />}
                  {c.status === "rendering" ? "Rendering…" : c.status === "done" ? "Re-render (paid)" : "Render (paid)"}
                </button>
              </div>}
            </div>
            <div className="flex flex-wrap items-center text-[11px] text-text-secondary">
              <span>Shot prompt</span>
              <AiFieldBar tool={{ label: tool === "reel" ? "Reel Studio" : "Video Studio", purpose: "a shot prompt a video model can render" }}
                field={{ name: `shot-${s.n}`, label: `Shot ${s.n}: ${s.title}`, type: "textarea", placeholder: "what the camera sees" }}
                value={s.prompt}
                context={{ Title: s.title, Narration: s.narration, Script: script.slice(0, 500) }}
                onChange={(v) => setScenes((prev) => prev?.map((row) => row.n === s.n ? { ...row, prompt: v } : row) ?? prev)} />
            </div>
            <textarea value={s.prompt} rows={2} onChange={(e) => setScenes((prev) => prev?.map((row) => row.n === s.n ? { ...row, prompt: e.target.value } : row) ?? prev)}
              className="w-full bg-background-surface border border-border-default rounded-input px-2 py-1.5 text-[11px] leading-relaxed text-text-secondary outline-none resize-y" />
            {s.narration && (
              <>
                <div className="flex flex-wrap items-center text-[11px] text-text-secondary">
                  <Mic size={11} className="text-text-muted" />
                  <span>Narration</span>
                  <AiFieldBar tool={{ label: tool === "reel" ? "Reel Studio" : "Video Studio", purpose: "a spoken line over this shot" }}
                    field={{ name: `narration-${s.n}`, label: `Narration ${s.n}`, type: "textarea", placeholder: "what is said" }}
                    value={s.narration}
                    context={{ Title: s.title, "Shot prompt": s.prompt, Script: script.slice(0, 500) }}
                    onChange={(v) => setScenes((prev) => prev?.map((row) => row.n === s.n ? { ...row, narration: v } : row) ?? prev)} />
                </div>
                <textarea value={s.narration} rows={2} onChange={(e) => setScenes((prev) => prev?.map((row) => row.n === s.n ? { ...row, narration: e.target.value } : row) ?? prev)}
                  className="w-full bg-background-surface border border-border-default rounded-input px-2 py-1.5 text-[11px] leading-relaxed text-text-primary outline-none resize-y" />
              </>
            )}
            {c.status === "error" && <p className="text-[11px] text-accent-red">{c.msg}</p>}
            {v.status === "error" && <p className="text-[11px] text-accent-red">Voice-over: {v.msg}</p>}
            {v.status === "done" && v.url && <audio controls src={v.url} className="w-full h-8" />}
            {c.status === "done" && c.url && (
              <div className="space-y-1.5">
                <video controls src={c.url} className="w-full rounded-input bg-black" />
                <button type="button" onClick={() => saveMedia(c.url!, `${title} ${s.n}`).catch(() => setError("Could not download this clip."))}
                  className="inline-flex items-center gap-1 text-[11px] text-text-muted hover:text-text-primary">
                  <Download size={11} /> Save clip - the provider link expires in about an hour
                </button>
              </div>
            )}
          </div>
        );
      })}

      {scenes && (
        <div className="rounded-input border p-3 space-y-2" style={{ borderColor: accent }}>
          <div className="flex items-center gap-2 flex-wrap">
            <Tv size={14} style={{ color: accent }} />
            <span className="text-xs font-semibold text-text-primary">{aspect === "9:16" ? "Reel file (9:16)" : "Episode file"}</span>
            <button onClick={buildEpisode} disabled={!scenes.length || episode.status === "building"}
              className="ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-input text-[11px] font-semibold text-[#07070F] hover:brightness-110 disabled:opacity-50"
              style={{ background: accent }}>
              {episode.status === "building" ? <Loader2 size={12} className="animate-spin" /> : <Tv size={12} />}
              {episode.status === "building" ? `Assembling… ${Math.round((episode.progress ?? 0) * 100)}%` : episode.status === "done" ? (aspect === "9:16" ? "Rebuild reel" : "Rebuild episode") : (aspect === "9:16" ? "Build reel file" : "Build episode file")}
            </button>
          </div>
          <p className="text-[11px] text-text-muted">
            {`${aspect === "9:16" ? "" : "Title card, "}${scenes.length} shot${scenes.length === 1 ? "" : "s"} with subtitles${Object.values(voices).some((v) => v.status === "done") ? " and voice-over" : ""}${soundtrack ? ", soundtrack underneath" : ""}${aspect === "9:16" ? "" : ", end card"}, assembled live on this device, so keep this tab in front.${drawnCount ? ` ${drawnCount === scenes.length ? "Every shot is" : `${drawnCount} unrendered shot${drawnCount === 1 ? " is" : "s are"}`} rendered as an animated scene.` : ""}`}
          </p>
          <SoundtrackPicker onChange={setSoundtrack} accent={accent} />
          {episode.status === "error" && <p className="text-[11px] text-accent-red">{episode.msg}</p>}
          {episode.status === "done" && episode.url && (
            <div className="space-y-1.5">
              <video controls src={episode.url} className={`rounded-input bg-black ${aspect === "9:16" ? "w-full max-w-xs mx-auto block" : "w-full"}`} />
              <button type="button" onClick={() => saveMedia(episode.url!, fileName.replace(/\.[a-z0-9]+$/i, "")).catch(() => setEpisode({ status: "error", msg: "Could not download the episode." }))}
                className="inline-flex items-center gap-1 text-[11px] font-semibold hover:brightness-110" style={{ color: accent }}>
                <Download size={11} /> Download {fileName}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
