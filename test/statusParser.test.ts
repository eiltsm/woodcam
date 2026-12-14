import { describe, expect, it } from "vitest";
import { parseStatusReport } from "../src/fluidnc/statusParser";
import { buildJogCommand, buildWebSocketUrl, prepareGCode } from "../src/fluidnc/FluidNCWebSocketClient";

describe("parseStatusReport", () => {
  it("parses the minimal Idle report", () => {
    const s = parseStatusReport("<Idle|MPos:0.000,0.000,0.000|FS:0,0>")!;
    expect(s.state).toBe("Idle");
    expect(s.mpos).toEqual({ x: 0, y: 0, z: 0, axes: [0, 0, 0] });
    expect(s.feed).toBe(0);
    expect(s.spindle).toBe(0);
    expect(s.wpos).toBeUndefined(); // no WCO known yet
  });

  it("derives WPos from MPos and WCO in the same report", () => {
    const s = parseStatusReport("<Run|MPos:100.000,50.500,-3.000|FS:1200,18000|WCO:10.000,0.500,-13.000>")!;
    expect(s.state).toBe("Run");
    expect(s.wco).toMatchObject({ x: 10, y: 0.5, z: -13 });
    expect(s.wpos).toMatchObject({ x: 90, y: 50, z: 10 });
    expect(s.feed).toBe(1200);
    expect(s.spindle).toBe(18000);
  });

  it("uses a cached WCO when the report has none", () => {
    const wco = parseStatusReport("<Idle|MPos:0,0,0|WCO:1.1,2.2,3.3>")!.wco!;
    const s = parseStatusReport("<Jog|MPos:5.000,5.000,5.000|FS:600,0>", wco)!;
    expect(s.wpos).toMatchObject({ x: 3.9, y: 2.8, z: 1.7 });
  });

  it("derives MPos from WPos", () => {
    const s = parseStatusReport("<Idle|WPos:1.000,2.000,3.000|WCO:1.000,1.000,1.000>")!;
    expect(s.mpos).toMatchObject({ x: 2, y: 3, z: 4 });
  });

  it("parses substates, buffers, line numbers, pins, overrides and accessories", () => {
    const s = parseStatusReport("<Hold:1|MPos:1,2,3|Bf:15,128|Ln:42|FS:0,0|Pn:XZP|Ov:100,50,120|A:SF>")!;
    expect(s.state).toBe("Hold");
    expect(s.subState).toBe(1);
    expect(s.buffer).toEqual({ planner: 15, rx: 128 });
    expect(s.lineNumber).toBe(42);
    expect(s.pins).toBe("XZP");
    expect(s.overrides).toEqual({ feed: 100, rapid: 50, spindle: 120 });
    expect(s.accessories).toBe("SF");
  });

  it("handles extra axes and unknown fields", () => {
    const s = parseStatusReport("<Idle|MPos:1,2,3,4|FS:0,0|SD:12.5,file.nc>")!;
    expect(s.mpos?.axes).toEqual([1, 2, 3, 4]);
    expect(s.extra.SD).toBe("12.5,file.nc");
  });

  it("maps unknown states to Unknown and keeps the raw text", () => {
    const s = parseStatusReport("<Bogus|MPos:0,0,0>")!;
    expect(s.state).toBe("Unknown");
    expect(s.extra.state).toBe("Bogus");
    expect(s.raw).toBe("<Bogus|MPos:0,0,0>");
  });

  it("returns null for non-status lines", () => {
    expect(parseStatusReport("ok")).toBeNull();
    expect(parseStatusReport("[MSG:INFO: hello]")).toBeNull();
    expect(parseStatusReport("<>")).toBeNull();
  });

  it("ignores malformed positions instead of producing NaN", () => {
    const s = parseStatusReport("<Idle|MPos:1,abc,3|FS:0,0>")!;
    expect(s.mpos).toBeUndefined();
  });
});

describe("buildWebSocketUrl", () => {
  it.each([
    ["192.168.1.50", "ws://192.168.1.50:81/"],
    ["fluidnc.local", "ws://fluidnc.local:81/"],
    [" fluidnc.local ", "ws://fluidnc.local:81/"],
    ["192.168.1.50:8081", "ws://192.168.1.50:8081/"],
    ["http://192.168.1.50/", "ws://192.168.1.50:81/"],
    ["ws://192.168.1.50/ws", "ws://192.168.1.50/ws"],
  ])("%s -> %s", (host, url) => {
    expect(buildWebSocketUrl(host, 81)).toBe(url);
  });

  it("rejects empty hosts", () => {
    expect(() => buildWebSocketUrl("  ", 81)).toThrow(/empty/);
  });
});

describe("buildJogCommand", () => {
  it("builds a relative mm jog by default", () => {
    expect(buildJogCommand({ x: 10, feed: 1000 })).toBe("$J=G91 G21 X10.000 F1000");
  });
  it("supports several axes, absolute mode and inches", () => {
    expect(buildJogCommand({ x: -1.23456, z: 0.5, feed: 20.5, mode: "absolute", units: "in" })).toBe(
      "$J=G90 G20 X-1.235 Z0.500 F20.5",
    );
  });
  it("rejects missing axes and bad feeds", () => {
    expect(() => buildJogCommand({ feed: 100 })).toThrow(/at least one axis/);
    expect(() => buildJogCommand({ x: 1, feed: 0 })).toThrow(/feed/);
    expect(() => buildJogCommand({ x: Number.NaN, feed: 100 })).toThrow(/finite/);
  });
});

describe("prepareGCode", () => {
  it("strips comments, blank lines and % and keeps source line numbers", () => {
    const out = prepareGCode("%\n(header)\nG21 ; mm\n\nG0 X1 (move)\n%");
    expect(out).toEqual([
      { text: "G21", sourceLine: 3 },
      { text: "G0 X1", sourceLine: 5 },
    ]);
  });
  it("refuses lines with realtime characters", () => {
    expect(() => prepareGCode("G0 X1\nG1 X2 F100 ~")).toThrow(/Line 2/);
  });
  it("allows realtime characters inside comments", () => {
    expect(prepareGCode("G0 X1 (really? yes!)")).toEqual([{ text: "G0 X1", sourceLine: 1 }]);
  });
});
