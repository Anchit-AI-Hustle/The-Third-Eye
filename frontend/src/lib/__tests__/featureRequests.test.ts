import { afterEach, describe, expect, it, vi } from "vitest";

const getToken = vi.fn();
const getDetailed = vi.fn();
vi.mock("@/lib/github", () => ({
  getGithubAccessToken: (e: string) => getToken(e),
  getGithubAccessTokenDetailed: (e: string) => getDetailed(e),
}));
vi.mock("@/lib/push", () => ({ sendPush: vi.fn(async () => true) }));
const template = vi.fn(async () => true);
vi.mock("@/lib/whatsapp", () => ({ sendWhatsAppTemplate: (...a: unknown[]) => template(...(a as [])) }));

import { fileFeatureRequest, notifyNewFeaturePRs } from "@/lib/featureRequests";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); getToken.mockReset(); getDetailed.mockReset(); template.mockClear(); });

describe("feature requests", () => {
  it("files the write-up on the owner's repo and sends it to the review number, without claiming it is built", async () => {
    vi.stubEnv("OWNER_EMAILS", "Owner@x.com");
    vi.stubEnv("FEATURE_REVIEW_WHATSAPP", "+91 98000 00000");
    getToken.mockResolvedValue({ token: "t" });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ html_url: "https://github.com/Anchit-AI-Hustle/The-Third-Eye/issues/9" }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await fileFeatureRequest({ title: "Split bills", goal: "Share costs", spec: "A tool that…", askedBy: "u@x.com" });
    expect(getToken).toHaveBeenCalledWith("owner@x.com");
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toMatchObject({ title: "Feature: Split bills", labels: ["jarvis-feature"] });
    expect(template).toHaveBeenCalledWith("919800000000", expect.stringContaining("Split bills"));
    expect(r.ok).toBe(true);
    expect(r.result).toContain("isn't in the app yet");
  });

  it("says nothing was built when the owner's GitHub isn't connected", async () => {
    vi.stubEnv("OWNER_EMAILS", "owner@x.com");
    getToken.mockResolvedValue(null);
    const r = await fileFeatureRequest({ title: "X", goal: "g", spec: "s", askedBy: "owner@x.com" });
    expect(r).toMatchObject({ ok: false });
    expect(r.result).toContain("Nothing was built");
  });

  it("sends each new feature pull request to the review number", async () => {
    vi.stubEnv("OWNER_EMAILS", "owner@x.com");
    vi.stubEnv("FEATURE_REVIEW_WHATSAPP", "919800000000");
    getDetailed.mockResolvedValue({ token: "t", reason: null });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ items: [{ title: "Split bills", html_url: "https://github.com/Anchit-AI-Hustle/The-Third-Eye/pull/7" }] })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await notifyNewFeaturePRs()).toEqual({ prs: 1 });
    expect(String((fetchMock.mock.calls[0] as unknown as [string])[0])).toContain("head%3Ajarvis-feature-");
    expect(template).toHaveBeenCalledWith("919800000000", expect.stringContaining("pull/7"));
  });

  it("reports a count, not a bare number, when there is nothing to send", async () => {
    vi.stubEnv("OWNER_EMAILS", "owner@x.com");
    getDetailed.mockResolvedValue({ token: "t", reason: null });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [] }))));
    expect(await notifyNewFeaturePRs()).toEqual({ prs: 0 });
  });

  it("says it could not look when the owner's GitHub token cannot be read, instead of reporting zero", async () => {
    vi.stubEnv("OWNER_EMAILS", "owner@x.com");
    getDetailed.mockResolvedValue({
      token: null,
      reason: "the stored GitHub token could not be decrypted with this deployment's key - this account has to reconnect GitHub",
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await notifyNewFeaturePRs()).toEqual({ error: expect.stringContaining("reconnect GitHub") });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says no GitHub account is connected rather than reporting zero", async () => {
    vi.stubEnv("OWNER_EMAILS", "owner@x.com");
    getDetailed.mockResolvedValue({ token: null, reason: "no GitHub account is connected" });
    expect(await notifyNewFeaturePRs()).toEqual({ error: expect.stringContaining("no GitHub account is connected") });
  });
});
