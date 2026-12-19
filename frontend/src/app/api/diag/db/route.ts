import { rootCertificates } from "node:tls";
import { Client } from "pg";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { WorkersTlsSocket } from "@/lib/pgWorkersSocket";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Temporary: works out why the Worker cannot hold a connection to Postgres.
//
// Every /api/data/* entity answers 500 "Read failed" and the driver reports
// "Connection terminated unexpectedly" with no SQLSTATE, both on a pooled client
// and on a fresh one, so the socket is being closed from the far side. This tries
// the same credentials four ways and reports what each one does. The password is
// read from DATABASE_URL and never returned; only the connection shape and the
// driver's error fields are.
//
// Removed once the cause is fixed.

const SUPABASE_CA = `-----BEGIN CERTIFICATE-----
MIIDxDCCAqygAwIBAgIUbLxMod62P2ktCiAkxnKJwtE9VPYwDQYJKoZIhvcNAQEL
BQAwazELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5l
dyBDYXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJh
c2UgUm9vdCAyMDIxIENBMB4XDTIxMDQyODEwNTY1M1oXDTMxMDQyNjEwNTY1M1ow
azELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5ldyBD
YXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJhc2Ug
Um9vdCAyMDIxIENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqQXW
QyHOB+qR2GJobCq/CBmQ40G0oDmCC3mzVnn8sv4XNeWtE5XcEL0uVih7Jo4Dkx1Q
DmGHBH1zDfgs2qXiLb6xpw/CKQPypZW1JssOTMIfQppNQ87K75Ya0p25Y3ePS2t2
GtvHxNjUV6kjOZjEn2yWEcBdpOVCUYBVFBNMB4YBHkNRDa/+S4uywAoaTWnCJLUi
cvTlHmMw6xSQQn1UfRQHk50DMCEJ7Cy1RxrZJrkXXRP3LqQL2ijJ6F4yMfh+Gyb4
O4XajoVj/+R4GwywKYrrS8PrSNtwxr5StlQO8zIQUSMiq26wM8mgELFlS/32Uclt
NaQ1xBRizkzpZct9DwIDAQABo2AwXjALBgNVHQ8EBAMCAQYwHQYDVR0OBBYEFKjX
uXY32CztkhImng4yJNUtaUYsMB8GA1UdIwQYMBaAFKjXuXY32CztkhImng4yJNUt
aUYsMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAB8spzNn+4VU
tVxbdMaX+39Z50sc7uATmus16jmmHjhIHz+l/9GlJ5KqAMOx26mPZgfzG7oneL2b
VW+WgYUkTT3XEPFWnTp2RJwQao8/tYPXWEJDc0WVQHrpmnWOFKU/d3MqBgBm5y+6
jB81TU/RG2rVerPDWP+1MMcNNy0491CTL5XQZ7JfDJJ9CCmXSdtTl4uUQnSuv/Qx
Cea13BX2ZgJc7Au30vihLhub52De4P/4gonKsNHYdbWjg7OWKwNv/zitGDVDB9Y2
CMTyZKG3XEu5Ghl1LEnI3QmEKsqaCLv12BnVjbkSeZsMnevJPs1Ye6TjjJwdik5P
o/bKiIz+Fq8=
-----END CERTIFICATE-----`;

type Attempt = {
  variant: string;
  host: string;
  port: number;
  ssl: string;
  ok: boolean;
  ms: number;
  code?: string;
  errno?: string;
  syscall?: string;
  message?: string;
};

async function tryConnect(variant: string, url: URL, ssl: object | false, label: string): Promise<Attempt> {
  const started = Date.now();
  const client = new Client({
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1) || "postgres",
    ssl,
    connectionTimeoutMillis: 6_000,
    query_timeout: 8_000,
    // One statement, then gone: nothing is pooled here.
    application_name: "third-eye-diag",
  } as never);
  try {
    await client.connect();
    await client.query("select 1");
    return { variant, host: url.hostname, port: Number(url.port || 5432), ssl: label, ok: true, ms: Date.now() - started };
  } catch (e) {
    const x = e as { code?: string; errno?: string; syscall?: string; message?: string };
    return {
      variant,
      host: url.hostname,
      port: Number(url.port || 5432),
      ssl: label,
      ok: false,
      ms: Date.now() - started,
      code: x.code ?? "",
      errno: x.errno ?? "",
      syscall: x.syscall ?? "",
      message: String(x.message ?? e).slice(0, 220),
    };
  } finally {
    await client.end().catch(() => {});
  }
}


