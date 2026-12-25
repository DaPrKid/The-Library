import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-calibre-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';
const missingConverter = path.join(dir, 'missing-ebook-convert');
process.env.CALIBRE_CONVERTER = missingConverter;

const { all, get, run, now } = await import('../server/db.js');
const {
  convertBookFile, availableTargets, conversionTargets, conversionOverview,
  calibreAvailable, CALIBRE_OUTPUTS,
} = await import('../server/convert.js');

const booksDir = process.env.LIBRARY_PATH;
fs.mkdirSync(booksDir, { recursive: true });

const authorId = Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
  'author-terry', 'Terry Pratchett', 'Pratchett, Terry', '', '', 1, '', now()
).lastInsertRowid);

let counter = 0;
function addBook(title) {
  counter += 1;
  return Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at,
       series, series_index, isbn, language, publisher)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    authorId, `work-${counter}`, title, title.toLowerCase(), '2012-06-19',
    'A novel about stepping across worlds.', '', 1, 'available', now(),
    'The Long Earth', '1', '9780062068682', 'en', 'Doubleday'
  ).lastInsertRowid);
}

function makeEpub(file, title = 'The Long Earth') {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${title}</dc:title>
    <dc:creator>Terry Pratchett</dc:creator>
    <dc:language>en</dc:language>
    <dc:identifier id="bookid">urn:uuid:12345678-1234-1234-1234-123456789012</dc:identifier>
  </metadata>
  <manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`;
  const zip = zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OEBPS/content.opf': strToU8(opf),
    'OEBPS/ch1.xhtml': strToU8('<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>One</title></head><body><p>Hello from the EPUB.</p></body></html>'),
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zip);
}

function addEpubBook(title, fileName) {
  const bookId = addBook(title);
  const epubPath = path.join(booksDir, 'Terry Pratchett', fileName);
  makeEpub(epubPath, title);
  const info = run(
    'INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    bookId, epubPath, fs.statSync(epubPath).size, 'epub', 'test', now()
  );
  return { bookId, fileId: Number(info.lastInsertRowid), epubPath };
}

function writeFakeConverter(name = 'fake-ebook-convert.cjs') {
  const file = path.join(dir, name);
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const input = args[0];
const output = args[1];
if (process.env.FAKE_CALIBRE_FAIL === '1') {
  fs.writeFileSync(output, 'partial');
  console.error('simulated calibre failure');
  process.exit(3);
}
const data = fs.readFileSync(input);
fs.writeFileSync(output, Buffer.concat([Buffer.from('FAKE-CALIBRE\\n'), data]));
fs.writeFileSync(output + '.args.json', JSON.stringify(args.slice(2)));
`;
  fs.writeFileSync(file, script, { mode: 0o755 });
  return file;
}

after(() => {
  delete process.env.FAKE_CALIBRE_FAIL;
  process.env.CALIBRE_CONVERTER = missingConverter;
});

test('Calibre targets appear only when its converter exists', () => {
  process.env.CALIBRE_CONVERTER = missingConverter;
  assert.equal(calibreAvailable(), false);
  assert.deepEqual(CALIBRE_OUTPUTS, ['epub', 'mobi', 'azw3', 'pdf']);
  // The pure matrix stays free of machine state.
  assert.deepEqual(conversionTargets('epub'), ['txt', 'html', 'fb2']);
  assert.deepEqual(availableTargets('epub'), ['txt', 'html', 'fb2']);

  const fake = writeFakeConverter();
  process.env.CALIBRE_CONVERTER = fake;
  assert.equal(calibreAvailable(), true);
  assert.deepEqual(availableTargets('epub'), ['txt', 'html', 'fb2', 'mobi', 'azw3', 'pdf']);
  assert.deepEqual(availableTargets('m4b'), [], 'audiobook containers are not sent to Calibre');
  assert.deepEqual(conversionTargets('epub'), ['txt', 'html', 'fb2'], 'the pure matrix is unchanged');
});

