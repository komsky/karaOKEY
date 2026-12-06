import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { focusFirst, useEscape } from "./nav";
import { useToasts } from "../state/toasts";
import { IconAlert, IconCheck, IconClose } from "./Icons";
import { useT } from "../i18n";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/* ---------- Button ---------- */
export type ButtonVariant = "primary" | "secondary" | "ghost" | "gold" | "cyan" | "danger";
export function Button({
  variant = "secondary",
  size = "md",
  icon,
  className,
  children,
  autoFocusNav,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: "sm" | "md" | "lg" | "xl";
  icon?: ReactNode;
  autoFocusNav?: boolean;
}) {
  return (
    <button
      type="button"
      className={cx("k-btn", `k-btn--${variant}`, `k-btn--${size}`, !children && "k-btn--icon", className)}
      data-autofocus={autoFocusNav ? "" : undefined}
      {...rest}
    >
      {icon && <span className="k-btn__icon">{icon}</span>}
      {children && <span className="k-btn__label">{children}</span>}
    </button>
  );
}

/* ---------- Card ---------- */
export function Card({ className, children, glow, ...rest }: React.HTMLAttributes<HTMLDivElement> & { glow?: "p1" | "p2" | "gold" }) {
  return (
    <div className={cx("k-card", glow && `k-card--${glow}`, className)} {...rest}>
      {children}
    </div>
  );
}

/* ---------- Badge ---------- */
export function Badge({ tone = "mute", children }: { tone?: "ok" | "amber" | "p1" | "p2" | "gold" | "mute" | "danger"; children: ReactNode }) {
  return <span className={cx("k-badge", `k-badge--${tone}`)}>{children}</span>;
}

/* ---------- Modal / Sheet ---------- */
export function Modal({
  open,
  onClose,
  title,
  children,
  wide,
  side,
  className,
  labelledBy,
}: {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  children: ReactNode;
  wide?: boolean;
  /** slide-in sheet from the right */
  side?: boolean;
  className?: string;
  labelledBy?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const prevFocus = useRef<HTMLElement | null>(null);
  const t = useT();
  useEscape(onClose, open);
  useEffect(() => {
    if (!open) return;
    prevFocus.current = document.activeElement as HTMLElement;
    const tm = setTimeout(() => ref.current && focusFirst(ref.current), 30);
    return () => {
      clearTimeout(tm);
      const p = prevFocus.current;
      // virtualized lists re-create their rows: find the same song card again when the old node is gone
      const sel = p?.dataset?.songId ? `${p.tagName}[data-song-id="${CSS.escape(p.dataset.songId)}"]` : p?.id ? `#${CSS.escape(p.id)}` : null;
      setTimeout(() => {
        const el = p && document.contains(p) ? p : sel ? document.querySelector<HTMLElement>(sel) : null;
        el?.focus({ preventScroll: true });
      }, 0);
    };
  }, [open]);
  if (!open) return null;
  return createPortal(
    <div className={cx("k-modal", side && "k-modal--side")} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy ?? (title ? titleId : undefined)}
        data-nav-scope=""
        className={cx("k-modal__panel", wide && "k-modal__panel--wide", className)}
      >
        {title && (
          <div className="k-modal__head">
            <h2 id={titleId}>{title}</h2>
            <Button variant="ghost" aria-label={t("common.close")} icon={<IconClose />} onClick={onClose} />
          </div>
        )}
        {children}
      </div>
    </div>,
    document.body,
  );
}

/* ---------- Slider ---------- */
export function Slider({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
  format = (v) => String(v),
  color = "var(--p2)",
}: {
  label: ReactNode;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
  format?: (v: number) => string;
  color?: string;
}) {
  const id = useId();
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div className="k-slider">
      <div className="k-slider__row">
        <label htmlFor={id}>{label}</label>
        <output htmlFor={id}>{format(value)}</output>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ ["--pct" as string]: `${pct}%`, ["--c" as string]: color }}
      />
    </div>
  );
}

/* ---------- Toggle ---------- */
export function Toggle({ label, checked, onChange, hint }: { label: ReactNode; checked: boolean; onChange: (v: boolean) => void; hint?: ReactNode }) {
  return (
    <button type="button" role="switch" aria-checked={checked} className={cx("k-toggle", checked && "is-on")} onClick={() => onChange(!checked)}>
      <span className="k-toggle__text">
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </span>
      <span className="k-toggle__track">
        <span className="k-toggle__thumb" />
      </span>
    </button>
  );
}

