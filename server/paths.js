// Library paths: naming, safety checks and tidying up.
//
// Import, organise and scan all have to agree on how a book is named and which
// folders are safe to touch, so that logic lives here once.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { all, getSettings } from './db.js';

export const BOOK_EXTENSIONS = ['.epub', '.mobi', '.azw3', '.pdf', '.cbz'];
// Audiobooks are a folder of tracks as often as a single file, so every track
// format counts as a book file; the importer decides what to do with the set.
export const AUDIO_EXTENSIONS = ['.mp3', '.m4b', '.m4a', '.flac', '.ogg', '.opus'];

export const hasBookExtension = (file) =>
  [...BOOK_EXTENSIONS, ...AUDIO_EXTENSIONS].includes(path.extname(file).toLowerCase());

export const isAudioFile = (file) => AUDIO_EXTENSIONS.includes(path.extname(file).toLowerCase());

/**
 * The folder a book belongs in, honouring a book's own root, then its author's,
 * then the default for its media type. Falls back to the rootFolder setting so
 * an install that never created a second root keeps working.
 */
export function libraryRoot(book, author) {
  const roots = all('SELECT * FROM root_folders ORDER BY is_default DESC, id ASC');
  const byId = (id) => (id ? roots.find((row) => row.id === Number(id)) : null);
  const direct = byId(book?.root_folder_id) || byId(author?.root_folder_id);
  if (direct) return direct.path;

  const wanted = book?.media_type === 'audiobook' ? 'audiobook' : 'ebook';
  const match = roots.find((row) => row.media_type === wanted && row.is_default)
    || roots.find((row) => row.media_type === wanted)
    || roots[0];
  return match?.path || getSettings().rootFolder;
}

/** Strips characters that are invalid on Windows/SMB shares and trims trailing dots. */
export const sanitize = (value = '') => String(value)
  .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
  .replace(/\.+$/, '')
  .replace(/\s+/g, ' ')
  .trim();

export function sanitizePathTemplate(template) {
  return String(template)
    .split('/')
    .map((segment) => sanitize(segment))
    .filter(Boolean)
    .join('/');
}

function namingRelative(book, author, format) {
  const settings = getSettings();
  const year = (book.release_date || '').slice(0, 4) || 'Unknown Year';
  const tokens = {
    '{Author}': sanitize(author?.name || 'Unknown Author'),
    '{Title}': sanitize(book.title),
    '{Year}': year,
    '{Format}': format,
  };
  let relative = sanitizePathTemplate(settings.namingTemplate || '{Author}/{Title} ({Year})');
  for (const [token, value] of Object.entries(tokens)) relative = relative.split(token).join(value);
  return relative.replace(/\/{2,}/g, '/');
}

export function buildImportPath(book, author, release = {}) {
  const format = (release.format || 'epub').toLowerCase();
  return path.join(libraryRoot(book, author), `${namingRelative(book, author, format)}.${format}`);
}

/** A multi-file audiobook is a folder named by the template, with the tracks in it. */
export function buildAudiobookDir(book, author) {
  return path.join(libraryRoot(book, author), namingRelative(book, author, 'audiobook'));
}

/** True when `target` stays inside `root` (blocks ../ escapes and sibling folders). */
export function isInside(root, target) {
  const base = path.resolve(root || '/');
  const full = path.resolve(target || '/');
  return full === base || full.startsWith(`${base}${path.sep}`);
}

/** `Title.epub` → `Title (2).epub` when the target is already taken. */
export function availablePath(target, ignore = '') {
  const reserved = ignore ? path.resolve(ignore) : '';
  const ext = path.extname(target);
  const stem = target.slice(0, -ext.length || undefined);
  let candidate = target;
  for (let n = 2; n < 1000; n += 1) {
    if (!fs.existsSync(candidate) || path.resolve(candidate) === reserved) return candidate;
    candidate = `${stem} (${n})${ext}`;
  }
  return candidate;
}

/**
 * Moves a file, surviving Docker bind mounts. `rename` is atomic but fails with
 * EXDEV across devices, which is the normal case when /downloads and /books are
 * separate mounts — then it falls back to copy, verify and unlink so the source
 * is always gone once the function resolves.
 */
export async function moveFile(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  if (path.resolve(from) === path.resolve(to)) return 'same';
  try {
    await fsp.rename(from, to);
    return 'rename';
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
  }
  await fsp.copyFile(from, to);
  const [source, copied] = await Promise.all([fsp.stat(from), fsp.stat(to)]);
  if (source.size !== copied.size) {
    await fsp.rm(to, { force: true });
    throw new Error('Copy did not verify: the sizes differ');
  }
  await fsp.rm(from, { force: true });
  return 'copy';
}

/**
 * Puts a download into the library according to the configured import mode.
 *
 * `move` is the old behaviour: the file leaves downloads. `hardlink` shares the
 * inode, so a torrent can keep seeding the very file the library now shows; it
 * needs the downloads folder and the library on one filesystem and falls back to
 * a move when the link is refused, which keeps the "no copy left behind"
 * promise. `copy` leaves the download untouched and costs the disk space twice.
 *
 * Returns what happened so the caller can report a fallback instead of assuming.
 */
export async function placeFile(from, to, mode = 'move') {
  const how = ['hardlink', 'copy'].includes(mode) ? mode : 'move';
  if (how === 'move') return { method: await moveFile(from, to), source: 'moved' };

  await fsp.mkdir(path.dirname(to), { recursive: true });
  if (path.resolve(from) === path.resolve(to)) return { method: 'same', source: 'kept' };

  if (how === 'hardlink') {
    // Replacing a format in place: the old file has to go before a link exists,
    // and the download it is being replaced by is still there.
    await fsp.rm(to, { force: true }).catch(() => {});
    try {
      await fsp.link(from, to);
      return { method: 'hardlink', source: 'kept' };
    } catch (err) {
      // A link across mounts is impossible; fall through to a move so the import
      // still succeeds and nothing is duplicated.
      if (!['EXDEV', 'EPERM', 'EACCES', 'ENOSYS', 'EMLINK'].includes(err.code)) throw err;
      return { method: await moveFile(from, to), source: 'moved' };
    }
  }

  await fsp.copyFile(from, to);
  const [source, copied] = await Promise.all([fsp.stat(from), fsp.stat(to)]);
  if (source.size !== copied.size) {
    await fsp.rm(to, { force: true });
    throw new Error('Copy did not verify: the sizes differ');
  }
  return { method: 'copy', source: 'kept' };
}

/** Removes folders left empty after a move or delete, never above `root`. */
export async function pruneEmptyDirs(startDir, root) {
  if (!startDir || !root) return;
  let dir = path.resolve(startDir);
  const base = path.resolve(root);
  while (dir !== base && isInside(base, dir)) {
    try {
      const entries = await fsp.readdir(dir);
      if (entries.length) return;
      await fsp.rmdir(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

/** Format order from the preferred list; unknown formats rank last. */
export function formatRank(format, preferredFormat) {
  const order = String(preferredFormat || '')
    .split(',').map((f) => f.trim().toLowerCase()).filter(Boolean);
  const index = order.indexOf(String(format || '').toLowerCase());
  return index === -1 ? order.length + 1 : index;
}

/** The best (lowest) format rank a book could reach, used for upgrade decisions. */
export function cutoffRank(settings) {
  return formatRank(settings.cutoffFormat || 'epub', settings.preferredFormat);
}
