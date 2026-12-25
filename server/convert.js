// Ebook format conversion, built into Shelfarr without external tools.
//
// Every source is read into one simple middle form — a title, author metadata
// block plus chapters of clean paragraph HTML — and every target is written
// from that. The conversions that work without a binary converter are:
//   EPUB  -> TXT, HTML, FB2
//   MOBI  -> EPUB, TXT, HTML, FB2        (MOBI 6 files, PalmDOC/uncompressed)
//   AZW3  -> EPUB, TXT, HTML, FB2        (KF8 skeleton/fragment text, HUFF/CDIC)
//   PDF   -> EPUB, TXT, HTML, FB2        (built-in text layer reader)
//   CBZ   -> EPUB                        (each page image becomes a page)
//   FB2   -> EPUB, TXT, HTML
//   TXT/Markdown/HTML -> EPUB, TXT, HTML, FB2
// Cell text and images keep their text content; scripts and styling are dropped.
//
// When Calibre's `ebook-convert` is installed (or CALIBRE_CONVERTER points at
// it), PDF, MOBI and AZW3 output are offered as well. The built-in converter
// stays the default for every format it can write without an external tool.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { unzipSync, zipSync, strToU8 } from 'fflate';
import { all, get, run, now, logEvent } from './db.js';
import { buildImportPath, availablePath, isInside, libraryRoot } from './paths.js';
import { decodeText, packagePath, writeEpubMetadata } from './epub.js';
import { decodeEntities, escapeXml, writeFileAtomic } from './markup.js';
import { readMobiContent } from './mobi.js';
import { readFb2Content, buildFb2Document } from './fb2.js';
import { htmlMetaTags } from './html.js';
import { readCbzImages } from './cbz.js';
import { readPdfContent } from './pdfread.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

const MATRIX = {
  epub: ['txt', 'html', 'fb2'],
  mobi: ['epub', 'txt', 'html', 'fb2'],
  azw3: ['epub', 'txt', 'html', 'fb2'],
  pdf: ['epub', 'txt', 'html', 'fb2'],
  fb2: ['epub', 'txt', 'html'],
  txt: ['epub', 'html', 'fb2'],
  html: ['epub', 'txt', 'fb2'],
  htm: ['epub', 'txt', 'fb2'],
  xhtml: ['epub', 'txt', 'fb2'],
  md: ['epub', 'txt', 'html', 'fb2'],
  markdown: ['epub', 'txt', 'html', 'fb2'],
  cbz: ['epub'],
};

const execFileAsync = promisify(execFile);

/** Formats Calibre's ebook-convert can write when it is installed. */
export const CALIBRE_OUTPUTS = Object.freeze(['epub', 'mobi', 'azw3', 'pdf']);

/** Inputs the external converter can read; audiobook containers are left out. */
const CALIBRE_INPUTS = new Set([
  'epub', 'mobi', 'azw3', 'azw', 'pdf', 'fb2', 'txt', 'html', 'htm', 'xhtml',
  'md', 'markdown', 'docx', 'rtf', 'odt', 'cbz', 'cbr',
]);

