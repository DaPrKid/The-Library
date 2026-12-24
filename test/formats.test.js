import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { writeFb2Metadata, readFb2Metadata } from '../server/fb2.js';
import { writeHtmlMetadata, readHtmlMetadata } from '../server/html.js';
import { writePdfMetadata } from '../server/pdf.js';
import { writeCbzMetadata, readCbzImages } from '../server/cbz.js';
import { writeMobiMetadata, readMobiMetadata, readMobiContent, __testing as mobi } from '../server/mobi.js';
import { readPdfContent } from '../server/pdfread.js';
import { mobiBuffer, azw3Buffer, buildHeaderRecord, assemblePalmDb } from './helpers/mobi.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-formats-'));

const META = {
  title: 'The Long Earth',
  author: 'Terry Pratchett',
  series: 'The Long Earth',
  seriesIndex: '1',
  date: '2012-06-19',
  description: 'A novel about & <stepping> across worlds.',
  language: 'en',
  publisher: 'Doubleday',
  isbn: '9780062068682',
};

test('FB2 metadata rewrite drops a stale publisher block, and the reader accepts single quotes', () => {
  const file = path.join(dir, 'plain.fb2');
  fs.writeFileSync(file, `<?xml version="1.0"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><book-title>Old</book-title><date value='2012-01-01'/><sequence name='Saga' number='2'/></title-info><publish-info><publisher>Old Press</publisher><isbn>111</isbn></publish-info></description><body><section><p>Text</p></section></body></FictionBook>`);
  const before = readFb2Metadata(file);
  assert.equal(before.series, 'Saga');
  assert.equal(before.seriesIndex, '2');
  assert.equal(before.date, '2012-01-01');
  writeFb2Metadata(file, { title: 'New' });
  const xml = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(xml, /Old Press|publish-info/);
  const after = readFb2Metadata(file);
  assert.equal(after.publisher, '');
  assert.equal(after.isbn, '');
});

test('FB2 metadata is rewritten and read back, keeping document-info', () => {
  const file = path.join(dir, 'book.fb2');
  fs.writeFileSync(file, `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
<description>
<title-info><genre>sf</genre><author><first-name>Old</first-name><last-name>Writer</last-name></author><book-title>Old Title</book-title><lang>en</lang></title-info>
<document-info><id>keep-me</id><version>1.1</version></document-info>
<publish-info><publisher>Old Press</publisher><isbn>111</isbn></publish-info>
</description>
<body><section><title><p>One</p></title><p>Hello FB2</p></section></body>
</FictionBook>`);

  const cover = { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), mime: 'image/png' };
  const result = writeFb2Metadata(file, META, cover);
  assert.equal(result.embedded, true);
  for (const field of ['title', 'author', 'series', 'date', 'description', 'language', 'publisher', 'isbn', 'cover']) {
    assert.ok(result.fields.includes(field), `missing ${field}`);
  }
  writeFb2Metadata(file, META, cover);

  const xml = fs.readFileSync(file, 'utf8');
  assert.equal((xml.match(/<title-info>/g) || []).length, 1);
  assert.equal((xml.match(/<sequence\b/g) || []).length, 1);
  assert.match(xml, /<genre>sf<\/genre>/, 'the old genre is kept');
  assert.match(xml, /<id>keep-me<\/id>/, 'document-info is kept');
  assert.match(xml, /<binary id="cover\.png" content-type="image\/png">/);

  const read = readFb2Metadata(file);
  assert.equal(read.title, META.title);
  assert.equal(read.author, META.author);
  assert.equal(read.series, META.series);
  assert.equal(read.seriesIndex, '1');
  assert.equal(read.isbn, META.isbn);
  assert.equal(read.publisher, META.publisher);
  assert.equal(read.language, 'en');
  assert.equal(read.date, '2012-06-19');
  assert.equal(read.description, 'A novel about & <stepping> across worlds.');
});

