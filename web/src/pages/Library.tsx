import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, formatBytes, yearOf } from '../lib/api';
import type { Author, Book, ManualCandidate, ManualImportTarget, ManualMatch, ReviewFile } from '../lib/api';
import { AddAuthor } from '../components/AddAuthor';
import { AddBook } from '../components/AddBook';
import { ReleaseSearch } from '../components/AddAuthor';
import { BookMenu } from '../components/BookMenu';
import { BatchEditModal } from '../components/BatchEditModal';
import { Cover, Empty, Loading, Modal, StatusBadge, toast, useAutoRefresh } from '../components/ui';
import { useApi } from '../components/ui';

type BookSort = 'title-asc' | 'title-desc' | 'added' | 'author' | 'series';
type AuthorSort = 'name-asc' | 'name-desc';
type QuickFilter = 'all' | 'missing-file' | 'no-cover' | 'no-series' | 'missing-details' | 'duplicates';
type ReadFilter = 'all' | 'unread' | 'reading' | 'read';
type RatingFilter = 'any' | '5' | '4' | '3' | '2' | '1';

// Library order: blind to case and accents, and "Book 2" comes before "Book 10".
const byName = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

const seriesOf = (book: Book) => (book.series || '').trim();

/** A sorted copy of the shelf, so the filtered list is never changed in place. */
function sortBooks(list: Book[], sort: BookSort): Book[] {
  const copy = [...list];
  if (sort === 'title-desc') return copy.sort((a, b) => byName.compare(b.title, a.title));
  if (sort === 'added') {
    // Newest first; the second test keeps the same-day order steady.
    return copy.sort((a, b) => String(b.added_at || '').localeCompare(String(a.added_at || ''))
      || byName.compare(a.title, b.title));
  }
  if (sort === 'author') {
    return copy.sort((a, b) => byName.compare(a.author_name, b.author_name) || byName.compare(a.title, b.title));
  }
  if (sort === 'series') {
    // Books in a collection sit together in reading order; loose books come after.
    return copy.sort((a, b) => {
      const aSeries = seriesOf(a);
      const bSeries = seriesOf(b);
      if (!aSeries !== !bSeries) return aSeries ? -1 : 1;
      const byCollection = byName.compare(aSeries, bSeries);
      if (byCollection) return byCollection;
      const aIndex = Number.parseFloat(a.series_index || '');
      const bIndex = Number.parseFloat(b.series_index || '');
      const aPos = Number.isFinite(aIndex) ? aIndex : Number.MAX_SAFE_INTEGER;
      const bPos = Number.isFinite(bIndex) ? bIndex : Number.MAX_SAFE_INTEGER;
      if (aPos !== bPos) return aPos - bPos;
      return byName.compare(a.title, b.title);
    });
  }
  return copy.sort((a, b) => byName.compare(a.title, b.title));
}

