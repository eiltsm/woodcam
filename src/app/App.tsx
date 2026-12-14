import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  FluidNCWebSocketClient,
  isFluidNCError,
  type AutoReportMode,
  type ConnectionState,
  type MachineStatus,
  type Position,
} from "../fluidnc";

const STEPS = [0.1, 1, 10, 50];
const HOST_KEY = "woodcam.host";
const LOG_MAX = 300;

interface LogEntry {
  id: number;
  kind: "rx" | "tx" | "err" | "info";
  text: string;
}

function fmt(p?: Position): string {
  if (!p) return "—";
  return p.axes.map((v) => v.toFixed(3).padStart(9)).join(" ");
}

function describe(e: unknown): string {
  if (isFluidNCError(e)) return `[${e.code}] ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

export function App() {
  const client = useMemo(() => new FluidNCWebSocketClient(), []);
  const [host, setHost] = useState(() => localStorage.getItem(HOST_KEY) ?? "fluidnc.local");
  const [conn, setConn] = useState<ConnectionState>("disconnected");
  const [status, setStatus] = useState<MachineStatus | null>(null);
  const [reportMode, setReportMode] = useState<AutoReportMode | null>(null);
  const [step, setStep] = useState(1);
  const [feedXY, setFeedXY] = useState(1500);
  const [feedZ, setFeedZ] = useState(300);
  const [cmd, setCmd] = useState("");
  const [showStatusLines, setShowStatusLines] = useState(false);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [now, setNow] = useState(Date.now());
  const logId = useRef(0);
  const showStatusRef = useRef(showStatusLines);
  showStatusRef.current = showStatusLines;

  const addLog = (kind: LogEntry["kind"], text: string) =>
    setLog((l) => [...l.slice(-(LOG_MAX - 1)), { id: logId.current++, kind, text }]);

  useEffect(() => {
    const offs = [
      client.onConnectionChange((s) => {
        setConn(s);
        addLog("info", `connection: ${s}`);
      }),
      client.onStatus(setStatus),
      client.onLine((l) => {
        if (l.startsWith("<") && !showStatusRef.current) return;
        addLog("rx", l);
      }),
      client.onError((e) => addLog("err", describe(e))),
    ];
    const tick = setInterval(() => setNow(Date.now()), 250);
    return () => {
      offs.forEach((off) => off());
      clearInterval(tick);
    };
  }, [client]);

  // After a reconnect the client re-applies auto report itself; we just need it once per session.
  const connect = async () => {
    localStorage.setItem(HOST_KEY, host);
    try {
      await client.connect(host);
      addLog("info", `connected to ${client.currentUrl}`);
      const mode = await client.enableAutoReport(200);
      setReportMode(mode);
      addLog("info", `status auto-report: ${mode}`);
    } catch (e) {
      addLog("err", describe(e));
    }
  };

  const disconnect = async () => {
    await client.disconnect();
    setReportMode(null);
  };

  const run = async (line: string) => {
    addLog("tx", line);
    try {
      const r = await client.sendCommand(line);
      addLog("info", `ok  ${line}${r.response.length ? ` (${r.response.length} lines)` : ""}`);
    } catch (e) {
      addLog("err", describe(e));
    }
  };

  const jog = async (axis: "x" | "y" | "z", dir: 1 | -1) => {
    const params = { [axis]: dir * step, feed: axis === "z" ? feedZ : feedXY };
    addLog("tx", `jog ${axis.toUpperCase()}${dir > 0 ? "+" : "-"}${step}`);
    try {
      await client.jog(params);
    } catch (e) {
      addLog("err", describe(e));
    }
  };

  const realtime = (name: string, fn: () => void) => {
    addLog("tx", name);
    try {
      fn();
    } catch (e) {
      addLog("err", describe(e));
    }
  };

  const stop = () =>
    realtime("STOP (jog cancel + feed hold)", () => {
      client.jogCancel();
      client.feedHold();
    });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const line = cmd.trim();
    if (!line) return;
    setCmd("");
    if (line === "?") realtime("?", () => client.requestStatus());
    else void run(line);
  };

  const connected = conn === "connected";
  const age = status ? now - status.receivedAt : null;
  const stateClass = status ? `state state-${status.state.toLowerCase()}` : "state";

  return (
    <main>
      <h1>FluidNC client test</h1>

      <section className="row">
        <input
          value={host}
          onChange={(e) => setHost(e.target.value)}
          placeholder="fluidnc.local or 192.168.1.50"
          disabled={conn !== "disconnected"}
          aria-label="Host"
        />
        {conn === "disconnected" ? (
          <button onClick={connect}>Connect</button>
        ) : (
          <button onClick={disconnect}>Disconnect</button>
        )}
        <span className={`conn conn-${conn}`}>{conn}</span>
        {reportMode && <span className="muted">reports: {reportMode}</span>}
      </section>

      <section className="status">
        <div>
          <span className={stateClass}>
            {status ? status.state + (status.subState !== undefined ? `:${status.subState}` : "") : "—"}
          </span>
          <span className="muted">
            {age === null ? "no status yet" : `updated ${age} ms ago`}
            {age !== null && age > 2000 && connected ? " (stale!)" : ""}
          </span>
        </div>
        <pre>
          {"        X         Y         Z\n"}
          {`WPos ${fmt(status?.wpos)}\n`}
          {`MPos ${fmt(status?.mpos)}\n`}
          {`Feed ${status?.feed ?? "—"}   Spindle ${status?.spindle ?? "—"}   Pins ${status?.pins || "—"}`}
        </pre>
      </section>

      <section className="controls">
        <button className="stop" onClick={stop} disabled={!connected}>
          STOP
        </button>
        <button onClick={() => realtime("resume ~", () => client.cycleStart())} disabled={!connected}>
          Resume (~)
        </button>
        <button onClick={() => run("$X")} disabled={!connected}>
          Unlock ($X)
        </button>
        <button
          onClick={() => window.confirm("Home all axes ($H)? Make sure the path is clear.") && run("$H")}
          disabled={!connected}
        >
          Home ($H)
        </button>
        <button onClick={() => realtime("soft reset", () => client.softReset())} disabled={!connected}>
          Reset (Ctrl-X)
        </button>
      </section>

      <section className="jog">
        <div className="pad">
          <span />
          <button onClick={() => jog("y", 1)} disabled={!connected}>Y+</button>
          <span />
          <button onClick={() => jog("z", 1)} disabled={!connected}>Z+</button>
          <button onClick={() => jog("x", -1)} disabled={!connected}>X−</button>
          <span />
          <button onClick={() => jog("x", 1)} disabled={!connected}>X+</button>
          <span />
          <span />
          <button onClick={() => jog("y", -1)} disabled={!connected}>Y−</button>
          <span />
          <button onClick={() => jog("z", -1)} disabled={!connected}>Z−</button>
        </div>
        <div className="jog-settings">
          <div className="row">
            Step (mm):
            {STEPS.map((s) => (
              <label key={s}>
                <input type="radio" checked={step === s} onChange={() => setStep(s)} />
                {s}
              </label>
            ))}
          </div>
          <label>
            XY feed (mm/min){" "}
            <input type="number" min={1} value={feedXY} onChange={(e) => setFeedXY(Number(e.target.value))} />
          </label>
          <label>
            Z feed (mm/min){" "}
            <input type="number" min={1} value={feedZ} onChange={(e) => setFeedZ(Number(e.target.value))} />
          </label>
        </div>
      </section>

      <section>
        <form className="row" onSubmit={submit}>
          <input
            value={cmd}
            onChange={(e) => setCmd(e.target.value)}
            placeholder="$I, $$, G0 X10 ..."
            disabled={!connected}
            aria-label="Command"
          />
          <button type="submit" disabled={!connected}>
            Send
          </button>
          <label className="muted">
            <input type="checkbox" checked={showStatusLines} onChange={(e) => setShowStatusLines(e.target.checked)} />
            show status lines
          </label>
          <button type="button" onClick={() => setLog([])}>
            Clear log
          </button>
        </form>
        <div className="log">
          {log
            .slice()
            .reverse()
            .map((l) => (
              <div key={l.id} className={`log-${l.kind}`}>
                {l.kind === "tx" ? "> " : l.kind === "rx" ? "< " : l.kind === "err" ? "! " : "  "}
                {l.text}
              </div>
            ))}
        </div>
      </section>
    </main>
  );
}
