/**
 * Headless test harness for the Gaussian volume pass.
 *
 * It instantiates the real CoCryoViS renderer classes (camera, parameter
 * buffers, transfer-function lookup, VolumePass) without the React client, so
 * that the original voxel renderer and the Gaussian renderers can be driven
 * with identical inputs and their images read back.
 */
import { vec3 } from "gl-matrix";
import { Camera } from "@/renderer/core/camera";
import {
  RenderingParametersBuffer,
  type RenderingParameters,
} from "@/renderer/renderingParametersBuffer";
import { VolumeParameterBuffer } from "@/renderer/volume/volumeParameterBuffer";
import { ChannelData } from "@/renderer/volume/channelData";
import { ClippingParametersBuffer } from "@/renderer/volume/clippingParametersBuffer";
import { AnnotationsDataBuffer } from "@/renderer/annotations/annotationsDataBuffer";
import { TransferFunctionLut } from "@/renderer/volume/transferFunctionLut";
import { VolumePass } from "@/renderer/volume/volumePass";
import type { BindableTexture } from "@/renderer/core/webGpuTexture";
import {
  ExtParametersBuffer,
  LightingMode,
  LookMode,
  type ExtParameters,
} from "@/renderer/gaussian/extParametersBuffer";
import { GaussianScene, type GaussianGridOptions } from "@/renderer/gaussian/gaussianScene";
import { GaussianVolumePass } from "@/renderer/gaussian/gaussianVolumePass";
import { GaussianSplatPass } from "@/renderer/gaussian/gaussianSplatPass";
import { BloomComposite, type BloomSettings } from "@/renderer/gaussian/bloomComposite";
import type { Framebuffer } from "@/renderer/core/framebuffer";
import { checkCellBounds } from "@/renderer/gaussian/gaussianCellBounds";
import { GaussianCellVisibility } from "@/renderer/gaussian/gaussianCellVisibility";
import { formatGridStats, gridStats } from "./gridStats";
import { GpuTimer } from "@/renderer/gaussian/gpuTimer";

// light block 5: the looks a job or the viewer can ask for by name, and the lookMode each one sets in the shader
export const LOOK_MODES = {
  fast: LookMode.Fast,
  reference: LookMode.Reference,
  shaded: LookMode.Shaded,
  normals: LookMode.Normals,
} as const;
export type Look = keyof typeof LOOK_MODES;

export interface CameraConfig {
  position: [number, number, number];
  viewCenter: [number, number, number];
  up: [number, number, number];
  fovY: number;
  near?: number;
  far?: number;
}

export interface RampConfig {
  /** Ramp start and end on the channel value in [0, 1]. */
  low: number;
  high: number;
  /** Colour as #rrggbb. */
  color: string;
}

export interface RenderConfig {
  /** "original": the unmodified VolumePass. "march": GaussianVolumePass. "splat": GaussianSplatPass. */
  renderer: "original" | "march" | "splat";
  /** Field of the "march" renderer. */
  field?: "voxel" | "gaussian";
  look?: Look;
  lighting?: "per-sample" | "cached";
  ext?: Partial<ExtParameters>;
  /** Splat renderer: sample points per Gaussian for the fit to the classified field (0 = plain splats). */
  refitSamples?: number;
  /** Adds the bloom post-process (true for the defaults). */
  bloom?: boolean | Partial<BloomSettings>;
    /** Task A3: skip what the transfer functions hide (default true); false = every cell visible. */
  skipping?: boolean;
  width: number;
  height: number;
  camera: CameraConfig;
  params?: Partial<RenderingParameters>;
  ramps: RampConfig[];
  rawVolumeChannel: number;
  numChannels: number;
  clearColor?: [number, number, number, number];
}

/** Caches the view so that BindGroup sees a stable resource. */
class CachedTexture implements BindableTexture {
  private readonly view: GPUTextureView;
  constructor(
    private readonly texture: GPUTexture,
    private readonly sampler?: GPUSampler,
    dimension: GPUTextureViewDimension = "3d"
  ) {
    this.view = texture.createView({ dimension });
  }
  getTexture() {
    return this.texture;
  }
  getView() {
    return this.view;
  }
  getSampler() {
    return this.sampler;
  }
}

function toHex2(v: number) {
  return Math.round(Math.min(255, Math.max(0, v)))
    .toString(16)
    .padStart(2, "0");
}

export class Harness {
  device!: GPUDevice;
  adapterInfo: Record<string, string> = {};
  canTime: boolean = false;

