// EPUB metadata writer.
//
// A downloaded EPUB arrives with whatever the uploader happened to put in it —
// often a stale title, no series and no cover. Once a book is in the library we
// know better, so this rewrites the package document (OPF) in place: title,
// author, series and volume, publication date, description, identifiers and
// cover. Everything else in the archive is carried over untouched.
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';

const escapeXml = (value = '') => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

const decoder = new TextDecoder('utf-8');
const encoder = new TextEncoder();

/** OPF documents are usually UTF-8, occasionally UTF-16; both are handled. */
export function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return decoder.decode(bytes);
}

export function packagePath(files) {
  const container = files['META-INF/container.xml'];
  if (!container) throw new Error('not an EPUB (no META-INF/container.xml)');
  const match = /<rootfile[^>]*full-path=(?:"([^"]+)"|'([^']+)')/i.exec(decodeText(container));
  if (!match) throw new Error('not an EPUB (container has no rootfile)');
  const opf = match[1] ?? match[2];
  if (!files[opf]) throw new Error(`package document ${opf} is missing`);
  return opf;
}

const joinZipPath = (dir, href) => {
  const parts = `${dir}/${href}`.split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
};

const seriesPosition = (value) => {
  const number = Number.parseFloat(String(value ?? ''));
  return Number.isFinite(number) ? String(number) : '';
};

/** Drops the fields we are about to rewrite so the result never has duplicates. */
function stripFields(metadata, meta = {}) {
  const drop = [
    /<dc:title\b[^>]*\/>/gi,
    /<dc:title\b[^>]*>[\s\S]*?<\/dc:title>/gi,
    /<dc:creator\b[^>]*\/>/gi,
    /<dc:creator\b[^>]*>[\s\S]*?<\/dc:creator>/gi,
    /<dc:date\b[^>]*\/>/gi,
    /<dc:date\b[^>]*>[\s\S]*?<\/dc:date>/gi,
    /<dc:description\b[^>]*\/>/gi,
    /<dc:description\b[^>]*>[\s\S]*?<\/dc:description>/gi,
    /<meta\b[^>]*dcterms:modified[^>]*>[\s\S]*?<\/meta>/gi,
    /<meta\b[^>]*dcterms:modified[^>]*\/>/gi,
    /<meta\b[^>]*calibre:series[^>]*\/?>/gi,
    /<meta\b[^>]*belongs-to-collection[^>]*>[\s\S]*?<\/meta>/gi,
    /<meta\b[^>]*collection-type[^>]*>[\s\S]*?<\/meta>/gi,
    /<meta\b[^>]*group-position[^>]*>[\s\S]*?<\/meta>/gi,
    /<meta\b[^>]*refines="#(?:series|creator)"[^>]*\/>/gi,
  ];
  // Only remove a field we are about to write; otherwise the file would lose
  // information the library has no replacement for.
  if (meta.language) {
    drop.push(/<dc:language\b[^>]*\/>/gi, /<dc:language\b[^>]*>[\s\S]*?<\/dc:language>/gi);
  }
  if (meta.publisher) {
    drop.push(/<dc:publisher\b[^>]*\/>/gi, /<dc:publisher\b[^>]*>[\s\S]*?<\/dc:publisher>/gi);
  }
  if (meta.isbn) {
    drop.push(/<dc:identifier\b[^>]*>[^<]*urn:isbn:[^<]*<\/dc:identifier>/gi);
  }
  if (meta.pageCount) {
    drop.push(
      /<meta\b[^>]*schema:numberOfPages[^>]*\/>/gi,
      /<meta\b[^>]*schema:numberOfPages[^>]*>[\s\S]*?<\/meta>/gi
    );
  }
  if (meta.tags) {
    drop.push(/<dc:subject\b[^>]*\/>/gi, /<dc:subject\b[^>]*>[\s\S]*?<\/dc:subject>/gi);
  }
  return drop.reduce((text, pattern) => text.replace(pattern, ''), metadata);
}

/** Locates the existing cover image, if the package already has one. */
function findCover(files, manifest, opfDir) {
  const byProperty = /<item\b[^>]*properties="[^"]*cover-image[^"]*"[^>]*>/i.exec(manifest);
  const byMeta = /<meta\b[^>]*name="cover"[^>]*content="([^"]+)"/i.exec(manifest);
  let item = byProperty?.[0];
  if (!item && byMeta) {
    const id = byMeta[1];
    item = new RegExp(`<item\\b[^>]*id="${id}"[^>]*>`, 'i').exec(manifest)?.[0];
  }
  if (!item) return null;
  const href = /href="([^"]+)"/i.exec(item)?.[1];
  if (!href) return null;
  const mediaType = /media-type="([^"]+)"/i.exec(item)?.[1] || '';
  const id = /id="([^"]+)"/i.exec(item)?.[1] || 'cover-image';
  const file = joinZipPath(opfDir, href);
  return { id, href, mediaType, file, exists: !!files[file] };
}

