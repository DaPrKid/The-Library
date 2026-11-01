// Remote path mapping.
//
// A download client in another container (or on another machine) reports paths
// from its own filesystem. If it says /downloads/Book.epub and this container has
// that folder as /mnt/user/downloads, the import fails even though the file is
// right there. A mapping translates the client's view into this one.
import path from 'node:path';
import { all, get, run, now } from './db.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

export function listMappings(clientId = null) {
  if (clientId === null || clientId === undefined || clientId === '') {
    return all('SELECT * FROM path_mappings ORDER BY id ASC');
  }
  return all('SELECT * FROM path_mappings WHERE client_id = ? OR client_id IS NULL ORDER BY client_id IS NULL ASC, id ASC',
    Number(clientId));
}

export function createMapping({ clientId = null, remotePath, localPath }) {
  const remote = String(remotePath || '').trim();
  const local = String(localPath || '').trim();
  if (!remote || !local) throw fail(400, 'Both the client path and the local path are required');
  if (!remote.startsWith('/') || !local.startsWith('/')) throw fail(400, 'Use absolute paths, for example /downloads and /mnt/user/downloads');

  const info = run('INSERT INTO path_mappings(client_id, remote_path, local_path, created_at) VALUES(?,?,?,?)',
    clientId ? Number(clientId) : null, remote.replace(/\/+$/, ''), local.replace(/\/+$/, ''), now());
  return get('SELECT * FROM path_mappings WHERE id = ?', Number(info.lastInsertRowid));
}

export function updateMapping(id, patch = {}) {
  const row = get('SELECT * FROM path_mappings WHERE id = ?', Number(id));
  if (!row) throw fail(404, 'Path mapping not found');
  const remote = String(patch.remotePath ?? row.remote_path).trim().replace(/\/+$/, '');
  const local = String(patch.localPath ?? row.local_path).trim().replace(/\/+$/, '');
  if (!remote || !local) throw fail(400, 'Both the client path and the local path are required');
  run('UPDATE path_mappings SET client_id = ?, remote_path = ?, local_path = ? WHERE id = ?',
    patch.clientId === undefined ? row.client_id : (patch.clientId ? Number(patch.clientId) : null),
    remote, local, row.id);
  return get('SELECT * FROM path_mappings WHERE id = ?', row.id);
}

export function deleteMapping(id) {
  const row = get('SELECT * FROM path_mappings WHERE id = ?', Number(id));
  if (!row) throw fail(404, 'Path mapping not found');
  run('DELETE FROM path_mappings WHERE id = ?', row.id);
  return { ok: true };
}

/**
 * Rewrites a path reported by a client. The longest matching remote prefix wins,
 * so a broad mapping can be narrowed for one client. A path that matches nothing
 * is returned untouched: guessing would be worse than an honest import failure.
 */
export function translatePath(clientId, value) {
  if (!value) return value;
  const mappings = listMappings(clientId).filter((row) => row.remote_path);
  let best = null;
  for (const row of mappings) {
    const remote = row.remote_path.replace(/\/+$/, '');
    if (value === remote || value.startsWith(`${remote}/`)) {
      if (!best || remote.length > best.remote_path.length) best = row;
    }
  }
  if (!best) return value;

  const remote = best.remote_path.replace(/\/+$/, '');
  const rest = value.slice(remote.length).replace(/^\/+/, '');
  return rest ? path.join(best.local_path, rest) : best.local_path;
}
