/** How a series number should be read. A span such as "1-3" is one collected
 * work, not three volumes, and a blank number is unknown rather than zero. */
export function seriesPositionLabel(index) {
  const value = String(index || '').trim();
  if (!value) return 'Order unknown';
  const range = value.match(/^(\d+)\s*[-–—]\s*(\d+)$/);
  if (range) return `Collected ${range[1]}–${range[2]}`;
  return `#${value}`;
}

function sortKey(index) {
  const value = String(index || '').trim();
  if (!value) return { rank: 2, n: Number.MAX_SAFE_INTEGER };
  const range = value.match(/^(\d+)\s*[-–—]\s*(\d+)$/);
  if (range) return { rank: 1, n: Number(range[1]) };
  const n = Number.parseFloat(value);
  if (Number.isFinite(n)) return { rank: 0, n };
  return { rank: 2, n: Number.MAX_SAFE_INTEGER };
}

export function bySeriesPosition(a, b) {
  const left = sortKey(a?.series_index);
  const right = sortKey(b?.series_index);
  if (left.rank !== right.rank) return left.rank - right.rank;
  if (left.n !== right.n) return left.n - right.n;
  return String(a?.release_date || '9999').localeCompare(String(b?.release_date || '9999'));
}

const norm = (title) => String(title || '')
  .toLowerCase()
  .replace(/[:–—-].*$/, ' ')
  .replace(/^(the|a|an)\s+/, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const COMPANION = /library|companion|tales|guidebook|quiz|handbook|colouring|coloring|illustrated edition/i;

function prefer(current, candidate) {
  const score = (book) => (book.hasFile ? 4 : 0) + (book.series_index ? 2 : 0) + (book.cover_url ? 1 : 0);
  return score(candidate) > score(current) ? candidate : current;
}

/** Series the catalogue recorded. Duplicate titles inside one series collapse.
 * The long numbered series comes before companion series. */
/** Collected editions, omnibuses and partial ranges are not volumes to read in order. */
export function isCollectedVolume(book) {
  const index = String(book?.series_index || '').trim();
  if (/\d\s*[-–—]\s*\d/.test(index) || /partial/i.test(index)) return true;
  const title = String(book?.title || '');
  return /collected|omnibus|box\s*set|complete history|complete trilogy|complete series|compilation|\(\s*series\s*\)/i.test(title);
}

/** "[1/2]" and "(2/2)" are part markers, not part of the title. */
export function volumeTitle(title) {
  return String(title || '').replace(/\s*[\[(]\s*\d+\s*\/\s*\d+\s*[\])]\s*$/g, '').replace(/\s+/g, ' ').trim();
}

export function seriesHeading(name, byline, authorName) {
  const fold = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const pen = String(byline || '').trim();
  if (!pen || fold(pen) === fold(authorName || '')) return name;
  return `${name} · ${pen}`;
}

export function groupSeries(books = []) {
  const seriesMap = new Map();
  const ungrouped = [];
  for (const book of (books || []).filter((item) => !isCollectedVolume(item))) {
    const name = String(book?.series || '').trim();
    if (!name) {
      ungrouped.push(book);
      continue;
    }
    const list = seriesMap.get(name) || [];
    const key = norm(book.title);
    const index = list.findIndex((item) => norm(item.title) === key || (book.foreign_id && item.foreign_id === book.foreign_id && !String(book.foreign_id).startsWith('local-')));
    if (index >= 0) list[index] = prefer(list[index], book);
    else list.push(book);
    seriesMap.set(name, list);
  }
  const series = [...seriesMap.entries()]
    .map(([name, list]) => ({
      name,
      byline: list.find((book) => book.series_by)?.series_by || '',
      books: [...list].sort(bySeriesPosition),
      numbered: list.filter((book) => /^\d+(?:\.\d+)?$/.test(String(book.series_index || '').trim())).length,
      companion: COMPANION.test(name),
    }))
    .sort((a, b) => {
      if (a.companion !== b.companion) return a.companion ? 1 : -1;
      if (Boolean(a.byline) !== Boolean(b.byline)) return a.byline ? 1 : -1;
      if (b.numbered !== a.numbered) return b.numbered - a.numbered;
      return a.name.localeCompare(b.name);
    });
  return { series, ungrouped };
}
