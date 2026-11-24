// Scheduled backups, and the way back from one.
//
// A download is only a backup if it happens without anyone remembering to click,
// and a copy is only a backup if it can be restored. This keeps a rolling set of
// VACUUM INTO copies in a folder, checks each one's integrity, and can swap a
// chosen copy back in without leaving the machine.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  closeDatabase, db, dbPath, getSettings, logEvent, paths, reopenDatabase, setSettings,
} from './db.js';

const CHECK_MS = Number(process.env.BACKUP_CHECK_MS || 15 * 60_000);

export const backupState = { running: false, lastError: null, lastRunAt: null };

const stamp = (date = new Date()) => date.toISOString().replace(/[:.]/g, '-').replace('Z', '');
const BACKUP_NAME = /^shelfarr-.*\.db$/;
const SAFETY_NAME = /^pre-restore-.*\.db$/;

export function backupFolder(settings = getSettings()) {
  const configured = String(settings.backupFolder || '').trim();
  return configured || path.join(paths.data, 'backups');
}

async function names(folder) {
  try {
    return await fsp.readdir(folder);
  } catch {
    return [];
  }
}

/** The rolling set of copies on disk, newest first. */
export async function listBackups(settings = getSettings()) {
  const folder = backupFolder(settings);
  const files = [];
  for (const name of await names(folder)) {
    if (!BACKUP_NAME.test(name)) continue;
    const full = path.join(folder, name);
    const stat = await fsp.stat(full).catch(() => null);
    if (stat) files.push({ name, path: full, size: stat.size, modifiedAt: stat.mtime.toISOString() });
  }
  files.sort((a, b) => (a.name < b.name ? 1 : -1));
  return { folder, files };
}

/** The copies taken automatically before a restore, which are never pruned. */
export async function safetyCopies(settings = getSettings()) {
  const folder = backupFolder(settings);
  return (await names(folder)).filter((name) => SAFETY_NAME.test(name)).sort().reverse();
}

/** Removes all but the newest `keep` copies. Never deletes anything else. */
async function pruneBackups(folder, keep) {
  const { files } = await listBackups({ backupFolder: folder });
  const removed = [];
  for (const file of files.slice(keep)) {
    await fsp.rm(file.path, { force: true }).catch(() => {});
    removed.push(file.name);
  }
  return removed;
}

/** Resolves a backup name inside the backup folder, refusing anything outside it. */
export function resolveBackup(name, settings = getSettings()) {
  const base = path.basename(String(name || ''));
  if (!BACKUP_NAME.test(base)) {
    throw Object.assign(new Error('That is not a Shelfarr backup file'), { status: 400 });
  }
  const full = path.join(backupFolder(settings), base);
  if (!fs.existsSync(full)) {
    throw Object.assign(new Error('That backup is no longer on disk'), { status: 404 });
  }
  return full;
}

/**
 * Opens a copy read-only and asks SQLite whether it is intact. A copy that fails
 * this is worse than no copy, because it is only discovered when it is needed.
 */
export function verifyBackup(name) {
  const full = resolveBackup(name);
  const stat = fs.statSync(full);
  const base = { file: path.basename(full), path: full, size: stat.size, modifiedAt: stat.mtime.toISOString() };
  let handle;
  try {
    handle = new DatabaseSync(full, { readOnly: true });
    const rows = handle.prepare('PRAGMA integrity_check').all();
    const verdict = String(Object.values(rows[0] || {})[0] || '');
    if (verdict.toLowerCase() !== 'ok') throw new Error(`integrity check said: ${verdict}`);
    const hasBooks = handle.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'books'"
    ).get().n;
    if (!hasBooks) throw new Error('it is a SQLite database but not a Shelfarr one');
    const books = handle.prepare('SELECT COUNT(*) AS n FROM books').get().n;
    return { ...base, ok: true, books };
  } catch (err) {
    return { ...base, ok: false, error: err.message };
  } finally {
    try { handle?.close(); } catch { /* nothing to do */ }
  }
}

/**
 * Writes one consistent copy of the database. `VACUUM INTO` is safe while the
 * server is running and produces a single self-contained file.
 */
