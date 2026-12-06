"""Ingest the Plex extract into the processed application database.

Key points (all verified against the real Plex database):
  * `metadata_item_views.guid` is NOT a unique key into `metadata_items`: 318 track
    GUIDs appear on several rows (and some albums reuse one GUID for dozens of
    tracks), while ~1,000 plays reference GUIDs that no longer exist. A plain
    GUID join therefore both duplicates and drops plays.
    Each play is resolved to exactly one track using GUID, then title/album/artist
    names, and finally kept as a "history-only" track if nothing matches.
  * `metadata_items.duration` is empty for tracks. The real duration lives in
    `media_items.duration`.
  * Ingestion is incremental: plays already stored (keyed by Plex view id) are
    never re-resolved or duplicated.
"""
import hashlib
import logging
import math
import re
import sqlite3
import statistics
import time
import unicodedata
from collections import defaultdict

from . import config, settings, store

log = logging.getLogger("replay.ingest")

LONGFORM_MS = config.LONGFORM_MINUTES * 60_000
DUP_WINDOW_S = 30
# Automatic credit mode (see _credit_listen_throughs): plays of one album further apart than this are separate runs.
RUN_GAP_S = 3600
# Bump when the automatic rule changes, so recaps built with the old rule are rebuilt on the next sync.
LISTEN_RULES = 1
# Placeholder "artists" used for compilations. Never ranked as an artist.
VARIOUS = {
    "various artists", "various", "va", "v a", "unknown artist", "verschiedene interpreten",
    "varios artistas", "artistes divers", "artisti vari", "diverse artiesten", "varios",
    "v.a.", "diversos artistas", "blandade artister", "forskellige kunstnere",
} | config.EXTRA_VARIOUS


