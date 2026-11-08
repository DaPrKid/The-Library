import { useState } from 'react';
import { api, yearOf } from '../lib/api';
import type { BookLookup } from '../lib/api';
import { Cover, Loading, Modal, toast } from './ui';

/** Add one book from Open Library, creating its author if needed. */
export function AddBook({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<BookLookup[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [monitored, setMonitored] = useState(true);
  const [searchNow, setSearchNow] = useState(true);
  const [mediaType, setMediaType] = useState<'ebook' | 'audiobook'>('ebook');
  const [searched, setSearched] = useState(false);

  const search = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!query.trim()) return;
    setLoading(true);
    setError(null);
    try {
      setResults(await api.lookupBooks(query.trim()));
      setSearched(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const add = async (book: BookLookup) => {
    setAdding(book.foreignId);
    try {
      const res = await api.addBook({
        foreignId: book.foreignId,
        title: book.title,
        authorKey: book.authorKey,
        authorName: book.authorName,
        releaseDate: book.releaseDate,
        coverUrl: book.coverUrl,
        monitored,
        searchNow,
        mediaType,
      });
      if (res.warning) toast(res.warning, 'error');
      else if (res.queued) toast(`Added “${book.title}” and grabbed ${String(res.queued.format || 'epub').toUpperCase()}`, 'success');
      else toast(`Added “${book.title}”`, 'success');
      onAdded();
      onClose();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setAdding(null);
    }
  };

  return (
    <Modal title="Add book" onClose={onClose}>
      <form className="search-row" onSubmit={search}>
        <input className="input" autoFocus placeholder="Search books — e.g. The Time Machine"
          value={query} onChange={(e) => setQuery(e.target.value)} />
        <button className="btn btn-primary" type="submit" disabled={loading}>{loading ? 'Searching…' : 'Search'}</button>
      </form>
      <p className="muted small">Metadata comes from Open Library. If the author is not in your library yet they are added with this book only.</p>

      {error && <div className="alert alert-error">{error}</div>}
      {loading && <Loading label="Looking up books…" />}
      {!loading && searched && results.length === 0 && <p className="muted">No books matched that search.</p>}

      <div className="lookup-list">
        {results.map((book) => (
          <div key={book.foreignId} className="lookup-item">
            <div className="lookup-item-main">
              <Cover url={book.coverUrl} title={book.title} size="sm" />
              <div className="lookup-info">
                <div className="lookup-name">{book.title}</div>
                <div className="muted small">
                  {book.authorName || 'Unknown author'}{book.releaseDate ? ` · ${yearOf(book.releaseDate)}` : ''}
                </div>
              </div>
            </div>
            {(mediaType === 'audiobook' ? book.audiobookAdded : book.alreadyAdded) ? (
              <span className="chip chip-muted">In library</span>
            ) : (
              <button className="btn btn-sm btn-primary" disabled={adding === book.foreignId} onClick={() => add(book)}>
                {adding === book.foreignId ? 'Adding…' : 'Add'}
              </button>
            )}
          </div>
        ))}
      </div>

      <label className="field">
        <span>Add it as</span>
        <select className="input" value={mediaType} onChange={(e) => setMediaType(e.target.value as 'ebook' | 'audiobook')}>
          <option value="ebook">Ebook</option>
          <option value="audiobook">Audiobook</option>
        </select>
        <small className="muted">The same work can be on both shelves. Each one is searched, named and stored on its own.</small>
      </label>
      <label className="checkline">
        <input type="checkbox" checked={monitored} onChange={(e) => setMonitored(e.target.checked)} />
        Monitor this book
      </label>
      <label className="checkline">
        <input type="checkbox" checked={searchNow} onChange={(e) => setSearchNow(e.target.checked)} />
        Search for a release right away
      </label>
      <p className="muted small">Books added without a release stay in Wanted and are picked up by automatic search.</p>
    </Modal>
  );
}
