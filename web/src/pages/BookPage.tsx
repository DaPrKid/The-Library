import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, bookFileUrl, formatBytes, formatDate, relativeTime, yearOf } from '../lib/api';
import type { Book, BookFile, BookRevision, MatchCandidate } from '../lib/api';
import { Cover, Loading, Markdown, Modal, StatusBadge, Toggle, toast, useApi, useAutoRefresh } from '../components/ui';
import { ReleaseSearch } from '../components/AddAuthor';
import { MetadataEditor } from '../components/MetadataEditor';

export default function BookPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { data, error, loading, reload } = useApi(() => api.book(id!), [id]);
  // A book changes from the queue and the metadata worker; reload on a timer so
  // the status, series and file appear without a manual refresh.
  useAutoRefresh(reload, 20_000);
  const [searching, setSearching] = useState(false);
  const [editBook, setEditBook] = useState<Book | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [matching, setMatching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [filling, setFilling] = useState(false);
  // The one reload this page makes on its own, once the fill queue is empty.
  const waitedFor = useRef<number | null>(null);

  // A book that is still blank is being filled in the background. Watch the
  // queue and reload when it drains, so the page never needs a manual Refresh.
  useEffect(() => {
    if (!data || (data.overview && data.series)) return;
    if (waitedFor.current === data.id) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      try {
        const status = await api.metadataStatus();
        if (!alive) return;
        if (status.pending > 0 || status.running) {
          setFilling(true);
          timer = setTimeout(check, 4000);
        } else {
          setFilling(false);
          waitedFor.current = data.id;
          reload();
        }
      } catch {
        // A failed poll is not worth a message: the next visit asks again.
      }
    };
    timer = setTimeout(check, 3000);
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [data, reload]);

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
      await api.refreshBook(data.id);
      toast('Details refreshed', 'success');
      reload();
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

  /** Takes the book out of the library, and its file only when asked. */
  const removeBook = async () => {
    if (!data) return;
    if (!confirm(`Remove "${data.title}" from the library?`)) return;
    const deleteFiles = confirm(`Also delete the file for "${data.title}" from disk?\n\nOK = delete the file.\nCancel = keep the file.`);
    setBusy(true);
    try {
      await api.deleteBook(data.id, deleteFiles);
      toast(`Removed "${data.title}"`, 'success');
      navigate(`/author/${data.author_id}`);
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  if (loading) return <div className="page"><Loading /></div>;
  if (error) return <div className="page"><div className="alert alert-error">{error}</div></div>;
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
        <Cover url={data.cover_url} title={data.title} size="lg" />
        <div className="book-detail-info">
          <h1>{data.title}</h1>
          <div className="book-detail-sub">
            <Link to={`/author/${data.author_id}`} className="link-strong">{data.author_name}</Link>
            {data.release_date && <span>· {yearOf(data.release_date)}</span>}
            {data.series && <span>· {data.series}{data.series_index ? ` #${data.series_index}` : ''}</span>}
            <StatusBadge status={status} />
            {locked && <span className="chip" title="Refreshes will not overwrite your edits">Edited</span>}
          </div>
          {filling && (
            <p className="muted small">Filling in the description, cover and series — this page updates itself.</p>
          )}
          <div className="book-detail-actions">
            <button className="btn btn-sm btn-primary" onClick={() => setEditBook(data)}>Edit metadata</button>
            <button className="btn btn-sm btn-ghost" onClick={() => setHistoryOpen(true)}>Metadata history</button>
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
              <button className="btn btn-sm btn-danger-ghost" onClick={removeFile} disabled={busy}>Delete file</button>
            )}
            <button className="btn btn-sm btn-danger-ghost" onClick={removeBook} disabled={busy}>
              Remove book
            </button>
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
            ? <Markdown text={data.overview} />
            : <p className="muted small">No description available for this book yet.</p>}
        </section>

        {data.notes && (
          <section className="panel">
            <h2>Notes</h2>
            <p className="book-notes" style={{ whiteSpace: 'pre-wrap' }}>{data.notes}</p>
          </section>
        )}

        <section className="panel">
          <h2>Details</h2>
          <dl className="detail-list">
            <div><dt>Status</dt><dd><StatusBadge status={status} /></dd></div>
            <div><dt>Reading status</dt><dd>{readingLabel(data.read_status)}</dd></div>
            <div><dt>Rating</dt><dd>{data.rating ? `${data.rating} / 5` : '—'}</dd></div>
            <div><dt>Released</dt><dd>{data.release_date ? formatDate(data.release_date) : '—'}</dd></div>
            {data.series && <div><dt>Series</dt><dd>{data.series}{data.series_index ? ` #${data.series_index}` : ''}</dd></div>}
            {data.publisher && <div><dt>Publisher</dt><dd>{data.publisher}</dd></div>}
            {data.page_count ? <div><dt>Pages</dt><dd>{data.page_count}</dd></div> : null}
            {data.isbn && <div><dt>ISBN</dt><dd>{data.isbn}</dd></div>}
            {data.language && <div><dt>Language</dt><dd>{data.language}</dd></div>}
            {data.tags && data.tags.length > 0 && <div><dt>Tags</dt><dd>{data.tags.join(', ')}</dd></div>}
            <div><dt>Monitored</dt><dd>{data.monitored ? 'Yes' : 'No'}</dd></div>
            {data.file && <div><dt>Format</dt><dd>{(data.file.format || '').toUpperCase() || '—'}</dd></div>}
            {data.file && <div><dt>Size</dt><dd>{formatBytes(data.file.size)}</dd></div>}
            {data.file && <div><dt>Added</dt><dd>{formatDate(data.file.added_at)}</dd></div>}
          </dl>
          {data.file && <div className="book-file-path" title={data.file.path}>{data.file.path}</div>}
        </section>

        <SeriesPanel book={data} />

        <BookExtras book={data} onChanged={reload} />
      </div>

      {searching && (
        <ReleaseSearch bookId={data.id} bookTitle={data.title}
          onClose={() => { setSearching(false); reload(); }} />
      )}
      {editBook && (
        <MetadataEditor key={editBook.id} book={editBook}
          onClose={() => { setEditBook(null); reload(); }}
          onSaved={() => { setEditBook(null); reload(); }}
          onChanged={reload}
          onNavigate={(next: Book) => setEditBook(next)} />
      )}
      {historyOpen && (
        <MetadataHistory book={data} onRestored={reload}
          onClose={() => { setHistoryOpen(false); reload(); }} />
      )}
      {matching && <MatchModal book={data} onClose={() => setMatching(false)} onMatched={reload} />}
    </div>
  );
}

