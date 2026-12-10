/**
 * Persistence across reloads: each persisted store writes its slice to
 * storage on change, and a fresh rehydrate (what a page reload does) restores
 * it. Corrupted or older stored copies must not break the app.
 *
 * Under Node, `safeLocalStorage()` is the in-memory fallback, which has the
 * same interface Zustand's persist middleware uses in the browser.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { PERSIST_KEYS, safeLocalStorage } from '../../services/storage';
import { DEFAULT_OBSERVER, useObserverStore } from '../../stores/observer-store';
import { migrateSatellitePersist, useSatelliteStore } from '../../stores/satellite-store';
import { DEFAULT_SETTINGS, sanitizeSettings, useSettingsStore, type Settings } from '../../stores/settings-store';

const storage = safeLocalStorage();
const stored = (key: string) => JSON.parse(storage.getItem(key) ?? 'null') as { state: Record<string, unknown>; version: number };

/**
 * Simulates a reload: wipe in-memory state, then rehydrate from what was
 * stored. (setState itself persists, so the saved copy is put back first.)
 */
async function reload<T>(
  key: string,
  store: { setState: (s: Partial<T>) => void; persist: { rehydrate: () => Promise<void> | void } },
  blank: Partial<T>,
) {
  const saved = storage.getItem(key);
  store.setState(blank);
  if (saved === null) storage.removeItem(key);
  else storage.setItem(key, saved);
  await store.persist.rehydrate();
}

