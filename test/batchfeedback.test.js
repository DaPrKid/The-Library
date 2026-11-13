import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { readEpubIdentity, readId3Identity, identifyFile } from '../server/identify.js';
import { summariseEdition } from '../server/editionlist.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-batch-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
const { metadataRejection, createMetadataProfile } = await import('../server/metaprofiles.js');
const { indexersForTags, createTag } = await import('../server/tags.js');

test('an EPUB identity comes from the package document, not from the word Unknown', () => {
  const opf = `<?xml version="1.0"?><package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>The Hobbit</dc:title><dc:creator>J.R.R. Tolkien</dc:creator></metadata></package>`;
  const bytes = zipSync({
    'META-INF/container.xml': strToU8('<container><rootfile full-path="book.opf"/></container>'),
    'book.opf': strToU8(opf),
  });
  const file = path.join(dir, 'hobbit.epub');
  fs.writeFileSync(file, bytes);
  const identity = readEpubIdentity(file);
  assert.equal(identity.title, 'The Hobbit');
  assert.equal(identity.author, 'J.R.R. Tolkien');
  assert.ok(identity.confidence > 0.8);
  const named = identifyFile(path.join(dir, 'flat.epub'), { title: 'flat', author: '' });
  assert.equal(named.unmatched, true);
});

test('ID3 title and artist are read from the tag frames', () => {
  const text = (id, value) => {
    const body = Buffer.concat([Buffer.from([3]), Buffer.from(value, 'utf8')]);
    const header = Buffer.alloc(10);
    header.write(id, 0);
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body]);
  };
  const frames = Buffer.concat([text('TIT2', 'The Hobbit'), text('TPE1', 'Andy Serkis')]);
  const header = Buffer.alloc(10);
  header.write('ID3', 0);
  header[3] = 3;
  const size = frames.length;
  header[6] = (size >> 21) & 0x7f;
  header[7] = (size >> 14) & 0x7f;
  header[8] = (size >> 7) & 0x7f;
  header[9] = size & 0x7f;
  const identity = readId3Identity(Buffer.concat([header, frames]));
  assert.equal(identity.title, 'The Hobbit');
  assert.equal(identity.author, 'Andy Serkis');
  assert.equal(identity.source, 'id3');
});

test('a metadata profile skips a part, a missing ISBN and a short book', () => {
  const profile = createMetadataProfile({
    name: 'Full novels', minPages: 100, languages: 'en', skipMissingIsbn: true, skipParts: true,
  });
  assert.equal(metadataRejection(profile, { title: 'The Lord of the Rings [1/9]', isbn: '978', language: 'en', page_count: 400 }), 'part or box set');
  assert.equal(metadataRejection(profile, { title: 'Notes', isbn: '', language: 'en', page_count: 400 }), 'no ISBN');
  assert.equal(metadataRejection(profile, { title: 'Essay', isbn: '978', language: 'en', page_count: 40 }), 'shorter than 100 pages');
  assert.equal(metadataRejection(profile, { title: 'The Hobbit', isbn: '978', language: 'en', page_count: 300 }), '');
});

test('a tagged indexer is hidden from a book that does not share the tag', async () => {
  const tag = createTag('audiobook-only');
  const indexers = [
    { id: 1, name: 'open', tagIds: [] },
    { id: 2, name: 'audio', tagIds: [tag.id] },
  ];
  assert.deepEqual(indexersForTags(indexers, []).map((row) => row.name), ['open']);
  assert.deepEqual(indexersForTags(indexers, [tag.id]).map((row) => row.name), ['open', 'audio']);
});

test('an edition summary keeps the printing the add dialog shows', () => {
  const edition = summariseEdition({
    key: '/books/OL3404981M',
    title: 'The Lord of the Rings',
    publishers: ['Houghton Mifflin'],
    publish_date: '2005',
    number_of_pages: 1178,
    isbn_13: ['9780618640157'],
    languages: [{ key: '/languages/eng' }],
    covers: [8314542],
    physical_format: 'Paperback',
  });
  assert.equal(edition.sourceKey, 'OL3404981M');
  assert.equal(edition.publisher, 'Houghton Mifflin');
  assert.equal(edition.year, '2005');
  assert.equal(edition.pages, 1178);
  assert.equal(edition.language, 'en');
  assert.match(edition.coverUrl, /8314542/);
});

test('Calibre stays off until it is explicitly enabled', async () => {
  const { calibreConfig } = await import('../server/calibre.js');
  const config = calibreConfig({ calibreEnabled: 'false', calibreUrl: '', calibreUser: '', calibrePassword: '', calibreLibrary: '' });
  assert.equal(config.enabled, false);
});
