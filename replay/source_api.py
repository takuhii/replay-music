"""Build/refresh the local Plex music extract using the Plex HTTP API.

This is the default data source: it works with any Plex Media Server the app can
reach over the network (Docker, NAS, Windows, Linux, remote) using only a URL and a
token. It performs read-only GET requests and never changes anything in Plex.

The extract uses the same tables as the optional direct-database source, so the
ingest step is identical for both.
"""
import logging
import sqlite3
import time

from . import config
from .plexapi import PlexError

log = logging.getLogger("replay.source_api")

SCHEMA = """
CREATE TABLE IF NOT EXISTS views(id INTEGER PRIMARY KEY, account_id INT, guid TEXT, library_section_id INT,
  grandparent_title TEXT, parent_title TEXT, title TEXT, viewed_at INT, grandparent_guid TEXT,
  device_id INT, view_type INT, track_id INT);
CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY, type INT, parent_id INT, guid TEXT, title TEXT, idx INT,
  year INT, originally_available_at INT, tags_genre TEXT, hash TEXT, thumb TEXT, art TEXT,
  deleted_at INT, library_section_id INT, original_title TEXT);
CREATE TABLE IF NOT EXISTS durations(metadata_item_id INTEGER PRIMARY KEY, duration INT);
CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
"""
TYPES = ((8, "artists"), (9, "albums"), (10, "tracks"))
FULL_LIBRARY_EVERY_S = 7 * 86400


def _epoch(date_str):
    if not date_str:
        return None
    try:
        return int(time.mktime(time.strptime(str(date_str)[:10], "%Y-%m-%d")))
    except ValueError:
        return None


def _int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _meta_get(db, key, default=None):
    r = db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return r[0] if r else default


def sync_extract(server, progress=None, full=False):
    """Fetch new history and changed library items. Returns a small summary dict."""
    progress = progress or (lambda *a, **k: None)
    config.EXTRACT_DB.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(config.EXTRACT_DB, timeout=60)
    db.executescript(SCHEMA)
    try:
        # Older extracts (database source) have no track_id column.
        cols = {r[1] for r in db.execute("PRAGMA table_info(views)")}
        if "track_id" not in cols:
            db.execute("ALTER TABLE views ADD COLUMN track_id INT")

        progress("Connecting to Plex", 0, 0)
        sections = server.music_sections()
        if not sections:
            raise PlexError("No music library was found on this Plex server.")
        accounts = server.accounts()
        db.executemany("INSERT OR REPLACE INTO accounts VALUES (?,?)", [(a["id"], a["name"]) for a in accounts])
        # Each library is read in 1 + len(TYPES) sub-steps (play history, then artists, albums, tracks). Reporting the
        # sub-step number lets the caller show one steady overall progress figure instead of one that resets each time.
        steps = len(sections) * (1 + len(TYPES))
        step = 0

        # ---- play history (incremental; a 2-day overlap makes late-arriving plays safe) ----
        since = None
        if not full:
            last = db.execute("SELECT MAX(viewed_at) FROM views").fetchone()[0]
            if last:
                since = max(int(last) - 2 * 86400, 0)
        n_views = 0
        for sec in sections:
            rows = []
            progress(f"Reading play history ({sec['title']})", 0, 0, step=step, steps=steps)
            for it, total in server.history(sec["id"], since):
                if it.get("type") != "track":
                    continue
                try:
                    vid = int(str(it["historyKey"]).rsplit("/", 1)[1])
                except (KeyError, ValueError, IndexError):
                    continue
                rows.append((vid, _int(it.get("accountID")), None, sec["id"],
                             it.get("grandparentTitle"), it.get("parentTitle"), it.get("title"),
                             _int(it.get("viewedAt")), None, _int(it.get("deviceID")), 0,
                             _int(it.get("ratingKey"))))
                if len(rows) % 500 == 0:
                    progress(f"Reading play history ({sec['title']})", len(rows), total, step=step, steps=steps)
            db.executemany("INSERT OR REPLACE INTO views VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", rows)
            db.commit()
            n_views += len(rows)
            step += 1
        log.info("History: %d plays fetched (since=%s)", n_views, since)

        # ---- library metadata (full weekly; otherwise only items changed since last time) ----
        have_items = db.execute("SELECT COUNT(*) FROM items").fetchone()[0] > 0
        last_lib = _int(_meta_get(db, "library_synced_at"))
        last_full = _int(_meta_get(db, "library_full_at")) or 0
        do_full = full or not have_items or not last_lib or (time.time() - last_full) > FULL_LIBRARY_EVERY_S
        updated_since = None if do_full else max(last_lib - 3600, 0)
        started = int(time.time())
        seen = set()
        n_items = 0
        for sec in sections:
            for typ, label in TYPES:
                rows, durs = [], []
                progress(f"Reading your {label} ({sec['title']})", 0, 0, step=step, steps=steps)
                for it, total in server.library(sec["id"], typ, updated_since):
                    rid = _int(it.get("ratingKey"))
                    if rid is None:
                        continue
                    seen.add(rid)
                    genres = "|".join(g.get("tag", "") for g in it.get("Genre", []) if g.get("tag"))
                    year = _int(it.get("year")) or _int(it.get("parentYear"))
                    rows.append((rid, typ, _int(it.get("parentRatingKey")), it.get("guid"), it.get("title"),
                                 _int(it.get("index")), year, _epoch(it.get("originallyAvailableAt")),
                                 genres or None, None, it.get("thumb"), it.get("art"), None, sec["id"],
                                 it.get("originalTitle")))
                    if typ == 10 and _int(it.get("duration")):
                        durs.append((rid, _int(it["duration"])))
                    if len(rows) % 200 == 0:
                        progress(f"Reading your {label} ({sec['title']})", len(rows), total, step=step, steps=steps)
                db.executemany("INSERT OR REPLACE INTO items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
                db.executemany("INSERT OR REPLACE INTO durations VALUES (?,?)", durs)
                db.commit()
                n_items += len(rows)
                step += 1
        if do_full:
            # Anything no longer in Plex is flagged (kept for history, ignored for suggestions).
            ids = [(started, r[0]) for r in db.execute("SELECT id FROM items WHERE deleted_at IS NULL")
                   if r[0] not in seen]
            db.executemany("UPDATE items SET deleted_at=? WHERE id=?", ids)
            db.execute("INSERT OR REPLACE INTO meta VALUES ('library_full_at', ?)", (str(started),))
        db.execute("INSERT OR REPLACE INTO meta VALUES ('library_synced_at', ?)", (str(started),))
        db.execute("INSERT OR REPLACE INTO meta VALUES ('extracted_at', ?)", (str(int(time.time())),))
        db.execute("INSERT OR REPLACE INTO meta VALUES ('source', 'plex-api')")
        db.commit()
        log.info("Library: %d items fetched (%s)", n_items, "full" if do_full else "incremental")
        return {"plays_fetched": n_views, "library_items": n_items, "full_library_sync": do_full}
    finally:
        db.close()
