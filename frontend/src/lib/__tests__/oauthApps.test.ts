import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rows = new Map<string, string>();

const dbMock = {
  from: () => ({
    select: () => ({
      eq: (_c: string, userId: string) => ({
        eq: (_c2: string, provider: string) => ({
          maybeSingle: async () => {
            const val = rows.get(`${userId}:${provider}`);
            return { data: val ? { key_enc: val } : null, error: null };
          },
        }),
        in: (_c2: string, providers: string[]) =>
          Promise.resolve({
            data: providers
              .map((p) => {
                const val = rows.get(`${userId}:${p}`);
                return val ? { provider: p, key_enc: val } : null;
              })
              .filter(Boolean),
            error: null,
          }),
      }),
    }),
    upsert: async (row: { user_id: string; provider: string; key_enc: string }) => {
      rows.set(`${row.user_id}:${row.provider}`, row.key_enc);
      return { error: null };
    },
    delete: () => ({
      eq: (_c: string, userId: string) => ({
        eq: async (_c2: string, provider: string) => {
          rows.delete(`${userId}:${provider}`);
          return { error: null };
        },
      }),
    }),
  }),
};

vi.mock("@/lib/db", () => ({ getDb: () => dbMock }));

import {
  deleteUserOAuthApp,
  listUserOAuthApps,
  resolveOAuthApp,
  saveUserOAuthApp,
} from "@/lib/oauthApps";

describe("oauthApps", () => {
  beforeEach(() => {
    rows.clear();
    vi.stubEnv("TOKEN_ENCRYPTION_KEY", "test-encryption-key-for-oauth-apps");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("saves encrypted per-user OAuth credentials and resolves them when server env is unset", async () => {
    expect(await resolveOAuthApp("u@x.com", "x")).toBeNull();
    expect(await saveUserOAuthApp("u@x.com", "x", "user-client-id", "user-client-secret")).toBe(true);

    // Raw DB value must be encrypted, never plaintext.
    const raw = rows.get("u@x.com:oauth_app:x") ?? "";
    expect(raw).not.toContain("user-client-secret");

    expect(await resolveOAuthApp("u@x.com", "x")).toEqual({
      id: "user-client-id",
      secret: "user-client-secret",
      source: "user",
    });
    expect(await listUserOAuthApps("u@x.com")).toEqual(new Set(["x"]));
  });

  it("prefers server environment variables over per-user credentials", async () => {
    await saveUserOAuthApp("u@x.com", "github", "user-gh", "user-secret");
    vi.stubEnv("GITHUB_CLIENT_ID", "srv-gh");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "srv-secret");

    expect(await resolveOAuthApp("u@x.com", "github")).toEqual({
      id: "srv-gh",
      secret: "srv-secret",
      source: "server",
    });
  });

  it("deletes saved per-user OAuth credentials cleanly", async () => {
    await saveUserOAuthApp("u@x.com", "linkedin", "li-id", "li-sec");
    expect(await deleteUserOAuthApp("u@x.com", "linkedin")).toBe(true);
    expect(await resolveOAuthApp("u@x.com", "linkedin")).toBeNull();
  });
});
