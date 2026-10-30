import express from 'express';
import { createFirstAdmin, countUsers, findUserByLogin } from './db.js';
import {
  clearedSessionCookie,
  createSession,
  currentUser,
  endSession,
  publicUser,
  sessionCookie,
} from './auth.js';
import { verifyPassword } from './passwords.js';
import { clientKey, createRateLimiter } from './ratelimit.js';

const loginLimiter = createRateLimiter({
  windowMs: Number(process.env.LOGIN_RATE_WINDOW_MINUTES ?? 15) * 60 * 1000,
  max: Number(process.env.LOGIN_RATE_LIMIT ?? 8),
});

export const authPages = express.Router();
authPages.use(express.urlencoded({ extended: false, limit: '32kb' }));

// ---------------------------------------------------------------------------
// Markup — one small, self-contained page; the SPA is not loaded before login.
// ---------------------------------------------------------------------------

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

function layout({ title, heading, subtitle, body }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Shelfarr</title>
<style>
  :root {
    --bg: #0d1116; --panel: #161d25; --panel-2: #1c242e; --border: #26313c;
    --text: #e8eef5; --muted: #8b9aaa; --accent: #e8a33d; --danger: #e05f5f; --ok: #48b884;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 32px 16px;
    background: radial-gradient(1200px 700px at 15% -10%, #1a232d 0%, var(--bg) 55%);
    color: var(--text);
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    font-size: 14px; line-height: 1.5; -webkit-font-smoothing: antialiased;
  }
  .card {
    width: 100%; max-width: 400px; background: var(--panel); border: 1px solid var(--border);
    border-radius: 14px; padding: 28px; box-shadow: 0 18px 45px rgba(0, 0, 0, 0.45);
  }
  .brand { display: flex; align-items: center; gap: 12px; margin-bottom: 22px; }
  .mark {
    width: 38px; height: 38px; border-radius: 10px; display: grid; place-items: center;
    background: linear-gradient(145deg, #f0b862, #d38b26); color: #1a1206;
    font-weight: 800; font-size: 19px;
  }
  .brand-name { font-weight: 650; letter-spacing: -0.01em; }
  .brand-sub { color: var(--muted); font-size: 12px; }
  h1 { margin: 0 0 6px; font-size: 19px; font-weight: 650; letter-spacing: -0.01em; }
  .subtitle { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
  label { display: block; margin-bottom: 14px; font-size: 12px; color: var(--muted); }
  input {
    width: 100%; margin-top: 6px; padding: 10px 12px; border-radius: 8px;
    border: 1px solid var(--border); background: var(--panel-2); color: var(--text);
    font: inherit; font-size: 14px;
  }
  input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  button {
    width: 100%; margin-top: 6px; padding: 11px 14px; border: 0; border-radius: 8px;
    background: linear-gradient(145deg, #f0b862, #d38b26); color: #221704;
    font: inherit; font-weight: 650; cursor: pointer;
  }
  button:hover { filter: brightness(1.05); }
  .alert {
    margin-bottom: 16px; padding: 10px 12px; border-radius: 8px; font-size: 13px;
    border: 1px solid rgba(224, 95, 95, 0.35); background: rgba(224, 95, 95, 0.12); color: #ffbdbd;
  }
  .notice {
    margin-bottom: 16px; padding: 10px 12px; border-radius: 8px; font-size: 13px;
    border: 1px solid rgba(72, 184, 132, 0.3); background: rgba(72, 184, 132, 0.12); color: #b9f0d3;
  }
  .hint { margin-top: 16px; color: var(--muted); font-size: 12px; }
  code { background: var(--panel-2); padding: 1px 5px; border-radius: 4px; font-size: 11px; }
</style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <div class="mark">S</div>
      <div>
        <div class="brand-name">Shelfarr</div>
        <div class="brand-sub">Book manager</div>
      </div>
    </div>
    <h1>${escapeHtml(heading)}</h1>
    <p class="subtitle">${escapeHtml(subtitle)}</p>
    ${body}
  </main>
</body>
</html>`;
}

function setupPage({ error, values = {} }) {
  return layout({
    title: 'Set up',
    heading: 'Create the administrator',
    subtitle: 'This is the first account, so it always gets full access.',
    body: `${error ? `<div class="alert">${escapeHtml(error)}</div>` : ''}
      <form method="post" action="/setup">
        <label>Email
          <input type="email" name="email" value="${escapeHtml(values.email)}" required autofocus autocomplete="email">
        </label>
        <label>Username
          <input type="text" name="username" value="${escapeHtml(values.username)}" required autocomplete="username">
        </label>
        <label>Password
          <input type="password" name="password" required minlength="6" autocomplete="new-password">
        </label>
        <button type="submit">Create administrator</button>
      </form>
      <p class="hint">At least 6 characters. You can sign in afterwards with either the username or the email.</p>`,
  });
}

function loginPage({ error, notice }) {
  return layout({
    title: 'Sign in',
    heading: 'Sign in',
    subtitle: 'Shelfarr is private to this instance.',
    body: `${error ? `<div class="alert">${escapeHtml(error)}</div>` : ''}
      ${notice ? `<div class="notice">${escapeHtml(notice)}</div>` : ''}
      <form method="post" action="/login">
        <label>Username or email
          <input type="text" name="username" required autofocus autocomplete="username">
        </label>
        <label>Password
          <input type="password" name="password" required autocomplete="current-password">
        </label>
        <button type="submit">Sign in</button>
      </form>`,
  });
}

const sendPage = (res, status, html) => {
  res.status(status).type('html').set('cache-control', 'no-store').send(html);
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** The SPA asks who it is talking to; 401 makes it redirect to /login. */
authPages.get('/api/auth/me', (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in to continue' });
  res.json({ user: publicUser(user) });
});

authPages.get('/setup', (req, res) => {
  if (countUsers() > 0) return res.redirect(303, currentUser(req) ? '/' : '/login');
  sendPage(res, 200, setupPage({ error: req.query.err, values: {} }));
});

authPages.post('/setup', (req, res, next) => {
  if (countUsers() > 0) return res.redirect(303, '/login');

  const body = req.body ?? {};

  try {
    const user = createFirstAdmin({ email: body.email, username: body.username, password: body.password });
    const token = createSession(user.id);
    res.setHeader('set-cookie', sessionCookie(token, req));
    res.redirect(303, '/');
  } catch (error) {
    if (!error.status) return next(error);
    sendPage(
      res,
      error.status,
      setupPage({ error: error.message, values: { email: body.email ?? '', username: body.username ?? '' } })
    );
  }
});

authPages.get('/login', (req, res) => {
  if (countUsers() === 0) return res.redirect(303, '/setup');
  if (currentUser(req)) return res.redirect(303, '/');

  sendPage(res, 200, loginPage({ error: req.query.err, notice: req.query.notice }));
});

authPages.post('/login', (req, res) => {
  const body = req.body ?? {};
  const key = clientKey(req);
  const user = findUserByLogin(body.username ?? body.email ?? '');

  if (!user || !verifyPassword(String(body.password ?? ''), user.passwordHash)) {
    const limit = loginLimiter.record(key);

    return res.redirect(
      303,
      `/login?err=${encodeURIComponent(
        limit.allowed
          ? 'Incorrect username or password'
          : `Too many attempts. Try again in ${limit.retryAfterSeconds}s.`
      )}`
    );
  }

  loginLimiter.reset(key);
  const token = createSession(user.id);
  res.setHeader('set-cookie', sessionCookie(token, req));
  res.redirect(303, '/');
});

authPages.post('/logout', (req, res) => {
  endSession(req);
  res.setHeader('set-cookie', clearedSessionCookie());
  res.redirect(303, '/login');
});
