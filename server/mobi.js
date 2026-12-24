// MOBI and AZW3 metadata support, plus plain-text extraction for MOBI 6.
//
// A MOBI/AZW3 file is a Palm database: a header, a table of record offsets,
// then records. Record 0 holds the PalmDOC header, the MOBI header and (when
// present) the EXTH metadata block. AZW3 is the same container with a KF8
// header (version 8); hybrid files carry a second KF8 header record named by
// EXTH 121. Metadata is rewritten in the EXTH block(s), keeping every other
// record byte-identical.
import fs from 'node:fs';
import { plainText, writeFileAtomic } from './markup.js';

const ENCRYPTION_OFFSET = 12;
const MAGIC_OFFSET = 16;
const HEADER_LENGTH_OFFSET = 20;
const ENCODING_OFFSET = 28;
const FILE_VERSION_OFFSET = 36;
const FULL_NAME_OFFSET = 84;
const FULL_NAME_LENGTH_OFFSET = 88;
const FIRST_IMAGE_OFFSET = 108;
const EXTH_FLAGS_OFFSET = 128;
const FIRST_TEXT_OFFSET = 192;
const LAST_TEXT_OFFSET = 194;
const HUFF_RECORD_OFFSET = 112;
const HUFF_COUNT_OFFSET = 116;
const TRAILING_FLAGS_OFFSET = 242;
const FRAGMENT_INDEX_OFFSET = 248;
const SKELETON_INDEX_OFFSET = 252;
const NONE = 0xffffffff;
const EXTH_PRESENT = 0x40;
const COMPRESSION_NONE = 1;
const COMPRESSION_PALMDOC = 2;
const COMPRESSION_HUFF = 17480;

const EXTH_AUTHOR = 100;
const EXTH_PUBLISHER = 101;
const EXTH_DESCRIPTION = 103;
const EXTH_ISBN = 104;
const EXTH_PUBLISHED_DATE = 106;
const EXTH_KF8_BOUNDARY = 121;
const EXTH_COVER_OFFSET = 201;
const EXTH_UPDATED_TITLE = 503;
const EXTH_LANGUAGE = 524;

const decode = (bytes, encoding) => (encoding === 'win1252'
  ? new TextDecoder('windows-1252').decode(bytes)
  : Buffer.from(bytes).toString('utf8'));

const CP1252_EXTRA = {
  '\u20ac': 0x80, '\u201a': 0x82, '\u0192': 0x83, '\u201e': 0x84, '\u2026': 0x85, '\u2020': 0x86,
  '\u2021': 0x87, '\u02c6': 0x88, '\u2030': 0x89, '\u0160': 0x8a, '\u2039': 0x8b, '\u0152': 0x8c,
  '\u017d': 0x8e, '\u2018': 0x91, '\u2019': 0x92, '\u201c': 0x93, '\u201d': 0x94, '\u2022': 0x95,
  '\u2013': 0x96, '\u2014': 0x97, '\u02dc': 0x98, '\u2122': 0x99, '\u0161': 0x9a, '\u203a': 0x9b,
  '\u0153': 0x9c, '\u017e': 0x9e, '\u0178': 0x9f,
};

const encode = (value, encoding) => {
  const text = String(value);
  if (encoding !== 'win1252') return Buffer.from(text, 'utf8');
  const bytes = [];
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code < 0x80 || (code >= 0xa0 && code <= 0xff)) bytes.push(code);
    else if (CP1252_EXTRA[ch] !== undefined) bytes.push(CP1252_EXTRA[ch]);
    else bytes.push(0x3f);
  }
  return Buffer.from(bytes);
};

const trimZeros = (data) => {
  let end = data.length;
  while (end > 0 && data[end - 1] === 0) end -= 1;
  return data.subarray(0, end);
};

function parsePalmDb(buf) {
  if (buf.length < 80) throw new Error('not a MOBI file');
  const count = buf.readUInt16BE(76);
  if (!count || 78 + count * 8 + 2 > buf.length) throw new Error('not a MOBI file');
  const offsets = [];
  for (let i = 0; i < count; i += 1) offsets.push(buf.readUInt32BE(78 + i * 8));
  for (let i = 0; i < count; i += 1) {
    if (offsets[i] < 78 + count * 8 + 2 || offsets[i] > buf.length) throw new Error('MOBI record table is damaged');
    if (i && offsets[i] < offsets[i - 1]) throw new Error('MOBI record table is damaged');
  }
  offsets.push(buf.length);
  return { count, offsets };
}

