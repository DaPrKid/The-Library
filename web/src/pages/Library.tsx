import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, formatBytes, yearOf } from '../lib/api';
import type { Author, Book, ManualCandidate, ManualImportTarget } from '../lib/api';
import { AddAuthor } from '../components/AddAuthor';
import { AddBook } from '../components/AddBook';
import { ReleaseSearch } from '../components/AddAuthor';
import { Cover, Empty, Loading, Modal, StatusBadge, toast } from '../components/ui';
import { useApi } from '../components/ui';

export default function Library() {
  const authors = useApi(() => api.authors(), []);
  const books = useApi(() => api.books(), []);
  const [tab, setTab] = useState<'authors' | 'books'>('authors');
  const [filter, setFilter] = useState('');
  const [adding, setAdding] = useState(false);
  const [addingBook, setAddingBook] = useState(false);
  const [searching, setSearching] = useState<Book | null>(null);
  const [importing, setImporting] = useState(false);

  const filteredAuthors = useMemo(() => {
    const list = authors.data || [];
    if (!filter.trim()) return list;
    const q = filter.toLowerCase();
    return list.filter((a) => a.name.toLowerCase().includes(q));
  }, [authors.data, filter]);

  // The Library is the shelf, not the bibliography: only books on disk, or ones
  // you chose to monitor, belong here. The rest of an author's bibliography
  // stays on their page until you ask for it.
  const shelf = useMemo(
    () => (books.data || []).filter((b) => b.hasFile || b.monitored),
    [books.data],
  );

  const filteredBooks = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? shelf.filter((b) => `${b.title} ${b.author_name}`.toLowerCase().includes(q)) : shelf;
  }, [shelf, filter]);

  const refresh = () => { authors.reload(); books.reload(); };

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
          <p className="muted small">{stats.books} books · {stats.available} available · {stats.missing} missing</p>
        </div>
        <div className="page-actions">
          <input className="input input-search" placeholder="Filter library" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <button className="btn" onClick={() => setImporting(true)}>Manual import</button>
          <button className="btn" onClick={() => setAddingBook(true)}>+ Add book</button>
          <button className="btn btn-primary" onClick={() => setAdding(true)}>+ Add author</button>
        </div>
      </header>

      <div className="tabs">
        <button className={tab === 'authors' ? 'tab active' : 'tab'} onClick={() => setTab('authors')}>Authors</button>
        <button className={tab === 'books' ? 'tab active' : 'tab'} onClick={() => setTab('books')}>Books</button>
      </div>

      {(authors.loading || books.loading) && <Loading />}
      {(authors.error || books.error) && <div className="alert alert-error">{authors.error || books.error}</div>}

      {tab === 'authors' && !authors.loading && (
        filteredAuthors.length === 0 ? (
          <Empty title={filter ? 'No authors match that filter' : 'Your library is empty'}
            hint={filter ? 'Try a different name.' : 'Add an author to import their bibliography and start automating.'}
            action={!filter ? <button className="btn btn-primary" onClick={() => setAdding(true)}>+ Add your first author</button> : undefined} />
        ) : (
          <div className="author-grid">
            {filteredAuthors.map((author) => <AuthorCard key={author.id} author={author} />)}
          </div>
        )
      )}

      {tab === 'books' && !books.loading && (
        filteredBooks.length === 0 ? (
          <Empty title="Nothing on the shelf" hint="Books you own or monitor appear here. Add an author to import their bibliography, or add a single book."
            action={<button className="btn btn-primary" onClick={() => setAddingBook(true)}>+ Add a book</button>} />
        ) : (
          <div className="book-grid">
            {filteredBooks.map((book) => (
              <div key={book.id} className="book-card">
                <Link to={`/book/${book.id}`} className="book-card-cover">
                  <Cover url={book.cover_url} title={book.title} />
                </Link>
                <div className="book-meta">
                  <Link to={`/book/${book.id}`} className="book-title" title={book.title}>{book.title}</Link>
                  <div className="muted small">{book.author_name}{book.release_date ? ` · ${yearOf(book.release_date)}` : ''}</div>
                  <div className="book-footer">
                    <StatusBadge status={book.status} />
                    {book.hasFile ? (
                      <a className="btn btn-xs" href={`/api/books/${book.id}/file`}>Download</a>
                    ) : (
                      <button className="btn btn-xs" onClick={() => setSearching(book)}>Search</button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {adding && <AddAuthor onClose={() => setAdding(false)} onAdded={refresh} />}
      {addingBook && <AddBook onClose={() => setAddingBook(false)} onAdded={refresh} />}
      {searching && <ReleaseSearch bookId={searching.id} bookTitle={searching.title} onClose={() => { setSearching(null); refresh(); }} />}
      {importing && <ManualImport onClose={() => setImporting(false)} onDone={refresh} />}
    </div>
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

  const shelf = data?.books || [];
  const valueOf = (file: ManualCandidate) => choice[file.path]
    ?? (file.suggestions[0] ? `book:${file.suggestions[0].id}` : file.matches[0] ? `work:${file.matches[0].foreignId}` : '');

  const targetOf = (file: ManualCandidate, value: string): ManualImportTarget | null => {
    if (value.startsWith('book:')) return { bookId: Number(value.slice('book:'.length)) };
    if (!value.startsWith('work:')) return null;
    const match = file.matches.find((entry) => entry.foreignId === value.slice('work:'.length));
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
      await api.applyManualImport(file.path, target);
      toast('Imported into the library', 'success');
      reload();
      onDone();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  return (
    <Modal title="Manual import" onClose={onClose} wide
      footer={<button className="btn" type="button" onClick={onClose}>Close</button>}>
      <p className="muted small">
        Files in the downloads folder that no book owns. Shelfarr reads each filename, looks the book up
        in Open Library and picks the match for you — change it before importing if it is wrong.
      </p>
      {loading && <Loading />}
      {error && <div className="alert alert-error">{error}</div>}
      {!loading && (data?.files.length || 0) === 0 && (
        <p className="muted small">Nothing to import — every file in downloads is already in the library.</p>
      )}
      <div className="import-list">
        {(data?.files || []).map((file) => {
          const value = valueOf(file);
          const target = targetOf(file, value);
          const match = target?.work ? file.matches.find((entry) => entry.foreignId === target.work!.foreignId) : null;
          const book = target?.bookId ? shelf.find((entry) => entry.id === target.bookId) : null;
          const label = match?.title || book?.title || file.guess.title;
          return (
            <div key={file.path} className="import-row">
              <Cover url={match?.coverUrl} title={label} size="sm" />
              <div className="import-info">
                <div className="import-file" title={file.relative}>{file.relative}</div>
                <div className="muted small">
                  {file.format.toUpperCase()} · {formatBytes(file.size)}
                  {match ? ` · Open Library${match.year ? ` · ${match.year}` : ''}` : ''}
                  {book ? ' · in the library' : ''}
                  {!match && !book ? ' · no match found' : ''}
                </div>
              </div>
              <select className="input import-select" value={value}
                onChange={(e) => setChoice({ ...choice, [file.path]: e.target.value })}>
                <option value="">Choose a book…</option>
                {file.matches.length > 0 && (
                  <optgroup label="From Open Library — creates the book">
                    {file.matches.map((entry) => (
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
  const missing = (author.book_count || 0) - (author.file_count || 0);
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
