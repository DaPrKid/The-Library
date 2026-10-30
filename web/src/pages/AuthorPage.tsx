import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, bookFileUrl, formatBytes, formatDate, yearOf } from '../lib/api';
import type { Book } from '../lib/api';
import { Cover, Empty, Loading, StatusBadge, Toggle, toast, useApi } from '../components/ui';
import { ReleaseSearch } from '../components/AddAuthor';

export default function AuthorPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { data, error, loading, reload } = useApi(() => api.author(id!), [id]);
  const [searching, setSearching] = useState<Book | null>(null);
  const [busy, setBusy] = useState(false);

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

  const refreshBibliography = async () => {
    if (!data) return;
    setBusy(true);
    try {
      const res = await api.refreshAuthor(data.id);
      toast(res.added
        ? `Added ${res.added} book${res.added === 1 ? '' : 's'} from Open Library`
        : `${data.name} is already up to date`, res.added ? 'success' : 'info');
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
            <button className="btn btn-sm" onClick={refreshBibliography} disabled={busy} title="Import any missing books from Open Library">
              Refresh
            </button>
            <button className="btn btn-danger-ghost" onClick={removeAuthor} disabled={busy}>Remove</button>
          </div>
        </div>
      </header>

      {books.length === 0 ? (
        <Empty title="No books for this author" hint="Open Library returned an empty bibliography for this author." />
      ) : (
        <div className="book-list">
          {books.map((book) => (
            <div key={book.id} className={book.hasFile ? 'book-row has-file' : 'book-row'}>
              <Link to={`/book/${book.id}`} className="book-row-cover">
                <Cover url={book.cover_url} title={book.title} size="sm" />
              </Link>
              <div className="book-row-main">
                <div className="book-row-title">
                  <Link to={`/book/${book.id}`} className="book-title">{book.title}</Link>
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
          ))}
        </div>
      )}

      {searching && (
        <ReleaseSearch bookId={searching.id} bookTitle={searching.title}
          onClose={() => { setSearching(null); reload(); }} />
      )}
    </div>
  );
}