// A bare TCP connection through the same runtime primitive pg-cloudflare uses,
// so "the socket itself is closed" can be told apart from "pg's TLS handshake is
// rejected". The specifier is hidden from the bundler so the Node build does not
// try to resolve a Workers-only module.
async function rawSocket(host: string, port: number, starttls: boolean): Promise<Record<string, unknown>> {
  const started = Date.now();
  try {
    // A variable specifier keeps TypeScript and the bundler from resolving a
    // module that only exists in the Workers runtime.
    const specifier: string = "cloudflare:" + "sockets";
    const mod = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ specifier)) as unknown as Record<string, unknown>;
    const connect = mod.connect as (addr: string, opts?: Record<string, unknown>) => {
      opened: Promise<unknown>;
      closed: Promise<unknown>;
      readable: ReadableStream<Uint8Array>;
      writable: WritableStream<Uint8Array>;
    };
    const socket = connect(host + ":" + port, starttls ? { secureTransport: "starttls" } : {});
    const opened = await Promise.race([
      socket.opened.then(() => "opened"),
      new Promise((r) => setTimeout(() => r("timeout"), 5000)),
    ]);
    // Postgres' SSLRequest: ask the server whether it will speak TLS.
    const SSL_REQUEST = new Uint8Array([0, 0, 0, 8, 4, 210, 22, 47]);
    const writer = socket.writable.getWriter();
    await writer.write(SSL_REQUEST);
    const reader = socket.readable.getReader();
    const first = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ timeout: true }), 5000))]);
    const value = (first as { value?: Uint8Array }).value;
    await writer.close().catch(() => {});
    return {
      starttls,
      opened,
      ms: Date.now() - started,
      firstByte: value ? value[0] : null,
      meaning: value ? (value[0] === 0x53 ? "S: accepts TLS" : value[0] === 0x4e ? "N: refuses TLS" : "other") : "none",
    };
  } catch (e) {
    const x = e as { message?: string; code?: string };
    return { starttls, ms: Date.now() - started, error: String(x.message ?? e).slice(0, 200), code: x.code ?? "" };
  }
}

// The path the app itself uses now: an already-encrypted Workers socket plus
// `sslnegotiation: "direct"`, so no STARTTLS upgrade happens at all.
async function tryDirectTls(variant: string, url: URL, ssl: object | true): Promise<Attempt> {
  const started = Date.now();
  const client = new Client({
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1) || "postgres",
    stream: new WorkersTlsSocket(),
    sslnegotiation: "direct",
    ssl,
    connectionTimeoutMillis: 8_000,
    query_timeout: 10_000,
    application_name: "third-eye-diag-direct",
  } as never);
  try {
    await client.connect();
    const r = await client.query("select current_user as u, version() as v");
    return {
      variant,
      host: url.hostname,
      port: Number(url.port || 5432),
      ssl: "direct",
      ok: true,
      ms: Date.now() - started,
      message: String(r.rows[0]?.u ?? ""),
    };
  } catch (e) {
    const x = e as { code?: string; errno?: string; syscall?: string; message?: string };
    return {
      variant,
      host: url.hostname,
      port: Number(url.port || 5432),
      ssl: "direct",
      ok: false,
      ms: Date.now() - started,
      code: x.code ?? "",
      errno: x.errno ?? "",
      syscall: x.syscall ?? "",
      message: String(x.message ?? e).slice(0, 220),
    };
  } finally {
    await client.end().catch(() => {});
  }
}

// What the application's own pool does on the build that is serving this
// request. This is the answer that matters: if it works here, the data API
// works for real users.
async function tryAppPool(): Promise<Record<string, unknown>> {
  const started = Date.now();
  try {
    const db = getDb();
    if (!db) return { ok: false, ms: Date.now() - started, message: "getDb() returned null" };
    const r = await db.from("tasks").select("*", { count: "exact" }).limit(1);
    return { ok: !r.error, ms: Date.now() - started, count: r.count, error: r.error ?? null, sample: Array.isArray(r.data) ? r.data.length : null };
  } catch (e) {
    const x = e as { message?: string; code?: string };
    return { ok: false, ms: Date.now() - started, code: x.code ?? "", message: String(x.message ?? e).slice(0, 220) };
  }
}