export default function Library() {
  const authors = useApi(() => api.authors(), []);
  const books = useApi(() => api.books(), []);
  const [tab, setTab] = useState<'authors' | 'books'>('authors');
  const [filter, setFilter] = useState('');
  const [bookSort, setBookSort] = useState<BookSort>('title-asc');
  const [authorSort, setAuthorSort] = useState<AuthorSort>('name-asc');
  const [adding, setAdding] = useState(false);
  const [addingBook, setAddingBook] = useState(false);
  const [searching, setSearching] = useState<Book | null>(null);
  const [importing, setImporting] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  // Mass edit: pick several books on the shelf, then change or remove them at once.
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [batchEditing, setBatchEditing] = useState(false);
  const [quickFilter, setQuickFilter] = useState<QuickFilter>('all');
  const [readFilter, setReadFilter] = useState<ReadFilter>('all');
  const [ratingFilter, setRatingFilter] = useState<RatingFilter>('any');
  const review = useApi(() => api.reviewQueue(), []);
  const duplicates = useApi(() => api.duplicates(), []);

  const filteredAuthors = useMemo(() => {
    const list = authors.data || [];
    if (!filter.trim()) return list;
    const q = filter.toLowerCase();
    return list.filter((a) => a.name.toLowerCase().includes(q));
  }, [authors.data, filter]);

  const visibleAuthors = useMemo(() => {
    const list = [...filteredAuthors];
    list.sort((a, b) => byName.compare(a.name, b.name));
    return authorSort === 'name-desc' ? list.reverse() : list;
  }, [filteredAuthors, authorSort]);

  // The Library is the shelf, not the bibliography: only books on disk, or ones
  // you chose to monitor, belong here. The rest of an author's bibliography
  // stays on their page until you ask for it.
  const shelf = useMemo(
    () => (books.data || []).filter((b) => b.hasFile || b.monitored),
    [books.data],
  );

  const duplicateIds = useMemo(() => {
    const ids = new Set<number>();
    for (const group of duplicates.data || []) {
      for (const book of group.books) ids.add(book.id);
    }
    return ids;
  }, [duplicates.data]);

  const filteredBooks = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const minRating = ratingFilter === 'any' ? 0 : Number(ratingFilter);
    return shelf.filter((book) => {
      if (q) {
        const haystack = [
          book.title, book.author_name, book.series || '', book.isbn || '', book.publisher || '',
          (book.tags || []).join(' '), book.language || '', book.read_status || '',
          book.release_date ? String(book.release_date).slice(0, 4) : '',
        ].join(' ').toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      if (quickFilter === 'missing-file'
        && !(!book.hasFile && (book.monitored || ['wanted', 'missing'].includes(book.status)))) return false;
      if (quickFilter === 'no-cover' && book.cover_url) return false;
      if (quickFilter === 'no-series' && seriesOf(book)) return false;
      if (quickFilter === 'missing-details'
        && !(book.hasFile && (!book.overview || !book.cover_url || !seriesOf(book)))) return false;
      if (quickFilter === 'duplicates' && !duplicateIds.has(book.id)) return false;
      if (readFilter !== 'all' && (book.read_status || 'unread') !== readFilter) return false;
      if (minRating > 0 && (Number(book.rating) || 0) < minRating) return false;
      return true;
    });
  }, [shelf, filter, quickFilter, readFilter, ratingFilter, duplicateIds]);

  const visibleBooks = useMemo(() => sortBooks(filteredBooks, bookSort), [filteredBooks, bookSort]);
  const filtersActive = !!filter.trim() || quickFilter !== 'all' || readFilter !== 'all' || ratingFilter !== 'any';
  const clearFilters = () => {
    setFilter('');
    setQuickFilter('all');
    setReadFilter('all');
    setRatingFilter('any');
  };

  const refresh = () => { authors.reload(); books.reload(); duplicates.reload(); };
  // Authors and books grow while this screen is open (a refresh, an import, a
  // download), so the shelf reloads on its own instead of showing old counts.
  useAutoRefresh(() => { authors.reload(); books.reload(); review.reload(); duplicates.reload(); }, 30_000);

  const marked = new Set(selected);

  const toggleSelected = (id: number) => setSelected((prev) =>
    prev.includes(id) ? prev.filter((entry) => entry !== id) : [...prev, id]);

  const startSelecting = () => {
    setSelecting(!selecting);
    setSelected([]);
  };

  /** Monitor or unmonitor every picked book in one request. */
  const bulkMonitor = async (monitored: boolean) => {
    if (!selected.length) return;
    setBulkBusy(true);
    try {
      const res = await api.monitorBooks(selected, monitored);
      toast(`${res.updated} book${res.updated === 1 ? '' : 's'} now ${monitored ? 'monitored' : 'unmonitored'}`, 'success');
      setSelected([]);
      setSelecting(false);
      refresh();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBulkBusy(false); }
  };

  const bulkRemove = async () => {
    if (!selected.length) return;
    if (!confirm(`Remove ${selected.length} book${selected.length === 1 ? '' : 's'} from the library?`)) return;
    // Two questions, so the second Cancel keeps the files instead of deleting them.
    const deleteFiles = confirm(
      `Also delete the file${selected.length === 1 ? '' : 's'} from disk?\n\nOK = delete the file${selected.length === 1 ? '' : 's'}.\nCancel = keep the file${selected.length === 1 ? '' : 's'}.`
    );
    setBulkBusy(true);
    try {
      const res = await api.removeBooks(selected, deleteFiles);
      toast(`Removed ${res.removed} book${res.removed === 1 ? '' : 's'}`, 'success');
      setSelected([]);
      setSelecting(false);
      refresh();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBulkBusy(false); }
  };

  const finishBatchEdit = () => {
    setBatchEditing(false);
    setSelected([]);
    setSelecting(false);
    refresh();
  };

  const stats = useMemo(() => ({
    books: shelf.length,
    available: shelf.filter((b) => b.hasFile).length,
    missing: shelf.filter((b) => b.monitored && !b.hasFile).length,
  }), [shelf]);

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Library</h1>
          <p className="muted small">
            {tab === 'books' && filtersActive
              ? `${filteredBooks.length} of ${stats.books} books`
              : `${stats.books} books`}
            {' · '}{stats.available} available · {stats.missing} missing
          </p>
        </div>
        <div className="page-actions">
          <input className="input input-search"
            placeholder={tab === 'books' ? 'Search title, author, ISBN, tags, publisher…' : 'Filter library'}
            value={filter} onChange={(e) => setFilter(e.target.value)} />
          {tab === 'authors' ? (
            <select className="input input-sort" aria-label="Sort authors" value={authorSort}
              onChange={(e) => setAuthorSort(e.target.value as AuthorSort)}>
              <option value="name-asc">Name A–Z</option>
              <option value="name-desc">Name Z–A</option>
            </select>
          ) : (
            <select className="input input-sort" aria-label="Sort books" value={bookSort}
              onChange={(e) => setBookSort(e.target.value as BookSort)}>
              <option value="title-asc">Title A–Z</option>
              <option value="title-desc">Title Z–A</option>
              <option value="added">Recently added</option>
              <option value="author">Author A–Z</option>
              <option value="series">Series</option>
            </select>
          )}
          {tab === 'books' && (
            <div className="book-filters">
              <select className="input input-sort book-filter" aria-label="Quick filter" value={quickFilter}
                onChange={(e) => setQuickFilter(e.target.value as QuickFilter)}>
                <option value="all">All books</option>
                <option value="missing-file">Missing file</option>
                <option value="no-cover">No cover</option>
                <option value="no-series">No series</option>
                <option value="missing-details">Missing details</option>
                <option value="duplicates">Duplicates</option>
              </select>
              <select className="input input-sort book-filter" aria-label="Reading status" value={readFilter}
                onChange={(e) => setReadFilter(e.target.value as ReadFilter)}>
                <option value="all">Any status</option>
                <option value="unread">Unread</option>
                <option value="reading">Reading</option>
                <option value="read">Read</option>
              </select>
              <select className="input input-sort book-filter" aria-label="Minimum rating" value={ratingFilter}
                onChange={(e) => setRatingFilter(e.target.value as RatingFilter)}>
                <option value="any">Any rating</option>
                <option value="5">5 stars</option>
                <option value="4">4+ stars</option>
                <option value="3">3+ stars</option>
                <option value="2">2+ stars</option>
                <option value="1">1+ star</option>
              </select>
            </div>
          )}
          {tab === 'books' && (
            <button className={selecting ? 'btn btn-primary' : 'btn'} onClick={startSelecting}
              title="Pick several books to change or remove them at once">
              {selecting ? 'Done' : 'Select'}
            </button>
          )}
          <button className="btn" onClick={() => setImporting(true)}>Manual import</button>
          <button className="btn" onClick={() => setAddingBook(true)}>+ Add book</button>
          <button className="btn btn-primary" onClick={() => setAdding(true)}>+ Add author</button>
        </div>
      </header>

      {(review.data?.count || 0) > 0 && (
        <div className="alert alert-warn review-banner">
          <span>
            <strong>{review.data?.count}</strong> new file{review.data?.count === 1 ? '' : 's'} appeared in downloads
            and {review.data?.count === 1 ? 'is' : 'are'} waiting to be reviewed.
          </span>
          <button className="btn btn-xs" onClick={() => setReviewing(true)}>Review files</button>
        </div>
      )}

      <div className="tabs">
        <button className={tab === 'authors' ? 'tab active' : 'tab'}
          onClick={() => { setTab('authors'); setSelecting(false); setSelected([]); }}>Authors</button>
        <button className={tab === 'books' ? 'tab active' : 'tab'} onClick={() => setTab('books')}>Books</button>
      </div>

      {tab === 'books' && selecting && (
        <div className="bulk-bar">
          <strong>{selected.length} selected</strong>
          <button className="btn btn-xs" disabled={selected.length === visibleBooks.length}
            onClick={() => setSelected(visibleBooks.map((book) => book.id))}>Select all</button>
          <button className="btn btn-xs" disabled={!selected.length} onClick={() => setSelected([])}>Clear</button>
          <div className="bulk-actions">
            <button className="btn btn-sm btn-primary" disabled={!selected.length || bulkBusy}
              onClick={() => setBatchEditing(true)}>Edit metadata</button>
            <button className="btn btn-sm" disabled={!selected.length || bulkBusy}
              onClick={() => bulkMonitor(true)}>Monitor</button>
            <button className="btn btn-sm" disabled={!selected.length || bulkBusy}
              onClick={() => bulkMonitor(false)}>Unmonitor</button>
            <button className="btn btn-sm btn-danger-ghost" disabled={!selected.length || bulkBusy}
              onClick={bulkRemove}>Remove</button>
          </div>
        </div>
      )}

      {(authors.loading || books.loading) && <Loading />}
      {(authors.error || books.error) && <div className="alert alert-error">{authors.error || books.error}</div>}

      {tab === 'authors' && !authors.loading && (
        filteredAuthors.length === 0 ? (
          <Empty title={filter ? 'No authors match that filter' : 'Your library is empty'}
            hint={filter ? 'Try a different name.' : 'Add an author to import their bibliography and start automating.'}
            action={!filter ? <button className="btn btn-primary" onClick={() => setAdding(true)}>+ Add your first author</button> : undefined} />
        ) : (
          <div className="author-grid">
            {visibleAuthors.map((author) => <AuthorCard key={author.id} author={author} />)}
          </div>
        )
      )}

      {tab === 'books' && !books.loading && (
        filteredBooks.length === 0 ? (
          filtersActive ? (
            <Empty title="No books match these filters" hint="Try a different search or clear the filters."
              action={<button className="btn" onClick={clearFilters}>Clear filters</button>} />
          ) : (
            <Empty title="Nothing on the shelf" hint="Books you own or monitor appear here. Add an author to import their bibliography, or add a single book."
              action={<button className="btn btn-primary" onClick={() => setAddingBook(true)}>+ Add a book</button>} />
          )
        ) : (
          <div className="book-grid">
            {visibleBooks.map((book) => (
              <div key={book.id}
                className={`book-card${selecting ? ' is-selecting' : ''}${marked.has(book.id) ? ' is-selected' : ''}`}
                onClick={selecting ? () => toggleSelected(book.id) : undefined}>
                {selecting ? (
                  <div className="book-card-cover is-selecting">
                    <Cover url={book.cover_url} title={book.title} />
                    <input type="checkbox" className="select-box" checked={marked.has(book.id)} readOnly
                      aria-label={`Select ${book.title}`} />
                  </div>
                ) : (
                  <Link to={`/book/${book.id}`} className="book-card-cover">
                    <Cover url={book.cover_url} title={book.title} />
                  </Link>
                )}
                <div className="book-meta">
                  {selecting
                    ? <span className="book-title" title={book.title}>{book.title}</span>
                    : <Link to={`/book/${book.id}`} className="book-title" title={book.title}>{book.title}</Link>}
                  <div className="muted small">{book.author_name}{book.release_date ? ` · ${yearOf(book.release_date)}` : ''}</div>
                  <div className="book-footer">
                    <StatusBadge status={book.status} />
                    {!selecting && (
                      <div className="book-footer-actions">
                        {book.hasFile ? (
                          <a className="btn btn-xs" href={`/api/books/${book.id}/file`}>Download</a>
                        ) : (
                          <button className="btn btn-xs" onClick={() => setSearching(book)}>Search</button>
                        )}
                        <BookMenu book={book} onChanged={refresh} />
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {batchEditing && (
        <BatchEditModal ids={selected}
          onClose={() => setBatchEditing(false)} onDone={finishBatchEdit} />
      )}
      {adding && <AddAuthor onClose={() => setAdding(false)} onAdded={refresh} />}
      {addingBook && <AddBook onClose={() => setAddingBook(false)} onAdded={refresh} />}
      {searching && <ReleaseSearch bookId={searching.id} bookTitle={searching.title} onClose={() => { setSearching(null); refresh(); }} />}
      {importing && <ManualImport onClose={() => setImporting(false)} onDone={refresh} />}
      {reviewing && (
        <ReviewQueue files={review.data?.files || []} onClose={() => setReviewing(false)}
          onReview={() => { setReviewing(false); setImporting(true); }} onChanged={review.reload} />
      )}
    </div>
  );
}

/**
 * The files the downloads watcher noticed. Nothing here is imported
 * automatically: each row either opens the manual import screen or is dismissed.
 */
function ReviewQueue({ files, onClose, onReview, onChanged }: {
  files: ReviewFile[];
  onClose: () => void;
  onReview: () => void;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(0);

  const dismiss = async (file: ReviewFile) => {
    setBusy(file.id);
    try {
      await api.dismissReview(file.id);
      toast('Ignored — it will not be offered again', 'success');
      onChanged();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(0); }
  };

  return (
    <Modal title="New files in downloads" onClose={onClose} wide
      footer={<>
        <button className="btn" type="button" onClick={onClose}>Close</button>
        <button className="btn btn-primary" type="button" onClick={onReview}>Open manual import</button>
      </>}>
      <p className="muted small">
        Files that arrived without Shelfarr grabbing them. A clear match is filed automatically; these need a
        person. Pick the book on the manual import screen, or ignore the ones you do not want.
      </p>
      {files.length === 0 && <p className="muted small">Nothing waiting. The watcher checks the downloads folder on a timer.</p>}
      <div className="import-list">
        {files.map((file) => (
          <div key={file.id} className="import-row">
            <Cover title={file.guess.title || file.relative} size="sm" />
            <div className="import-info">
              <div className="import-file" title={file.path}>{file.relative}</div>
              <div className="muted small">
                {(file.format || '').toUpperCase()} · {formatBytes(file.size)}
                                  {file.guess.title ? ` · looks like “${file.guess.title}”${file.guess.author ? ` by ${file.guess.author}` : ''}` : ''}
              </div>
              {file.auto_error && (
                <div className="alert alert-warn small">Automatic import refused it: {file.auto_error}</div>
              )}
            </div>
            <button className="btn btn-sm btn-ghost" disabled={busy === file.id} onClick={() => dismiss(file)}>
              {busy === file.id ? 'Ignoring…' : 'Ignore'}
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

/**
 * Files in downloads that no book owns. Each one is matched against the shelf
 * and against Open Library, and the best match is chosen before the screen even
 * opens — importing is one click unless the guess is wrong.
 */
function ManualImport({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { data, error, loading, reload } = useApi(() => api.manualImport(), []);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  // Rows past the screen's lookup budget are resolved when their menu is opened.
  const [extra, setExtra] = useState<Record<string, ManualMatch[]>>({});
  const [lookingUp, setLookingUp] = useState('');

  const shelf = data?.books || [];
  const matchesOf = (file: ManualCandidate) => extra[file.path] || file.matches;
  const valueOf = (file: ManualCandidate) => choice[file.path]
    ?? (file.suggestions[0] ? `book:${file.suggestions[0].id}` : matchesOf(file)[0] ? `work:${matchesOf(file)[0].foreignId}` : '');

  const lookup = async (file: ManualCandidate) => {
    if (!file.lookupPending || extra[file.path] || lookingUp) return;
    setLookingUp(file.path);
    try {
      const result = await api.lookupManual(file.guess);
      setExtra((prev) => ({ ...prev, [file.path]: result.matches }));
      if (result.error) toast(`Open Library: ${result.error}`, 'error');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setLookingUp(''); }
  };

  const targetOf = (file: ManualCandidate, value: string): ManualImportTarget | null => {
    if (value.startsWith('book:')) return { bookId: Number(value.slice('book:'.length)) };
    if (!value.startsWith('work:')) return null;
    const match = matchesOf(file).find((entry) => entry.foreignId === value.slice('work:'.length));
    if (!match) return null;
    return {
      work: { foreignId: match.foreignId, title: match.title, author: match.author, authorKey: match.authorKey, year: match.year },
    };
  };

  const apply = async (file: ManualCandidate) => {
    const target = targetOf(file, valueOf(file));
    if (!target) { toast('Pick the book this file belongs to', 'error'); return; }
    setBusy(file.path);
    try {
      const result = await api.applyManualImport(file.path, target, file.paths);
      toast(result.files && result.files > 1
        ? `Imported ${result.files} files as one audiobook`
        : 'Imported into the library', 'success');
      reload();
      onDone();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  // Only rows whose match is unambiguous are offered as a batch; everything else
  // keeps its dropdown so a wrong guess is never filed in bulk.
  const confident = (data?.files || []).filter((file) => file.confident && targetOf(file, valueOf(file)));

  const importConfident = async () => {
    if (!confident.length) return;
    setBulkBusy(true);
    try {
      const items = confident.map((file) => ({
        path: file.path, paths: file.paths, ...(targetOf(file, valueOf(file)) as ManualImportTarget),
      }));
      const result = await api.bulkManualImport(items);
      toast(`Imported ${result.imported}${result.failed ? `, ${result.failed} failed` : ''}`, result.failed ? 'error' : 'success');
      reload();
      onDone();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBulkBusy(false); }
  };

  return (
    <Modal title="Manual import" onClose={onClose} wide
      footer={<>
        <button className="btn" type="button" onClick={onClose}>Close</button>
        {confident.length > 0 && (
          <button className="btn btn-primary" type="button" onClick={importConfident} disabled={bulkBusy}>
            {bulkBusy ? 'Importing…' : `Import ${confident.length} confident match${confident.length === 1 ? '' : 'es'}`}
          </button>
        )}
      </>}>
      <p className="muted small">
        Files in the downloads folder that no book owns. Shelfarr reads each filename, looks the book up
        in Open Library and picks the match for you — change it before importing if it is wrong.
      </p>
      {data?.truncated && (
        <div className="alert alert-warn">
          There are more files in downloads than one screen lists. Import some of these, then reopen this screen
          to see the rest.
        </div>
      )}
      {data?.lookupLimited && (
        <div className="alert alert-warn">
          Only the first few filenames were looked up in Open Library in this pass. Open a row's book menu to
          look that file up; everything without a match still has its library suggestions.
        </div>
      )}
      {loading && <Loading />}
      {error && <div className="alert alert-error">{error}</div>}
      {!loading && (data?.files.length || 0) === 0 && (
        <p className="muted small">Nothing to import — every file in downloads is already in the library.</p>
      )}
      <div className="import-list">
        {(data?.files || []).map((file) => {
          const value = valueOf(file);
          const target = targetOf(file, value);
          const match = target?.work ? matchesOf(file).find((entry) => entry.foreignId === target.work!.foreignId) : null;
          const book = target?.bookId ? shelf.find((entry) => entry.id === target.bookId) : null;
          const label = match?.title || book?.title || file.guess.title;
          return (
            <div key={file.path} className="import-row">
              <Cover url={match?.coverUrl} title={label} size="sm" />
              <div className="import-info">
                <div className="import-file" title={file.relative}>{file.relative}</div>
                <div className="muted small">
                  {file.format.toUpperCase()} · {formatBytes(file.size)}
                  {file.folder && file.fileCount ? ` · ${file.fileCount} tracks, imported as one audiobook` : ''}
                  {match ? ` · Open Library${match.year ? ` · ${match.year}` : ''}` : ''}
                  {book ? ' · in the library' : ''}
                  {!match && !book && (!file.lookupPending || extra[file.path]) ? ' · no match found' : ''}
                  {file.lookupPending && !extra[file.path]
                    ? (lookingUp === file.path ? ' · looking up…' : ' · open the book menu to look it up')
                    : ''}
                  {file.confident ? ' · confident' : ''}
                </div>
                {file.lookupError && (
                  <div className="muted small lookup-error">Lookup failed: {file.lookupError} — pick the book below.</div>
                )}
              </div>
              <select className="input import-select" value={value} onFocus={() => lookup(file)}
                onChange={(e) => setChoice({ ...choice, [file.path]: e.target.value })}>
                <option value="">Choose a book…</option>
                {matchesOf(file).length > 0 && (
                  <optgroup label="From Open Library — creates the book">
                    {matchesOf(file).map((entry) => (
                      <option key={entry.foreignId} value={`work:${entry.foreignId}`}>
                        {entry.title}{entry.author ? ` — ${entry.author}` : ''}{entry.year ? ` (${entry.year})` : ''}
                      </option>
                    ))}
                  </optgroup>
                )}
                {shelf.length > 0 && (
                  <optgroup label="Already in the library">
                    {shelf.map((entry) => (
                      <option key={entry.id} value={`book:${entry.id}`}>{entry.title} — {entry.author_name}</option>
                    ))}
                  </optgroup>
                )}
              </select>
              <button className="btn btn-sm btn-primary" disabled={busy === file.path || !target}
                onClick={() => apply(file)}>
                {busy === file.path ? 'Importing…' : 'Import'}
              </button>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

function AuthorCard({ author }: { author: Author }) {
  const initials = author.name.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  // Only watched books count: an unmonitored backlist is not missing, it is off.
  const missing = author.missing_count || 0;
  return (
    <Link to={`/author/${author.id}`} className="author-card">
      {author.image_url ? (
        <img className="author-avatar" src={author.image_url} alt="" loading="lazy" />
      ) : (
        <div className="author-avatar author-avatar-fallback">{initials}</div>
      )}
      <div className="author-meta">
        <div className="author-name">{author.name}</div>
        <div className="muted small">
          {author.book_count || 0} book{(author.book_count || 0) === 1 ? '' : 's'} · {author.file_count || 0} file{(author.file_count || 0) === 1 ? '' : 's'}
        </div>
        <div className="author-tags">
          {author.monitored ? <span className="dot dot-on" title="Monitored" /> : <span className="dot" title="Unmonitored" />}
          {missing > 0 && <span className="chip chip-warn">{missing} missing</span>}
        </div>
      </div>
    </Link>
  );
}
