// One author's books from every catalogue that will confirm who they are.
// Open Library pages a bibliography 100 at a time. iTunes and Audible cover
// commercial titles Open Library has never heard of (Beautiful Chains is one)
// and Audible is where the series name and volume number usually live.
import { cleanProse } from './prose.js';
import { getAuthorWorks, searchAuthors } from './metadata.js';
import {
  creditedTo, liveMetadata, looseTitle, namesAgree, trustedCatalogueIndexes,
} from './identity.js';

const UA = 'Shelfarr/1.0 (book manager)';

async function fetchJson(url, timeout = 12000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} responded ${res.status}`);
  return res.json();
}

function sortTitle(title) {
  return String(title || '').toLowerCase().replace(/^(the|a|an)\s+/, '');
}

function asWork(partial) {
  const title = String(partial.title || '').replace(/\s+/g, ' ').trim();
  return {
    foreignId: partial.foreignId || '',
    title,
    sortTitle: sortTitle(title),
    releaseDate: partial.releaseDate || null,
    overview: cleanProse(partial.overview || ''),
    coverUrl: partial.coverUrl || '',
    series: String(partial.series || '').trim(),
    seriesIndex: String(partial.seriesIndex || '').trim(),
    seriesRef: String(partial.seriesRef || '').trim(),
    popularity: Number.isFinite(Number(partial.popularity)) && Number(partial.popularity) > 0
      ? Number(partial.popularity) : null,
    pageCount: Number(partial.pageCount) > 0 ? Math.round(Number(partial.pageCount)) : null,
    isbn: partial.isbn || '',
  };
}

/** Prefer an Open Library id, and keep whichever copy actually has a field. */
export function mergeWorks(groups) {
  const byTitle = new Map();
  for (const raw of groups) {
    const work = asWork(raw);
    const key = looseTitle(work.title);
    if (!key || !work.foreignId) continue;
    const prev = byTitle.get(key);
    if (!prev) {
      byTitle.set(key, work);
      continue;
    }
    const foreignId = String(prev.foreignId).startsWith('OL')
      ? prev.foreignId
      : (String(work.foreignId).startsWith('OL') ? work.foreignId : prev.foreignId);
    byTitle.set(key, {
      ...prev,
      foreignId,
      overview: prev.overview || work.overview,
      coverUrl: prev.coverUrl || work.coverUrl,
      series: prev.series || work.series,
      seriesIndex: prev.seriesIndex || work.seriesIndex,
      seriesRef: prev.seriesRef || work.seriesRef,
      releaseDate: prev.releaseDate || work.releaseDate,
      popularity: prev.popularity || work.popularity,
      pageCount: prev.pageCount || work.pageCount,
      isbn: prev.isbn || work.isbn,
    });
  }
  return [...byTitle.values()];
}

async function openLibraryCatalogue(name) {
  const matches = (await searchAuthors(name).catch(() => []))
    .filter((author) => namesAgree(name, author.name))
    .sort((a, b) => (b.workCount || 0) - (a.workCount || 0));
  const best = matches[0];
  if (!best?.foreignId) return null;
  const works = await getAuthorWorks(best.foreignId).catch(() => []);
  if (!works.length) return null;
  return {
    id: 'openlibrary',
    olKey: best.foreignId,
    titles: works.map((work) => work.title),
    works: works.map((work) => asWork(work)),
  };
}

async function itunesCatalogue(name) {
  const works = [];
  for (let offset = 0; offset < 600; offset += 200) {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(name)}&entity=ebook&limit=200&offset=${offset}`;
    const data = await fetchJson(url, 8000).catch(() => null);
    const rows = data?.results || [];
    for (const item of rows) {
      if (!creditedTo(name, item.artistName)) continue;
      const title = String(item.trackName || '').trim();
      if (!title || !item.trackId) continue;
      works.push(asWork({
        foreignId: `itunes-${item.trackId}`,
        title,
        releaseDate: item.releaseDate ? String(item.releaseDate).slice(0, 10) : null,
        coverUrl: String(item.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
        overview: item.description || '',
        popularity: item.averageUserRating,
      }));
    }
    if (rows.length < 200) break;
  }
  if (!works.length) return null;
  return { id: 'itunes', olKey: '', titles: works.map((work) => work.title), works };
}

