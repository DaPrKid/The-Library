/** The year on a card is that book's release date. Nothing is borrowed from another row. */
export function cardLine(book) {
  const date = book?.release_date ? String(book.release_date) : '';
  const year = date ? date.slice(0, 4) : '';
  const author = book?.author_name || '';
  return `${author}${year ? ` · ${year}` : ''}`;
}
