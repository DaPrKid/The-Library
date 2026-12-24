// Built-in PDF text extraction, for conversion.
//
// This is a small reader for the text layer of ordinary PDFs: it scans the
// file for objects, opens compressed streams (FlateDecode), walks the page
// tree, and reads the text operators with the font encodings (ToUnicode maps,
// WinAnsi/MacRoman and /Differences). Encrypted files, scanned image pages,
// and fonts with no text map give a clear error.
import fs from 'node:fs';
import { unzlibSync, inflateSync } from 'fflate';
import { escapeXml } from './markup.js';

const isWs = (c) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
const isDelimiter = (c) => isWs(c) || c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e
  || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;

function skipSpace(text, pos) {
  let i = pos;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (isWs(c)) { i += 1; continue; }
    if (c === 0x25) {
      while (i < text.length && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) i += 1;
      continue;
    }
    break;
  }
  return i;
}

function parseLiteralString(text, pos) {
  const bytes = [];
  let depth = 1;
  let i = pos + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      const next = text[i];
      if (next === undefined) break;
      if (next === 'n') bytes.push(10);
      else if (next === 'r') bytes.push(13);
      else if (next === 't') bytes.push(9);
      else if (next === 'b') bytes.push(8);
      else if (next === 'f') bytes.push(12);
      else if (next === '\r') {
        if (text[i + 1] === '\n') i += 1;
      } else if (next === '\n') {
        // line continuation, no byte
      } else if (next >= '0' && next <= '7') {
        let digits = next;
        while (digits.length < 3 && text[i + 1] >= '0' && text[i + 1] <= '7') {
          i += 1;
          digits += text[i];
        }
        bytes.push(Number.parseInt(digits, 8) & 0xff);
      } else {
        bytes.push(next.charCodeAt(0) & 0xff);
      }
      i += 1;
      continue;
    }
    if (ch === '(') { depth += 1; bytes.push(0x28); i += 1; continue; }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) return [Buffer.from(bytes), i + 1];
      bytes.push(0x29);
      i += 1;
      continue;
    }
    bytes.push(ch.charCodeAt(0) & 0xff);
    i += 1;
  }
  return [Buffer.from(bytes), i];
}

function parseHexString(text, pos) {
  const end = text.indexOf('>', pos + 1);
  const stop = end === -1 ? text.length : end;
  const hex = text.slice(pos + 1, stop).replace(/[^0-9A-Fa-f]/g, '');
  const clean = hex.length % 2 ? `${hex}0` : hex;
  return [Buffer.from(clean, 'hex'), stop + 1];
}

function parseName(text, pos) {
  let i = pos + 1;
  let name = '';
  while (i < text.length && !isDelimiter(text.charCodeAt(i))) {
    if (text[i] === '#' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
      name += String.fromCharCode(Number.parseInt(text.slice(i + 1, i + 3), 16));
      i += 3;
      continue;
    }
    name += text[i];
    i += 1;
  }
  return [`/${name}`, i];
}

function parseDict(text, pos) {
  const map = new Map();
  let i = pos + 2;
  while (i < text.length) {
    i = skipSpace(text, i);
    if (text.startsWith('>>', i)) return [map, i + 2];
    if (text[i] !== '/') {
      const [value, next] = parseValue(text, i, 32);
      if (next <= i) { i += 1; continue; }
      if (value === null && next >= text.length) break;
      i = next;
      continue;
    }
    const [key, afterKey] = parseName(text, i);
    const [value, afterValue] = parseValue(text, afterKey, 32);
    map.set(key, value);
    i = afterValue > afterKey ? afterValue : afterKey;
  }
  return [map, i];
}

