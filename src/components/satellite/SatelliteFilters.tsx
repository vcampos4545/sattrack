import { ChevronDown, ChevronRight, Filter } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FILTER_TREE, type FilterSection } from '../../services/celestrak-groups';
import { useSatelliteStore } from '../../stores/satellite-store';
import type { FilterLeafId, SatelliteRecord } from '../../types/satellite';
import { CATEGORY_COLORS } from '../../utils/category-colors';

interface Counts {
  leaf: Map<FilterLeafId, number>;
  /** Distinct objects per section (an object in two groups of a section counts once). */
  section: Map<string, number>;
}

const sectionOfLeaf = new Map(FILTER_TREE.flatMap((s) => s.leaves.map((l) => [l.id, s.id] as const)));

function countMembers(records: readonly SatelliteRecord[]): Counts {
  const leaf = new Map<FilterLeafId, number>();
  const section = new Map<string, number>();
  const seen = new Set<string>();
  for (const r of records) {
    seen.clear();
    for (const l of r.filterLeaves) {
      leaf.set(l, (leaf.get(l) ?? 0) + 1);
      const s = sectionOfLeaf.get(l);
      if (s && !seen.has(s)) {
        seen.add(s);
        section.set(s, (section.get(s) ?? 0) + 1);
      }
    }
  }
  return { leaf, section };
}

/** Checkbox with an indeterminate (mixed) state. */
function TriCheckbox({ checked, mixed, onChange, label }: { checked: boolean; mixed: boolean; onChange: () => void; label: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = mixed;
  }, [mixed]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      aria-checked={mixed ? 'mixed' : checked}
      aria-label={label}
      onChange={onChange}
      className="accent-accent"
    />
  );
}

/**
 * Group filter: CelesTrak's sections (Special-Interest, Weather & Earth
 * Resources, ...) with their groups nested beneath, as a tree of checkboxes
 * with object counts. Section checkboxes are tri-state and toggle all their
 * groups. An object is drawn (and found by search) when any group it belongs
 * to is shown. Filtering never re-downloads anything.
 */
export function SatelliteFilters() {
  const active = useSatelliteStore((s) => s.active);
  const visibleCount = useSatelliteStore((s) => s.visible.length);
  const hiddenLeaves = useSatelliteStore((s) => s.hiddenLeaves);
  const pendingCount = useSatelliteStore((s) => s.pendingGroupIds.length);
  const setLeavesVisible = useSatelliteStore((s) => s.setLeavesVisible);
  const showAllLeaves = useSatelliteStore((s) => s.showAllLeaves);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const root = useRef<HTMLDivElement>(null);

  const counts = useMemo(() => countMembers(active), [active]);
  const hidden = useMemo(() => new Set(hiddenLeaves), [hiddenLeaves]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onDown = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  if (active.length === 0) return null;
  const allLeaves = FILTER_TREE.flatMap((s) => s.leaves.map((l) => l.id));
  const toggleExpanded = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div ref={root} className="relative font-mono text-[11px]">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls="group-filter-panel"
        className={`flex items-center gap-1.5 border bg-panel/80 px-1.5 py-0.5 backdrop-blur hover:border-line-strong ${hidden.size ? 'border-accent/60 text-ink' : 'border-line text-muted'}`}
      >
        <Filter className="size-3" aria-hidden />
        Groups
        <span className="tabular text-faint">
          {visibleCount.toLocaleString()} / {active.length.toLocaleString()} shown
        </span>
      </button>
      {open && (
        <div
          id="group-filter-panel"
          role="group"
          aria-label="Group filters"
          className="absolute bottom-full left-0 mb-1 flex max-h-[min(70vh,34rem)] w-[min(24rem,calc(100vw-2rem))] flex-col border border-line bg-panel/95 shadow-lg backdrop-blur"
        >
          <div className="flex items-center gap-2 border-b border-line px-2 py-1.5">
            <span className="text-[10px] tracking-[0.12em] text-faint uppercase">CelesTrak groups</span>
            <button
              type="button"
              onClick={showAllLeaves}
              disabled={hidden.size === 0}
              className="ml-auto text-muted underline-offset-2 hover:text-ink hover:underline disabled:opacity-40"
            >
              Show all
            </button>
            <button
              type="button"
              onClick={() => setLeavesVisible(allLeaves, false)}
              disabled={hidden.size === allLeaves.length}
              className="text-muted underline-offset-2 hover:text-ink hover:underline disabled:opacity-40"
            >
              Hide all
            </button>
          </div>
          <ul className="min-h-0 flex-1 overflow-y-auto py-1" data-testid="group-filter-tree">
            {FILTER_TREE.map((section) => (
              <SectionNode
                key={section.id}
                section={section}
                counts={counts}
                hidden={hidden}
                expanded={expanded.has(section.id)}
                onExpand={() => toggleExpanded(section.id)}
                onToggle={(leaves, visible) => setLeavesVisible(leaves, visible)}
              />
            ))}
          </ul>
          <p className="border-t border-line px-2 py-1.5 font-sans text-[11px] leading-snug text-faint">
            An object is drawn when any group it belongs to is shown.
            {pendingCount > 0 && <span className="text-muted"> Downloading group lists: {pendingCount} left.</span>}
          </p>
        </div>
      )}
    </div>
  );
}

