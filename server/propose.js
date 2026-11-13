// A catalogue guess for a file already on disk. Embedded tags decide the
// query; the best Open Library hit, and one printing, come back with it.
import { searchBooks } from './metadata.js';
import { listWorkEditions, pickEdition } from './editionlist.js';
import { normaliseName, titleScore } from './queue.js';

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
  search = searchBooks,
  editions = listWorkEditions,
} = {}) {
  const title = String(identity?.title || '').trim();
  if (!title) return null;
  const author = String(identity?.author || '').trim();
  const query = identity.isbn ? `${title} ${author} ${identity.isbn}` : `${title} ${author}`.trim();
  const hits = await search(query).catch(() => []);
  const ranked = hits.map((hit) => {
    const titleOk = titleScore(title, hit.title) > 0 || titleScore(hit.title, title) > 0;
    const authorOk = author ? authorHit(author, hit.authorName) : false;
    const score = (titleOk ? 2 : 0) + (authorOk ? 2 : 0);
    return { ...hit, score, titleOk, authorOk };
  }).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best) return null;
  const list = await editions(best.foreignId).catch(() => []);
  const edition = pickEdition(list, { language: 'en', mediaType });
  const confidence = best.authorOk && best.titleOk ? 0.9 : (best.titleOk ? 0.62 : 0.4);
  return {
    foreignId: best.foreignId,
    title: best.title,
    authorName: best.authorName,
    authorKey: best.authorKey,
    coverUrl: edition?.coverUrl || best.coverUrl || '',
    edition,
    confidence,
    high: confidence >= 0.8,
  };
}
