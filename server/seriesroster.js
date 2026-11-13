// Series membership, deduped and ordered. Wikidata's "part of the series" (P179)
// is the roster: Open Library often knows only the one volume someone added.
import { normTitle } from './sources.js';

const COMPANION = /library|companion|tales|guidebook|quiz|handbook|colouring|coloring|illustrated edition/i;

export function preferBook(current, candidate) {
  const score = (book) => (book.hasFile || book.file ? 8 : 0)
    + (book.monitored ? 2 : 0)
    + (String(book.series_index || '').trim() ? 4 : 0)
    + (book.cover_url ? 1 : 0)
    + (book.overview ? 1 : 0)
    + (String(book.foreign_id || '').startsWith('local-') ? 0 : 1);
  return score(candidate) > score(current) ? candidate : current;
}

/** One row per work id, and one row per normalized title. */
export function dedupeBooks(books = []) {
  const kept = [];
  const byId = new Map();
  const byTitle = new Map();
  for (const book of books) {
    const foreign = String(book.foreign_id || '');
    const idKey = foreign && !foreign.startsWith('local-') && !foreign.startsWith('wd-') ? foreign : '';
    const titleKey = `${normTitle(book.series)}|${normTitle(book.title)}`;
    const previous = (idKey && byId.get(idKey)) || byTitle.get(titleKey);
    if (previous) {
      const winner = preferBook(previous, book);
      const loser = winner === previous ? book : previous;
      if (idKey) byId.set(idKey, winner);
      byTitle.set(titleKey, winner);
      const index = kept.indexOf(loser);
      if (index >= 0) kept.splice(index, 1, winner);
      continue;
    }
    if (idKey) byId.set(idKey, book);
    if (titleKey) byTitle.set(titleKey, book);
    kept.push(book);
  }
  return kept;
}

export function isCompanionSeries(name = '') {
  return COMPANION.test(String(name));
}

/** Main series (the long numbered run) first, companion series after. */
export function orderSeriesGroups(groups = []) {
  const decorated = groups.map((group) => {
    const numbered = group.books.filter((book) => /^\d+(?:\.\d+)?$/.test(String(book.series_index || '').trim())).length;
    return { ...group, numbered, companion: isCompanionSeries(group.name) };
  });
  return decorated.sort((a, b) => {
    if (a.companion !== b.companion) return a.companion ? 1 : -1;
    const pen = (group) => Boolean(group.byline) || group.books.some((book) => String(book.series_by || '').trim());
    if (pen(a) !== pen(b)) return pen(a) ? 1 : -1;
    if (b.numbered !== a.numbered) return b.numbered - a.numbered;
    return a.name.localeCompare(b.name);
  });
}

/** The pen name on a search hit for this volume, when it is one of the author's pseudonyms. */
export function penNameByline(hits, penNames, title) {
  const wanted = normTitle(title);
  const pens = new Set((penNames || []).map((name) => normTitle(name)).filter(Boolean));
  if (!wanted || !pens.size) return '';
  const hit = (hits || []).find((item) => normTitle(item?.title) === wanted && pens.has(normTitle(item?.authorName || '')));
  return hit?.authorName || '';
}

/** "Cormoran Strike" written as Robert Galbraith, shown under Rowling. */
export function seriesHeading(name, byline, authorName) {
  const pen = String(byline || '').trim();
  if (!pen || normTitle(pen) === normTitle(authorName || '')) return name;
  return `${name} · ${pen}`;
}
