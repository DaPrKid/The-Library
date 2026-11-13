// Stamps what the library knows into the file it just imported.
import fs from 'node:fs';
import path from 'node:path';
import { writeEpubMetadata } from './epub.js';
import { writeMp3Metadata, writeM4bMetadata } from './audiotags.js';
import { getSettings, logEvent } from './db.js';

const COVER_LIMIT = 8 * 1024 * 1024;
const USER_AGENT = 'Shelfarr (+https://github.com/DaPrKid/The-Library)';

export const embeddingEnabled = () => String(process.env.EMBED_METADATA ?? '1') !== '0';

async function fetchCover(url) {
  if (!url) return null;
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    const mime = String(res.headers.get('content-type') || '').split(';')[0].trim();
    if (!mime.startsWith('image/')) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length || buffer.length > COVER_LIMIT) return null;
    return { data: buffer, mime };
  } catch {
    return null;
  }
}

/**
 * Writes title, author, series, date, description and cover into the imported
 * file. `book` is a row from the books table, optionally carrying author_name
 * and author_sort. Never throws: an import must not fail over a stubborn file.
 */
export async function embedBookMetadata(book, filePath, { log = true } = {}) {
  if (!embeddingEnabled() || getSettings().writeMetadata === 'false') return { embedded: false, reason: 'embedding disabled' };
  if (!book || !filePath) return { embedded: false, reason: 'no file' };
  if (!fs.existsSync(filePath)) return { embedded: false, reason: 'file is missing on disk' };
  const ext = path.extname(filePath).toLowerCase();
  const meta = {
    title: book.title,
    author: book.author_name || book.author,
    series: book.series,
    date: book.release_date,
    narrator: book.narrator,
  };
  if (ext === '.mp3') {
    try {
      const cover = await fetchCover(book.cover_url);
      const result = writeMp3Metadata(filePath, { ...meta, cover });
      if (log) logEvent('metadata', book.title, `Wrote ID3 tags into ${path.basename(filePath)}`, book.id);
      return result;
    } catch (err) {
      if (log) logEvent('metadataFailed', book.title, `Could not write metadata: ${err.message}`, book.id);
      return { embedded: false, reason: err.message };
    }
  }
  if (ext === '.m4b' || ext === '.m4a') {
    try {
      const result = writeM4bMetadata(filePath, meta);
      if (log && result.embedded) logEvent('metadata', book.title, `Wrote M4B tags into ${path.basename(filePath)}`, book.id);
      return result;
    } catch (err) {
      if (log) logEvent('metadataFailed', book.title, `Could not write metadata: ${err.message}`, book.id);
      return { embedded: false, reason: err.message };
    }
  }
  if (ext !== '.epub') return { embedded: false, reason: 'this format has no metadata writer' };

  const previous = fs.statSync(filePath).mtime;
  const cover = await fetchCover(book.cover_url);
  try {
    const result = writeEpubMetadata(filePath, {
      title: book.title,
      author: book.author_name || book.author,
      authorSort: book.author_sort,
      series: book.series,
      seriesIndex: book.series_index,
      date: book.release_date,
      description: book.overview,
      language: book.language || 'en',
      publisher: book.publisher,
      isbn: book.isbn,
      pageCount: book.page_count,
      identifier: book.foreign_id,
    }, cover);
    fs.utimesSync(filePath, previous, previous);
    if (log) {
      logEvent('metadata', book.title,
        `Wrote ${result.fields.length} metadata field${result.fields.length === 1 ? '' : 's'} into ${path.basename(filePath)} (${result.fields.join(', ')})`,
        book.id);
    }
    return result;
  } catch (err) {
    if (log) logEvent('metadataFailed', book.title, `Could not write metadata: ${err.message}`, book.id);
    return { embedded: false, reason: err.message };
  }
}
