# RePlay

Your year in music, replayed. RePlay turns your Plex listening history into a swipeable, story-style recap: your top artists, tracks and albums, genres and decades, listening habits, discoveries and more. Pick any year, on your phone or computer.

* **Music only.** Films and TV are never read or shown.
* **Self-hosted and private.** It runs on your own machine and only talks to your own Plex server.
* **Read-only.** It never changes anything in Plex.
* **Works with Plex.** Any Plex Media Server (Docker, NAS, Windows, Linux or macOS), through the standard Plex HTTP API.

> RePlay is an independent project. It is not affiliated with, endorsed by or sponsored by Plex, Spotify or Apple.

## Quick start (about 5 minutes)
You need Docker with Compose, and a Plex server with a music library that has some listening history.

```bash
git clone git@github.com:takuhii/replay-music.git
cd replay-music
mkdir -p data          # your recaps and settings live here
docker compose up -d --build
```

(If your user ID isn't 1000, copy `.env.example` to `.env` and set `PUID`/`PGID` from `id` first.)

Then open **http://\<this-machine\>:8765** in a browser (for example `http://192.168.1.20:8765`).

1. Choose **Sign in with Plex** and approve the sign-in in the window that opens, then pick your server. Prefer not to sign in? Choose **Enter server address & token** instead (see below).
2. Pick whose recap should open first, then **Start importing**.
3. Wait while your history is read. A big library can take a few minutes the first time. After that, new plays sync automatically every hour.
4. Pick a year and tap through your recap.

That is it. No cron jobs, no database access, no scripts.

### Or use the published image (no cloning, no building)
Save this as `docker-compose.yml` in an empty folder, then run `mkdir data && docker compose up -d`:

```yaml
services:
  replay:
    image: ghcr.io/takuhii/replay-music:latest
    container_name: replay-music
    restart: unless-stopped
    user: "1000:1000"          # your user id: run `id`
    environment:
      TZ: Europe/London        # your time zone
    ports:
      - "8765:8765"            # home network only: never port-forward this
    volumes:
      - ./data:/data
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
```

Images are published for `amd64`, `arm64` (Raspberry Pi 4/5) and `armv7`. Update with `docker compose pull && docker compose up -d`.

### Finding your server address and token (manual option)
* **Address:** `http://<server-ip>:32400`. If Plex runs on the same machine as Docker, use the machine's LAN IP, not `localhost` (inside a container `localhost` is the container itself).
* **Token:** see the Plex support article, [Finding an authentication token](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/).  Use the token of the Plex account that owns the server so every account's history is visible.

You can also skip the setup screen by setting `PLEX_URL` and `PLEX_TOKEN` in `docker-compose.yml`.

## Using it
* **Navigate:** tap right/left, swipe, or use the arrow keys. The recap plays on its own: each slide moves on after a few seconds, and longer lists stay up for longer. Scrolling a list gives you more time. Press and hold (or press Space) to pause. The last slide waits for you.
* **Menu (top left):** jump to a section, replay, switch year, share, see how the numbers were made, and switch **Effects** between full and lite.
* **Share your year:** on the last slide (or from the menu), **Share my year** makes a one-page image of your top artists, top tracks and totals, sized for phone stories. Where your browser supports it (most phones) it opens the share sheet; otherwise it saves a PNG. It is drawn in your browser, shows no account name or server address, and nothing is sent anywhere until you post it yourself.
* **Smoother animations:** if the recap stutters on an older computer, RePlay notices and switches to lite effects by itself. You can also choose **Effects: lite** in the menu, or open the page with `?lite=1` (and `?lite=0` to go back).
* **Accounts:** if several Plex accounts have listening history, switch between them on the home screen.
* **Years:** the current year is a "year to date" recap, clearly marked. Recaps are rebuilt automatically when new plays arrive, when the names or details of music you have played change in Plex (for example a corrected artist), and when you change the credit setting below. You can also re-sync from **Settings** any time.
* **Next year:** nothing to do. A new year appears on its own once it has plays.

## Everyone signs in with their own Plex account
If several people listen on your server, RePlay can give each of them a private recap. It's **automatic**: there's nothing to configure.

1. Open the app and, when the banner says so, **sign in as the Plex server owner once**. That proves sign-in works, so you can't be locked out.
2. From then on, **anyone who opens the app signs in with Plex** and sees only the recap for their own account. You, as owner, still see everyone's and keep Settings. Single-user servers stay open with no sign-in at all.
3. People who can't open a pop-up (phones, TVs, kiosks) choose **Use a link code instead** and enter a short code at plex.tv/link.

### People without a Plex login (Plex Home profiles, kids, guests)
In **Settings → Personal links** the owner can create a private link for any account. Opening it signs that device in as that account only. Links are shown once, stored only as a hash, and can be revoked at any time, which signs those devices out immediately. Treat a link like a password.

### Choosing how it behaves
**Settings → Who can see recaps**:

| Mode | What happens |
|---|---|
| **Automatic** (default) | Sign-in switches on once the owner has signed in and 2+ accounts have history. |
| **Everyone sees everything** | No sign-in. Anyone on your network can open any account's recap. |
| **Always require sign-in** | Everyone signs in, even on a single-user server. |

Set `REPLAY_ACCESS_MODE=auto|open|signin` to fix the mode from your compose file (this also locks the setting in the UI, and is the way back in if you ever get stuck).

### How it works and what it keeps
Plex tells the app who signed in and whether they use your server. Their Plex user ID is the account ID Plex uses in play history, so the app shows exactly that account. A session cookie lasts 30 days. **Plex tokens of viewers are never stored.** Signing out ends the session. A Plex account with no access to your server is refused.

Needs the Plex connection (the normal setup), not the optional database mode.

## Updating

```bash
git pull
docker compose up -d --build
```

Your data lives in `./data` and is kept across updates.

## Configuration
Everything works with defaults. Set these in `.env` (see `.env.example`) or under `environment:` in `docker-compose.yml`.

| Variable | Default | Meaning |
|---|---|---|
| `TZ` | `UTC` | Time zone for months, days and hours. Set yours, e.g. `Europe/London`. |
| `REPLAY_BIND` / `REPLAY_PORT` | `0.0.0.0` / `8765` | Address and port to publish. |
| `PLEX_URL`, `PLEX_TOKEN` | not set | Connect without the setup screen. |
| `REPLAY_ADMIN_PASSWORD` | not set | Require this password to change settings or trigger syncs. |
| `REPLAY_ACCESS_MODE` | not set | `auto`, `open` or `signin`. Overrides the Settings choice. |
| `REPLAY_HIDE_ACCOUNT_NAMES` | `false` | Show "Account 123" instead of Plex usernames. |
| `SYNC_INTERVAL_MINUTES` | `60` | Automatic sync interval. `0` turns it off. |
| `DEFAULT_ACCOUNT_ID` | automatic | Plex account shown first (automatic = server owner). |
| `LONGFORM_MINUTES` | `20` | Tracks at least this long count as mixes/sets and are kept out of track rankings. |
| `SESSION_GAP_MINUTES` | `30` | Quiet time that starts a new listening session. |
| `REPLAY_VARIOUS_ALIASES` | not set | Extra comma-separated names to treat as "Various Artists". |
| `REPLAY_CREDIT_TRACK_ARTISTS` | not set | Who compilation and DJ-mix plays are credited to: `false` = the album's artist, `true` = each track's own artist, `auto` = the album's artist when you listen through, track artists when you pick tracks. Unset = use the Settings screen. |
| `PUID` / `PGID` | `1000` | User/group that owns `./data`. |

## Privacy and security
* Unless per-person sign-in is active ([how it works](#everyone-signs-in-with-their-own-plex-account)), the app has **no login**: anyone who can open the page can see everyone's listening history. Either way, run it on your home network only and **do not port-forward it** or put it on the public internet.
* State-changing requests need a custom header, which blocks cross-site request forgery. Session cookies are `HttpOnly` and `SameSite=Lax`.
* Changing settings and syncing is only allowed from private network addresses (or, with sign-in on, the owner). Set `REPLAY_ADMIN_PASSWORD` if other people share your network.
* Your Plex token is stored in `data/settings.json` (permissions `600`) and is never sent to the browser. Sign-in uses the official Plex sign-in page, so the app never sees your Plex password.
* Network requests: your Plex server (to read history, library and artwork) and, only while you use "Sign in with Plex", plex.tv. Nothing else. No analytics, no external fonts, scripts or CDNs.
* The container runs as a non-root user with a read-only filesystem and no extra capabilities.
* "Hide account names" is useful before sharing screenshots. The **Share my year** image is created in your browser and never includes your account name, Plex username or server address.
* **Strongly recommended:** set `REPLAY_ADMIN_PASSWORD` if anyone else uses your network. Until the owner has signed in once or a password is set, the first person to open the page could change the Plex connection.
* The app speaks plain HTTP. If you want HTTPS (for example for remote access over a VPN), put it behind a reverse proxy that terminates TLS and sets `X-Forwarded-For` and `X-Forwarded-Proto`. Settings changes through a proxy always require the owner's Plex sign-in or `REPLAY_ADMIN_PASSWORD`, and session cookies are marked `Secure` automatically.
* Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## How the numbers are calculated
* A **play** is a completed-track record from Plex. Repeat plays count every time.
* Plex does not record how long you actually listened, so partial plays cannot be seen directly. **Listening time** is the track length, capped when a play follows the previous one sooner than the track could have played in full.
* **Duplicates** (the same track by the same account within 30 seconds) count once.
* **Long mixes and DJ sets** (20+ minutes by default) count toward plays and time, get their own "Marathons" slide, and are kept out of Top tracks.
* Plays of tracks that have since been removed from Plex are kept, with an **estimated** length.
* Albums by "Various Artists" credit the **real track artist** from Plex metadata. DJ mixes and other compilations
  filed under the person who put them together (say, a DJ) are credited to that person by default. In
  **Settings → Credit plays on compilations and mixes to** you can choose:
  * *The album's artist* (default): a DJ mix counts for the DJ.
  * *Each track's artist*: every track counts for the artist who made it.
  * *Automatic*: a mix or compilation you listen to **through** counts for whoever put it together, while tracks you
    **pick out** count for their own artists. A run of back-to-back plays from one album counts as a listen-through
    when it covers at least 60% of the album's tracks (and at least 5, or the whole album if it is shorter). Plays
    with another album in between, or more than an hour apart, start a new run. Only albums with three or more
    different track artists are affected.

  A track with several credited artists ("A; B" or "A feat. B") counts for the first. Tracks with no artist of
  their own stay with the album's artist, and your recaps are rebuilt when you switch.
* **Genres** come from Plex metadata only. Nothing is invented or fetched from elsewhere.
* **"New" artists** means first played in that year within the history Plex has kept, and the app says so.
* **Suggestions** (the "Next up" slide) use only your own library and top genres, and are labelled as suggestions, not statistics.

Each recap ends with a "Behind the numbers" slide showing these counts for that year.

## Troubleshooting
| Problem | What to try |
|---|---|
| "Could not reach Plex" | Use the server's LAN IP and port `32400`. Inside Docker, `localhost` won't work. |
| "Plex rejected the token" | Use the server owner's token, or sign in with Plex instead. |
| Sign-in window did nothing | Allow pop-ups for this page, or use the manual address and token option. |
| HTTPS certificate error | Use `http://` on your LAN, or tick "Allow a self-signed HTTPS certificate". |
| No years listed | The first sync may still be running. Open **Settings** to check progress. |
| Plays missing | Plex only keeps history from when it started recording. Try **Settings → Full re-sync**. |
| Wrong times of day | Set `TZ` and restart, then **Full re-sync**. |
| Letter tiles instead of artwork | Plex has no artwork for that item, or the server was unreachable. It retries. |
| A recap shows an old or wrong name | Correct it in Plex. The next sync (hourly, or **Settings → Sync now**) notices and rebuilds your recaps. |
| A DJ mix or compilation is credited to the wrong artist | Pick a different option under **Settings → Credit plays on compilations and mixes to**. See [How the numbers are calculated](#how-the-numbers-are-calculated). |
| Animations are choppy | Menu → **Effects: lite**, or add `?lite=1` to the address. |
| Can't open from my phone | Same Wi-Fi/LAN? `REPLAY_BIND` not `127.0.0.1`? Check `docker compose ps`. |

Logs: `docker compose logs -f replay`. Status: `http://<host>:8765/api/status`.

To see how plays were matched and who they were credited to, there are two read-only scripts in `scripts/`. They change nothing. Copy one next to your `docker-compose.yml` and run it from there:
```bash
docker compose exec -T replay python - < audit-artists.py              # plays still sitting under "Various Artists"
docker compose exec -T replay python - "Song title" < audit-track.py   # how one song's plays were matched and credited
```

Command line (inside the container):
```bash
docker compose exec replay python -m replay sync --full        # re-read everything from Plex
docker compose exec replay python -m replay report --all       # regenerate every recap
docker compose exec replay python -m replay status
```

## Advanced: database source
Linux users with Plex on the same machine can read the Plex database instead of using the API. It's optional and documented in [docs/database-source.md](docs/database-source.md).

## Development
```bash
python -m unittest discover -s tests -v     # uses synthetic data and a mock Plex server
REPLAY_DATA_DIR=./data TZ=UTC python -m replay serve
```

The app is plain Python (standard library only) and plain HTML/CSS/JS, with no build step. Maintainers: see [docs/releasing.md](docs/releasing.md) for publishing a new image.

## Trademarks
Plex and Plex Media Server are trademarks of Plex, Inc. RePlay uses these names only to describe compatibility and is not affiliated with or endorsed by Plex. It uses no Plex logos or artwork. Spotify and Apple Music are trademarks of their respective owners.

## Licence
MIT. See [LICENSE](LICENSE).
