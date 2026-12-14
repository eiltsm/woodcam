import { FluidNCError, grblAlarmMessage, grblErrorMessage, isFluidNCError } from "./errors";
import { isStatusReport, parseStatusReport } from "./statusParser";
import type {
  AutoReportMode,
  CommandOptions,
  CommandResult,
  ConnectionState,
  FluidNCClient,
  JogParams,
  MachineStatus,
  Position,
  StreamOptions,
  StreamResult,
  Unsubscribe,
  WebSocketConstructor,
  WebSocketLike,
} from "./types";

export const REALTIME = {
  statusQuery: 0x3f, // ?
  feedHold: 0x21, // !
  cycleStart: 0x7e, // ~
  softReset: 0x18, // Ctrl-X
  jogCancel: 0x85,
} as const;

/** Characters FluidNC acts on wherever they appear in the input, so they must never be inside a line. */
const REALTIME_CHARS_IN_LINE = /[?!~\x18\x80-\xff]/;

/** Text frames the FluidNC WebUI socket sends for its own bookkeeping; they are not controller output. */
const CONTROL_FRAME = /^(CURRENT_ID|ACTIVE_ID|PING|DHT):/;

/** A line FluidNC prints when it boots or is reset, e.g. "Grbl 3.7 [FluidNC v3.7.17 (wifi) '$' for help]". */
const RESET_BANNER = /^Grbl \S+ \[/;

export interface ReconnectOptions {
  enabled: boolean;
  initialDelayMs: number;
  maxDelayMs: number;
  /** Give up after this many failed attempts in a row. Infinity = never. */
  maxAttempts: number;
}

export interface FluidNCClientOptions {
  /** Default 81, the FluidNC WebUI websocket port. */
  port: number;
  /** Default "/". */
  path: string;
  /** Default ["arduino"], the subprotocol the FluidNC WebUI uses. */
  protocols: string[];
  connectTimeoutMs: number;
  /** Default timeout for sendCommand/jog. $H on a big machine takes a while, so it is generous. */
  commandTimeoutMs: number;
  /**
   * If nothing has been received for this long, a "?" probe is sent; if that gets no
   * answer within the same time the link is treated as dead and auto-reconnect kicks in.
   * Catches WiFi drops that never produce a close event. 0 disables.
   */
  staleTimeoutMs: number;
  reconnect: Partial<ReconnectOptions>;
  /** Defaults to globalThis.WebSocket. */
  WebSocketImpl?: WebSocketConstructor;
}

const DEFAULTS: Omit<FluidNCClientOptions, "reconnect" | "WebSocketImpl"> & { reconnect: ReconnectOptions } = {
  port: 81,
  path: "/",
  protocols: ["arduino"],
  connectTimeoutMs: 5000,
  commandTimeoutMs: 60_000,
  staleTimeoutMs: 4000,
  reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 10_000, maxAttempts: Infinity },
};

interface Pending {
  line: string;
  response: string[];
  resolve: (r: CommandResult) => void;
  reject: (e: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  /** Promise already resolved/rejected (e.g. timed out) — but the slot still waits for its ok. */
  settled: boolean;
}

/**
 * Turns "192.168.1.50", "fluidnc.local", "host:81", "http://host" or "ws://host:81/" into a ws:// URL.
 */
export function buildWebSocketUrl(host: string, port: number, path = "/"): string {
  const h = host.trim();
  if (!h) throw new FluidNCError("INVALID_ARGUMENT", "Host is empty");
  if (/^wss?:\/\//i.test(h)) {
    try {
      return new URL(h).toString();
    } catch (e) {
      throw new FluidNCError("INVALID_ARGUMENT", `Invalid WebSocket URL "${h}"`, { cause: e });
    }
  }
  const bare = h.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  let url: URL;
  try {
    url = new URL(`ws://${bare}`);
  } catch (e) {
    throw new FluidNCError("INVALID_ARGUMENT", `Invalid host "${h}"`, { cause: e });
  }
  if (!url.hostname) throw new FluidNCError("INVALID_ARGUMENT", `Invalid host "${h}"`);
  if (!url.port) url.port = String(port);
  url.pathname = path.startsWith("/") ? path : `/${path}`;
  return url.toString();
}

/**
 * Strips comments and blank lines. Returns the lines to send with their 1-based source line numbers.
 * Throws INVALID_ARGUMENT (naming the line) if a line holds a character FluidNC treats as realtime.
 */
export function prepareGCode(gcode: string | string[]): { text: string; sourceLine: number }[] {
  const src = Array.isArray(gcode) ? gcode : gcode.split(/\r?\n/);
  const out: { text: string; sourceLine: number }[] = [];
  src.forEach((rawLine, i) => {
    const text = rawLine
      .replace(/\([^)]*\)/g, "") // (paren comments)
      .replace(/;.*$/, "") // ; line comments
      .trim();
    if (!text || text === "%") return;
    if (text.includes("\n") || text.includes("\r")) {
      throw new FluidNCError("INVALID_ARGUMENT", `Line ${i + 1} contains a line break`, { sourceLine: i + 1 });
    }
    if (REALTIME_CHARS_IN_LINE.test(text)) {
      throw new FluidNCError(
        "INVALID_ARGUMENT",
        `Line ${i + 1} contains a realtime character (? ! ~ or non-ASCII) that FluidNC would execute immediately: "${text}"`,
        { sourceLine: i + 1, command: text },
      );
    }
    out.push({ text, sourceLine: i + 1 });
  });
  return out;
}

