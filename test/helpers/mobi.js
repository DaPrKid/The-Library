// Builds small synthetic MOBI/AZW3 files for the format tests. They follow the
// real PalmDB + PalmDOC + MOBI + EXTH layout, but are not meant to be opened by
// a Kindle.
export const MOBI_HEADER_LENGTH = 232;

export const uint32 = (value) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value, 0);
  return buffer;
};

function exthBlock(records) {
  const body = records.map(({ type, data }) => {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const record = Buffer.alloc(8 + payload.length);
    record.writeUInt32BE(type, 0);
    record.writeUInt32BE(8 + payload.length, 4);
    payload.copy(record, 8);
    return record;
  });
  const block = Buffer.alloc(12 + body.reduce((sum, part) => sum + part.length, 0));
  block.write('EXTH', 0, 'latin1');
  block.writeUInt32BE(block.length, 4);
  block.writeUInt32BE(records.length, 8);
  let pos = 12;
  for (const part of body) {
    part.copy(block, pos);
    pos += part.length;
  }
  return block;
}

export const NONE32 = 0xffffffff;

export function buildHeaderRecord({
  version = 6, title = 'Fixture Title', author = 'Fixture Author', exth = [],
  compression = 1, extraFlags = 0, firstText = 1, lastText = 1, textLength = 0,
  textCount = 1, firstImage = 0xFFFFFFFF, slack = 512, encoding = 65001,
  encryption = 0, kf8 = false, skel = NONE32, frag = NONE32, fdst = NONE32, fdstCount = 0,
} = {}) {
  const headerLength = kf8 ? 264 : MOBI_HEADER_LENGTH;
  const exthStart = 16 + headerLength;
  const records = [];
  if (author) records.push({ type: 100, data: author });
  if (title) records.push({ type: 503, data: title });
  records.push(...exth);
  const block = exthBlock(records);
  const nameOffset = exthStart + block.length + ((4 - ((exthStart + block.length) % 4)) % 4);
  const name = Buffer.from(title, 'utf8');
  const record = Buffer.alloc(Math.max(nameOffset + name.length + slack, 272));
  record.writeUInt16BE(compression, 0);
  record.writeUInt32BE(textLength, 4);
  record.writeUInt16BE(textCount, 8);
  record.writeUInt16BE(4096, 10);
  record.writeUInt16BE(encryption, 12);
  record.write('MOBI', 16, 'latin1');
  record.writeUInt32BE(headerLength, 20);
  record.writeUInt32BE(2, 24);
  record.writeUInt32BE(encoding, 28);
  record.writeUInt32BE(version, 36);
  record.writeUInt32BE(nameOffset, 84);
  record.writeUInt32BE(name.length, 88);
  record.writeUInt32BE(firstImage, 108);
  record.writeUInt32BE(0x40, 128);
  if (kf8) {
    record.writeUInt32BE(fdst, 192);
    record.writeUInt32BE(fdstCount, 196);
    record.writeUInt32BE(NONE32, 244);
    record.writeUInt32BE(frag, 248);
    record.writeUInt32BE(skel, 252);
  } else {
    record.writeUInt16BE(firstText, 192);
    record.writeUInt16BE(lastText, 194);
  }
  record.writeUInt32BE(extraFlags, 240);
  block.copy(record, exthStart);
  name.copy(record, nameOffset);
  return record;
}

export function assemblePalmDb(records) {
  const count = records.length;
  const headerSize = 78 + count * 8 + 2;
  const header = Buffer.alloc(headerSize);
  header.write('test', 0, 'latin1');
  header.writeUInt16BE(count, 76);
  let offset = headerSize;
  for (let i = 0; i < count; i += 1) {
    header.writeUInt32BE(offset, 78 + i * 8);
    offset += records[i].length;
  }
  return Buffer.concat([header, ...records]);
}

export function mobiBuffer({
  title = 'Old Title', author = 'Old Author', version = 6, textHtml = '<html><body><p>Hello</p></body></html>',
  compression = 1, slack = 512, extraExth = [], hybrid = false, recordBytes = null, encoding = 65001,
} = {}) {
  const text = Buffer.from(textHtml, 'utf8');
  const textRecord = recordBytes || text;
  const makeHeader = (headerVersion, extra = [], firstText = 1, lastText = 1) => buildHeaderRecord({
    version: headerVersion, title, author, compression, textLength: text.length, textCount: 1,
    firstText, lastText, slack, exth: extra, encoding,
  });
  if (!hybrid) return assemblePalmDb([makeHeader(version, extraExth), textRecord]);
  const header = makeHeader(6, [{ type: 121, data: uint32(2) }, ...extraExth], 1, 1);
  const kf8Header = makeHeader(8, [], 4, 4);
  const kf8Text = Buffer.from('<html><body><p>KF8 text</p></body></html>', 'utf8');
  return assemblePalmDb([header, textRecord, Buffer.from('BOUNDARY', 'latin1'), kf8Header, kf8Text]);
}

/** Forward variable-length number used by INDX entries (high bit set on last byte). */
export function encodeVarLen(value) {
  const bytes = [];
  let rest = value;
  do {
    bytes.unshift(rest & 0x7f);
    rest = Math.floor(rest / 128);
  } while (rest > 0);
  bytes[bytes.length - 1] |= 0x80;
  return Buffer.from(bytes);
}

