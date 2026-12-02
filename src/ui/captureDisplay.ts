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
  /** 联机或人机进行中隐藏对手/AI所吃暗子真实身份，双人同屏及终局后全部显示 */
  kind: 'revealed' | 'hidden_dark';
  /** revealed 时为真实阵营；hidden_dark 时为 null（不泄漏信息） */
  owner: Side | null;
  /** revealed 时为真实兵种；hidden_dark 时为 null（不泄漏信息） */
  type: PieceType | null;
  /** hidden_dark 时为该暗子原本所在的公开半场（可能为己方或对方半场）；revealed 时为 null */
  darkSlotSide: Side | null;
  count: number;
  isJustCaptured: boolean;
  /** 是否包含该方上一次吃掉的棋子（双侧各自持续高亮，直到该方再次吃子） */
  isLastCaptured: boolean;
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
    (options.mode === 'online' || options.mode === 'pve') &&
    !isOver &&
    options.capturerSide !== options.viewerSide;
  const lastMoveCapturedId = state.lastMove?.captured?.id ?? null;
  let lastSideCapturedId: number | null = null;
  for (let i = state.history.length - 1; i >= 0; i -= 1) {
    const move = state.history[i];
    if (move.moverSide === options.capturerSide && move.captured) {
      lastSideCapturedId = move.captured.id;
      break;
    }
  }

  const groupedPieces = new Map<string, CapturedDisplayItem>();

  for (const move of state.history) {
    if (move.moverSide !== options.capturerSide || !move.captured) continue;
    const { id, owner, type, wasDark } = move.captured;
    const isLastCaptured = lastSideCapturedId === id;
    const isJustCaptured = options.animateLastMove && lastMoveCapturedId === id;

    if (hideDarkIdentity && wasDark) {
      const darkSlotSide = move.captured.slotSide ?? oppositeSide(options.capturerSide);
      const key = `hidden_dark:${darkSlotSide}`;
      const existing = groupedPieces.get(key);
      if (existing) {
        existing.count += 1;
        if (isLastCaptured) existing.isLastCaptured = true;
        if (isJustCaptured) existing.isJustCaptured = true;
      } else {
        groupedPieces.set(key, {
          kind: 'hidden_dark',
          owner: null,
          type: null,
          darkSlotSide,
          count: 1,
          isJustCaptured,
          isLastCaptured,
        });
      }
      continue;
    }

    const key = `${owner}:${type}`;
    const existing = groupedPieces.get(key);
    if (existing) {
      existing.count += 1;
      if (isLastCaptured) existing.isLastCaptured = true;
      if (isJustCaptured) existing.isJustCaptured = true;
    } else {
      groupedPieces.set(key, {
        kind: 'revealed',
        owner,
        type,
        darkSlotSide: null,
        count: 1,
        isJustCaptured,
        isLastCaptured,
      });
    }
  }

  return Array.from(groupedPieces.values()).sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'revealed' ? -1 : 1;
    }
    if (a.kind === 'hidden_dark' && b.kind === 'hidden_dark') {
      if (a.darkSlotSide === b.darkSlotSide) return 0;
      return a.darkSlotSide === 'red' ? -1 : 1;
    }
    return (
      CAPTURED_PIECE_ORDER[a.type!] - CAPTURED_PIECE_ORDER[b.type!] ||
      (a.owner === b.owner ? 0 : a.owner === 'red' ? -1 : 1)
    );
  });
}
