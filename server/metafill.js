// Metadata fill: a book arrives from Open Library with a title and a date, and
// often nothing else. The add routes fill one book while the dialog waits, but a
// bibliography of two hundred books cannot be filled that way, so new rows go on
// this queue and one lookup runs at a time behind the response. The screen reads
// `/api/metadata/status` to show progress and to reload when the queue drains.
import { all } from './db.js';
import { refreshBook } from './bookrefresh.js';

const TICK_MS = Number(process.env.METAFILL_TICK_MS || 1200);
// Upstream can be busy or rate-limited. A book is tried again after a pause
// instead of staying blank for good.
const RETRY_MS = Number(process.env.METAFILL_RETRY_MS || 60_000);
const MAX_TRIES = Math.max(1, Number(process.env.METAFILL_MAX_TRIES || 3));

/** Book ids waiting for a lookup, oldest first. */
const queue = [];
/** How many times a book has been tried since it was last queued. */
const tries = new Map();
let busy = false;
let filled = 0;
let failed = 0;
let queued = 0;

/** Put books in line for a metadata lookup. A book already in line is not added twice. */
export function queueMetadata(ids = []) {
  for (const value of ids) {
    const bookId = Number(value);
    if (!bookId || queue.includes(bookId) || busy === bookId) continue;
    queue.push(bookId);
    queued += 1;
  }
  return queue.length;
}

/**
 * Books of one author (or the whole library, with no id) that still have no
 * description, which is the mark of a row that was never looked up.
 */
export function booksNeedingMetadata(authorId = null) {
  const rows = authorId
    ? all("SELECT id FROM books WHERE author_id = ? AND TRIM(COALESCE(overview, '')) = '' ORDER BY id", Number(authorId))
    : all("SELECT id FROM books WHERE TRIM(COALESCE(overview, '')) = '' ORDER BY id");
  return rows.map((row) => row.id);
}

/**
 * Books on the shelf that still have no description. A file found on disk or
 * imported from a download arrives with a title only, so this is what fills the
 * rest in without anyone pressing Refresh.
 */
export function queueOwnedMetadata() {
  const rows = all(`SELECT b.id FROM books b
    WHERE TRIM(COALESCE(b.overview, '')) = ''
      AND EXISTS (SELECT 1 FROM book_files f WHERE f.book_id = b.id)
    ORDER BY b.id`);
  return queueMetadata(rows.map((row) => row.id));
}

export function metadataStatus() {
  return { pending: queue.length, running: busy !== false, filled, failed, queued };
}

async function tick() {
  if (busy || queue.length === 0) return;
  busy = queue.shift();
  try {
    await refreshBook(busy);
    filled += 1;
    tries.delete(busy);
  } catch {
    const count = (tries.get(busy) || 0) + 1;
    tries.set(busy, count);
    if (count < MAX_TRIES) {
      // A pause, then the same book goes to the back of the line. A book that
      // upstream cannot answer is dropped after the last try, so one bad row
      // never stops the queue.
      const bookId = busy;
      setTimeout(() => {
        if (!queue.includes(bookId) && busy !== bookId) queue.push(bookId);
      }, RETRY_MS * count).unref?.();
    } else {
      failed += 1;
      tries.delete(busy);
    }
  }
  busy = false;
}

export function startMetadataWorker() {
  setInterval(tick, TICK_MS).unref();
}