/** Builds one INDX index: header record with TAGX, plus its entry record. */
export function buildIndex({ entries, tags }) {
  const controlBytes = 1;
  const tagxLength = 12 + tags.length * 4;
  const tagx = Buffer.alloc(tagxLength);
  tagx.write('TAGX', 0, 'latin1');
  tagx.writeUInt32BE(tagxLength, 4);
  tagx.writeUInt32BE(controlBytes, 8);
  tags.forEach((tag, i) => {
    const at = 12 + i * 4;
    tagx[at] = tag.tag;
    tagx[at + 1] = tag.values;
    tagx[at + 2] = tag.mask;
    tagx[at + 3] = 0;
  });
  const headerLength = 28;
  const header = Buffer.alloc(Math.max(56, headerLength + tagxLength));
  header.write('INDX', 0, 'latin1');
  header.writeUInt32BE(headerLength, 4);
  header.writeUInt32BE(1, 24);
  tagx.copy(header, headerLength);

  const bodies = entries.map((entry) => {
    const name = Buffer.from(String(entry.name), 'latin1');
    let control = 0;
    const values = [];
    for (const tag of tags) {
      const list = entry.tags[tag.tag];
      if (list && list.length) {
        control |= tag.mask;
        for (const item of list) values.push(encodeVarLen(item));
      }
    }
    return Buffer.concat([Buffer.from([name.length]), name, Buffer.from([control]), ...values]);
  });
  let at = 28;
  const offsets = bodies.map((body) => {
    const offset = at;
    at += body.length;
    return offset;
  });
  const idxt = at;
  const record = Buffer.alloc(idxt + 4 + entries.length * 2);
  record.write('INDX', 0, 'latin1');
  record.writeUInt32BE(28, 4);
  record.writeUInt32BE(idxt, 20);
  record.writeUInt32BE(entries.length, 24);
  bodies.forEach((body, i) => {
    body.copy(record, offsets[i]);
    record.writeUInt16BE(offsets[i], idxt + 4 + i * 2);
  });
  record.write('IDXT', idxt, 'latin1');
  return [header, record];
}

/**
 * Builds a synthetic standalone AZW3 (KF8) file. Skeletons are HTML strings;
 * each fragment's `at` is the byte position in its skeleton where its text goes.
 */
export function azw3Records({
  title = 'KF8 Book', author = 'KF8 Author', encryption = 0, compression = 1,
  skeletons = [{
    html: '<html><head><title>KF8 Chapter</title></head><body><p></p></body></html>',
    fragments: [{ at: 54, text: 'KF8 chapter one.' }],
  }],
  damaged = null, slack = 512,
} = {}) {
  const laidOut = [];
  const rawParts = [];
  let cursor = 0;
  for (const skeleton of skeletons) {
    const html = Buffer.from(skeleton.html, 'utf8');
    const parts = (skeleton.fragments || []).map((fragment) => ({
      at: fragment.at,
      data: Buffer.from(fragment.text, 'utf8'),
    }));
    laidOut.push({ start: cursor, html, parts });
    rawParts.push(html);
    cursor += html.length;
    for (const part of parts) {
      rawParts.push(part.data);
      cursor += part.data.length;
    }
  }
  const raw = Buffer.concat(rawParts);
  const skeletonEntries = [];
  const fragmentEntries = [];
  for (const entry of laidOut) {
    skeletonEntries.push({ name: '0', tags: { 1: [entry.parts.length], 6: [entry.start, entry.html.length] } });
    let fragmentOffset = 0;
    for (const part of entry.parts) {
      fragmentEntries.push({
        name: String(entry.start + part.at),
        tags: { 4: [0], 6: [fragmentOffset, part.data.length] },
      });
      fragmentOffset += part.data.length;
    }
  }
  if (damaged === 'missing-fragments' && fragmentEntries.length) fragmentEntries.pop();
  const [skelHeader, skelRecord] = buildIndex({
    entries: skeletonEntries,
    tags: [{ tag: 1, values: 1, mask: 1 }, { tag: 6, values: 2, mask: 2 }],
  });
  const [fragHeader, fragRecord] = buildIndex({
    entries: fragmentEntries,
    tags: [{ tag: 4, values: 1, mask: 1 }, { tag: 6, values: 2, mask: 2 }],
  });
  const header = buildHeaderRecord({
    kf8: true, version: 8, title, author, compression, textLength: raw.length, textCount: 1,
    encryption, skel: 2, frag: 4, slack,
  });
  const records = [header, raw, skelHeader, skelRecord, fragHeader, fragRecord];
  if (damaged === 'fragment-index') {
    records[4] = Buffer.concat([Buffer.from('JUNK', 'latin1'), records[4].subarray(4)]);
  }
  if (damaged === 'skeleton-index') {
    records[2] = records[2].subarray(0, 12);
  }
  return records;
}

export function azw3Buffer(options = {}) {
  return assemblePalmDb(azw3Records(options));
}

/** A hybrid file: MOBI 6 half, BOUNDARY record, then the KF8 half. */
export function hybridBuffer({
  title = 'Old Title', author = 'Old Author', mobiText = '<html><body><p>Old MOBI6 text.</p></body></html>',
  kf8 = {}, slack = 512,
} = {}) {
  const mobiTextBytes = Buffer.from(mobiText, 'utf8');
  const header = buildHeaderRecord({
    version: 6, title, author, textLength: mobiTextBytes.length, textCount: 1,
    firstText: 1, lastText: 1, slack, exth: [{ type: 121, data: uint32(2) }],
  });
  const boundary = Buffer.from('BOUNDARY', 'latin1');
  const kf8Records = azw3Records({ title, author, slack, ...kf8 });
  return assemblePalmDb([header, mobiTextBytes, boundary, ...kf8Records]);
}
