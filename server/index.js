import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api } from './api.js';
import { apiGuard, currentUser } from './auth.js';
import { authPages } from './login.js';
import { opds } from './opds.js';
import { readarr } from './readarr.js';
import { checkpointDatabase, closeDatabase, countUsers, deleteExpiredSessions, paths } from './db.js';
import { startQueueWorker } from './queue.js';
import { startAutoSearchWorker } from './autosearch.js';
import { startAuthorRefreshWorker } from './authorrefresh.js';
import { startCoverWorker } from './covers.js';
import { startCoverCacheWorker } from './covercache.js';
import { startSeriesWorker } from './series.js';
import { startReviewWorker } from './review.js';
import { startMetadataWorker, queueOwnedMetadata } from './metafill.js';
import { startBackupWorker } from './backup.js';
import { resumeInterruptedJobs } from './library.js';
import { resumeInterruptedRefresh } from './refreshall.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';

app.disable('x-powered-by');

// The app serves uploaded book files and hosts a sign-in, so it should not be
// embeddable, sniffable or able to load script from anywhere but itself. The
// sign-in pages carry their own <style>, hence inline styles are allowed; no
// page uses an inline script.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

app.use((_req, res, next) => {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// Sign-in, first-run setup and sign-out are plain server-rendered pages; the
// SPA is only reachable once a session exists.
app.use(authPages);

// The OPDS catalogue lives outside /api because e-readers authenticate with a
// token rather than a browser cookie.
app.use('/opds', opds);

// Readarr-compatible reads live at /api/v1 and authenticate themselves with an
// API key, so they are mounted before the session guard below.
app.use('/api/v1', readarr);

// Every API route needs a session except /api/health, which the container
// HEALTHCHECK calls without a cookie.
app.use('/api', apiGuard, api);

function requireSession(req, res, next) {
  if (countUsers() === 0) return res.redirect(303, '/setup');
  if (!currentUser(req)) return res.redirect(303, '/login');
  next();
}

// Serve the built frontend when it exists (production / Docker image).
const webDist = path.resolve(__dirname, '../web/dist');
if (fs.existsSync(webDist)) {
  // Assets stay public so the login page never depends on the bundle, but the
  // HTML shell (and therefore the app) requires a session.
  app.use(express.static(webDist, { index: false }));
  app.get(/^\/(?!api\/).*/, requireSession, (_req, res) => res.sendFile(path.join(webDist, 'index.html')));
} else {
  app.get('/', requireSession, (_req, res) => {
    res.type('html').send(`<!doctype html><html><body style="font-family:system-ui;background:#11161c;color:#e6edf3;padding:48px">
      <h1>Shelfarr API is running</h1>
      <p>The web UI has not been built yet. Run <code>npm run build</code>, or start the dev UI with <code>npm run web</code>.</p>
      <p>API health: <a style="color:#e8a33d" href="/api/health">/api/health</a></p>
    </body></html>`);
  });
}

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});

deleteExpiredSessions();
setInterval(deleteExpiredSessions, 60 * 60 * 1000).unref();

const server = app.listen(PORT, HOST, () => {
  console.log(`Shelfarr listening on http://${HOST}:${PORT}`);
  console.log(`Library:   ${paths.library}`);
  console.log(`Downloads: ${paths.downloads}`);

  if (countUsers() === 0) {
    console.warn(`No accounts yet: open http://<host>:${PORT}/setup to create the first administrator.`);
  }

  startQueueWorker();
  startAutoSearchWorker();
  startAuthorRefreshWorker();
  startCoverWorker();
  startCoverCacheWorker();
  startSeriesWorker();
  startReviewWorker();
  startBackupWorker();
  startMetadataWorker();
  // A restart empties the fill queue. Books already on the shelf that still have
  // no description are put back in line, so a blank page fills itself.
  try { queueOwnedMetadata(); } catch (err) { console.error('[metadata] could not queue the shelf:', err.message); }

  // A metadata rewrite that was running when the container stopped continues
  // from its saved offset instead of starting the shelf again.
  setTimeout(() => {
    try {
      resumeInterruptedJobs();
      resumeInterruptedRefresh();
    } catch (err) {
      console.error('[library] could not resume the interrupted job:', err.message);
    }
  }, Number(process.env.RESUME_JOB_DELAY_MS || 10_000)).unref?.();
});

let stopping = false;

/**
 * Stop the HTTP server, fold the WAL into the database, then exit. A `docker
 * stop` must leave a database that needs no recovery: the next start opens it
 * directly, and a copy taken while it is stopped is complete.
 */
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  server.close(() => {
    checkpointDatabase();
    closeDatabase();
    process.exit(code);
  });
  // An open keep-alive connection must not hold the container hostage.
  setTimeout(() => {
    checkpointDatabase();
    closeDatabase();
    process.exit(code);
  }, 3000).unref();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`\nReceived ${signal}, shutting down.`);
    shutdown(0);
  });
}
