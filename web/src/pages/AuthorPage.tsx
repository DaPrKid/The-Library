import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, bookFileUrl, formatBytes, formatDate, yearOf } from '../lib/api';
import type { Book } from '../lib/api';
import { Cover, Empty, Loading, StatusBadge, Toggle, toast, useApi } from '../components/ui';
import { ReleaseSearch } from '../components/AddAuthor';

const seriesNameOf = (book: Book) => (book.series || '').trim();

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
  const profiles = useApi(() => api.qualityProfiles(), []);
  const roots = useApi(() => api.rootFolders(), []);
  const releaseProfiles = useApi(() => api.releaseProfiles(), []);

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

  const books = [...data.books].sort((a, b) => {
    if (a.hasFile !== b.hasFile) return a.hasFile ? -1 : 1;
    return (a.release_date || '9999').localeCompare(b.release_date || '9999');
  });
  const available = books.filter((b) => b.hasFile).length;
  const initials = data.name.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

  // Books that belong to a series are grouped, read in volume order; everything
  // else stays in the plain list underneath.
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

  const row = (book: Book) => (
    <div key={book.id} className={book.hasFile ? 'book-row has-file' : 'book-row'}>
      <Link to={`/book/${book.id}`} className="book-row-cover">
        <Cover url={book.cover_url} title={book.title} size="sm" />
      </Link>
      <div className="book-row-main">
        <div className="book-row-title">
          <Link to={`/book/${book.id}`} className="book-title">{book.title}</Link>
          {book.series_index && <span className="series-chip">#{book.series_index}</span>}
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

  return (
    <div className="page">
      <nav className="breadcrumb"><Link to="/">Library</Link> <span>/</span> <span>{data.name}</span></nav>

      <header className="author-header">
        {data.image_url ? <img className="author-avatar author-avatar-lg" src={data.image_url} alt="" /> :
          <div className="author-avatar author-avatar-lg author-avatar-fallback">{initials}</div>}
        <div className="author-header-info">
          <h1>{data.name}</h1>
          <p className="muted">{books.length} books · {available} available · {books.length - available} missing</p>
          {data.description && <p className="muted small">{data.description}</p>}
        </div>
        <div className="author-header-actions">
          <label className="switchline">
            <Toggle checked={data.monitored} onChange={toggleAuthor} label="Monitor author" />
            <span className="small">{data.monitored ? 'Monitored' : 'Unmonitored'}</span>
          </label>
          <div className="header-buttons">
            <button className="btn btn-sm" onClick={refreshBibliography} disabled={busy} title="Import any missing books from Open Library and sort them into series">
              Refresh
            </button>
            <button className="btn btn-danger-ghost" onClick={removeAuthor} disabled={busy}>Remove</button>
          </div>
        </div>
      </header>

      <section className="panel panel-flush">
        <div className="panel-head">
          <div>
            <h2>Author settings</h2>
            <p className="muted small">How much of this bibliography is wanted, which profile to grab in, and where the books are filed.</p>
          </div>
        </div>
        <div className="form-grid">
          <label className="field"><span>Monitor</span>
            <select className="input" value={data.monitor_policy || 'all'}
              onChange={(e) => saveSetting({ monitorPolicy: e.target.value })}>
              <option value="all">Everything in the bibliography</option>
              <option value="future">Only books not released yet</option>
              <option value="missing">Only books missing a file</option>
              <option value="none">Nothing</option>
            </select>
          </label>
          <label className="field"><span>Quality profile</span>
            <select className="input" value={data.quality_profile_id ?? ''}
              onChange={(e) => saveSetting({ qualityProfileId: e.target.value ? Number(e.target.value) : null })}>
              <option value="">Default profile</option>
              {(profiles.data || []).map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
            </select>
          </label>
          <label className="field"><span>Root folder</span>
            <select className="input" value={data.root_folder_id ?? ''}
              onChange={(e) => saveSetting({ rootFolderId: e.target.value ? Number(e.target.value) : null })}>
              <option value="">Default for the media type</option>
              {(roots.data || []).map((root) => <option key={root.id} value={root.id}>{root.path} ({root.media_type})</option>)}
            </select>
          </label>
          <label className="field"><span>Release profile</span>
            <select className="input" value={data.release_profile_id ?? ''}
              onChange={(e) => saveSetting({ releaseProfileId: e.target.value ? Number(e.target.value) : null })}>
              <option value="">All enabled profiles</option>
              {(releaseProfiles.data || []).map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
            </select>
          </label>
        </div>
      </section>

      {books.length === 0 ? (
        <Empty title="No books for this author" hint="Open Library returned an empty bibliography for this author." />
      ) : (
        <>
          {seriesGroups.map((group) => (
            <section key={group.name} className={collapsed[group.name] ? 'series-group is-collapsed' : 'series-group'}>
              {seriesHeader(group.name, group.books, group.name)}
              {!collapsed[group.name] && <div className="book-list">{group.books.map(row)}</div>}
            </section>
          ))}
          {standalone.length > 0 && (
            seriesGroups.length > 0 ? (
              <section className={collapsed.__standalone ? 'series-group is-collapsed' : 'series-group'}>
                {seriesHeader('Standalone', standalone, '__standalone')}
                {!collapsed.__standalone && <div className="book-list">{standalone.map(row)}</div>}
              </section>
            ) : (
              <section className="series-group">
                <div className="book-list">{standalone.map(row)}</div>
              </section>
            )
          )}
        </>
      )}

      {searching && (
        <ReleaseSearch bookId={searching.id} bookTitle={searching.title}
          onClose={() => { setSearching(null); reload(); }} />
      )}
    </div>
  );
}