function parseValue(text, pos, depth = 0) {
  let i = skipSpace(text, pos);
  if (i >= text.length || depth > 64) return [null, i];
  const c = text.charCodeAt(i);
  if (c === 0x3c) {
    if (text.charCodeAt(i + 1) === 0x3c) return parseDict(text, i);
    return parseHexString(text, i);
  }
  if (c === 0x5b) {
    const list = [];
    i += 1;
    while (i < text.length) {
      i = skipSpace(text, i);
      if (text.charCodeAt(i) === 0x5d) { i += 1; break; }
      const [value, next] = parseValue(text, i, depth + 1);
      if (next <= i) break;
      list.push(value);
      i = next;
    }
    return [list, i];
  }
  if (c === 0x28) return parseLiteralString(text, i);
  if (c === 0x2f) return parseName(text, i);
  if (c === 0x3e && text.charCodeAt(i + 1) === 0x3e) return [null, i + 2];
  if (c === 0x5d) return [null, i + 1];
  if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) {
    const match = /^[+-]?(?:\d+\.?\d*|\.\d+)/.exec(text.slice(i, i + 40));
    if (!match) return [null, i + 1];
    const value = Number(match[0]);
    let next = i + match[0].length;
    if (Number.isInteger(value) && !/[.eE]/.test(match[0])) {
      const afterFirst = skipSpace(text, next);
      const second = /^(\d+)/.exec(text.slice(afterFirst, afterFirst + 20));
      if (second) {
        const afterSecond = skipSpace(text, afterFirst + second[0].length);
        if (text[afterSecond] === 'R'
          && (afterSecond + 1 >= text.length || isDelimiter(text.charCodeAt(afterSecond + 1)))) {
          return [{ ref: value }, afterSecond + 1];
        }
      }
    }
    return [value, next];
  }
  const match = /^[^\s()<>[\]{}/%]+/.exec(text.slice(i, i + 64));
  if (!match) return [null, i + 1];
  const word = match[0];
  return [word === 'true' ? true : word === 'false' ? false : word === 'null' ? null : word, i + word.length];
}

function loadPdf(buf) {
  if (buf.length < 8 || !buf.subarray(0, 1024).toString('latin1').includes('%PDF-')) {
    throw new Error('not a PDF file');
  }
  const text = buf.toString('latin1');
  const objects = new Map();
  const regex = /(\d+)\s+(\d+)\s+obj\b/g;
  let match;
  while ((match = regex.exec(text))) {
    const number = Number(match[1]);
    const start = regex.lastIndex;
    let end = text.indexOf('endobj', start);
    const searchLimit = Math.min(text.length, start + 65536);
    const head = text.slice(start, end === -1 ? searchLimit : Math.min(end, searchLimit));
    const streamMatch = /\bstream(?:\r\n|\n|\r)/.exec(head);
    let entry = null;
    if (streamMatch) {
      const [dict] = parseValue(text, start);
      if (dict instanceof Map) {
        const dataStart = start + streamMatch.index + streamMatch[0].length;
        const endStream = text.indexOf('endstream', dataStart);
        let dataEnd = endStream === -1 ? text.length : endStream;
        if (endStream !== -1) {
          if (dataEnd > dataStart && text[dataEnd - 1] === '\n') dataEnd -= 1;
          if (dataEnd > dataStart && text[dataEnd - 1] === '\r') dataEnd -= 1;
          const after = text.indexOf('endobj', endStream);
          end = after === -1 ? endStream + 9 : after;
        } else {
          end = dataEnd;
        }
        const stream = Buffer.from(buf.subarray(dataStart, dataEnd));
        entry = { value: dict, stream, decoded: undefined };
      }
    } else {
      const [value] = parseValue(text, start);
      if (value instanceof Map) entry = { value, stream: null, decoded: undefined };
      else if (Array.isArray(value) || typeof value === 'number') entry = { value, stream: null, decoded: undefined };
    }
    if (entry) objects.set(number, entry);
    regex.lastIndex = end === -1 ? text.length : Math.max(regex.lastIndex, end + 6);
  }
  const ctx = { text, objects, fontCache: new Map() };
  expandObjectStreams(ctx);
  if (/\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/.test(text)) {
    throw new Error('file is encrypted (DRM or password)');
  }
  return ctx;
}

const resolveEntry = (ctx, value) => (value && typeof value === 'object' && 'ref' in value
  ? ctx.objects.get(value.ref) || null : null);

