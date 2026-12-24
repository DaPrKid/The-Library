// CBZ (comic archive) support: reading the page images for conversion, and
// writing ComicInfo.xml — the metadata file comic readers read.
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, zipSync, strToU8 } from 'fflate';
import { escapeXml, writeFileAtomic } from './markup.js';

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
};

const imageEntries = (files) => Object.keys(files)
  .filter((name) => !name.startsWith('__MACOSX/') && !name.split('/').some((part) => part.startsWith('.')))
  .filter((name) => MIME[path.extname(name).slice(1).toLowerCase()])
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

const openZip = (filePath) => {
  try {
    return unzipSync(new Uint8Array(fs.readFileSync(filePath)));
  } catch {
    throw new Error('not a usable CBZ archive (it may be a RAR or CBR file)');
  }
};

/** Page images in reading order. */
export function readCbzImages(filePath) {
  const files = openZip(filePath);
  const names = imageEntries(files);
  if (!names.length) throw new Error('the CBZ archive has no page images');
  return names.map((name) => {
    const ext = path.extname(name).slice(1).toLowerCase();
    return {
      name: path.posix.basename(name),
      ext: ext === 'jpeg' ? 'jpg' : ext,
      mime: MIME[ext],
      data: Buffer.from(files[name]),
    };
  });
}

export function writeCbzMetadata(filePath, meta = {}) {
  const files = openZip(filePath);
  const pages = imageEntries(files).length;
  const parts = [];
  const fields = [];
  const add = (tag, value, field = tag.toLowerCase()) => {
    const clean = String(value ?? '').trim();
    if (!clean) return;
    parts.push(`<${tag}>${escapeXml(clean)}</${tag}>`);
    fields.push(field);
  };
  add('Title', meta.title, 'title');
  add('Series', meta.series, 'series');
  add('Number', meta.seriesIndex, 'series');
  add('Writer', meta.author, 'author');
  add('Summary', meta.description, 'description');
  add('Publisher', meta.publisher, 'publisher');
  add('Year', String(meta.date || '').slice(0, 4), 'date');
  add('LanguageISO', meta.language, 'language');
  if (pages) parts.push(`<PageCount>${pages}</PageCount>`);
  if (!fields.length) return { embedded: true, fields: [] };

  const xml = `<?xml version="1.0" encoding="utf-8"?>\n`
    + `<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n`
    + `${parts.join('\n')}\n</ComicInfo>\n`;
  files['ComicInfo.xml'] = strToU8(xml);
  writeFileAtomic(filePath, Buffer.from(zipSync(files, { level: 6 })));
  return { embedded: true, fields: [...new Set(fields)] };
}

