import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, zlibSync, unzipSync, strToU8, strFromU8 } from 'fflate';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-convert-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { run, now } = await import('../server/db.js');
const { convertBookFile, conversionTargets, conversionOverview, sanitizeBlocks } = await import('../server/convert.js');
const { readEmbeddedMetadata } = await import('../server/formats.js');
const { readEpubMetadata } = await import('../server/epub.js');
const { mobiBuffer, azw3Buffer, hybridBuffer } = await import('./helpers/mobi.js');
const { readPdfContent } = await import('../server/pdfread.js');

const booksDir = process.env.LIBRARY_PATH;
fs.mkdirSync(booksDir, { recursive: true });

const authorId = Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
  'author-terry', 'Terry Pratchett', 'Pratchett, Terry', '', '', 1, '', now()
).lastInsertRowid);

let counter = 0;
function addBook(title, extra = {}) {
  counter += 1;
  return Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at,
       series, series_index, isbn, language, publisher)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    authorId, `work-${counter}`, title, title.toLowerCase(), '2012-06-19',
    extra.overview ?? 'A novel about stepping across worlds.', '', 1, 'available', now(),
    extra.series ?? 'The Long Earth', extra.seriesIndex ?? '1', '9780062068682', 'en', 'Doubleday'
  ).lastInsertRowid);
}

