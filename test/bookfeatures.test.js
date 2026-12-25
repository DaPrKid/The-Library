import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-bookfeatures-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '1';
process.env.CALIBRE_CONVERTER = path.join(dir, 'missing-ebook-convert');
delete process.env.CALIBRE_DISABLE;
delete process.env.GOOGLE_BOOKS_KEY;
delete process.env.HARDCOVER_API_TOKEN;
delete process.env.HARDCOVER_API_KEY;

const db = await import('../server/db.js');
const { api } = await import('../server/api.js');
const { run, get, all, now } = db;

const booksDir = process.env.LIBRARY_PATH;
fs.mkdirSync(booksDir, { recursive: true });

let server;
let base;
let adminId;
let fixtureAuthorId;
let counter = 0;

before(async () => {
  adminId = db.createUser({ email: 'admin@test', username: 'admin', password: 'secret1', role: 'admin' }).id;
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: adminId, email: 'admin@test', username: 'admin', role: 'admin' };
    next();
  });
  app.use('/api', api);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  fixtureAuthorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    'fixture-author', 'Fixture Author', 'Author, Fixture', '', '', 1, '', now()
  ).lastInsertRowid);
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
});

const call = async (p, options = {}) => {
  const res = await fetch(`${base}${p}`, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const type = res.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, body, headers: res.headers };
};

const jsonBody = (body) => JSON.stringify(body);

function addBook(overrides = {}) {
  counter += 1;
  const values = {
    author_id: fixtureAuthorId,
    foreign_id: `fixture-book-${counter}`,
    title: 'Test Book',
    sort_title: 'test book',
    release_date: null,
    overview: '',
    cover_url: '',
    monitored: 1,
    status: 'wanted',
    added_at: now(),
    tags: null,
    series: null,
    series_index: null,
    publisher: null,
    language: null,
    isbn: null,
    page_count: null,
    read_status: 'unread',
    rating: null,
    notes: null,
    ...overrides,
  };
  const keys = Object.keys(values);
  const info = run(
    `INSERT INTO books(${keys.join(', ')}) VALUES(${keys.map(() => '?').join(', ')})`,
    ...Object.values(values)
  );
  return Number(info.lastInsertRowid);
}

function makeEpub(file, title = 'Fixture Title') {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${title}</dc:title>
    <dc:creator>Fixture Author</dc:creator>
    <dc:language>en</dc:language>
    <dc:identifier id="bookid">urn:uuid:12345678-1234-1234-1234-123456789012</dc:identifier>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`;
  const zip = zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OEBPS/content.opf': strToU8(opf),
    'OEBPS/ch1.xhtml': strToU8('<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>One</title></head><body><p>Hello from the fixture EPUB.</p></body></html>'),
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zip);
}

function attachFile(bookId, fileName, content, format) {
  const file = path.join(booksDir, 'fixtures', `${bookId}-${fileName}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (Buffer.isBuffer(content)) fs.writeFileSync(file, content);
  const size = fs.statSync(file).size;
  const info = run(
    'INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    bookId, file, size, format, 'test', now()
  );
  return { id: Number(info.lastInsertRowid), path: file, format };
}

function attachEpub(bookId, fileName, title = 'Fixture Title') {
  const file = path.join(booksDir, 'fixtures', `${bookId}-${fileName}`);
  makeEpub(file, title);
  return attachFile(bookId, fileName, fs.readFileSync(file), 'epub');
}

const opfOf = (file) => {
  const zip = unzipSync(new Uint8Array(fs.readFileSync(file)));
  return strFromU8(zip['OEBPS/content.opf']);
};

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.from('0000000d49484452000000010000000108060000001f15c489', 'hex'),
]);

