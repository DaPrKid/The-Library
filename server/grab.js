// Shared grab logic: one code path for manual grabs and automatic searches.
import { all, get, run, now, logEvent } from './db.js';
import { getClientImpl, clientTypes, clientProtocols } from './clients.js';
import { detectFormat } from './indexers.js';
import { isBlocked } from './blocklist.js';
import { notify } from './notify.js';

const asInt = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

/**
 * Chooses a client that speaks the release's protocol. Prowlarr and Torznab
 * return torrents while Newznab returns NZBs, and sending one to the other kind
 * of client fails only after the download has been queued.
 */
export function pickClient(clientId, protocol, indexerId = null) {
  if (clientId) return get('SELECT * FROM clients WHERE id = ?', clientId);

  // An indexer can name its own client: a private tracker behind a VPN should
  // not have its torrents queued into a client that is not.
  if (indexerId) {
    const indexer = get('SELECT client_id FROM indexers WHERE id = ?', Number(indexerId));
    if (indexer?.client_id) {
      const pinned = get('SELECT * FROM clients WHERE id = ? AND enabled = 1', Number(indexer.client_id));
      if (pinned) return pinned;
    }
  }

  const enabled = all('SELECT * FROM clients WHERE enabled = 1 ORDER BY id');
  const wanted = clientProtocols[String(protocol || '').toLowerCase()];

  if (wanted) {
    const match = enabled.find((client) => wanted.includes(client.type));
    if (match) return match;
    const labels = wanted.filter((type) => clientTypes[type]).map((type) => clientTypes[type].label);
    throw fail(400, `No ${protocol} download client is enabled (add ${labels.join(' or ')})`);
  }

  return enabled.find((client) => client.type !== 'builtin') || enabled[0];
}

/** The release protocols a client is ready to take right now, e.g. torrent, usenet. */
export function availableProtocols() {
  const enabled = all('SELECT type FROM clients WHERE enabled = 1');
  const protocols = new Set();
  for (const client of enabled) {
    for (const [protocol, types] of Object.entries(clientProtocols)) {
      if (types.includes(client.type)) protocols.add(protocol);
    }
  }
  return protocols;
}

/** Send a release to a download client and add it to the queue. */
export async function grabRelease(bookId, release, clientId) {
  if (!bookId || !release?.downloadUrl) throw fail(400, 'bookId and release.downloadUrl are required');
  if (isBlocked(release.guid)) throw fail(409, 'That release is on the blocklist. Unblock it first.');

  const book = get('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?', bookId);
  if (!book) throw fail(404, 'Book not found');

  const client = pickClient(clientId, release.protocol, asInt(release.indexerId));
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
    // A client that downloads into this filesystem reports where the file will
    // land; storing it now is what lets a restart finish or fail the download
    // instead of waiting on a transfer that no longer exists.
    run("UPDATE queue SET download_id = ?, download_path = COALESCE(?, download_path), status = 'downloading', updated_at = ? WHERE id = ?",
      added.downloadId || '', added.downloadPath || null, now(), queueId);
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
