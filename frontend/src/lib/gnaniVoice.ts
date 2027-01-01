/**
 * Native Gnani AI TTS (Timbre v3.0) + Voice Cloning (Vachana VC v1) server client
 * for The-Third-Eye (Jarvis).
 *
 * - Default natural human voices: Gnani Timbre v3.0 (consistent gender per agent:
 *   male -> Arko, female -> Sohini, across English + 10 Indian languages).
 * - Selectable personal clone option: Anchit Voice Clone (model: "vachana-vc-v1")
 *   using speaker_embedding from the ANCHIT_VOICE_CLONE GitHub organization secret.
 */

export interface GnaniSpeakerEmbedding {
  embedding: string;
  shape: number[];
  dtype: string;
}

export interface GnaniVoiceConfig {
  baseUrl: string;
  apiKey: string;
  speakerEmbedding: GnaniSpeakerEmbedding | null;
  referenceAudioUrl: string;
  container: "wav" | "mp3" | "ogg" | "raw" | "mulaw";
  mime: string;
  sampleRate: number;
  bitrate: string;
  secretFormat: string;
  timbreReady: boolean;
  ready: boolean;
}

const DEFAULT_BASE_URL = "https://api.vachana.ai";
const MAX_TEXT_CHARS = 2048;
const ALLOWED_SAMPLE_RATES = new Set([8000, 16000, 22050, 24000, 44100]);

const TIMBRE_V3_VOICES = new Set([
  "Sohini", "Priyasharm", "Sunaina", "Shivani", "Anitasingh", "Chetana", "Kalpana",
  "Lakshmi", "Lakshmidevi", "Neelam", "Rajni", "Rekha", "Riyaa", "Shruthi", "Sneha",
  "Swathi", "Tarika", "Vasudha", "Arko", "Prakash", "Mahendra", "Vikramdasu",
  "Avinash", "Devansh", "Harshad", "Manjunath", "Nitin", "Rahulmehta", "Rajeev",
  "Rakesh", "Santosh", "Shubham", "Vinod", "Yashraj",
]);

const CONTAINER_MIME: Record<GnaniVoiceConfig["container"], string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  raw: "application/octet-stream",
  mulaw: "audio/basic",
};

let cachedEmbedding: GnaniSpeakerEmbedding | null = null;
let cachedEmbeddingKey = "";
let inflightEmbedding: Promise<GnaniSpeakerEmbedding | null> | null = null;

function envAny(...names: string[]): string {
  for (const name of names) {
    const value = (process.env[name] || "").trim();
    if (value) return value;
  }
  return "";
}

function isValidEmbedding(obj: unknown): obj is GnaniSpeakerEmbedding {
  if (!obj || typeof obj !== "object") return false;
  const c = obj as Record<string, unknown>;
  return (
    typeof c.embedding === "string" &&
    c.embedding.length > 0 &&
    Array.isArray(c.shape) &&
    c.shape.length > 0 &&
    typeof c.dtype === "string" &&
    c.dtype.length > 0
  );
}

export function extractGnaniEmbedding(parsed: unknown): GnaniSpeakerEmbedding | null {
  if (!parsed || typeof parsed !== "object") return null;
  if (isValidEmbedding(parsed)) {
    return { embedding: parsed.embedding, shape: parsed.shape, dtype: parsed.dtype };
  }
  const record = parsed as Record<string, unknown>;
  const data = record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : null;
  const nested =
    record.speaker_embedding ??
    record.speakerEmbedding ??
    record.voice_clone_embedding ??
    record.voiceCloneEmbedding ??
    data?.voice_clone_embedding ??
    data?.speaker_embedding;

  if (isValidEmbedding(nested)) {
    return { embedding: nested.embedding, shape: nested.shape, dtype: nested.dtype };
  }
  return null;
}

