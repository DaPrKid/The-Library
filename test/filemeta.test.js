import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-filemeta-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '1';

const { writeEpubMetadata } = await import('../server/epub.js');
const { writeMp3Metadata, readId3Tags, writeM4bMetadata } = await import('../server/audiotags.js');
const { readEpubIdentity, readM4bIdentity } = await import('../server/identify.js');
const { embedBookMetadata } = await import('../server/embed.js');
const { applyCatalogueMetadata } = await import('../server/manual.js');
const { pickSearchHit } = await import('../server/repair.js');
const { run, get, now, setSettings } = await import('../server/db.js');

const OPF = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Filename Title</dc:title>
    <dc:creator>Uploader</dc:creator>
    <dc:language>en</dc:language>
    <dc:identifier id="bookid">urn:uuid:11111111-2222-3333-4444-555555555555</dc:identifier>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`;

function makeEpub(name) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(`<?xml version="1.0"?>
      <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
        <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
      </container>`),
    'OEBPS/content.opf': strToU8(OPF),
    'OEBPS/ch1.xhtml': strToU8('<html><body><p>Hello</p></body></html>'),
  }));
  return file;
}

test('an EPUB is rewritten atomically and the new metadata reads back', () => {
  const file = makeEpub('misery.epub');
  const stamp = new Date('2020-01-02T03:04:05Z');
  fs.utimesSync(file, stamp, stamp);
  const cover = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  writeEpubMetadata(file, {
    title: 'Misery',
    author: 'Stephen King',
    series: 'Misery',
    seriesIndex: '1',
    date: '1987-06-08',
    description: 'A novelist is held captive by his biggest fan.',
    isbn: '9780450417395',
  }, { data: cover, mime: 'image/jpeg' });

  assert.equal(fs.existsSync(`${file}.shelfarr-tmp`), false);
  assert.equal(Math.round(fs.statSync(file).mtimeMs / 1000), Math.round(stamp.getTime() / 1000));
  const identity = readEpubIdentity(file);
  assert.equal(identity.title, 'Misery');
  assert.equal(identity.author, 'Stephen King');
  const opf = strFromU8(unzipSync(fs.readFileSync(file))['OEBPS/content.opf']);
  assert.match(opf, /calibre:series" content="Misery"/);
  assert.match(opf, /calibre:series_index" content="1"/);
  assert.match(opf, /belongs-to-collection[^>]*>Misery</);
  assert.match(opf, /A novelist is held captive/);
  assert.match(opf, /9780450417395/);
  const names = Object.keys(unzipSync(fs.readFileSync(file)));
  assert.ok(names.some((name) => name.endsWith('.jpg')));
});

test('an MP3 gets ID3 title, artist, album, year, narrator and cover', () => {
  const file = path.join(dir, 'hobbit.mp3');
  const frame = Buffer.alloc(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  const stamp = new Date('2019-05-06T07:08:09Z');
  fs.writeFileSync(file, frame);
  fs.utimesSync(file, stamp, stamp);
  const cover = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  writeMp3Metadata(file, {
    title: 'The Hobbit',
    author: 'J.R.R. Tolkien',
    series: 'Middle-earth',
    date: '1937-09-21',
    narrator: 'Andy Serkis',
    cover: { data: cover, mime: 'image/jpeg' },
  });
  const tags = readId3Tags(fs.readFileSync(file));
  assert.equal(tags.title, 'The Hobbit');
  assert.equal(tags.author, 'J.R.R. Tolkien');
  assert.equal(tags.album, 'Middle-earth');
  assert.equal(tags.year, '1937');
  assert.equal(tags.narrator, 'Andy Serkis');
  assert.ok(tags.cover.includes(cover));
  assert.equal(fs.existsSync(`${file}.shelfarr-tmp`), false);
  assert.equal(Math.round(fs.statSync(file).mtimeMs / 1000), Math.round(stamp.getTime() / 1000));
});

test('an M4B keeps its length and gains the new title and author', () => {
  const file = path.join(dir, 'hobbit.m4b');
  const atom = (name) => Buffer.concat([Buffer.from([0xa9]), Buffer.from(name)]);
  const original = Buffer.concat([
    Buffer.from('xxxx'),
    atom('nam'),
    Buffer.from('Old Title Here!!'),
    atom('ART'),
    Buffer.from('Old Author Name!'),
    atom('alb'),
    Buffer.from('Old Album Title'),
    atom('day'),
    Buffer.from('1990'),
  ]);
  fs.writeFileSync(file, original);
  const result = writeM4bMetadata(file, {
    title: 'The Hobbit',
    author: 'J.R.R. Tolkien',
    series: 'Middle-earth',
    date: '1937-09-21',
  });
  assert.equal(result.embedded, true);
  const next = fs.readFileSync(file);
  assert.equal(next.length, original.length);
  assert.equal(readM4bIdentity(next).title.startsWith('The Hobbit'), true);
  assert.ok(next.includes('J.R.R. Tolkien'));
  assert.ok(next.includes('1937'));
});

test('accepting a match replaces a filename title with the catalogue record', () => {
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, folder, added_at) VALUES(?,?,?,?,?,?)',
    'local-yarros', 'Rebecca Yarros', 'Yarros, Rebecca', 0, '', now()
  ).lastInsertRowid);
  const bookId = Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at)
     VALUES(?,?,?,?,0,'available',?)`,
    authorId, 'local-file-thresh', 'Threshing Day - Rebecca Yarros', 'threshing day - rebecca yarros', now()
  ).lastInsertRowid);
  applyCatalogueMetadata(bookId, {
    title: 'Threshing Day',
    overview: 'A story of dragons and duty.',
    releaseDate: '2024-04-01',
    series: 'Empyrean',
    seriesIndex: '0.5',
    coverUrl: 'https://covers.openlibrary.org/b/id/123-L.jpg',
    isbn: '9781649374172',
    publisher: 'Red Tower',
  });
  const row = get('SELECT * FROM books WHERE id = ?', bookId);
  assert.equal(row.title, 'Threshing Day');
  assert.equal(row.overview, 'A story of dragons and duty.');
  assert.equal(row.release_date, '2024-04-01');
  assert.equal(row.series, 'Empyrean');
  assert.equal(row.series_index, '0.5');
  assert.equal(row.cover_url, 'https://covers.openlibrary.org/b/id/123-L.jpg');
  assert.equal(row.isbn, '9781649374172');
  assert.equal(row.publisher, 'Red Tower');
});

test('a filename is matched to the catalogue title, not the first loose hit', () => {
  const book = { title: 'The Reformatory_ A Novel - Tananarive Due', author_name: 'Tananarive Due' };
  const hit = pickSearchHit(book, [
    { title: 'The Reformatory', authorName: 'Someone Else' },
    { title: 'The Reformatory', authorName: 'Tananarive Due', foreignId: 'OL123W' },
  ]);
  assert.equal(hit.foreignId, 'OL123W');
});

test('writing metadata can be switched off', async () => {
  setSettings({ writeMetadata: 'false' });
  const file = path.join(dir, 'untouched.mp3');
  fs.writeFileSync(file, Buffer.from([0xff, 0xfb, 0x90, 0x00]));
  const result = await embedBookMetadata({ id: 1, title: 'Should Not Stick', author_name: 'Nobody' }, file);
  assert.equal(result.embedded, false);
  assert.equal(result.reason, 'embedding disabled');
  assert.equal(fs.readFileSync(file)[0], 0xff);
  assert.equal(readId3Tags(fs.readFileSync(file)), null);
});
