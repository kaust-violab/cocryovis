// Comparing looks (colour scene, block 3): every case of a JSON file is rendered at rest (the average of
// `average` frames, as the viewer shows it after the camera stops) and timed with the gpu (median of 30 frames,
// as bench.mjs). A case can change the scene (another sigma), the ramp set and the reference-look parameters (ext).
// At the end a montage puts the reference image (ChimeraX), if the file exists, next to all the cases.
//   node jobs/looks.mjs <cases.json> [out=out/looks]
// cases.json: { "defaults": { "scene", "camera", "ramps", "variant", "look" }, "size", "average", "frames",
//               "warmup", "reference": "<png>", "cases": [ { "name", "scene"?, "ramps"?, "ext"?: { ... } } ] }
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openSession } from "../lib/session.mjs";
import { parseArgs, loadPreset, VARIANTS, warmUp } from "../lib/sweep.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const { named, plain } = parseArgs(process.argv.slice(2));
// a file written by PowerShell 5 (Set-Content -Encoding utf8) starts with a byte-order mark, which JSON.parse refuses
const spec = JSON.parse(fs.readFileSync(plain[0], "utf8").replace(/^\uFEFF/, ""));
const out = named.out?.[0] ?? "out/looks";
const SCENES = process.env.GV_SCENES ?? "scenes";
const d = { camera: "whole", variant: "GM", look: "reference", ...spec.defaults };
const size = spec.size ?? 1024;
const average = spec.average ?? 64;
const frames = spec.frames ?? 31;
fs.mkdirSync(out, { recursive: true });

const s = await openSession({ mounts: { "/data/scenes": SCENES } });
let loaded = null; // scene now on the gpu
let grid = null; // its grid statistics
let warmed = false;
const rows = [];
for (const c of spec.cases) {
  const scene = c.scene ?? d.scene;
  const preset = loadPreset(SCENES, scene);
  if (scene !== loaded) {
    const info = await s.call("loadGaussians", `/data/scenes/${scene}.json`);
    console.log(`\n${info.gridText}\n  load ${Math.round(info.ms)} ms`);
    loaded = scene;
    grid = info.grid;
  }
  const ramps = c.ramps ?? d.ramps ?? preset.defaultRamps;
  const config = {
    ...VARIANTS[c.variant ?? d.variant], field: "gaussian", look: c.look ?? d.look, width: size, height: size,
    camera: preset.cameras[c.camera ?? d.camera], ramps: preset.ramps[ramps],
    numChannels: preset.numChannels, rawVolumeChannel: preset.rawVolumeChannel, ext: c.ext ?? {},
  };
  if (!warmed) await warmUp(s, config, spec.warmup ?? 30);
  warmed = true;
  const t = await s.call("bench", config, frames);
  const file = path.join(out, `${c.name}.png`);
  await s.renderAverage(config, average, file, 1);
  const g = grid;
  rows.push({ name: c.name, scene, ramps, ext: JSON.stringify(c.ext ?? {}), ms: t.marchedMs, light: t.lightCacheMs, file,
    cells: g.dims.join("x"), entries: g.entries, mean: g.perOccupiedCell.mean, mb: g.gpuMB.total });
  console.log(`looks: ${c.name}: ${scene}, ramps ${ramps}, ext ${JSON.stringify(c.ext ?? {})}: marched ${t.marchedMs.toFixed(2)} ms` +
    (t.lightCacheMs === undefined ? "" : `, light cache ${t.lightCacheMs.toFixed(2)} ms`) + ` (gpu, median of ${t.frames}); image ${file} (average of ${average})`);
}

console.log(`\ntable (${d.variant}, ${d.look}, ${size} px, camera ${d.camera}; ms gpu, median of ${frames - 1}; images: average of ${average} frames)`);
console.log("case | scene | ramps | ext | marched ms | cells | entries | mean per occupied cell | GPU MB");
for (const r of rows) console.log([r.name, r.scene, r.ramps, r.ext, r.ms.toFixed(2), r.cells, r.entries, r.mean, r.mb].join(" | "));

// montage: the reference (if it exists) and every case, side by side
const images = rows.map((r) => r.file);
const labels = rows.map((r) => r.name);
if (spec.reference && fs.existsSync(spec.reference)) {
  images.unshift(spec.reference);
  labels.unshift("reference");
} else if (spec.reference) console.log(`(no reference image at ${spec.reference}: montage without it)`);
const python = process.env.GV_PYTHON ?? (process.platform === "win32" ? "python" : "python3");
const m = spawnSync(python, [path.join(here, "..", "python", "montage.py"), path.join(out, "montage.png"), ...images, "--labels", ...labels], { encoding: "utf8" });
console.log(m.status === 0 ? m.stdout.trim() : `montage failed: ${m.stderr || m.error}`);
await s.close();