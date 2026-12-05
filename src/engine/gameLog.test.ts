import { describe, expect, it } from 'vitest';
import {
  REPLAY_JSON_BEGIN,
  REPLAY_JSON_END,
  buildGameLogFilename,
  buildGameLogText,
  parseReplayPayloadFromLog,
  replayFromPayload,
} from './gameLog';
import { applyMove, createInitialState, getAllLegalMoves, positionKey } from './rules';
import type { GameState } from './types';

function makeSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe('gameLog', () => {
  it('generates readable diagnostic log and round-trip replays exact game state', () => {
    const initial = createInitialState(makeSeededRng(20261130));
    let state: GameState = initial;

    // 模拟走 8 步
    for (let i = 0; i < 8; i++) {
      if (state.winner || state.draw) break;
      const legal = getAllLegalMoves(state, state.turn);
      expect(legal.length).toBeGreaterThan(0);
      const chosen = legal[i % legal.length];
      state = applyMove(state, chosen.from, chosen.to);
    }

    const logText = buildGameLogText(initial, state, {
      mode: 'pve',
      difficulty: 'hard',
      humanSide: 'red',
      startedAt: '2026-11-30T10:00:00.000Z',
      exportedAt: '2026-11-30T10:05:00.000Z',
    });

    expect(logText).toContain('动态九宫揭棋 · 对局调试日志');
    expect(logText).toContain('人机对战 (玩家执红, AI难度: 高手)');
    expect(logText).toContain('1. 胜负判定与盘面诊断');
    expect(logText).toContain('2. 当前盘面快照');
    expect(logText).toContain('3. 走子记录');
    expect(logText).toContain('4. 开局 32 子初始暗子布局');
    expect(logText).toContain(REPLAY_JSON_BEGIN);
    expect(logText).toContain(REPLAY_JSON_END);

    // 解析 JSON 并从初始 32 子完整重放，验证 100% 复现终态
    const payload = parseReplayPayloadFromLog(logText);
    expect(payload.initialPieces).toHaveLength(32);
    expect(payload.moves).toHaveLength(state.moveCount);

    const replayed = replayFromPayload(payload);
    expect(replayed.moveCount).toBe(state.moveCount);
    expect(replayed.winner).toBe(state.winner);
    expect(replayed.winReason).toBe(state.winReason);
    expect(replayed.draw).toBe(state.draw);
    expect(replayed.drawReason).toBe(state.drawReason);
    expect(positionKey(replayed)).toBe(positionKey(state));
  });

  it('includes legal move diagnostics even after game has ended', () => {
    // 构造一个红方暗炮直接盲吃黑方暗将的局面
    const initial = createInitialState(makeSeededRng(42));
    // 将红炮位 (7,1) 设为红炮，黑炮位 (2,1) 设为黑将，且确保 (7,1) 和 (2,1) 之间只有一枚炮架
    const redCannon = initial.board[7][1]!;
    const blackKingSlot = initial.board[2][1]!;
    // 交换真实身份以保持 32 子完整
    for (let r = 0; r < 10; r++) {
      for (let c = 0; c < 9; c++) {
        const p = initial.board[r][c];
        if (p && p.owner === 'black' && p.type === 'king') {
          p.owner = blackKingSlot.owner;
          p.type = blackKingSlot.type;
        }
      }
    }
    blackKingSlot.owner = 'black';
    blackKingSlot.type = 'king';
    redCannon.owner = 'red';
    redCannon.type = 'cannon';

    // 红方暗炮位 (7,1) 隔着 (6,1)? 不，(6,1)为空，(3,1)为空，(0,1)黑马、(2,1)黑炮...
    // 中间行 6,5,4,3 在 col=1 都是空的；改用 col=0 的红兵位(6,0)吃不到，直接让 (7,1) 先不动，测 (0,0)/(9,0) 车？
    // 更简单：用 (7,1) 炮打 (0,1) 黑马位（中间隔着 (2,1) 一枚棋子）！把 (0,1) 设为黑将
    const blackHorseSlot = initial.board[0][1]!;
    blackKingSlot.owner = blackHorseSlot.owner;
    blackKingSlot.type = blackHorseSlot.type;
    blackHorseSlot.owner = 'black';
    blackHorseSlot.type = 'king';

    const after = applyMove(initial, { row: 7, col: 1 }, { row: 0, col: 1 });
    expect(after.winner).toBe('red');
    expect(after.lastEvents[0]?.kind).toBe('win_blind_king');

    const logText = buildGameLogText(initial, after, {
      mode: 'pvp',
      difficulty: 'medium',
      humanSide: 'red',
      startedAt: '2026-11-30T10:00:00.000Z',
    });

    expect(logText).toContain('[win_blind_king]');
    expect(logText).toContain('红方胜');
    // 终局后依然能统计盘面合法走法（不会因为 winner != null 全部显示 0）
    expect(logText).not.toContain('黑方盘面合法走法数: 0 (无合法走法)');

    const replayed = replayFromPayload(parseReplayPayloadFromLog(logText));
    expect(replayed.winner).toBe('red');
    expect(replayed.lastEvents[0]?.kind).toBe('win_blind_king');
  });

  it('formats filenames clearly for ongoing, win, and draw games', () => {
    const base = createInitialState(makeSeededRng(7));
    const fixedDate = new Date(2026, 10, 30, 9, 5, 8); // 2026-11-30 09:05:08

    expect(buildGameLogFilename(base, fixedDate)).toBe('jieqi-log-20261130-090508-m0-ongoing.txt');
    expect(
      buildGameLogFilename({ ...base, moveCount: 23, winner: 'red' }, fixedDate)
    ).toBe('jieqi-log-20261130-090508-m23-red-win.txt');
    expect(
      buildGameLogFilename({ ...base, moveCount: 60, draw: true }, fixedDate)
    ).toBe('jieqi-log-20261130-090508-m60-draw.txt');
  });

  it('records and replays faction variant accurately in game logs', () => {
    const initial = createInitialState(makeSeededRng(20261205), 'faction');
    let state: GameState = initial;
    for (let i = 0; i < 6; i++) {
      if (state.winner || state.draw) break;
      const legal = getAllLegalMoves(state, state.turn);
      const chosen = legal[i % legal.length];
      state = applyMove(state, chosen.from, chosen.to);
    }

    const logText = buildGameLogText(initial, state, {
      mode: 'pvp',
      variant: 'faction',
      difficulty: 'medium',
      humanSide: 'red',
      startedAt: '2026-12-05T10:00:00.000Z',
      exportedAt: '2026-12-05T10:05:00.000Z',
    });

    expect(logText).toContain('玩法变体: 阵营分洗');
    const payload = parseReplayPayloadFromLog(logText);
    expect(payload.meta.variant).toBe('faction');

    const replayed = replayFromPayload(payload);
    expect(replayed.variant).toBe('faction');
    expect(positionKey(replayed)).toBe(positionKey(state));
  });
});
