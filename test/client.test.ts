import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { FluidNCWebSocketClient, type FluidNCClientOptions } from "../src/fluidnc/FluidNCWebSocketClient";
import { FluidNCError } from "../src/fluidnc/errors";
import type { ConnectionState, MachineStatus } from "../src/fluidnc/types";
import { MockFluidNC, sleep, waitFor } from "./mockFluidNC";

let server: MockFluidNC;
let client: FluidNCWebSocketClient;

async function setup(mockOpts = {}, clientOpts: Partial<FluidNCClientOptions> = {}) {
  server = new MockFluidNC(mockOpts);
  const port = await server.start();
  client = new FluidNCWebSocketClient({
    port,
    connectTimeoutMs: 1000,
    commandTimeoutMs: 1000,
    staleTimeoutMs: 0,
    reconnect: { initialDelayMs: 20, maxDelayMs: 100 },
    ...clientOpts,
  });
  await client.connect("127.0.0.1");
  return { server, client };
}

afterEach(async () => {
  await client?.disconnect();
  await server?.stop();
});

async function rejection(p: Promise<unknown>): Promise<FluidNCError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(FluidNCError);
    return e as FluidNCError;
  }
  throw new Error("expected promise to reject");
}

describe("connection", () => {
  it("connects with the arduino subprotocol and reports state changes", async () => {
    server = new MockFluidNC();
    const port = await server.start();
    client = new FluidNCWebSocketClient({ port, staleTimeoutMs: 0 });
    const states: ConnectionState[] = [];
    client.onConnectionChange((s) => states.push(s));
    await client.connect("127.0.0.1");
    expect(client.connectionState).toBe("connected");
    expect(states).toEqual(["connecting", "connected"]);
    expect(server.protocolsSeen).toEqual(["arduino"]);
    // An initial status query is sent on connect.
    await waitFor(() => client.lastStatus !== null, 1000, "initial status");
    expect(client.lastStatus!.state).toBe("Idle");
  });

  it("rejects with CONNECT_FAILED when nothing listens on the port", async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));

    client = new FluidNCWebSocketClient({ port, connectTimeoutMs: 2000 });
    const e = await rejection(client.connect("127.0.0.1"));
    expect(e.code).toBe("CONNECT_FAILED");
    expect(client.connectionState).toBe("disconnected");
  });

  it("rejects with CONNECT_TIMEOUT when the host never completes the handshake", async () => {
    const sockets: import("node:net").Socket[] = [];
    const blackhole: Server = createServer((s) => sockets.push(s)); // accepts TCP, never answers
    await new Promise<void>((r) => blackhole.listen(0, "127.0.0.1", r));
    const port = (blackhole.address() as AddressInfo).port;
    try {
      client = new FluidNCWebSocketClient({ port, connectTimeoutMs: 150 });
      const e = await rejection(client.connect("127.0.0.1"));
      expect(e.code).toBe("CONNECT_TIMEOUT");
      expect(client.connectionState).toBe("disconnected");
    } finally {
      sockets.forEach((s) => s.destroy());
      await new Promise<void>((r) => blackhole.close(() => r()));
    }
  });

  it("rejects INVALID_STATE when connect is called twice", async () => {
    await setup();
    const e = await rejection(client.connect("127.0.0.1"));
    expect(e.code).toBe("INVALID_STATE");
  });

  it("rejects commands with NOT_CONNECTED before connect", async () => {
    client = new FluidNCWebSocketClient();
    const e = await rejection(client.sendCommand("G0 X1"));
    expect(e.code).toBe("NOT_CONNECTED");
    expect(() => client.feedHold()).toThrow(FluidNCError);
  });
});

