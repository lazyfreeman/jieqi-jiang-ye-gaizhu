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
        isLastCaptured: true,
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
        isLastCaptured: true,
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
        isLastCaptured: true,
      },
      {
        kind: 'revealed',
        owner: 'red',
        type: 'soldier',
        darkSlotSide: null,
        count: 1,
        isJustCaptured: false,
        isLastCaptured: false,
      },
      {
        kind: 'hidden_dark',
        owner: null,
        type: null,
        darkSlotSide: 'red',
        count: 1,
        isJustCaptured: false,
        isLastCaptured: false,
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

  it('hides AI dark captures in pve mode while showing player dark captures, and reveals AI dark captures after game end', () => {
    const ongoingState = makeStateWithCaptures([
      makeMoveRecord(1, 'red', { id: 50, owner: 'black', type: 'cannon', wasDark: true }),
      makeMoveRecord(2, 'black', { id: 51, owner: 'red', type: 'advisor', wasDark: true }),
    ]);

    const playerItems = buildCapturedDisplayItems(ongoingState, {
      capturerSide: 'red',
      mode: 'pve',
      viewerSide: 'red',
      animateLastMove: false,
    });
    expect(playerItems).toEqual([
      {
        kind: 'revealed',
        owner: 'black',
        type: 'cannon',
        darkSlotSide: null,
        count: 1,
        isJustCaptured: false,
        isLastCaptured: true,
      },
    ]);

    const aiItems = buildCapturedDisplayItems(ongoingState, {
      capturerSide: 'black',
      mode: 'pve',
      viewerSide: 'red',
      animateLastMove: false,
    });
    expect(aiItems).toEqual([
      {
        kind: 'hidden_dark',
        owner: null,
        type: null,
        darkSlotSide: 'red',
        count: 1,
        isJustCaptured: false,
        isLastCaptured: true,
      },
    ]);

    for (const endState of [
      makeStateWithCaptures(ongoingState.history, { winner: 'black' }),
      makeStateWithCaptures(ongoingState.history, { draw: true }),
    ]) {
      const endAiItems = buildCapturedDisplayItems(endState, {
        capturerSide: 'black',
        mode: 'pve',
        viewerSide: 'red',
        animateLastMove: false,
      });
      expect(endAiItems).toEqual([
        {
          kind: 'revealed',
          owner: 'red',
          type: 'advisor',
          darkSlotSide: null,
          count: 1,
          isJustCaptured: false,
          isLastCaptured: true,
        },
      ]);
    }
  });

  it('shows dark capture identities for both sides in pvp mode', () => {
    const state = makeStateWithCaptures([
      makeMoveRecord(1, 'black', { id: 52, owner: 'red', type: 'advisor', wasDark: true }),
    ]);

    const items = buildCapturedDisplayItems(state, {
      capturerSide: 'black',
      mode: 'pvp',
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
        isLastCaptured: true,
      },
    ]);
  });

  it('keeps isLastCaptured highlighted across quiet moves while only animating the actual capture move', () => {
    const captureState = makeStateWithCaptures([
      makeMoveRecord(1, 'red', { id: 61, owner: 'black', type: 'horse', wasDark: false }),
    ]);

    const duringReRender = buildCapturedDisplayItems(captureState, {
      capturerSide: 'red',
      mode: 'pve',
      viewerSide: 'red',
      animateLastMove: false,
    });
    expect(duringReRender[0].isLastCaptured).toBe(true);
    expect(duringReRender[0].isJustCaptured).toBe(false);

    const onCaptureMove = buildCapturedDisplayItems(captureState, {
      capturerSide: 'red',
      mode: 'pve',
      viewerSide: 'red',
      animateLastMove: true,
    });
    expect(onCaptureMove[0].isLastCaptured).toBe(true);
    expect(onCaptureMove[0].isJustCaptured).toBe(true);

    const quietNextMoveState = makeStateWithCaptures([
      makeMoveRecord(1, 'red', { id: 61, owner: 'black', type: 'horse', wasDark: false }),
      makeMoveRecord(2, 'black', null),
      makeMoveRecord(3, 'red', null),
    ]);
    const afterQuietMove = buildCapturedDisplayItems(quietNextMoveState, {
      capturerSide: 'red',
      mode: 'pve',
      viewerSide: 'red',
      animateLastMove: true,
    });
    expect(afterQuietMove[0].isLastCaptured).toBe(true);
    expect(afterQuietMove[0].isJustCaptured).toBe(false);
  });

  it('highlights each side own last captured piece independently and updates only that side on a new capture', () => {
    const state = makeStateWithCaptures([
      makeMoveRecord(1, 'red', { id: 71, owner: 'black', type: 'chariot', wasDark: false }),
      makeMoveRecord(2, 'black', { id: 72, owner: 'red', type: 'cannon', wasDark: false }),
    ]);

    const redItems = buildCapturedDisplayItems(state, {
      capturerSide: 'red',
      mode: 'pvp',
      viewerSide: 'red',
      animateLastMove: true,
    });
    const blackItems = buildCapturedDisplayItems(state, {
      capturerSide: 'black',
      mode: 'pvp',
      viewerSide: 'red',
      animateLastMove: true,
    });

    expect(redItems[0].isLastCaptured).toBe(true);
    expect(redItems[0].isJustCaptured).toBe(false);
    expect(blackItems[0].isLastCaptured).toBe(true);
    expect(blackItems[0].isJustCaptured).toBe(true);

    const nextCaptureState = makeStateWithCaptures([
      ...state.history,
      makeMoveRecord(3, 'red', { id: 73, owner: 'black', type: 'horse', wasDark: false }),
    ]);

    const updatedRedItems = buildCapturedDisplayItems(nextCaptureState, {
      capturerSide: 'red',
      mode: 'pvp',
      viewerSide: 'red',
      animateLastMove: true,
    });
    const updatedBlackItems = buildCapturedDisplayItems(nextCaptureState, {
      capturerSide: 'black',
      mode: 'pvp',
      viewerSide: 'red',
      animateLastMove: true,
    });

    expect(updatedRedItems.find((item) => item.type === 'chariot')?.isLastCaptured).toBe(false);
    expect(updatedRedItems.find((item) => item.type === 'chariot')?.isJustCaptured).toBe(false);
    expect(updatedRedItems.find((item) => item.type === 'horse')?.isLastCaptured).toBe(true);
    expect(updatedRedItems.find((item) => item.type === 'horse')?.isJustCaptured).toBe(true);
    expect(updatedBlackItems[0].isLastCaptured).toBe(true);
    expect(updatedBlackItems[0].isJustCaptured).toBe(false);
  });

  it('highlights opponent hidden_dark item without leaking identity when opponent last move captured a dark piece', () => {
    const state = makeStateWithCaptures([
      makeMoveRecord(1, 'black', { id: 81, owner: 'red', type: 'soldier', wasDark: false }),
      makeMoveRecord(2, 'black', { id: 82, owner: 'red', type: 'chariot', wasDark: true }),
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
        type: 'soldier',
        darkSlotSide: null,
        count: 1,
        isJustCaptured: false,
        isLastCaptured: false,
      },
      {
        kind: 'hidden_dark',
        owner: null,
        type: null,
        darkSlotSide: 'red',
        count: 1,
        isJustCaptured: false,
        isLastCaptured: true,
      },
    ]);
  });

  it('highlights grouped item when the latest capture joins an existing piece group', () => {
    const state = makeStateWithCaptures([
      makeMoveRecord(1, 'red', { id: 91, owner: 'black', type: 'soldier', wasDark: false }),
      makeMoveRecord(2, 'black', null),
      makeMoveRecord(3, 'red', { id: 92, owner: 'black', type: 'soldier', wasDark: false }),
    ]);

    const items = buildCapturedDisplayItems(state, {
      capturerSide: 'red',
      mode: 'pve',
      viewerSide: 'red',
      animateLastMove: false,
    });

    expect(items).toEqual([
      {
        kind: 'revealed',
        owner: 'black',
        type: 'soldier',
        darkSlotSide: null,
        count: 2,
        isJustCaptured: false,
        isLastCaptured: true,
      },
    ]);
  });

  it('separates opponent dark captures by slotSide in online mode when capturing both sides dark pieces', () => {
    const state = makeStateWithCaptures([
      makeMoveRecord(1, 'black', {
        id: 101,
        owner: 'red',
        type: 'horse',
        wasDark: true,
        slotSide: 'red',
      }),
      makeMoveRecord(2, 'black', {
        id: 102,
        owner: 'red',
        type: 'chariot',
        wasDark: true,
        slotSide: 'black',
      }),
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
        count: 1,
        isJustCaptured: false,
        isLastCaptured: false,
      },
      {
        kind: 'hidden_dark',
        owner: null,
        type: null,
        darkSlotSide: 'black',
        count: 1,
        isJustCaptured: true,
        isLastCaptured: true,
      },
    ]);
  });
});
