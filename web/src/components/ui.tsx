import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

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

/**
 * Reload a page on a timer while its tab is visible, so books and series that
 * arrive in the background show up without a manual refresh. A hidden tab is
 * left alone, and the timer starts again when the reader comes back.
 */
export function useAutoRefresh(reload: () => void, intervalMs = 30_000) {
  const saved = useRef(reload);
  saved.current = reload;
  useEffect(() => {
    if (intervalMs <= 0) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer) return;
      timer = setInterval(() => {
        if (document.visibilityState === 'visible') saved.current();
      }, intervalMs);
    };
    const stop = () => { if (timer) { clearInterval(timer); timer = undefined; } };
    const onVisibility = () => (document.visibilityState === 'visible' ? start() : stop());
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => { stop(); document.removeEventListener('visibilitychange', onVisibility); };
  }, [intervalMs]);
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
export function Modal({ title, onClose, children, footer, wide, tall }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  /** Takes the height of the screen, for a dialog with a long list in it. */
  tall?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  // The parent re-creates onClose on every render; the effect must not restart
  // for that, or focus is captured again and restored to the wrong place.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') closeRef.current(); };
    document.addEventListener('keydown', onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
      // A closed dialog hands the keyboard back to the button that opened it.
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panel} tabIndex={-1} className={`modal ${wide ? 'modal-wide' : ''} ${tall ? 'modal-tall' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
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

/**
 * Open Library descriptions arrive in Markdown. The app showed the source, so
 * the tag, the link and the `> ` quote markers were on screen. This renders the
 * small subset they use, as React nodes: no HTML is injected.
 */
export function Markdown({ text }: { text: string }) {
  const clean = String(text || '').replace(/\r\n/g, '\n').replace(/<[^>]+>/g, '').trim();
  if (!clean) return <p className="muted small">No description available for this book yet.</p>;

  const blocks = clean.split(/\n{2,}/);
  return (
    <div className="markdown">
      {blocks.map((block, index) => {
        const quoted = /^>/.test(block.trim());
        const body = quoted ? block.replace(/^>\s?/gm, '') : block;
        return quoted
          ? <blockquote key={index}>{inline(body)}</blockquote>
          : <p key={index}>{inline(body)}</p>;
      })}
    </div>
  );
}

const INLINE = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*/;

/** Links, bold and italics inside one block of text. */
function inline(text: string) {
  const nodes: ReactNode[] = [];
  let rest = text;
  let key = 0;
  for (;;) {
    const match = INLINE.exec(rest);
    if (!match) { nodes.push(rest); break; }
    nodes.push(rest.slice(0, match.index));
    if (match[1] !== undefined) {
      nodes.push(
        <a key={key++} href={match[2]} target="_blank" rel="noreferrer noopener">{match[1]}</a>,
      );
    } else if (match[3] !== undefined) {
      nodes.push(<strong key={key++}>{match[3]}</strong>);
    } else {
      nodes.push(<em key={key++}>{match[4]}</em>);
    }
    rest = rest.slice(match.index + match[0].length);
  }
  return nodes;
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

export function Cover({ url, title, size = 'md' }: { url?: string; title: string; size?: 'sm' | 'md' | 'lg' }) {
  const [failed, setFailed] = useState(false);
  const initials = title.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  if (url && !failed) {
    return <img className={`cover cover-${size}`} src={url} alt="" loading="lazy" onError={() => setFailed(true)} />;
  }
  return <div className={`cover cover-${size} cover-fallback`}>{initials || '?'}</div>;
}

export function Spinner() {
  return <div className="spinner" aria-label="Loading" />;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <div className="loading"><Spinner /><span>{label}</span></div>;
}