const isExecutable = (file) => {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The binary used for external conversions, or '' when Calibre is absent. */
function resolveCalibreConverter() {
  if (String(process.env.CALIBRE_DISABLE || '') === '1') return '';
  const configured = String(process.env.CALIBRE_CONVERTER || '').trim();
  // An explicit path is the whole answer: a wrong one must not fall back to
  // whatever else happens to be on PATH.
  if (configured) return isExecutable(configured) ? configured : '';
  const names = process.platform === 'win32'
    ? ['ebook-convert.exe', 'ebook-convert.cmd', 'ebook-convert.bat', 'ebook-convert']
    : ['ebook-convert'];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return '';
}

/** Whether Calibre's ebook-convert is available for extra output formats. */
export const calibreAvailable = () => !!resolveCalibreConverter();

/** Target formats a file in `format` can be converted to by the built-in writer. */
export const conversionTargets = (format) => MATRIX[String(format || '').toLowerCase()] || [];

/**
 * Every target the app can offer right now: the built-in list, plus PDF, MOBI,
 * AZW3 and EPUB from Calibre when its converter is installed. The pure
 * `conversionTargets` stays free of machine state for the format matrix.
 */
export function availableTargets(format) {
  const from = String(format || '').toLowerCase();
  const targets = [...conversionTargets(from)];
  if (!CALIBRE_INPUTS.has(from) || !calibreAvailable()) return targets;
  for (const target of CALIBRE_OUTPUTS) {
    if (target !== from && !targets.includes(target)) targets.push(target);
  }
  return targets;
}

/** Turns an HTML/XHTML fragment into clean paragraph HTML that is safe XML. */
export function sanitizeBlocks(raw) {
  let text = String(raw ?? '').replace(/\u0000/g, '');
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/<(script|style|head|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(text);
  if (body) text = body[1];
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/t[dh]>/gi, ' ');
  text = text.replace(/<\/(p|div|h[1-6]|li|tr|blockquote|section|article|pre|table|dd|dt)>/gi, '\n\n');
  text = text.replace(/<hr\b[^>]*\/?>/gi, '\n\n');
  text = text.replace(/<[^>]*>/g, '');
  text = decodeEntities(text);
  text = text.replace(/\r\n?/g, '\n');
  const paragraphs = text
    .split(/\n\s*\n+/)
    .map((part) => part.replace(/[ \t]+/g, ' ').replace(/\n+/g, ' ').trim())
    .filter(Boolean);
  return paragraphs.map((part) => `<p>${escapeXml(part)}</p>`).join('\n');
}

const attr = (tag, name) => {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return match ? (match[1] ?? match[2]) : '';
};

const cleanHref = (href) => {
  const clean = String(href || '').split('#')[0].split('?')[0];
  try { return decodeURIComponent(clean); } catch { return clean; }
};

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

// ---------- source readers ----------

function readEpubSource(filePath) {
  const files = unzipSync(new Uint8Array(fs.readFileSync(filePath)));
  if (files['META-INF/encryption.xml']) throw new Error('file is DRM-protected');
  const opfPath = packagePath(files);
  const opfDir = path.posix.dirname(opfPath) === '.' ? '' : path.posix.dirname(opfPath);
  const opf = decodeText(files[opfPath]);
  const manifest = {};
  const manifestBlock = /<manifest\b[^>]*>([\s\S]*?)<\/manifest>/i.exec(opf)?.[1] || '';
  for (const match of manifestBlock.matchAll(/<item\b[^>]*>/gi)) {
    const tag = match[0];
    const id = attr(tag, 'id');
    const href = attr(tag, 'href');
    if (!id || !href) continue;
    manifest[id] = {
      href: cleanHref(href),
      mediaType: attr(tag, 'media-type'),
      properties: attr(tag, 'properties'),
    };
  }
  const spineBlock = /<spine\b[^>]*>([\s\S]*?)<\/spine>/i.exec(opf)?.[1] || '';
  const chapters = [];
  for (const match of spineBlock.matchAll(/<itemref\b[^>]*>/gi)) {
    const tag = match[0];
    if (attr(tag, 'linear').toLowerCase() === 'no') continue;
    const idref = attr(tag, 'idref');
    const item = idref ? manifest[idref] : null;
    if (!item || !/\.x?html?$/i.test(item.href)) continue;
    const name = joinZipPath(opfDir, item.href);
    if (!files[name]) continue;
    const html = sanitizeBlocks(decodeText(files[name]));
    if (html) chapters.push({ label: '', html });
  }
  if (!chapters.length) throw new Error('the EPUB has no readable chapters');

  let cover = null;
  const coverItem = Object.values(manifest).find((item) => /cover-image/.test(item.properties));
  if (coverItem) {
    const name = joinZipPath(opfDir, coverItem.href);
    if (files[name]) cover = { data: Buffer.from(files[name]), mime: coverItem.mediaType || 'image/jpeg' };
  }
  return { chapters, cover };
}

function readMobiSource(filePath, format = 'mobi') {
  const content = readMobiContent(filePath);
  let chapters;
  if (content.generation === 'kf8') {
    chapters = content.documents.map((document) => {
      const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(document)?.[1] || '';
      const label = decodeEntities(title.replace(/<[^>]*>/g, '')).trim();
      const html = sanitizeBlocks(document);
      return html ? { label, html } : null;
    }).filter(Boolean);
  } else {
    const parts = String(content.html || '').split(/<mbp:pagebreak\b[^>]*>/i);
    chapters = parts.map((part) => ({ label: '', html: sanitizeBlocks(part) }))
      .filter((chapter) => chapter.html);
  }
  if (!chapters.length) throw new Error(`the ${format === 'azw3' ? 'AZW3' : 'MOBI'} file has no readable text`);
  return { chapters, cover: content.cover };
}

function readPdfSource(filePath) {
  return { chapters: readPdfContent(filePath).chapters, cover: null };
}

function readTextSource(filePath, format) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  let html;
  if (format === 'md' || format === 'markdown') {
    const blocks = [];
    let buffer = [];
    const flush = () => {
      const text = buffer.join(' ').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1').trim();
      if (text) blocks.push(`<p>${escapeXml(text)}</p>`);
      buffer = [];
    };
    for (const line of raw.replace(/\r\n?/g, '\n').split('\n')) {
      const heading = /^#{1,6}\s+(.*)$/.exec(line);
      if (heading) {
        flush();
        if (heading[1].trim()) blocks.push(`<h2>${escapeXml(heading[1].trim())}</h2>`);
      } else if (!line.trim()) {
        flush();
      } else {
        buffer.push(line.trim());
      }
    }
    flush();
    html = blocks.join('\n');
  } else {
    const paragraphs = raw.replace(/\r\n?/g, '\n').split(/\n\s*\n+/)
      .map((part) => part.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    html = paragraphs.map((part) => `<p>${escapeXml(part)}</p>`).join('\n');
  }
  return { chapters: html ? [{ label: '', html }] : [] };
}

function readHtmlSource(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const html = sanitizeBlocks(raw);
  return { chapters: html ? [{ label: '', html }] : [] };
}

function readFb2Source(filePath) {
  return { chapters: readFb2Content(filePath).chapters, cover: null };
}

function readCbzSource(filePath) {
  const images = readCbzImages(filePath);
  return { chapters: [], images, cover: { data: images[0].data, mime: images[0].mime } };
}

function readSource(filePath, format) {
  switch (format) {
    case 'epub': return readEpubSource(filePath);
    case 'mobi': return readMobiSource(filePath, 'mobi');
    case 'azw3': return readMobiSource(filePath, 'azw3');
    case 'pdf': return readPdfSource(filePath);
    case 'fb2': return readFb2Source(filePath);
    case 'cbz': return readCbzSource(filePath);
    case 'txt': return readTextSource(filePath, 'txt');
    case 'md':
    case 'markdown': return readTextSource(filePath, 'md');
    case 'html':
    case 'htm':
    case 'xhtml': return readHtmlSource(filePath);
    default:
      throw new Error(`converting ${String(format || '').toUpperCase() || 'this'} files is not supported`);
  }
}

// ---------- target builders ----------

const blocksToText = (html = '') => decodeEntities(String(html)
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|h[1-6]|blockquote)>/gi, '\n\n')
  .replace(/<[^>]*>/g, ''));

