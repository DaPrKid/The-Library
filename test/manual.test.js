import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-manual-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const {
  guessFromPath, isbnFromPath, bookFromWork, applyManualImport, matchesSeriesVolume, lookupWork,
} = await import('../server/manual.js');
const { all, get, run, now } = await import('../server/db.js');

const root = path.join(dir, 'downloads');
const guess = (relative) => guessFromPath(path.join(root, relative), root);

test('reads the author from either side of the dash', () => {
  assert.deepEqual(guess('A Kingdom of Flesh and Fire - Jennifer L Armentrout.epub'),
    { title: 'A Kingdom of Flesh and Fire', author: 'Jennifer L Armentrout' });
  assert.deepEqual(guess('Brandon Sanderson - Mistborn.epub'),
    { title: 'Mistborn', author: 'Brandon Sanderson' });
});

test('drops the series segment release groups put between title and author', () => {
  const { title, author } = guess('A Soul of Ash and Blood - A Blood and Ash N - Jennifer L Armentrout.epub');
  assert.equal(author, 'Jennifer L Armentrout');
  assert.match(title, /^A Soul of Ash and Blood/);
});

test('falls back to the containing folders for Author/Title files', () => {
  assert.deepEqual(guess('J. R. R. Tolkien/The Fellowship of the Ring (1954)/book.epub'),
    { title: 'The Fellowship of the Ring', author: 'J. R. R. Tolkien' });
});

test('keeps a filename with no author in it as the title', () => {
  assert.deepEqual(guess('9780441013593.epub'), { title: '9780441013593', author: '' });
});

test('reads a dotted, all-lowercase scene name', () => {
  assert.deepEqual(guess('jennifer.l.armentrout.-.a.kingdom.of.flesh.and.fire.epub'),
    { title: 'a kingdom of flesh and fire', author: 'jennifer l armentrout' });
  assert.deepEqual(guess('brandon.sanderson.-.mistborn.epub'),
    { title: 'mistborn', author: 'brandon sanderson' });
});

test('a title cut short in the filename is found again with the last word as a prefix', async () => {
  const asked = [];
  const search = async (query) => {
    asked.push(query);
    if (!query.includes('Rept*')) return [];
    return [{
      foreignId: 'OL2729507W', title: 'The rooster trapped in the reptile room',
      authorName: 'Barry Gifford', authorKey: 'OL1A', releaseDate: '2003-01-01', coverUrl: '',
    }];
  };
  const result = await lookupWork({ title: 'The Rooster Trapped in the Rept', author: 'Barry Gifford' }, { search });
  assert.deepEqual(asked, ['The Rooster Trapped in the Rept Barry Gifford', 'The Rooster Trapped in the Rept* Barry Gifford']);
  assert.equal(result.matches[0]?.foreignId, 'OL2729507W');
  assert.ok(result.matches[0].score >= 8, 'the partial title scores as a confident match');
});

test('a summary of the book is not taken for the book itself', async () => {
  const search = async () => [
    {
      foreignId: 'OL-SUMMARY', title: "Summary of Susan Scott's Fierce Conversations by Swift Reads",
      authorName: 'Swift Reads', authorKey: 'OL-SUM-A', releaseDate: '2018-01-01', coverUrl: '',
    },
    {
      foreignId: 'OL-FIERCE-W', title: 'Fierce Conversations',
      authorName: 'Susan Scott', authorKey: 'OL-SUSAN-A', releaseDate: '2002-01-01', coverUrl: '',
    },
  ];
  const result = await lookupWork({ title: 'Fierce Conversations', author: 'Susan Scott' }, { search });
  assert.equal(result.matches[0]?.foreignId, 'OL-FIERCE-W');
  assert.equal(result.matches.some((match) => /summary/i.test(match.title)), false);
});

