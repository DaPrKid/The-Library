import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-coverhttp-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

// A complete 1x1 JPEG, not a truncated marker.
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAkGBxISEhUQEhIVFhUVFRUVFRUVFRUVFRUWFxUVFRUYHSggGBolGxUVITEhJSkrLi4uFx8zODMtNygtLisBCgoKDg0OGhAQGy0lHyUtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLf/AABEIAQABAAMBIgACEQEDEQH/xAAbAAABBQEBAAAAAAAAAAAAAAADAAIEBQYBB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8A0p//2Q==',
  'base64',
);

const remote = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'image/jpeg' });
  res.end(JPEG);
});
await new Promise((resolve) => remote.listen(0, '127.0.0.1', resolve));
const remoteUrl = `http://127.0.0.1:${remote.address().port}/cover.jpg`;

const db = await import('../server/db.js');
const { api } = await import('../server/api.js');
const { run, now } = db;

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.user = { id: 1, role: 'admin' }; next(); });
app.use('/api', api);
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

function epubWithCover(file) {
  const container = strToU8('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  const opf = strToU8('<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Misery</dc:title><meta name="cover" content="cover"/></metadata><manifest><item id="cover" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/></manifest><spine></spine></package>');
  fs.writeFileSync(file, zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': container,
    'content.opf': opf,
    'cover.jpg': new Uint8Array(JPEG),
  }));
}

function book(title, { cover = '', file = null, format = 'epub' } = {}) {
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, added_at) VALUES(?,?,?,0,?)',
    `A-${title}`, 'Stephen King', 'King, Stephen', now()
  ).lastInsertRowid);
  const bookId = Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at, cover_url) VALUES(?,?,?,?,1,?,?,?)',
    authorId, `W-${title}`, title, title.toLowerCase(), 'available', now(), cover
  ).lastInsertRowid);
  if (file) {
    run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
      bookId, file, fs.statSync(file).size, format, 'on-disk', now());
  }
  return bookId;
}

test('an EPUB cover is the image embedded in the file', async () => {
  const file = path.join(dir, 'books', 'Misery.epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  epubWithCover(file);
  const id = book('Misery', { file });
  const res = await fetch(`${base}/api/books/${id}/cover`);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal(bytes.equals(JPEG), true);
});

test('a missing cover stays missing until a remote image exists, then that image is served', async () => {
  const id = book('The Stand', { cover: '' });
  assert.equal((await fetch(`${base}/api/books/${id}/cover`)).status, 404);
  run('UPDATE books SET cover_url = ? WHERE id = ?', remoteUrl, id);
  const res = await fetch(`${base}/api/books/${id}/cover`);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /^image\/jpeg/);
  assert.equal(bytes.equals(JPEG), true);
  assert.ok(fs.readdirSync(path.join(dir, 'data', 'covers')).some((name) => !name.endsWith('.tmp')));
});

test.after(() => {
  server.close();
  remote.close();
});