export function buildTxtDocument(doc, meta = {}) {
  const header = [meta.title, meta.author].filter(Boolean).join('\n');
  const body = (doc.chapters || [])
    .map((chapter) => blocksToText(chapter.html).trim())
    .filter(Boolean)
    .join('\n\n\n')
    .replace(/\n{4,}/g, '\n\n\n');
  return `${header ? `${header}\n\n` : ''}${body}\n`;
}

export function buildHtmlDocument(doc, meta = {}) {
  const lang = escapeXml(String(meta.language || 'en').slice(0, 2) || 'en');
  const chapters = (doc.chapters || [])
    .map((chapter, index) => `<section class="chapter" id="chapter-${index + 1}">\n${chapter.html}\n</section>`)
    .join('\n');
  return '<!DOCTYPE html>\n'
    + `<html lang="${lang}">\n<head>\n<meta charset="utf-8">\n`
    + `<title>${escapeXml(meta.title || 'Book')}</title>\n`
    + `${htmlMetaTags(meta).join('\n')}\n`
    + '<style>body{font-family:serif;line-height:1.5;margin:5% auto;max-width:40em;}p{margin:0 0 1em;}img{max-width:100%;}</style>\n'
    + `</head>\n<body>\n<h1>${escapeXml(meta.title || '')}</h1>\n${chapters}\n</body>\n</html>\n`;
}

