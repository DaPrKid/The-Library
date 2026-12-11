import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, formatBytes } from '../lib/api';
import type { Release } from '../lib/api';
import { Empty, Loading, Modal, toast } from './ui';

type SearchResponse = Awaited<ReturnType<typeof api.releases>>;
type SortKey = 'match' | 'largest' | 'smallest';

// Words that say nothing about which book a release holds. A search for "The
// Return of the King" found 194 rows because every word counted equally.
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'of', 'and', 'or', 'in', 'to', 'for', 'on', 'with', 'at', 'by',
  'from', 'as', 'is', 'its', 'volume', 'vol', 'book', 'novel', 'edition', 'retail',
]);

/** Meaningful words of a title, used to judge how well a release matches. */
function words(value: string): string[] {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word));
}

/** The release title without a file suffix, so the row reads as a book. */
function cleanTitle(title: string): string {
  return String(title || '')
    .replace(/\.(epub|mobi|azw3?|pdf|fb2|djvu|lit|rtf|cbz|cbr|m4b|mp3)\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * The identity of a release: its title with brackets, parentheses, punctuation
 * and case removed. The same edition from four indexers, listed once each,
 * lands on one key.
 */
function groupKey(title: string): string {
  return cleanTitle(title)
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function surnameOf(author: string): string {
  const parts = words(author);
  return parts.length ? parts[parts.length - 1] : '';
}

/** One row of the list: an edition, and every source that carries it. */
interface ReleaseGroup {
  key: string;
  title: string;
  releases: Release[];
  best: Release;
  sources: string[];
  format: string;
  size: number;
  match: boolean;
}

function groupReleases(releases: Release[], titleWords: string[], surname: string): ReleaseGroup[] {
  const map = new Map<string, ReleaseGroup>();
  for (const release of releases) {
    // Format is part of the identity: an EPUB and a PDF of one printing are two
    // files, and the format filter must be able to tell them apart.
    const key = `${groupKey(release.title)}|${(release.format || '').toLowerCase()}` || `guid:${release.guid}`;
    const existing = map.get(key);
    if (existing) {
      existing.releases.push(release);
      if (!existing.sources.includes(release.indexerName)) existing.sources.push(release.indexerName);
      if (!existing.size && release.size) existing.size = release.size;
      continue;
    }
    map.set(key, {
      key,
      title: cleanTitle(release.title),
      releases: [release],
      best: release,
      sources: [release.indexerName],
      format: (release.format || '').toLowerCase(),
      size: release.size || 0,
      match: false,
    });
  }

  const groups = [...map.values()];
  const haystack = (group: ReleaseGroup) => ` ${groupKey(group.title)} `;
  for (const group of groups) {
    const hay = haystack(group);
    const hits = titleWords.filter((word) => hay.includes(` ${word} `)).length;
    // The dialog says "Best matches" only when the whole title is there, and the
    // author's surname too — the author is unknown, so only the title counts.
    const titleSeen = titleWords.length > 0 ? hits === titleWords.length : hits > 0;
    const authorSeen = !surname || hay.includes(surname) || group.releases.some((r) => groupKey(r.title).includes(surname));
    group.match = titleSeen && authorSeen;
  }
  return groups;
}

/** Manual release search for a single book, with a grab action per release. */
export function ReleaseSearch({ bookId, bookTitle, onClose }: { bookId: number; bookTitle: string; onClose: () => void }) {
  const [state, setState] = useState<SearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [grabbing, setGrabbing] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [format, setFormat] = useState('all');
  const [source, setSource] = useState('all');
  const [sort, setSort] = useState<SortKey>('match');
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});

  const search = useCallback(async (term?: string) => {
    setLoading(true);
    setError(null);
    // A new search is a new result set: old filters would hide what it found.
    setFormat('all');
    setSource('all');
    setSort('match');
    setOpenGroups({});
    try {
      const res = await api.releases(bookId, term);
      setState(res);
      setQuery(res.query);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [bookId]);

  useEffect(() => { search(); }, [search]);

  const grab = async (release: Release) => {
    setGrabbing(release.guid);
    try {
      await api.grab({ bookId, release });
      toast(`Sent "${release.title}" to the download client`, 'success');
      onClose();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setGrabbing(null);
    }
  };

  const author = state?.book.author || '';
  const titleWords = useMemo(() => words(bookTitle || state?.book.title || ''), [bookTitle, state]);
  const surname = useMemo(() => surnameOf(author), [author]);

  const allGroups = useMemo(
    () => (state ? groupReleases(state.releases, titleWords, surname) : []),
    [state, titleWords, surname],
  );

  const formats = useMemo(() => {
    const counts = new Map<string, number>();
    for (const group of allGroups) {
      const key = group.format || 'other';
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [allGroups]);

  const sources = useMemo(() => {
    const names = new Set<string>();
    for (const group of allGroups) for (const name of group.sources) names.add(name);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [allGroups]);

  const visible = useMemo(() => {
    const filtered = allGroups.filter((group) => {
      if (format !== 'all' && (group.format || 'other') !== format) return false;
      if (source !== 'all' && !group.sources.includes(source)) return false;
      return true;
    });
    const sorted = [...filtered];
    if (sort === 'largest') sorted.sort((a, b) => b.size - a.size);
    else if (sort === 'smallest') sorted.sort((a, b) => a.size - b.size);
    else sorted.sort((a, b) => Number(b.match) - Number(a.match) || b.size - a.size);
    return sorted;
  }, [allGroups, format, source, sort]);

  const best = visible.filter((group) => group.match);
  const other = visible.filter((group) => !group.match);

  const entry = (group: ReleaseGroup) => {
    const open = !!openGroups[group.key];
    const busy = grabbing !== null && group.releases.some((release) => release.guid === grabbing);
    return (
      <article key={group.key} className="release-entry">
        <div className="release-entry-main">
          <div className="release-title" title={group.releases[0].title}>{group.title}</div>
          <div className="release-meta">
            {group.format && <span className="chip chip-accent">{group.format.toUpperCase()}</span>}
            <span className="muted small">{group.size ? formatBytes(group.size) : 'Size unknown'}</span>
            <span className="muted small">{group.sources.length} source{group.sources.length === 1 ? '' : 's'}</span>
            <span className="release-sources muted small">{group.sources.join(', ')}</span>
          </div>
        </div>
        <div className="release-actions">
          {group.releases.length > 1 && (
            <button
              type="button"
              className="btn btn-sm btn-ghost release-toggle"
              aria-expanded={open}
              onClick={() => setOpenGroups((prev) => ({ ...prev, [group.key]: !open }))}
            >
              {group.releases.length} release{group.releases.length === 1 ? '' : 's'}
            </button>
          )}
          <button
            className="btn btn-sm btn-primary"
            disabled={busy}
            aria-label={`Grab ${group.title} from ${group.best.indexerName}`}
            onClick={() => grab(group.best)}
          >
            {busy ? 'Sending…' : 'Grab'}
          </button>
        </div>
        {open && group.releases.length > 1 && (
          <ul className="release-sources-list">
            {group.releases.map((release) => (
              <li key={`${release.indexerId}-${release.guid}`}>
                <span className="release-source-name">{release.indexerName}</span>
                <span className="muted small">{release.size ? formatBytes(release.size) : 'Size unknown'}</span>
                <button
                  className="btn btn-sm"
                  disabled={grabbing === release.guid}
                  aria-label={`Grab ${group.title} from ${release.indexerName}`}
                  onClick={() => grab(release)}
                >
                  {grabbing === release.guid ? 'Sending…' : 'Grab'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </article>
    );
  };

  return (
    <Modal title={`Search releases — ${bookTitle}`} onClose={onClose} wide
      footer={<span className="muted">Releases come from the enabled indexers. Grabbing one sends it to your download client.</span>}>
      <div className="release-search">
        <div className="release-controls">
          <form className="search-row" onSubmit={(e) => { e.preventDefault(); search(query); }}>
            <input className="input" value={query} placeholder="Search terms" aria-label="Search terms"
              onChange={(e) => setQuery(e.target.value)} />
            <button className="btn" type="submit" disabled={loading}>{loading ? 'Searching…' : 'Search'}</button>
          </form>

          <div className="release-headline">
            <strong className="release-book-title">{state?.book.title || bookTitle}</strong>
            {author && <span className="muted small"> · {author}</span>}
            {state && (
              <span className="muted small">
                {' '}· {state.releases.length} release{state.releases.length === 1 ? '' : 's'}
                {' · '}{allGroups.length} edition{allGroups.length === 1 ? '' : 's'}
              </span>
            )}
          </div>

          {!loading && allGroups.length > 0 && (
            <div className="release-filters">
              <div className="release-chips">
                <button
                  type="button"
                  className={format === 'all' ? 'chip chip-accent release-chip' : 'chip release-chip'}
                  aria-pressed={format === 'all'}
                  onClick={() => setFormat('all')}
                >
                  All formats
                </button>
                {formats.map(([name, count]) => (
                  <button
                    key={name}
                    type="button"
                    className={format === name ? 'chip chip-accent release-chip' : 'chip release-chip'}
                    aria-pressed={format === name}
                    onClick={() => setFormat(name)}
                  >
                    {name.toUpperCase()} ({count})
                  </button>
                ))}
              </div>
              <div className="release-selects">
                <select className="input release-select" aria-label="Filter by source" value={source}
                  onChange={(e) => setSource(e.target.value)}>
                  <option value="all">All sources</option>
                  {sources.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
                <select className="input release-select" aria-label="Sort releases" value={sort}
                  onChange={(e) => setSort(e.target.value as SortKey)}>
                  <option value="match">Best match</option>
                  <option value="largest">Largest first</option>
                  <option value="smallest">Smallest first</option>
                </select>
              </div>
            </div>
          )}
        </div>

        {error && <div className="alert alert-error">{error}</div>}
        {loading && <Loading label="Searching indexers…" />}

        {!loading && state && (
          <>
            {state.errors.length > 0 && (
              <div className="alert alert-warn">
                {state.errors.map((e) => <div key={e.indexer}><strong>{e.indexer}:</strong> {e.error}</div>)}
              </div>
            )}
            {state.rejected > 0 && (
              <details className="release-rejections">
                <summary className="muted small">
                  {state.rejected} release{state.rejected === 1 ? '' : 's'} skipped — see why
                </summary>
                <ul className="release-rejections-list">
                  {(state.rejections || []).map((row, index) => (
                    <li key={`${row.indexer}-${index}`} className="small">
                      <span className="muted">{row.indexer}</span> · {row.title} — <strong>{row.reason}</strong>
                    </li>
                  ))}
                  {(state.rejections || []).length === 0 && (
                    <li className="muted small">No reasons were recorded for these.</li>
                  )}
                </ul>
              </details>
            )}

            {state.releases.length === 0 ? (
              <Empty title="No releases found"
                hint="Try different search terms, or check that an indexer is enabled in Settings → Indexers." />
            ) : (
              <div className="release-list">
                {best.length > 0 && (
                  <section className="release-section">
                    <h3 className="release-heading">Best matches <span className="muted small">{best.length}</span></h3>
                    {best.map(entry)}
                  </section>
                )}
                {other.length > 0 && (
                  <details className="release-other" open={best.length === 0}>
                    <summary className="release-heading">
                      Other results <span className="muted small">{other.length}</span>
                    </summary>
                    {other.map(entry)}
                  </details>
                )}
                {visible.length === 0 && (
                  <p className="muted">No release matches that filter. Pick “All formats” and “All sources”.</p>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
