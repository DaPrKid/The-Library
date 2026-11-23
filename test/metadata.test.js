// Golden fixtures for the printing rules.
//
// These are shapes taken from Open Library for real books, because the rules they
// guard are the ones that quietly change every cover in a library: the first
// scan on a work record is often a photograph of the cloth boards, translations
// are catalogued more completely than the original, and a printing with no scan
// must never win. A rule change that breaks one of these fails here instead of
// on someone's shelf.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bestCoveredEdition, pickEditionCover } from '../server/metadata.js';

const cover = (id) => `https://covers.openlibrary.org/b/id/${id}-L.jpg`;

const english = (key, id, extra = {}) => ({
  key,
  languages: [{ key: '/languages/eng' }],
  covers: [id],
  ...extra,
});

// The Return of the King: the work's own cover list starts with the boards.
const tolkien = [
  {
    key: '/books/OL1M',
    languages: [{ key: '/languages/slv' }],
    publishers: ['Mladinska knjiga'],
    publish_date: '2003',
    number_of_pages: 500,
    isbn_13: ['9788611012345'],
    covers: [14921231],
  },
  english('/books/OL2M', 15244483, {
    publishers: ['HarperCollins Publishers'],
    publish_date: '2022',
    number_of_pages: 464,
    isbn_13: ['9780063270909'],
  }),
  english('/books/OL3M', 14627062, { publish_date: '1969', number_of_pages: 546 }),
  { key: '/books/OL4M', languages: [{ key: '/languages/pol' }], covers: [13915453] },
  // A printing with no scan must never be chosen, however complete it is.
  {
    key: '/books/OL5M',
    languages: [{ key: '/languages/eng' }],
    publishers: ['Unscanned Press'],
    publish_date: '2024',
    number_of_pages: 900,
    isbn_13: ['9780000000000'],
    covers: [0, -1],
  },
];

test('the jacket wins over the work-level cloth boards', () => {
  assert.equal(pickEditionCover(tolkien, 'en'), cover(15244483));
  assert.equal(bestCoveredEdition(tolkien, 'en').key, '/books/OL2M');
});

test('the book language outranks a fuller foreign record', () => {
  // The Slovenian printing has every field; the English one is still chosen.
  assert.equal(bestCoveredEdition(tolkien, 'en').key, '/books/OL2M');
});

test('a book in another language gets that language, not English', () => {
  assert.equal(pickEditionCover(tolkien, 'pl'), cover(13915453));
});

test('a book with no language yet defaults to English', () => {
  assert.equal(pickEditionCover(tolkien, ''), cover(15244483));
});

test('among equally complete printings, the newest wins', () => {
  const editions = [
    english('/books/OLD', 11, { publish_date: '1970', number_of_pages: 300, isbn_13: ['9780000000011'] }),
    english('/books/NEW', 22, { publish_date: '2022', number_of_pages: 300, isbn_13: ['9780000000022'] }),
  ];
  assert.equal(pickEditionCover(editions, 'en'), cover(22));
});

test('a work with no scanned printing reports no cover rather than a broken one', () => {
  const editions = [{ key: '/books/OL9M', covers: [0] }, { key: '/books/OL10M', covers: [] }];
  assert.equal(pickEditionCover(editions, 'en'), '');
  assert.equal(bestCoveredEdition(editions, 'en'), null);
});

test('an unknown language printing is preferred over a known foreign one', () => {
  const editions = [
    { key: '/books/FR', languages: [{ key: '/languages/fre' }], covers: [1] },
    { key: '/books/NONE', covers: [2] },
  ];
  assert.equal(bestCoveredEdition(editions, 'en').key, '/books/NONE');
});

test('a book with no editions at all is handled', () => {
  assert.equal(pickEditionCover([], 'en'), '');
  assert.equal(pickEditionCover(undefined, 'en'), '');
});
