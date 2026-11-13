import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, formatBytes, yearOf } from '../lib/api';
import type { Author, Book, ManualCandidate } from '../lib/api';
import { AddAuthor } from '../components/AddAuthor';
import { AddBook } from '../components/AddBook';
import { ReleaseSearch } from '../components/AddAuthor';
import { Cover, Empty, Loading, Modal, StatusBadge, toast } from '../components/ui';
import { useApi } from '../components/ui';

export default function Library() {
  const authors = useApi(() => api.authors(), []);
  const books = useApi(() => api.books(), []);
  const [tab, setTab] = useState<'authors' | 'books'>(() => {
    try {
      const saved = localStorage.getItem('shelfarr.libraryView');
      if (saved === 'authors' || saved === 'books') return saved;
    } catch { /* storage can be blocked */ }
    return 'books';
  });
  useEffect(() => {
    try { localStorage.setItem('shelfarr.libraryView', tab); } catch { /* ignore */ }
  }, [tab]);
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
  const pending = (books.data || []).some((book) => book.enrichment_status === 'pending');
  const reloadBooks = books.reload;
  useEffect(() => {
    if (!pending) return undefined;
    const timer = setInterval(() => reloadBooks(), 2000);
    return () => clearInterval(timer);
  }, [pending, reloadBooks]);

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
          <button className="btn" onClick={() => setImporting(true)}>Files on disk</button>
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
                  <Cover bookId={book.id} url={book.cover_url} title={book.title} />
                </Link>
                <div className="book-meta">
                  <Link to={`/book/${book.id}`} className="book-title" title={book.title}>{book.title}</Link>
                  <div className="muted small">{book.author_name}{book.release_date ? ` · ${yearOf(book.release_date)}` : ''}</div>
                  <div className="book-footer">
                    {book.enrichment_status === 'pending'
                      ? <span className="chip chip-warn">Updating details</span>
                      : <StatusBadge status={book.status} />}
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

/** Files already on a shelf, and files waiting in downloads. Nothing is deleted. */
function ManualImport({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { data, error, loading, reload } = useApi(() => api.manualImport(), []);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const [found, setFound] = useState<Record<string, { foreignId: string; title: string; authorName: string; authorKey: string }[]>>({});

  const adopt = async (file: ManualCandidate, picked?: { title: string; authorName: string; authorKey?: string; foreignId?: string }) => {
    const author = picked?.authorName || file.identity?.author || file.guess.author;
    if (!author) {
      toast('No author match yet. Search and pick a result, or leave the file unmatched.', 'error');
      return;
    }
    setBusy(file.path);
    try {
      const result = await api.adoptOnDisk(file.path, picked?.title || file.identity?.title || file.guess.title, author);
      toast(`Added “${result.title}” by ${result.author}. The file stayed where it was.`, 'success');
      reload();
      onDone();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const attach = async (file: ManualCandidate) => {
    const bookId = Number(choice[file.path] || 0);
    if (!bookId) { toast('Choose the book, or add it as a new one', 'error'); return; }
    setBusy(file.path);
    try {
      await api.applyManualImport(file.path, bookId);
      toast(file.source === 'library' ? 'Matched. The file was not moved.' : 'Imported from downloads', 'success');
      reload();
      onDone();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const files = data?.files || [];
  const onShelf = files.filter((file) => file.source !== 'downloads');
  const incoming = files.filter((file) => file.source === 'downloads');

  const row = (file: ManualCandidate) => {
    const options = (file.ambiguous ? (data?.books || []) : file.suggestions).map((entry) => (
      'author_name' in entry
        ? { id: entry.id, label: `${entry.title} — ${entry.author_name}` }
        : { id: entry.id, label: `${entry.title} — ${entry.author}` }
    ));
    return (
      <article key={file.path} className="import-file">
        <div className="import-file-name">{file.relative}</div>
        <div className="import-file-meta">
          {file.identity && (
            <span>
              {file.identity.unmatched ? 'Unmatched' : `Proposed ${file.identity.author}`}
              {` · ${Math.round((file.identity.confidence || 0) * 100)}% from ${file.identity.source}`}
            </span>
          )}
          <span>{file.mediaType === 'audiobook' ? 'Audiobook' : 'Ebook'}</span>
          <span>{file.format.toUpperCase()}</span>
          <span>{formatBytes(file.size)}</span>
          <span>{file.guess.title ? `“${file.guess.title}”` : 'Title unknown'}</span>
          <span>{file.identity?.author || file.guess.author || 'No author yet'}</span>
          {file.ambiguous && <span>More than one book fits</span>}
        </div>
        <div className="import-file-actions">
          {file.source === 'library' && (file.identity?.author || file.guess.author) ? (
            <button className="btn btn-sm" disabled={busy === file.path} onClick={() => adopt(file)}>
              Add under {file.identity?.author || file.guess.author}
            </button>
          ) : file.source === 'library' ? (
            <button className="btn btn-sm" disabled={busy === file.path} onClick={async () => {
              const q = `${file.identity?.title || file.guess.title} ${file.identity?.author || ''}`.trim();
              const rows = await api.lookupBooks(q).catch(() => []);
              setFound({ ...found, [file.path]: rows.slice(0, 5).map((row) => ({ foreignId: row.foreignId, title: row.title, authorName: row.authorName, authorKey: row.authorKey })) });
            }}>
              Search metadata
            </button>
          ) : (
            <span className="chip chip-quiet">Download — matching may move it</span>
          )}
          <div className="import-select">
            <select className="input" value={choice[file.path] ?? ''}
              onChange={(e) => setChoice({ ...choice, [file.path]: e.target.value })}>
              <option value="">Match to an existing book…</option>
              {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
          </div>
          <button className="btn btn-sm btn-primary" disabled={busy === file.path} onClick={() => attach(file)}>
            {busy === file.path ? 'Working…' : 'Match'}
          </button>
        </div>
        {(found[file.path] || []).map((hit) => (
          <button key={hit.foreignId} className="btn btn-sm" type="button" disabled={busy === file.path}
            onClick={() => adopt(file, hit)}>
            Use {hit.title} — {hit.authorName}
          </button>
        ))}
      </article>
    );
  };

  return (
    <Modal title="Files on disk" onClose={onClose} wide
      footer={<button className="btn" type="button" onClick={onClose}>Close</button>}>
      <p className="muted small">
        On the shelves: the file stays where it is. Nothing is renamed or deleted, and a flat name such as Misery.epub keeps that title until you match it.
      </p>
      <p className="muted small">
        In downloads: matching can move the file onto the shelf. If the title or author cannot be read from the name, choose the book or add it as new.
      </p>
      {loading && <Loading />}
      {error && <div className="alert alert-error">{error}</div>}
      {!loading && files.length === 0 && (
        <p className="muted small">Every ebook and audiobook file in the library folders is already recorded.</p>
      )}
      {onShelf.length > 0 && <h3 className="import-heading">On the shelves</h3>}
      {onShelf.map(row)}
      {incoming.length > 0 && <h3 className="import-heading">In downloads</h3>}
      {incoming.map(row)}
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
