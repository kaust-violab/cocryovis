// Task A3 check: renders every Gaussian variant with skipping on and off and compares the PNG files byte for byte.
// Skipping only leaves out samples that contribute nothing, so every line must say "identical".
//   node jobs/a3check.mjs <scene> [rampSet] [size] [outDir]
// The scene, its ramp sets and its default camera come from GV_SCENES/<scene>.display.json.
import fs from "node:fs";
import path from "node:path";
import { openSession } from "../lib/session.mjs";

const scene = process.argv[2] ?? "ts16_s2";
const SCENES = process.env.GV_SCENES ?? "scenes";
const preset = JSON.parse(fs.readFileSync(path.join(SCENES, `${scene}.display.json`), "utf8"));
const rampSet = process.argv[3] ?? preset.defaultRamps;
const size = Number(process.argv[4] ?? 384);
const out = process.argv[5] ?? "out/a3";

const s = await openSession({ mounts: { "/data/scenes": SCENES } });
await s.call("loadGaussians", `/data/scenes/${scene}.json`);

// what every render shares: the preset's default camera, the chosen ramp set and its channels
const base = {
  field: "gaussian",
  width: size,
  height: size,
  camera: preset.cameras[preset.defaultCamera],
  ramps: preset.ramps[rampSet],
  numChannels: preset.numChannels,
  rawVolumeChannel: preset.rawVolumeChannel,
};
const variants = {
  GM: { renderer: "march" },
  GC: { renderer: "march", lighting: "cached" },
  GSr: { renderer: "splat" },
  GSp: { renderer: "splat", refitSamples: 0 },
};

let different = 0;
for (const look of ["fast", "reference"]) {
  for (const [name, variant] of Object.entries(variants)) {
    const files = [];
    for (const skipping of [false, true]) {
      const file = path.join(out, `${scene}_${rampSet}_${look}_${name}_skipping-${skipping ? "on" : "off"}.png`);
      await s.render({ ...base, ...variant, look, skipping }, file);
      files.push(file);
    }
    const same = Buffer.compare(fs.readFileSync(files[0]), fs.readFileSync(files[1])) === 0;
    if (!same) different++;
    console.log(`${scene}, ramps ${rampSet}, ${look}, ${name}: ${same ? "identical" : "DIFFERENT"}`);
  }
}
await s.close();
process.exit(different ? 1 : 0);