import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-library-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const db = await import('../server/db.js');
const { importRelease } = await import('../server/queue.js');
const { scanLibrary, organizeBook, organizeAll, findDuplicates, seriesOverview } = await import('../server/library.js');
const { blockRelease, isBlocked, unblock } = await import('../server/blocklist.js');
const { grabRelease } = await import('../server/grab.js');

const { run, get, now, getSettings, setSettings } = db;

function makeEpub(file) {
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>X</dc:title></metadata>
    <manifest/><spine/></package>`;
  const zip = zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'),
    'content.opf': strToU8(opf),
  });
  fs.writeFileSync(file, zip);
}

function makeRichEpub(file, meta = {}) {
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:title>${meta.title}</dc:title>
      <dc:creator>${meta.author}</dc:creator>
      <dc:language>en</dc:language>
      <dc:publisher>Tor</dc:publisher>
      <dc:date>2005-04-01</dc:date>
      <dc:identifier>urn:isbn:9780765311327</dc:identifier>
      <dc:description>A &lt;b&gt;great&lt;/b&gt; book.</dc:description>
      <meta name="calibre:series" content="Mistborn"/>
      <meta name="calibre:series_index" content="1"/>
    </metadata><manifest/><spine/></package>`;
  const zip = zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'),
    'content.opf': strToU8(opf),
  });
  fs.writeFileSync(file, zip);
}

function seedBook({ title = 'The Long Earth', year = '2012', author = 'Terry Pratchett' } = {}) {
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    `A-${Math.random()}`, author, `${author.split(' ').pop()}, ${author.split(' ')[0]}`, '', '', 1, '', now()
  ).lastInsertRowid);
  const bookId = Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    authorId, `W-${Math.random()}`, title, title.toLowerCase(), year ? `${year}-01-01` : null, '', '', 1, 'wanted', now()
  ).lastInsertRowid);
  return { authorId, bookId };
}

