// Stand-in FluidNC on ws://localhost:8181 for trying the test page without a machine.
// Jogs move the fake position; everything else is acknowledged with ok.
import { MockFluidNC } from "../test/mockFluidNC.ts";

const port = Number(process.env.PORT ?? 8181);
const mock = new MockFluidNC({
  respond: (line) => {
    const m = /^\$J=G91 G21 (.*) F[\d.]+$/.exec(line);
    if (!m) return undefined;
    for (const w of m[1]!.split(" ")) {
      const i = "XYZ".indexOf(w[0]!);
      if (i >= 0) mock.mpos[i] = Math.round((mock.mpos[i]! + Number(w.slice(1))) * 1000) / 1000;
    }
    return ["ok"];
  },
});
await mock.start(port);
console.log(`Mock FluidNC listening on ws://localhost:${port}  (enter "localhost:${port}" as the host)`);
