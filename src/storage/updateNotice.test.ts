import { beforeEach, describe, expect, it } from 'vitest';
import {
  CURRENT_UPDATE_NOTICE,
  UPDATE_NOTICE_STORAGE_KEY,
  consumeUpdateNoticeOnStartup,
  getSeenUpdateNoticeVersion,
  markUpdateNoticeSeen,
  resetSessionUpdateNoticeStateForTest,
  resolveAutoShowUpdateNoticeDecision,
  shouldShowUpdateNotice,
  type StorageLike,
} from './updateNotice';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string): string | null {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
  };
}

const blockedStorage: StorageLike = {
  getItem: () => {
    throw new Error('SecurityError');
  },
  setItem: () => {
    throw new Error('SecurityError');
  },
};

describe('updateNotice one-time persistence', () => {
  beforeEach(() => {
    resetSessionUpdateNoticeStateForTest();
  });

  it('shows once for a first-time visitor and never pops up again after consumption', () => {
    const storage = createMemoryStorage();

    expect(shouldShowUpdateNotice(CURRENT_UPDATE_NOTICE.version, storage)).toBe(true);
    expect(consumeUpdateNoticeOnStartup(CURRENT_UPDATE_NOTICE.version, storage)).toBe(true);
    expect(getSeenUpdateNoticeVersion(storage)).toBe(CURRENT_UPDATE_NOTICE.version);

    // Same session
    expect(shouldShowUpdateNotice(CURRENT_UPDATE_NOTICE.version, storage)).toBe(false);
    expect(consumeUpdateNoticeOnStartup(CURRENT_UPDATE_NOTICE.version, storage)).toBe(false);

    // Simulated next visit (fresh page reload with empty in-memory session set)
    resetSessionUpdateNoticeStateForTest();
    expect(shouldShowUpdateNotice(CURRENT_UPDATE_NOTICE.version, storage)).toBe(false);
    expect(consumeUpdateNoticeOnStartup(CURRENT_UPDATE_NOTICE.version, storage)).toBe(false);
  });

  it('shows again once when a newer release version is published', () => {
    const storage = createMemoryStorage({
      [UPDATE_NOTICE_STORAGE_KEY]: '2026.11.01-old',
    });

    expect(shouldShowUpdateNotice(CURRENT_UPDATE_NOTICE.version, storage)).toBe(true);
    expect(consumeUpdateNoticeOnStartup(CURRENT_UPDATE_NOTICE.version, storage)).toBe(true);
    expect(getSeenUpdateNoticeVersion(storage)).toBe(CURRENT_UPDATE_NOTICE.version);

    resetSessionUpdateNoticeStateForTest();
    expect(shouldShowUpdateNotice(CURRENT_UPDATE_NOTICE.version, storage)).toBe(false);
  });

  it('does not repeat within the same session if setItem throws QuotaExceededError', () => {
    const readOnlyStorage: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };

    expect(consumeUpdateNoticeOnStartup('v2.1', readOnlyStorage)).toBe(true);
    expect(shouldShowUpdateNotice('v2.1', readOnlyStorage)).toBe(false);
    expect(markUpdateNoticeSeen('v2.1', readOnlyStorage)).toBe(false);
  });

  it('fails silently without showing when storage is unavailable or throws on read', () => {
    expect(shouldShowUpdateNotice('v2.1', null)).toBe(false);
    expect(consumeUpdateNoticeOnStartup('v2.1', null)).toBe(false);
    expect(shouldShowUpdateNotice('v2.1', blockedStorage)).toBe(false);
    expect(getSeenUpdateNoticeVersion(blockedStorage)).toBeNull();
  });

  it('waits for Bilibili Toy cloud load and shows once even when iframe blocks localStorage', () => {
    // Loading phase: wait instead of prematurely skipping
    expect(
      resolveAutoShowUpdateNoticeDecision({
        version: 'v2.1',
        env: 'toy',
        cloudLoaded: false,
        cloudSeenVersion: null,
        cloudStatus: 'syncing',
        customStorage: blockedStorage,
      })
    ).toBe('wait');

    // Cloud loaded and unseen: show!
    expect(
      resolveAutoShowUpdateNoticeDecision({
        version: 'v2.1',
        env: 'toy',
        cloudLoaded: true,
        cloudSeenVersion: null,
        cloudStatus: 'synced',
        customStorage: blockedStorage,
      })
    ).toBe('show');

    // Cloud loaded and already seen on another device: skip!
    expect(
      resolveAutoShowUpdateNoticeDecision({
        version: 'v2.1',
        env: 'toy',
        cloudLoaded: true,
        cloudSeenVersion: 'v2.1',
        cloudStatus: 'synced',
        customStorage: blockedStorage,
      })
    ).toBe('skip');
  });

  it('shows in toy_preview mode when iframe blocks localStorage so creator can verify popup', () => {
    expect(
      resolveAutoShowUpdateNoticeDecision({
        version: 'v2.1',
        env: 'toy_preview',
        cloudLoaded: true,
        cloudSeenVersion: null,
        cloudStatus: 'preview_readonly',
        customStorage: blockedStorage,
      })
    ).toBe('show');

    expect(
      resolveAutoShowUpdateNoticeDecision({
        version: 'v2.1',
        env: 'toy_preview',
        cloudLoaded: false,
        cloudSeenVersion: null,
        cloudStatus: 'preview_readonly',
        customStorage: blockedStorage,
      })
    ).toBe('show');
  });

  it('waits inside iframe before window.load when toy-sdk has not attached yet', () => {
    expect(
      resolveAutoShowUpdateNoticeDecision({
        version: 'v2.1',
        env: 'unavailable',
        cloudLoaded: false,
        cloudSeenVersion: null,
        inIframe: true,
        afterWindowLoad: false,
        customStorage: blockedStorage,
      })
    ).toBe('wait');

    // Normal browser outside iframe with working localStorage shows immediately
    const storage = createMemoryStorage();
    expect(
      resolveAutoShowUpdateNoticeDecision({
        version: 'v2.1',
        env: 'unavailable',
        cloudLoaded: false,
        cloudSeenVersion: null,
        inIframe: false,
        afterWindowLoad: false,
        customStorage: storage,
      })
    ).toBe('show');
  });
});
