# syntax=docker/dockerfile:1

# ---------- build the web UI ----------
FROM node:24-alpine AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
# The UI bundles the work-dedupe module that lives with the server.
COPY server/lib /app/server/lib
RUN npm run build

# ---------- runtime ----------
FROM node:24-alpine
ENV NODE_ENV=production \
    PORT=8787 \
    DATA_DIR=/data \
    LIBRARY_PATH=/books \
    AUDIOBOOKS_PATH=/audiobooks \
    DOWNLOADS_PATH=/downloads \
    PUID=1000 \
    PGID=1000 \
    UMASK=022

WORKDIR /app

# su-exec drops privileges from the entrypoint, tzdata makes TZ work on Alpine.
RUN apk add --no-cache su-exec tzdata

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server ./server
COPY --from=web /app/web/dist ./web/dist
COPY docker/entrypoint.sh docker/sync-gid.sh docker/healthcheck.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/sync-gid.sh /usr/local/bin/healthcheck.sh \
 && mkdir -p /data /books /audiobooks /downloads

VOLUME ["/data", "/books", "/audiobooks", "/downloads"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD /usr/local/bin/healthcheck.sh

# Runs as root only long enough to fix ownership, then execs node as PUID:PGID.
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "server/index.js"]