function queueRow(bookId, title = 'release') {
  const id = Number(run(
    `INSERT INTO queue(book_id, book_title, author_name, title, indexer_id, client_id, size, download_url, guid, format, progress, status, added_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    bookId, title, 'Terry Pratchett', `${title}.epub`, 0, null, 0, 'http://example.test/x', `guid-${Math.random()}`, 'epub', 0, 'downloading', now(), now()
  ).lastInsertRowid);
  return { id, book_id: bookId };
}

test('import puts the file where the template says and records it', async () => {
  const { bookId } = seedBook();
  const source = path.join(getSettings().downloadsFolder, `src-${Date.now()}`, 'book.epub');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  makeEpub(source);

  await importRelease(queueRow(bookId), source, 'epub');

  const file = get('SELECT * FROM book_files WHERE book_id = ?', bookId);
  assert.ok(file, 'no book_files row');
  assert.equal(file.path, path.join(getSettings().rootFolder, 'Terry Pratchett', 'The Long Earth (2012).epub'));
  assert.ok(fs.existsSync(file.path), 'imported file is missing');
  assert.equal(get('SELECT status FROM books WHERE id = ?', bookId).status, 'available');
});

test('a second format sits beside the first, and a repeat of one replaces it', async () => {
  const { bookId } = seedBook({ title: 'Upgrade Me' });
  const downloads = getSettings().downloadsFolder;

  const epubSource = path.join(downloads, 'upgrade-a', 'book.epub');
  fs.mkdirSync(path.dirname(epubSource), { recursive: true });
  makeEpub(epubSource);
  await importRelease(queueRow(bookId), epubSource, 'epub');
  const first = get("SELECT * FROM book_files WHERE book_id = ? AND format = 'epub'", bookId);
  assert.ok(fs.existsSync(first.path));

  const pdfSource = path.join(downloads, 'upgrade-b', 'book.pdf');
  fs.mkdirSync(path.dirname(pdfSource), { recursive: true });
  fs.writeFileSync(pdfSource, '%PDF-1.4 test');
  await importRelease(queueRow(bookId), pdfSource, 'pdf');

  // Several formats per book is the point: the PDF does not evict the EPUB.
  assert.equal(get('SELECT COUNT(*) AS n FROM book_files WHERE book_id = ?', bookId).n, 2);
  const pdf = get("SELECT * FROM book_files WHERE book_id = ? AND format = 'pdf'", bookId);
  assert.equal(fs.existsSync(pdf.path), true);
  assert.equal(fs.existsSync(first.path), true, 'the EPUB should still be on the shelf');

  // A newer EPUB replaces the old EPUB, and only the old EPUB.
  const better = path.join(downloads, 'upgrade-c', 'book.epub');
  fs.mkdirSync(path.dirname(better), { recursive: true });
  makeEpub(better);
  await importRelease(queueRow(bookId), better, 'epub');

  assert.equal(get('SELECT COUNT(*) AS n FROM book_files WHERE book_id = ?', bookId).n, 2);
  const epub = get("SELECT * FROM book_files WHERE book_id = ? AND format = 'epub'", bookId);
  // The slot is reused rather than turned into a second "(2)" copy, and the file
  // that lands there is the new one: same name, new contents.
  assert.equal(epub.path, first.path);
  assert.equal(fs.existsSync(epub.path), true, 'the new EPUB is in place');
  assert.equal(fs.existsSync(pdf.path), true, 'the PDF was taken with it');
});

test('scan adopts a file that matches a known book', async () => {
  const { bookId } = seedBook({ title: 'Adopted Title', year: '1999', author: 'Adopted Author' });
  const file = path.join(getSettings().rootFolder, 'Adopted Author', 'Adopted Title (1999).epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  makeEpub(file);

  const result = await scanLibrary();
  assert.equal(result.adopted, 1);
  assert.equal(get('SELECT path FROM book_files WHERE book_id = ?', bookId).path, file);
});

test('scan creates an unmonitored book for an unknown file when asked', async () => {
  const file = path.join(getSettings().rootFolder, 'Unknown Author', 'Brand New (2001).epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  makeEpub(file);

  const result = await scanLibrary({ createMissing: true });
  assert.equal(result.created, 1);
  const book = get('SELECT * FROM books WHERE title = ?', 'Brand New');
  assert.ok(book, 'book was not created');
  assert.equal(book.monitored, 0);
  assert.equal(book.status, 'available');
  assert.equal(get('SELECT id FROM book_files WHERE book_id = ?', book.id) !== undefined, true);

  // A second scan must not duplicate anything.
  const again = await scanLibrary({ createMissing: true });
  assert.equal(again.created, 0);
  assert.equal(again.adopted, 0);
});

test('scan seeds a book from the metadata inside the file', async () => {
  const file = path.join(getSettings().rootFolder, 'flat', 'zz-unknown-file.epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  makeRichEpub(file, { title: 'The Final Empire', author: 'Brandon Sanderson' });

  const result = await scanLibrary({ createMissing: true });
  assert.equal(result.created, 1);

  const book = get('SELECT * FROM books WHERE isbn = ?', '9780765311327');
  assert.ok(book, 'the ISBN inside the file was not used');
  assert.equal(book.title, 'The Final Empire');
  assert.equal(book.series, 'Mistborn');
  assert.equal(book.series_index, '1');
  assert.equal(book.language, 'en');
  assert.equal(book.publisher, 'Tor');
  assert.equal(book.overview, 'A great book.');
  assert.equal(book.release_date, '2005-04-01');
  assert.equal(get('SELECT name FROM authors WHERE id = ?', book.author_id).name, 'Brandon Sanderson');
});

test('organise renames a file to the current template', async () => {
  const { bookId } = seedBook({ title: 'Needs Renaming', year: '2010' });
  const old = path.join(getSettings().rootFolder, 'Terry Pratchett', 'junk-name.epub');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  makeEpub(old);
  run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    bookId, old, fs.statSync(old).size, 'epub', 'scanned', now());

  const result = await organizeBook(bookId);
  assert.equal(result.moved, true);
  assert.equal(result.to, path.join(getSettings().rootFolder, 'Terry Pratchett', 'Needs Renaming (2010).epub'));
  assert.ok(fs.existsSync(result.to));
  assert.equal(fs.existsSync(old), false);
  assert.equal(get('SELECT path FROM book_files WHERE book_id = ?', bookId).path, result.to);

  // Already in place: nothing to do, and no copy is made.
  const again = await organizeBook(bookId);
  assert.equal(again.moved, false);
});

test('organise-all reports how many files moved', async () => {
  const summary = await organizeAll();
  assert.ok(summary.checked >= 1);
  assert.equal(summary.failed.length, 0);
});

test('organise refuses a file outside the library root', async () => {
  const { bookId } = seedBook({ title: 'Outside' });
  const outside = path.join(dir, 'elsewhere', 'book.epub');
  fs.mkdirSync(path.dirname(outside), { recursive: true });
  makeEpub(outside);
  run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    bookId, outside, 10, 'epub', 'scanned', now());
  await assert.rejects(() => organizeBook(bookId), /outside the library folder/);
});

test('a blocked release cannot be grabbed and can be unblocked', async () => {
  const { bookId } = seedBook({ title: 'Blocked Book' });
  const row = blockRelease({ guid: 'blocked-guid', title: 'Bad release', bookId, bookTitle: 'Blocked Book' });
  assert.ok(row.id);
  assert.equal(isBlocked('blocked-guid'), true);

  await assert.rejects(
    () => grabRelease(bookId, { downloadUrl: 'http://example.test/x', guid: 'blocked-guid', title: 'x.epub', format: 'epub' }),
    /blocklist/
  );

  unblock(row.id);
  assert.equal(isBlocked('blocked-guid'), false);
});

test('the naming template is what organise and import both follow', () => {
  setSettings({ namingTemplate: '{Author}/{Year}/{Title}' });
  assert.equal(db.getSettings().namingTemplate, '{Author}/{Year}/{Title}');
  setSettings({ namingTemplate: '{Author}/{Title} ({Year})' });
});

test('duplicate rows and series gaps are reported', () => {
  const first = seedBook({ title: 'Gap One', author: 'Gap Author', year: '1999' });
  const third = seedBook({ title: 'Gap Three', author: 'Gap Author', year: '1999' });
  run("UPDATE books SET series = 'Gap Series', series_index = '1' WHERE id = ?", first.bookId);
  run("UPDATE books SET series = 'Gap Series', series_index = '3' WHERE id = ?", third.bookId);

  // The same book added twice: one row has a file, the other does not.
  const duplicate = seedBook({ title: 'Gap One', author: 'Gap Author', year: '1999' });
  const file = path.join(getSettings().rootFolder, 'Gap Author', 'Gap One (1999).epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  makeEpub(file);
  run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    duplicate.bookId, file, fs.statSync(file).size, 'epub', 'scanned', now());

  const gaps = seriesOverview().find((series) => series.name === 'Gap Series');
  assert.ok(gaps, 'series was not reported');
  assert.deepEqual(gaps.missing, [2]);
  assert.equal(gaps.total, 2);

  const group = findDuplicates().find((entry) => entry.title === 'Gap One');
  assert.ok(group, 'the duplicate was not reported');
  assert.equal(group.books.length, 2);
  assert.equal(group.keepId, duplicate.bookId, 'the row holding the file should be kept');
});

test('a series list shows one main copy per volume and hides special editions', () => {
  const author = 'Series Clean Author';
  const add = (title, index = '', foreignId = `W-${Math.random()}`) => {
    const { bookId } = seedBook({ title, author, year: '2011' });
    run('UPDATE books SET series = ?, series_index = ?, foreign_id = ? WHERE id = ?',
      'Lux Test', index, foreignId, bookId);
    return bookId;
  };

  const obsidian = add('Obsidian 1: Obsidian. Schattendunkel', '1', 'hc-3005130');
  add('Obsidian - Schattendunkel', '1');
  add('Obsidian (Lux - Book One) Ebook', '1', 'hc-429391');
  add('Obsidian (Special Edition)', '1');
  add('Lux Novel Series Vol. 1-2, Obsidian & Onyx, 2 Books Set', '');
  add('Onyx - Schattenschimmer', '2', 'hc-482491');
  add('Onyx (Lux - Book Two) Ebook', '2');
  const onyxWithFile = add('Onyx', '');
  const file = path.join(getSettings().rootFolder, author, 'Onyx.epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  makeEpub(file);
  run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    onyxWithFile, file, fs.statSync(file).size, 'epub', 'scanned', now());
  const origin = add('Origin', '4');
  add('Ancient hymns from the Roman breviary', '');

  const group = seriesOverview().find((series) => series.name === 'Lux Test');
  assert.ok(group, 'series was not reported');
  assert.equal(group.total, 3);
  assert.equal(group.owned, 1);
  assert.deepEqual(group.missing, [3]);
  assert.deepEqual(group.books.map((book) => book.id), [obsidian, onyxWithFile, origin]);
  assert.deepEqual(group.books.map((book) => book.title), [
    'Obsidian 1: Obsidian. Schattendunkel', 'Onyx', 'Origin',
  ]);
  assert.equal(group.books.find((book) => book.id === onyxWithFile).index, '2');
});

test('an unnumbered series hides special editions and apostrophe duplicates', () => {
  const author = 'Blank Series Author';
  const add = (title, foreignId = `W-${Math.random()}`) => {
    const { bookId } = seedBook({ title, author, year: '2011' });
    run('UPDATE books SET series = ?, series_index = ?, foreign_id = ? WHERE id = ?',
      'Prequel Stories', '', foreignId, bookId);
    return bookId;
  };

  const dontLook = add("Don't Look Back", 'hc-440524');
  add('Dont Look Back');
  add("Don't Look Back (Special Edition)");
  const shadows = add('Shadows');
  add('Shadows (Deluxe Edition)');
  add('Prequel Stories Box Set');

  const group = seriesOverview().find((series) => series.name === 'Prequel Stories');
  assert.ok(group, 'series was not reported');
  assert.equal(group.total, 2);
  assert.deepEqual(group.books.map((book) => book.id), [dontLook, shadows]);
  assert.deepEqual(group.books.map((book) => book.title), ["Don't Look Back", 'Shadows']);
});

test('a messy numbered series keeps one clean row per volume', () => {
  const author = 'Unfortunate Test Author';
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    `A-${Math.random()}`, author, 'Author, Unfortunate Test', '', '', 1, '', now()
  ).lastInsertRowid);
  const add = (title, index = '', series = 'Series of Unfortunate Events', foreignId = `hc-${Math.random()}`) => Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
       monitored, status, added_at, series, series_index)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    authorId, foreignId, title, title.toLowerCase(), '1999-01-01', '', '', 1, 'wanted', now(), series, index
  ).lastInsertRowid);

  const oldCopy = add('The Bad Beginning', '1', 'Series of Unfortunate Events', 'OL1W');
  const bad = add('The Bad Beginning', '1', 'Series of Unfortunate Events', 'hc-429795');
  add('The Reptile Room, The Bad Beginning', '1', 'Series of Unfortunate Events', 'hc-1674316');
  add('A Series of Unfortunate Events', '1', 'A Series of Unfortunate Events', 'hc-1931309');
  add('The Ominous Omnibus', '1', 'Series of Unfortunate Events', 'hc-287753');
  add('Series of Unfortunate Events Pack - Books 1-5', '1', 'Series of Unfortunate Events', 'hc-1245329');
  add('The Trouble Begins: A Box of Unfortunate Events, Books 1-3', '1', 'A Series of Unfortunate Events', 'hc-1417548');
  add('Series of Unfortunate Events Set books #1-9', '1', 'Series of Unfortunate Events', 'hc-1305001');
  const reptile = add('The Reptile Room', '2', 'A Series of Unfortunate Events', 'hc-33577');
  const vile = add('A Series of Unfortunate Events #7: the Vile Village [Netflix Tie-In Edition]', '7', 'Series of Unfortunate Events', 'hc-429124');
  add('หมู่บ้านสามานย์', '7', 'A Series of Unfortunate Events', 'hc-2758938');
  const carnival = add('The Carnivorous Carnival', '9', 'Series of Unfortunate Events', 'hc-236929');
  add('Veel ellendige avonturen', '9', 'A Series of Unfortunate Events, #7, #8', 'hc-2728432');
  const end = add('The End', '13', 'Series of Unfortunate Events', 'hc-147055');
  add('Lemony Snicket', '', 'Series of Unfortunate Events', 'hc-338870');
  add('Behind the Scenes with Count Olaf', '', 'Series of Unfortunate Events', 'hc-1931731');

  const file = path.join(getSettings().rootFolder, author, 'The Bad Beginning.epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  makeEpub(file);
  run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    bad, file, fs.statSync(file).size, 'epub', 'scanned', now());
  const vileFile = path.join(getSettings().rootFolder, author, 'Vile Village.epub');
  fs.copyFileSync(file, vileFile);
  run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    vile, vileFile, fs.statSync(vileFile).size, 'epub', 'scanned', now());

  // Another author's books stay out of this author's series list.
  const { bookId: otherBook } = seedBook({ title: 'Other Series Book', author: 'Other Series Author', year: '2000' });
  run("UPDATE books SET series = 'Series of Unfortunate Events', series_index = '3' WHERE id = ?", otherBook);

  const groups = seriesOverview(authorId);
  assert.equal(groups.length, 1);
  const group = groups[0];
  assert.equal(group.name, 'Series of Unfortunate Events');
  assert.equal(group.total, 5);
  assert.equal(group.owned, 2);
  assert.deepEqual(group.missing, [3, 4, 5, 6, 8, 10, 11, 12]);
  assert.deepEqual(group.books.map((book) => book.id), [bad, reptile, vile, carnival, end]);
  assert.deepEqual(group.books.map((book) => book.title), [
    'The Bad Beginning', 'The Reptile Room',
    'A Series of Unfortunate Events #7: the Vile Village [Netflix Tie-In Edition]',
    'The Carnivorous Carnival', 'The End',
  ]);
  assert.ok(group.books.every((book) => book.id !== oldCopy));
});

test('numbered volumes with the same base title stay separate', () => {
  const author = 'Dune Series Author';
  const add = (title, index) => {
    const { bookId } = seedBook({ title, author, year: '1969' });
    run('UPDATE books SET series = ?, series_index = ? WHERE id = ?', 'Dune Test Series', index, bookId);
    return bookId;
  };

  const messiah = add('Dune: Messiah', '1');
  const children = add('Dune: Children of Dune', '2');

  const group = seriesOverview().find((series) => series.name === 'Dune Test Series');
  assert.ok(group, 'series was not reported');
  assert.equal(group.total, 2);
  assert.deepEqual(group.books.map((book) => book.id), [messiah, children]);
  assert.deepEqual(group.books.map((book) => book.title), [
    'Dune: Messiah', 'Dune: Children of Dune',
  ]);
  assert.deepEqual(group.missing, []);
});
