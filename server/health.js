// The problems a person can act on, collected in one list.
//
// A missing root, a quarantined indexer, a download client that last failed,
// and a database that is not on a Docker volume used to be separate logs.
import fs from 'node:fs';
import { all, run, now } from './db.js';
import { listRoots } from './roots.js';
import { persistenceReport } from './persistence.js';

/** Remember whether a download client answered. A release failure is not one of these. */
export function noteClient(id, error) {
  if (!id) return;
  if (error) {
    run('UPDATE clients SET last_failed_at = ?, last_error = ? WHERE id = ?',
      now(), String(error).slice(0, 300), Number(id));
    return;
  }
  run("UPDATE clients SET last_ok_at = ?, last_error = '' WHERE id = ?", now(), Number(id));
}

function writable(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Every current problem, errors first. */
export function healthIssues() {
  const issues = [];

  for (const root of listRoots()) {
    if (!root.path || !fs.existsSync(root.path)) {
      issues.push({
        level: 'error', source: 'root',
        message: `${root.media_type === 'audiobook' ? 'Audiobook' : 'Ebook'} root ${root.path || '(unset)'} does not exist`,
      });
    } else if (!writable(root.path)) {
      issues.push({
        level: 'error', source: 'root',
        message: `Root folder ${root.path} is not writable`,
      });
    }
  }

  for (const indexer of all('SELECT * FROM indexers')) {
    if (!indexer.quarantined_at) continue;
    issues.push({
      level: 'error', source: 'indexer',
      message: `${indexer.name} is switched off: ${indexer.quarantine_reason || indexer.last_error || 'too many failed searches'}`,
    });
  }

  for (const client of all("SELECT * FROM clients WHERE enabled = 1 AND type != 'builtin'")) {
    if (!String(client.host || '').trim()) {
      issues.push({
        level: 'error', source: 'client',
        message: `${client.name} has no host`,
      });
    } else if (client.last_error) {
      issues.push({
        level: 'warning', source: 'client',
        message: `${client.name} last failed: ${client.last_error}`,
      });
    }
  }

  const storage = persistenceReport();
  if (!storage.ok) {
    issues.push({ level: 'error', source: 'storage', message: 'The database or a library folder is not writable' });
  } else if (storage.inDocker && !storage.data.mounted) {
    issues.push({
      level: 'warning', source: 'storage',
      message: 'The database is not on a mounted volume and will be lost when the container is removed',
    });
  }

  return issues.sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1));
}