describe("sendCommand", () => {
  it("resolves on ok with the lines printed before it", async () => {
    await setup();
    const r = await client.sendCommand("$I");
    expect(r.command).toBe("$I");
    expect(r.response).toEqual(["[VER:3.7 FluidNC v3.7.0:]", "[OPT:PH]"]);
    expect(server.received).toEqual(["$I"]);
  });

  it("rejects error:N with GRBL_ERROR, the code and a readable message", async () => {
    await setup({ respond: (l: string) => (l === "G5 X1" ? ["error:20"] : undefined) });
    const e = await rejection(client.sendCommand("G5 X1"));
    expect(e.code).toBe("GRBL_ERROR");
    expect(e.grblCode).toBe(20);
    expect(e.message).toMatch(/Unsupported or invalid G-code/);
    expect(e.command).toBe("G5 X1");
    // The connection is still usable afterwards.
    await expect(client.sendCommand("G0 X1")).resolves.toMatchObject({ command: "G0 X1" });
  });

  it("refuses multi-line commands and realtime characters", async () => {
    await setup();
    expect((await rejection(client.sendCommand("G0 X1\nG0 X2"))).code).toBe("INVALID_ARGUMENT");
    expect((await rejection(client.sendCommand("?"))).code).toBe("INVALID_ARGUMENT");
    expect((await rejection(client.sendCommand(""))).code).toBe("INVALID_ARGUMENT");
    expect(server.received).toEqual([]);
  });

  it("keeps one command in flight when called concurrently", async () => {
    await setup({ autoAck: false });
    const a = client.sendCommand("G0 X1");
    const b = client.sendCommand("G0 X2");
    const c = client.sendCommand("G0 X3");
    await waitFor(() => server.received.length === 1);
    await sleep(30);
    expect(server.received).toEqual(["G0 X1"]);
    server.ack();
    await a;
    await waitFor(() => server.received.length === 2);
    expect(server.received).toEqual(["G0 X1", "G0 X2"]);
    server.ack();
    await b;
    await waitFor(() => server.received.length === 3);
    server.ack();
    await c;
  });

  it("times out, and a late ok is not credited to the next command", async () => {
    await setup({ autoAck: false }, { commandTimeoutMs: 100 });
    const e = await rejection(client.sendCommand("G4 P10"));
    expect(e.code).toBe("TIMEOUT");

    let bDone = false;
    const b = client.sendCommand("G0 X1").then((r) => {
      bDone = true;
      return r;
    });
    await sleep(30);
    expect(server.received).toEqual(["G4 P10"]); // B waits behind the timed-out slot
    server.ack(); // late ok for G4
    await waitFor(() => server.received.length === 2);
    expect(bDone).toBe(false);
    server.ack(); // ok for B
    await expect(b).resolves.toMatchObject({ command: "G0 X1" });
  });
});

describe("receiving", () => {
  it("reassembles lines split across binary frames and ignores CURRENT_ID/ACTIVE_ID frames", async () => {
    await setup({ chunkSize: 3 });
    const lines: string[] = [];
    client.onLine((l) => lines.push(l));
    const r = await client.sendCommand("$I");
    expect(r.response).toEqual(["[VER:3.7 FluidNC v3.7.0:]", "[OPT:PH]"]);
    expect(lines).not.toContain("CURRENT_ID:0");
    expect(lines.some((l) => l.startsWith("CURRENT_ID"))).toBe(false);
  });

  it("decodes multi-byte UTF-8 split across frames", async () => {
    await setup({ chunkSize: 1 });
    const lines: string[] = [];
    client.onLine((l) => lines.push(l));
    server.send("[MSG:INFO: 20°C]");
    await waitFor(() => lines.includes("[MSG:INFO: 20°C]"), 1000, "utf8 line");
  });

  it("emits parsed status reports and supports unsubscribe", async () => {
    await setup();
    const seen: MachineStatus[] = [];
    const off = client.onStatus((s) => seen.push(s));
    server.mpos = [12.5, 3, -1];
    server.wco = [2.5, 1, -11];
    client.requestStatus();
    await waitFor(() => seen.length >= 1);
    expect(seen.at(-1)).toMatchObject({ state: "Idle", mpos: { x: 12.5, y: 3, z: -1 }, wpos: { x: 10, y: 2, z: 10 } });
    off();
    const n = seen.length;
    client.requestStatus();
    await sleep(50);
    expect(seen.length).toBe(n);
    expect(client.lastStatus?.mpos?.x).toBe(12.5);
  });

  it("does not let a throwing listener break the client", async () => {
    await setup();
    client.onLine(() => {
      throw new Error("bad listener");
    });
    const orig = console.error;
    console.error = () => {};
    try {
      await expect(client.sendCommand("G0 X1")).resolves.toBeDefined();
    } finally {
      console.error = orig;
    }
  });
});

