// Task A4: what the uniform grid of a Gaussian scene looks like, printed when the scene loads.
// Only reads the scene; the grid and the render stay as they are.

import { FLOATS_PER_GAUSSIAN_GPU, type GaussianScene } from "@/renderer/gaussian/gaussianScene";

export interface GridStats {
  cellSizeInSigma: number;
  maxCells: number;
  exactLists: boolean; // block 2: rotated Gaussians only in the cells their ellipsoid reaches
  gridMs: number; // time to build the grid (lists included)
  medianSigmaVoxels: [number, number, number];
  dims: [number, number, number];
  requestedDims: [number, number, number];
  capped: boolean; // true if maxCells made the cells bigger than asked
  cells: number;
  occupiedPercent: number;
  entries: number; // Gaussian indices in all the cell lists
  perOccupiedCell: { mean: number; median: number; max: number };
  gpuMB: Record<string, number>; // buffer sizes of the scene on the GPU
  rotatedGaussians: number;
  exact?: ExactTest; // only if some Gaussians are rotated and the test was asked for (GV_EXACT_TEST=on)
}

// Rotated Gaussians enter every cell their bounding box reaches. The exact test asks, for each of
// those list entries, whether the ellipsoid of the kernel support really reaches into the cell.
export interface ExactTest {
  rotatedGaussians: number;
  entriesTested: number;
  touchPercent: number; // the ellipsoid reaches into the cell
  boxOnlyPercent: number; // only the bounding box does: the entry costs a kernel that is always 0
  undecided: number; // the search did not settle (should be 0)
  ms: number;
}

const mb = (bytes: number) => Math.round(bytes / 1e5) / 10;

// block 5b: the exact test costs a second or more per load, so it runs only when asked for
export function gridStats(scene: GaussianScene, runExactTest = false): GridStats {
  const { grid, packed, header } = scene;
  const size = [header.volumeSize.x, header.volumeSize.y, header.volumeSize.z];
  const total = grid.dims[0] * grid.dims[1] * grid.dims[2];

  // list lengths of the occupied cells
  const lengths: number[] = [];
  let entries = 0;
  for (let c = 0; c < total; c++) {
    const n = grid.cells[c * 2 + 1];
    entries += n;
    if (n > 0) lengths.push(n);
  }
  const sorted = Float64Array.from(lengths).sort();
  const median = sorted.length ? sorted[sorted.length >> 1] : 0;

  const gpuMB = {
    gaussians: mb(scene.gaussianBuffer.size),
    index: mb(scene.indexBuffer.size),
    cells: mb(scene.cellBuffer.size),
    lightCache: mb(scene.lightCacheBuffer.size),
    a3Bounds: mb(scene.cellBoundBuffer.size),
    a3Bits: mb(scene.cellBitsBuffer.size),
  };

  let rotated = 0;
  for (let i = 0; i < packed.count; i++) if (packed.axisSigmas[i * 3] === 0) rotated++;

  return {
    cellSizeInSigma: grid.options.cellSizeInSigma,
    maxCells: grid.options.maxCells,
    exactLists: grid.options.exactLists,
    gridMs: Math.round(grid.ms),
    medianSigmaVoxels: grid.medianSigma.map((s, a) => Math.round(s * size[a] * 100) / 100) as [number, number, number],
    dims: grid.dims,
    requestedDims: grid.requestedDims,
    capped: grid.requestedDims.some((d, a) => d !== grid.dims[a]),
    cells: total,
    occupiedPercent: Math.round((1000 * lengths.length) / Math.max(total, 1)) / 10,
    entries,
    perOccupiedCell: {
      mean: Math.round(grid.meanPerOccupiedCell * 10) / 10,
      median,
      max: grid.maxPerCell,
    },
    gpuMB: { ...gpuMB, total: Math.round(Object.values(gpuMB).reduce((a, b) => a + b, 0) * 10) / 10 },
    rotatedGaussians: rotated,
    exact: rotated > 0 && runExactTest ? exactTest(scene, rotated) : undefined,
  };
}