const recordAt = (buf, pdb, index) => buf.subarray(pdb.offsets[index], pdb.offsets[index + 1]);

const isHeaderRecord = (record) => record.length >= 132
  && ['MOBI', 'KF8'].includes(record.subarray(MAGIC_OFFSET, MAGIC_OFFSET + 4).toString('latin1'));

function parseExth(record, exthStart) {
  if (exthStart + 12 > record.length) return null;
  if (record.subarray(exthStart, exthStart + 4).toString('latin1') !== 'EXTH') return null;
  const length = record.readUInt32BE(exthStart + 4);
  const count = record.readUInt32BE(exthStart + 8);
  if (length < 12 || exthStart + length > record.length) return null;
  const records = [];
  let pos = exthStart + 12;
  for (let i = 0; i < count; i += 1) {
    if (pos + 8 > exthStart + length) break;
    const type = record.readUInt32BE(pos);
    const recordLength = record.readUInt32BE(pos + 4);
    if (recordLength < 8 || pos + recordLength > exthStart + length) break;
    records.push({ type, data: Buffer.from(record.subarray(pos + 8, pos + recordLength)) });
    pos += recordLength;
  }
  return { length, records };
}

const exthRecord = (records, type) => records.find((entry) => entry.type === type);
const exthValue = (records, type, encoding) => {
  const entry = exthRecord(records, type);
  return entry ? decode(trimZeros(entry.data), encoding).trim() : '';
};
const exthNumber = (records, type) => {
  const entry = exthRecord(records, type);
  if (!entry || entry.data.length < 4) return null;
  return entry.data.readUInt32BE(0);
};

const u32At = (record, offset) => (offset + 4 <= record.length ? record.readUInt32BE(offset) : NONE);
const u16At = (record, offset) => (offset + 2 <= record.length ? record.readUInt16BE(offset) : 0);

function headerInfo(record) {
  const headerLength = record.readUInt32BE(HEADER_LENGTH_OFFSET);
  const encoding = record.readUInt32BE(ENCODING_OFFSET) === 65001 ? 'utf8' : 'win1252';
  const version = record.readUInt32BE(FILE_VERSION_OFFSET);
  const exthStart = MAGIC_OFFSET + headerLength;
  const hasExth = (record.readUInt32BE(EXTH_FLAGS_OFFSET) & EXTH_PRESENT) !== 0;
  const exth = hasExth ? parseExth(record, exthStart) : null;
  const nameOffset = record.readUInt32BE(FULL_NAME_OFFSET);
  const nameLength = record.readUInt32BE(FULL_NAME_LENGTH_OFFSET);
  const fullNameBytes = nameLength > 0 && nameOffset + nameLength <= record.length
    ? Buffer.from(record.subarray(nameOffset, nameOffset + nameLength))
    : Buffer.alloc(0);
  const fullName = decode(fullNameBytes, encoding).replace(/\0+$/, '').trim();
  const extraFlags = headerLength >= 0xe4 && record.length >= TRAILING_FLAGS_OFFSET + 2
    ? record.readUInt16BE(TRAILING_FLAGS_OFFSET) : 0;
  return {
    headerLength, encoding, version, exthStart, records: exth?.records || [], fullName, fullNameBytes,
    compression: u16At(record, 0),
    textLength: u32At(record, 4),
    textCount: u16At(record, 8),
    encryption: u16At(record, ENCRYPTION_OFFSET),
    resourceStart: u32At(record, FIRST_IMAGE_OFFSET),
    huffRecord: u32At(record, HUFF_RECORD_OFFSET),
    huffCount: u32At(record, HUFF_COUNT_OFFSET),
    extraFlags,
    firstText: record.length >= LAST_TEXT_OFFSET + 2 ? record.readUInt16BE(FIRST_TEXT_OFFSET) : 1,
    frag: version >= 8 ? u32At(record, FRAGMENT_INDEX_OFFSET) : NONE,
    skel: version >= 8 ? u32At(record, SKELETON_INDEX_OFFSET) : NONE,
  };
}

