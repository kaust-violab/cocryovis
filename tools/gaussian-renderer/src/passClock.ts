// gpu stopwatch of one pass that keeps the median of its last times, for the passes added after the marched one
// (light cache now; splats and bloom later). the marched pass keeps its own code in viewer.ts

import { GpuTimer } from "@/renderer/gaussian/gpuTimer"; 

// middle value of a list (average of the two middle values if the count is even)
function median(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export class PassClock {
  readonly timer: GpuTimer; // goes into the pass: timestampWrites, then resolve(encoder)
  private readonly samples: number[] = []; // last `size` times in ms
  private timed = 0; // all times received so far, the first one included

  // name: how the pass appears on screen; size: frames in the median; where: scene and settings for the terminal line
  constructor(device: GPUDevice, readonly name: string, private readonly size: number, private readonly where: () => string) {
    this.timer = new GpuTimer(device);
  }

  // the stopwatch is free (its read buffer is not busy): this frame can be timed
  get ready() {
    return this.timer.ready;
  }

  // call after submit: the time arrives when the gpu has finished; skips the first one (shader compile) and negative ones (counter reset)
  read() {
    this.timer
      .read()
      .then((ms) => {
        this.timed++;
        if (this.timed === 1 || ms < 0) return;
        this.samples.push(ms);
        if (this.samples.length > this.size) this.samples.shift(); // keep only the newest ones
        // every `size` times, one line in the terminal to copy the number
        if (this.timed % this.size === 1) console.log(`viewer: ${this.where()}, ${this.text}`);
      })
      .catch(() => {});
  }

  // times of an old setting do not count
  reset() {
    this.samples.length = 0;
    this.timed = 0;
  }

  // for the status line
  get text() {
    return this.samples.length
      ? `${this.name} ${median(this.samples).toFixed(2)} ms (gpu, median of ${this.samples.length})`
      : `${this.name} measuring…`;
  }
}