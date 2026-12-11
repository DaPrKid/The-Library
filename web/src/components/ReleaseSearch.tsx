import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, formatBytes } from '../lib/api';
import type { Release } from '../lib/api';
import { Empty, Loading, Modal, toast } from './ui';

type SearchResponse = Awaited<ReturnType<typeof api.releases>>;

// The columns a person sorts by. "match" is the default: the edition that is
// most probably this book first.
type SortKey = 'match' | 'title' | 'indexer' | 'size' | 'peers' | 'quality';
interface SortValue {
  key: SortKey;
  dir: 1 | -1;
}

// Words that say nothing about which book a release holds.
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

/** `altHUB (Prowlarr)` — the app's own name, and where it came from. */
function indexerLabel(release: Release): string {
  return `${release.indexerName}${release.indexerType === 'prowlarr' ? ' (Prowlarr)' : ''}`;
}

/**
 * How many people want this release: grabs when the indexer counts them, else
 * seeders and leechers, else a dash.
 */
function demandOf(release: Release): string {
  const grabs = Number(release.grabs) || 0;
  if (grabs) return `${grabs} grab${grabs === 1 ? '' : 's'}`;
  const seeders = Number(release.seeders) || 0;
  if (!seeders) return '—';
  return `${seeders} / ${Number(release.leechers) || 0}`;
}

/** Torrent or usenet, as the indexer says; empty when it does not say. */
function protocolOf(release: Release): string {
  const value = String(release.protocol || '').toLowerCase();
  return value === 'torrent' || value === 'usenet' ? value : '';
}

function languageLabel(value: string): string {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** One row of the table: an edition, and every source that carries it. */
interface ReleaseGroup {
  key: string;
  title: string;
  releases: Release[];
  best: Release;
  sources: string[];
  languages: string[];
  format: string;
  quality: string;
  size: number;
  seeders: number;
  leechers: number;
  grabs: number;
  protocols: string[];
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
      const label = indexerLabel(release);
      if (!existing.sources.includes(label)) existing.sources.push(label);
      if (!existing.size && release.size) existing.size = release.size;
      existing.size = Math.max(existing.size, Number(release.size) || 0);
      existing.seeders = Math.max(existing.seeders, Number(release.seeders) || 0);
      existing.leechers = Math.max(existing.leechers, Number(release.leechers) || 0);
      existing.grabs = Math.max(existing.grabs, Number(release.grabs) || 0);
      const protocol = protocolOf(release);
      if (protocol && !existing.protocols.includes(protocol)) existing.protocols.push(protocol);
      const language = languageLabel(release.language || '');
      if (language && !existing.languages.includes(language)) existing.languages.push(language);
      if (!existing.quality && release.quality) existing.quality = release.quality;
      continue;
    }
    map.set(key, {
      key,
      // A title from three indexers is the same title; the first one is enough.
      title: cleanTitle(release.title),
      releases: [release],
      best: release,
      sources: [indexerLabel(release)],
      languages: languageLabel(release.language || '') ? [languageLabel(release.language || '')] : [],
      format: (release.format || '').toLowerCase(),
      quality: release.quality || '',
      size: Number(release.size) || 0,
      seeders: Number(release.seeders) || 0,
      leechers: Number(release.leechers) || 0,
      grabs: Number(release.grabs) || 0,
      protocols: protocolOf(release) ? [protocolOf(release)] : [],
      match: false,
    });
  }

  for (const group of map.values()) {
    const hay = ` ${groupKey(group.title)} `;
    const hits = titleWords.filter((word) => hay.includes(` ${word} `)).length;
    const titleSeen = titleWords.length > 0 ? hits === titleWords.length : hits > 0;
    const authorSeen = !surname || hay.includes(surname)
      || group.releases.some((release) => groupKey(release.title).includes(surname));
    group.match = titleSeen && authorSeen;
  }
  return [...map.values()];
}

