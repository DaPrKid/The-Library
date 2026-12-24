import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-metaedit-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';
delete process.env.HARDCOVER_API_TOKEN;
delete process.env.HARDCOVER_API_KEY;
delete process.env.GOOGLE_BOOKS_KEY;

const { setSettings } = await import('../server/db.js');
const {
  searchBookMetadata, metadataSources, splitTags, normalizeTags, parseBookIdentifier,
} = await import('../server/metaedit.js');

const json = (body) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

async function withFetch(fake, body) {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    return await body();
  } finally {
    globalThis.fetch = real;
  }
}

const book = {
  id: 1,
  foreign_id: 'OL1W',
  title: 'Dune',
  author_name: 'Frank Herbert',
  language: 'en',
};

test('tags are stored as a clean list', () => {
  assert.deepEqual(normalizeTags(['  Science fiction ', '', 'science fiction', 'Classic']), ['Science fiction', 'Classic']);
  assert.deepEqual(splitTags('fantasy, magic, Fantasy'), ['fantasy', 'magic']);
  assert.deepEqual(splitTags(['one', 'two']), ['one', 'two']);
  assert.deepEqual(splitTags(''), []);
});

test('source status shows which metadata sources have their key', () => {
  const sources = metadataSources();
  const byId = Object.fromEntries(sources.map((source) => [source.id, source]));
  assert.equal(byId.openlibrary.enabled, true);
  assert.equal(byId.openlibrary.hint, '');
  assert.ok(byId.openlibrary.identifiers.includes('asin'));
  assert.ok(byId.openlibrary.identifiers.includes('goodreads'));
  assert.equal(byId.hardcover.enabled, false);
  assert.match(byId.hardcover.hint, /Hardcover token/);
  assert.ok(byId.hardcover.identifiers.includes('isbn10'));
  assert.ok(byId.hardcover.identifiers.includes('goodreads'));
  assert.equal(byId.google.enabled, false);
  assert.match(byId.google.hint, /Google Books key/);
  assert.deepEqual(byId.google.identifiers, ['isbn10', 'isbn13']);
});

test('Open Library search returns every metadata field for a candidate', async () => {
  const seen = [];
  await withFetch(async (url) => {
    const text = String(url);
    seen.push(text);
    if (text.includes('/search.json')) {
      return json({
        docs: [{
          key: '/works/OL1W', title: 'Dune', author_name: ['Frank Herbert'], author_key: ['OL1A'],
          first_publish_year: 1965, cover_i: 11, subject: ['Science fiction', 'Deserts'],
        }],
      });
    }
    if (text.includes('/editions.json')) {
      return json({
        entries: [{
          key: '/books/OL1M', title: 'Dune', covers: [11],
          publishers: ['Chilton Books'], publish_date: '1965', number_of_pages: 412,
          isbn_13: ['9780441172719'], languages: [{ key: '/languages/eng' }],
        }],
      });
    }
    if (text.includes('/series/1.json')) return json({ name: 'Dune Chronicles' });
    if (text.includes('/works/OL1W.json')) {
      return json({
        title: 'Dune', description: 'Arrakis and the spice.', first_publish_date: '1965',
        series: [{ series: { key: '/series/1' }, position: '1' }], covers: [11],
      });
    }
    throw new Error(`unexpected ${text}`);
  }, async () => {
    const res = await searchBookMetadata(book, { title: 'Dune', author: 'Frank Herbert', sources: ['openlibrary'] });
    assert.equal(res.results.length, 1);
    const row = res.results[0];
    assert.equal(row.source, 'openlibrary');
    assert.equal(row.sourceLabel, 'Open Library');
    assert.equal(row.title, 'Dune');
    assert.equal(row.authorName, 'Frank Herbert');
    assert.equal(row.publisher, 'Chilton Books');
    assert.equal(row.pageCount, 412);
    assert.equal(row.isbn, '9780441172719');
    assert.equal(row.language, 'en');
    assert.equal(row.series, 'Dune Chronicles');
    assert.equal(row.seriesIndex, '1');
    assert.equal(row.overview, 'Arrakis and the spice.');
    assert.equal(row.releaseDate, '1965-01-01');
    assert.deepEqual(row.tags, ['Science fiction', 'Deserts']);
    assert.equal(row.current, true);
    assert.ok(seen.some((url) => /search\.json/.test(url) && url.includes('Dune')), 'searched by title and author');
  });
});

