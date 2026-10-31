// Scheduled backups.
//
// A download is only a backup if it happens without anyone remembering to click.
// This keeps a rolling set of VACUUM INTO copies in a folder and prunes the
// oldest, so the database is never more than one interval away from recovery.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { db, get, getSettings, logEvent, paths, setSettings } from './db.js';

const CHECK_MS = Number(process.env.BACKUP_CHECK_MS || 15 * 60_000);

export const backupState = { running: false, lastError: null, lastRunAt: null };

const stamp = (date = new Date()) => date.toISOString().replace(/[:.]/g, '-').replace('Z', '');

export function backupFolder(settings = getSettings()) {
  const configured = String(settings.backupFolder || '').trim();
  return configured || path.join(paths.data, 'backups');
}

/** The rolling set of copies on disk, newest first. */
export async function listBackups(settings = getSettings()) {
  const folder = backupFolder(settings);
  let entries = [];
  try {
    entries = await fsp.readdir(folder);
  } catch {
    return { folder, files: [] };
  }
  const files = [];
  for (const name of entries) {
    if (!/^shelfarr-.*\.db$/.test(name)) continue;
    const full = path.join(folder, name);
    const stat = await fsp.stat(full).catch(() => null);
    if (stat) files.push({ name, path: full, size: stat.size, modifiedAt: stat.mtime.toISOString() });
  }
  files.sort((a, b) => (a.name < b.name ? 1 : -1));
  return { folder, files };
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
    const size = (await fsp.stat(target)).size;
    const removed = await pruneBackups(folder, keep);
    setSettings({ lastBackupAt: new Date().toISOString() });
    logEvent('backup', 'Database backup',
      `Wrote ${name} (${Math.round(size / 1024)} KB)${removed.length ? `, removed ${removed.length} old cop${removed.length === 1 ? 'y' : 'ies'}` : ''}`);
    return { ok: true, file: target, size, kept: keep, removed, reason };
  } catch (err) {
    backupState.lastError = err.message;
    logEvent('backupFailed', 'Database backup', err.message);
    throw Object.assign(new Error(`Backup failed: ${err.message}`), { status: 500 });
  } finally {
    backupState.running = false;
  }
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

export { get };
