import { Check, ChevronDown, ChevronRight, Copy } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { describeElementSet } from '../../services/element-set-info';
import { useSatelliteStore } from '../../stores/satellite-store';
import type { SatelliteRecord } from '../../types/satellite';
import { formatUtc } from '../../utils/format';

const SERVED_FROM = { network: 'downloaded this session', cache: 'from local cache', none: 'source status unknown' } as const;

/**
 * Collapsible view of the raw element set behind the selected object, as
 * downloaded from CelesTrak (`FORMAT=tle`), with its epoch and where and when
 * it was downloaded. Collapsed by default. Reads cached catalog data only.
 */
export function ElementSetPanel({ record }: { record: SatelliteRecord }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const groupStatus = useSatelliteStore((s) => s.groupStatus);
  const extraStatus = useSatelliteStore((s) => s.extraStatus);
  const info = useMemo(() => describeElementSet(record, groupStatus, extraStatus), [record, groupStatus, extraStatus]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = () => {
    if (!info) return;
    navigator.clipboard?.writeText(info.text).then(
      () => setCopied(true),
      () => {},
    );
  };

  return (
    <div className="col-span-full min-w-0 border-t border-line pt-1.5" data-testid="element-set">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex items-center gap-1 text-[10px] uppercase tracking-[0.12em] text-faint hover:text-ink"
      >
        {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        Element set (TLE)
      </button>
      {open &&
        (info ? (
          <div className="mt-1 min-w-0">
            <div className="flex items-start gap-2">
              <pre
                className="min-w-0 max-w-full overflow-x-auto border border-line bg-base/60 px-2 py-1 font-mono text-[11px] leading-snug select-all"
                data-testid="element-set-text"
              >
                {info.text}
              </pre>
              <button
                type="button"
                onClick={copy}
                aria-label="Copy element set"
                title="Copy element set"
                className="shrink-0 border border-line p-1 text-muted hover:border-line-strong hover:text-ink"
              >
                {copied ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
              </button>
            </div>
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 font-mono text-[11px] tabular">
              <dt className="text-faint">Epoch</dt>
              <dd className="min-w-0 break-words">{formatUtc(info.epochMs)}</dd>
              <dt className="text-faint">Source</dt>
              <dd className="min-w-0 break-all" title={info.url}>
                {info.sourceLabel}
              </dd>
              <dt className="text-faint">Fetched</dt>
              <dd className="min-w-0 break-words">
                {info.fetchedAtMs !== null ? formatUtc(info.fetchedAtMs) : 'unknown'} · {SERVED_FROM[info.servedFrom]}
              </dd>
              {info.refreshError && (
                <>
                  <dt className="text-faint">Refresh</dt>
                  <dd className="min-w-0 break-words text-warn">failed: {info.refreshError}</dd>
                </>
              )}
            </dl>
          </div>
        ) : (
          <p className="mt-1 text-[12px] text-muted">No element set has been downloaded for this object.</p>
        ))}
    </div>
  );
}
