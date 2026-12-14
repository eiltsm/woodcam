import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";

export interface MockOptions {
  /** Split every outgoing frame into chunks of this many bytes (tests line reassembly). */
  chunkSize?: number;
  /** If false, lines are held in `held` until ack()/nack() is called. */
  autoAck?: boolean;
  /** Return the lines to reply with; return undefined to use the default behaviour. */
  respond?: (line: string) => string[] | undefined;
  /** Reject $Report/Interval (simulates old firmware). */
  noAutoReport?: boolean;
}

/**
 * A small FluidNC imitation: speaks over a websocket, sends output as binary frames,
 * sends the CURRENT_ID/ACTIVE_ID text frames the real WebUI socket sends,
 * answers realtime bytes and acknowledges lines with ok/error.
 */
export class MockFluidNC {
  private wss: WebSocketServer | null = null;
  port = 0;
  /** Lines received from the client, in order. */
  received: string[] = [];
  /** Realtime bytes received. */
  realtime: number[] = [];
  /** Raw frames received: [isBinary, bytes]. */
  frames: { binary: boolean; bytes: number[] }[] = [];
  /** Lines waiting for ack() when autoAck is false. */
  held: string[] = [];
  /** When true the server reads but never writes (simulates a silent WiFi drop). */
  frozen = false;
  state = "Idle";
  mpos = [0, 0, 0];
  wco = [0, 0, 0];
  connections = 0;
  protocolsSeen: string[] = [];
  private reportTimers = new Map<WebSocket, ReturnType<typeof setInterval>>();
  private rx = new Map<WebSocket, string>();

  opts: MockOptions;

  constructor(opts: MockOptions = {}) {
    this.opts = opts;
  }

  get clients(): WebSocket[] {
    return this.wss ? [...this.wss.clients] : [];
  }

  async start(port = 0): Promise<number> {
    this.wss = new WebSocketServer({ port, host: "127.0.0.1" });
    await new Promise<void>((res, rej) => {
      this.wss!.once("listening", res);
      this.wss!.once("error", rej);
    });
    this.port = (this.wss.address() as AddressInfo).port;
    this.wss.on("connection", (ws, req) => {
      this.connections++;
      this.protocolsSeen.push(String(req.headers["sec-websocket-protocol"] ?? ""));
      this.rx.set(ws, "");
      ws.send("CURRENT_ID:0");
      ws.send("ACTIVE_ID:0");
      ws.on("message", (data: Buffer, isBinary: boolean) => this.onMessage(ws, data, isBinary));
      ws.on("close", () => {
        const t = this.reportTimers.get(ws);
        if (t) clearInterval(t);
        this.reportTimers.delete(ws);
      });
    });
    return this.port;
  }

  async stop(): Promise<void> {
    for (const t of this.reportTimers.values()) clearInterval(t);
    this.reportTimers.clear();
    const wss = this.wss;
    this.wss = null;
    if (!wss) return;
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((res) => wss.close(() => res()));
  }

  /** Abruptly kill every client connection (no close handshake). */
  dropClients(): void {
    for (const c of this.clients) c.terminate();
  }

  statusLine(): string {
    const f = (n: number) => n.toFixed(3);
    return `<${this.state}|MPos:${this.mpos.map(f).join(",")}|FS:0,0|WCO:${this.wco.map(f).join(",")}>`;
  }

  /** Send lines to every client as binary frames (optionally chunked). */
  send(...lines: string[]): void {
    if (this.frozen) return;
    const buf = Buffer.from(lines.map((l) => `${l}\r\n`).join(""), "utf8");
    for (const ws of this.clients) {
      const size = this.opts.chunkSize ?? buf.length;
      for (let i = 0; i < buf.length; i += size) ws.send(buf.subarray(i, i + size), { binary: true });
    }
  }

  /** Acknowledge the oldest held line(s) with ok. */
  ack(n = 1): void {
    for (let i = 0; i < n && this.held.length; i++) {
      this.held.shift();
      this.send("ok");
    }
  }

  nack(code: number): void {
    this.held.shift();
    this.send(`error:${code}`);
  }

  private onMessage(ws: WebSocket, data: Buffer, isBinary: boolean): void {
    this.frames.push({ binary: isBinary, bytes: [...data] });
    for (const byte of data) {
      switch (byte) {
        case 0x3f: // ?
          this.realtime.push(byte);
          this.send(this.statusLine());
          continue;
        case 0x21: // !
          this.realtime.push(byte);
          this.state = "Hold:0";
          continue;
        case 0x7e: // ~
          this.realtime.push(byte);
          this.state = "Idle";
          continue;
        case 0x18:
          this.realtime.push(byte);
          this.held = [];
          this.state = "Idle";
          this.send("Grbl 3.7 [FluidNC v3.7.0 (mock) '$' for help]");
          continue;
        case 0x85:
          this.realtime.push(byte);
          this.state = "Idle";
          continue;
      }
      if (byte === 0x0a) {
        const line = (this.rx.get(ws) ?? "").trim();
        this.rx.set(ws, "");
        if (line) this.onLine(ws, line);
      } else {
        this.rx.set(ws, (this.rx.get(ws) ?? "") + String.fromCharCode(byte));
      }
    }
  }

  private onLine(ws: WebSocket, line: string): void {
    this.received.push(line);
    const custom = this.opts.respond?.(line);
    if (custom) {
      this.send(...custom);
      return;
    }
    const m = /^\$Report\/Interval=(\d+)$/.exec(line);
    if (m) {
      if (this.opts.noAutoReport) {
        this.send("error:3");
        return;
      }
      const ms = Number(m[1]);
      const old = this.reportTimers.get(ws);
      if (old) clearInterval(old);
      this.reportTimers.delete(ws);
      if (ms > 0) this.reportTimers.set(ws, setInterval(() => this.send(this.statusLine()), ms));
      this.send("ok");
      return;
    }
    if (line === "$I") {
      this.send("[VER:3.7 FluidNC v3.7.0:]", "[OPT:PH]", "ok");
      return;
    }
    if (this.opts.autoAck === false) {
      this.held.push(line);
      return;
    }
    this.send("ok");
  }
}

export async function waitFor(cond: () => boolean, timeoutMs = 2000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