/** Manual release search for a single book: a table, with a grab per edition. */
export function ReleaseSearch({ bookId, bookTitle, onClose }: { bookId: number; bookTitle: string; onClose: () => void }) {
  const [state, setState] = useState<SearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [grabbing, setGrabbing] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [format, setFormat] = useState('all');
  const [source, setSource] = useState('all');
  const [language, setLanguage] = useState('all');
  // Usenet or torrent, so a download client that speaks one can be picked.
  const [protocol, setProtocol] = useState('all');
  const [sort, setSort] = useState<SortValue>({ key: 'match', dir: -1 });
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});

  const search = useCallback(async (term?: string) => {
    setLoading(true);
    setError(null);
    // A new search is a new result set: old filters would hide what it found.
    setFormat('all');
    setSource('all');
    setLanguage('all');
    setProtocol('all');
    setSort({ key: 'match', dir: -1 });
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
  // The server knows the book it searched for; the page title is the fallback.
  const titleWords = useMemo(() => words(state?.book.title || bookTitle || ''), [bookTitle, state]);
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

  const languages = useMemo(() => {
    const names = new Set<string>();
    for (const group of allGroups) for (const name of group.languages) names.add(name);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [allGroups]);

  /** The select is a shortcut for the same order the columns set. */
  const quickSort = sort.key === 'size'
    ? (sort.dir === -1 ? 'largest' : 'smallest')
    : sort.key === 'peers' || sort.key === 'title' || sort.key === 'indexer' || sort.key === 'quality'
      ? sort.key
      : 'match';

  const setQuickSort = (value: string) => {
    if (value === 'largest') setSort({ key: 'size', dir: -1 });
    else if (value === 'smallest') setSort({ key: 'size', dir: 1 });
    else if (value === 'peers') setSort({ key: 'peers', dir: -1 });
    else if (value === 'title') setSort({ key: 'title', dir: 1 });
    else if (value === 'indexer') setSort({ key: 'indexer', dir: 1 });
    else if (value === 'quality') setSort({ key: 'quality', dir: 1 });
    else setSort({ key: 'match', dir: -1 });
  };

  const toggleSort = (key: SortKey) => {
    setSort((prev) => {
      if (prev.key === key) return { key, dir: prev.dir === 1 ? -1 : 1 };
      // Numbers read best largest first; names read best A to Z.
      return { key, dir: key === 'size' || key === 'peers' ? -1 : 1 };
    });
  };

  const sortValue = (group: ReleaseGroup): string | number => {
    switch (sort.key) {
      case 'title': return group.title.toLowerCase();
      case 'indexer': return (group.sources[0] || '').toLowerCase();
      case 'size': return group.size;
      case 'peers': return Math.max(group.grabs, group.seeders);
      case 'quality': return (group.quality || group.format || '').toLowerCase();
      default: return Number(group.match);
    }
  };

  const ordered = useMemo(() => {
    const filtered = allGroups.filter((group) => {
      if (format !== 'all' && (group.format || 'other') !== format) return false;
      if (source !== 'all' && !group.sources.includes(source)) return false;
      if (language !== 'all' && !group.languages.includes(language)) return false;
      if (protocol !== 'all' && !group.protocols.includes(protocol)) return false;
      return true;
    });
    return [...filtered].sort((a, b) => {
      const av = sortValue(a);
      const bv = sortValue(b);
      if (av !== bv) {
        const compared = typeof av === 'number' && typeof bv === 'number'
          ? av - bv
          : String(av).localeCompare(String(bv));
        return compared * sort.dir;
      }
      // Equal on the chosen column: the closer match, then the larger file.
      return Number(b.match) - Number(a.match) || b.size - a.size;
    });
  }, [allGroups, format, source, language, protocol, sort]);

  const best = ordered.filter((group) => group.match);
  const other = ordered.filter((group) => !group.match);
  const activeFilters = [format !== 'all', source !== 'all', language !== 'all', protocol !== 'all'].filter(Boolean).length;

  const sortHeader = (key: SortKey, label: string, extra = '') => (
    <th className={extra} aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className={sort.key === key ? 'release-sort is-active' : 'release-sort'}
        onClick={() => toggleSort(key)} title={`Sort by ${label.toLowerCase()}`}>
        {label}
        <span className="release-sort-arrow" aria-hidden="true">{sort.key === key ? (sort.dir === 1 ? '▲' : '▼') : ''}</span>
      </button>
    </th>
  );

  const openToggle = (group: ReleaseGroup) => {
    const open = !!openGroups[group.key];
    return (
      <button
        type="button"
        className="release-toggle"
        aria-expanded={open}
        aria-label={`${group.releases.length} releases`}
        onClick={() => setOpenGroups((prev) => ({ ...prev, [group.key]: !open }))}
      >
        <span className="release-caret" aria-hidden="true">{open ? '▾' : '▸'}</span>
        {group.releases.length} releases
      </button>
    );
  };

  const indexerCell = (group: ReleaseGroup) => {
    if (group.sources.length <= 2) return group.sources.join(', ');
    return `${group.sources.slice(0, 2).join(', ')} +${group.sources.length - 2}`;
  };

  const row = (group: ReleaseGroup) => {
    const open = !!openGroups[group.key];
    const busy = grabbing !== null && group.releases.some((release) => release.guid === grabbing);
    return (
      <tbody key={group.key} className="release-group">
        <tr className="release-row">
          <td className="release-col-release">
            <div className="release-main">
              {group.releases.length > 1 && openToggle(group)}
              <span className="release-title" title={group.releases[0].title}>{group.title}</span>
            </div>
          </td>
          <td className="release-col-indexer" title={group.sources.join(', ')}>{indexerCell(group)}</td>
          <td className="release-col-size">{group.size ? formatBytes(group.size) : '—'}</td>
          <td className="release-col-peers">{demandOf(group.best)}</td>
          <td className="release-col-lang">{group.languages.length ? group.languages.join(', ') : '—'}</td>
          <td className="release-col-quality">
            <div className="release-quality">
              <span className="chip chip-accent">{(group.quality || group.format || 'other').toUpperCase()}</span>
              {/* Retail or scan says nothing about the file type, so keep both. */}
              {group.quality && group.format && (
                <span className="muted small release-format">{group.format.toUpperCase()}</span>
              )}
            </div>
          </td>
          <td className="release-col-grab">
            <button
              className="btn btn-sm btn-primary"
              disabled={busy}
              aria-label={`Grab ${group.title} from ${group.best.indexerName}`}
              onClick={() => grab(group.best)}
            >
              {busy ? 'Sending…' : 'Grab'}
            </button>
          </td>
        </tr>
        {open && group.releases.length > 1 && (
          <tr className="release-subrow">
            <td colSpan={7}>
              <ul className="release-sources-list">
                {group.releases.map((release) => (
                  <li key={`${release.indexerId}-${release.guid}`}>
                    <span className="release-source-name" title={release.title}>{cleanTitle(release.title)}</span>
                    <span className="release-source-indexer">{indexerLabel(release)}</span>
                    <span className="muted small">{release.size ? formatBytes(release.size) : '—'}</span>
                    <span className="muted small">{demandOf(release)}</span>
                    <button
                      className="btn btn-sm"
                      disabled={grabbing === release.guid}
                      aria-label={`Grab ${cleanTitle(release.title)} from ${release.indexerName}`}
                      onClick={() => grab(release)}
                    >
                      {grabbing === release.guid ? 'Sending…' : 'Grab'}
                    </button>
                  </li>
                ))}
              </ul>
            </td>
          </tr>
        )}
      </tbody>
    );
  };

  const table = (groups: ReleaseGroup[]) => (
    <table className="release-table">
      <thead>
        <tr>
          {sortHeader('title', 'Release', 'release-col-release')}
          {sortHeader('indexer', 'Indexer', 'release-col-indexer')}
          {sortHeader('size', 'Size', 'release-col-size')}
          {sortHeader('peers', 'Grabs / peers', 'release-col-peers')}
          <th className="release-col-lang">Languages</th>
          {sortHeader('quality', 'Quality', 'release-col-quality')}
          <th className="release-col-grab"><span className="release-sr">Grab</span></th>
        </tr>
      </thead>
      {groups.map(row)}
    </table>
  );

  return (
    <Modal title={`Search releases — ${bookTitle}`} onClose={onClose} wide tall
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
            <div className="release-toolbar">
              <button
                type="button"
                className={filtersOpen ? 'btn btn-sm release-filter is-open' : 'btn btn-sm release-filter'}
                aria-expanded={filtersOpen}
                onClick={() => setFiltersOpen((open) => !open)}
              >
                <span aria-hidden="true">▾</span> Filter
                {activeFilters > 0 && <span className="release-filter-count">{activeFilters}</span>}
              </button>
              <select className="input release-select" aria-label="Sort releases" value={quickSort}
                onChange={(e) => setQuickSort(e.target.value)}>
                <option value="match">Best match</option>
                <option value="largest">Largest first</option>
                <option value="smallest">Smallest first</option>
                <option value="peers">Most peers</option>
                <option value="title">Title A–Z</option>
                <option value="indexer">Indexer A–Z</option>
                <option value="quality">Quality</option>
              </select>
            </div>
          )}

          {!loading && allGroups.length > 0 && filtersOpen && (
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
                <select className="input release-select" aria-label="Filter by protocol" value={protocol}
                  onChange={(e) => setProtocol(e.target.value)}>
                  <option value="all">Torrent and usenet</option>
                  <option value="torrent">Torrent only</option>
                  <option value="usenet">Usenet only</option>
                </select>
                <select className="input release-select" aria-label="Filter by source" value={source}
                  onChange={(e) => setSource(e.target.value)}>
                  <option value="all">All sources</option>
                  {sources.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
                <select className="input release-select" aria-label="Filter by language" value={language}
                  onChange={(e) => setLanguage(e.target.value)}>
                  <option value="all">All languages</option>
                  {languages.map((name) => <option key={name} value={name}>{name}</option>)}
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
                  {(state.rejections || []).map((row2, index) => (
                    <li key={`${row2.indexer}-${index}`} className="small">
                      <span className="muted">{row2.indexer}</span> · {row2.title} — <strong>{row2.reason}</strong>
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
                    {table(best)}
                  </section>
                )}
                {other.length > 0 && (
                  <details className="release-other" open={best.length === 0}>
                    <summary className="release-heading">
                      Other results <span className="muted small">{other.length}</span>
                    </summary>
                    {table(other)}
                  </details>
                )}
                {ordered.length === 0 && (
                  <p className="muted">No release matches that filter. Press Filter and pick “All formats”, “Torrent and usenet”, “All sources” and “All languages”.</p>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
