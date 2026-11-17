import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, formatDate, yearOf } from '../lib/api';
import type { Book } from '../lib/api';
import { Cover, Empty, Loading, StatusBadge, useApi, useLiveLibrary } from '../components/ui';
import { ReleaseSearch } from '../components/AddAuthor';

export default function Wanted() {
  const { data, error, loading, reload } = useApi(() => api.books({ filter: 'wanted' }), []);
  const [searching, setSearching] = useState<Book | null>(null);
  useLiveLibrary(reload, (data || []).some((book) => book.enrichment_status === 'pending' || book.author_enrichment_status === 'pending'));
  const [filter, setFilter] = useState('');

  const books = useMemo(() => {
    const list = data || [];
    if (!filter.trim()) return list;
    const q = filter.toLowerCase();
    return list.filter((b) => `${b.title} ${b.author_name}`.toLowerCase().includes(q));
  }, [data, filter]);

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Wanted</h1>
          <p className="muted small">Monitored books that are missing from your library.</p>
        </div>
        <div className="page-actions">
          <input className="input input-search" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
      </header>

      {loading && <Loading />}
      {error && <div className="alert alert-error">{error}</div>}

      {!loading && !error && (books.length === 0 ? (
        <Empty title="Nothing missing" hint="Every monitored book in your library has a file." />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Book</th><th>Author</th><th>Released</th><th>Status</th><th /></tr>
            </thead>
            <tbody>
              {books.map((book) => (
                <tr key={book.id}>
                  <td>
                    <Link to={`/book/${book.id}`} className="row-with-cover">
                      <Cover bookId={book.id} url={book.cover_url} title={book.title} size="sm" />
                      <span className="link-strong">{book.title}</span>
                    </Link>
                  </td>
                  <td className="muted">{book.author_name}</td>
                  <td className="muted">{book.release_date ? formatDate(book.release_date) : '—'}</td>
                  <td>
                    <StatusBadge status={book.status} />
                    {book.last_search_reason && (
                      <div className="muted small want-reason" title={book.last_search_reason}>
                        {book.last_search_reason.length > 70
                          ? `${book.last_search_reason.slice(0, 70)}…`
                          : book.last_search_reason}
                      </div>
                    )}
                  </td>
                  <td className="cell-actions">
                    <button className="btn btn-sm btn-primary" onClick={() => setSearching(book)}>Search</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}

      {searching && (
        <ReleaseSearch bookId={searching.id} bookTitle={searching.title}
          onClose={() => { setSearching(null); reload(); }}
        />
      )}
    </div>
  );
}
