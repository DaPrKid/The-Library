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
function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return decoder.decode(bytes);
}

function packagePath(files) {
  const container = files['META-INF/container.xml'];
  if (!container) throw new Error('not an EPUB (no META-INF/container.xml)');
  const match = /<rootfile[^>]*full-path="([^"]+)"/i.exec(decodeText(container));
  if (!match) throw new Error('not an EPUB (container has no rootfile)');
  const opf = match[1];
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
  return drop.reduce((text, pattern) => text.replace(pattern, ''), metadata);
}

/** Bytes of the cover image already stored in an EPUB, or null. */
export function readEpubCover(filePath) {
  let files;
  try {
    files = unzipSync(new Uint8Array(fs.readFileSync(filePath)));
  } catch {
    return null;
  }
  if (files['META-INF/encryption.xml']) return null;
  let opfPath;
  try {
    opfPath = packagePath(files);
  } catch {
    return null;
  }
  const opfDir = path.posix.dirname(opfPath) === '.' ? '' : path.posix.dirname(opfPath);
  const opf = decodeText(files[opfPath]);
  const manifest = /<manifest\b[^>]*>([\s\S]*?)<\/manifest>/i.exec(opf)?.[1] || '';
  const cover = findCover(files, manifest, opfDir);
  if (!cover?.exists) return null;
  const bytes = files[cover.file];
  if (!bytes?.length) return null;
  return { bytes: Buffer.from(bytes), mime: cover.mediaType || 'image/jpeg' };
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

  const previous = fs.statSync(filePath).mtime;
  const temp = `${filePath}.shelfarr-tmp`;
  fs.writeFileSync(temp, zipped);
  try {
    const check = unzipSync(fs.readFileSync(temp));
    if (!packagePath(check)) throw new Error('rewritten EPUB has no package document');
    fs.renameSync(temp, filePath);
    fs.utimesSync(filePath, previous, previous);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  return { embedded: true, fields };
}

export const __testing = { escapeXml, seriesPosition, packagePath };
