import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ManualImport } from './Library';
import { api, bookFileUrl, formatBytes, formatDate, yearOf } from '../lib/api';
import type { Book, BookFile, MatchCandidate } from '../lib/api';
import { Cover, Loading, Modal, Prose, StatusBadge, toast, useApi, useLiveLibrary } from '../components/ui';
import { Action, ActionBar } from '../components/ActionBar';
import { ReleaseSearch } from '../components/AddAuthor';
import { bookDetailPanels } from '../lib/bookPanels.js';
import { bySeriesPosition, seriesHeading, seriesPositionLabel, volumeTitle } from '../lib/seriesGroups.js';
import { dedupeWorks, isCollection } from '../../../server/lib/works.js';

export default function BookPage() {
  const { id } = useParams();
  const { data, error, loading, reload, setData } = useApi(() => api.book(id!), [id]);
  const navigate = useNavigate();
  const [tab, setTab] = useState<'history' | 'search' | 'matching' | 'files'>('history');
  const [editing, setEditing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const history = useApi(() => api.history(), []);
  const shelf = useApi(() => api.books(), []);

  const toggleMonitor = async () => {
    if (!data) return;
    try {
      await api.updateBook(data.id, { monitored: !data.monitored });
      toast(`"${data.title}" is now ${!data.monitored ? 'monitored' : 'unmonitored'}`, 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const fetchDetails = async () => {
    if (!data) return;
    setBusy(true);
    try {
      const updated = await api.refreshBook(data.id);
      setData(updated);
      toast(updated.refreshWarning || 'Details refreshed', updated.refreshWarning ? 'info' : 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const organize = async () => {
    if (!data) return;
    setBusy(true);
    try {
      const result = await api.organizeBook(data.id);
      toast(result.moved ? `Moved to ${result.to}` : 'Already in the right place', 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const sendToKindle = async () => {
    if (!data) return;
    setBusy(true);
    try {
      const result = await api.sendToKindle(data.id);
      toast(`Sent ${result.file} to ${result.to}`, 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const removeFile = async () => {
    if (!data) return;
    if (!confirm(`Delete the file for "${data.title}" from disk?`)) return;
    setBusy(true);
    try {
      await api.deleteBookFile(data.id);
      toast('File deleted', 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const detailsPending = data?.enrichment_status === 'pending' || data?.author_enrichment_status === 'pending';
  useLiveLibrary(reload, !!detailsPending);

  if (loading && !data) return <div className="page"><Loading /></div>;
  if (error && !data) return <div className="page"><div className="alert alert-error">{error}</div></div>;
  if (!data) return null;

  const status = data.hasFile ? 'available' : data.status;
  const locked = !!data.metadata_locked;
  const format = (data.file?.format || '').toLowerCase();
  const canSend = data.hasFile && (format === 'epub' || format === 'pdf');

  const neighbors = (shelf.data || []).filter((book) => book.author_id === data.author_id);
  const index = neighbors.findIndex((book) => book.id === data.id);
  const previous = index > 0 ? neighbors[index - 1] : null;
  const following = index >= 0 && index < neighbors.length - 1 ? neighbors[index + 1] : null;
  const bookHistory = (history.data || []).filter((item) => item.book_id === data.id);

  return (
    <div className="page">
      <nav className="breadcrumb">
        <Link to="/">Library</Link> <span>/</span>
        <Link to={`/author/${data.author_id}`}>{data.author_name}</Link> <span>/</span>
        <span>{data.title}</span>
      </nav>

      <div className="command-row">
        <ActionBar
          extra={<>
            <Action label="Rename" icon="rename" disabled={busy || !data.hasFile} onClick={async () => {
              if (!data.hasFile) { toast('No file to rename yet', 'info'); return; }
              const result = await api.organizeBook(data.id, true);
              setPreview(`${result.from} → ${result.to}`);
            }} />
            <Action label="Import" icon="import" onClick={() => setImporting(true)} />
            {data.hasFile && <Action label="Move" icon="files" disabled={busy} onClick={organize} />}
            {data.hasFile && <Action label="Tags" icon="tag" disabled={busy} onClick={async () => {
              setBusy(true);
              try {
                const result = await api.embedBook(data.id);
                toast(result.embedded ? 'Metadata written to the file' : (result.reason || 'Nothing was written'), result.embedded ? 'success' : 'error');
                reload();
              } catch (err) { toast((err as Error).message, 'error'); }
              finally { setBusy(false); }
            }} />}
            {canSend && <Action label="Kindle" icon="book" disabled={busy} onClick={sendToKindle} />}
          </>}
        >
          <Action label="Search" icon="search" pressed={tab === 'search'} onClick={() => setTab('search')} />
          <Action label={data.monitored ? 'Monitored' : 'Monitor'} icon="monitor" pressed={data.monitored} onClick={toggleMonitor} />
          <Action label="Edit" icon="edit" pressed={editing} onClick={() => setEditing((open) => !open)} />
          <Action label="Delete" icon="trash" disabled={busy} onClick={async () => {
            if (!confirm(`Remove “${data.title}” from the library?`)) return;
            await api.deleteBook(data.id, false);
            navigate(`/author/${data.author_id}`);
          }} />
          <span className="action-divider" />
          <Action label="Refresh" icon="refresh" disabled={busy} onClick={fetchDetails} />
        </ActionBar>
        <span className="nav-arrows">
          <button type="button" className="btn icon-btn" aria-label="Previous book" disabled={!previous} onClick={() => previous && navigate(`/book/${previous.id}`)}>←</button>
          <button type="button" className="btn icon-btn" aria-label="Author" onClick={() => navigate(`/author/${data.author_id}`)}>↑</button>
          <button type="button" className="btn icon-btn" aria-label="Next book" disabled={!following} onClick={() => following && navigate(`/book/${following.id}`)}>→</button>
        </span>
      </div>

      <header className="hero-card book-detail">
        {data.cover_url && <div className="hero-backdrop" style={{ backgroundImage: `url(${data.cover_url})` }} />}
        <div className="hero-shade" />
        <Cover bookId={data.id} url={data.cover_url} title={data.title} size="lg" />
        <div className="book-detail-info hero-copy">
          <h1>{data.title}</h1>
          <div className="book-detail-sub">
            <Link to={`/author/${data.author_id}`} className="link-strong">{data.author_name}</Link>
            {data.page_count ? <span>· {data.page_count} pages</span> : null}
            {data.popularity ? <span>· {data.popularity.toFixed(1)}</span> : null}
          </div>
          <div className="chip-row">
            <span className="chip">{data.media_type === 'audiobook' ? 'Audiobook' : 'E-book'}</span>
            <span className="chip">{data.release_date ? formatDate(data.release_date) : 'No date'}</span>
            <span className="chip">{data.hasFile ? formatBytes(data.file_size) : '0 B'}</span>
            <span className="chip">{data.monitored ? 'Monitored' : 'Not monitored'}</span>
            <StatusBadge status={status} />
            {locked && <span className="chip">Edited</span>}
          </div>
            {data.enrichment_status === 'pending' && <span className="chip">Updating details…</span>}
            {data.overview
              ? <Prose text={data.overview} />
              : <p className="muted small">{data.enrichment_status === 'pending' ? 'Loading description…' : 'No description yet.'}</p>}
        </div>
      </header>

      {preview && <p className="muted small">Rename preview: {preview}</p>}

      <div className="tabs">
        <button type="button" className={tab === 'history' ? 'tab active' : 'tab'} onClick={() => setTab('history')}>History</button>
        <button type="button" className={tab === 'search' ? 'tab active' : 'tab'} onClick={() => setTab('search')}>Search</button>
        <button type="button" className={tab === 'matching' ? 'tab active' : 'tab'} onClick={() => setTab('matching')}>Matching</button>
        <button type="button" className={tab === 'files' ? 'tab active' : 'tab'} onClick={() => setTab('files')}>Files ({data.hasFile ? (data.files?.length || 1) : 0})</button>
      </div>

      {tab === 'history' && (
        <ul className="history-list">
          {bookHistory.length === 0 && <li className="muted small">No history for this book yet.</li>}
          {bookHistory.map((item) => <li key={item.id}><strong>{item.event_type}</strong> <span className="muted small">{item.message}</span></li>)}
        </ul>
      )}
      {tab === 'search' && (
        <div>
          <div className="library-toolbar">
            <span className="chip">{data.media_type === 'audiobook' ? 'Audiobook' : 'E-book'}</span>
          </div>
          <ReleaseSearch embedded bookId={data.id} bookTitle={data.title} onClose={reload} />
        </div>
      )}
      {tab === 'matching' && <MatchModal book={data} onClose={() => setTab('history')} onMatched={reload} />}
      {tab === 'files' && (
        data.hasFile ? (
          <div className="panel">
            <p>{(data.file?.format || '').toUpperCase()} · {formatBytes(data.file_size)}</p>
            <p className="book-file-path">{data.file_path}</p>
            <a className="btn btn-sm" href={bookFileUrl(data.id)}>Download</a>
            <button className="btn btn-sm btn-danger-ghost" type="button" onClick={removeFile}>Delete file</button>
          </div>
        ) : <p className="muted">No file yet. File details show up after a download.</p>
      )}

      {editing && <BookExtras book={data} onChanged={reload} />}
      <SeriesOnBook bookId={data.id} pending={!!detailsPending} revision={`${data.series || ''}|${data.enrichment_status || ''}|${data.author_enrichment_status || ''}`} />
      {importing && <ManualImport onClose={() => setImporting(false)} onDone={reload} />}
    </div>
  );
}

function MatchModal({ book, onClose, onMatched }: { book: Book; onClose: () => void; onMatched: () => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<MatchCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState('');

  const search = async (q?: string) => {
    setLoading(true);
    try {
      setResults(await api.matchCandidates(book.id, q));
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setLoading(false); }
  };

  useEffect(() => { search(); }, [book.id]);

  const choose = async (candidate: MatchCandidate) => {
    setSaving(candidate.foreignId);
    try {
      await api.matchBook(book.id, candidate.foreignId);
      toast(`Matched to ${candidate.title}`, 'success');
      onMatched();
      onClose();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(''); }
  };

  return (
    <Modal title="Fix the match" onClose={onClose} wide
      footer={<button className="btn" type="button" onClick={onClose}>Close</button>}>
      <p className="muted small">
        Picking a record replaces this book’s title, description, cover, series and edition details, then rewrites its file.
      </p>
      <form className="searchbar" onSubmit={(event) => { event.preventDefault(); search(query); }}>
        <input className="input" value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder={`${book.title} ${book.author_name}`} />
        <button className="btn" type="submit" disabled={loading}>{loading ? 'Searching…' : 'Search'}</button>
      </form>
      {loading && <Loading />}
      {!loading && results.length === 0 && <p className="muted small">No Open Library record found. Try a different search.</p>}
      <div className="match-list">
        {results.map((candidate) => (
          <div key={candidate.foreignId} className="match-row">
            <Cover url={candidate.coverUrl} title={candidate.title} size="sm" />
            <div className="match-info">
              <div className="link-strong">{candidate.title}</div>
              <div className="muted small">
                {candidate.authorName || 'Unknown author'}
                {candidate.releaseDate ? ` · ${yearOf(candidate.releaseDate)}` : ''}
                {candidate.current ? ' · current match' : ''}
              </div>
            </div>
            <button className="btn btn-sm btn-primary" type="button"
              onClick={() => choose(candidate)} disabled={!!saving || candidate.current}>
              {saving === candidate.foreignId ? 'Matching…' : candidate.current ? 'Current' : 'Use this'}
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

function BookExtras({ book, onChanged }: { book: Book; onChanged: () => void }) {
  const profiles = useApi(() => api.qualityProfiles(), []);
  const releaseProfiles = useApi(() => api.releaseProfiles(), []);
  const tags = useApi(() => api.tags(), []);
  const selected = new Set((book.tags || []).map((tag) => tag.id));
  const panels = bookDetailPanels(book);
  const files: BookFile[] = panels.showFiles
    ? (book.files?.length ? book.files : (book.file ? [book.file] : []))
    : [];

  const save = async (patch: Record<string, unknown>) => {
    try {
      await api.updateBook(book.id, patch);
      toast('Book settings saved', 'success');
      onChanged();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  return (
    <>
    {panels.showFiles && (
    <section className="panel">
      <h2>File</h2>
      <div className="detail-list">
        {files.map((file: BookFile, index: number) => (
          <div key={file.id ?? `${file.path}-${index}`}>
            <dt>{(file.format || '').toUpperCase()} · {formatBytes(file.size)}</dt>
            <dd>
              <a className="btn btn-xs" href={bookFileUrl(book.id, file.id)}>Download</a>
              <div className="book-file-path" title={file.path}>{file.path}</div>
            </dd>
          </div>
        ))}
      </div>
    </section>
    )}

    <section className="panel">
      <h2>Book settings</h2>
      <div className="form-grid">
        <label className="field"><span>Media type</span>
          <select className="input" value={book.media_type || 'ebook'} onChange={(e) => save({ media_type: e.target.value })}>
            <option value="ebook">Ebook</option>
            <option value="audiobook">Audiobook</option>
          </select>
        </label>
        <label className="field"><span>Quality profile</span>
          <select className="input" value={book.quality_profile_id ?? ''}
            onChange={(e) => save({ quality_profile_id: e.target.value ? Number(e.target.value) : null })}>
            <option value="">Author / default</option>
            {(profiles.data || []).map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
          </select>
        </label>
        <label className="field"><span>Release profile</span>
          <select className="input" value={book.release_profile_id ?? ''}
            onChange={(e) => save({ release_profile_id: e.target.value ? Number(e.target.value) : null })}>
            <option value="">All enabled profiles</option>
            {(releaseProfiles.data || []).map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
          </select>
        </label>
      </div>
      {(tags.data || []).length > 0 && (
        <div className="import-file-meta">
          {(tags.data || []).map((tag) => (
            <label key={tag.id} className="checkline">
              <input type="checkbox" checked={selected.has(tag.id)} onChange={async () => {
                const next = selected.has(tag.id)
                  ? [...selected].filter((id) => id !== tag.id)
                  : [...selected, tag.id];
                await api.setEntityTags('book', book.id, next);
                onChanged();
              }} />
              <span>{tag.name}</span>
            </label>
          ))}
        </div>
      )}

    </section>
    </>
  );
}

function SeriesOnBook({ bookId, pending, revision }: { bookId: number; pending: boolean; revision: string }) {
  const series = useApi(() => api.bookSeries(bookId), [bookId, revision]);
  useLiveLibrary(series.reload, pending);
  const books = dedupeWorks([...(series.data?.books || [])].filter((item) => !isCollection(item))).sort(bySeriesPosition);
  const heading = series.data?.series
    ? seriesHeading(series.data.series, series.data.seriesBy, '')
    : '';
  return (
    <section className="shelf-block">
      <header className="shelf-block-head">
        <h2>Series</h2>
        <p className="muted small">
          {heading
            ? `${heading}. Every volume, including ones you do not own yet.`
            : pending
              ? 'Loading the series…'
              : 'This book is not in a series.'}
        </p>
      </header>
      {books.length > 0 && (
        <div className="series-volumes">
          {books.map((item) => (
            <article key={item.id} className="volume-card">
              <Link to={`/book/${item.id}`} className="volume-link">
                <Cover bookId={item.id} url={item.cover_url} title={item.title} size="md" />
                <span className="volume-index">{seriesPositionLabel(item.series_index)}</span>
                <span className="volume-title">{volumeTitle(item.title)}</span>
              </Link>
              <span className={item.hasFile ? 'chip' : 'chip chip-quiet'}>{item.hasFile ? 'Owned' : item.monitored ? 'Missing' : 'Not in library'}</span>
              {!item.hasFile && (
                <button className="btn btn-xs" type="button" onClick={async () => {
                  await api.updateBook(item.id, { monitored: !item.monitored });
                  series.reload();
                }}>{item.monitored ? 'Unmonitor' : 'Add'}</button>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
