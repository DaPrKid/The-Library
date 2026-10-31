// Shared grab logic: one code path for manual grabs and automatic searches.
import { get, run, now, logEvent } from './db.js';
import { getClientImpl } from './clients.js';
import { detectFormat } from './indexers.js';
import { isBlocked } from './blocklist.js';
import { notify } from './notify.js';

const asInt = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

export function pickClient(clientId) {
  return clientId
    ? get('SELECT * FROM clients WHERE id = ?', clientId)
    : get("SELECT * FROM clients WHERE enabled = 1 ORDER BY CASE type WHEN 'builtin' THEN 2 ELSE 1 END, id LIMIT 1");
}

/** Send a release to a download client and add it to the queue. */
export async function grabRelease(bookId, release, clientId) {
  if (!bookId || !release?.downloadUrl) throw fail(400, 'bookId and release.downloadUrl are required');
  if (isBlocked(release.guid)) throw fail(409, 'That release is on the blocklist. Unblock it first.');

  const book = get('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?', bookId);
  if (!book) throw fail(404, 'Book not found');

  const client = pickClient(clientId);
  if (!client) throw fail(400, 'No enabled download client configured');
  const impl = getClientImpl(client.type);
  if (!impl) throw fail(400, `Unsupported client type: ${client.type}`);

  const format = release.format || detectFormat(release.title || release.downloadUrl);
  const stamp = now();
  const info = run(
    `INSERT INTO queue(book_id, book_title, author_name, title, indexer_id, client_id, size, download_url, guid, format, progress, status, added_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    book.id, book.title, book.author_name,
    release.title || `${book.title} (${format})`,
    asInt(release.indexerId), client.id, asInt(release.size) || 0,
    release.downloadUrl, release.guid || release.downloadUrl, format, 0, 'queued', stamp, stamp
  );
  const queueId = Number(info.lastInsertRowid);
  const queueRow = get('SELECT * FROM queue WHERE id = ?', queueId);

  try {
    const added = await impl.add({ ...queueRow, format }, client);
    run("UPDATE queue SET download_id = ?, status = 'downloading', updated_at = ? WHERE id = ?",
      added.downloadId || '', now(), queueId);
  } catch (err) {
    run("UPDATE queue SET status = 'failed', error = ?, updated_at = ? WHERE id = ?", err.message, now(), queueId);
    logEvent('grabFailed', book.title, err.message, book.id);
    throw fail(502, err.message, { queueId });
  }

  run("UPDATE books SET status = 'downloading' WHERE id = ?", book.id);
  logEvent('grabbed', book.title, `Sent "${release.title || format}" to ${client.name}`, book.id);
  notify('grabbed', {
    title: book.title,
    bookId: book.id,
    message: `${String(format).toUpperCase()} release sent to ${client.name}`,
  }).catch(() => {});
  return get('SELECT * FROM queue WHERE id = ?', queueId);
}