/** Reads the metadata a MOBI/AZW3 file carries in its first header record. */
export function readMobiMetadata(filePath) {
  const buf = fs.readFileSync(filePath);
  const pdb = parsePalmDb(buf);
  const record0 = recordAt(buf, pdb, 0);
  if (!isHeaderRecord(record0)) throw new Error('not a MOBI file');
  const { encoding, records, fullName } = headerInfo(record0);
  const title = exthValue(records, EXTH_UPDATED_TITLE, encoding) || fullName;
  const author = exthValue(records, EXTH_AUTHOR, encoding);
  if (!title && !author) return null;
  const description = plainText(exthValue(records, EXTH_DESCRIPTION, encoding));
  return {
    title,
    authors: author ? [author] : [],
    author,
    series: '',
    seriesIndex: '',
    isbn: exthValue(records, EXTH_ISBN, encoding).replace(/[^0-9Xx]/g, '').toUpperCase(),
    language: exthValue(records, EXTH_LANGUAGE, encoding).slice(0, 5).toLowerCase(),
    publisher: exthValue(records, EXTH_PUBLISHER, encoding),
    date: exthValue(records, EXTH_PUBLISHED_DATE, encoding),
    description,
  };
}

/**
 * Rebuilds one MOBI header record with new EXTH records and a new full name.
 * Keeps the original record size when the new block fits its slack, so the
 * rest of the file can stay byte-identical.
 */
function rebuildHeaderRecord(original, updates, newTitle, encoding) {
  const { headerLength, exthStart, records: existing, fullNameBytes } = headerInfo(original);
  if (headerLength < 116 || exthStart > original.length) throw new Error('MOBI header is too short to hold metadata');
  const encoded = new Map();
  for (const [type, value] of updates) encoded.set(type, encode(value, encoding));
  if (encoded.has(EXTH_UPDATED_TITLE) && !encoded.has(99) && existing.some((entry) => entry.type === 99)) {
    encoded.set(99, encoded.get(EXTH_UPDATED_TITLE));
  }
  const managed = new Set(encoded.keys());
  const records = existing.filter((entry) => !managed.has(entry.type)).map((entry) => ({ type: entry.type, data: entry.data }));
  for (const [type, data] of encoded) records.push({ type, data });
  records.sort((a, b) => a.type - b.type);

  const total = 12 + records.reduce((sum, entry) => sum + 8 + entry.data.length, 0);
  const block = Buffer.alloc(total);
  block.write('EXTH', 0, 'latin1');
  block.writeUInt32BE(total, 4);
  block.writeUInt32BE(records.length, 8);
  let cursor = 12;
  for (const entry of records) {
    block.writeUInt32BE(entry.type, cursor);
    block.writeUInt32BE(8 + entry.data.length, cursor + 4);
    Buffer.from(entry.data).copy(block, cursor + 8);
    cursor += 8 + entry.data.length;
  }

  const name = newTitle ? encode(newTitle, encoding) : fullNameBytes;
  const padding = (4 - ((exthStart + block.length) % 4)) % 4;
  const nameOffset = exthStart + block.length + padding;
  const contentEnd = nameOffset + name.length;
  const paddedEnd = contentEnd + 2;
  const size = contentEnd > original.length ? paddedEnd + ((4 - (paddedEnd % 4)) % 4) : original.length;
  const record = Buffer.alloc(size, 0);
  original.copy(record, 0, 0, exthStart);
  block.copy(record, exthStart);
  name.copy(record, nameOffset);
  record.writeUInt32BE(nameOffset, FULL_NAME_OFFSET);
  record.writeUInt32BE(name.length, FULL_NAME_LENGTH_OFFSET);
  record.writeUInt32BE(original.readUInt32BE(EXTH_FLAGS_OFFSET) | EXTH_PRESENT, EXTH_FLAGS_OFFSET);
  return record;
}

/** Header record indices that hold metadata: record 0, and the KF8 record in a hybrid. */
function metadataRecordIndexes(buf, pdb, record0, records) {
  const indexes = [0];
  const { version } = headerInfo(record0);
  if (version >= 8) return indexes;
  let index = exthNumber(records, EXTH_KF8_BOUNDARY);
  if (index === null || index <= 0 || index >= pdb.count) return indexes;
  if (recordAt(buf, pdb, index).subarray(0, 8).toString('latin1') === 'BOUNDARY') index += 1;
  if (index > 0 && index < pdb.count && isHeaderRecord(recordAt(buf, pdb, index))) indexes.push(index);
  return indexes;
}

