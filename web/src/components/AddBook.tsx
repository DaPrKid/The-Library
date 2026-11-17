import { useEffect, useRef, useState } from 'react';
import { api, yearOf } from '../lib/api';
import type { BookLookup, EditionChoice, QualityProfile } from '../lib/api';
import { Cover, Loading, Modal, toast } from './ui';

const SEARCH_DELAY_MS = 2000;
const AUDIO = /audio|audiobook|mp3|m4b|spoken|cd\b|cassette/i;

function editionScore(edition: EditionChoice, language: string, mediaType: string) {
  const lang = (edition.language || '').toLowerCase();
  const want = language === 'all' ? '' : language;
  const languageRank = !lang ? 1 : (want && lang === want ? 2 : want ? 0 : 1);
  const isAudio = AUDIO.test(`${edition.format || ''} ${edition.title || ''}`);
  const formatRank = mediaType === 'audiobook' ? (isAudio ? 2 : 0) : (isAudio ? 0 : 1);
  const coverRank = edition.coverSource === 'edition' || edition.coverSource === 'isbn' ? 2
    : edition.coverSource === 'work' ? 1
    : (edition.coverUrl ? 1 : 0);
  const complete = (edition.isbn ? 2 : 0) + (edition.publisher ? 1 : 0) + (edition.pages ? 1 : 0);
  return languageRank * 1000 + formatRank * 100 + coverRank * 10 + complete;
}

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

export function AddChosenBook({ book, onClose, onAdded }: {
  book: BookLookup; onClose: () => void; onAdded: () => void;
}) {
  const [profiles, setProfiles] = useState<QualityProfile[]>([]);
  useEffect(() => { api.qualityProfiles().then(setProfiles).catch(() => setProfiles([])); }, []);
  return <ConfirmAdd book={book} profiles={profiles} onClose={onClose} onAdded={onAdded} />;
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
  const [language, setLanguage] = useState('en');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancel = false;
    api.workEditions(book.foreignId).then((rows) => {
      if (!cancel) setEditions(rows);
    }).catch(() => { if (!cancel) setEditions([]); })
      .finally(() => { if (!cancel) setLoading(false); });
    return () => { cancel = true; };
  }, [book.foreignId]);

  const visible = editions.filter((edition) => language === 'all' || !edition.language || edition.language === language);
  const ranked = [...visible].sort((a, b) => editionScore(b, language, mediaType) - editionScore(a, language, mediaType));
  useEffect(() => {
    const preferred = language === 'all'
      ? ranked[0]
      : ranked.find((edition) => !edition.language || edition.language === language);
    setEditionKey(preferred?.sourceKey || '');
    // ranked is derived from editions, language and mediaType.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language, mediaType, editions]);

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
        overview: book.overview,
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
      <div className="search-row">
        <h3>Editions</h3>
        <label className="field"><span>Language</span>
          <select className="input" value={language} onChange={(e) => setLanguage(e.target.value)}>
            <option value="en">English</option>
            <option value="all">All</option>
          </select>
        </label>
      </div>
      <p className="muted small">English printings for this format are listed first. The selected one supplies the cover and the details.</p>
      {loading && <Loading label="Loading editions…" />}
      {!loading && ranked.length === 0 && <p className="muted small">No printings in this language. Choose All to see the rest.</p>}
      <div className="lookup-list">
        {ranked.map((edition) => (
          <label key={edition.sourceKey} className="edition-choice">
            <input type="radio" name="edition" checked={editionKey === edition.sourceKey} onChange={() => setEditionKey(edition.sourceKey)} />
            <Cover url={edition.coverUrl} title={edition.title || book.title} size="sm" />
            <div className="lookup-info">
              <div className="lookup-name">{edition.title || book.title}</div>
              <div className="muted small">
                {[edition.format, edition.publisher, edition.year, edition.pages ? `${edition.pages} pages` : '', edition.language, edition.isbn, edition.narrator ? `narrator ${edition.narrator}` : '', edition.coverSource === 'work' ? 'work cover' : '']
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