export async function runBackup({ reason = 'manual' } = {}) {
  if (backupState.running) {
    return { skipped: 'A backup is already running', ...backupState };
  }
  const settings = getSettings();
  const folder = backupFolder(settings);
  const keep = Math.min(Math.max(Number(settings.backupKeep) || 7, 1), 100);
  const name = `shelfarr-${stamp()}.db`;
  const target = path.join(folder, name);

  backupState.running = true;
  backupState.lastError = null;
  backupState.lastRunAt = new Date().toISOString();
  try {
    await fsp.mkdir(folder, { recursive: true });
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);

    // A copy nobody has opened is a guess. Fail loudly rather than keep it.
    const check = verifyBackup(name);
    if (!check.ok) {
      await fsp.rm(target, { force: true }).catch(() => {});
      throw new Error(`the new copy failed its integrity check: ${check.error}`);
    }

    const size = (await fsp.stat(target)).size;
    const removed = await pruneBackups(folder, keep);
    setSettings({ lastBackupAt: new Date().toISOString() });
    logEvent('backup', 'Database backup',
      `Wrote ${name} (${Math.round(size / 1024)} KB, verified)${removed.length ? `, removed ${removed.length} old cop${removed.length === 1 ? 'y' : 'ies'}` : ''}`);
    return { ok: true, file: target, size, books: check.books, kept: keep, removed, reason };
  } catch (err) {
    backupState.lastError = err.message;
    logEvent('backupFailed', 'Database backup', err.message);
    throw Object.assign(new Error(`Backup failed: ${err.message}`), { status: 500 });
  } finally {
    backupState.running = false;
  }
}

/**
 * Replaces the live database with a chosen copy. The current database is copied
 * to `pre-restore-*.db` first, so a restore chosen in haste can itself be undone.
 */
export async function restoreBackup(name) {
  if (backupState.running) {
    throw Object.assign(new Error('A backup is running; try again in a moment'), { status: 409 });
  }
  const check = verifyBackup(name);
  if (!check.ok) {
    throw Object.assign(new Error(`That backup cannot be restored: ${check.error}`), { status: 400 });
  }

  const folder = backupFolder();
  await fsp.mkdir(folder, { recursive: true });
  const safetyName = `pre-restore-${stamp()}.db`;
  const safetyPath = path.join(folder, safetyName);

  backupState.running = true;
  try {
    // Snapshot what is live right now before anything is replaced.
    db.exec(`VACUUM INTO '${safetyPath.replace(/'/g, "''")}'`);

    closeDatabase();
    try {
      const temp = `${dbPath}.restore-${Date.now()}`;
      fs.copyFileSync(check.path, temp);
      for (const suffix of ['-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
      fs.renameSync(temp, dbPath);
    } catch (err) {
      // Put the original database back rather than leave the app without one.
      reopenDatabase();
      throw Object.assign(new Error(`Restore failed: ${err.message}`), { status: 500 });
    }

    reopenDatabase();
    logEvent('restore', 'Database', `Restored ${check.file} (${check.books} books); previous database saved as ${safetyName}`);
    return {
      ok: true,
      file: check.file,
      books: check.books,
      safety: safetyName,
      size: fs.statSync(dbPath).size,
    };
  } catch (err) {
    backupState.lastError = err.message;
    if (err.status) throw err;
    throw Object.assign(new Error(`Restore failed: ${err.message}`), { status: 500 });
  } finally {
    backupState.running = false;
  }
}

/**
 * A backup is a copy of the whole database, which means it is also a copy of
 * every credential Shelfarr stores. Saying so next to the folder is cheaper than
 * discovering it when a copy ends up somewhere shared.
 */
function backupWarnings(settings, folder) {
  const warnings = [
    'A backup contains the database in plain text: the SMTP password, the Prowlarr API key, '
      + 'download client passwords and the app API key are all inside it. Keep the folder private.',
  ];
  const dataFolder = path.resolve(paths.data);
  const resolved = path.resolve(folder);
  if (resolved !== dataFolder && !resolved.startsWith(`${dataFolder}${path.sep}`)) {
    warnings.unshift(`Backups are written to ${folder}, outside the data folder. That copy is not protected by whatever protects ${paths.data}.`);
  }
  return warnings;
}

/** One status payload for the Maintenance tab. */
export async function backupReport() {
  const settings = getSettings();
  const { folder, files } = await listBackups(settings);
  return {
    ...backupState,
    folder,
    keep: Math.min(Math.max(Number(settings.backupKeep) || 7, 1), 100),
    intervalHours: Number(settings.backupIntervalHours) || 0,
    lastBackupAt: settings.lastBackupAt || null,
    files,
    safety: await safetyCopies(settings),
    warnings: backupWarnings(settings, folder),
  };
}

export function startBackupWorker() {
  const tick = async () => {
    if (backupState.running) return;
    const settings = getSettings();
    const hours = Number(settings.backupIntervalHours) || 0;
    if (hours <= 0) return;
    const last = settings.lastBackupAt ? new Date(settings.lastBackupAt).getTime() : 0;
    if (last && Date.now() - last < hours * 3600_000) return;
    try {
      await runBackup({ reason: 'scheduled' });
    } catch (err) {
      console.error('[backup]', err.message);
    }
  };
  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const kickoff = setTimeout(tick, Number(process.env.BACKUP_START_DELAY_MS || 120_000));
  kickoff.unref?.();
  return timer;
}
