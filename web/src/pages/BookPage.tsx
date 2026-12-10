import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, bookFileUrl, formatBytes, formatDate, yearOf } from '../lib/api';
import type { Book, BookFile, MatchCandidate } from '../lib/api';
import { Cover, Loading, Markdown, Modal, StatusBadge, Toggle, toast, useApi } from '../components/ui';
import { ReleaseSearch } from '../components/AddAuthor';

export default function BookPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { data, error, loading, reload } = useApi(() => api.book(id!), [id]);
  const [searching, setSearching] = useState(false);
  const [editing, setEditing] = useState(false);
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
          <div className="book-detail-actions">
            <button className="btn btn-sm" onClick={() => setSearching(true)}>Search releases</button>
            <button className="btn btn-sm" onClick={() => setEditing(true)}>Edit details</button>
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

        <section className="panel">
          <h2>Details</h2>
          <dl className="detail-list">
            <div><dt>Status</dt><dd><StatusBadge status={status} /></dd></div>
            <div><dt>Released</dt><dd>{data.release_date ? formatDate(data.release_date) : '—'}</dd></div>
            {data.series && <div><dt>Series</dt><dd>{data.series}{data.series_index ? ` #${data.series_index}` : ''}</dd></div>}
            {data.publisher && <div><dt>Publisher</dt><dd>{data.publisher}</dd></div>}
            {data.page_count ? <div><dt>Pages</dt><dd>{data.page_count}</dd></div> : null}
            {data.isbn && <div><dt>ISBN</dt><dd>{data.isbn}</dd></div>}
            {data.language && <div><dt>Language</dt><dd>{data.language}</dd></div>}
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
      {editing && <EditBookModal book={data} onClose={() => setEditing(false)} onSaved={reload} />}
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

function EditBookModal({ book, onClose, onSaved }: { book: Book; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    title: book.title || '',
    series: book.series || '',
    series_index: book.series_index || '',
    release_date: book.release_date ? book.release_date.slice(0, 10) : '',
    publisher: book.publisher || '',
    page_count: book.page_count ? String(book.page_count) : '',
    isbn: book.isbn || '',
    language: book.language || '',
    // The remote jacket, not the local cache path, is what belongs in the field.
    cover_url: book.cover_source_url || book.cover_url || '',
    overview: book.overview || '',
    metadata_locked: !!book.metadata_locked,
  });
  const [saving, setSaving] = useState(false);

  const set = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm({ ...form, [key]: event.target.value });

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await api.updateBook(book.id, { ...form, page_count: form.page_count || null });
      toast('Book updated, and its file rewritten to match', 'success');
      onSaved();
      onClose();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  return (
    <Modal title="Edit details" onClose={onClose} wide
      footer={<>
        <button className="btn" type="button" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" form="book-edit" type="submit" disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </>}>
      <form id="book-edit" className="form-grid" onSubmit={save}>
        <label className="field field-full"><span>Title</span>
          <input className="input" required value={form.title} onChange={set('title')} />
        </label>
        <label className="field"><span>Series</span>
          <input className="input" value={form.series} onChange={set('series')} placeholder="optional" />
        </label>
        <label className="field"><span>Series number</span>
          <input className="input" value={form.series_index} onChange={set('series_index')} placeholder="1" />
        </label>
        <label className="field"><span>Publication date</span>
          <input className="input" type="date" value={form.release_date.slice(0, 10)} onChange={set('release_date')} />
        </label>
        <label className="field"><span>Publisher</span>
          <input className="input" value={form.publisher} onChange={set('publisher')} />
        </label>
        <label className="field"><span>Pages</span>
          <input className="input" type="number" min={1} value={form.page_count} onChange={set('page_count')} />
        </label>
        <label className="field"><span>ISBN</span>
          <input className="input" value={form.isbn} onChange={set('isbn')} placeholder="978…" />
        </label>
        <label className="field"><span>Language</span>
          <input className="input" value={form.language} onChange={set('language')} placeholder="en" />
        </label>
        <label className="field field-full"><span>Cover URL</span>
          <input className="input" value={form.cover_url} onChange={set('cover_url')} />
        </label>
        <label className="field field-full"><span>Description</span>
          <textarea className="input" rows={5} value={form.overview} onChange={set('overview')} />
        </label>
        <label className="field checkline field-full">
          <input type="checkbox" checked={form.metadata_locked}
            onChange={(e) => setForm({ ...form, metadata_locked: e.target.checked })} />
          <span>Protect these edits from automatic refreshes</span>
        </label>
        <p className="muted small field-full">
          Saving rewrites the metadata inside the book’s file, so the reader shows what the library shows.
        </p>
      </form>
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
  const name = (book.series || '').trim();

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
          Shelfarr has no series for this book yet. <strong>Refresh</strong> looks it up from Open Library;
          <strong> Edit details</strong> sets it by hand.
        </p>
      </section>
    );
  }

  const group = (series.data || []).find((entry) => entry.name.toLowerCase() === name.toLowerCase());
  const volumes = (group?.books || []).filter((entry) => entry.id !== book.id);

  return (
    <section className="panel">
      <h2>Series</h2>
      <p className="series-head">
        <span>{name}{book.series_index ? ` #${book.series_index}` : ''}</span>
        {group && <span className="muted small">{group.owned} of {group.total} on the shelf</span>}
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
              <Link to={`/book/${volume.id}`} className="series-volume">
                <span className="series-number">{volume.index || '—'}</span>
                <span className="series-volume-title">{volume.title}</span>
                <StatusBadge status={volume.hasFile ? 'available' : volume.status} />
              </Link>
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
  const files = book.files && book.files.length ? book.files : (book.file ? [book.file] : []);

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

  return (
    <section className="panel">
      <h2>Files</h2>
      {files.length === 0 && <p className="muted small">No file on the shelf yet.</p>}
      <div className="detail-list">
        {files.map((file, index) => (
          <div key={file.id ?? `${file.path}-${index}`}>
            <dt>{(file.format || '').toUpperCase()} · {formatBytes(file.size)}</dt>
            <dd className="file-actions">
              <a className="btn btn-xs" href={bookFileUrl(book.id, file.id)}>Download</a>
              <button className="btn btn-xs btn-danger-ghost" type="button" onClick={() => removeFile(file)}>
                Delete
              </button>
            </dd>
          </div>
        ))}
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
