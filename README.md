# Shelfarr

**Book manager and automation — a Sonarr/Readarr-style app for ebooks.**

Shelfarr watches authors, tracks which books you own, finds releases for the ones you are
missing and moves finished downloads into a tidy library folder. It ships as a single
Docker container with a built-in downloader and a public-domain indexer, so it works
end-to-end on first run without any external accounts.

```
Library → Search release → Download → Import → Available
```

## What it looks like

| The library | A book |
| --- | --- |
| ![The library, with authors on the shelf](docs/library.png) | ![A book page, with its series and files](docs/book.png) |

The same library on a phone: ![The library on a phone](docs/library-mobile.png)

## Features

- **Author & book library** — search authors, import their full bibliography (every work, not
  just the first page), or add a single book; monitor authors or individual books, browse covers
  and release years, and see books grouped into collapsible series you can monitor in one click.
  The Library lists only what is on disk or what you monitor; the rest of a bibliography stays
  on the author page.
- **Several metadata sources** — Open Library for bibliographies and covers, Wikidata for series
  membership and publication dates, Wikipedia for author biographies. Google Books can add
  descriptions and covers when you supply an API key.
- **Covers from a real printing** — Open Library lists scans on a work in upload order, which for
  many classics starts with a jacketless photograph of the cloth boards. Shelfarr ranks the
  work's printings instead — the book's own language first, then the fullest record, then the
  newest — and shows that scan, so a jacket appears instead of bare boards. It runs on add, on
  refresh, and in the background for books that were already on the shelf. A cover you set by
  hand is never replaced.
- **Indexers** — Project Gutenberg is built in (no API key), plus Newznab and Torznab for
  your own indexers, plus **Prowlarr**: give Shelfarr the Prowlarr URL and API key and its
  indexers are mirrored here and searched through Prowlarr itself, so indexers that need a
  login, a cookie or a VPN connection work without extra configuration. Releases are ranked by
  your preferred formats (EPUB → MOBI → AZW3 → PDF).
- **Download clients** — built-in HTTP downloader (zero setup), qBittorrent, Transmission,
  Deluge, rTorrent, uTorrent, Synology Download Station and Hadouken for torrents, SABnzbd and
  NZBGet for usenet. Each release goes to a client that speaks its protocol, so a Prowlarr
  torrent and an NZB never land in the wrong downloader. An indexer can also name its own
  client, and **remote path mapping** translates the paths a client reports into the folders
  this container sees.
- **Quality profiles** — name the formats you accept, the point where upgrading stops, and
  whether a book may be replaced at all. Assign a profile to an author or to one book; anything
  without one follows the global format order.
- **Release profiles** — words a release must contain, words that rule it out, and words worth a
  bonus, so the German rip of an English book, a scan next to a retail edition, or a `part 1`
  dump is filtered before you ever see it, and the words you care about decide what ranks first.
  Every enabled profile applies to every search, or a profile can be assigned to one author or one
  book when the rules are not universal.
- **Ebooks and audiobooks side by side** — several root folders, one per media type, so a
  library can store EPUBs on `/books` and audio on `/audiobooks`. A book may hold more than one
  format at once, and a multi-track audiobook is filed as one folder.
- **Per-author control** — a monitor policy (everything, only unreleased books, only missing
  files, or nothing), a quality profile, a root folder and a release profile, per author and per
  book. The author's answers live behind a **Settings** button in their header, and the same
  questions are asked when an author or a single book is added, so nothing has to be edited in
  afterwards.
- **Editions** — Shelfarr reads a work's printings, shows the jacket of a real printed copy and
  describes the book from that same printing, so publisher, pages, ISBN and language belong to
  the cover above them. There is nothing to pin: refreshes keep following the chosen printing,
  and searches prefer releases in its language.
- **Manual import** — files sitting in downloads that no book owns are looked up in Open Library
  from their filename (author and title, either way round, dotted scene names included) or by an
  ISBN in the name, matched to the best work, and the match is preselected for you. One click
  creates the book and moves the file in; change the dropdown to import into a book that already
  exists instead. Lookups are capped and run a few at a time, so opening the screen on a full
  downloads folder stays quick, and a file whose lookup failed says so instead of looking like
  "no such book". A folder of audio tracks is one candidate, imported as one audiobook, and a
  book that is already on the shelf is reused rather than created twice. **Import N confident
  matches** files everything whose match is unambiguous in one action and leaves the rest for
  review.
- **Series on the book page** — a series panel lists the volumes on the shelf, the volume numbers
  that are missing, and a **Search missing** button. A book with no series yet says so, and
  Refresh looks it up in Open Library and Wikidata. A background worker fills in series for books
  that were on the shelf before the panel existed, and **Repair series** runs a pass by hand.
- **Metadata from the files themselves** — scanning the library reads the package document inside
  each EPUB, so a shelf exported from another manager arrives with its real title, author, series
  and volume, ISBN, language, publisher, date and description instead of a filename guess.
