// Task A4: loads Gaussian scenes and prints their grid (cells, list lengths, memory, exact test). Renders nothing.
//   node jobs/gridinfo.mjs <scene> [<scene> ...]      cell size and cap: GV_CELL_SIZE, GV_MAX_CELLS
import { openSession } from "../lib/session.mjs";

const SCENES = process.env.GV_SCENES ?? "scenes";
const scenes = process.argv.length > 2 ? process.argv.slice(2) : ["ts16_s2"];
const s = await openSession({ mounts: { "/data/scenes": SCENES } });
for (const scene of scenes) {
  const info = await s.call("loadGaussians", `/data/scenes/${scene}.json`);
  console.log(`${info.gridText}\n  load ${Math.round(info.ms)} ms, ${info.count} Gaussians`);
}
await s.close();