test('names a cut-short series download by its volume', () => {
  const book = { series: 'Series of Unfortunate Events', series_index: '4', author_name: 'Lemony Snicket' };
  assert.equal(matchesSeriesVolume(
    'Snicket,_Lemony_-_A_Series_of_Unfortunate_Events_04_-_The_Miserable_Mill.mobi', book), true);
  assert.equal(matchesSeriesVolume('A Series of Unfortunate Events 4- The Mi - Snicket_ Lemony.epub', book), true);
  // A different volume, a different author, or no series at all is not a match.
  assert.equal(matchesSeriesVolume('Snicket, Lemony - A Series of Unfortunate Events 05 - The Austere Academy', book), false);
  assert.equal(matchesSeriesVolume('A Series of Unfortunate Events 04 - The Miserable Mill - Another Author', book), false);
  assert.equal(matchesSeriesVolume('The Miserable Mill - Lemony Snicket', book), false);
});

test('finds an ISBN sitting in a filename', () => {
  assert.equal(isbnFromPath(path.join(root, '9780441013593.epub')), '9780441013593');
  assert.equal(isbnFromPath(path.join(root, 'jennifer l armentrout - a kingdom (2020).epub')), '');
});

const details = {
  title: 'A Kingdom of Flesh and Fire', overview: 'A description.', releaseDate: '2020-09-01',
  coverUrl: '', series: '', seriesIndex: '', seriesRef: '',
};

// No network in tests: the work record, the printing and the catalogue are stubs.
const stub = {
  workDetails: async () => details,
  workEdition: async () => ({ publisher: 'Blue Box Press', pageCount: 571, isbn: '9781952457000', language: 'en' }),
  catalogue: async () => ({ entries: new Map() }),
  coverResolver: async () => ({ changed: false }),
};

test('the same book imported from two Open Library records lands on one row', async () => {
  const first = await bookFromWork(
    { foreignId: 'OL9001W', title: details.title, author: 'Jennifer L. Armentrout', authorKey: 'OL9001A' },
    path.join(root, 'one.epub'), stub
  );
  const second = await bookFromWork(
    { foreignId: 'OL9002W', title: details.title, author: 'Jennifer L. Armentrout' },
    path.join(root, 'two.m4b'), stub
  );

  assert.ok(first && second);
  assert.equal(second.id, first.id);
  assert.equal(all('SELECT id FROM books WHERE title = ?', details.title).length, 1);
  assert.equal(all("SELECT id FROM authors WHERE name = 'Jennifer L. Armentrout'").length, 1);
});

test('importing a file files it under the book and marks it available', async () => {
  const book = get('SELECT * FROM books WHERE title = ?', details.title);
  const source = path.join(root, 'incoming', 'A Kingdom of Flesh and Fire.epub');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'not really an epub');

  const result = await applyManualImport({ path: source, bookId: book.id });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(result.path), true);
  assert.equal(fs.existsSync(source), false, 'the download is moved, not copied');
  assert.equal(get('SELECT status FROM books WHERE id = ?', book.id).status, 'available');
});

test('a folder of tracks imports as one audiobook', async () => {
  // A second book by the same author, seeded directly so the ISBN on the stub
  // printing cannot merge it into the first one.
  const author = get("SELECT * FROM authors WHERE name = 'Jennifer L. Armentrout'");
  const bookId = Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
       monitored, status, added_at, media_type) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    author.id, 'OL9003W', 'A Soul of Ash and Blood', 'a soul of ash and blood', '2023-08-15', '', '',
    1, 'wanted', now(), 'audiobook'
  ).lastInsertRowid);
  const book = { id: bookId };

  const folder = path.join(root, 'audiobook-src');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, '01 - Chapter One.mp3'), 'a');
  fs.writeFileSync(path.join(folder, '02 - Chapter Two.mp3'), 'b');

  const result = await applyManualImport({
    paths: [path.join(folder, '01 - Chapter One.mp3'), path.join(folder, '02 - Chapter Two.mp3')],
    bookId: book.id,
  });

  assert.equal(result.files, 2);
  assert.equal(all('SELECT id FROM book_files WHERE book_id = ?', book.id).length, 2);
  assert.equal(get('SELECT media_type FROM books WHERE id = ?', book.id).media_type, 'audiobook');
});
