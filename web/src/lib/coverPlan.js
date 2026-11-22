/** Ordered image URLs for a book. The file endpoint comes first, then a remote URL. */
export function coverPlan({ bookId, url } = {}) {
  const sources = [];
  if (bookId) sources.push(`/api/books/${bookId}/cover`);
  const remote = String(url || '').trim();
  if (remote && !sources.includes(remote)) sources.push(remote);
  return sources;
}

/**
 * After an image fails, move to the next source. A changed plan starts over,
 * so a cover that appears later is not stuck on the earlier failure.
 */
export function coverStep(plan, index, { failed = false, previousPlan = plan } = {}) {
  const same = previousPlan.length === plan.length && previousPlan.every((item, i) => item === plan[i]);
  if (!same) return { index: 0, exhausted: plan.length === 0 };
  if (!failed) return { index, exhausted: index >= plan.length };
  const next = index + 1;
  return { index: next, exhausted: next >= plan.length };
}
