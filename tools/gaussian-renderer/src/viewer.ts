//harness init + adapter info
import { Harness, LOOK_MODES, type Look } from "./harness";
import { configFromPreset, loadPresets} from "./presets";
import { addSelect, setChoices } from "./panel";
import { LightingMode } from "@/renderer/gaussian/extParametersBuffer";
import { PassClock } from "./passClock";
import { GaussianVolumePass } from "@/renderer/gaussian/gaussianVolumePass"; //@/ is client dir
import { FullscreenComposite } from "@/renderer/core/fullscreenComposite";
import { GpuTimer } from "@/renderer/gaussian/gpuTimer";
import { FreeOrbitCameraController } from "@/renderer/cameraControllers/freeOrbitCameraController";
import { Accumulator } from "./accumulator";
import { GaussianSplatPass } from "@/renderer/gaussian/gaussianSplatPass";
import { BloomComposite } from "@/renderer/gaussian/bloomComposite";
import { RenderingParametersBuffer } from "@/renderer/renderingParametersBuffer";

// status line and canvas of viewer.html, "!" = it exists, "as" = it is a canvas
const info = document.getElementById("info")!;
const canvas = document.getElementById("view") as HTMLCanvasElement;
// the right mouse button rotates the camera, so the browser menu must not open on the canvas
canvas.addEventListener("contextmenu", (e) => e.preventDefault());

// harness: device, camera, parameter buffers, transfer functions, scene loading
const h = new Harness();
const SIZE = 1024; //same as the baseline table
const MEDIAN_FRAMES = 30; //timed frames that goes into the median
// how many frames are averaged while the camera rests (grain falls with the square root: 64 frames = 8 times less)
const ACCUM_FRAMES = 64;

// a drag counts as stopped when the camera has not changed for this long (ms); until then the marched pass draws at half resolution
const MOVE_SETTLE_MS = 150;
// block 5c: sample rate of the marched pass at rest, the default of the render parameters (5); the moving rate menu
// chooses the one while the camera moves
const REST_RATE = RenderingParametersBuffer.defaults.sampleRate;

// errors: on the page and in the terminal
function showError(e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    info.textContent = "ERROR: " + message;
    console.error("viewer:", message);
}

function status(text: string)
{
    info.textContent = text;
    console.log(text)
}