const extensionFor = (mime) => ({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
}[mime] || 'jpg');

/**
 * Writes `meta` into the EPUB at `filePath`.
 * Returns { embedded, fields } — throws only when the file is not a usable EPUB.
 */
export function writeEpubMetadata(filePath, meta = {}, cover = null) {
  const files = unzipSync(new Uint8Array(fs.readFileSync(filePath)));
  if (files['META-INF/encryption.xml']) throw new Error('file is DRM-protected');

  const opfPath = packagePath(files);
  const opfDir = path.posix.dirname(opfPath) === '.' ? '' : path.posix.dirname(opfPath);
  const opf = decodeText(files[opfPath]);

  const metadataBlock = /<metadata\b[^>]*>([\s\S]*?)<\/metadata>/i.exec(opf);
  if (!metadataBlock) throw new Error('package document has no <metadata> block');
  const manifestBlock = /<manifest\b[^>]*>([\s\S]*?)<\/manifest>/i.exec(opf);
  const manifest = manifestBlock?.[1] || '';

  const fields = [];
  const parts = [];
  const subjectTags = (Array.isArray(meta.tags) ? meta.tags : String(meta.tags || '').split(','))
    .map((tag) => String(tag).trim()).filter(Boolean);
  if (meta.title) {
    parts.push(`<dc:title>${escapeXml(meta.title)}</dc:title>`);
    fields.push('title');
  }
  if (meta.author) {
    parts.push(`<dc:creator id="creator">${escapeXml(meta.author)}</dc:creator>`);
    if (meta.authorSort) parts.push(`<meta refines="#creator" property="file-as">${escapeXml(meta.authorSort)}</meta>`);
    fields.push('author');
  }
  const date = String(meta.date || '').slice(0, 10);
  if (date) {
    parts.push(`<dc:date>${escapeXml(date)}</dc:date>`);
    fields.push('date');
  }
  if (meta.description) {
    parts.push(`<dc:description>${escapeXml(meta.description)}</dc:description>`);
    fields.push('description');
  }
  if (meta.language) {
    parts.push(`<dc:language>${escapeXml(meta.language)}</dc:language>`);
    fields.push('language');
  }
  if (meta.publisher) {
    parts.push(`<dc:publisher>${escapeXml(meta.publisher)}</dc:publisher>`);
    fields.push('publisher');
  }
  if (meta.isbn) {
    parts.push(`<dc:identifier id="isbn">urn:isbn:${escapeXml(meta.isbn)}</dc:identifier>`);
    fields.push('isbn');
  }
  const pages = Number(meta.pageCount);
  if (Number.isFinite(pages) && pages > 0) {
    parts.push(`<meta property="schema:numberOfPages">${Math.round(pages)}</meta>`);
    fields.push('pages');
  }
  const series = String(meta.series || '').trim();
  if (series) {
    const position = seriesPosition(meta.seriesIndex);
    parts.push(`<meta name="calibre:series" content="${escapeXml(series)}"/>`);
    if (position) {
      parts.push(`<meta name="calibre:series_index" content="${escapeXml(position)}"/>`);
      parts.push('<meta property="belongs-to-collection" id="series-id">' + escapeXml(series) + '</meta>');
      parts.push('<meta refines="#series-id" property="collection-type">series</meta>');
      parts.push(`<meta refines="#series-id" property="group-position">${escapeXml(position)}</meta>`);
    } else {
      parts.push('<meta property="belongs-to-collection" id="series-id">' + escapeXml(series) + '</meta>');
      parts.push('<meta refines="#series-id" property="collection-type">series</meta>');
    }
    fields.push('series');
  }
  for (const subject of subjectTags) {
    parts.push(`<dc:subject>${escapeXml(subject)}</dc:subject>`);
  }
  if (subjectTags.length) fields.push('tags');

  // Keep existing identifiers (ISBN etc.); mint a stable one only when absent so
  // the book still has an identity after the rewrite.
  if (!/<dc:identifier\b/i.test(metadataBlock[1]) && !meta.isbn) {
    const stable = `${meta.identifier || meta.title || ''}|${meta.author || ''}`;
    const digest = Buffer.from(stable).toString('base64url').replace(/[^A-Za-z0-9]/g, '').padEnd(32, '0').slice(0, 32);
    const hex = digest.slice(0, 32);
    const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    parts.push(`<dc:identifier id="shelfarr-id">urn:uuid:${uuid}</dc:identifier>`);
    fields.push('identifier');
  }

  // Cover: replace the existing image when we have one, otherwise add it.
  let coverManifestItem = '';
  const existingCover = findCover(files, manifest, opfDir);
  if (cover?.data?.length) {
    const mime = cover.mime || 'image/jpeg';
    if (existingCover && existingCover.exists) {
      const sameType = !existingCover.mediaType || existingCover.mediaType === mime;
      if (sameType) {
        files[existingCover.file] = new Uint8Array(cover.data);
        fields.push('cover');
      }
    } else if (!existingCover) {
      const href = `cover.${extensionFor(mime)}`;
      const zipPath = joinZipPath(opfDir, href);
      files[zipPath] = new Uint8Array(cover.data);
      coverManifestItem = `<item id="cover-image" href="${escapeXml(href)}" media-type="${escapeXml(mime)}" properties="cover-image"/>`;
      parts.push('<meta name="cover" content="cover-image"/>');
      fields.push('cover');
    }
  }

  parts.push(`<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>`);

  let nextOpf = opf.replace(metadataBlock[0],
    `<metadata${metadataBlock[0].slice(9, metadataBlock[0].indexOf('>'))}>${stripFields(metadataBlock[1], meta)}${parts.join('')}</metadata>`);
  if (coverManifestItem) {
    if (manifestBlock) nextOpf = nextOpf.replace(manifestBlock[0], manifestBlock[0].replace('</manifest>', `${coverManifestItem}</manifest>`));
    else nextOpf = nextOpf.replace(/<package\b[^>]*>/i, (tag) => `${tag}<manifest>${coverManifestItem}</manifest>`);
  }
  files[opfPath] = encoder.encode(nextOpf);

  // mimetype must be the first entry and must not be compressed.
  const archive = { mimetype: [encoder.encode('application/epub+zip'), { level: 0 }] };
  for (const [name, data] of Object.entries(files)) {
    if (name !== 'mimetype') archive[name] = data;
  }
  const zipped = zipSync(archive, { level: 6 });

  const temp = `${filePath}.shelfarr-tmp`;
  fs.writeFileSync(temp, zipped);
  try {
    fs.renameSync(temp, filePath);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  return { embedded: true, fields };
}

const unescapeXml = (value = '') => String(value)
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
  .replace(/&amp;/g, '&');

const tagText = (xml, name) => {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(xml);
  return match ? unescapeXml(match[1]).replace(/\s+/g, ' ').trim() : '';
};

const tagTexts = (xml, name) => [...xml.matchAll(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'gi'))]
  .map((match) => unescapeXml(match[1]).replace(/\s+/g, ' ').trim())
  .filter(Boolean);