test('HTML metadata replaces title and meta tags and keeps unrelated tags', () => {
  const file = path.join(dir, 'book.html');
  fs.writeFileSync(file, `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Old Title</title><meta name="author" content="Old Author"><meta name="viewport" content="width=device-width"></head><body><p>Hello</p></body></html>`);

  const result = writeHtmlMetadata(file, META, null);
  assert.equal(result.embedded, true);
  writeHtmlMetadata(file, META, null);
  const html = fs.readFileSync(file, 'utf8');
  assert.equal((html.match(/<title>/g) || []).length, 1);
  assert.equal((html.match(/name="author"/g) || []).length, 1);
  assert.match(html, /name="viewport" content="width=device-width"/);
  assert.match(html, /name="series" content="The Long Earth"/);
  assert.match(html, /name="series_index" content="1"/);

  const read = readHtmlMetadata(file);
  assert.equal(read.title, META.title);
  assert.equal(read.author, META.author);
  assert.equal(read.series, META.series);
  assert.equal(read.seriesIndex, '1');
  assert.equal(read.isbn, META.isbn);
  assert.equal(read.language, 'en');
});

const pdfHex = (text) => {
  const bytes = Buffer.from(`\uFEFF${text}`, 'utf16le');
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const first = bytes[i];
    bytes[i] = bytes[i + 1];
    bytes[i + 1] = first;
  }
  return `<${bytes.toString('hex').toUpperCase()}>`;
};

function makePdf(file, { encrypt = false } = {}) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [] /Count 0 >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((dict, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${dict}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${encrypt ? ` /Encrypt ${objects.length + 1} 0 R` : ''} >>\nstartxref\n${xref}\n%%EOF\n`;
  fs.writeFileSync(file, pdf, 'latin1');
  return { xref, size: Buffer.byteLength(pdf, 'latin1') };
}

test('PDF metadata is appended as an incremental update', () => {
  const file = path.join(dir, 'book.pdf');
  const { xref, size } = makePdf(file);
  const original = fs.readFileSync(file);
  const result = writePdfMetadata(file, META);
  assert.equal(result.embedded, true);
  for (const field of ['title', 'author', 'series', 'date', 'description']) {
    assert.ok(result.fields.includes(field), `missing ${field}`);
  }
  const buf = fs.readFileSync(file);
  assert.deepEqual(buf.subarray(0, size), original, 'existing bytes are untouched');
  const text = buf.toString('latin1');
  assert.ok(text.includes(`/Title ${pdfHex(META.title)}`));
  assert.ok(text.includes(`/Author ${pdfHex(META.author)}`));
  assert.ok(text.includes(`/Keywords ${pdfHex('The Long Earth #1, ISBN 9780062068682')}`));
  assert.match(text, /\/Size 4 \/Root 1 0 R \/Info 3 0 R \/Prev \d+/);
  assert.match(text, /startxref\n\d+\n%%EOF\n$/);

  // Writing again works on the file the first write produced.
  writePdfMetadata(file, { ...META, title: 'Second Title' });
  assert.ok(fs.readFileSync(file, 'latin1').includes(`/Title ${pdfHex('Second Title')}`));
});

test('PDF metadata uses the trailer size, follows /Prev, and ignores fake objects in stream text', () => {
  const file = path.join(dir, 'stream.pdf');
  const stream = Buffer.from('BT 1 0 Td\n9999999999 0 obj\nET', 'latin1');
  let pdf = '%PDF-1.4\n';
  const parts = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [] /Count 0 >>',
  ];
  const offsets = [];
  parts.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const streamOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `3 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream.toString('latin1')}\nendstream\nendobj\n`;
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 4\n0000000000 65535 f \n${[...offsets, streamOffset].map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const secondXref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 0\ntrailer\n<< /Size 4 /Prev ${xref} >>\nstartxref\n${secondXref}\n%%EOF\n`;
  fs.writeFileSync(file, pdf, 'latin1');
  writePdfMetadata(file, { title: 'Safe' });
  const text = fs.readFileSync(file, 'latin1');
  assert.match(text, /\/Size 5 \/Root 1 0 R \/Info 4 0 R \/Prev \d+/);
  assert.doesNotMatch(text, /10000000000|9999999999 0 R/);
});

test('PDF metadata refuses an encrypted file', () => {
  const file = path.join(dir, 'locked.pdf');
  makePdf(file, { encrypt: true });
  assert.throws(() => writePdfMetadata(file, META), /encrypted/);
});

