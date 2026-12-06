"""Small dependency-free HTTP server: static front-end, JSON API and artwork."""
import hashlib
import hmac
import ipaddress
import json
import logging
import mimetypes
import re
import secrets
import threading
import time
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

from . import __version__, access, analytics, artwork, config, plexapi, settings, store, sync

log = logging.getLogger("replay.server")
KEY_RE = re.compile(r"^[^\s/\\]{1,300}$")
MAX_BODY = 64 * 1024
CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
       "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
COOKIE = "replay_session"
SESSION_SECONDS = 30 * 86400
MAX_PENDING_PINS = 100

_pins = {}  # plex.tv sign-in state kept server-side so tokens never reach the browser
_pins_lock = threading.Lock()


def _label(acct_id, name):
    return f"Account {acct_id}" if config.HIDE_ACCOUNT_NAMES else (name or f"Account {acct_id}")


class ApiError(Exception):
    def __init__(self, code, message, kind=None):
        super().__init__(message)
        self.code, self.message, self.kind = code, message, kind


class Handler(BaseHTTPRequestHandler):
    server_version = f"RePlay/{__version__}"
    _viewer_loaded = False
    _viewer_value = None

    def log_message(self, fmt, *args):
        line = re.sub(r"/join/[^\s\"?]+", "/join/<redacted>", fmt % args)  # never log personal-link tokens
        log.info("%s %s", self.address_string(), line)

    # ---- helpers ----
    def _send(self, code, body=b"", ctype="text/plain; charset=utf-8", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", CSP)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, obj, code=200, extra=None):
        self._send(code, json.dumps(obj).encode(), "application/json", {"Cache-Control": "no-store", **(extra or {})})

    def _body(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if n > MAX_BODY:
            raise ApiError(413, "Request too large")
        if not n:
            return {}
        try:
            data = json.loads(self.rfile.read(n))
        except ValueError:
            raise ApiError(400, "Invalid JSON")
        return data if isinstance(data, dict) else {}

    # ---- sessions (only used when sign-in is required) ----
    def _viewer(self):
        """The signed-in viewer for this request, or None."""
        if self._viewer_loaded:
            return self._viewer_value
        self._viewer_loaded = True
        raw = SimpleCookie(self.headers.get("Cookie", "")).get(COOKIE)
        if raw:
            digest = hashlib.sha256(raw.value.encode()).hexdigest()
            conn = store.connect()
            try:
                row = conn.execute("SELECT plex_user_id, name, is_admin FROM sessions WHERE token_hash=? AND expires>?",
                                   (digest, int(time.time()))).fetchone()
            finally:
                conn.close()
            if row:
                self._viewer_value = {"user_id": row["plex_user_id"], "name": row["name"], "is_admin": bool(row["is_admin"])}
        return self._viewer_value

    def _cookie_flags(self):
        https = self.headers.get("X-Forwarded-Proto", "").split(",")[0].strip().lower() == "https"
        return "HttpOnly; SameSite=Lax" + ("; Secure" if https else "")

    def _create_session(self, viewer, invite_id=None):
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        conn = store.connect()
        try:
            with conn:
                conn.execute("DELETE FROM sessions WHERE expires<?", (now,))
                conn.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?,?)",
                             (hashlib.sha256(token.encode()).hexdigest(), viewer["id"], viewer["name"],
                              1 if viewer["owned"] else 0, now, now + SESSION_SECONDS, invite_id))
        finally:
            conn.close()
        if viewer["owned"] and not settings.load()["owner_verified"]:
            settings.save(owner_verified=True)  # the owner has proven sign-in works: automatic mode may activate
        return {"Set-Cookie": f"{COOKIE}={token}; Path=/; Max-Age={SESSION_SECONDS}; {self._cookie_flags()}"}

    def _end_session(self):
        raw = SimpleCookie(self.headers.get("Cookie", "")).get(COOKIE)
        if raw:
            conn = store.connect()
            try:
                with conn:
                    conn.execute("DELETE FROM sessions WHERE token_hash=?", (hashlib.sha256(raw.value.encode()).hexdigest(),))
            finally:
                conn.close()
        return {"Set-Cookie": f"{COOKIE}=; Path=/; Max-Age=0; {self._cookie_flags()}"}

    # ---- access control ----
    def _password_ok(self):
        if not config.ADMIN_PASSWORD:
            return False
        given = self.headers.get("X-Replay-Admin", "")
        return hmac.compare_digest(given.encode(), config.ADMIN_PASSWORD.encode())

    def _is_admin(self):
        v = self._viewer()
        if v and v["is_admin"]:
            return True
        if access.signin_required():
            return self._password_ok()  # recovery path; otherwise only the owner's session counts
        return None  # sign-in not required: fall back to the network/password rule

    def _require_admin(self):
        """Settings/sync changes."""
        admin = self._is_admin()
        if admin:
            return
        if access.signin_required():
            if self._viewer():
                raise ApiError(403, "Only the Plex server owner can do this.")
            raise ApiError(401, "Sign in with Plex as the server owner to do this.", "signin_required")
        if any(self.headers.get(h) for h in ("X-Forwarded-For", "Forwarded", "X-Real-IP")):
            # Behind a proxy every visitor appears to come from a private address, so the LAN rule proves nothing.
            if self._password_ok():
                return
            raise ApiError(401 if config.ADMIN_PASSWORD else 403,
                           "Settings can't be changed through a reverse proxy unless REPLAY_ADMIN_PASSWORD is set.",
                           "admin_password" if config.ADMIN_PASSWORD else None)
        try:
            ip = ipaddress.ip_address(self.client_address[0].split("%")[0])
            if getattr(ip, "ipv4_mapped", None):
                ip = ip.ipv4_mapped
            if not (ip.is_private or ip.is_loopback or ip.is_link_local):
                raise ApiError(403, "Settings can only be changed from your local network.")
        except ValueError:
            raise ApiError(403, "Settings can only be changed from your local network.")
        if config.ADMIN_PASSWORD and not self._password_ok():
            raise ApiError(401, "Admin password required", "admin_password")

    def _is_owner_view(self):
        """May this request see every account and the server details?"""
        if not access.signin_required():
            return True
        v = self._viewer()
        return bool(v and v["is_admin"]) or self._password_ok()

    def _allowed_accounts(self, accounts):
        """Accounts this viewer may see, enforcing 'each person sees only their own recap'."""
        if not access.signin_required():
            return accounts
        v = self._viewer()
        if not v:
            raise ApiError(401, "Sign in with Plex to see your recap.", "signin_required")
        if v["is_admin"] or self._password_ok():
            return accounts
        return [a for a in accounts if a["id"] == v["user_id"]]

    # ---- routing ----
    def do_HEAD(self):
        self.do_GET()

    def _dispatch(self, method):
        url = urlparse(self.path)
        path, q = url.path, parse_qs(url.query)
        try:
            if method == "GET":
                routes = {
                    "/api/years": lambda: self._years(),
                    "/api/report": lambda: self._report(q),
                    "/api/status": lambda: self._status(),
                    "/api/setup": lambda: self._setup_state(),
                    "/api/setup/pin": lambda: self._pin_check(q),
                    "/api/setup/servers": lambda: self._pin_servers(q),
                    "/api/sync": lambda: self._sync_status(),
                    "/api/auth/me": lambda: self._me(),
                    "/api/auth/pin": lambda: self._auth_pin_check(q),
                    "/api/auth/invites": lambda: self._invites_list(),
                }
                if path in routes:
                    return routes[path]()
                if path.startswith("/art/"):
                    return self._art(path)
                if path.startswith("/join/"):
                    return self._join(path[len("/join/"):])
                return self._static(path)
            # Every state-changing request needs a custom header: browsers only allow that from
            # our own pages, which blocks cross-site request forgery.
            if self.headers.get("X-Replay") is None:
                raise ApiError(403, "Missing X-Replay header")
            if path == "/api/regenerate":
                self._require_admin()
                return self._report(q, regenerate=True)
            if path == "/api/sync":
                self._require_admin()
                body = self._body()
                started = sync.start(full=bool(body.get("full")), rebuild=bool(body.get("rebuild")))
                return self._json({"started": started, **sync.status()})
            if path == "/api/setup/test":
                self._require_admin()
                return self._json(self._test_connection(self._body()))
            if path == "/api/setup/save":
                self._require_admin()
                return self._setup_save(self._body())
            if path == "/api/setup/credit":
                self._require_admin()
                return self._credit_setting(self._body())
            if path == "/api/setup/pin":
                self._require_admin()
                return self._pin_create("setup")
            if path == "/api/auth/pin":
                return self._pin_create("viewer", link=bool(self._body().get("link")))
            if path == "/api/auth/invites":
                return self._invite_create(self._body())
            if path == "/api/auth/invites/revoke":
                return self._invite_revoke(self._body())
            if path == "/api/auth/logout":
                return self._json({"signed_in": False}, extra=self._end_session())
            if path == "/api/auth/settings":
                return self._auth_settings(self._body())
            raise ApiError(404, "Not found")
        except ApiError as exc:
            self._json({"error": exc.message, "code": exc.kind}, exc.code)
        except plexapi.PlexError as exc:
            self._json({"error": str(exc)}, 400)
        except Exception:  # keep serving; log the stack for troubleshooting
            log.exception("Unhandled error for %s", self.path)
            self._json({"error": "Internal error. See the container logs."}, 500)

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    # ---- reports ----
    def _default_account(self, accounts):
        ids = {a["id"] for a in accounts}
        v = self._viewer()
        if access.signin_required() and v and not v["is_admin"] and v["user_id"] in ids:
            return v["user_id"]
        if config.DEFAULT_ACCOUNT_ID in ids:
            return config.DEFAULT_ACCOUNT_ID
        chosen = settings.load().get("account_id")
        if chosen in ids:
            return chosen
        if 1 in ids:  # the Plex server owner
            return 1
        return max(accounts, key=lambda a: a["plays"])["id"] if accounts else None

    def _years(self):
        conn = store.connect()
        try:
            names = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM accounts")}
            yrs = analytics.available_years(conn)
            accounts = []
            for acct, counter in sorted(yrs.items()):
                accounts.append({
                    "id": acct, "name": _label(acct, names.get(acct)),
                    "plays": sum(counter.values()),
                    "years": [{"year": y, "plays": c} for y, c in sorted(counter.items(), reverse=True)],
                })
            accounts = self._allowed_accounts(accounts)
            self._json({
                "accounts": accounts,
                "default_account": self._default_account(accounts),
                "last_ingest": store.get_meta(conn, "last_ingest"),
            })
        finally:
            conn.close()

    def _report(self, q, regenerate=False):
        try:
            year = int(q.get("year", [""])[0])
            account = int(q.get("account", [0])[0])
        except ValueError:
            raise ApiError(400, "year and account must be integers")
        if not 1990 <= year <= 2200:
            raise ApiError(400, "year out of range")
        if access.signin_required():
            if not self._allowed_accounts([{"id": account}]):
                raise ApiError(403, "You can only see your own recap.")
        conn = store.connect()
        try:
            text = analytics.get_or_build(conn, year, account, regenerate=regenerate)
        finally:
            conn.close()
        if text is None:
            raise ApiError(404, f"No music plays found for {year}.")
        self._send(200, text.encode(), "application/json", {"Cache-Control": "no-store"})

    def _status(self):
        if not self._is_owner_view():
            return self._json({"version": __version__})
        conn = store.connect()
        try:
            rows = conn.execute("SELECT match, COUNT(*) c FROM events GROUP BY match").fetchall()
            self._json({
                "version": __version__,
                "last_ingest": store.get_meta(conn, "last_ingest"),
                "total_plays": store.get_meta(conn, "total_events"),
                "match_breakdown": {r["match"]: r["c"] for r in rows},
                "sync": sync.status(),
                "reports": [dict(r) for r in conn.execute(
                    "SELECT year, account_id, generated_at, partial FROM reports ORDER BY year DESC")],
            })
        finally:
            conn.close()

    def _sync_status(self):
        st = sync.status()
        if not self._is_owner_view():
            st = {k: st[k] for k in ("state", "phase", "done", "total")}
        self._json(st)

    # ---- setup ----
    def _setup_state(self):
        pub = settings.public()
        out = {**pub, "access_mode": access.mode(), "require_signin": access.signin_required(),
               "version": __version__, "sync": sync.status(),
               "admin_password_required": bool(config.ADMIN_PASSWORD),
               "sync_interval_minutes": config.SYNC_INTERVAL_MINUTES}
        if not self._is_owner_view():  # don't reveal server details to ordinary viewers
            out = {"configured": pub["configured"], "require_signin": True, "version": __version__,
                   "sync": {"state": out["sync"]["state"]}}
        self._json(out)

    def _server_from_body(self, body):
        token = (body.get("token") or "").strip()
        if not token and body.get("pin"):
            with _pins_lock:
                token = (_pins.get(str(body["pin"])) or {}).get("token", "")
        if not token and body.get("use_saved"):
            token = settings.load()["plex_token"]
        if not token:
            raise ApiError(400, "Enter your Plex token, or sign in with Plex.")
        return plexapi.PlexServer(body.get("url", ""), token, settings.client_id(), bool(body.get("insecure")))

    def _credit_setting(self, body):
        """Switch between crediting the album artist and each track's own artist, then rebuild the recaps."""
        if config.CREDIT_MODE is not None:
            raise ApiError(400, "This is set by an environment variable (REPLAY_CREDIT_TRACK_ARTISTS).")
        mode = body.get("credit_mode")
        if mode not in config.CREDIT_MODES:
            raise ApiError(400, "credit_mode must be album, track or auto")
        settings.save(credit_mode=mode)
        # The next sync notices the change and rebuilds every recap, even if one is already running.
        started = sync.start()
        self._json({"credit_mode": mode, "started": started})

    def _test_connection(self, body):
        server = self._server_from_body(body)
        ident = server.identity()
        libs = server.music_sections()
        if not libs:
            raise ApiError(400, "Connected, but this server has no music library.")
        return {"ok": True, "name": server.server_name(), "version": ident["version"],
                "machine_id": ident["machine_id"], "libraries": libs,
                "accounts": [{**a, "name": _label(a["id"], a["name"])} for a in server.accounts()]}

    def _setup_save(self, body):
        server = self._server_from_body(body)
        info = self._test_connection(body)
        settings.save(plex_url=server.url, plex_token=server.token, insecure_tls=bool(body.get("insecure")),
                      source="api", account_id=body.get("account_id"), machine_id=info["machine_id"])
        sync.start(full=True)
        self._json({"saved": True, "name": info["name"]})

    def _pin_create(self, kind, link=False):
        pin = plexapi.create_pin(settings.client_id(), link_code=link)
        with _pins_lock:
            for k in [k for k, v in _pins.items() if time.time() - v["at"] > 1800]:
                del _pins[k]
            if len(_pins) >= MAX_PENDING_PINS:
                raise ApiError(429, "Too many sign-ins in progress. Try again in a few minutes.")
            _pins[str(pin["id"])] = {"kind": kind, "code": pin["code"], "token": "", "at": time.time()}
        out = {"id": pin["id"], "auth_url": pin["auth_url"]}
        if link:
            out["link_code"] = pin["link_code"]
        self._json(out)

    def _pin_entry(self, pid, kind):
        with _pins_lock:
            entry = _pins.get(pid)
        if not entry or entry["kind"] != kind:
            raise ApiError(404, "Sign-in expired. Start again.")
        return entry

    def _pin_check(self, q):  # setup flow (admin)
        self._require_admin()
        pid = q.get("id", [""])[0]
        entry = self._pin_entry(pid, "setup")
        if not entry["token"]:
            token = plexapi.check_pin(settings.client_id(), pid, entry["code"])
            if token:
                with _pins_lock:
                    entry["token"] = token
        self._json({"authorized": bool(entry["token"])})

    def _pin_servers(self, q):
        self._require_admin()
        pid = q.get("pin", [""])[0]
        with _pins_lock:
            token = (_pins.get(pid) or {}).get("token")
        if not token:
            raise ApiError(400, "Not signed in yet.")
        self._json({"servers": plexapi.list_servers(settings.client_id(), token)})

    # ---- viewer sign-in ----
    def _machine_id(self):
        s = settings.load()
        if s["machine_id"]:
            return s["machine_id"]
        if s["plex_url"] and s["plex_token"]:
            mid = sync.server_from_settings().identity()["machine_id"]
            settings.save(machine_id=mid)
            return mid
        return None

    def _me(self):
        v = self._viewer()
        self._json({"mode": access.mode(), "signin_required": access.signin_required(), "signed_in": bool(v),
                    "user": ({"name": v["name"], "is_admin": v["is_admin"]} if v else None),
                    "claim_needed": access.claim_needed(),
                    "can_enable": settings.load()["source"] == "api",
                    "locked_by_env": access.locked_by_env()})

    def _auth_pin_check(self, q):
        pid = q.get("id", [""])[0]
        entry = self._pin_entry(pid, "viewer")
        token = plexapi.check_pin(settings.client_id(), pid, entry["code"])
        if not token:
            return self._json({"signed_in": False})
        with _pins_lock:
            _pins.pop(pid, None)  # one use; the Plex token is discarded right after identifying the person
        machine_id = self._machine_id()
        if not machine_id:
            raise ApiError(400, "Sign-in needs this server connected to Plex first (Settings).")
        viewer = plexapi.identify_viewer(settings.client_id(), token, machine_id)
        if not viewer:
            raise ApiError(403, "That Plex account doesn't have access to this server.")
        cookie = self._create_session(viewer)
        self._json({"signed_in": True, "user": {"name": viewer["name"], "is_admin": viewer["owned"]}}, extra=cookie)

    def _auth_settings(self, body):
        self._require_admin()
        if access.locked_by_env():
            raise ApiError(400, "This is set by an environment variable (REPLAY_ACCESS_MODE / REPLAY_REQUIRE_SIGNIN).")
        if "access_mode" in body:
            mode = str(body["access_mode"])
        else:  # older clients: a boolean "require sign-in"
            mode = "signin" if body.get("require_signin") else "open"
        if mode not in access.MODES:
            raise ApiError(400, "access_mode must be auto, open or signin")
        if mode == "signin" and settings.load()["source"] != "api":
            raise ApiError(400, "Connect this app to your Plex server first (Settings), then try again.")
        if mode == "signin":
            v = self._viewer()
            if not (v and v["is_admin"]) and not settings.load()["owner_verified"]:
                raise ApiError(400, "Sign in with Plex as the server owner first, then turn this on. "
                                    "That proves you won't be locked out.", "owner_signin_needed")
            if not self._machine_id():
                raise ApiError(400, "Connect this app to your Plex server first (Settings).")
        settings.save(access_mode=mode)
        access._cache.clear()
        self._json({"access_mode": mode, "require_signin": access.signin_required()})

    # ---- invite links (for people without a Plex login, e.g. Plex Home profiles) ----
    def _invites_list(self):
        self._require_admin()
        conn = store.connect()
        try:
            names = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM accounts")}
            rows = conn.execute("SELECT id, account_id, label, created, last_used FROM invites WHERE revoked=0 "
                                "ORDER BY id DESC").fetchall()
        finally:
            conn.close()
        self._json({"invites": [{**dict(r), "account_name": _label(r["account_id"], names.get(r["account_id"]))}
                                for r in rows]})

    def _invite_create(self, body):
        self._require_admin()
        try:
            account = int(body.get("account_id"))
        except (TypeError, ValueError):
            raise ApiError(400, "Choose which Plex account this link opens.")
        label = str(body.get("label") or "").strip()[:60]
        conn = store.connect()
        try:
            row = conn.execute("SELECT name FROM accounts WHERE id=?", (account,)).fetchone()
            if not row:
                raise ApiError(400, "That Plex account isn't known to this server.")
            token = secrets.token_urlsafe(24)
            with conn:
                cur = conn.execute("INSERT INTO invites(token_hash, account_id, label, created) VALUES (?,?,?,?)",
                                   (hashlib.sha256(token.encode()).hexdigest(), account,
                                    label or _label(account, row["name"]), int(time.time())))
        finally:
            conn.close()
        # The link is shown once: only its hash is stored.
        self._json({"id": cur.lastrowid, "path": f"/join/{token}"})

    def _invite_revoke(self, body):
        self._require_admin()
        try:
            iid = int(body.get("id"))
        except (TypeError, ValueError):
            raise ApiError(400, "Missing invite id")
        conn = store.connect()
        try:
            with conn:
                conn.execute("UPDATE invites SET revoked=1 WHERE id=?", (iid,))
                conn.execute("DELETE FROM sessions WHERE invite_id=?", (iid,))  # signs those devices out
        finally:
            conn.close()
        self._json({"revoked": True})

    def _join(self, token):
        digest = hashlib.sha256(token.encode()).hexdigest()
        conn = store.connect()
        try:
            row = conn.execute("SELECT id, account_id, label FROM invites WHERE token_hash=? AND revoked=0",
                               (digest,)).fetchone()
            if row:
                with conn:
                    conn.execute("UPDATE invites SET last_used=? WHERE id=?", (int(time.time()), row["id"]))
        finally:
            conn.close()
        if not row:
            return self._send(404, b"This link is no longer valid. Ask the server owner for a new one.")
        cookie = self._create_session({"id": row["account_id"], "name": row["label"] or f"Account {row['account_id']}",
                                       "owned": False}, invite_id=row["id"])
        self._send(302, b"", extra={"Location": "/", **cookie, "Cache-Control": "no-store"})

    # ---- artwork ----
    def _art(self, path):
        parts = path.split("/")  # ['', 'art', kind, key]
        if len(parts) != 4:
            raise ApiError(404, "Not found")
        kind, key = parts[2], unquote(parts[3])
        if kind not in ("artist", "album") or not KEY_RE.match(key):
            raise ApiError(404, "Not found")
        try:
            width = int(parse_qs(urlparse(self.path).query).get("w", ["0"])[0])
        except ValueError:
            width = 0
        conn = store.connect()
        try:
            img = artwork.get(conn, kind, key, width)
        finally:
            conn.close()
        if not img:
            return self._send(404, b"no artwork", extra={"Cache-Control": "max-age=300"})
        self._send(200, img.read_bytes(), artwork.content_type(img), {"Cache-Control": "public, max-age=604800"})

    # ---- static front-end ----
    def _static(self, path):
        rel = "index.html" if path in ("/", "") else unquote(path).lstrip("/")
        root = config.WEB_DIR.resolve()
        target = (root / rel).resolve()
        try:
            target.relative_to(root)
        except ValueError:
            raise ApiError(404, "Not found")
        if not target.is_file():
            raise ApiError(404, "Not found")
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        self._send(200, target.read_bytes(), ctype, {"Cache-Control": "no-cache"})


def serve():
    try:
        config.DATA_DIR.mkdir(parents=True, exist_ok=True)
        probe = config.DATA_DIR / ".write-test"
        probe.write_text("ok")
        probe.unlink()
    except OSError as exc:
        raise SystemExit(
            f"Cannot write to the data folder {config.DATA_DIR} ({exc.strerror}). "
            "Create the host folder first (`mkdir -p data`) and make sure PUID/PGID in .env match its owner "
            "(`ls -ln data`)."
        )
    store.connect().close()  # make sure the schema exists
    sync.start_scheduler()
    httpd = ThreadingHTTPServer((config.HOST, config.PORT), Handler)
    log.info("RePlay %s listening on %s:%s", __version__, config.HOST, config.PORT)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
