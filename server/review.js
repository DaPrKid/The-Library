// Downloads watcher: a file can arrive from a client Shelfarr did not grab, or
// from a person copying something in. Nothing is ever filed automatically — the
// watcher only notices a settled file and puts it in a review queue, so the
// manual import screen is reached before anything is guessed at.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import { backupState } from './backup.js';
import { hasBookExtension } from './paths.js';
import { guessFromPath } from './manual.js';

const SKIP = new Set(['_unmatched', '.shelfarr-extract']);
const MIN_AGE_MS = Math.max(0, Number(process.env.REVIEW_MIN_AGE_MS || 600_000));
const CHECK_MS = Math.max(30_000, Number(process.env.REVIEW_CHECK_MS || 300_000));
const LIMIT = Math.max(1, Number(process.env.REVIEW_LIMIT || 500));

async function walk(root, limit = LIMIT) {
  const files = [];
  const stack = [root];
  while (stack.length && files.length < limit) {
    const dir = stack.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && hasBookExtension(full)) files.push(full);
    }
  }
  return files;
}

/**
 * Notices files in downloads that no book owns and that nobody has touched for a
 * while. Rows disappear when the file is imported or removed; a dismissed row is
 * kept so the same file is not offered again.
 */
export async function scanDownloadsForReview({ minAgeMs = MIN_AGE_MS } = {}) {
  const root = getSettings().downloadsFolder;
  if (!root) return { found: 0, added: 0, removed: 0 };

  const onDisk = await walk(root);
  const present = new Set(onDisk.map((file) => path.resolve(file)));
  const known = new Set(all('SELECT path FROM book_files').map((row) => path.resolve(row.path)));
  const queued = new Map(all('SELECT * FROM review_queue').map((row) => [path.resolve(row.path), row]));

  let added = 0;
  let removed = 0;
  for (const file of onDisk) {
    const resolved = path.resolve(file);
    if (known.has(resolved)) continue;
    if (queued.has(resolved)) continue;
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat) continue;
    if (Date.now() - stat.mtimeMs < minAgeMs) continue;
    run('INSERT OR IGNORE INTO review_queue(path, size, format, discovered_at) VALUES(?,?,?,?)',
      resolved, stat.size, path.extname(file).slice(1).toLowerCase(), now());
    added += 1;
  }

  // Imported or deleted files leave the queue; a dismissed file that is still
  // there keeps its dismissal.
  for (const [resolved, row] of queued) {
    if (present.has(resolved) && !known.has(resolved)) continue;
    run('DELETE FROM review_queue WHERE id = ?', row.id);
    removed += 1;
  }

  if (added) logEvent('review', 'Downloads', `${added} new file${added === 1 ? '' : 's'} waiting for review`);
  return { found: onDisk.length, added, removed };
}

/** Files waiting for a person, newest last, with the guess the import screen uses. */
export function pendingReview() {
  const root = getSettings().downloadsFolder || '';
  return all('SELECT * FROM review_queue WHERE dismissed_at IS NULL ORDER BY discovered_at ASC')
    .map((row) => ({
      ...row,
      relative: root ? path.relative(root, row.path) : row.path,
      guess: root ? guessFromPath(row.path, root) : { title: path.basename(row.path), author: '' },
    }));
}

/** Stops offering one file. The row stays so the watcher does not add it back. */
export function dismissReview(id) {
  const row = get('SELECT * FROM review_queue WHERE id = ?', Number(id));
  if (!row) return false;
  run('UPDATE review_queue SET dismissed_at = ? WHERE id = ?', now(), row.id);
  return true;
}

export function startReviewWorker() {
  const tick = () => {
    // A restore swaps the database file, so no worker may touch it mid-swap.
    if (backupState.running) return;
    scanDownloadsForReview().catch((err) => console.error('[review]', err.message));
  };
  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const kickoff = setTimeout(tick, Number(process.env.REVIEW_START_DELAY_MS || 45_000));
  kickoff.unref?.();
  return timer;
}