/**
 * Writes `meta` into the EXTH block of a MOBI or AZW3 file.
 * Returns { embedded, fields }.
 */
export function writeMobiMetadata(filePath, meta = {}) {
  const buf = fs.readFileSync(filePath);
  const pdb = parsePalmDb(buf);
  const record0 = recordAt(buf, pdb, 0);
  if (!isHeaderRecord(record0)) throw new Error('not a MOBI file');
  if (record0.readUInt16BE(ENCRYPTION_OFFSET) !== 0) throw new Error('file is DRM-protected');

  const updates = new Map();
  const fields = [];
  const add = (type, value, field) => {
    const clean = String(value ?? '').trim();
    if (!clean) return;
    updates.set(type, clean);
    fields.push(field);
  };
  add(EXTH_UPDATED_TITLE, meta.title, 'title');
  add(EXTH_AUTHOR, meta.author, 'author');
  add(EXTH_PUBLISHER, meta.publisher, 'publisher');
  add(EXTH_DESCRIPTION, meta.description, 'description');
  add(EXTH_ISBN, meta.isbn, 'isbn');
  add(EXTH_PUBLISHED_DATE, String(meta.date || '').slice(0, 10), 'date');
  add(EXTH_LANGUAGE, meta.language, 'language');
  if (!updates.size) return { embedded: true, fields: [] };

  const info = headerInfo(record0);
  const replacements = new Map();
  for (const index of metadataRecordIndexes(buf, pdb, record0, info.records)) {
    const original = recordAt(buf, pdb, index);
    const encoding = headerInfo(original).encoding;
    replacements.set(index, { original: original.length, record: rebuildHeaderRecord(original, updates, meta.title, encoding) });
  }

  const grows = [...replacements.values()].some(({ original, record }) => record.length > original);
  if (!grows) {
    const out = Buffer.from(buf);
    for (const [index, { record }] of replacements) out.set(record, pdb.offsets[index]);
    writeFileAtomic(filePath, out);
  } else {
    const header = Buffer.from(buf.subarray(0, pdb.offsets[0]));
    const chunks = [];
    for (let i = 0; i < pdb.count; i += 1) {
      chunks.push(replacements.get(i)?.record ?? recordAt(buf, pdb, i));
    }
    let offset = header.length;
    for (let i = 0; i < pdb.count; i += 1) {
      header.writeUInt32BE(offset, 78 + i * 8);
      offset += chunks[i].length;
    }
    writeFileAtomic(filePath, Buffer.concat([header, ...chunks]));
  }
  return { embedded: true, fields: [...new Set(fields)] };
}

// ---------- text extraction (MOBI 6) ----------

function palmDocDecompress(input) {
  let out = Buffer.alloc(input.length * 2 + 64);
  let written = 0;
  const ensure = (extra) => {
    if (written + extra <= out.length) return;
    const next = Buffer.alloc(Math.max(out.length * 2, written + extra));
    out.copy(next);
    out = next;
  };
  let i = 0;
  while (i < input.length) {
    const byte = input[i];
    i += 1;
    if (byte === 0) {
      ensure(1);
      out[written] = 0;
      written += 1;
    } else if (byte <= 8) {
      ensure(byte);
      for (let j = 0; j < byte && i < input.length; j += 1, i += 1) {
        out[written] = input[i];
        written += 1;
      }
    } else if (byte <= 0x7f) {
      ensure(1);
      out[written] = byte;
      written += 1;
    } else if (byte <= 0xbf) {
      if (i >= input.length) break;
      const pair = (byte << 8) | input[i];
      i += 1;
      const distance = (pair >> 3) & 0x07ff;
      const length = (pair & 0x07) + 3;
      if (distance === 0 || distance > written) throw new Error('MOBI text is damaged (bad back-reference)');
      ensure(length);
      for (let j = 0; j < length; j += 1) {
        out[written] = out[written - distance];
        written += 1;
      }
    } else {
      ensure(2);
      out[written] = 0x20;
      out[written + 1] = byte ^ 0x80;
      written += 2;
    }
  }
  return out.subarray(0, written);
}

