/**
 * Upper bounds of the Gaussian field per grid cell, used to skip what the
 * transfer functions hide (task A3 of the GPU development guide).
 *
 * For every cell and channel the bound is never smaller than what fieldAt()
 * can return anywhere in the cell: fieldAt() sums the cell's list, so the
 * bound is the sum over that list of max(weight, 0) times an upper bound of
 * the kernel over the cell box. The kernel bound uses the distance from the
 * mean to the box in voxel units and the largest standard deviation of the
 * Gaussian, because q = d^T C^-1 d >= |d|^2 / sigma_max^2 for any rotation.
 * Like the field, the bound is clamped to 1, and it is stored with 8 bits per
 * channel, rounded up (read with unpack4x8unorm in WGSL).
 */

import {
  FLOATS_PER_GAUSSIAN_FILE,
  FLOATS_PER_GAUSSIAN_GPU,
  type GaussianGrid,
  type GaussianSceneHeader,
  type PackedGaussians,
} from "./gaussianScene";

export interface CellBounds {
  /** One u32 per cell: four 8-bit channel bounds, channel 0 in the low byte. */
  data: Uint32Array;
  /** Time to compute them, in ms. */
  ms: number;
}

/** Kernel constants as in the GaussGrid uniform of gv_field_gauss.wgsl. */
function kernelConstants(packed: PackedGaussians) {
  const cutoffQ = packed.cutoffSigma * packed.cutoffSigma;
  const shift = packed.shifted ? Math.exp(-0.5 * cutoffQ) : 0;
  return { cutoffQ, shift, norm: 1 / (1 - shift) };
}

/** Bound in [0, 1] to 8 bits, rounded up with a margin for float32 rounding on the GPU. */
function toByte(bound: number) {
  if (bound <= 0) return 0;
  return Math.min(255, Math.ceil(Math.min(bound, 1) * 255 + 0.01));
}

export function computeCellBounds(
  header: GaussianSceneHeader,
  data: Float32Array,
  packed: PackedGaussians,
  grid: GaussianGrid
): CellBounds {
  const t0 = performance.now();
  const [nx, ny, nz] = grid.dims;
  const size = [header.volumeSize.x, header.volumeSize.y, header.volumeSize.z];
  const { cutoffQ, shift, norm } = kernelConstants(packed);
  // the GPU rounds q in float32: skip a Gaussian only clearly beyond the cut
  const skipQ = cutoffQ * 1.001;

  // largest standard deviation of every Gaussian, squared, voxel units
  // (clamped like packGaussians does)
  const n = packed.count;
  const sigmaMax2 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const f = i * FLOATS_PER_GAUSSIAN_FILE;
    const s = Math.max(data[f + 3], data[f + 4], data[f + 5], 1e-6);
    sigmaMax2[i] = s * s;
  }

  // cell edge per axis, voxel units
  const ex = size[0] / nx;
  const ey = size[1] / ny;
  const ez = size[2] / nz;
  const gpu = packed.gpu;
  const out = new Uint32Array(nx * ny * nz);
  const bound = new Float64Array(4);

  for (let z = 0; z < nz; z++) {
    const z0 = z * ez;
    const z1 = z0 + ez;
    for (let y = 0; y < ny; y++) {
      const y0 = y * ey;
      const y1 = y0 + ey;
      for (let x = 0; x < nx; x++) {
        const c = x + nx * (y + ny * z);
        const offset = grid.cells[c * 2];
        const count = grid.cells[c * 2 + 1];
        if (count === 0) continue; // empty cell: the field is 0 here
        const x0 = x * ex;
        const x1 = x0 + ex;
        bound.fill(0);
        for (let k = offset; k < offset + count; k++) {
          const i = grid.indices[k];
          const o = i * FLOATS_PER_GAUSSIAN_GPU;
          // mean in voxel units, then its distance to the cell box (0 inside)
          const mx = gpu[o] * size[0];
          const my = gpu[o + 1] * size[1];
          const mz = gpu[o + 2] * size[2];
          const dx = mx < x0 ? x0 - mx : mx > x1 ? mx - x1 : 0;
          const dy = my < y0 ? y0 - my : my > y1 ? my - y1 : 0;
          const dz = mz < z0 ? z0 - mz : mz > z1 ? mz - z1 : 0;
          const q = (dx * dx + dy * dy + dz * dz) / sigmaMax2[i];
          if (q >= skipQ) continue; // its kernel is 0 everywhere in the cell
          const kernel = Math.max(0, (Math.exp(-0.5 * q) - shift) * norm);
          for (let ch = 0; ch < 4; ch++) {
            bound[ch] += Math.max(gpu[o + 12 + ch], 0) * kernel;
          }
        }
        out[c] =
          (toByte(bound[0]) |
            (toByte(bound[1]) << 8) |
            (toByte(bound[2]) << 16) |
            (toByte(bound[3]) << 24)) >>>
          0;
      }
    }
  }
  return { data: out, ms: performance.now() - t0 };
}

