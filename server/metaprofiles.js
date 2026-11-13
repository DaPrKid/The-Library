// Metadata profiles decide which books are worth searching for. They look at
// the catalogue record (pages, language, ISBN, a part-number in the title),
// not at the release that an indexer happened to return.
import { all, get, run } from './db.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

const shape = (row) => (row ? {
  ...row,
  skip_missing_date: !!row.skip_missing_date,
  skip_missing_isbn: !!row.skip_missing_isbn,
  skip_parts: !!row.skip_parts,
} : null);

export function listMetadataProfiles() {
  return all('SELECT * FROM metadata_profiles ORDER BY name COLLATE NOCASE').map(shape);
}

export function createMetadataProfile(body = {}) {
  const name = String(body.name || '').trim();
  if (!name) throw fail(400, 'A metadata profile needs a name');
  if (get('SELECT id FROM metadata_profiles WHERE lower(name) = lower(?)', name)) {
    throw fail(409, 'That metadata profile already exists');
  }
  const info = run(
    `INSERT INTO metadata_profiles(name, min_pages, min_popularity, languages, skip_missing_date, skip_missing_isbn, skip_parts, allowed_formats, media_type)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    name,
    Math.max(0, Number(body.minPages) || 0),
    Math.max(0, Number(body.minPopularity) || 0),
    String(body.languages || '').trim(),
    body.skipMissingDate ? 1 : 0,
    body.skipMissingIsbn ? 1 : 0,
    body.skipParts ? 1 : 0,
    String(body.allowedFormats || '').trim(),
    body.mediaType === 'audiobook' ? 'audiobook' : 'ebook'
  );
  return shape(get('SELECT * FROM metadata_profiles WHERE id = ?', Number(info.lastInsertRowid)));
}

export function deleteMetadataProfile(id) {
  const row = get('SELECT * FROM metadata_profiles WHERE id = ?', Number(id));
  if (!row) throw fail(404, 'Metadata profile not found');
  run('UPDATE books SET metadata_profile_id = NULL WHERE metadata_profile_id = ?', row.id);
  run('UPDATE authors SET metadata_profile_id = NULL WHERE metadata_profile_id = ?', row.id);
  run('DELETE FROM metadata_profiles WHERE id = ?', row.id);
  return { ok: true };
}

const partTitle = (title) => /\b\d+\s*\/\s*\d+\b/.test(String(title || '')) || /\([^)]*\bpart\b[^)]*\)/i.test(String(title || ''));

/** Empty string when the book may be searched. Otherwise the reason it is skipped. */
export function metadataRejection(profile, book = {}) {
  if (!profile) return '';
  const pages = Number(book.page_count) || 0;
  if (profile.min_pages && pages && pages < Number(profile.min_pages)) {
    return `shorter than ${profile.min_pages} pages`;
  }
  const popularity = Number(book.popularity);
  if (profile.min_popularity && Number.isFinite(popularity) && popularity < Number(profile.min_popularity)) {
    return `below the popularity cutoff`;
  }
  if (profile.skip_missing_date && !book.release_date) return 'no release date';
  if (profile.skip_missing_isbn && !book.isbn) return 'no ISBN';
  const languages = String(profile.languages || '').split(/[, ]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (languages.length && book.language && !languages.includes(String(book.language).toLowerCase())) {
    return `language ${book.language} is not in this profile`;
  }
  if (profile.skip_parts && partTitle(book.title)) return 'part or box set';
  const formats = String(profile.allowed_formats || '').split(/[, ]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (formats.length && book.format && !formats.includes(String(book.format).toLowerCase())) {
    return `${book.format} is not an allowed format`;
  }
  return '';
}

export function profileForBook(book, author) {
  const id = book?.metadata_profile_id || author?.metadata_profile_id;
  if (!id) return null;
  return shape(get('SELECT * FROM metadata_profiles WHERE id = ?', Number(id)));
}
