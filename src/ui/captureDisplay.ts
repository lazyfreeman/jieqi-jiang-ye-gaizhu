import { oppositeSide } from '../engine/rules';
import type { GameMode, GameState, PieceType, Side } from '../engine/types';

export const CAPTURED_PIECE_ORDER: Record<PieceType, number> = {
  king: 0,
  chariot: 1,
  horse: 2,
  cannon: 3,
  elephant: 4,
  advisor: 5,
  soldier: 6,
};

export interface CapturedDisplayItem {
  kind: 'revealed' | 'hidden_dark';
  /** revealed 时为真实阵营；hidden_dark 时为 null（不泄漏信息） */
  owner: Side | null;
  /** revealed 时为真实兵种；hidden_dark 时为 null（不泄漏信息） */
  type: PieceType | null;
  /** hidden_dark 时为该暗子原本所在的公开半场 oppositeSide(capturerSide)；revealed 时为 null */
  darkSlotSide: Side | null;
  count: number;
  isJustCaptured: boolean;
}

export interface BuildCapturedDisplayOptions {
  capturerSide: Side;
  mode: GameMode;
  viewerSide: Side;
  animateLastMove: boolean;
}

export function buildCapturedDisplayItems(
  state: GameState,
  options: BuildCapturedDisplayOptions
): CapturedDisplayItem[] {
  const isOver = Boolean(state.winner || state.draw);
  const hideDarkIdentity =
    options.mode === 'online' && !isOver && options.capturerSide !== options.viewerSide;
  const justCapturedId = options.animateLastMove ? state.lastMove?.captured?.id ?? null : null;

  const groupedPieces = new Map<string, CapturedDisplayItem>();

  for (const move of state.history) {
    if (move.moverSide !== options.capturerSide || !move.captured) continue;
    const { id, owner, type, wasDark } = move.captured;
    const isJustCaptured = justCapturedId === id;

    if (hideDarkIdentity && wasDark) {
      const key = 'hidden_dark';
      const existing = groupedPieces.get(key);
      if (existing) {
        existing.count += 1;
        if (isJustCaptured) existing.isJustCaptured = true;
      } else {
        groupedPieces.set(key, {
          kind: 'hidden_dark',
          owner: null,
          type: null,
          darkSlotSide: oppositeSide(options.capturerSide),
          count: 1,
          isJustCaptured,
        });
      }
      continue;
    }

    const key = `${owner}:${type}`;
    const existing = groupedPieces.get(key);
    if (existing) {
      existing.count += 1;
      if (isJustCaptured) existing.isJustCaptured = true;
    } else {
      groupedPieces.set(key, {
        kind: 'revealed',
        owner,
        type,
        darkSlotSide: null,
        count: 1,
        isJustCaptured,
      });
    }
  }

  return Array.from(groupedPieces.values()).sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'revealed' ? -1 : 1;
    }
    if (a.kind === 'hidden_dark' && b.kind === 'hidden_dark') {
      return 0;
    }
    return (
      CAPTURED_PIECE_ORDER[a.type!] - CAPTURED_PIECE_ORDER[b.type!] ||
      (a.owner === b.owner ? 0 : a.owner === 'red' ? -1 : 1)
    );
  });
}