test('saving metadata keeps an undo revision and restores the old fields and EPUB bytes', async () => {
  const bookId = addBook({ title: 'Before Edit', tags: 'start', read_status: 'unread' });
  const epub = attachEpub(bookId, 'edit.epub', 'Before Edit');
  const originalBytes = fs.readFileSync(epub.path);

  const saved = await call(`/api/books/${bookId}`, {
    method: 'PUT',
    body: jsonBody({
      title: 'After Edit',
      tags: ['changed', 'undo'],
      read_status: 'reading',
      rating: 5,
      notes: 'A note',
      metadata_locked: true,
    }),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.title, 'After Edit');
  assert.deepEqual(saved.body.tags, ['changed', 'undo']);
  assert.equal(saved.body.read_status, 'reading');
  assert.equal(saved.body.rating, 5);
  assert.equal(saved.body.notes, 'A note');
  assert.match(opfOf(epub.path), /<dc:title>After Edit<\/dc:title>/);
  assert.notDeepEqual(fs.readFileSync(epub.path), originalBytes, 'the EPUB was rewritten');

  const revisions = await call(`/api/books/${bookId}/revisions`);
  assert.equal(revisions.status, 200);
  assert.equal(revisions.body.length, 1);
  const revision = revisions.body[0];
  assert.match(revision.summary, /Title/);
  assert.equal(revision.files, 1);
  assert.ok(revision.changed.includes('Title'));

  const history = await call('/api/history?limit=50');
  assert.equal(history.status, 200);
  const editRow = history.body.find((row) => row.event_type === 'bookEdited'
    && Number(row.book_id) === bookId && Number(row.revision_id) === revision.id);
  assert.ok(editRow, 'the history row links to the undo revision');

  const restored = await call(`/api/books/${bookId}/revisions/${revision.id}/restore`, { method: 'POST' });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.ok, true);
  assert.equal(restored.body.book.title, 'Before Edit');
  assert.deepEqual(restored.body.book.tags, ['start']);
  assert.equal(restored.body.book.read_status, 'unread');
  assert.equal(restored.body.book.rating, null);
  assert.equal(restored.body.book.notes, null);
  assert.deepEqual(fs.readFileSync(epub.path), originalBytes, 'the old EPUB bytes came back');
  assert.equal(Number(restored.body.book.metadata_locked), 0, 'undo restores the old edit-lock state');

  const again = await call(`/api/books/${bookId}`);
  assert.equal(again.body.title, 'Before Edit');
  const undoRevisions = await call(`/api/books/${bookId}/revisions`);
  assert.ok(undoRevisions.body.some((row) => /^Before undoing:/.test(row.summary)));
});

test('uploading a cover can be undone from the revisions list', async () => {
  const bookId = addBook({ title: 'Cover Book' });

  const uploaded = await call(`/api/books/${bookId}/cover`, {
    method: 'POST',
    headers: { 'content-type': 'image/png' },
    body: PNG,
  });
  assert.equal(uploaded.status, 200);
  assert.equal(uploaded.body.ok, true);
  assert.match(uploaded.body.cover_local, /\.png$/);
  assert.equal(uploaded.body.book.cover_url, `/api/books/${bookId}/cover`);
  assert.equal(typeof uploaded.body.revisionId, 'number');

  const served = await fetch(`${base}/api/books/${bookId}/cover`);
  assert.equal(served.status, 200);
  assert.match(served.headers.get('content-type') || '', /image\/png/);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);

  const revisions = await call(`/api/books/${bookId}/revisions`);
  assert.equal(revisions.status, 200);
  assert.equal(revisions.body[0].id, uploaded.body.revisionId);
  assert.match(revisions.body[0].summary, /cover/i);

  const undone = await call(`/api/books/${bookId}/revisions/${uploaded.body.revisionId}/restore`, { method: 'POST' });
  assert.equal(undone.status, 200);
  assert.equal(undone.body.book.cover_url, '');
  assert.equal(undone.body.book.cover_local, null);
  const gone = await fetch(`${base}/api/books/${bookId}/cover`);
  assert.equal(gone.status, 404, 'the old cover is served again only when there is one');
});

