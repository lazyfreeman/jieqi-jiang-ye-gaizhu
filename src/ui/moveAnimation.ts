import type { Coord } from '../engine/types';

export interface MoveAnimationFrame {
  travelT: number;
  lift: number;
  liftOffsetPct: number;
  scale: number;
  tiltDeg: number;
  flipDeg: number;
  shadowOffsetXPct: number;
  shadowOffsetYPct: number;
  shadowScale: number;
  shadowBlurPx: number;
  shadowOpacity: number;
  impactReached: boolean;
  finished: boolean;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function easeOutCubic(t: number): number {
  const inv = 1 - clamp01(t);
  return 1 - inv * inv * inv;
}

function easeInQuad(t: number): number {
  const clamped = clamp01(t);
  return clamped * clamped;
}

function easeInOutCubic(t: number): number {
  const clamped = clamp01(t);
  return clamped < 0.5
    ? 4 * clamped * clamped * clamped
    : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}

export function computeMoveDurationMs(from: Coord, to: Coord): number {
  const dist = Math.hypot(to.row - from.row, to.col - from.col);
  return Math.round(Math.min(480, Math.max(320, 320 + dist * 20)));
}

export function sampleMoveAnimationFrame(
  progress: number,
  opts: { dx: number; dy: number; wasDark: boolean }
): MoveAnimationFrame {
  const t = clamp01(progress);
  const dist = Math.hypot(opts.dx, opts.dy);

  let travelT = 0;
  let lift = 0;

  if (t < 0.1) {
    // 1. Lift straight up from the origin intersection
    travelT = 0;
    lift = easeOutCubic(t / 0.1) * 0.72;
  } else if (t < 0.84) {
    // 2. Carry across the board in a smooth arc
    const u = (t - 0.1) / 0.74;
    travelT = easeInOutCubic(u);
    lift = clamp01(0.72 * (1 - u) + 0.46 * u + 0.41 * Math.sin(u * Math.PI));
  } else if (t < 0.93) {
    // 3. Put down firmly onto the target intersection
    const v = (t - 0.84) / 0.09;
    travelT = 1;
    lift = 0.46 * (1 - easeInQuad(v));
  } else {
    // 4. Tactile wood landing settle
    travelT = 1;
    lift = 0;
  }

  const maxLiftPct = 28 + Math.min(dist, 6) * 2.5;
  const liftOffsetPct = lift * maxLiftPct;

  let scale = 1;
  if (t < 0.93) {
    scale = 1 + lift * 0.15;
  } else if (t < 1) {
    const s = (t - 0.93) / 0.07;
    scale = 1 - Math.sin(s * Math.PI) * 0.035;
  }

  const maxTilt = Math.max(-4.5, Math.min(4.5, opts.dx * 1.1));
  const tiltDeg =
    travelT <= 0 || travelT >= 1 ? 0 : Math.sin(travelT * Math.PI) * maxTilt;

  let flipDeg = 0;
  if (opts.wasDark) {
    if (t >= 0.86) {
      flipDeg = 180;
    } else if (t > 0.4) {
      flipDeg = easeInOutCubic((t - 0.4) / 0.46) * 180;
    }
  }

  return {
    travelT,
    lift,
    liftOffsetPct,
    scale,
    tiltDeg,
    flipDeg,
    shadowOffsetXPct: lift * 9,
    shadowOffsetYPct: 6 + lift * 28,
    shadowScale: 0.94 + lift * 0.14,
    shadowBlurPx: 3 + lift * 9,
    shadowOpacity: 0.38 - lift * 0.16,
    impactReached: t >= 0.9,
    finished: t >= 1,
  };
}
