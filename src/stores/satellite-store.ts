/**
 * Satellite catalog, Tracked list, filters and selection.
 *
 * Definitions:
 * - catalog (`satellites`): every record loaded from CelesTrak's groups
 *   (see services/celestrak-groups.ts) plus individually added NORAD ids.
 *   The whole catalog is always downloaded; filters never re-download.
 * - active (`active`): catalog minus objects the user removed (`removedIds`).
 * - Tracked list (`trackedIds`, records in `trackedRecords`): the objects the
 *   user curated to follow. Independent of the group filter; persisted.
 * - group filter (`hiddenLeaves`): leaves of the filter tree (CelesTrak
 *   groups, plus "not in any listed group" and "added by NORAD ID") the user
 *   hid. An object belongs to one or more leaves and is shown when any of
 *   them is shown.
 * - visible (`visible`): active objects that pass the group filter and, when
 *   `trackedOnly` is set, that are on the Tracked list. This is what the globe
 *   should draw and propagate.
 *
 * `active`, `trackedRecords` and `visible` are recomputed inside actions (not
 * in selectors) so that components get stable array references and only
 * re-render when the set actually changes.
 *
 * Positions are NOT stored here. Propagated state lives outside React state
 * (see README, "Module contracts").
 */
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import {
  createSatelliteCatalog,
  type CatalogLoadResult,
  type ExtraObjectStatus,
  type SatelliteCatalog,
} from '../services/satellite-catalog';
import { getDefaultCacheStore, PERSIST_KEYS, safeLocalStorage } from '../services/storage';
import { ALL_FILTER_LEAVES, ADDED_LEAF, UNLISTED_LEAF } from '../services/celestrak-groups';
import type { CatalogGroupId, CatalogGroupStatus, FilterLeafId, SatelliteRecord } from '../types/satellite';
import { useSettingsStore } from './settings-store';

let catalogService: SatelliteCatalog | null = null;

/** Replace the catalog service (tests, or a future Web Worker-backed implementation). */
export function setCatalogService(service: SatelliteCatalog): void {
  catalogService = service;
}

function getCatalogService(): SatelliteCatalog {
  catalogService ??= createSatelliteCatalog({ cache: getDefaultCacheStore() });
  return catalogService;
}

export type CatalogLoadState = 'idle' | 'loading' | 'ready' | 'error';

interface PersistedSatelliteState {
  extraNoradIds: number[];
  /** Objects the user removed from the loaded groups. */
  removedIds: number[];
  /** Filter tree leaves the user hid. */
  hiddenLeaves: FilterLeafId[];
  /** Tracked list, in the order the user added objects. */
  trackedIds: number[];
  /** Show only Tracked-list objects on the globe, and their combined pass schedule. */
  trackedOnly: boolean;
  selectedId: number | null;
}

export interface SatelliteState extends PersistedSatelliteState {
  satellites: SatelliteRecord[];
  byId: ReadonlyMap<number, SatelliteRecord>;
  active: SatelliteRecord[];
  /** Loaded records of `trackedIds`, in list order. Ids not in the catalog are skipped. */
  trackedRecords: SatelliteRecord[];
  visible: SatelliteRecord[];
  groupStatus: CatalogGroupStatus[];
  extraStatus: ExtraObjectStatus[];
  loadState: CatalogLoadState;
  /** Membership groups still downloading in the current load (first launch, daily refresh). */
  pendingGroupIds: CatalogGroupId[];
  /** Error that left the catalog empty or unusable. Per-group errors are in `groupStatus`. */
  loadError: string | null;
  /** Wall-clock ms of the last completed load. */
  lastLoadedAtMs: number | null;
  /** Selected pass of the selected satellite (`Pass.id`). Cleared when the selection changes. */
  selectedPassId: string | null;

