import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { VideoScenes } from "@/components/studio/VideoScenes";
import { STUDIO_TOOLS } from "@/lib/studioTools";
import { assembleEpisode } from "@/lib/episodeVideo";

vi.mock("@/components/studio/SoundtrackPicker", () => ({ SoundtrackPicker: () => null }));
vi.mock("@/components/studio/AiFieldBar", () => ({ AiFieldBar: () => null }));
vi.mock("@/lib/episodeVideo", () => ({
  assembleEpisode: vi.fn().mockResolvedValue({ blob: new Blob(["file"], { type: "video/webm" }), ext: "webm" }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("canonical Reel Studio", () => {
  it("keeps short-form reels out of OTT Studio", () => {
    expect(STUDIO_TOOLS.filter((tool) => tool.label === "Reel Studio")).toHaveLength(1);
    expect(STUDIO_TOOLS.find((tool) => tool.id === "video")?.fields.find((field) => field.name === "format")?.options)
      .toEqual(["YouTube video (5-10 min)", "OTT / series concept", "Explainer"]);
  });

  it("keeps browser export available without presenting or calling unavailable paid renders", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ configured: false, scenes: [{ n: 1, title: "Opening", seconds: 8, prompt: "City lights", narration: "Here we go" }] }),
    });
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn().mockReturnValue("blob:reel"),
      revokeObjectURL: vi.fn(),
    }));
    render(<VideoScenes script="A night drive" title="A night drive" accent="#fff" aspect="9:16" seconds={8} tool="reel" />);
    fireEvent.click(screen.getByRole("button", { name: "Build shot list" }));
    expect((await screen.findByRole("status")).textContent).toContain("AI clips and voice-over are unavailable");
    expect(screen.queryByRole("button", { name: /paid|render all/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Build reel file" }));
    await screen.findByRole("button", { name: "Download a-night-drive.webm" });
    expect(assembleEpisode).toHaveBeenCalledWith(expect.objectContaining({
      aspect: "9:16",
      shots: [{ title: "Opening", clipUrl: undefined, seconds: 8, narration: "Here we go", voiceUrl: undefined }],
    }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ script: "A night drive", seconds: 8 });
  });
});