function trailingEntrySize(record, end) {
  let value = 0;
  let shift = 0;
  for (let pos = end - 1; pos >= 0 && shift < 35; pos -= 1) {
    const byte = record[pos];
    value += (byte & 0x7f) * (2 ** shift);
    shift += 7;
    if (byte & 0x80) break;
  }
  return value;
}

function stripTrailingData(record, flags) {
  let end = record.length;
  let bits = (flags >>> 1) & 0x7fff;
  while (bits !== 0) {
    if (bits & 1) {
      const size = trailingEntrySize(record, end);
      if (!Number.isFinite(size) || size <= 0 || size > end) break;
      end -= size;
    }
    bits >>>= 1;
  }
  if ((flags & 1) && end > 0) {
    end = Math.max(0, end - ((record[end - 1] & 0x03) + 1));
  }
  return record.subarray(0, end);
}

function extractCoverWith(buf, pdb, records, firstImage) {
  const offset = exthNumber(records, EXTH_COVER_OFFSET);
  if (offset === null || firstImage === NONE || firstImage >= pdb.count) return null;
  const index = firstImage + offset;
  if (index <= 0 || index >= pdb.count) return null;
  const data = trimZeros(Buffer.from(recordAt(buf, pdb, index)));
  if (data.length < 12) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { data, mime: 'image/jpeg' };
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return { data, mime: 'image/png' };
  if (data.subarray(0, 3).toString('latin1') === 'GIF') return { data, mime: 'image/gif' };
  return null;
}

const extractCover = (buf, pdb, record0, records) => extractCoverWith(buf, pdb, records, record0.readUInt32BE(FIRST_IMAGE_OFFSET));

// ---------- compression helpers ----------

/** HUFF/CDIC (compression 17480): a Huffman code over a dictionary of phrases. */
function huffCdicDecompressor(load, huffRecord, huffCount) {
  if (huffRecord === NONE || huffCount < 1) throw new Error('the HUFF compression records are missing');
  const huff = load(huffRecord);
  if (huff.length < 16 || huff.subarray(0, 4).toString('latin1') !== 'HUFF') throw new Error('the HUFF compression table is damaged');
  const offset1 = huff.readUInt32BE(8);
  const offset2 = huff.readUInt32BE(12);
  if (offset1 + 256 * 4 > huff.length || offset2 + 32 * 8 > huff.length) throw new Error('the HUFF compression table is damaged');
  const table1 = [];
  for (let i = 0; i < 256; i += 1) {
    const value = huff.readUInt32BE(offset1 + i * 4);
    table1.push({ found: (value & 0x80) !== 0, codeLength: value & 0x1f, term: value >>> 8 });
  }
  const minCode = [0];
  const maxCode = [0];
  for (let i = 0; i < 32; i += 1) {
    minCode.push(huff.readUInt32BE(offset2 + i * 8));
    maxCode.push(huff.readUInt32BE(offset2 + i * 8 + 4));
  }
  const dictionary = [];
  for (let r = 1; r < huffCount; r += 1) {
    const cdic = load(huffRecord + r);
    if (cdic.length < 16 || cdic.subarray(0, 4).toString('latin1') !== 'CDIC') throw new Error('the HUFF dictionary is damaged');
    const headerLength = cdic.readUInt32BE(4);
    const entries = cdic.readUInt32BE(8);
    const codeLength = cdic.readUInt32BE(12);
    if (headerLength > cdic.length) throw new Error('the HUFF dictionary is damaged');
    const body = cdic.subarray(headerLength);
    const count = Math.min(1 << Math.min(codeLength, 16), entries - dictionary.length);
    for (let i = 0; i < count; i += 1) {
      if (i * 2 + 2 > body.length) throw new Error('the HUFF dictionary is damaged');
      const at = body.readUInt16BE(i * 2);
      if (at + 2 > body.length) throw new Error('the HUFF dictionary is damaged');
      const head = body.readUInt16BE(at);
      const size = head & 0x7fff;
      if (at + 2 + size > body.length) throw new Error('the HUFF dictionary is damaged');
      dictionary.push({ bytes: body.subarray(at + 2, at + 2 + size), done: (head & 0x8000) !== 0 });
    }
  }
  const inflate = (input, depth) => {
    if (depth > 32) throw new Error('the HUFF dictionary is nested too deeply');
    const parts = [];
    const bits = input.length * 8;
    const peek = (position) => {
      let value = 0;
      for (let k = 0; k < 5; k += 1) value = value * 256 + (input[(position >> 3) + k] ?? 0);
      return Math.floor(value / (2 ** (8 - (position & 7)))) % (2 ** 32);
    };
    for (let position = 0; position < bits;) {
      const word = peek(position);
      const entry = table1[Math.floor(word / (2 ** 24))] ?? table1[0];
      let codeLength = entry.codeLength;
      let term = entry.term;
      if (!entry.found) {
        while (codeLength < 32 && Math.floor(word / (2 ** (32 - codeLength))) < minCode[codeLength]) codeLength += 1;
        term = maxCode[codeLength];
      }
      if (!codeLength) throw new Error('the HUFF data is damaged');
      position += codeLength;
      if (position > bits) break;
      const index = term - Math.floor(word / (2 ** (32 - codeLength)));
      const phrase = dictionary[index];
      if (!phrase) throw new Error('the HUFF dictionary index is out of range');
      if (!phrase.done) {
        phrase.bytes = inflate(phrase.bytes, depth + 1);
        phrase.done = true;
      }
      parts.push(phrase.bytes);
    }
    return Buffer.concat(parts);
  };
  return (input) => inflate(Buffer.from(input), 0);
}

