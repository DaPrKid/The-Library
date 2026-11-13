/** A blank upstream value must not wipe a description, date, cover or series we already stored. */
export function keepText(current, incoming, { locked = false } = {}) {
  const next = String(incoming ?? '').trim();
  const prev = String(current ?? '').trim();
  if (locked) return prev || next;
  return next || prev;
}

export function keepMetadata(book, info, { locked = false } = {}) {
  const source = info || {};
  const keep = (current, incoming) => keepText(current, incoming, { locked });
  return {
    overview: keep(book?.overview, source.overview),
    cover_url: keep(book?.cover_url, source.coverUrl || source.cover_url),
    release_date: keep(book?.release_date, source.releaseDate || source.release_date),
    series: keep(book?.series, source.series),
    series_index: keep(book?.series_index, source.seriesIndex || source.series_index),
    series_ref: keep(book?.series_ref, source.seriesRef || source.series_ref),
    publisher: keep(book?.publisher, source.publisher),
    isbn: keep(book?.isbn, source.isbn),
    title: keep(book?.title, source.title),
  };
}
