// HTML/XHTML metadata: the <title> and <meta name=...> tags in <head>.
import fs from 'node:fs';
import { decodeEntities, escapeXml, writeFileAtomic } from './markup.js';

const MANAGED = new Set(['author', 'description', 'series', 'series_index', 'series-index', 'date', 'language', 'publisher', 'isbn']);

function attributes(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let match;
  while ((match = re.exec(tag))) attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  return attrs;
}

export function readHtmlMetadata(filePath) {
  const html = fs.readFileSync(filePath, 'utf8');
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';
  const metas = {};
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    const key = String(attrs.name || attrs.property || '').toLowerCase();
    if (key && attrs.content !== undefined && metas[key] === undefined) metas[key] = attrs.content;
  }
  const author = metas.author || '';
  if (!title && !author) return null;
  return {
    title,
    authors: author ? [author] : [],
    author,
    series: metas.series || '',
    seriesIndex: metas.series_index || metas['series-index'] || '',
    isbn: String(metas.isbn || '').replace(/[^0-9Xx]/g, '').toUpperCase(),
    language: String(metas.language || '').slice(0, 2).toLowerCase(),
    publisher: metas.publisher || '',
    date: metas.date || '',
    description: metas.description || '',
  };
}

function metaPairs(meta) {
  const pairs = [
    ['author', meta.author],
    ['description', meta.description],
    ['series', meta.series],
    ['series_index', meta.seriesIndex],
    ['date', String(meta.date || '').slice(0, 10)],
    ['language', meta.language],
    ['publisher', meta.publisher],
    ['isbn', meta.isbn],
  ];
  return pairs.filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '');
}

/** The <meta> tags a generated HTML document carries for its metadata. */
export const htmlMetaTags = (meta = {}) => metaPairs(meta)
  .map(([name, value]) => `<meta name="${name}" content="${escapeXml(String(value).trim())}">`);

export function writeHtmlMetadata(filePath, meta = {}, _cover = null) {
  let html = fs.readFileSync(filePath, 'utf8');
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  if (!headMatch) throw new Error('file has no <head> section to hold metadata');
  const openTag = /^<head\b[^>]*>/i.exec(headMatch[0])[0];

  let head = headMatch[1].replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '');
  head = head.replace(/<meta\b[^>]*>/gi, (tag) => {
    const attrs = attributes(tag);
    return MANAGED.has(String(attrs.name || attrs.property || '').toLowerCase()) ? '' : tag;
  });

  const fields = [];
  const tags = [];
  if (meta.title !== undefined && String(meta.title).trim() !== '') {
    tags.push(`<title>${escapeXml(meta.title)}</title>`);
    fields.push('title');
  }
  for (const [name, value] of metaPairs(meta)) {
    tags.push(`<meta name="${name}" content="${escapeXml(String(value).trim())}">`);
    fields.push(name === 'series_index' ? 'series' : name);
  }
  if (!fields.length) return { embedded: true, fields: [] };

  const rest = head.trim();
  const merged = `${openTag}${rest ? `${rest}\n` : ''}${tags.join('\n')}\n</head>`;
  html = html.replace(headMatch[0], merged);
  writeFileAtomic(filePath, html);
  return { embedded: true, fields: [...new Set(fields)] };
}