function xhtmlPage(title, body, lang) {
  return '<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n'
    + `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${escapeXml(lang)}" xml:lang="${escapeXml(lang)}">\n`
    + `<head>\n<meta charset="utf-8"/>\n<title>${escapeXml(title)}</title>\n`
    + '<link rel="stylesheet" type="text/css" href="style.css"/>\n</head>\n'
    + `<body>\n${body}\n</body>\n</html>\n`;
}

function writeEpubDocument(filePath, doc, meta, cover) {
  const lang = String(meta.language || 'en').slice(0, 2) || 'en';
  const isComic = Array.isArray(doc.images) && doc.images.length > 0;
  const chapters = isComic
    ? doc.images.map((img, index) => ({
      label: `Page ${index + 1}`,
      html: `<div class="page"><img src="images/page-${index + 1}.${img.ext}" alt="Page ${index + 1}"/></div>`,
    }))
    : (doc.chapters || []).length ? doc.chapters : [{ label: '', html: '<p></p>' }];

  const files = {};
  const manifest = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="css" href="style.css" media-type="text/css"/>',
  ];
  const spine = [];
  const nav = [];
  if (isComic) {
    doc.images.forEach((img, index) => {
      const name = `images/page-${index + 1}.${img.ext}`;
      files[`OEBPS/${name}`] = new Uint8Array(img.data);
      manifest.push(`<item id="img${index + 1}" href="${name}" media-type="${escapeXml(img.mime)}"/>`);
    });
  }
  chapters.forEach((chapter, index) => {
    const n = index + 1;
    const label = chapter.label || `Part ${n}`;
    files[`OEBPS/ch${n}.xhtml`] = strToU8(xhtmlPage(label, chapter.html, lang));
    manifest.push(`<item id="ch${n}" href="ch${n}.xhtml" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="ch${n}"/>`);
    nav.push(`<li><a href="ch${n}.xhtml">${escapeXml(label)}</a></li>`);
  });
  files['OEBPS/style.css'] = strToU8('body { font-family: serif; line-height: 1.5; margin: 5%; }\nimg { max-width: 100%; }\n.page { text-align: center; }\np { margin: 0 0 1em; }\n');
  files['OEBPS/nav.xhtml'] = strToU8(xhtmlPage('Contents', `<nav epub:type="toc" id="toc"><h1>Contents</h1><ol>${nav.join('')}</ol></nav>`, lang));
  const navPoints = chapters.map((chapter, index) => `<navPoint id="p${index + 1}" playOrder="${index + 1}"><navLabel><text>${escapeXml(chapter.label || `Part ${index + 1}`)}</text></navLabel><content src="ch${index + 1}.xhtml"/></navPoint>`).join('');
  files['OEBPS/toc.ncx'] = strToU8(`<?xml version="1.0" encoding="utf-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="shelfarr"/></head><docTitle><text>${escapeXml(meta.title || 'Book')}</text></docTitle><navMap>${navPoints}</navMap></ncx>\n`);
  files['OEBPS/content.opf'] = strToU8(`<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">\n<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"></metadata>\n<manifest>\n${manifest.join('\n')}\n</manifest>\n<spine toc="ncx">\n${spine.join('\n')}\n</spine>\n</package>\n`);
  files['META-INF/container.xml'] = strToU8('<?xml version="1.0"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');

  const archive = { mimetype: [strToU8('application/epub+zip'), { level: 0 }] };
  for (const [name, data] of Object.entries(files)) archive[name] = data;
  writeFileAtomic(filePath, Buffer.from(zipSync(archive, { level: 6 })));
  writeEpubMetadata(filePath, meta, cover);
}

