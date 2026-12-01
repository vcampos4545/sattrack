import { useEffect, useState, type ReactNode } from 'react';

export const controlClass =
  'border border-line bg-panel px-1.5 py-0.5 font-mono text-[12px] tabular focus:border-accent focus:outline-none disabled:opacity-40';
export const buttonClass =
  'border border-line px-2 py-0.5 text-[11px] hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-40';

export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="border-t border-line px-3 py-2.5 first:border-t-0">
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-[10px] font-medium uppercase tracking-[0.14em] text-faint">{title}</h3>
        <div className="ml-auto flex items-center gap-1.5">{aside}</div>
      </div>
      <div className="space-y-1.5">{children}</div>
    </section>
  );
}

export function Row({ label, htmlFor, hint, children }: { label: string; htmlFor?: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-6 items-center gap-2" title={hint}>
      <label htmlFor={htmlFor} className="shrink-0 text-muted">
        {label}
      </label>
      <div className="ml-auto flex min-w-0 items-center gap-1">{children}</div>
    </div>
  );
}

/**
 * Text input that commits on Enter or blur, so typing "137.1" never sends
 * "1" first. `parse` returns the value to commit, or null to reject (the
 * field then shows the last good value again).
 */
export function CommitInput<T>({
  id,
  value,
  format,
  parse,
  onCommit,
  disabled,
  className = '',
  ariaLabel,
  inputMode = 'decimal',
}: {
  id?: string;
  value: T;
  format: (v: T) => string;
  parse: (text: string) => T | null;
  onCommit: (v: T) => void;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  inputMode?: 'decimal' | 'numeric' | 'text';
}) {
  const shown = format(value);
  const [draft, setDraft] = useState(shown);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setDraft(shown);
    setInvalid(false);
  }, [shown]);
  const commit = () => {
    if (draft === shown) return;
    const v = parse(draft);
    if (v === null) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onCommit(v);
  };
  return (
    <input
      id={id}
      aria-label={ariaLabel}
      aria-invalid={invalid}
      inputMode={inputMode}
      value={draft}
      disabled={disabled}
      onChange={(e) => {
        setDraft(e.target.value);
        setInvalid(false);
      }}
      onBlur={() => {
        commit();
        if (parse(draft) === null) setDraft(shown);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') {
          setDraft(shown);
          setInvalid(false);
        }
      }}
      className={`${controlClass} ${invalid ? 'border-danger' : ''} ${className}`}
    />
  );
}

/** Button that asks for a second click before doing something destructive. */
export function ConfirmButton({
  label,
  confirmLabel,
  onConfirm,
  disabled,
  title,
  className = '',
}: {
  label: ReactNode;
  confirmLabel: ReactNode;
  onConfirm: () => void;
  disabled?: boolean;
  title?: string;
  className?: string;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
        } else setArmed(true);
      }}
      onBlur={() => setArmed(false)}
      className={`${buttonClass} ${armed ? 'border-danger text-danger' : ''} ${className}`}
    >
      {armed ? confirmLabel : label}
    </button>
  );
}
