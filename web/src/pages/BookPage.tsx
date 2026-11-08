import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, bookFileUrl, formatBytes, formatDate, yearOf } from '../lib/api';
import type { Book, BookFile, MatchCandidate } from '../lib/api';
import { Cover, Loading, Modal, Prose, StatusBadge, Toggle, toast, useApi } from '../components/ui';
import { ReleaseSearch } from '../components/AddAuthor';
import { bookDetailPanels } from '../lib/bookPanels.js';
import { seriesPositionLabel } from '../lib/seriesGroups.js';

export default function BookPage() {
  const { id } = useParams();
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
    cover_url: book.cover_url || '',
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

/** Every file on the shelf, the book's own settings, and its printable editions. */
function BookExtras({ book, onChanged }: { book: Book; onChanged: () => void }) {
  const profiles = useApi(() => api.qualityProfiles(), []);
  const releaseProfiles = useApi(() => api.releaseProfiles(), []);
  const editions = useApi(() => api.editions(book.id), [book.id]);
  const [pinning, setPinning] = useState('');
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

  const pin = async (sourceKey: string) => {
    setPinning(sourceKey);
    try {
      await api.pinEdition(book.id, sourceKey);
      toast('Edition pinned', 'success');
      editions.reload();
      onChanged();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setPinning(''); }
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

    </section>

    <section className="panel">
      <h2>Editions</h2>
      <p className="muted small">
        The cover is the edition this work names, until you pin a printing. Pinning uses that printing’s own scan.
        If none is named, choose one here instead of leaving a guessed image.
      </p>
      {editions.loading && <Loading />}
      {editions.data?.warning && <p className="muted small">{editions.data.warning}</p>}
      {(editions.data?.editions || []).slice(0, 30).map((edition) => (
        <div key={edition.id} className="edition-row">
          <Cover url={edition.cover_url} title={edition.title || book.title} size="sm" />
          <div className="match-info">
            <div className="link-strong">{edition.title || book.title}</div>
            <div className="muted small">
              {[edition.publisher, edition.publish_date, edition.page_count ? `${edition.page_count} pages` : '', edition.isbn, edition.language]
                .filter(Boolean).join(' · ') || 'No printing details'}
              {edition.cover_url ? '' : ' · no scan of this printing'}
            </div>
          </div>
          <button className="btn btn-sm" disabled={pinning === edition.source_key || book.edition_key === edition.source_key}
            onClick={() => pin(edition.source_key)}>
            {book.edition_key === edition.source_key ? 'Pinned' : pinning === edition.source_key ? 'Pinning…' : 'Use this cover'}
          </button>
        </div>
      ))}
      <div className="form-actions">
        <button className="btn btn-sm btn-ghost" type="button" onClick={() => editions.reload()}>Refresh editions</button>
      </div>
    </section>
    </>
  );
}
