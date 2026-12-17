import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-migrate-hardcover-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';
process.env.HARDCOVER_API_TOKEN = 'test-hardcover-token';

const { run, get, now } = await import('../server/db.js');
const { migrateLibraryToHardcover } = await import('../server/migrate-hardcover.js');

const realFetch = globalThis.fetch;
const NOW = '2025-01-01T00:00:00.000Z';
let works = [];
let isbnRows = [];

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

globalThis.fetch = async (_url, options) => {
  assert.equal(options.headers.Authorization, 'Bearer test-hardcover-token');
  const body = JSON.parse(options.body);
  if (body.query.includes('ShelfarrAuthorWorks')) {
    return json({
      data: {
        contributions: works.map((book) => ({
          contribution: 'Author',
          book: {
            description: '',
            release_date: '2020-01-01',
            release_year: 2020,
            canonical_id: null,
            is_partial_book: false,
            ...book,
          },
        })),
      },
    });
  }
  if (body.query.includes('ShelfarrEditionsByIsbn')) {
    return json({ data: { editions: isbnRows } });
  }
  throw new Error(`Unexpected Hardcover query: ${body.query}`);
};

beforeEach(() => {
  run('DELETE FROM book_files');
  run('DELETE FROM queue');
  run('DELETE FROM history');
  run('DELETE FROM blocklist');
  run('DELETE FROM books');
  run('DELETE FROM authors');
  works = [];
  isbnRows = [];
});

after(() => {
  globalThis.fetch = realFetch;
  delete process.env.HARDCOVER_API_TOKEN;
});

function addAuthor(foreignId = 'hc-1', name = 'Test Author') {
  return Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, added_at) VALUES(?,?,?,?)',
    foreignId, name, name, NOW
  ).lastInsertRowid);
}

function addBook(authorId, fields = {}) {
  const title = fields.title || 'Test Book';
  const row = {
    foreign_id: 'OL-1',
    sort_title: title.toLowerCase(),
    release_date: null,
    overview: '',
    cover_url: '',
    monitored: 1,
    status: 'wanted',
    added_at: NOW,
    series: '',
    series_index: '',
    series_ref: '',
    series_checked: 0,
    cover_checked: 0,
    publisher: '',
    page_count: null,
    isbn: '',
    language: '',
    metadata_locked: 0,
    ...fields,
    title,
  };
  return Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview,
       cover_url, monitored, status, added_at, series, series_index, series_ref,
       series_checked, cover_checked, publisher, page_count, isbn, language, metadata_locked)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    authorId, row.foreign_id, row.title, row.sort_title, row.release_date, row.overview,
    row.cover_url, row.monitored, row.status, row.added_at, row.series, row.series_index,
    row.series_ref, row.series_checked, row.cover_checked, row.publisher, row.page_count,
    row.isbn, row.language, row.metadata_locked
  ).lastInsertRowid);
}

function addFile(bookId, filePath) {
  run(
    'INSERT INTO book_files(book_id, path, size, format, added_at) VALUES(?,?,?,?,?)',
    bookId, filePath, 100, 'epub', NOW
  );
}