function formatAxis(v: number): string {
  const s = v.toFixed(3);
  return s === "-0.000" ? "0.000" : s;
}

export class FluidNCWebSocketClient implements FluidNCClient {
  private readonly opts: Omit<FluidNCClientOptions, "reconnect"> & { reconnect: ReconnectOptions };

  private ws: WebSocketLike | null = null;
  private url: string | null = null;
  private state: ConnectionState = "disconnected";
  private userClosed = true;

  private rxBuffer = "";
  private decoder = new TextDecoder();
  private lastRxAt = 0;
  private probeSentAt = 0;

  private inflight: Pending | null = null;
  private queue: Pending[] = [];
  private streaming = false;

  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private autoReportMs = 0;

  private wco: Position | null = null;
  private status: MachineStatus | null = null;

  private readonly statusListeners = new Set<(s: MachineStatus) => void>();
  private readonly lineListeners = new Set<(l: string) => void>();
  private readonly connectionListeners = new Set<(s: ConnectionState) => void>();
  private readonly errorListeners = new Set<(e: Error) => void>();

  constructor(options: Partial<FluidNCClientOptions> = {}) {
    this.opts = {
      ...DEFAULTS,
      ...options,
      reconnect: { ...DEFAULTS.reconnect, ...(options.reconnect ?? {}) },
    };
  }

  // ---------------------------------------------------------------- getters

  get connectionState(): ConnectionState {
    return this.state;
  }
  get lastStatus(): MachineStatus | null {
    return this.status;
  }
  get isStreaming(): boolean {
    return this.streaming;
  }
  get currentUrl(): string | null {
    return this.url;
  }

  // ---------------------------------------------------------------- connection

  async connect(host: string): Promise<void> {
    if (this.state !== "disconnected") {
      throw new FluidNCError("INVALID_STATE", `connect() called while ${this.state}; call disconnect() first`);
    }
    this.url = buildWebSocketUrl(host, this.opts.port, this.opts.path);
    this.userClosed = false;
    this.reconnectAttempt = 0;
    this.wco = null;
    this.status = null;
    this.setState("connecting");
    try {
      await this.openSocket(this.url);
    } catch (e) {
      this.userClosed = true;
      this.setState("disconnected");
      throw e;
    }
    this.setState("connected");
    this.safeRealtime(REALTIME.statusQuery);
  }

