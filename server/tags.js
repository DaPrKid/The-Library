// Tags label an author, a book, an indexer, a client, a notification or a
// release profile. An indexer that carries tags is only searched for books
// that share one of them. An indexer with no tags stays available to every book.
import { all, get, run } from './db.js';

const ENTITIES = new Set(['author', 'book', 'indexer', 'client', 'notification', 'release_profile']);

const fail = (status, message) => Object.assign(new Error(message), { status });

export function listTags() {
  return all('SELECT * FROM tags ORDER BY name COLLATE NOCASE');
}

export function createTag(name) {
  const clean = String(name || '').trim();
  if (!clean) throw fail(400, 'A tag needs a name');
  if (get('SELECT id FROM tags WHERE lower(name) = lower(?)', clean)) throw fail(409, 'That tag already exists');
  const info = run('INSERT INTO tags(name) VALUES(?)', clean);
  return get('SELECT * FROM tags WHERE id = ?', Number(info.lastInsertRowid));
}

export function deleteTag(id) {
  const tag = get('SELECT * FROM tags WHERE id = ?', Number(id));
  if (!tag) throw fail(404, 'Tag not found');
  run('DELETE FROM tag_links WHERE tag_id = ?', tag.id);
  run('DELETE FROM tags WHERE id = ?', tag.id);
  return { ok: true };
}

export function tagsFor(entity, entityId) {
  if (!ENTITIES.has(entity)) return [];
  return all(`SELECT t.* FROM tags t
    JOIN tag_links l ON l.tag_id = t.id
    WHERE l.entity = ? AND l.entity_id = ?
    ORDER BY t.name COLLATE NOCASE`, entity, Number(entityId));
}

export function setTags(entity, entityId, tagIds = []) {
  if (!ENTITIES.has(entity)) throw fail(400, 'Unknown thing to tag');
  const id = Number(entityId);
  run('DELETE FROM tag_links WHERE entity = ? AND entity_id = ?', entity, id);
  for (const raw of tagIds) {
    const tag = get('SELECT id FROM tags WHERE id = ?', Number(raw));
    if (tag) run('INSERT OR IGNORE INTO tag_links(tag_id, entity, entity_id) VALUES(?,?,?)', tag.id, entity, id);
  }
  return tagsFor(entity, id);
}

/**
 * Indexers with no tags apply to every book. An indexer with tags applies only
 * when the book carries one of those tags.
 */
export function indexersForTags(indexers, bookTagIds = []) {
  const wanted = new Set((bookTagIds || []).map((id) => Number(id)));
  return indexers.filter((indexer) => {
    const tags = indexer.tagIds || [];
    if (!tags.length) return true;
    return tags.some((id) => wanted.has(Number(id)));
  });
}

export function tagIdsForBook(book) {
  if (!book?.id) return [];
  const own = tagsFor('book', book.id).map((tag) => tag.id);
  const author = book.author_id ? tagsFor('author', book.author_id).map((tag) => tag.id) : [];
  return [...new Set([...own, ...author])];
}
