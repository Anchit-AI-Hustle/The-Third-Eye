// A neural voice that runs entirely in the browser: Kokoro, an 82M-parameter
// TTS model on WebGPU. Free, no key, nothing leaves the device; the cost is a
// one-time ~86 MB model download the browser caches. Adapted from
// adewaskar/jarvis (MIT). Anything that goes wrong returns false so the caller
// speaks with the system voice instead of going silent.

const KOKORO_URL = "https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js";
const MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
export const NATURAL_VOICE_KEY = "jarvis_natural_voice";
export const VOICE_PROFILE_KEY = "jarvis_voice_profile";
const DEFAULT_VOICE = "bm_george";
// One failure may be a lost GPU device; a run of them means this machine can't.
const MAX_FAILURES = 3;

type Kokoro = { generate: (text: string, o: { voice: string; speed?: number }) => Promise<{ toBlob: () => Blob }> };
type Importer = () => Promise<{ KokoroTTS: { from_pretrained: (m: string, o: object) => Promise<unknown> } }>;

let model: Kokoro | null = null;
let loading: Promise<Kokoro | null> | null = null;
let failed = false;
let failures = 0;
let progress = 0;
let current: HTMLAudioElement | null = null;
let generation = 0;
let gnaniReady: boolean | null = null;
let gnaniChecking: Promise<boolean> | null = null;
let gnaniFailures = 0;

export const naturalVoiceProgress = () => progress;
export const naturalVoiceSupported = () => typeof navigator !== "undefined" && "gpu" in navigator;
export const gnaniVoiceReady = () => gnaniReady === true;

// On by default on a computer; on a phone it waits to be switched on, since
// the voice is an 86 MB download a mobile data plan should not pay unasked.
export function naturalVoiceOn(): boolean {
  try {
    const set = localStorage.getItem(NATURAL_VOICE_KEY);
    if (set) return set === "1";
  } catch { /* storage blocked: fall through to the default */ }
  return typeof navigator !== "undefined" && !/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

/** Whether the model is loaded, so speaking with it costs no wait. */
export const naturalVoiceReady = () => model !== null;

const importKokoro: Importer = () => import(/* webpackIgnore: true */ KOKORO_URL);

export function loadNaturalVoice(importer: Importer = importKokoro): Promise<Kokoro | null> {
  if (model) return Promise.resolve(model);
  if (failed || !naturalVoiceSupported()) return Promise.resolve(null);
  loading ??= (async () => {
    try {
      const { KokoroTTS } = await importer();
      model = (await KokoroTTS.from_pretrained(MODEL, {
        dtype: "q8",
        device: "webgpu",
        progress_callback: (p: { progress?: number }) => { if (typeof p?.progress === "number") progress = p.progress / 100; },
      })) as Kokoro;
      progress = 1;
      return model;
    } catch (e) {
      console.warn("natural voice unavailable, using the system voice:", e);
      failed = true;
      return null;
    } finally {
      loading = null;
    }
  })();
  return loading;
}

export function splitSentences(text: string): string[] {
  const parts = text.replace(/\s+/g, " ").trim().match(/.+?(?:[.!?]+(?=\s|$)|$)/g) ?? [];
  const out: string[] = [];
  for (const raw of parts) {
    const s = raw.trim();
    if (!s) continue;
    // A fragment this short ("Ok.") sounds clipped on its own.
    if (out.length && (s.length < 12 || out[out.length - 1].length < 12)) out[out.length - 1] += ` ${s}`;
    else out.push(s);
  }
  return out.flatMap((s) => s.match(/.{1,400}(?:\s|$)/g)?.map((c) => c.trim()) ?? [s]);
}

type Speaker = { id?: string; gender?: "male" | "female" | "neutral"; voicePreference?: string; naturalVoice?: string };

// Each preset assistant has its own neural voice; a custom one gets the voice
// matching its gender and accent, so switching assistant changes how it sounds.
const PRESET_VOICES: Record<string, string> = {
  jarvis: "bm_george", friday: "bf_emma", edith: "af_heart", ultron: "am_michael", zeus: "am_fenrir", athena: "bf_isabella",
};

export function kokoroVoice(agent?: Speaker): string {
  if (!agent) return DEFAULT_VOICE;
  if (agent.naturalVoice) return agent.naturalVoice;
  if (agent.id && PRESET_VOICES[agent.id]) return PRESET_VOICES[agent.id];
  const british = /uk|british|daniel|arthur|oliver|kate|serena|moira|en-gb/i.test(agent.voicePreference ?? "");
  if (agent.gender === "male") return british ? "bm_george" : "am_michael";
  return british ? "bf_emma" : "af_heart";
}

export async function checkGnaniVoice(): Promise<boolean> {
  if (gnaniReady !== null) return gnaniReady;
  if (typeof fetch !== "function") { gnaniReady = false; return false; }
  gnaniChecking ??= (async () => {
    try {
      const r = await fetch("/api/tts", { method: "GET", cache: "no-store", signal: AbortSignal.timeout(4000) });
      if (!r.ok) { gnaniReady = false; return false; }
      const data = (await r.json().catch(() => null)) as { configured?: boolean } | null;
      gnaniReady = Boolean(data?.configured);
      return gnaniReady;
    } catch {
      gnaniReady = false;
      return false;
    } finally {
      gnaniChecking = null;
    }
  })();
  return gnaniChecking;
}

export function savedVoiceProfile(): string {
  try {
    return (localStorage.getItem(VOICE_PROFILE_KEY) || "").trim();
  } catch {
    return "";
  }
}

async function renderGnani(text: string, opts?: { gender?: string; gnaniVoice?: string }): Promise<string | null> {
  if (!text.trim()) return null;
  const profile = savedVoiceProfile();
  const voice = opts?.gnaniVoice || profile || undefined;
  const gender = opts?.gender === "female" ? "female" : "male";
  try {
    const r = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice, gender }),
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) {
      if (r.status === 503 || ++gnaniFailures >= MAX_FAILURES) gnaniReady = false;
      return null;
    }
    const blob = await r.blob();
    if (!blob.size) return null;
    gnaniFailures = 0;
    return URL.createObjectURL(blob);
  } catch {
    if (++gnaniFailures >= MAX_FAILURES) gnaniReady = false;
    return null;
  }
}

