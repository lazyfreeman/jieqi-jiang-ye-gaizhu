import { describe, expect, it } from 'vitest';
import { computeMoveDurationMs, sampleMoveAnimationFrame } from './moveAnimation';

describe('moveAnimation kinematics', () => {
  it('computes duration scaled by distance and clamped to [320, 480]', () => {
    const zero = computeMoveDurationMs({ row: 0, col: 0 }, { row: 0, col: 0 });
    const shortMove = computeMoveDurationMs({ row: 6, col: 0 }, { row: 5, col: 0 });
    const mediumMove = computeMoveDurationMs({ row: 9, col: 1 }, { row: 7, col: 2 });
    const longMove = computeMoveDurationMs({ row: 9, col: 0 }, { row: 0, col: 8 });

    expect(zero).toBe(320);
    expect(shortMove).toBeGreaterThan(320);
    expect(mediumMove).toBeGreaterThan(shortMove);
    expect(longMove).toBe(480);
  });

  it('starts resting at origin at t = 0', () => {
    const frame = sampleMoveAnimationFrame(0, { dx: 3, dy: -4, wasDark: true });
    expect(frame.travelT).toBe(0);
    expect(frame.lift).toBe(0);
    expect(frame.scale).toBe(1);
    expect(frame.flipDeg).toBe(0);
    expect(frame.impactReached).toBe(false);
    expect(frame.finished).toBe(false);
  });

  it('lifts piece vertically before horizontal travel at t = 0.08', () => {
    const frame = sampleMoveAnimationFrame(0.08, { dx: 3, dy: -4, wasDark: false });
    expect(frame.travelT).toBe(0);
    expect(frame.lift).toBeGreaterThan(0.5);
    expect(frame.scale).toBeGreaterThan(1.07);
    expect(frame.shadowOffsetYPct).toBeGreaterThan(15);
  });

  it('reaches high carry arc near mid-flight at t = 0.45', () => {
    const frame = sampleMoveAnimationFrame(0.45, { dx: 3, dy: -4, wasDark: true });
    expect(frame.travelT).toBeGreaterThanOrEqual(0.35);
    expect(frame.travelT).toBeLessThanOrEqual(0.65);
    expect(frame.lift).toBeGreaterThan(0.95);
    expect(frame.scale).toBeGreaterThan(1.13);
    expect(frame.flipDeg).toBeGreaterThan(0);
    expect(frame.flipDeg).toBeLessThan(180);
  });

  it('descends vertically onto target intersection at t = 0.86', () => {
    const frame = sampleMoveAnimationFrame(0.86, { dx: 3, dy: -4, wasDark: true });
    expect(frame.travelT).toBe(1);
    expect(frame.lift).toBeGreaterThan(0);
    expect(frame.lift).toBeLessThan(0.46);
    expect(frame.flipDeg).toBe(180);
  });

  it('triggers landing impact and tactile settle at t = 0.96', () => {
    const frame = sampleMoveAnimationFrame(0.96, { dx: 3, dy: -4, wasDark: false });
    expect(frame.impactReached).toBe(true);
    expect(frame.lift).toBe(0);
    expect(frame.scale).toBeLessThan(1);
    expect(frame.finished).toBe(false);
  });

  it('finishes cleanly at t = 1 for both dark and revealed pieces', () => {
    const darkEnd = sampleMoveAnimationFrame(1, { dx: 3, dy: -4, wasDark: true });
    expect(darkEnd.travelT).toBe(1);
    expect(darkEnd.lift).toBe(0);
    expect(darkEnd.scale).toBe(1);
    expect(darkEnd.flipDeg).toBe(180);
    expect(darkEnd.impactReached).toBe(true);
    expect(darkEnd.finished).toBe(true);

    const revealedEnd = sampleMoveAnimationFrame(1, { dx: 3, dy: -4, wasDark: false });
    expect(revealedEnd.flipDeg).toBe(0);
    expect(revealedEnd.finished).toBe(true);
  });
});