  /** Load the catalog. Uses cache unless stale; `force` = manual refresh. */
  loadCatalog(opts?: { force?: boolean }): Promise<void>;
  /**
   * Add an object to the catalog by NORAD id (restoring it if it was removed).
   * Downloads it individually if no loaded group contains it.
   */
  addNoradId(noradId: number): void;
  /** Remove an object from the catalog (and from the Tracked list). */
  removeObject(noradId: number): void;
  /** Bring back every object the user removed from its groups. */
  restoreRemoved(): void;
  /** Add an object to the Tracked list. Also adds it to the catalog (see `addNoradId`). */
  addTracked(noradId: number): void;
  removeTracked(noradId: number): void;
  setTrackedOnly(on: boolean): void;
  /** Show or hide filter tree leaves. */
  setLeavesVisible(leaves: readonly FilterLeafId[], visible: boolean): void;
  /** Show every leaf of the filter tree. */
  showAllLeaves(): void;
  select(noradId: number | null): void;
  selectPass(passId: string | null): void;
  /** Select a satellite and one of its passes together (rows of the combined schedule). */
  selectSatellitePass(noradId: number, passId: string): void;
}

type DeriveInputs = Pick<SatelliteState, 'satellites' | 'byId' | 'removedIds' | 'hiddenLeaves' | 'trackedIds' | 'trackedOnly'>;

/** Whether an object passes the group filter: at least one of its leaves is shown. */
export function passesGroupFilter(record: SatelliteRecord, hidden: ReadonlySet<FilterLeafId>): boolean {
  if (hidden.size === 0) return true;
  return record.filterLeaves.some((l) => !hidden.has(l));
}

/** Recomputes the derived sets. Pass the current state merged with the change. */
export function derive(s: DeriveInputs): Pick<SatelliteState, 'active' | 'trackedRecords' | 'visible'> {
  const removed = new Set(s.removedIds);
  const active = s.satellites.filter((r) => !removed.has(r.noradId));
  const trackedRecords = s.trackedIds.flatMap((id) => {
    const r = s.byId.get(id);
    return r && !removed.has(id) ? [r] : [];
  });
  const trackedSet = new Set(s.trackedIds);
  const hidden = new Set(s.hiddenLeaves);
  const visible = active.filter((r) => passesGroupFilter(r, hidden) && (!s.trackedOnly || trackedSet.has(r.noradId)));
  return { active, trackedRecords, visible };
}

/** Persisted state written by version 1 (before the Tracked list). */
interface PersistedV1 {
  untrackedIds?: number[];
}

/** Persisted state written by version 2 (five default groups, opt-in Starlink and "active"). */
interface PersistedV2 {
  enabledGroups?: string[];
  categoryFilter?: Record<string, boolean>;
}

/** Version 2 category -> the filter leaves that now hold the same objects. */
const V2_CATEGORY_LEAVES: Record<string, FilterLeafId[]> = {
  stations: ['stations'],
  weather: ['weather'],
  gnss: ['gps-ops'],
  amateur: ['amateur'],
  science: ['science'],
  starlink: ['starlink'],
  active: [UNLISTED_LEAF],
  other: [ADDED_LEAF],
};
/** Version 2's default groups. Turning one of them off was a deliberate choice worth keeping. */
const V2_DEFAULT_GROUPS = ['stations', 'weather', 'gps-ops', 'amateur', 'science'];

