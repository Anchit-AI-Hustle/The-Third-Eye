import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getDb: () => null }));
vi.mock("@/lib/crypto", () => ({ encrypt: (s: string) => `enc:${s}`, decrypt: (s: string) => s.replace(/^enc:/, "") }));

// The deployment should not lose push because two dashboard variables were
// never carried over. Environment values still win; otherwise a pair is made.
describe("resolveVapidKeys", () => {
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
  });

  it("uses the environment pair when both halves are set", async () => {
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = "pub";
    process.env.VAPID_PRIVATE_KEY = "priv";
    const { resolveVapidKeys } = await import("@/lib/pushKeys");
    expect(await resolveVapidKeys()).toMatchObject({ keys: { publicKey: "pub", privateKey: "priv", source: "env" } });
  });

  it("says why it cannot make a pair when there is no database", async () => {
    const { resolveVapidKeys } = await import("@/lib/pushKeys");
    const out = await resolveVapidKeys();
    expect(out.keys).toBeNull();
    expect(out.reason).toMatch(/database/);
  });
});