function kindleDecompressor(load, info) {
  if (info.compression === COMPRESSION_NONE) return (input) => Buffer.from(input);
  if (info.compression === COMPRESSION_PALMDOC) return palmDocDecompress;
  if (info.compression === COMPRESSION_HUFF) return huffCdicDecompressor(load, info.huffRecord, info.huffCount);
  throw new Error(`the file uses compression type ${info.compression}, which this converter cannot read`);
}

// ---------- KF8 (AZW3) indexes and text reassembly ----------

/** Forward variable-length number: 7 bits per byte, top bit set on the last byte. */
function readVarLen(buffer, at) {
  let value = 0;
  let length = 0;
  while (length < 4 && at + length < buffer.length) {
    const byte = buffer[at + length];
    value = value * 128 + (byte & 0x7f);
    length += 1;
    if (byte & 0x80) break;
  }
  return { value, length };
}

const bitCount = (value) => {
  let count = 0;
  for (let v = value; v; v >>>= 1) count += v & 1;
  return count;
};
const trailingZeros = (value) => {
  let count = 0;
  for (let v = value; v && !(v & 1); v >>>= 1) count += 1;
  return count;
};

/** Reads an INDX table: the header record with TAGX, then the entry records. */
function readIndex(load, first) {
  if (first === NONE || first < 0) throw new Error('the index records are missing');
  const head = load(first);
  if (head.length < 56 || head.subarray(0, 4).toString('latin1') !== 'INDX') throw new Error('the index records are damaged');
  const headerLength = head.readUInt32BE(4);
  const recordCount = head.readUInt32BE(24);
  if (headerLength < 12 || headerLength >= head.length) throw new Error('the index records are damaged');
  const tagx = head.subarray(headerLength);
  if (tagx.length < 12 || tagx.subarray(0, 4).toString('latin1') !== 'TAGX') throw new Error('the index tag table is missing');
  const tagxLength = tagx.readUInt32BE(4);
  const controlBytes = tagx.readUInt32BE(8);
  if (tagxLength < 12 || tagxLength > tagx.length) throw new Error('the index tag table is damaged');
  const tagTable = [];
  for (let at = 12; at + 4 <= tagxLength; at += 4) {
    tagTable.push({ tag: tagx[at], values: tagx[at + 1], mask: tagx[at + 2], end: tagx[at + 3] !== 0 });
  }
  const entries = [];
  for (let r = 0; r < recordCount; r += 1) {
    const record = load(first + 1 + r);
    if (record.length < 28 || record.subarray(0, 4).toString('latin1') !== 'INDX') throw new Error('the index records are damaged');
    const idxt = record.readUInt32BE(20);
    const count = record.readUInt32BE(24);
    if (idxt + 4 + count * 2 > record.length) throw new Error('the index records are damaged');
    for (let e = 0; e < count; e += 1) {
      const offset = record.readUInt16BE(idxt + 4 + e * 2);
      if (offset >= record.length) throw new Error('the index records are damaged');
      const nameLength = record[offset];
      const name = record.subarray(offset + 1, offset + 1 + nameLength).toString('latin1');
      const controlAt = offset + 1 + nameLength;
      if (controlAt + controlBytes > record.length) throw new Error('the index records are damaged');
      let at = controlAt + controlBytes;
      let controlIndex = 0;
      const present = [];
      for (const { tag, values, mask, end } of tagTable) {
        if (end) {
          controlIndex += 1;
          continue;
        }
        if (controlIndex >= controlBytes) throw new Error('the index tag table is damaged');
        const masked = record[controlAt + controlIndex] & mask;
        if (masked === 0) continue;
        if (masked === mask && bitCount(mask) > 1) {
          const size = readVarLen(record, at);
          if (!size.length) throw new Error('the index records are damaged');
          at += size.length;
          present.push({ tag, valueCount: 0, valueBytes: size.value, values });
        } else {
          present.push({ tag, valueCount: masked >> trailingZeros(mask), valueBytes: 0, values });
        }
      }
      const tags = new Map();
      for (const { tag, valueCount, valueBytes, values } of present) {
        const list = [];
        if (valueCount > 0) {
          for (let k = 0; k < valueCount * values; k += 1) {
            const item = readVarLen(record, at);
            if (!item.length) throw new Error('the index records are damaged');
            list.push(item.value);
            at += item.length;
          }
        } else {
          let consumed = 0;
          while (consumed < valueBytes) {
            const item = readVarLen(record, at);
            if (!item.length) throw new Error('the index records are damaged');
            list.push(item.value);
            at += item.length;
            consumed += item.length;
          }
        }
        tags.set(tag, list);
      }
      entries.push({ name, tags });
    }
  }
  return { entries };
}