// A real query through the app's own pool with TLS off. This does not prove the
// app is fixed - shipping plaintext to a database over the internet is not an
// option - but it separates "TLS is the only broken thing" from "the pool, the
// queries or the routes are broken too", which decides what the real fix has to
// replace.
async function tryPlaintextPool(url: URL): Promise<Record<string, unknown>> {
  const started = Date.now();
  const client = new Client({
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1) || "postgres",
    ssl: false,
    connectionTimeoutMillis: 8_000,
    query_timeout: 10_000,
    application_name: "third-eye-diag-plain",
  } as never);
  try {
    await client.connect();
    const r = await client.query("select count(*)::int as n from public.tasks");
    return { ok: true, ms: Date.now() - started, tasks: r.rows[0]?.n ?? null };
  } catch (e) {
    const x = e as { message?: string; code?: string };
    return { ok: false, ms: Date.now() - started, code: x.code ?? "", message: String(x.message ?? e).slice(0, 200) };
  } finally {
    await client.end().catch(() => {});
  }
}

// Which configuration the Worker is given, by name only - never a value. If a
// Supabase REST key is already present, the data layer can move to HTTPS without
// anyone touching the dashboard.
function envKeys(): string[] {
  return Object.keys(process.env)
    .filter((k) => /SUPABASE|DATABASE|POSTGRES|SERVICE|ANON|KEY|SECRET|CLOUDFLARE/i.test(k))
    .sort();
}

export async function GET() {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return Response.json({ error: "unauthenticated" }, { status: 401 });

  const raw = process.env.DATABASE_URL;
  if (!raw) return Response.json({ databaseUrlSet: false, error: "DATABASE_URL is not set" }, { status: 501 });
  const base = new URL(raw);
  // Never the value: only enough to tell an unset, empty, truncated or
  // mis-encoded secret from a correct one.
  const rawPassword = base.password;
  const password = decodeURIComponent(rawPassword);
  const secret = {
    databaseUrlSet: true,
    passwordLength: password.length,
    passwordLooksUrlEncoded: rawPassword !== password,
    passwordHasWhitespace: /\s/.test(password),
    userLength: decodeURIComponent(base.username).length,
  };

  const verified = { ca: [...rootCertificates, SUPABASE_CA] };
  const projectRef = base.username.split(".").pop() ?? "";
  const direct = new URL(raw);
  direct.hostname = `db.${projectRef}.supabase.co`;
  direct.port = "5432";
  const session = new URL(raw);
  session.port = "5432";

  const attempts: Attempt[] = [];
  attempts.push(await tryConnect("transaction pooler 6543, verified TLS", base, verified, "verify-full"));
  attempts.push(await tryConnect("transaction pooler 6543, TLS unverified", base, { rejectUnauthorized: false }, "no-verify"));
  attempts.push(await tryConnect("session pooler 5432, verified TLS", session, verified, "verify-full"));
  attempts.push(await tryConnect("direct db host 5432, verified TLS", direct, verified, "verify-full"));
  // No TLS at all. A Postgres error here (rather than a dead socket) proves the
  // connection carries bytes and that only the TLS path is broken.
  attempts.push(await tryConnect("transaction pooler 6543, plaintext", base, false, "none"));

  attempts.push(await tryDirectTls("transaction pooler 6543, direct TLS (app path)", base, true));
  attempts.push(await tryDirectTls("transaction pooler 6543, direct TLS + CA", base, verified));

  return Response.json(
    {
      buildMarker: "direct-tls-v2",
      envKeys: envKeys(),
      plaintextPool: await tryPlaintextPool(base),
      appPool: await tryAppPool(),
      secret,
      runtime: { userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "", node: process.version },
      attempts,
      raw: [
        await rawSocket(base.hostname, Number(base.port || 5432), true),
        await rawSocket(base.hostname, Number(base.port || 5432), false),
      ],
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
