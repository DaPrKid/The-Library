import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { readEpubIdentity, readId3Identity, identifyFile } from '../server/identify.js';
import { summariseEdition, rankEditions, pickEdition, fillEditionCover } from '../server/editionlist.js';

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

test('English ebook printings sort ahead of a foreign one and are the default', () => {
  const editions = [
    summariseEdition({ key: '/books/OL1M', title: 'Hobit ali Tja in spet nazaj', languages: [{ key: '/languages/slv' }], publishers: ['Mladinska'], publish_date: '2011', number_of_pages: 380, isbn_13: ['9789611111111'], covers: [1] }),
    summariseEdition({ key: '/books/OL2M', title: 'The Hobbit', languages: [{ key: '/languages/eng' }], publishers: ['Harper'], publish_date: '1997', number_of_pages: 320, isbn_13: ['9780261102217'], covers: [2], physical_format: 'Paperback' }),
    summariseEdition({ key: '/books/OL3M', title: 'The Hobbit', languages: [{ key: '/languages/eng' }], physical_format: 'Audiobook', covers: [3] }),
  ];
  const ranked = rankEditions(editions, { language: 'en', mediaType: 'ebook' });
  assert.equal(ranked[0].sourceKey, 'OL2M');
  assert.equal(pickEdition(editions, { language: 'en', mediaType: 'ebook' }).sourceKey, 'OL2M');
  assert.equal(pickEdition([editions[0]], { language: 'en', mediaType: 'ebook' }), null);
  assert.equal(rankEditions(editions, { language: 'en', mediaType: 'audiobook' })[0].sourceKey, 'OL3M');
});

test('a printing with no scan uses the ISBN image, then the work cover', async () => {
  const blank = summariseEdition({
    key: '/books/OL9M', title: 'The Hobbit', isbn_13: ['9780261102217'], languages: [{ key: '/languages/eng' }],
  });
  assert.equal(blank.coverUrl, '');
  const viaIsbn = await fillEditionCover(blank, {
    lookupIsbn: async () => 'https://covers.openlibrary.org/b/isbn/9780261102217-L.jpg',
    workCover: 'https://covers.openlibrary.org/b/id/9-L.jpg',
  });
  assert.equal(viaIsbn.coverSource, 'isbn');
  assert.match(viaIsbn.coverUrl, /isbn\/9780261102217/);
  const viaWork = await fillEditionCover({ ...blank, isbn: '' }, {
    lookupIsbn: async () => '',
    workCover: 'https://covers.openlibrary.org/b/id/9-L.jpg',
  });
  assert.equal(viaWork.coverSource, 'work');
  const own = { ...blank, coverUrl: 'https://covers.openlibrary.org/b/id/2-L.jpg', coverSource: 'edition' };
  const ranked = rankEditions([viaWork, own], { language: 'en', mediaType: 'ebook' });
  assert.equal(ranked[0].coverSource, 'edition');
  assert.equal(ranked[1].coverSource, 'work');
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

test('a tagged file is proposed from the catalogue, not left as a filename guess', async () => {
  const { proposeMatch } = await import('../server/propose.js');
  const proposal = await proposeMatch(
    { title: 'Misery', author: 'Stephen King', source: 'epub', confidence: 0.92 },
    {
      search: async () => [{ foreignId: 'OL1W', title: 'Misery', authorName: 'Stephen King', authorKey: 'OL1A', coverUrl: '', releaseDate: null, overview: '' }],
      editions: async () => [{ sourceKey: 'OL9M', title: 'Misery', publisher: 'Viking', year: '1987', language: 'en', isbn: '9780670813025', coverUrl: 'https://covers.openlibrary.org/b/id/1-L.jpg', pages: 310, publishDate: '1987', format: 'Hardcover', narrator: '', duration: '' }],
    },
  );
  assert.equal(proposal.title, 'Misery');
  assert.equal(proposal.authorName, 'Stephen King');
  assert.equal(proposal.high, true);
  assert.equal(proposal.edition.publisher, 'Viking');
  const none = await proposeMatch({ title: '', author: '' }, { search: async () => [], editions: async () => [] });
  assert.equal(none, null);
});

test('Calibre stays off until it is explicitly enabled', async () => {
  const { calibreConfig } = await import('../server/calibre.js');
  const config = calibreConfig({ calibreEnabled: 'false', calibreUrl: '', calibreUser: '', calibrePassword: '', calibreLibrary: '' });
  assert.equal(config.enabled, false);
});
