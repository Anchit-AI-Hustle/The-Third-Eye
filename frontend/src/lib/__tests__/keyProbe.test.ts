import { describe, expect, it, vi, afterEach } from "vitest";
import { decryptWithIndex, encrypt, keyPresence } from "@/lib/crypto";
import { probeState } from "@/lib/keyProbe";

afterEach(() => { vi.unstubAllEnvs(); });

describe("the key probe", () => {
  it("records which candidate decrypted it", () => {
    vi.stubEnv("TOKEN_ENCRYPTION_KEY", "first-key");
    const cipher = encrypt("probe")!;
    expect(decryptWithIndex(cipher)).toMatchObject({ plain: "probe", index: 0 });
  });

  it("falls through to the next candidate, which is what keeps old values readable", () => {
    vi.stubEnv("TOKEN_ENCRYPTION_KEY", "old-key");
    vi.stubEnv("NEXTAUTH_SECRET", "auth-secret");
    const cipher = encrypt("probe")!;
    vi.stubEnv("TOKEN_ENCRYPTION_KEY", "new-key");
    expect(decryptWithIndex(cipher)).toMatchObject({ plain: "probe", index: 1 });
  });

  it("reports a value it can no longer decrypt, rather than a quiet zero", () => {
    vi.stubEnv("TOKEN_ENCRYPTION_KEY", "key-that-wrote-it");
    vi.stubEnv("NEXTAUTH_SECRET", "");
    const cipher = encrypt("probe")!;
    vi.stubEnv("TOKEN_ENCRYPTION_KEY", "some-other-key");
    vi.stubEnv("NEXTAUTH_SECRET", "another-secret");
    const state = probeState({ cipher, created_at: new Date().toISOString() });
    expect(state?.decrypts).toBe(false);
    expect(state?.index).toBeNull();
  });

  it("reports presence without ever returning a value", () => {
    vi.stubEnv("TOKEN_ENCRYPTION_KEY", "present");
    vi.stubEnv("NEXTAUTH_SECRET", "");
    expect(keyPresence()).toEqual({ tokenKey: true, nextAuth: false });
  });
});