export interface CellBoundCheck {
  /** Points where the field was evaluated: half at random points, half at Gaussian centres. */
  checked: number;
  /** Points where a channel exceeded its cell bound (must be 0). */
  violations: number;
  /** Largest amount by which a channel exceeded its bound. */
  maxExcess: number;
  /** Occupied cells, percent of all cells. */
  occupiedPercent: number;
  /** Per channel: percent of occupied cells whose bound is below 1 (a bound of 1 can hide nothing). */
  belowOnePercent: number[];
}

/**
 * Evaluates the field like fieldAt() (in float64) at sample points and
 * counts where it exceeds the bound of its cell. A test of the
 * implementation, not a proof; the proof is the inequality above.
 */
export function checkCellBounds(
  packed: PackedGaussians,
  grid: GaussianGrid,
  bounds: Uint32Array,
  samples = 20000
): CellBoundCheck {
  const [nx, ny, nz] = grid.dims;
  const { cutoffQ, shift, norm } = kernelConstants(packed);
  const gpu = packed.gpu;

  const occupied: number[] = [];
  const below = [0, 0, 0, 0];
  for (let c = 0; c < nx * ny * nz; c++) {
    if (grid.cells[c * 2 + 1] === 0) continue;
    occupied.push(c);
    for (let ch = 0; ch < 4; ch++) {
      if (((bounds[c] >>> (8 * ch)) & 255) < 255) below[ch]++;
    }
  }

  // deterministic random numbers (mulberry32), so every run checks the same points
  let state = 0x2545f491;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  let checked = 0;
  let violations = 0;
  let maxExcess = 0;
  const p = [0, 0, 0];
  for (let s = 0; s < samples && occupied.length > 0; s++) {
    if (s % 2 === 0) {
      // random point inside a random occupied cell
      const c = occupied[Math.floor(random() * occupied.length)];
      p[0] = ((c % nx) + random()) / nx;
      p[1] = ((Math.floor(c / nx) % ny) + random()) / ny;
      p[2] = (Math.floor(c / (nx * ny)) + random()) / nz;
    } else {
      // the centre of a random Gaussian, where its kernel peaks
      const o = Math.floor(random() * packed.count) * FLOATS_PER_GAUSSIAN_GPU;
      p[0] = gpu[o];
      p[1] = gpu[o + 1];
      p[2] = gpu[o + 2];
      if (p.some((v) => v < 0 || v > 1)) continue;
    }
    // the cell of the point, as gaussCellAt() finds it
    const cx = Math.min(nx - 1, Math.max(0, Math.floor(p[0] * nx)));
    const cy = Math.min(ny - 1, Math.max(0, Math.floor(p[1] * ny)));
    const cz = Math.min(nz - 1, Math.max(0, Math.floor(p[2] * nz)));
    const c = cx + nx * (cy + ny * cz);
    // the field, as fieldAt() sums it
    const acc = [0, 0, 0, 0];
    const offset = grid.cells[c * 2];
    const count = grid.cells[c * 2 + 1];
    for (let k = offset; k < offset + count; k++) {
      const o = grid.indices[k] * FLOATS_PER_GAUSSIAN_GPU;
      const dx = p[0] - gpu[o];
      const dy = p[1] - gpu[o + 1];
      const dz = p[2] - gpu[o + 2];
      const q =
        dx * (gpu[o + 4] * dx + 2 * (gpu[o + 5] * dy + gpu[o + 6] * dz)) +
        dy * (gpu[o + 7] * dy + 2 * gpu[o + 8] * dz) +
        gpu[o + 9] * dz * dz;
      if (q >= cutoffQ) continue;
      const w = (Math.exp(-0.5 * q) - shift) * norm;
      if (w <= 0) continue;
      for (let ch = 0; ch < 4; ch++) acc[ch] += gpu[o + 12 + ch] * w;
    }
    checked++;
    for (let ch = 0; ch < 4; ch++) {
      const value = Math.min(1, Math.max(0, acc[ch]));
      const excess = value - ((bounds[c] >>> (8 * ch)) & 255) / 255;
      if (excess > 0) {
        violations++;
        maxExcess = Math.max(maxExcess, excess);
      }
    }
  }
  const pct = (v: number, of: number) =>
    Math.round((1000 * v) / Math.max(of, 1)) / 10;
  return {
    checked,
    violations,
    maxExcess,
    occupiedPercent: pct(occupied.length, nx * ny * nz),
    belowOnePercent: below.map((b) => pct(b, occupied.length)),
  };
}
