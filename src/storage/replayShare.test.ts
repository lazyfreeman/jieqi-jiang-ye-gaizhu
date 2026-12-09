import { describe, expect, it } from 'vitest';
import {
  applyMove,
  createAgreedDrawState,
  createInitialStateFromSeed,
  createResignState,
  getAllLegalMoves,
  positionKey,
} from '../engine/rules';
import { createGameRecord, replayGameRecordTimeline } from './gameRecord';
import {
  buildReplayShareUrl,
  decodeReplayShareToken,
  encodeReplayShareToken,
  extractReplayShareToken,
  extractReplayTokenFromLocation,
  REPLAY_SHARE_PREFIX,
} from './replayShare';

function playSampleMoves(seed: number, variant: 'mixed' | 'faction', steps: number) {
  const initial = createInitialStateFromSeed(seed, variant);
  let state = initial;
  for (let i = 0; i < steps; i++) {
    if (state.winner || state.draw) break;
    const moves = getAllLegalMoves(state, state.turn);
    if (moves.length === 0) break;
    const picked = moves[(i * 7 + 3) % moves.length];
    state = applyMove(state, picked.from, picked.to);
  }
  return { initial, state };
}

describe('对局分享链接与复盘口令编解码 (replayShare)', () => {
  it('能够无损压缩编码并还原混合/阵营分洗对局', () => {
    for (const variant of ['mixed', 'faction'] as const) {
      const { initial, state } = playSampleMoves(20261209, variant, 18);
      const record = createGameRecord(initial, state, {
        mode: 'pve',
        difficulty: 'hard',
        humanSide: 'black',
        startedAt: 1700000000000,
        endedAt: 1700000120000,
      });

      const token = encodeReplayShareToken(record);
      expect(token.startsWith(REPLAY_SHARE_PREFIX)).toBe(true);
      expect(token).toMatch(/^[A-Za-z0-9_-]+$/);

      const decoded = decodeReplayShareToken(token);
      expect(decoded).not.toBeNull();
      expect(decoded!.variant).toBe(variant);
      expect(decoded!.mode).toBe('pve');
      expect(decoded!.difficulty).toBe('hard');
      expect(decoded!.humanSide).toBe('black');
      expect(decoded!.init).toBe(record.init);
      expect(decoded!.mv).toBe(record.mv);
      expect(decoded!.moveCount).toBe(record.moveCount);

      const origTimeline = replayGameRecordTimeline(record);
      const decodedTimeline = replayGameRecordTimeline(decoded!);
      expect(decodedTimeline.length).toBe(origTimeline.length);
      expect(positionKey(decodedTimeline[decodedTimeline.length - 1])).toBe(
        positionKey(origTimeline[origTimeline.length - 1])
      );
    }
  });

  it('能够正确还原认输与协议和棋的终局状态', () => {
    const { initial, state } = playSampleMoves(123456, 'mixed', 6);
    const resigned = createResignState(state, 'red');
    const resignRecord = createGameRecord(initial, resigned, {
      mode: 'online',
      difficulty: 'medium',
      humanSide: 'red',
      startedAt: 1000,
      endedAt: 2000,
    });

    const decodedResign = decodeReplayShareToken(encodeReplayShareToken(resignRecord));
    expect(decodedResign).not.toBeNull();
    expect(decodedResign!.winner).toBe('black');
    expect(decodedResign!.endKind).toBe('win_resign');
    expect(decodedResign!.resignedSide).toBe('red');

    const agreedDraw = createAgreedDrawState(state);
    const drawRecord = createGameRecord(initial, agreedDraw, {
      mode: 'pvp',
      difficulty: 'medium',
      humanSide: 'red',
      startedAt: 1000,
      endedAt: 2000,
    });

    const decodedDraw = decodeReplayShareToken(encodeReplayShareToken(drawRecord));
    expect(decodedDraw).not.toBeNull();
    expect(decodedDraw!.draw).toBe(true);
    expect(decodedDraw!.endKind).toBe('draw_agreed');
  });

  it('能为 B 站 Toy 链接生成带 index.html 的 Hash 路由分享地址并支持多种解析方式', () => {
    const { initial, state } = playSampleMoves(998877, 'mixed', 4);
    const record = createGameRecord(initial, state, {
      mode: 'pve',
      difficulty: 'master',
      humanSide: 'red',
      startedAt: 1000,
      endedAt: 2000,
    });

    const shareUrl = buildReplayShareUrl(record, 'https://www.bilibili.com/toy/my-jieqi/?room=ABC123');
    expect(shareUrl).not.toBeNull();
    expect(shareUrl!).toMatch(
      /^https:\/\/www\.bilibili\.com\/toy\/my-jieqi\/index\.html\?replay=JQ1_[A-Za-z0-9_-]+$/
    );

    const parsedUrl = new URL(shareUrl!);
    const fromLocation = extractReplayTokenFromLocation({
      hash: parsedUrl.hash,
      search: parsedUrl.search,
    });
    expect(fromLocation).not.toBeNull();
    expect(decodeReplayShareToken(fromLocation!)).not.toBeNull();

    const fromHash = extractReplayTokenFromLocation({
      hash: `#/replay/${fromLocation!}`,
      search: '',
    });
    expect(fromHash).toBe(fromLocation);

    const pastedShareText = `来看看这局「动态九宫揭棋」复盘：${shareUrl!} 欢迎来战！`;
    expect(extractReplayShareToken(pastedShareText)).toBe(fromLocation);
    expect(decodeReplayShareToken(pastedShareText)).not.toBeNull();
  });

  it('遇到损坏或非法口令时安全返回 null', () => {
    expect(decodeReplayShareToken('')).toBeNull();
    expect(decodeReplayShareToken('JQ1_invalid_corrupted_token')).toBeNull();
    expect(decodeReplayShareToken('https://www.bilibili.com/toy/demo/index.html')).toBeNull();
  });

  it('分享复盘默认不包含双方 B 站信息（JQ1_），仅在显式开启时携带（JQ2_）', () => {
    const { initial, state } = playSampleMoves(20261210, 'faction', 4);
    const record = createGameRecord(initial, state, {
      mode: 'online',
      difficulty: 'medium',
      humanSide: 'red',
      startedAt: 1000,
      endedAt: 2000,
      redPlayer: { name: '红方玩家', uid: '111222' },
      blackPlayer: { name: '黑方玩家', uid: '333444' },
    });

    const defaultToken = encodeReplayShareToken(record);
    expect(defaultToken.startsWith('JQ1_')).toBe(true);
    const decodedDefault = decodeReplayShareToken(defaultToken);
    expect(decodedDefault).not.toBeNull();
    expect(decodedDefault!.redPlayer).toBeUndefined();
    expect(decodedDefault!.blackPlayer).toBeUndefined();

    const withPlayersToken = encodeReplayShareToken(record, { includePlayers: true });
    expect(withPlayersToken.startsWith('JQ2_')).toBe(true);
    const decodedWithPlayers = decodeReplayShareToken(withPlayersToken);
    expect(decodedWithPlayers).not.toBeNull();
    expect(decodedWithPlayers!.redPlayer).toEqual({ name: '红方玩家', uid: '111222' });
    expect(decodedWithPlayers!.blackPlayer).toEqual({ name: '黑方玩家', uid: '333444' });
    expect(decodedWithPlayers!.mv).toBe(record.mv);

    const shareUrl = buildReplayShareUrl(
      record,
      'https://www.bilibili.com/toy/my-jieqi/',
      { includePlayers: true }
    );
    expect(shareUrl).toMatch(/\?replay=JQ2_[A-Za-z0-9_-]+$/);
  });
});
