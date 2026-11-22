import { useEffect, useMemo, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { api, formatBytes } from '../lib/api';
import { cardLine } from '../lib/cardLine.js';
import type { Author, Book, ManualCandidate } from '../lib/api';
import { ReleaseSearch } from '../components/AddAuthor';
import { Cover, Empty, Loading, Modal, StatusBadge, toast, useLiveLibrary } from '../components/ui';
import { Action, ActionBar } from '../components/ActionBar';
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
  const [filterOpen, setFilterOpen] = useState(false);
  const [shelfFilter, setShelfFilter] = useState<'all' | 'available' | 'missing'>('all');
  const [media, setMedia] = useState<'all' | 'ebook' | 'audiobook'>('all');
  const [view, setView] = useState<'posters' | 'table' | 'overview'>('posters');
  const [sortKey, setSortKey] = useState<'title' | 'author' | 'date' | 'size'>('title');
  const [menu, setMenu] = useState<'sort' | 'view' | 'options' | 'index' | null>(null);
  const [posterSize, setPosterSize] = useState<'sm' | 'md' | 'lg'>('md');
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState<Book | null>(null);
  const [importing, setImporting] = useState(false);
  const [working, setWorking] = useState('');

  const filteredAuthors = useMemo(() => authors.data || [], [authors.data]);

  // The Library is the shelf, not the bibliography: only books on disk, or ones
  // you chose to monitor, belong here. The rest of an author's bibliography
  // stays on their page until you ask for it.
  const shelf = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = (books.data || []).filter((b) => b.hasFile || b.monitored).filter((b) => {
      if (media !== 'all' && (b.media_type || 'ebook') !== media) return false;
      if (shelfFilter === 'available') return b.hasFile;
      if (shelfFilter === 'missing') return b.monitored && !b.hasFile;
      return true;
    }).filter((b) => !q || `${b.title} ${b.author_name}`.toLowerCase().includes(q));
    const value = (book: Book) => {
      if (sortKey === 'author') return book.author_name || '';
      if (sortKey === 'date') return book.release_date || '';
      if (sortKey === 'size') return String(book.file_size || 0).padStart(12, '0');
      return book.title || '';
    };
    return [...rows].sort((a, b) => value(a).localeCompare(value(b)));
  }, [books.data, shelfFilter, media, query, sortKey]);

  const filteredBooks = shelf;

  const refresh = useCallback(() => { authors.reload(); books.reload(); }, [authors.reload, books.reload]);
  const pending = (books.data || []).some((book) => book.enrichment_status === 'pending' || book.author_enrichment_status === 'pending')
    || (authors.data || []).some((author) => author.enrichment_status === 'pending');
  useLiveLibrary(refresh, pending);

  const stats = useMemo(() => {
    const rows = (books.data || []).filter((b) => b.hasFile || b.monitored);
    const shown = media === 'all' ? rows : rows.filter((b) => (b.media_type || 'ebook') === media);
    return {
      books: shown.length,
      available: shown.filter((b) => b.hasFile).length,
      missing: shown.filter((b) => b.monitored && !b.hasFile).length,
      monitored: shown.filter((b) => b.monitored).length,
      unmonitored: shown.filter((b) => !b.monitored).length,
      authors: new Set(shown.map((b) => b.author_id)).size,
      files: shown.filter((b) => b.hasFile).length,
      bytes: shown.reduce((sum, book) => sum + (book.file_size || 0), 0),
    };
  }, [books.data, media]);

  const letters = useMemo(() => {
    const set = new Set(shelf.map((book) => (book.title || '#').replace(/^(the|a|an)\s+/i, '').charAt(0).toUpperCase()));
    return [...set].sort();
  }, [shelf]);

  const runJob = async (label: string, work: () => Promise<string>) => {
    setWorking(label);
    try { toast(await work(), 'success'); refresh(); }
    catch (err) { toast((err as Error).message, 'error'); }
    finally { setWorking(''); }
  };

  const bulkMonitor = async (monitored: boolean) => {
    if (!selected.length) return;
    await api.monitorBooks(selected, monitored);
    toast(monitored ? 'Monitoring selected books' : 'Stopped monitoring selected books', 'success');
    setSelected([]);
    refresh();
  };

  const bulkDelete = async () => {
    if (!selected.length || !confirm(`Delete ${selected.length} book${selected.length === 1 ? '' : 's'} from the library? Files on disk stay.`)) return;
    for (const id of selected) await api.deleteBook(id, false);
    toast('Selected books removed', 'success');
    setSelected([]);
    setSelecting(false);
    refresh();
  };

  const tone = (book: Book) => {
    if (book.hasFile && book.monitored) return 'have';
    if (book.hasFile) return 'ended';
    if (book.monitored) return 'missing';
    return 'unwatched';
  };

  return (
    <div className="page">
      <div className="command-row">
        <div className="segment" role="group" aria-label="Shelf">
          <button type="button" className={media === 'audiobook' ? 'is-on' : ''} onClick={() => setMedia('audiobook')}>Audiobooks</button>
          <button type="button" className={media === 'ebook' ? 'is-on' : ''} onClick={() => setMedia('ebook')}>eBooks</button>
          <button type="button" className={media === 'all' ? 'is-on' : ''} onClick={() => setMedia('all')}>All</button>
        </div>
        <ActionBar
          extra={<>
            <div className="filter-menu">
              <Action label="Index" icon="index" pressed={menu === 'index'} onClick={() => setMenu(menu === 'index' ? null : 'index')} />
              {menu === 'index' && (
                <div className="popover letter-index" role="menu">
                  {letters.length === 0 && <span className="muted small">No books</span>}
                  {letters.map((letter) => <a key={letter} href={`#letter-${letter}`} onClick={() => setMenu(null)}>{letter}</a>)}
                </div>
              )}
            </div>
            <div className="filter-menu">
              <Action label="View" icon="view" pressed={menu === 'view'} onClick={() => setMenu(menu === 'view' ? null : 'view')} />
              {menu === 'view' && (
                <div className="popover" role="menu">
                  {(['posters', 'table', 'overview'] as const).map((id) => (
                    <button key={id} type="button" className={view === id ? 'popover-item is-selected' : 'popover-item'}
                      onClick={() => { setView(id); setMenu(null); }}>{id}</button>
                  ))}
                </div>
              )}
            </div>
            <div className="filter-menu">
              <Action label="Options" icon="options" pressed={menu === 'options'} onClick={() => setMenu(menu === 'options' ? null : 'options')} />
              {menu === 'options' && (
                <div className="popover" role="menu">
                  {(['sm', 'md', 'lg'] as const).map((size) => (
                    <button key={size} type="button" className={posterSize === size ? 'popover-item is-selected' : 'popover-item'}
                      onClick={() => { setPosterSize(size); setMenu(null); }}>Poster {size}</button>
                  ))}
                </div>
              )}
            </div>
            <div className="filter-menu">
              <Action label="Sort" icon="sort" pressed={menu === 'sort'} onClick={() => setMenu(menu === 'sort' ? null : 'sort')} />
              {menu === 'sort' && (
                <div className="popover" role="menu">
                  {(['title', 'author', 'date', 'size'] as const).map((id) => (
                    <button key={id} type="button" className={sortKey === id ? 'popover-item is-selected' : 'popover-item'}
                      onClick={() => { setSortKey(id); setMenu(null); }}>{id}</button>
                  ))}
                </div>
              )}
            </div>
            <Action label="Files" icon="files" onClick={() => setImporting(true)} />
          </>}
        >
          <Action label="Update" icon="refresh" disabled={!!working} onClick={() => runJob('update', async () => {
            const res = await api.runAuthorRefresh();
            return res.skipped || `Checked ${res.checked} author(s)`;
          })} />
          <Action label="RSS" icon="rss" disabled={!!working} onClick={() => runJob('rss', async () => {
            const res = await api.runRssSync();
            return res.skipped || `RSS checked ${res.checked}, grabbed ${res.grabbed}`;
          })} />
          <Action label="Search" icon="search" disabled={!!working} onClick={() => runJob('search', async () => {
            const res = await api.runAutoSearch(8);
            return res.skipped || `Searched ${res.searched}, grabbed ${res.grabbed}`;
          })} />
          <span className="action-divider" />
          <Action label={selecting ? 'Clear' : 'Select'} icon="select" pressed={selecting} onClick={() => {
            setSelecting((on) => !on);
            setSelected(selecting ? [] : shelf.map((book) => book.id));
          }} />
          <span className="action-divider" />
          <div className="filter-menu">
            <Action label="Filter" icon="filter" pressed={filterOpen || shelfFilter !== 'all'} onClick={() => setFilterOpen((open) => !open)} />
            {shelfFilter !== 'all' && <span className="filter-dot" />}
            {filterOpen && (
              <div className="popover" role="menu" aria-label="Shelf filter">
                {([
                  ['all', 'All on shelf'],
                  ['available', 'Available'],
                  ['missing', 'Missing'],
                ] as const).map(([id, label]) => (
                  <button key={id} type="button" role="menuitem" className={shelfFilter === id ? 'popover-item is-selected' : 'popover-item'}
                    onClick={() => { setShelfFilter(id); setFilterOpen(false); }}>{label}</button>
                ))}
              </div>
            )}
          </div>
        </ActionBar>
      </div>

      <div className="tabs">
        <button className={tab === 'authors' ? 'tab active' : 'tab'} onClick={() => setTab('authors')}>Authors</button>
        <button className={tab === 'books' ? 'tab active' : 'tab'} onClick={() => setTab('books')}>Books</button>
      </div>

      {(authors.loading || books.loading) && <Loading />}
      {(authors.error || books.error) && <div className="alert alert-error">{authors.error || books.error}</div>}

      {tab === 'authors' && !authors.loading && (
        filteredAuthors.length === 0 ? (
          <Empty title="Your library is empty" hint="Use the search at the top of the page to add an author or a book." />
        ) : (
          <div className="author-grid">
            {filteredAuthors.map((author) => <AuthorCard key={author.id} author={author} />)}
          </div>
        )
      )}

      {tab === 'books' && !books.loading && (
        filteredBooks.length === 0 ? (
          <Empty title="Nothing on the shelf" hint="Books you own or monitor appear here. Use the search at the top to add one." />
        ) : view === 'table' ? (
          <table className="table">
            <thead><tr>{selecting && <th />}<th>Title</th><th>Author</th><th>Released</th><th>Status</th></tr></thead>
            <tbody>
              {filteredBooks.map((book) => (
                <tr key={book.id} id={`letter-${(book.title || '#').replace(/^(the|a|an)\s+/i, '').charAt(0).toUpperCase()}`}>
                  {selecting && <td><input type="checkbox" checked={selected.includes(book.id)} onChange={() => setSelected((ids) => ids.includes(book.id) ? ids.filter((id) => id !== book.id) : [...ids, book.id])} /></td>}
                  <td><Link to={`/book/${book.id}`}>{book.title}</Link></td>
                  <td className="muted">{book.author_name}</td>
                  <td className="muted">{book.release_date || '—'}</td>
                  <td><StatusBadge status={book.hasFile ? 'available' : book.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : view === 'overview' ? (
          <div className="book-list">
            {filteredBooks.map((book) => (
              <div key={book.id} className={`book-row tone-${tone(book)}`}>
                <Link to={`/book/${book.id}`} className="book-title">{book.title}</Link>
                <span className="muted small">{book.author_name} · {cardLine(book)} · {book.monitored ? 'Monitored' : 'Not monitored'} · {book.media_type === 'audiobook' ? 'Audiobook' : 'E-book'}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className={`book-grid posters posters-${posterSize}`}>
            {filteredBooks.map((book) => (
              <article key={book.id} id={`letter-${(book.title || '#').replace(/^(the|a|an)\s+/i, '').charAt(0).toUpperCase()}`} className={`poster tone-${tone(book)}`}>
                {selecting && (
                  <label className="poster-check">
                    <input type="checkbox" checked={selected.includes(book.id)} onChange={() => setSelected((ids) => ids.includes(book.id) ? ids.filter((id) => id !== book.id) : [...ids, book.id])} />
                  </label>
                )}
                <Link to={`/book/${book.id}`} className="book-card-cover">
                  <Cover bookId={book.id} url={book.cover_url} title={book.title} />
                </Link>
                <div className="poster-caption">
                  <Link to={`/book/${book.id}`} className="book-title">{book.title}</Link>
                  <div className="muted small">{book.author_name}</div>
                  <div className="muted small">{book.monitored ? 'Monitored' : 'Not monitored'} · {book.media_type === 'audiobook' ? 'Audiobook' : 'E-book'}</div>
                </div>
              </article>
            ))}
          </div>
        )
      )}

      <footer className="library-legend">
        <div className="legend-keys">
          <span><i className="swatch have" /> Downloaded and monitored</span>
          <span><i className="swatch ended" /> Downloaded, not monitored</span>
          <span><i className="swatch missing" /> Missing, monitored</span>
          <span><i className="swatch unwatched" /> Missing, not monitored</span>
        </div>
        <dl className="legend-stats">
          <div><dt>Monitored</dt><dd>{stats.monitored}</dd></div>
          <div><dt>Unmonitored</dt><dd>{stats.unmonitored}</dd></div>
          <div><dt>Authors</dt><dd>{stats.authors}</dd></div>
          <div><dt>Books</dt><dd>{stats.books}</dd></div>
          <div><dt>Files</dt><dd>{stats.files}</dd></div>
          <div><dt>Total file size</dt><dd>{formatBytes(stats.bytes)}</dd></div>
        </dl>
      </footer>

      {selecting && (
        <div className="bulk-bar">
          <span>{selected.length} selected</span>
          <button className="btn btn-sm" type="button" onClick={() => bulkMonitor(true)}>Monitor</button>
          <button className="btn btn-sm" type="button" onClick={() => bulkMonitor(false)}>Unmonitor</button>
          <button className="btn btn-sm btn-danger-ghost" type="button" onClick={bulkDelete}>Delete</button>
        </div>
      )}

      {searching && <ReleaseSearch bookId={searching.id} bookTitle={searching.title} onClose={() => { setSearching(null); refresh(); }} />}
      {importing && <ManualImport onClose={() => setImporting(false)} onDone={refresh} />}
    </div>
  );
}

/** Files already on a shelf, and files waiting in downloads. Nothing is deleted. */
export function ManualImport({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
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