  async disconnect(): Promise<void> {
    this.userClosed = true;
    this.autoReportMs = 0;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopTimers();
    this.failAllPending(new FluidNCError("NOT_CONNECTED", "Disconnected by user"));
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      this.detach(ws);
      try {
        ws.close(1000, "client disconnect");
      } catch {
        /* already closed */
      }
    }
    this.setState("disconnected");
  }

  private openSocket(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const Impl = this.opts.WebSocketImpl ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
      if (!Impl) {
        reject(new FluidNCError("CONNECT_FAILED", "No WebSocket implementation available in this environment"));
        return;
      }
      let ws: WebSocketLike;
      try {
        ws = new Impl(url, this.opts.protocols);
      } catch (e) {
        reject(new FluidNCError("CONNECT_FAILED", `Could not create WebSocket for ${url}: ${String(e)}`, { cause: e }));
        return;
      }
      ws.binaryType = "arraybuffer";
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.detach(ws);
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(
          new FluidNCError(
            "CONNECT_TIMEOUT",
            `No answer from ${url} within ${this.opts.connectTimeoutMs} ms. Is the board powered and on this network?`,
          ),
        );
      }, this.opts.connectTimeoutMs);

      ws.onopen = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.attach(ws);
        resolve();
      };
      // Browsers fire error then close; some runtimes (Node's built-in WebSocket) fire only error.
      // Whichever arrives first fails the attempt.
      const fail = (detail: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.detach(ws);
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(
          new FluidNCError(
            "CONNECT_FAILED",
            `Could not open ${url} (${detail}). Check the host, that port ${this.opts.port} is the FluidNC ` +
              `websocket port, and that this page is served over http, not https.`,
          ),
        );
      };
      ws.onerror = (ev: { message?: string }) => fail(ev?.message || "connection error");
      ws.onclose = (ev: { code?: number; reason?: string }) =>
        fail(`close code ${ev?.code ?? "?"}${ev?.reason ? `: ${ev.reason}` : ""}`);
    });
  }

  private attach(ws: WebSocketLike): void {
    this.ws = ws;
    this.rxBuffer = "";
    this.decoder = new TextDecoder();
    this.lastRxAt = Date.now();
    this.probeSentAt = 0;
    ws.onmessage = (ev: { data: unknown }) => this.handleData(ev.data);
    ws.onclose = (ev: { code?: number; reason?: string }) =>
      this.handleDrop(ws, `socket closed (code ${ev?.code ?? "?"}${ev?.reason ? `: ${ev.reason}` : ""})`);
    ws.onerror = () => {
      // Usually followed by close, but don't rely on it.
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      this.handleDrop(ws, "socket error");
    };
    this.startWatchdog();
  }

  private detach(ws: WebSocketLike): void {
    ws.onopen = null;
    ws.onclose = null;
    ws.onerror = null;
    ws.onmessage = null;
  }

  private handleDrop(ws: WebSocketLike, reason: string): void {
    if (ws !== this.ws) return;
    this.detach(ws);
    this.ws = null;
    this.stopTimers();
    const err = new FluidNCError("CONNECTION_LOST", `Connection to ${this.url} lost: ${reason}`);
    this.failAllPending(err);
    if (this.userClosed) {
      this.setState("disconnected");
      return;
    }
    this.emitError(err);
    if (this.opts.reconnect.enabled) this.scheduleReconnect();
    else this.setState("disconnected");
  }

  private scheduleReconnect(): void {
    const { initialDelayMs, maxDelayMs, maxAttempts } = this.opts.reconnect;
    if (this.reconnectAttempt >= maxAttempts) {
      this.userClosed = true;
      this.setState("disconnected");
      this.emitError(
        new FluidNCError("RECONNECT_FAILED", `Gave up reconnecting to ${this.url} after ${this.reconnectAttempt} attempts`),
      );
      return;
    }
    const delay = Math.min(initialDelayMs * 2 ** this.reconnectAttempt, maxDelayMs);
    this.reconnectAttempt++;
    this.setState("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.userClosed || !this.url) return;
      this.openSocket(this.url).then(
        () => {
          if (this.userClosed) return;
          this.reconnectAttempt = 0;
          this.setState("connected");
          this.safeRealtime(REALTIME.statusQuery);
          if (this.autoReportMs > 0) {
            this.applyAutoReport(this.autoReportMs).catch((e) => this.emitError(e as Error));
          }
        },
        () => {
          if (!this.userClosed) this.scheduleReconnect();
        },
      );
    }, delay);
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    const stale = this.opts.staleTimeoutMs;
    if (stale <= 0) return;
    this.watchdogTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws) return;
      const now = Date.now();
      if (this.probeSentAt && this.lastRxAt < this.probeSentAt && now - this.probeSentAt >= stale) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        this.handleDrop(ws, `no data for ${now - this.lastRxAt} ms`);
        return;
      }
      if (now - this.lastRxAt >= stale && (!this.probeSentAt || this.lastRxAt >= this.probeSentAt)) {
        this.probeSentAt = now;
        this.safeRealtime(REALTIME.statusQuery);
      }
    }, Math.max(50, Math.min(1000, Math.floor(stale / 4))));
  }

  private stopTimers(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.watchdogTimer = null;
    this.pollTimer = null;
  }

  private setState(s: ConnectionState): void {
    if (s === this.state) return;
    this.state = s;
    for (const l of this.connectionListeners) safeCall(l, s);
  }

  // ---------------------------------------------------------------- receive

  private handleData(data: unknown): void {
    this.lastRxAt = Date.now();
    let text: string;
    if (typeof data === "string") {
      if (CONTROL_FRAME.test(data)) return;
      text = data;
    } else if (data instanceof ArrayBuffer) {
      text = this.decoder.decode(new Uint8Array(data), { stream: true });
    } else if (ArrayBuffer.isView(data)) {
      text = this.decoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), { stream: true });
    } else {
      return;
    }
    this.rxBuffer += text;
    let nl: number;
    while ((nl = this.rxBuffer.indexOf("\n")) >= 0) {
      const line = this.rxBuffer.slice(0, nl).trim();
      this.rxBuffer = this.rxBuffer.slice(nl + 1);
      if (line) this.handleLine(line);
    }
    if (this.rxBuffer.length > 65_536) this.rxBuffer = ""; // garbage with no newline; don't grow forever
  }

  private handleLine(line: string): void {
    for (const l of this.lineListeners) safeCall(l, line);

    if (isStatusReport(line)) {
      const s = parseStatusReport(line, this.wco);
      if (s) {
        if (s.wco) this.wco = s.wco;
        this.status = s;
        for (const l of this.statusListeners) safeCall(l, s);
      }
      return;
    }
    if (line === "ok") {
      this.completeInflight(null);
      return;
    }
    const err = /^error:(\d+)/i.exec(line);
    if (err) {
      const code = Number(err[1]);
      const p = this.inflight;
      this.completeInflight(
        new FluidNCError("GRBL_ERROR", `error:${code} ${grblErrorMessage(code)}${p ? ` (command "${p.line}")` : ""}`, {
          grblCode: code,
          command: p?.line,
          response: p?.response,
        }),
      );
      return;
    }
    const alarm = /^ALARM:(\d+)/i.exec(line);
    if (alarm) {
      const code = Number(alarm[1]);
      const e = new FluidNCError("ALARM", `ALARM:${code} ${grblAlarmMessage(code)}`, { grblCode: code });
      this.failAllPending(e);
      this.emitError(e);
      return;
    }
    if (RESET_BANNER.test(line)) {
      this.failAllPending(new FluidNCError("RESET", `Controller reset: ${line}`));
      return;
    }
    this.inflight?.response.push(line);
  }

  // ---------------------------------------------------------------- line queue

  private enqueue(line: string, timeoutMs: number): Promise<CommandResult> {
    if (this.state !== "connected" || !this.ws) {
      return Promise.reject(new FluidNCError("NOT_CONNECTED", `Not connected (state: ${this.state})`, { command: line }));
    }
    return new Promise<CommandResult>((resolve, reject) => {
      const p: Pending = { line, response: [], resolve, reject, settled: false };
      if (timeoutMs > 0) {
        p.timer = setTimeout(() => {
          if (p.settled) return;
          p.settled = true;
          // A queued command is simply dropped. An in-flight one keeps its slot until its
          // ok/error arrives, so a late ok can't be credited to the next command.
          const i = this.queue.indexOf(p);
          if (i >= 0) this.queue.splice(i, 1);
          reject(
            new FluidNCError("TIMEOUT", `No response to "${line}" within ${timeoutMs} ms`, {
              command: line,
              response: p.response,
            }),
          );
        }, timeoutMs);
      }
      this.queue.push(p);
      this.pump();
    });
  }

  private pump(): void {
    if (this.inflight || !this.ws) return;
    const p = this.queue.shift();
    if (!p) return;
    this.inflight = p;
    try {
      this.ws.send(`${p.line}\n`);
    } catch (e) {
      this.inflight = null;
      this.settle(p, new FluidNCError("CONNECTION_LOST", `Send failed: ${String(e)}`, { command: p.line, cause: e }));
      this.pump();
    }
  }

  private completeInflight(err: FluidNCError | null): void {
    const p = this.inflight;
    if (!p) return; // stray ok (e.g. after an alarm already failed everything)
    this.inflight = null;
    this.settle(p, err);
    this.pump();
  }

  private settle(p: Pending, err: Error | null): void {
    if (p.timer) clearTimeout(p.timer);
    if (p.settled) return;
    p.settled = true;
    if (err) p.reject(err);
    else p.resolve({ command: p.line, response: p.response });
  }

  private failAllPending(err: FluidNCError): void {
    const all = this.inflight ? [this.inflight, ...this.queue] : [...this.queue];
    this.inflight = null;
    this.queue = [];
    for (const p of all) {
      this.settle(
        p,
        new FluidNCError(err.code, err.message, { grblCode: err.grblCode, command: p.line, response: p.response }),
      );
    }
  }

  // ---------------------------------------------------------------- commands

  sendCommand(command: string, options: CommandOptions = {}): Promise<CommandResult> {
    let line: string;
    try {
      line = validateLine(command);
    } catch (e) {
      return Promise.reject(e);
    }
    if (this.streaming) {
      return Promise.reject(
        new FluidNCError("BUSY", `A G-code stream is running; "${line}" was not sent`, { command: line }),
      );
    }
    return this.enqueue(line, options.timeoutMs ?? this.opts.commandTimeoutMs);
  }

  async streamGCode(gcode: string | string[], options: StreamOptions = {}): Promise<StreamResult> {
    if (this.state !== "connected") throw new FluidNCError("NOT_CONNECTED", `Not connected (state: ${this.state})`);
    if (this.streaming) throw new FluidNCError("BUSY", "A G-code stream is already running");
    const lines = prepareGCode(gcode); // validates everything before a single byte is sent
    const { onProgress, signal, stopOnError = true, lineTimeoutMs = 0 } = options;
    const started = Date.now();
    const errors: StreamResult["errors"] = [];
    let acked = 0;

    const aborted = () => new FluidNCError("ABORTED", `Stream aborted after ${acked} of ${lines.length} lines`);
    if (signal?.aborted) throw aborted();

    let onAbort: (() => void) | null = null;
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => reject(aborted());
          signal.addEventListener("abort", onAbort, { once: true });
        })
      : null;
    abortPromise?.catch(() => {}); // handled through the race below

    this.streaming = true;
    try {
      for (const { text, sourceLine } of lines) {
        if (signal?.aborted) throw aborted();
        const send = this.enqueue(text, lineTimeoutMs);
        try {
          await (abortPromise ? Promise.race([send, abortPromise]) : send);
        } catch (e) {
          if (isFluidNCError(e, "ABORTED")) {
            send.catch(() => {}); // its ok/error still arrives and is consumed normally
            throw e;
          }
          if (isFluidNCError(e)) e.sourceLine = sourceLine;
          if (isFluidNCError(e, "GRBL_ERROR") && !stopOnError) {
            errors.push({ sourceLine, line: text, grblCode: e.grblCode, message: e.message });
          } else {
            throw e;
          }
        }
        acked++;
        if (onProgress) safeCall(onProgress, { acked, total: lines.length, line: text, sourceLine });
      }
      return { linesSent: acked, errors, durationMs: Date.now() - started };
    } finally {
      this.streaming = false;
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  jog(params: JogParams): Promise<CommandResult> {
    try {
      return this.sendCommand(buildJogCommand(params));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  async enableAutoReport(intervalMs: number): Promise<AutoReportMode> {
    if (!Number.isFinite(intervalMs) || intervalMs < 0) {
      throw new FluidNCError("INVALID_ARGUMENT", `Auto-report interval must be >= 0 ms, got ${intervalMs}`);
    }
    if (this.state !== "connected") throw new FluidNCError("NOT_CONNECTED", `Not connected (state: ${this.state})`);
    if (this.streaming) throw new FluidNCError("BUSY", "Cannot change auto-report while streaming");
    const mode = await this.applyAutoReport(Math.round(intervalMs));
    this.autoReportMs = mode === "off" ? 0 : Math.round(intervalMs);
    return mode;
  }

  private async applyAutoReport(ms: number): Promise<AutoReportMode> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (ms === 0) {
      await this.enqueue("$Report/Interval=0", this.opts.commandTimeoutMs).catch(() => {});
      return "off";
    }
    try {
      await this.enqueue(`$Report/Interval=${ms}`, this.opts.commandTimeoutMs);
      return "firmware";
    } catch (e) {
      if (!isFluidNCError(e, "GRBL_ERROR")) throw e;
      // Older firmware without auto-report: poll instead.
      this.pollTimer = setInterval(() => this.safeRealtime(REALTIME.statusQuery), ms);
      return "polling";
    }
  }

  // ---------------------------------------------------------------- realtime

  requestStatus(): void {
    this.realtime(REALTIME.statusQuery);
  }
  feedHold(): void {
    this.realtime(REALTIME.feedHold);
  }
  cycleStart(): void {
    this.realtime(REALTIME.cycleStart);
  }
  jogCancel(): void {
    this.realtime(REALTIME.jogCancel);
  }
  softReset(): void {
    this.realtime(REALTIME.softReset);
    // Grbl drops its buffers on reset; nothing pending will ever be acknowledged.
    this.failAllPending(new FluidNCError("RESET", "Soft reset sent; pending commands discarded"));
  }

  private realtime(byte: number): void {
    if (!this.ws || this.state !== "connected") {
      throw new FluidNCError("NOT_CONNECTED", `Not connected (state: ${this.state})`);
    }
    // Bytes >= 0x80 would be UTF-8 encoded (2 bytes) in a text frame, so send those as binary.
    if (byte >= 0x80) this.ws.send(new Uint8Array([byte]));
    else this.ws.send(String.fromCharCode(byte));
  }

  private safeRealtime(byte: number): void {
    try {
      this.realtime(byte);
    } catch {
      /* not connected; nothing to do */
    }
  }

  // ---------------------------------------------------------------- events

  onStatus(listener: (status: MachineStatus) => void): Unsubscribe {
    return subscribe(this.statusListeners, listener);
  }
  onLine(listener: (line: string) => void): Unsubscribe {
    return subscribe(this.lineListeners, listener);
  }
  onConnectionChange(listener: (state: ConnectionState) => void): Unsubscribe {
    return subscribe(this.connectionListeners, listener);
  }
  onError(listener: (error: Error) => void): Unsubscribe {
    return subscribe(this.errorListeners, listener);
  }

  private emitError(e: Error): void {
    for (const l of this.errorListeners) safeCall(l, e);
  }
}

export function buildJogCommand(params: JogParams): string {
  const { feed, mode = "relative", units = "mm" } = params;
  const words: string[] = [mode === "absolute" ? "G90" : "G91", units === "in" ? "G20" : "G21"];
  let axes = 0;
  for (const axis of ["x", "y", "z", "a"] as const) {
    const v = params[axis];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new FluidNCError("INVALID_ARGUMENT", `Jog ${axis.toUpperCase()} must be a finite number, got ${v}`);
    }
    words.push(`${axis.toUpperCase()}${formatAxis(v)}`);
    axes++;
  }
  if (axes === 0) throw new FluidNCError("INVALID_ARGUMENT", "Jog needs at least one axis");
  if (typeof feed !== "number" || !Number.isFinite(feed) || feed <= 0) {
    throw new FluidNCError("INVALID_ARGUMENT", `Jog feed must be a positive number, got ${feed}`);
  }
  words.push(`F${Math.round(feed * 1000) / 1000}`);
  return `$J=${words.join(" ")}`;
}

function validateLine(command: string): string {
  if (typeof command !== "string") throw new FluidNCError("INVALID_ARGUMENT", "Command must be a string");
  const line = command.trim();
  if (!line) throw new FluidNCError("INVALID_ARGUMENT", "Command is empty");
  if (/[\r\n]/.test(line)) {
    throw new FluidNCError("INVALID_ARGUMENT", "sendCommand takes one line; use streamGCode for programs");
  }
  if (REALTIME_CHARS_IN_LINE.test(line)) {
    throw new FluidNCError(
      "INVALID_ARGUMENT",
      `"${line}" contains a realtime character (? ! ~ or non-ASCII); use requestStatus/feedHold/cycleStart instead`,
      { command: line },
    );
  }
  return line;
}

function subscribe<T>(set: Set<T>, l: T): Unsubscribe {
  set.add(l);
  return () => {
    set.delete(l);
  };
}

function safeCall<A>(fn: (a: A) => void, arg: A): void {
  try {
    fn(arg);
  } catch (e) {
    // A throwing listener must not break the protocol state machine.
    console.error("[FluidNC] listener threw", e);
  }
}