test('an ISBN is tried when the title search finds nothing', async () => {
  const queries = [];
  await withFetch(async (url) => {
    const text = String(url);
    if (text.includes('/search.json')) {
      const q = new URL(text).searchParams.get('q');
      queries.push(q);
      if (q.startsWith('isbn:')) {
        return json({ docs: [{ key: '/works/OL1W', title: 'Dune', author_name: ['Frank Herbert'], author_key: ['OL1A'] }] });
      }
      return json({ docs: [] });
    }
    if (text.includes('/editions.json')) return json({ entries: [] });
    if (text.includes('/works/OL1W.json')) return json({ title: 'Dune', covers: [] });
    throw new Error(`unexpected ${text}`);
  }, async () => {
    const res = await searchBookMetadata(book, {
      title: 'Wrong title', author: '', isbn: '978-0-441-17271-9', sources: ['openlibrary'],
    });
    assert.deepEqual(queries, ['Wrong title', 'isbn:9780441172719']);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].isbn, '');
  });
});

test('Google Books results map categories, identifiers and cover', async () => {
  setSettings({ googleBooksKey: 'test-google-key' });
  try {
    await withFetch(async (url) => {
      assert.match(String(url), /googleapis\.com\/books\/v1\/volumes/);
      assert.match(String(url), /key=test-google-key/);
      return json({
        items: [{
          id: 'abc',
          volumeInfo: {
            title: 'Dune', authors: ['Frank Herbert'], publishedDate: '1965-08-01',
            description: 'A desert planet.', publisher: 'Chilton', pageCount: 412,
            industryIdentifiers: [
              { type: 'ISBN_10', identifier: '0441172717' },
              { type: 'ISBN_13', identifier: '9780441172719' },
            ],
            language: 'en', categories: ['Fiction', 'Science Fiction'],
            imageLinks: { thumbnail: 'http://books.google.test/dune.jpg' },
          },
        }],
      });
    }, async () => {
      const res = await searchBookMetadata(book, { title: 'Dune', author: 'Frank Herbert', sources: ['google'] });
      assert.equal(res.results.length, 1);
      const row = res.results[0];
      assert.equal(row.source, 'google');
      assert.equal(row.sourceLabel, 'Google Books');
      assert.equal(row.foreignId, 'gb-abc');
      assert.equal(row.title, 'Dune');
      assert.equal(row.authorName, 'Frank Herbert');
      assert.equal(row.publisher, 'Chilton');
      assert.equal(row.pageCount, 412);
      assert.equal(row.isbn, '9780441172719');
      assert.equal(row.releaseDate, '1965-08-01');
      assert.deepEqual(row.tags, ['Fiction', 'Science Fiction']);
      assert.equal(row.coverUrl, 'https://books.google.test/dune.jpg');
      assert.equal(row.language, 'en');
    });
  } finally {
    setSettings({ googleBooksKey: '' });
  }
});

test('Hardcover search fills series and edition fields', async () => {
  process.env.HARDCOVER_API_TOKEN = 'test-hardcover';
  try {
    await withFetch(async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.variables.queryType) {
        return json({
          data: {
            search: {
              results: {
                hits: [{
                  document: {
                    id: '4242', title: 'Dune', author_names: ['Frank Herbert'],
                    release_year: 1965, image: { url: 'https://img.test/dune.jpg' },
                  },
                }],
              },
            },
          },
        });
      }
      return json({
        data: {
          books: [{
            id: 4242, title: 'Dune', description: 'Arrakis.', release_date: '1965-08-01',
            release_year: 1965, pages: 412, image: { url: 'https://img.test/dune.jpg' },
            featured_book_series: { position: 1, series: { id: 7, name: 'Dune' } },
            editions: [{
              id: 1, pages: 412, release_date: '1965-08-01', isbn_13: '9780441172719',
              reading_format_id: 1, publisher: { name: 'Chilton' }, language: { code2: 'en' },
              image: { url: 'https://img.test/dune-cover.jpg' },
            }],
          }],
        },
      });
    }, async () => {
      const res = await searchBookMetadata(book, { title: 'Dune', author: 'Frank Herbert', sources: ['hardcover'] });
      assert.equal(res.results.length, 1);
      const row = res.results[0];
      assert.equal(row.source, 'hardcover');
      assert.equal(row.sourceLabel, 'Hardcover');
      assert.equal(row.foreignId, 'hc-4242');
      assert.equal(row.publisher, 'Chilton');
      assert.equal(row.pageCount, 412);
      assert.equal(row.isbn, '9780441172719');
      assert.equal(row.language, 'en');
      assert.equal(row.series, 'Dune');
      assert.equal(row.seriesIndex, '1');
      assert.equal(row.overview, 'Arrakis.');
    });
  } finally {
    delete process.env.HARDCOVER_API_TOKEN;
  }
});