- **Covers served locally** — each jacket is copied under `/data/covers` and served by the app,
  so the grid is not a dozen requests to Open Library and still renders when it is slow. Books
  without a copy yet fall back to the remote URL.
- **Import lists** — paste a Goodreads or StoryGraph CSV export (or choose the file), preview what
  is new against your shelf, then add the missing rows as wanted books in one go.
- **Indexer limits** — a minimum seeder count, maximum age and maximum size per indexer, plus
  separate audiobook categories. Releases that fail a limit are reported with the reason
  instead of silently disappearing. A switch on each row turns one indexer off without deleting
  it, and a Prowlarr sync does not switch it back on.
- **Library order** — sort the shelf by title A–Z or Z–A, by when it was added, by author, or by
  series so a collection sits together in reading order.
- **Notifications** — webhook and email, plus Gotify, ntfy, Discord, Telegram, Slack and
  Pushover, each with its own event filter and a Test button that reports what it actually did.
- **Queue & import** — progress polling, automatic import into
  `{Author}/{Title} ({Year})`, configurable naming template, failure states in Activity.
- **Wanted** — every monitored book that is missing, with one-click manual search and the reason
  the last automatic search gave up.
- **Automatic search** — a background worker searches missing monitored books, grabs the best
  release in your preferred format and cools down books that have no release yet. A book that
  finds nothing records why — no releases, everything the wrong format, or excluded by a named
  profile — and every run that looked at something writes a History row.
- **Scheduled author refresh** — every author in the library is checked again every day by
  default, so a new book appears in Wanted and on the calendar without pressing Refresh. A
  refresh also fills blank covers, dates and series names on books it already has. Monitored
  authors go first. The interval is a setting, and `0` turns it off for a purely manual library.
- **Upgrades** — set a format cutoff (EPUB by default) and the background search replaces a PDF
  or MOBI with a better edition when one appears, deleting the file it replaced.
- **Library management** — scan the books folder to adopt files Shelfarr did not download,
  rename the whole shelf to your naming template, and re-write the embedded metadata of every
  EPUB already on disk. **Refresh all metadata** re-runs the book refresh for the whole shelf as
  a resumable job with progress and a cancel button, so a metadata rule that improves can be
  re-applied without touching books one at a time.
- **Finished downloads move at once** — a watcher looks in downloads every few seconds. A file
  whose name clearly names one book is filed on its own, following the import mode, as soon as it
  stops growing. Anything less certain stays untouched in the review queue and the Library says
  how many are waiting: each file opens the manual import screen, or is ignored for good.
- **Blocklist** — block a bad release from the queue and it is filtered out of every future
  search, not just logged.
- **E-readers** — a token-protected OPDS catalogue for Kobo, Kindle, BOOX and KOReader, plus
  Send to Kindle through your own SMTP server.
- **Accounts** — an administrator who can change settings, plus read-only viewer accounts that
  can browse, search and download but whose every change is refused by the API.
