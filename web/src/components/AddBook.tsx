import { useEffect, useState } from 'react';
import { api, yearOf } from '../lib/api';
import type { BookLookup } from '../lib/api';
import { Cover, Loading, Modal, toast } from './ui';
import { AuthorSettingsFields, DEFAULT_AUTHOR_SETTINGS } from './AuthorSettingsFields';
import type { AuthorSettingsValue } from './AuthorSettingsFields';

/** Add one book from Hardcover (Open Library fallback), creating its author if needed. */
export function AddBook({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<BookLookup[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [monitored, setMonitored] = useState(true);
  const [searchNow, setSearchNow] = useState(true);
  const [searched, setSearched] = useState(false);
  const [searchedFor, setSearchedFor] = useState('');
  // The same questions the author screen asks, answered for this one book. They
  // sit above the results so the answer is there before the Add button is reached.
  const [settings, setSettings] = useState<AuthorSettingsValue>({
    ...DEFAULT_AUTHOR_SETTINGS, mediaType: 'ebook',
  });

  const search = async (term: string) => {
    setLoading(true);
    setError(null);
    try {
      setResults(await api.lookupBooks(term));
      setSearched(true);
      setSearchedFor(term);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const submit = (event?: React.FormEvent) => {
    event?.preventDefault();
    const term = query.trim();
    if (term) void search(term);
  };

  // Recommended books appear on their own once typing stops for 5 seconds.
  useEffect(() => {
    const term = query.trim();
    if (term.length < 3 || term === searchedFor) return;
    const timer = setTimeout(() => { void search(term); }, 5000);
    return () => clearTimeout(timer);
    // `search` only sets state, so the query is the whole input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, searchedFor]);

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
        mediaType: settings.mediaType || 'ebook',
        qualityProfileId: settings.qualityProfileId,
        rootFolderId: settings.rootFolderId,
        releaseProfileId: settings.releaseProfileId,
      });
      if (res.warning) toast(res.warning, 'error');
      else if (res.queued) toast(`Added “${book.title}” and grabbed ${String(res.queued.format || 'epub').toUpperCase()}`, 'success');
      else if (res.pending) toast(`Added “${book.title}” — filling in metadata and searching in the background`, 'success');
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
      <form className="search-row" onSubmit={submit}>
        <input className="input" autoFocus placeholder="Search books — e.g. The Time Machine"
          value={query} onChange={(e) => setQuery(e.target.value)} />
        <button className="btn btn-primary" type="submit" disabled={loading}>{loading ? 'Searching…' : 'Search'}</button>
      </form>
      <p className="muted small">
        Metadata comes from Hardcover when a token is set, with Open Library as the fallback. Recommendations appear 5 seconds after you stop typing.
        If the author is not in your library yet they are added with this book only.
      </p>

      <section className="settings-block">
        <h3>Book settings</h3>
        <p className="muted small">Anything left on its default follows the author.</p>
        <AuthorSettingsFields value={settings} showMonitor={false} showMediaType
          onChange={(patch) => setSettings({ ...settings, ...patch })} />
        <div className="check-row">
          <label className="checkline">
            <input type="checkbox" checked={monitored} onChange={(e) => setMonitored(e.target.checked)} />
            Monitor this book
          </label>
          <label className="checkline">
            <input type="checkbox" checked={searchNow} onChange={(e) => setSearchNow(e.target.checked)} />
            Search for a release right away
          </label>
        </div>
        <p className="muted small">
          Books added without a release stay in Wanted and are picked up by automatic search.
          Adding one book does not monitor the other books of its author.
        </p>
      </section>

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
            {book.alreadyAdded ? (
              <span className="chip chip-muted">In library</span>
            ) : (
              <button className="btn btn-sm btn-primary" disabled={adding === book.foreignId} onClick={() => add(book)}>
                {adding === book.foreignId ? 'Adding…' : 'Add'}
              </button>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}