async function render(tts: Kokoro, text: string, voice: string): Promise<string | null> {
  try {
    const audio = await tts.generate(text, { voice, speed: 1.05 });
    failures = 0;
    return URL.createObjectURL(audio.toBlob());
  } catch (e) {
    console.error("natural voice generation failed:", e);
    if (++failures >= MAX_FAILURES) failed = true;
    return null;
  }
}

async function playSentences(
  sentences: string[],
  renderOne: (sentence: string) => Promise<string | null>,
  o: { volume?: number; onStart?: () => void; onEnd?: () => void }
): Promise<boolean> {
  const id = ++generation;
  let url = await renderOne(sentences[0] ?? "");
  if (!url) return false;
  for (let i = 0; url && id === generation; i++) {
    // The next sentence renders while this one plays.
    const pending = i + 1 < sentences.length ? renderOne(sentences[i + 1]) : null;
    const playing = url;
    const played = await new Promise<boolean>((done) => {
      const a = new Audio(playing);
      a.volume = o.volume ?? 1;
      current = a;
      a.onended = a.onerror = () => { URL.revokeObjectURL(playing); done(true); };
      // A phone refuses playback it doesn't count as started by a tap.
      a.play().then(() => { if (i === 0) o.onStart?.(); }, () => { URL.revokeObjectURL(playing); done(false); });
    });
    // Refused on the first sentence: hand the whole reply to the system voice.
    if (!played && i === 0) { current = null; return false; }
    url = pending ? await pending : null;
  }
  if (id === generation) current = null;
  o.onEnd?.();
  return true;
}

/** Speaks text sentence by sentence. Prefers native Gnani (/api/tts) with consistent gender/profile lock, falling back to Kokoro WebGPU, then false for system voice. */
export async function speakNatural(text: string, o: { voice?: string; gender?: string; gnaniVoice?: string; volume?: number; onStart?: () => void; onEnd?: () => void }): Promise<boolean> {
  const sentences = splitSentences(text);
  if (!sentences.length) return false;

  // 1) Native Gnani (Timbre v3.0 gender-locked human voice or Anchit Voice Clone option).
  if (await checkGnaniVoice()) {
    const ok = await playSentences(sentences, (s) => renderGnani(s, { gender: o.gender, gnaniVoice: o.gnaniVoice }), o);
    if (ok) return true;
  }

  // 2) On-device Kokoro WebGPU neural fallback.
  const tts = await loadNaturalVoice();
  if (!tts) return false;
  const voice = o.voice ?? DEFAULT_VOICE;
  return playSentences(sentences, (s) => render(tts, s, voice), o);
}

export function stopNatural() {
  generation++;
  current?.pause();
  current?.onended?.(new Event("ended"));
  current = null;
}

/** Test-only. */
export function resetNaturalVoice() {
  model = null; loading = null; failed = false; failures = 0; progress = 0; current = null;
  gnaniReady = null; gnaniChecking = null; gnaniFailures = 0;
}
