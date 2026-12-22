// Task A4: GPU time of the marched pass for every grid setting, variant and ramp set, at the preset's
// camera, as in the viewer's measure mode (median of 30 frames after the first). One PNG per case,
// compared byte for byte with the first grid setting. One scene load per grid setting, in the order given.
//   node jobs/bench.mjs <scene> [variants=GM,GC] [ramps=r1,r2,r3] [look=reference] [size=1024]
//                       [lists=off,on,off | cell=2,1,1.5,2.5,3,2] [maxcells=N] [out=out/bench] [frames=31]
import fs from "node:fs";
import path from "node:path";
import { openSession } from "../lib/session.mjs";
import { parseArgs, gridSettings, loadPreset, baseConfig, VARIANTS, sameFile } from "../lib/sweep.mjs";

const { named, plain } = parseArgs(process.argv.slice(2));
const scene = plain[0] ?? "cryosharp";
const SCENES = process.env.GV_SCENES ?? "scenes";
const preset = loadPreset(SCENES, scene);
const variants = named.variants ?? ["GM", "GC"];
const rampSets = named.ramps ?? [preset.defaultRamps];
const look = named.look?.[0] ?? "reference";
const size = Number(named.size?.[0] ?? 1024);
const out = named.out?.[0] ?? "out/bench";
const frames = Number(named.frames?.[0] ?? 31); // the first one is left out: 31 = median of 30
const settings = gridSettings(named);
fs.mkdirSync(out, { recursive: true });

const s = await openSession({ mounts: { "/data/scenes": SCENES } });
const rows = new Map(); // "GM r1" -> ms per setting
const file = (k, v, r) => path.join(out, `${scene}_${k}-${settings[k].label.replace(/ /g, "")}_${v}_${r}_${look}_${size}.png`);
for (const [k, setting] of settings.entries()) {
  const info = await s.call("loadGaussians", `/data/scenes/${scene}.json`, setting.options);
  console.log(`\n== ${k + 1}/${settings.length} ${setting.label}\n${info.gridText}\n  load ${Math.round(info.ms)} ms`);
  for (const v of variants) {
    for (const r of rampSets) {
      const config = { ...baseConfig(preset, r, size), ...VARIANTS[v], look };
      const t = await s.call("bench", config, frames);
      await s.render(config, file(k, v, r));
      const image = k === 0 ? "" : sameFile(file(0, v, r), file(k, v, r)) ? ", image identical" : ", image DIFFERENT";
      const light = t.lightCacheMs === undefined ? "" : `, light cache ${t.lightCacheMs.toFixed(2)} ms`;
      console.log(`bench: ${scene}, ${setting.label}, ${v}, ${look}, ramps ${r}, ${size} px: marched ${t.marchedMs.toFixed(2)} ms${light} (gpu, median of ${t.frames})${image}`);
      for (const [key, ms] of [[`${v} ${r} marched`, t.marchedMs], [`${v} ${r} light cache`, t.lightCacheMs]]) {
        if (ms === undefined) continue;
        if (!rows.has(key)) rows.set(key, []);
        rows.get(key)[k] = ms;
      }
    }
  }
}
// table: ms per setting and the change against the reference: the first setting, or, if the last setting
// repeats the first (off,on,off), the mean of the two, so that a drift of the gpu during the run is shared out
const last = settings.length - 1;
const repeated = last > 1 && settings[last].label === settings[0].label;
const refText = repeated ? `mean of 1 and ${last + 1}` : "column 1";
console.log(`\ntable (ms, gpu, median of ${frames - 1}), ${scene}, ${look}, ${size} px; % against ${refText}` +
  (repeated ? `; drift = ${last + 1} against 1` : ""));
console.log(["case", ...settings.map((x, k) => `${k + 1} ${x.label}`), ...(repeated ? ["drift"] : [])].join(" | "));
for (const [key, ms] of rows) {
  const ref = repeated ? (ms[0] + ms[last]) / 2 : ms[0];
  const pct = (m) => `${((m / ref - 1) * 100).toFixed(1)} %`;
  const cells = ms.map((m, k) => ((repeated ? k === 0 || k === last : k === 0) ? m.toFixed(2) : `${m.toFixed(2)} (${pct(m)})`));
  const drift = repeated ? [`${((ms[last] / ms[0] - 1) * 100).toFixed(1)} %`] : [];
  console.log([key, ...cells, ...drift].join(" | "));
}
await s.close();