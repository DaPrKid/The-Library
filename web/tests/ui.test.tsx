// The shared primitives every page builds on. These are the cheapest tests in the
// project and the ones that catch a broken badge, a toggle that reports the wrong
// value, or a cover that never falls back to initials.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Cover, Empty, Progress, StatusBadge, Toggle } from '../src/components/ui';
import { formatBytes, yearOf } from '../src/lib/api';

describe('StatusBadge', () => {
  it('says Missing for a wanted book, not the raw status', () => {
    render(<StatusBadge status="wanted" />);
    expect(screen.getByText('Missing')).toBeInTheDocument();
  });

  it('says Available for a book with a file', () => {
    render(<StatusBadge status="available" />);
    expect(screen.getByText('Available')).toBeInTheDocument();
  });

  it('passes an unknown status through instead of rendering nothing', () => {
    render(<StatusBadge status="paused" />);
    expect(screen.getByText('paused')).toBeInTheDocument();
  });
});

describe('Toggle', () => {
  it('reports the opposite of what is checked', () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} onChange={onChange} label="Monitor book" />);
    const toggle = screen.getByRole('switch', { name: 'Monitor book' });

    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('reports false when switching a checked toggle off', () => {
    const onChange = vi.fn();
    render(<Toggle checked onChange={onChange} label="Monitor book" />);
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenCalledWith(false);
  });
});

describe('Cover', () => {
  it('shows initials when the book has no cover', () => {
    render(<Cover title="The Return of the King" />);
    expect(screen.getByText('TR')).toBeInTheDocument();
  });

  it('falls back to initials when the image fails to load', () => {
    const { container } = render(<Cover url="https://covers.test/missing.jpg" title="Dune" />);
    // Decorative art: the title beside it is the accessible name, so the image
    // is deliberately `alt=""` and has no img role.
    const image = container.querySelector('img');
    expect(image).not.toBeNull();
    fireEvent.error(image!);
    expect(screen.getByText('D')).toBeInTheDocument();
  });

  it('never leaves an empty placeholder for a title with no letters', () => {
    render(<Cover title="???" />);
    expect(screen.getByText('?')).toBeInTheDocument();
  });
});

describe('Progress', () => {
  it('reports a percentage a screen reader can read', () => {
    render(<Progress value={42.6} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '43');
  });

  it('clamps a runaway value to 100', () => {
    render(<Progress value={140} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '100');
  });
});

describe('Empty', () => {
  it('shows the title and the hint that explains it', () => {
    render(<Empty title="No books yet" hint="Add an author to get started." />);
    expect(screen.getByText('No books yet')).toBeInTheDocument();
    expect(screen.getByText('Add an author to get started.')).toBeInTheDocument();
  });
});

describe('formatting', () => {
  it('formats sizes the way the library does', () => {
    // An unknown size is a dash, not a fake zero.
    expect(formatBytes(0)).toBe('—');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1024 * 1024 * 3)).toBe('3.0 MB');
  });

  it('reads a year out of an ISO date and leaves an empty one alone', () => {
    expect(yearOf('2012-06-19')).toBe('2012');
    expect(yearOf('')).toBe('');
  });
});
