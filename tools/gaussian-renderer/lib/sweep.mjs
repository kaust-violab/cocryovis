// Task A4: shared pieces of the measuring jobs (gridinfo, listcheck, bench).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));

// "key=a,b,c" arguments become named.key = ["a", "b", "c"]; the others stay in plain, in order
export function parseArgs(argv) {
  const named = {};
  const plain = [];
  for (const arg of argv) {
    const m = /^(\w+)=(.*)$/.exec(arg);
    if (m) named[m[1]] = m[2].split(",");
    else plain.push(arg);
  }
  return { named, plain };
}

// grid settings to load a scene with, one load each: lists=off,on or cell=2,1.5 (one difference at a time);
// maxcells=N goes into all of them. Without either: one load with the defaults (and the GV_ variables).
export function gridSettings(named) {
  const extra = named.maxcells ? { maxCells: Number(named.maxcells[0]) } : {};
  if (named.lists) return named.lists.map((v) => ({ label: `lists ${v}`, options: { ...extra, exactLists: v !== "off" } }));
  if (named.cell) return named.cell.map((v) => ({ label: `cell ${v}`, options: { ...extra, cellSizeInSigma: Number(v) } }));
  return [{ label: "default", options: extra }];
}

// how to show a scene: GV_SCENES/<scene>.display.json, or else specs/<scene>.json (aniso has only a spec)
export function loadPreset(scenes, scene) {
  const display = path.join(scenes, `${scene}.display.json`);
  if (fs.existsSync(display)) return JSON.parse(fs.readFileSync(display, "utf8"));
  const specFile = path.join(here, "..", "specs", `${scene}.json`);
  if (!fs.existsSync(specFile)) throw new Error(`no ${display} and no specs/${scene}.json`);
  const spec = JSON.parse(fs.readFileSync(specFile, "utf8"));
  return {
    scene, numChannels: 4, rawVolumeChannel: 3,
    ramps: { spec: spec.ramps }, defaultRamps: "spec",
    cameras: { spec: spec.defaults.camera }, defaultCamera: "spec",
  };
}

// render settings shared by every render of a scene: preset camera, one ramp set, the preset's channels
export function baseConfig(preset, rampSet, size) {
  return {
    field: "gaussian", width: size, height: size,
    camera: preset.cameras[preset.defaultCamera], ramps: preset.ramps[rampSet],
    numChannels: preset.numChannels, rawVolumeChannel: preset.rawVolumeChannel,
  };
}

export const VARIANTS = {
  GM: { renderer: "march" },
  GC: { renderer: "march", lighting: "cached" },
  GSr: { renderer: "splat" },
  GSp: { renderer: "splat", refitSamples: 0 },
};

// block 5b: runs the marched pass for `seconds` before the first measurement, so the gpu reaches its working
// clock and temperature first (in block 3 the first and last 2.0 differed by up to 5 %)
export async function warmUp(s, config, seconds) {
  if (!(seconds > 0)) return;
  const t0 = Date.now();
  let rounds = 0;
  while (Date.now() - t0 < seconds * 1000) {
    await s.call("bench", config, 10);
    rounds++;
  }
  console.log(`warm-up: ${rounds * 10} frames in ${Math.round((Date.now() - t0) / 1000)} s, not measured`);
}

export const sameFile = (a, b) => Buffer.compare(fs.readFileSync(a), fs.readFileSync(b)) === 0;

// block 4: PSNR and SSIM of test against ref, raw and after a 1.5 px blur, from python/compare_images.py
// (the same numbers as the equivalence tables). Python: GV_PYTHON, else "python" on Windows, "python3" elsewhere.
export function compareImages(ref, test) {
  const python = process.env.GV_PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  const json = `${test}.metrics.json`;
  const r = spawnSync(python, [path.join(here, "..", "python", "compare_images.py"), ref, test, "--json", json], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`compare_images.py failed: ${r.stderr || r.error}`);
  // python writes Infinity for identical images, which JSON.parse does not read
  const m = Object.values(JSON.parse(fs.readFileSync(json, "utf8").replace(/\bInfinity\b/g, "1e999")))[0];
  return { psnr: m.psnr, ssim: m.ssim, psnrBlur: m.blurred.psnr, ssimBlur: m.blurred.ssim };
}