import { Link } from 'react-router-dom';
import { api, formatDate, yearOf } from '../lib/api';
import { Cover, Empty, Loading, StatusBadge, useApi } from '../components/ui';

const monthKey = (date: string) => date.slice(0, 7);
const monthLabel = (key: string) => {
  const date = new Date(`${key}-01T00:00:00`);
  return date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
};

export default function Calendar() {
  const { data, error, loading } = useApi(() => api.calendar(), []);
  const today = new Date().toISOString().slice(0, 10);

  const months = new Map<string, { date: string; books: any[] }[]>();
  for (const day of data?.days || []) {
    const key = monthKey(day.date);
    if (!months.has(key)) months.set(key, []);
    months.get(key)!.push(day);
  }

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Calendar</h1>
          <p className="muted small">Book releases in the library’s date window (three months back and forward).</p>
        </div>
      </header>

      {loading && <Loading />}
      {error && <div className="alert alert-error">{error}</div>}

      {!loading && !error && months.size === 0 && (
        <Empty title="No dated releases" hint="Books with a known release date show up on this calendar." />
      )}

      {[...months.entries()].map(([key, days]) => (
        <section key={key} className="calendar-month">
          <h2 className="calendar-month-title">{monthLabel(key)}</h2>
          <div className="calendar-days">
            {days.map((day) => (
              <div key={day.date} className={`calendar-day ${day.date === today ? 'today' : ''}`}>
                <div className="calendar-date">
                  <span className="calendar-daynum">{new Date(`${day.date}T00:00:00`).getDate()}</span>
                  <span className="muted small">{new Date(`${day.date}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short' })}</span>
                  {day.date === today && <span className="chip chip-accent">Today</span>}
                </div>
                <div className="calendar-books">
                  {day.books.map((book: any) => (
                    <Link key={book.id} to={`/book/${book.id}`} className="calendar-book">
                      <Cover bookId={book.id} url={book.cover_url} title={book.title} size="sm" />
                      <div className="calendar-book-info">
                        <div className="link-strong">{book.title}</div>
                        <div className="muted small">{book.author_name}{book.release_date ? ` · ${yearOf(book.release_date)}` : ''}</div>
                      </div>
                      <StatusBadge status={book.hasFile ? 'available' : book.status} />
                    </Link>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
