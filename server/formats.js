// Format registry: which files can carry metadata, which writer stamps it, and
// which reader can seed a book from it. EPUB had its own writer first; the
// others plug into the same two functions so import, edit, backfill and scan
// treat every format the same way.
import path from 'node:path';
import { writeEpubMetadata, readEpubMetadata } from './epub.js';
import { writeFb2Metadata, readFb2Metadata } from './fb2.js';
import { writeHtmlMetadata, readHtmlMetadata } from './html.js';
import { writePdfMetadata } from './pdf.js';
import { writeMobiMetadata, readMobiMetadata } from './mobi.js';
import { writeCbzMetadata } from './cbz.js';

const formatOf = (filePath) => path.extname(filePath).slice(1).toLowerCase();

const WRITERS = {
  epub: writeEpubMetadata,
  fb2: writeFb2Metadata,
  html: writeHtmlMetadata,
  htm: writeHtmlMetadata,
  xhtml: writeHtmlMetadata,
  pdf: writePdfMetadata,
  mobi: writeMobiMetadata,
  azw3: writeMobiMetadata,
  cbz: writeCbzMetadata,
};

const READERS = {
  epub: readEpubMetadata,
  fb2: readFb2Metadata,
  html: readHtmlMetadata,
  htm: readHtmlMetadata,
  xhtml: readHtmlMetadata,
  mobi: readMobiMetadata,
  azw3: readMobiMetadata,
};

export const WRITABLE_FORMATS = Object.freeze([...new Set(Object.keys(WRITERS))]);

const COVER_FORMATS = new Set(['epub', 'fb2']);

export const canWriteMetadata = (format) => !!WRITERS[String(format || '').toLowerCase()];
export const canWriteCover = (format) => COVER_FORMATS.has(String(format || '').toLowerCase());
export const canReadMetadata = (format) => !!READERS[String(format || '').toLowerCase()];

/** Writes metadata into a file of any supported format; throws on a bad file. */
export function writeEmbeddedMetadata(filePath, meta = {}, cover = null) {
  const writer = WRITERS[formatOf(filePath)];
  if (!writer) throw new Error(`no metadata writer for .${formatOf(filePath) || 'this'} files`);
  return writer(filePath, meta, cover);
}

/** Reads metadata a supported file carries; null when the file has none. */
export function readEmbeddedMetadata(filePath) {
  const reader = READERS[formatOf(filePath)];
  return reader ? reader(filePath) : null;
}