const readingLabel = (status?: string) => {
  const label = String(status || 'unread').toLowerCase();
  return label.charAt(0).toUpperCase() + label.slice(1);
};

/** Every saved metadata edit for this book, with a way to put an old one back. */
function MetadataHistory({ book, onClose, onRestored }: {
  book: Book; onClose: () => void; onRestored: () => void;
}) {
  const { data, error, loading, reload } = useApi(() => api.bookRevisions(book.id), [book.id]);
  const [restoring, setRestoring] = useState(0);

  const restore = async (rev: BookRevision) => {
    if (!confirm('Restore metadata from this edit? The current state is backed up first.')) return;
    setRestoring(rev.id);
    try {
      await api.restoreRevision(book.id, rev.id);
      toast('Metadata restored', 'success');
      onRestored();
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setRestoring(0); }
  };

  return (
    <Modal title={`Metadata history — ${book.title}`} onClose={onClose} wide
      footer={<button className="btn" type="button" onClick={onClose}>Close</button>}>
      <p className="muted small">
        Every saved metadata edit keeps the old values and a copy of the file. Restore puts both back.
      </p>
      {loading && !data && <Loading />}
      {error && <div className="alert alert-error">{error}</div>}
      {data && data.length === 0 && <p className="muted small">No metadata edits recorded yet.</p>}
      <div className="history-list">
        {(data || []).map((rev) => (
          <div key={rev.id} className="history-row">
            <span className={`history-dot history-${rev.kind === 'undo' ? 'metadataRestored' : 'bookEdited'}`} />
            <div className="history-main">
              <div><span className="link-strong">{rev.summary || 'Metadata edit'}</span></div>
              <div className="muted small">
                {relativeTime(rev.createdAt)} · {formatDate(rev.createdAt)}
                {rev.changed?.length ? ` · ${rev.changed.join(', ')}` : ''}
                {rev.files ? ` · ${rev.files} file backup${rev.files === 1 ? '' : 's'}` : ''}
              </div>
            </div>
            <button className="btn btn-sm" type="button" disabled={restoring === rev.id}
              onClick={() => restore(rev)}>
              {restoring === rev.id ? 'Restoring…' : 'Restore'}
            </button>
          </div>
        ))}
      </div>
    </Modal>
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

/**
 * The series this book belongs to, with the other volumes on the shelf, so the
 * page answers "what else is in this series" without leaving for the author.
 */
function SeriesPanel({ book }: { book: Book }) {
  const series = useApi(() => api.seriesGaps(), [book.series]);
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState(0);
  const [finding, setFinding] = useState(false);
  const name = (book.series || '').trim();

  /** Asks Open Library and Google Books for every volume of the series. */
  const findVolumes = async (author: string) => {
    setFinding(true);
    try {
      const res = await api.importSeries(name, author);
      const parts = [`Found ${res.found} volume${res.found === 1 ? '' : 's'}`];
      if (res.added) parts.push(`added ${res.added}`);
      if (res.updated) parts.push(`sorted ${res.updated} into the series`);
      if (!res.added && !res.updated) parts.push('all are in the series already');
      toast(parts.join(' — '), res.added || res.updated ? 'success' : 'info');
      series.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setFinding(false); }
  };

  /** Watch or unwatch one volume straight from the series list. */
  const toggleMonitor = async (id: number, monitored: boolean) => {
    setBusy(id);
    try {
      await api.monitorBooks([id], !monitored);
      toast(!monitored ? 'Volume monitored — Shelfarr will look for it' : 'Volume unmonitored', 'success');
      series.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(0); }
  };

  const searchMissing = async (author: string) => {
    setSearching(true);
    try {
      const result = await api.searchSeries(name, author);
      toast(result.checked
        ? `Searched ${result.checked} missing volume${result.checked === 1 ? '' : 's'}: grabbed ${result.grabbed}`
        : 'No missing volumes of this series are monitored', result.grabbed ? 'success' : 'info');
      series.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSearching(false); }
  };

  if (!name) {
    return (
      <section className="panel">
        <h2>Series</h2>
        <p className="muted small">
          Shelfarr has no series for this book yet. <strong>Refresh</strong> looks it up from Open Library.
        </p>
      </section>
    );
  }

  const group = (series.data || []).find((entry) => entry.name.toLowerCase() === name.toLowerCase());
  // Every volume in the library, this one included, so the list matches the count.
  const volumes = group?.books || [];

  return (
    <section className="panel">
      <h2>Series</h2>
      <p className="series-head">
        <span>{name}{book.series_index ? ` #${book.series_index}` : ''}</span>
        {group && <span className="muted small">{group.owned} on the shelf · {group.total} in the library</span>}
        {group && (
          <button className="btn btn-xs" type="button" disabled={finding}
            title="Ask Open Library and Google Books for every volume"
            onClick={() => findVolumes(group.author)}>
            {finding ? 'Looking…' : 'Find all volumes'}
          </button>
        )}
      </p>
      {group && group.missing.length > 0 && (
        <div className="series-missing">
          <span className="muted small">Not on the shelf:</span>
          {group.missing.map((number) => <span key={number} className="chip chip-warn">#{number}</span>)}
          <button className="btn btn-xs" onClick={() => searchMissing(group.author)} disabled={searching}>
            {searching ? 'Searching…' : 'Search missing'}
          </button>
        </div>
      )}
      {volumes.length === 0 ? (
        <p className="muted small">No other volumes from this series are in the library yet.</p>
      ) : (
        <ol className="series-volumes">
          {volumes.map((volume) => (
            <li key={volume.id}>
              <div className="series-volume-row">
                <Link to={`/book/${volume.id}`} className="series-volume">
                  <span className="series-number">{volume.index || '—'}</span>
                  <span className="series-volume-title">
                    {volume.title}
                    {volume.id === book.id && <span className="muted small"> · this book</span>}
                  </span>
                  <StatusBadge status={volume.hasFile ? 'available' : volume.status} />
                </Link>
                {!volume.hasFile && (
                  <button className="btn btn-xs" type="button" disabled={busy === volume.id}
                    title={volume.monitored ? 'Stop watching this volume' : 'Watch this volume'}
                    onClick={() => toggleMonitor(volume.id, volume.monitored)}>
                    {busy === volume.id ? 'Saving…' : volume.monitored ? 'Unmonitor' : 'Monitor'}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** Every file on the shelf and the book's own settings. */
function BookExtras({ book, onChanged }: { book: Book; onChanged: () => void }) {
  const profiles = useApi(() => api.qualityProfiles(), []);
  const releaseProfiles = useApi(() => api.releaseProfiles(), []);
  const convertOptions = useApi(() => api.convertTargets(book.id), [book.id]);
  const tools = useApi(() => api.conversionTools(), []);
  const files = book.files && book.files.length ? book.files : (book.file ? [book.file] : []);
  const [converting, setConverting] = useState('');

  const save = async (patch: Record<string, unknown>) => {
    try {
      await api.updateBook(book.id, patch);
      toast('Book settings saved', 'success');
      onChanged();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  // A book can hold one file per format, so the button names the file it removes.
  const removeFile = async (file: BookFile) => {
    if (!confirm(`Delete the ${(file.format || 'book').toUpperCase()} file from disk?`)) return;
    try {
      await api.deleteBookFile(book.id, file.id);
      toast('File deleted', 'success');
      onChanged();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const convertFile = async (file: BookFile, format: string) => {
    if (!file.id) return;
    setConverting(`${file.id}-${format}`);
    try {
      const result = await api.convertBook(book.id, file.id, format);
      toast(`Converted to ${result.format.toUpperCase()} — ${result.name} added`, 'success');
      convertOptions.reload();
      onChanged();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setConverting(''); }
  };

  return (
    <section className="panel">
      <h2>Files</h2>
      {tools.data && !tools.data.calibre && (
        <p className="muted small">
          Calibre (ebook-convert) is not installed, so PDF, MOBI and AZW3 output is off. Built-in formats still work.
        </p>
      )}
      {files.length === 0 && <p className="muted small">No file on the shelf yet.</p>}
      <div className="detail-list">
        {files.map((file, index) => {
          const targets = (convertOptions.data || []).find((option) => option.fileId === file.id)?.targets || [];
          return (
            <div key={file.id ?? `${file.path}-${index}`}>
              <dt>{(file.format || '').toUpperCase()} · {formatBytes(file.size)}</dt>
              <dd className="file-actions">
                <a className="btn btn-xs" href={bookFileUrl(book.id, file.id)}>Download</a>
                <button className="btn btn-xs btn-danger-ghost" type="button" onClick={() => removeFile(file)}>
                  Delete
                </button>
                {targets.length > 0 && (
                  <span className="convert-actions">
                    <span className="muted small">Convert to</span>
                    {targets.map((target) => (
                      <button key={target} className="btn btn-xs btn-ghost" type="button"
                        disabled={!!converting}
                        onClick={() => convertFile(file, target)}>
                        {converting === `${file.id}-${target}` ? 'Converting…' : target.toUpperCase()}
                      </button>
                    ))}
                  </span>
                )}
              </dd>
            </div>
          );
        })}
      </div>

      <h2 className="section-title">Book settings</h2>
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

    </section>
  );
}
