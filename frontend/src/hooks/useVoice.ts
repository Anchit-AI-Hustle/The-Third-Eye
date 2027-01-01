"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import { checkGnaniVoice, gnaniVoiceReady, kokoroVoice, loadNaturalVoice, naturalVoiceOn, naturalVoiceReady, speakNatural, stopNatural } from "@/lib/naturalVoice";
import { downsample, encodeWav, PcmClip, TARGET_RATE } from "@/lib/pcmClip";

import { useWakeLock } from "./useWakeLock";

export type AudioState = "idle" | "waiting" | "speaking" | "transcribing";

// ─── Voice STT (speech-gated AudioContext capture) ───────────────────────────

export interface VoiceSTTCallbacks {
  onTranscript: (text: string) => void;
  onInterim?: (text: string) => void;   // live partial text while speaking
  onLevel?: (level: number) => void;    // 0-100 audio level
  onSpeechStart?: () => void;
  onSpeechEnd?: () => void;
  shouldSuppress?: () => boolean;       // return true to ignore audio (e.g. TTS active)
  lang?: string;
}

// Time-domain peak, 0–1. Averaging FFT bins hides speech: a few loud low
// bins disappear into a hundred silent ones, so the old threshold never fired
// and the server never received audio when the browser recognizer was down.
const SPEECH_PEAK = 0.02;
const BARGE_PEAK = 0.12;
// A phrase ends after this much quiet. Shorter cut sentences in two at a
// natural pause, and Whisper transcribes fragments much worse than sentences.
const SILENCE_MS = 1100;
// Audio kept from just before speech is detected, so the first word is whole.
const PRE_ROLL_S = 0.5;
// Speech has to clear the room's own level by this factor, and last this long,
// before a phrase is sent: fans, traffic and keyboard clicks otherwise reach
// Whisper, which turns noise into "Thank you." in any language. Measured in
// time, not frames: the loop runs at 30 to 120 frames a second depending on
// the screen and power mode, so a frame count dropped "yes" and "haan" on one
// device and let clicks through on another.
const NOISE_MARGIN = 2.5;
const MIN_SPEECH_MS = 200;
// Steady loud sound (music, a TV) never falls quiet, so a phrase is closed here
// instead of recording for ever and never being transcribed.
const MAX_PHRASE_MS = 30_000;
const BARGE_HOLD_MS = 280;
// The assistant speaks through the OS voice (speechSynthesis), which Chrome's
// echo cancellation does not hear, so its own voice comes back through the
// mic. Learn how loud that echo is at the start of each reply, then count
// only sustained sound clearly above it as the user talking over it.
const ECHO_LEARN_MS = 600;
const ECHO_MARGIN = 1.6;
const ECHO_DECAY = 0.998;
const BARGE_MS = 240;

const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/**
 * A transcript that is the assistant's own words heard back: every word but
 * one in ten appears, in order, in what it just said. A user reply adds words
 * of its own ("yes, send the email to John") or reorders them, so it passes.
 */
export function isEchoOf(transcript: string, spoken: string): boolean {
  const heard = words(transcript);
  if (heard.length < 3) return false;
  const said = words(spoken);
  // Longest common subsequence of the two word lists.
  let prev = new Array(said.length + 1).fill(0);
  for (const h of heard) {
    const row = [0];
    for (let j = 0; j < said.length; j++) row.push(h === said[j] ? prev[j] + 1 : Math.max(prev[j + 1], row[j]));
    prev = row;
  }
  return heard.length - prev[said.length] <= Math.floor(heard.length * 0.1);
}

/**
 * The user's words with the assistant's own heard back removed: any run of
 * five or more words that also occurs, in order, in what it just said. What is
 * left is what the user added ("…sir, did you mean Lenskart? Yes, go ahead").
 */
export function stripEcho(transcript: string, spoken: string): string {
  const tokens = transcript.split(/\s+/).filter(Boolean);
  const said = words(spoken).join(" ");
  if (!said || tokens.length < 5) return transcript;
  const key = (t: string) => words(t).join(" ");
  const keep = new Array(tokens.length).fill(true);
  for (let i = 0; i < tokens.length; i++) {
    let j = i;
    while (j < tokens.length && ` ${said} `.includes(` ${tokens.slice(i, j + 1).map(key).filter(Boolean).join(" ")} `)) j++;
    if (j - i >= 5) { for (let k = i; k < j; k++) keep[k] = false; i = j - 1; }
  }
  return tokens.filter((_, i) => keep[i]).join(" ").replace(/^[\s,.;:!?-]+/, "").trim();
}