/** Runs Calibre's ebook-convert and returns the size of the file it wrote. */
async function convertWithCalibre(converter, sourcePath, outputPath, meta, target) {
  const args = [sourcePath, outputPath, '--title', meta.title || 'Untitled', '--authors', meta.author || 'Unknown'];
  if (meta.authorSort) args.push('--author-sort', meta.authorSort);
  if (meta.language) args.push('--language', String(meta.language).slice(0, 12));
  if (meta.publisher) args.push('--publisher', meta.publisher);
  if (meta.isbn) args.push('--isbn', meta.isbn);
  if (meta.series) {
    args.push('--series', meta.series);
    if (meta.seriesIndex) args.push('--series-index', String(meta.seriesIndex));
  }
  if (meta.description) {
    const comments = String(meta.description).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (comments) args.push('--comments', comments);
  }
  const timeout = Math.max(1000, Number(process.env.CALIBRE_TIMEOUT_MS || 300000));
  try {
    await execFileAsync(converter, args, { timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  } catch (err) {
    const detail = String(err.stderr || err.stdout || err.message || '')
      .trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 500);
    throw new Error(`Calibre could not convert to ${target.toUpperCase()}${err.killed ? ' (timed out)' : ''}${detail ? `: ${detail}` : ''}`);
  }
  if (!fs.existsSync(outputPath)) throw new Error(`Calibre did not write a ${target.toUpperCase()} file`);
  const size = fs.statSync(outputPath).size;
  if (!size) throw new Error(`Calibre wrote an empty ${target.toUpperCase()} file`);
  return size;
}

function writeConverted(filePath, target, doc, meta, cover) {
  if (target === 'epub') {
    writeEpubDocument(filePath, doc, meta, cover);
    return;
  }
  if (target === 'fb2') {
    writeFileAtomic(filePath, buildFb2Document(doc, meta, cover));
    return;
  }
  if (target === 'html') {
    writeFileAtomic(filePath, buildHtmlDocument(doc, meta));
    return;
  }
  if (target === 'txt') {
    writeFileAtomic(filePath, buildTxtDocument(doc, meta));
    return;
  }
  throw new Error(`cannot write ${String(target || '').toUpperCase()} files`);
}

/**
 * Converts one file of a book into another format, adds the new file to the
 * library beside the original, and returns it. The original is never changed.
 */
export async function convertBookFile(bookId, { fileId = null, target = '' } = {}) {
  const book = get(
    `SELECT b.*, a.name AS author_name, a.sort_name AS author_sort
     FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?`,
    bookId
  );
  if (!book) throw fail(404, 'Book not found');
  const files = all('SELECT * FROM book_files WHERE book_id = ? ORDER BY id ASC', book.id);
  if (!files.length) throw fail(400, 'This book has no file to convert');
  const source = fileId ? files.find((file) => file.id === Number(fileId)) : files[0];
  if (!source) throw fail(404, 'File not found for this book');
  const from = String(source.format || path.extname(source.path).slice(1)).toLowerCase();
  const to = String(target || '').toLowerCase();
  if (!to) throw fail(400, 'Pick a format to convert to');
  const builtInTargets = conversionTargets(from);
  const usesBuiltIn = builtInTargets.includes(to);
  let converter = '';
  if (!usesBuiltIn) {
    const calibreTarget = CALIBRE_INPUTS.has(from) && CALIBRE_OUTPUTS.includes(to) && to !== from;
    if (calibreTarget) {
      converter = resolveCalibreConverter();
      if (!converter) {
        throw fail(400, `Calibre (ebook-convert) is not installed, so converting to ${to.toUpperCase()} is not supported and this output is not available`);
      }
    } else {
      throw fail(400, `Converting ${from.toUpperCase() || 'this'} to ${to.toUpperCase()} is not supported`);
    }
  }
  if (!fs.existsSync(source.path)) throw fail(400, 'The source file is missing on disk');
  if (get('SELECT id FROM book_files WHERE book_id = ? AND format = ?', book.id, to)) {
    throw fail(409, `This book already has a ${to.toUpperCase()} file. Delete it before converting.`);
  }

  const author = { name: book.author_name };
  const root = path.resolve(libraryRoot(book, author));
  const desired = buildImportPath(book, author, { format: to });
  if (!isInside(root, desired)) throw fail(400, 'The naming template points outside the library folder');
  const output = availablePath(desired);
  fs.mkdirSync(path.dirname(output), { recursive: true });

  const meta = {
    title: book.title,
    author: book.author_name,
    authorSort: book.author_sort,
    series: book.series || '',
    seriesIndex: book.series_index || '',
    date: book.release_date || '',
    description: book.overview || '',
    language: book.language || 'en',
    publisher: book.publisher || '',
    isbn: book.isbn || '',
    pageCount: book.page_count,
    identifier: book.foreign_id,
  };

  try {
    if (usesBuiltIn) {
      const sourceDoc = readSource(source.path, from);
      const doc = { chapters: sourceDoc.chapters || [], images: sourceDoc.images || null };
      writeConverted(output, to, doc, meta, sourceDoc.cover || null);
    } else {
      await convertWithCalibre(converter, source.path, output, meta, to);
    }
    const stat = fs.statSync(output);
    const info = run(
      'INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
      book.id, output, stat.size, to, 'converted', now()
    );
    run("UPDATE books SET status = 'available' WHERE id = ?", book.id);
    logEvent('converted', book.title,
      `Converted ${from.toUpperCase()} to ${to.toUpperCase()} (${path.basename(output)})`, book.id);
    return {
      ok: true, bookId: book.id, from, format: to,
      fileId: Number(info.lastInsertRowid), path: output, size: stat.size, name: path.basename(output),
    };
  } catch (err) {
    fs.rmSync(output, { force: true });
    throw err;
  }
}

/**
 * Files that can still be converted, format counts and recent conversion and
 * metadata activity. Used by the Conversions & metadata settings section so a
 * person can see the whole shelf in one place instead of opening each book.
 */
export function conversionOverview() {
  const rows = all(
    `SELECT f.id AS file_id, f.path, f.size, f.format, f.book_id,
            b.title, a.name AS author_name
     FROM book_files f
     JOIN books b ON b.id = f.book_id
     JOIN authors a ON a.id = b.author_id
     ORDER BY b.title COLLATE NOCASE ASC, f.id ASC`
  );
  const present = new Map();
  for (const row of rows) {
    const id = String(row.format || path.extname(row.path).slice(1)).toLowerCase();
    if (!present.has(row.book_id)) present.set(row.book_id, new Set());
    present.get(row.book_id).add(id);
  }

  const formats = {};
  const files = [];
  for (const row of rows) {
    const format = String(row.format || path.extname(row.path).slice(1)).toLowerCase();
    formats[format] = (formats[format] || 0) + 1;
    const have = present.get(row.book_id) || new Set();
    const targets = availableTargets(format).filter((target) => !have.has(target));
    if (!targets.length) continue;
    files.push({
      bookId: row.book_id,
      fileId: row.file_id,
      title: row.title,
      author: row.author_name,
      format,
      name: path.basename(row.path),
      size: row.size,
      targets,
    });
  }

  const recent = all(
    `SELECT id, book_id, event_type, title, message, created_at FROM history
     WHERE event_type IN ('converted','metadata','metadataFailed')
     ORDER BY created_at DESC, id DESC LIMIT 15`
  );
  return { formats, files, recent };
}
