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

test('adding one ebook keeps it monitored and fills the rest of the bibliography unmonitored', async () => {
  const { authorCatalogueJob } = await import('../server/authorrefresh.js');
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
  assert.equal(body.pending, true);
  const job = authorCatalogueJob(body.authorId);
  if (job) await job;
  const rows = db.all('SELECT title, monitored, media_type FROM books ORDER BY title');
  assert.deepEqual(rows.map((row) => row.title), ['It', 'Misery', 'The Stand']);
  assert.equal(rows.find((row) => row.title === 'Misery').monitored, 1);
  assert.ok(rows.filter((row) => row.title !== 'Misery').every((row) => row.monitored === 0));
  const author = db.get('SELECT monitored, monitor_policy, enrichment_status FROM authors');
  assert.equal(author.monitored, 0);
  assert.equal(author.monitor_policy, 'none');
  assert.equal(author.enrichment_status, 'ready');
});

test('adding the audiobook of that work does not duplicate the bibliography', async () => {
  const res = await fetch(`${base}/api/books`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      foreignId: 'OL0W', title: 'Misery', authorKey: 'OL1A', authorName: 'Stephen King',
      monitored: true, searchNow: false, mediaType: 'audiobook',
    }),
  });
  assert.equal(res.status, 201);
  const rows = db.all('SELECT title, media_type FROM books ORDER BY media_type, title');
  assert.deepEqual(rows.map((row) => `${row.media_type}:${row.title}`), [
    'audiobook:Misery', 'ebook:It', 'ebook:Misery', 'ebook:The Stand',
  ]);
});

test.after(() => {
  server.close();
  upstream.close();
});