/* ---------- Tabs / segmented ---------- */
export function Tabs<T extends string>({
  value,
  options,
  onChange,
  label,
  size = "md",
  color,
}: {
  value: T;
  options: { value: T; label: ReactNode; icon?: ReactNode; disabled?: boolean }[];
  onChange: (v: T) => void;
  label: string;
  size?: "sm" | "md" | "lg";
  color?: string;
}) {
  return (
    <div className={cx("k-tabs", `k-tabs--${size}`)} role="radiogroup" aria-label={label} style={color ? { ["--c" as string]: color } : undefined}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          disabled={o.disabled}
          className={cx("k-tabs__opt", o.value === value && "is-active")}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ---------- Select (custom, keyboard friendly) ----------
 * Left/Right cycle the value in place, Enter/click opens a list, Up/Down move on. */
export function Select<T extends string>({
  label,
  value,
  options,
  onChange,
  hideLabel,
}: {
  label: string;
  value: T | undefined;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  hideLabel?: boolean;
}) {
  const id = useId();
  const t = useT();
  const [open, setOpen] = useState(false);
  const idx = Math.max(0, options.findIndex((o) => o.value === value));
  const cur = options[idx];
  const cycle = (d: number) => {
    if (!options.length) return;
    const n = options[(idx + d + options.length) % options.length];
    onChange(n.value);
  };
  return (
    <div className="k-field">
      {!hideLabel && <span className="k-field__label" id={id}>{label}</span>}
      <button
        type="button"
        className="k-select"
        aria-labelledby={hideLabel ? undefined : id}
        aria-label={hideLabel ? `${label}: ${cur?.label ?? t("common.none").toLowerCase()}` : undefined}
        aria-haspopup="listbox"
        onClick={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            cycle(e.key === "ArrowLeft" ? -1 : 1);
          }
        }}
      >
        <span className="k-select__chev" aria-hidden="true">&lsaquo;</span>
        <span className="k-select__value">{cur?.label ?? t("common.none")}</span>
        <span className="k-select__chev" aria-hidden="true">&rsaquo;</span>
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={label}>
        <div className="k-list" role="listbox" aria-label={label}>
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="option"
              aria-selected={o.value === value}
              className={cx("k-list__opt", o.value === value && "is-active")}
              data-autofocus={o.value === value ? "" : undefined}
              onClick={() => {
                onChange(o.value);
                setOpen(false);
              }}
            >
              {o.label}
              {o.value === value && <IconCheck />}
            </button>
          ))}
        </div>
      </Modal>
    </div>
  );
}

/* ---------- Text field ---------- */
export function Field({
  label,
  hint,
  multiline,
  className,
  ...rest
}: { label: ReactNode; hint?: ReactNode; multiline?: boolean } & React.InputHTMLAttributes<HTMLInputElement> &
  React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const id = useId();
  return (
    <div className={cx("k-field", className)}>
      <label htmlFor={id}>{label}</label>
      {multiline ? (
        <textarea id={id} className="k-input k-input--area" {...(rest as React.TextareaHTMLAttributes<HTMLTextAreaElement>)} />
      ) : (
        <input id={id} className="k-input" {...(rest as React.InputHTMLAttributes<HTMLInputElement>)} />
      )}
      {hint && <small className="k-field__hint">{hint}</small>}
    </div>
  );
}

/* ---------- ProgressBar ---------- */
export function ProgressBar({ value, tone = "p2", label, indeterminate }: { value: number; tone?: "p1" | "p2" | "gold" | "ok" | "danger"; label?: string; indeterminate?: boolean }) {
  return (
    <div
      className={cx("k-progress", `k-progress--${tone}`, indeterminate && "is-indeterminate")}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : Math.round(value * 100)}
    >
      <div className="k-progress__fill" style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }} />
    </div>
  );
}

/* ---------- Toasts ---------- */
/**
 * Where toasts sit so they never cover what you are working on: `bar` docks them in the top bar right of
 * the nav, `wizard` above the setup wizard's Back/Next footer, `stage` (sing, results, editor) top right.
 */
export function ToastHost({ place = "stage" }: { place?: "bar" | "wizard" | "stage" }) {
  const toasts = useToasts((s) => s.toasts);
  // portalled to <body>: inside .app (isolation: isolate) they sat under open dialogs and sheets
  return createPortal(
    <div className={cx("k-toasts", `k-toasts--${place}`)} role="status" aria-live="polite">
      {toasts.map((x) => (
        <div key={x.id} className={cx("k-toast", `k-toast--${x.kind}`)}>
          <span className="k-toast__icon">{x.kind === "ok" ? <IconCheck /> : x.kind === "info" ? <IconCheck /> : <IconAlert />}</span>
          {x.text}
        </div>
      ))}
    </div>,
    document.body,
  );
}

/* ---------- Avatar ---------- */
export function Avatar({ name, color, size = "md" }: { name: string; color: string; size?: "sm" | "md" | "lg" }) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
  return (
    <span className={cx("k-avatar", `k-avatar--${size}`)} style={{ ["--c" as string]: color }} aria-hidden="true">
      {initials || "?"}
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="k-kbd">{children}</kbd>;
}

export { cx };