// middle value of a list (average of the two middle values if the count is even)
function median(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function main()
{
    // adapter, device (with gpu timers if available) and all parameter buffers
    const a = await h.init();
    const gpu = `adapter ${a.vendor} / ${a.architecture}, timestamp-query ${a.timestampQuery}`;
    // if windows resets the gpu (a frame took longer than ~2 s: DXGI_ERROR_DEVICE_HUNG) the device is gone for good
    let lost = false;
    h.device.lost.then((l) => {
      if (l.reason === "destroyed") return; // closed by us (page closing), not an error
      lost = true;
      info.textContent = `ERROR: gpu device lost (${l.message}). close the viewer (ctrl+c) and open it again`;
    });

    // the scene and how to show it: ?scene=<name> in the address (node jobs/viewer.mjs <name>), else the first preset
    const presets = loadPresets();
    if (!presets.length) throw new Error("no display presets: open the viewer with node jobs/viewer.mjs");
    const wanted = new URLSearchParams(location.search).get("scene");
    let preset = presets.find((p) => p.scene === wanted) ?? presets[0];
    let look: Look = "reference";
    // field the pass reads: the gaussians, the original voxel data of the preset, or the voxelisation of its gaussians
    let field: "gaussian" | "data" | "fit" = "gaussian";
    // variant: marched with the light computed per sample (GM) or read from a cache per gaussian (GC), or splats re-fitted (GSr) or plain (GSp)
    let variant: "GM" | "GC" | "GSr" | "GSp" = "GM";
    const marched = (v: string) => v === "GM" || v === "GC"; // the two variants of the marched pass
    // ramp set of the preset in use (r1, r2, r3 or published); a new scene starts with its default one
    let rampSet = preset.defaultRamps;

    // connect the canvas to the device, in the pixel format the screen prefers
    const canvasFormat = navigator.gpu.getPreferredCanvasFormat();
    const context = canvas.getContext("webgpu")!;
    context.configure({ device: h.device, format: canvasFormat, alphaMode: "opaque" });

    // everything that depends on the scene: loadScene() makes it again when the scene menu changes
    let scene = { count: 0 };
    let pass!: GaussianVolumePass; // "!" = loadScene() assigns it before the first frame
    let splats: GaussianSplatPass | undefined; // the splat pass, only with GSr and GSp (then pass is not used)
    let accum!: Accumulator;
    let composite!: FullscreenComposite;
    let direct!: FullscreenComposite; // while moving: the half-size marched frame straight to the canvas, without averaging
    let bloom!: BloomComposite; // the same two copies with bloom (bloom menu)
    let bloomDirect!: BloomComposite;
    let orbit: FreeOrbitCameraController | undefined;
    let loading = false; // true while a scene loads: tick() draws nothing
    let classified = false; // splats: classify() done for the current pass and transfer functions
    let bitsDirty = true; // the bits must be computed again (new scene, new ramps, measure mode)
    async function loadScene() {
    loading = true;
    // the frame in flight still reads the old buffers: let the gpu finish before destroying them
    await h.device.queue.onSubmittedWorkDone();
    orbit?.dispose(); // remove its mouse listeners

    // download the scene, upload it to the gpu and build the grid (takes a few seconds)
    status(`viewer: ${gpu}, loading ${preset.scene}…`);
    scene = await h.loadGaussians(`/data/scenes/${preset.scene}.json`);
    // voxel field: upload the volume (4 channels in one rgba8 3d texture, as cocryovis does)
    if (field === "data") await h.loadVoxelVolume(preset.dataVolume!.urls, preset.dataVolume!.dims);
    if (field === "fit") await h.loadVoxelVolume(preset.channels.map((c) => `/data/scenes/${preset.voxels}_${c}.raw`), preset.dims);

    // camera, render parameters, look, lighting (per sample or cached) and transfer functions into their buffers
    h.applyCommon({ ...configFromPreset(preset, look, SIZE), lighting: variant === "GC" ? "cached" : "per-sample", ramps: preset.ramps[rampSet] });
    // mouse control of the cocryovis client: right-button drag rotates around the view center, wheel zooms
    // it starts from the camera applyCommon just set (whole) and moves h.camera, which the pass reads every frame
    // (the 3 is a start radius that the controller replaces with the real camera distance)
    orbit = new FreeOrbitCameraController(h.camera, canvas, 3);
    // A3: the visibility bits of this scene (made by h.loadGaussians) are computed in the next frame
    bitsDirty = true;
    await makePass();
    }
    // the pass of the current variant, its average and the copy to the canvas (the variant menu calls only this: scene and camera stay)
    async function makePass() {
    loading = true;
    await h.device.queue.onSubmittedWorkDone(); // the frame in flight may still use the old pass
    if (!splats) pass?.destroy(); // the marched pass is alive only while there are no splats
    if (!splats) bloomDirect?.destroy(); // and its bloom
    splats?.destroy();
    accum?.destroy();
    bloom?.destroy();

    // the marched pass (GM, GC): framebuffer, bindings and pipeline (shader compile)
    if (marched(variant)) pass = new GaussianVolumePass({
    device: h.device,
    width: SIZE,
    height: SIZE,
    format: "rgba8unorm", // same format as the harness, so the image is the same
    camera: h.camera,
    ...h.managers, // volumeManager, annotationManager, clippingPlaneManager
    renderingParameters: h.renderingParameters,
    extParameters: h.extParameters,
    field: field === "gaussian" ? { kind: "gaussian", scene: h.scene! } : { kind: "voxel" },
    });
    // splats (GSr re-fitted with 32 samples per gaussian, GSp plain): classify, light, sort and draw
    splats = marched(variant) ? undefined : new GaussianSplatPass({
    device: h.device,
    width: SIZE,
    height: SIZE,
    format: "rgba8unorm",
    camera: h.camera,
    ...h.managers,
    renderingParameters: h.renderingParameters,
    extParameters: h.extParameters,
    scene: h.scene!,
    options: { refitSamples: variant === "GSr" ? 32 : 0 },
    });
    classified = false; // a new splat pass must classify before its first draw

    // running average of the pass frames (rgba16float), restarted whenever the camera moves
    accum = new Accumulator(h.device, (splats ?? pass).framebuffer, SIZE, SIZE);
    // copies the averaged image to the canvas with one full-screen triangle
    composite = new FullscreenComposite(h.device, canvasFormat, accum.target);
    if (marched(variant)) direct = new FullscreenComposite(h.device, canvasFormat, pass.framebuffer);
    // with bloom: bright pass, blur in x and y, added onto the image (default settings, set by eye: guide, Q2)
    bloom = new BloomComposite(h.device, canvasFormat, accum.target);
    if (marched(variant)) bloomDirect = new BloomComposite(h.device, canvasFormat, pass.framebuffer);
    loading = false;
    }
    await loadScene();
    // random seed of the reference look: a new one every frame, so the frames differ and their average converges
    let seed = 0;

  // gpu stopwatch for the marched pass, only if the device has timestamp-query
  const timer = h.canTime ? new GpuTimer(h.device) : undefined;
  // stopwatches of the other passes, each writes its own median line in the terminal: light cache (GC)
  const where = () => `${preset.scene}, ${field}, ${variant}, ${look}, ramps ${rampSet}, skipping ${alternate ? "a/b" : skipping ? "on" : "off"}, moving ${moveRes} rate ${moveRate}`;
  const lightClock = h.canTime ? new PassClock(h.device, "light cache", MEDIAN_FRAMES, where) : undefined;
  // marched pass at half resolution, while the camera moves (the full-resolution one keeps its own code below)
  const halfClock = h.canTime ? new PassClock(h.device, "marched pass, half res", MEDIAN_FRAMES, where) : undefined;
  // bloom: the two blur passes (the addition onto the image is one more full-screen triangle, not timed)
  const bloomClock = h.canTime ? new PassClock(h.device, "bloom", MEDIAN_FRAMES, where) : undefined;
  // A3: the update of the visibility bits (one compute pass, only after loading or a ramp change)
  const bitsClock = h.canTime ? new PassClock(h.device, "cell bits", MEDIAN_FRAMES, where) : undefined;
  // A3, a/b (skipping menu): the marched pass with skipping off and on, frame by frame, each with its own stopwatch,
  // so both medians come from the same minutes and the same gpu temperature
  const abOffClock = h.canTime ? new PassClock(h.device, "marched pass, skipping off", MEDIAN_FRAMES, where) : undefined;
  const abOnClock = h.canTime ? new PassClock(h.device, "marched pass, skipping on", MEDIAN_FRAMES, where) : undefined;
  // the same for the light cache (GC) and the splat light, where occluderAt skips the empty cells (A3, block 5)
  const abLightOffClock = h.canTime ? new PassClock(h.device, "light cache, skipping off", MEDIAN_FRAMES, where) : undefined;
  const abLightOnClock = h.canTime ? new PassClock(h.device, "light cache, skipping on", MEDIAN_FRAMES, where) : undefined;
  const abSplatLightOffClock = h.canTime ? new PassClock(h.device, "splat light, skipping off", MEDIAN_FRAMES, where) : undefined;
  const abSplatLightOnClock = h.canTime ? new PassClock(h.device, "splat light, skipping on", MEDIAN_FRAMES, where) : undefined;
  // a/b pairs for the terminal lines: stage name, stopwatch with skipping off, stopwatch with skipping on
  const abPairs = [["marched pass", abOffClock, abOnClock], ["light cache", abLightOffClock, abLightOnClock], ["splat light", abSplatLightOffClock, abSplatLightOnClock]] as const;
  // the stopwatch of a stage for this frame: in a/b the one of this frame's setting, otherwise the usual one
  const pick = (usual: PassClock | undefined, off: PassClock | undefined, on: PassClock | undefined) => (alternate ? (skipping ? on : off) : usual);
  // splats: classify, light and draw on the gpu, the depth sort on the cpu
  const classifyClock = h.canTime ? new PassClock(h.device, "classify", MEDIAN_FRAMES, where) : undefined;
  const splatLightClock = h.canTime ? new PassClock(h.device, "splat light", MEDIAN_FRAMES, where) : undefined;
  const sortClock = h.canTime ? new PassClock(h.device, "sort", MEDIAN_FRAMES, where, "cpu") : undefined;
  const drawClock = h.canTime ? new PassClock(h.device, "draw", MEDIAN_FRAMES, where) : undefined;
  const splatClocks = [classifyClock, splatLightClock, sortClock, drawClock].filter((c) => c !== undefined);
  const clocks = [lightClock, halfClock, bloomClock, bitsClock, abOffClock, abOnClock, abLightOffClock, abLightOnClock, abSplatLightOffClock, abSplatLightOnClock, ...splatClocks].filter((c) => c !== undefined); // all of them, to reset them together
  const samples: number[] = []; // last MEDIAN_FRAMES pass times in ms
  let timedFrames = 0; // all timed frames so far, the first one included
  let frames = 0; // all drawn frames
  // redraw only when something changed: the camera tells us when it moves
  let dirty = true; // true at the start, the first frame must be drawn
  let measure = false; // measure menu: redraw every frame as if the camera moved
  let moveRes: "half" | "full" = "half"; // moving menu: resolution of the marched pass while the camera moves
  let moveRate = REST_RATE; // block 5c, moving rate menu: sample rate of the marched pass while the camera moves
  let accumHasMoving = false; // block 5c: the average holds a frame drawn at the moving rate (moving at full resolution)
  let useBloom = false; // bloom menu
  let skipping = true; // skipping menu (A3): skip the cells the ramps hide
  let alternate = false; // skipping menu "a/b": skipping takes turns off and on, frame by frame
  let abFrames = 0; // frames drawn in a/b, for the terminal line with both medians
  let lastMove = 0; // time of the last camera change (performance.now, ms)
  h.camera.observable.observe(() => {
    dirty = true;
    lastMove = performance.now();
  });

  // one frame at a time: true from submit until the gpu has finished that frame
  let inFlight = false;

  // the fast look ignores frameSeed (guide, Q1): its frames are all equal, so one frame is the final image
  // (reference, shaded and normals take a new seed every frame, so their frames are averaged)
  // splats do not average either (guide, A1 table: nothing changes, nothing to do)
  const accumFrames = () => (look !== "fast" && !splats ? ACCUM_FRAMES : 1);

  // one gpu time arrives: skip the first frame (shader compile) and negative values (counter reset)
  function record(ms: number) {
    timedFrames++;
    if (timedFrames === 1 || ms < 0) return;
    samples.push(ms);
    if (samples.length > MEDIAN_FRAMES) samples.shift(); // keep only the newest ones
    // every MEDIAN_FRAMES timed frames, one line in the terminal to copy the number
    if (timedFrames % MEDIAN_FRAMES === 1) {
      console.log(`viewer: ${preset.scene}, ${field}, ${variant}, ${look}, ramps ${rampSet}, skipping ${skipping ? "on" : "off"}, moving ${moveRes} rate ${moveRate}, marched pass ${median(samples).toFixed(2)} ms (gpu, median of ${samples.length} frames)`);
    }
  }

  // splats: classify once (after loading or a transfer function change), then light, sort and draw (guide, A1 table)
  // returns the stopwatches used, to read them after submit
  function drawSplats(encoder: GPUCommandEncoder, s: GaussianSplatPass) {
    const timed: PassClock[] = [];
    // one gpu stage, timed if its stopwatch is free
    const stage = (clock: PassClock | undefined, run: (timer?: GpuTimer) => void) => {
      const free = clock !== undefined && clock.ready;
      run(free ? clock.timer : undefined);
      if (free) {
        clock.timer.resolve(encoder);
        timed.push(clock);
      }
    };
    if (!classified) stage(classifyClock, (t) => s.classify(encoder, t)); // re-fit every gaussian to the classified field
    classified = true;
    stage(pick(splatLightClock, abSplatLightOffClock, abSplatLightOnClock), (t) => s.light(encoder, t)); // occlusion and shadow per splat (follows the camera)
    const t0 = performance.now();
    s.sort(); // depth order of the gaussians, nearest first, on the cpu
    sortClock?.add(performance.now() - t0);
    stage(drawClock, (t) => s.render(encoder, [0, 0, 0, 1], t)); // splats front to back, then resolve into the framebuffer
    return timed;
  }

  // one frame: the pass draws into its framebuffer, then the composite copies it to the canvas
  // low: the camera is moving, so the marched pass draws at half resolution and the frame goes straight to the canvas
  // moved: the camera is moving and the pass is the marched one, so it draws at the moving rate (block 5c)
  function frame(low: boolean, moved: boolean) {
    // block 5c: the sample rate of this frame (written to the gpu with the next pass, like frameSeed)
    h.renderingParameters.set({ sampleRate: moved ? moveRate : REST_RATE });
    // the marched pass and the canvas take the size of this frame (resize does nothing if the size is the same;
    // the canvas keeps its size on screen, the browser scales the half-size image up)
    const size = low ? SIZE / 2 : SIZE;
    if (!splats) pass.resize(size, size);
    if (canvas.width !== size) canvas.width = canvas.height = size;
    const encoder = h.device.createCommandEncoder();
    // new random numbers for this frame (ray jitter, occlusion and shadow samples)
    seed++;
    h.extParameters.set({ frameSeed: seed });

    // A3, a/b: this frame takes the other setting (off: every bit 1, written before this frame runs; on: the bits again)
    if (alternate) {
      skipping = !skipping;
      if (skipping) bitsDirty = true;
      else h.visibility?.disable();
    }
    // A3: visibility bits per cell, after loading or a ramp change (in measure mode every frame, to time them);
    // with skipping off they stay "all visible"
    const vis = bitsDirty && skipping ? h.visibility : undefined;
    const bitsTimed = vis !== undefined && bitsClock !== undefined && bitsClock.ready;
    vis?.update(encoder, bitsTimed ? bitsClock.timer : undefined);
    if (bitsTimed) bitsClock.timer.resolve(encoder);
    const report = vis !== undefined && !measure && !alternate; // diagnostic once per change: % of cells whose bits are 0
    const reportLabel = `${preset.scene}, ramps ${rampSet}`;
    bitsDirty = false;

    // GC: refill the light cache (occlusion and shadow per gaussian) at the first frame of every new average,
    // i.e. when the camera moved or the look or the scene changed; while the camera rests it stays as it is (guide, A1 table)
    const refill = variant === "GC" && accum.count === 0;
    const lightNow = pick(lightClock, abLightOffClock, abLightOnClock); // a/b: the stopwatch of this frame's setting
    const lightTimed = refill && lightNow !== undefined && lightNow.ready;
    if (refill) pass.updateLightCache(encoder, lightTimed ? lightNow.timer : undefined);
    if (lightTimed) lightNow.timer.resolve(encoder);

    // a/b: the full-size marched frame goes to the stopwatch of this frame's setting
    const abClock = alternate ? (skipping ? abOnClock : abOffClock) : undefined;
    const abTimed = !splats && !low && abClock !== undefined && abClock.ready;
    // time this frame only if the stopwatch is free (its read buffer is not busy)
    const timed = !alternate && !splats && !low && timer !== undefined && timer.ready;
    const halfTimed = low && halfClock !== undefined && halfClock.ready; // half-size frames have their own stopwatch
    // splats (GSr, GSp) draw with their own stopwatches, the marched pass (GM, GC) with this one
    const splatTimed = splats ? drawSplats(encoder, splats) : [];
    if (!splats) pass.render(encoder, [0, 0, 0, 1], timed ? timer : abTimed ? abClock.timer : halfTimed ? halfClock.timer : undefined);
    if (timed) timer.resolve(encoder); // copy the two timestamps to the read buffer
    if (abTimed) abClock.timer.resolve(encoder);
    if (halfTimed) halfClock.timer.resolve(encoder);
    // add this frame to the average (weight 1/n); not while moving
    if (!low) accum.add(encoder);
    if (!low && moved && moveRate !== REST_RATE) accumHasMoving = true; // block 5c: not to be kept once the camera rests
    // bloom: blur the image that goes to the canvas (the average, or the half-size frame while moving)
    const glow = useBloom ? (low ? bloomDirect : bloom) : undefined;
    const bloomTimed = glow !== undefined && bloomClock !== undefined && bloomClock.ready;
    glow?.prepare(encoder, bloomTimed ? bloomClock.timer : undefined);
    if (bloomTimed) bloomClock.timer.resolve(encoder);

    const screen = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: context.getCurrentTexture().createView(), // the canvas image of this frame
          clearValue: [0, 0, 0, 1],
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    (glow ?? (low ? direct : composite)).render(screen);
    screen.end();
    h.device.queue.submit([encoder.finish()]);
    // the next frame waits until the gpu has finished this one (no queue of old frames, no lag)
    inFlight = true;
    h.device.queue.onSubmittedWorkDone().then(() => {//waits till gpu is finished
      inFlight = false;
    });

    // the gpu time arrives later, when the gpu has finished this frame
    if (timed) timer.read().then(record).catch(() => {});
    if (abTimed) abClock.read();
    // a/b: every 2 x MEDIAN_FRAMES frames, one terminal line per timed stage with both medians and their ratio
    if (alternate && ++abFrames % (2 * MEDIAN_FRAMES) === 0) {
      for (const [stageName, offClock, onClock] of abPairs) {
        const off = offClock?.ms;
        const on = onClock?.ms;
        if (off !== undefined && on !== undefined) {
          console.log(`viewer: ${where()}, a/b ${stageName}: off ${off.toFixed(2)} ms, on ${on.toFixed(2)} ms, on/off ${(on / off).toFixed(3)} (${((on / off - 1) * 100).toFixed(1)} %)`);
        }
      }
    }
    if (lightTimed) lightNow.read();
    if (halfTimed) halfClock.read();
    if (bitsTimed) bitsClock.read();
    if (report) {
      vis.stats().then((st) => st && console.log(`viewer: ${reportLabel}, cell bits: visible = 0 in ${st.hiddenOccupied}% of the occupied cells (${st.hiddenAll}% of all), not empty = 0 in ${st.emptyOccupied}% of the occupied cells (${st.emptyAll}% of all); occupied ${st.occupied}% of all`)).catch(() => {});
    }
    if (bloomTimed) bloomClock.read();
    for (const c of splatTimed) c.read();

    frames++;
    // splats: in a/b the splat light shows its two stopwatches
    const splatText = (alternate ? [classifyClock, abSplatLightOffClock, abSplatLightOnClock, sortClock, drawClock] : splatClocks).filter((c) => c !== undefined).map((c) => c.text).join(", ");
    const time = splats ? splatText : alternate && abOffClock && abOnClock
      ? `${abOffClock.text}, ${abOnClock.text}`
      : samples.length
      ? `marched pass ${median(samples).toFixed(2)} ms (gpu, median of ${samples.length})`
      : timer ? "measuring…" : "no gpu timer (timestamp-query missing)";
    const lightText = alternate && abLightOffClock && abLightOnClock ? `${abLightOffClock.text}, ${abLightOnClock.text}` : lightClock?.text;
    const light = variant === "GC" && lightClock ? `, ${lightText}` : "";
    const half = !splats && moveRes === "half" && halfClock ? `, ${halfClock.text}` : "";
    const glowText = useBloom && bloomClock ? `, ${bloomClock.text}` : "";
    info.textContent = `viewer: ${gpu}, ${preset.scene} ${scene.count} gaussians, field ${field}, ${variant}, ${look}, ramps ${rampSet}, ${size} px, frame ${frames}, averaged ${accum.count}/${accumFrames()}, ${time}${light}${half}${glowText}`;
  }
  
  // runs at every screen refresh; draws if the camera moved or the average is not complete, and the gpu is free
  function tick() {
    if (measure) {
      dirty = true; // as if the camera moved: new frame, light cache (GC) again
      classified = false; // splats classify again too
      bitsDirty = true; // and the visibility bits
      lastMove = performance.now(); // and it counts as moving (half resolution if the moving menu says so)
    }
    // still moving: the camera changed less than MOVE_SETTLE_MS ago (a short pause in a drag is not a stop)
    const moving = performance.now() - lastMove < MOVE_SETTLE_MS;
    if (!loading && !lost && !inFlight && (dirty || (!moving && accum.count < accumFrames()))) {
      // the camera moved: start a new average; also (block 5c) when it stopped and the average holds a frame at the moving rate
      if (dirty || accumHasMoving) accum.reset();
      accumHasMoving = false;
      // moving rate and half resolution only while moving and only for the marched pass (the splat draw costs 1-3 ms at any size)
      const moved = dirty && moving && !splats;
      const low = moved && moveRes === "half";
      dirty = false; // cleared before drawing: a camera move during this frame sets it again
      frame(low, moved);
    }
    requestAnimationFrame(tick);
  }

  // side panel: scene (loads it again) and look (only a uniform, no reload)
  const panel = document.getElementById("panel")!;
  const sceneMenu = addSelect(panel, "scene", presets.map((p) => ({ value: p.scene, label: p.scene })), preset.scene, (value) => {
    preset = presets.find((p) => p.scene === value)!;
    if (!hasField(field)) field = "gaussian"; // the new scene lacks this voxel volume
    fieldMenu.value = field;
    updateFieldMenu();
    updateVariantMenu();
    rampSet = preset.defaultRamps; // the new scene has its own ramp sets
    setChoices(rampMenu, rampChoices(), rampSet);
    reload();
  });
  // variant: GM <-> GC changes only a uniform; to or from splats it builds the new pass (scene and camera stay)
  const variantMenu = addSelect(panel, "variant", [{ value: "GM", label: "GM: marched" }, { value: "GC", label: "GC: cached light" }, { value: "GSr", label: "GSr: splats refit" }, { value: "GSp", label: "GSp: splats plain" }], variant, (value) => {
    const before = variant;
    variant = value as "GM" | "GC" | "GSr" | "GSp";
    h.extParameters.set({ lightingMode: variant === "GC" ? LightingMode.Cached : LightingMode.PerSample });
    samples.length = 0; // the marched pass costs differently
    timedFrames = 0;
    clocks.forEach((c) => c.reset());
    updateFieldMenu(); // voxel fields only with GM
    dirty = true; // new image: new average (and GC fills its cache)
    // splats and the marched pass are different passes: build the new one (GM <-> GC only changes the uniform)
    if (!(marched(before) && marched(variant))) reload(makePass);
  });
  // light block 5: shaded and normals need the gradient of the Gaussian field (with a voxel field it is zero)
  const looks = [
    { value: "reference", label: "reference" },
    { value: "fast", label: "fast (cocryovis)" },
    { value: "shaded", label: "shaded (gaussians: light by the normal)" },
    { value: "normals", label: "normals (gaussians: a check)" },
  ];
  addSelect(panel, "look", looks, look, (value) => {
    look = value as Look;
    h.extParameters.set({ lookMode: LOOK_MODES[look] });
    samples.length = 0; // another look costs differently
    timedFrames = 0;
    clocks.forEach((c) => c.reset());
    dirty = true; // new image: start a new average
  });
  // ramps: the ramp sets of the preset, the default one marked; only the transfer functions change, no reload
  const rampChoices = () => Object.keys(preset.ramps).map((k) => ({ value: k, label: k === preset.defaultRamps ? `${k} (default)` : k }));
  const rampMenu = addSelect(panel, "ramps", rampChoices(), rampSet, (value) => {
    rampSet = value;
    h.setRamps(preset.ramps[rampSet]);
    samples.length = 0; // what is visible changes, and with it the cost
    timedFrames = 0;
    clocks.forEach((c) => c.reset());
    classified = false; // splats classify again (guide, A1 table: transfer function change)
    bitsDirty = true; // A3: the visibility bits depend on the ramps
    dirty = true; // new image: new average (and GC fills its cache)
  });
  // measure: every frame redraws and redoes every stage (light cache, classify) without moving the camera,
  // so each stopwatch gets its median at a fixed camera; the image does not average meanwhile
  addSelect(panel, "measure", [{ value: "off", label: "off" }, { value: "on", label: "on: every frame" }], "off", (value) => {
    measure = value === "on";
    samples.length = 0; // only times of measured frames
    timedFrames = 0;
    clocks.forEach((c) => c.reset());
  });
  // moving: resolution of the marched pass while the camera moves (guide, A1); at rest it is always full and averaged
  addSelect(panel, "moving", [{ value: "half", label: "half resolution" }, { value: "full", label: "full resolution" }], moveRes, (value) => {
    moveRes = value as "half" | "full";
    clocks.forEach((c) => c.reset()); // bloom costs differently at another size
  });
  // block 5c, moving rate: sample rate of the marched pass while the camera moves; at rest it is always REST_RATE (5)
  addSelect(panel, "moving rate", [{ value: String(REST_RATE), label: `${REST_RATE} (as at rest)` }, { value: "3", label: "3" }], String(moveRate), (value) => {
    moveRate = Number(value);
    samples.length = 0; // another rate costs differently
    timedFrames = 0;
    clocks.forEach((c) => c.reset());
    dirty = true;
  });
  // bloom: glow around bright parts, on the image shown; switching it starts a new average (like the look)
  addSelect(panel, "bloom", [{ value: "off", label: "off" }, { value: "on", label: "on" }], "off", (value) => {
    useBloom = value === "on";
    bloomClock?.reset();
    dirty = true;
  });
  // skipping (A3): off = every cell counts as visible, to compare times at the same camera; the image must not change.
  // a/b = off and on take turns frame by frame (with measure on and moving full): two medians from the same minutes
  addSelect(panel, "skipping", [{ value: "on", label: "on" }, { value: "off", label: "off" }, { value: "ab", label: "a/b: off and on in turns" }], "on", (value) => {
    alternate = value === "ab";
    skipping = value !== "off";
    abFrames = 0;
    if (skipping) bitsDirty = true;
    else h.visibility?.disable();
    samples.length = 0; // the other setting costs differently
    timedFrames = 0;
    clocks.forEach((c) => c.reset());
    dirty = true; // draw again with the new setting
  });
  // field: gaussians always; voxels only where this scene has them (greyed out otherwise)
  const hasField = (f: string) => f === "gaussian" || (f === "data" && !!preset.dataVolume) || (f === "fit" && !!preset.voxels);
  const fieldMenu = addSelect(panel, "field", [{ value: "gaussian", label: "gaussians" }, { value: "data", label: "voxels: data" }, { value: "fit", label: "voxels: of the gaussians" }], field, (value) => {
    field = value as "gaussian" | "data" | "fit";
    updateVariantMenu(); // GC and splats only on gaussians
    reload();
  });
  const updateFieldMenu = () => {
    for (const option of fieldMenu.options) option.disabled = !hasField(option.value) || (variant !== "GM" && option.value !== "gaussian");
  };
  updateFieldMenu();
  // GC and the splats live on the gaussians: greyed out on voxel fields
  const updateVariantMenu = () => {
    for (const option of variantMenu.options) option.disabled = option.value !== "GM" && field !== "gaussian";
  };
  updateVariantMenu();

  // loads the scene again with the current choices (camera back to the preset's), or only the pass (load = makePass);
  // the menus are off meanwhile
  function reload(load: () => Promise<void> = loadScene) {
    samples.length = 0; // times of the old setting do not count
    timedFrames = 0;
    clocks.forEach((c) => c.reset());
    sceneMenu.disabled = fieldMenu.disabled = variantMenu.disabled = true;
    load()
      .then(() => status(`viewer: ${gpu}, ${preset.scene} ${scene.count} gaussians, field ${field}, drawing…`))
      .catch((e) => (info.textContent = `ERROR: ${e instanceof Error ? e.message : e}`))
      .finally(() => (sceneMenu.disabled = fieldMenu.disabled = variantMenu.disabled = false));
  }

  status(`viewer: ${gpu}, ${preset.scene} ${scene.count} gaussians, drawing…`);
  requestAnimationFrame(tick);
}

main().catch(showError);
