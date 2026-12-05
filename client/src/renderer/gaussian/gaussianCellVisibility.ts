import gvCellVisibility from "@/assets/shaders/gaussian/gv_cell_visibility.comp.wgsl?raw";
import gvCommon from "@/assets/shaders/gaussian/gv_common.wgsl?raw";

import { BindGroup } from "../core/bindGroup";
import {
  computeGroup0Layout,
  setSharedResources,
  type GaussianSharedInputs,
} from "./gaussianLightCache";
import type { GaussianScene } from "./gaussianScene";
import type { GpuTimer } from "./gpuTimer";

/** Share of the grid cells whose bits are 0, in percent (see stats()). */
export interface CellVisibilityStats {
  /** Cells with Gaussians, percent of all cells. */
  occupied: number;
  /** Bit "visible" = 0: percent of the occupied cells, and of all cells. */
  hiddenOccupied: number;
  hiddenAll: number;
  /** Bit "not empty" = 0: percent of the occupied cells, and of all cells. */
  emptyOccupied: number;
  emptyAll: number;
}

/**
 * Task A3: writes two visibility bits per grid cell into the scene's
 * cellBitsBuffer, from the cell bounds and the current transfer functions
 * (see gv_cell_visibility.comp.wgsl). Call update() after the scene is loaded
 * and whenever a transfer function or the channel visibility changes.
 */
export class GaussianCellVisibility {
  private readonly device: GPUDevice;
  private readonly scene: GaussianScene;
  private readonly bindGroup: BindGroup;
  private readonly sceneBindGroup: GPUBindGroup;
  private readonly prefixPipeline: GPUComputePipeline;
  private readonly bitsPipeline: GPUComputePipeline;
  private readonly gridBuffer: GPUBuffer;
  private readonly alphaMaxBuffer: GPUBuffer;
  private readonly words: number;
  private readBuffer: GPUBuffer | undefined;
  private reading = false;

  constructor(inputs: GaussianSharedInputs & { scene: GaussianScene }) {
    const device = inputs.device;
    this.device = device;
    this.scene = inputs.scene;

    this.bindGroup = new BindGroup(device, computeGroup0Layout());
    setSharedResources(this.bindGroup, inputs);

    const [nx, ny, nz] = this.scene.grid.dims;
    this.words = Math.ceil((nx * ny * nz) / 16);
    // struct CellGrid (16 bytes)
    this.gridBuffer = device.createBuffer({
      label: "Gaussian cell visibility grid",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(
      this.gridBuffer,
      0,
      new Uint32Array([nx, ny, nz, this.words])
    );
    const lut = inputs.volumeManager.transferFunctionLut;
    this.alphaMaxBuffer = device.createBuffer({
      label: "Gaussian cell visibility alpha maxima",
      size: Math.max(16, lut.resolution * lut.channels * 4),
      usage: GPUBufferUsage.STORAGE,
    });

    const c = GPUShaderStage.COMPUTE;
    const sceneLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: c, buffer: { type: "uniform" } },
        { binding: 1, visibility: c, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: c, buffer: { type: "storage" } },
        { binding: 3, visibility: c, buffer: { type: "storage" } },
      ],
    });
    this.sceneBindGroup = device.createBindGroup({
      layout: sceneLayout,
      entries: [
        { binding: 0, resource: { buffer: this.gridBuffer } },
        { binding: 1, resource: { buffer: this.scene.cellBoundBuffer } },
        { binding: 2, resource: { buffer: this.alphaMaxBuffer } },
        { binding: 3, resource: { buffer: this.scene.cellBitsBuffer } },
      ],
    });
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [this.bindGroup.getBindGroupLayout(), sceneLayout],
    });
    const module = device.createShaderModule({
      label: "Gaussian Cell Visibility Compute Shader",
      code: [gvCommon, gvCellVisibility].join("\n"),
    });
    this.prefixPipeline = device.createComputePipeline({
      layout,
      compute: { module, entryPoint: "prefixMax" },
    });
    this.bitsPipeline = device.createComputePipeline({
      layout,
      compute: { module, entryPoint: "bits" },
    });
  }

  /**
   * Records the update: the running maximum of every transfer function, then
   * the bits. With a timer, the pass also writes GPU timestamps (see GpuTimer).
   */
  update(encoder: GPUCommandEncoder, timer?: GpuTimer) {
    const group = this.bindGroup.getGPUBindGroup();
    if (!group) return;
    const pass = encoder.beginComputePass(
      timer ? { timestampWrites: timer.timestampWrites } : undefined
    );
    pass.setBindGroup(0, group);
    pass.setBindGroup(1, this.sceneBindGroup);
    pass.setPipeline(this.prefixPipeline);
    pass.dispatchWorkgroups(1);
    pass.setPipeline(this.bitsPipeline);
    pass.dispatchWorkgroups(Math.ceil(this.words / 64));
    pass.end();
  }

  /**
   * Every cell visible: the bits hide nothing, as without task A3 (for
   * comparisons with skipping off). The next update() computes them again.
   */
  disable() {
    const words = new Uint32Array(this.scene.cellBitsBuffer.size / 4);
    this.device.queue.writeBuffer(
      this.scene.cellBitsBuffer,
      0,
      words.fill(0xffffffff)
    );
  }

  /**
   * Diagnostic: reads the bits back and counts the cells whose bits are 0.
   * Call after the update was submitted. Undefined while a read is running.
   */
  async stats(): Promise<CellVisibilityStats | undefined> {
    if (this.reading) return undefined;
    this.reading = true;
    try {
      const size = this.scene.cellBitsBuffer.size;
      this.readBuffer ??= this.device.createBuffer({
        label: "Gaussian cell bits read-back",
        size,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const encoder = this.device.createCommandEncoder();
      encoder.copyBufferToBuffer(
        this.scene.cellBitsBuffer,
        0,
        this.readBuffer,
        0,
        size
      );
      this.device.queue.submit([encoder.finish()]);
      await this.readBuffer.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(this.readBuffer.getMappedRange()).slice();
      this.readBuffer.unmap();

      const cells = this.scene.grid.cells;
      const total = cells.length / 2;
      let occupied = 0;
      let hiddenOccupied = 0;
      let hiddenAll = 0;
      let emptyOccupied = 0;
      let emptyAll = 0;
      for (let c = 0; c < total; c++) {
        const bits = (words[c >>> 4] >>> ((c & 15) * 2)) & 3;
        const hidden = (bits & 1) === 0;
        const empty = (bits & 2) === 0;
        if (hidden) hiddenAll++;
        if (empty) emptyAll++;
        if (cells[c * 2 + 1] > 0) {
          occupied++;
          if (hidden) hiddenOccupied++;
          if (empty) emptyOccupied++;
        }
      }
      const pct = (v: number, of: number) =>
        Math.round((1000 * v) / Math.max(of, 1)) / 10;
      return {
        occupied: pct(occupied, total),
        hiddenOccupied: pct(hiddenOccupied, occupied),
        hiddenAll: pct(hiddenAll, total),
        emptyOccupied: pct(emptyOccupied, occupied),
        emptyAll: pct(emptyAll, total),
      };
    } finally {
      this.reading = false;
    }
  }

  destroy() {
    this.gridBuffer.destroy();
    this.alphaMaxBuffer.destroy();
    this.readBuffer?.destroy();
  }
}
