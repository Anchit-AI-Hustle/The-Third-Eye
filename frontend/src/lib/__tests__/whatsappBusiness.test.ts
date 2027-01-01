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
  exchangeWhatsAppBusinessOAuth,
  getWhatsAppBusinessConnection,
  removeWhatsAppBusinessConnection,
  saveWhatsAppBusinessConnection,
} from "@/lib/whatsappBusiness";

describe("whatsappBusiness", () => {
  beforeEach(() => {
    rows.clear();
    vi.stubEnv("TOKEN_ENCRYPTION_KEY", "test-wa-biz-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("exchanges Meta OAuth code, discovers WABA phone number, and subscribes webhooks", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("fb_exchange_token")) return Response.json({ access_token: "long-meta-tok" });
      if (url.includes("/oauth/access_token")) return Response.json({ access_token: "short-meta-tok" });
      if (url.includes("/me/businesses")) {
        return Response.json({
          data: [
            {
              owned_whatsapp_business_accounts: {
                data: [
                  {
                    id: "waba_123",
                    name: "Third Eye Biz",
                    phone_numbers: {
                      data: [{ id: "pn_456", display_phone_number: "+91 98765 43210", verified_name: "The Third Eye" }],
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      if (url.includes("/subscribed_apps")) return Response.json({ success: true });
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const conn = await exchangeWhatsAppBusinessOAuth("code-1", "https://app.test/api/connect/whatsapp/callback", {
      id: "meta-id",
      secret: "meta-secret",
    });

    expect(conn).toMatchObject({
      token: "long-meta-tok",
      phoneNumberId: "pn_456",
      displayPhoneNumber: "+91 98765 43210",
      verifiedName: "The Third Eye",
      wabaId: "waba_123",
    });

    expect(await saveWhatsAppBusinessConnection("u@x.com", conn!)).toBe(true);
    expect(rows.get("u@x.com:whatsapp_business")).not.toContain("long-meta-tok");
    expect(await getWhatsAppBusinessConnection("u@x.com")).toMatchObject({ phoneNumberId: "pn_456", token: "long-meta-tok" });

    expect(await removeWhatsAppBusinessConnection("u@x.com")).toBe(true);
    expect(await getWhatsAppBusinessConnection("u@x.com")).toBeNull();
  });
});
