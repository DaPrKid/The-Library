import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-covers-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { run, get, now } = await import('../server/db.js');
const { pickEditionCover } = await import('../server/metadata.js');
const { resolveCover, repairCovers, coverForLanguage } = await import('../server/covers.js');

const cover = (id) => `https://covers.openlibrary.org/b/id/${id}-L.jpg`;

const authorId = Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
  'OL9A', 'J. R. R. Tolkien', 'Tolkien, J. R. R.', '', '', 1, '', now()
).lastInsertRowid);

const addBook = (foreignId, coverUrl = '', locked = false) => Number(run(
  `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
     monitored, status, added_at, metadata_locked) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  authorId, foreignId, 'The Return of the King', 'return of the king', '1955-01-01', '', coverUrl,
  1, 'wanted', now(), locked ? 1 : 0
).lastInsertRowid);

test('a known foreign jacket is not used for an English book', () => {
  assert.equal(coverForLanguage('https://covers.example/pt.jpg', 'pt', 'en'), '');
  assert.equal(coverForLanguage('https://covers.example/en.jpg', 'en', 'en'), 'https://covers.example/en.jpg');
  assert.equal(coverForLanguage('https://covers.example/unknown.jpg', '', 'en'), 'https://covers.example/unknown.jpg');
});

test('an English jacket wins over a Portuguese one for the same work', () => {
  const editions = [
    { title: 'Dia da Ceifa', covers: [11], languages: [{ key: '/languages/por' }], publishers: ['Presença'], publish_date: '2026' },
    { title: 'Threshing Day', covers: [22], languages: [{ key: '/languages/eng' }], publishers: ['Red Tower'], publish_date: '2023' },
  ];
  assert.equal(pickEditionCover(editions, 'en', 'Threshing Day'), cover(22));
  assert.equal(pickEditionCover(editions, '', 'Threshing Day'), cover(22));
});

test('an untitled language still prefers the edition named like the book', () => {
  const editions = [
    { title: 'Dia da Ceifa', covers: [11], publish_date: '2026' },
    { title: 'Threshing Day (Wing and Claw Collection)', covers: [22], publish_date: '2026' },
  ];
  assert.equal(pickEditionCover(editions, 'en', 'Threshing Day'), cover(22));
});

test('a cover comes from a printing in the book’s own language', () => {
  const editions = [
    { covers: [11], languages: [{ key: '/languages/spa' }], isbn_13: ['9788445000687'], publishers: ['Booket'], number_of_pages: 606, publish_date: '2012' },
    { covers: [22], languages: [{ key: '/languages/eng' }], publish_date: '1965' },
  ];
  assert.equal(pickEditionCover(editions, 'en'), cover(22));
});

test('a printing with no language recorded beats one known to be in another', () => {
  const editions = [
    { covers: [33], languages: [{ key: '/languages/fre' }], publish_date: '2019' },
    { covers: [44], publish_date: '1955' },
  ];
  assert.equal(pickEditionCover(editions, 'en'), cover(44));
});

test('the fullest printing wins, and the newest breaks a tie', () => {
  const editions = [
    { covers: [55], languages: [{ key: '/languages/eng' }], publish_date: '1965', number_of_pages: 546 },
    { covers: [66], languages: [{ key: '/languages/eng' }], publish_date: '2022', isbn_13: ['9780063270909'], publishers: ['HarperCollins'], number_of_pages: 464 },
    { covers: [77], languages: [{ key: '/languages/eng' }], publish_date: '2024' },
    { covers: [88], languages: [{ key: '/languages/eng' }], publish_date: '2023', isbn_13: ['9780000000001'], publishers: ['HarperCollins'], number_of_pages: 400 },
  ];
  // 66 and 88 have full records; 88 is newer, so it wins.
  assert.equal(pickEditionCover(editions, 'en'), cover(88));
});

test('printings without a scan are skipped, and no scan anywhere means no cover', () => {
  assert.equal(pickEditionCover([{ covers: [0, -1] }, { covers: [99] }], 'en'), cover(99));
  assert.equal(pickEditionCover([{ covers: [0] }], 'en'), '');
  assert.equal(pickEditionCover([], 'en'), '');
});

test('the designated edition replaces an upload-order scan of the binding', async () => {
  const id = addBook('OL27448W', cover(14625765));
  const result = await resolveCover(id, {
    workDetails: async () => ({ coverUrl: cover(8314542) }),
  });

  assert.equal(result.changed, true);
  const book = get('SELECT * FROM books WHERE id = ?', id);
  assert.equal(book.cover_url, cover(8314542));
  assert.equal(book.cover_checked, 1);
});

test('a pinned edition cover wins over the work’s designated edition', async () => {
  const id = addBook('OL27448W-pinned', cover(14625765));
  run('UPDATE books SET edition_key = ? WHERE id = ?', 'OL3404981M', id);
  run(`INSERT INTO book_editions(book_id, source_key, title, cover_url, created_at)
       VALUES(?,?,?,?,?)`, id, 'OL3404981M', '50th anniversary', cover(8314542), now());
  let asked = false;
  const result = await resolveCover(id, {
    workDetails: async () => { asked = true; return { coverUrl: cover(1) }; },
  });
  assert.equal(asked, false);
  assert.equal(get('SELECT cover_url FROM books WHERE id = ?', id).cover_url, cover(8314542));
  assert.equal(result.changed, true);
});

test('with no designated edition the existing cover is kept and not replaced by a guess', async () => {
  const id = addBook('OL27513W', cover(14627060));
  const result = await resolveCover(id, { workDetails: async () => ({ coverUrl: '' }) });
  assert.equal(result.changed, false);
  assert.equal(get('SELECT cover_url FROM books WHERE id = ?', id).cover_url, cover(14627060));
  assert.equal(get('SELECT cover_checked FROM books WHERE id = ?', id).cover_checked, 1);
});

test('installing the same cover twice is not reported as a change', async () => {
  const id = addBook('OL27513W-same', cover(15244480));
  const result = await resolveCover(id, { workDetails: async () => ({ coverUrl: cover(15244480) }) });
  assert.equal(result.changed, false);
});

test('a book edited by hand keeps its cover and is not looked up', async () => {
  const id = addBook('OL27479W', 'https://example.test/mine.jpg', true);
  let asked = false;
  const result = await resolveCover(id, {
    workDetails: async () => { asked = true; return { coverUrl: cover(1) }; },
  });

  assert.equal(result.reason, 'locked');
  assert.equal(asked, false);
  assert.equal(get('SELECT cover_url FROM books WHERE id = ?', id).cover_url, 'https://example.test/mine.jpg');
});

test('a cover chosen by hand is left alone even without the lock', async () => {
  const id = addBook('OL54321W', 'https://example.test/chosen.jpg');
  run('UPDATE books SET cover_checked = 2 WHERE id = ?', id);
  const result = await resolveCover(id, { workDetails: async () => ({ coverUrl: cover(7) }) });

  assert.equal(result.reason, 'by hand');
  assert.equal(get('SELECT cover_url FROM books WHERE id = ?', id).cover_url, 'https://example.test/chosen.jpg');
});

test('a failed lookup leaves the book queued', async () => {
  const id = addBook('OL12345W', cover(14627062));
  const result = await resolveCover(id, {
    workDetails: async () => null,
  });

  assert.equal(result.reason, 'lookup failed');
  assert.equal(get('SELECT cover_checked FROM books WHERE id = ?', id).cover_checked, 0);
});

test('an empty cover uses a title search before the work image', async () => {
  const searched = addBook('OL998W', '');
  await resolveCover(searched, {
    workDetails: async () => ({ coverUrl: '', workCoverUrl: cover(42) }),
    findCover: async () => cover(7),
  });
  assert.equal(get('SELECT cover_url FROM books WHERE id = ?', searched).cover_url, cover(7));

  const fromWork = addBook('OL999W', '');
  await resolveCover(fromWork, {
    workDetails: async () => ({ coverUrl: '', workCoverUrl: cover(42) }),
    findCover: async () => '',
  });
  assert.equal(get('SELECT cover_url FROM books WHERE id = ?', fromWork).cover_url, cover(42));
});

test('books with no Open Library work are left alone for good', async () => {
  const id = addBook('local-file-abc123', '');
  const result = await resolveCover(id, { findCover: async () => '' });
  assert.equal(result.reason, 'no work');
  assert.equal(get('SELECT cover_checked FROM books WHERE id = ?', id).cover_checked, 1);
});

test('the repair pass works through the unresolved books once', async () => {
  const first = addBook('OL111W', '');
  const second = addBook('OL222W', '');
  const seen = [];
  const summary = await repairCovers({
    budgetMs: 5000,
    resolve: async (id) => {
      seen.push(id);
      run('UPDATE books SET cover_checked = 1 WHERE id = ?', id);
      return { changed: true, reason: 'updated' };
    },
  });

  assert.ok(seen.includes(first) && seen.includes(second));
  assert.equal(new Set(seen).size, seen.length, 'no book is resolved twice in one pass');
  assert.equal(summary.checked, seen.length);
  assert.equal(summary.updated, seen.length);
});
