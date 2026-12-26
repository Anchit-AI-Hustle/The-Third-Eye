// A fetch that never leaves the host it was aimed at, without asking the runtime
// for something it refuses.
//
// `redirect: "error"` was used as the SSRF guard across the provider calls, but
// Cloudflare Workers rejects that value outright ("Invalid redirect value. Use
// \"follow\" or \"manual\"") - so instead of blocking a redirect the guard failed
// every call that used it, and the provider probe showed exactly that. This keeps
// the guard: redirects are answered manually and a redirect is only followed when
// its target is on the same host, or on the allowlist given for that call.

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export interface RedirectSafeOptions {
  /** Hosts a redirect may land on. Defaults to the host of the URL being fetched. */
  allowHosts?: string[];
  /** Redirects to follow before giving up. */
  maxHops?: number;
}

function hostOf(url: URL): string {
  return url.hostname.toLowerCase();
}

export async function fetchNoCrossHost(
  url: string,
  init: RequestInit = {},
  opts: RedirectSafeOptions = {},
): Promise<Response> {
  const first = new URL(url);
  const allowed = new Set((opts.allowHosts?.length ? opts.allowHosts : [hostOf(first)]).map((h) => h.toLowerCase()));
  const maxHops = opts.maxHops ?? 3;
  let current = first;
  let request: RequestInit = init;

  for (let hop = 0; ; hop++) {
    // redirect: "manual" is the value Workers accepts: a redirect comes back as a
    // response we inspect instead of being followed by the runtime.
    const res = await fetch(current.toString(), { ...request, redirect: "manual" });
    if (!REDIRECTS.has(res.status)) return res;

    const location = res.headers.get("location");
    if (!location) return res;

    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error(`refused redirect: unusable Location "${location.slice(0, 120)}"`);
    }
    if (next.protocol !== "https:" || !allowed.has(hostOf(next))) {
      throw new Error(`refused redirect to ${next.protocol}//${hostOf(next)}`);
    }
    if (hop >= maxHops) throw new Error(`refused redirect: more than ${maxHops} hops`);
    // 303, and 301/302 on a POST, are the method-changing redirects.
    const method = (request.method ?? "GET").toUpperCase();
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
      request = { ...request, method: "GET", body: undefined };
    }
    current = next;
  }
}
