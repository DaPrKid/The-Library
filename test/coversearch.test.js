import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-coversearch-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';
process.env.GOOGLE_BOOKS_KEY = 'test-google-key';

const { run, get, now, paths } = await import('../server/db.js');
const { searchBookCovers } = await import('../server/coversearch.js');
const { storeUploadedCover, coverFilePath } = await import('../server/covercache.js');

const authorId = Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
  'OL-CS-A', 'Frank Herbert', 'Herbert, Frank', '', '', 1, '', now()
).lastInsertRowid);

const addBook = (title = 'Dune') => Number(run(
  `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
     monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
  authorId, `OL-CS-${Math.random()}`, title, title.toLowerCase(), '1965-08-01', '', '', 1, 'wanted', now()
).lastInsertRowid);

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.from('0000000d49484452000000010000000108060000001f15c489', 'hex'),
]);

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

async function withFetch(fake, body) {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    return await body();
  } finally {
    globalThis.fetch = real;
  }
}

test('cover search gathers Open Library and Google covers and removes duplicates', async () => {
  const seen = [];
  const result = await withFetch(async (url) => {
    const text = String(url);
    seen.push(text);
    if (text.includes('/search.json')) {
      return json({
        docs: [
          { key: '/works/OL1W', title: 'Dune', author_name: ['Frank Herbert'], cover_i: 11 },
          { key: '/works/OL2W', title: 'Dune Messiah', author_name: ['Frank Herbert'], cover_i: 22 },
          { key: '/works/OL3W', title: 'Dune without a jacket', author_name: ['Frank Herbert'] },
        ],
      });
    }
    if (text.includes('googleapis.com/books')) {
      return json({
        items: [
          { id: 'g1', volumeInfo: { title: 'Dune', authors: ['Frank Herbert'], imageLinks: { thumbnail: 'http://books.google.com/books/content?id=g1&printsec=frontcover' } } },
          { id: 'g2', volumeInfo: { title: 'Dune', authors: ['Frank Herbert'], imageLinks: { thumbnail: 'https://books.google.com/books/content?id=g1&printsec=frontcover' } } },
        ],
      });
    }
    throw new Error(`unexpected fetch ${text}`);
  }, () => searchBookCovers({ title: 'Dune', author: 'Frank Herbert' }));

  assert.equal(result.query, 'Dune Frank Herbert');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.results.map((row) => row.url), [
    'https://covers.openlibrary.org/b/id/11-L.jpg',
    'https://covers.openlibrary.org/b/id/22-L.jpg',
    'https://books.google.com/books/content?id=g1&printsec=frontcover',
  ]);
  assert.equal(result.results[0].source, 'openlibrary');
  assert.equal(result.results[2].source, 'google');
  assert.ok(result.results[0].label.includes('Dune'));
  assert.ok(seen.some((url) => url.includes('search.json')));
  assert.ok(seen.some((url) => url.includes('googleapis.com/books')));
});

test('an ISBN adds the direct Open Library cover first', async () => {
  const result = await withFetch(async (url) => {
    const text = String(url);
    if (text.includes('/search.json')) return json({ docs: [] });
    if (text.includes('googleapis.com/books')) return json({ items: [] });
    throw new Error(`unexpected fetch ${text}`);
  }, () => searchBookCovers({ isbn: '978-0-441-17271-9' }));

  assert.equal(result.query, '9780441172719');
  assert.deepEqual(result.results, [{
    url: 'https://covers.openlibrary.org/b/isbn/9780441172719-L.jpg?default=false',
    source: 'openlibrary',
    label: 'Open Library ISBN cover',
  }]);
  assert.deepEqual(result.errors, []);
});

test('one failing source does not hide the covers from another', async () => {
  const result = await withFetch(async (url) => {
    const text = String(url);
    if (text.includes('/search.json')) throw new Error('Open Library is down');
    if (text.includes('googleapis.com/books')) {
      return json({
        items: [{ id: 'g3', volumeInfo: { title: 'Dune', imageLinks: { thumbnail: 'http://books.google.com/books/content?id=g3' } } }],
      });
    }
    throw new Error(`unexpected fetch ${text}`);
  }, () => searchBookCovers({ title: 'Dune' }));

  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].url, 'https://books.google.com/books/content?id=g3');
  assert.equal(result.results[0].source, 'google');
  assert.ok(result.errors.some((message) => message.startsWith('Open Library:')));
});

test('no title, author, query or ISBN returns an empty answer without fetch', async () => {
  const result = await withFetch(async () => { throw new Error('no request expected'); }, () => searchBookCovers({}));
  assert.deepEqual(result, { query: '', results: [], errors: [] });
});

test('cover upload rejects a bad mime type and a fake image', () => {
  const id = addBook('Upload checks');
  assert.throws(() => storeUploadedCover(id, PNG, 'text/plain'), (err) => err.status === 400);
  assert.throws(() => storeUploadedCover(id, Buffer.from('not an image'), 'image/png'), (err) => err.status === 400);
  assert.throws(() => storeUploadedCover(id, PNG, 'image/jpeg'), (err) => err.status === 400);
});

test('cover upload rejects a missing book with 404', () => {
  assert.throws(() => storeUploadedCover(999999, PNG, 'image/png'), (err) => err.status === 404);
});

test('cover upload stores the image, marks it by hand and keeps the old copy', () => {
  const id = addBook('Upload works');
  const first = storeUploadedCover(id, PNG, 'image/png');
  assert.equal(first.ok, true);
  assert.equal(first.size, PNG.length);
  assert.equal(first.coverUrl, `/api/books/${id}/cover`);
  assert.match(first.cover_local, new RegExp(`^${id}-upload-[0-9a-f]{40}\\.png$`));
  const firstPath = path.join(paths.data, 'covers', first.cover_local);
  assert.equal(fs.existsSync(firstPath), true);

  const row = get('SELECT cover_local, cover_url, cover_checked FROM books WHERE id = ?', id);
  assert.equal(row.cover_local, first.cover_local);
  assert.equal(row.cover_url, '');
  assert.equal(row.cover_checked, 2);
  assert.equal(coverFilePath(row), firstPath);

  const secondBuffer = Buffer.concat([PNG, Buffer.from([0])]);
  const second = storeUploadedCover(id, secondBuffer, 'image/png');
  assert.notEqual(second.cover_local, first.cover_local);
  assert.equal(fs.existsSync(path.join(paths.data, 'covers', second.cover_local)), true);
  assert.equal(fs.existsSync(firstPath), true, 'the previous local cover stays for undo');
  assert.equal(get('SELECT cover_local FROM books WHERE id = ?', id).cover_local, second.cover_local);
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
