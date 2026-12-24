// PDF metadata writer.
//
// A PDF is not one container that can be edited in place: objects are addressed
// by byte offset. The safe way to change metadata is an incremental update —
// append one new /Info object and one cross-reference section that points at
// it, leaving every existing object byte-identical. Every PDF reader follows
// /Prev back to the old table, and the newest /Info dictionary wins.
import fs from 'node:fs';
import { writeFileAtomic } from './markup.js';

const latin1 = (value) => Buffer.from(value, 'latin1');

/** Walks << ... >> and returns the first complete dictionary, nested ones included. */
function firstDictionary(text) {
  const start = text.indexOf('<<');
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < text.length - 1; i += 1) {
    const pair = text.slice(i, i + 2);
    if (pair === '<<') {
      depth += 1;
      i += 1;
    } else if (pair === '>>') {
      depth -= 1;
      i += 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** A PDF text string as UTF-16BE hex, which can carry any title safely. */
function pdfText(value) {
  const text = Buffer.from(`\uFEFF${String(value)}`, 'utf16le');
  for (let i = 0; i + 1 < text.length; i += 2) {
    const first = text[i];
    text[i] = text[i + 1];
    text[i + 1] = first;
  }
  return `<${text.toString('hex').toUpperCase()}>`;
}

const pdfDate = (value) => {
  const digits = String(value || '').replace(/[^0-9]/g, '').slice(0, 8);
  if (digits.length === 8) return `D:${digits}000000Z`;
  const nowDate = new Date();
  const parts = [
    nowDate.getUTCFullYear(),
    String(nowDate.getUTCMonth() + 1).padStart(2, '0'),
    String(nowDate.getUTCDate()).padStart(2, '0'),
    String(nowDate.getUTCHours()).padStart(2, '0'),
    String(nowDate.getUTCMinutes()).padStart(2, '0'),
    String(nowDate.getUTCSeconds()).padStart(2, '0'),
  ];
  return `D:${parts.join('')}Z`;
};

function trailerDictAt(text, offset) {
  if (/^\s*xref\b/.test(text.slice(offset, offset + 16))) {
    const trailerAt = text.indexOf('trailer', offset);
    if (trailerAt === -1) throw new Error('PDF cross-reference table has no trailer');
    return firstDictionary(text.slice(trailerAt + 'trailer'.length, trailerAt + 4096));
  }
  // A cross-reference stream carries its dictionary at the object itself.
  const streamAt = text.indexOf('stream', offset);
  return firstDictionary(streamAt === -1 ? text.slice(offset, offset + 4096) : text.slice(offset, streamAt));
}

function readTrailer(text, buf) {
  const matches = [...text.matchAll(/startxref\s+(\d+)/g)];
  if (!matches.length) throw new Error('not a usable PDF (no cross-reference index)');
  const prev = Number(matches[matches.length - 1][1]);
  if (!Number.isFinite(prev) || prev < 0 || prev >= buf.length) {
    throw new Error('PDF cross-reference index points outside the file');
  }
  const seen = new Set();
  let offset = prev;
  let dict = null;
  let root = null;
  let id = null;
  let size = null;
  let encrypt = false;
  for (let depth = 0; depth < 32 && offset !== null && offset >= 0 && offset < text.length; depth += 1) {
    if (seen.has(offset)) break;
    seen.add(offset);
    const current = trailerDictAt(text, offset);
    if (!current) {
      if (!dict) throw new Error('PDF trailer is unreadable');
      break;
    }
    if (!dict) dict = current;
    if (size === null) {
      const match = /\/Size\s+(\d+)/.exec(current);
      if (match) size = Number(match[1]);
    }
    if (!root) {
      const match = /\/Root\s+(\d+\s+\d+\s+R)/.exec(current);
      if (match) root = match[1];
    }
    if (!id) id = /\/ID\s*(\[[^\]]*\])/.exec(current)?.[1] || null;
    if (/\/Encrypt\b/.test(current)) encrypt = true;
    const previous = /\/Prev\s+(\d+)/.exec(current);
    const next = previous ? Number(previous[1]) : null;
    offset = next !== null && Number.isFinite(next) && next >= 0 && next < text.length ? next : null;
  }
  if (!dict) throw new Error('PDF trailer is unreadable');
  if (!root) throw new Error('PDF trailer has no catalog reference');
  return { prev, dict, root, id, size, encrypt };
}

const slug = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Writes `meta` into the PDF at `filePath` as an appended /Info object.
 * Returns { embedded, fields } — throws when the file is not a usable PDF.
 */
export function writePdfMetadata(filePath, meta = {}) {
  const buf = fs.readFileSync(filePath);
  const head = buf.subarray(0, 1024).toString('latin1');
  if (!head.includes('%PDF-')) throw new Error('not a PDF file');
  const text = buf.toString('latin1');
  const { prev, root, id, size, encrypt } = readTrailer(text, buf);
  if (encrypt) throw new Error('file is encrypted (DRM or password)');

  const entries = [];
  const fields = [];
  const add = (key, value, field, max = 2000) => {
    const clean = slug(value, max);
    if (!clean) return;
    entries.push(`/${key} ${pdfText(clean)}`);
    if (!fields.includes(field)) fields.push(field);
  };
  add('Title', meta.title, 'title', 500);
  add('Author', meta.author, 'author', 300);
  add('Subject', meta.description, 'description', 4000);
  const keywords = [
    meta.series ? `${meta.series}${meta.seriesIndex ? ` #${meta.seriesIndex}` : ''}` : '',
    meta.isbn ? `ISBN ${meta.isbn}` : '',
  ].filter(Boolean).join(', ');
  add('Keywords', keywords, 'series', 500);
  if (meta.date) {
    entries.push(`/CreationDate (${pdfDate(meta.date)})`);
    fields.push('date');
  }
  if (!entries.length) return { embedded: true, fields: [] };
  entries.push(`/ModDate (${pdfDate('')})`);

  let newInfo = Number.isInteger(size) && size > 0 ? size : 0;
  if (!newInfo) {
    let maxObject = 0;
    for (const match of text.matchAll(/(?:^|[\r\n])(\d+)\s+\d+\s+obj\b/g)) maxObject = Math.max(maxObject, Number(match[1]));
    newInfo = maxObject + 1;
  }
  const infoDict = `<< ${entries.join(' ')} >>`;

  const out = Buffer.concat([buf, latin1('\n')]);
  const objectOffset = out.length;
  const object = latin1(`${newInfo} 0 obj\n${infoDict}\nendobj\n`);
  const xrefOffset = objectOffset + object.length;
  const xref = `${newInfo} 1\n${String(objectOffset).padStart(10, '0')} 00000 n \n`;
  const trailer = `<< /Size ${newInfo + 1} /Root ${root} /Info ${newInfo} 0 R /Prev ${prev}${id ? ` /ID ${id}` : ''} >>`;
  const tail = latin1(`xref\n${xref}trailer\n${trailer}\nstartxref\n${xrefOffset}\n%%EOF\n`);
  writeFileAtomic(filePath, Buffer.concat([out, object, tail]));
  return { embedded: true, fields };
}
