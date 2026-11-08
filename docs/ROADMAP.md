# Shelfarr roadmap

This is the working plan for making Shelfarr a reliable book manager in the
shape people expect from [Readarr](https://github.com/Readarr/Readarr), without
claiming that the two are the same product. It is updated as batches land.
Dates below are when the public sources were read (8 November 2026).

Shelfarr does not vendor Readarr source. Readarr is GPL-3.0
(`https://github.com/Readarr/Readarr`, archived). Copying its code into this
repository would require adopting that license. Behaviour described here is
taken from Readarr's README and the Servarr wiki
(`https://wiki.servarr.com/readarr/settings`), not from its source tree.

## Verified baseline

Shelfarr (this repository, `package.json` 1.12.2) is one Node 24 process: an
Express API, a React UI, and a SQLite database (`node:sqlite`, WAL). Docker
Compose mounts three volumes: `/data` (database and settings), `/books`, and
`/downloads`. The image starts as root, fixes ownership, then drops to
`PUID:PGID`. `/api/health` is unauthenticated so the container healthcheck can
call it.

Core library flows that already exist and have tests: add authors and books,
monitor them, search Newznab/Torznab plus a built-in Project Gutenberg indexer,
grab through the built-in HTTP downloader or an external client, import into
`{Author}/{Title} ({Year})`, scan a folder to adopt files, quality and release
profiles, queue, history, a manual blocklist, backups with an integrity check,
and a read-only `/api/v1` surface that identifies itself as Readarr so Prowlarr
can attach.

Readarr's own README, on the archived repository, says the project is retired.
The stated reasons are that its metadata became unusable and the move to Open
Library stalled. The same README still lists the feature set the project
shipped: quality upgrades, scanning an existing library, failed-download
handling, manual search, profiles, renaming, the usual Usenet and torrent
clients, and Calibre Content Server. It also says one instance handles either
ebooks or audiobooks, not both.

Shelfarr already differs in two places that are visible in this code, not as a
quality claim: ebooks and audiobooks share one database with separate root
folders, and metadata is read from Open Library, Wikidata and Wikipedia (Google
Books only when an API key is set).

## Gaps checked against Readarr, not assumed

| Area | Readarr (public docs) | Shelfarr today |
| --- | --- | --- |
| Failed downloads | Wiki: for SABnzbd and NZBGet only, record the failure, optionally remove it from the client, optionally search again, and blocklist the NZB. Torrents are out of scope. | Before this batch, a failure was logged and the book returned to wanted if it had no file. The same release could be grabbed again, and the book waited out the search cooldown (24 hours by default). An upgrade that failed could leave the book stuck on "downloading". |
| Startup identity | linuxserver-style images remap `PUID`/`PGID`. | The entrypoint rewrote an existing passwd line with a sed expression that deleted the username. The image default `PUID=1000` is Alpine's `node` user, so that default could refuse to start. |
| Shutdown | Process stop should leave a consistent database. | SIGTERM closed the HTTP server and exited without checkpointing the SQLite WAL. |
| Volume check | Operators notice a missing mount when the library vanishes on recreate. | The app created `/data` inside the container and kept going. Health did not say whether the directory was writable or a mount. |
| RSS sync | Indexers can enable RSS. A sync interval (10–120 minutes, or off) watches for wanted books. | No RSS flag and no RSS worker. Wanted books are found by periodic title search (`autoSearchInterval`, default 60 minutes). |
| Calibre | Content Server integration: library, conversion, metadata, covers. Naming is then Calibre's. | EPUB files can store `calibre:series` tags. There is no Content Server client. |
| Delay profiles | Grabs of new RSS results can wait. Manual search ignores the delay. | Not implemented. |
| Metadata profiles | Skip books below a page count, popularity, or language. | One permissive profile is reported on `/api/v1/metadataprofile` so clients have something to select. Real filtering is monitor policy, language on a pinned edition, and release profiles. |
| Tags | Authors and books carry tags in the API. | The Readarr shim returns an empty tag list. There is no tag store. |
| Download client removal | Optional, on by default in Readarr, and only for the clients it handles. | Not done. Deleting a user's download is left for an explicit decision. |
| Import lists | Goodreads and other live lists. | CSV preview and apply (Goodreads and StoryGraph exports). No live list sync. |
| `/api/v1` writes | Full Readarr command surface. | Reads, plus the indexer records Prowlarr pushes. Other writes return 501. |

## This batch

1. **Start as the image's own `node` user.** `docker/sync-gid.sh` changes only the gid field. `PUID` and `PGID` must be numbers.
2. **Stop cleanly.** SIGTERM checkpoints the WAL (`wal_checkpoint(TRUNCATE)`) and closes SQLite. `busy_timeout` is 5 seconds.
3. **Say when storage is wrong.** `/api/health` and Settings → Maintenance include a persistence report. In Docker, a `/data` directory that is not a mount is a startup warning, not a refused boot.
4. **Failed download handling for the built-in client, SABnzbd and NZBGet.** The release is blocklisted, the book returns to wanted (or to available, if a file is already there), and automatic search looks for a different release without waiting for the full interval. It stops after `failedDownloadLimit` failures (default 3). A client that cannot be reached is retried as before and is not blocklisted. Torrent failures are recorded and are not blocklisted, matching the Readarr wiki. Nothing is deleted from an external download client.

These are settings, not a migration of existing files. New columns are `books.failed_grabs` and `books.redownload_at`, added with `ALTER TABLE` only when missing.

## Next milestones

In the order they unblock daily use. None of these is a promise to clone Readarr.

1. **RSS sync for Newznab and Torznab.** Periodic title search misses a book until its cooldown expires and spends a query per book. An RSS pass, with the same blocklist and quality rules, is the closest equivalent of Readarr's "automatically detects new books" and should land before more metadata sources.
2. **Health issues as a list.** Root folder missing, indexer quarantined, download client failing, database not on a volume. Today those are logs, indexer rows, or one persistence object.
3. **Decide torrent failure policy.** Readarr refused this. If Shelfarr should try another torrent after a stuck one, it needs a rule for "stalled" versus "bad release" so a slow swarm is not blocklisted.
4. **Optional removal from SABnzbd and NZBGet** after a confirmed failure, default off until someone asks for it. It deletes data in another application.
5. **Calibre Content Server**, only if the library is actually managed in Calibre. It conflicts with Shelfarr's own naming and hardlink import; it needs a per-root switch the way Readarr did, and a decision about who renames files.
6. **Tags and metadata profiles**, if the `/api/v1` clients people use start requiring them. Empty tags are enough for Prowlarr's app connection today.
7. **Live import lists** (not just CSV) once the metadata identity for an author is stable enough to re-sync without duplicating books.

## Decisions that need an answer

These change behaviour for someone who already has a library. The code does not guess.

- **License.** There is no `LICENSE` file. Taking Readarr source, even for the Calibre client or the RSS parser, means GPL-3.0 for those files at least. Say whether this repository stays source-available without a chosen license, or pick one.
- **Torrent failures.** Leave them as Readarr did, or blocklist a torrent that the client reports as an error?
- **Remove failed Usenet downloads from the client?** Default in Readarr is yes. That is destructive. Default here is no.
- **Calibre.** Is any current library stored in a Calibre Content Server, or is the EPUB metadata tag enough?
- **One app for ebooks and audiobooks.** Shelfarr already does this. Readarr's README says to run two instances. Keep the combined library?
- **Image publish name.** Compose pulls `ghcr.io/daprkid/the-library`, and the README says that package is private. Confirm who can pull it before any release workflow change.