async function audibleCatalogue(name) {
  const works = [];
  const seen = new Set();
  for (let page = 0; page < 8; page += 1) {
    const url = `https://api.audible.com/1.0/catalog/products?author=${encodeURIComponent(name)}&num_results=50&page=${page}&products_sort_by=Relevance&response_groups=contributors,product_desc,series,rating,product_attrs`;
    const data = await fetchJson(url, 8000).catch(() => null);
    const products = data?.products || [];
    if (!products.length) break;
    let fresh = 0;
    for (const item of products) {
      const credit = (item.authors || []).map((author) => author?.name).filter(Boolean).join(', ');
      if (!creditedTo(name, credit)) continue;
      const title = String(item.title || '').trim();
      const asin = item.asin;
      if (!title || !asin || seen.has(asin)) continue;
      seen.add(asin);
      fresh += 1;
      const series = Array.isArray(item.series) ? item.series[0] : null;
      const rating = item.rating?.overall_distribution?.average_rating
        || item.rating?.overall_distribution?.display_average_rating;
      works.push(asWork({
        foreignId: `audible-${asin}`,
        title,
        releaseDate: item.release_date ? String(item.release_date).slice(0, 10) : null,
        coverUrl: String(item.product_images?.['500'] || item.product_images?.['1000'] || ''),
        overview: item.publisher_summary || item.merchandising_summary || '',
        series: series?.title || '',
        seriesIndex: series?.sequence || '',
        seriesRef: series?.asin ? `audible-series-${series.asin}` : '',
        popularity: rating,
      }));
    }
    if (products.length < 50 || fresh === 0) break;
  }
  if (!works.length) return null;
  return { id: 'audible', olKey: '', titles: works.map((work) => work.title), works };
}

/**
 * Bibliographies whose author name matches and whose titles agree with the
 * books we already have (or with each other). `knownTitles` empty means the
 * author was added by name and every exact-name catalogue is eligible.
 */
export async function collectBibliography(name, { knownTitles = [] } = {}) {
  const wanted = String(name || '').trim();
  if (!wanted) return { olKey: '', works: [], sources: [] };
  const jobs = [openLibraryCatalogue(wanted)];
  if (liveMetadata()) jobs.push(itunesCatalogue(wanted), audibleCatalogue(wanted));
  const found = (await Promise.all(jobs)).filter(Boolean);
  const trusted = trustedCatalogueIndexes(found, knownTitles);
  const chosen = found.filter((_, index) => trusted.has(index));
  const olKey = chosen.find((catalogue) => catalogue.olKey)?.olKey || '';
  return {
    olKey,
    works: mergeWorks(chosen.flatMap((catalogue) => catalogue.works)),
    sources: chosen.map((catalogue) => catalogue.id),
  };
}

function titlesAgree(wanted, title) {
  const left = looseTitle(wanted);
  const right = looseTitle(title);
  if (!left || !right) return false;
  return left === right || right.startsWith(`${left} `) || left.startsWith(`${right} `);
}

/** Description, pages, rating and series for one commercial title. */
export async function lookupBookFacts({ title, authorName, foreignId } = {}) {
  if (!liveMetadata() || !title) return null;
  const facts = {
    overview: '', coverUrl: '', series: '', seriesIndex: '', seriesRef: '',
    pageCount: null, popularity: null, isbn: '', releaseDate: null,
  };
  const trackId = String(foreignId || '').match(/^itunes-(\d+)$/)?.[1];
  if (trackId) {
    const lookup = await fetchJson(`https://itunes.apple.com/lookup?id=${trackId}`, 8000).catch(() => null);
    const item = lookup?.results?.[0];
    if (item && titlesAgree(title, item.trackName)) {
      facts.overview = cleanProse(item.description || '');
      facts.coverUrl = String(item.artworkUrl100 || '').replace('100x100bb', '600x600bb');
      facts.popularity = Number(item.averageUserRating) > 0 ? Number(item.averageUserRating) : null;
      facts.releaseDate = item.releaseDate ? String(item.releaseDate).slice(0, 10) : null;
    }
    const page = await fetch(`https://books.apple.com/us/book/id${trackId}`, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(8000),
    }).then((res) => (res.ok ? res.text() : '')).catch(() => '');
    const pages = Number(page.match(/"numberOfPages"\s*:\s*(\d+)/)?.[1] || 0);
    const isbn = page.match(/"isbn"\s*:\s*"([0-9X-]{10,17})"/)?.[1] || '';
    if (pages > 0) facts.pageCount = pages;
    if (isbn) facts.isbn = isbn;
  }
  const query = `${title} ${authorName || ''}`.trim();
  const audible = await fetchJson(
    `https://api.audible.com/1.0/catalog/products?keywords=${encodeURIComponent(query)}&num_results=8&response_groups=contributors,product_desc,series,rating`,
    8000,
  ).catch(() => null);
  const product = (audible?.products || []).find((item) => titlesAgree(title, item.title)
    && (!authorName || creditedTo(authorName, (item.authors || []).map((author) => author?.name).join(', '))));
  if (product) {
    const series = Array.isArray(product.series) ? product.series[0] : null;
    if (series?.title) {
      facts.series = String(series.title).trim();
      facts.seriesIndex = String(series.sequence || '').trim();
      facts.seriesRef = series.asin ? `audible-series-${series.asin}` : '';
    }
    const rating = Number(product.rating?.overall_distribution?.average_rating);
    if (!facts.popularity && rating > 0) facts.popularity = rating;
    if (!facts.overview) facts.overview = cleanProse(product.publisher_summary || product.merchandising_summary || '');
    if (!facts.releaseDate && product.release_date) facts.releaseDate = String(product.release_date).slice(0, 10);
  }
  const any = facts.overview || facts.coverUrl || facts.series || facts.pageCount || facts.popularity || facts.isbn;
  return any ? facts : null;
}
