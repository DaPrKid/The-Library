// FB2 (FictionBook) metadata and document support.
//
// FB2 is XML, so metadata lives in the <description> block at the top of the
// file. Rewriting it does not need any binary surgery: the <title-info> and
// <publish-info> blocks are replaced and the rest of the document is kept.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { decodeEntities, escapeXml, plainText, writeFileAtomic } from './markup.js';

const block = (xml, name) => {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(xml || '');
  return match ? match[1] : '';
};

const tagText = (xml, name) => {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(xml || '');
  return match ? decodeEntities(match[1].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
};

const attrValue = (tag, name) => {
  if (!tag) return '';
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return match ? (match[1] ?? match[2]) : '';
};

const authorName = (authorXml) => {
  const first = tagText(authorXml, 'first-name');
  const middle = tagText(authorXml, 'middle-name');
  const last = tagText(authorXml, 'last-name');
  const nick = tagText(authorXml, 'nickname');
  return [first, middle, last].filter(Boolean).join(' ') || nick;
};

function authorXml(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  let first = '';
  let last = '';
  if (raw.includes(',')) {
    const [lastPart, firstPart] = raw.split(',').map((part) => part.trim());
    last = lastPart || '';
    first = firstPart || '';
  } else {
    const parts = raw.split(/\s+/);
    last = parts.pop() || '';
    first = parts.join(' ');
  }
  if (!first) return `<author><last-name>${escapeXml(last)}</last-name></author>`;
  return `<author><first-name>${escapeXml(first)}</first-name><last-name>${escapeXml(last)}</last-name></author>`;
}

const stableId = (meta) => {
  const digest = crypto.createHash('sha1').update(`${meta.title || ''}|${meta.author || ''}`).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
};

const coverBinary = (cover) => {
  if (!cover?.data?.length) return null;
  const mime = cover.mime || 'image/jpeg';
  const ext = mime === 'image/png' ? 'png' : mime === 'image/gif' ? 'gif' : 'jpg';
  return { mime, id: `cover.${ext}` };
};

function titleInfo(meta = {}, { genres = [], coverpage = '' } = {}) {
  const parts = [];
  const genreTags = (genres.length ? genres : ['<genre>fiction</genre>']).map((g) => (g.startsWith('<') ? g : `<genre>${escapeXml(g)}</genre>`));
  parts.push(...genreTags);
  if (meta.author) parts.push(authorXml(meta.author));
  if (meta.title) parts.push(`<book-title>${escapeXml(meta.title)}</book-title>`);
  if (meta.description) parts.push(`<annotation><p>${escapeXml(String(meta.description).slice(0, 6000))}</p></annotation>`);
  const date = String(meta.date || '').slice(0, 10);
  if (date) parts.push(`<date value="${escapeXml(date)}">${escapeXml(date)}</date>`);
  if (coverpage) parts.push(coverpage);
  if (meta.language) parts.push(`<lang>${escapeXml(String(meta.language).slice(0, 8))}</lang>`);
  if (meta.series) {
    const number = String(meta.seriesIndex ?? '').trim();
    parts.push(`<sequence name="${escapeXml(meta.series)}"${number ? ` number="${escapeXml(number)}"` : ''}/>`);
  }
  return `<title-info>${parts.join('')}</title-info>`;
}

function publishInfo(meta = {}) {
  const parts = [];
  if (meta.publisher) parts.push(`<publisher>${escapeXml(meta.publisher)}</publisher>`);
  if (meta.isbn) parts.push(`<isbn>${escapeXml(meta.isbn)}</isbn>`);
  const year = String(meta.date || '').slice(0, 4);
  if (/^\d{4}$/.test(year)) parts.push(`<year>${year}</year>`);
  return parts.length ? `<publish-info>${parts.join('')}</publish-info>` : '';
}

export function readFb2Metadata(filePath) {
  const xml = fs.readFileSync(filePath, 'utf8');
  if (!/<FictionBook\b/i.test(xml)) throw new Error('not an FB2 file');
  const info = block(block(xml, 'description'), 'title-info');
  const publish = block(block(xml, 'description'), 'publish-info');
  const authors = [...info.matchAll(/<author\b[^>]*>([\s\S]*?)<\/author>/gi)].map((m) => authorName(m[1])).filter(Boolean);
  const title = tagText(info, 'book-title');
  if (!title && !authors.length) return null;
  const dateTag = /<date\b[^>]*>/i.exec(info)?.[0] || '';
  const sequenceTag = /<sequence\b[^>]*>/i.exec(info)?.[0] || '';
  const dateValue = attrValue(dateTag, 'value');
  return {
    title,
    authors,
    author: authors[0] || '',
    series: decodeEntities(attrValue(sequenceTag, 'name')).trim(),
    seriesIndex: decodeEntities(attrValue(sequenceTag, 'number')).trim(),
    isbn: tagText(publish, 'isbn').replace(/[^0-9Xx]/g, '').toUpperCase(),
    language: tagText(info, 'lang').slice(0, 2).toLowerCase(),
    publisher: tagText(publish, 'publisher'),
    date: (dateValue ? decodeEntities(dateValue) : tagText(info, 'date')).trim(),
    description: plainText(block(info, 'annotation')),
  };
}

export function writeFb2Metadata(filePath, meta = {}, cover = null) {
  let xml = fs.readFileSync(filePath, 'utf8');
  if (!/<FictionBook\b/i.test(xml)) throw new Error('not an FB2 file');

  const fields = [];
  const hasAny = ['title', 'author', 'series', 'date', 'description', 'language', 'publisher', 'isbn'].some((key) => meta[key]);
  const binary = coverBinary(cover);
  if (!hasAny && !binary) return { embedded: true, fields: [] };
  if (meta.title) fields.push('title');
  if (meta.author) fields.push('author');
  if (meta.series) fields.push('series');
  if (meta.date) fields.push('date');
  if (meta.description) fields.push('description');
  if (meta.language) fields.push('language');
  if (meta.publisher) fields.push('publisher');
  if (meta.isbn) fields.push('isbn');

  const description = /<description\b[^>]*>([\s\S]*?)<\/description>/i.exec(xml);
  const oldInfo = regexBlock(description?.[1] || '', 'title-info');
  const oldGenres = [...oldInfo.matchAll(/<genre\b[^>]*>[\s\S]*?<\/genre>/gi)].map((m) => m[0]);
  const oldCoverpage = /<coverpage\b[^>]*>[\s\S]*?<\/coverpage>/i.exec(oldInfo)?.[0] || '';
  const coverpage = binary ? `<coverpage><image l:href="#${binary.id}"/></coverpage>` : oldCoverpage;
  const nextInfo = titleInfo(meta, { genres: oldGenres, coverpage });
  const nextPublish = publishInfo(meta);

  if (description) {
    let inner = description[1];
    inner = replaceBlock(inner, 'title-info', nextInfo);
    if (nextPublish) inner = replaceBlock(inner, 'publish-info', nextPublish);
    else inner = inner.replace(/<publish-info\b[^>]*>[\s\S]*?<\/publish-info>/i, '');
    if (!/<document-info\b/i.test(inner)) {
      inner += `<document-info><id>${stableId(meta)}</id><version>1.0</version></document-info>`;
    }
    xml = xml.replace(description[0], `<description>${inner}</description>`);
  } else {
    const docInfo = `<document-info><id>${stableId(meta)}</id><version>1.0</version></document-info>`;
    const open = /<FictionBook\b[^>]*>/i.exec(xml)[0];
    xml = xml.replace(open, `${open}\n<description>${nextInfo}${docInfo}${nextPublish}</description>`);
  }

  if (binary) {
    const binaryTag = `<binary id="${binary.id}" content-type="${binary.mime}">${Buffer.from(cover.data).toString('base64')}</binary>`;
    const existing = new RegExp(`<binary\\b[^>]*id="${binary.id.replace('.', '\\.')}"[^>]*>[\\s\\S]*?<\\/binary>`, 'i');
    if (existing.test(xml)) xml = xml.replace(existing, binaryTag);
    else xml = xml.replace(/<\/FictionBook>\s*$/i, `${binaryTag}\n</FictionBook>\n`);
    if (!fields.includes('cover')) fields.push('cover');
  }

  writeFileAtomic(filePath, xml);
  return { embedded: true, fields };
}

function regexBlock(xml, name) {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(xml);
  return match ? match[0] : '';
}

function replaceBlock(xml, name, replacement) {
  const pattern = new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?<\\/${name}>`, 'i');
  if (pattern.test(xml)) return xml.replace(pattern, replacement);
  return `${xml}${replacement}`;
}

/** Reads an FB2 body as normalised chapter HTML, for conversion. */
export function readFb2Content(filePath) {
  const xml = fs.readFileSync(filePath, 'utf8');
  if (!/<FictionBook\b/i.test(xml)) throw new Error('not an FB2 file');
  const body = xml.replace(/<binary\b[^>]*>[\s\S]*?<\/binary>/gi, '');
  const bodyXml = regexBlock(body, 'body');
  const out = [];
  const pattern = /<(title|p|subtitle|epigraph)\b[^>]*>([\s\S]*?)<\/\1>|<empty-line\b[^>]*\/>/gi;
  let match;
  while ((match = pattern.exec(bodyXml))) {
    if (!match[1]) continue;
    const text = plainText(match[2]);
    if (!text) continue;
    if (match[1].toLowerCase() === 'title' || match[1].toLowerCase() === 'subtitle') out.push(`<h2>${escapeXml(text)}</h2>`);
    else out.push(`<p>${escapeXml(text)}</p>`);
  }
  if (!out.length) {
    const text = plainText(bodyXml);
    if (text) out.push(`<p>${escapeXml(text)}</p>`);
  }
  return { chapters: [{ label: '', html: out.join('\n') }] };
}

const blocksToFb2 = (html = '') => {
  const blocks = [];
  const pattern = /<(p|h2|h3|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    const tag = match[1].toLowerCase();
    let inner = match[2].replace(/<br\s*\/?>/gi, '</p><p>');
    if (tag === 'h2' || tag === 'h3') blocks.push(`<subtitle>${inner}</subtitle>`);
    else blocks.push(`<p>${inner}</p>`);
  }
  if (!blocks.length) {
    const text = plainText(html);
    if (text) blocks.push(`<p>${escapeXml(text)}</p>`);
  }
  return blocks.join('\n');
};

/** Builds a complete FB2 file from a normalised document. */
export function buildFb2Document(doc, meta = {}, cover = null) {
  const binary = coverBinary(cover);
  const coverpage = binary ? `<coverpage><image l:href="#${binary.id}"/></coverpage>` : '';
  const info = titleInfo(meta, { coverpage });
  const publish = publishInfo(meta);
  const description = `<description>${info}<document-info><id>${stableId(meta)}</id><version>1.0</version></document-info>${publish}</description>`;
  const sections = (doc.chapters || []).map((chapter) => {
    const title = chapter.label ? `<title><p>${escapeXml(chapter.label)}</p></title>` : '';
    return `<section>${title}${blocksToFb2(chapter.html)}</section>`;
  }).join('\n');
  const binaryXml = binary ? `<binary id="${binary.id}" content-type="${binary.mime}">${Buffer.from(cover.data).toString('base64')}</binary>` : '';
  return `<?xml version="1.0" encoding="utf-8"?>\n<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">\n${description}\n<body>\n${sections}\n</body>\n${binaryXml}\n</FictionBook>\n`;
}
