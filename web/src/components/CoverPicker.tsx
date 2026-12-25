import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { Book, CoverSearchResult } from '../lib/api';
import { Cover, Loading, Modal } from './ui';

/**
 * Finds candidate jacket images for a book and lets the user copy one URL
 * into the metadata form. Nothing is saved here: the editor stages the URL in
 * "Changes to save" so Save (and undo) apply it with the rest of the edit.
 */
export function CoverPicker({ book, currentUrl = '', onPick, onClose }: {
  book: Book;
  currentUrl?: string;
  onPick: (url: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<CoverSearchResult | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    api.coverSearch(book.id)
      .then((response) => { if (alive) setResult(response); })
      .catch((err) => { if (alive) { setResult(null); setError((err as Error).message); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [book.id]);

  const search = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoading(true);
    setError('');
    try {
      const q = query.trim();
      setResult(await api.coverSearch(book.id, q ? { q } : {}));
    } catch (err) {
      setResult(null);
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const candidates = result?.results || [];
  const initials = book.title.split(/\s+/).slice(0, 2).map((word) => word[0]).join('').toUpperCase();

  return (
    <Modal title={`Find a cover — ${book.title}`} onClose={onClose} wide
      footer={<button className="btn" type="button" onClick={onClose}>Close</button>}>
      <div className="cover-picker">
        <p className="muted small">
          Pick a cover by title, author or ISBN. The cover is added to your changes and saved only when you press Save.
        </p>
        <form className="cover-picker-form" onSubmit={search}>
          <input className="input" value={query} onChange={(e) => setQuery(e.target.value)}
            placeholder="Title, author or ISBN — empty uses this book's details"
            aria-label="Search covers by title, author or ISBN" />
          <button className="btn btn-primary" type="submit" disabled={loading}>
            {loading ? 'Searching…' : 'Search'}
          </button>
        </form>
        {error && <div className="alert alert-error small">{error}</div>}
        {result?.errors && result.errors.length > 0 && (
          <div className="alert alert-warn small">
            Some cover sources did not answer: {result.errors.join(' · ')}
          </div>
        )}
        {loading && <Loading label="Looking for covers…" />}
        {!loading && !error && result && candidates.length === 0 && (
          <p className="muted small">
            No covers found{result.query ? ` for “${result.query}”` : ''}. Try a different title, author or ISBN.
          </p>
        )}
        {!loading && candidates.length > 0 && (
          <>
            <p className="muted small cover-picker-count">
              {candidates.length} cover{candidates.length === 1 ? '' : 's'}
              {result?.query ? ` for “${result.query}”` : ''}
            </p>
            <div className="cover-picker-grid">
              {candidates.map((candidate) => {
                const active = currentUrl && currentUrl === candidate.url;
                return (
                  <button key={candidate.url} type="button"
                    className={`cover-picker-item${active ? ' is-current' : ''}`}
                    onClick={() => onPick(candidate.url)}
                    title={`Use this cover from ${candidate.label}`}>
                    <span className="cover-picker-frame">
                      {candidate.url
                        ? <Cover url={candidate.url} title={book.title} size="md" />
                        : <span className="cover cover-md cover-fallback">{initials || '?'}</span>}
                    </span>
                    <span className="cover-picker-label">{candidate.label}</span>
                    <span className="cover-picker-meta">
                      <span className="chip">{candidate.source === 'google' ? 'Google Books' : 'Open Library'}</span>
                      {active && <span className="chip chip-accent">current</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
