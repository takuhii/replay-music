"""Configuration. Environment variables win; UI-saved settings live in settings.py."""
import os
from pathlib import Path


def _int(name, default):
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def _bool(name, default=False):
    v = os.environ.get(name)
    if v is None:
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


DATA_DIR = Path(os.environ.get("REPLAY_DATA_DIR", "/data"))
# Local copy of Plex music history (built from the Plex API, or by the optional host-side DB extract).
EXTRACT_DB = Path(os.environ.get("REPLAY_EXTRACT_DB", str(DATA_DIR / "plex-extract.db")))
# Processed application database. Reuses an older "wrapped.db" if one is already present.
_legacy = DATA_DIR / "wrapped.db"
_default_db = _legacy if _legacy.exists() and not (DATA_DIR / "replay.db").exists() else DATA_DIR / "replay.db"
APP_DB = Path(os.environ.get("REPLAY_APP_DB", str(_default_db)))
SETTINGS_FILE = Path(os.environ.get("REPLAY_SETTINGS_FILE", str(DATA_DIR / "settings.json")))
ART_CACHE_DIR = DATA_DIR / "artcache"

# Optional (advanced "database" source only): Plex's Metadata folder mounted read-only, for artwork.
PLEX_METADATA_DIR = Path(os.environ.get("PLEX_METADATA_DIR", "/plex-metadata"))
WEB_DIR = Path(os.environ.get("REPLAY_WEB_DIR", str(Path(__file__).resolve().parent.parent / "web")))

TIMEZONE = os.environ.get("TZ", "UTC")
HOST = os.environ.get("REPLAY_HOST", "0.0.0.0")
PORT = _int("REPLAY_PORT", 8765)

# Plex connection can be given by environment instead of the setup screen.
PLEX_URL = os.environ.get("PLEX_URL", "").strip()
PLEX_TOKEN = os.environ.get("PLEX_TOKEN", "").strip()

# Account shown first. 0 = automatic (the server owner, else the account with most plays).
DEFAULT_ACCOUNT_ID = _int("DEFAULT_ACCOUNT_ID", 0)
# Show "Account 123" instead of Plex usernames (useful for shared screenshots).
HIDE_ACCOUNT_NAMES = _bool("REPLAY_HIDE_ACCOUNT_NAMES")
# If set, changing settings or triggering syncs requires this password (X-Replay-Admin header).
ADMIN_PASSWORD = os.environ.get("REPLAY_ADMIN_PASSWORD", "")
# Require each viewer to sign in with Plex (they see only their own recap; the server owner sees all).
# Unset = use the Settings screen. true/false here overrides it (handy to recover from a lock-out).
REQUIRE_SIGNIN = None if os.environ.get("REPLAY_REQUIRE_SIGNIN") is None else _bool("REPLAY_REQUIRE_SIGNIN")
# auto | open | signin. Unset = use the Settings screen. See replay/access.py.
ACCESS_MODE = (os.environ.get("REPLAY_ACCESS_MODE") or "").strip().lower() or None
# Minutes between automatic syncs from Plex (0 disables).
SYNC_INTERVAL_MINUTES = _int("SYNC_INTERVAL_MINUTES", 60)

# Tracks at least this long are treated as long-form (mixes, DJ sets, audiobooks).
LONGFORM_MINUTES = _int("LONGFORM_MINUTES", 20)
# A gap longer than this (after the previous track ended) starts a new listening session.
SESSION_GAP_MINUTES = _int("SESSION_GAP_MINUTES", 30)
# Minimum distinct tracks played from an album before it counts as "explored".
MIN_TRACKS_FOR_ALBUM = _int("MIN_TRACKS_FOR_ALBUM", 3)
CREDIT_MODES = ("album", "track", "auto")


def _credit_mode():
    """album | track | auto, from REPLAY_CREDIT_TRACK_ARTISTS (false | true | auto). None = use the Settings screen."""
    v = (os.environ.get("REPLAY_CREDIT_TRACK_ARTISTS") or "").strip().lower()
    if not v:
        return None
    if v == "auto":
        return "auto"
    return "track" if v in ("1", "true", "yes", "on", "track") else "album"


# Who plays on compilations and DJ mixes are credited to: the album's artist, each track's own artist, or
# automatic (a mix listened to through counts for the album's artist, picked tracks for their own artists).
CREDIT_MODE = _credit_mode()
# Automatic mode: a run of plays from one album counts as "listened through" when it covers at least this share
# of the album's tracks (and, for long albums, at least 5 of them).
LISTEN_THROUGH_SHARE = 0.6
# Extra names (comma separated, lower case) treated as "Various Artists" compilation placeholders.
EXTRA_VARIOUS = {x.strip().lower() for x in os.environ.get("REPLAY_VARIOUS_ALIASES", "").split(",") if x.strip()}