describe("streamGCode", () => {
  it("sends the next line only after the previous ok, skipping comments and blanks", async () => {
    await setup({ autoAck: false });
    const progress: number[] = [];
    const program = "(woodcam test)\nG21\nG90\n\nG0 X1 ; rapid\nG1 X2 F500\n%";
    const done = client.streamGCode(program, { onProgress: (p) => progress.push(p.acked) });

    for (let i = 1; i <= 4; i++) {
      await waitFor(() => server.received.length === i, 1000, `line ${i}`);
      await sleep(15);
      // Flow control: never more lines on the wire than acks + 1.
      expect(server.received.length).toBe(i);
      expect(client.isStreaming).toBe(true);
      server.ack();
    }
    const r = await done;
    expect(server.received).toEqual(["G21", "G90", "G0 X1", "G1 X2 F500"]);
    expect(progress).toEqual([1, 2, 3, 4]);
    expect(r.linesSent).toBe(4);
    expect(r.errors).toEqual([]);
    expect(client.isStreaming).toBe(false);
  });

  it("stops at the first error and reports the source line", async () => {
    await setup({ respond: (l: string) => (l === "G5 X1" ? ["error:20"] : undefined) });
    const e = await rejection(client.streamGCode("G21\n\nG5 X1\nG0 X9"));
    expect(e.code).toBe("GRBL_ERROR");
    expect(e.sourceLine).toBe(3);
    expect(server.received).toEqual(["G21", "G5 X1"]);
    expect(client.isStreaming).toBe(false);
  });

  it("collects errors and continues when stopOnError is false", async () => {
    await setup({ respond: (l: string) => (l === "G5 X1" ? ["error:20"] : undefined) });
    const r = await client.streamGCode(["G21", "G5 X1", "G0 X9"], { stopOnError: false });
    expect(server.received).toEqual(["G21", "G5 X1", "G0 X9"]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ sourceLine: 2, grblCode: 20 });
  });

  it("validates the whole program before sending anything", async () => {
    await setup();
    const e = await rejection(client.streamGCode("G21\nG0 X1\nM3 S1000 ~"));
    expect(e.code).toBe("INVALID_ARGUMENT");
    expect(e.sourceLine).toBe(3);
    expect(server.received).toEqual([]);
  });

  it("refuses sendCommand, jog and a second stream while streaming", async () => {
    await setup({ autoAck: false });
    const s = client.streamGCode("G21\nG90");
    await waitFor(() => server.received.length === 1);
    expect((await rejection(client.sendCommand("G0 X1"))).code).toBe("BUSY");
    expect((await rejection(client.jog({ x: 1, feed: 100 }))).code).toBe("BUSY");
    expect((await rejection(client.streamGCode("G0 X1"))).code).toBe("BUSY");
    // Realtime commands still go through.
    client.feedHold();
    await waitFor(() => server.realtime.includes(0x21));
    server.ack(2);
    await waitFor(() => server.held.length === 1);
    server.ack();
    await s;
  });

  it("aborts through an AbortSignal, even while waiting for an ok", async () => {
    await setup({ autoAck: false });
    const ac = new AbortController();
    const s = client.streamGCode("G21\nG90\nG0 X1", { signal: ac.signal });
    await waitFor(() => server.received.length === 1);
    ac.abort();
    const e = await rejection(s);
    expect(e.code).toBe("ABORTED");
    expect(client.isStreaming).toBe(false);
    server.ack(); // ok for G21 arrives late and is consumed quietly
    await sleep(30);
    expect(server.received).toEqual(["G21"]);
    // Client still in sync: the next command gets its own ok.
    const next = client.sendCommand("G0 X5");
    await waitFor(() => server.held.length === 1);
    server.ack();
    await expect(next).resolves.toMatchObject({ command: "G0 X5" });
  });

  it("fails the stream with ALARM and reports it on onError", async () => {
    await setup({ respond: (l: string) => (l === "G0 X9999" ? ["ALARM:2"] : undefined) });
    const errors: Error[] = [];
    client.onError((e) => errors.push(e));
    const e = await rejection(client.streamGCode("G21\nG0 X9999\nG0 X1"));
    expect(e.code).toBe("ALARM");
    expect(e.grblCode).toBe(2);
    expect(e.message).toMatch(/Soft limit/);
    expect(server.received).toEqual(["G21", "G0 X9999"]);
    expect(errors.map((x) => (x as FluidNCError).code)).toContain("ALARM");
  });
});

