// What the process can actually store, reported by /api/health and at startup.
// A container that forgot its volumes still boots; this says so before the
// library written into the container filesystem disappears with it.
import fs from 'node:fs';
import path from 'node:path';
import { get, paths } from './db.js';

function inspectDir(dir) {
  const resolved = path.resolve(dir);
  try {
    fs.accessSync(resolved, fs.constants.W_OK);
  } catch (err) {
    return { path: resolved, writable: false, mounted: false, error: err.code || err.message };
  }

  let mounted = false;
  try {
    const self = fs.statSync(resolved);
    const parent = fs.statSync(path.dirname(resolved));
    // A bind mount or named volume has a different device from its parent.
    mounted = self.dev !== parent.dev;
  } catch {
    mounted = false;
  }
  return { path: resolved, writable: true, mounted };
}

/** Writable paths plus whether the database file can be read. */
export function persistenceReport() {
  const data = inspectDir(paths.data);
  const library = inspectDir(paths.library);
  const downloads = inspectDir(paths.downloads);
  let database = 'ok';
  try {
    get('SELECT 1 AS ok');
  } catch (err) {
    database = err.message;
  }

  // DATA_DIR=/data is the image contract. /.dockerenv is Docker's own marker.
  const inDocker = fs.existsSync('/.dockerenv') || process.env.DATA_DIR === '/data';
  return {
    ok: data.writable && library.writable && downloads.writable && database === 'ok',
    inDocker,
    data,
    library,
    downloads,
    database,
  };
}

/** One or two lines for the boot log. Never throws. */
export function persistenceWarning() {
  try {
    const report = persistenceReport();
    if (!report.ok) {
      const broken = [report.data, report.library, report.downloads]
        .filter((dir) => !dir.writable)
        .map((dir) => dir.path)
        .join(', ');
      return `Storage is not writable${broken ? `: ${broken}` : ''}. Imported books and the database cannot be saved.`;
    }
    if (report.inDocker && !report.data.mounted) {
      return 'DATA_DIR is not a mounted volume. The database is inside the container filesystem and will be lost when the container is removed. Mount a volume on /data.';
    }
    return '';
  } catch (err) {
    return `Could not check storage: ${err.message}`;
  }
}
