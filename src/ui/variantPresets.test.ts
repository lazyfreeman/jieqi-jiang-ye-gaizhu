import { describe, expect, it } from 'vitest';
import {
  buildBottomGameMenuItems,
  DEFAULT_HOME_PREFERENCES,
  GAME_VARIANT_PRESETS,
  getVariantPreset,
  HOME_PREFS_STORAGE_KEY,
  isValidGameVariant,
  LEGACY_VARIANT_STORAGE_KEY,
  loadHomePreferences,
  saveHomePreferences,
  type StorageLike,
} from './variantPresets';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem(key: string): string | null {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key: string, value: string): void {
      data[key] = value;
    },
  };
}

describe('variantPresets & home preferences', () => {
  it('registers all current named variants with accurate dark-capture traits', () => {
    const ids = GAME_VARIANT_PRESETS.map((p) => p.id);
    expect(ids).toEqual(['mixed', 'faction']);

    const mixed = getVariantPreset('mixed');
    expect(mixed.name).toBe('全盘混洗');
    expect(mixed.traits.join(' ')).toContain('敌我暗子皆可吃');
    expect(mixed.detail).toContain('敌我暗子皆可吃');

    const faction = getVariantPreset('faction');
    expect(faction.name).toBe('阵营分洗');
    expect(faction.traits.join(' ')).toContain('仅吃敌方暗子');
    expect(faction.detail).toContain('仅可吃敌方暗子');
  });

  it('validates game variants safely', () => {
    expect(isValidGameVariant('mixed')).toBe(true);
    expect(isValidGameVariant('faction')).toBe(true);
    expect(isValidGameVariant('unknown')).toBe(false);
    expect(isValidGameVariant(null)).toBe(false);
  });

  it('returns default home preferences when storage is empty or malformed', () => {
    const empty = createMemoryStorage();
    expect(loadHomePreferences(empty)).toEqual(DEFAULT_HOME_PREFERENCES);

    const broken = createMemoryStorage({
      [HOME_PREFS_STORAGE_KEY]: '{not valid json',
    });
    expect(loadHomePreferences(broken)).toEqual(DEFAULT_HOME_PREFERENCES);
  });

  it('migrates legacy jieqi_variant key when v1 preferences do not exist yet', () => {
    const legacy = createMemoryStorage({
      [LEGACY_VARIANT_STORAGE_KEY]: 'faction',
    });
    expect(loadHomePreferences(legacy)).toEqual({
      ...DEFAULT_HOME_PREFERENCES,
      variant: 'faction',
    });
  });

  it('persists and restores home preferences and syncs legacy variant key', () => {
    const storage = createMemoryStorage();
    const prefs = {
      homeModeTab: 'online' as const,
      variant: 'faction' as const,
      pveSide: 'black' as const,
      difficulty: 'master' as const,
      onlineHostSide: 'black' as const,
    };

    saveHomePreferences(prefs, storage);
    expect(storage.data[LEGACY_VARIANT_STORAGE_KEY]).toBe('faction');
    expect(loadHomePreferences(storage)).toEqual(prefs);
  });

  it('falls back invalid field values individually while preserving valid ones', () => {
    const storage = createMemoryStorage({
      [HOME_PREFS_STORAGE_KEY]: JSON.stringify({
        homeModeTab: 'invalid',
        variant: 'faction',
        pveSide: 'black',
        difficulty: 'godmode',
        onlineHostSide: 'unknown',
      }),
    });

    expect(loadHomePreferences(storage)).toEqual({
      homeModeTab: 'pve',
      variant: 'faction',
      pveSide: 'black',
      difficulty: 'medium',
      onlineHostSide: 'red',
    });
  });
});

describe('buildBottomGameMenuItems', () => {
  it('builds PVE menu with undo and resign only', () => {
    const items = buildBottomGameMenuItems({
      mode: 'pve',
      canUndo: true,
      canOfferDraw: false,
      canResign: true,
      onlineStatus: 'idle',
    });

    expect(items.map((item) => item.action)).toEqual(['undo', 'request-resign']);
    expect(items[0].disabled).toBe(false);
    expect(items[1].disabled).toBe(false);
    expect(items[1].tone).toBe('danger');
  });

  it('builds PVP menu with undo, offer-draw, and resign', () => {
    const items = buildBottomGameMenuItems({
      mode: 'pvp',
      canUndo: false,
      canOfferDraw: true,
      canResign: true,
      onlineStatus: 'idle',
    });

    expect(items.map((item) => item.action)).toEqual(['undo', 'offer-draw', 'request-resign']);
    expect(items[0].disabled).toBe(true);
    expect(items[1].disabled).toBe(false);
    expect(items[2].disabled).toBe(false);
  });

  it('builds Online menu with undo, offer-draw, resign, and always-enabled disconnect', () => {
    const disconnectedItems = buildBottomGameMenuItems({
      mode: 'online',
      canUndo: false,
      canOfferDraw: false,
      canResign: false,
      onlineStatus: 'disconnected',
    });

    expect(disconnectedItems.map((item) => item.action)).toEqual([
      'undo',
      'offer-draw',
      'request-resign',
      'online-disconnect',
    ]);
    expect(disconnectedItems[0].disabled).toBe(true);
    expect(disconnectedItems[1].disabled).toBe(true);
    expect(disconnectedItems[2].disabled).toBe(true);
    expect(disconnectedItems[3].disabled).toBe(false);
    expect(disconnectedItems[3].dividerBefore).toBe(true);
    expect(disconnectedItems[3].tone).toBe('danger');
  });
});
