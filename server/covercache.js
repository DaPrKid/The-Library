// Cover bytes live under the data directory. A successful download is the only
// thing written there. A timeout or a rejected response is remembered for a
// short while and then tried again, so a VPN blip cannot poison the cache.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './db.js';

const MIN_BYTES = 100;
const NEGATIVE_MS = 60_000;

const negatives = new Map();

export function coverCacheDir() {
  return path.join(paths.data, 'covers');
}

function cachePath(url) {
  const name = createHash('sha1').update(String(url)).digest('hex');
  return path.join(coverCacheDir(), name);
}

export function imageType(bytes) {
  if (!bytes || bytes.length < MIN_BYTES) return '';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  const head = bytes.subarray(0, 12).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  return '';
}

export function readCachedCover(url) {
  const file = cachePath(url);
  if (!fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  const type = imageType(bytes);
  if (!type) {
    fs.rmSync(file, { force: true });
    return null;
  }
  return { bytes, type };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Download a cover, following redirects, and keep it only when the bytes are
 * a real image. `delays` is the wait before each attempt, so tests can skip
 * the backoff and a flaky CDN gets more than one chance.
 */
export async function storeCover(url, {
  fetchImpl = fetch,
  delays = [0, 700, 2000],
  timeoutMs = 20000,
  negativeMs = NEGATIVE_MS,
} = {}) {
  const cached = readCachedCover(url);
  if (cached) return cached;
  const failedAt = negatives.get(url);
  if (failedAt && Date.now() - failedAt < negativeMs) {
    throw new Error('cover lookup failed recently');
  }
  let lastError = new Error('cover lookup failed');
  for (const delay of delays) {
    if (delay) await sleep(delay);
    try {
      const response = await fetchImpl(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'User-Agent': 'Shelfarr/1.0' },
      });
      if (!response.ok) throw new Error(`cover lookup returned ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const type = imageType(bytes);
      if (!type) throw new Error('cover lookup did not return an image');
      const file = cachePath(url);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.tmp`;
      fs.writeFileSync(temp, bytes);
      fs.renameSync(temp, file);
      negatives.delete(url);
      return { bytes, type };
    } catch (err) {
      lastError = err;
    }
  }
  negatives.set(url, Date.now());
  throw lastError;
}
