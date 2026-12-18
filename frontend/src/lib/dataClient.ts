"use client";

/**
 * Thin client for the per-user data API (/api/data/[entity]).
 *
 * The server route authenticates via the NextAuth session and persists with
 * lib/db.ts (the browser never talks to the database). Every call reports
 * whether the server actually handled it via `remote`: when false (not signed
 * in, or DATABASE_URL not set → 401/501), the caller falls back to localStorage so the app
 * still works offline / unconfigured.
 */

export interface ListResult<T> {
  remote: boolean;
  rows: T[];
  /** The server couldn't be reached at all (as opposed to answering 401/501). */
  unreachable?: boolean;
  /**
   * The server answered, but not with rows: a failed query (5xx) rather than an
   * empty account. `rows` is empty either way, so a caller that shows "nothing
   * here" without checking this reports a broken read as a real answer.
   */
  failed?: boolean;
}

async function req(entity: string, init?: RequestInit): Promise<Response | null> {
  try {
    return await fetch(`/api/data/${entity}`, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...init,
    });
  } catch {
    return null;
  }
}

// 401 (no session) and 501 (database unconfigured) both mean "use local".
function isLocalOnly(res: Response | null): boolean {
  return !res || res.status === 401 || res.status === 501;
}

export async function dataList<T>(entity: string): Promise<ListResult<T>> {
  const res = await req(entity, { method: "GET" });
  if (isLocalOnly(res)) return { remote: false, rows: [], unreachable: !res };
  if (!res!.ok) return { remote: true, rows: [], failed: true }; // remote but errored — don't clobber with local
  const json = await res!.json().catch(() => null);
  if (!json || !Array.isArray(json.rows)) return { remote: true, rows: [], failed: true };
  return { remote: true, rows: json.rows as T[] };
}

/** The server's rows, or null when they couldn't be read (offline, signed out, an error). */
export async function dataRead<T>(entity: string): Promise<T[] | null> {
  const res = await req(entity, { method: "GET" });
  if (!res?.ok) return null;
  const json = await res.json().catch(() => null);
  return Array.isArray(json?.rows) ? (json.rows as T[]) : null;
}

/**
 * Insert one or many rows. Returns whether the server stored them: a rejected
 * write (a 5xx, a constraint, a column the database does not have) is a failure,
 * not a save. This used to answer `!isLocalOnly(res)`, which counted a 500 as
 * success and let a rejected task look created until the next reload.
 */
export async function dataInsert(entity: string, rows: unknown | unknown[]): Promise<boolean> {
  const res = await req(entity, { method: "POST", body: JSON.stringify(rows) });
  return res?.ok === true;
}

/** Insert and say whether it was stored: "local" means there is no database to store it in. */
export async function dataSave(entity: string, rows: unknown | unknown[]): Promise<"saved" | "local" | "failed"> {
  const res = await req(entity, { method: "POST", body: JSON.stringify(rows) });
  if (isLocalOnly(res)) return res ? "local" : "failed";
  return res!.ok ? "saved" : "failed";
}

/** Change one row. True only when the server applied it. */
export async function dataUpdate(entity: string, id: string, patch: Record<string, unknown>): Promise<boolean> {
  const res = await req(entity, { method: "PATCH", body: JSON.stringify({ id, patch }) });
  return res?.ok === true;
}

/** Delete one row. True only when the server deleted it. */
export async function dataDelete(entity: string, id: string): Promise<boolean> {
  const res = await req(`${entity}?id=${encodeURIComponent(id)}`, { method: "DELETE" });
  return res?.ok === true;
}
