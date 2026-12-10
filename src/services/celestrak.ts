/**
 * CelesTrak GP data client.
 *
 * Endpoint: https://celestrak.org/NORAD/elements/gp.php (public, no API key,
 * sends `Access-Control-Allow-Origin: *`, so the browser can call it
 * directly). We request `FORMAT=csv` (OMM fields, one object per row):
 * CelesTrak stopped publishing TLEs for new objects once the five-digit
 * catalog numbers ran out in July 2026, so `FORMAT=tle` silently misses every
 * recent launch. `core/orbit/omm.ts` turns the rows into validated TLE lines.
 *
 * Usage policy: CelesTrak regenerates GP data about every 2 hours and asks
 * clients not to download the same data more often; repeated downloads can
 * get an IP blocked. `CELESTRAK_MIN_REFETCH_MS` enforces that floor even for
 * manual refreshes. See `satellite-catalog.ts` for the full request pattern.
 */
import { findGroupDefinition } from './celestrak-groups';

export const CELESTRAK_GP_URL = 'https://celestrak.org/NORAD/elements/gp.php';
export const CELESTRAK_MIN_REFETCH_MS = 2 * 60 * 60 * 1000;

/** Download URL of a group from `celestrak-groups.ts`, in OMM CSV form. */
export function groupUrl(id: string): string {
  const def = findGroupDefinition(id);
  if (!def) throw new Error(`Unknown catalog group: ${id}`);
  return `${CELESTRAK_GP_URL}?${def.param}=${encodeURIComponent(def.id)}&FORMAT=csv`;
}

export function catalogNumberUrl(noradId: number): string {
  if (!Number.isInteger(noradId) || noradId <= 0) throw new Error(`Invalid NORAD id: ${noradId}`);
  return `${CELESTRAK_GP_URL}?CATNR=${noradId}&FORMAT=csv`;
}

export type CelestrakErrorKind = 'network' | 'http' | 'timeout' | 'empty';

export class CelestrakError extends Error {
  readonly kind: CelestrakErrorKind;
  readonly status?: number;
  constructor(kind: CelestrakErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'CelestrakError';
    this.kind = kind;
    this.status = status;
  }
}

export interface FetchGpOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Downloads GP data text (any `FORMAT`). Throws `CelestrakError` for network failures, timeouts,
 * non-2xx responses (403 usually means the rate limit was hit) and CelesTrak's
 * 200 "No GP data found" body.
 */
export async function fetchGpText(url: string, opts: FetchGpOptions = {}): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000);
  const onAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onAbort);
  let response: Response;
  try {
    response = await fetchImpl(url, { signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted && !opts.signal?.aborted) {
      throw new CelestrakError('timeout', `CelesTrak request timed out: ${url}`);
    }
    throw new CelestrakError('network', `CelesTrak unreachable: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
  if (!response.ok) {
    const hint = response.status === 403 ? ' (CelesTrak may be rate limiting this client)' : '';
    throw new CelestrakError('http', `CelesTrak returned HTTP ${response.status}${hint}`, response.status);
  }
  const text = await response.text();
  if (text.trim() === '' || /no gp data found/i.test(text)) {
    throw new CelestrakError('empty', 'CelesTrak returned no GP data');
  }
  return text;
}
