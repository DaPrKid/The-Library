// Stamps what the library knows into the file it just imported.
import fs from 'node:fs';
import path from 'node:path';
import { canWriteCover, canWriteMetadata, writeEmbeddedMetadata } from './formats.js';
import { logEvent } from './db.js';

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
 * file, in whichever format the file is. `book` is a row from the books table,
 * optionally carrying author_name and author_sort. Never throws: an import must
 * not fail over a stubborn file.
 */
export async function embedBookMetadata(book, filePath, { log = true } = {}) {
  if (!embeddingEnabled()) return { embedded: false, reason: 'embedding disabled' };
  if (!book || !filePath) return { embedded: false, reason: 'no file' };
  const format = path.extname(filePath).slice(1).toLowerCase();
  if (!canWriteMetadata(format)) return { embedded: false, reason: `no metadata writer for ${format ? `.${format}` : 'this'} files` };
  if (!fs.existsSync(filePath)) return { embedded: false, reason: 'file is missing on disk' };
  // A hard-linked file is the download itself. Rewriting it would either change
  // the bytes a torrent is seeding or replace the link with a second copy.
  let links = 1;
  try { links = fs.statSync(filePath).nlink; } catch { links = 1; }
  if (links > 1) return { embedded: false, reason: 'file is hard-linked to a download; left unchanged' };

  const cover = canWriteCover(format) ? await fetchCover(book.cover_url) : null;
  try {
    const result = writeEmbeddedMetadata(filePath, {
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
      tags: book.tags,
      identifier: book.foreign_id,
    }, cover);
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
