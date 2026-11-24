import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-covercache-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { run, get, now, paths } = await import('../server/db.js');
const { cacheCover, cacheCovers, coverUrlFor, coverFilePath } = await import('../server/covercache.js');

const IMAGE = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

const server = http.createServer((req, res) => {
  if (req.url === '/jacket.png') {
    res.setHeader('content-type', 'image/png');
    res.end(IMAGE);
    return;
  }
  res.statusCode = 404;
  res.end('not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const authorId = Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
  'OL1A', 'Terry Pratchett', 'Pratchett, Terry', '', '', 1, '', now()
).lastInsertRowid);

const addBook = (coverUrl) => Number(run(
  `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
     monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
  authorId, `W-${Math.random()}`, 'The Colour of Magic', 'colour of magic', '1983-11-24', '', coverUrl,
  1, 'wanted', now()
).lastInsertRowid);

test('a cover is copied under the data folder and served by the app', async () => {
  const id = addBook(`${base}/jacket.png`);
  const result = await cacheCover(id);
  assert.equal(result.changed, true);

  const book = get('SELECT * FROM books WHERE id = ?', id);
  assert.ok(book.cover_local, 'no local copy recorded');
  assert.equal(fs.existsSync(coverFilePath(book)), true);
  assert.ok(path.resolve(coverFilePath(book)).startsWith(path.resolve(paths.data)));
  assert.equal(coverUrlFor(book), `/api/books/${id}/cover`);
  // The remote URL stays the source of truth.
  assert.equal(book.cover_url, `${base}/jacket.png`);
});

test('a dead cover link is recorded once and not retried', async () => {
  const id = addBook(`${base}/missing.png`);
  const first = await cacheCover(id);
  assert.equal(first.changed, false);
  assert.equal(get('SELECT cover_local FROM books WHERE id = ?', id).cover_local, '');

  const second = await cacheCover(id);
  assert.equal(second.reason, 'gave up earlier');
});

test('the cache pass only visits books that still need a copy', async () => {
  const id = addBook(`${base}/jacket.png`);
  const summary = await cacheCovers({ budgetMs: 5000 });
  assert.ok(summary.cached >= 1);
  assert.equal(get('SELECT cover_local FROM books WHERE id = ?', id).cover_local !== null, true);
  assert.equal(summary.remaining, 0);
});

test.after(async () => {
  await new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
});