/** Upgrades persisted state from older versions. Exported for tests. */
export function migrateSatellitePersist(persisted: unknown, version: number): Partial<PersistedSatelliteState> {
  const p = { ...((persisted ?? {}) as Partial<PersistedSatelliteState> & PersistedV1 & PersistedV2) };
  if (version < 2) {
    // v1 called removed objects "untracked"; "tracked" now means the user's Tracked list.
    p.removedIds = p.untrackedIds ?? [];
    delete p.untrackedIds;
    p.trackedIds = [];
    p.trackedOnly = false;
  }
  if (version < 3) {
    // v2 downloaded only the enabled groups; now the whole catalog is always
    // downloaded and the group filter decides what is drawn. Keep what the
    // user deliberately hid: categories switched off, and default groups
    // they disabled. Starlink and "active" being off was the old default,
    // not a choice, so they are not carried over.
    const hidden = new Set<FilterLeafId>();
    for (const [cat, on] of Object.entries(p.categoryFilter ?? {})) {
      if (on === false) for (const leaf of V2_CATEGORY_LEAVES[cat] ?? []) hidden.add(leaf);
    }
    if (Array.isArray(p.enabledGroups)) {
      for (const id of V2_DEFAULT_GROUPS) if (!p.enabledGroups.includes(id)) hidden.add(id);
    }
    p.hiddenLeaves = [...hidden];
    delete p.enabledGroups;
    delete p.categoryFilter;
  }
  return p;
}

let loadSeq = 0;

