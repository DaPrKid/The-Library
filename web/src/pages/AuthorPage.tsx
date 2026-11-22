import { useCallback, useState } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ManualImport } from './Library';
import { api, bookFileUrl, formatBytes, formatDate, yearOf } from '../lib/api';
import type { Book } from '../lib/api';
import { Cover, Loading, Prose, StatusBadge, toast, useApi, useLiveLibrary } from '../components/ui';
import { Action, ActionBar, Icon, Stars } from '../components/ActionBar';
import { groupSeries, seriesHeading, seriesPositionLabel, volumeTitle } from '../lib/seriesGroups.js';
import { allowedLanguages, dedupeWorks } from '../../../server/lib/works.js';
import { ReleaseSearch } from '../components/AddAuthor';

const seriesNameOf = (book: Book) => (book.series || '').trim();

function AuthorBooks({
  title, hint, books, row, collapsed, setCollapsed, seriesHeader, emptyNote,
}: {
  title: string;
  hint: string;
  books: Book[];
  row: (book: Book) => ReactNode;
  collapsed: Record<string, boolean>;
  setCollapsed: Dispatch<SetStateAction<Record<string, boolean>>>;
  seriesHeader: (name: string, list: Book[], key: string) => ReactNode;
  emptyNote?: string;
}) {
  const seriesMap = new Map<string, Book[]>();
  const standalone: Book[] = [];
  for (const book of books) {
    const name = seriesNameOf(book);
    if (!name) { standalone.push(book); continue; }
    const list = seriesMap.get(name);
    if (list) list.push(book);
    else seriesMap.set(name, [book]);
  }
  const seriesGroups = [...seriesMap.entries()]
    .map(([name, list]) => ({ name, books: [...list].sort(bySeriesPosition) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <section className="shelf-block">
      <header className="shelf-block-head">
        <h2>{title}</h2>
        <p className="muted small">{hint}</p>
      </header>
      {books.length === 0 ? <p className="muted small">{emptyNote || 'None yet.'}</p> : (
        <>
          {seriesGroups.map((group) => (
            <section key={`${title}-${group.name}`} className={collapsed[`${title}-${group.name}`] ? 'series-group is-collapsed' : 'series-group'}>
              {seriesHeader(group.name, group.books, `${title}-${group.name}`)}
              {!collapsed[`${title}-${group.name}`] && <div className="book-list">{group.books.map(row)}</div>}
            </section>
          ))}
          {standalone.length > 0 && (
            <section className="series-group">
              {seriesGroups.length > 0 && seriesHeader('Not in a series', standalone, `${title}-loose`)}
              {!collapsed[`${title}-loose`] && <div className="book-list">{standalone.map(row)}</div>}
            </section>
          )}
        </>
      )}
    </section>
  );
}

/** Reading order inside a series: by volume number, then by release date. */
const bySeriesPosition = (a: Book, b: Book) => {
  const aNumber = Number.parseFloat(a.series_index || '');
  const bNumber = Number.parseFloat(b.series_index || '');
  const aPos = Number.isFinite(aNumber) ? aNumber : Number.MAX_SAFE_INTEGER;
  const bPos = Number.isFinite(bNumber) ? bNumber : Number.MAX_SAFE_INTEGER;
  if (aPos !== bPos) return aPos - bPos;
  return (a.release_date || '9999').localeCompare(b.release_date || '9999');
};

export default function AuthorPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { data, error, loading, reload } = useApi(() => api.author(id!), [id]);
  const [searching, setSearching] = useState<Book | null>(null);
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [seriesBusy, setSeriesBusy] = useState<string | null>(null);
  const roster = useApi(() => api.authors(), []);
  const history = useApi(() => api.history(), []);
  const [tab, setTab] = useState<'books' | 'series' | 'history' | 'search' | 'files'>('books');
  const [media, setMedia] = useState<'ebook' | 'audiobook'>('ebook');
  const [scope, setScope] = useState<'library' | 'all'>('all');
  const [bookQuery, setBookQuery] = useState('');
  const [dateOrder, setDateOrder] = useState<'asc' | 'desc'>('asc');
  const [editing, setEditing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [showCols, setShowCols] = useState({ pages: true, rating: true });
  const [gear, setGear] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);
  const [bulk, setBulk] = useState(false);
  const [picked, setPicked] = useState<number[]>([]);
  const [preview, setPreview] = useState<string[] | null>(null);
  const profiles = useApi(() => api.qualityProfiles(), []);
  const roots = useApi(() => api.rootFolders(), []);
  const releaseProfiles = useApi(() => api.releaseProfiles(), []);
  const metadataProfiles = useApi(() => api.metadataProfiles(), []);

  const refreshPage = useCallback(() => { reload(); roster.reload(); }, [reload, roster.reload]);
  const cataloguePending = data?.enrichment_status === 'pending'
    || (data?.books || []).some((book) => book.enrichment_status === 'pending');
  useLiveLibrary(refreshPage, !!cataloguePending);

  const saveSetting = async (patch: Record<string, unknown>) => {
    if (!data) return;
    try {
      await api.updateAuthor(data.id, patch);
      toast('Author settings saved', 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const toggleAuthor = async () => {
    if (!data) return;
    setBusy(true);
    try {
      await api.updateAuthor(data.id, { monitored: !data.monitored });
      toast(`${data.name} is now ${!data.monitored ? 'monitored' : 'unmonitored'}`, 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const toggleBook = async (book: Book) => {
    try {
      await api.updateBook(book.id, { monitored: !book.monitored });
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  /** Monitor (or stop monitoring) every book in a series in a single request. */
  const monitorSeries = async (name: string, list: Book[]) => {
    const monitor = list.some((book) => !book.monitored);
    setSeriesBusy(name);
    try {
      await api.monitorBooks(list.map((book) => book.id), monitor);
      toast(monitor
        ? `Monitoring ${list.length} book${list.length === 1 ? '' : 's'} in ${name}`
        : `Stopped monitoring ${name}`, 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSeriesBusy(null); }
  };

  const refreshBibliography = async () => {
    if (!data) return;
    setBusy(true);
    try {
      const res = await api.refreshAuthor(data.id);
      const parts = [res.added
        ? `Added ${res.added} book${res.added === 1 ? '' : 's'} from Open Library`
        : `${data.name} is already up to date`];
      if (res.seriesGrouped) parts.push(`${res.seriesGrouped} sorted into series`);
      toast(parts.join(' · '), res.added ? 'success' : 'info');
      if (res.seriesPending) {
        toast(`${res.seriesPending} book${res.seriesPending === 1 ? '' : 's'} still to check — press Refresh again to finish`, 'info');
      }
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const removeAuthor = async () => {
    if (!data) return;
    const deleteFiles = confirm(`Remove ${data.name} from the library?\n\nOK = also delete book files from disk.\nCancel = keep files.`);
    setBusy(true);
    try {
      await api.deleteAuthor(data.id, deleteFiles);
      toast(`Removed ${data.name}`, 'success');
      navigate('/');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const removeFile = async (book: Book) => {
    const ok = confirm(`Delete the file for "${book.title}" from disk?`);
    if (!ok) return;
    try {
      await api.deleteBookFile(book.id);
      toast('File deleted', 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  if (loading) return <div className="page"><Loading /></div>;
  if (error) return <div className="page"><div className="alert alert-error">{error}</div></div>;
  if (!data) return null;

  const books = [...data.books];
  const languageProfile = (metadataProfiles.data || []).find((profile) => profile.id === data.metadata_profile_id);
  const works = dedupeWorks(
    books.filter((book) => (book.media_type || 'ebook') === media),
    { languages: allowedLanguages(languageProfile) },
  );
  const { series } = groupSeries(works);
  const initials = data.name.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

  const row = (book: Book) => (
    <div key={book.id} className={book.hasFile ? 'book-row has-file' : 'book-row'}>
      <Link to={`/book/${book.id}`} className="book-row-cover">
        <Cover bookId={book.id} url={book.cover_url} title={book.title} size="sm" />
      </Link>
      <div className="book-row-main">
        <div className="book-row-title">
          <Link to={`/book/${book.id}`} className="book-title">{book.title}</Link>
          {book.series_index
            ? <span className="series-chip">#{book.series_index}</span>
            : (seriesNameOf(book) ? <span className="series-chip series-chip-unknown">order unknown</span> : null)}
          {book.release_date && <span className="muted small"> · {yearOf(book.release_date)}</span>}
        </div>
        <div className="book-row-sub muted small">
          {book.hasFile
            ? `${(book.file_format || '').toUpperCase()} · ${formatBytes(book.file_size)} · added ${formatDate(book.file_added_at)}`
            : book.release_date ? `Released ${formatDate(book.release_date)}` : 'No release date'}
        </div>
        {book.hasFile && <div className="book-row-path" title={book.file_path}>{book.file_path}</div>}
      </div>
      <div className="book-row-status">
        <StatusBadge status={book.hasFile ? 'available' : book.status} />
      </div>
      <div className="book-row-actions">
        <button className="btn btn-sm" onClick={() => setSearching(book)}>Search</button>
        {book.hasFile && <a className="btn btn-sm btn-ghost" href={bookFileUrl(book.id)}>File</a>}
        {book.hasFile && <button className="btn btn-sm btn-ghost" onClick={() => removeFile(book)}>Delete file</button>}
        <label className="monitor-check" title="Monitor book">
          <input type="checkbox" checked={book.monitored} onChange={() => toggleBook(book)} />
          <span className="small muted">Monitor</span>
        </label>
      </div>
    </div>
  );

  const seriesHeader = (name: string, list: Book[], key: string) => {
    const hidden = !!collapsed[key];
    const owned = list.filter((book) => book.hasFile).length;
    const watching = list.filter((book) => book.monitored).length;
    const allMonitored = list.length > 0 && watching === list.length;
    return (
      <div className="series-bar">
        <button
          type="button"
          className={hidden ? 'series-toggle collapsed' : 'series-toggle'}
          onClick={() => setCollapsed((prev) => ({ ...prev, [key]: !hidden }))}
          aria-expanded={!hidden}
          title={hidden ? `Show ${name}` : `Hide ${name}`}
        >
          <span className="series-caret" aria-hidden="true">▾</span>
          <span className="series-title">{name}</span>
          <span className="series-counts muted small">
            {list.length} book{list.length === 1 ? '' : 's'} · {owned} owned
            {watching ? ` · ${watching} monitored` : ''}
          </span>
        </button>
        <button
          type="button"
          className="btn btn-xs"
          disabled={seriesBusy !== null}
          onClick={() => monitorSeries(name, list)}
          title={allMonitored ? `Stop monitoring every book in ${name}` : `Monitor every book in ${name}`}
        >
          {seriesBusy === name ? 'Working…' : allMonitored ? 'Unmonitor series' : 'Monitor series'}
        </button>
      </div>
    );
  };

  const rosterList = roster.data || [];
  const place = rosterList.findIndex((author) => author.id === data.id);
  const previous = place > 0 ? rosterList[place - 1] : null;
  const following = place >= 0 && place < rosterList.length - 1 ? rosterList[place + 1] : null;
  const bytes = books.reduce((sum, book) => sum + (book.file_size || 0), 0);
  const rootPath = (roots.data || []).find((root) => root.id === data.root_folder_id)?.path || 'Default root';
  const visibleBooks = works
    .filter((book) => scope === 'all' || book.hasFile || book.monitored)
    .filter((book) => {
      const q = bookQuery.trim().toLowerCase();
      return !q || `${book.title} ${book.series || ''} ${book.narrator || ''}`.toLowerCase().includes(q);
    })
    .sort((a, b) => dateOrder === 'asc'
      ? (a.release_date || '9999').localeCompare(b.release_date || '9999')
      : (b.release_date || '').localeCompare(a.release_date || ''));
  const fileBooks = visibleBooks.filter((book) => book.hasFile);
  const authorHistory = (history.data || []).filter((item) => books.some((book) => book.id === item.book_id) || item.title === data.name);
  const ol = data.foreign_id?.startsWith('OL') ? `https://openlibrary.org/authors/${data.foreign_id}` : '';

  const searchMonitored = async () => {
    setBusy(true);
    try {
      const res = await api.searchAuthor(data.id);
      toast(res.checked ? `Searched ${res.checked}, grabbed ${res.grabbed}` : 'No monitored books are missing a file', res.grabbed ? 'success' : 'info');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const previewRename = async () => {
    const lines: string[] = [];
    for (const book of books.filter((item) => item.hasFile).slice(0, 12)) {
      try {
        const result = await api.organizeBook(book.id, true);
        lines.push(`${book.title}: ${result.from} → ${result.to}`);
      } catch (err) {
        lines.push(`${book.title}: ${(err as Error).message}`);
      }
    }
    setPreview(lines.length ? lines : ['No files to rename.']);
  };

  return (
    <div className="page">
      <nav className="breadcrumb"><Link to="/">Library</Link> <span>/</span> <span>{data.name}</span></nav>
      <div className="command-row">
        <ActionBar
          extra={<>
            <Action label="Rename" icon="rename" disabled={busy} onClick={previewRename} />
            <Action label="Import" icon="import" onClick={() => setImporting(true)} />
            <Action label="Editor" icon="book" pressed={bulk} onClick={() => setBulk((on) => !on)} />
            <Action label="Expand" icon="expand" onClick={() => setCollapsed({})} />
          </>}
        >
          <Action label="Refresh" icon="refresh" disabled={busy} onClick={refreshBibliography} />
          <Action label="Search" icon="search" disabled={busy} onClick={searchMonitored} />
          <span className="action-divider" />
          <Action label={data.monitored ? 'Monitored' : 'Monitor'} icon="monitor" pressed={data.monitored} disabled={busy} onClick={toggleAuthor} />
          <Action label="Edit" icon="edit" onClick={() => setEditing(true)} />
          <Action label="Delete" icon="trash" disabled={busy} onClick={removeAuthor} />
        </ActionBar>
        <span className="nav-arrows">
          <button type="button" className="btn icon-btn" aria-label="Previous author" disabled={!previous} onClick={() => previous && navigate(`/author/${previous.id}`)}>←</button>
          <button type="button" className="btn icon-btn" aria-label="Library" onClick={() => navigate('/')}>↑</button>
          <button type="button" className="btn icon-btn" aria-label="Next author" disabled={!following} onClick={() => following && navigate(`/author/${following.id}`)}>→</button>
        </span>
      </div>

      <header className="hero-card">
        {data.image_url && <div className="hero-backdrop" style={{ backgroundImage: `url(${data.image_url})` }} />}
        <div className="hero-shade" />
        {data.image_url ? <img className="author-avatar author-avatar-lg" src={data.image_url} alt="" /> :
          <div className="author-avatar author-avatar-lg author-avatar-fallback">{initials}</div>}
        <div className="hero-copy">
          <h1>{data.name}</h1>
          <div className="chip-row">
            <span className="chip">{rootPath}</span>
            {bytes > 0 && <span className="chip">{formatBytes(bytes)}</span>}
            <span className="chip">{media === 'audiobook' ? 'Audiobook' : 'E-book'}</span>
            <span className="chip">{data.monitored ? 'Monitored' : 'Not monitored'}</span>
            <span className="chip">{data.monitored ? 'Active' : 'Paused'}</span>
            <span className="filter-menu">
              <button className="btn btn-sm" type="button" onClick={() => setLinksOpen((open) => !open)}>Links</button>
              {linksOpen && (
                <div className="popover">
                  {ol ? <a className="popover-item" href={ol} target="_blank" rel="noreferrer">Open Library</a> : <span className="popover-item">No catalogue link</span>}
                </div>
              )}
            </span>
          </div>
          {data.description
            ? <Prose text={data.description} />
            : <p className="muted small">{cataloguePending && (data.books || []).length < 2
              ? 'Loading biography…'
              : 'No biography in the catalogue for this author.'}</p>}
        </div>
      </header>

      <div className="library-toolbar">
        <div className="segment" role="group" aria-label="Format">
          <button type="button" className={media === 'audiobook' ? 'is-on' : ''} onClick={() => setMedia('audiobook')}>Audiobooks</button>
          <button type="button" className={media === 'ebook' ? 'is-on' : ''} onClick={() => setMedia('ebook')}>eBooks</button>
        </div>
        <input className="input input-search" aria-label="Filter this author" placeholder="Search books, series, narrators" value={bookQuery} onChange={(e) => setBookQuery(e.target.value)} />
        <div className="segment" role="group" aria-label="Which books">
          <button type="button" className={scope === 'library' ? 'is-on' : ''} onClick={() => setScope('library')}>Library</button>
          <button type="button" className={scope === 'all' ? 'is-on' : ''} onClick={() => setScope('all')}>All</button>
        </div>
      </div>

      <div className="tabs">
        {(['books', 'series', 'history', 'search', 'files'] as const).map((id) => (
          <button key={id} className={tab === id ? 'tab active' : 'tab'} type="button" onClick={() => setTab(id)}>
            {id === 'books' ? `Books (${visibleBooks.length})` : id === 'series' ? `Series (${series.length})` : id === 'files' ? `Files (${fileBooks.length})` : id[0].toUpperCase() + id.slice(1)}
          </button>
        ))}
      </div>

      {tab === 'books' && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                {bulk && <th />}
                <th />
                <th>Title</th>
                <th><button type="button" className="linkish" onClick={() => setDateOrder((order) => order === 'asc' ? 'desc' : 'asc')}>Release date</button></th>
                {showCols.pages && <th>Pages</th>}
                {showCols.rating && <th>Rating</th>}
                <th>Status</th>
                <th>
                  <button type="button" className="btn icon-btn" aria-label="Column options" onClick={() => setGear((open) => !open)}>⚙</button>
                  {gear && (
                    <div className="popover">
                      <label className="popover-item"><input type="checkbox" checked={showCols.pages} onChange={(e) => setShowCols({ ...showCols, pages: e.target.checked })} /> Pages</label>
                      <label className="popover-item"><input type="checkbox" checked={showCols.rating} onChange={(e) => setShowCols({ ...showCols, rating: e.target.checked })} /> Rating</label>
                    </div>
                  )}
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleBooks.map((book) => (
                <tr key={book.id}>
                  {bulk && <td><input type="checkbox" checked={picked.includes(book.id)} onChange={() => setPicked((ids) => ids.includes(book.id) ? ids.filter((id) => id !== book.id) : [...ids, book.id])} /></td>}
                  <td><button type="button" className={book.monitored ? 'mark on' : 'mark'} aria-label={book.monitored ? 'Stop monitoring' : 'Monitor'} onClick={() => toggleBook(book)} /></td>
                  <td><Link to={`/book/${book.id}`}>{book.title}</Link></td>
                  <td className="muted">{book.release_date ? formatDate(book.release_date) : '—'}</td>
                  {showCols.pages && <td className="muted">{book.page_count || '—'}</td>}
                  {showCols.rating && <td><Stars value={book.popularity} /></td>}
                  <td className="status-cell">{book.hasFile ? <span className="chip">{(book.file_format || 'file').toUpperCase()}</span> : book.monitored ? <span className="status-pill miss">Missing</span> : <span className="status-pill warn">Not monitored</span>}</td>
                  <td className="cell-actions">
                    <button className="icon-action" type="button" title={`Search ${book.title}`} aria-label={`Search ${book.title}`} onClick={() => setSearching(book)}><Icon name="search" /></button>
                    <Link className="icon-action" to={`/book/${book.id}`} title="Open details" aria-label="Open details"><Icon name="book" /></Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {cataloguePending && (data.books || []).length < 2 && <p className="muted small">Loading the bibliography…</p>}
          {visibleBooks.length === 0 && !cataloguePending && <p className="muted small">No books in this view. Switch to All to see the catalogue, or use the search at the top to add one.</p>}
        </div>
      )}

      {tab === 'series' && (
        <section className="shelf-block">
          {series.length === 0
            ? <p className="muted small">{cataloguePending ? 'Loading series…' : 'No series yet. Refresh asks the catalogues again.'}</p>
            : series.map((group) => (
            <article key={group.name} className="series-card">
              <div className="series-card-head">
                <h3>{seriesHeading(group.name, group.byline, data.name)}</h3>
                <button type="button" className="btn btn-xs" disabled={seriesBusy !== null} onClick={() => monitorSeries(group.name, group.books)}>
                  {seriesBusy === group.name ? 'Working…' : group.books.every((book) => book.monitored) ? 'Unmonitor series' : 'Monitor series'}
                </button>
              </div>
              {!collapsed[group.name] && (
                <div className="series-volumes">
                  {group.books.map((book) => (
                    <article key={book.id} className="volume-card">
                      <Link to={`/book/${book.id}`} className="volume-link">
                        <Cover bookId={book.id} url={book.cover_url} title={book.title} size="md" />
                        <span className="volume-index">{seriesPositionLabel(book.series_index)}</span>
                        <span className="volume-title">{volumeTitle(book.title)}</span>
                      </Link>
                    </article>
                  ))}
                </div>
              )}
            </article>
          ))}
        </section>
      )}

      {tab === 'history' && (
        <ul className="history-list">
          {authorHistory.length === 0 && <li className="muted small">No history for this author yet.</li>}
          {authorHistory.map((item) => <li key={item.id}><strong>{item.title}</strong> <span className="muted small">{item.message}</span></li>)}
        </ul>
      )}

      {tab === 'search' && <p className="muted">Search monitored looks for a release of each monitored book that has no file. Use the row search button for one title.</p>}
      {tab === 'files' && (
        fileBooks.length === 0 ? <p className="muted small">No files yet. File details appear after a download.</p> : (
          <ul>{fileBooks.map((book) => <li key={book.id}>{book.title} · {(book.file_format || '').toUpperCase()} · {formatBytes(book.file_size)}</li>)}</ul>
        )
      )}

      {bulk && picked.length > 0 && (
        <div className="bulk-bar">
          <span>{picked.length} selected</span>
          <button className="btn btn-sm" type="button" onClick={async () => { await api.monitorBooks(picked, true); setPicked([]); reload(); }}>Monitor</button>
          <button className="btn btn-sm" type="button" onClick={async () => { await api.monitorBooks(picked, false); setPicked([]); reload(); }}>Unmonitor</button>
        </div>
      )}

      {editing && (
        <section className="panel">
          <h2>Author settings</h2>
          <div className="form-grid">
            <label className="field"><span>Monitor</span>
              <select className="input" value={data.monitor_policy || 'all'} onChange={(e) => saveSetting({ monitorPolicy: e.target.value })}>
                <option value="all">Everything in the bibliography</option>
                <option value="future">Only books not released yet</option>
                <option value="missing">Only books missing a file</option>
                <option value="none">Nothing</option>
              </select>
            </label>
            <label className="field"><span>Quality profile</span>
              <select className="input" value={data.quality_profile_id ?? ''} onChange={(e) => saveSetting({ qualityProfileId: e.target.value ? Number(e.target.value) : null })}>
                <option value="">Default profile</option>
                {(profiles.data || []).map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
              </select>
            </label>
            <label className="field"><span>Root folder</span>
              <select className="input" value={data.root_folder_id ?? ''} onChange={(e) => saveSetting({ rootFolderId: e.target.value ? Number(e.target.value) : null })}>
                <option value="">Default for the media type</option>
                {(roots.data || []).map((root) => <option key={root.id} value={root.id}>{root.path}</option>)}
              </select>
            </label>
          </div>
          <button className="btn" type="button" onClick={() => setEditing(false)}>Close</button>
        </section>
      )}

      {preview && (
        <section className="panel">
          <h2>Preview rename</h2>
          <ul>{preview.map((line) => <li key={line} className="small">{line}</li>)}</ul>
          <button className="btn" type="button" onClick={() => setPreview(null)}>Close</button>
        </section>
      )}

      {importing && <ManualImport onClose={() => setImporting(false)} onDone={reload} />}

      {searching && (
        <ReleaseSearch bookId={searching.id} bookTitle={searching.title}
          onClose={() => { setSearching(null); reload(); }} />
      )}
    </div>
  );
}
