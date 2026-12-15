import { HAND_BONES, type Landmark, type SignClip, type SignFrame, type SignRenderer } from "@opensli/core";

export interface SkeletonStyle {
  /** body and arms */
  body: string;
  leftHand: string;
  rightHand: string;
  face: string;
  /** line width as a fraction of the canvas height */
  lineWidth: number;
  /** flip horizontally: a live preview reads like a mirror, sign output does not */
  mirror: boolean;
}

export const DEFAULT_SKELETON_STYLE: SkeletonStyle = {
  body: "#64748b",
  leftHand: "#d97706",
  rightHand: "#2563eb",
  face: "#94a3b8",
  lineWidth: 0.008,
  mirror: false,
};

/** upper-body bones of the 33-point pose (legs are left out: signing happens above the hips) */
const BODY_BONES: readonly [number, number][] = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24],
];
const MIN_VISIBILITY = 0.3;

interface View {
  /** frame coordinates [x0, y0] .. [x0 + w, y0 + h] are fitted into the canvas */
  x0: number;
  y0: number;
  w: number;
  h: number;
  aspect: number;
}

const FULL: View = { x0: 0, y0: 0, w: 1, h: 1, aspect: 1 };

function bounds(clip: SignClip): View {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (ls?: Landmark[], visibility = false) => {
    for (const l of ls ?? []) {
      if (visibility && (l[3] ?? 1) < MIN_VISIBILITY) continue;
      minX = Math.min(minX, l[0]!);
      maxX = Math.max(maxX, l[0]!);
      minY = Math.min(minY, l[1]!);
      maxY = Math.max(maxY, l[1]!);
    }
  };
  for (const f of clip.frames) {
    add(f.leftHand);
    add(f.rightHand);
    // hips and legs are not drawn, so they should not make room for themselves
    add(f.pose?.slice(0, 23), true);
    add(f.face);
  }
  if (!Number.isFinite(minX)) return { ...FULL, aspect: clip.aspect };
  const pad = 0.08 * Math.max(maxX - minX, maxY - minY);
  return { x0: minX - pad, y0: minY - pad, w: maxX - minX + 2 * pad, h: maxY - minY + 2 * pad, aspect: clip.aspect };
}

/**
 * Draws frames as a stick figure on a canvas: a renderer anyone can run, with no avatar and no
 * assets. It shows exactly what the frames contain, which also makes it the debugging view.
 */
export class SkeletonRenderer implements SignRenderer {
  readonly style: SkeletonStyle;
  private view: View = FULL;

  constructor(
    readonly canvas: HTMLCanvasElement,
    style: Partial<SkeletonStyle> = {},
  ) {
    this.style = { ...DEFAULT_SKELETON_STYLE, ...style };
  }

  /** Fit the view to everything a clip will show, so the figure does not jump between frames. */
  prepare(clip: SignClip): void {
    this.view = bounds(clip);
  }

  /** Show the whole camera frame (for live previews). `aspect` is frame width / height. */
  showFullFrame(aspect: number): void {
    this.view = { ...FULL, aspect };
  }

  clear(): void {
    const ctx = this.canvas.getContext("2d");
    ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  render(frame: SignFrame): void {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    const { width: cw, height: ch } = this.canvas;
    ctx.clearRect(0, 0, cw, ch);
    const v = this.view;
    // fit the view box into the canvas, keeping the frame's proportions
    const vw = v.w * v.aspect;
    const scale = Math.min(cw / vw, ch / v.h);
    const ox = (cw - vw * scale) / 2;
    const oy = (ch - v.h * scale) / 2;
    const s = this.style;
    const px = (l: Landmark): [number, number] => {
      const x = ox + (l[0]! - v.x0) * v.aspect * scale;
      return [s.mirror ? cw - x : x, oy + (l[1]! - v.y0) * scale];
    };
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const line = Math.max(1.5, s.lineWidth * ch);

    const bones = (ls: Landmark[], pairs: readonly [number, number][], color: string, width: number, visibility = false) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      for (const [a, b] of pairs) {
        const p = ls[a];
        const q = ls[b];
        if (!p || !q) continue;
        if (visibility && ((p[3] ?? 1) < MIN_VISIBILITY || (q[3] ?? 1) < MIN_VISIBILITY)) continue;
        const [x1, y1] = px(p);
        const [x2, y2] = px(q);
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
      }
      ctx.stroke();
    };

    if (frame.face) {
      ctx.fillStyle = s.face;
      const r = Math.max(0.8, line * 0.28);
      for (const l of frame.face) {
        const [x, y] = px(l);
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    if (frame.pose) {
      bones(frame.pose, BODY_BONES, s.body, line * 1.6, true);
      // a head when there is no face to show where it is
      const nose = frame.pose[0];
      const ls = frame.pose[11];
      const rs = frame.pose[12];
      if (!frame.face && nose && ls && rs && (nose[3] ?? 1) >= MIN_VISIBILITY) {
        const [x, y] = px(nose);
        const [ax] = px(ls);
        const [bx] = px(rs);
        ctx.strokeStyle = s.body;
        ctx.lineWidth = line * 1.6;
        ctx.beginPath();
        ctx.arc(x, y, Math.abs(ax - bx) * 0.3, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    for (const [hand, color] of [[frame.leftHand, s.leftHand], [frame.rightHand, s.rightHand]] as const) {
      if (!hand) continue;
      bones(hand, HAND_BONES, color, line);
      ctx.fillStyle = color;
      for (const l of hand) {
        const [x, y] = px(l);
        ctx.beginPath();
        ctx.arc(x, y, line * 0.75, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}