function tryParseJsonOrBase64(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  if (/^[A-Za-z0-9+/=_-]{16,}$/.test(trimmed)) {
    try {
      const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
      const decoded = Buffer.from(normalized, "base64").toString("utf8").trim();
      if (decoded.startsWith("{")) {
        const parsed = JSON.parse(decoded);
        return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function resolveGnaniVoiceConfig(): GnaniVoiceConfig {
  const rawSecret = envAny("ANCHIT_VOICE_CLONE");
  const explicitKey = envAny("GNANI_API_KEY", "GNANI_VACHANA_API_KEY", "VACHANA_API_KEY");
  const explicitEmbeddingRaw = envAny("GNANI_SPEAKER_EMBEDDING", "ANCHIT_VOICE_EMBEDDING");

  let apiKey = explicitKey;
  let speakerEmbedding: GnaniSpeakerEmbedding | null = null;
  let referenceAudioUrl = envAny("GNANI_REFERENCE_AUDIO_URL");
  let secretFormat = "unset";

  if (rawSecret) {
    const parsed = tryParseJsonOrBase64(rawSecret);
    if (parsed) {
      const fromJsonKey = String(
        parsed.api_key ??
        parsed.apiKey ??
        parsed.gnani_api_key ??
        parsed.gnaniApiKey ??
        parsed.x_api_key_id ??
        parsed.key ??
        parsed.token ??
        ""
      ).trim();
      if (fromJsonKey && !apiKey) apiKey = fromJsonKey;
      const emb = extractGnaniEmbedding(parsed);
      if (emb) speakerEmbedding = emb;
      if (typeof parsed.reference_audio_url === "string" && parsed.reference_audio_url.trim()) {
        referenceAudioUrl = parsed.reference_audio_url.trim();
      }
      secretFormat = fromJsonKey && emb
        ? "bundle_json"
        : emb
          ? "embedding_json"
          : fromJsonKey
            ? "api_key_json"
            : "json_unknown";
    } else if (!apiKey) {
      apiKey = rawSecret;
      secretFormat = "api_key_string";
    } else {
      secretFormat = "opaque_string";
    }
  }

  if (!speakerEmbedding && explicitEmbeddingRaw) {
    const parsedEmb = tryParseJsonOrBase64(explicitEmbeddingRaw);
    const emb = extractGnaniEmbedding(parsedEmb);
    if (emb) speakerEmbedding = emb;
  }

  const rawContainer = (envAny("GNANI_AUDIO_CONTAINER") || "wav").toLowerCase() as GnaniVoiceConfig["container"];
  const container: GnaniVoiceConfig["container"] = rawContainer in CONTAINER_MIME ? rawContainer : "wav";
  const requestedRate = Number(envAny("GNANI_SAMPLE_RATE") || "44100");
  const sampleRate = ALLOWED_SAMPLE_RATES.has(requestedRate) ? requestedRate : 44100;
  const bitrate = envAny("GNANI_MP3_BITRATE") || "128k";
  const baseUrl = (envAny("GNANI_API_BASE_URL") || DEFAULT_BASE_URL).replace(/\/$/, "");

  const timbreReady = Boolean(apiKey);
  const hasEmbeddingSource = Boolean(speakerEmbedding || referenceAudioUrl);
  const ready = Boolean(apiKey && hasEmbeddingSource);

  return {
    baseUrl,
    apiKey,
    speakerEmbedding,
    referenceAudioUrl,
    container,
    mime: CONTAINER_MIME[container],
    sampleRate,
    bitrate,
    secretFormat,
    timbreReady,
    ready,
  };
}

export function isGnaniTimbreConfigured(): boolean {
  return resolveGnaniVoiceConfig().timbreReady;
}

export function isGnaniVoiceConfigured(): boolean {
  return resolveGnaniVoiceConfig().ready;
}

export function defaultTimbreVoiceForGender(gender?: string): string {
  return gender === "female" ? "Sohini" : "Arko";
}

async function getSpeakerEmbedding(cfg: GnaniVoiceConfig): Promise<GnaniSpeakerEmbedding | null> {
  if (cfg.speakerEmbedding) return cfg.speakerEmbedding;
  if (cachedEmbedding && cachedEmbeddingKey === cfg.apiKey) return cachedEmbedding;
  if (inflightEmbedding) return inflightEmbedding;

  inflightEmbedding = (async () => {
    if (!cfg.referenceAudioUrl) return null;
    const refResponse = await fetch(cfg.referenceAudioUrl, {
      method: "GET",
      signal: AbortSignal.timeout(15000),
    });
    if (!refResponse.ok) return null;
    const audioBuf = await refResponse.arrayBuffer();
    if (!audioBuf.byteLength) return null;

    const ct = refResponse.headers.get("content-type") || "audio/wav";
    const isMp3 = ct.includes("mpeg") || /\.mp3(\?|$)/i.test(cfg.referenceAudioUrl);
    const form = new FormData();
    form.append(
      "audio_file",
      new Blob([audioBuf], { type: isMp3 ? "audio/mpeg" : "audio/wav" }),
      isMp3 ? "reference.mp3" : "reference.wav"
    );

    const embResponse = await fetch(`${cfg.baseUrl}/api/v1/tts/voice-clone/embeddings`, {
      method: "POST",
      headers: { "X-API-Key-ID": cfg.apiKey },
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    if (!embResponse.ok) return null;
    const json = await embResponse.json().catch(() => null);
    const emb = extractGnaniEmbedding(json);
    if (!emb) return null;
    cachedEmbedding = emb;
    cachedEmbeddingKey = cfg.apiKey;
    return emb;
  })();

  try {
    return await inflightEmbedding;
  } finally {
    inflightEmbedding = null;
  }
}

export async function synthesizeGnaniTimbre(
  text: string,
  opts?: { voice?: string; gender?: string; language?: string }
): Promise<{
  audioBytes: Uint8Array;
  contentType: string;
  model: "timbre-v3.0";
  voice: string;
} | null> {
  const cfg = resolveGnaniVoiceConfig();
  if (!cfg.timbreReady) return null;

  const cleaned = text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_CHARS);
  if (!cleaned) return null;

  const requestedVoice = (opts?.voice || "").trim();
  const voice = TIMBRE_V3_VOICES.has(requestedVoice)
    ? requestedVoice
    : defaultTimbreVoiceForGender(opts?.gender);

  const audioConfig: Record<string, string | number> = {
    sample_rate: cfg.container === "mulaw" ? 8000 : 48000,
    container: cfg.container,
  };
  if (cfg.container === "wav" || cfg.container === "raw") {
    audioConfig.encoding = "linear_pcm";
  } else if (cfg.container === "mp3") {
    audioConfig.bitrate = cfg.bitrate;
  }

  const response = await fetch(`${cfg.baseUrl}/api/v1/tts/inference`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key-ID": cfg.apiKey,
    },
    body: JSON.stringify({
      text: cleaned,
      voice,
      model: "timbre-v3.0",
      language: opts?.language || "auto",
      audio_config: audioConfig,
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!response.ok) return null;
  const audioBytes = new Uint8Array(await response.arrayBuffer());
  if (!audioBytes.byteLength) return null;

  return {
    audioBytes,
    contentType: response.headers.get("content-type") || cfg.mime,
    model: "timbre-v3.0",
    voice,
  };
}

export async function synthesizeGnaniVoiceClone(text: string): Promise<{
  audioBytes: Uint8Array;
  contentType: string;
  model: "vachana-vc-v1";
} | null> {
  const cfg = resolveGnaniVoiceConfig();
  if (!cfg.ready) return null;

  const cleaned = text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_CHARS);
  if (!cleaned) return null;

  const speakerEmbedding = await getSpeakerEmbedding(cfg);
  if (!speakerEmbedding) return null;

  const audioConfig: Record<string, string | number> = {
    sample_rate: cfg.container === "mulaw" ? 8000 : cfg.sampleRate,
    container: cfg.container,
  };
  if (cfg.container === "wav" || cfg.container === "raw") {
    audioConfig.encoding = "linear_pcm";
  } else if (cfg.container === "mp3") {
    audioConfig.bitrate = cfg.bitrate;
  }

  const response = await fetch(`${cfg.baseUrl}/api/v1/tts/inference`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key-ID": cfg.apiKey,
    },
    body: JSON.stringify({
      text: cleaned,
      model: "vachana-vc-v1",
      audio_config: audioConfig,
      speaker_embedding: speakerEmbedding,
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!response.ok) return null;
  const audioBytes = new Uint8Array(await response.arrayBuffer());
  if (!audioBytes.byteLength) return null;

  return {
    audioBytes,
    contentType: response.headers.get("content-type") || cfg.mime,
    model: "vachana-vc-v1",
  };
}

export function resetGnaniVoiceCache(): void {
  cachedEmbedding = null;
  cachedEmbeddingKey = "";
  inflightEmbedding = null;
}