function resolveValue(ctx, value) {
  let current = value;
  for (let i = 0; i < 8 && current && typeof current === 'object' && 'ref' in current; i += 1) {
    const entry = ctx.objects.get(current.ref);
    if (!entry) return null;
    current = entry.value;
  }
  return current;
}

function decodeStream(entry) {
  if (!entry || !entry.stream) return null;
  if (entry.decoded !== undefined) return entry.decoded;
  if (!(entry.value instanceof Map)) { entry.decoded = null; return null; }
  const filterValue = entry.value.get('/Filter');
  const filters = Array.isArray(filterValue) ? filterValue : filterValue ? [filterValue] : [];
  let data = entry.stream;
  for (const filter of filters) {
    if (filter === '/FlateDecode' || filter === '/Fl') {
      try {
        data = Buffer.from(unzlibSync(new Uint8Array(data)));
      } catch {
        try {
          data = Buffer.from(inflateSync(new Uint8Array(data)));
        } catch {
          throw new Error('a PDF stream could not be decompressed (it may be damaged)');
        }
      }
    } else {
      const label = typeof filter === 'string' ? filter.replace(/^\//, '') : 'unknown';
      throw new Error(`the PDF uses a stream filter (${label}) that this converter cannot read`);
    }
  }
  entry.decoded = data;
  return data;
}

function expandObjectStreams(ctx) {
  for (const [, entry] of [...ctx.objects]) {
    if (!(entry.value instanceof Map) || entry.value.get('/Type') !== '/ObjStm') continue;
    const data = decodeStream(entry);
    if (!data) continue;
    const count = entry.value.get('/N');
    const first = entry.value.get('/First');
    if (!Number.isInteger(count) || !Number.isInteger(first) || first < 0 || first > data.length) continue;
    const body = data.toString('latin1');
    const header = body.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i < count && i * 2 + 1 < header.length; i += 1) {
      const number = header[i * 2];
      const offset = header[i * 2 + 1];
      if (!Number.isInteger(number) || !Number.isInteger(offset)) continue;
      if (ctx.objects.has(number)) continue;
      const [value] = parseValue(body, first + offset);
      if (value instanceof Map) ctx.objects.set(number, { value, stream: null, decoded: undefined });
    }
  }
}

function collectPages(ctx) {
  const pages = [];
  const seen = new Set();
  const visit = (ref, inherited, depth) => {
    if (!ref || typeof ref !== 'object' || !('ref' in ref)) return;
    if (seen.has(ref.ref) || depth > 64) return;
    seen.add(ref.ref);
    const entry = ctx.objects.get(ref.ref);
    if (!entry || !(entry.value instanceof Map)) return;
    const dict = entry.value;
    const own = resolveValue(ctx, dict.get('/Resources'));
    const resources = own instanceof Map ? own : inherited;
    if (dict.get('/Type') === '/Page' || (dict.has('/Contents') && !dict.has('/Kids'))) {
      pages.push({ dict, resources });
      return;
    }
    const kids = resolveValue(ctx, dict.get('/Kids'));
    if (Array.isArray(kids)) for (const kid of kids) visit(kid, resources, depth + 1);
  };
  const rootMatches = [...ctx.text.matchAll(/\/Root\s+(\d+)\s+\d+\s+R/g)];
  if (rootMatches.length) {
    const root = resolveValue(ctx, { ref: Number(rootMatches[rootMatches.length - 1][1]) });
    if (root instanceof Map) visit(root.get('/Pages'), null, 0);
  }
  if (!pages.length) {
    for (const [number, entry] of [...ctx.objects].sort((a, b) => a[0] - b[0])) {
      if (!(entry.value instanceof Map) || entry.value.get('/Type') !== '/Page') continue;
      if (seen.has(number)) continue;
      pages.push({ dict: entry.value, resources: resolveValue(ctx, entry.value.get('/Resources')) });
    }
  }
  return pages;
}

// ---------- fonts ----------

const buildEncodingTable = (label) => {
  const decoder = new TextDecoder(label);
  return Array.from({ length: 256 }, (_, i) => decoder.decode(Uint8Array.of(i)));
};
const WIN_ANSI = buildEncodingTable('windows-1252');
const MAC_ROMAN = buildEncodingTable('macintosh');

