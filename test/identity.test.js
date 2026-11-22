import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-identity-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';
process.env.OPEN_LIBRARY_URL = 'http://127.0.0.1:9';

const {
  bioMatchesAuthor, namesAgree, titleIsPerson, titlesOverlap, trustedCatalogueIndexes,
} = await import('../server/identity.js');

const ZELDA_BIO = 'Zelda Fitzgerald was an American novelist, painter, writer, and socialite. Born in Montgomery, Alabama, to a wealthy Southern family, she became locally famous for her beauty and high spirits.';

const ANNA = {
  known: ['Beautiful Chains'],
  itunes: ['Beautiful Chains', 'Twist Me', 'Capture Me', 'Molotov Obsession'],
  openLibrary: ['Molotov Obsession', 'Capture Me', 'Twist Me', 'White Nights'],
  stranger: ['Tender Is the Night', 'The Great Gatsby', 'Save Me the Waltz'],
};

test('a biography that names someone else is rejected', () => {
  assert.equal(bioMatchesAuthor('Anna Zaires', ZELDA_BIO), false);
  assert.equal(bioMatchesAuthor('Anna Zaires', 'Anna Zaires is a romance novelist.'), true);
  assert.equal(bioMatchesAuthor('Anna Zaires', ''), true);
  assert.equal(namesAgree('Anna Zaires', 'Anna Zaires'), true);
  assert.equal(namesAgree('Anna Zaires', 'Zelda Fitzgerald'), false);
  assert.equal(namesAgree('Anna Zaires', 'Dima Zales, Anna Zaires'), false);
  assert.equal(titleIsPerson('Anna Zaires', 'Zelda Fitzgerald'), false);
  assert.equal(titleIsPerson('Anna Zaires', 'Anna Zaires'), true);
});

test('an author id needs a known-work overlap, including across catalogues', () => {
  const catalogues = [
    { id: 'itunes', titles: ANNA.itunes },
    { id: 'openlibrary', titles: ANNA.openLibrary },
    { id: 'stranger', titles: ANNA.stranger },
  ];
  const trusted = trustedCatalogueIndexes(catalogues, ANNA.known);
  assert.equal(trusted.has(0), true);
  assert.equal(trusted.has(1), true);
  assert.equal(titlesOverlap(ANNA.known, ANNA.openLibrary), false);
  assert.equal(trusted.has(2), false);
});

test('wikipedia will not adopt the first unrelated hit', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('list=search')) {
      return Response.json({ query: { search: [{ title: 'Zelda Fitzgerald' }, { title: 'Martinique' }] } });
    }
    if (target.includes('/page/summary/')) {
      return Response.json({
        type: 'standard',
        title: 'Zelda Fitzgerald',
        extract: ZELDA_BIO,
        originalimage: { source: 'https://example.test/zelda.jpg' },
      });
    }
    return real(url);
  };
  try {
    const { wikipediaAuthor } = await import('../server/sources.js');
    assert.equal(await wikipediaAuthor('Anna Zaires'), null);
  } finally {
    globalThis.fetch = real;
  }
});

test('refresh clears a mismatched bio and keeps only corroborated works', async () => {
  const { run, get, all } = await import('../server/db.js');
  const { refreshAuthorRecord, scrubMismatchedAuthor } = await import('../server/authorrefresh.js');
  const info = run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, added_at) VALUES(?,?,?,?,?,?,?)',
    'itunes-author-593202904', 'Anna Zaires', 'Zaires, Anna', ZELDA_BIO, 'https://example.test/zelda.jpg', 0, new Date().toISOString(),
  );
  const authorId = Number(info.lastInsertRowid);
  run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at) VALUES(?,?,?,?,?,?,?)',
    authorId, 'itunes-6469043766', 'Beautiful Chains', 'beautiful chains', 1, 'wanted', new Date().toISOString(),
  );
  assert.equal(scrubMismatchedAuthor(authorId), true);
  assert.equal(get('SELECT description, image_url FROM authors WHERE id = ?', authorId).description, '');
  assert.equal(get('SELECT image_url FROM authors WHERE id = ?', authorId).image_url, '');

  run("UPDATE authors SET description = ?, image_url = ? WHERE id = ?", ZELDA_BIO, 'https://example.test/zelda.jpg', authorId);
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('wikipedia.org')) {
      return Response.json({ query: { search: [{ title: 'Zelda Fitzgerald' }] } });
    }
    throw new Error(`unexpected ${target}`);
  };
  try {
    const result = await refreshAuthorRecord(authorId, {
      enrich: false,
      bibliography: async () => ({
        olKey: '',
        sources: ['itunes', 'audible'],
        works: [
          {
            foreignId: 'itunes-1', title: 'Capture Me', sortTitle: 'capture me',
            series: '', seriesIndex: '', overview: 'A romance.', coverUrl: '', releaseDate: '2016-01-01',
          },
          {
            foreignId: 'audible-2', title: 'Beautiful Chains', sortTitle: 'beautiful chains',
            series: 'Molotov Betrothal Series', seriesIndex: '2', overview: 'Alina and Alexei.',
            coverUrl: 'https://example.test/chains.jpg', releaseDate: '2023-11-21', popularity: 4.5, pageCount: 246,
          },
        ],
      }),
    });
    assert.equal(result.found, 2);
    const author = get('SELECT description, image_url FROM authors WHERE id = ?', authorId);
    assert.equal(author.description, '');
    assert.equal(author.image_url, '');
    assert.equal(author.description.includes('Fitzgerald'), false);
    const titles = all('SELECT title, series, series_index FROM books WHERE author_id = ? ORDER BY title', authorId)
      .map((row) => `${row.title}|${row.series}|${row.series_index}`);
    assert.ok(titles.some((row) => row.startsWith('Beautiful Chains|Molotov Betrothal Series|2')));
    assert.ok(titles.some((row) => row.startsWith('Capture Me|')));
  } finally {
    globalThis.fetch = real;
  }
});