// What the assistant last said, when it started, and until when a transcript
// of it counts as echo (Infinity while it is still speaking). The recognizer
// hands back its last words within a second or so of the voice stopping.
const ECHO_TEXT_MS = 1_500;
// Watchdog for the OS voice: a reply that has not started by this point was
// dropped, and one still "speaking" well past its length lost its end event.
const SPEECH_START_TIMEOUT_MS = 3_000;
const SPEECH_MS_PER_CHAR = 90;
const SPEECH_END_GRACE_MS = 4_000;
const lastSpoken = { text: "", startedAt: 0, until: 0 };
// A reply heard back after a long tail of room echo still counts for this long.
const ECHO_STRIP_MS = 30_000;
const ttsSpeaking = () => lastSpoken.until === Infinity;

export function createBargeDetector(now: () => number = Date.now) {
  let since = 0;
  let echo = 0;
  let loud = 0;
  return {
    reset() { since = 0; echo = 0; loud = 0; },
    /**
     * True once the user has spoken over the assistant. While it is speaking
     * that means clearly above its own echo; in the short pause after it stops
     * there is no echo left, so a normal voice counts at once.
     */
    check(peak: number, speaking = true): boolean {
      if (!speaking) return peak >= BARGE_PEAK;
      const t = now();
      if (!since) since = t;
      if (t - since < ECHO_LEARN_MS) { echo = Math.max(echo, peak); return false; }
      if (peak >= Math.max(BARGE_PEAK, echo * ECHO_MARGIN)) {
        if (!loud) loud = t;
        if (t - loud >= BARGE_MS) { loud = 0; return true; }
        return false;
      }
      loud = 0;
      echo = Math.max(echo * ECHO_DECAY, peak);
      return false;
    },
  };
}

export function pcmPeak(buf: Uint8Array): number {
  let peak = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = Math.abs(buf[i] - 128) / 128;
    if (v > peak) peak = v;
  }
  return peak;
}

