// The three-dot menu is the quick path to every book action. These tests cover
// opening the editor and saving, conversion, undoing a metadata edit, and the
// extra items for a book with a file.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      convertTargets: vi.fn(),
      conversionTools: vi.fn(),
      bookRevisions: vi.fn(),
      book: vi.fn(),
      updateBook: vi.fn(),
      convertBook: vi.fn(),
      restoreRevision: vi.fn(),
      sendToKindle: vi.fn(),
      searchBookMetadata: vi.fn(),
      metadataOptions: vi.fn(),
      books: vi.fn(),
    },
  };
});

import { api } from '../src/lib/api';
import type { Book } from '../src/lib/api';
import { BookMenu } from '../src/components/BookMenu';

const book: Book = {
  id: 1,
  author_id: 1,
  author_name: 'Frank Herbert',
  title: 'Dune',
  sort_title: 'dune',
  release_date: '1965-08-01',
  overview: '',
  cover_url: '',
  series: 'Dune Chronicles',
  series_index: '1',
  tags: [],
  read_status: 'unread',
  rating: null,
  notes: '',
  metadata_locked: true,
  monitored: true,
  status: 'available',
  hasFile: true,
  file: { id: 11, path: '/books/Dune.epub', size: 1000, format: 'epub', added_at: '2024-01-01T00:00:00.000Z' },
  files: [{ id: 11, path: '/books/Dune.epub', size: 1000, format: 'epub', added_at: '2024-01-01T00:00:00.000Z' }],
  media_type: 'ebook',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.convertTargets).mockResolvedValue([{ fileId: 11, format: 'epub', targets: ['txt', 'html'] }] as never);
  vi.mocked(api.conversionTools).mockResolvedValue({ calibre: false, outputs: ['epub', 'mobi', 'azw3', 'pdf'] });
  vi.mocked(api.bookRevisions).mockResolvedValue([{
    id: 5, bookId: 1, createdAt: '2024-01-02T00:00:00.000Z', summary: 'Edited Title',
    kind: 'edit', changed: ['Title'], files: 1, canRestore: true,
  }]);
  vi.mocked(api.book).mockResolvedValue(book);
  vi.mocked(api.updateBook).mockImplementation(async (_id, body) => ({ ...book, ...body } as Book));
  vi.mocked(api.convertBook).mockResolvedValue({
    ok: true, from: 'epub', format: 'txt', fileId: 12, path: '/books/Dune.txt', size: 10, name: 'Dune.txt',
  });
  vi.mocked(api.restoreRevision).mockResolvedValue({
    ok: true, bookId: 1, restoredFrom: 5, undoRevisionId: 6, book,
  });
  vi.mocked(api.sendToKindle).mockResolvedValue({ ok: true, to: 'kindle@test', file: 'Dune.epub' });
  vi.mocked(api.searchBookMetadata).mockResolvedValue({
    results: [], sources: [{ id: 'openlibrary', label: 'Open Library', enabled: true, hint: '' }],
    query: '', skipped: [], errors: [],
  } as never);
  vi.mocked(api.metadataOptions).mockResolvedValue({
    authors: [], series: [], tags: [], publishers: [], languages: [],
  });
  vi.mocked(api.books).mockResolvedValue([book]);
});

const openMenu = (item: Book = book) => {
  const onChanged = vi.fn();
  render(<BookMenu book={item} onChanged={onChanged} />);
  fireEvent.click(screen.getByRole('button', { name: `More actions for ${item.title}` }));
  return { onChanged };
};

describe('BookMenu', () => {
  it('shows the menu actions and opens the editor to save a title edit', async () => {
    const { onChanged } = openMenu();
    expect(await screen.findByRole('menuitem', { name: /Update metadata/ })).toBeInTheDocument();
    expect(await screen.findByText('Undo last metadata change')).toBeInTheDocument();
    expect(await screen.findByRole('menuitem', { name: /Convert to TXT/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Send to Kindle/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Download/ })).toHaveAttribute('href', '/api/books/1/file');
    expect(await screen.findByText(/Calibre is not installed/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('menuitem', { name: /Update metadata/ }));
    const title = await screen.findByLabelText('Title');
    fireEvent.change(title, { target: { value: 'Dune Messiah' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(api.updateBook).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.updateBook).mock.calls[0][1].title).toBe('Dune Messiah');
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('converts a file from the menu', async () => {
    const { onChanged } = openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Convert to TXT/ }));
    await waitFor(() => expect(api.convertBook).toHaveBeenCalledWith(1, 11, 'txt'));
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('undoes the last metadata change from the menu', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { onChanged } = openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Undo last metadata change/ }));
    await waitFor(() => expect(api.restoreRevision).toHaveBeenCalledWith(1, 5));
    expect(onChanged).toHaveBeenCalledTimes(1);
    confirmSpy.mockRestore();
  });

  it('tells the user when a book has no file yet', async () => {
    openMenu({ ...book, id: 2, title: 'Wanted Book', hasFile: false, file: null, files: [] });
    expect(await screen.findByText('No file on the shelf yet.')).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Download/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Send to Kindle/ })).not.toBeInTheDocument();
  });
});
