// The metadata editor is where a user changes a book. These tests cover the
// save path, reading fields, undo-friendly close guard, autocomplete, cover
// search/upload and "Save and next" without a real server.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      searchBookMetadata: vi.fn(),
      metadataOptions: vi.fn(),
      books: vi.fn(),
      updateBook: vi.fn(),
      book: vi.fn(),
      coverSearch: vi.fn(),
      uploadCover: vi.fn(),
    },
  };
});

import { api } from '../src/lib/api';
import type { Book } from '../src/lib/api';
import { MetadataEditor } from '../src/components/MetadataEditor';

const baseBook: Book = {
  id: 1,
  author_id: 1,
  author_name: 'Frank Herbert',
  title: 'Dune',
  sort_title: 'dune',
  release_date: '1965-08-01',
  overview: 'Arrakis and the spice.',
  cover_url: 'https://covers.test/dune.jpg',
  cover_source_url: 'https://covers.test/dune.jpg',
  series: 'Dune Chronicles',
  series_index: '1',
  publisher: 'Chilton',
  page_count: 412,
  isbn: '9780441172719',
  language: 'en',
  tags: ['science fiction'],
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

const sequel: Book = {
  ...baseBook,
  id: 2,
  title: 'Dune Messiah',
  sort_title: 'dune messiah',
  series_index: '2',
  isbn: '9780441172696',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.searchBookMetadata).mockResolvedValue({
    results: [],
    sources: [{ id: 'openlibrary', label: 'Open Library', enabled: true, hint: '' }],
    query: '',
    skipped: [],
    errors: [],
  } as never);
  vi.mocked(api.metadataOptions).mockResolvedValue({
    authors: ['Frank Herbert'],
    series: ['Dune Chronicles'],
    tags: ['science fiction', 'classic'],
    publishers: ['Chilton'],
    languages: ['en'],
  });
  vi.mocked(api.books).mockResolvedValue([baseBook, sequel]);
  vi.mocked(api.updateBook).mockImplementation(async (_id, body) =>
    ({ ...baseBook, ...body } as Book));
  vi.mocked(api.book).mockResolvedValue(sequel);
  vi.mocked(api.coverSearch).mockResolvedValue({
    query: 'Dune', results: [{ url: 'https://covers.test/new.jpg', source: 'openlibrary', label: 'Dune' }], errors: [],
  });
  vi.mocked(api.uploadCover).mockResolvedValue({
    ok: true, cover_local: '1-upload.png', coverUrl: '/api/books/1/cover', size: 12, revisionId: 9,
    book: { ...baseBook, cover_url: '/api/books/1/cover', cover_source_url: '/api/books/1/cover' },
  });
});

const renderEditor = (props: Partial<Parameters<typeof MetadataEditor>[0]> = {}) => {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  render(
    <MetadataEditor book={baseBook} onClose={onClose} onSaved={onSaved} {...props} />,
  );
  return { onClose, onSaved };
};

describe('MetadataEditor', () => {
  it('saves a title edit with the lock and closes through onSaved', async () => {
    const { onSaved } = renderEditor();
    const title = await screen.findByLabelText('Title');
    fireEvent.change(title, { target: { value: 'Dune Messiah' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(api.updateBook).toHaveBeenCalledTimes(1));
    const body = vi.mocked(api.updateBook).mock.calls[0][1];
    expect(body.title).toBe('Dune Messiah');
    expect(body.metadata_locked).toBe(true);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('saves with Ctrl+S when there are unsaved changes', async () => {
    renderEditor();
    const title = await screen.findByLabelText('Title');
    fireEvent.change(title, { target: { value: 'Children of Dune' } });
    fireEvent.keyDown(document, { key: 's', ctrlKey: true });

    await waitFor(() => expect(api.updateBook).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.updateBook).mock.calls[0][1].title).toBe('Children of Dune');
  });

  it('saves reading status, rating and notes', async () => {
    renderEditor();
    fireEvent.change(await screen.findByLabelText('Reading status'), { target: { value: 'read' } });
    fireEvent.change(screen.getByLabelText('Rating'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'Loved it.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(api.updateBook).toHaveBeenCalledTimes(1));
    const body = vi.mocked(api.updateBook).mock.calls[0][1];
    expect(body.read_status).toBe('read');
    expect(body.rating).toBe(5);
    expect(body.notes).toBe('Loved it.');
  });

  it('offers Save and next in series order', async () => {
    const onNavigate = vi.fn();
    renderEditor({ onNavigate });
    const button = await screen.findByRole('button', { name: 'Save and next' });
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Dune (revised)' } });
    fireEvent.click(button);

    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith(expect.objectContaining({ id: 2 })));
    expect(api.updateBook).toHaveBeenCalledTimes(1);
  });

  it('asks before closing a dirty form', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const { onClose } = renderEditor();
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Changed' } });

    confirmSpy.mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();

    confirmSpy.mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    confirmSpy.mockRestore();
  });

  it('adds an existing tag suggestion to the tags field', async () => {
    renderEditor();
    fireEvent.click(await screen.findByRole('button', { name: 'classic' }));
    expect(screen.getByPlaceholderText('fantasy, magic, adventure')).toHaveValue('science fiction, classic');
  });

  it('stages a chosen cover from the cover picker', async () => {
    renderEditor();
    fireEvent.click(await screen.findByRole('button', { name: 'Search covers' }));
    fireEvent.click(await screen.findByTitle('Use this cover from Dune'));
    await waitFor(() =>
      expect(screen.getByLabelText('Cover URL')).toHaveValue('https://covers.test/new.jpg'));
    expect(screen.getByRole('button', { name: 'Save changes' })).not.toBeDisabled();
  });

  it('uploads a cover file and notifies the parent', async () => {
    const onChanged = vi.fn();
    renderEditor({ onChanged });
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'cover.png', { type: 'image/png' });
    fireEvent.change(screen.getByLabelText('Upload cover file'), { target: { files: [file] } });

    await waitFor(() => expect(api.uploadCover).toHaveBeenCalledWith(1, file));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });
});
