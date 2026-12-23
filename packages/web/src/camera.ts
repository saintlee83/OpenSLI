import type { FrameSource, Landmark, SignFrame } from "@opensli/core";

/** The MediaPipe Holistic build this package is written against; its assets must be the same build. */
export const HOLISTIC_VERSION = "0.5.1675471629";

export interface HolisticCameraOptions {
  /**
   * Where the Holistic model files (.wasm, .tflite, .binarypb, .data) are served from. The
   * default loads them from the jsDelivr CDN; to keep every request on your own origin, copy
   * `node_modules/@mediapipe/holistic/` there and return its URL.
   */
  locateFile?: (file: string) => string;
  /** 0 fast, 1 balanced (default; what the recognition models were trained on), 2 accurate */
  modelComplexity?: 0 | 1 | 2;
  /** requested camera size; the camera may deliver another, see `width` / `height` after start */
  video?: { width?: number; height?: number; deviceId?: string; facingMode?: "user" | "environment" };
  /** use this element for the preview instead of creating one */
  videoElement?: HTMLVideoElement;
}

interface MPLandmark {
  x: number;
  y: number;
  z: number;
  visibility?: number;
}
interface MPResults {
  /** the canvas the graph runs on */
  image?: unknown;
  poseLandmarks?: MPLandmark[];
  faceLandmarks?: MPLandmark[];
  leftHandLandmarks?: MPLandmark[];
  rightHandLandmarks?: MPLandmark[];
}
interface MPHolistic {
  setOptions(options: Record<string, unknown>): void;
  onResults(cb: (results: MPResults) => void): void;
  initialize(): Promise<void>;
  send(input: { image: HTMLVideoElement }): Promise<void>;
  close(): Promise<void>;
}
type HolisticCtor = new (config: { locateFile: (file: string) => string }) => MPHolistic;

/** the landmark model is taken to be broken after this many frames in a row failed */
const MAX_FAILED_FRAMES = 15;

const named = (name: string, message: string) => Object.assign(new Error(message), { name });

const points = (ls: MPLandmark[] | undefined, visibility: boolean): Landmark[] | undefined =>
  ls && ls.length > 0 ? ls.map((l) => (visibility ? [l.x, l.y, l.z, l.visibility ?? 1] : [l.x, l.y, l.z])) : undefined;

/** MediaPipe results → an OpenSLI frame. Holistic's left / right are already the signer's own. */
export function resultsToFrame(results: MPResults, t: number): SignFrame {
  const frame: SignFrame = { t };
  const pose = points(results.poseLandmarks, true);
  const leftHand = points(results.leftHandLandmarks, false);
  const rightHand = points(results.rightHandLandmarks, false);
  const face = points(results.faceLandmarks, false);
  if (pose) frame.pose = pose;
  if (leftHand) frame.leftHand = leftHand;
  if (rightHand) frame.rightHand = rightHand;
  if (face) frame.face = face;
  return frame;
}

async function loadHolistic(): Promise<HolisticCtor> {
  // the package is a UMD bundle: depending on the bundler the class is a named export, hangs off
  // `default`, or was attached to the global object
  const mod = (await import("@mediapipe/holistic")) as unknown as Record<string, unknown>;
  const ctor =
    mod.Holistic ?? (mod.default as Record<string, unknown> | undefined)?.Holistic ?? (globalThis as Record<string, unknown>).Holistic;
  if (typeof ctor !== "function") throw new Error("@mediapipe/holistic did not provide a Holistic class");
  return ctor as HolisticCtor;
}

/**
 * The device camera as a source of landmark frames. Video stays in the page: each camera frame
 * is run through MediaPipe Holistic here and only the landmarks are handed on.
 */
export class HolisticCamera implements FrameSource {
  width = 1280;
  height = 720;
  /** the live preview; attach it to the page to show the signer themselves */
  readonly video: HTMLVideoElement;
  private listeners = new Set<(frame: SignFrame) => void>();
  private errorListeners = new Set<(error: Error) => void>();
  private holistic: MPHolistic | null = null;
  /** the model loading, kept apart from the camera so a denied camera does not orphan it */
  private loading: Promise<MPHolistic> | null = null;
  private stream: MediaStream | null = null;
  private running = false;
  private busy = false;
  private failedFrames = 0;
  private pendingTime = 0;
  private cancelLoop: (() => void) | null = null;
  private starting: Promise<void> | null = null;
  private stopRequested = false;

  constructor(private readonly options: HolisticCameraOptions = {}) {
    this.video = options.videoElement ?? document.createElement("video");
    this.video.playsInline = true;
    this.video.muted = true;
  }

  get active(): boolean {
    return this.running;
  }

  /** `onError` is called when the camera or the landmark model stops working; the camera is off then. */
  subscribe(listener: (frame: SignFrame) => void, onError?: (error: Error) => void): () => void {
    this.listeners.add(listener);
    if (onError) this.errorListeners.add(onError);
    return () => {
      this.listeners.delete(listener);
      if (onError) this.errorListeners.delete(onError);
    };
  }

  private fail(error: Error): void {
    if (!this.running) return;
    this.stop();
    for (const l of [...this.errorListeners]) l(error);
  }

