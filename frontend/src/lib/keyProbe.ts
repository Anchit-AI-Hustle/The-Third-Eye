import type { Db } from "@/lib/db";
import { decryptWithIndex, encrypt, keyPresence } from "@/lib/crypto";

// A value written at deploy and checked on every scan fire. A key rotation used to
// be invisible until something a user needed stopped working - five days of clean
// zeros in the digest looked the same as a dead key. The probe makes the change
// announce itself on the next fire instead.

const PROBE_ID = "token-encryption";

export interface ProbeRow {
  cipher: string;
  created_at: string;
}

export async function ensureKeyProbe(sb: Db): Promise<ProbeRow | null> {
  const { data } = await sb.from("key_probe").select("cipher, created_at").eq("id", PROBE_ID).maybeSingle();
  const existing = data as ProbeRow | null;
  if (existing?.cipher) return existing;
  const cipher = encrypt(`probe ${new Date().toISOString()}`);
  if (!cipher) return null;
  const created_at = new Date().toISOString();
  const { error } = await sb.from("key_probe").insert({ id: PROBE_ID, cipher, created_at });
  if (error) return null;
  return { cipher, created_at };
}

export interface ProbeState {
  /** True when the stored probe still decrypts with a key this deployment holds. */
  decrypts: boolean;
  /** 0 = TOKEN_ENCRYPTION_KEY, 1 = NEXTAUTH_SECRET, 2 = the built-in fallback. */
  index: number | null;
  tokenKeySet: boolean;
  nextAuthSet: boolean;
}

export function probeState(probe: ProbeRow | null): ProbeState | null {
  if (!probe?.cipher) return null;
  const { plain, index } = decryptWithIndex(probe.cipher);
  const presence = keyPresence();
  return { decrypts: plain !== null, index, tokenKeySet: presence.tokenKey, nextAuthSet: presence.nextAuth };
}
