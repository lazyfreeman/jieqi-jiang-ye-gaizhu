import { describe, expect, it } from 'vitest';
import { createInitialStateFromSeed } from '../engine/rules';
import type { CapturedSummary, GameState, MoveRecord, PieceType, Side } from '../engine/types';
import { buildCapturedDisplayItems } from './captureDisplay';

function makeMoveRecord(
  moveNumber: number,
  moverSide: Side,
  captured: CapturedSummary | null
): MoveRecord {
  return {
    moveNumber,
    from: { row: 0, col: 0 },
    to: { row: 1, col: 0 },
    moverSide,
    pieceId: moveNumber,
    wasDark: false,
    slotType: 'chariot',
    revealedOwner: moverSide,
    revealedType: 'chariot',
    betrayal: false,
    spawnedPalaceFor: null,
    captured,
    flyingGeneral: false,
    gaveCheck: false,
    chaseTargets: [],
    notation: `m${moveNumber}`,
  };
}

function makeStateWithCaptures(
  moves: MoveRecord[],
  overrides: Partial<Pick<GameState, 'winner' | 'draw'>> = {}
): GameState {
  const base = createInitialStateFromSeed(42);
  return {
    ...base,
    history: moves,
    lastMove: moves.length > 0 ? moves[moves.length - 1] : null,
    moveCount: moves.length,
    winner: overrides.winner ?? null,
    draw: overrides.draw ?? false,
  };
}

describe('buildCapturedDisplayItems', () => {
  it('shows real identity when local player captures a dark piece in online mode', () => {
    const state = makeStateWithCaptures([
      makeMoveRecord(1, 'red', { id: 10, owner: 'black', type: 'chariot', wasDark: true }),
    ]);

    const items = buildCapturedDisplayItems(state, {
      capturerSide: 'red',
      mode: 'online',
      viewerSide: 'red',
      animateLastMove: true,
    });

    expect(items).toEqual([
      {
        kind: 'revealed',
        owner: 'black',
        type: 'chariot',
        darkSlotSide: null,
        count: 1,
        isJustCaptured: true,
      },
    ]);
  });

  it('hides dark capture identity and merges multiple dark captures when opponent captures in online mode', () => {
    const state = makeStateWithCaptures([
      makeMoveRecord(1, 'black', { id: 21, owner: 'red', type: 'chariot', wasDark: true }),
      makeMoveRecord(2, 'black', { id: 22, owner: 'black', type: 'horse', wasDark: true }),
    ]);

    const items = buildCapturedDisplayItems(state, {
      capturerSide: 'black',
      mode: 'online',
      viewerSide: 'red',
      animateLastMove: true,
    });

    expect(items).toEqual([
      {
        kind: 'hidden_dark',
        owner: null,
        type: null,
        darkSlotSide: 'red',
        count: 2,
        isJustCaptured: true,
      },
    ]);
  });

  it('keeps opponent revealed captures visible and places hidden_dark at the end in online mode', () => {
    const state = makeStateWithCaptures([
      makeMoveRecord(1, 'black', { id: 31, owner: 'red', type: 'soldier', wasDark: false }),
      makeMoveRecord(2, 'black', { id: 32, owner: 'red', type: 'chariot', wasDark: true }),
      makeMoveRecord(3, 'black', { id: 33, owner: 'red', type: 'cannon', wasDark: false }),
    ]);

    const items = buildCapturedDisplayItems(state, {
      capturerSide: 'black',
      mode: 'online',
      viewerSide: 'red',
      animateLastMove: false,
    });

    expect(items).toEqual([
      {
        kind: 'revealed',
        owner: 'red',
        type: 'cannon',
        darkSlotSide: null,
        count: 1,
        isJustCaptured: false,
      },
      {
        kind: 'revealed',
        owner: 'red',
        type: 'soldier',
        darkSlotSide: null,
        count: 1,
        isJustCaptured: false,
      },
      {
        kind: 'hidden_dark',
        owner: null,
        type: null,
        darkSlotSide: 'red',
        count: 1,
        isJustCaptured: false,
      },
    ]);
  });

  it('reveals opponent dark captures once the online game ends (winner or draw)', () => {
    const moves = [
      makeMoveRecord(1, 'black', { id: 41, owner: 'red', type: 'king', wasDark: true }),
      makeMoveRecord(2, 'black', { id: 42, owner: 'red', type: 'horse', wasDark: true }),
    ];

    const winState = makeStateWithCaptures(moves, { winner: 'black' });
    const drawState = makeStateWithCaptures(moves, { draw: true });

    const expected: Array<{ owner: Side; type: PieceType }> = [
      { owner: 'red', type: 'king' },
      { owner: 'red', type: 'horse' },
    ];

    for (const endState of [winState, drawState]) {
      const items = buildCapturedDisplayItems(endState, {
        capturerSide: 'black',
        mode: 'online',
        viewerSide: 'red',
        animateLastMove: false,
      });
      expect(items.map((item) => ({ owner: item.owner, type: item.type }))).toEqual(expected);
      expect(items.every((item) => item.kind === 'revealed')).toBe(true);
    }
  });

  it('shows dark capture identities for both sides in pve and pvp modes', () => {
    const state = makeStateWithCaptures([
      makeMoveRecord(1, 'black', { id: 51, owner: 'red', type: 'advisor', wasDark: true }),
    ]);

    for (const mode of ['pve', 'pvp'] as const) {
      const items = buildCapturedDisplayItems(state, {
        capturerSide: 'black',
        mode,
        viewerSide: 'red',
        animateLastMove: false,
      });
      expect(items).toEqual([
        {
          kind: 'revealed',
          owner: 'red',
          type: 'advisor',
          darkSlotSide: null,
          count: 1,
          isJustCaptured: false,
        },
      ]);
    }
  });
});