const GLYPHS = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&',
  quotesingle: "'", parenleft: '(', parenright: ')', asterisk: '*', plus: '+', comma: ',', hyphen: '-',
  period: '.', slash: '/', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6',
  seven: '7', eight: '8', nine: '9', colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>',
  question: '?', at: '@', bracketleft: '[', backslash: '\\', bracketright: ']', asciicircum: '^',
  underscore: '_', grave: '`', braceleft: '{', bar: '|', braceright: '}', asciitilde: '~',
  quoteleft: '\u2018', quoteright: '\u2019', quotedblleft: '\u201c', quotedblright: '\u201d',
  endash: '\u2013', emdash: '\u2014', ellipsis: '\u2026', bullet: '\u2022', fi: 'fi', fl: 'fl',
  ff: 'ff', ffi: 'ffi', ffl: 'ffl', section: '\u00a7', paragraph: '\u00b6', degree: '\u00b0',
  copyright: '\u00a9', registered: '\u00ae', trademark: '\u2122', nbspace: '\u00a0', minus: '\u2212',
  multiply: '\u00d7', divide: '\u00f7', plusminus: '\u00b1', onehalf: '\u00bd', onequarter: '\u00bc',
  threequarters: '\u00be', sterling: '\u00a3', yen: '\u00a5', cent: '\u00a2', Euro: '\u20ac', euro: '\u20ac',
  dagger: '\u2020', daggerdbl: '\u2021', periodcentered: '\u00b7', guillemotleft: '\u00ab',
  guillemotright: '\u00bb', questiondown: '\u00bf', exclamdown: '\u00a1', acute: '\u00b4',
  circumflex: '\u02c6', tilde: '\u02dc', dieresis: '\u00a8', cedilla: '\u00b8', macron: '\u00af',
  breve: '\u02d8', dotaccent: '\u02d9', ring: '\u02da', ogonek: '\u02db', caron: '\u02c7',
  hungarumlaut: '\u02dd', florin: '\u0192', perthousand: '\u2030', fraction: '\u2044',
  onesuperior: '\u00b9', twosuperior: '\u00b2', threesuperior: '\u00b3', ordfeminine: '\u00aa',
  ordmasculine: '\u00ba', logicalnot: '\u00ac', mu: '\u00b5', brokenbar: '\u00a6', currency: '\u00a4',
  eacute: '\u00e9', egrave: '\u00e8', agrave: '\u00e0', ccedil: '\u00e7', odieresis: '\u00f6',
  udieresis: '\u00fc', adieresis: '\u00e4', ntilde: '\u00f1', oacute: '\u00f3', iacute: '\u00ed',
  aacute: '\u00e1', uacute: '\u00fa', euml: '\u00eb', iuml: '\u00ef', auml: '\u00e4', ouml: '\u00f6',
  Uuml: '\u00dc', Auml: '\u00c4', Ouml: '\u00d6', germandbls: '\u00df', ae: '\u00e6', oe: '\u0153',
  oslash: '\u00f8', aring: '\u00e5', AE: '\u00c6', OE: '\u0152', Oslash: '\u00d8', Aring: '\u00c5',
  Eacute: '\u00c9', Egrave: '\u00c8', Agrave: '\u00c0', Ccedil: '\u00c7', Ntilde: '\u00d1',
  Oacute: '\u00d3', Iacute: '\u00cd', Aacute: '\u00c1', Uacute: '\u00da', ydieresis: '\u00ff',
  Eth: '\u00d0', eth: '\u00f0', Thorn: '\u00de', thorn: '\u00fe', dotlessi: '\u0131', Lslash: '\u0141',
  lslash: '\u0142', Scaron: '\u0160', scaron: '\u0161', Zcaron: '\u017d', zcaron: '\u017e',
  Ydieresis: '\u0178',
};