test('identifiers are recognised as ISBN-10, ISBN-13, ASIN or Goodreads ID', () => {
  assert.deepEqual(parseBookIdentifier('978-0-441-17271-9'), {
    type: 'isbn13', value: '9780441172719', label: 'ISBN-13',
  });
  assert.deepEqual(parseBookIdentifier('0-441-17271-7'), {
    type: 'isbn10', value: '0441172717', label: 'ISBN-10',
  });
  assert.deepEqual(parseBookIdentifier('B00B7N6K2U'), {
    type: 'asin', value: 'B00B7N6K2U', label: 'ASIN',
  });
  assert.deepEqual(parseBookIdentifier('asin: b00b7n6k2u'), {
    type: 'asin', value: 'B00B7N6K2U', label: 'ASIN',
  });
  assert.deepEqual(parseBookIdentifier('https://www.amazon.com/dp/B00B7N6K2U'), {
    type: 'asin', value: 'B00B7N6K2U', label: 'ASIN',
  });
  assert.deepEqual(parseBookIdentifier('6383507'), {
    type: 'goodreads', value: '6383507', label: 'Goodreads ID',
  });
  assert.deepEqual(parseBookIdentifier('goodreads: #6383507'), {
    type: 'goodreads', value: '6383507', label: 'Goodreads ID',
  });
  assert.deepEqual(parseBookIdentifier('https://www.goodreads.com/book/show/6383507-slow-reading'), {
    type: 'goodreads', value: '6383507', label: 'Goodreads ID',
  });
  assert.equal(parseBookIdentifier('not an id'), null);
  assert.equal(parseBookIdentifier(''), null);
});

test('Open Library searches by Goodreads ID, ASIN and ISBN-10', async () => {
  const queries = [];
  await withFetch(async (url) => {
    const text = String(url);
    if (text.includes('/search.json')) {
      queries.push(new URL(text).searchParams.get('q'));
      return json({
        docs: [{
          key: '/works/OL1W', title: 'Slow reading', author_name: ['John Miedema'],
          author_key: ['OL1A'], subject: ['Reading'],
        }],
      });
    }
    if (text.includes('/editions.json')) return json({ entries: [] });
    if (text.includes('/works/OL1W.json')) return json({ title: 'Slow reading', covers: [] });
    throw new Error(`unexpected ${text}`);
  }, async () => {
    let res = await searchBookMetadata(book, {
      identifier: 'https://www.goodreads.com/book/show/6383507-slow-reading', sources: ['openlibrary'],
    });
    assert.equal(queries.at(-1), 'id_goodreads:6383507');
    assert.equal(res.results.length, 1);
    assert.equal(res.query, 'goodreads:6383507');
    assert.equal(res.identifier?.type, 'goodreads');

    res = await searchBookMetadata(book, { identifier: 'B00B7N6K2U', sources: ['openlibrary'] });
    assert.equal(queries.at(-1), 'id_amazon:B00B7N6K2U');
    assert.equal(res.query, 'asin:B00B7N6K2U');
    assert.equal(res.identifier?.type, 'asin');

    res = await searchBookMetadata(book, { isbn: '0-441-17271-7', sources: ['openlibrary'] });
    assert.equal(queries.at(-1), 'isbn:0441172717');
    assert.equal(res.query, 'isbn:0441172717');
    assert.equal(res.identifier?.type, 'isbn10');
  });
});

