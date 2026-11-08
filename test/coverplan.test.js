import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverPlan, coverStep } from '../web/src/lib/coverPlan.js';
import { shouldRefreshCounts } from '../web/src/lib/refreshCounts.js';

test('a failed file cover falls through to the remote image, then stops', () => {
  const plan = coverPlan({ bookId: 4, url: 'https://covers.example/book.jpg' });
  assert.deepEqual(plan, ['/api/books/4/cover', 'https://covers.example/book.jpg']);
  const first = coverStep(plan, 0, { failed: true });
  assert.deepEqual(first, { index: 1, exhausted: false });
  const second = coverStep(plan, first.index, { failed: true });
  assert.equal(second.exhausted, true);
});

test('a new cover URL starts the search over instead of staying on the failure', () => {
  const before = coverPlan({ bookId: 4, url: '' });
  const failed = coverStep(before, 0, { failed: true });
  assert.equal(failed.exhausted, true);
  const after = coverPlan({ bookId: 4, url: 'https://covers.example/later.jpg' });
  const again = coverStep(after, failed.index, { previousPlan: before });
  assert.deepEqual(again, { index: 0, exhausted: false });
});

test('writes refresh the sidebar counts and reads do not', () => {
  assert.equal(shouldRefreshCounts('POST', true), true);
  assert.equal(shouldRefreshCounts('DELETE', true), true);
  assert.equal(shouldRefreshCounts('GET', true), false);
  assert.equal(shouldRefreshCounts('POST', false), false);
});