function glyphToChar(name) {
  if (!name) return undefined;
  if (name.length === 1) return name;
  if (Object.prototype.hasOwnProperty.call(GLYPHS, name)) return GLYPHS[name];
  const uni = /^uni([0-9A-Fa-f]{4,6})$/.exec(name) || /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (uni) {
    const code = Number.parseInt(uni[1], 16);
    if (code <= 0x10ffff) return String.fromCodePoint(code);
  }
  return undefined;
}

function hexToText(hex) {
  const clean = hex.length % 2 ? `0${hex}` : hex;
  const bytes = Buffer.from(clean, 'hex');
  if (bytes.length === 1) return bytes.toString('latin1');
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.readUInt16BE(i));
  return out;
}

function incrementHex(hex, delta) {
  const clean = hex.length % 2 ? `0${hex}` : hex;
  const value = BigInt(`0x${clean}`) + BigInt(delta);
  return value.toString(16).padStart(clean.length, '0');
}

function parseToUnicode(data) {
  const text = data.toString('latin1');
  const map = new Map();
  const codespaces = [];
  let maxBytes = 1;
  for (const block of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      if (pair[1].length !== pair[2].length) continue;
      const bytes = Math.max(1, Math.ceil(pair[1].length / 2));
      codespaces.push({ bytes, lo: Number.parseInt(pair[1], 16), hi: Number.parseInt(pair[2], 16) });
    }
  }
  codespaces.sort((a, b) => a.bytes - b.bytes);
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      maxBytes = Math.max(maxBytes, Math.max(1, Math.ceil(pair[1].length / 2)));
      map.set(Number.parseInt(pair[1], 16), hexToText(pair[2]));
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g;
    for (const item of block[1].matchAll(re)) {
      const lo = Number.parseInt(item[1], 16);
      const hi = Number.parseInt(item[2], 16);
      maxBytes = Math.max(maxBytes, Math.max(1, Math.ceil(item[1].length / 2)));
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || hi - lo > 65535) continue;
      if (item[3] !== undefined) {
        for (let code = lo; code <= hi; code += 1) {
          map.set(code, hexToText(incrementHex(item[3], code - lo)));
        }
      } else {
        const list = [...String(item[4] || '').matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => x[1]);
        list.forEach((dst, index) => {
          if (lo + index <= hi) map.set(lo + index, hexToText(dst));
        });
      }
    }
  }
  if (!map.size) return null;
  return { map, codespaces, codeBytes: Math.min(maxBytes, 4) };
}

