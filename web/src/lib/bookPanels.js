/** Which blocks the book page draws. A wanted book with no file has settings
 * and editions, and no file section at all. */
export function bookDetailPanels(book = {}) {
  const files = Array.isArray(book.files) && book.files.length
    ? book.files
    : (book.file ? [book.file] : []);
  return {
    showFiles: files.length > 0,
    files,
    showSettings: true,
    showEditions: true,
  };
}
