import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultTimbreVoiceForGender,
  resolveGnaniVoiceConfig,
  synthesizeGnaniTimbre,
  synthesizeGnaniVoiceClone,
  resetGnaniVoiceCache,
} from "@/lib/gnaniVoice";

const FAKE_EMBEDDING = {
  embedding: "QUJDREVGR0hJSktMTU5PUA==",
  shape: [1, 768],
  dtype: "torch.bfloat16",
};

const origEnv = { ...process.env };

afterEach(() => {
  process.env = { ...origEnv };
  resetGnaniVoiceCache();
  vi.unstubAllGlobals();
});

describe("gnaniVoice (Timbre v3.0 + Vachana VC v1)", () => {
  it("maps default gender consistently to human-sounding Timbre v3.0 voices", () => {
    expect(defaultTimbreVoiceForGender("female")).toBe("Sohini");
    expect(defaultTimbreVoiceForGender("male")).toBe("Arko");
    expect(defaultTimbreVoiceForGender(undefined)).toBe("Arko");
  });

  it("parses JSON bundle and base64 bundle from ANCHIT_VOICE_CLONE", () => {
    process.env.ANCHIT_VOICE_CLONE = JSON.stringify({
      api_key: "gnani-key-1",
      speaker_embedding: FAKE_EMBEDDING,
    });
    delete process.env.GNANI_API_KEY;
    const cfg = resolveGnaniVoiceConfig();
    expect(cfg.timbreReady).toBe(true);
    expect(cfg.ready).toBe(true);
    expect(cfg.apiKey).toBe("gnani-key-1");
    expect(cfg.speakerEmbedding).toEqual(FAKE_EMBEDDING);
    expect(cfg.secretFormat).toBe("bundle_json");

    process.env.ANCHIT_VOICE_CLONE = Buffer.from(
      JSON.stringify({ apiKey: "gnani-b64", voice_clone_embedding: FAKE_EMBEDDING })
    ).toString("base64");
    const cfgB64 = resolveGnaniVoiceConfig();
    expect(cfgB64.timbreReady).toBe(true);
    expect(cfgB64.ready).toBe(true);
    expect(cfgB64.apiKey).toBe("gnani-b64");
    expect(cfgB64.speakerEmbedding).toEqual(FAKE_EMBEDDING);
  });

  it("posts native timbre-v3.0 payload for gender-locked human voices", async () => {
    process.env.ANCHIT_VOICE_CLONE = "gnani-timbre-key";
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(Buffer.from("RIFF....WAVE"), {
        status: 200,
        headers: { "content-type": "audio/wav" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const out = await synthesizeGnaniTimbre("Good morning, how can I help?", { gender: "female" });
    expect(out).not.toBeNull();
    expect(out?.model).toBe("timbre-v3.0");
    expect(out?.voice).toBe("Sohini");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.vachana.ai/api/v1/tts/inference");
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe("timbre-v3.0");
    expect(body.voice).toBe("Sohini");
  });

  it("posts native vachana-vc-v1 payload when Anchit Voice Clone option is selected", async () => {
    process.env.ANCHIT_VOICE_CLONE = JSON.stringify({
      api_key: "gnani-live",
      speaker_embedding: FAKE_EMBEDDING,
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(Buffer.from("RIFF....WAVE"), {
        status: 200,
        headers: { "content-type": "audio/wav" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const out = await synthesizeGnaniVoiceClone("Namaste, Jarvis is online.");
    expect(out).not.toBeNull();
    expect(out?.model).toBe("vachana-vc-v1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.vachana.ai/api/v1/tts/inference");
    expect((init.headers as Record<string, string>)["X-API-Key-ID"]).toBe("gnani-live");
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe("vachana-vc-v1");
    expect(body.speaker_embedding).toEqual(FAKE_EMBEDDING);
  });
});