test('CBZ metadata is written as ComicInfo.xml and pages stay intact', () => {
  const file = path.join(dir, 'comic.cbz');
  const pages = { '01.jpg': strToU8('page-one'), '02.png': strToU8('page-two') };
  fs.writeFileSync(file, zipSync(pages));
  const result = writeCbzMetadata(file, META);
  assert.equal(result.embedded, true);
  const zip = unzipSync(new Uint8Array(fs.readFileSync(file)));
  const info = strFromU8(zip['ComicInfo.xml']);
  assert.match(info, /<Title>The Long Earth<\/Title>/);
  assert.match(info, /<Series>The Long Earth<\/Series>/);
  assert.match(info, /<Number>1<\/Number>/);
  assert.match(info, /<Writer>Terry Pratchett<\/Writer>/);
  assert.match(info, /<PageCount>2<\/PageCount>/);
  assert.equal(strFromU8(zip['01.jpg']), 'page-one');
  assert.equal(readCbzImages(file).length, 2);
});

test('MOBI metadata is rewritten in place and read back', () => {
  const file = path.join(dir, 'book.mobi');
  const original = mobiBuffer({ title: 'Old Title', author: 'Old Author', slack: 512 });
  fs.writeFileSync(file, original);

  const before = readMobiMetadata(file);
  assert.equal(before.title, 'Old Title');
  assert.equal(before.author, 'Old Author');

  const result = writeMobiMetadata(file, META);
  assert.equal(result.embedded, true);
  for (const field of ['title', 'author', 'publisher', 'description', 'isbn', 'date', 'language']) {
    assert.ok(result.fields.includes(field), `missing ${field}`);
  }
  const after = fs.readFileSync(file);
  assert.equal(after.length, original.length, 'the block fits the record slack, so the file size stays the same');

  const read = readMobiMetadata(file);
  assert.equal(read.title, META.title);
  assert.equal(read.author, META.author);
  assert.equal(read.publisher, META.publisher);
  assert.equal(read.isbn, META.isbn);
  assert.equal(read.language, 'en');
  assert.equal(read.description, 'A novel about & across worlds.');

  // The text record is byte-identical after the rewrite.
  const pdbBefore = mobi.parsePalmDb(original);
  const pdbAfter = mobi.parsePalmDb(after);
  assert.deepEqual(pdbAfter.offsets, pdbBefore.offsets);
  assert.deepEqual(
    after.subarray(pdbAfter.offsets[1], pdbAfter.offsets[2]),
    original.subarray(pdbBefore.offsets[1], pdbBefore.offsets[2])
  );
});

test('MOBI 6 text stops before a cover record that follows it', () => {
  const text = Buffer.from('<html><body><p>Hello MOBI</p></body></html>', 'utf8');
  const header = buildHeaderRecord({
    title: 'Covered', author: 'Writer', textLength: text.length, textCount: 1, firstText: 1, lastText: 2, slack: 64,
  });
  const file = path.join(dir, 'covered.mobi');
  fs.writeFileSync(file, assemblePalmDb([header, text, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])]));
  assert.match(readMobiContent(file).html, /Hello MOBI/);
});

test('MOBI metadata that no longer fits rebuilds the record table', () => {
  const file = path.join(dir, 'grow.mobi');
  const original = mobiBuffer({ title: 'Old Title', author: 'Old Author', slack: 0 });
  fs.writeFileSync(file, original);
  const longDescription = 'Long description. '.repeat(900);
  const result = writeMobiMetadata(file, { ...META, description: longDescription });
  assert.equal(result.embedded, true);
  const after = fs.readFileSync(file);
  assert.ok(after.length > original.length, 'the record grew');
  const read = readMobiMetadata(file);
  assert.equal(read.title, META.title);
  assert.equal(read.description, longDescription.trim());
  const content = readMobiContent(file);
  assert.match(content.html, /Hello/);
  assert.equal(content.cover, null);
});

test('hybrid MOBI updates both the MOBI 6 and the KF8 header', () => {
  const file = path.join(dir, 'hybrid.mobi');
  fs.writeFileSync(file, mobiBuffer({ title: 'Old Title', author: 'Old Author', hybrid: true, slack: 128 }));
  writeMobiMetadata(file, META);
  const buf = fs.readFileSync(file);
  const pdb = mobi.parsePalmDb(buf);
  const kf8 = buf.subarray(pdb.offsets[3], pdb.offsets[4]);
  const info = mobi.headerInfo(kf8);
  const values = info.records.map((record) => [record.type, record.data.toString('utf8').replace(/\0+$/, '')]);
  assert.ok(values.some(([type, value]) => type === 100 && value === META.author));
  assert.ok(values.some(([type, value]) => type === 503 && value === META.title));
  assert.equal(readMobiMetadata(file).title, META.title);
});

