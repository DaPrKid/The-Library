// Bulk book jobs: editing many books at once and merging duplicate records.
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, logEvent, getSettings } from './db.js';
import { applyBookChanges, rewriteBookFiles, freshBook } from './bookedit.js';
import { splitTags, normalizeTags } from './metaedit.js';
import { convertBookFile, availableTargets } from './convert.js';
import { refreshBook } from './bookrefresh.js';
import { isInside, pruneEmptyDirs } from './paths.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const BATCH_FIELDS = new Set([
  'author_name', 'series', 'series_index', 'publisher', 'release_date', 'page_count',
  'language', 'isbn', 'tags', 'overview', 'read_status', 'rating', 'notes',
]);
const blank = (value) => value === null || value === undefined || String(value).trim() === ''
  || (Array.isArray(value) && value.length === 0);
const formatOf = (file) => String(file.format || path.extname(file.path).slice(1)).toLowerCase();

/**
 * Applies the same patch, file rewrite and/or format conversion to many books.
 * Books that already hold the requested conversion output are skipped.
 */
export async function batchEditBooks(ids, body = {}) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : [])
    .map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!cleanIds.length) throw fail(400, 'Pick at least one book');

  const fields = {};
  for (const [key, value] of Object.entries(body.fields || {})) {
    if (BATCH_FIELDS.has(key) && value !== undefined) fields[key] = value;
  }
  const tagsMode = body.tagsMode === 'add' ? 'add' : 'replace';
  const rewrite = body.rewrite === true;
  const refresh = body.refresh === true;
  const convertTarget = String(body.convert || '').trim().toLowerCase();
  if (!Object.keys(fields).length && !rewrite && !convertTarget && !refresh) {
    throw fail(400, 'Enter a value to change, or pick an action');
  }

  const summary = {
    ok: true, ids: cleanIds, updated: 0, refreshed: 0, rewritten: 0, embedded: 0,
    converted: 0, skipped: 0, failed: 0, errors: [],
  };

  for (const id of cleanIds) {
    const book = get('SELECT * FROM books WHERE id = ?', id);
    if (!book) {
      summary.failed += 1;
      if (summary.errors.length < 25) summary.errors.push(`Book #${id} was not found`);
      continue;
    }
    try {
      if (refresh) {
        try {
          await refreshBook(id);
          summary.refreshed += 1;
        } catch (err) {
          summary.failed += 1;
          if (summary.errors.length < 25) {
            summary.errors.push(`${book.title}: refresh failed: ${err.message}`);
          }
        }
      }
      if (Object.keys(fields).length) {
        const patch = { ...fields };
        if (patch.tags !== undefined && tagsMode === 'add') {
          patch.tags = [...splitTags(book.tags), ...normalizeTags(patch.tags)];
        }
        const result = await applyBookChanges(id, patch, {
          source: 'batch',
          rewrite: false,
          // If the batch also rewrites files, keep their old bytes for undo.
          backupFiles: rewrite,
          revisionSummary: '',
        });
        if (result.changed.length) summary.updated += 1;
      }

      if (rewrite) {
        const embedded = await rewriteBookFiles(id);
        const written = embedded.filter((entry) => entry.embedded).length;
        if (written) {
          summary.rewritten += 1;
          summary.embedded += written;
          logEvent('metadata', book.title, `Rewrote metadata in ${written} file${written === 1 ? '' : 's'} in bulk`, id);
        }
      }

      if (convertTarget) {
        const files = all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', id);
        const present = new Set(files.map(formatOf));
        if (present.has(convertTarget)) {
          summary.skipped += 1;
          continue;
        }
        const choice = files
          .map((file) => ({
            file,
            targets: availableTargets(formatOf(file)).filter((target) => !present.has(target)),
          }))
          .find((entry) => entry.targets.includes(convertTarget));
        if (!choice) {
          summary.failed += 1;
          if (summary.errors.length < 25) {
            summary.errors.push(`${book.title}: cannot convert to ${convertTarget.toUpperCase()}`);
          }
          continue;
        }
        await convertBookFile(id, { fileId: choice.file.id, target: convertTarget });
        summary.converted += 1;
      }
    } catch (err) {
      summary.failed += 1;
      if (summary.errors.length < 25) summary.errors.push(`${book.title}: ${err.message}`);
    }
  }
  return summary;
}

const MERGE_FIELDS = [
  'overview', 'series', 'series_index', 'publisher', 'release_date', 'page_count',
  'isbn', 'language', 'notes',
];

/**
 * Merges duplicate book rows into one kept row. Files from the other rows are
 * brought over when their format is new (or when keepExtraFiles is true), blank
 * fields can be filled from the other rows, and the extra rows are removed.
 */
