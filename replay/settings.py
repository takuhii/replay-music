"""Persisted settings (saved by the setup screen) merged with environment variables.

The Plex token is stored in data/settings.json with owner-only permissions and is
never sent to the browser.
"""
import json
import os
import threading
import uuid

from . import config

_lock = threading.Lock()


def _read():
    try:
        return json.loads(config.SETTINGS_FILE.read_text())
    except (OSError, ValueError):
        return {}


def _saved_credit_mode(s):
    mode = s.get("credit_mode")
    if mode in config.CREDIT_MODES:
        return mode
    return "track" if s.get("credit_track_artists") else "album"  # the earlier on/off form of this setting


def load():
    """Effective settings. Environment variables override the saved file."""
    s = _read()
    out = {
        "plex_url": config.PLEX_URL or s.get("plex_url", ""),
        "plex_token": config.PLEX_TOKEN or s.get("plex_token", ""),
        "insecure_tls": bool(s.get("insecure_tls", False)),
        "source": s.get("source", ""),
        "client_id": s.get("client_id", ""),
        "account_id": s.get("account_id"),
        "last_full_sync": s.get("last_full_sync", 0),
        "machine_id": s.get("machine_id", ""),
        "access_mode": s.get("access_mode") or ("signin" if s.get("require_signin") else "auto"),
        "owner_verified": bool(s.get("owner_verified", False)),
        "credit_mode": config.CREDIT_MODE or _saved_credit_mode(s),
    }
    if not out["source"]:
        if out["plex_url"] and out["plex_token"]:
            out["source"] = "api"
        elif config.EXTRACT_DB.exists():
            out["source"] = "db"  # legacy/advanced: extract produced by the host script
    return out


def save(**updates):
    with _lock:
        s = _read()
        s.update({k: v for k, v in updates.items()})
        if not s.get("client_id"):
            s["client_id"] = uuid.uuid4().hex
        config.SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = config.SETTINGS_FILE.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            json.dump(s, fh, indent=2)
        os.replace(tmp, config.SETTINGS_FILE)
        os.chmod(config.SETTINGS_FILE, 0o600)


def client_id():
    s = _read()
    if not s.get("client_id"):
        save()
        s = _read()
    return s["client_id"]


def configured():
    s = load()
    if s["source"] == "api":
        return bool(s["plex_url"] and s["plex_token"])
    return s["source"] == "db" and config.EXTRACT_DB.exists()


def public():
    """Settings that are safe to show in the browser."""
    s = load()
    return {
        "configured": configured(),
        "source": s["source"],
        "plex_url": s["plex_url"],
        "has_token": bool(s["plex_token"]),
        "insecure_tls": s["insecure_tls"],
        "credit_mode": s["credit_mode"],
        "credit_locked_by_env": config.CREDIT_MODE is not None,
        "account_id": s["account_id"],
        "from_environment": bool(config.PLEX_URL and config.PLEX_TOKEN),
        "signin_available": s["source"] == "api",
    }