/** Moves an insert point out of the middle of an HTML tag, for damaged files. */
function safeInsertPosition(buffer, position) {
  let at = Math.max(0, Math.min(buffer.length, position));
  for (let i = at - 1; i >= 0; i -= 1) {
    if (buffer[i] === 0x3e) break; // '>' ends a tag before the point
    if (buffer[i] === 0x3c) { at = i; break; } // '<' opens the tag we are inside
  }
  return at;
}

function kf8Text(load, info) {
  const decompress = kindleDecompressor(load, info);
  const chunks = [];
  const count = Math.max(1, info.textCount);
  for (let i = 0; i < count; i += 1) {
    let record = Buffer.from(load(i + 1));
    if (info.extraFlags) record = stripTrailingData(record, info.extraFlags);
    chunks.push(decompress(record));
  }
  return Buffer.concat(chunks);
}

function buildKf8Documents(raw, load, info) {
  const skeletons = readIndex(load, info.skel);
  const fragmentIndex = readIndex(load, info.frag);
  const fragments = fragmentIndex.entries.map((entry) => ({
    insertAt: Number.parseInt(entry.name, 10),
    offset: entry.tags.get(6)?.[0] ?? 0,
    length: entry.tags.get(6)?.[1] ?? 0,
  }));
  if (fragments.some((fragment) => !Number.isFinite(fragment.insertAt))) throw new Error('the fragment index is damaged');
  const documents = [];
  let next = 0;
  for (const entry of skeletons.entries) {
    const count = entry.tags.get(1)?.[0] ?? 0;
    const start = entry.tags.get(6)?.[0] ?? 0;
    const length = entry.tags.get(6)?.[1] ?? 0;
    if (start + length > raw.length) throw new Error('the skeleton index points past the text');
    let document = Buffer.from(raw.subarray(start, start + length));
    const own = fragments.slice(next, next + count);
    if (own.length !== count) throw new Error('the fragment index is missing entries');
    next += count;
    for (const fragment of own) {
      const fragmentStart = start + length + fragment.offset;
      if (fragmentStart + fragment.length > raw.length) throw new Error('the fragment index points past the text');
      const piece = raw.subarray(fragmentStart, fragmentStart + fragment.length);
      const at = safeInsertPosition(document, fragment.insertAt - start);
      document = Buffer.concat([document.subarray(0, at), piece, document.subarray(at)]);
    }
    const text = decode(document, info.encoding);
    if (text.trim()) documents.push(text);
  }
  return documents;
}