def norm(text):
    """Normalise a title for fuzzy matching."""
    if not text:
        return ""
    text = unicodedata.normalize("NFKD", str(text)).casefold()
    text = "".join(c for c in text if not unicodedata.combining(c))
    text = text.replace("&", " and ")
    text = re.sub(r"[^\w\s]", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def _clean_thumb(value):
    return value or None


def _primary_artist(credit):
    """The first artist in a track credit: "A feat. B" and "A; B" both give "A"."""
    first = re.split(r"\s+(?:feat\.?|ft\.?|featuring)\s+|\s*;\s*", credit.strip(), maxsplit=1, flags=re.I)[0]
    return first.strip()


def _upsert_library(db, ex, credit_all=False):
    """Copy artist/album/track metadata from the extract into the app database.

    Plays are credited to the album's artist, except on "Various Artists" albums, where the real track artist
    (Plex's original_title) is used. With `credit_all`, the track artist is used on every album that has one,
    so DJ mixes and compilations credit the artists who made the songs rather than whoever compiled them.
    """
    rows = ex.execute(
        "SELECT id, type, parent_id, guid, title, idx, year, originally_available_at, tags_genre,"
        " hash, thumb, deleted_at, original_title FROM items"
    ).fetchall()
    durations = dict(ex.execute("SELECT metadata_item_id, duration FROM durations").fetchall())

    artists, albums, tracks, originals = {}, {}, {}, {}
    for r in rows:
        iid, typ, parent, guid, title, idx, year, avail, genre, h, thumb, deleted, original = r
        if typ == 8:
            artists[iid] = (iid, title, h, thumb, genre, 1 if deleted else 0)
        elif typ == 9:
            albums[iid] = (iid, parent, title, year, h, thumb, genre, 1 if deleted else 0, avail)
        elif typ == 10:
            tracks[iid] = (iid, parent, title, idx, genre, year, 1 if deleted else 0, guid)
            originals[iid] = original

    db.executemany(
        "INSERT OR REPLACE INTO artists(key,name,plex_id,hash,thumb,genres,deleted,source)"
        " VALUES (?,?,?,?,?,?,?,'plex')",
        [(f"a{i}", t or "Unknown Artist", i, h, _clean_thumb(th), g, d) for (i, t, h, th, g, d) in artists.values()],
    )
    alb_rows = []
    for (i, parent, title, year, h, thumb, genre, deleted, avail) in albums.values():
        if not year and avail:
            try:
                year = time.gmtime(avail).tm_year
            except (OverflowError, OSError, ValueError):
                year = None
        alb_rows.append((f"b{i}", f"a{parent}" if parent in artists else None, title or "Unknown Album",
                         year, i, h, _clean_thumb(thumb), genre, deleted))
    db.executemany(
        "INSERT OR REPLACE INTO albums(key,artist_key,title,year,plex_id,hash,thumb,genres,deleted,source)"
        " VALUES (?,?,?,?,?,?,?,?,?,'plex')",
        alb_rows,
    )
    trk_rows = []
    by_norm = {}
    for aid, a in artists.items():
        n = norm(a[1])
        if n and (n not in by_norm or artists[by_norm[n]][5]):
            by_norm[n] = aid
    for (i, parent, title, idx, genre, year, deleted, _guid) in tracks.values():
        alb = albums.get(parent)
        artist_key = f"a{alb[1]}" if alb and alb[1] in artists else None
        # Compilations ("Various Artists", or any album when credit_all is on): credit the real track artist
        # from Plex's original_title.
        if alb and alb[1] in artists and originals.get(i) \
                and (credit_all or norm(artists[alb[1]][1]) in VARIOUS):
            real = _primary_artist(originals[i])
            n = norm(real)
            if n and n not in VARIOUS:
                if n in by_norm:
                    artist_key = f"a{by_norm[n]}"
                else:
                    artist_key = f"n:{n}"
                    db.execute(
                        "INSERT OR IGNORE INTO artists(key,name,deleted,source) VALUES (?,?,0,'track-artist')",
                        (artist_key, real))
        trk_rows.append((f"t{i}", f"b{parent}" if alb else None, artist_key, title or "Unknown Track",
                         idx, durations.get(i), genre, year, i, deleted))
    db.executemany(
        "INSERT OR REPLACE INTO tracks(key,album_key,artist_key,title,idx,duration_ms,genre,year,plex_id,deleted,source)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,'plex')",
        trk_rows,
    )
    # Track artists created for an earlier setting that no track uses any more (e.g. credit_all switched off).
    db.execute("DELETE FROM artists WHERE source='track-artist'"
               " AND key NOT IN (SELECT artist_key FROM tracks WHERE artist_key IS NOT NULL)"
               " AND key NOT IN (SELECT artist_key FROM events WHERE artist_key IS NOT NULL)")
    return artists, albums, tracks


class _Resolver:
    """Resolve a recorded play to one library track (or none)."""

    def __init__(self, artists, albums, tracks):
        self.artists, self.albums, self.tracks = artists, albums, tracks
        self.by_guid = defaultdict(list)
        self.by_name3 = defaultdict(list)
        self.by_name2 = defaultdict(list)
        self.by_album_title = defaultdict(list)  # (album, title) ignoring the artist: see resolve()
        self.artist_by_norm = {}
        self.info = {}
        for aid, a in artists.items():
            n = norm(a[1])
            # Prefer a non-deleted artist if two share the same name.
            if n and (n not in self.artist_by_norm or artists[self.artist_by_norm[n]][5]):
                self.artist_by_norm[n] = aid
        for tid, (i, parent, title, idx, genre, year, deleted, guid) in tracks.items():
            alb = albums.get(parent)
            art = artists.get(alb[1]) if alb else None
            nt, nb, na = norm(title), norm(alb[2]) if alb else "", norm(art[1]) if art else ""
            self.info[tid] = (nt, nb, na, deleted)
            if guid:
                self.by_guid[guid].append(tid)
            self.by_name3[(na, nb, nt)].append(tid)
            self.by_name2[(na, nt)].append(tid)
            if nb and nt:
                self.by_album_title[(nb, nt)].append(tid)

    def _best(self, cands, na, nb):
        def rank(t):
            nt, tb, ta, deleted = self.info[t]
            return (tb != nb, ta != na, deleted, t)
        return min(cands, key=rank)

    def resolve(self, guid, artist_t, album_t, title_t, track_id=None):
        na, nb, nt = norm(artist_t), norm(album_t), norm(title_t)
        if track_id is not None and track_id in self.tracks:
            return track_id, "id"  # Plex told us exactly which track this play was
        cands = self.by_guid.get(guid, [])
        if len(cands) == 1:
            return cands[0], "guid"
        if len(cands) > 1:
            good = [t for t in cands if self.info[t][0] == nt]
            if good:
                return self._best(good, na, nb), "guid"
        c = self.by_name3.get((na, nb, nt))
        if c:
            return self._best(c, na, nb), "name"
        c = self.by_name2.get((na, nt))
        if c:
            return self._best(c, na, nb), "name-noalbum"
        # Plex history records the album artist as it was when the play happened. A compilation that was
        # "Various Artists" then may have been retagged since, so the artist no longer matches. For those
        # plays only, trust album + title, and only when that points to exactly one track.
        if na in VARIOUS:
            c = self.by_album_title.get((nb, nt))
            if c and len(c) == 1:
                return c[0], "name-album"
        return None, "unmatched"


def _ensure_history_entities(db, artist_t, album_t, title_t, resolver, cache):
    """Create artist/album/track rows for plays that no longer exist in the library."""
    na, nb, nt = norm(artist_t), norm(album_t), norm(title_t)
    existing = resolver.artist_by_norm.get(na)
    if existing is not None:
        akey = f"a{existing}"
    else:
        akey = f"n:{na or 'unknown'}"
        if akey not in cache:
            db.execute(
                "INSERT OR IGNORE INTO artists(key,name,deleted,source) VALUES (?,?,1,'history')",
                (akey, artist_t or "Unknown Artist"),
            )
            cache.add(akey)
    bkey = f"n:{na}|{nb}"
    if bkey not in cache:
        db.execute(
            "INSERT OR IGNORE INTO albums(key,artist_key,title,deleted,source) VALUES (?,?,?,1,'history')",
            (bkey, akey, album_t or "Unknown Album"),
        )
        cache.add(bkey)
    tkey = f"n:{na}|{nb}|{nt}"
    if tkey not in cache:
        db.execute(
            "INSERT OR IGNORE INTO tracks(key,album_key,artist_key,title,deleted,source) VALUES (?,?,?,?,1,'history')",
            (tkey, bkey, akey, title_t or "Unknown Track"),
        )
        cache.add(tkey)
    return tkey, bkey, akey


def _credit_listen_throughs(db):
    """Automatic credit mode: a mix or compilation listened to through counts for its album artist.

    Every track has just been credited to its own artist. For each album with several different track artists
    (a DJ mix, a compilation), a person's plays are grouped into runs: consecutive plays of that album with
    nothing else in between and no long gap. A run that covers most of the album is a listen-through, so its
    plays go back to the album's artist. Anything less is picking tracks and stays with the track artists.
    Albums filed under "Various Artists" are left alone, since that name is never credited.
    """
    names = {r[0]: r[1] for r in db.execute("SELECT key, name FROM artists")}
    placeholder = {k for k, n in names.items() if norm(n) in VARIOUS}
    album_artist = {r[0]: r[1] for r in db.execute("SELECT key, artist_key FROM albums")}
    size = defaultdict(int)
    makers = defaultdict(set)
    for album, artist in db.execute(
            "SELECT album_key, artist_key FROM tracks WHERE source='plex' AND deleted=0 AND album_key IS NOT NULL"):
        size[album] += 1
        if artist:
            makers[album].add(artist)
    mixes = {a for a, m in makers.items()
             if len(m) >= 3 and album_artist.get(a) and album_artist[a] not in placeholder}
    if not mixes:
        return 0

    updates = []
    run = {"acct": None, "album": None, "last": 0, "tracks": set(), "views": []}

    def flush():
        a = run["album"]
        if a in mixes:
            need = max(min(5, size[a]), math.ceil(config.LISTEN_THROUGH_SHARE * size[a]))
            if len(run["tracks"]) >= need:
                updates.extend((album_artist[a], v) for v in run["views"])
        run.update(tracks=set(), views=[])

    for vid, acct, ts, tkey, album in db.execute(
            "SELECT view_id, account_id, ts, track_key, album_key FROM events WHERE match!='unmatched'"
            " ORDER BY account_id, ts, view_id"):
        if run["views"] and (acct != run["acct"] or album != run["album"] or ts - run["last"] > RUN_GAP_S):
            flush()
        run.update(acct=acct, album=album, last=ts)
        run["tracks"].add(tkey)
        run["views"].append(vid)
    flush()
    db.executemany("UPDATE events SET artist_key=? WHERE view_id=?", updates)
    return len(updates)


def _derive(db, credit_mode="album"):
    """Recompute durations, listening time, gaps, flags and duplicates for every play.

    These depend on neighbouring plays and on current library metadata, so they
    are recomputed on every ingest (cheap, and keeps results consistent).
    """
    # Keep stored plays aligned with the current library (artist attribution, album links).
    db.execute(
        "UPDATE events SET artist_key=(SELECT artist_key FROM tracks WHERE tracks.key=events.track_key),"
        " album_key=(SELECT album_key FROM tracks WHERE tracks.key=events.track_key)"
        " WHERE match!='unmatched' AND EXISTS (SELECT 1 FROM tracks WHERE tracks.key=events.track_key"
        " AND tracks.artist_key IS NOT NULL)")
    if credit_mode == "auto":
        _credit_listen_throughs(db)
    dur = {r[0]: r[1] for r in db.execute("SELECT key, duration_ms FROM tracks")}
    art = {r[0]: r[1] for r in db.execute("SELECT key, artist_key FROM tracks")}

    # Median known duration per artist, then globally (used only for estimation).
    per_artist = defaultdict(list)
    all_known = []
    for k, d in dur.items():
        if d and d > 0:
            all_known.append(d)
            if art.get(k):
                per_artist[art[k]].append(d)
    global_median = int(statistics.median(all_known)) if all_known else 210_000
    artist_median = {a: int(statistics.median(v)) for a, v in per_artist.items()}

    rows = db.execute(
        "SELECT view_id, account_id, ts, track_key, artist_key, match FROM events ORDER BY account_id, ts, view_id"
    ).fetchall()

    updates = []
    prev_ts = {}          # account -> last kept ts
    last_seen = {}        # (account, track) -> ts (for duplicate detection)
    for view_id, acct, ts, tkey, akey, match in rows:
        d = dur.get(tkey)
        if d and d > 0:
            src = "plex"
        else:
            d = artist_median.get(akey) or global_median
            src = "estimated"

        flags = []
        dup = 0
        prev_same = last_seen.get((acct, tkey))
        if prev_same is not None and ts - prev_same < DUP_WINDOW_S:
            dup = 1
            flags.append("duplicate")
        last_seen[(acct, tkey)] = ts

        gap = None
        listened = d
        if not dup:
            p = prev_ts.get(acct)
            if p is not None:
                gap = ts - p
                # Plays are recorded when they finish, so back-to-back plays are
                # about one track-length apart. A much shorter gap means the
                # track cannot have been played in full.
                if gap * 1000 < 0.8 * d:
                    listened = max(gap * 1000, 0)
                    flags.append("short-gap")
            prev_ts[acct] = ts
        else:
            listened = 0

        if d >= LONGFORM_MS:
            flags.append("longform")
        if src == "estimated":
            flags.append("est-duration")
        if match == "unmatched":
            flags.append("history-only")
        updates.append((d, src, int(listened), gap, ",".join(flags), dup, view_id))

    db.executemany(
        "UPDATE events SET duration_ms=?, duration_src=?, listened_ms=?, gap_s=?, flags=?, dup=? WHERE view_id=?",
        updates,
    )
    return len(updates)


def _display_fingerprint(db):
    """A short hash of everything a recap shows about the music you have played (names, titles, years, genres)."""
    h = hashlib.sha1()
    for row in db.execute(
            "SELECT t.key, t.title, t.year, t.genre, t.deleted, ta.name, ta.genres, al.title, al.year, al.genres, aa.name"
            " FROM tracks t LEFT JOIN artists ta ON ta.key=t.artist_key LEFT JOIN albums al ON al.key=t.album_key"
            " LEFT JOIN artists aa ON aa.key=al.artist_key"
            " WHERE t.key IN (SELECT DISTINCT track_key FROM events) ORDER BY t.key"):
        h.update(repr(tuple(row)).encode())
    return h.hexdigest()


def ingest(rebuild=False):
    """Run an incremental ingest. Returns a summary dict (including years touched)."""
    if not config.EXTRACT_DB.exists():
        raise FileNotFoundError(
            f"Extract database not found at {config.EXTRACT_DB}. Run scripts/refresh.sh on the Pi host first."
        )
    t0 = time.time()
    ex = sqlite3.connect(f"file:{config.EXTRACT_DB}?mode=ro", uri=True)
    db = store.connect()
    try:
        with db:
            if rebuild:
                log.warning("Rebuild requested: clearing stored plays and reports")
                db.execute("DELETE FROM events")
                db.execute("DELETE FROM reports")
                db.execute("DELETE FROM artists WHERE source='history'")
                db.execute("DELETE FROM albums WHERE source='history'")
                db.execute("DELETE FROM tracks WHERE source='history'")
            # Re-attempt plays that were unmatched previously (the library may have changed).
            prev_unmatched = {r[0] for r in db.execute("SELECT view_id FROM events WHERE match='unmatched'")}
            db.execute("DELETE FROM events WHERE match='unmatched'")

            credit_mode = settings.load()["credit_mode"]
            # Automatic mode starts from each track's own artist and then hands listen-throughs back to the album.
            artists, albums, tracks = _upsert_library(db, ex, credit_mode != "album")
            # Who plays are credited to changed since the stored recaps were built: they all need rebuilding.
            credit_token = f"auto-v{LISTEN_RULES}" if credit_mode == "auto" else credit_mode
            attribution_changed = store.get_meta(db, "credit_mode", "album") != credit_token
            store.set_meta(db, "credit_mode", credit_token)
            db.executemany("INSERT OR REPLACE INTO accounts VALUES (?,?)",
                           ex.execute("SELECT id, name FROM accounts").fetchall())

            track_artist = {r[0]: r[1] for r in db.execute("SELECT key, artist_key FROM tracks WHERE source='plex'")}
            known = {r[0] for r in db.execute("SELECT view_id FROM events")}
            resolver = _Resolver(artists, albums, tracks)
            cache = {r[0] for r in db.execute("SELECT key FROM tracks WHERE source='history'")}
            cache |= {r[0] for r in db.execute("SELECT key FROM albums WHERE source='history'")}
            cache |= {r[0] for r in db.execute("SELECT key FROM artists WHERE source='history'")}

            new_rows, stats, touched_years, n_new = [], defaultdict(int), set(), 0
            has_track_id = "track_id" in {r[1] for r in ex.execute("PRAGMA table_info(views)")}
            views = ex.execute(
                "SELECT id, account_id, guid, grandparent_title, parent_title, title, viewed_at, "
                + ("track_id" if has_track_id else "NULL")
                + " FROM views WHERE viewed_at IS NOT NULL AND account_id IS NOT NULL ORDER BY id"
            ).fetchall()
            for vid, acct, guid, artist_t, album_t, title_t, ts, track_id in views:
                if vid in known:
                    continue
                tid, how = resolver.resolve(guid, artist_t, album_t, title_t, track_id)
                if tid is not None:
                    tkey = f"t{tid}"
                    trow = tracks[tid]
                    alb = albums.get(trow[1])
                    bkey = f"b{trow[1]}" if alb else None
                    akey = track_artist.get(tkey)
                    if akey is None:
                        # Library track without an artist: fall back to history names.
                        _, bkey2, akey = _ensure_history_entities(db, artist_t, album_t, title_t, resolver, cache)
                        bkey = bkey or bkey2
                else:
                    tkey, bkey, akey = _ensure_history_entities(db, artist_t, album_t, title_t, resolver, cache)
                is_new = vid not in prev_unmatched
                stats[how] += 1
                new_rows.append((vid, acct, ts, tkey, akey, bkey, how))
                if is_new:
                    n_new += 1
                # Re-attempted plays only matter if they have now matched something.
                if is_new or tid is not None:
                    for delta in (-86400, 0, 86400):  # local-time year boundaries
                        touched_years.add(time.gmtime(ts + delta).tm_year)

            db.executemany(
                "INSERT INTO events(view_id,account_id,ts,track_key,artist_key,album_key,match) VALUES (?,?,?,?,?,?,?)",
                new_rows,
            )
            derived = _derive(db, credit_mode)
            # Saved recaps hold names, titles and genres as they were when built. If any of those changed for music
            # you have played (say a wrong artist was corrected in Plex), every recap needs rebuilding, even
            # though no new plays arrived.
            fingerprint = _display_fingerprint(db)
            metadata_changed = store.get_meta(db, "display_fingerprint") != fingerprint
            store.set_meta(db, "display_fingerprint", fingerprint)
            store.set_meta(db, "last_ingest", int(time.time()))
            store.set_meta(db, "extract_taken_at", ex.execute("SELECT value FROM meta WHERE key='extracted_at'").fetchone()[0])
            total = db.execute("SELECT COUNT(*) FROM events").fetchone()[0]
            store.set_meta(db, "total_events", total)
    finally:
        ex.close()
        db.close()

    summary = {
        "new_plays": n_new,
        "reprocessed_history_only": len(new_rows) - n_new,
        "total_plays": total,
        "matched_by_id_or_guid": stats["guid"] + stats["id"],
        "matched_by_name": stats["name"] + stats["name-noalbum"] + stats["name-album"],
        "history_only": stats["unmatched"],
        "years_touched": sorted(touched_years),
        "attribution_changed": attribution_changed,
        "metadata_changed": metadata_changed,
        "seconds": round(time.time() - t0, 1),
    }
    log.info("Ingest complete: %s", summary)
    return summary
