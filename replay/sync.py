"""Background synchronisation: Plex -> local extract -> processed database -> reports."""
import logging
import threading
import time

from . import analytics, config, ingest, plexapi, settings, source_api, store

log = logging.getLogger("replay.sync")

_lock = threading.Lock()
# percent is one overall 0-100 figure across the whole sync (reading Plex, analysing, building recaps).
_status = {"state": "idle", "phase": "", "done": 0, "total": 0, "percent": 0, "started_at": None,
           "finished_at": None, "error": None, "summary": None}


def status():
    with _lock:
        return dict(_status)


def _set(**kw):
    with _lock:
        _status.update(kw)


def server_from_settings():
    s = settings.load()
    if not (s["plex_url"] and s["plex_token"]):
        raise plexapi.PlexError("Plex isn't connected yet. Open Settings and connect your server.")
    return plexapi.PlexServer(s["plex_url"], s["plex_token"], settings.client_id(), s["insecure_tls"])


def regenerate_reports(years=None, progress=None):
    """Rebuild stored recaps. `progress(done, total)` is called as each one finishes."""
    conn = store.connect()
    try:
        todo = [(y, acct) for acct, counter in analytics.available_years(conn).items()
                for y in sorted(counter) if years is None or y in years]
        built = []
        for n, (y, acct) in enumerate(todo):
            if progress:
                progress(n, len(todo))
            if analytics.get_or_build(conn, y, acct, regenerate=True):
                built.append((y, acct))
        if progress:
            progress(len(todo), len(todo))
        return built
    finally:
        conn.close()


def run_sync(full=False, rebuild=False):
    """Run one complete sync synchronously. Returns a summary dict."""
    s = settings.load()
    summary = {}
    # Where each stage sits on the overall 0-100 progress figure. A database-only setup has no Plex reading stage.
    plan = ({"plex": (0, 55), "analyse": (55, 75), "recaps": (75, 99)} if s["source"] == "api"
            else {"analyse": (0, 30), "recaps": (30, 99)})

    def at(stage, fraction, phase, done=0, total=0):
        lo, hi = plan[stage]
        _set(phase=phase, done=done, total=total, percent=round(lo + (hi - lo) * max(0.0, min(1.0, fraction)), 1))

    def reading_plex(phase, done=0, total=0, step=None, steps=None):
        within = done / total if total else 0.0
        at("plex", ((step or 0) + within) / steps if steps else within, phase, done, total)

    if s["source"] == "api":
        at("plex", 0, "Connecting to Plex")
        summary["plex"] = source_api.sync_extract(server_from_settings(), reading_plex, full=full or rebuild)
        if full or rebuild:
            settings.save(last_full_sync=int(time.time()))
    elif s["source"] != "db":
        raise plexapi.PlexError("No data source is configured.")
    at("analyse", 0, "Analysing your listening")
    summary["ingest"] = ingest.ingest(rebuild=rebuild)
    # Who plays are credited to (the credit setting), or the names and details of played music, changing affects
    # every year's recap, not just years with new plays.
    everything = rebuild or summary["ingest"]["attribution_changed"] or summary["ingest"]["metadata_changed"]
    years = None if everything else set(summary["ingest"]["years_touched"])
    if everything or years:
        at("recaps", 0, "Building your recaps")
        summary["reports"] = len(regenerate_reports(
            years, lambda done, total: at("recaps", done / total if total else 1, "Building your recaps", done, total)))
    return summary


def start(full=False, rebuild=False):
    """Start a background sync. Returns False if one is already running."""
    with _lock:
        if _status["state"] == "running":
            return False
        _status.update(state="running", phase="Starting", done=0, total=0, percent=0, started_at=int(time.time()),
                       finished_at=None, error=None, summary=None)

    def work():
        try:
            summary = run_sync(full=full, rebuild=rebuild)
            _set(state="idle", phase="Done", percent=100, summary=summary, finished_at=int(time.time()))
            log.info("Sync finished: %s", summary)
        except plexapi.PlexError as exc:
            log.warning("Sync failed: %s", exc)
            _set(state="error", error=str(exc), finished_at=int(time.time()))
        except Exception as exc:  # unexpected: keep the app alive, surface a message
            log.exception("Sync crashed")
            _set(state="error", error=f"Unexpected error: {exc}", finished_at=int(time.time()))

    threading.Thread(target=work, name="replay-sync", daemon=True).start()
    return True


def start_scheduler():
    """Sync once shortly after start-up, then on an interval. Does nothing until configured."""
    if config.SYNC_INTERVAL_MINUTES <= 0:
        return

    def loop():
        time.sleep(5)
        while True:
            try:
                s = settings.load()
                if settings.configured() and s["source"] == "api":
                    store_conn = store.connect()
                    last = store.get_meta(store_conn, "last_ingest")
                    store_conn.close()
                    due = not last or time.time() - float(last) >= config.SYNC_INTERVAL_MINUTES * 60
                    if due:
                        start()
            except Exception:
                log.exception("Scheduler error")
            time.sleep(60)

    threading.Thread(target=loop, name="replay-scheduler", daemon=True).start()