  camera!: Camera;
  renderingParameters!: RenderingParametersBuffer;
  volumeParameters!: VolumeParameterBuffer;
  channelData!: ChannelData;
  clipping!: ClippingParametersBuffer;
  annotations!: AnnotationsDataBuffer;
  tfLut!: TransferFunctionLut;
  extParameters!: ExtParametersBuffer;
  scene: GaussianScene | undefined;
  /** Task A3: visibility bits of the scene's cells, made when the scene is loaded. */
  visibility: GaussianCellVisibility | undefined;

  volumeSampler!: GPUSampler;
  volume: CachedTexture | undefined;
  annotationVolume!: CachedTexture;
  volumeDims: [number, number, number] = [1, 1, 1];

  async init() {
    if (!navigator.gpu) throw new Error("WebGPU is not available");
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("No WebGPU adapter");
    if (adapter.features.has("timestamp-query")) this.canTime = true;
    const info = adapter.info;
    this.adapterInfo = {
      vendor: info?.vendor ?? "",
      architecture: info?.architecture ?? "",
      description: info?.description ?? "",
      timestampQuery: String(this.canTime),
      // task A4: the largest buffer the scene may use, in MB
      maxStorageBufferMB: String(Math.round(Math.min(adapter.limits.maxStorageBufferBindingSize, adapter.limits.maxBufferSize) / 1e6)),
    };
    this.device = await adapter.requestDevice({
      requiredFeatures: this.canTime ? ["timestamp-query"] : [],
      requiredLimits: {
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxBufferSize: adapter.limits.maxBufferSize,
      },
    });
    this.device.addEventListener("uncapturederror", (e) => {
      console.error("WebGPU error:", (e as GPUUncapturedErrorEvent).error.message);
    });

    const d = this.device;
    this.camera = new Camera(d, {
      position: vec3.fromValues(0, 0, -3),
      viewCenter: vec3.fromValues(0, 0, 0),
      up: vec3.fromValues(0, 1, 0),
      fovY: 45,
      aspectRatio: 1,
      near: 0.01,
      far: 100,
    });
    this.renderingParameters = new RenderingParametersBuffer(d);
    this.volumeParameters = new VolumeParameterBuffer(d);
    this.channelData = new ChannelData(d);
    this.clipping = new ClippingParametersBuffer(d);
    this.annotations = new AnnotationsDataBuffer(d);
    this.tfLut = new TransferFunctionLut(d);
    this.extParameters = new ExtParametersBuffer(d);

    // Same sampler as VolumeManager creates.
    this.volumeSampler = d.createSampler({
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      addressModeW: "clamp-to-edge",
    });

    const dummy = d.createTexture({
      label: "Annotation volume (empty)",
      format: "rgba8unorm",
      dimension: "3d",
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.annotationVolume = new CachedTexture(dummy);
    return this.adapterInfo;
  }

  /**
   * Loads up to four uint8 volumes (x fastest, then y, then z) and packs them
   * into the channels of one rgba8unorm 3D texture, as CoCryoViS does.
   */
  async loadVoxelVolume(urls: string[], dims: [number, number, number]) {
    const [nx, ny, nz] = dims;
    const n = nx * ny * nz;
    const packed = new Uint8Array(n * 4);
    for (let c = 0; c < Math.min(4, urls.length); c++) {
      const buf = new Uint8Array(await (await fetch(urls[c])).arrayBuffer());
      if (buf.length !== n) {
        throw new Error(`${urls[c]}: expected ${n} bytes, got ${buf.length}`);
      }
      for (let i = 0; i < n; i++) packed[i * 4 + c] = buf[i];
    }
    this.volume?.getTexture().destroy();
    const texture = this.device.createTexture({
      label: "Volume",
      format: "rgba8unorm",
      dimension: "3d",
      size: { width: nx, height: ny, depthOrArrayLayers: nz },
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    const slab = 32;
    for (let z0 = 0; z0 < nz; z0 += slab) {
      const depth = Math.min(slab, nz - z0);
      this.device.queue.writeTexture(
        { texture, origin: { x: 0, y: 0, z: z0 } },
        packed.subarray(z0 * nx * ny * 4, (z0 + depth) * nx * ny * 4),
        { bytesPerRow: nx * 4, rowsPerImage: ny },
        { width: nx, height: ny, depthOrArrayLayers: depth }
      );
    }
    this.volume = new CachedTexture(texture, this.volumeSampler);
    this.volumeDims = dims;
    const maxSize = Math.max(nx, ny, nz);
    this.volumeParameters.set({
      ratio: [nx / maxSize, ny / maxSize, nz / maxSize, 1],
    });
    return { voxels: n };
  }

  /** Loads a Gaussian scene and builds its grid; returns grid statistics. */
  async loadGaussians(headerUrl: string, gridOptions?: GaussianGridOptions) {
    const t0 = performance.now();
    this.scene?.destroy();
    this.scene = undefined; // task A4: if the new scene does not fit, no destroyed scene stays behind
    // task A4: GV_CELL_SIZE / GV_MAX_CELLS / GV_EXACT_LISTS (lib/session.mjs puts them on the page), then gridOptions
    const options = { ...(globalThis as { GV_GRID?: GaussianGridOptions }).GV_GRID, ...gridOptions };
    this.scene = await GaussianScene.load(this.device, headerUrl, options);
    const size = this.scene.header.volumeSize;
    const maxSize = Math.max(size.x, size.y, size.z);
    this.volumeParameters.set({
      ratio: [size.x / maxSize, size.y / maxSize, size.z / maxSize, 1],
    });
    // A3: the field bounds per cell, and a check that the field never exceeds them (violations must be 0)
    const { packed, grid, cellBounds } = this.scene;
    const boundCheck = checkCellBounds(packed, grid, cellBounds.data);
    this.visibility?.destroy();
    this.visibility = new GaussianCellVisibility({
      device: this.device,
      camera: this.camera,
      ...this.managers,
      renderingParameters: this.renderingParameters,
      extParameters: this.extParameters,
      scene: this.scene,
    });
    // task A4: cells, list lengths, memory and (rotated Gaussians) the exact test of the lists
    // block 5b: the exact test of the lists only with GV_EXACT_TEST=on (lib/session.mjs puts it on the page)
    const gridInfo = gridStats(this.scene, (globalThis as { GV_EXACT_TEST?: boolean }).GV_EXACT_TEST === true);
    const gridText = formatGridStats(headerUrl, gridInfo);
    console.log(gridText);
    return {
      count: this.scene.count,
      gridDims: this.scene.grid.dims,
      gridEntries: this.scene.grid.indices.length,
      maxPerCell: this.scene.grid.maxPerCell,
      meanPerOccupiedCell: this.scene.grid.meanPerOccupiedCell,
      ms: performance.now() - t0,
      cellBoundsMs: cellBounds.ms,
      boundCheck,
      grid: gridInfo,
      gridText,
    };
  }

  /** Task A3: visibility bits from the transfer functions just set, or every cell visible with skipping false. */
  private updateBits(encoder: GPUCommandEncoder, config: RenderConfig) {
    if (config.skipping === false) this.visibility?.disable();
    else this.visibility?.update(encoder);
  }

  get managers() { //for viewer, small box with the only things that the pass uses
    return {
      volumeManager: {
        volume: this.volume ?? { getSampler: () => this.volumeSampler, getView: () => undefined, getTexture: () => undefined },
        transferFunctionLut: this.tfLut,
        volumeParameterBuffer: this.volumeParameters,
        channelData: this.channelData,
      } as never,
      annotationManager: {
        getAnnotationVolume: () => this.annotationVolume,
        annotationsDataBuffer: this.annotations,
      } as never,
      clippingPlaneManager: { clippingParametersBuffer: this.clipping } as never,
    };
  }

  applyCommon(config: RenderConfig) { //like gluniform, write in buffers
    const c = config.camera;
    this.camera.setParameters({
      position: vec3.fromValues(...c.position),
      viewCenter: vec3.fromValues(...c.viewCenter),
      up: vec3.fromValues(...c.up),
      fovY: c.fovY,
      near: c.near ?? 0.01,
      far: c.far ?? 100,
      aspectRatio: config.width / config.height,
    });
    this.renderingParameters.set(RenderingParametersBuffer.defaults);
    if (config.params) this.renderingParameters.set(config.params);
    this.volumeParameters.set({
      numChannels: config.numChannels,
      rawVolumeChannel: config.rawVolumeChannel,
      rawClippingPlane: false,
      voxelSize: 1,
    });
    for (let i = 0; i < 4; i++) {
      this.channelData.set(i, { visible: i < config.numChannels, clipVisible: true });
    }
    this.extParameters.set(ExtParametersBuffer.defaults);
    this.extParameters.set({
      lookMode: LOOK_MODES[config.look ?? "fast"],
      lightingMode: config.lighting === "cached" ? LightingMode.Cached : LightingMode.PerSample,
    });
    if (config.ext) this.extParameters.set(config.ext);
    this.setRamps(config.ramps);
  }

  /** Transfer functions only, one ramp per channel (the viewer's ramps menu changes them without a reload). */
  setRamps(ramps: RampConfig[]) {
    ramps.forEach((ramp, channel) => {
      // Constant colour with an alpha ramp, as in the Nano-Oetzi transfer functions.
      const rgb = ramp.color.slice(0, 7);
      this.tfLut.setBreakpoints(channel, [
        { position: ramp.low, color: rgb + toHex2(0) },
        { position: ramp.high, color: rgb + toHex2(255) },
      ]);
    });
  }

  private async readback(texture: GPUTexture, width: number, height: number) {
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const buffer = this.device.createBuffer({
      size: bytesPerRow * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = this.device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture },
      { buffer, bytesPerRow, rowsPerImage: height },
      { width, height }
    );
    this.device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(buffer.getMappedRange());
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      out.set(src.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
    }
    buffer.unmap();
    buffer.destroy();
    return out;
  }

  /** Reads the pass framebuffer back, through the bloom composite if requested. */
  private async finish(framebuffer: Framebuffer, config: RenderConfig) {
    if (!config.bloom) {
      return this.readback(framebuffer.getColorTexture(), config.width, config.height);
    }
    const bloom = new BloomComposite(this.device, "rgba8unorm", framebuffer);
    if (typeof config.bloom === "object") Object.assign(bloom.settings, config.bloom);
    const target = this.device.createTexture({
      format: "rgba8unorm",
      size: { width: config.width, height: config.height },
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const encoder = this.device.createCommandEncoder();
    bloom.prepare(encoder);
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        { view: target.createView(), clearValue: [0, 0, 0, 1], loadOp: "clear", storeOp: "store" },
      ],
    });
    bloom.render(pass);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
    const pixels = await this.readback(target, config.width, config.height);
    bloom.destroy();
    target.destroy();
    return pixels;
  }

  /** The marched pass of a configuration (voxel or Gaussian field). */
  private marchPass(config: RenderConfig) {
    const kind = config.field ?? "voxel";
    if (kind === "voxel" && !this.volume) throw new Error("No voxel volume loaded");
    if (kind === "gaussian" && !this.scene) throw new Error("No Gaussian scene loaded");
    return new GaussianVolumePass({
      device: this.device,
      width: config.width,
      height: config.height,
      format: "rgba8unorm",
      camera: this.camera,
      ...this.managers,
      renderingParameters: this.renderingParameters,
      extParameters: this.extParameters,
      field: kind === "gaussian" ? { kind, scene: this.scene! } : { kind: "voxel" },
    });
  }

  /**
   * Task A4: GPU time of the marched pass, and of the light cache with lighting "cached", as in the
   * viewer's measure mode: a new seed every frame, for GC a new light cache every frame, the first
   * frame left out (shader compile), the median of the others. The visibility bits (A3) are made once,
   * as after a ramp change. Draws nothing to read back: s.render() makes the image.
   */
  async bench(config: RenderConfig, frames = 31) {
    if (!this.canTime) throw new Error("bench needs timestamp-query");
    if (config.renderer !== "march") throw new Error("bench times the marched pass only");
    this.applyCommon(config);
    const pass = this.marchPass(config);
    const cached = config.lighting === "cached";
    const marchTimer = new GpuTimer(this.device);
    const lightTimer = new GpuTimer(this.device);
    const march: number[] = [];
    const light: number[] = [];
    let encoder = this.device.createCommandEncoder();
    this.updateBits(encoder, config);
    this.device.queue.submit([encoder.finish()]);
    for (let f = 0; f < frames; f++) {
      this.extParameters.set({ frameSeed: f + 1 });
      encoder = this.device.createCommandEncoder();
      if (cached) {
        pass.updateLightCache(encoder, lightTimer);
        lightTimer.resolve(encoder);
      }
      pass.render(encoder, [0, 0, 0, 1], marchTimer);
      marchTimer.resolve(encoder);
      this.device.queue.submit([encoder.finish()]);
      const ms = await marchTimer.read();
      const lightMs = cached ? await lightTimer.read() : 0;
      if (f === 0) continue; // shader compile and uploads
      if (ms >= 0) march.push(ms);
      if (cached && lightMs >= 0) light.push(lightMs);
    }
    pass.destroy();
    marchTimer.destroy();
    lightTimer.destroy();
    const median = (v: number[]) => {
      const s = [...v].sort((a, b) => a - b);
      const m = s.length >> 1;
      return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    };
    return { marchedMs: median(march), lightCacheMs: cached ? median(light) : undefined, frames: march.length };
  }

  async render(config: RenderConfig) {
    this.applyCommon(config);
    const clear = config.clearColor ?? [0, 0, 0, 1];
    const t0 = performance.now();
    let pixels: Uint8Array;
    let extra: Record<string, number> | undefined;

    if (config.renderer === "march") {
      const pass = this.marchPass(config);
      const encoder = this.device.createCommandEncoder();
      this.updateBits(encoder, config);
      if (config.lighting === "cached") pass.updateLightCache(encoder);
      pass.render(encoder, clear);
      this.device.queue.submit([encoder.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      pixels = await this.finish(pass.framebuffer, config);
      pass.destroy();
    } else if (config.renderer === "splat") {
      if (!this.scene) throw new Error("No Gaussian scene loaded");
      const pass = new GaussianSplatPass({
        device: this.device,
        width: config.width,
        height: config.height,
        format: "rgba8unorm",
        camera: this.camera,
        ...this.managers,
        renderingParameters: this.renderingParameters,
        extParameters: this.extParameters,
        scene: this.scene,
        options: { refitSamples: config.refitSamples },
      });
      const tClassify = performance.now();
      let encoder = this.device.createCommandEncoder();
      this.updateBits(encoder, config);
      pass.classify(encoder);
      this.device.queue.submit([encoder.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      const tLight = performance.now();
      encoder = this.device.createCommandEncoder();
      pass.light(encoder);
      this.device.queue.submit([encoder.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      const tSort = performance.now();
      pass.sort();
      const tDraw = performance.now();
      encoder = this.device.createCommandEncoder();
      pass.render(encoder, clear);
      this.device.queue.submit([encoder.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      extra = { classifyMs: tLight - tClassify, lightMs: tSort - tLight, sortMs: tDraw - tSort, drawMs: performance.now() - tDraw };
      pixels = await this.finish(pass.framebuffer, config);
      pass.destroy();
    } else if (config.renderer === "original") {
      if (!this.volume) throw new Error("No voxel volume loaded");
      // The unmodified CoCryoViS volume pass, wired the way VolumeRenderer wires it.
      const pass = new VolumePass({
        device: this.device,
        width: config.width,
        height: config.height,
        format: "rgba8unorm",
        camera: this.camera,
        volumeManager: {
          volume: this.volume,
          transferFunctionLut: this.tfLut,
          volumeParameterBuffer: this.volumeParameters,
          channelData: this.channelData,
        } as never,
        annotationManager: {
          getAnnotationVolume: () => this.annotationVolume,
          annotationsDataBuffer: this.annotations,
        } as never,
        renderingParameters: this.renderingParameters,
        clippingPlaneManager: { clippingParametersBuffer: this.clipping } as never,
      });
      const encoder = this.device.createCommandEncoder();
      pass.render(encoder, clear);
      this.device.queue.submit([encoder.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      pixels = await this.finish(pass.framebuffer, config);
      pass.destroy();
    } else {
      throw new Error(`Unknown renderer ${String(config.renderer)}`);
    }
    const ms = performance.now() - t0;
    return { width: config.width, height: config.height, ms, extra, pixels: bytesToBase64(pixels) };
  }

  /**
   * Task A4, block 4: the average of `frames` renders with frame seeds firstSeed, firstSeed + 1, ...
   * (new jitter, occlusion and shadow samples every time), as the viewer averages while the camera
   * rests. Two sample rates can then be compared without the grain of a single frame.
   */
  async renderAverage(config: RenderConfig, frames: number, firstSeed = 1) {
    const sum = new Float32Array(config.width * config.height * 4);
    let ms = 0;
    for (let f = 0; f < frames; f++) {
      const r = await this.render({ ...config, ext: { ...config.ext, frameSeed: firstSeed + f } });
      ms += r.ms;
      const bytes = base64ToBytes(r.pixels);
      for (let i = 0; i < sum.length; i++) sum[i] += bytes[i];
    }
    const average = new Uint8Array(sum.length);
    for (let i = 0; i < sum.length; i++) average[i] = Math.round(sum[i] / frames);
    return { width: config.width, height: config.height, ms, extra: undefined, pixels: bytesToBase64(average) };
  }
}

function base64ToBytes(text: string) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array) {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

(globalThis as unknown as { gv: Harness }).gv = new Harness();
