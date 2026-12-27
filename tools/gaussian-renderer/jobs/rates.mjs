// Task A4, block 4: sample rate against time and quality. For every variant and ramp set and every sample rate:
// the GPU time of the marched pass (median of 30 frames after the first, as bench.mjs) and the image, averaged
// over `average` frames so that the grain of one frame does not dominate, compared with the first rate
// (PSNR and SSIM, raw and after a 1.5 px blur). A second average of the first rate with other seeds gives the
// noise floor: differences at that level are grain, not sample rate. Only measures; changes no default.
//   node jobs/rates.mjs <scene> [variants=GM,GC] [ramps=r2] [look=reference] [size=1024]
//                       [rate=5,4,3,2,5] [average=32] [out=out/rates] [frames=31]
// warmup: seconds of unmeasured frames before the first measurement (0 = none)
// Images are compared with images of the same renderer only: against the voxel renderer, compare at the
// same sample rate on both sides (guide).
import fs from "node:fs";
import path from "node:path";
import { openSession } from "../lib/session.mjs";
import { parseArgs, loadPreset, baseConfig, VARIANTS, compareImages, warmUp } from "../lib/sweep.mjs";

const { named, plain } = parseArgs(process.argv.slice(2));
const scene = plain[0] ?? "cryosharp";
const SCENES = process.env.GV_SCENES ?? "scenes";
const preset = loadPreset(SCENES, scene);
const variants = named.variants ?? ["GM", "GC"];
const rampSets = named.ramps ?? [preset.defaultRamps];
const look = named.look?.[0] ?? "reference";
const size = Number(named.size?.[0] ?? 1024);
const rates = (named.rate ?? ["5", "4", "3", "2", "5"]).map(Number);
const average = Number(named.average?.[0] ?? 32);
const frames = Number(named.frames?.[0] ?? 31);
const out = named.out?.[0] ?? "out/rates";
const warmup = Number(named.warmup?.[0] ?? 30);
let warmed = false;
fs.mkdirSync(out, { recursive: true });

const s = await openSession({ mounts: { "/data/scenes": SCENES } });
const info = await s.call("loadGaussians", `/data/scenes/${scene}.json`);
console.log(`${info.gridText}\n  load ${Math.round(info.ms)} ms`);
const pct = (a, b) => `${((a / b - 1) * 100).toFixed(1)} %`;
const q = (m) => `${m.psnr > 900 ? "identical" : `${m.psnr.toFixed(2)} / ${m.ssim.toFixed(4)}`}`;
const qb = (m) => `${m.psnrBlur > 900 ? "identical" : `${m.psnrBlur.toFixed(2)} / ${m.ssimBlur.toFixed(4)}`}`;
const table = [];
for (const v of variants) {
  for (const r of rampSets) {
    const results = [];
    for (const [k, rate] of rates.entries()) {
      const config = { ...baseConfig(preset, r, size), ...VARIANTS[v], look, params: { sampleRate: rate } };
      if (!warmed) await warmUp(s, config, warmup);
      warmed = true;
      const t = await s.call("bench", config, frames);
      const file = path.join(out, `${scene}_${v}_${r}_${look}_${size}_${k}-rate${rate}_avg${average}.png`);
      await s.renderAverage(config, average, file, 1);
      const m = k === 0 ? undefined : compareImages(results[0].file, file);
      results.push({ rate, file, ms: t.marchedMs, light: t.lightCacheMs, m });
      const light = t.lightCacheMs === undefined ? "" : `, light cache ${t.lightCacheMs.toFixed(2)} ms`;
      const quality = m ? `; against rate ${rates[0]}: PSNR / SSIM ${q(m)}, blurred ${qb(m)}` : "";
      console.log(`rates: ${scene}, ${v}, ${look}, ramps ${r}, ${size} px, rate ${rate}: marched ${t.marchedMs.toFixed(2)} ms${light} (gpu, median of ${t.frames})${quality}`);
    }
    // noise floor: the first rate again, averaged over other seeds
    const first = results[0];
    const config = { ...baseConfig(preset, r, size), ...VARIANTS[v], look, params: { sampleRate: first.rate } };
    const floorFile = path.join(out, `${scene}_${v}_${r}_${look}_${size}_rate${first.rate}_avg${average}_otherseeds.png`);
    await s.renderAverage(config, average, floorFile, average + 1);
    const floor = compareImages(first.file, floorFile);
    console.log(`rates: ${scene}, ${v}, ramps ${r}, noise floor (rate ${first.rate}, other seeds): PSNR / SSIM ${q(floor)}, blurred ${qb(floor)}`);
    table.push({ v, r, results, floor });
  }
}

// one table per scene: time against quality; % against the first rate, or against the mean of the first and the
// last if the last repeats the first (5,4,3,2,5), so that a drift of the gpu is shared out
const last = rates.length - 1;
const repeated = last > 1 && rates[last] === rates[0];
console.log(`\ntable, ${scene}, ${look}, ${size} px: ms (gpu, median of ${frames - 1}) and image against rate ${rates[0]} ` +
  `(average of ${average} frames each); % against ${repeated ? `mean of the first and last rate ${rates[0]}` : `rate ${rates[0]}`}`);
console.log("case | rate | marched ms | light cache ms | PSNR / SSIM | blurred PSNR / SSIM");
for (const { v, r, results, floor } of table) {
  const ref = (key) => (repeated ? (results[0][key] + results[last][key]) / 2 : results[0][key]);
  for (const [k, x] of results.entries()) {
    const own = k === 0 || (repeated && k === last);
    const ms = own ? x.ms.toFixed(2) : `${x.ms.toFixed(2)} (${pct(x.ms, ref("ms"))})`;
    const light = x.light === undefined ? "-" : own ? x.light.toFixed(2) : `${x.light.toFixed(2)} (${pct(x.light, ref("light"))})`;
    console.log([`${v} ${r}`, `${x.rate}${k === last && repeated ? " again" : ""}`, ms, light, x.m ? q(x.m) : "reference", x.m ? qb(x.m) : "reference"].join(" | "));
  }
  console.log([`${v} ${r}`, `${rates[0]}, other seeds`, "-", "-", q(floor), qb(floor)].join(" | ") + "   <- noise floor");
}
await s.close();