test('exact duplicate rows merge and keep files and links on the Hardcover row', async () => {
  const authorId = addAuthor();
  works = [{ id: 101, title: 'The Lord of the Rings' }];
  const canonical = addBook(authorId, {
    foreign_id: 'hc-101',
    title: 'The Lord of the Rings',
    monitored: 0,
    status: 'wanted',
    added_at: '2024-01-01T00:00:00.000Z',
  });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'the lord of the rings',
    monitored: 1,
    status: 'available',
    added_at: '2025-01-01T00:00:00.000Z',
  });
  addFile(duplicate, '/books/duplicate.epub');
  run(
    `INSERT INTO queue(book_id, book_title, title, size, status, added_at, updated_at)
     VALUES(?,?,?,?,?,?,?)`,
    duplicate, 'The Lord of the Rings', 'Test release', 0, 'queued', NOW, NOW
  );
  run(
    'INSERT INTO history(book_id, event_type, title, created_at) VALUES(?,?,?,?)',
    duplicate, 'test', 'Duplicate history', NOW
  );
  run(
    'INSERT INTO blocklist(guid, book_id, title, created_at) VALUES(?,?,?,?)',
    'duplicate-guid', duplicate, 'Duplicate blocklist', NOW
  );

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 1);
  assert.equal(result.duplicates.updated, 0);
  assert.equal(result.duplicates.failed, 0);
  assert.equal(result.books.duplicates, 1);
  assert.equal(get('SELECT id FROM books WHERE id = ?', duplicate), undefined);

  const kept = get('SELECT * FROM books WHERE id = ?', canonical);
  assert.equal(kept.foreign_id, 'hc-101');
  assert.equal(kept.monitored, 1);
  assert.equal(kept.status, 'available');
  assert.equal(kept.added_at, '2024-01-01T00:00:00.000Z');

  const file = get('SELECT * FROM book_files');
  assert.equal(file.book_id, canonical);
  assert.equal(file.path, '/books/duplicate.epub');
  assert.equal(get('SELECT book_id FROM queue WHERE title = ?', 'Test release').book_id, canonical);
  assert.equal(
    get("SELECT book_id FROM history WHERE title = 'Duplicate history'").book_id,
    canonical
  );
  assert.equal(
    get("SELECT book_id FROM blocklist WHERE guid = 'duplicate-guid'").book_id,
    canonical
  );
});

test('a duplicate with a matching ISBN merges even when its title differs', async () => {
  const authorId = addAuthor();
  works = [{ id: 101, title: 'Dune' }];
  isbnRows = [{ book_id: 101, isbn_10: '', isbn_13: '9780441172719' }];
  const canonical = addBook(authorId, {
    foreign_id: 'hc-101',
    title: 'Dune',
  });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'A Different Local Title',
    isbn: '978-0-441-17271-9',
  });

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 1);
  assert.equal(result.duplicates.updated, 0);
  assert.equal(result.books.duplicates, 1);
  assert.equal(get('SELECT id FROM books WHERE id = ?', duplicate), undefined);
  assert.equal(get('SELECT title FROM books WHERE id = ?', canonical).title, 'Dune');
});

test('a duplicate with different language copies Hardcover metadata and stays', async () => {
  const authorId = addAuthor();
  works = [{ id: 101, title: 'Dune' }];
  const canonical = addBook(authorId, {
    foreign_id: 'hc-101',
    title: 'Dune',
    overview: 'Hardcover overview',
    cover_url: 'https://img.test/hc-dune.jpg',
    release_date: '1965-08-01',
    series: 'Dune',
    series_index: '1',
    series_ref: 'hc-7',
    cover_checked: 2,
    publisher: 'Ace',
    page_count: 412,
    isbn: '9780441172719',
    language: 'en',
  });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'Dune',
    overview: 'Old Open Library overview',
    cover_url: 'https://img.test/old-dune.jpg',
    release_date: '1990-01-01',
    series: 'Old series',
    series_index: '9',
    publisher: 'Old publisher',
    page_count: 100,
    isbn: '0000000000',
    language: 'fr',
  });

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 0);
  assert.equal(result.duplicates.updated, 1);
  assert.ok(get('SELECT id FROM books WHERE id = ?', canonical));
  const kept = get('SELECT * FROM books WHERE id = ?', duplicate);
  assert.ok(kept);
  assert.equal(kept.foreign_id, 'OL-1');
  assert.equal(kept.overview, 'Hardcover overview');
  assert.equal(kept.cover_url, 'https://img.test/hc-dune.jpg');
  assert.equal(kept.release_date, '1965-08-01');
  assert.equal(kept.series, 'Dune');
  assert.equal(kept.series_index, '1');
  assert.equal(kept.series_ref, 'hc-7');
  assert.equal(kept.series_checked, 1);
  assert.equal(kept.cover_checked, 2);
  assert.equal(kept.publisher, 'Ace');
  assert.equal(kept.page_count, 412);
  assert.equal(kept.isbn, '9780441172719');
  assert.equal(kept.language, 'en');
});