test('reading status, rating and notes save, validate and appear in the book list', async () => {
  const bookId = addBook({ title: 'Reading Book' });

  const saved = await call(`/api/books/${bookId}`, {
    method: 'PUT',
    body: jsonBody({ read_status: 'reading', rating: 4, notes: 'Started it.' }),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.read_status, 'reading');
  assert.equal(saved.body.rating, 4);
  assert.equal(saved.body.notes, 'Started it.');

  const listed = await call('/api/books');
  assert.equal(listed.status, 200);
  const row = listed.body.find((book) => book.id === bookId);
  assert.equal(row.read_status, 'reading');
  assert.equal(row.rating, 4);
  assert.equal(row.notes, 'Started it.');

  const badStatus = await call(`/api/books/${bookId}`, {
    method: 'PUT', body: jsonBody({ read_status: 'finished' }),
  });
  assert.equal(badStatus.status, 400);
  assert.match(badStatus.body.error, /Reading status/);

  const tooHigh = await call(`/api/books/${bookId}`, {
    method: 'PUT', body: jsonBody({ rating: 6 }),
  });
  assert.equal(tooHigh.status, 400);
  assert.match(tooHigh.body.error, /Rating/);

  const negative = await call(`/api/books/${bookId}`, {
    method: 'PUT', body: jsonBody({ rating: -1 }),
  });
  assert.equal(negative.status, 400);
});

test('changing only the edit lock makes no revision and rewrites no file', async () => {
  const bookId = addBook({ title: 'Lock Only' });
  const epub = attachEpub(bookId, 'lock.epub', 'Lock Only');
  const beforeBytes = fs.readFileSync(epub.path);

  const beforeRevisions = await call(`/api/books/${bookId}/revisions`);
  assert.deepEqual(beforeRevisions.body, []);

  const locked = await call(`/api/books/${bookId}`, {
    method: 'PUT', body: jsonBody({ metadata_locked: true }),
  });
  assert.equal(locked.status, 200);
  assert.equal(Number(locked.body.metadata_locked), 1);

  const afterRevisions = await call(`/api/books/${bookId}/revisions`);
  assert.equal(afterRevisions.body.length, 0);
  assert.deepEqual(fs.readFileSync(epub.path), beforeBytes);

  const unlocked = await call(`/api/books/${bookId}`, {
    method: 'PUT', body: jsonBody({ metadata_locked: false }),
  });
  assert.equal(unlocked.status, 200);
  assert.equal(Number(unlocked.body.metadata_locked), 0);
  assert.equal((await call(`/api/books/${bookId}/revisions`)).body.length, 0);
});

test('batch edit applies fields to many books, adds tags, rewrites files and converts formats', async () => {
  const first = addBook({ title: 'Batch One', tags: 'old' });
  const second = addBook({ title: 'Batch Two' });
  const firstEpub = attachEpub(first, 'batch-one.epub', 'Batch One');
  const secondEpub = attachEpub(second, 'batch-two.epub', 'Batch Two');
  const firstBefore = fs.readFileSync(firstEpub.path);
  const secondBefore = fs.readFileSync(secondEpub.path);

  const result = await call('/api/books/batch', {
    method: 'POST',
    body: jsonBody({
      ids: [first, second],
      fields: { publisher: 'Batch Press', series: 'Shared Series', tags: ['space', 'batch'] },
      tagsMode: 'add',
      rewrite: true,
      convert: 'txt',
    }),
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.updated, 2);
  assert.equal(result.body.rewritten, 2);
  assert.ok(result.body.embedded >= 2);
  assert.equal(result.body.converted, 2);
  assert.equal(result.body.failed, 0);
  assert.deepEqual(result.body.errors, []);

  const one = await call(`/api/books/${first}`);
  const two = await call(`/api/books/${second}`);
  assert.deepEqual(one.body.tags, ['old', 'space', 'batch']);
  assert.equal(one.body.publisher, 'Batch Press');
  assert.equal(one.body.series, 'Shared Series');
  assert.deepEqual(two.body.tags, ['space', 'batch']);
  assert.equal(two.body.publisher, 'Batch Press');
  assert.equal(two.body.series, 'Shared Series');

  assert.notDeepEqual(fs.readFileSync(firstEpub.path), firstBefore);
  assert.notDeepEqual(fs.readFileSync(secondEpub.path), secondBefore);
  assert.match(opfOf(firstEpub.path), /<dc:publisher>Batch Press<\/dc:publisher>/);
  assert.match(opfOf(secondEpub.path), /<dc:publisher>Batch Press<\/dc:publisher>/);

  for (const id of [first, second]) {
    const formats = all('SELECT format, path FROM book_files WHERE book_id = ? ORDER BY id', id);
    assert.deepEqual(formats.map((file) => file.format).sort(), ['epub', 'txt']);
    const txt = formats.find((file) => file.format === 'txt');
    assert.ok(fs.statSync(txt.path).size > 0, 'the converted TXT exists');
  }
});

test('batch edit skips books that already have the target and reports book errors', async () => {
  const hasTxt = addBook({ title: 'Has Text' });
  attachEpub(hasTxt, 'has-text.epub', 'Has Text');
  attachFile(hasTxt, 'has-text.txt', Buffer.from('existing text'), 'txt');

  const skipped = await call('/api/books/batch', {
    method: 'POST', body: jsonBody({ ids: [hasTxt], convert: 'txt' }),
  });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.converted, 0);
  assert.equal(skipped.body.skipped, 1);
  assert.equal(skipped.body.failed, 0);

  const emptyBook = addBook({ title: 'No Files' });
  const errors = await call('/api/books/batch', {
    method: 'POST', body: jsonBody({ ids: [999999, emptyBook], convert: 'txt' }),
  });
  assert.equal(errors.status, 200);
  assert.equal(errors.body.converted, 0);
  assert.equal(errors.body.failed, 2);
  assert.equal(errors.body.errors.length, 2);
  assert.ok(errors.body.errors.some((message) => /not found/i.test(message)));
  assert.ok(errors.body.errors.some((message) => /cannot convert to TXT/i.test(message)));

  const noAction = await call('/api/books/batch', {
    method: 'POST', body: jsonBody({ ids: [hasTxt] }),
  });
  assert.equal(noAction.status, 400);
});

test('merging duplicates fills blanks, combines tags and moves extra files', async () => {
  const keep = addBook({
    title: 'Merged Tale', overview: '', tags: 'space', series: null, publisher: null,
    read_status: 'unread', rating: null, notes: null,
  });
  const keepFile = attachEpub(keep, 'merged-keep.epub', 'Merged Tale');
  const dup = addBook({
    title: 'Merged Tale', overview: 'Duplicate description', tags: 'magic, space',
    series: 'Dup Series', publisher: 'Dup Press', read_status: 'read', rating: 4, notes: 'Dup notes',
  });
  const dupMobi = attachFile(dup, 'merged-dup.mobi', Buffer.from('fake mobi content'), 'mobi');

  const merged = await call('/api/library/duplicates/merge', {
    method: 'POST', body: jsonBody({ keepId: keep, mergeIds: [dup], fillMissing: true }),
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.body.ok, true);
  assert.equal(merged.body.merged, 1);
  assert.equal(merged.body.movedFiles, 1);
  assert.equal(merged.body.deletedFiles, 0);
  assert.equal(merged.body.leftOnDisk, 0);

  const kept = await call(`/api/books/${keep}`);
  assert.equal(kept.status, 200);
  assert.equal(kept.body.overview, 'Duplicate description');
  assert.equal(kept.body.publisher, 'Dup Press');
  assert.equal(kept.body.series, 'Dup Series');
  assert.equal(kept.body.read_status, 'read');
  assert.equal(kept.body.rating, 4);
  assert.equal(kept.body.notes, 'Dup notes');
  const tags = kept.body.tags.map((tag) => tag.toLowerCase());
  assert.ok(tags.includes('space'));
  assert.ok(tags.includes('magic'));
  assert.deepEqual(kept.body.files.map((file) => file.format).sort(), ['epub', 'mobi']);

  assert.equal((await call(`/api/books/${dup}`)).status, 404);
  assert.equal(get('SELECT id FROM books WHERE id = ?', dup), undefined);
  assert.ok(fs.existsSync(keepFile.path));
  assert.ok(fs.existsSync(dupMobi.path), 'the moved MOBI file stays on disk');
});

test('merge leaves duplicate-format files on disk when deleteFiles is false', async () => {
  const keep = addBook({ title: 'Second Pair' });
  const keepEpub = attachFile(keep, 'second-keep.epub', Buffer.from('keep epub bytes'), 'epub');
  const keepTxt = attachFile(keep, 'second-keep.txt', Buffer.from('keep text'), 'txt');
  const dup = addBook({ title: 'Second Pair' });
  const dupTxt = attachFile(dup, 'second-dup.txt', Buffer.from('duplicate text'), 'txt');

  const merged = await call('/api/library/duplicates/merge', {
    method: 'POST',
    body: jsonBody({
      keepId: keep, mergeIds: [dup], fillMissing: false,
      keepExtraFiles: false, deleteFiles: false,
    }),
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.body.movedFiles, 0);
  assert.equal(merged.body.deletedFiles, 0);
  assert.equal(merged.body.leftOnDisk, 1);

  const kept = await call(`/api/books/${keep}`);
  assert.deepEqual(kept.body.files.map((file) => file.format).sort(), ['epub', 'txt']);
  assert.deepEqual(kept.body.files.map((file) => file.id).sort(), [keepEpub.id, keepTxt.id].sort());
  assert.ok(fs.existsSync(dupTxt.path), 'the unused duplicate file was not deleted');
  assert.equal((await call(`/api/books/${dup}`)).status, 404);
});

test('metadata options, conversion tools, cover search and missing-Calibre error', async () => {
  const optionsAuthorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    'fixture-options-author', 'Options Author', 'Author, Options', '', '', 1, '', now()
  ).lastInsertRowid);
  const bookId = addBook({
    author_id: optionsAuthorId, title: 'Options Book', series: 'Options Series',
    publisher: 'Options Press', language: 'fr', tags: 'optone, opttwo',
  });

  const options = await call('/api/library/metadata-options');
  assert.equal(options.status, 200);
  assert.ok(options.body.authors.includes('Options Author'));
  assert.ok(options.body.series.includes('Options Series'));
  assert.ok(options.body.publishers.includes('Options Press'));
  assert.ok(options.body.languages.includes('fr'));
  assert.ok(options.body.tags.includes('optone'));
  assert.ok(options.body.tags.includes('opttwo'));

  const tools = await call('/api/library/conversion-tools');
  assert.equal(tools.status, 200);
  assert.deepEqual(tools.body, { calibre: false, outputs: ['epub', 'mobi', 'azw3', 'pdf'] });

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.startsWith(`${base}/api/books/${bookId}/cover-search`)) return realFetch(url, init);
    if (target.includes('openlibrary.org/search.json')) {
      return new Response(JSON.stringify({
        docs: [{
          key: '/works/OL777W', title: 'Options Book', author_name: ['Options Author'], cover_i: 777,
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target.includes('googleapis.com')) {
      return new Response(JSON.stringify({ items: [] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch in cover-search test: ${target}`);
  };
  try {
    const covers = await call(`/api/books/${bookId}/cover-search`);
    assert.equal(covers.status, 200);
    assert.equal(covers.body.errors.length, 0);
    assert.ok(covers.body.results.some((cover) => cover.source === 'openlibrary'
      && /covers\.openlibrary\.org\/b\/id\/777-L\.jpg$/.test(cover.url)));
  } finally {
    globalThis.fetch = realFetch;
  }

  const convertBook = addBook({ title: 'No Calibre Book' });
  attachEpub(convertBook, 'no-calibre.epub', 'No Calibre Book');
  const targets = await call(`/api/books/${convertBook}/convert`);
  assert.equal(targets.status, 200);
  const epubTargets = targets.body.find((row) => row.format === 'epub').targets;
  assert.ok(epubTargets.includes('txt'));
  assert.ok(!epubTargets.includes('pdf'), 'PDF is not offered without Calibre');

  const convert = await call(`/api/books/${convertBook}/convert`, {
    method: 'POST', body: jsonBody({ format: 'pdf' }),
  });
  assert.equal(convert.status, 400);
  assert.match(convert.body.error, /Calibre|ebook-convert|not available|not supported/i);
});
