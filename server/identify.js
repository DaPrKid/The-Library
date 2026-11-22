// What a file already says about itself, before anyone searches a catalogue.
// Embedded tags win over the filename. A blank author is not guessed as Unknown.
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';

const textOf = (bytes) => {
  if (!bytes) return '';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return new TextDecoder('utf-8').decode(bytes);
};

const tag = (xml, name) => {
  const match = new RegExp(`<dc:${name}\\b[^>]*>([\\s\\S]*?)</dc:${name}>`, 'i').exec(xml || '');
  return match ? match[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';
};

export function readEpubIdentity(filePath) {
  let files;
  try {
    files = unzipSync(fs.readFileSync(filePath));
  } catch {
    return null;
  }
  const container = files['META-INF/container.xml'];
  if (!container) return null;
  const root = /full-path="([^"]+)"/i.exec(textOf(container));
  const opf = root ? files[root[1]] : null;
  if (!opf) return null;
  const xml = textOf(opf);
  const title = tag(xml, 'title');
  const author = tag(xml, 'creator');
  const isbn = (xml.match(/isbn[^0-9]*([0-9Xx-]{10,17})/i) || [])[1] || '';
  if (!title && !author) return null;
  return {
    title, author, isbn: isbn.replace(/-/g, ''),
    source: 'epub',
    confidence: title && author ? 0.92 : 0.55,
  };
}

function id3Text(frame) {
  if (!frame.length) return '';
  const encoding = frame[0];
  const body = frame.subarray(1);
  try {
    if (encoding === 1 || encoding === 2) return new TextDecoder('utf-16').decode(body).replace(/\0/g, '').trim();
    return new TextDecoder(encoding === 0 ? 'latin1' : 'utf-8').decode(body).replace(/\0/g, '').trim();
  } catch {
    return body.toString('latin1').replace(/\0/g, '').trim();
  }
}

export function readId3Identity(buffer) {
  if (buffer.length < 10 || buffer.toString('latin1', 0, 3) !== 'ID3') return null;
  const version = buffer[3];
  let size = ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
  let offset = 10;
  const end = Math.min(buffer.length, 10 + size);
  const fields = {};
  while (offset + 10 < end) {
    const id = buffer.toString('latin1', offset, offset + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const frameSize = version >= 4
      ? ((buffer[offset + 4] & 0x7f) << 21) | ((buffer[offset + 5] & 0x7f) << 14) | ((buffer[offset + 6] & 0x7f) << 7) | (buffer[offset + 7] & 0x7f)
      : buffer.readUInt32BE(offset + 4);
    const start = offset + 10;
    const slice = buffer.subarray(start, Math.min(end, start + frameSize));
    if (id === 'TIT2' || id === 'TPE1' || id === 'TALB') fields[id] = id3Text(slice);
    offset = start + frameSize;
    if (frameSize <= 0) break;
  }
  if (!fields.TIT2 && !fields.TPE1) return null;
  return {
    title: fields.TIT2 || '',
    author: fields.TPE1 || '',
    series: fields.TALB || '',
    source: 'id3',
    confidence: fields.TIT2 && fields.TPE1 ? 0.88 : 0.5,
  };
}

function printable(buffer, index) {
  const slice = buffer.subarray(index, Math.min(buffer.length, index + 160));
  const text = slice.toString('utf8').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.split('  ')[0].slice(0, 180);
}

function markerAt(buffer, name) {
  const variants = [Buffer.concat([Buffer.from([0xa9]), Buffer.from(name)]), Buffer.from(`©${name}`)];
  for (const marker of variants) {
    const at = buffer.indexOf(marker);
    if (at >= 0) return at + marker.length;
  }
  return -1;
}

export function readM4bIdentity(buffer) {
  const titleAt = markerAt(buffer, 'nam');
  const authorAt = markerAt(buffer, 'ART');
  if (titleAt < 0 && authorAt < 0) return null;
  const title = titleAt >= 0 ? printable(buffer, titleAt) : '';
  const author = authorAt >= 0 ? printable(buffer, authorAt) : '';
  if (!title && !author) return null;
  return {
    title, author, source: 'm4b',
    confidence: title && author ? 0.84 : 0.45,
  };
}

export function identityFromName(filePath, guess = {}) {
  const title = guess.title || path.basename(filePath, path.extname(filePath));
  const author = String(guess.author || '').trim();
  return {
    title,
    author,
    source: 'filename',
    confidence: author && title ? 0.6 : 0.25,
  };
}

/** Embedded tags when the file has them, otherwise the path. Never invents an author. */
export function identifyFile(filePath, guess = {}) {
  const ext = path.extname(filePath).toLowerCase();
  let embedded = null;
  if (ext === '.epub') embedded = readEpubIdentity(filePath);
  else if (ext === '.mp3') {
    const buf = fs.readFileSync(filePath);
    embedded = readId3Identity(buf);
  } else if (ext === '.m4b' || ext === '.m4a') {
    const buf = fs.readFileSync(filePath);
    embedded = readM4bIdentity(buf.subarray(0, Math.min(buf.length, 2_000_000)));
  }
  const named = identityFromName(filePath, guess);
  const chosen = embedded && embedded.confidence >= named.confidence ? embedded : named;
  return {
    title: chosen.title || named.title,
    author: chosen.author || '',
    isbn: embedded?.isbn || '',
    series: embedded?.series || '',
    source: chosen.source,
    confidence: chosen.confidence,
    unmatched: !chosen.author,
  };
}