// For every list entry of a rotated Gaussian: the smallest q = d^T A d over the cell (d = point - mean,
// A = inverse covariance, texture space). The kernel reaches into the cell if that q is below the cut.
// Coordinate descent: per axis the best d with the other two fixed, clamped to the cell; for this convex
// problem it ends at the true smallest q once it stops changing.
function exactTest(scene: GaussianScene, rotated: number): ExactTest {
  const t0 = performance.now();
  const { grid, packed } = scene;
  const [nx, ny, nz] = grid.dims;
  const cut = packed.cutoffSigma * packed.cutoffSigma;
  const g = packed.gpu;
  const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
  let tested = 0;
  let touch = 0;
  let undecided = 0;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const c = x + nx * (y + ny * z);
        const start = grid.cells[c * 2];
        const end = start + grid.cells[c * 2 + 1];
        for (let k = start; k < end; k++) {
          const i = grid.indices[k];
          if (packed.axisSigmas[i * 3] !== 0) continue; // axis-aligned: the grid already used the exact test
          const o = i * FLOATS_PER_GAUSSIAN_GPU;
          const axx = g[o + 4], axy = g[o + 5], axz = g[o + 6], ayy = g[o + 7], ayz = g[o + 8], azz = g[o + 9];
          // the cell, seen from the mean
          const lx = x / nx - g[o], hx = (x + 1) / nx - g[o];
          const ly = y / ny - g[o + 1], hy = (y + 1) / ny - g[o + 1];
          const lz = z / nz - g[o + 2], hz = (z + 1) / nz - g[o + 2];
          let dx = clamp(0, lx, hx), dy = clamp(0, ly, hy), dz = clamp(0, lz, hz);
          let settled = false;
          for (let it = 0; it < 100; it++) {
            const ex = clamp(-(axy * dy + axz * dz) / axx, lx, hx);
            const ey = clamp(-(axy * ex + ayz * dz) / ayy, ly, hy);
            const ez = clamp(-(axz * ex + ayz * ey) / azz, lz, hz);
            const change = Math.abs(ex - dx) + Math.abs(ey - dy) + Math.abs(ez - dz);
            dx = ex;
            dy = ey;
            dz = ez;
            if (change < 1e-12) {
              settled = true;
              break;
            }
          }
          const q = axx * dx * dx + ayy * dy * dy + azz * dz * dz + 2 * (axy * dx * dy + axz * dx * dz + ayz * dy * dz);
          tested++;
          if (q < cut) touch++;
          else if (!settled) undecided++;
        }
      }
    }
  }
  const pct = (v: number) => Math.round((1000 * v) / Math.max(tested, 1)) / 10;
  return {
    rotatedGaussians: rotated,
    entriesTested: tested,
    touchPercent: pct(touch),
    boxOnlyPercent: pct(tested - touch - undecided),
    undecided,
    ms: Math.round(performance.now() - t0),
  };
}

// The same, as a few lines for the terminal.
export function formatGridStats(url: string, s: GridStats): string {
  const [x, y, z] = s.dims;
  const lines = [
    `harness: grid of ${url} (exact lists ${s.exactLists ? "on" : "off"}, built in ${s.gridMs} ms)`,
    `  cell size ${s.cellSizeInSigma} sigma (median sigma ${s.medianSigmaVoxels.join(", ")} voxels), maxCells ${s.maxCells}: ` +
      `${x} x ${y} x ${z} = ${s.cells} cells` +
      (s.capped ? `, CAPPED (asked ${s.requestedDims.join(" x ")})` : ", cap not applied"),
    `  entries ${s.entries}; per occupied cell: mean ${s.perOccupiedCell.mean}, median ${s.perOccupiedCell.median}, ` +
      `max ${s.perOccupiedCell.max}; occupied ${s.occupiedPercent} % of the cells`,
    `  GPU MB: ${Object.entries(s.gpuMB).map(([k, v]) => `${k} ${v}`).join(", ")}`,
    s.exact
      ? `  exact test: ${s.exact.rotatedGaussians} rotated Gaussians, ${s.exact.entriesTested} list entries: ` +
        `${s.exact.touchPercent} % touch their cell, ${s.exact.boxOnlyPercent} % only by the bounding box, ` +
        `${s.exact.undecided} undecided (${s.exact.ms} ms)`
      : s.rotatedGaussians > 0
        ? `  exact test: off (${s.rotatedGaussians} rotated Gaussians; GV_EXACT_TEST=on runs it)`
        : `  exact test: all Gaussians axis-aligned, the lists are already exact`,
  ];
  return lines.join("\n");
}