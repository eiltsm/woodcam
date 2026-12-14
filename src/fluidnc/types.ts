export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";

export type MachineState =
  | "Idle"
  | "Run"
  | "Hold"
  | "Jog"
  | "Alarm"
  | "Door"
  | "Check"
  | "Home"
  | "Sleep"
  | "Unknown";

export interface Position {
  x: number;
  y: number;
  z: number;
  /** Every axis value in the order the controller reported them (X, Y, Z, A, ...). */
  axes: number[];
}

export interface MachineStatus {
  state: MachineState;
  /** e.g. 0 in "Hold:0" or 1 in "Door:1". */
  subState?: number;
  /** Machine position. Derived from WPos + WCO if the report only carried WPos. */
  mpos?: Position;
  /** Work position. Derived from MPos - WCO (WCO cached from earlier reports) if not reported. */
  wpos?: Position;
  /** Work coordinate offset, as last reported. */
  wco?: Position;
  feed?: number;
  spindle?: number;
  buffer?: { planner: number; rx: number };
  lineNumber?: number;
  /** Active input pins, e.g. "XYZP". */
  pins?: string;
  overrides?: { feed: number; rapid: number; spindle: number };
  accessories?: string;
  /** Fields this parser does not know, key -> raw value. */
  extra: Record<string, string>;
  /** The report exactly as received. */
  raw: string;
  /** Date.now() when the report was parsed. */
  receivedAt: number;
}

export interface CommandResult {
  command: string;
  /** Lines the controller printed before "ok" (e.g. "[VER:...]" for $I). Status reports are excluded. */
  response: string[];
}

export interface CommandOptions {
  /** ms to wait for ok/error, counted from when the command is queued. 0 = no timeout. */
  timeoutMs?: number;
}

export interface StreamProgress {
  /** Lines acknowledged with ok (or error, if stopOnError is false). */
  acked: number;
  total: number;
  /** The line just acknowledged, as sent. */
  line: string;
  /** Its 1-based line number in the original G-code. */
  sourceLine: number;
}

export interface StreamOptions {
  onProgress?: (p: StreamProgress) => void;
  /** Stops sending further lines. Does NOT stop motion already in the planner: call feedHold()/softReset() for that. */
  signal?: AbortSignal;
  /** Default true: an error:N stops the stream. If false, errors are collected and streaming continues. */
  stopOnError?: boolean;
  /** Per-line timeout; default 0 (none), since a full planner can legitimately hold an ok for a long time. */
  lineTimeoutMs?: number;
}

export interface StreamResult {
  linesSent: number;
  errors: { sourceLine: number; line: string; grblCode?: number; message: string }[];
  durationMs: number;
}

export interface JogParams {
  x?: number;
  y?: number;
  z?: number;
  a?: number;
  /** Feed rate in units/min. Required. */
  feed: number;
  /** Default "relative" (G91). */
  mode?: "relative" | "absolute";
  /** Default "mm" (G21). */
  units?: "mm" | "in";
}

/** "firmware" = $Report/Interval accepted; "polling" = firmware refused it, so the client polls with "?". */
export type AutoReportMode = "firmware" | "polling" | "off";

export type Unsubscribe = () => void;

export interface FluidNCClient {
  readonly connectionState: ConnectionState;
  readonly lastStatus: MachineStatus | null;
  readonly isStreaming: boolean;

  /** host: "192.168.1.50", "fluidnc.local", "host:81", or a full "ws://..." URL. */
  connect(host: string): Promise<void>;
  /** Closes the socket and stops auto-reconnect. Pending commands are rejected. */
  disconnect(): Promise<void>;

  /** Sends one line and resolves on "ok", rejects on "error:N". Commands are serialised: one in flight at a time. */
  sendCommand(command: string, options?: CommandOptions): Promise<CommandResult>;
  /** Streams a program with send-response flow control (next line only after the previous ok). */
  streamGCode(gcode: string | string[], options?: StreamOptions): Promise<StreamResult>;
  /** Sends a $J= jog command. */
  jog(params: JogParams): Promise<CommandResult>;
  /** Asks FluidNC to push status reports every intervalMs (0 turns it off). Re-applied after a reconnect. */
  enableAutoReport(intervalMs: number): Promise<AutoReportMode>;

  // Realtime commands: single bytes, bypass the line queue, no ok is returned.
  requestStatus(): void;
  feedHold(): void;
  cycleStart(): void;
  jogCancel(): void;
  /** Ctrl-X. Rejects every pending command with RESET. */
  softReset(): void;

  onStatus(listener: (status: MachineStatus) => void): Unsubscribe;
  /** Every non-empty line received, status reports included. */
  onLine(listener: (line: string) => void): Unsubscribe;
  onConnectionChange(listener: (state: ConnectionState) => void): Unsubscribe;
  /** Asynchronous problems not tied to a call: drops, alarms, reconnect failures. */
  onError(listener: (error: Error) => void): Unsubscribe;
}

/** The subset of the browser WebSocket API the client uses, so tests can inject an implementation. */
export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((ev: any) => void) | null;
  onclose: ((ev: any) => void) | null;
  onerror: ((ev: any) => void) | null;
  onmessage: ((ev: any) => void) | null;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketConstructor = new (url: string, protocols?: string | string[]) => WebSocketLike;
