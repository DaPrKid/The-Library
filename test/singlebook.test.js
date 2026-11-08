import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-onebook-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://ol.test');
  res.setHeader('content-type', 'application/json');
  if (url.pathname.includes('/authors/') && url.pathname.endsWith('/works.json')) {
    res.end(JSON.stringify({
      size: 3,
      entries: ['Misery', 'The Stand', 'It'].map((title, index) => ({
        key: `/works/OL${index}W`, title, covers: [100 + index],
      })),
    }));
    return;
  }
  if (url.pathname.startsWith('/works/OL0W')) {
    res.end(JSON.stringify({ key: '/works/OL0W', title: 'Misery', description: 'A novel.', covers: [100] }));
    return;
  }
  if (url.pathname.startsWith('/search/authors')) {
    res.end(JSON.stringify({ docs: [{ key: '/authors/OL1A', name: 'Stephen King' }] }));
    return;
  }
  if (url.pathname.startsWith('/authors/OL1A')) {
    res.end(JSON.stringify({ name: 'Stephen King', bio: 'Writer.' }));
    return;
  }
  res.end('{}');
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
process.env.OPEN_LIBRARY_URL = `http://127.0.0.1:${upstream.address().port}`;

const db = await import('../server/db.js');
const { api } = await import('../server/api.js');

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.user = { id: 1, role: 'admin' }; next(); });
app.use('/api', api);
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

test('adding one ebook does not import the rest of the author', async () => {
  const res = await fetch(`${base}/api/books`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      foreignId: 'OL0W', title: 'Misery', authorKey: 'OL1A', authorName: 'Stephen King',
      monitored: true, searchNow: false, mediaType: 'ebook',
    }),
  });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.equal(body.booksAdded, 0);
  const rows = db.all('SELECT title, monitored, media_type FROM books');
  assert.deepEqual(rows.map((row) => row.title), ['Misery']);
  assert.equal(rows[0].monitored, 1);
  const author = db.get('SELECT monitored, monitor_policy FROM authors');
  assert.equal(author.monitored, 0);
  assert.equal(author.monitor_policy, 'none');
});

test('adding the audiobook of that work still does not pull the catalogue', async () => {
  const res = await fetch(`${base}/api/books`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      foreignId: 'OL0W', title: 'Misery', authorKey: 'OL1A', authorName: 'Stephen King',
      monitored: true, searchNow: false, mediaType: 'audiobook',
    }),
  });
  assert.equal(res.status, 201);
  const rows = db.all('SELECT title, media_type FROM books ORDER BY media_type');
  assert.deepEqual(rows.map((row) => row.media_type), ['audiobook', 'ebook']);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM books').n, 2);
});

test.after(() => {
  server.close();
  upstream.close();
});
