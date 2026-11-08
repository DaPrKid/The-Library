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

/** Series the catalogue actually recorded, plus everything it left ungrouped.
 * Titles are never assigned to a series from their wording. */
export function groupSeries(books = []) {
  const seriesMap = new Map();
  const ungrouped = [];
  for (const book of books) {
    const name = String(book?.series || '').trim();
    if (!name) {
      ungrouped.push(book);
      continue;
    }
    const list = seriesMap.get(name);
    if (list) list.push(book);
    else seriesMap.set(name, [book]);
  }
  const series = [...seriesMap.entries()]
    .map(([name, list]) => ({ name, books: [...list].sort(bySeriesPosition) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { series, ungrouped };
}
