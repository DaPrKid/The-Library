// OPDS 1.2 catalogue.
//
// E-readers (Kindle, Kobo, BOOX, KOReader) cannot hold a session cookie, so this
// is mounted outside the JSON API and guarded by a token kept in settings. It
// speaks the plain Atom profile those readers understand: a navigation feed at
// the root, acquisition feeds below it, and one download link per book.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { all, get, getSettings } from './db.js';
import { currentUser, appApiKeyMatches, presentedApiKey } from './auth.js';
import { mimeForFormat } from './library.js';
import { normTitle } from './sources.js';

export const opds = express.Router();

const escape = (value = '') => String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const NAV_TYPE = 'application/atom+xml;profile=opds-catalog;kind=navigation';
const ACQ_TYPE = 'application/atom+xml;profile=opds-catalog;kind=acquisition';

function baseUrl(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const proto = forwardedProto || req.protocol || 'http';
  const host = forwardedHost || req.get('host') || 'localhost';
  return `${proto}://${host}`;
}

function tokenMatches(req, expected) {
  if (!expected) return false;
  if (req.query.token === expected) return true;
  if (req.headers['x-opds-token'] === expected) return true;
  const header = String(req.headers.authorization || '');
  if (!header.startsWith('Basic ')) return false;
  try {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const password = decoded.slice(decoded.indexOf(':') + 1);
    return password === expected;
  } catch {
    return false;
  }
}

/**
 * Accepts either a signed-in browser session or the OPDS token. Without a token
 * configured the catalogue stays closed, so enabling it is a deliberate step.
 */
opds.use((req, res, next) => {
  const settings = getSettings();
  if (currentUser(req)) return next();
  // The container API_KEY opens the catalogue too, so an e-reader can be pointed
  // at Shelfarr before anyone has generated an OPDS token.
  if (appApiKeyMatches(req.query.token) || appApiKeyMatches(req.headers['x-opds-token'])) return next();
  if (appApiKeyMatches(presentedApiKey(req))) return next();
  if (tokenMatches(req, settings.opdsToken)) return next();
  res.set('WWW-Authenticate', 'Basic realm="Shelfarr OPDS", charset="UTF-8"');
  res.status(401).type('text/plain').send(
    settings.opdsToken
      ? 'Sign in, or use the OPDS token from Settings → Maintenance as the password.'
      : 'OPDS is off. Generate an OPDS token in Shelfarr under Settings → Maintenance.'
  );
});

