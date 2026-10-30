import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, bookFileUrl, formatBytes, formatDate, yearOf } from '../lib/api';
import { Cover, Loading, StatusBadge, Toggle, toast, useApi } from '../components/ui';
import { ReleaseSearch } from '../components/AddAuthor';

export default function BookPage() {
  const { id } = useParams();
  const { data, error, loading, reload } = useApi(() => api.book(id!), [id]);
  const [searching, setSearching] = useState(false);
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
      toast('Details updated from Open Library', 'success');
      reload();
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
            <StatusBadge status={status} />
          </div>
          <div className="book-detail-actions">
            <button className="btn btn-sm" onClick={() => setSearching(true)}>Search releases</button>
            {!data.overview && (
              <button className="btn btn-sm btn-ghost" onClick={fetchDetails} disabled={busy}>Fetch details</button>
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
            ? <p className="book-overview">{data.overview}</p>
            : <p className="muted small">No description available for this book yet.</p>}
        </section>

        <section className="panel">
          <h2>Details</h2>
          <dl className="detail-list">
            <div><dt>Status</dt><dd><StatusBadge status={status} /></dd></div>
            <div><dt>Released</dt><dd>{data.release_date ? formatDate(data.release_date) : '—'}</dd></div>
            <div><dt>Monitored</dt><dd>{data.monitored ? 'Yes' : 'No'}</dd></div>
            {data.file && <div><dt>Format</dt><dd>{(data.file.format || '').toUpperCase() || '—'}</dd></div>}
            {data.file && <div><dt>Size</dt><dd>{formatBytes(data.file.size)}</dd></div>}
            {data.file && <div><dt>Added</dt><dd>{formatDate(data.file.added_at)}</dd></div>}
          </dl>
          {data.file && <div className="book-file-path" title={data.file.path}>{data.file.path}</div>}
        </section>
      </div>

      {searching && (
        <ReleaseSearch bookId={data.id} bookTitle={data.title}
          onClose={() => { setSearching(false); reload(); }} />
      )}
    </div>
  );
}
