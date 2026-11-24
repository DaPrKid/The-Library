// "Refresh all metadata": re-runs the book refresh for the whole shelf as a
// resumable job. Backfill only rewrites files; this is the way to re-apply a
// metadata rule to a library that already exists (as 1.12.2 and 1.14.0 both
// changed one). Progress lives in the `jobs` table, so a refresh or a container
// restart continues instead of starting over.
import { all, get, run, now, logEvent } from './db.js';
import { refreshBook } from './bookrefresh.js';
import { libraryBusy } from './library.js';

const JOB = 'refreshAll';
const PAUSE_MS = Math.max(0, Number(process.env.REFRESH_ALL_PAUSE_MS || 150));
const EMPTY = {
  running: false, state: 'idle', total: 0, done: 0, updated: 0, failed: 0,
  startedAt: null, finishedAt: null, lastError: null, cancelRequested: false,
};

export function refreshAllStatus() {
  const row = get('SELECT * FROM jobs WHERE id = ?', JOB);
  if (!row) return { ...EMPTY };
  return {
    running: row.state === 'running',
    state: row.state,
    total: row.total,
    done: row.done,
    // The shared jobs table calls this column `embedded`; for this job it counts
    // the books that came back refreshed.
    updated: row.embedded,
    failed: row.failed,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    lastError: row.last_error || null,
    cancelRequested: !!row.cancel_requested,
  };
}

function saveJob(patch) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  run(`UPDATE jobs SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`,
    ...keys.map((key) => patch[key]), JOB);
}

export function cancelRefreshAll() {
  const row = get('SELECT * FROM jobs WHERE id = ?', JOB);
  if (!row || row.state !== 'running') return refreshAllStatus();
  saveJob({ cancel_requested: 1 });
  logEvent('metadata', 'Library', 'Refresh all metadata cancelled');
  return refreshAllStatus();
}

/**
 * Starts the job. `resume` continues from the saved offset, which is what boot
 * does after an interrupted run. A library scan, rename or rewrite in progress
 * takes precedence: two passes over the same rows would fight.
 */
export function startRefreshAll({ resume = false } = {}) {
  const existing = get('SELECT * FROM jobs WHERE id = ?', JOB);
  if (existing?.state === 'running') return refreshAllStatus();
  const busy = libraryBusy();
  if (busy) return { ...refreshAllStatus(), skipped: `${busy} is already running — wait for it to finish` };

  const rows = all('SELECT id FROM books ORDER BY id ASC');
  const offset = resume ? Math.min(Number(existing?.done) || 0, rows.length) : 0;

  if (existing) {
    saveJob({
      state: 'running', total: rows.length, done: offset,
      embedded: resume ? existing.embedded : 0, failed: resume ? existing.failed : 0,
      last_error: null, cancel_requested: 0, started_at: existing.started_at || now(), finished_at: null,
    });
  } else {
    run('INSERT INTO jobs(id, state, total, done, embedded, failed, cancel_requested, started_at) VALUES(?,?,?,?,?,?,?,?)',
      JOB, 'running', rows.length, offset, 0, 0, 0, now());
  }

  (async () => {
    try {
      for (let index = offset; index < rows.length; index += 1) {
        if (get('SELECT cancel_requested FROM jobs WHERE id = ?', JOB)?.cancel_requested) {
          saveJob({ state: 'cancelled', finished_at: now(), cancel_requested: 0 });
          logEvent('metadata', 'Library',
            `Refresh all metadata cancelled after ${refreshAllStatus().done} of ${rows.length} book${rows.length === 1 ? '' : 's'}`);
          return;
        }
        let updated = 0;
        let failed = 0;
        let error = null;
        try {
          await refreshBook(rows[index].id);
          updated = 1;
        } catch (err) {
          failed = 1;
          error = err.message;
        }
        const current = refreshAllStatus();
        saveJob({
          done: index + 1,
          embedded: current.updated + updated,
          failed: current.failed + failed,
          last_error: error,
        });
        if (PAUSE_MS) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      }
      saveJob({ state: 'done', finished_at: now() });
      const final = refreshAllStatus();
      logEvent('metadata', 'Library',
        `Refreshed ${final.updated} of ${final.total} book${final.total === 1 ? '' : 's'}`);
    } catch (err) {
      saveJob({ state: 'failed', finished_at: now(), last_error: err.message });
      logEvent('metadataFailed', 'Library', `Refresh all metadata failed: ${err.message}`);
    }
  })().catch(() => {});

  return refreshAllStatus();
}

/** Called at boot: a job left `running` was interrupted, so it continues. */
export function resumeInterruptedRefresh() {
  const row = get('SELECT * FROM jobs WHERE id = ?', JOB);
  if (row?.state !== 'running') return null;
  logEvent('metadata', 'Library', 'Resuming the metadata refresh that was interrupted');
  return startRefreshAll({ resume: true });
}