  /** The model is let go, so that the next start() loads a working one. */
  private modelFailed(holistic: MPHolistic): void {
    if (this.holistic !== holistic) return; // let go already
    this.holistic = null;
    this.loading = null;
    void holistic.close().catch(() => {});
    this.fail(named("LandmarkError", "Hand tracking stopped working. Start again to reload it."));
  }

  start(): Promise<void> {
    if (this.running) return Promise.resolve();
    this.stopRequested = false;
    this.starting ??= this.open().finally(() => (this.starting = null));
    return this.starting;
  }

  private async open(): Promise<void> {
    const v = this.options.video ?? {};
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("This page cannot use the camera (it needs HTTPS or localhost).");
    }
    const camera = navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        width: { ideal: v.width ?? 1280 },
        height: { ideal: v.height ?? 720 },
        frameRate: { ideal: 30 },
        ...(v.deviceId ? { deviceId: { exact: v.deviceId } } : { facingMode: v.facingMode ?? "user" }),
      },
    });
    let stream: MediaStream;
    try {
      this.loading ??= this.createHolistic().then(
        (h) => (this.holistic = h),
        (e: unknown) => {
          this.loading = null; // let the next start() try again
          throw e;
        },
      );
      [stream] = await Promise.all([camera, this.loading]);
    } catch (e) {
      // the model failed to load but the camera may have opened: do not leave it on
      camera.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
      throw e;
    }
    if (this.stopRequested) {
      // stopped while the camera was opening
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.stream = stream;
    // fired when the camera goes away or its permission is withdrawn, not by our own stop()
    stream.getVideoTracks()[0]?.addEventListener("ended", () => {
      if (this.stream === stream) this.fail(named("CameraLostError", "The camera was disconnected."));
    });
    this.video.srcObject = stream;
    try {
      await this.video.play();
    } catch (e) {
      this.stop();
      throw e;
    }
    this.width = this.video.videoWidth || this.width;
    this.height = this.video.videoHeight || this.height;
    this.running = true;
    this.failedFrames = 0;
    this.loop();
  }

  private async createHolistic(): Promise<MPHolistic> {
    const Holistic = await loadHolistic();
    const locateFile =
      this.options.locateFile ?? ((file: string) => `https://cdn.jsdelivr.net/npm/@mediapipe/holistic@${HOLISTIC_VERSION}/${file}`);
    const holistic = new Holistic({ locateFile });
    holistic.setOptions({ modelComplexity: this.options.modelComplexity ?? 1, enableSegmentation: false });
    let canvas: unknown;
    holistic.onResults((results) => {
      if (results.image !== canvas && results.image instanceof HTMLCanvasElement) {
        canvas = results.image;
        // without its GPU context the graph runs on and just never finds anyone; only this tells
        results.image.addEventListener("webglcontextlost", () => this.modelFailed(holistic));
      }
      const frame = resultsToFrame(results, this.pendingTime);
      for (const l of this.listeners) l(frame);
    });
    await holistic.initialize();
    return holistic;
  }

  /** One Holistic pass per camera frame — not per display frame, which would read frames twice. */
  private loop(): void {
    const video = this.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (now: number, meta: { captureTime?: number; expectedDisplayTime?: number }) => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };
    const process = (t: number) => {
      const holistic = this.holistic;
      if (!this.running || this.busy || !holistic) return;
      this.busy = true;
      this.pendingTime = t;
      holistic
        .send({ image: this.video })
        .then(
          () => (this.failedFrames = 0),
          () => {
            if (this.running && ++this.failedFrames >= MAX_FAILED_FRAMES) this.modelFailed(holistic);
          },
        )
        .finally(() => (this.busy = false));
    };
    if (video.requestVideoFrameCallback) {
      let id = 0;
      const tick = (now: number, meta: { captureTime?: number; expectedDisplayTime?: number }) => {
        if (!this.running) return;
        process(meta.captureTime ?? meta.expectedDisplayTime ?? now);
        id = video.requestVideoFrameCallback!(tick);
      };
      id = video.requestVideoFrameCallback(tick);
      this.cancelLoop = () => video.cancelVideoFrameCallback?.(id);
    } else {
      let id = 0;
      let last = -1;
      const tick = (now: number) => {
        if (!this.running) return;
        if (this.video.currentTime !== last) {
          last = this.video.currentTime;
          process(now);
        }
        id = requestAnimationFrame(tick);
      };
      id = requestAnimationFrame(tick);
      this.cancelLoop = () => cancelAnimationFrame(id);
    }
  }

  /** Turn the camera off. The loaded model is kept, so starting again is quick. */
  stop(): void {
    this.stopRequested = true;
    this.running = false;
    this.cancelLoop?.();
    this.cancelLoop = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  /** Turn the camera off and free the model. */
  async dispose(): Promise<void> {
    this.stop();
    this.listeners.clear();
    this.errorListeners.clear();
    // a model still loading is closed once it is there
    const holistic = this.holistic ?? (await this.loading?.catch(() => null));
    this.loading = null;
    this.holistic = null;
    await holistic?.close().catch(() => {});
    this.video.remove();
  }
}