export async function mergeDuplicateBooks({
  keepId, mergeIds = [], fillMissing = true, keepExtraFiles = true, deleteFiles = false,
} = {}) {
  const keep = get('SELECT * FROM books WHERE id = ?', Number(keepId));
  if (!keep) throw fail(404, 'Pick the book to keep');
  const ids = [...new Set((Array.isArray(mergeIds) ? mergeIds : [])
    .map(Number).filter((id) => Number.isInteger(id) && id > 0 && id !== keep.id))];
  if (!ids.length) throw fail(400, 'Pick at least one duplicate to merge');
  const others = ids.map((id) => {
    const row = get('SELECT * FROM books WHERE id = ?', id);
    if (!row) throw fail(404, `Book #${id} was not found`);
    return row;
  });

  const updates = {};
  if (fillMissing) {
    const sources = [keep, ...others];
    for (const field of MERGE_FIELDS) {
      if (blank(keep[field])) {
        const found = others.find((row) => !blank(row[field]));
        if (found) updates[field] = found[field];
      }
    }
    // Bring a cover over only when the kept book has none at all.
    if (blank(keep.cover_url) && blank(keep.cover_local)) {
      const withCover = others.find((row) => !blank(row.cover_url) || !blank(row.cover_local));
      if (withCover) {
        updates.cover_url = withCover.cover_url || '';
        updates.cover_local = withCover.cover_local || null;
        updates.cover_checked = withCover.cover_local ? 2 : (withCover.cover_checked ?? 1);
      }
    }
    // Tags from every copy combine without duplicates.
    const tags = [];
    const seen = new Set();
    for (const row of sources) {
      for (const tag of splitTags(row.tags)) {
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        tags.push(tag);
      }
    }
    const currentTags = splitTags(keep.tags);
    if (tags.length && (tags.length !== currentTags.length
      || tags.some((tag, index) => tag.toLowerCase() !== (currentTags[index] || '').toLowerCase()))) {
      updates.tags = tags.join(', ');
    }
    const ranks = { unread: 0, reading: 1, read: 2 };
    const bestStatus = sources
      .map((row) => row.read_status || 'unread')
      .sort((a, b) => (ranks[b] ?? 0) - (ranks[a] ?? 0))[0];
    if ((ranks[bestStatus] || 0) > (ranks[keep.read_status || 'unread'] || 0)) {
      updates.read_status = bestStatus;
    }
    const bestRating = Math.max(...sources.map((row) => Number(row.rating) || 0));
    if (bestRating > (Number(keep.rating) || 0)) updates.rating = bestRating;
    if (!keep.monitored && others.some((row) => row.monitored)) updates.monitored = 1;
  }
  if (Object.keys(updates).length) {
    run(`UPDATE books SET ${Object.keys(updates).map((key) => `${key} = ?`).join(', ')} WHERE id = ?`,
      ...Object.values(updates), keep.id);
  }

  const root = path.resolve(getSettings().rootFolder);
  const keepFiles = all('SELECT * FROM book_files WHERE book_id = ?', keep.id);
  const pathsSet = new Set(keepFiles.map((file) => path.resolve(file.path)));
  const formatsSet = new Set(keepFiles.map(formatOf));
  let movedFiles = 0;
  let deletedFiles = 0;
  let leftOnDisk = 0;

  for (const other of others) {
    for (const file of all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', other.id)) {
      const resolved = path.resolve(file.path);
      const format = formatOf(file);
      // Two rows claiming the same path: drop one row, never the shared file.
      if (pathsSet.has(resolved)) {
        run('DELETE FROM book_files WHERE id = ?', file.id);
        continue;
      }
      const bring = keepExtraFiles || !formatsSet.has(format);
      if (bring) {
        run('UPDATE book_files SET book_id = ? WHERE id = ?', keep.id, file.id);
        pathsSet.add(resolved);
        formatsSet.add(format);
        movedFiles += 1;
        continue;
      }
      run('DELETE FROM book_files WHERE id = ?', file.id);
      // Do not delete a file that another row still points at.
      const shared = get('SELECT id FROM book_files WHERE path = ? LIMIT 1', file.path);
      if (deleteFiles && !shared && isInside(root, resolved)) {
        try {
          fs.rmSync(resolved, { force: true });
          deletedFiles += 1;
          await pruneEmptyDirs(path.dirname(resolved), root);
        } catch { /* leave a stubborn file on disk */ }
      } else {
        leftOnDisk += 1;
      }
    }
    run('DELETE FROM books WHERE id = ?', other.id);
  }

  run(`UPDATE books SET status = CASE WHEN EXISTS (SELECT 1 FROM book_files WHERE book_id = ?)
         THEN 'available' ELSE status END WHERE id = ?`, keep.id, keep.id);
  const after = freshBook(keep.id);
  logEvent('bookMerged', after?.title || keep.title,
    `Merged ${others.length} duplicate${others.length === 1 ? '' : 's'}${movedFiles
      ? `, moved ${movedFiles} file${movedFiles === 1 ? '' : 's'}` : ''}`, keep.id);
  return {
    ok: true, keepId: keep.id, merged: others.length,
    movedFiles, deletedFiles, leftOnDisk,
  };
}