describe('settings persistence', () => {
  beforeEach(() => {
    storage.removeItem(PERSIST_KEYS.settings);
    useSettingsStore.getState().reset();
  });

  it('restores changed settings after a reload', async () => {
    useSettingsStore.getState().update({ elevationMaskDeg: 25, showTerminator: false, orbitScope: 'all', groundTrackAheadRevs: 3, propagationHz: 5 });
    expect(stored(PERSIST_KEYS.settings).state.elevationMaskDeg).toBe(25);
    await reload(PERSIST_KEYS.settings, useSettingsStore, { ...DEFAULT_SETTINGS });
    const s = useSettingsStore.getState();
    expect(s.elevationMaskDeg).toBe(25);
    expect(s.showTerminator).toBe(false);
    expect(s.orbitScope).toBe('all');
    expect(s.groundTrackAheadRevs).toBe(3);
    expect(s.propagationHz).toBe(5);
  });

  it('reset to defaults is persisted too', async () => {
    useSettingsStore.getState().update({ passCount: 20 });
    useSettingsStore.getState().reset();
    await reload(PERSIST_KEYS.settings, useSettingsStore, { passCount: 3 });
    expect(useSettingsStore.getState().passCount).toBe(DEFAULT_SETTINGS.passCount);
  });

  it('ignores corrupted values and fills fields missing from an older version', async () => {
    storage.setItem(
      PERSIST_KEYS.settings,
      JSON.stringify({
        version: 1,
        state: { elevationMaskDeg: 'ten', passCount: 1e9, showOrbits: 'yes', orbitScope: 'everything', propagationHz: null },
      }),
    );
    await useSettingsStore.persist.rehydrate();
    const s = useSettingsStore.getState();
    expect(s.elevationMaskDeg).toBe(DEFAULT_SETTINGS.elevationMaskDeg);
    expect(s.passCount).toBe(50);
    expect(s.showOrbits).toBe(DEFAULT_SETTINGS.showOrbits);
    expect(s.orbitScope).toBe(DEFAULT_SETTINGS.orbitScope);
    expect(s.propagationHz).toBe(DEFAULT_SETTINGS.propagationHz);
    expect(s.groundTrackAheadRevs).toBe(DEFAULT_SETTINGS.groundTrackAheadRevs);
  });

  it('survives unparseable JSON in storage', async () => {
    storage.setItem(PERSIST_KEYS.settings, '{not json');
    await expect(Promise.resolve(useSettingsStore.persist.rehydrate())).resolves.not.toThrow();
    expect(useSettingsStore.getState().elevationMaskDeg).toBe(DEFAULT_SETTINGS.elevationMaskDeg);
  });

  it('sanitizeSettings keeps every key and clamps each numeric range', () => {
    const extreme = Object.fromEntries(
      Object.entries(DEFAULT_SETTINGS).map(([k, v]) => [k, typeof v === 'number' ? 1e9 : v]),
    ) as unknown as Settings;
    const s = sanitizeSettings(extreme);
    expect(Object.keys(s).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
    expect(s.elevationMaskDeg).toBe(89);
    expect(s.footprintMinElevationDeg).toBe(89);
    expect(s.passSearchDays).toBe(30);
    expect(s.passScanStepS).toBe(300);
    expect(s.orbitLengthPeriods).toBe(10);
    expect(s.propagationHz).toBe(30);
    expect(s.autoRefreshHours).toBe(24 * 7);
    expect(s.groundTrackAheadRevs).toBe(3);
  });
});

describe('observer persistence', () => {
  it('restores a manually entered location after a reload', async () => {
    useObserverStore.getState().setLocation({ latitudeDeg: -33.8688, longitudeDeg: 151.2093, altitudeM: 58, source: 'manual', label: 'Sydney' });
    await reload(PERSIST_KEYS.observer, useObserverStore, { location: DEFAULT_OBSERVER });
    expect(useObserverStore.getState().location).toMatchObject({ latitudeDeg: -33.8688, longitudeDeg: 151.2093, altitudeM: 58, label: 'Sydney' });
  });
});

describe('catalog selection persistence', () => {
  it('restores removed objects, added NORAD ids, hidden groups and the selection', async () => {
    useSatelliteStore.setState({
      removedIds: [48274],
      extraNoradIds: [5],
      hiddenLeaves: ['starlink', 'other:unlisted'],
      selectedId: 25544,
    });
    await reload(PERSIST_KEYS.satellites, useSatelliteStore, {
      removedIds: [],
      extraNoradIds: [],
      hiddenLeaves: [],
      selectedId: null,
    });
    const s = useSatelliteStore.getState();
    expect(s.removedIds).toEqual([48274]);
    expect(s.extraNoradIds).toEqual([5]);
    expect(s.hiddenLeaves).toEqual(['starlink', 'other:unlisted']);
    expect(s.selectedId).toBe(25544);
    useSatelliteStore.setState({ hiddenLeaves: [] });
    // Runtime data is never persisted.
    expect(stored(PERSIST_KEYS.satellites).state).not.toHaveProperty('satellites');
  });

  it('restoreRemoved brings removed objects back', () => {
    useSatelliteStore.setState({ removedIds: [1, 2, 3] });
    useSatelliteStore.getState().restoreRemoved();
    expect(useSatelliteStore.getState().removedIds).toEqual([]);
  });
});

describe('Tracked list persistence', () => {
  it('restores the Tracked list, its order and the Tracked-only filter after a reload', async () => {
    useSatelliteStore.setState({ trackedIds: [43013, 25544, 33591], trackedOnly: true });
    expect(stored(PERSIST_KEYS.satellites).state.trackedIds).toEqual([43013, 25544, 33591]);
    await reload(PERSIST_KEYS.satellites, useSatelliteStore, { trackedIds: [], trackedOnly: false });
    const s = useSatelliteStore.getState();
    expect(s.trackedIds).toEqual([43013, 25544, 33591]);
    expect(s.trackedOnly).toBe(true);
    useSatelliteStore.setState({ trackedIds: [], trackedOnly: false });
  });

  it('drops invalid stored ids and keeps defaults for corrupted fields', async () => {
    storage.setItem(
      PERSIST_KEYS.satellites,
      JSON.stringify({ version: 3, state: { trackedIds: [25544, -1, 'x', 2.5], trackedOnly: 'yes', removedIds: null, hiddenLeaves: ['starlink', 'no-such-group'] } }),
    );
    await useSatelliteStore.persist.rehydrate();
    const s = useSatelliteStore.getState();
    expect(s.trackedIds).toEqual([25544]);
    expect(s.trackedOnly).toBe(false);
    expect(s.removedIds).toEqual([]);
    expect(s.hiddenLeaves).toEqual(['starlink']);
    useSatelliteStore.setState({ trackedIds: [], hiddenLeaves: [] });
  });

  it('migrates version 1, where removed objects were called untracked', async () => {
    expect(migrateSatellitePersist({ untrackedIds: [7], extraNoradIds: [5] }, 1)).toEqual({
      removedIds: [7],
      extraNoradIds: [5],
      trackedIds: [],
      trackedOnly: false,
      hiddenLeaves: [],
    });
    storage.setItem(PERSIST_KEYS.satellites, JSON.stringify({ version: 1, state: { untrackedIds: [48274], selectedId: 25544 } }));
    await useSatelliteStore.persist.rehydrate();
    const s = useSatelliteStore.getState();
    expect(s.removedIds).toEqual([48274]);
    expect(s.trackedIds).toEqual([]);
    expect(s).not.toHaveProperty('untrackedIds');
    useSatelliteStore.setState({ removedIds: [] });
  });

  it('migrates version 2 group downloads and category filters to hidden groups', async () => {
    // Defaults (five groups, Starlink and active off): everything is shown now.
    expect(
      migrateSatellitePersist({ enabledGroups: ['stations', 'weather', 'gps-ops', 'amateur', 'science'], trackedIds: [1] }, 2),
    ).toEqual({ trackedIds: [1], hiddenLeaves: [] });
    // A default group switched off and categories hidden carry over.
    const m = migrateSatellitePersist(
      {
        enabledGroups: ['stations', 'gps-ops', 'amateur', 'science', 'starlink'],
        categoryFilter: { iss: true, stations: true, gnss: false, starlink: false, active: false, other: true },
      },
      2,
    );
    expect(new Set(m.hiddenLeaves)).toEqual(new Set(['weather', 'gps-ops', 'starlink', 'other:unlisted']));
    expect(m).not.toHaveProperty('enabledGroups');
    expect(m).not.toHaveProperty('categoryFilter');

    storage.setItem(
      PERSIST_KEYS.satellites,
      JSON.stringify({ version: 2, state: { enabledGroups: ['stations'], categoryFilter: { science: false }, trackedIds: [25544] } }),
    );
    await useSatelliteStore.persist.rehydrate();
    const s = useSatelliteStore.getState();
    expect(new Set(s.hiddenLeaves)).toEqual(new Set(['weather', 'gps-ops', 'amateur', 'science']));
    expect(s.trackedIds).toEqual([25544]);
    expect(s).not.toHaveProperty('enabledGroups');
    useSatelliteStore.setState({ hiddenLeaves: [], trackedIds: [] });
  });
});
