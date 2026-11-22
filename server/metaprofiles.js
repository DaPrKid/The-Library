// Metadata profiles decide which books are worth searching for. They look at
// the catalogue record (pages, language, ISBN, a part-number in the title),
// not at the release that an indexer happened to return.
import { all, get, run } from './db.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

const shape = (row) => (row ? {
  ...row,
  skip_missing_date: !!row.skip_missing_date,
  skip_missing_isbn: !!row.skip_missing_isbn,
  skip_missing_asin: !!row.skip_missing_asin,
  skip_parts: !!row.skip_parts,
  skip_secondary: !!row.skip_secondary,
  skip_omnibus_without_id: !!row.skip_omnibus_without_id,
  skip_all_omnibus: !!row.skip_all_omnibus,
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
    `INSERT INTO metadata_profiles(name, min_pages, min_popularity, languages, skip_missing_date, skip_missing_isbn,
       skip_missing_asin, skip_parts, skip_secondary, skip_omnibus_without_id, skip_all_omnibus, must_not_contain,
       allowed_formats, media_type)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    name,
    Math.max(0, Number(body.minPages) || 0),
    Math.max(0, Number(body.minPopularity) || 0),
    String(body.languages || '').trim(),
    body.skipMissingDate ? 1 : 0,
    body.skipMissingIsbn ? 1 : 0,
    body.skipMissingAsin ? 1 : 0,
    body.skipParts ? 1 : 0,
    body.skipSecondary ? 1 : 0,
    body.skipOmnibusWithoutId ? 1 : 0,
    body.skipAllOmnibus ? 1 : 0,
    String(body.mustNotContain || '').trim(),
    String(body.allowedFormats || '').trim(),
    body.mediaType === 'audiobook' ? 'audiobook' : 'ebook'
  );
  return shape(get('SELECT * FROM metadata_profiles WHERE id = ?', Number(info.lastInsertRowid)));
}

export function updateMetadataProfile(id, body = {}) {
  const row = get('SELECT * FROM metadata_profiles WHERE id = ?', Number(id));
  if (!row) throw fail(404, 'Metadata profile not found');
  const name = String(body.name ?? row.name).trim();
  if (!name) throw fail(400, 'A metadata profile needs a name');
  if (get('SELECT id FROM metadata_profiles WHERE lower(name) = lower(?) AND id != ?', name, row.id)) {
    throw fail(409, 'That metadata profile already exists');
  }
  run(
    `UPDATE metadata_profiles SET name = ?, min_pages = ?, min_popularity = ?, languages = ?, skip_missing_date = ?,
       skip_missing_isbn = ?, skip_missing_asin = ?, skip_parts = ?, skip_secondary = ?, skip_omnibus_without_id = ?,
       skip_all_omnibus = ?, must_not_contain = ?, allowed_formats = ?, media_type = ? WHERE id = ?`,
    name,
    Math.max(0, Number(body.minPages ?? row.min_pages) || 0),
    Math.max(0, Number(body.minPopularity ?? row.min_popularity) || 0),
    String(body.languages ?? row.languages ?? '').trim(),
    body.skipMissingDate ? 1 : 0,
    body.skipMissingIsbn ? 1 : 0,
    body.skipMissingAsin ? 1 : 0,
    body.skipParts ? 1 : 0,
    body.skipSecondary ? 1 : 0,
    body.skipOmnibusWithoutId ? 1 : 0,
    body.skipAllOmnibus ? 1 : 0,
    String(body.mustNotContain ?? row.must_not_contain ?? '').trim(),
    String(body.allowedFormats ?? row.allowed_formats ?? '').trim(),
    (body.mediaType ?? row.media_type) === 'audiobook' ? 'audiobook' : 'ebook',
    row.id
  );
  return shape(get('SELECT * FROM metadata_profiles WHERE id = ?', row.id));
}

export function deleteMetadataProfile(id) {
  const row = get('SELECT * FROM metadata_profiles WHERE id = ?', Number(id));
  if (!row) throw fail(404, 'Metadata profile not found');
  run('UPDATE books SET metadata_profile_id = NULL WHERE metadata_profile_id = ?', row.id);
  run('UPDATE authors SET metadata_profile_id = NULL WHERE metadata_profile_id = ?', row.id);
  run('DELETE FROM metadata_profiles WHERE id = ?', row.id);
  return { ok: true };
}

const partTitle = (title) => /\b\d+\s*\/\s*\d+\b/.test(String(title || ''))
  || /\b(part|box set|books?\s+\d+\s*[-–]\s*\d+)\b/i.test(String(title || ''));
const omnibusTitle = (title) => /\b(omnibus|collected|complete collection|box set)\b/i.test(String(title || ''));
const secondarySeries = (book) => /\b(companion|side story|spin-?off|secondary)\b/i.test(`${book.series || ''} ${book.title || ''}`);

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
  const releaseDate = book.release_date ?? book.releaseDate;
  if (profile.skip_missing_date && releaseDate !== undefined && !releaseDate) return 'no release date';
  if (profile.skip_missing_isbn && book.isbn !== undefined && !book.isbn) return 'no ISBN';
  const languages = String(profile.languages || '').split(/[, ]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (languages.length && book.language && !languages.includes(String(book.language).toLowerCase())) {
    return `language ${book.language} is not in this profile`;
  }
  if (profile.skip_parts && partTitle(book.title)) return 'part or box set';
  if (profile.skip_missing_asin && !book.asin && !book.isbn) return 'no ASIN';
  if (profile.skip_secondary && secondarySeries(book)) return 'secondary series';
  if (profile.skip_all_omnibus && omnibusTitle(book.title)) return 'omnibus';
  if (profile.skip_omnibus_without_id && omnibusTitle(book.title) && !book.isbn && !book.asin) return 'omnibus without an identifier';
  const blocked = String(profile.must_not_contain || '').split(/[,]/).map((item) => item.trim().toLowerCase()).filter(Boolean);
  const haystack = `${book.title || ''} ${book.series || ''}`.toLowerCase();
  const term = blocked.find((item) => haystack.includes(item));
  if (term) return `contains “${term}”`;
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
