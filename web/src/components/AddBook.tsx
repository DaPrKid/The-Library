import { useEffect, useRef, useState } from 'react';
import { api, yearOf } from '../lib/api';
import type { BookLookup, EditionChoice, QualityProfile } from '../lib/api';
import { Cover, Loading, Modal, toast } from './ui';

const SEARCH_DELAY_MS = 2000;

/** Add one book. Search starts two seconds after typing stops. The format,
 * quality profile and printing are chosen before the book is created. */
export function AddBook({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<BookLookup[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<BookLookup | null>(null);
  const [profiles, setProfiles] = useState<QualityProfile[]>([]);
  const request = useRef(0);

  useEffect(() => {
    api.qualityProfiles().then(setProfiles).catch(() => setProfiles([]));
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResults([]);
      setLoading(false);
      return;
    }
    const id = ++request.current;
    const timer = setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const found = await api.lookupBooks(q);
        if (id === request.current) setResults(found);
      } catch (err) {
        if (id === request.current) setError((err as Error).message);
      } finally {
        if (id === request.current) setLoading(false);
      }
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [query]);

  return (
    <Modal title="Add book" onClose={onClose} wide>
      <form className="search-row" onSubmit={(event) => event.preventDefault()}>
        <input className="input" autoFocus placeholder="Search books or audiobooks"
          value={query} onChange={(e) => setQuery(e.target.value)} />
      </form>
      <p className="muted small">Search starts about two seconds after you stop typing. Pick a result, then choose the format, profile and printing.</p>
      {error && <div className="alert alert-error">{error}</div>}
      {loading && <Loading label="Looking up books…" />}
      {!loading && query.trim().length >= 2 && results.length === 0 && <p className="muted">No books matched that search.</p>}
      <div className="lookup-list">
        {results.map((book) => (
          <button key={book.foreignId} type="button" className="lookup-item" onClick={() => setPicked(book)}>
            <div className="lookup-item-main">
              <Cover url={book.coverUrl} title={book.title} size="sm" />
              <div className="lookup-info">
                <div className="lookup-name">{book.title}</div>
                <div className="muted small">
                  {book.authorName || 'Author not listed'}{book.releaseDate ? ` · ${yearOf(book.releaseDate)}` : ''}
                </div>
              </div>
            </div>
          </button>
        ))}
      </div>
      {picked && (
        <ConfirmAdd book={picked} profiles={profiles} onClose={() => setPicked(null)} onAdded={() => { onAdded(); onClose(); }} />
      )}
    </Modal>
  );
}

function ConfirmAdd({ book, profiles, onClose, onAdded }: {
  book: BookLookup;
  profiles: QualityProfile[];
  onClose: () => void;
  onAdded: () => void;
}) {
  const [mediaType, setMediaType] = useState<'ebook' | 'audiobook'>('ebook');
  const [profileId, setProfileId] = useState<number | ''>('');
  const [editions, setEditions] = useState<EditionChoice[]>([]);
  const [editionKey, setEditionKey] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancel = false;
    api.workEditions(book.foreignId).then((rows) => {
      if (cancel) return;
      setEditions(rows);
      setEditionKey(rows[0]?.sourceKey || '');
    }).catch(() => { if (!cancel) setEditions([]); })
      .finally(() => { if (!cancel) setLoading(false); });
    return () => { cancel = true; };
  }, [book.foreignId]);

  const relevant = profiles.filter((profile) => (profile.media_type || 'ebook') === mediaType);
  const chosen = editions.find((edition) => edition.sourceKey === editionKey) || null;
  const already = mediaType === 'audiobook' ? book.audiobookAdded : book.alreadyAdded;

  const confirm = async () => {
    setSaving(true);
    try {
      await api.addBook({
        foreignId: book.foreignId,
        title: book.title,
        authorKey: book.authorKey,
        authorName: book.authorName,
        releaseDate: book.releaseDate,
        coverUrl: chosen?.coverUrl || book.coverUrl,
        monitored: true,
        searchNow: false,
        mediaType,
        qualityProfileId: profileId || null,
        edition: chosen,
      });
      toast(`Adding “${book.title}”. Details will fill in on the card.`, 'success');
      onAdded();
    } catch (err) {
      toast((err as Error).message, 'error');
      setSaving(false);
    }
  };

  return (
    <Modal title={book.title} onClose={onClose} wide>
      <p className="muted small">{book.authorName}{book.releaseDate ? ` · ${yearOf(book.releaseDate)}` : ''}</p>
      <label className="field"><span>Format</span>
        <select className="input" value={mediaType} onChange={(e) => setMediaType(e.target.value as 'ebook' | 'audiobook')}>
          <option value="ebook">E-book</option>
          <option value="audiobook">Audiobook</option>
        </select>
      </label>
      <label className="field"><span>Quality profile</span>
        <select className="input" value={profileId} onChange={(e) => setProfileId(e.target.value ? Number(e.target.value) : '')}>
          <option value="">Default for this format</option>
          {relevant.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
        </select>
      </label>
      <h3>Editions</h3>
      <p className="muted small">Printings can differ. The one you pick supplies the cover, publisher, pages, language and ISBN.</p>
      {loading && <Loading label="Loading editions…" />}
      {!loading && editions.length === 0 && <p className="muted small">Open Library listed no printings. The work record will be used.</p>}
      <div className="lookup-list">
        {editions.map((edition) => (
          <label key={edition.sourceKey} className="lookup-item">
            <input type="radio" name="edition" checked={editionKey === edition.sourceKey} onChange={() => setEditionKey(edition.sourceKey)} />
            <div className="lookup-info">
              <div className="lookup-name">{edition.title || book.title}</div>
              <div className="muted small">
                {[edition.format, edition.publisher, edition.year, edition.pages ? `${edition.pages} pages` : '', edition.language, edition.isbn, edition.narrator ? `narrator ${edition.narrator}` : '']
                  .filter(Boolean).join(' · ') || 'No printing details'}
              </div>
            </div>
          </label>
        ))}
      </div>
      <div className="form-actions">
        <button className="btn" type="button" onClick={onClose} disabled={saving}>Back</button>
        <button className="btn btn-primary" type="button" onClick={confirm} disabled={saving || !!already}>
          {saving ? 'Adding…' : already ? 'Already on this shelf' : 'Add book'}
        </button>
      </div>
    </Modal>
  );
}
