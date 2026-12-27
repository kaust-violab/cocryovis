// Task A4: GPU time of the marched pass for every grid setting, variant and ramp set, at the preset's
// camera, as in the viewer's measure mode (median of 30 frames after the first). One PNG per case,
// compared byte for byte with the first grid setting. One scene load per grid setting, in the order given.
//   node jobs/bench.mjs <scene> [variants=GM,GC] [ramps=r1,r2,r3] [look=reference] [size=1024]
//                       [lists=off,on,off | cell=2,1,1.5,2.5,3,2] [maxcells=N] [out=out/bench] [frames=31]
// warmup: seconds of unmeasured frames before the first measurement (0 = none)
import fs from "node:fs";
import path from "node:path";
import { openSession } from "../lib/session.mjs";
import { parseArgs, gridSettings, loadPreset, baseConfig, VARIANTS, sameFile, warmUp } from "../lib/sweep.mjs";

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
const warmup = Number(named.warmup?.[0] ?? 30);
let warmed = false;
fs.mkdirSync(out, { recursive: true });

const s = await openSession({ mounts: { "/data/scenes": SCENES } });
const rows = new Map(); // "GM r1 marched" -> ms per setting
const grids = []; // per setting: the grid in a few numbers, or why it did not load
const file = (k, v, r) => path.join(out, `${scene}_${k}-${settings[k].label.replace(/ /g, "")}_${v}_${r}_${look}_${size}.png`);
for (const [k, setting] of settings.entries()) {
  let info;
  try {
    info = await s.call("loadGaussians", `/data/scenes/${scene}.json`, setting.options);
  } catch (e) {
    // block 3: a grid bigger than the GPU allows ("does not fit"); note it and go on with the next setting
    const why = String(e?.message ?? e).split("\n")[0].replace(/^.*Error: /, "");
    grids[k] = { failed: why };
    console.log(`\n== ${k + 1}/${settings.length} ${setting.label}: DOES NOT FIT (${why})`);
    continue;
  }
  const g = info.grid;
  grids[k] = { cells: `${g.dims.join("x")}${g.capped ? " CAPPED" : ""}`, entries: g.entries, per: g.perOccupiedCell, mb: g.gpuMB.total, ms: g.gridMs };
  console.log(`\n== ${k + 1}/${settings.length} ${setting.label}\n${info.gridText}\n  load ${Math.round(info.ms)} ms`);
  for (const v of variants) {
    for (const r of rampSets) {
      const config = { ...baseConfig(preset, r, size), ...VARIANTS[v], look };
      if (!warmed) await warmUp(s, config, warmup);
      warmed = true;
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

// table 1, one row per case: ms per setting and the change against the reference: the first setting, or, if
// the last setting repeats the first (off,on,off or 2,...,2), the mean of the two, so a drift of the gpu is shared out
const last = settings.length - 1;
const repeated = last > 1 && settings[last].label === settings[0].label;
const fmt = (m) => (m === undefined ? "does not fit" : m.toFixed(2));
console.log(`\ntable 1 (ms, gpu, median of ${frames - 1}), ${scene}, ${look}, ${size} px; % against ` +
  (repeated ? `mean of 1 and ${last + 1}; drift = ${last + 1} against 1` : "column 1"));
console.log(["case", ...settings.map((x, k) => `${k + 1} ${x.label}`), ...(repeated ? ["drift"] : [])].join(" | "));
for (const [key, ms] of rows) {
  const ref = repeated ? (ms[0] + ms[last]) / 2 : ms[0];
  const cells = settings.map((x, k) => {
    const m = ms[k];
    if (m === undefined || k === 0 || (repeated && k === last)) return fmt(m);
    return `${fmt(m)} (${((m / ref - 1) * 100).toFixed(1)} %)`;
  });
  const drift = repeated ? [`${((ms[last] / ms[0] - 1) * 100).toFixed(1)} %`] : [];
  console.log([key, ...cells, ...drift].join(" | "));
}

// table 2, one row per setting: the grid and its memory next to the times (time against MB)
console.log(`\ntable 2, ${scene}: grid and GPU MB per setting, times in ms (gpu, median of ${frames - 1})`);
console.log(["setting", "cells", "entries", "per occupied cell mean/median/max", "GPU MB", "grid built ms", ...rows.keys()].join(" | "));
for (const [k, x] of settings.entries()) {
  const g = grids[k];
  const head = g.failed
    ? [`${k + 1} ${x.label}`, `DOES NOT FIT: ${g.failed}`, "", "", "", ""]
    : [`${k + 1} ${x.label}`, g.cells, g.entries, `${g.per.mean}/${g.per.median}/${g.per.max}`, g.mb, g.ms];
  console.log([...head, ...[...rows.values()].map((ms) => fmt(ms[k]))].join(" | "));
}
await s.close();