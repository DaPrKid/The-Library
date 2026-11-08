/** Sidebar totals come from /api/health and must be read again after a write. */
export function shouldRefreshCounts(method = 'GET', ok = false) {
  const verb = String(method || 'GET').toUpperCase();
  return ok && verb !== 'GET' && verb !== 'HEAD';
}
