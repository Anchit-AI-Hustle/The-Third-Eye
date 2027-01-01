import type { NextRequest } from "next/server";
import { identify } from "@/lib/serverIdentity";
import {
  defaultTimbreVoiceForGender,
  isGnaniTimbreConfigured,
  isGnaniVoiceConfigured,
  resolveGnaniVoiceConfig,
  synthesizeGnaniTimbre,
  synthesizeGnaniVoiceClone,
} from "@/lib/gnaniVoice";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: NextRequest) {
  const { email } = await identify(req.headers, "tts");
  if (!email) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }
  const cfg = resolveGnaniVoiceConfig();
  return Response.json({
    configured: cfg.timbreReady || cfg.ready,
    timbreConfigured: cfg.timbreReady,
    voiceCloneConfigured: cfg.ready,
    provider: cfg.timbreReady ? "gnani-timbre-v3.0" : "gnani-vachana-vc-v1",
    defaultVoices: {
      male: defaultTimbreVoiceForGender("male"),
      female: defaultTimbreVoiceForGender("female"),
      clone: "anchit-clone",
    },
  });
}

export async function POST(req: NextRequest) {
  const { email } = await identify(req.headers, "tts");
  if (!email) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as {
    text?: unknown;
    voice?: unknown;
    gender?: unknown;
    language?: unknown;
  } | null;

  const text = typeof body?.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
  if (!text) {
    return Response.json({ error: "text required" }, { status: 400 });
  }

  const requestedVoice = typeof body?.voice === "string" ? body.voice.trim() : "";
  const requestedGender = body?.gender === "female" ? "female" : "male";
  const requestedLang = typeof body?.language === "string" && body.language.trim() ? body.language.trim() : "auto";
  const wantClone = requestedVoice === "anchit-clone" || requestedVoice === "gnani:anchit-clone";

  try {
    if (wantClone) {
      if (!isGnaniVoiceConfigured()) {
        return Response.json(
          { error: "Gnani voice clone not configured (set ANCHIT_VOICE_CLONE)" },
          { status: 503 }
        );
      }
      const out = await synthesizeGnaniVoiceClone(text);
      if (!out) {
        return Response.json({ error: "Gnani voice clone synthesis failed" }, { status: 502 });
      }
      return new Response(Buffer.from(out.audioBytes), {
        status: 200,
        headers: {
          "Content-Type": out.contentType,
          "Cache-Control": "no-store",
          "X-Voice-Provider": "gnani-vachana-vc-v1",
          "X-Voice-Speaker": "anchit-clone",
          "X-Voice-Gender": "male",
          "X-Voice-Clone": "true",
        },
      });
    }

    if (!isGnaniTimbreConfigured()) {
      return Response.json(
        { error: "Gnani Timbre v3.0 not configured (set ANCHIT_VOICE_CLONE or GNANI_API_KEY)" },
        { status: 503 }
      );
    }

    const out = await synthesizeGnaniTimbre(text, {
      voice: requestedVoice,
      gender: requestedGender,
      language: requestedLang,
    });
    if (!out) {
      return Response.json({ error: "Gnani Timbre v3.0 synthesis failed" }, { status: 502 });
    }
    return new Response(Buffer.from(out.audioBytes), {
      status: 200,
      headers: {
        "Content-Type": out.contentType,
        "Cache-Control": "no-store",
        "X-Voice-Provider": "gnani-timbre-v3.0",
        "X-Voice-Speaker": out.voice,
        "X-Voice-Gender": requestedGender,
        "X-Voice-Clone": "false",
      },
    });
  } catch (err) {
    console.error("gnani tts route error:", err);
    return Response.json({ error: "TTS failed" }, { status: 500 });
  }
}
