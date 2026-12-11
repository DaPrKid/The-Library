// The release dialog is where a user decides what to download. It has to put the
// right edition first, fold the same edition from four indexers into one row,
// and keep the rest out of the way.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, releases: vi.fn(), grab: vi.fn() },
  };
});

import { api } from '../src/lib/api';
import type { Release } from '../src/lib/api';
import { ReleaseSearch } from '../src/components/ReleaseSearch';

const release = (over: Partial<Release>): Release => ({
  title: 'A book',
  size: 1_000_000,
  format: 'epub',
  downloadUrl: 'https://example.test/get',
  guid: 'guid',
  indexerId: 1,
  indexerName: 'Indexer',
  ...over,
});

const kingTitle = 'J R R Tolkien - [Lord of the Rings 03] - The Return of the King (retail) (epub)';

const response = {
  book: { id: 1, title: 'The Return of the King', author: 'J. R. R. Tolkien' },
  query: 'the return of the king',
  releases: [
    release({ title: kingTitle, size: 20_000_000, guid: 'a', indexerId: 1, indexerName: 'DrunkenSlug' }),
    release({ title: kingTitle, size: 12_000_000, guid: 'b', indexerId: 2, indexerName: 'NZBgeek' }),
    release({
      title: 'William Dalrymple - Return of a King (epub)',
      size: 3_000_000, guid: 'c', indexerId: 3, indexerName: 'altHUB',
    }),
  ],
  rejected: 0,
  rejections: [],
  errors: [],
};

const renderDialog = () => render(<ReleaseSearch bookId={1} bookTitle="The Return of the King" onClose={() => {}} />);

describe('ReleaseSearch', () => {
  beforeEach(() => {
    vi.mocked(api.releases).mockReset();
    vi.mocked(api.releases).mockResolvedValue(response);
    vi.mocked(api.grab).mockReset();
    vi.mocked(api.grab).mockResolvedValue({} as never);
  });

  it('folds the same edition from two indexers into one row', async () => {
    renderDialog();
    // One row for the edition, plus the Dalrymple book underneath.
    const toggle = await screen.findByRole('button', { name: '2 releases' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('.release-headline')?.textContent).toContain('3 releases');
    expect(document.querySelectorAll('.release-group')).toHaveLength(2);
  });

  it('keeps a book by another author out of the best matches', async () => {
    renderDialog();
    await waitFor(() => expect(screen.getByText('Best matches')).toBeInTheDocument());
    expect(screen.getByText('Other results')).toBeInTheDocument();
    // The unrelated title is present, but below the other results summary.
    const other = screen.getByText('Other results').closest('details');
    expect(other?.textContent).toContain('Return of a King');
  });

  it('grabs the release from the first indexer in the group', async () => {
    const onClose = vi.fn();
    render(<ReleaseSearch bookId={1} bookTitle="The Return of the King" onClose={onClose} />);
    const grab = await screen.findByRole('button', { name: /Grab .* from DrunkenSlug/ });
    fireEvent.click(grab);
    await waitFor(() => expect(api.grab).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.grab).mock.calls[0][0].release.guid).toBe('a');
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('reveals every source of a grouped edition', async () => {
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: '2 releases' }));
    const list = await waitFor(() => {
      const el = document.querySelector('.release-sources-list');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(list.textContent).toContain('NZBgeek');
    expect(list.querySelectorAll('button')).toHaveLength(2);
  });

  it('filters the list by format', async () => {
    vi.mocked(api.releases).mockResolvedValue({
      ...response,
      releases: [...response.releases, release({
        title: 'J R R Tolkien - The Return of the King (pdf)',
        format: 'pdf', guid: 'd', indexerId: 4, indexerName: 'NZBgeek',
      })],
    });
    renderDialog();
    // The format chips sit behind the Filter button, as in a download client.
    fireEvent.click(await screen.findByRole('button', { name: /Filter/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'PDF (1)' }));
    await waitFor(() => expect(screen.queryByText(/Lord of the Rings 03/)).not.toBeInTheDocument());
    expect(screen.getByText('J R R Tolkien - The Return of the King (pdf)')).toBeInTheDocument();
  });

  it('shows the indexer, size, peers, language and quality of a release', async () => {
    vi.mocked(api.releases).mockResolvedValue({
      ...response,
      releases: [release({
        title: kingTitle, size: 20_000_000, guid: 'a', indexerId: 1,
        indexerName: 'altHUB', indexerType: 'prowlarr',
        seeders: 12, leechers: 3, language: 'english', quality: 'EPUB',
      })],
    });
    renderDialog();
    await screen.findByText(/Lord of the Rings 03/);
    const row = document.querySelector('.release-row') as HTMLElement;
    expect(row.textContent).toContain('altHUB (Prowlarr)');
    expect(row.textContent).toContain('12 / 3');
    expect(row.textContent).toContain('English');
    expect(row.textContent).toContain('EPUB');
    expect(row.textContent).toContain('19.1 MB');
  });

  it('sorts by size when the Size column is clicked', async () => {
    vi.mocked(api.releases).mockResolvedValue({
      ...response,
      releases: [
        release({ title: 'The Return of the King small (epub)', size: 1_000_000, guid: 's', indexerId: 1, indexerName: 'altHUB' }),
        release({ title: 'The Return of the King large (epub)', size: 9_000_000, guid: 'l', indexerId: 2, indexerName: 'NZBgeek' }),
      ],
    });
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: /Size/ }));
    const first = document.querySelector('.release-row .release-title')?.textContent || '';
    expect(first).toContain('large');
    fireEvent.click(screen.getByRole('button', { name: /Size/ }));
    const second = document.querySelector('.release-row .release-title')?.textContent || '';
    expect(second).toContain('small');
  });

  it('says what to do when nothing comes back', async () => {
    vi.mocked(api.releases).mockResolvedValue({ ...response, releases: [], rejected: 2 });
    renderDialog();
    expect(await screen.findByText('No releases found')).toBeInTheDocument();
    expect(screen.getByText(/2 releases skipped/)).toBeInTheDocument();
  });
});