function readKf8Book(buf, pdb, start, info, first) {
  if (info.encryption !== 0) throw new Error('file is DRM-protected');
  const load = (index) => {
    const at = start + index;
    if (index < 0 || at >= pdb.count) throw new Error('the file is missing a record its index points to');
    return recordAt(buf, pdb, at);
  };
  const raw = kf8Text(load, info);
  const documents = buildKf8Documents(raw, load, info);
  if (!documents.length) throw new Error('the KF8 text has no readable chapters');
  const firstImage = first.resourceStart;
  const cover = extractCoverWith(buf, pdb, first.records, firstImage) || extractCoverWith(buf, pdb, info.records, firstImage);
  return {
    generation: 'kf8',
    documents,
    cover,
    title: exthValue(first.records, EXTH_UPDATED_TITLE, first.encoding) || exthValue(info.records, EXTH_UPDATED_TITLE, info.encoding) || first.fullName,
    author: exthValue(first.records, EXTH_AUTHOR, first.encoding) || exthValue(info.records, EXTH_AUTHOR, info.encoding),
  };
}

function readMobi6Book(buf, pdb, record0, info) {
  const load = (index) => {
    if (index < 0 || index >= pdb.count) throw new Error('a MOBI text record is missing');
    return recordAt(buf, pdb, index);
  };
  const decompress = kindleDecompressor(load, info);
  let first = 1;
  if (info.firstText >= 1 && info.firstText < pdb.count) first = info.firstText;
  // The text-record count is exact; the "last text" field can point at images.
  const last = Math.min(pdb.count - 1, first + Math.max(1, info.textCount) - 1);
  const chunks = [];
  for (let index = first; index <= last; index += 1) {
    let record = Buffer.from(recordAt(buf, pdb, index));
    if (info.extraFlags) record = stripTrailingData(record, info.extraFlags);
    chunks.push(decompress(record));
  }
  let text = Buffer.concat(chunks);
  if (info.textLength > 0 && info.textLength <= text.length) text = text.subarray(0, info.textLength);
  return {
    generation: 'mobi6',
    html: decode(text, info.encoding),
    cover: extractCover(buf, pdb, record0, info.records),
    title: exthValue(info.records, EXTH_UPDATED_TITLE, info.encoding) || info.fullName,
    author: exthValue(info.records, EXTH_AUTHOR, info.encoding),
  };
}

/**
 * Reads the text and cover of a MOBI or AZW3 file, for conversion.
 *
 * A hybrid file is read from its KF8 half when that half is sound, and from the
 * MOBI 6 half when it is not. MOBI 6 returns one HTML string; KF8 returns one
 * XHTML document per skeleton file.
 */
export function readMobiContent(filePath) {
  const buf = fs.readFileSync(filePath);
  const pdb = parsePalmDb(buf);
  const record0 = recordAt(buf, pdb, 0);
  if (!isHeaderRecord(record0)) throw new Error('not a MOBI file');
  const first = headerInfo(record0);
  if (first.encryption !== 0) throw new Error('file is DRM-protected');
  if (first.version >= 8) {
    try {
      return readKf8Book(buf, pdb, 0, first, first);
    } catch (err) {
      throw new Error(`This AZW3 file cannot be converted: ${err.message}`);
    }
  }
  const boundary = exthNumber(first.records, EXTH_KF8_BOUNDARY);
  if (boundary !== null && boundary > 0 && boundary < pdb.count) {
    try {
      let index = boundary;
      if (recordAt(buf, pdb, index).subarray(0, 8).toString('latin1') === 'BOUNDARY') index += 1;
      if (index > 0 && index < pdb.count && isHeaderRecord(recordAt(buf, pdb, index))) {
        const kf8 = headerInfo(recordAt(buf, pdb, index));
        if (kf8.version >= 8) return readKf8Book(buf, pdb, index, kf8, first);
      }
    } catch (err) {
      if (/DRM/.test(err.message)) throw err;
      // A damaged KF8 half still leaves the MOBI 6 part readable.
    }
  }
  return readMobi6Book(buf, pdb, record0, first);
}

export const __testing = { parsePalmDb, headerInfo, palmDocDecompress };
