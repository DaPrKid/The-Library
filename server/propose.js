// A catalogue guess for a file already on disk. Embedded tags decide the
// query; the best Open Library hit, and one printing, come back with it.
import { searchCatalogue } from './catalogue.js';
import { listWorkEditions, pickEdition } from './editionlist.js';
import { normaliseName, titleScore } from './queue.js';
import { matchConfidence } from './matching.js';
import { getSettings } from './db.js';

const authorHit = (wanted, found) => {
  const left = normaliseName(wanted);
  const right = normaliseName(found);
  if (!left || !right) return false;
  return right.includes(left) || left.includes(right);
};

/**
 * Best catalogue row for one identified file. `confidence` is high only when
 * the title and the author both agree. No hit means the file stays unmatched.
 */
export async function proposeMatch(identity, {
  mediaType = 'ebook',
  search = searchCatalogue,
  editions = listWorkEditions,
  mode = getSettings().matchMode,
  filenameFallback = getSettings().matchFilenameFallback !== 'false',
  seriesConflict = false,
} = {}) {
  const title = String(identity?.title || '').trim();
  const author = String(identity?.author || '').trim();
  const fromFilename = identity?.source === 'filename';
  if (!title) return null;
  if (fromFilename && !filenameFallback && identity?.embeddedTried) return null;
  const query = identity.isbn ? `${title} ${author} ${identity.isbn}` : `${title} ${author}`.trim();
  const hits = await search(query).catch(() => []);
  const ranked = hits.map((hit) => {
    const titleOk = titleScore(title, hit.title) > 0 || titleScore(hit.title, title) > 0 || hitScoreLoose(title, hit.title);
    const authorOk = author ? authorHit(author, hit.authorName) : false;
    const score = (titleOk ? 2 : 0) + (authorOk ? 2 : 0);
    return { ...hit, score, titleOk, authorOk };
  }).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best) return null;
  const confidence = matchConfidence(mode, best, { seriesConflict });
  if (!confidence) return null;
  const list = await editions(best.foreignId).catch(() => []);
  const edition = pickEdition(list, { language: 'en', mediaType });
  return {
    foreignId: best.foreignId,
    title: best.title,
    authorName: best.authorName,
    authorKey: best.authorKey,
    coverUrl: edition?.coverUrl || best.coverUrl || '',
    edition,
    confidence,
    high: confidence >= 0.8,
    mode,
  };
}

function hitScoreLoose(left, right) {
  const a = normaliseName(left);
  const b = normaliseName(right);
  return a && b && (a.includes(b) || b.includes(a));
}
