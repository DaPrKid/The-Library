import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-editions-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { applyEdition, preferredLanguage } = await import('../server/editions.js');
const { get, run, now } = await import('../server/db.js');

const authorId = Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
  '/authors/OL1A', 'Terry Pratchett', 'Pratchett, Terry', '', '', 1, '', now()
).lastInsertRowid);

const bookId = Number(run(
  'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  authorId, '/works/OL123W', 'The Long Earth', 'long earth', '2012-06-21', '', '', 1, 'wanted', now()
).lastInsertRowid);

const addEdition = (sourceKey, fields = {}) => {
  run(`INSERT INTO book_editions(book_id, source_key, title, publisher, publish_date, page_count, isbn, language, cover_url, created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    bookId, sourceKey, fields.title || 'The Long Earth', fields.publisher || 'Doubleday',
    fields.publishDate || '2012-06-21', fields.pageCount || 336,
    fields.isbn || '9780857520123', fields.language || 'en', fields.coverUrl || '', now());
  return get('SELECT * FROM book_editions WHERE book_id = ? AND source_key = ?', bookId, sourceKey);
};

test('pinning an edition copies its printing details onto the book', async () => {
  addEdition('OL1M');
  const second = addEdition('OL2M', {
    publisher: 'Corgi', publishDate: '2013-05-01', pageCount: 400, isbn: '9780552168779', language: 'fr',
  });

  const result = await applyEdition(bookId, second.source_key);
  assert.equal(result.edition.source_key, 'OL2M');

  const book = get('SELECT * FROM books WHERE id = ?', bookId);
  assert.equal(book.edition_key, 'OL2M');
  assert.equal(book.publisher, 'Corgi');
  assert.equal(book.page_count, 400);
  assert.equal(book.isbn, '9780552168779');
  assert.equal(book.language, 'fr');
  // The release date of the work is not moved to the printing's date.
  assert.equal(book.release_date, '2012-06-21');
});

test('the pinned language is what searches prefer', async () => {
  const book = get('SELECT * FROM books WHERE id = ?', bookId);
  assert.equal(preferredLanguage(book), 'fr');
  assert.equal(preferredLanguage({ ...book, language: 'en' }), 'en');
  assert.equal(preferredLanguage({ id: book.id, language: '' }), 'fr');
});

test('pinning an edition that was never fetched is refused', async () => {
  await assert.rejects(() => applyEdition(bookId, 'OL-not-here'), /refresh the list/);
});
