import { useState } from 'react';
import { api } from '../lib/api';
import type { AuthorLookup } from '../lib/api';
import { Loading, Modal, toast } from './ui';
import { AuthorSettingsFields, DEFAULT_AUTHOR_SETTINGS } from './AuthorSettingsFields';
import type { AuthorSettingsValue } from './AuthorSettingsFields';

// The release dialog moved to its own file; the four pages that imported it from
// here keep working through this re-export.
export { ReleaseSearch } from './ReleaseSearch';

/** Add an author (with their bibliography) from Open Library. */
export function AddAuthor({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<AuthorLookup[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  // Asked up front, because the answer decides what gets searched for as soon as
  // the bibliography is imported.
  const [settings, setSettings] = useState<AuthorSettingsValue>(DEFAULT_AUTHOR_SETTINGS);

  const search = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!query.trim()) return;
    setLoading(true);
    setError(null);
    try {
      setResults(await api.lookupAuthors(query.trim()));
      setSearched(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const add = async (author: AuthorLookup) => {
    setAdding(author.foreignId);
    try {
      const res = await api.addAuthor({
        foreignId: author.foreignId, name: author.name, description: author.description,
        // "Nothing" is the same decision as an unmonitored author.
        monitored: settings.monitorPolicy !== 'none',
        ...settings,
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
      <form className="search-row" onSubmit={search}>
        <input className="input" autoFocus placeholder="Search authors — e.g. Ursula K. Le Guin"
          value={query} onChange={(e) => setQuery(e.target.value)} />
        <button className="btn btn-primary" type="submit" disabled={loading}>{loading ? 'Searching…' : 'Search'}</button>
      </form>
      <p className="muted small">Metadata is provided by Open Library. Adding an author also imports their bibliography.</p>

      <section className="settings-block">
        <h3>Author settings</h3>
        <p className="muted small">How much of this bibliography is wanted, which profile to grab in, and where the books are filed.</p>
        <AuthorSettingsFields value={settings} onChange={(patch) => setSettings({ ...settings, ...patch })} />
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
                {author.workCount ? `${author.workCount} works` : 'Open Library author'}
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
