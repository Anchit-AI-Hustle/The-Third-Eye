import { EventEmitter } from "node:events";

// A socket for `pg` on Cloudflare Workers that does TLS the way the runtime
// wants it: `connect(..., { secureTransport: "on" })` opens an already-encrypted
// connection, instead of the STARTTLS upgrade pg-cloudflare performs.
//
// Why: every TLS attempt through pg on the live Worker dies with "Connection
// terminated unexpectedly" and no SQLSTATE, while (a) a plaintext connection to
// the same pooler authenticates and runs a query, and (b) a bare Workers socket
// reaches the server and gets its 'S' (TLS accepted). So TCP, credentials and the
// server are fine; the STARTTLS path is what breaks. Postgres 17 supports direct
// SSL negotiation with ALPN "postgresql", which is exactly what
// `sslNegotiation: "direct"` in pg asks for.
//
// The class mirrors the slice of Node's net.Socket that pg's Connection uses.

type CfSocket = {
  opened: Promise<unknown>;
  closed: Promise<unknown>;
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close: () => Promise<void>;
};

type ConnectFn = (address: string, options?: Record<string, unknown>) => CfSocket;

async function workersConnect(): Promise<ConnectFn> {
  const specifier: string = "cloudflare:" + "sockets";
  const mod = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ specifier)) as unknown as { connect: ConnectFn };
  return mod.connect;
}

export class WorkersTlsSocket extends EventEmitter {
  writable = false;
  destroyed = false;
  readonly connecting = false;

  private socket: CfSocket | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private upgraded = false;

  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  ref() { return this; }
  unref() { return this; }

  async connect(port: number, host: string, connectListener?: () => void): Promise<this> {
    if (connectListener) this.once("connect", connectListener);
    try {
      const connect = await workersConnect();
      // Already TLS: no SSLRequest, no upgrade.
      this.socket = connect(`${host}:${port}`, { secureTransport: "on" });
      this.writer = this.socket.writable.getWriter();
      this.reader = this.socket.readable.getReader();
      this.socket.closed.then(
        () => this.onClose(),
        (e: unknown) => this.emit("error", e),
      );
      await this.writer.ready;
      this.writable = true;
      // pg attaches its 'data' listener synchronously from its own 'connect'
      // handler, so the reader can start right after this emit. Nothing is lost:
      // the server sends nothing until pg writes its startup packet.
      this.emit("connect");
      void this.pump();
    } catch (e) {
      this.emit("error", e);
    }
    return this;
  }

  // pg calls this on its TLS path. The connection is already encrypted, so the
  // only correct answer is "done" - and it must not re-read the stream.
  startTls(): this {
    this.upgraded = true;
    return this;
  }

  private async pump() {
    try {
      for (;;) {
        const { done, value } = await this.reader!.read();
        if (done) break;
        if (value) this.emit("data", Buffer.from(value));
      }
      this.onClose();
    } catch (e) {
      this.emit("error", e);
    }
  }

  private onClose() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.writable = false;
    this.emit("close");
  }

  write(data: Uint8Array | string, encodingOrCallback?: string | (() => void), callback?: (err?: Error) => void): boolean {
    const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    if (!this.writer) {
      cb?.(new Error("socket is not connected"));
      return false;
    }
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    this.writer.write(bytes).then(
      () => cb?.(),
      (e: Error) => {
        this.emit("error", e);
        cb?.(e);
      },
    );
    return true;
  }

  end(_data?: Uint8Array, _encodingOrCallback?: unknown, callback?: () => void): this {
    this.destroyed = true;
    void this.socket?.close().catch(() => {});
    callback?.();
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    void this.socket?.close().catch(() => {});
    return this;
  }
}

/** Starts reading; called after pg attaches its listeners. */
export function startReading(socket: WorkersTlsSocket) {
  void (socket as unknown as { pump: () => Promise<void> }).pump();
}