function SectionNode({
  section,
  counts,
  hidden,
  expanded,
  onExpand,
  onToggle,
}: {
  section: FilterSection;
  counts: Counts;
  hidden: ReadonlySet<FilterLeafId>;
  expanded: boolean;
  onExpand: () => void;
  onToggle: (leaves: FilterLeafId[], visible: boolean) => void;
}) {
  const ids = section.leaves.map((l) => l.id);
  const shown = ids.filter((id) => !hidden.has(id)).length;
  const all = shown === ids.length;
  const total = counts.section.get(section.id) ?? 0;
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <li>
      <div className="flex items-center gap-1.5 px-1 py-0.5 hover:bg-line/30">
        <button
          type="button"
          onClick={onExpand}
          aria-expanded={expanded}
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${section.label}`}
          className="text-faint hover:text-ink"
        >
          <Chevron className="size-3" />
        </button>
        <TriCheckbox
          checked={all}
          mixed={shown > 0 && !all}
          onChange={() => onToggle(ids, !all)}
          label={`Show ${section.label}`}
        />
        <span className="inline-block size-2 shrink-0" style={{ background: CATEGORY_COLORS[section.category] }} />
        <button type="button" onClick={onExpand} className={`min-w-0 flex-1 truncate text-left ${shown ? 'text-ink' : 'text-faint'}`}>
          {section.label}
        </button>
        <span className="tabular text-muted">{total.toLocaleString()}</span>
      </div>
      {expanded && (
        <ul>
          {section.leaves.map((leaf) => {
            const on = !hidden.has(leaf.id);
            const n = counts.leaf.get(leaf.id) ?? 0;
            return (
              <li key={leaf.id}>
                <label className="flex cursor-pointer items-center gap-1.5 py-0.5 pr-1 pl-6 hover:bg-line/30" title={leaf.label}>
                  <input type="checkbox" checked={on} onChange={() => onToggle([leaf.id], !on)} className="accent-accent" />
                  <span
                    className="inline-block size-2 shrink-0 border"
                    style={{ background: leaf.crossCutting ? 'transparent' : CATEGORY_COLORS[leaf.category], borderColor: CATEGORY_COLORS[leaf.category] }}
                    title={leaf.crossCutting ? 'Objects keep the color of their more specific group' : undefined}
                  />
                  <span className={`min-w-0 flex-1 truncate ${on ? (n ? 'text-ink' : 'text-muted') : 'text-faint'}`}>{leaf.label}</span>
                  <span className="tabular text-muted">{n.toLocaleString()}</span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}
