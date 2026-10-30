import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api } from './api.js';
import { startQueueWorker } from './queue.js';
import { startAutoSearchWorker } from './autosearch.js';
import { paths } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';

app.disable('x-powered-by');
app.use('/api', api);

// Serve the built frontend when it exists (production / Docker image).
const webDist = path.resolve(__dirname, '../web/dist');
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist, { index: 'index.html' }));
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(webDist, 'index.html')));
} else {
  app.get('/', (_req, res) => {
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

const server = app.listen(PORT, HOST, () => {
  console.log(`Shelfarr listening on http://${HOST}:${PORT}`);
  console.log(`Library:   ${paths.library}`);
  console.log(`Downloads: ${paths.downloads}`);
  startQueueWorker();
  startAutoSearchWorker();
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`\nReceived ${signal}, shutting down.`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
