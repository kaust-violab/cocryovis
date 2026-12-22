// Task A4, block 2: renders every variant and look with the bounding-box lists and with the exact lists,
// and compares the PNG files byte for byte. The exact lists only leave out Gaussians whose kernel is 0
// in the cell, so every line must say "identical".
//   node jobs/listcheck.mjs <scene> [ramps=r1,r2,r3] [size=384] [out=out/lists]
import fs from "node:fs";
import path from "node:path";
import { openSession } from "../lib/session.mjs";
import { parseArgs, loadPreset, baseConfig, VARIANTS, sameFile } from "../lib/sweep.mjs";

const { named, plain } = parseArgs(process.argv.slice(2));
const scene = plain[0] ?? "ts16_s2";
const SCENES = process.env.GV_SCENES ?? "scenes";
const preset = loadPreset(SCENES, scene);
const rampSets = named.ramps ?? [preset.defaultRamps];
const size = Number(named.size?.[0] ?? 384);
const out = named.out?.[0] ?? "out/lists";
fs.mkdirSync(out, { recursive: true });

const s = await openSession({ mounts: { "/data/scenes": SCENES } });
const file = (lists, rampSet, look, name) => path.join(out, `${scene}_${rampSet}_${look}_${name}_lists-${lists}.png`);
for (const lists of ["off", "on"]) {
  const info = await s.call("loadGaussians", `/data/scenes/${scene}.json`, { exactLists: lists === "on" });
  console.log(`lists ${lists}: ${info.gridEntries} entries, cell bounds ${JSON.stringify(info.boundCheck)}`);
  for (const rampSet of rampSets) {
    for (const look of ["fast", "reference"]) {
      for (const [name, variant] of Object.entries(VARIANTS)) {
        await s.render({ ...baseConfig(preset, rampSet, size), ...variant, look }, file(lists, rampSet, look, name));
      }
    }
  }
}
let different = 0;
for (const rampSet of rampSets) {
  for (const look of ["fast", "reference"]) {
    for (const name of Object.keys(VARIANTS)) {
      const same = sameFile(file("off", rampSet, look, name), file("on", rampSet, look, name));
      if (!same) different++;
      console.log(`${scene}, ramps ${rampSet}, ${look}, ${name}: ${same ? "identical" : "DIFFERENT"}`);
    }
  }
}
await s.close();
process.exit(different ? 1 : 0);