test('a metadata-locked duplicate is skipped and left unchanged', async () => {
  const authorId = addAuthor();
  works = [{ id: 101, title: 'Dune' }];
  addBook(authorId, { foreign_id: 'hc-101', title: 'Dune' });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'Dune',
    overview: 'Locked overview',
    metadata_locked: 1,
  });
  addFile(duplicate, '/books/locked.epub');

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 0);
  assert.equal(result.duplicates.updated, 0);
  assert.equal(result.duplicates.skippedLocked, 1);
  const kept = get('SELECT * FROM books WHERE id = ?', duplicate);
  assert.ok(kept);
  assert.equal(kept.foreign_id, 'OL-1');
  assert.equal(kept.overview, 'Locked overview');
  assert.equal(kept.metadata_locked, 1);
  assert.equal(get('SELECT book_id FROM book_files').book_id, duplicate);
});

test('a loose duplicate match is skipped and reported', async () => {
  const authorId = addAuthor();
  works = [{ id: 101, title: 'The Complete History of Middle-earth' }];
  addBook(authorId, {
    foreign_id: 'hc-101',
    title: 'The Complete History of Middle-earth',
  });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'The Complete History of Middle-earth, Vol. 2 (The History of Middle-earth, Vols. 6-9)',
    overview: 'Old duplicate data',
  });

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 0);
  assert.equal(result.duplicates.updated, 0);
  assert.equal(result.duplicates.skippedLoose, 1);
  assert.equal(result.looseSamples.length, 1);
  assert.match(result.looseSamples[0].duplicate, /Vol\. 2/);
  const kept = get('SELECT * FROM books WHERE id = ?', duplicate);
  assert.ok(kept);
  assert.equal(kept.foreign_id, 'OL-1');
  assert.equal(kept.overview, 'Old duplicate data');
});

test('a study guide is skipped instead of merging into the novel', async () => {
  const authorId = addAuthor();
  works = [{ id: 101, title: 'The Return of the King' }];
  addBook(authorId, { foreign_id: 'hc-101', title: 'The Return of the King' });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'Return of the King (SparkNotes Literature Guide)',
    overview: 'Study guide notes',
  });

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 0);
  assert.equal(result.duplicates.updated, 0);
  assert.equal(result.duplicates.skippedLoose, 1);
  const kept = get('SELECT * FROM books WHERE id = ?', duplicate);
  assert.ok(kept);
  assert.equal(kept.overview, 'Study guide notes');
});

test('split parts and numbered volumes are skipped instead of merging', async () => {
  const authorId = addAuthor();
  works = [
    { id: 101, title: 'Dune' },
    { id: 102, title: 'The Book of Lost Tales [1/2]' },
  ];
  addBook(authorId, { foreign_id: 'hc-101', title: 'Dune' });
  addBook(authorId, { foreign_id: 'hc-102', title: 'The Book of Lost Tales [1/2]' });
  const part = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'Dune (Part 2)',
    overview: 'Part two only',
  });
  const splitTale = addBook(authorId, {
    foreign_id: 'OL-2',
    title: 'The Book of Lost Tales [2/2]',
    overview: 'Second half only',
  });

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 2);
  assert.equal(result.duplicates.merged, 0);
  assert.equal(result.duplicates.updated, 0);
  assert.equal(result.duplicates.skippedLoose, 2);
  assert.equal(result.books.duplicates, 2);
  assert.equal(get('SELECT overview FROM books WHERE id = ?', part).overview, 'Part two only');
  assert.equal(get('SELECT overview FROM books WHERE id = ?', splitTale).overview, 'Second half only');
});

