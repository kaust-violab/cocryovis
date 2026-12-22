// Task A4: loads Gaussian scenes and prints their grid (cells, list lengths, memory, exact test). Renders nothing.
//   node jobs/gridinfo.mjs <scene> [<scene> ...] [lists=off,on | cell=2,1.5] [maxcells=N]
// Without lists= / cell=: one load with the defaults, or with GV_CELL_SIZE, GV_MAX_CELLS, GV_EXACT_LISTS.
import { openSession } from "../lib/session.mjs";
import { parseArgs, gridSettings } from "../lib/sweep.mjs";

const { named, plain } = parseArgs(process.argv.slice(2));
const SCENES = process.env.GV_SCENES ?? "scenes";
const scenes = plain.length ? plain : ["ts16_s2"];
const s = await openSession({ mounts: { "/data/scenes": SCENES } });
for (const scene of scenes) {
  for (const setting of gridSettings(named)) {
    const info = await s.call("loadGaussians", `/data/scenes/${scene}.json`, setting.options);
    console.log(`${info.gridText}\n  load ${Math.round(info.ms)} ms, ${info.count} Gaussians`);
  }
}
await s.close();