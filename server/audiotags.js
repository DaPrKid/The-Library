// ID3v2.3 for MP3, and a careful in-place text update for M4B atoms that are
// already in the file. Both writers replace the original only after the new
// bytes are on disk.
import fs from 'node:fs';

const textFrame = (id, value) => {
  const body = Buffer.concat([Buffer.from([3]), Buffer.from(String(value), 'utf8')]);
  const header = Buffer.alloc(10);
  header.write(id, 0, 4, 'latin1');
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
};

function apicFrame(image) {
  const mime = image.mime || 'image/jpeg';
  const body = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(`${mime}\0`),
    Buffer.from([3]),
    Buffer.from([0]),
    image.data,
  ]);
  const header = Buffer.alloc(10);
  header.write('APIC', 0, 4, 'latin1');
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

export function buildId3(meta = {}) {
  const frames = [];
  if (meta.title) frames.push(textFrame('TIT2', meta.title));
  if (meta.author) frames.push(textFrame('TPE1', meta.author));
  if (meta.series || meta.title) frames.push(textFrame('TALB', meta.series || meta.title));
  const year = String(meta.date || meta.year || '').slice(0, 4);
  if (/^\d{4}$/.test(year)) frames.push(textFrame('TYER', year));
  if (meta.narrator) frames.push(textFrame('TXXX', `narrator\0${meta.narrator}`));
  if (meta.cover?.data?.length) frames.push(apicFrame(meta.cover));
  const payload = Buffer.concat(frames);
  const header = Buffer.alloc(10);
  header.write('ID3', 0, 3, 'latin1');
  header[3] = 3;
  header[6] = (payload.length >> 21) & 0x7f;
  header[7] = (payload.length >> 14) & 0x7f;
  header[8] = (payload.length >> 7) & 0x7f;
  header[9] = payload.length & 0x7f;
  return Buffer.concat([header, payload]);
}

function stripId3(buffer) {
  if (buffer.length < 10 || buffer.toString('latin1', 0, 3) !== 'ID3') return buffer;
  const size = ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
  return buffer.subarray(Math.min(buffer.length, 10 + size));
}

export function replaceFile(filePath, bytes, mtime) {
  const temp = `${filePath}.shelfarr-tmp`;
  fs.writeFileSync(temp, bytes);
  const written = fs.statSync(temp).size;
  if (written !== bytes.length) {
    fs.rmSync(temp, { force: true });
    throw new Error('replacement file was the wrong size');
  }
  fs.renameSync(temp, filePath);
  if (mtime) fs.utimesSync(filePath, mtime, mtime);
}

export function readId3Tags(buffer) {
  if (!buffer || buffer.length < 10 || buffer.toString('latin1', 0, 3) !== 'ID3') return null;
  const version = buffer[3];
  const size = ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
  let offset = 10;
  const end = Math.min(buffer.length, 10 + size);
  const tags = { title: '', author: '', album: '', year: '', narrator: '', cover: null };
  while (offset + 10 <= end) {
    const id = buffer.toString('latin1', offset, offset + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const frameSize = version >= 4
      ? ((buffer[offset + 4] & 0x7f) << 21) | ((buffer[offset + 5] & 0x7f) << 14) | ((buffer[offset + 6] & 0x7f) << 7) | (buffer[offset + 7] & 0x7f)
      : buffer.readUInt32BE(offset + 4);
    if (frameSize <= 0) break;
    const start = offset + 10;
    const slice = buffer.subarray(start, Math.min(end, start + frameSize));
    const text = () => slice.subarray(1).toString('utf8').replace(/\0+$/g, '');
    if (id === 'TIT2') tags.title = text().trim();
    else if (id === 'TPE1') tags.author = text().trim();
    else if (id === 'TALB') tags.album = text().trim();
    else if (id === 'TYER' || id === 'TDRC') tags.year = text().trim().slice(0, 4);
    else if (id === 'TXXX') {
      const parts = text().split('\0');
      if (parts[0] === 'narrator') tags.narrator = (parts[1] || '').trim();
    } else if (id === 'APIC') tags.cover = Buffer.from(slice);
    offset = start + frameSize;
  }
  if (!tags.title && !tags.author && !tags.cover) return null;
  return tags;
}

export function writeMp3Metadata(filePath, meta = {}) {
  const original = fs.readFileSync(filePath);
  const mtime = fs.statSync(filePath).mtime;
  const next = Buffer.concat([buildId3(meta), stripId3(original)]);
  const tags = readId3Tags(next);
  if (!tags || (meta.title && tags.title !== meta.title) || (meta.author && tags.author !== meta.author)) {
    throw new Error('rewritten MP3 tags did not read back');
  }
  replaceFile(filePath, next, mtime);
  return { embedded: true, fields: ['title', 'author', 'album', 'year', 'cover'].filter((field) => (
    (field === 'title' && meta.title) || (field === 'author' && meta.author)
    || (field === 'album' && (meta.series || meta.title)) || (field === 'year' && meta.date)
    || (field === 'cover' && meta.cover?.data?.length)
  )) };
}

/** Replace an existing M4B text atom when the new text fits in the old one. */
export function writeM4bMetadata(filePath, meta = {}) {
  const original = fs.readFileSync(filePath);
  const mtime = fs.statSync(filePath).mtime;
  const next = Buffer.from(original);
  const fields = [];
  const put = (name, value) => {
    if (!value) return;
    const variants = [Buffer.concat([Buffer.from([0xa9]), Buffer.from(name)]), Buffer.from(`©${name}`)];
    const marker = variants.find((candidate) => next.indexOf(candidate) >= 0);
    if (!marker) return;
    const at = next.indexOf(marker);
    const start = at + marker.length;
    let end = start;
    while (end < next.length && next[end] >= 32 && next[end] < 127) end += 1;
    const room = end - start;
    const bytes = Buffer.from(String(value), 'utf8');
    if (!room || bytes.length > room) return;
    next.fill(32, start, end);
    bytes.copy(next, start);
    fields.push(name);
  };
  put('nam', meta.title);
  put('ART', meta.author);
  put('alb', meta.series || meta.title);
  put('day', String(meta.date || '').slice(0, 4));
  if (!fields.length) return { embedded: false, reason: 'no matching M4B text atoms' };
  replaceFile(filePath, next, mtime);
  return { embedded: true, fields };
}