test('file conflicts copy metadata but keep both files on their own rows', async () => {
  const authorId = addAuthor();
  works = [{ id: 101, title: 'Dune' }];
  const canonical = addBook(authorId, {
    foreign_id: 'hc-101',
    title: 'Dune',
    overview: 'Hardcover overview',
    cover_url: 'https://img.test/hc-dune.jpg',
    language: 'en',
  });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'Dune',
    overview: 'Old Open Library overview',
    language: 'en',
  });
  addFile(canonical, '/books/canonical-dune.epub');
  addFile(duplicate, '/books/duplicate-dune.epub');

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 0);
  assert.equal(result.duplicates.updated, 1);
  assert.ok(get('SELECT id FROM books WHERE id = ?', canonical));
  const kept = get('SELECT * FROM books WHERE id = ?', duplicate);
  assert.ok(kept);
  assert.equal(kept.foreign_id, 'OL-1');
  assert.equal(kept.overview, 'Hardcover overview');
  assert.equal(kept.cover_url, 'https://img.test/hc-dune.jpg');

  const files = Object.fromEntries(
    ['/books/canonical-dune.epub', '/books/duplicate-dune.epub'].map((filePath) => [
      filePath,
      get('SELECT book_id FROM book_files WHERE path = ?', filePath).book_id,
    ])
  );
  assert.equal(files['/books/canonical-dune.epub'], canonical);
  assert.equal(files['/books/duplicate-dune.epub'], duplicate);
});

test('apostrophe differences do not stop a duplicate merge', async () => {
  const authorId = addAuthor();
  works = [{ id: 440524, title: "Don't Look Back", release_date: '2014-01-01' }];
  const canonical = addBook(authorId, {
    foreign_id: 'hc-440524',
    title: "Don't Look Back",
    language: 'en',
  });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'Dont Look Back',
  });

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 1);
  assert.equal(result.duplicates.skippedLoose, 0);
  assert.equal(get('SELECT id FROM books WHERE id = ?', duplicate), undefined);
  assert.equal(get('SELECT title FROM books WHERE id = ?', canonical).title, "Don't Look Back");
});

test('a hyphen subtitle duplicate merges with the colon subtitle Hardcover work', async () => {
  const authorId = addAuthor();
  works = [
    { id: 3005130, title: 'Obsidian 1: Obsidian. Schattendunkel', release_date: '2011-11-29' },
    { id: 2798898, title: 'Obsidian - Schattendunkel: Obsidian 1', release_date: '2011-11-29' },
  ];
  const canonical = addBook(authorId, {
    foreign_id: 'hc-3005130',
    title: 'Obsidian 1: Obsidian. Schattendunkel',
    language: 'de',
  });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'Obsidian - Schattendunkel',
    language: 'de',
  });

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 1);
  assert.equal(result.duplicates.skippedLoose, 0);
  assert.equal(get('SELECT id FROM books WHERE id = ?', duplicate), undefined);
  assert.equal(get('SELECT foreign_id FROM books WHERE id = ?', canonical).foreign_id, 'hc-3005130');
});

test('a colon subtitle duplicate merges with a hyphen subtitle Hardcover work', async () => {
  const authorId = addAuthor();
  works = [{ id: 3005130, title: 'Obsidian 1 - Obsidian. Schattendunkel', release_date: '2011-11-29' }];
  const canonical = addBook(authorId, {
    foreign_id: 'hc-3005130',
    title: 'Obsidian 1 - Obsidian. Schattendunkel',
    language: 'de',
  });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'Obsidian: Schattendunkel',
    language: 'de',
  });

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 1);
  assert.equal(result.duplicates.skippedLoose, 0);
  assert.equal(get('SELECT id FROM books WHERE id = ?', duplicate), undefined);
  assert.equal(get('SELECT foreign_id FROM books WHERE id = ?', canonical).foreign_id, 'hc-3005130');
});

test('different titles with a colon or hyphen subtitle stay separate', async () => {
  const authorId = addAuthor();
  works = [{ id: 101, title: 'Dune: Messiah' }];
  addBook(authorId, { foreign_id: 'hc-101', title: 'Dune: Messiah' });
  const duplicate = addBook(authorId, {
    foreign_id: 'OL-1',
    title: 'Dune - Children of Dune',
    overview: 'Different book',
  });

  const result = await migrateLibraryToHardcover({ duplicatesOnly: true });

  assert.equal(result.duplicates.total, 1);
  assert.equal(result.duplicates.merged, 0);
  assert.equal(result.duplicates.updated, 0);
  assert.equal(result.duplicates.skippedLoose, 1);
  assert.ok(get('SELECT id FROM books WHERE id = ?', duplicate));
  assert.equal(get('SELECT overview FROM books WHERE id = ?', duplicate).overview, 'Different book');
});
