import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, formatBytes } from '../lib/api';
import { cardLine } from '../lib/cardLine.js';
import type { Author, Book, BookLookup, ManualCandidate } from '../lib/api';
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
  const [params] = useSearchParams();
  const [filter, setFilter] = useState(params.get('q') || '');
  const [catalogue, setCatalogue] = useState<BookLookup[] | null>(null);
  const [catalogueState, setCatalogueState] = useState('');
  useEffect(() => { setFilter(params.get('q') || ''); }, [params]);
  useEffect(() => {
    const q = (params.get('q') || '').trim();
    if (!q) { setCatalogue(null); setCatalogueState(''); return; }
    let cancelled = false;
    setCatalogueState('Searching the catalogue…');
    api.lookupBooks(q).then((rows) => {
      if (cancelled) return;
      setCatalogue(rows);
      setCatalogueState(rows.length ? '' : 'Nothing in the catalogue matched that search.');
    }).catch((err: Error) => {
      if (!cancelled) setCatalogueState(err.message);
    });
    return () => { cancelled = true; };
  }, [params]);
  const [filterOpen, setFilterOpen] = useState(false);
  const [shelfFilter, setShelfFilter] = useState<'all' | 'available' | 'missing'>('all');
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
    () => (books.data || []).filter((b) => b.hasFile || b.monitored).filter((b) => {
      if (shelfFilter === 'available') return b.hasFile;
      if (shelfFilter === 'missing') return b.monitored && !b.hasFile;
      return true;
    }),
    [books.data, shelfFilter],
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
          <button className={filterOpen ? 'btn icon-btn active' : 'btn icon-btn'} type="button" aria-label="Filter library" title="Filter library" onClick={() => setFilterOpen((open) => !open)}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M2 3h12l-4.5 5.2V13l-3 1.2V8.2L2 3z" /></svg>
          </button>
          {filterOpen && (
            <select className="input" aria-label="Shelf filter" value={shelfFilter} onChange={(e) => setShelfFilter(e.target.value as 'all' | 'available' | 'missing')}>
              <option value="all">All on shelf</option>
              <option value="available">Available</option>
              <option value="missing">Missing</option>
            </select>
          )}
          <button className="btn" onClick={() => setImporting(true)}>Files on disk</button>
          <button className="btn" onClick={() => setAddingBook(true)}>+ Add book</button>
          <button className="btn btn-primary" onClick={() => setAdding(true)}>+ Add author</button>
        </div>
      </header>

      {catalogue && (
        <section className="panel">
          <h2>Catalogue</h2>
          {catalogueState && <p className="muted small">{catalogueState}</p>}
          <div className="lookup-list">
            {catalogue.slice(0, 8).map((hit) => (
              <div key={hit.foreignId} className="lookup-item">
                <Cover url={hit.coverUrl} title={hit.title} size="sm" />
                <div className="lookup-info">
                  <div className="lookup-name">{hit.title}</div>
                  <div className="muted small">{hit.authorName}{hit.releaseDate ? ` · ${hit.releaseDate.slice(0, 4)}` : ''}</div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
      {!catalogue && catalogueState && <p className="muted small">{catalogueState}</p>}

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
                  <div className="muted small">{cardLine(book)}</div>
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
  const [skipped, setSkipped] = useState<Record<string, boolean>>({});
  const [found, setFound] = useState<Record<string, { foreignId: string; title: string; authorName: string; authorKey: string }[]>>({});

  const accept = async (file: ManualCandidate, picked?: { title: string; authorName: string; authorKey?: string; foreignId?: string }) => {
    const proposal = file.proposal;
    const author = picked?.authorName || proposal?.authorName || '';
    if (!author) {
      toast('No catalogue match yet. Choose another, or skip this file.', 'error');
      return;
    }
    setBusy(file.path);
    try {
      const result = await api.adoptOnDisk({
        path: file.path,
        title: picked?.title || proposal?.title || file.identity?.title,
        authorName: author,
        authorKey: picked?.authorKey || proposal?.authorKey,
        foreignId: picked?.foreignId || proposal?.foreignId,
        edition: picked ? null : proposal?.edition,
      });
      toast(`Added “${result.title}” by ${result.author}. The file stayed where it was.`, 'success');
      reload();
      onDone();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const acceptHigh = async (list: ManualCandidate[]) => {
    const ready = list.filter((file) => file.proposal?.high && !skipped[file.path]);
    for (const file of ready) await accept(file);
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

  const files = (data?.files || []).filter((file) => !skipped[file.path]);
  const onShelf = files.filter((file) => file.source !== 'downloads');
  const incoming = files.filter((file) => file.source === 'downloads');
  const high = files.filter((file) => file.proposal?.high);

  const row = (file: ManualCandidate) => {
    const options = (file.ambiguous ? (data?.books || []) : file.suggestions).map((entry) => (
      'author_name' in entry
        ? { id: entry.id, label: `${entry.title} — ${entry.author_name}` }
        : { id: entry.id, label: `${entry.title} — ${entry.author}` }
    ));
    return (
      <article key={file.path} className="import-file">
        <div className="import-file-name">{file.relative}</div>
        {file.proposal ? (
          <div className="edition-choice">
            <Cover url={file.proposal.coverUrl} title={file.proposal.title} size="sm" />
            <div className="lookup-info">
              <div className="lookup-name">{file.proposal.title}</div>
              <div className="muted small">
                {file.proposal.authorName}
                {file.proposal.edition?.publisher ? ` · ${file.proposal.edition.publisher}` : ''}
                {file.proposal.edition?.year ? ` · ${file.proposal.edition.year}` : ''}
                {` · ${Math.round(file.proposal.confidence * 100)}% from ${file.identity?.source || 'filename'}`}
              </div>
            </div>
          </div>
        ) : (
          <p className="muted small">No catalogue match. {file.identity?.title || file.guess.title} stays unmatched.</p>
        )}
        <div className="import-file-meta">
          <span>{file.mediaType === 'audiobook' ? 'Audiobook' : 'Ebook'}</span>
          <span>{file.format.toUpperCase()}</span>
          <span>{formatBytes(file.size)}</span>
        </div>
        <div className="import-file-actions">
          <button className="btn btn-sm btn-primary" type="button" disabled={busy === file.path || !file.proposal} onClick={() => accept(file)}>
            {busy === file.path ? 'Working…' : 'Accept'}
          </button>
          <button className="btn btn-sm" type="button" disabled={busy === file.path} onClick={async () => {
            const q = `${file.identity?.title || file.guess.title} ${file.identity?.author || file.proposal?.authorName || ''}`.trim();
            const rows = await api.lookupBooks(q).catch(() => []);
            setFound({ ...found, [file.path]: rows.slice(0, 5).map((row) => ({ foreignId: row.foreignId, title: row.title, authorName: row.authorName, authorKey: row.authorKey })) });
          }}>
            Choose another
          </button>
          <button className="btn btn-sm" type="button" onClick={() => setSkipped({ ...skipped, [file.path]: true })}>Skip</button>
          <div className="import-select">
            <select className="input" value={choice[file.path] ?? ''}
              onChange={(e) => setChoice({ ...choice, [file.path]: e.target.value })}>
              <option value="">Match to an existing book…</option>
              {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
          </div>
          <button className="btn btn-sm" disabled={busy === file.path} onClick={() => attach(file)}>Match</button>
        </div>
        {(found[file.path] || []).map((hit) => (
          <button key={hit.foreignId} className="btn btn-sm" type="button" disabled={busy === file.path}
            onClick={() => accept(file, hit)}>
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
        Each file is identified from its tags, then searched. Accept keeps a shelf file where it is. Skip leaves it unmatched. Nothing is deleted.
      </p>
      {high.length > 0 && (
        <button className="btn btn-primary" type="button" disabled={!!busy} onClick={() => acceptHigh(high)}>
          Accept all high-confidence matches ({high.length})
        </button>
      )}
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
