import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, bookFileUrl, formatBytes, formatDate, yearOf } from '../lib/api';
import type { Book, BookFile, MatchCandidate } from '../lib/api';
import { Cover, Loading, Modal, Prose, StatusBadge, Toggle, toast, useApi } from '../components/ui';
import { ReleaseSearch } from '../components/AddAuthor';
import { bookDetailPanels } from '../lib/bookPanels.js';
import { bySeriesPosition, isCollectedVolume, seriesHeading, seriesPositionLabel, volumeTitle } from '../lib/seriesGroups.js';

export default function BookPage() {
  const { id } = useParams();
  const { data, error, loading, reload, setData } = useApi(() => api.book(id!), [id]);
  const [searching, setSearching] = useState(false);
  const [matching, setMatching] = useState(false);
  const [busy, setBusy] = useState(false);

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

  useEffect(() => {
    if (!data || data.enrichment_status !== 'pending') return undefined;
    const timer = setInterval(() => reload(), 2000);
    return () => clearInterval(timer);
  }, [data?.enrichment_status, data?.id, reload]);

  if (loading && !data) return <div className="page"><Loading /></div>;
  if (error && !data) return <div className="page"><div className="alert alert-error">{error}</div></div>;
  if (!data) return null;

  const status = data.hasFile ? 'available' : data.status;
  const locked = !!data.metadata_locked;
  const format = (data.file?.format || '').toLowerCase();
  const canSend = data.hasFile && (format === 'epub' || format === 'pdf');

  return (
    <div className="page">
      <nav className="breadcrumb">
        <Link to="/">Library</Link> <span>/</span>
        <Link to={`/author/${data.author_id}`}>{data.author_name}</Link> <span>/</span>
        <span>{data.title}</span>
      </nav>

      <header className="book-detail">
        <Cover bookId={data.id} url={data.cover_url} title={data.title} size="lg" />
        <div className="book-detail-info">
          <h1>{data.title}</h1>
          <div className="book-detail-sub">
            <Link to={`/author/${data.author_id}`} className="link-strong">{data.author_name}</Link>
            {data.release_date && <span>· {yearOf(data.release_date)}</span>}
            {data.series && <span>· {data.series}{data.series_index ? ` · ${seriesPositionLabel(data.series_index)}` : ''}</span>}
            <StatusBadge status={status} />
            {locked && <span className="chip" title="Refreshes will not overwrite your edits">Edited</span>}
          </div>
          <div className="book-detail-actions">
            <button className="btn btn-sm" onClick={() => setSearching(true)}>Search releases</button>
            <button className="btn btn-sm btn-ghost" onClick={() => setMatching(true)}>Fix match</button>
            <button className="btn btn-sm btn-ghost" onClick={fetchDetails} disabled={busy}>Refresh</button>
            {data.hasFile && (
              <button className="btn btn-sm btn-ghost" onClick={organize} disabled={busy}>Organise file</button>
            )}
            {canSend && (
              <button className="btn btn-sm btn-ghost" onClick={sendToKindle} disabled={busy}>Send to Kindle</button>
            )}
            {data.hasFile && <a className="btn btn-sm btn-ghost" href={bookFileUrl(data.id)}>Download file</a>}
            {data.hasFile && (
              <button className="btn btn-sm btn-ghost" disabled={busy} onClick={async () => {
                setBusy(true);
                try {
                  const result = await api.embedBook(data.id);
                  toast(result.embedded ? 'Metadata written to the file' : (result.reason || 'Nothing was written'), result.embedded ? 'success' : 'error');
                  reload();
                } catch (err) { toast((err as Error).message, 'error'); }
                finally { setBusy(false); }
              }}>Write metadata to file</button>
            )}
            {data.hasFile && (
              <button className="btn btn-sm btn-danger-ghost" onClick={removeFile} disabled={busy}>Delete file</button>
            )}
            <label className="switchline">
              <Toggle checked={data.monitored} onChange={toggleMonitor} label="Monitor book" />
              <span className="small muted">{data.monitored ? 'Monitored' : 'Unmonitored'}</span>
            </label>
          </div>
        </div>
      </header>

      <div className="book-detail-body">
        <section className="panel">
          <h2>Overview</h2>
          {data.overview
            ? <Prose text={data.overview} />
            : <p className="muted small">No description available for this book yet.</p>}
        </section>

        <section className="panel">
          <h2>Details</h2>
          <dl className="detail-list">
            <div><dt>Status</dt><dd><StatusBadge status={status} /></dd></div>
            <div><dt>Released</dt><dd>{data.release_date ? formatDate(data.release_date) : '—'}</dd></div>
            {data.series && <div><dt>Series</dt><dd>{data.series}{data.series_index ? ` · ${seriesPositionLabel(data.series_index)}` : ''}</dd></div>}
            {data.publisher && <div><dt>Publisher</dt><dd>{data.publisher}</dd></div>}
            {data.page_count ? <div><dt>Pages</dt><dd>{data.page_count}</dd></div> : null}
            {data.isbn && <div><dt>ISBN</dt><dd>{data.isbn}</dd></div>}
            {data.language && <div><dt>Language</dt><dd>{data.language}</dd></div>}
            <div><dt>Monitored</dt><dd>{data.monitored ? 'Yes' : 'No'}</dd></div>
          </dl>
        </section>
      </div>

      <BookExtras book={data} onChanged={reload} />
      <SeriesOnBook bookId={data.id} />

      {searching && (
        <ReleaseSearch bookId={data.id} bookTitle={data.title}
          onClose={() => { setSearching(false); reload(); }} />
      )}
      {matching && <MatchModal book={data} onClose={() => setMatching(false)} onMatched={reload} />}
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

function SeriesOnBook({ bookId }: { bookId: number }) {
  const series = useApi(() => api.bookSeries(bookId), [bookId]);
  const books = [...(series.data?.books || [])].filter((item) => !isCollectedVolume(item)).sort(bySeriesPosition);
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
            : 'This book is not in a series. Refresh loads the full series from Open Library and Wikidata.'}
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
