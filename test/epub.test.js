import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { writeEpubMetadata, __testing } from '../server/epub.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-epub-'));
const str = (zip, name) => strFromU8(zip[name]);

const OPF = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Uploader Title</dc:title>
    <dc:creator>Uploader Name</dc:creator>
    <dc:language>en</dc:language>
    <dc:identifier id="bookid">urn:uuid:11111111-2222-3333-4444-555555555555</dc:identifier>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`;

function makeEpub(name, { extra = {} } = {}) {
  const file = path.join(dir, name);
  const zip = zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(`<?xml version="1.0"?>
      <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
        <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
      </container>`),
    'OEBPS/content.opf': strToU8(OPF),
    'OEBPS/ch1.xhtml': strToU8('<html><body><p>Hello</p></body></html>'),
    ...extra,
  });
  fs.writeFileSync(file, zip);
  return file;
}

const meta = {
  title: 'The Long Earth',
  author: 'Terry Pratchett',
  authorSort: 'Pratchett, Terry',
  series: 'The Long Earth',
  seriesIndex: '1',
  date: '2012-06-19',
  description: 'A novel about & <stepping> across worlds.',
  language: 'en',
  publisher: 'Doubleday',
  isbn: '9780062068682',
  pageCount: 336,
  identifier: 'OL123W',
};

test('writes the library’s metadata into the package document', () => {
  const file = makeEpub('full.epub');
  const result = writeEpubMetadata(file, meta, null);
  assert.equal(result.embedded, true);
  for (const field of ['title', 'author', 'series', 'date', 'description', 'publisher', 'isbn', 'pages', 'language']) {
    assert.ok(result.fields.includes(field), `missing ${field} in ${result.fields.join(', ')}`);
  }

  const zip = unzipSync(new Uint8Array(fs.readFileSync(file)));
  const opf = str(zip, 'OEBPS/content.opf');
  assert.match(opf, /<dc:title>The Long Earth<\/dc:title>/);
  assert.match(opf, /<dc:creator id="creator">Terry Pratchett<\/dc:creator>/);
  assert.match(opf, /Pratchett, Terry/);
  assert.match(opf, /<dc:date>2012-06-19<\/dc:date>/);
  assert.match(opf, /<dc:publisher>Doubleday<\/dc:publisher>/);
  assert.match(opf, /urn:isbn:9780062068682/);
  assert.match(opf, /<meta property="schema:numberOfPages">336<\/meta>/);
  assert.match(opf, /calibre:series" content="The Long Earth"/);
  assert.match(opf, /calibre:series_index" content="1"/);
  assert.match(opf, /belongs-to-collection/);
  assert.match(opf, /group-position">1</);
  // The escaped description must not break the XML.
  assert.match(opf, /&amp; &lt;stepping&gt;/);
  assert.doesNotMatch(opf, /Uploader Title/);
  assert.doesNotMatch(opf, /Uploader Name/);
  // The pre-existing identifier is preserved rather than replaced.
  assert.match(opf, /urn:uuid:11111111-2222-3333-4444-555555555555/);
  // mimetype must stay first and uncompressed.
  const raw = fs.readFileSync(file);
  assert.equal(raw.indexOf('mimetype'), 30);
  assert.equal(raw.readUInt16LE(8), 0);
});

test('rewriting twice leaves a single copy of every field', () => {
  const file = makeEpub('twice.epub');
  writeEpubMetadata(file, meta, null);
  writeEpubMetadata(file, meta, null);
  const opf = str(unzipSync(new Uint8Array(fs.readFileSync(file))), 'OEBPS/content.opf');
  assert.equal((opf.match(/<dc:title>/g) || []).length, 1);
  assert.equal((opf.match(/<dc:creator/g) || []).length, 1);
  assert.equal((opf.match(/<dc:language>/g) || []).length, 1);
  assert.equal((opf.match(/<dc:publisher>/g) || []).length, 1);
  assert.equal((opf.match(/urn:isbn:/g) || []).length, 1);
  assert.equal((opf.match(/schema:numberOfPages/g) || []).length, 1);
  assert.equal((opf.match(/calibre:series"/g) || []).length, 1);
});

test('adds a cover and its manifest entry when the file has none', () => {
  const file = makeEpub('cover.epub');
  writeEpubMetadata(file, meta, { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), mime: 'image/jpeg' });
  const zip = unzipSync(new Uint8Array(fs.readFileSync(file)));
  assert.ok(zip['OEBPS/cover.jpg'], 'cover image was not added');
  const opf = str(zip, 'OEBPS/content.opf');
  assert.match(opf, /properties="cover-image"/);
  assert.match(opf, /name="cover" content="cover-image"/);
});

test('refuses a DRM-protected file', () => {
  const file = makeEpub('drm.epub', { extra: { 'META-INF/encryption.xml': strToU8('<encryption/>') } });
  assert.throws(() => writeEpubMetadata(file, meta), /DRM/);
});

test('rejects something that is not an EPUB', () => {
  const file = path.join(dir, 'not.epub');
  fs.writeFileSync(file, zipSync({ 'readme.txt': strToU8('nope') }));
  assert.throws(() => writeEpubMetadata(file, meta), /not an EPUB/);
});

test('leaves fields it was not given alone', () => {
  const file = makeEpub('partial.epub');
  writeEpubMetadata(file, { title: 'Only A Title' }, null);
  const opf = str(unzipSync(new Uint8Array(fs.readFileSync(file))), 'OEBPS/content.opf');
  assert.match(opf, /<dc:language>en<\/dc:language>/);
  assert.match(opf, /urn:uuid:11111111-2222-3333-4444-555555555555/);
  assert.doesNotMatch(opf, /Uploader Title/);
});

test('helpers normalise series positions', () => {
  assert.equal(__testing.seriesPosition('2.5'), '2.5');
  assert.equal(__testing.seriesPosition('three'), '');
  assert.equal(__testing.seriesPosition(null), '');
});
