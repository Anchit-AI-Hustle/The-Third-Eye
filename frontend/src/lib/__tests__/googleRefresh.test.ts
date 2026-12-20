import { describe, expect, it } from "vitest";
import { refreshRefusal } from "@/lib/google";

// A failed send used to record only "failed". Whoever read the row could not
// tell a dead grant (the person has to reconnect) from a broken deployment
// (we have to fix it), so these two refusals must read differently.
describe("refreshRefusal", () => {
  it("names a dead grant as the account's to fix", () => {
    const reason = refreshRefusal(400, JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }));
    expect(reason).toMatch(/invalid_grant/);
    expect(reason).toMatch(/reconnect Google/);
  });

  it("names a rejected client as ours to fix, not the person's", () => {
    const reason = refreshRefusal(401, JSON.stringify({ error: "invalid_client" }));
    expect(reason).toMatch(/client id\/secret/);
    expect(reason).not.toMatch(/reconnect/);
  });

  it("keeps what Google said when it is neither of those", () => {
    expect(refreshRefusal(500, "upstream boom")).toMatch(/500/);
    expect(refreshRefusal(500, "upstream boom")).toMatch(/upstream boom/);
  });
});