function feed({ req, id, title, entries, selfPath, kind = 'acquisition', extraLinks = [], searchQuery = '' }) {
  const base = baseUrl(req);
  const updated = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const searchLink = searchQuery
    ? `<link rel="search" type="application/atom+xml" href="${escape(`${base}/opds/search?q=${encodeURIComponent(searchQuery)}`)}"/>`
    : '';
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/" xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>urn:shelfarr:${escape(id)}</id>
  <title>${escape(title)}</title>
  <updated>${updated}</updated>
  <author><name>Shelfarr</name></author>
  <link rel="self" href="${escape(`${base}${selfPath}`)}" type="${kind === 'navigation' ? NAV_TYPE : ACQ_TYPE}"/>
  <link rel="start" href="${escape(`${base}/opds`)}" type="${NAV_TYPE}"/>
  <link rel="search" type="application/atom+xml" href="${escape(`${base}/opds/search?q={searchTerms}`)}"/>
  ${searchLink}
  ${extraLinks.join('\n  ')}
  ${entries.join('\n  ')}
</feed>`;
  return { xml, type: kind === 'navigation' ? NAV_TYPE : ACQ_TYPE };
}

function navEntry({ title, href, description = '', rel = 'subsection', kind = 'navigation' }) {
  return `<entry>
    <title>${escape(title)}</title>
    <id>${escape(href)}</id>
    <updated>${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</updated>
    ${description ? `<content type="text">${escape(description)}</content>` : ''}
    <link rel="http://opds-spec.org/${rel === 'search' ? 'search' : 'acquisition'}" href="${escape(href)}" type="${kind === 'navigation' ? NAV_TYPE : ACQ_TYPE}"/>
  </entry>`;
}

export function bookEntry(book, base) {
  const format = String(book.file_format || path.extname(book.file_path || '').slice(1) || 'epub').toLowerCase();
  const href = `${base}/opds/books/${book.id}/download`;
  const updated = (book.file_added_at || book.added_at || new Date().toISOString()).slice(0, 19) + 'Z';
  const cover = book.cover_url
    ? `<link rel="http://opds-spec.org/image" href="${escape(book.cover_url)}" type="image/jpeg"/>
    <link rel="http://opds-spec.org/image/thumbnail" href="${escape(book.cover_url)}" type="image/jpeg"/>`
    : '';
  const series = book.series
    ? `<link rel="http://opds-spec.org/sort/series" href="${escape(`${base}/opds/series/${encodeURIComponent(book.series)}`)}" type="${ACQ_TYPE}" title="${escape(book.series)}"/>`
    : '';
  return `<entry>
    <title>${escape(book.title)}</title>
    <id>urn:shelfarr:book:${book.id}</id>
    <updated>${updated}</updated>
    <author><name>${escape(book.author_name || 'Unknown')}</name></author>
    <dc:language>${escape(book.language || 'en')}</dc:language>
    ${book.isbn ? `<dc:identifier>urn:isbn:${escape(book.isbn)}</dc:identifier>` : `<dc:identifier>urn:shelfarr:book:${book.id}</dc:identifier>`}
    ${book.publisher ? `<dc:publisher>${escape(book.publisher)}</dc:publisher>` : ''}
    ${book.release_date ? `<dc:issued>${escape(book.release_date)}</dc:issued>` : ''}
    ${series}
    ${cover}
    <link rel="http://opds-spec.org/acquisition/open-access" href="${escape(href)}" type="${mimeForFormat(format)}"/>
    ${book.overview ? `<summary type="text">${escape(String(book.overview).slice(0, 1200))}</summary>` : ''}
  </entry>`;
}

const bookRows = `
  SELECT b.*, a.name AS author_name, f.path AS file_path, f.format AS file_format, f.added_at AS file_added_at
  FROM books b JOIN authors a ON a.id = b.author_id JOIN book_files f ON f.book_id = b.id`;

const send = (res, result) => res.type(result.type).send(result.xml);

opds.get('/', (req, res) => {
  const base = baseUrl(req);
  const counts = {
    authors: get('SELECT COUNT(*) AS n FROM book_files f JOIN books b ON b.id = f.book_id').n,
    titles: get('SELECT COUNT(*) AS n FROM book_files').n,
  };
  const entries = [
    navEntry({ title: 'All books', href: `${base}/opds/recent`, description: `${counts.titles} file(s) on the shelf` }),
    navEntry({ title: 'Authors', href: `${base}/opds/authors` }),
    navEntry({ title: 'Series', href: `${base}/opds/series` }),
    navEntry({ title: 'Recently added', href: `${base}/opds/recent` }),
  ];
  send(res, feed({ req, id: 'root', title: 'Shelfarr', entries, selfPath: '/opds', kind: 'navigation' }));
});

opds.get('/recent', (req, res) => {
  const base = baseUrl(req);
  const rows = all(`${bookRows} ORDER BY f.added_at DESC LIMIT 60`);
  send(res, feed({
    req, id: 'recent', title: 'Recently added', selfPath: '/opds/recent',
    entries: rows.map((row) => bookEntry(row, base)),
  }));
});

opds.get('/authors', (req, res) => {
  const base = baseUrl(req);
  const rows = all(`
    SELECT a.id, a.name, COUNT(f.id) AS files
    FROM authors a JOIN books b ON b.author_id = a.id JOIN book_files f ON f.book_id = b.id
    GROUP BY a.id ORDER BY a.sort_name COLLATE NOCASE`);
  send(res, feed({
    req, id: 'authors', title: 'Authors', selfPath: '/opds/authors', kind: 'navigation',
    entries: rows.map((row) => navEntry({ title: `${row.name} (${row.files})`, href: `${base}/opds/authors/${row.id}` })),
  }));
});

opds.get('/authors/:id', (req, res) => {
  const base = baseUrl(req);
  const author = get('SELECT * FROM authors WHERE id = ?', req.params.id);
  if (!author) return res.status(404).type('text/plain').send('Author not found');
  const rows = all(`${bookRows} WHERE b.author_id = ? ORDER BY COALESCE(b.release_date, '9999'), b.sort_title`, author.id);
  send(res, feed({
    req, id: `author:${author.id}`, title: author.name, selfPath: `/opds/authors/${author.id}`,
    entries: rows.map((row) => bookEntry(row, base)),
  }));
});

opds.get('/series', (req, res) => {
  const base = baseUrl(req);
  const rows = all(`
    SELECT b.series AS name, COUNT(*) AS files FROM books b JOIN book_files f ON f.book_id = b.id
    WHERE b.series IS NOT NULL AND b.series <> '' GROUP BY b.series ORDER BY b.series COLLATE NOCASE`);
  send(res, feed({
    req, id: 'series', title: 'Series', selfPath: '/opds/series', kind: 'navigation',
    entries: rows.map((row) => navEntry({ title: `${row.name} (${row.files})`, href: `${base}/opds/series/${encodeURIComponent(row.name)}` })),
  }));
});

opds.get('/series/:name', (req, res) => {
  const base = baseUrl(req);
  const name = String(req.params.name || '');
  const rows = all(
    `${bookRows} WHERE b.series = ? COLLATE NOCASE ORDER BY CAST(b.series_index AS REAL), b.sort_title`,
    name
  );
  send(res, feed({
    req, id: `series:${normTitle(name)}`, title: name, selfPath: `/opds/series/${encodeURIComponent(name)}`,
    entries: rows.map((row) => bookEntry(row, base)),
  }));
});

opds.get('/search', (req, res) => {
  const base = baseUrl(req);
  const q = String(req.query.q || '').trim();
  if (!q) {
    return send(res, feed({
      req, id: 'search', title: 'Search Shelfarr', selfPath: '/opds/search', kind: 'navigation',
      entries: [navEntry({ title: 'Everything', href: `${base}/opds/recent` })],
    }));
  }
  const like = `%${q.replace(/[%_]/g, '')}%`;
  const rows = all(
    `${bookRows} WHERE b.title LIKE ? COLLATE NOCASE OR a.name LIKE ? COLLATE NOCASE ORDER BY b.sort_title LIMIT 80`,
    like, like
  );
  send(res, feed({
    req, id: `search:${q}`, title: `Search: ${q}`, selfPath: `/opds/search?q=${encodeURIComponent(q)}`,
    entries: rows.map((row) => bookEntry(row, base)), searchQuery: q,
  }));
});

opds.get('/books/:id/download', (req, res) => {
  const file = get(
    `SELECT f.path, f.format FROM book_files f WHERE f.book_id = ?`, req.params.id
  );
  if (!file || !fs.existsSync(file.path)) return res.status(404).type('text/plain').send('File not found');
  res.type(mimeForFormat(file.format || path.extname(file.path).slice(1)));
  res.download(file.path, path.basename(file.path));
});

opds.use((_req, res) => res.status(404).type('text/plain').send('Not found'));