export const useSatelliteStore = create<SatelliteState>()(
  persist(
    (set, get) => ({
      extraNoradIds: [],
      removedIds: [],
      hiddenLeaves: [],
      trackedIds: [],
      trackedOnly: false,
      selectedId: null,
      selectedPassId: null,

      satellites: [],
      byId: new Map(),
      active: [],
      trackedRecords: [],
      visible: [],
      groupStatus: [],
      extraStatus: [],
      pendingGroupIds: [],
      loadState: 'idle',
      loadError: null,
      lastLoadedAtMs: null,

      loadCatalog: async ({ force = false } = {}) => {
        const seq = ++loadSeq;
        const { extraNoradIds } = get();
        set({ loadState: 'loading' });
        const apply = (result: CatalogLoadResult, final: boolean) => {
          const { selectedId } = get();
          const byId = new Map(result.satellites.map((s) => [s.noradId, s]));
          const empty = result.satellites.length === 0;
          set({
            satellites: result.satellites,
            byId,
            ...derive({ ...get(), satellites: result.satellites, byId }),
            groupStatus: result.groupStatus,
            extraStatus: result.extraStatus,
            pendingGroupIds: result.pendingGroupIds,
            ...(final
              ? {
                  lastLoadedAtMs: result.loadedAtMs,
                  loadState: empty ? 'error' : 'ready',
                  loadError: empty ? 'No satellite data available (offline with no cached data?)' : null,
                }
              : {}),
            // Keep the selection only if the object is still in the catalog.
            ...(final && selectedId !== null && !byId.has(selectedId) ? { selectedId: null, selectedPassId: null } : {}),
          });
        };
        let result: CatalogLoadResult;
        try {
          result = await getCatalogService().load({
            extraNoradIds,
            force,
            maxAgeMs: useSettingsStore.getState().autoRefreshHours * 3_600_000,
            // Partial results while group lists download (first launch, daily refresh).
            onProgress: (partial) => {
              if (seq === loadSeq) apply(partial, false);
            },
          });
        } catch (err) {
          if (seq !== loadSeq) return;
          console.error('[catalog] load failed', err);
          set({ loadState: 'error', loadError: (err as Error).message, pendingGroupIds: [] });
          return;
        }
        // A newer load (e.g. an object added mid-flight) supersedes this one.
        if (seq !== loadSeq) return;
        apply(result, true);
      },

      addNoradId: (noradId) => {
        if (!Number.isInteger(noradId) || noradId <= 0) return;
        const s = get();
        const removedIds = s.removedIds.filter((id) => id !== noradId);
        const needsDownload = !s.byId.has(noradId) && !s.extraNoradIds.includes(noradId);
        set({
          removedIds,
          extraNoradIds: needsDownload ? [...s.extraNoradIds, noradId] : s.extraNoradIds,
          ...derive({ ...s, removedIds }),
        });
        if (needsDownload) void get().loadCatalog();
      },

      removeObject: (noradId) => {
        const s = get();
        const removedIds = s.removedIds.includes(noradId) ? s.removedIds : [...s.removedIds, noradId];
        const trackedIds = s.trackedIds.filter((id) => id !== noradId);
        set({
          removedIds,
          trackedIds,
          // Individually added objects are dropped entirely.
          extraNoradIds: s.extraNoradIds.filter((id) => id !== noradId),
          ...derive({ ...s, removedIds, trackedIds }),
          ...(s.selectedId === noradId ? { selectedId: null, selectedPassId: null } : {}),
        });
      },

      restoreRemoved: () => {
        const s = get();
        set({ removedIds: [], ...derive({ ...s, removedIds: [] }) });
      },

      addTracked: (noradId) => {
        if (!Number.isInteger(noradId) || noradId <= 0) return;
        get().addNoradId(noradId);
        const s = get();
        if (s.trackedIds.includes(noradId)) return;
        const trackedIds = [...s.trackedIds, noradId];
        set({ trackedIds, ...derive({ ...s, trackedIds }) });
      },

      removeTracked: (noradId) => {
        const s = get();
        if (!s.trackedIds.includes(noradId)) return;
        const trackedIds = s.trackedIds.filter((id) => id !== noradId);
        set({ trackedIds, ...derive({ ...s, trackedIds }) });
      },

      setTrackedOnly: (trackedOnly) => {
        const s = get();
        if (s.trackedOnly === trackedOnly) return;
        set({ trackedOnly, ...derive({ ...s, trackedOnly }) });
      },

      setLeavesVisible: (leaves, visible) => {
        const s = get();
        const hidden = new Set(s.hiddenLeaves);
        for (const leaf of leaves) {
          if (visible) hidden.delete(leaf);
          else hidden.add(leaf);
        }
        if (hidden.size === s.hiddenLeaves.length && s.hiddenLeaves.every((l) => hidden.has(l))) return;
        const hiddenLeaves = [...hidden];
        set({ hiddenLeaves, ...derive({ ...s, hiddenLeaves }) });
      },

      showAllLeaves: () => get().setLeavesVisible(get().hiddenLeaves, true),

      select: (noradId) => {
        if (noradId === get().selectedId) return;
        set({ selectedId: noradId, selectedPassId: null });
      },

      selectPass: (passId) => set({ selectedPassId: passId }),

      selectSatellitePass: (noradId, passId) => set({ selectedId: noradId, selectedPassId: passId }),
    }),
    {
      name: PERSIST_KEYS.satellites,
      version: 3,
      storage: createJSONStorage(safeLocalStorage),
      migrate: (persisted, version) => migrateSatellitePersist(persisted, version) as SatelliteState,
      partialize: (s): PersistedSatelliteState => ({
        extraNoradIds: s.extraNoradIds,
        removedIds: s.removedIds,
        hiddenLeaves: s.hiddenLeaves,
        trackedIds: s.trackedIds,
        trackedOnly: s.trackedOnly,
        selectedId: s.selectedId,
      }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<PersistedSatelliteState>;
        return {
          ...current,
          ...p,
          // Unknown leaf ids (a group CelesTrak dropped) are ignored.
          hiddenLeaves: Array.isArray(p.hiddenLeaves) ? p.hiddenLeaves.filter((l) => ALL_FILTER_LEAVES.includes(l)) : current.hiddenLeaves,
          removedIds: Array.isArray(p.removedIds) ? p.removedIds : current.removedIds,
          trackedIds: Array.isArray(p.trackedIds) ? p.trackedIds.filter((id) => Number.isInteger(id) && id > 0) : current.trackedIds,
          trackedOnly: typeof p.trackedOnly === 'boolean' ? p.trackedOnly : current.trackedOnly,
        };
      },
    },
  ),
);

/** The selected satellite record, or null. */
export const selectSelectedSatellite = (s: SatelliteState): SatelliteRecord | null =>
  s.selectedId === null ? null : (s.byId.get(s.selectedId) ?? null);
