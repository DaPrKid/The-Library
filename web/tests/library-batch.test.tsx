// Library filters and batch editing: a large shelf must be searchable by more
// than title, and several books must be editable in one action.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      authors: vi.fn(),
      books: vi.fn(),
      reviewQueue: vi.fn(),
      duplicates: vi.fn(),
      batchEditBooks: vi.fn(),
      conversionTools: vi.fn(),
      convertTargets: vi.fn(),
      bookRevisions: vi.fn(),
    },
  };
});

import { api } from '../src/lib/api';
import type { Book } from '../src/lib/api';
import Library from '../src/pages/Library';

const makeBook = (over: Partial<Book>): Book => ({
  id: 1,
  author_id: 1,
  author_name: 'Frank Herbert',
  title: 'Dune',
  sort_title: 'dune',
  release_date: '1965-08-01',
  overview: 'Arrakis.',
  cover_url: 'https://covers.test/dune.jpg',
  series: 'Dune Chronicles',
  series_index: '1',
  publisher: 'Chilton',
  isbn: '9780441172719',
  language: 'en',
  tags: ['science fiction'],
  read_status: 'unread',
  rating: null,
  notes: '',
  monitored: true,
  status: 'available',
  hasFile: true,
  file: { id: 10, path: '/books/Dune.epub', size: 1000, format: 'epub', added_at: '2024-01-01T00:00:00.000Z' },
  files: [{ id: 10, path: '/books/Dune.epub', size: 1000, format: 'epub', added_at: '2024-01-01T00:00:00.000Z' }],
  ...over,
});

const dune = makeBook({});
const duneMessiah = makeBook({ id: 2, title: 'Dune Messiah', isbn: '9780441172696', series_index: '2', tags: ['classic'], read_status: 'read', rating: 5 });
const other = makeBook({
  id: 3, title: 'Neuromancer', author_name: 'William Gibson', isbn: '9780441569595', publisher: 'Ace',
  series: 'Sprawl', series_index: '1', tags: ['cyberpunk'], cover_url: '', overview: '', read_status: 'reading', rating: 4,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.authors).mockResolvedValue([]);
  vi.mocked(api.books).mockResolvedValue([dune, duneMessiah, other]);
  vi.mocked(api.reviewQueue).mockResolvedValue({ files: [], count: 0 } as never);
  vi.mocked(api.duplicates).mockResolvedValue([{
    key: 'dune|frank herbert', title: 'Dune', author: 'Frank Herbert', keepId: 1,
    books: [
      { id: 1, status: 'available', foreignId: 'OL1', hasFile: true, path: '/books/Dune.epub', format: 'epub' },
      { id: 2, status: 'available', foreignId: 'OL2', hasFile: true, path: '/books/Dune2.epub', format: 'epub' },
    ],
  }]);
  vi.mocked(api.batchEditBooks).mockResolvedValue({
    ok: true, ids: [1, 2], updated: 2, refreshed: 0, rewritten: 2, embedded: 2,
    converted: 1, skipped: 0, failed: 0, errors: [],
  });
  vi.mocked(api.conversionTools).mockResolvedValue({ calibre: false, outputs: ['epub', 'mobi', 'azw3', 'pdf'] });
});

const openShelf = async () => {
  render(<MemoryRouter><Library /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Books' }));
  await screen.findByRole('link', { name: 'Dune' });
};

describe('Library filters', () => {
  it('searches by ISBN, publisher and tags', async () => {
    await openShelf();
    const search = screen.getByPlaceholderText('Search title, author, ISBN, tags, publisher…');

    fireEvent.change(search, { target: { value: '9780441569595' } });
    expect(screen.getByRole('link', { name: 'Neuromancer' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Dune' })).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'Chilton' } });
    expect(screen.getByRole('link', { name: 'Dune' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Neuromancer' })).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'cyberpunk' } });
    expect(screen.getByRole('link', { name: 'Neuromancer' })).toBeInTheDocument();
  });

  it('filters by duplicates, reading status and minimum rating', async () => {
    await openShelf();
    const quick = screen.getByLabelText('Quick filter');
    fireEvent.change(quick, { target: { value: 'duplicates' } });
    expect(screen.getByRole('link', { name: 'Dune' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Dune Messiah' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Neuromancer' })).not.toBeInTheDocument();

    fireEvent.change(quick, { target: { value: 'all' } });
    fireEvent.change(screen.getByLabelText('Reading status'), { target: { value: 'read' } });
    expect(screen.getByRole('link', { name: 'Dune Messiah' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Dune' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Reading status'), { target: { value: 'all' } });
    fireEvent.change(screen.getByLabelText('Minimum rating'), { target: { value: '4' } });
    expect(screen.getByRole('link', { name: 'Neuromancer' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Dune' })).not.toBeInTheDocument();
  });

  it('shows a clear-filters action when nothing matches', async () => {
    await openShelf();
    fireEvent.change(screen.getByLabelText('Reading status'), { target: { value: 'unread' } });
    fireEvent.change(screen.getByLabelText('Minimum rating'), { target: { value: '5' } });
    expect(screen.getByText('No books match these filters')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByRole('link', { name: 'Dune' })).toBeInTheDocument();
  });
});

describe('Library batch metadata editing', () => {
  it('sends one patch for several selected books', async () => {
    await openShelf();
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    const cards = document.querySelectorAll('.book-card');
    fireEvent.click(cards[0]);
    fireEvent.click(cards[1]);
    fireEvent.click(screen.getByRole('button', { name: 'Edit metadata' }));

    expect(await screen.findByText('Edit metadata for 2 books')).toBeInTheDocument();
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Series'), { target: { value: 'Dune Chronicles' } });
    fireEvent.change(within(dialog).getByPlaceholderText('Leave blank to keep — fantasy, magic'), { target: { value: 'classic' } });
    fireEvent.change(within(dialog).getByLabelText('Reading status'), { target: { value: 'read' } });
    fireEvent.click(within(dialog).getByLabelText('Rewrite metadata in the book files'));
    fireEvent.change(within(dialog).getByRole('combobox', { name: /Convert files to/ }), { target: { value: 'epub' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply to 2 books' }));

    await waitFor(() => expect(api.batchEditBooks).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.batchEditBooks).mock.calls[0][0]).toMatchObject({
      ids: [1, 2],
      fields: { series: 'Dune Chronicles', tags: 'classic', read_status: 'read' },
      tagsMode: 'add',
      rewrite: true,
      convert: 'epub',
    });
    await waitFor(() => expect(screen.queryByText('Edit metadata for 2 books')).not.toBeInTheDocument());
  });
});
