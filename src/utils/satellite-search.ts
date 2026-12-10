/**
 * Catalog search by name, NORAD catalog number or international designator.
 * Pure function over the loaded records so it can be unit tested.
 */
import { CATEGORY_PRIORITY, type SatelliteRecord } from '../types/satellite';

export interface SearchHit {
  record: SatelliteRecord;
  /** Lower is better. */
  score: number;
}

/** NORAD catalog number typed as a plain integer, or null. */
export function parseNoradQuery(query: string): number | null {
  const q = query.trim().replace(/^#/, '');
  if (!/^\d{1,9}$/.test(q)) return null;
  const n = Number(q);
  return n > 0 ? n : null;
}

const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

interface SearchKeys {
  name: string;
  words: string[];
  compactName: string;
  idText: string;
  intl: string;
}

/**
 * Lowercased search keys per record, computed once. With the full catalog
 * (~20k objects) recomputing them on every keystroke would cost more than
 * the matching itself. Keyed by record identity, so a catalog reload drops
 * the old entries.
 */
const keyCache = new WeakMap<SatelliteRecord, SearchKeys>();
function keysOf(record: SatelliteRecord): SearchKeys {
  let k = keyCache.get(record);
  if (!k) {
    const name = record.name.toLowerCase();
    k = {
      name,
      words: name.split(/[^a-z0-9]+/),
      compactName: compact(name),
      idText: String(record.noradId),
      intl: (record.tle.intlDesignator ?? '').toLowerCase(),
    };
    keyCache.set(record, k);
  }
  return k;
}

/**
 * Ranks records against the query:
 *   0 exact NORAD id, 1 NORAD id prefix or exact name, 2 name prefix,
 *   3 word prefix or international designator prefix, 4 substring,
 *   5 match ignoring spaces and punctuation ("noaa19" finds "NOAA 19").
 * Ties sort by category priority (so "iss" finds ISS (ZARYA) before its
 * modules), then shorter name, then name.
 */
export function searchSatellites(records: readonly SatelliteRecord[], query: string, limit = 50): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const id = parseNoradQuery(q);
  const idText = id === null ? null : String(id);
  const qc = compact(q);
  const qIntl = q.replace(/[-\s]/g, '');
  const hits: SearchHit[] = [];
  for (const record of records) {
    const k = keysOf(record);
    const name = k.name;
    let score = Infinity;
    if (id !== null && record.noradId === id) score = 0;
    else if (idText !== null && k.idText.startsWith(idText)) score = 1;
    else if (name === q) score = 1;
    else if (name.startsWith(q)) score = 2;
    else if (k.words.some((w) => w.startsWith(q))) score = 3;
    else if (k.intl && k.intl.startsWith(qIntl)) score = 3;
    else if (name.includes(q)) score = 4;
    else if (qc.length >= 2 && k.compactName.includes(qc)) score = 5;
    if (score !== Infinity) hits.push({ record, score });
  }
  hits.sort(
    (a, b) =>
      a.score - b.score ||
      CATEGORY_PRIORITY.indexOf(a.record.category) - CATEGORY_PRIORITY.indexOf(b.record.category) ||
      a.record.name.length - b.record.name.length || a.record.name.localeCompare(b.record.name));
  return hits.slice(0, limit);
}
