import type { MachineState, MachineStatus, Position } from "./types";

const KNOWN_STATES: readonly MachineState[] = [
  "Idle",
  "Run",
  "Hold",
  "Jog",
  "Alarm",
  "Door",
  "Check",
  "Home",
  "Sleep",
];

export function isStatusReport(line: string): boolean {
  const t = line.trim();
  return t.startsWith("<") && t.endsWith(">");
}

export function parsePosition(value: string): Position | undefined {
  const axes = value.split(",").map((s) => Number(s.trim()));
  if (axes.length === 0 || axes.some((n) => !Number.isFinite(n)) || value.trim() === "") return undefined;
  return { x: axes[0] ?? 0, y: axes[1] ?? 0, z: axes[2] ?? 0, axes };
}

function combine(a: Position, b: Position, sign: 1 | -1): Position {
  const n = Math.max(a.axes.length, b.axes.length);
  const axes: number[] = [];
  for (let i = 0; i < n; i++) {
    // Round to 4 dp to hide float noise like 9.999999999.
    axes.push(Math.round(((a.axes[i] ?? 0) + sign * (b.axes[i] ?? 0)) * 1e4) / 1e4);
  }
  return { x: axes[0] ?? 0, y: axes[1] ?? 0, z: axes[2] ?? 0, axes };
}

function numbers(value: string): number[] {
  return value.split(",").map((s) => Number(s.trim()));
}

/**
 * Parses a Grbl/FluidNC status report such as
 *   <Idle|MPos:0.000,0.000,0.000|FS:0,0>
 *   <Run|WPos:1.000,2.000,0.000|Bf:15,128|FS:500,12000|WCO:0.000,0.000,-5.000>
 *
 * Grbl only includes WCO every 10-30 reports, so pass the last WCO you saw as
 * `lastWco` to get WPos (or MPos) filled in on the reports without it.
 * Returns null if the line is not a status report.
 */
export function parseStatusReport(line: string, lastWco?: Position | null): MachineStatus | null {
  const raw = line.trim();
  if (!isStatusReport(raw)) return null;
  const body = raw.slice(1, -1);
  if (body.length === 0) return null;

  const [stateField = "", ...fields] = body.split("|");
  const [stateName = "", sub] = stateField.split(":");
  const state: MachineState = (KNOWN_STATES as readonly string[]).includes(stateName)
    ? (stateName as MachineState)
    : "Unknown";

  const status: MachineStatus = { state, extra: {}, raw, receivedAt: Date.now() };
  if (sub !== undefined && sub !== "" && Number.isFinite(Number(sub))) status.subState = Number(sub);
  if (state === "Unknown") status.extra.state = stateField;

  for (const field of fields) {
    const i = field.indexOf(":");
    const key = i < 0 ? field : field.slice(0, i);
    const value = i < 0 ? "" : field.slice(i + 1);
    switch (key) {
      case "MPos":
        status.mpos = parsePosition(value);
        break;
      case "WPos":
        status.wpos = parsePosition(value);
        break;
      case "WCO":
        status.wco = parsePosition(value);
        break;
      case "FS": {
        const [f, s] = numbers(value);
        if (Number.isFinite(f)) status.feed = f;
        if (Number.isFinite(s)) status.spindle = s;
        break;
      }
      case "F": {
        const f = Number(value);
        if (Number.isFinite(f)) status.feed = f;
        break;
      }
      case "Bf": {
        const [planner, rx] = numbers(value);
        if (Number.isFinite(planner) && Number.isFinite(rx)) status.buffer = { planner: planner!, rx: rx! };
        break;
      }
      case "Ln": {
        const n = Number(value);
        if (Number.isFinite(n)) status.lineNumber = n;
        break;
      }
      case "Pn":
        status.pins = value;
        break;
      case "Ov": {
        const [feed, rapid, spindle] = numbers(value);
        if ([feed, rapid, spindle].every((n) => Number.isFinite(n))) {
          status.overrides = { feed: feed!, rapid: rapid!, spindle: spindle! };
        }
        break;
      }
      case "A":
        status.accessories = value;
        break;
      default:
        if (key) status.extra[key] = value;
    }
  }

  const wco = status.wco ?? lastWco ?? undefined;
  if (wco) {
    if (status.mpos && !status.wpos) status.wpos = combine(status.mpos, wco, -1);
    else if (status.wpos && !status.mpos) status.mpos = combine(status.wpos, wco, 1);
  }
  return status;
}