- **Calendar** — releases inside a rolling ±90 day window.
- **History** — grabs, imports, failures and library changes.
- **Single container** — SQLite database (Node's built-in driver), no external services.
- **Downloads really move** — when a download completes it is unpacked first if it arrived as
  a zip, and lands under the naming template. The default import mode **moves** it, so the
  downloads folder is left clean and is only tidied when a folder is empty, so a shared client
  category can never be wiped. Choose **hardlink** to give the library and a seeding torrent
  one file (the same inode, no extra space; when a link is refused it copies and keeps the
  download in place) or **copy** to leave the download untouched and spend the space twice.
  In hardlink and copy modes the downloader's file is never deleted, so a torrent can keep
  seeding it. The metadata rewrite is skipped on a hard-linked file so the shared bytes stay
  unchanged.
- **Interruptible work** — the metadata rewrite records its progress in the database, can be
  cancelled between files, and resumes after a container restart instead of starting over.
- **Scheduled backups** — a rolling set of database copies in a folder of your choice, pruned
  to the newest N, on an interval you set. Maintenance says plainly that a copy contains every
  stored credential, and warns when the folder is outside `/data`.
- **Hardened by default** — a strict content security policy, `nosniff`, same-origin framing and
  a same-origin referrer policy are sent with every response.
- **Backups you can go back to** — every copy is checked with SQLite's own integrity check as
  it is written, can be re-checked from Maintenance, and can be restored there. The database
  in use is saved as a `pre-restore-*.db` copy first, so a restore chosen in haste can itself
  be undone.
- **Whole archives, not just the first book** — a multi-book zip fills every waiting book whose
  title appears in a filename, and anything it cannot place is kept in `downloads/_unmatched`
  instead of disappearing with the archive.
- **Indexers that go quiet are switched off** — enough failed searches in a row disable an
  indexer and send the failure notification. Testing it successfully, or turning it back on,
  clears the quarantine.
- **Scriptable API** — bearer tokens with read-only or read/write scope, hashed at rest and
  revocable, so automation does not need a browser session.
- **Honest retries** — a download client that fails to answer is retried with a growing delay
  before the release is called dead. A download the container was running when it stopped is
  reported as interrupted instead of waited on forever, and the book is searched again on the
  next pass.
- **Shelf housekeeping** — duplicate books and the volume numbers missing from a series are
  listed in Maintenance, and a series can be searched for its missing books in one click.
- **Correctable matching** — a wrong automatic match can be searched and replaced from the
  book page, which re-applies the record and rewrites the file.
- **Tested** — 180 `node:test` cases cover the EPUB writer and reader, import modes and upgrades,
  moving and unpacking downloads, multi-format and audiobook imports, manual import (including
  duplicate prevention and folder imports), CSV import lists, library scanning, series repair,
  the cover cache, the downloads review queue, quality and release profiles (including scoping),
  the scheduled author refresh, root folders, remote path mapping, indexer limits, editions,
  notifications, the extra download clients against protocol fakes, SMTP, the
  viewer/administrator split, the Readarr-compatible reads and the HTTP API. The shared UI
  components have their own 13 Vitest cases in `web/tests`. CI runs both suites on every push.

## Quick start

```bash
mkdir -p data books downloads   # once, so they are owned by your user
docker compose up -d --build    # builds locally; `docker compose pull` uses the published image
```

Open <http://localhost:8787>. On first launch Shelfarr creates:

| Path          | Purpose                                   |
| ------------- | ----------------------------------------- |
| `./data`      | SQLite database and settings              |
| `./books`     | Library root (`{Author}/{Title} ({Year})`) |
| `./downloads` | Scratch space for in-flight downloads      |

The compose file takes its paths from the environment, so an Unraid array (or any absolute path)
needs no editing — put `DATA_PATH`, `BOOKS_PATH` and `DOWNLOADS_PATH` in a `.env` file beside
`docker-compose.yml`, along with `TZ` and `SHELFARR_PORT` if you want them. A ready-made
[`.env.example`](.env.example) uses this array's layout: `/mnt/user/appdata/shelfarr` for the
database and `/mnt/user/Entertainment/{books,downloads}` for the library and scratch space.

`PUID`/`PGID` default to Unraid's `nobody:users` (`99:100`). On a normal desktop export your own
ids first, or the container will not be able to write into `./books`:

```bash
export PUID=$(id -u) PGID=$(id -g)
docker compose up -d --build
```

Without Compose, the same container by hand:

```bash
docker build -t shelfarr .
docker run -d --name shelfarr --restart unless-stopped -p 8787:8787 \
  -e PUID=$(id -u) -e PGID=$(id -g) \
  -v "$PWD/data:/data" -v "$PWD/books:/books" -v "$PWD/downloads:/downloads" \
  shelfarr
```

## Pulling the published image

Pushing a `v*` tag, or a manual run of the **Docker image** workflow, builds and pushes
`ghcr.io/daprkid/the-library` for `linux/amd64` and `linux/arm64`. Tags are the bare version
(`v1.1.0` → `1.1.0`), `latest` for tagged releases and the default branch, and
`sha-<commit>`; pushes to `main` refresh `latest` and the commit tag only. Publishing uses the
workflow's own `GITHUB_TOKEN`, so no personal token is needed for that side.

The repository is public, but the container package has its own visibility setting. Set it
to **public** in GitHub under **Packages → the-library → Package settings → Change
visibility**, so any Docker host can pull without a login. If the package stays private,
sign in on the machine that runs the container with a classic token that has
`read:packages`:

```bash
echo "<token>" | docker login ghcr.io -u DaPrKid --password-stdin
```

```bash
docker pull ghcr.io/daprkid/the-library:latest
```

The login is stored for the Docker daemon, so Unraid's Docker page and its update checks use
it too once the credential exists.

### Updating to a new build

Every version is its own immutable image, so an update is pull → remove the old container →
start the new one with the same arguments. Nothing of yours lives inside the container: the
database, settings and library are all in the volumes, so `docker rm` is safe.

```bash
docker pull ghcr.io/daprkid/the-library:1.1.0
docker stop shelfarr
docker rm shelfarr
docker run -d --name shelfarr --restart unless-stopped -p 8787:8787 \
  -e PUID=99 -e PGID=100 -e TZ=America/New_York \
  -v /mnt/user/appdata/shelfarr:/data \
  -v /mnt/user/Entertainment/books:/books \
  -v /mnt/user/Entertainment/downloads:/downloads \
  ghcr.io/daprkid/the-library:1.1.0
```

Reuse the flags the container was created with; changing a path here points it at a different
library. On Unraid you can skip the commands instead: edit the container, change the
Repository tag to the new version, and hit **Apply** — that recreates it for you. Drop the
`1.1.0` for `latest` if you would rather always take the newest build.

### Cutting a release

```bash
npm version patch   # or minor / major: updates package.json and creates the v* tag
git push && git push --tags
```

The tag triggers the workflow, which pushes `<version>`, `latest` and `sha-<commit>`.

### First run

The image ships no accounts. On first start every page redirects to `/setup`, where you
create the administrator with an **email, username and password** — the first account is
always the admin. Sign in afterwards with either the username or the email.

Sessions live in the database and last 7 days (`SESSION_TTL_HOURS`), so restarting the
container keeps you signed in; signing out deletes the session server-side. Passwords are
hashed with scrypt and stored as `scrypt$<salt>$<hash>` — never in plain text — and the
cookie is `HttpOnly`, `SameSite=Lax`, and marked `Secure` when the request arrives over
HTTPS. Failed sign-ins are rate limited to 8 per 15 minutes per address; set `TRUST_PROXY=1`
when a reverse proxy sits in front, so the limit counts the client and not the proxy. Changing
a password ends that account's other sessions.

Prefer no browser step? Set `ADMIN_PASSWORD` (plus optionally `ADMIN_EMAIL` and
`ADMIN_USERNAME`) and the administrator is seeded into the empty database at boot; `/setup`
then redirects to `/login`.

### Unraid

There is a Docker template at [`unraid/shelfarr.xml`](unraid/shelfarr.xml). Unraid reads user
templates from the flash drive, named `my-<ContainerName>.xml`. Open a terminal on the server
(**Tools → Terminal** or SSH) and run:

```bash
mkdir -p /boot/config/plugins/dockerMan/templates-user
curl -fsSL https://raw.githubusercontent.com/DaPrKid/The-Library/main/unraid/shelfarr.xml \
  -o /boot/config/plugins/dockerMan/templates-user/my-Shelfarr.xml
```

Then, in the Unraid web UI:

1. Open the **Docker** tab and click **Add Container**.
2. Open the **Template** dropdown and choose **Shelfarr** under **User templates**.
3. Check the three paths and the timezone below, then click **Apply**.

Unraid saves the settings as the container's template and starts it. The template uses the
`ghcr.io/daprkid/the-library:latest` tag, so the Docker tab shows **Update available** when a
new image is published. Click **Update** (or **Force Update** to pull again) and Unraid pulls
the image and recreates the container with the same settings. The database and library live
in the volumes, so the update keeps them. For automatic updates on a schedule, install an
update plugin from **Apps**, such as **CA Application Auto Update** or **Auto Update NG**, and
enable Shelfarr there. The container complains with "Configuration not found" only if it was
started outside Unraid; deleting it and adding it again from this template fixes that.

Only three paths need review before you hit Apply:

| Template field | Default                   | Notes                                                        |
| -------------- | ------------------------- | ------------------------------------------------------------ |
| Appdata        | `/mnt/user/appdata/shelfarr` | Database and settings — keep it on the cache/appdata share. |
| Books          | `/mnt/user/Entertainment/books`     | Library root; imported books go below this folder.           |
| Downloads      | `/mnt/user/Entertainment/downloads` | Scratch space; point it at an existing downloads share if you have one. |

**PUID=99** and **PGID=100** (Unraid's `nobody:users`) are the template defaults, so imported
files stay writable from other containers and shares, and the timezone defaults to
`America/New_York`. The template gives Shelfarr its own network and maps port `8787`; open
`http://<tower-ip>:8787`. To route it through a VPN container instead, change **Network Type**
to `Container` and pick your VPN container, remove the port mapping, and publish `8787:8787`
on that VPN container.

The container starts as root only to fix ownership of `/data` (recursively) and the top level
of `/books` and `/downloads`, then runs the app as `PUID:PGID`. It does not recursively chown
your existing library, so files created by another owner stay untouched.

**Without the template**, one container straight from the published image (with its own network;
the Gluetun variant drops `-p` and adds `--network container:Gluetun`):

```bash
docker run -d --name shelfarr --restart unless-stopped -p 8787:8787 \
  -e PUID=99 -e PGID=100 -e TZ=America/New_York \
  -v /mnt/user/appdata/shelfarr:/data \
  -v /mnt/user/Entertainment/books:/books \
  -v /mnt/user/Entertainment/downloads:/downloads \
  ghcr.io/daprkid/the-library:latest
```

### Behind a VPN container (Gluetun and similar)

Shelfarr can share another container's network stack, which is how it sends downloads out
through a VPN. The container then has no network of its own: publishing a port on it fails with
`conflicting options: port publishing and the container type network mode`, and it cannot be
reached by container name.

```bash
docker run -d --name shelfarr --restart unless-stopped \
  --network container:Gluetun \
  -e PUID=99 -e PGID=100 -e TZ=America/New_York \
  -v /mnt/user/appdata/shelfarr:/data \
  -v /mnt/user/Entertainment/books:/books \
  -v /mnt/user/Entertainment/downloads:/downloads \
  ghcr.io/daprkid/the-library:latest
```

To use this mode on Unraid, set **Network Type** to `Container` and **Container Network** to
`Gluetun` (or your VPN container's name), remove Shelfarr's port mapping, and publish
`8787:8787` on the VPN container instead. To give Shelfarr its own network again, switch back to
`bridge` and restore the 8787 port mapping. With Compose the equivalent is
`network_mode: "service:gluetun"` on the Shelfarr service (commented in `docker-compose.yml`).
Then keep in mind:

- **Reaching the UI** — `http://<server-ip>:8787` works once Gluetun publishes 8787. Docker
  refuses to start Shelfarr while Gluetun is stopped, and recreating Gluetun recreates the
  shared namespace, so restart Shelfarr afterwards.
- **Download client address** — if qBittorrent or SABnzbd also runs inside Gluetun's namespace,
  point the client at `127.0.0.1:8080`; otherwise use an address reachable from inside the
  tunnel, never `localhost`.
- **Download paths** — the finished path the client reports must be the *same absolute path*
  inside Shelfarr. Map the download folder into both containers identically (for example
  `/downloads` in each), or the import fails with a path that does not exist.
- **LAN access** — Gluetun's firewall blocks outbound LAN traffic by default. If Shelfarr has to
  reach something on your own network (a LAN indexer, for instance), add that subnet to
  Gluetun's `FIREWALL_OUTBOUND_SUBNETS`.
- **Health** — the container healthcheck asks `127.0.0.1:8787` from inside the shared namespace,
  so it keeps working without a published port; only the browser needs Gluetun's mapping.
- **Cookies over plain HTTP** — leave `COOKIE_SECURE` unset when you reach the UI over `http://`;
  set it only when a TLS proxy is in front.

### Without Docker

Requires Node.js 24+ (Shelfarr uses the built-in `node:sqlite` driver and has no native
dependencies to compile).

```bash
npm install
npm run build          # builds the React UI into web/dist
npm start              # http://localhost:8787
```

For UI development run the API and Vite separately:

```bash
npm run dev            # API on :8787 with --watch
npm run web            # UI on :5173, proxies /api to :8787
```

## Configuration

| Variable            | Default        | Description                                  |
| ------------------- | -------------- | -------------------------------------------- |
| `PORT`              | `8787`         | HTTP port                                     |
| `HOST`              | `0.0.0.0`      | Address the server binds to                   |
| `ADMIN_EMAIL` / `ADMIN_USERNAME` / `ADMIN_PASSWORD` | empty | Optional first-admin bootstrap; without it `/setup` creates the account |
| `API_KEY`           | –              | Fixed read/write key for integrations, accepted by `/api` and `/api/v1` |
| `SESSION_TTL_HOURS` | `168`          | How long a sign-in lasts                      |
| `COOKIE_SECURE`     | `false`        | Force the Secure cookie flag (automatic behind HTTPS) |
| `COOKIE_SAMESITE`   | `lax`          | Cookie SameSite policy                        |
| `LOGIN_RATE_LIMIT` / `LOGIN_RATE_WINDOW_MINUTES` | `8` / `15` | Failed sign-ins allowed per address |
| `PUID` / `PGID`     | `99` / `100`   | Owner of `/data`, `/books` and `/downloads` (Unraid `nobody:users`) |
| `UMASK`             | `022`          | Permission mask for newly created files       |
| `TZ`                | `UTC`          | Container timezone                            |
| `DATA_DIR`          | `./data`       | Database location                             |
| `LIBRARY_PATH`      | `$DATA_DIR/library` | Default library root                     |
| `DOWNLOADS_PATH`    | `$DATA_DIR/downloads` | Default download scratch folder        |
| `INDEXER_TIMEOUT`   | `30000`        | Indexer request timeout in ms                 |
| `CLIENT_TIMEOUT`    | `15000`        | Download client API timeout in ms             |
| `QUEUE_TICK_MS`     | `3000`         | How often the queue worker polls clients      |
| `QUEUE_MAX_ATTEMPTS` | `3`           | Tries before a failing download is given up on |
| `QUEUE_MAX_ARCHIVE_BOOKS` | `50`      | Books imported from one archive before the rest are ignored |
| `QUEUE_MAX_ARCHIVE_MB` | `1024`     | Largest zip a download may hold; bigger archives fail instead of filling memory |
| `QUEUE_MAX_ENTRY_MB` | `512`      | Largest single file unpacked from an archive |
| `TRUST_PROXY`       | `false`        | Set to `1` behind a reverse proxy, so the sign-in limit counts the real client from `X-Forwarded-For` |
| `INDEXER_FAIL_THRESHOLD` | `5`        | Failed searches in a row before an indexer is switched off |
| `QUEUE_RETRY_MS`    | `60000`        | Base delay for retries; doubles each attempt up to 30 minutes |
| `REVIEW_CHECK_MS`   | `5000`         | How often the downloads watcher looks for finished files |
| `REVIEW_MIN_AGE_MS` | `5000`         | How long a file must be left alone before it counts as finished |
| `RESUME_JOB_DELAY_MS` | `10000`      | Wait before resuming an interrupted library job at boot |
| `BACKUP_CHECK_MS`   | `900000`       | How often the backup worker checks whether one is due |
| `BACKUP_START_DELAY_MS` | `120000`   | Wait before the first automatic backup at boot |
| `AUTO_SEARCH_BATCH` | `5`            | Books searched per automatic-search run       |
| `OPEN_LIBRARY_URL`  | `https://openlibrary.org` | Metadata endpoint                |
| `METADATA_TIMEOUT`  | `12000`        | Metadata request timeout in ms                |
| `SOURCE_TIMEOUT`    | `15000`        | Wikidata/Wikipedia request timeout in ms       |
| `WIKIDATA_SPARQL_URL` | `https://query.wikidata.org/sparql` | SPARQL endpoint        |
| `AUTO_SEARCH_START_DELAY_MS` | `60000` | Wait before the first automatic search at boot |
| `AUTHOR_REFRESH_BATCH` | `3` | Authors checked per scheduled refresh |
| `AUTHOR_REFRESH_CHECK_MS` | `600000` | How often the refresh worker looks for due authors |
| `AUTHOR_REFRESH_START_DELAY_MS` | `120000` | Wait before the first scheduled refresh at boot |
| `GOOGLE_BOOKS_KEY`  | empty          | Optional Google Books API key; adds a description/cover source |
| `SERIES_BUDGET_MS`  | `45000`        | Time per refresh spent filling series gaps from Open Library |
| `ADD_WAIT_MS`       | `6000`         | How long adding a book or author waits for metadata before answering; the rest continues in the background |
| `EMBED_METADATA`    | `1`            | Write library metadata into imported EPUB files |

Library root, download folder, naming template, import mode, preferred formats, the automatic
search interval and the author refresh interval are also editable in **Settings → General** at
runtime.

### Secrets at rest

The SMTP password, the Prowlarr API key, download-client passwords and the key shown in
Settings → General are stored in the SQLite database in `/data`, unencrypted — and a database
backup contains them too. Protect the folder rather than the rows:

- keep `/data` on storage only you and the container can read (on Unraid, the appdata share);
- set `UMASK=077` if newly created files should be owner-only;
- treat a database copy like a password file when you move it off the server;
- give an integration its own `API_KEY` instead of sharing an administrator password.

A leaked backup is the realistic exposure here, not a leaked page: nothing outside the container
needs to read those values.

### Prowlarr

Prowlarr can own the indexer definitions: put its URL and API key in
**Settings → Indexers → Prowlarr** and press **Save & sync indexers**. Each indexer in Prowlarr
becomes a row here, keeping its own priority, health and quarantine, and every search is sent
to Prowlarr's `/api/v1/search` rather than to the indexer directly. The download link Prowlarr
returns carries the API key in its query string, so qBittorrent, NZBGet and the built-in
downloader can fetch it without extra configuration. Re-syncing updates names and categories
instead of duplicating rows, and an indexer deleted or disabled in Prowlarr is disabled here
too. `PROWLARR_TIMEOUT` (milliseconds, default `30000`) bounds how long a Prowlarr call may
take.

## How it works

- **Metadata** comes from [Open Library](https://openlibrary.org) (bibliographies, works,
  covers), [Wikidata](https://www.wikidata.org) (series membership, volume numbers, publication
  dates — a single query per author) and [Wikipedia](https://en.wikipedia.org) (author
  biographies when Open Library has none). Adding an author imports their whole bibliography;
  each work becomes a monitored book. Set `GOOGLE_BOOKS_KEY` to add Google Books descriptions
  and covers.
- **Releases** come from enabled indexers. The built-in Project Gutenberg indexer uses the
  public [Gutendex](https://gutendex.com) API and serves real, legally distributable EPUBs.
  Newznab/Torznab indexers are queried over their standard `t=search` API.
- **Grabbing** sends the release URL to a download client. The built-in client streams it
  to the downloads folder; qBittorrent and SABnzbd are polled for progress.
- **Importing** runs in a background worker every few seconds. On completion the file is
  moved to the library as `{Author}/{Title} ({Year})`.{format}`, recorded in the database
  and the book becomes **Available**. Downloads that never produce a file are marked failed.
  Imported EPUBs are then rewritten in place so their own title, author, series and volume,
  publication date, description and cover match the library — set `EMBED_METADATA=0` to leave
  files exactly as downloaded. Other formats are stored untouched.

### API

All endpoints live under `/api` and return JSON. Everything requires a session cookie
except `/health` (used by the container healthcheck) and `/auth/me` (which reports the
signed-in user, or 401). `/health` also reports whether `/data`, `/books` and `/downloads`
are writable and are actually mounts, so a missing `-v` shows up as a warning instead of a
library that vanishes on the next recreate.

List endpoints that can grow (`/books`, `/authors`, the books on an author) accept `?limit=`
and `?offset=` and send the full count as `X-Total-Count`; without them they return everything,
which is what the UI does for a normal-sized shelf. `POST /setup`, `/login` and `/logout` are form endpoints on the
server-rendered pages, not part of this JSON API.

```
GET    /health
GET    /authors                 GET /authors/:id          POST /authors
PUT    /authors/:id             DELETE /authors/:id?deleteFiles=true
POST   /authors/:id/refresh
GET    /authors/lookup?q=
GET    /books?filter=wanted|available|downloading
POST   /books                   GET /books/lookup?q=
GET    /books/:id               PUT /books/:id            DELETE /books/:id
POST   /books/:id/refresh       POST /books/monitor
GET    /books/:id/file          DELETE /books/:id/file?fileId=
GET    /books/:id/releases?q=
POST   /releases/grab
GET    /queue                   DELETE /queue/:id?blocklist=true
POST   /queue/:id/import
GET    /history                 GET /calendar
GET    /blocklist               DELETE /blocklist/:id
POST   /books/:id/organize      POST /books/:id/send-to-kindle
POST   /library/scan            POST /library/organize
POST   /library/backfill        GET  /library/backfill        POST /library/backfill/cancel
GET    /library/duplicates      GET  /library/series          POST /library/series/search
GET    /books/:id/matches       POST /books/:id/match
GET    /system/backups          POST /system/backups/run      POST /system/notify-test
POST   /system/backups/verify   POST /system/backups/restore
GET    /system/tokens           POST /system/tokens           DELETE /system/tokens/:id
GET|POST /indexers              PUT|DELETE /indexers/:id   POST /indexers/test
GET|POST /clients               PUT|DELETE /clients/:id    POST /clients/test
GET      /client-types          GET|POST /prowlarr        POST /prowlarr/sync
GET|PUT /settings               POST /system/prune
GET    /automation              POST /automation/search   POST /automation/refresh-authors
GET    /system/status           GET  /system/backup        POST /system/opds-token
GET|POST /system/api-key
GET    /users                   POST /users                PUT /users/:id/password
DELETE /users/:id               GET  /system/path-check
GET|POST /quality-profiles      PUT|DELETE /quality-profiles/:id
GET|POST /release-profiles      PUT|DELETE /release-profiles/:id
GET|POST /root-folders          PUT|DELETE /root-folders/:id
GET|POST /path-mappings         PUT|DELETE /path-mappings/:id
GET      /notification-types
GET|POST /notification-targets  PUT|DELETE /notification-targets/:id
POST     /notification-targets/test
GET      /manual-import         POST /manual-import        POST /manual-import/bulk
GET      /manual-import/lookup?q=
GET      /review-queue          POST /review-queue/scan    DELETE /review-queue/:id
GET      /library/refresh-all   POST /library/refresh-all  POST /library/refresh-all/cancel
POST     /library/series/repair
GET      /books/:id/cover
POST   /import-lists/preview  POST /import-lists/apply
GET      /books/:id/editions    POST /books/:id/edition
```

The OPDS catalogue is not under `/api`: it lives at `/opds` and accepts either a browser
session or the token generated in **Settings → Maintenance**.

### API keys

Every API key lives in one place: **Settings → General → API keys**. Send a key as a bearer
credential:

```bash
curl -H "Authorization: Bearer shr_…" http://localhost:8787/api/system/status
```

There is one **main key** for the whole app, with **Copy key** and **Make a new key** buttons. It
can read and write everything, so use it for Prowlarr and the Readarr-compatible API. Making a new
main key stops the old one immediately and leaves the named keys working.

Below it are **named keys**, one per app, each with its own scope. Every key is stored in the
database, so **Show** and **Copy** work at any time; **Revoke** stops a key at once.

A token has one of five scopes:

| Scope | What it may do |
| --- | --- |
| `read` | `GET` only. |
| `search:read` | The same reads, for an app that only looks. |
| `requests:write` | `GET`, plus `POST /api/books` and `POST /api/books/monitor`. |
| `search:read,requests:write` | Search, ask for a book, and monitor one. Nothing else. |
| `full` | Read and write as an administrator, so treat it like the admin password. |

`requests:write` is the scope for another app that automates download requests. It may add a
book — which the automation then searches for and grabs — or monitor an existing one, and it
cannot remove a book, change a setting, or touch tokens. Change a token's scope in place with
`PUT /api/system/tokens/:id` and `{"scope": "search:read,requests:write"}`, so a script keeps
the token it already has.

Revoking a key invalidates it immediately.

For integrations that should not depend on someone clicking through Settings first, set
`API_KEY` in the container environment. It is accepted as a bearer token, as `X-Api-Key` or as
`?apikey=`, on `/api`, `/api/v1` and `/opds`, and it always acts as read/write — so it belongs in
a secret, not in a shared compose file. Changing it means recreating the container.

### Readarr-compatible API (`/api/v1`)

Tools that only know Readarr's API — Prowlarr's Readarr app type, dashboards, import scripts —
can read the library from `/api/v1`. It answers `system/status`, `rootfolder`, `qualityprofile`,
`metadataprofile`, `author`, `book` and `book/lookup?term=` using Readarr's resource shapes
(`foreignBookId`, `statistics`, `bookFiles`, …). `system/status` reports itself as `Readarr`
with Shelfarr's version, which is what makes an \*arr client accept it.

Adding Shelfarr to Prowlarr as a Readarr app works too: the shim answers `indexer/schema` with
the Newznab and Torznab definitions Prowlarr asks for, accepts its `indexer/test` probe, and
records the indexers a sync pushes. Those records are bookkeeping only — Shelfarr searches
Prowlarr directly (Settings → Prowlarr), so they never change which indexers a search uses.
Every other write is refused with a 501.

Authenticate with the container's `API_KEY`, the key from Settings → General, or an API token,
as `X-Api-Key`, `?apikey=` or a bearer token. Reads accept a read-only token; the indexer sync
needs a full-scope one:

```bash
curl -H "X-Api-Key: shr_…" http://localhost:8787/api/v1/system/status
curl -H "X-Api-Key: shr_…" "http://localhost:8787/api/v1/book/lookup?term=the+long+earth"
```

Writes are not supported and answer `501`; resources the shim does not model answer `404`. A
signed-in browser session is also accepted, so the paths can be opened from the UI's origin.

## Notes and limitations

- **Viewers are read-only, but there are no per-library permissions.** A viewer can browse the
  library, search releases and download files; adding, editing, grabbing, importing and changing
  settings are refused with a 403, and the Settings tab is hidden from them. Every viewer still
  sees the whole library, so do not expose the sign-in page to the internet without a TLS reverse
  proxy in front of it.
- **The OPDS token is a bearer credential.** Anyone holding it can download every book, so
  treat it like a password and rotate it in **Settings → Maintenance** if it leaks.
- **No DRM handling.** Release files are imported as-is.
- **Public-domain only out of the box.** The built-in indexer serves Project Gutenberg;
  anything else requires indexers and download clients you configure yourself. Only use
  sources you are entitled to.
- The importer accepts a downloaded file, a folder of `epub/mobi/azw3/pdf/cbz` files, or a
  `.zip` of them. Every book in an archive is imported: the release's own book first, then any
  waiting book whose title appears in a filename. Files that match nothing are moved to
  `downloads/_unmatched/<release>/` rather than deleted. `.rar` and `.7z` are not unpacked, so
  let the client extract those.
- **Automatic search is on by default.** A background worker searches up to 5 missing
  monitored books per run, then waits for *Settings → Automation → interval* (60 minutes by
  default). Books with no release cool down for 24 hours. Adding a book with "search right
  away" grabs it immediately. Turn the setting off to keep grabbing fully manual.

## Licence

MIT — see [LICENSE](LICENSE).

## Project layout

```
server/
  index.js      Express app + static UI hosting
  api.js        REST endpoints
  db.js         Schema, settings, seed data (node:sqlite)
  metadata.js   Open Library lookups
  indexers.js   Gutenberg / Newznab / Torznab search + XML parsing + limits + ranking
  releaseprofiles.js  Required, excluded and preferred words applied to every search
  quality.js    Quality profiles: formats, cutoff, upgrade rules
  roots.js      Root folders per media type, monitor policies
  remotepaths.js Client path → local path translation
  clients.js    Built-in downloader, qBittorrent, Transmission, Deluge, rTorrent, uTorrent,
                Download Station, Hadouken, SABnzbd, NZBGet
  editions.js   Open Library printings, pinned editions, language preference
  manual.js     Files in downloads that no book owns
  importlists.js Goodreads/StoryGraph CSV parsing, preview and import
  notifications.js Gotify, ntfy, Discord, Telegram, Slack, Pushover and JSON webhooks
  grab.js       Shared grab path (queue row + client hand-off)
  autosearch.js Background search: missing books, upgrades and why a book was skipped
  authorrefresh.js Scheduled bibliography refresh and its worker
  queue.js      Download polling, import/naming, history
  paths.js      Naming template, path safety, tidying empty folders
  blocklist.js  Releases that must never be grabbed again
  library.js    Scan, rename, metadata backfill, duplicates, series gaps
  backup.js     Scheduled database copies and retention
  opds.js       OPDS 1.2 catalogue for e-readers
  readarr.js    Readarr-compatible /api/v1 reads, authenticated with an API token
  notify.js     Webhooks, email notifications, Send to Kindle
  smtp.js       Small SMTP client (no mail dependency)
  auth.js       Sessions, cookie handling, API guard
  login.js      /setup, /login and /logout pages
  passwords.js  scrypt hashing and verification
  ratelimit.js  Failed sign-in throttle
web/            React + TypeScript UI (Vite)
Dockerfile      Multi-stage build → node:24-alpine runtime
docker/         entrypoint.sh (PUID/PGID/UMASK handling)
docker-compose.yml
unraid/         shelfarr.xml Unraid Docker template
test/           node:test suite (run with `npm test`)
.github/        docker.yml: tests on every push, image to GHCR on tags
```