describe("jog and realtime", () => {
  it("sends $J= jog commands", async () => {
    await setup();
    await client.jog({ x: 10, feed: 1000 });
    await client.jog({ z: -0.1, feed: 300 });
    expect(server.received).toEqual(["$J=G91 G21 X10.000 F1000", "$J=G91 G21 Z-0.100 F300"]);
  });

  it("rejects invalid jog parameters without sending", async () => {
    await setup();
    expect((await rejection(client.jog({ feed: 100 }))).code).toBe("INVALID_ARGUMENT");
    expect((await rejection(client.jog({ x: 1, feed: -5 }))).code).toBe("INVALID_ARGUMENT");
    expect(server.received).toEqual([]);
  });

  it("sends jog cancel 0x85 as one raw byte in a binary frame", async () => {
    await setup();
    client.jogCancel();
    await waitFor(() => server.realtime.includes(0x85));
    const frame = server.frames.find((f) => f.bytes.includes(0x85))!;
    expect(frame).toEqual({ binary: true, bytes: [0x85] });
  });

  it("sends ? ! ~ as single bytes with no newline", async () => {
    await setup();
    client.feedHold();
    client.cycleStart();
    await waitFor(() => server.realtime.includes(0x7e));
    expect(server.frames.some((f) => f.bytes.length === 1 && f.bytes[0] === 0x21)).toBe(true);
    expect(server.received).toEqual([]);
  });

  it("softReset rejects pending commands with RESET", async () => {
    await setup({ autoAck: false });
    const a = client.sendCommand("G0 X1");
    const b = client.sendCommand("G0 X2");
    await waitFor(() => server.received.length === 1);
    client.softReset();
    expect((await rejection(a)).code).toBe("RESET");
    expect((await rejection(b)).code).toBe("RESET");
    await waitFor(() => server.realtime.includes(0x18));
  });
});