test('Calibre converts an EPUB to MOBI and the new file joins the book', async () => {
  const fake = writeFakeConverter('fake-success.cjs');
  process.env.CALIBRE_CONVERTER = fake;
  const { bookId, fileId, epubPath } = addEpubBook('The Long Earth', 'The Long Earth (2012).epub');
  const originalBytes = fs.readFileSync(epubPath);

  const before = conversionOverview();
  const offered = before.files.find((entry) => entry.fileId === fileId);
  assert.ok(offered.targets.includes('mobi'), 'the overview offers MOBI while Calibre is available');
  assert.ok(offered.targets.includes('pdf'));

  const result = await convertBookFile(bookId, { fileId, target: 'mobi' });
  assert.equal(result.ok, true);
  assert.equal(result.from, 'epub');
  assert.equal(result.format, 'mobi');
  assert.ok(fs.existsSync(result.path));
  assert.ok(result.size > 0);
  assert.match(fs.readFileSync(result.path, 'utf8'), /^FAKE-CALIBRE/);
  assert.deepEqual(fs.readFileSync(epubPath), originalBytes, 'the source file is never changed');

  const row = get('SELECT * FROM book_files WHERE id = ?', result.fileId);
  assert.equal(row.format, 'mobi');
  assert.equal(row.quality, 'converted');
  assert.ok(all("SELECT id FROM history WHERE event_type = 'converted' AND book_id = ?", bookId).length >= 1);

  const flags = JSON.parse(fs.readFileSync(`${result.path}.args.json`, 'utf8'));
  assert.ok(flags.includes('--title'));
  assert.ok(flags.includes('The Long Earth'));
  assert.ok(flags.includes('--authors'));
  assert.ok(flags.includes('Terry Pratchett'));
  assert.ok(flags.includes('--series'));
  assert.ok(flags.includes('The Long Earth'));

  const after = conversionOverview();
  const same = after.files.find((entry) => entry.fileId === fileId);
  assert.ok(!same.targets.includes('mobi'), 'MOBI is no longer offered once the book has it');
  assert.ok(same.targets.includes('pdf'));
});

test('asking for a Calibre-only format without Calibre says why', async () => {
  process.env.CALIBRE_CONVERTER = missingConverter;
  const { bookId, fileId, epubPath } = addEpubBook('The Long War', 'The Long War (2013).epub');
  await assert.rejects(
    () => convertBookFile(bookId, { fileId, target: 'mobi' }),
    (err) => {
      assert.equal(err.status, 400);
      assert.match(err.message, /Calibre \(ebook-convert\) is not installed/);
      assert.match(err.message, /MOBI/);
      return true;
    }
  );
  const folder = path.dirname(epubPath);
  assert.equal(fs.existsSync(path.join(folder, 'The Long War (2013).mobi')), false);
  assert.equal(all("SELECT id FROM book_files WHERE book_id = ? AND format = 'mobi'", bookId).length, 0);
});

test('a failed Calibre run removes the partial file and keeps the error', async () => {
  const fake = writeFakeConverter('fake-fail.cjs');
  process.env.CALIBRE_CONVERTER = fake;
  process.env.FAKE_CALIBRE_FAIL = '1';
  try {
    const { bookId, fileId, epubPath } = addEpubBook('The Long Mars', 'The Long Mars (2014).epub');
    await assert.rejects(
      () => convertBookFile(bookId, { fileId, target: 'pdf' }),
      (err) => {
        assert.match(err.message, /Calibre could not convert to PDF/);
        assert.match(err.message, /simulated calibre failure/);
        return true;
      }
    );
    const folder = path.dirname(epubPath);
    assert.equal(fs.existsSync(path.join(folder, 'The Long Mars (2014).pdf')), false,
      'the partial output is removed after a failure');
    assert.equal(all("SELECT id FROM book_files WHERE book_id = ? AND format = 'pdf'", bookId).length, 0);
  } finally {
    delete process.env.FAKE_CALIBRE_FAIL;
  }
});
