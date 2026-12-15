import type { FrameSource } from "./recognition.js";
import type { SignCapture, SignFrame } from "./types.js";

export interface ReplayOptions {
  /** play at the speed it was captured (default); false delivers every frame at once */
  realtime?: boolean;
  /** start over when the capture ends */
  loop?: boolean;
}

/**
 * A capture played back as if it were the camera: for demonstrations, for reading a recording,
 * and for trying an engine on the same signing twice. Frame times are shifted so that they keep
 * increasing across loops.
 */
export class ReplaySource implements FrameSource {
  readonly width: number;
  readonly height: number;
  private listeners = new Set<(frame: SignFrame) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly capture: SignCapture,
    private readonly options: ReplayOptions = {},
  ) {
    this.width = capture.width;
    this.height = capture.height;
  }

  subscribe(listener: (frame: SignFrame) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const frames = this.capture.frames;
    if (frames.length === 0) return;
    const first = frames[0]!.t;
    const span = frames[frames.length - 1]!.t - first + 33;
    const deliver = (i: number, lap: number) => {
      const frame = frames[i]!;
      const out = { ...frame, t: frame.t - first + lap * span };
      for (const l of this.listeners) l(out);
    };
    if (this.options.realtime === false) {
      // let the caller subscribe first
      this.timer = setTimeout(() => {
        for (let i = 0; i < frames.length && this.running; i++) deliver(i, 0);
      }, 0);
      return;
    }
    const began = Date.now();
    let i = 0;
    let lap = 0;
    const tick = () => {
      if (!this.running) return;
      const now = Date.now() - began;
      while (i < frames.length && frames[i]!.t - first + lap * span <= now) deliver(i++, lap);
      if (i >= frames.length) {
        if (!this.options.loop) return;
        i = 0;
        lap++;
      }
      this.timer = setTimeout(tick, 15);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
