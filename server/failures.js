// What happens after a download does not produce a book.
//
// Readarr's failed-download handling (Servarr wiki, Download Clients) blocklists
// the release and can search for a replacement. That behaviour is documented for
// SABnzbd and NZBGet only; torrents are left alone. Shelfarr follows that, and
// also applies it to the built-in HTTP downloader, which is the zero-config
// path and fails the same way a bad URL fails: the release itself is no good.
//
// The download is not deleted from an external client. Removing someone else's
// files is a separate decision and is not done here.
import { get, run, now, getSettings, logEvent } from './db.js';
import { blockRelease } from './blocklist.js';
import { notify } from './notify.js';

const REPLACEMENT_CLIENTS = new Set(['builtin', 'sabnzbd', 'nzbget']);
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
 * Mark a queue row failed, and — for the built-in downloader and Usenet —
 * blocklist that release and ask the automatic search for a different one.
 * `replace: false` is a client that never answered, which says nothing about
 * the release.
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

  const outcome = { blocklisted: false, redownload: false, grabs: 0 };
  if (!replace || !row.book_id) return outcome;

  const type = clientTypeOf(row);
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