function addFile(bookId, name, content, format) {
  const full = path.join(booksDir, 'Terry Pratchett', name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  const info = run(
    'INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    bookId, full, fs.statSync(full).size, format, 'test', now()
  );
  return { id: Number(info.lastInsertRowid), path: full, format };
}

function makeEpub(file, { title = 'The Long Earth', author = 'Terry Pratchett', body = '<p>Hello from the EPUB.</p>' } = {}) {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${title}</dc:title>
    <dc:creator>${author}</dc:creator>
    <dc:language>en</dc:language>
    <dc:identifier id="bookid">urn:uuid:12345678-1234-1234-1234-123456789012</dc:identifier>
    <meta name="calibre:series" content="The Long Earth"/>
    <meta name="calibre:series_index" content="1"/>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`;
  const zip = zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OEBPS/content.opf': strToU8(opf),
    'OEBPS/ch1.xhtml': strToU8(`<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>One</title><style>p{color:red}</style></head><body>${body}</body></html>`),
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zip);
}

const epubText = (file) => {
  const zip = unzipSync(new Uint8Array(fs.readFileSync(file)));
  return Object.entries(zip)
    .filter(([name]) => /\.x?html?$/i.test(name) && !name.includes('nav'))
    .map(([, data]) => strFromU8(data))
    .join('\n');
};

test('the conversion matrix names only supported targets and keeps clean paragraphs', () => {
  assert.deepEqual(conversionTargets('epub'), ['txt', 'html', 'fb2']);
  assert.ok(conversionTargets('mobi').includes('epub'));
  assert.deepEqual(conversionTargets('cbz'), ['epub']);
  assert.deepEqual(conversionTargets('pdf'), ['epub', 'txt', 'html', 'fb2']);
  assert.deepEqual(conversionTargets('azw3'), ['epub', 'txt', 'html', 'fb2']);

  const clean = sanitizeBlocks('<html><head><title>T</title><style>p{}</style></head><body><script>alert(1)</script><p>One &amp; two.</p><p>Three<br/>four</p></body></html>');
  assert.equal(clean, '<p>One &amp; two.</p>\n<p>Three four</p>');
  assert.equal(sanitizeBlocks('<table><tr><td>One</td><td>Two</td></tr></table>'), '<p>One Two</p>');
});

test('EPUB converts to TXT, HTML and FB2, and adds each file beside the original', async () => {
  const bookId = addBook('The Long Earth');
  const epubPath = path.join(booksDir, 'Terry Pratchett', 'The Long Earth (2012).epub');
  makeEpub(epubPath);
  const epubFile = addFile(bookId, 'The Long Earth (2012).epub', fs.readFileSync(epubPath), 'epub');
  const originalBytes = fs.readFileSync(epubPath);

  const txt = await convertBookFile(bookId, { fileId: epubFile.id, target: 'txt' });
  assert.equal(txt.format, 'txt');
  assert.ok(fs.existsSync(txt.path));
  const txtBody = fs.readFileSync(txt.path, 'utf8');
  assert.match(txtBody, /The Long Earth/);
  assert.match(txtBody, /Hello from the EPUB\./);
  assert.deepEqual(fs.readFileSync(epubPath), originalBytes, 'the source EPUB is unchanged');

  const html = await convertBookFile(bookId, { fileId: epubFile.id, target: 'html' });
  const htmlMeta = readEmbeddedMetadata(html.path);
  assert.equal(htmlMeta.title, 'The Long Earth');
  assert.equal(htmlMeta.author, 'Terry Pratchett');
  assert.equal(htmlMeta.series, 'The Long Earth');
  assert.match(fs.readFileSync(html.path, 'utf8'), /Hello from the EPUB\./);

  const fb2 = await convertBookFile(bookId, { fileId: epubFile.id, target: 'fb2' });
  const fb2Meta = readEmbeddedMetadata(fb2.path);
  assert.equal(fb2Meta.title, 'The Long Earth');
  assert.equal(fb2Meta.series, 'The Long Earth');
  assert.equal(fb2Meta.isbn, '9780062068682');
  assert.match(fs.readFileSync(fb2.path, 'utf8'), /Hello from the EPUB\./);

  await assert.rejects(
    () => convertBookFile(bookId, { fileId: epubFile.id, target: 'fb2' }),
    (err) => err.status === 409 && /already has a FB2 file/.test(err.message)
  );
});

test('FB2 converts back to a readable EPUB', async () => {
  const sourceBook = addBook('The Long Earth');
  const sourcePath = path.join(booksDir, 'Terry Pratchett', 'The Long Earth (2012).epub');
  makeEpub(sourcePath);
  const epubFile = addFile(sourceBook, 'The Long Earth (2012).epub', fs.readFileSync(sourcePath), 'epub');
  const fb2 = await convertBookFile(sourceBook, { fileId: epubFile.id, target: 'fb2' });

  const bookId = addBook('The Long Earth');
  const fb2File = addFile(bookId, 'The Long Earth (2012).fb2', fs.readFileSync(fb2.path), 'fb2');
  const epub = await convertBookFile(bookId, { fileId: fb2File.id, target: 'epub' });
  const meta = readEpubMetadata(epub.path);
  assert.equal(meta.title, 'The Long Earth');
  assert.equal(meta.author, 'Terry Pratchett');
  assert.equal(meta.series, 'The Long Earth');
  assert.match(epubText(epub.path), /Hello from the EPUB\./);
});

test('TXT and HTML sources convert to EPUB', async () => {
  const textBook = addBook('Plain Text Book', { series: '' });
  const txtFile = addFile(textBook, 'Plain Text Book (2012).txt', 'First paragraph.\n\nSecond paragraph.', 'txt');
  const fromTxt = await convertBookFile(textBook, { fileId: txtFile.id, target: 'epub' });
  const txtMeta = readEpubMetadata(fromTxt.path);
  assert.equal(txtMeta.title, 'Plain Text Book');
  const txtEpub = epubText(fromTxt.path);
  assert.match(txtEpub, /First paragraph\./);
  assert.match(txtEpub, /Second paragraph\./);

  const htmlBook = addBook('Web Page Book', { series: '' });
  const htmlFile = addFile(htmlBook, 'Web Page Book (2012).html', '<html><head><title>Old</title></head><body><h1>Heading</h1><p>Page text.</p></body></html>', 'html');
  const fromHtml = await convertBookFile(htmlBook, { fileId: htmlFile.id, target: 'epub' });
  assert.equal(readEpubMetadata(fromHtml.path).title, 'Web Page Book');
  assert.match(epubText(fromHtml.path), /Page text\./);
});

test('MOBI 6 converts to EPUB with its chapters', async () => {
  const bookId = addBook('Mobi Book');
  const source = mobiBuffer({
    title: 'Mobi Book', author: 'Terry Pratchett',
    textHtml: '<html><body><p>Hello MOBI world.</p><mbp:pagebreak/><p>Second chapter.</p></body></html>',
  });
  const mobiFile = addFile(bookId, 'Mobi Book (2012).mobi', source, 'mobi');
  const epub = await convertBookFile(bookId, { fileId: mobiFile.id, target: 'epub' });
  assert.equal(readEpubMetadata(epub.path).title, 'Mobi Book');
  const zip = unzipSync(new Uint8Array(fs.readFileSync(epub.path)));
  assert.ok(zip['OEBPS/ch1.xhtml'] && zip['OEBPS/ch2.xhtml'], 'one chapter file per page break');
  const text = epubText(epub.path);
  assert.match(text, /Hello MOBI world\./);
  assert.match(text, /Second chapter\./);
});

test('CBZ converts to an EPUB with one page per image', async () => {
  const bookId = addBook('Comic Book', { series: '' });
  const png = (marker) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(marker)]);
  const source = zipSync({ '01.png': png('page one'), '02.png': png('page two') });
  const cbzFile = addFile(bookId, 'Comic Book (2012).cbz', source, 'cbz');
  const epub = await convertBookFile(bookId, { fileId: cbzFile.id, target: 'epub' });
  assert.equal(readEpubMetadata(epub.path).title, 'Comic Book');
  const zip = unzipSync(new Uint8Array(fs.readFileSync(epub.path)));
  assert.ok(zip['OEBPS/images/page-1.png'] && zip['OEBPS/images/page-2.png']);
  assert.ok(zip['OEBPS/ch1.xhtml'] && zip['OEBPS/ch2.xhtml']);
  assert.match(strFromU8(zip['OEBPS/ch1.xhtml']), /images\/page-1\.png/);
});

test('unsupported conversions are refused without writing a file', async () => {
  const bookId = addBook('Unsupported Book');
  const txtFile = addFile(bookId, 'Unsupported Book (2012).txt', 'Just text.', 'txt');
  await assert.rejects(
    () => convertBookFile(bookId, { fileId: txtFile.id, target: 'pdf' }),
    (err) => err.status === 400 && /not supported/.test(err.message)
  );
  await assert.rejects(
    () => convertBookFile(bookId, { fileId: txtFile.id, target: 'mobi' }),
    (err) => err.status === 400 && /not supported/.test(err.message)
  );
  assert.equal(
    fs.readdirSync(path.dirname(txtFile.path)).filter((name) => name.startsWith('Unsupported Book')).length,
    1,
    'no converted file is written'
  );
});

function buildTextPdf({
  content = '', compress = false, filter = '',
  fontDict = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  extra = [], encrypt = false,
} = {}) {
  const stream = compress ? Buffer.from(zlibSync(strToU8(content))) : Buffer.from(content, 'latin1');
  const objects = [
    { body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>' },
    { body: fontDict },
    { stream, dict: filter ? `/Filter ${filter}` : compress ? '/Filter /FlateDecode' : '' },
    ...extra,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    if (object.stream) {
      pdf += `${index + 1} 0 obj\n<< /Length ${object.stream.length} ${object.dict} >>\nstream\n`;
      pdf += object.stream.toString('latin1');
      pdf += '\nendstream\nendobj\n';
    } else {
      pdf += `${index + 1} 0 obj\n${object.body}\nendobj\n`;
    }
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${encrypt ? ` /Encrypt ${objects.length + 1} 0 R` : ''} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

test('PDF converts to TXT and EPUB with its text layer', async () => {
  const bookId = addBook('PDF Book');
  const content = 'BT /F1 12 Tf 72 720 Td (The first line.) Tj 0 -16 Td (The second line.) Tj 0 -40 Td (A second paragraph.) Tj ET';
  const pdfFile = addFile(bookId, 'PDF Book (2012).pdf', buildTextPdf({ content }), 'pdf');

  const txt = await convertBookFile(bookId, { fileId: pdfFile.id, target: 'txt' });
  const body = fs.readFileSync(txt.path, 'utf8');
  assert.match(body, /The first line\. The second line\./);
  assert.match(body, /A second paragraph\./);

  const epub = await convertBookFile(bookId, { fileId: pdfFile.id, target: 'epub' });
  assert.equal(readEpubMetadata(epub.path).title, 'PDF Book');
  assert.match(epubText(epub.path), /A second paragraph\./);
});

test('PDF with a Flate stream and a ToUnicode map converts', async () => {
  const cmap = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    '2 beginbfchar',
    '<0001> <0048>',
    '<0002> <0069>',
    'endbfchar',
    'endcmap',
    'end end',
  ].join('\n');
  const pdf = buildTextPdf({
    content: 'BT /F1 12 Tf 72 720 Td <000100020001> Tj ET',
    compress: true,
    fontDict: '<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H /ToUnicode 6 0 R >>',
    extra: [{ stream: Buffer.from(cmap, 'latin1') }],
  });
  const bookId = addBook('Compressed PDF');
  const file = addFile(bookId, 'Compressed PDF (2012).pdf', pdf, 'pdf');
  const txt = await convertBookFile(bookId, { fileId: file.id, target: 'txt' });
  assert.match(fs.readFileSync(txt.path, 'utf8'), /HiH/);
});

test('PDF text keeps words apart across Td and Tm moves, and reads mixed CMap widths', () => {
  const spaced = path.join(dir, 'spaced.pdf');
  const content = [
    'BT /F1 12 Tf 72 720 Td (Hello) Tj 30 0 Td (world) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 72 600 Tm (Hel) Tj 1 0 0 1 90 600 Tm (lo) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 72 500 Tm (Hello) Tj 1 0 0 1 105 500 Tm (world) Tj ET',
  ].join('\n');
  fs.writeFileSync(spaced, buildTextPdf({ content }));
  const spacedHtml = readPdfContent(spaced).chapters[0].html;
  assert.match(spacedHtml, /<p>Hello world<\/p>/);
  assert.match(spacedHtml, /<p>Hello<\/p>/);
  assert.doesNotMatch(spacedHtml, /Helloworld|Hel lo/);

  const cmap = [
    '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
    '2 begincodespacerange', '<00> <7F>', '<8000> <FFFF>', 'endcodespacerange',
    '2 beginbfchar', '<41> <0041>', '<8140> <4E00>', 'endbfchar',
    'endcmap', 'end end',
  ].join('\n');
  const mixed = path.join(dir, 'mixed.pdf');
  fs.writeFileSync(mixed, buildTextPdf({
    content: 'BT /F1 12 Tf 72 720 Td <418140> Tj ET',
    fontDict: '<< /Type /Font /Subtype /Type0 /BaseFont /Mixed /Encoding /Identity-H /ToUnicode 6 0 R >>',
    extra: [{ stream: Buffer.from(cmap, 'latin1') }],
  }));
  assert.match(readPdfContent(mixed).chapters[0].html, /A\u4e00/);
});

test('EPUB with single-quoted OPF attributes and an encoded chapter path converts', async () => {
  const bookId = addBook('Quoted EPUB');
  const container = "<?xml version='1.0'?><container version='1.0' xmlns='urn:oasis:names:tc:opendocument:xmlns:container'><rootfiles><rootfile full-path='OEBPS/content.opf' media-type='application/oebps-package+xml'/></rootfiles></container>";
  const opf = `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Old</dc:title></metadata><manifest><item id='ch1' href='chapter%201.xhtml' media-type='application/xhtml+xml'/></manifest><spine><itemref idref='ch1'/></spine></package>`;
  const bytes = zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(container),
    'OEBPS/content.opf': strToU8(opf),
    'OEBPS/chapter 1.xhtml': strToU8('<html><body><p>Quoted chapter text.</p></body></html>'),
  });
  const file = addFile(bookId, 'Quoted EPUB (2012).epub', bytes, 'epub');
  const txt = await convertBookFile(bookId, { fileId: file.id, target: 'txt' });
  assert.match(fs.readFileSync(txt.path, 'utf8'), /Quoted chapter text\./);
});

test('PDF conversion gives clear errors for encrypted, scanned and unmapped files', async () => {
  const cases = [
    ['Encrypted PDF', { content: 'BT ET', encrypt: true }, /encrypted/],
    ['Scanned PDF', { content: 'q Q' }, /no extractable text/],
    ['Unmapped PDF', {
      content: 'BT /F1 12 Tf 72 720 Td <0001> Tj ET',
      fontDict: '<< /Type /Font /Subtype /Type0 /BaseFont /NoMap /Encoding /Identity-H >>',
    }, /fonts with no usable text map/],
    ['Filtered PDF', { content: 'BT ET', filter: '/ASCII85Decode' }, /stream filter \(ASCII85Decode\)/],
    ['Partial Map PDF', {
      content: 'BT /F1 12 Tf 72 720 Td <00010002> Tj ET',
      fontDict: '<< /Type /Font /Subtype /Type0 /BaseFont /Partial /Encoding /Identity-H /ToUnicode 6 0 R >>',
      extra: [{ stream: Buffer.from('begincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n1 beginbfchar\n<0001> <0048>\nendbfchar\nendcmap', 'latin1') }],
    }, /maps only some characters/],
  ];
  for (const [title, options, pattern] of cases) {
    const bookId = addBook(title);
    const file = addFile(bookId, `${title} (2012).pdf`, buildTextPdf(options), 'pdf');
    await assert.rejects(
      () => convertBookFile(bookId, { fileId: file.id, target: 'txt' }),
      (err) => pattern.test(err.message)
    );
    const kept = fs.readdirSync(path.dirname(file.path)).filter((name) => name.startsWith(`${title} (2012).`));
    assert.deepEqual(kept, [`${title} (2012).pdf`], 'no converted file is kept on error');
  }
});

const kf8Skeleton = '<html><head><title>KF8 Chapter</title></head><body><p></p></body></html>';
const kf8Fragment = { at: kf8Skeleton.indexOf('</p>'), text: 'New KF8 text.' };

test('AZW3 (KF8) converts to EPUB and TXT', async () => {
  const bookId = addBook('AZW3 Book');
  const bytes = azw3Buffer({
    title: 'AZW3 Book', author: 'Terry Pratchett',
    skeletons: [{ html: kf8Skeleton, fragments: [kf8Fragment] }],
  });
  const file = addFile(bookId, 'AZW3 Book (2012).azw3', bytes, 'azw3');

  const txt = await convertBookFile(bookId, { fileId: file.id, target: 'txt' });
  assert.match(fs.readFileSync(txt.path, 'utf8'), /New KF8 text\./);

  const epub = await convertBookFile(bookId, { fileId: file.id, target: 'epub' });
  assert.equal(readEpubMetadata(epub.path).title, 'AZW3 Book');
  const zip = unzipSync(new Uint8Array(fs.readFileSync(epub.path)));
  assert.match(strFromU8(zip['OEBPS/nav.xhtml']), /KF8 Chapter/);
  assert.match(epubText(epub.path), /New KF8 text\./);
});

test('hybrid MOBI/AZW3 reads the KF8 half, and falls back to MOBI 6 when it is damaged', async () => {
  const bookId = addBook('Hybrid Book');
  const good = hybridBuffer({
    title: 'Hybrid Book', mobiText: '<html><body><p>Old MOBI6 text.</p></body></html>',
    kf8: { skeletons: [{ html: kf8Skeleton, fragments: [kf8Fragment] }] },
  });
  const goodFile = addFile(bookId, 'Hybrid Book (2012).mobi', good, 'mobi');
  const txt = await convertBookFile(bookId, { fileId: goodFile.id, target: 'txt' });
  const goodText = fs.readFileSync(txt.path, 'utf8');
  assert.match(goodText, /New KF8 text\./);
  assert.doesNotMatch(goodText, /Old MOBI6 text\./);

  const book2 = addBook('Damaged Hybrid');
  const bad = hybridBuffer({
    title: 'Damaged Hybrid', mobiText: '<html><body><p>Fallback MOBI6 text.</p></body></html>',
    kf8: { damaged: 'fragment-index', skeletons: [{ html: kf8Skeleton, fragments: [kf8Fragment] }] },
  });
  const badFile = addFile(book2, 'Damaged Hybrid (2012).mobi', bad, 'mobi');
  const txt2 = await convertBookFile(book2, { fileId: badFile.id, target: 'txt' });
  assert.match(fs.readFileSync(txt2.path, 'utf8'), /Fallback MOBI6 text\./);
});

test('damaged or DRM-locked AZW3 files give clear errors', async () => {
  const bookId = addBook('Damaged AZW3');
  const file = addFile(bookId, 'Damaged AZW3 (2012).azw3', azw3Buffer({ damaged: 'fragment-index' }), 'azw3');
  await assert.rejects(
    () => convertBookFile(bookId, { fileId: file.id, target: 'txt' }),
    (err) => /AZW3 file cannot be converted/.test(err.message)
  );
  const missingBook = addBook('Missing Fragments');
  const missingFile = addFile(missingBook, 'Missing Fragments (2012).azw3', azw3Buffer({
    skeletons: [
      { html: kf8Skeleton, fragments: [kf8Fragment] },
      { html: kf8Skeleton, fragments: [kf8Fragment] },
    ],
    damaged: 'missing-fragments',
  }), 'azw3');
  await assert.rejects(
    () => convertBookFile(missingBook, { fileId: missingFile.id, target: 'txt' }),
    (err) => /AZW3 file cannot be converted/.test(err.message)
  );
  const drmBook = addBook('Locked AZW3');
  const drmFile = addFile(drmBook, 'Locked AZW3 (2012).azw3', azw3Buffer({ encryption: 2 }), 'azw3');
  await assert.rejects(
    () => convertBookFile(drmBook, { fileId: drmFile.id, target: 'txt' }),
    (err) => /DRM/.test(err.message)
  );
});

test('the conversions overview lists convertible files and recent activity', async () => {
  const book = addBook('Overview Book');
  const file = addFile(book, 'Overview Book (2012).txt', 'Hello overview.\n', 'txt');
  addFile(book, 'Overview Book (2012).html', '<p>Hello overview.</p>', 'html');

  const before = conversionOverview();
  const row = before.files.find((entry) => entry.bookId === book && entry.fileId === file.id);
  assert.deepEqual(row.targets, ['epub', 'fb2'], 'targets already on the book are left out');
  assert.equal(row.name, 'Overview Book (2012).txt');
  assert.ok(before.formats.txt >= 1, 'format counts include the file');

  await convertBookFile(book, { fileId: file.id, target: 'epub' });
  const after = conversionOverview();
  const same = after.files.find((entry) => entry.fileId === file.id);
  assert.deepEqual(same.targets, ['fb2'], 'a new EPUB is no longer offered');
  assert.ok(after.recent.some((entry) => entry.event_type === 'converted' && /Overview Book/.test(entry.message)));
});
