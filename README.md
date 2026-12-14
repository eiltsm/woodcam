# woodcam: FluidNC client (stage 1)

A TypeScript WebSocket client for FluidNC (tested here against a mock; target is a V1 Engineering
Jackpot board), plus a small test page. CAD and CAM work does not start until the client passes
the live-machine checklist below.

```
src/fluidnc/
  types.ts                   FluidNCClient interface + status/command types
  FluidNCWebSocketClient.ts  the client
  statusParser.ts            <Idle|MPos:...|FS:...> parser
  errors.ts                  FluidNCError (typed codes) + Grbl error/alarm texts
src/app/                     React test page
test/                        Vitest suites + mock FluidNC websocket server
scripts/mock-server.ts       mock board for trying the page without a machine
```

## Commands

```bash
npm install
npm test              # unit tests (mock websocket server)
npm run typecheck
npm run mock          # optional: fake board on ws://localhost:8181
npm run dev           # test page at http://localhost:5173 (and your LAN IP)
```

Use plain **http://**. Browsers block `ws://` connections from `https://` pages.

## How the client behaves

- Connects to `ws://<host>:81/` with the `arduino` subprotocol (what the FluidNC WebUI uses).
  The host field takes `fluidnc.local`, an IP, `ip:port`, or a full `ws://...` URL.
- Flow control is send/response: one line is in flight, and the next goes out only after `ok` or `error:N`.
  This holds for every line command, not only streams.
- A timed-out command keeps its slot until its late `ok` arrives, so that `ok` is never
  credited to the next command.
- Realtime bytes (`?` `!` `~` Ctrl-X, and jog cancel 0x85) skip the queue. 0x85 is sent in a binary frame
  so it is not UTF-8 encoded.
- `ALARM:N`, a soft reset, or a boot banner fails every pending command.
- A dropped socket fails every pending command with `CONNECTION_LOST`, then reconnects with
  exponential backoff (0.5 s up to 10 s) and re-applies auto-report. **An interrupted stream is never
  resumed.** You have to decide by hand what to do with the part.
- Watchdog: after 4 s with no incoming data the client sends `?`. If that also goes unanswered for
  4 s, it treats the link as dead and reconnects. This catches WiFi drops that never produce a close event.
- `enableAutoReport(ms)` sends `$Report/Interval=ms`. If the firmware rejects it, the client falls back
  to polling with `?`.

## Live machine checklist (Jackpot + FluidNC)

Before you start: **router/spindle off and unplugged, no bit in the collet**, nothing loose on the
bed, and the E-stop or power switch within reach. Your hand stays near it for every motion step.

### A. Connection
1. [ ] FluidNC WebUI opens at `http://<board-ip>/`. Note the firmware version shown there (or from `$I`).
2. [ ] `npm run dev`, open `http://localhost:5173`, enter the board host, click Connect. The badge shows
       **connected** and the log shows `status auto-report: firmware`.
       - If it fails, open the FluidNC WebUI, look in DevTools → Network → WS for the websocket URL it
         uses, and paste that full `ws://...` URL into the host box. Report back which URL worked.
3. [ ] The status panel shows the real state (`Idle` or `Alarm`), and "updated … ms ago" stays under ~300 ms.
4. [ ] Send `$I` → the log shows `[VER:...FluidNC...]` lines, then `ok  $I`.
5. [ ] Send `$$` or `$CD` → the config prints and ends in ok (tests long multi-line responses).
6. [ ] Send `G5 X1` → a readable `[GRBL_ERROR] error:20 ...` appears and the next `$I` still works.

### B. Alarm / unlock
7. [ ] If the state is `Alarm`, click Unlock ($X). The state goes to `Idle`.
       (If homing is configured, use Home ($H) instead, with your hand on the E-stop.)

### C. Jogging (start at step 1 mm, XY feed 1500, Z feed 300)
8. [ ] X+ once: the gantry moves **+1 mm in X**, in the direction you expect. WPos X increases by 1.000.
9. [ ] X−, Y+, Y−, Z+, Z− each move 1 mm in the right direction, and the displayed position matches.
       **If any axis moves the wrong way, stop and fix the FluidNC config before going further.**
10. [ ] Both Y motors (or the dual-motor axis) move together without racking.
11. [ ] Step 10 mm: click X+ and press **STOP** mid-move. Motion stops and the state ends `Idle`
        (jog cancel). If it ends in `Hold`, click Resume (~), and report that 0x85 jog cancel did not work.
12. [ ] Step 50 mm, X+ several times fast: moves queue and run smoothly, and every one gets `ok`.
13. [ ] With soft limits on: jog far past travel → `error:15` and **no motion**.

### D. Realtime / reset
14. [ ] Send `G1 X20 F300` (slow). Press STOP mid-move → `Hold`. Click Resume (~) → the move finishes.
15. [ ] Send `G1 X0 F300`. Press Reset (Ctrl-X) mid-move → motion stops and the log shows the
        `Grbl ... [FluidNC ...]` banner. The state may become `Alarm` (position lost); unlock or re-home.

### E. Connection loss
16. [ ] While Idle, power-cycle the board (or turn off WiFi briefly). The badge goes to **reconnecting**,
        then back to **connected** once the board is up, and the status starts updating again without a click.
17. [ ] Walk the laptop out of WiFi range (or block the board's IP). Within ~8 s the badge leaves
        "connected" (watchdog).
18. [ ] Click Disconnect: the badge shows disconnected and it does **not** reconnect.
19. [ ] With the FluidNC WebUI open in another tab, the test page keeps working (multiple websocket clients).

### Report back
- Firmware version (`$I`), the websocket URL that worked, and the result of each numbered item.
- Any log lines you didn't expect (tick "show status lines" if a status looks wrong).

Streaming is covered by unit tests only so far; the page has no file upload yet. A first air-cut
stream (bit out, Z well above the bed) is the next step once A–E pass.
