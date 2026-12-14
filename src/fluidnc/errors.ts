export type FluidNCErrorCode =
  /** connect() called with a bad host / option value, or a bad argument to a method. */
  | "INVALID_ARGUMENT"
  /** Method needs an open connection and there isn't one. */
  | "NOT_CONNECTED"
  /** connect() called while already connected or connecting. */
  | "INVALID_STATE"
  /** WebSocket could not be opened (wrong host/port, board offline, protocol rejected). */
  | "CONNECT_FAILED"
  /** WebSocket did not open within connectTimeoutMs. */
  | "CONNECT_TIMEOUT"
  /** Socket dropped (or went silent) while a command was pending. */
  | "CONNECTION_LOST"
  /** Auto-reconnect gave up after maxAttempts. */
  | "RECONNECT_FAILED"
  /** No ok/error within the command timeout. */
  | "TIMEOUT"
  /** Controller answered error:N. */
  | "GRBL_ERROR"
  /** Controller raised ALARM:N. All pending commands are failed. */
  | "ALARM"
  /** Controller was reset (soft reset sent, or a boot banner was seen). */
  | "RESET"
  /** A stream is running; line commands are refused until it finishes. */
  | "BUSY"
  /** Stream cancelled through its AbortSignal. */
  | "ABORTED";

export interface FluidNCErrorDetails {
  grblCode?: number;
  /** The command line the error belongs to. */
  command?: string;
  /** 1-based line number in the original G-code passed to streamGCode. */
  sourceLine?: number;
  /** Lines the controller printed before the error. */
  response?: string[];
  cause?: unknown;
}

export class FluidNCError extends Error {
  readonly code: FluidNCErrorCode;
  readonly grblCode?: number;
  readonly command?: string;
  sourceLine?: number;
  readonly response?: string[];

  constructor(code: FluidNCErrorCode, message: string, details: FluidNCErrorDetails = {}) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "FluidNCError";
    this.code = code;
    this.grblCode = details.grblCode;
    this.command = details.command;
    this.sourceLine = details.sourceLine;
    this.response = details.response;
  }
}

export function isFluidNCError(e: unknown, code?: FluidNCErrorCode): e is FluidNCError {
  return e instanceof FluidNCError && (code === undefined || e.code === code);
}

/** Grbl 1.1 error codes, which FluidNC keeps; plus the FluidNC additions most likely to show up. */
const ERROR_MESSAGES: Record<number, string> = {
  1: "Expected command letter",
  2: "Bad number format",
  3: "Invalid $ statement",
  4: "Negative value",
  5: "Homing is not enabled",
  6: "Step pulse too short",
  7: "Settings read failed",
  8: "Command requires Idle state",
  9: "G-code locked out during alarm or jog state",
  10: "Soft limits require homing",
  11: "Line too long",
  12: "Step rate too high",
  13: "Safety door open",
  14: "Startup line too long",
  15: "Jog travel exceeds machine limits",
  16: "Invalid jog command",
  17: "Laser mode requires PWM output",
  18: "No homing cycles defined",
  19: "Single-axis homing not allowed",
  20: "Unsupported or invalid G-code command",
  21: "More than one G-code command from the same modal group",
  22: "Feed rate has not been set or is undefined",
  23: "G-code command requires an integer value",
  24: "Two G-code commands both require XYZ axis words",
  25: "Repeated G-code word",
  26: "No axis words found in a command that requires them",
  27: "Line number out of range",
  28: "Missing required value word",
  29: "G59.x work coordinate systems are not supported",
  30: "G53 only allowed with G0 and G1",
  31: "Axis words found where none are used",
  32: "G2/G3 arcs need at least one in-plane axis word",
  33: "Motion target is invalid",
  34: "Arc radius value is invalid",
  35: "G2/G3 arcs need at least one in-plane offset word",
  36: "Unused value words found",
  37: "G43.1 offset not assigned to tool length axis",
  38: "Tool number greater than max value",
  60: "SD card failed to mount",
  61: "SD card file open failed",
  62: "SD card directory not found",
  63: "SD card directory listing failed",
  64: "SD card file delete failed",
  70: "Bluetooth failed to start",
  71: "WiFi failed to start",
  80: "Number out of range for setting",
  81: "Invalid value for setting",
  90: "Failed to send message",
  100: "Failed to store setting",
  101: "Failed to get setting status",
  110: "Authentication failed",
  111: "End of line",
  112: "End of file",
  120: "Another interface is busy",
  130: "Jog cancelled",
  150: "Bad pin specification",
  152: "Configuration is invalid; check the boot messages ($SS)",
  160: "File upload failed",
  161: "File download failed",
  162: "Read-only setting",
};

const ALARM_MESSAGES: Record<number, string> = {
  1: "Hard limit triggered — position lost, re-home",
  2: "Soft limit: target beyond machine travel",
  3: "Reset while in motion — position lost, re-home",
  4: "Probe fail: probe not in expected initial state",
  5: "Probe fail: probe did not contact the workpiece",
  6: "Homing fail: reset during homing cycle",
  7: "Homing fail: safety door opened during homing",
  8: "Homing fail: pull-off failed to clear limit switch",
  9: "Homing fail: limit switch not found",
  10: "Spindle control failure",
  11: "Homing required ($H) before motion",
  14: "Unhomed axis",
  15: "Init / configuration failure",
};

export function grblErrorMessage(code: number): string {
  return ERROR_MESSAGES[code] ?? `Unknown error ${code}`;
}

export function grblAlarmMessage(code: number): string {
  return ALARM_MESSAGES[code] ?? `Unknown alarm ${code}`;
}