test('Google Books searches ISBNs only and is skipped for other identifiers', async () => {
  setSettings({ googleBooksKey: 'test-google-key' });
  try {
    let calls = 0;
    await withFetch(async (url) => {
      calls += 1;
      assert.match(String(url), /googleapis\.com\/books\/v1\/volumes/);
      assert.equal(new URL(String(url)).searchParams.get('q'), 'isbn:0441172717');
      return json({
        items: [{
          id: 'abc',
          volumeInfo: {
            title: 'Dune', authors: ['Frank Herbert'],
            industryIdentifiers: [{ type: 'ISBN_13', identifier: '9780441172719' }],
          },
        }],
      });
    }, async () => {
      let res = await searchBookMetadata(book, { identifier: '6383507', sources: ['google'] });
      assert.equal(calls, 0, 'Google Books is not called for a Goodreads ID');
      assert.equal(res.results.length, 0);
      assert.equal(res.identifier?.type, 'goodreads');
      assert.equal(res.skipped?.length, 1);
      assert.equal(res.skipped[0].source, 'google');
      assert.match(res.skipped[0].reason, /ISBN-10 and ISBN-13 only/);

      res = await searchBookMetadata(book, { identifier: '0441172717', sources: ['google'] });
      assert.equal(calls, 1);
      assert.equal(res.results.length, 1);
      assert.equal(res.results[0].source, 'google');
    });
  } finally {
    setSettings({ googleBooksKey: '' });
  }
});

test('Hardcover looks up ASIN editions, Goodreads mappings and ISBN editions', async () => {
  process.env.HARDCOVER_API_TOKEN = 'test-hardcover';
  try {
    const bodies = [];
    await withFetch(async (_url, options) => {
      const body = JSON.parse(options.body);
      bodies.push(body);
      if (body.query.includes('ShelfarrEditionsByAsin')) {
        return json({ data: { editions: [{ book_id: 5001, asin: 'B00B7N6K2U' }] } });
      }
      if (body.query.includes('ShelfarrBookMappings')) {
        return json({ data: { book_mappings: [{ book_id: 5002, external_id: '6383507' }] } });
      }
      if (body.query.includes('ShelfarrEditionsByIsbn')) {
        return json({
          data: {
            editions: [{ book_id: 5003, isbn_13: '9780441172719', isbn_10: '0441172717' }],
          },
        });
      }
      if (body.query.includes('ShelfarrBook')) {
        const id = body.variables.id;
        const title = id === 5001 ? 'Dune ASIN' : id === 5002 ? 'Slow reading' : 'Dune ISBN';
        const isbn = id === 5002 ? '9780980200447' : '9780441172719';
        return json({
          data: {
            books: [{
              id, title, description: `${title} description`, release_date: '1965-08-01',
              release_year: 1965, pages: 412, image: { url: 'https://img.test/dune.jpg' },
              featured_book_series: { position: 1, series: { id: 7, name: 'Dune' } },
              book_series: [],
              editions: [{
                id: 1, pages: 412, release_date: '1965-08-01', isbn_13: isbn,
                reading_format_id: 1, publisher: { name: 'Chilton' }, language: { code2: 'en' },
                image: { url: 'https://img.test/cover.jpg' },
              }],
            }],
          },
        });
      }
      throw new Error(`unexpected Hardcover query: ${body.query.slice(0, 60)}`);
    }, async () => {
      let res = await searchBookMetadata(book, { identifier: 'B00B7N6K2U', sources: ['hardcover'] });
      assert.equal(res.results.length, 1);
      assert.equal(res.results[0].foreignId, 'hc-5001');
      assert.equal(res.results[0].title, 'Dune ASIN');
      assert.equal(res.identifier?.type, 'asin');
      const asinBody = bodies.find((entry) => entry.query.includes('ShelfarrEditionsByAsin'));
      assert.deepEqual(asinBody.variables, { asins: ['B00B7N6K2U'] });

      bodies.length = 0;
      res = await searchBookMetadata(book, {
        identifier: 'https://www.goodreads.com/book/show/6383507-slow-reading', sources: ['hardcover'],
      });
      assert.equal(res.results.length, 1);
      assert.equal(res.results[0].foreignId, 'hc-5002');
      assert.equal(res.results[0].title, 'Slow reading');
      const mappingBody = bodies.find((entry) => entry.query.includes('ShelfarrBookMappings'));
      assert.deepEqual(mappingBody.variables, { platformId: 1, externalIds: ['6383507'] });

      bodies.length = 0;
      res = await searchBookMetadata(book, { isbn: '0-441-17271-7', sources: ['hardcover'] });
      assert.equal(res.results.length, 1);
      assert.equal(res.results[0].foreignId, 'hc-5003');
      const isbnBody = bodies.find((entry) => entry.query.includes('ShelfarrEditionsByIsbn'));
      assert.deepEqual(isbnBody.variables, { isbns: ['0441172717'] });
    });
  } finally {
    delete process.env.HARDCOVER_API_TOKEN;
  }
});
