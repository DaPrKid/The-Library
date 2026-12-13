import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, bookFileUrl, formatBytes, formatDate, yearOf } from '../lib/api';
import type { Book } from '../lib/api';
import { Cover, Empty, Loading, Modal, StatusBadge, Toggle, toast, useApi, useAutoRefresh } from '../components/ui';
import { ReleaseSearch } from '../components/AddAuthor';
import { AuthorSettingsFields } from '../components/AuthorSettingsFields';

const seriesNameOf = (book: Book) => (book.series || '').trim();

/** Case, punctuation, spacing and a leading article removed, to spot one title twice. */
const titleKey = (title: string) => title
  // "Pure: The Second Covenant Novel" is the same novel as "Pure".
  .split(':')[0]
  .replace(/\[.*?\]|\(.*?\)/g, ' ')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  .replace(/^(a|an|the) /, '');

// Words that say nothing about which series it is, so "Earthsea", "Earthsea
// cycle" and "The Earthsea series" are one collection.
const SERIES_NOISE = new Set([
  'the', 'a', 'an', 'series', 'cycle', 'saga', 'trilogy', 'quartet', 'novels', 'novel',
  'book', 'books', 'chronicles', 'collection',
]);
const seriesKey = (name: string) => {
  const flat = name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const words = flat.split(' ').filter((word) => word && !SERIES_NOISE.has(word));
  return words.join(' ') || flat;
};

/**
 * One row per book. A bibliography can hold the same novel twice (two Open
 * Library works), and the series list showed it once per copy. The copy with a
 * file wins, so the row you can open is the one that stays.
 */
