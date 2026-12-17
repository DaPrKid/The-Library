import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-hardcover-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';
process.env.HARDCOVER_API_TOKEN = 'test-hardcover-token';

const {
  searchBooks, searchAuthors, getAuthorWorks, getWorkDetails, getWorkEdition,
  findAuthorKey, findWorkKey,
} = await import('../server/metadata.js');
const { clearHardcoverCache, hardcoverEditions } = await import('../server/hardcover.js');

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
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

before(() => clearHardcoverCache());
after(() => { delete process.env.HARDCOVER_API_TOKEN; });

test('book search uses Hardcover first and maps its hit shape', async () => {
  let seen;
  await withFetch(async (url, options) => {
    assert.equal(String(url), 'https://api.hardcover.app/v1/graphql');
    assert.equal(options.headers.Authorization, 'Bearer test-hardcover-token');
    seen = JSON.parse(options.body);
    return json({
      data: {
        search: {
          ids: [12],
          error: null,
          results: {
            hits: [{
              document: {
                id: '12',
                title: 'The Wild Robot',
                author_names: ['Peter Brown'],
                release_year: 2016,
                description: 'A robot learns to live on an island.',
                image: { url: 'https://img.test/wild-robot.jpg' },
              },
            }],
          },
        },
      },
    });
  }, async () => {
    const results = await searchBooks('The Wild Robot');
    assert.equal(seen.variables.query, 'The Wild Robot');
    assert.equal(seen.variables.queryType, 'Book');
    assert.deepEqual(results[0], {
      foreignId: 'hc-12',
      title: 'The Wild Robot',
      authorKey: '',
      authorName: 'Peter Brown',
      releaseDate: '2016-01-01',
      coverUrl: 'https://img.test/wild-robot.jpg',
      overview: 'A robot learns to live on an island.',
    });
  });
});

test('book search falls back to Open Library when Hardcover is unavailable', async () => {
  const hosts = [];
  await withFetch(async (url) => {
    const host = new URL(url).host;
    hosts.push(host);
    if (host === 'api.hardcover.app') return new Response('down', { status: 503 });
    return json({
      docs: [{
        key: '/works/OL1W',
        title: 'The Wild Robot',
        author_name: ['Peter Brown'],
        author_key: ['OL9A'],
        first_publish_year: 2016,
        cover_i: 123,
      }],
    });
  }, async () => {
    const results = await searchBooks('The Wild Robot');
    assert.equal(results[0].foreignId, 'OL1W');
    assert.equal(results[0].title, 'The Wild Robot');
    assert.deepEqual(hosts, ['api.hardcover.app', 'openlibrary.org']);
  });
});

test('author search maps Hardcover authors and falls back when needed', async () => {
  await withFetch(async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.variables.queryType, 'Author');
    return json({
      data: {
        search: {
          results: {
            hits: [{
              document: {
                id: '5',
                name: 'Peter Brown',
                bio: 'Author and illustrator.',
                books_count: 80,
                image: 'https://img.test/peter.jpg',
              },
            }],
          },
        },
      },
    });
  }, async () => {
    const results = await searchAuthors('Peter Brown');
    assert.equal(results[0].foreignId, 'hc-5');
    assert.equal(results[0].sortName, 'Brown, Peter');
    assert.equal(results[0].description, 'Author and illustrator.');
    assert.equal(results[0].workCount, 80);
    assert.equal(results[0].imageUrl, 'https://img.test/peter.jpg');
  });
});