function simpleTable(ctx, dict) {
  let baseName = null;
  let differences = [];
  const raw = resolveValue(ctx, dict.get('/Encoding'));
  if (typeof raw === 'string') baseName = raw;
  else if (raw instanceof Map) {
    const base = raw.get('/BaseEncoding');
    if (typeof base === 'string') baseName = base;
    const diff = raw.get('/Differences');
    if (Array.isArray(diff)) differences = diff;
  }
  const table = (baseName === '/MacRomanEncoding' ? MAC_ROMAN : WIN_ANSI).slice();
  let code = 0;
  for (const item of differences) {
    if (typeof item === 'number') code = item;
    else if (typeof item === 'string') {
      const ch = glyphToChar(item.replace(/^\//, ''));
      if (ch !== undefined && code >= 0 && code < 256) table[code] = ch;
      code += 1;
    }
  }
  return table;
}

function buildFont(ctx, entry) {
  const dict = entry.value;
  const subtype = dict.get('/Subtype');
  const table = subtype === '/Type0' ? null : simpleTable(ctx, dict);
  const toUnicodeRef = dict.get('/ToUnicode');
  const toUnicodeEntry = resolveEntry(ctx, toUnicodeRef);
  const cmap = toUnicodeEntry ? parseToUnicode(decodeStream(toUnicodeEntry) || Buffer.alloc(0)) : null;
  if (cmap) {
    const readCode = (bytes, at) => {
      for (const range of cmap.codespaces) {
        if (at + range.bytes > bytes.length) continue;
        let code = 0;
        for (let k = 0; k < range.bytes; k += 1) code = code * 256 + bytes[at + k];
        if (code >= range.lo && code <= range.hi) return { code, size: range.bytes };
      }
      if (at + cmap.codeBytes > bytes.length) return null;
      let code = 0;
      for (let k = 0; k < cmap.codeBytes; k += 1) code = code * 256 + bytes[at + k];
      return { code, size: cmap.codeBytes };
    };
    return {
      decode(bytes) {
        let text = '';
        let mapped = 0;
        let total = 0;
        for (let i = 0; i < bytes.length;) {
          const item = readCode(bytes, i);
          if (!item) break;
          i += item.size;
          total += 1;
          let ch = cmap.map.get(item.code);
          if (ch === undefined && table && item.code >= 32 && item.code < 256) ch = table[item.code];
          if (ch !== undefined && ch !== '') { mapped += 1; text += ch; }
        }
        return { text, mapped, total };
      },
    };
  }
  if (subtype === '/Type0') return null;
  return {
    decode(bytes) {
      let text = '';
      let mapped = 0;
      let total = 0;
      for (const byte of bytes) {
        if (byte < 32) continue;
        total += 1;
        const ch = table[byte];
        if (ch !== undefined && ch !== '') { mapped += 1; text += ch; }
      }
      return { text, mapped, total };
    },
  };
}

function pageFonts(ctx, resources) {
  const fonts = new Map();
  if (!(resources instanceof Map)) return fonts;
  const fontDict = resolveValue(ctx, resources.get('/Font'));
  if (!(fontDict instanceof Map)) return fonts;
  for (const [name, value] of fontDict) {
    const key = value && typeof value === 'object' && 'ref' in value ? value.ref : null;
    if (key !== null && ctx.fontCache.has(key)) {
      fonts.set(name.replace(/^\//, ''), ctx.fontCache.get(key));
      continue;
    }
    const entry = value instanceof Map ? { value } : resolveEntry(ctx, value);
    if (!entry || !(entry.value instanceof Map)) continue;
    const handler = buildFont(ctx, entry);
    if (key !== null) ctx.fontCache.set(key, handler);
    fonts.set(name.replace(/^\//, ''), handler);
  }
  return fonts;
}

// ---------- content stream text ----------

function contentTokens(text) {
  const tokens = [];
  let pos = 0;
  while (true) {
    pos = skipSpace(text, pos);
    if (pos >= text.length) break;
    const c = text.charCodeAt(pos);
    if (c === 0x28) {
      const [value, next] = parseLiteralString(text, pos);
      tokens.push({ t: 'str', v: value });
      pos = next;
      continue;
    }
    if (c === 0x3c) {
      if (text.charCodeAt(pos + 1) === 0x3c) {
        const [, next] = parseDict(text, pos);
        tokens.push({ t: 'other' });
        pos = next;
        continue;
      }
      const [value, next] = parseHexString(text, pos);
      tokens.push({ t: 'str', v: value });
      pos = next;
      continue;
    }
    if (c === 0x5b) { tokens.push({ t: 'arrayStart' }); pos += 1; continue; }
    if (c === 0x5d) { tokens.push({ t: 'arrayEnd' }); pos += 1; continue; }
    if (c === 0x2f) {
      const [value, next] = parseName(text, pos);
      tokens.push({ t: 'name', v: value });
      pos = next;
      continue;
    }
    if (c === 0x3e || c === 0x7b || c === 0x7d) { pos += 1; continue; }
    if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) {
      const match = /^[+-]?(?:\d+\.?\d*|\.\d+)/.exec(text.slice(pos, pos + 40));
      if (match) {
        tokens.push({ t: 'num', v: Number(match[0]) });
        pos += match[0].length;
        continue;
      }
    }
    const match = /^[^\s()<>[\]{}/%]+/.exec(text.slice(pos, pos + 256));
    if (!match) { pos += 1; continue; }
    const word = match[0];
    pos += word.length;
    if (word === 'BI') {
      const end = /\sEI(?=[\s]|$)/.exec(text.slice(pos));
      pos = end ? pos + end.index + end[0].length : text.length;
      tokens.push({ t: 'op', v: 'EI' });
      continue;
    }
    tokens.push({ t: 'op', v: word });
  }
  return tokens;
}

function runContent(ctx, text, baseFonts, state, depth, seen) {
  const tokens = contentTokens(text);
  const stack = [[]];
  const valueOf = (arg) => (arg ? arg.v : undefined);

  const show = (arg) => {
    if (!arg || arg.t !== 'str' || !arg.v || !arg.v.length) return;
    if (state.lineBreak) {
      if (state.out && !/\s$/.test(state.out)) {
        const gap = state.lastY !== null ? Math.abs(state.lineY - state.lastY) : 0;
        state.out += gap > state.fontSize * 1.8 ? '\n\n' : ' ';
      }
      state.lineBreak = false;
      state.pendingSpace = false;
      state.lastY = state.lineY;
    }
    if (state.pendingSpace && state.out && !/\s$/.test(state.out)) state.out += ' ';
    state.pendingSpace = false;
    state.anyShow = true;
    const font = state.font;
    if (!font || !font.decode) {
      state.totalChars += arg.v.length;
      state.textEndX = state.lineX + arg.v.length * state.fontSize * 0.5;
      return;
    }
    const res = font.decode(arg.v);
    state.totalChars += res.total;
    state.mappedChars += res.mapped;
    const shown = res.text || '';
    if (shown) state.out += shown;
    state.textEndX = state.lineX + (shown ? shown.length : arg.v.length) * state.fontSize * 0.5;
  };

  const handle = (op, args, fonts) => {
    const last = args[args.length - 1];
    switch (op) {
      case 'BT':
        state.lineX = 0;
        state.lineY = 0;
        state.lineBreak = true;
        break;
      case 'ET':
        state.lineBreak = true;
        break;
      case 'Tf': {
        const name = args.find((a) => a && a.t === 'name');
        const size = args.find((a) => a && a.t === 'num');
        state.font = name ? fonts.get(valueOf(name).replace(/^\//, '')) ?? null : null;
        if (size && size.v > 0) state.fontSize = size.v;
        break;
      }
      case 'Td':
      case 'TD': {
        const tx = args.length >= 2 && typeof args[args.length - 2].v === 'number' ? args[args.length - 2].v : 0;
        const ty = last && typeof last.v === 'number' ? last.v : 0;
        state.lineX += tx;
        state.lineY += ty;
        if (ty !== 0) state.lineBreak = true;
        else if (tx > 0) state.pendingSpace = true;
        if (op === 'TD') state.leading = -ty;
        break;
      }
      case 'Tm':
        if (args.length >= 6 && args.slice(-6).every((a) => a && typeof a.v === 'number')) {
          const six = args.slice(-6);
          const nextX = six[4].v;
          const nextY = six[5].v;
          if (Math.abs(nextY - state.lineY) > 0.5) state.lineBreak = true;
          else if (nextX - state.textEndX > state.fontSize * 0.15) state.pendingSpace = true;
          state.lineX = nextX;
          state.lineY = nextY;
        }
        break;
      case 'T*':
        state.lineY -= state.leading || state.fontSize || 12;
        state.lineBreak = true;
        break;
      case 'TL':
        if (last && typeof last.v === 'number') state.leading = last.v;
        break;
      case 'Tj':
        show(last);
        break;
      case "'":
        state.lineBreak = true;
        show(last);
        break;
      case '"':
        state.lineBreak = true;
        show(last);
        break;
      case 'TJ': {
        const array = args.find((a) => Array.isArray(a));
        if (array) {
          for (const item of array) {
            if (item && item.t === 'str') show(item);
            else if (item && item.t === 'num' && item.v < -180) {
              if (state.out && !/\s$/.test(state.out)) state.out += ' ';
            }
          }
        }
        break;
      }
      case 'Do': {
        const name = args.find((a) => a && a.t === 'name');
        if (!name || depth > 8) break;
        const resources = state.resources;
        if (!(resources instanceof Map)) break;
        const xobjects = resolveValue(ctx, resources.get('/XObject'));
        if (!(xobjects instanceof Map)) break;
        const ref = xobjects.get(valueOf(name));
        const entry = resolveEntry(ctx, ref);
        if (!entry || !(entry.value instanceof Map) || entry.value.get('/Subtype') !== '/Form') break;
        const key = ref && typeof ref === 'object' && 'ref' in ref ? ref.ref : null;
        if (key !== null && seen.has(key)) break;
        const data = decodeStream(entry);
        if (!data) break;
        const formResources = resolveValue(ctx, entry.value.get('/Resources'));
        const fonts = new Map(baseFonts);
        if (formResources instanceof Map) for (const [k, v] of pageFonts(ctx, formResources)) fonts.set(k, v);
        const savedResources = state.resources;
        state.resources = formResources instanceof Map ? formResources : resources;
        runContent(ctx, data.toString('latin1'), fonts, state, depth + 1, key !== null ? new Set([...seen, key]) : seen);
        state.resources = savedResources;
        break;
      }
      default:
        break;
    }
  };

  for (const token of tokens) {
    if (token.t === 'arrayStart') {
      stack.push([]);
      continue;
    }
    if (token.t === 'arrayEnd') {
      if (stack.length > 1) {
        const array = stack.pop();
        stack[stack.length - 1].push(array);
      }
      continue;
    }
    if (token.t === 'op') {
      if (stack.length === 1) handle(token.v, stack[0], baseFonts);
      stack.length = 1;
      stack[0] = [];
      continue;
    }
    stack[stack.length - 1].push(token);
  }
}

function cleanParagraphs(out) {
  const clean = String(out)
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  return clean
    .split(/\n\s*\n+/)
    .map((part) => part.replace(/\s+/g, ' ').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim())
    .filter(Boolean);
}

/**
 * Reads the text of a PDF as chapters of paragraph HTML.
 * Throws a clear error when the file is encrypted or has no readable text.
 */
export function readPdfContent(filePath) {
  const buf = fs.readFileSync(filePath);
  const ctx = loadPdf(buf);
  const pages = collectPages(ctx);
  if (!pages.length) throw new Error('the PDF has no readable pages');
  const paragraphs = [];
  let anyShow = false;
  let totalChars = 0;
  let mappedChars = 0;
  for (const page of pages) {
    const resources = page.resources instanceof Map ? page.resources : null;
    const fonts = pageFonts(ctx, resources);
    const contents = (() => {
      const value = page.dict.get('/Contents');
      const entry = resolveEntry(ctx, value);
      const buffers = [];
      if (entry && entry.stream) {
        const data = decodeStream(entry);
        if (data) buffers.push(data);
      } else {
        const list = Array.isArray(entry?.value) ? entry.value : (Array.isArray(value) ? value : []);
        for (const item of list) {
          const part = resolveEntry(ctx, item);
          const data = decodeStream(part);
          if (data) buffers.push(data);
        }
      }
      return buffers;
    })();
    if (!contents.length) continue;
    const state = {
      out: '', mappedChars: 0, totalChars: 0, anyShow: false,
      font: null, fontSize: 12, lineX: 0, lineY: 0, lastY: null, lineBreak: false,
      leading: 0, pendingSpace: false, textEndX: 0, resources,
    };
    const body = Buffer.concat(contents.flatMap((part) => [part, Buffer.from('\n')])).toString('latin1');
    runContent(ctx, body, fonts, state, 0, new Set());
    if (state.anyShow) anyShow = true;
    totalChars += state.totalChars;
    mappedChars += state.mappedChars;
    paragraphs.push(...cleanParagraphs(state.out));
  }
  if (!anyShow) {
    throw new Error('the PDF has no extractable text (it may be a scanned image or have no text layer)');
  }
  if (totalChars > 0 && mappedChars === 0) {
    throw new Error('the PDF text uses fonts with no usable text map');
  }
  if (totalChars > mappedChars) {
    const missing = totalChars - mappedChars;
    throw new Error(`the PDF text uses a font that maps only some characters (${missing} of ${totalChars} characters could not be read)`);
  }
  if (!paragraphs.length) {
    throw new Error('the PDF has no extractable text (it may be a scanned image or have no text layer)');
  }
  const html = paragraphs.map((part) => `<p>${escapeXml(part)}</p>`).join('\n');
  return { chapters: [{ label: '', html }] };
}