test('standalone AZW3 (KF8) metadata is rewritten', () => {
  const file = path.join(dir, 'book.azw3');
  fs.writeFileSync(file, mobiBuffer({ title: 'Old Title', author: 'Old Author', version: 8 }));
  const result = writeMobiMetadata(file, { title: 'New AZW3 Title', author: 'New Author' });
  assert.equal(result.embedded, true);
  const read = readMobiMetadata(file);
  assert.equal(read.title, 'New AZW3 Title');
  assert.equal(read.author, 'New Author');
});

test('MOBI DRM is refused, and MOBI 6 text can be extracted', () => {
  const drm = path.join(dir, 'drm.mobi');
  const locked = Buffer.from(mobiBuffer({}));
  const pdb = mobi.parsePalmDb(locked);
  locked.writeUInt16BE(2, pdb.offsets[0] + 12);
  fs.writeFileSync(drm, locked);
  assert.throws(() => writeMobiMetadata(drm, META), /DRM/);
  assert.throws(() => readMobiContent(drm), /DRM/);

  const file = path.join(dir, 'text.mobi');
  fs.writeFileSync(file, mobiBuffer({ textHtml: '<html><body><p>Hello MOBI</p></body></html>' }));
  const content = readMobiContent(file);
  assert.match(content.html, /Hello MOBI/);

  assert.equal(mobi.palmDocDecompress(Buffer.from([0x03, 0x61, 0x62, 0x63, 0x80, 0x18])).toString(), 'abcabc');
  const compressed = path.join(dir, 'compressed.mobi');
  const encoded = Buffer.from([0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x05, 0x20, 0x4d, 0x4f, 0x42, 0x49]);
  fs.writeFileSync(compressed, mobiBuffer({
    textHtml: 'Hello MOBI', recordBytes: encoded, compression: 2,
  }));
  assert.equal(readMobiContent(compressed).html, 'Hello MOBI');
});

test('AZW3 (KF8) text is reassembled from skeleton and fragments', () => {
  const skeleton = '<html><head><title>KF8 Chapter</title></head><body><p></p></body></html>';
  const file = path.join(dir, 'text.azw3');
  fs.writeFileSync(file, azw3Buffer({
    skeletons: [{ html: skeleton, fragments: [{ at: skeleton.indexOf('</p>'), text: 'KF8 chapter one.' }] }],
  }));
  const content = readMobiContent(file);
  assert.equal(content.generation, 'kf8');
  assert.equal(content.documents.length, 1);
  assert.match(content.documents[0], /<title>KF8 Chapter<\/title>/);
  assert.match(content.documents[0], /<p>KF8 chapter one\.<\/p>/);
  assert.equal(content.title, 'KF8 Book');
});

test('PDF text extraction reads paragraphs and refuses files without usable text', () => {
  const make = (content, extraObjects = []) => {
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      { stream: Buffer.from(content, 'latin1') },
      ...extraObjects,
    ];
    let pdf = '%PDF-1.4\n';
    objects.forEach((object, index) => {
      if (typeof object === 'string') {
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
      } else {
        pdf += `${index + 1} 0 obj\n<< /Length ${object.stream.length} >>\nstream\n${object.stream.toString('latin1')}\nendstream\nendobj\n`;
      }
    });
    return Buffer.from(`${pdf}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, 'latin1');
  };
  const good = path.join(dir, 'text.pdf');
  fs.writeFileSync(good, make('BT /F1 12 Tf 72 720 Td (First sentence.) Tj 0 -16 Td (Still first paragraph.) Tj 0 -40 Td (Second paragraph.) Tj ET'));
  const result = readPdfContent(good);
  assert.equal(result.chapters.length, 1);
  assert.match(result.chapters[0].html, /<p>First sentence\. Still first paragraph\.<\/p>/);
  assert.match(result.chapters[0].html, /<p>Second paragraph\.<\/p>/);

  const scanned = path.join(dir, 'scanned.pdf');
  fs.writeFileSync(scanned, make('q 100 0 0 100 0 0 cm /Im1 Do Q'));
  assert.throws(() => readPdfContent(scanned), /no extractable text/);
});
