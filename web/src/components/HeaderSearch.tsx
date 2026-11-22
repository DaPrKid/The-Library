import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, yearOf } from '../lib/api';
import type { Author, Book, BookLookup } from '../lib/api';
import { Cover } from './ui';
import { AddChosenBook } from './AddBook';

export function HeaderSearch() {
  const navigate = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  const [value, setValue] = useState('');
  const [open, setOpen] = useState(false);
  const [authors, setAuthors] = useState<Author[]>([]);
  const [books, setBooks] = useState<Book[]>([]);
  const [catalogue, setCatalogue] = useState<BookLookup[]>([]);
  const [status, setStatus] = useState('');
  const [picked, setPicked] = useState<BookLookup | null>(null);

  useEffect(() => {
    const q = value.trim();
    if (q.length < 2) {
      setCatalogue([]);
      setStatus('');
      setOpen(false);
      return;
    }
    setOpen(true);
    setStatus('Searching…');
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const [authorRows, bookRows, found] = await Promise.all([
          api.authors(),
          api.books(),
          api.lookupBooks(q),
        ]);
        if (cancelled) return;
        setAuthors(authorRows);
        setBooks(bookRows);
        setCatalogue(found);
        setStatus('');
      } catch (err) {
        if (!cancelled) setStatus((err as Error).message);
      }
    }, 2000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [value]);

  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  const q = value.trim().toLowerCase();
  const keyOf = (title?: string, author?: string) => `${(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}|${(author || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
  const shelfBooks = books.filter((book) => `${book.title} ${book.author_name}`.toLowerCase().includes(q)).slice(0, 6);
  const shelfAuthors = authors.filter((author) => author.name.toLowerCase().includes(q)).slice(0, 4);
  const ownedIds = new Set(books.map((book) => book.foreign_id).filter(Boolean));
  const ownedKeys = new Set(books.map((book) => keyOf(book.title, book.author_name)));
  const addNew = catalogue.filter((hit) => !ownedIds.has(hit.foreignId) && !ownedKeys.has(keyOf(hit.title, hit.authorName))).slice(0, 6);
  const show = open && q.length >= 2;

  return (
    <div className="topbar" ref={box}>
      <label className="search-bubble">
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        <input aria-label="Search books and authors" placeholder="Search books and authors" value={value}
          onChange={(event) => setValue(event.target.value)}
          onFocus={() => { if (value.trim().length >= 2) setOpen(true); }} />
      </label>
      {show && (
        <div className="search-popover" role="listbox" aria-label="Search results">
          {status && <p className="muted small search-popover-status">{status}</p>}
          <p className="search-group">In your library</p>
          {!status && shelfAuthors.length === 0 && shelfBooks.length === 0 && <p className="muted small search-empty">Nothing on the shelf matches.</p>}
          {shelfAuthors.map((author) => (
            <button key={`a-${author.id}`} type="button" className="search-hit" onClick={() => { setOpen(false); navigate(`/author/${author.id}`); }}>
              <Cover url={author.image_url} title={author.name} size="sm" />
              <span className="search-hit-text">
                <span className="lookup-name">{author.name}</span>
                <span className="muted small">Author</span>
              </span>
            </button>
          ))}
          {shelfBooks.map((book) => (
            <button key={`b-${book.id}`} type="button" className="search-hit" onClick={() => { setOpen(false); navigate(`/book/${book.id}`); }}>
              <Cover bookId={book.id} url={book.cover_url} title={book.title} size="sm" />
              <span className="search-hit-text">
                <span className="lookup-name">{book.title}</span>
                <span className="muted small">{book.author_name}{book.release_date ? ` · ${yearOf(book.release_date)}` : ''}</span>
              </span>
            </button>
          ))}
          <p className="search-group">Add new</p>
          {!status && addNew.length === 0 && <p className="muted small search-empty">No new catalogue matches.</p>}
          {addNew.map((hit) => (
            <button key={hit.foreignId} type="button" className="search-hit" onClick={() => { setOpen(false); setPicked(hit); }}>
              <Cover url={hit.coverUrl} title={hit.title} size="sm" />
              <span className="search-hit-text">
                <span className="lookup-name">{hit.title}</span>
                <span className="muted small">{hit.authorName || 'Author not listed'}{hit.releaseDate ? ` · ${yearOf(hit.releaseDate)}` : ''}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {picked && (
        <AddChosenBook book={picked} onClose={() => setPicked(null)} onAdded={() => {
          setPicked(null);
          window.dispatchEvent(new Event('shelfarr:library-changed'));
        }} />
      )}
    </div>
  );
}