describe("auto report", () => {
  it("enables $Report/Interval and receives periodic status", async () => {
    await setup();
    let count = 0;
    client.onStatus(() => count++);
    const mode = await client.enableAutoReport(30);
    expect(mode).toBe("firmware");
    expect(server.received).toContain("$Report/Interval=30");
    const before = count;
    await sleep(200);
    expect(count - before).toBeGreaterThanOrEqual(3);
  });

  it("falls back to polling with ? when the firmware rejects $Report/Interval", async () => {
    await setup({ noAutoReport: true });
    const mode = await client.enableAutoReport(30);
    expect(mode).toBe("polling");
    const before = server.realtime.filter((b) => b === 0x3f).length;
    await sleep(200);
    expect(server.realtime.filter((b) => b === 0x3f).length - before).toBeGreaterThanOrEqual(3);
  });

  it("rejects negative intervals", async () => {
    await setup();
    await expect(client.enableAutoReport(-1)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});

describe("auto-reconnect", () => {
  it("reconnects after a drop, fails the in-flight command, and re-applies auto report", async () => {
    await setup({ autoAck: false });
    const states: ConnectionState[] = [];
    const errors: FluidNCError[] = [];
    client.onConnectionChange((s) => states.push(s));
    client.onError((e) => errors.push(e as FluidNCError));

    const reportCmd = client.enableAutoReport(50); // $Report is answered even with autoAck off
    await reportCmd;
    const pending = client.sendCommand("G0 X1");
    await waitFor(() => server.received.includes("G0 X1"));

    server.dropClients();
    expect((await rejection(pending)).code).toBe("CONNECTION_LOST");
    await waitFor(() => client.connectionState === "connected" && server.connections === 2, 2000, "reconnect");
    expect(states).toEqual(["reconnecting", "connected"]);
    expect(errors[0]?.code).toBe("CONNECTION_LOST");
    await waitFor(() => server.received.filter((l) => l === "$Report/Interval=50").length === 2, 1000, "re-applied");
  });

  it("does not resume a stream after reconnecting", async () => {
    await setup({ autoAck: false });
    const s = client.streamGCode("G21\nG90\nG0 X1");
    await waitFor(() => server.received.length === 1);
    server.dropClients();
    const e = await rejection(s);
    expect(e.code).toBe("CONNECTION_LOST");
    expect(e.sourceLine).toBe(1);
    await waitFor(() => client.connectionState === "connected", 2000, "reconnect");
    await sleep(50);
    expect(server.received).toEqual(["G21"]);
  });

  it("keeps retrying while the board is down and connects when it is back", async () => {
    await setup();
    const port = server.port;
    await server.stop();
    await waitFor(() => client.connectionState === "reconnecting", 1000, "reconnecting");
    await sleep(150); // several failed attempts
    expect(client.connectionState).toBe("reconnecting");
    server = new MockFluidNC();
    await server.start(port);
    await waitFor(() => client.connectionState === "connected", 2000, "reconnected");
    await expect(client.sendCommand("$I")).resolves.toBeDefined();
  });

  it("gives up after maxAttempts with RECONNECT_FAILED", async () => {
    await setup({}, { reconnect: { initialDelayMs: 10, maxDelayMs: 20, maxAttempts: 2 } });
    const errors: FluidNCError[] = [];
    client.onError((e) => errors.push(e as FluidNCError));
    await server.stop();
    await waitFor(() => errors.some((e) => e.code === "RECONNECT_FAILED"), 2000, "give up");
    expect(client.connectionState).toBe("disconnected");
  });

  it("does not reconnect after disconnect()", async () => {
    await setup();
    await client.disconnect();
    expect(client.connectionState).toBe("disconnected");
    await sleep(100);
    expect(server.connections).toBe(1);
    expect(client.connectionState).toBe("disconnected");
  });

  it("detects a silent link with the watchdog and reconnects", async () => {
    await setup({}, { staleTimeoutMs: 100 });
    server.frozen = true; // socket stays open but nothing comes back
    await waitFor(() => client.connectionState === "reconnecting", 1500, "stale detection");
    server.frozen = false;
    await waitFor(() => client.connectionState === "connected", 2000, "reconnected");
    expect(server.connections).toBeGreaterThanOrEqual(2);
  });

  it("the watchdog stays quiet while the board answers probes", async () => {
    await setup({}, { staleTimeoutMs: 60 });
    await sleep(400);
    expect(client.connectionState).toBe("connected");
    expect(server.connections).toBe(1);
    expect(server.realtime.filter((b) => b === 0x3f).length).toBeGreaterThanOrEqual(2);
  });
});