test('an hc- author bibliography comes from Hardcover contributions', async () => {
  let seen;
  await withFetch(async (_url, options) => {
    seen = JSON.parse(options.body);
    return json({
      data: {
        contributions: [
          {
            contribution: 'Author',
            book: {
              id: 101,
              title: 'The Wild Robot',
              description: 'A robot on an island.',
              release_date: '2016-04-05',
              canonical_id: null,
              is_partial_book: false,
              image: { url: 'https://img.test/robot.jpg' },
              featured_book_series: { position: 1, series: { id: 9, name: 'Wild Robot' } },
            },
          },
          { contribution: 'Narrator', book: { id: 102, title: 'Not Written Here' } },
          {
            contribution: 'Author',
            book: { id: 103, title: 'A Duplicate', canonical_id: 101, is_partial_book: false },
          },
          {
            contribution: null,
            book: {
              id: 104,
              title: 'The Wild Robot Escapes',
              release_year: 2018,
              canonical_id: null,
              is_partial_book: false,
            },
          },
        ],
      },
    });
  }, async () => {
    const works = await getAuthorWorks('hc-77');
    assert.equal(seen.variables.id, 77);
    assert.equal(seen.variables.limit, 100);
    assert.equal(seen.variables.offset, 0);
    assert.equal(works.length, 2);
    assert.equal(works[0].foreignId, 'hc-101');
    assert.equal(works[0].title, 'The Wild Robot');
    assert.equal(works[0].releaseDate, '2016-04-05');
    assert.equal(works[0].coverUrl, 'https://img.test/robot.jpg');
    assert.equal(works[0].series, 'Wild Robot');
    assert.equal(works[0].seriesIndex, '1');
    assert.equal(works[1].foreignId, 'hc-104');
    assert.equal(works[1].releaseDate, '2018-01-01');
  });
});

test('book details and edition share one Hardcover request', async () => {
  clearHardcoverCache();
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    return json({
      data: {
        books: [{
          id: 42,
          title: 'Dune',
          description: 'Arrakis and the spice.',
          release_date: '1965-08-01',
          release_year: 1965,
          pages: 412,
          image: { url: 'https://img.test/dune-book.jpg' },
          featured_book_series: { position: 1.0, series: { id: 7, name: 'Dune' } },
          contributions: [
            { contribution: 'Author', author: { id: 55, name: 'Frank Herbert' } },
          ],
          editions: [
            {
              id: 1,
              pages: 412,
              release_date: '1965-08-01',
              release_year: 1965,
              isbn_13: '9780441172719',
              reading_format_id: 1,
              publisher: { name: 'Ace' },
              language: { code2: 'en' },
              image: { url: 'https://img.test/dune-ace.jpg' },
            },
            {
              id: 2,
              pages: 300,
              release_date: '2020-01-01',
              isbn_13: '9780000000002',
              reading_format_id: 4,
              publisher: { name: 'Autre' },
              language: { code2: 'fr' },
              image: { url: 'https://img.test/dune-fr.jpg' },
            },
          ],
        }],
      },
    });
  }, async () => {
    const details = await getWorkDetails('hc-42');
    assert.equal(details.title, 'Dune');
    assert.equal(details.overview, 'Arrakis and the spice.');
    assert.equal(details.releaseDate, '1965-08-01');
    assert.equal(details.coverUrl, 'https://img.test/dune-book.jpg');
    assert.equal(details.series, 'Dune');
    assert.equal(details.seriesIndex, '1');
    assert.equal(details.seriesRef, 'hc-7');

    const edition = await getWorkEdition('hc-42', { language: 'en' });
    assert.equal(edition.publisher, 'Ace');
    assert.equal(edition.pageCount, 412);
    assert.equal(edition.isbn, '9780441172719');
    assert.equal(edition.language, 'en');
    assert.equal(edition.publishDate, '1965-08-01');
    assert.equal(edition.coverUrl, 'https://img.test/dune-ace.jpg');
    assert.equal(calls, 1);

    const list = await hardcoverEditions('hc-42');
    assert.equal(list.length, 2);
    assert.equal(list[0].isbn, '9780441172719');
    assert.equal(list[0].language, 'en');
  });
});

test('name lookups find Hardcover authors and works', async () => {
  clearHardcoverCache();
  await withFetch(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.variables.queryType === 'Author') {
      return json({
        data: { search: { results: { hits: [{ document: { id: '55', name: 'Frank Herbert' } }] } } },
      });
    }
    return json({
      data: {
        search: {
          results: {
            hits: [{
              document: {
                id: '66',
                title: 'Dune Messiah',
                author_names: ['Frank Herbert'],
                release_year: 1969,
              },
            }],
          },
        },
      },
    });
  }, async () => {
    assert.equal(await findAuthorKey('Frank Herbert'), 'hc-55');
    assert.equal(await findWorkKey('Dune Messiah', 'Frank Herbert'), 'hc-66');
  });
});
