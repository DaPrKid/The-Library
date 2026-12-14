import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  deleteSession, findApiToken, getSettings, insertSession, sessionUser, touchApiToken,
} from './db.js';

export const SESSION_COOKIE = 'shelfarr_session';

const ttlHours = Number(process.env.SESSION_TTL_HOURS ?? 168);
export const sessionTtlMs = (Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours : 168) * 60 * 60 * 1000;

const sameSiteEnv = String(process.env.COOKIE_SAMESITE ?? 'lax').toLowerCase();
const cookieSameSite = sameSiteEnv === 'none' ? 'none' : 'lax';
const cookieSecureEnv = ['1', 'true', 'yes'].includes(String(process.env.COOKIE_SECURE ?? '').toLowerCase());

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function parseCookies(header = '') {
  const cookies = {};

  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;

    const name = part.slice(0, index).trim();
    if (!name) continue;

    try {
      cookies[name] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      cookies[name] = part.slice(index + 1).trim();
    }
  }

  return cookies;
}

export function createSession(userId) {
  const token = randomBytes(32).toString('base64url');
  insertSession(token, userId, new Date(Date.now() + sessionTtlMs).toISOString());
  return token;
}

export function sessionCookie(token, req) {
  const forwardedProto = String(req?.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();

  const secure = cookieSecureEnv || forwardedProto === 'https';
  // Browsers reject SameSite=None on a non-secure cookie, so fall back to Lax.
  const sameSite = cookieSameSite === 'none' && !secure ? 'lax' : cookieSameSite;

  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${sameSite.charAt(0).toUpperCase()}${sameSite.slice(1)}`,
    `Max-Age=${Math.floor(sessionTtlMs / 1000)}`,
  ];

  if (secure) parts.push('Secure');
  // CHIPS: keeps the session usable inside a third-party iframe.
  if (secure && sameSite === 'none') parts.push('Partitioned');

  return parts.join('; ');
}

export function clearedSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function sessionToken(req) {
  return parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? null;
}

export function currentUser(req) {
  const token = sessionToken(req);
  if (!token) return null;
  return sessionUser(token) ?? null;
}

export function endSession(req) {
  const token = sessionToken(req);
  if (token) deleteSession(token);
}

/** Public shape of a user — never leaks the password hash. */
export function publicUser(user) {
  if (!user) return null;
  return { id: user.id, email: user.email, username: user.username, role: user.role };
}

/**
 * Rejects cross-site mutations. Browsers attach Sec-Fetch-Site to every
 * request and page scripts cannot set it, so it is the primary signal; the
 * Origin/Host comparison is the fallback for older clients.
 */
export function isSameOrigin(req) {
  const site = req.headers['sec-fetch-site'];

  if (typeof site === 'string' && site.length > 0) {
    return site === 'same-origin' || site === 'none';
  }

  const origin = req.headers.origin;
  if (!origin) return true;

  let originHost;
  try {
    originHost = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }

  return [req.headers['x-forwarded-host'], req.headers.host].some((header) => {
    if (!header) return false;
    const host = String(header).split(',')[0].trim().toLowerCase();
    return host === originHost || host.split(':')[0] === originHost;
  });
}

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/** Splits a stored scope such as `search:read,requests:write` into permissions. */
export function tokenPermissions(scope) {
  return String(scope || '').split(',').map((part) => part.trim()).filter(Boolean);
}

/**
 * The only writes `requests:write` may make: ask for a book, and monitor one so
 * the automation searches for it. Removing, editing, settings and tokens stay
 * administrator work.
 */
const REQUEST_WRITES = [
  { method: 'POST', path: /^\/books\/?$/ },
  { method: 'POST', path: /^\/books\/monitor\/?$/ },
];

export function isRequestWrite(req) {
  const path = String(req.path || '');
  return REQUEST_WRITES.some((route) => route.method === req.method && route.path.test(path));
}

/**
 * The key a caller presents. *arr clients send X-Api-Key, scripts often send a
 * bearer token, and pasted links use ?apikey=; all three carry the same secret.
 */
export function presentedApiKey(req) {
  const header = req.headers['x-api-key'];
  if (typeof header === 'string' && header.trim()) return header.trim();

  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  if (match) return match[1].trim();

  const query = req.query?.apikey ?? req.query?.apiKey;
  return typeof query === 'string' ? query.trim() : '';
}

/** The fixed key an operator can set in the container environment. */
export function envApiKey() {
  return String(process.env.API_KEY ?? '').trim();
}

/**
 * True when the caller presented the environment key. Both sides are hashed
 * first so the comparison takes the same time whatever the shared prefix.
 */
function sameSecret(candidate, expected) {
  if (!expected || !candidate) return false;
  const given = createHash('sha256').update(String(candidate)).digest();
  const wanted = createHash('sha256').update(expected).digest();
  return timingSafeEqual(given, wanted);
}

export function envApiKeyMatches(candidate) {
  return sameSecret(candidate, envApiKey());
}

/** The key General settings shows, stored in the database so it can be re-read. */
export function storedApiKeyMatches(candidate) {
  return sameSecret(candidate, String(getSettings().apiKey ?? ''));
}

/** Either app-level key: the one in General settings, or API_KEY from the environment. */
export function appApiKeyMatches(candidate) {
  return envApiKeyMatches(candidate) || storedApiKeyMatches(candidate);
}

/**
 * Guards every API route except the health probe, which the Docker
 * HEALTHCHECK calls without a session.
 *
 * A bearer token is an alternative to the cookie, for scripts. It is not a
 * browser credential, so the cross-origin check does not apply to it: a token
 * cannot be sent by a page on another site without the holder putting it there.
 */
export function apiGuard(req, res, next) {
  if (req.path === '/health') return next();

  const token = presentedApiKey(req);
  if (token) {
    // The app key — from General settings, or API_KEY in the environment —
    // always works, so an integration needs no per-app token. It is an
    // administrator credential.
    if (appApiKeyMatches(token)) {
      req.user = { id: null, email: '', username: 'token:API_KEY', role: 'admin' };
      req.apiToken = { id: null, name: 'API_KEY', scope: 'full' };
      return next();
    }

    const row = findApiToken(token);
    if (!row) return res.status(401).json({ error: 'That API token is not valid' });
    const permissions = tokenPermissions(row.scope);
    const full = permissions.includes('full');
    if (!full && !SAFE_METHODS.includes(req.method)) {
      const allowed = permissions.includes('requests:write') && isRequestWrite(req);
      if (!allowed) {
        const error = permissions.includes('requests:write')
          ? `This API token may only search and request books, so ${req.method} ${req.baseUrl}${req.path} is not allowed.`
          : 'This API token is read-only';
        return res.status(403).json({ error });
      }
    }
    const seen = row.last_used_at ? new Date(row.last_used_at).getTime() : 0;
    if (Date.now() - seen > 60_000) touchApiToken(row.id);
    req.user = {
      id: row.created_by || null,
      email: '',
      username: `token:${row.name}`,
      role: full ? 'admin' : 'user',
    };
    req.apiToken = { id: row.id, name: row.name, scope: row.scope, permissions };
    return next();
  }

  if (!SAFE_METHODS.includes(req.method) && !isSameOrigin(req)) {
    return res.status(403).json({ error: 'Cross-origin requests are not allowed' });
  }

  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in to continue' });

  req.user = user;
  next();
}
