import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { AuthorLookup } from '../lib/api';
import { Loading, Modal, toast } from './ui';
import { AuthorSettingsFields, DEFAULT_AUTHOR_SETTINGS } from './AuthorSettingsFields';
import type { AuthorSettingsValue } from './AuthorSettingsFields';

// The release dialog moved to its own file; the four pages that imported it from
// here keep working through this re-export.
export { ReleaseSearch } from './ReleaseSearch';

/** Add an author (with their bibliography) from Hardcover or Open Library. */
export function AddAuthor({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<AuthorLookup[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const [searchedFor, setSearchedFor] = useState('');
  // Asked up front, because the answer decides what gets searched for as soon as
  // the bibliography is imported.
  const [settings, setSettings] = useState<AuthorSettingsValue>(DEFAULT_AUTHOR_SETTINGS);
  // On: the whole bibliography is watched. Off: only books not out yet are.
  const [wholeLibrary, setWholeLibrary] = useState(true);

  const search = async (term: string) => {
    setLoading(true);
    setError(null);
    try {
      setResults(await api.lookupAuthors(term));
      setSearched(true);
      setSearchedFor(term);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const submit = (event?: React.FormEvent) => {
    event?.preventDefault();
    const term = query.trim();
    if (term) void search(term);
  };

  // Recommended authors appear on their own once typing stops for 5 seconds.
  useEffect(() => {
    const term = query.trim();
    if (term.length < 3 || term === searchedFor) return;
    const timer = setTimeout(() => { void search(term); }, 5000);
    return () => clearTimeout(timer);
    // `search` only sets state, so the query is the whole input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, searchedFor]);

  const add = async (author: AuthorLookup) => {
    setAdding(author.foreignId);
    try {
      const res = await api.addAuthor({
        foreignId: author.foreignId, name: author.name, description: author.description,
        monitored: true,
        ...settings,
        monitorPolicy: wholeLibrary ? 'all' : 'future',
      });
      if (res.warning) toast(res.warning, 'error');
      else if (res.pending) toast(`Added ${author.name} — importing their bibliography in the background`, 'success');
      else toast(`Added ${author.name} with ${res.booksAdded} book${res.booksAdded === 1 ? '' : 's'}`, 'success');
      onAdded();
      onClose();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setAdding(null);
    }
  };

  return (
    <Modal title="Add author" onClose={onClose}>
      <form className="search-row" onSubmit={submit}>
        <input className="input" autoFocus placeholder="Search authors — e.g. Ursula K. Le Guin"
          value={query} onChange={(e) => setQuery(e.target.value)} />
        <button className="btn btn-primary" type="submit" disabled={loading}>{loading ? 'Searching…' : 'Search'}</button>
      </form>
      <p className="muted small">
        Metadata is provided by Hardcover when a token is set, with Open Library as the fallback. Recommendations appear 5 seconds after you stop typing.
      </p>

      <section className="settings-block">
        <h3>Author settings</h3>
        <p className="muted small">How much of this bibliography is wanted, which profile to grab in, and where the books are filed.</p>
        <AuthorSettingsFields value={settings} showMonitor={false} onChange={(patch) => setSettings({ ...settings, ...patch })} />
        <div className="check-row">
          <label className="checkline">
            <input type="checkbox" checked={wholeLibrary} onChange={(e) => setWholeLibrary(e.target.checked)} />
            Monitor this author's entire library
          </label>
        </div>
        <p className="muted small">
          {wholeLibrary
            ? 'Every book in the bibliography is watched, and the automatic search looks for the ones you do not own.'
            : 'Only books that are not released yet are watched. The rest of the bibliography stays unmonitored.'}
        </p>
      </section>

      {error && <div className="alert alert-error">{error}</div>}
      {loading && <Loading label="Looking up authors…" />}

      {!loading && searched && results.length === 0 && <p className="muted">No authors matched that search.</p>}

      <div className="lookup-list">
        {results.map((author) => (
          <div key={author.foreignId} className="lookup-item">
            <div className="lookup-info">
              <div className="lookup-name">{author.name}</div>
              <div className="muted small">
                {author.workCount ? `${author.workCount} works` : 'Author'}
                {author.topWork ? ` · ${author.topWork}` : ''}
              </div>
            </div>
            {author.alreadyAdded ? (
              <span className="chip chip-muted">In library</span>
            ) : (
              <button className="btn btn-sm btn-primary" disabled={adding === author.foreignId} onClick={() => add(author)}>
                {adding === author.foreignId ? 'Adding…' : 'Add'}
              </button>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}
