import { useCallback, useEffect, useState } from 'react';
import { api, formatBytes } from '../lib/api';
import type { AuthorLookup, Release } from '../lib/api';
import { Loading, Modal, StatusBadge, toast } from './ui';

/** Manual release search for a single book, with a grab action per release. */
export function ReleaseSearch({ bookId, bookTitle, onClose, embedded = false }: {
  bookId: number; bookTitle: string; onClose?: () => void; embedded?: boolean;
}) {
  const [state, setState] = useState<{
    query: string;
    releases: Release[];
    rejected: number;
    rejections?: { title: string; indexer: string; reason: string }[];
    errors: { indexer: string; error: string }[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [grabbing, setGrabbing] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);

  const search = useCallback(async (term?: string) => {
    setLoading(true);
    setError(null);
    try {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 40000);
      try {
        const res = await api.releases(bookId, term, controller.signal);
        setState(res);
        setQuery(res.query);
      } finally {
        window.clearTimeout(timer);
      }
    } catch (err) {
      const aborted = err instanceof DOMException && err.name === 'AbortError';
      setError(aborted ? 'The search took too long. Check Settings → Indexers, then try again.' : (err as Error).message);
      setState(null);
    } finally {
      setLoading(false);
    }
  }, [bookId]);

  useEffect(() => { search(); }, [search]);

  const grab = async (release: Release) => {
    setGrabbing(release.guid);
    try {
      await api.grab({ bookId, release });
      toast(`Sent "${release.title}" to the download client`, 'success');
      onClose?.();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setGrabbing(null);
    }
  };

  const panel = (
    <>
      <form className="search-row" onSubmit={(e) => { e.preventDefault(); search(query); }}>
        <input className="input" value={query} placeholder="Search terms" onChange={(e) => setQuery(e.target.value)} />
        <button className="btn" type="submit" disabled={loading}>{loading ? 'Searching…' : 'Search'}</button>
      </form>

      {error && <div className="alert alert-error">{error}</div>}
      {loading && <Loading label="Searching indexers…" />}
      {!loading && state && (
        <>
          {state.errors.length > 0 && (
            <div className="alert alert-warn">
              {state.errors.map((e) => <div key={e.indexer}><strong>{e.indexer}:</strong> {e.error}</div>)}
            </div>
          )}
          {state.rejected > 0 && (
            <details className="rejections">
              <summary className="muted small">
                {state.rejected} release(s) skipped — see why
              </summary>
              <ul className="rejections-list" style={{ maxHeight: 170, overflow: 'auto', margin: '6px 0 0', paddingLeft: 18 }}>
                {(state.rejections || []).map((row, index) => (
                  <li key={`${row.indexer}-${index}`} className="small">
                    <span className="muted">{row.indexer}</span> · {row.title} — <strong>{row.reason}</strong>
                  </li>
                ))}
                {(state.rejections || []).length === 0 && (
                  <li className="muted small">No reasons were recorded for these.</li>
                )}
              </ul>
            </details>
          )}
          <p className="muted small">{state.releases.length} release(s) for “{state.query}”. Edit the terms above if this edition is not listed.</p>
          {state.releases.length === 0 ? (
            <p className="muted">No releases found. Try different search terms, or add an indexer in Settings → Indexers.</p>
          ) : (
            <table className="table">
              <thead>
                <tr><th>Release</th><th>Indexer</th><th>Format</th><th>Size</th><th /></tr>
              </thead>
              <tbody>
                {state.releases.map((release) => (
                  <tr key={`${release.indexerId}-${release.guid}`}>
                    <td className="cell-title" title={release.title}>{release.title}</td>
                    <td className="muted">{release.indexerName}</td>
                    <td><span className="chip">{release.format.toUpperCase()}</span></td>
                    <td className="muted">{release.size ? formatBytes(release.size) : '—'}</td>
                    <td className="cell-actions">
                      <button className="btn btn-sm btn-primary" disabled={grabbing === release.guid} onClick={() => grab(release)}>
                        {grabbing === release.guid ? 'Sending…' : 'Grab'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
      {!loading && !error && !state && <p className="muted">Search did not return a result.</p>}
    </>
  );
  if (embedded) return <div className="release-panel">{panel}</div>;
  return (
    <Modal title={`Search releases — ${bookTitle}`} onClose={onClose || (() => undefined)} wide
      footer={<span className="muted">Releases come from the enabled indexers. Grabbing one sends it to your download client.</span>}>
      {panel}
    </Modal>
  );
}

/** Add an author (with their bibliography) from Open Library. */
export function AddAuthor({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<AuthorLookup[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [monitored, setMonitored] = useState(true);
  const [searched, setSearched] = useState(false);

  const search = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!query.trim()) return;
    setLoading(true);
    setError(null);
    try {
      setResults(await api.lookupAuthors(query.trim()));
      setSearched(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const add = async (author: AuthorLookup) => {
    setAdding(author.foreignId);
    try {
      const res = await api.addAuthor({ foreignId: author.foreignId, name: author.name, monitored, description: author.description });
      if (res.warning) toast(res.warning, 'error');
      else toast(`Added ${author.name} with ${res.booksAdded} book${res.booksAdded === 1 ? '' : 's'}`, 'success');
      onAdded();
      onClose();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setAdding(null);
    }
  };

  return (
    <Modal title="Add author" onClose={onClose}>
      <form className="search-row" onSubmit={search}>
        <input className="input" autoFocus placeholder="Search authors — e.g. Ursula K. Le Guin"
          value={query} onChange={(e) => setQuery(e.target.value)} />
        <button className="btn btn-primary" type="submit" disabled={loading}>{loading ? 'Searching…' : 'Search'}</button>
      </form>
      <p className="muted small">Metadata is provided by Open Library. Adding an author also imports their bibliography.</p>

      {error && <div className="alert alert-error">{error}</div>}
      {loading && <Loading label="Looking up authors…" />}

      {!loading && searched && results.length === 0 && <p className="muted">No authors matched that search.</p>}

      <div className="lookup-list">
        {results.map((author) => (
          <div key={author.foreignId} className="lookup-item">
            <div className="lookup-info">
              <div className="lookup-name">{author.name}</div>
              <div className="muted small">
                {author.workCount ? `${author.workCount} works` : 'Open Library author'}
                {author.topWork ? ` · ${author.topWork}` : ''}
              </div>
            </div>
            {author.alreadyAdded ? (
              <span className="chip chip-muted">In library</span>
            ) : (
              <button className="btn btn-sm btn-primary" disabled={adding === author.foreignId} onClick={() => add(author)}>
                {adding === author.foreignId ? 'Adding…' : 'Add'}
              </button>
            )}
          </div>
        ))}
      </div>

      <label className="checkline">
        <input type="checkbox" checked={monitored} onChange={(e) => setMonitored(e.target.checked)} />
        Monitor this author and their books
      </label>
      <p className="muted small">Monitored books appear in Wanted and can be found automatically.</p>
      <div className="muted small">Status legend: <StatusBadge status="available" /> <StatusBadge status="downloading" /> <StatusBadge status="wanted" /></div>
    </Modal>
  );
}
