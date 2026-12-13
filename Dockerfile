# syntax=docker/dockerfile:1

# ---------- build the web UI ----------
FROM node:26.13.1-alpine AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---------- runtime ----------
FROM node:26.13.1-alpine
ENV NODE_ENV=production \
    PORT=8787 \
    DATA_DIR=/data \
    LIBRARY_PATH=/books \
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
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh \
 && mkdir -p /data /books /downloads

VOLUME ["/data", "/books", "/downloads"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" > /dev/null || exit 1

# Runs as root only long enough to fix ownership, then execs node as PUID:PGID.
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "server/index.js"]
