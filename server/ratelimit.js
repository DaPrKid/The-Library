export function createRateLimiter({ windowMs, max }) {
  const buckets = new Map();

  function prune(now) {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }

  return {
    /** Counts an attempt and reports whether the caller is still allowed. */
    record(key) {
      const now = Date.now();
      if (buckets.size > 5000) prune(now);

      const bucket = buckets.get(key) ?? { count: 0, resetAt: now + windowMs };
      if (bucket.resetAt <= now) {
        bucket.count = 0;
        bucket.resetAt = now + windowMs;
      }

      bucket.count += 1;
      buckets.set(key, bucket);

      return {
        allowed: bucket.count <= max,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
        remaining: Math.max(0, max - bucket.count),
      };
    },

    reset(key) {
      buckets.delete(key);
    },
  };
}

// A reverse proxy may name the real client in X-Forwarded-For, but anyone can
// send that header. Trusting it by default let one caller change it on every
// attempt and never meet the limit, so it is read only when TRUST_PROXY says a
// proxy sits in front of this app.
const TRUST_PROXY = ['1', 'true', 'yes'].includes(String(process.env.TRUST_PROXY ?? '').toLowerCase());

export function clientKey(req) {
  if (TRUST_PROXY) {
    const forwarded = String(req.headers['x-forwarded-for'] ?? '')
      .split(',')[0]
      .trim();
    if (forwarded) return forwarded;
  }
  return req.socket?.remoteAddress || 'unknown';
}
