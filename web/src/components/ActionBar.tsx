import { useState } from 'react';
import type { ReactNode } from 'react';

const paths: Record<string, ReactNode> = {
  refresh: <><path d="M21 12a9 9 0 1 1-2.2-5.8" /><path d="M21 3v6h-6" /></>,
  rss: <><path d="M4 11a9 9 0 0 1 9 9" /><path d="M4 4a16 16 0 0 1 16 16" /><circle cx="5" cy="19" r="1" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  index: <><path d="M4 6h16M4 12h16M4 18h10" /></>,
  select: <><path d="m5 12 5 5L20 7" /></>,
  options: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1" /></>,
  view: <><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></>,
  sort: <><path d="M8 6v12M8 18l-3-3M8 18l3-3M16 18V6M16 6l-3 3M16 6l3 3" /></>,
  filter: <><path d="M3 5h18l-7 8v6l-4-2v-4L3 5z" /></>,
  files: <><path d="M4 6h16v12H4z" /><path d="M4 10h16" /></>,
  monitor: <><path d="M12 3 5 7v6c0 4 3 6 7 8 4-2 7-4 7-8V7l-7-4z" /></>,
  edit: <><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4 11.5-11.5z" /></>,
  trash: <><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13" /></>,
  rename: <><path d="M4 20h4l10-10-4-4L4 16v4z" /><path d="m13 7 4 4" /></>,
  import: <><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M4 21h16" /></>,
  expand: <><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" /></>,
  more: <><circle cx="6" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="18" cy="12" r="1" /></>,
  book: <><path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z" /><path d="M6 3v16" /></>,
  tag: <><path d="M20 13 11 4H4v7l9 9 7-7z" /><circle cx="7.5" cy="7.5" r="1" /></>,
};

export function Icon({ name }: { name: keyof typeof paths | string }) {
  return (
    <svg className="action-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {paths[name] || paths.more}
    </svg>
  );
}

export function Action({ label, icon, onClick, pressed, disabled, title }: {
  label: string; icon: string; onClick?: () => void; pressed?: boolean; disabled?: boolean; title?: string;
}) {
  return (
    <button type="button" className={pressed ? 'action is-on' : 'action'} onClick={onClick} disabled={disabled} title={title || label} aria-pressed={pressed}>
      <Icon name={icon} />
      <span>{label}</span>
    </button>
  );
}

/** One row of icon actions. `extra` moves into a More menu on a narrow screen. */
export function ActionBar({ children, extra }: { children: ReactNode; extra?: ReactNode }) {
  const [more, setMore] = useState(false);
  return (
    <div className="action-bar">
      <div className="action-primary">{children}</div>
      {extra && <div className="action-extra">{extra}</div>}
      {extra && (
        <div className="action-overflow">
          <Action label="More" icon="more" pressed={more} onClick={() => setMore((open) => !open)} />
          {more && <div className="popover more-panel">{extra}</div>}
        </div>
      )}
    </div>
  );
}

export function Stars({ value }: { value?: number | null }) {
  if (value == null || !Number.isFinite(Number(value)) || Number(value) <= 0) return <span className="muted">—</span>;
  const score = Math.max(0, Math.min(5, Number(value) <= 5 ? Number(value) : 5));
  const full = Math.round(score);
  return (
    <span className="stars" title={`${Number(value).toFixed(1)} of 5`}>
      <span aria-hidden="true">{'★'.repeat(full)}{'☆'.repeat(5 - full)}</span>
      <span className="stars-num">{Number(value) <= 5 ? Number(value).toFixed(1) : Number(value).toFixed(1)}</span>
    </span>
  );
}
