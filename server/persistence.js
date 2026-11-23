// Is the storage this container was given actually storage?
//
// The failure this exists for: a missing `-v` mount means the app quietly writes
// its database inside the container, and the whole library "vanishes" on the next
// `docker compose down`. A path can exist, be writable, and still be the wrong
// place, so the report says both things separately.
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './db.js';

const isDirectory = (folder) => {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
};

const isWritable = (folder) => {
  try {
    fs.accessSync(folder, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * A directory is "its own filesystem" when its device differs from its parent's.
 * That is true of a bind mount or a volume, and false of a folder created inside
 * the image — which is exactly the distinction worth reporting.
 */
const isMount = (folder) => {
  try {
    const self = fs.statSync(folder);
    const parent = fs.statSync(path.dirname(folder));
    return self.dev !== parent.dev;
  } catch {
    return false;
  }
};

/**
 * One report for `/api/health` and Settings → Maintenance. Folder paths are
 * deliberately not included: health is unauthenticated, and the paths are
 * already in the startup log for whoever runs the container.
 */
export function persistenceReport() {
  const folders = [
    { name: 'data', folder: paths.data },
    { name: 'library', folder: paths.library },
    { name: 'downloads', folder: paths.downloads },
  ].map(({ name, folder }) => ({
    name,
    exists: isDirectory(folder),
    writable: isWritable(folder),
    mounted: isMount(folder),
  }));

  const docker = fs.existsSync('/.dockerenv');
  const problems = [];
  for (const entry of folders) {
    if (!entry.writable) problems.push(`${entry.name} is not writable`);
    // Only meaningful inside a container: on a bare host nothing is mounted.
    else if (docker && !entry.mounted) problems.push(`${entry.name} is not a mount — it lives inside the container`);
  }

  return { docker, folders, ok: problems.length === 0, problems };
}
