// What happens after a download does not produce a book.
//
// A release the client itself reports as bad is blocklisted, for the built-in
// downloader, Usenet and torrents, and automatic search may look for another.
// A client that never answered says nothing about the release, so that one is
// left alone. A confirmed Usenet failure is also deleted from SABnzbd or
// NZBGet, including the files that client kept.
import { get, run, now, getSettings, logEvent } from './db.js';
import { blockRelease } from './blocklist.js';
import { notify } from './notify.js';
import { removeFromClient } from './clients.js';

const USENET_CLIENTS = new Set(['sabnzbd', 'nzbget']);
const REPLACEMENT_CLIENTS = new Set([
  'builtin', 'sabnzbd', 'nzbget',
  'qbittorrent', 'transmission', 'deluge', 'rtorrent', 'utorrent', 'downloadstation', 'hadouken',
]);
const REDOWNLOAD_DELAY_MS = 15_000;

function clientTypeOf(row) {
  if (row.client_type) return String(row.client_type);
  if (!row.client_id) return '';
  return get('SELECT type FROM clients WHERE id = ?', row.client_id)?.type || '';
}

function releaseBook(row) {
  // Another copy of this book may still be in flight. Leave that one alone.
  const active = get(
    `SELECT id FROM queue WHERE book_id = ? AND id != ? AND status IN ('queued', 'downloading')`,
    row.book_id, row.id
  );
  if (active) return;
  // An upgrade that fails must go back to "available". Leaving it on
  // "downloading" after the queue row has failed hides the book that is
  // already on disk.
  run(
    `UPDATE books SET status = CASE
       WHEN EXISTS (SELECT 1 FROM book_files WHERE book_id = books.id) THEN 'available'
       ELSE 'wanted'
     END
     WHERE id = ?`,
    row.book_id
  );
}

/**
 * Mark a queue row failed, blocklist the release when the client reported it
 * bad, and ask automatic search for a different one. `replace: false` is a
 * client that never answered. `outcome.remove` means SABnzbd or NZBGet should
 * drop the job; call `removeConfirmedUsenet` for that.
 */
export function handleFailedDownload(row, error, { replace = true } = {}) {
  const message = String(error || 'Download failed').slice(0, 500);
  run(
    "UPDATE queue SET status = 'failed', error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
    message, now(), row.id
  );
  if (row.book_id) releaseBook(row);
  logEvent('downloadFailed', row.book_title, message, row.book_id ?? null);
  notify('downloadFailed', { title: row.book_title, message, bookId: row.book_id ?? null }).catch(() => {});

  const type = clientTypeOf(row);
  const outcome = {
    blocklisted: false,
    redownload: false,
    grabs: 0,
    remove: replace && USENET_CLIENTS.has(type),
  };
  if (!replace || !row.book_id) return outcome;
  if (!REPLACEMENT_CLIENTS.has(type)) return outcome;

  const settings = getSettings();
  const block = settings.failedDownloadBlocklist !== 'false';
  const again = settings.failedDownloadRedownload !== 'false' && settings.autoSearch !== 'false';
  const limit = Math.min(10, Math.max(1, Number(settings.failedDownloadLimit) || 3));

  if (block && row.guid) {
    blockRelease({
      guid: row.guid,
      title: row.title,
      bookId: row.book_id,
      bookTitle: row.book_title,
      reason: message,
    });
    outcome.blocklisted = true;
  }

  const grabs = Number(get('SELECT failed_grabs FROM books WHERE id = ?', row.book_id)?.failed_grabs || 0) + 1;
  outcome.grabs = grabs;

  if (!again || grabs >= limit) {
    const reason = !again
      ? message
      : `Stopped looking for another release after ${grabs} failed downloads. Those releases stay on the blocklist.`;
    run(
      'UPDATE books SET failed_grabs = ?, redownload_at = NULL, last_search_reason = ? WHERE id = ?',
      grabs, reason.slice(0, 400), row.book_id
    );
    return outcome;
  }

  const when = new Date(Date.now() + REDOWNLOAD_DELAY_MS).toISOString();
  run(
    'UPDATE books SET failed_grabs = ?, redownload_at = ?, last_search_at = NULL, last_search_reason = ? WHERE id = ?',
    grabs,
    when,
    `Download failed — looking for another release (${grabs} of ${limit})`.slice(0, 400),
    row.book_id
  );
  outcome.redownload = true;
  return outcome;
}

/** Deletes a confirmed failure from SABnzbd or NZBGet. Other clients are left as they are. */
export async function removeConfirmedUsenet(row, outcome) {
  if (!outcome?.remove) return false;
  const client = row.client_id ? get('SELECT * FROM clients WHERE id = ?', row.client_id) : null;
  if (!client || !USENET_CLIENTS.has(client.type)) return false;
  await removeFromClient(row, client);
  logEvent('downloadRemoved', row.book_title, `Removed the failed download from ${client.name}`, row.book_id ?? null);
  return true;
}
