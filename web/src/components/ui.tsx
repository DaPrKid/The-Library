import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { coverPlan, coverStep } from '../lib/coverPlan.js';

/** Minimal data hook: fetch on mount and expose a reload function. */
export function useApi<T>(loader: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const dataRef = useRef<T | null>(null);

  const reload = useCallback(() => {
    let cancelled = false;
    // A reload keeps whatever is already on screen: blanking the page while
    // refetching unmounts the list and throws the user back to the top.
    if (dataRef.current === null) setLoading(true);
    loaderRef.current()
      .then((result) => { if (!cancelled) { dataRef.current = result; setData(result); setError(null); } })
      .catch((err) => { if (!cancelled) setError(err.message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, deps);

  const update = useCallback((next: T) => { dataRef.current = next; setData(next); }, []);

  useEffect(() => reload(), [reload]);
  return { data, error, loading, reload, setData: update };
}

/** Reload after a library write, and keep reloading while a background catalogue job is still running. */
export function useLiveLibrary(reload: () => void, pending = false) {
  useEffect(() => {
    const onChange = () => reload();
    window.addEventListener('shelfarr:library-changed', onChange);
    return () => window.removeEventListener('shelfarr:library-changed', onChange);
  }, [reload]);
  useEffect(() => {
    if (!pending) return undefined;
    const timer = setInterval(() => reload(), 2000);
    return () => clearInterval(timer);
  }, [pending, reload]);
}

// ---------------- toasts ----------------
type ToastKind = 'info' | 'success' | 'error';
type Toast = { id: number; message: string; kind: ToastKind };
let toastListeners: ((toast: Toast) => void)[] = [];
let toastId = 0;

export function toast(message: string, kind: ToastKind = 'info') {
  const item = { id: ++toastId, message, kind };
  toastListeners.forEach((fn) => fn(item));
}

export function ToastHost() {
  const [items, setItems] = useState<Toast[]>([]);
  useEffect(() => {
    const listener = (item: Toast) => {
      setItems((prev) => [...prev, item]);
      setTimeout(() => setItems((prev) => prev.filter((t) => t.id !== item.id)), 5200);
    };
    toastListeners.push(listener);
    return () => { toastListeners = toastListeners.filter((fn) => fn !== listener); };
  }, []);
  return (
    <div className="toasts">
      {items.map((item) => (
        <div key={item.id} className={`toast toast-${item.kind}`}>{item.message}</div>
      ))}
    </div>
  );
}

// ---------------- shared UI ----------------
export function Modal({ title, onClose, children, footer, wide }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-header">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">×</button>
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-footer">{footer}</footer>}
      </div>
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const label: Record<string, string> = {
    available: 'Available',
    downloading: 'Downloading',
    wanted: 'Missing',
    missing: 'Missing',
    imported: 'Imported',
    failed: 'Failed',
    queued: 'Queued',
  };
  return <span className={`badge badge-${status}`}>{label[status] || status}</span>;
}

export function Progress({ value }: { value: number }) {
  return (
    <div className="progress" role="progressbar" aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={100}>
      <div className="progress-bar" style={{ width: `${Math.max(2, Math.min(100, value))}%` }} />
    </div>
  );
}

export function Empty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-mark">✦</div>
      <h3>{title}</h3>
      {hint && <p>{hint}</p>}
      {action}
    </div>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (next: boolean) => void; label?: string }) {
  return (
    <button
      type="button"
      className={`toggle ${checked ? 'on' : ''}`}
      role="switch"
      aria-checked={checked}
      aria-label={label || 'Toggle'}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-knob" />
    </button>
  );
}

export function Cover({ url, bookId, title, size = 'md' }: {
  url?: string; bookId?: number; title: string; size?: 'sm' | 'md' | 'lg';
}) {
  const plan = coverPlan({ bookId, url });
  const planKey = plan.join('\n');
  const [stage, setStage] = useState(0);
  const [seen, setSeen] = useState(planKey);
  const [ready, setReady] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  if (seen !== planKey) {
    const step = coverStep(plan, stage, { previousPlan: seen.split('\n').filter(Boolean) });
    setSeen(planKey);
    setReady(false);
    if (step.index !== stage) setStage(step.index);
  }
  const src = plan[stage];
  // A cached image can finish before this effect, and then onLoad never fires
  // again. complete + naturalWidth catches that instead of leaving NO COVER up.
  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) setReady(true);
  }, [src]);
  const placeholder = (
    <div className={`cover cover-${size} cover-fallback`} role="img" aria-label={`No cover for ${title}`}>No cover</div>
  );
  if (!src) return placeholder;
  return (
    <div className={`cover-frame cover-${size}`}>
      {placeholder}
      <img
        key={src}
        ref={imgRef}
        className={`cover cover-${size} cover-photo${ready ? '' : ' is-pending'}`}
        src={src}
        alt={`Cover of ${title}`}
        onLoad={(event) => {
          if (event.currentTarget.naturalWidth > 0) setReady(true);
        }}
        onError={() => {
          setReady(false);
          setStage((current) => coverStep(plan, current, { failed: true }).index);
        }}
      />
    </div>
  );
}

export function Spinner() {
  return <div className="spinner" aria-label="Loading" />;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <div className="loading"><Spinner /><span>{label}</span></div>;
}

/** Long catalogue prose, collapsed at a sentence boundary until asked for. */
export function Prose({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const limit = 720;
  const long = text.length > limit + 80;
  const shown = !long || open
    ? text
    : `${text.slice(0, limit).replace(/\s+\S*$/, '').trim()}…`;
  return (
    <div className="prose">
      <p>{shown}</p>
      {long && (
        <button type="button" className="btn btn-sm" onClick={() => setOpen((value) => !value)}>
          {open ? 'less' : 'more'}
        </button>
      )}
    </div>
  );
}