/** A `<meta>` value, whichever order its name/property and content attributes are in. */
const metaValue = (xml, name) => {
  const pattern = new RegExp(`<meta\\b[^>]*(?:name|property)="${name}"[^>]*>`, 'i');
  const tag = pattern.exec(xml)?.[0];
  if (!tag) return '';
  const content = /content="([^"]*)"/i.exec(tag)?.[1];
  if (content !== undefined) return unescapeXml(content).trim();
  return '';
};

/**
 * Reads the metadata an EPUB already carries: title, author, series and volume,
 * ISBN, language, publisher, date and description. A shelf exported from another
 * manager already has all of this, so scanning can seed the book from the file
 * instead of guessing from its name.
 */
export function readEpubMetadata(filePath) {
  const files = unzipSync(new Uint8Array(fs.readFileSync(filePath)));
  const opfPath = packagePath(files);
  const opf = decodeText(files[opfPath]);
  const metadata = /<metadata\b[^>]*>([\s\S]*?)<\/metadata>/i.exec(opf)?.[1] || '';

  const authors = tagTexts(metadata, 'dc:creator');
  const title = tagText(metadata, 'dc:title');
  if (!title && !authors.length) return null;

  // Series is written two ways: Calibre's own meta tags, and the EPUB 3
  // belongs-to-collection property. Both are read; Calibre's wins.
  const collection = /<meta\b[^>]*property="belongs-to-collection"[^>]*>([\s\S]*?)<\/meta>/i.exec(metadata)?.[1];
  const series = metaValue(metadata, 'calibre:series') || unescapeXml(collection || '').replace(/\s+/g, ' ').trim();
  const seriesIndex = metaValue(metadata, 'calibre:series_index')
    || metaValue(metadata, 'group-position')
    || /<meta\b[^>]*property="group-position"[^>]*>([\s\S]*?)<\/meta>/i.exec(metadata)?.[1]
    || '';

  const identifiers = tagTexts(metadata, 'dc:identifier');
  const isbn = identifiers
    .map((value) => value.replace(/^urn:isbn:/i, '').replace(/[^0-9Xx]/g, '').toUpperCase())
    .find((value) => value.length === 13 || value.length === 10) || '';

  return {
    title,
    authors,
    author: authors[0] || '',
    series,
    seriesIndex: String(unescapeXml(seriesIndex || '')).trim(),
    isbn,
    language: tagText(metadata, 'dc:language').slice(0, 2).toLowerCase(),
    publisher: tagText(metadata, 'dc:publisher'),
    date: tagText(metadata, 'dc:date'),
    description: tagText(metadata, 'dc:description').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
  };
}

export const __testing = { escapeXml, seriesPosition, packagePath };