/** Record each spoken phrase and transcribe it on the server when the browser recognizer returns nothing. */
function armUtteranceRecorder(
  analyser: AnalyserNode,
  active: () => boolean,
  suppressed: () => boolean,
  lang: () => string | undefined,
  emit: (text: string) => void,
  onTranscribing: () => void,
  onBarge: () => void,
  onEmpty: () => void,
  onFail: () => void,
  skip: () => boolean,
): () => void {
  const ctx = analyser.context as AudioContext;
  if (typeof ctx.createScriptProcessor !== "function") return () => {};
  let raf = 0;
  let voiced = false;
  let silenceAt = 0;
  let stopped = false;
  let holdUntil = 0;
  let barged = false;
  let floor = 0;
  let floorSeeded = false;
  let speechMs = 0;
  let voicedAt = 0;
  let lastTick = Date.now();
  const barge = createBargeDetector();
  let replyStart = 0;
  // Raw samples rather than a MediaRecorder: see lib/pcmClip.ts.
  const clip = new PcmClip(ctx.sampleRate, Math.round(ctx.sampleRate * PRE_ROLL_S));
  const tap = ctx.createScriptProcessor(4096, 1, 1);
  const mute = ctx.createGain();
  mute.gain.value = 0;
  tap.onaudioprocess = (e) => { if (!stopped) clip.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
  analyser.connect(tap);
  tap.connect(mute);
  mute.connect(ctx.destination);

  const drop = () => {
    clip.drop();
    voiced = false;
    silenceAt = 0;
    speechMs = 0;
  };

  const flush = async (blob: Blob) => {
    if (stopped || blob.size < 400 || skip()) return;
    onTranscribing();
    try {
      const fd = new FormData();
      fd.append("audio", blob, "speech.wav");
      const code = lang();
      if (code) fd.append("lang", code);
      fd.append("hint", navigator.language || "en");
      const res = await fetch("/api/transcribe", { method: "POST", body: fd, signal: AbortSignal.timeout(25_000) });
      const data = await res.json().catch(() => ({}));
      const text = res.ok && typeof data?.text === "string" ? data.text.trim() : "";
      if (!res.ok) onFail();
      if (text && !skip()) emit(text);
      else onEmpty();
    } catch {
      onFail();
      onEmpty();
    }
  };

  const begin = () => {
    if (!clip.recording) clip.start();
  };

  const end = () => {
    if (speechMs < MIN_SPEECH_MS) { drop(); return; }
    if (clip.recording) void flush(encodeWav(downsample(clip.stop(), ctx.sampleRate, TARGET_RATE), TARGET_RATE));
    voiced = false;
    silenceAt = 0;
    speechMs = 0;
  };

  const time = new Uint8Array(analyser.fftSize);
  const tick = () => {
    if (stopped || !active()) return;
    analyser.getByteTimeDomainData(time);
    const peak = pcmPeak(time);
    const now = Date.now();
    const dt = Math.min(50, now - lastTick);
    lastTick = now;
    if (suppressed()) {
      // A phrase still recording when the reply starts would capture the
      // assistant's voice along with the user's.
      if (voiced) drop();
      if (lastSpoken.startedAt !== replyStart) { replyStart = lastSpoken.startedAt; barge.reset(); }
      if (!barged && barge.check(peak, ttsSpeaking())) {
        barged = true;
        onBarge();
        drop();
        holdUntil = Date.now() + BARGE_HOLD_MS;
      }
      raf = requestAnimationFrame(tick);
      return;
    }
    barge.reset();
    barged = false;
    const threshold = Math.max(SPEECH_PEAK, floor * NOISE_MARGIN);
    // Seeded once: re-seeding whenever the level read exactly zero made the
    // first loud frame of speech the room's level, and the speaker inaudible.
    if (!voiced) { floor = floorSeeded ? floor * 0.98 + peak * 0.02 : peak; floorSeeded = true; }
    if (peak >= threshold) {
      if (voiced) speechMs += dt;
      if (now >= holdUntil) {
        if (!voiced) { voiced = true; voicedAt = now; begin(); }
        silenceAt = 0;
      }
      if (voiced && now - voicedAt > MAX_PHRASE_MS) end();
    } else {
      if (voiced && Date.now() >= holdUntil) {
        if (!silenceAt) silenceAt = Date.now();
        else if (Date.now() - silenceAt > SILENCE_MS) end();
      }
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);

  return () => {
    stopped = true;
    cancelAnimationFrame(raf);
    drop();
    tap.onaudioprocess = null;
    try { analyser.disconnect(tap); tap.disconnect(); mute.disconnect(); } catch { /* already disconnected */ }
  };
}

export function useVoiceSTT(cb: VoiceSTTCallbacks) {
  const [audioState, setAudioState] = useState<AudioState>("idle");
  const [supported, setSupported] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  // "network" / "audio-capture" mean recognition is running but never gets a
  // result back — the mic looks "on" forever with nothing to show for it.
  // "no-speech" is just silence between utterances and isn't surfaced.
  const [recognitionIssue, setRecognitionIssue] = useState<string | null>(null);
  const [whisperAvailable, setWhisperAvailable] = useState<boolean | null>(null);

  const activeRef = useRef(false);
  const cbRef = useRef(cb);
  useEffect(() => { cbRef.current = cb; }, [cb]);

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastTranscriptRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const stuckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wakeLock = useWakeLock();

  const armStuck = () => {
    if (stuckTimer.current) clearTimeout(stuckTimer.current);
    // Web Speech can report "speech ended" and then never return text. Don't
    // leave the composer on "thinking" after the server has also had its turn.
    stuckTimer.current = setTimeout(() => {
      stuckTimer.current = null;
      cbRef.current.onInterim?.("");
    }, 9000);
  };
  const clearStuck = () => {
    if (stuckTimer.current) { clearTimeout(stuckTimer.current); stuckTimer.current = null; }
  };

  const emitTranscript = useCallback((text: string) => {
    let t = text.trim();
    if (!t || cbRef.current.shouldSuppress?.()) return;
    if (Date.now() < lastSpoken.until && isEchoOf(t, lastSpoken.text)) return;
    if (lastSpoken.text && Date.now() - lastSpoken.until < ECHO_STRIP_MS) t = stripEcho(t, lastSpoken.text);
    if (words(t).length === 0) return;
    const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();
    const now = Date.now();
    if (norm(t) && norm(t) === norm(lastTranscriptRef.current.text) && now - lastTranscriptRef.current.at < 6000) return;
    lastTranscriptRef.current = { text: t, at: now };
    setRecognitionIssue(null);
    clearStuck();
    cbRef.current.onInterim?.("");
    cbRef.current.onTranscript(t);
  }, []);

  useEffect(() => {
    const mic = typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
    setSupported(mic);

    // Check Whisper (200 = available + key set, 503 = no key)
    fetch("/api/transcribe", { method: "POST", body: new FormData() })
      .then((r) => setWhisperAvailable(r.status === 200))
      .catch(() => setWhisperAvailable(false));
  }, []);

  const stopEarRef = useRef<(() => void) | null>(null);
  const resumeCtxRef = useRef<(() => void) | null>(null);
  const startMeter = useCallback(async (opened?: AudioContext) => {
    if (streamRef.current) { void opened?.close().catch(() => {}); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      if (!activeRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        void opened?.close().catch(() => {});
        return;
      }
      streamRef.current = stream;
      const ctx = opened ?? new AudioContext();
      // Chrome/Safari can hand back a context in "suspended" state — the await
      // above breaks the direct user-gesture chain autoplay policy checks for.
      // Suspended means getByteFrequencyData reads all zeros forever, so the
      // level meter looks dead even though the mic itself is live.
      if (ctx.state === "suspended") void ctx.resume();
      // A context opened from an effect (wake-word auto-start) stays suspended
      // until the next gesture, and a suspended analyser reads silence forever.
      if (resumeCtxRef.current) {
        window.removeEventListener("pointerdown", resumeCtxRef.current);
        window.removeEventListener("keydown", resumeCtxRef.current);
      }
      const resumeCtx = () => { void audioCtxRef.current?.resume(); };
      resumeCtxRef.current = resumeCtx;
      window.addEventListener("pointerdown", resumeCtx);
      window.addEventListener("keydown", resumeCtx);
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      audioCtxRef.current = ctx;
      const time = new Uint8Array(analyser.fftSize);
      stopEarRef.current?.();
      stopEarRef.current = armUtteranceRecorder(
        analyser,
        () => activeRef.current,
        () => !!cbRef.current.shouldSuppress?.(),
        // Only a language the user picked is forced; otherwise the server
        // detects it (Hindi and Hinglish forced to "en" came back as English
        // nonsense) and falls back to the device language for noise.
        () => cbRef.current.lang || undefined,
        emitTranscript,
        () => {
          cbRef.current.onSpeechEnd?.();
          setAudioState("transcribing");
          armStuck();
        },
        () => { cbRef.current.onSpeechStart?.(); },
        () => {
          setAudioState("waiting");
          cbRef.current.onInterim?.("");
        },
        () => setRecognitionIssue("server"),
        () => false,
      );
      const tick = () => {
        if (!activeRef.current) return;
        analyser.getByteTimeDomainData(time);
        const level = Math.min(100, Math.round(pcmPeak(time) * 140));
        cbRef.current.onLevel?.(level);
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch (error) {
      void opened?.close().catch(() => {});
      setRecognitionIssue(error instanceof Error ? error.message : "Microphone unavailable");
      setPermissionDenied(true);
      activeRef.current = false;
      setAudioState("idle");
      wakeLock.release();
    }
  }, [emitTranscript, wakeLock]);

  const stopMeter = useCallback(() => {
    stopEarRef.current?.();
    stopEarRef.current = null;
    if (resumeCtxRef.current) {
      window.removeEventListener("pointerdown", resumeCtxRef.current);
      window.removeEventListener("keydown", resumeCtxRef.current);
      resumeCtxRef.current = null;
    }
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    audioCtxRef.current?.close().catch(() => {});
    streamRef.current = null;
    audioCtxRef.current = null;
    cbRef.current.onLevel?.(0);
  }, []);

  const enable = useCallback(async () => {
    if (activeRef.current) return;
    const canMic = typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
    if (!canMic) return;
    activeRef.current = true;
    setPermissionDenied(false);
    setRecognitionIssue(null);
    // Mid-conversation the screen must not sleep, or the mic is suspended.
    wakeLock.acquire();
    // Opened and resumed here, still inside the tap: Safari only runs an
    // AudioContext started from a gesture. One made after the await below stays
    // suspended, the level meter reads silence, and no phrase is ever recorded.
    let ctx: AudioContext | undefined;
    try { ctx = new AudioContext(); void ctx.resume(); } catch { /* no Web Audio */ }

    // All transcription now comes from speech-gated PCM segments.
    await startMeter(ctx);
    // Browser SpeechRecognition is intentionally not started: it receives raw
    // microphone audio outside the speech gate.
    if (activeRef.current && streamRef.current) setAudioState("waiting");
  }, [startMeter, wakeLock]);

  const disable = useCallback(() => {
    activeRef.current = false;
    clearStuck();
    stopMeter();
    setAudioState("idle");
    setRecognitionIssue(null);
    wakeLock.release();
  }, [stopMeter, wakeLock]);

  useEffect(() => {
    if (!supported) return;

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      // iOS ends the microphone track while an installed app is in the
      // background; reopen it, or the recorder hears nothing when the user returns.
      if (activeRef.current && streamRef.current?.getAudioTracks().some((t) => t.readyState === "ended")) {
        stopMeter();
        void startMeter();
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [supported, startMeter, stopMeter]);

  return { audioState, supported, permissionDenied, recognitionIssue, whisperAvailable, enable, disable };
}

// backward-compat alias
export const useWhisperSTT = useVoiceSTT;

// ─── TTS ─────────────────────────────────────────────────────────────────────

const ABBREVIATION = /\b(?:mr|mrs|ms|dr|st|vs|etc|e\.g|i\.e|no|approx)\.$/i;

const INITIAL = /(?:^|\s)\p{Lu}\.$/u;
const LIST_MARKER = /^\s*(?:\d+[.)]|[-*+#>]+)\s*$/;

/**
 * Splits streamed reply text into the sentences that are complete so far, so
 * the first one can be spoken while the rest is still being written. Text
 * inside an unfinished code block waits for the block to close.
 */
export function takeSentences(text: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  let start = 0;
  const end = /([.!?…]["')\]]*)(\s+)|\n+/g;
  let m: RegExpExecArray | null;
  while ((m = end.exec(text))) {
    const cut = m.index + (m[1]?.length ?? 0);
    const piece = text.slice(start, cut);
    if ((piece.match(/```/g)?.length ?? 0) % 2) continue;
    if (m[1] && (ABBREVIATION.test(piece.trimEnd()) || INITIAL.test(piece.trimEnd()))) continue;
    // "1." or "-" alone is a list marker whose item is still to come.
    if (LIST_MARKER.test(piece)) continue;
    if (piece.trim()) sentences.push(piece.trim());
    start = m.index + m[0].length;
  }
  return { sentences, rest: text.slice(start) };
}

/** The words a person would say: no markup, link addresses, table rules or stray symbols read out as "asterisk". */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "code block")
    .replace(/`[^`]+`/g, (m) => m.slice(1, -1))
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/(?:www\.)?([^\s/)]+)[^\s)]*/g, "$1")
    .replace(/<[^>\s][^>]*>/g, " ")
    .replace(/^[ \t]*\|?[ \t:|-]*-{3,}[ \t:|-]*$/gm, "")
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row: string) => `${row.split("|").map((c) => c.trim()).filter(Boolean).join(", ")}.`)
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>+\s?/gm, "")
    .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/(^|\s)_([^_]+)_(?=\s|[.,!?]|$)/g, "$1$2")
    .replace(/[*#`|~]+/g, " ")
    .replace(/([^\s.!?:;,।])[ \t]*\n{2,}/g, "$1. ")
    .replace(/\n/g, " ")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F000}-\u{1F0FF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{1F1E6}-\u{1F1FF}\u{200D}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SPEAK_MAX = 220;

/**
 * One utterance per sentence, long ones cut at a comma or space. Chrome stops
 * a network voice about 15 seconds into an utterance, mid-word; short pieces
 * finish well inside that, so nothing is left unsaid.
 */
export function speechChunks(text: string, max = SPEAK_MAX): string[] {
  if (text.length <= max) return text ? [text] : [];
  const out: string[] = [];
  for (const sentence of text.match(/.+?(?:[.!?।…]+["')\]]*(?=\s|$)|$)\s*/g) ?? [text]) {
    let s = sentence.trim();
    while (s.length > max) {
      const cut = Math.max(s.lastIndexOf(", ", max), s.lastIndexOf(" ", max));
      const at = cut > max / 2 ? cut + 1 : max;
      out.push(s.slice(0, at).trim());
      s = s.slice(at).trim();
    }
    if (s) out.push(s);
  }
  return out;
}

const SCRIPT_LANGS: [RegExp, string][] = [
  [/[\u0900-\u097F]/, "hi-IN"], [/[\u0980-\u09FF]/, "bn-IN"], [/[\u0A00-\u0A7F]/, "pa-IN"], [/[\u0A80-\u0AFF]/, "gu-IN"],
  [/[\u0B80-\u0BFF]/, "ta-IN"], [/[\u0C00-\u0C7F]/, "te-IN"], [/[\u0C80-\u0CFF]/, "kn-IN"], [/[\u0D00-\u0D7F]/, "ml-IN"],
];
// Arabic, Urdu and Persian share one script; the device's own language decides between them.
const ARABIC_SCRIPT = /[\u0600-\u06FF]/;

/** The language a sentence is written in, when its script says so. An English voice reads Hindi script as silence or noise. */
export function scriptLang(text: string, device = typeof navigator !== "undefined" ? navigator.language : ""): string | undefined {
  if (ARABIC_SCRIPT.test(text)) return /^(ar|ur|fa|ps)/i.test(device) ? device : "ur-PK";
  return SCRIPT_LANGS.find(([re]) => re.test(text))?.[1];
}

// Cross-browser TTS hardening:
// - iOS Safari requires a user-gesture-initiated speak() before any TTS
//   works for the session. The previous unlock immediately cancel()ed the
//   warm-up utterance which silently kills the unlock itself.
// - iOS Safari often returns 0 voices for the first ~200ms; await
//   voiceschanged with a polling fallback (the event sometimes never fires).
// - Chrome kills long utterances after ~15s; replies are spoken in short
//   pieces (speechChunks) so none runs that long.
// - Defensive cancel + resume before each speak to prevent the iOS
//   paused-after-cancel deadlock.

const isIOS = typeof navigator !== "undefined"
  && /iPad|iPhone|iPod/.test(navigator.userAgent)
  && !(window as any).MSStream;

let ttsUnlocked = false;

function unlockTTS() {
  if (ttsUnlocked || typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    const u = new SpeechSynthesisUtterance(" ");
    u.volume = 0;
    u.onend = () => { ttsUnlocked = true; };
    u.onerror = () => { ttsUnlocked = true; };
    window.speechSynthesis.speak(u);
  } catch { /* noop */ }
}

async function waitForVoices(timeoutMs = 1500): Promise<SpeechSynthesisVoice[]> {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return [];
  let voices = window.speechSynthesis.getVoices();
  if (voices.length > 0) return voices;
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.speechSynthesis.removeEventListener("voiceschanged", finish);
      resolve(window.speechSynthesis.getVoices());
    };
    window.speechSynthesis.addEventListener("voiceschanged", finish);
    const start = Date.now();
    const tick = () => {
      voices = window.speechSynthesis.getVoices();
      if (voices.length > 0 || Date.now() - start > timeoutMs) finish();
      else setTimeout(tick, 100);
    };
    tick();
  });
}

const TTS_KEY = "jarvis_tts_enabled_v2";

// Neural and network voices sound like a person; the old desktop SAPI voices
// and eSpeak sound like a machine.
const HUMAN = /natural|neural|online|premium|enhanced|siri|google/i;
const ROBOTIC = /\b(david|mark|zira|hazel|george|susan|espeak|compact|novelty|bad news|bells|boing|bubbles|cellos|whisper|zarvox|trinoids|albert|jester|organ|superstar|wobble)\b/i;

const FEMALE = /female|samantha|victoria|zira|karen|moira|tessa|kate|serena|susan|hazel|fiona|veena|allison|\bava\b|heera|kalpana|lekha|neerja|swara|aria|jenny|sonia|libby|natasha|emma|isabella|google us english/i;
const MALE = /\bmale\b|daniel|alex|david|mark|arthur|oliver|\bfred\b|rishi|aaron|\btom\b|gordon|\blee\b|ravi|hemant|prabhat|madhur|\bguy\b|ryan|thomas|william|eric|christopher/i;

export function voiceGender(v: SpeechSynthesisVoice | undefined): "male" | "female" | undefined {
  if (!v) return undefined;
  if (FEMALE.test(v.name)) return "female";
  return MALE.test(v.name) ? "male" : undefined;
}

export type VoiceGender = "male" | "female" | "neutral";

/** The agent's chosen voice (its first listed name that exists here), else the most human voice of its gender. */
export function humanVoice(voices: SpeechSynthesisVoice[], preference: string | undefined, language: string, gender?: VoiceGender): SpeechSynthesisVoice | undefined {
  const lang = (language || "en").slice(0, 2).toLowerCase();
  const pool = voices.filter((v) => v.lang?.toLowerCase().startsWith(lang));
  const candidates = pool.length ? pool : voices.filter((v) => v.lang?.toLowerCase().startsWith("en"));
  for (const alt of (preference ?? "").split("|").map((s) => s.trim()).filter(Boolean)) {
    let re: RegExp;
    // A custom profile's preference is typed by hand and may not be a valid pattern.
    try { re = new RegExp(alt, "i"); } catch { continue; }
    const hit = candidates.find((v) => re.test(v.name));
    if (hit) return hit;
  }
  const want = gender === "male" || gender === "female" ? gender : undefined;
  const score = (v: SpeechSynthesisVoice) =>
    (HUMAN.test(v.name) ? 10 : 0) - (ROBOTIC.test(v.name) ? 10 : 0) + (v.localService === false ? 2 : 0) +
    (v.lang?.toLowerCase() === language.toLowerCase() ? 1 : 0) +
    (want ? (voiceGender(v) === want ? 6 : voiceGender(v) ? -6 : 0) : 0);
  return [...candidates].sort((a, b) => score(b) - score(a))[0] ?? voices[0];
}

export interface TTSVoice { id?: string; voicePreference?: string; gender?: VoiceGender; naturalVoice?: string }

export function useTTS(agent?: TTSVoice) {
  const voicePreference = agent?.voicePreference;
  const gender = agent?.gender;
  const natural = kokoroVoice(agent);
  const [speaking, setSpeaking] = useState(false);
  const [supported, setSupported] = useState(false);
  // Replies are text by default; reading them aloud is opt-in. A new key, so the
  // old always-on default stored for every earlier visitor doesn't carry over.
  const [enabled, setEnabled] = useState(false);
  const loaded = useRef(false);
  useEffect(() => {
    if (localStorage.getItem(TTS_KEY) === "true") setEnabled(true);
    loaded.current = true;
  }, []);

  useEffect(() => {
    const ok = typeof window !== "undefined" && "speechSynthesis" in window;
    setSupported(ok);
    if (!ok) return;
    window.speechSynthesis.getVoices();
    const arm = () => { unlockTTS(); };
    window.addEventListener("pointerdown", arm, { once: true });
    window.addEventListener("touchstart", arm, { once: true });
    window.addEventListener("keydown", arm, { once: true });
    return () => {
      window.removeEventListener("pointerdown", arm);
      window.removeEventListener("touchstart", arm);
      window.removeEventListener("keydown", arm);
    };
  }, []);

  useEffect(() => {
    if (loaded.current) localStorage.setItem(TTS_KEY, String(enabled));
  }, [enabled]);

  // One reply can arrive in pieces, spoken while its text still streams in.
  // The pieces play back to back as one reply: "speaking", the echo guard and
  // onEnd span all of them, so the mic stays shut between sentences.
  const replyRef = useRef({
    id: 0, parts: [] as string[], open: false, playing: false, begun: false,
    text: "", volume: 1, onEnd: undefined as (() => void) | undefined,
  });

  const finish = useCallback((id: number) => {
    const r = replyRef.current;
    if (r.id !== id) return;
    r.playing = false;
    if (r.begun) lastSpoken.until = Date.now() + ECHO_TEXT_MS;
    setSpeaking(false);
    const cb = r.onEnd;
    r.onEnd = undefined;
    cb?.();
  }, []);

  const playOne = useCallback(async (clean: string, volume: number, onStart: () => void): Promise<void> => {
    // The natural voice speaks once it has loaded; until then (and while it
    // downloads in the background) the device's most human voice answers, so
    // a reply never waits on a download.
    // The neural voice is English only; another script goes to a voice of that language.
    const native = scriptLang(clean);
    const lockedGender = gender === "female" ? "female" : "male";
    if (naturalVoiceOn()) {
      if (gnaniVoiceReady()) {
        if (await speakNatural(clean, { voice: natural, gender: lockedGender, volume, onStart })) return;
      } else {
        void checkGnaniVoice();
      }
      if (!native) {
        if (naturalVoiceReady()) { if (await speakNatural(clean, { voice: natural, gender: lockedGender, volume, onStart })) return; }
        else void loadNaturalVoice();
      }
    }
    const voices = await waitForVoices(1500);
    await new Promise<void>((resolve) => {
      const u = new SpeechSynthesisUtterance(clean);
      u.rate = 1.05;
      u.volume = volume;
      const preferred = humanVoice(voices, native ? undefined : voicePreference, native ?? (typeof navigator !== "undefined" ? navigator.language : "en"), gender);
      const fits = !native || preferred?.lang?.toLowerCase().startsWith(native.slice(0, 2));
      if (preferred && fits) { u.voice = preferred; u.lang = preferred.lang; }
      // No voice of that language is listed: name the language and let the system choose.
      else if (native) u.lang = native;
      // No voice of the agent's gender on this device: shift the pitch toward it.
      const off = (gender === "male" || gender === "female") && voiceGender(preferred) !== gender;
      u.pitch = off ? (gender === "male" ? 0.8 : 1.2) : 1.0;

      // iOS can drop an utterance without onstart, or play it without onend.
      // Either leaves "speaking" set, the mic muted and call mode stuck after
      // one reply, so both are timed out.
      let begun = false;
      let over = false;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (over) return;
        over = true;
        clearTimeout(watchdog);
        resolve();
      };
      u.onstart = () => {
        begun = true;
        onStart();
        clearTimeout(watchdog);
        watchdog = setTimeout(done, clean.length * SPEECH_MS_PER_CHAR + SPEECH_END_GRACE_MS);
      };
      u.onend = done;
      u.onerror = done;
      setTimeout(() => {
        try { window.speechSynthesis.speak(u); } catch { done(); return; }
        if (!begun) watchdog = setTimeout(done, SPEECH_START_TIMEOUT_MS);
      }, isIOS ? 80 : 0);
    });
  }, [voicePreference, gender, natural]);

  const pump = useCallback(async () => {
    const r = replyRef.current;
    if (r.playing) return;
    const id = r.id;
    r.playing = true;
    while (r.id === id && r.parts.length) {
      const part = r.parts.shift()!;
      await playOne(part, r.volume, () => {
        if (r.id !== id) return;
        lastSpoken.text = r.text;
        if (!r.begun) { r.begun = true; lastSpoken.startedAt = Date.now(); }
        lastSpoken.until = Infinity;
        setSpeaking(true);
      });
    }
    if (r.id !== id) return;
    r.playing = false;
    if (!r.open) finish(id);
  }, [playOne, finish]);

  // Ends the reply outright: sentences still streaming in for it are dropped,
  // so a reply the user cut off does not start talking again.
  const halt = useCallback(() => {
    replyRef.current.id++;
    replyRef.current.parts = [];
    replyRef.current.playing = false;
    replyRef.current.open = false;
    stopNatural();
    if (supported) {
      try { window.speechSynthesis.cancel(); } catch { /* noop */ }
    }
    if (ttsSpeaking()) lastSpoken.until = Date.now() + ECHO_TEXT_MS;
    setSpeaking(false);
  }, [supported]);

  /** Starts a reply that is added to piece by piece; false when nothing will be spoken. */
  const begin = useCallback((onEnd?: () => void, force = false): boolean => {
    if (!supported || (!enabled && !force)) return false;   // force = one-shot, ignores the ambient toggle
    // "Set volume" and "do not disturb" in the browser act on JARVIS's own voice.
    const w = window as Window & { __jarvisVolume?: number; __jarvisDnd?: boolean };
    if (w.__jarvisDnd && !force) return false;
    const prev = replyRef.current.onEnd;
    replyRef.current.onEnd = undefined;
    halt();
    prev?.();
    try { window.speechSynthesis.resume(); } catch { /* noop */ }
    const r = replyRef.current;
    replyRef.current = {
      id: r.id + 1, parts: [], open: true, playing: false, begun: false, text: "",
      volume: typeof w.__jarvisVolume === "number" ? w.__jarvisVolume : 1, onEnd,
    };
    return true;
  }, [supported, enabled, halt]);

  const add = useCallback((text: string) => {
    const r = replyRef.current;
    const clean = stripMarkdown(text);
    if (!r.open || !clean) return;
    r.parts.push(...speechChunks(clean));
    r.text = r.text ? `${r.text} ${clean}` : clean;
    void pump();
  }, [pump]);

  const end = useCallback(() => {
    const r = replyRef.current;
    if (!r.open) return;
    r.open = false;
    if (!r.playing && !r.parts.length) finish(r.id);
  }, [finish]);

  const speak = useCallback(async (text: string, onEnd?: () => void, force = false) => {
    if (!stripMarkdown(text) || !begin(onEnd, force)) { onEnd?.(); return; }
    add(text);
    end();
  }, [begin, add, end]);

  const stop = useCallback(() => {
    const cb = replyRef.current.onEnd;
    replyRef.current.onEnd = undefined;
    halt();
    cb?.();
  }, [halt]);

  const toggle = useCallback(() => {
    setEnabled((v) => {
      if (v && typeof window !== "undefined") {
        try { window.speechSynthesis?.cancel(); } catch { /* noop */ }
      }
      return !v;
    });
  }, []);

  return { speaking, enabled, supported, speak, begin, add, end, stop, toggle };
}
