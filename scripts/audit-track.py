"""Read-only: trace how plays of one song were matched and who they were credited to.

    docker compose exec -T replay python - "Marianne" < audit-track.py

Prints (1) the library tracks with that title, with every artist field Plex gave them, and (2) each distinct play
as Plex recorded it, the library track it was matched to, how, and who it was credited to.
Nothing is changed. Add a second word to narrow it, e.g. "Marianne" "Fontaines".
"""
import sqlite3
import sys

from replay import config, ingest

terms = [t.lower() for t in sys.argv[1:]] or [""]
norm = ingest.norm
app = sqlite3.connect(f"file:{config.APP_DB}?mode=ro", uri=True); app.row_factory = sqlite3.Row
ex = sqlite3.connect(f"file:{config.EXTRACT_DB}?mode=ro", uri=True); ex.row_factory = sqlite3.Row


def wanted(*fields):
    text = " ".join(str(f or "") for f in fields).lower()
    return all(t in text for t in terms)


mode = app.execute("SELECT value FROM meta WHERE key='credit_mode'").fetchone()
print(f"Credit mode when these recaps were built: {mode[0] if mode else 'album (default)'}\n")

print("1) Library tracks matching", terms)
orig = {r["id"]: r["original_title"] for r in ex.execute("SELECT id, original_title FROM items WHERE type=10")}
rows = app.execute(
    "SELECT t.key, t.title, t.source, t.deleted, al.title AS album, aa.name AS album_artist, ta.name AS credited, t.plex_id,"
    " (SELECT COUNT(*) FROM events e WHERE e.track_key=t.key AND e.dup=0) AS plays"
    " FROM tracks t LEFT JOIN albums al ON al.key=t.album_key LEFT JOIN artists aa ON aa.key=al.artist_key"
    " LEFT JOIN artists ta ON ta.key=t.artist_key ORDER BY plays DESC").fetchall()
shown = 0
for r in rows:
    if not wanted(r["title"], r["album"], r["album_artist"], r["credited"]):
        continue
    shown += 1
    if shown > 25:
        print("   ... more not shown, add another word to narrow it"); break
    print(f"   '{r['title']}'  album '{r['album']}'  [{r['source']}{', removed from Plex' if r['deleted'] else ''}]\n"
          f"       album artist: {r['album_artist']}   artist tag on track: {orig.get(r['plex_id']) or '(none)'}"
          f"   credited to: {r['credited']}   plays: {r['plays']}")
if not shown:
    print("   none")

print("\n2) Plays as Plex recorded them -> library track -> who got the credit")
events = {r["view_id"]: r for r in app.execute(
    "SELECT e.view_id, e.match, e.artist_key, t.title AS lib_title, al.title AS lib_album, aa.name AS aa, ca.name AS credited"
    " FROM events e LEFT JOIN tracks t ON t.key=e.track_key LEFT JOIN albums al ON al.key=t.album_key"
    " LEFT JOIN artists aa ON aa.key=al.artist_key LEFT JOIN artists ca ON ca.key=e.artist_key WHERE e.dup=0")}
groups = {}
for v in ex.execute("SELECT id, grandparent_title, parent_title, title FROM views"):
    e = events.get(v["id"])
    if not e or not wanted(v["title"], v["parent_title"], v["grandparent_title"], e["lib_title"], e["credited"]):
        continue
    key = (v["grandparent_title"], v["parent_title"], v["title"], e["match"], e["lib_title"], e["lib_album"], e["aa"], e["credited"])
    groups[key] = groups.get(key, 0) + 1
if not groups:
    print("   none")
for (ra, rb, rt, how, lt, lb, laa, cr), n in sorted(groups.items(), key=lambda kv: -kv[1])[:25]:
    flag = ""
    if lt and norm(lt) != norm(rt):
        flag = "   <-- matched a track with a DIFFERENT title"
    elif laa and norm(ra) != norm(laa) and norm(ra) not in ingest.VARIOUS:
        flag = "   <-- recorded artist differs from the matched album's artist"
    print(f"   {n:4d}x  recorded: {ra} / {rb} / {rt}\n"
          f"          matched ({how}): '{lt}' on '{lb}' by {laa}   credited to: {cr}{flag}")
