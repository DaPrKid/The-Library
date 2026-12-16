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
import { bestCoveredEdition, pickEditionCover, searchBooks, simplerSearchTerms } from '../server/metadata.js';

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

const reply = (docs) => new Response(JSON.stringify({ docs }), {
  status: 200, headers: { 'content-type': 'application/json' },
});

const fierce = {
  key: '/works/OL25119741W', title: 'Fierce Conversations', author_name: ['Scott, Susan'], first_publish_year: 2011,
};

/** Runs `body` with fetch replaced, so no test touches the network. */
async function withFetch(fake, body) {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    return await body();
  } finally {
    globalThis.fetch = real;
  }
}

test('a search with a shop note in the title is asked again without the note', async () => {
  const asked = [];
  await withFetch(async (url) => {
    const q = new URL(url).searchParams.get('q');
    asked.push(q);
    // Open Library answers a query with "(Revised and Updated)" with an unrelated book.
    if (q.includes('revised') || q.includes('Revised')) {
      return reply([{ key: '/works/OL42823332W', title: 'A TOUR OF THE WORLD', author_name: ['Malik Mansab Khan'] }]);
    }
    return reply([fierce]);
  }, async () => {
    const results = await searchBooks('Fierce Conversations (Revised and Updated): Achieving Success at Work and in Life One Conversation at a Time');
    assert.equal(results[0]?.foreignId, 'OL25119741W');
    assert.equal(results[0]?.title, 'Fierce Conversations');
    assert.equal(results[0]?.authorName, 'Scott, Susan');
    assert.deepEqual(asked, [
      'Fierce Conversations (Revised and Updated): Achieving Success at Work and in Life One Conversation at a Time',
      'Fierce Conversations: Achieving Success at Work and in Life One Conversation at a Time',
    ]);
  });
});

test('a search whose first results fit the query is asked only once', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    return reply([{ key: '/works/OL1W', title: 'Sapiens', author_name: ['Yuval Noah Harari'] }]);
  }, async () => {
    const results = await searchBooks('Sapiens: A Brief History of Humankind');
    assert.equal(results[0]?.title, 'Sapiens');
    assert.equal(calls, 1);
  });
});

test('simpler search terms drop only the notes around a title', () => {
  assert.deepEqual(simplerSearchTerms('Fierce Conversations (Revised and Updated): Achieving Success at Work and in Life One Conversation at a Time'),
    ['Fierce Conversations: Achieving Success at Work and in Life One Conversation at a Time', 'Fierce Conversations']);
  assert.deepEqual(simplerSearchTerms('The Name of the Wind (The Kingkiller Chronicle, Book 1)'), ['The Name of the Wind']);
  assert.deepEqual(simplerSearchTerms('Dune'), []);
  assert.deepEqual(simplerSearchTerms(''), []);
});
