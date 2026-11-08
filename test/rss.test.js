import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-rss-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { run, get, now } = await import('../server/db.js');
const { matchRelease, runRssSync } = await import('../server/rss.js');

test('a release matches one book and ignores a tie', () => {
  const books = [
    { id: 1, title: 'Night Watch', author_name: 'Terry Pratchett', media_type: 'ebook' },
    { id: 2, title: 'Night Watch', author_name: 'Terry Pratchett', media_type: 'audiobook' },
    { id: 3, title: 'Guards Guards', author_name: 'Terry Pratchett', media_type: 'ebook' },
  ];
  assert.equal(matchRelease({ title: 'Night Watch Terry Pratchett.epub', format: 'epub' }, books).id, 1);
  assert.equal(matchRelease({ title: 'Night Watch Terry Pratchett.m4b', format: 'm4b' }, books).id, 2);
  assert.equal(matchRelease({ title: 'Night Watch.epub', format: 'epub' }, books), null);
  assert.equal(matchRelease({
    title: 'Some Other Book Terry Pratchett.epub', format: 'epub',
  }, books), null);
});

test('RSS grabs the recent release that names a wanted book', async () => {
  const server = http.createServer((_req, res) => {
    res.end('epub-bytes');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  run("UPDATE indexers SET enabled = 0");
  const indexerId = Number(run(
    'INSERT INTO indexers(name, type, url, api_key, categories, enabled, rss_enabled, priority, added_at) VALUES(?,?,?,?,?,1,1,10,?)',
    'Local', 'newznab', `http://127.0.0.1:${port}`, 'k', '7020', now()
  ).lastInsertRowid);
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, added_at) VALUES(?,?,?,1,?)',
    'OL-RSS', 'Terry Pratchett', 'Pratchett, Terry', now()
  ).lastInsertRowid);
  const bookId = Number(run(
    "INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at, media_type) VALUES(?,?,?,?,1,'wanted',?,?)",
    authorId, 'OL-GP', 'Going Postal', 'going postal', now(), 'ebook'
  ).lastInsertRowid);

  const summary = await runRssSync({
    force: true,
    search: async () => [
      {
        title: 'Going Postal Terry Pratchett.epub', guid: 'rss-1', format: 'epub', protocol: 'direct',
        downloadUrl: `http://127.0.0.1:${port}/going.epub`,
      },
      {
        title: 'Unrelated Manual.epub', guid: 'rss-2', format: 'epub', protocol: 'direct',
        downloadUrl: `http://127.0.0.1:${port}/nope.epub`,
      },
    ],
  });
  assert.equal(summary.grabbed, 1);
  assert.equal(get('SELECT guid FROM queue WHERE book_id = ?', bookId).guid, 'rss-1');
  assert.equal(get('SELECT status FROM books WHERE id = ?', bookId).status, 'downloading');
  assert.ok(indexerId);
  server.closeAllConnections?.();
  server.close();
});