const oneCopyEach = (list: Book[]) => {
  const kept = new Map<string, Book>();
  for (const book of list) {
    const key = titleKey(book.title) || `id:${book.id}`;
    const seen = kept.get(key);
    if (!seen) kept.set(key, book);
    else if (!seen.hasFile && book.hasFile) kept.set(key, book);
  }
  return [...kept.values()];
};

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
  // Books and series arrive from the background workers, so the page keeps
  // itself current without a manual refresh.
  useAutoRefresh(reload, 20_000);
  const [searching, setSearching] = useState<Book | null>(null);
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [seriesBusy, setSeriesBusy] = useState<string | null>(null);
  const [seriesFilling, setSeriesFilling] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchingAll, setSearchingAll] = useState(false);
  const [metaPending, setMetaPending] = useState(0);
  const [seriesPending, setSeriesPending] = useState(0);
  const sawPending = useRef(false);

  // A new bibliography is filled one lookup at a time behind the screen. Watch
  // the queue and reload once it drains, so the page shows what was added
  // without a manual refresh.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      try {
        const status = await api.metadataStatus();
        if (!alive) return;
        setMetaPending(status.pending);
        setSeriesPending(status.seriesPending || 0);
        // A bibliography is filled in two passes, and the series pass can outlast
        // the description pass, so the page waits for both before it reloads.
        if (status.pending > 0 || (status.seriesPending || 0) > 0) {
          sawPending.current = true;
          timer = setTimeout(check, 4000);
        } else if (sawPending.current) {
          sawPending.current = false;
          reload();
        }
      } catch {
        // A failed poll is not worth a message: the next visit asks again.
      }
    };
    timer = setTimeout(check, 2000);
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [reload]);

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
      parts.push('finding the rest of each series — this page updates itself');
      toast(parts.join(' · '), res.added ? 'success' : 'info');
      if (res.seriesPending) {
        toast(`${res.seriesPending} book${res.seriesPending === 1 ? '' : 's'} still to check — press Refresh again to finish`, 'info');
      }
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  /** Search every monitored, missing book of this author in one go. */
  const searchMonitored = async () => {
    if (!data) return;
    setSearchingAll(true);
    try {
      const res = await api.searchAuthor(data.id);
      if (res.skipped) toast(res.skipped, 'info');
      else if (!res.searched) toast('No monitored book is missing — nothing to search', 'info');
      else toast(`Searched ${res.searched} monitored book${res.searched === 1 ? '' : 's'} — grabbed ${res.grabbed}`,
        res.grabbed ? 'success' : 'info');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSearchingAll(false); }
  };

  const removeAuthor = async () => {
    if (!data) return;
    if (!confirm(`Remove ${data.name} from the library?`)) return;
    // Two questions, so the second Cancel keeps the files instead of deleting
    // them: one dialog cannot ask about removal and files at the same time.
    const deleteFiles = confirm(`Also delete ${data.name}'s book files from disk?\n\nOK = delete the files.\nCancel = keep the files.`);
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
  const uniqueBooks = oneCopyEach(books);
  const available = uniqueBooks.filter((b) => b.hasFile).length;
  const initials = data.name.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

  // Books that belong to a series are grouped, read in volume order; everything
  // else stays in the plain list underneath.
  const seriesMap = new Map<string, { name: string; books: Book[] }>();
  const standalone: Book[] = [];
  for (const book of books) {
    const name = seriesNameOf(book);
    if (!name) { standalone.push(book); continue; }
    const key = seriesKey(name);
    const group = seriesMap.get(key);
    if (group) group.books.push(book);
    else seriesMap.set(key, { name, books: [book] });
  }
  const seriesGroups = [...seriesMap.values()]
    .map((group) => ({ name: group.name, books: oneCopyEach(group.books).sort(bySeriesPosition) }))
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

  /** Asks Open Library and Google Books for every volume, then adds the new ones. */
  const fillSeries = async (name: string) => {
    setSeriesFilling(name);
    try {
      const res = await api.importSeries(name, data.name);
      const parts = [`Found ${res.found} volume${res.found === 1 ? '' : 's'}`];
      if (res.added) parts.push(`added ${res.added}`);
      if (res.updated) parts.push(`sorted ${res.updated} into the series`);
      if (!res.added && !res.updated) parts.push('all are in the series already');
      toast(parts.join(' — '), res.added || res.updated ? 'success' : 'info');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSeriesFilling(null); }
  };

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
          className="btn btn-xs btn-ghost"
          disabled={seriesFilling !== null || key === '__standalone'}
          onClick={() => fillSeries(name)}
          title={`Look up every volume of ${name} in Open Library and Google Books`}
        >
          {seriesFilling === name ? 'Looking…' : 'Find all volumes'}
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
          <p className="muted">{uniqueBooks.length} books · {available} available · {uniqueBooks.length - available} missing</p>
          {metaPending > 0 && (
            <p className="muted small">
              Filling in metadata for {metaPending} book{metaPending === 1 ? '' : 's'} — this page updates itself when it is done.
            </p>
          )}
          {metaPending === 0 && seriesPending > 0 && (
            <p className="muted small">
              Looking up the series for {seriesPending} book{seriesPending === 1 ? '' : 's'} — this page updates itself when it is done.
            </p>
          )}
          {data.description && <p className="muted small">{data.description}</p>}
        </div>
        <div className="author-header-actions">
          <label className="switchline">
            <Toggle checked={data.monitored} onChange={toggleAuthor} label="Monitor author" />
            <span className="small">{data.monitored ? 'Monitored' : 'Unmonitored'}</span>
          </label>
          <div className="header-buttons">
            <button className="btn btn-sm" onClick={searchMonitored} disabled={searchingAll}
              title="Search every monitored book of this author that is not on the shelf yet">
              {searchingAll ? 'Searching…' : 'Search monitored'}
            </button>
            <button className="btn btn-sm" onClick={() => setSettingsOpen(true)} title="How much of this bibliography is wanted, and where it is filed">
              Settings
            </button>
            <button className="btn btn-sm" onClick={refreshBibliography} disabled={busy} title="Import missing books from Open Library and Google Books, sort them into series and find every volume">
              Refresh
            </button>
            <button className="btn btn-danger-ghost" onClick={removeAuthor} disabled={busy}>Remove</button>
          </div>
        </div>
      </header>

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
                {!collapsed.__standalone && <div className="book-list">{oneCopyEach(standalone).map(row)}</div>}
              </section>
            ) : (
              <section className="series-group">
                <div className="book-list">{oneCopyEach(standalone).map(row)}</div>
              </section>
            )
          )}
        </>
      )}

      {searching && (
        <ReleaseSearch bookId={searching.id} bookTitle={searching.title}
          onClose={() => { setSearching(null); reload(); }} />
      )}

      {settingsOpen && (
        <Modal title={`Author settings — ${data.name}`} onClose={() => setSettingsOpen(false)}
          footer={<button className="btn btn-primary" type="button" onClick={() => setSettingsOpen(false)}>Done</button>}>
          <p className="muted small">
            Applies to every book here unless a book sets its own. Saved as you pick.
          </p>
          <AuthorSettingsFields
            value={{
              monitorPolicy: data.monitor_policy || 'all',
              qualityProfileId: data.quality_profile_id ?? null,
              rootFolderId: data.root_folder_id ?? null,
              releaseProfileId: data.release_profile_id ?? null,
            }}
            onChange={(patch) => saveSetting(patch as Record<string, unknown>)}
          />
        </Modal>
      )}
    </div>
  );
}
