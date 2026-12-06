/* RePlay front-end. No dependencies, no build step, no external requests. */
(() => {
  "use strict";

  const app = document.getElementById("app");
  // Hide artwork that fails to load so the letter tile shows through (no inline handlers: the CSP forbids them).
  app.addEventListener("error", (e) => { if (e.target && e.target.tagName === "IMG") e.target.remove(); }, true);
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const NF = new Intl.NumberFormat("en-GB");
  const state = { meta: null, account: null, year: null, report: null, slides: [], idx: 0, paused: reduceMotion, timer: null, t0: 0, elapsed: 0 };

  /* ---------------- lite effects ---------------- */
  // Heavy visual effects are switched off on machines that can't keep up. Auto-detected once
  // (see watchFrameRate), or chosen from the menu, or forced with ?lite=1 / ?lite=0 in the address.
  const LITE_KEY = "replayLite";
  const litePref = {
    get: () => { try { return localStorage.getItem(LITE_KEY); } catch { return null; } },
    set: (v) => { try { localStorage.setItem(LITE_KEY, v); } catch { /* private mode: just don't remember it */ } },
  };
  const isLite = () => document.documentElement.classList.contains("lite");
  const setLite = (on, remember) => {
    document.documentElement.classList.toggle("lite", on);
    if (remember) litePref.set(on ? "1" : "0");
  };
  {
    const q = new URLSearchParams(location.search).get("lite");
    if (q === "1" || q === "0") setLite(q === "1", true);
    else if (litePref.get() === "1") setLite(true, false);
  }

  /* ---------------- helpers ---------------- */
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => NF.format(Math.round(n));
  const hrs = (ms) => ms / 3600000;
  const fmtHours = (ms) => { const h = hrs(ms); return h >= 100 ? fmt(h) : (Math.round(h * 10) / 10).toString(); };
  const fmtDur = (ms) => { const m = Math.round(ms / 60000); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };
  const hourLabel = (h) => `${h % 12 === 0 ? 12 : h % 12}${h < 12 ? "am" : "pm"}`;
  const dateLabel = (iso) => new Date(iso + (iso.length === 10 ? "T12:00:00" : "")).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
  const shortDate = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); };
  const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;

  function art(kind, key, name, cls = "") {
    const initial = esc((name || "?").trim().charAt(0).toUpperCase());
    const w = /hero-art/.test(cls) ? 480 : 160;
    const src = key ? `/art/${kind}/${encodeURIComponent(key)}?w=${w}` : "";
    return `<div class="art ${cls}" style="--h:${hash(name || key || "x") % 360}"><span>${initial}</span>${src ? `<img loading="lazy" decoding="async" alt="" src="${src}">` : ""}</div>`;
  }
  const artistArt = (e, cls) => art("artist", e.key ?? e.artist_key, e.name, cls);
  const albumArt = (key, name, cls) => art("album", key, name, cls);
  // Tracks have no artwork of their own in Plex, so they use their album's cover.
  const trackArt = (t, cls) => albumArt(t.album_key, t.album || t.name, cls);

  async function api(path, opts = {}, retried = false) {
    const headers = { "X-Replay": "1", ...(opts.headers || {}) };
    if (opts.body) headers["Content-Type"] = "application/json";
    const pw = sessionStorage.getItem("replayAdmin");
    if (pw) headers["X-Replay-Admin"] = pw;
    const res = await fetch(path, { ...opts, headers });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401 && body.code === "admin_password" && !retried) {
      const entered = window.prompt("Admin password for RePlay:");
      if (entered) { sessionStorage.setItem("replayAdmin", entered); return api(path, opts, true); }
    }
    if (res.status === 401 && body.code === "signin_required" && window.__onSignin) window.__onSignin();
    if (!res.ok) {
      const err = new Error(body.error || `Request failed (${res.status})`);
      err.signin = body.code === "signin_required";
      throw err;
    }
    return body;
  }

  /* ---------------- themes ---------------- */
  const THEMES = {
    violet: ["#240a5e", "#6d28d9", "#ff5fa2", "#c6f432"],
    lime: ["#022c22", "#0f766e", "#a3e635", "#f0fdf4"],
    coral: ["#3b0a2a", "#db2777", "#fb923c", "#fde047"],
    ocean: ["#041a4d", "#1d4ed8", "#22d3ee", "#c6f432"],
    sun: ["#431407", "#ea580c", "#facc15", "#fff7ed"],
    night: ["#0a0a2e", "#3730a3", "#a78bfa", "#f0abfc"],
    rose: ["#4c0519", "#e11d48", "#fda4af", "#fef08a"],
    teal: ["#042f2e", "#0891b2", "#a7f3d0", "#fde047"],
  };
  const themeStyle = (name) => { const t = THEMES[name]; return `--c1:${t[0]};--c2:${t[1]};--c3:${t[2]};--ac:${t[3]}`; };

  /* ---------------- slide builders ---------------- */
  // Each builder returns null when the data is missing, so no empty/misleading slide is ever shown.
  // A slide: { id, section, theme, hold?, ms?, html, after? }. hold = never moves on by itself (the finale only).
  function buildSlides(r) {
    const y = r.meta.year;
    const N = r.numbers;
    const T = r.top;
    const I = r.identity;
    const H = r.habits;
    const L = r.loyalty;
    const D = r.discoveries;
    const S = [];
    const add = (s) => s && S.push(s);

    /* --- intro --- */
    const covers = [];
    const seen = new Set();
    [...T.albums.map((a) => [a.key, a.name]), ...T.tracks.map((t) => [t.album_key, t.album])].forEach(([k, n]) => {
      if (k && !seen.has(k) && covers.length < 9) { seen.add(k); covers.push([k, n]); }
    });
    add({
      id: "intro", section: "Intro", theme: "violet", ms: 6500,
      html: `${covers.length >= 4 ? `<div class="mosaic">${covers.map(([k, n]) => albumArt(k, n)).join("")}</div>` : ""}
        <p class="kicker rise">${r.meta.partial ? "Year to date" : "RePlay"}</p>
        <h1 class="huge rise" style="--d:.15s">Your<br>${y},<br><span class="hl">in music.</span></h1>
        <p class="sub rise" style="--d:.5s">${esc(r.meta.label)}</p>
        <p class="hint">Tap to continue</p>`,
    });

    /* --- numbers --- */
    add({
      id: "plays", section: "Your year in numbers", theme: "ocean",
      html: `<p class="kicker rise">You played</p>
        <p class="huge num rise" style="--d:.15s"><span data-count="${N.plays}">0</span></p>
        <p class="big rise" style="--d:.35s">tracks.</p>
        <p class="sub rise" style="--d:.6s">That's ${fmt(N.avg_plays_per_active_day)} on every day you listened, and you listened on ${fmt(N.active_days)} ${N.active_days === 1 ? "day" : "days"}.</p>`,
    });
    add({
      id: "time", section: "Your year in numbers", theme: "coral",
      html: `<p class="kicker rise">You spent</p>
        <p class="huge num rise" style="--d:.15s"><span data-count="${fmtHours(N.ms).replace(/,/g, "")}" data-dec="${N.hours >= 100 ? 0 : 1}">0</span></p>
        <p class="big rise" style="--d:.35s">hours listening.</p>
        <p class="sub rise" style="--d:.6s">${N.days_equivalent >= 1 ? `That's ${N.days_equivalent} full days of nonstop music. ` : ""}On an average listening day you spent ${fmtDur(N.avg_minutes_per_active_day * 60000)} with your music.</p>`,
    });
    add({
      id: "variety", section: "Your year in numbers", theme: "lime",
      html: `<p class="kicker rise">The shape of your year</p>
        <h2 class="big rise" style="--d:.1s">A whole lot of <span class="hl">variety.</span></h2>
        <div class="tiles">
          <div class="tile pop" style="--d:.3s"><b class="num" data-count="${N.unique_tracks}">0</b><span>different tracks</span></div>
          <div class="tile pop" style="--d:.4s"><b class="num" data-count="${N.unique_artists}">0</b><span>different artists</span></div>
          <div class="tile pop" style="--d:.5s"><b class="num" data-count="${N.unique_albums}">0</b><span>different albums</span></div>
          ${N.sessions ? `<div class="tile pop" style="--d:.6s"><b>${fmtDur(N.sessions.avg_ms)}</b><span>average listening session</span></div>`
            : `<div class="tile pop" style="--d:.6s"><b class="num" data-count="${N.active_days}">0</b><span>days with music</span></div>`}
        </div>
        ${N.sessions ? `<p class="sm rise" style="--d:.9s;margin-top:14px">${fmt(N.sessions.count)} sessions, where a new one starts after ${N.sessions.gap_minutes} quiet minutes. Longest: ${fmtDur(N.sessions.longest_ms)} on ${esc(dateLabel(N.sessions.longest_date))}.</p>` : ""}`,
    });

    /* --- top music --- */
    const ta = T.artist;
    add({
      id: "top-artist", section: "Your top music", theme: "violet", ms: 9500,
      html: `<p class="kicker rise center" style="text-align:center">Your most-played artist was…</p>
        <div class="pop" style="--d:1.5s">${artistArt(ta, "hero-art round")}</div>
        <h2 class="big rise center" style="--d:2s;text-align:center;margin-top:1.2rem">${esc(ta.name)}</h2>
        <p class="sub rise" style="--d:2.4s;text-align:center">${fmt(ta.plays)} plays · ${fmtHours(ta.ms)} hours${ta.tracks > 1 ? ` · ${fmt(ta.tracks)} different tracks` : ""}</p>
        <p class="sm rise" style="--d:2.7s;text-align:center;margin-top:6px">${ta.share}% of everything you played${ta.months ? `, across ${ta.months} ${ta.months === 1 ? "month" : "months"}` : ""}.</p>`,
    });
    if (T.track) {
      const tt = T.track;
      add({
        id: "top-track", section: "Your top music", theme: "coral", ms: 9000,
        html: `<p class="kicker rise" style="text-align:center">You couldn't stop listening to…</p>
          <div class="pop" style="--d:1.2s">${trackArt(tt, "hero-art")}</div>
          <h2 class="big rise" style="--d:1.7s;text-align:center;margin-top:1.2rem">${esc(tt.name)}</h2>
          <p class="mid rise hl" style="--d:1.9s;text-align:center;margin-top:.4rem">${esc(tt.artist)}</p>
          <p class="sub rise" style="--d:2.3s;text-align:center">${fmt(tt.plays)} plays${tt.days > 1 ? `, on ${fmt(tt.days)} different days` : ""}.</p>`,
      });
    }
    if (T.album) {
      const al = T.album;
      add({
        id: "top-album", section: "Your top music", theme: "ocean", ms: 9000,
        html: `<p class="kicker rise" style="text-align:center">Your most-played album</p>
          <div class="pop" style="--d:.3s">${albumArt(al.key, al.name, "hero-art")}</div>
          <h2 class="big rise" style="--d:.8s;text-align:center;margin-top:1.2rem;font-size:clamp(1.8rem,9vw,2.8rem)">${esc(al.name)}</h2>
          <p class="mid rise hl" style="--d:1s;text-align:center;margin-top:.4rem">${esc(al.artist)}</p>
          <p class="sub rise" style="--d:1.3s;text-align:center">${fmt(al.plays)} plays across ${plural(al.tracks, "track", "tracks")} · ${fmtHours(al.ms)} hours</p>`,
      });
    }
    const top5 = T.artists.slice(0, 5);
    if (top5.length >= 3) {
      add({
        id: "top5", section: "Your top music", theme: "night", ms: 11000,
        html: `<p class="kicker rise">Your top ${top5.length} artists</p>
          <div class="list">${top5.map((a, i) => `
            <div class="row big-row rise" style="--d:${0.2 + i * 0.35}s">
              <div class="rk">${i + 1}</div>${artistArt(a, "round")}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div><div class="s">${fmtHours(a.ms)} hours</div></div>
              <div class="v num">${fmt(a.plays)}<small>plays</small></div></div>`).join("")}</div>`,
      });
    }
    if (T.artists.length >= 6) {
      const max = T.artists[0].plays;
      add({
        id: "top10", section: "Your top music", theme: "teal", scroll: true,
        html: `<p class="kicker rise">Top 10 artists, by plays</p>
          <div class="scrollbox"><div class="list">${T.artists.map((a, i) => `
            <div class="row rise" style="--d:${0.1 + i * 0.07}s">
              <div class="rk">${i + 1}</div>${artistArt(a, "round")}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div>
                <div class="bar"><i style="--w:${(a.plays / max) * 100};--d:${0.3 + i * 0.07}s"></i></div></div>
              <div class="v num">${fmt(a.plays)}<small>plays</small></div></div>`).join("")}</div></div>`,
      });
      const maxMs = T.artists_by_time[0].ms;
      const byPlaysRank = new Map(T.artists.map((a, i) => [a.key, i + 1]));
      add({
        id: "top10-time", section: "Your top music", theme: "sun", scroll: true,
        html: `<p class="kicker rise">Ranked by time instead</p>
          <h2 class="mid rise" style="--d:.1s">Who you actually <span class="hl">spent time</span> with.</h2>
          <div class="scrollbox"><div class="list">${T.artists_by_time.map((a, i) => {
            const was = byPlaysRank.get(a.key);
            const note = was ? (was === i + 1 ? "same rank by plays" : `#${was} by plays`) : "outside top 10 by plays";
            return `<div class="row rise" style="--d:${0.2 + i * 0.07}s">
              <div class="rk">${i + 1}</div>${artistArt(a, "round")}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div><div class="s">${note}</div>
                <div class="bar"><i style="--w:${(a.ms / maxMs) * 100};--d:${0.4 + i * 0.07}s"></i></div></div>
              <div class="v num">${fmtHours(a.ms)}<small>hours</small></div></div>`; }).join("")}</div></div>`,
      });
    }
    if (T.tracks.length >= 5) {
      add({
        id: "top-tracks", section: "Your top music", theme: "rose", scroll: true,
        html: `<p class="kicker rise">Your soundtrack of ${y}</p>
          <h2 class="mid rise" style="--d:.1s">Your top ${T.tracks.length} tracks</h2>
          <div class="scrollbox"><div class="list">${T.tracks.map((t, i) => `
            <div class="row rise" style="--d:${0.15 + Math.min(i, 8) * 0.06}s">
              <div class="rk">${i + 1}</div>${trackArt(t)}
              <div class="tx"><div class="t trunc">${esc(t.name)}</div><div class="s trunc">${esc(t.artist)}</div></div>
              <div class="v num">${fmt(t.plays)}<small>plays</small></div></div>`).join("")}</div></div>`,
      });
    }
    if (T.albums.length >= 4) {
      add({
        id: "top-albums", section: "Your top music", theme: "violet", scroll: true,
        html: `<p class="kicker rise">Albums on repeat</p>
          <h2 class="mid rise" style="--d:.1s">Your top ${T.albums.length} albums</h2>
          <div class="scrollbox"><div class="list">${T.albums.map((a, i) => `
            <div class="row rise" style="--d:${0.15 + i * 0.07}s">
              <div class="rk">${i + 1}</div>${albumArt(a.key, a.name)}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div><div class="s trunc">${esc(a.artist)}</div></div>
              <div class="v num">${fmt(a.plays)}<small>plays</small></div></div>`).join("")}</div></div>`,
      });
    }

    /* --- identity --- */
    if (I.genres && I.genres.top.length >= 3) {
      const g = I.genres.top; const max = g[0].share;
      add({
        id: "genres", section: "Your musical identity", theme: "night", ms: 10000,
        html: `<p class="kicker rise">Your sound</p>
          <h2 class="big rise" style="--d:.1s"><span class="hl">${esc(g[0].name)}</span> ruled your year.</h2>
          <div class="list">${g.slice(0, 6).map((x, i) => `
            <div class="rise" style="--d:${0.3 + i * 0.12}s">
              <div style="display:flex;justify-content:space-between;font-weight:800"><span>${esc(x.name)}</span><span class="num">${x.share}%</span></div>
              <div class="bar"><i style="--w:${(x.share / max) * 100};--d:${0.5 + i * 0.12}s"></i></div></div>`).join("")}</div>
          <p class="sm rise" style="--d:1.4s;margin-top:14px">Genres come from Plex metadata and cover ${I.genres.coverage}% of your plays. Nothing was added from outside sources.</p>`,
      });
    }
    if (I.decades && I.decades.items.length >= 2) {
      const items = I.decades.items; const max = Math.max(...items.map((d) => d.share));
      const fav = I.decades.favourite;
      add({
        id: "decades", section: "Your musical identity", theme: "sun", ms: 9500,
        html: `<p class="kicker rise">Your favourite musical decade</p>
          <h2 class="huge rise hl" style="--d:.1s">The ${fav}s</h2>
          <p class="sub rise" style="--d:.3s">${items.find((d) => d.decade === fav).share}% of your plays came from music released in the ${fav}s.</p>
          <div class="cols">${items.map((d, i) => `<div class="c ${d.decade === fav ? "peak" : ""}"><i style="--h:${Math.max((d.share / max) * 88, 3)};--d:${0.4 + i * 0.1}s"></i><small>${String(d.decade).slice(2)}s</small></div>`).join("")}</div>
          <p class="sm rise" style="--d:1.4s;margin-top:12px">Based on the release year of ${I.decades.coverage}% of your plays.</p>`,
      });
    }
    const dv = I.diversity;
    add({
      id: "diversity", section: "Your musical identity", theme: "teal", ms: 9500,
      html: `<p class="kicker rise">Artist diversity</p>
        <h2 class="big rise" style="--d:.1s">You explored <span class="hl">${fmt(dv.unique_artists)}</span> artists.</h2>
        <div class="ring pop" style="--d:.4s"><svg viewBox="0 0 200 200"><circle class="tr" cx="100" cy="100" r="80"/><circle class="fg" cx="100" cy="100" r="80" style="--off:${502 * (1 - Math.min(dv.top5_share, 100) / 100)}"/></svg>
          <div class="in"><div><b class="num">${dv.top5_share}%</b><span>of plays went to<br>your top 5 artists</span></div></div></div>
        <p class="sub rise" style="--d:1s;text-align:center">${esc(dv.label)}.</p>
        <p class="sm rise" style="--d:1.2s;text-align:center;margin-top:8px">It's like listening to about ${fmt(dv.effective_artists)} artists equally.</p>`,
    });
    const P = I.personality;
    add({
      id: "personality", section: "Your musical identity", theme: "coral", ms: 10000,
      html: `<p class="kicker rise">Your listening personality</p>
        <h2 class="huge rise hl" style="--d:.8s;font-size:clamp(2.8rem,14vw,4.6rem)">${esc(P.title)}</h2>
        <p class="mid rise" style="--d:1.3s;margin-top:1rem">${esc(P.blurb)}</p>
        <div style="margin-top:1.2rem">${P.evidence.map((e, i) => `<span class="pill rise" style="--d:${1.6 + i * 0.2}s">${esc(e)}</span>`).join("")}</div>
        ${P.also.length ? `<p class="sm rise" style="--d:2.2s;margin-top:14px">Also a bit of ${P.also.map((a) => esc(a)).join(" and ")}.</p>` : ""}`,
    });

    /* --- habits --- */
    const mMax = Math.max(...H.months.map((m) => m.plays), 1);
    add({
      id: "months", section: "Your listening habits", theme: "ocean", ms: 9500,
      html: `<p class="kicker rise">Your year, month by month</p>
        <h2 class="big rise" style="--d:.1s"><span class="hl">${esc(H.peak_month)}</span> was your month.</h2>
        <p class="sub rise" style="--d:.3s">${fmt(H.peak_month_plays)} plays, more than any other month.</p>
        <div class="cols">${H.months.map((m, i) => `<div class="c ${m.month === H.peak_month ? "peak" : ""}"><i style="--h:${Math.max((m.plays / mMax) * 88, m.plays ? 3 : 0)};--d:${0.4 + i * 0.07}s"></i><small>${m.month.slice(0, 1)}</small></div>`).join("")}</div>`,
    });
    const dMax = Math.max(...H.days.map((d) => d.plays), 1);
    add({
      id: "days", section: "Your listening habits", theme: "lime", ms: 9000,
      html: `<p class="kicker rise">Your favourite day to listen</p>
        <h2 class="huge rise hl" style="--d:.1s;font-size:clamp(3rem,15vw,5rem)">${esc(H.fav_day)}s</h2>
        <p class="sub rise" style="--d:.3s">${fmt(H.fav_day_plays)} plays on ${esc(H.fav_day)}s. ${H.weekend_share >= 35 ? "You're a weekend listener." : H.weekend_share <= 18 ? "Your listening happens mostly on weekdays." : ""}</p>
        <div class="cols">${H.days.map((d, i) => `<div class="c ${d.day === H.fav_day ? "peak" : ""}"><i style="--h:${Math.max((d.plays / dMax) * 88, d.plays ? 3 : 0)};--d:${0.4 + i * 0.08}s"></i><small>${d.day.slice(0, 3)}</small></div>`).join("")}</div>`,
    });
    const hMax = Math.max(...H.hours, 1);
    const seg = H.hours.map((v, h) => {
      const a0 = (h / 24) * 2 * Math.PI - Math.PI / 2, a1 = ((h + 0.86) / 24) * 2 * Math.PI - Math.PI / 2;
      const r0 = 38, r1 = 38 + (v / hMax) * 58;
      const p = (r, a) => `${(100 + r * Math.cos(a)).toFixed(1)},${(100 + r * Math.sin(a)).toFixed(1)}`;
      return `<path class="seg" style="--i:${h}" fill="${h === H.peak_hour ? "var(--ac)" : "rgba(255,255,255,.55)"}" d="M${p(r0, a0)} L${p(r1, a0)} A${r1},${r1} 0 0 1 ${p(r1, a1)} L${p(r0, a1)} A${r0},${r0} 0 0 0 ${p(r0, a0)}Z"/>`;
    }).join("");
    add({
      id: "hours", section: "Your listening habits", theme: "night", ms: 10000,
      html: `<p class="kicker rise">Your time of day</p>
        <h2 class="big rise" style="--d:.1s">You peak at <span class="hl">${hourLabel(H.peak_hour)}</span>.</h2>
        <svg class="clock" viewBox="0 0 200 200" role="img" aria-label="Plays by hour of day">${seg}
          <text x="100" y="97" text-anchor="middle" fill="#fff" font-size="9" font-weight="800">24 HOURS</text>
          <text x="100" y="109" text-anchor="middle" fill="rgba(255,255,255,.6)" font-size="7" font-weight="700">midnight at top</text></svg>
        <p class="sub rise" style="--d:.9s;text-align:center">${H.night_share >= 12 ? `${H.night_share}% of your plays happened between 10pm and 5am.` : H.morning_share >= 20 ? `${H.morning_share}% of your plays happened before 10am.` : `Most of your listening happens in the daytime.`}</p>`,
    });
    const mt = H.monthly_top_artists;
    if (mt.filter(Boolean).length >= 3) {
      add({
        id: "monthly", section: "Your listening habits", theme: "rose", scroll: true,
        html: `<p class="kicker rise">Month by month</p>
          <h2 class="mid rise" style="--d:.1s">Who you played most, and the track on repeat.</h2>
          <div class="scrollbox"><div class="list">${H.months.map((m, i) => {
            const a = mt[i], t = H.monthly_top_tracks[i];
            if (!a) return "";
            return `<div class="row rise" style="--d:${0.1 + i * 0.06}s"><div class="month-card"><div class="m">${m.month.slice(0, 3)}</div></div>${artistArt(a[0], "round")}
              <div class="tx"><div class="t trunc">${esc(a[0].name)}</div><div class="s trunc">${t && t[0] ? `${esc(t[0].name)} · ${t[0].plays}×` : ""}</div></div>
              <div class="v num">${fmt(a[0].plays)}<small>plays</small></div></div>`; }).join("")}</div></div>`,
      });
    }

    /* --- loyalty --- */
    if (L.consistent.length >= 3) {
      add({
        id: "consistent", section: "Artist loyalty", theme: "violet", ms: 11000,
        html: `<p class="kicker rise">Artist loyalty</p>
          <h2 class="big rise" style="--d:.1s">The ones you <span class="hl">kept coming back to.</span></h2>
          <div class="list">${L.consistent.slice(0, 4).map((a, i) => `
            <div class="row rise" style="--d:${0.4 + i * 0.25}s">${artistArt(a, "round")}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div>
                <div class="s">listened in ${a.weeks} of ${a.weeks_total} weeks</div>
                <div class="bar"><i style="--w:${Math.min(100, (a.weeks / a.weeks_total) * 100)};--d:${0.6 + i * 0.25}s"></i></div></div></div>`).join("")}</div>`,
      });
    }
    if (L.repeat.length >= 2 || L.dominating.length >= 2) {
      add({
        id: "repeat", section: "Artist loyalty", theme: "sun", scroll: true,
        html: `<p class="kicker rise">On repeat</p>
          ${L.repeat.length >= 2 ? `<h2 class="mid rise" style="--d:.1s">Most replays per track</h2>
          <div class="list" style="margin-top:.8rem">${L.repeat.slice(0, 4).map((a, i) => `
            <div class="row rise" style="--d:${0.2 + i * 0.12}s">${artistArt(a, "round")}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div><div class="s">${fmt(a.unique_tracks)} tracks played ${fmt(a.plays)} times</div></div>
              <div class="v num">${a.per_track}×<small>per track</small></div></div>`).join("")}</div>` : ""}
          ${L.dominating.length >= 2 ? `<h2 class="mid rise" style="--d:.9s;margin-top:1.4rem">Artists who owned a month</h2>
          <div class="list" style="margin-top:.8rem">${L.dominating.slice(0, 4).map((d, i) => `
            <div class="row rise" style="--d:${1.1 + i * 0.12}s">${artistArt(d, "round")}
              <div class="tx"><div class="t trunc">${esc(d.name)}</div><div class="s">${esc(d.month)}</div></div>
              <div class="v num">${d.share}%<small>of the month</small></div></div>`).join("")}</div>` : ""}`,
      });
    }
    if (L.attention.length >= 2 || L.binge.length >= 2) {
      add({
        id: "spikes", section: "Artist loyalty", theme: "coral", scroll: true,
        html: `<p class="kicker rise">Unusual attention</p>
          ${L.attention.length >= 2 ? `<h2 class="mid rise" style="--d:.1s">Artists that got more of you than ever</h2>
          <p class="sm rise" style="--d:.15s;margin-top:6px">Compared with your listening before ${y}.</p>
          <div class="list" style="margin-top:.8rem">${L.attention.slice(0, 4).map((a, i) => `
            <div class="row rise" style="--d:${0.2 + i * 0.12}s">${artistArt(a, "round")}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div><div class="s">${a.ratio ? `${a.ratio}× their usual share` : esc(a.note)}</div></div>
              <div class="v num">${fmt(a.plays)}<small>plays</small></div></div>`).join("")}</div>` : ""}
          ${L.binge.length >= 2 ? `<h2 class="mid rise" style="--d:.9s;margin-top:1.4rem">Your biggest binges</h2>
          <div class="list" style="margin-top:.8rem">${L.binge.slice(0, 4).map((b, i) => `
            <div class="row rise" style="--d:${1.1 + i * 0.12}s">${artistArt(b, "round")}
              <div class="tx"><div class="t trunc">${esc(b.name)}</div><div class="s">${esc(dateLabel(b.date))}</div></div>
              <div class="v num">${fmt(b.plays)}<small>plays in a day</small></div></div>`).join("")}</div>` : ""}`,
      });
    }

    /* --- discoveries --- */
    if (D && D.new_artist_count >= 3) {
      add({
        id: "new-artists", section: "Discoveries", theme: "lime", ms: 11000,
        html: `<p class="kicker rise">Discoveries</p>
          <h2 class="big rise" style="--d:.1s">You found <span class="hl num" data-count="${D.new_artist_count}">0</span> new artists.</h2>
          <p class="sm rise" style="--d:.3s;margin-top:8px">${esc(D.caveat)}</p>
          <div class="list">${D.new_artists.slice(0, 4).map((a, i) => `
            <div class="row rise" style="--d:${0.5 + i * 0.2}s">${artistArt(a, "round")}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div><div class="s">first played ${a.first ? esc(shortDate(a.first)) : ""}</div></div>
              <div class="v num">${fmt(a.plays)}<small>plays</small></div></div>`).join("")}</div>`,
      });
    }
    if (D && (D.new_album_count >= 3 || D.repeat_favourites.length >= 2 || D.comebacks.length >= 2)) {
      add({
        id: "discover-more", section: "Discoveries", theme: "ocean", scroll: true,
        html: `<p class="kicker rise">More discoveries</p>
          ${D.new_album_count >= 3 ? `<h2 class="mid rise" style="--d:.1s">${fmt(D.new_album_count)} albums explored for the first time</h2>
          <div class="list" style="margin-top:.8rem">${D.new_albums.slice(0, 3).map((a, i) => `
            <div class="row rise" style="--d:${0.2 + i * 0.1}s">${albumArt(a.key, a.name)}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div><div class="s trunc">${esc(a.artist)}</div></div>
              <div class="v num">${fmt(a.plays)}<small>plays</small></div></div>`).join("")}</div>` : ""}
          ${D.repeat_favourites.length >= 2 ? `<h2 class="mid rise" style="--d:.7s;margin-top:1.4rem">New tracks that became repeat favourites</h2>
          <div class="list" style="margin-top:.8rem">${D.repeat_favourites.slice(0, 4).map((t, i) => `
            <div class="row rise" style="--d:${0.8 + i * 0.1}s">${trackArt(t)}
              <div class="tx"><div class="t trunc">${esc(t.name)}</div><div class="s trunc">${esc(t.artist)}</div></div>
              <div class="v num">${fmt(t.days)}<small>days played</small></div></div>`).join("")}</div>` : ""}
          ${D.comebacks.length >= 2 ? `<h2 class="mid rise" style="--d:1.3s;margin-top:1.4rem">Welcome back</h2>
          <div class="list" style="margin-top:.8rem">${D.comebacks.slice(0, 4).map((a, i) => `
            <div class="row rise" style="--d:${1.4 + i * 0.1}s">${artistArt(a, "round")}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div><div class="s">back after ${fmt(a.gap_days)} days away</div></div>
              <div class="v num">${fmt(a.plays)}<small>plays</small></div></div>`).join("")}</div>` : ""}`,
      });
    }

    /* --- long-form --- */
    if (r.longform && r.longform.plays >= 3) {
      const lf = r.longform;
      add({
        id: "longform", section: "Your listening habits", theme: "night", ms: 9500,
        html: `<p class="kicker rise">Marathons</p>
          <h2 class="big rise" style="--d:.1s">You played <span class="hl num" data-count="${lf.plays}">0</span> mixes &amp; long sets.</h2>
          <p class="sub rise" style="--d:.3s">Anything over ${lf.threshold_minutes} minutes. That's ${fmtHours(lf.ms)} hours, kept out of your track rankings.</p>
          <div class="list">${lf.top.slice(0, 3).map((t, i) => `
            <div class="row rise" style="--d:${0.5 + i * 0.15}s">${trackArt(t)}
              <div class="tx"><div class="t trunc">${esc(t.name)}</div><div class="s trunc">${esc(t.artist)}${t.duration_ms ? ` · ${fmtDur(t.duration_ms)}` : ""}</div></div>
              <div class="v num">${fmt(t.plays)}<small>plays</small></div></div>`).join("")}</div>`,
      });
    }

    /* --- recommendations --- */
    const R = r.recommendations;
    if (R && (R.unplayed_artists.length >= 3 || R.unexplored_albums.length >= 3)) {
      add({
        id: "next-up", section: "Next up", theme: "teal", scroll: true,
        html: `<span class="badge rise">Suggestions, not statistics</span>
          <h2 class="mid rise" style="--d:.1s;margin-top:.8rem">Already in your library, waiting for you.</h2>
          ${R.unplayed_artists.length >= 3 ? `<p class="kicker rise" style="--d:.2s;margin-top:1.1rem">Artists you've barely touched</p>
          <div class="list" style="margin-top:0">${R.unplayed_artists.slice(0, 4).map((a, i) => `
            <div class="row rise" style="--d:${0.3 + i * 0.08}s">${artistArt(a, "round")}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div><div class="s trunc">${esc(a.genres.join(" · "))}</div></div>
              <div class="v num">${fmt(a.tracks)}<small>tracks</small></div></div>`).join("")}</div>` : ""}
          ${R.unexplored_albums.length >= 3 ? `<p class="kicker rise" style="--d:.7s;margin-top:1.1rem">Albums by your favourites you haven't played</p>
          <div class="list" style="margin-top:0">${R.unexplored_albums.slice(0, 5).map((a, i) => `
            <div class="row rise" style="--d:${0.8 + i * 0.08}s">${albumArt(a.key, a.name)}
              <div class="tx"><div class="t trunc">${esc(a.name)}</div><div class="s trunc">${esc(a.artist)}</div></div></div>`).join("")}</div>` : ""}
          <p class="sm" style="margin-top:14px">${esc(R.note)}</p>`,
      });
    }

    /* --- finale --- */
    const g0 = I.genres && I.genres.top[0];
    add({
      id: "finale", section: "Finale", theme: "violet", hold: true, scroll: true,
      html: `<p class="kicker rise">Your musical year in review</p>
        <div class="finale rise" style="--d:.1s">
          <div style="display:flex;justify-content:space-between;align-items:baseline"><b style="font-size:1.5rem;letter-spacing:-.03em">${y} RePlay</b>${r.meta.partial ? `<span class="badge">year to date</span>` : ""}</div>
          <div class="list" style="margin-top:12px;gap:6px">${T.artists.slice(0, 5).map((a, i) => `
            <div class="row"><div class="rk" style="font-size:1rem">${i + 1}</div>${artistArt(a, "round")}
              <div class="tx"><div class="t trunc" style="font-size:.95rem">${esc(a.name)}</div></div><div class="v num" style="font-size:.9rem">${fmt(a.plays)}</div></div>`).join("")}</div>
          <div class="grid">
            <div><b class="num">${fmt(N.plays)}</b><span>tracks played</span></div>
            <div><b class="num">${fmtHours(N.ms)}</b><span>hours listened</span></div>
            ${T.track ? `<div style="grid-column:span 2"><b class="trunc" style="font-size:1.05rem">${esc(T.track.name)}</b><span>top track · ${esc(T.track.artist)}</span></div>` : ""}
            ${g0 ? `<div><b style="font-size:1.05rem">${esc(g0.name)}</b><span>top genre</span></div>` : ""}
            ${I.decades ? `<div><b style="font-size:1.05rem">${I.decades.favourite}s</b><span>favourite decade</span></div>` : ""}
            <div style="grid-column:span 2"><b style="font-size:1.05rem">${esc(P.title)}</b><span>listening personality</span></div>
          </div></div>
        <div class="acts" style="display:flex;gap:10px;flex-wrap:wrap;margin-top:18px">
          <button class="btn" data-act="share">Share my year</button>
          <button class="btn alt" data-act="replay">↺ Replay</button>
          <button class="btn alt" data-act="menu">Choose another year</button>
          <button class="btn alt" data-act="notes">Behind the numbers</button></div>`,
    });

    return S;
  }

  function notesSlide(r) {
    const q = r.quality;
    return {
      id: "notes", extra: true, section: "Finale", theme: "night", hold: true, scroll: true,
      html: `<p class="kicker rise">Behind the numbers</p>
        <h2 class="mid rise" style="--d:.1s">How this recap was made</h2>
        <div class="list" style="margin-top:1rem">
          ${[[fmt(q.plays), "music plays counted. Films and TV are never included."],
             [fmt(q.duplicates_removed), "duplicate play records removed."],
             [fmt(q.history_only), "plays are for tracks no longer in your library. They're kept, with estimated lengths."],
             [fmt(q.short_gap), "plays came so soon after the previous track that listening time was capped."],
             [fmt(q.longform), "plays were long mixes or sets, kept out of track rankings."]].map(([v, t], i) =>
            `<div class="row rise" style="--d:${0.2 + i * 0.1}s"><div class="v num" style="min-width:3.2rem;text-align:left">${v}</div><div class="tx s" style="font-size:.9rem;color:#fff">${t}</div></div>`).join("")}
        </div>
        <p class="sm rise" style="--d:.9s;margin-top:14px">${esc(q.note)}</p>
        <p class="sm" style="margin-top:6px">Report generated ${new Date(r.meta.generated_at * 1000).toLocaleString("en-GB")}. Account: ${esc(r.meta.account.name)}.</p>
        <div style="margin-top:18px;display:flex;gap:10px;flex-wrap:wrap"><button class="btn alt" data-act="regen">Regenerate this recap</button><button class="btn" data-act="replay">↺ Replay</button></div>`,
    };
  }

  /* ---------------- player ---------------- */
  const DEFAULT_MS = 7500;
  let stageEl = null, barsEl = null;

  function playerShell() {
    app.innerHTML = `<div class="stage"></div>
      <div class="chrome"><div class="bars"></div>
        <div class="topline"><div class="l"><button class="chip" data-act="menu" aria-label="Open menu and sections"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg><span class="yr"></span></button></div>
          <div class="r"><button class="chip ghost" data-act="pause" aria-label="Pause or play"></button></div></div></div>`;
    stageEl = app.querySelector(".stage");
    barsEl = app.querySelector(".bars");
  }

  function renderBars() {
    barsEl.innerHTML = state.slides.filter((s) => !s.extra).map(() => "<i><b></b></i>").join("");
    app.querySelector(".yr").textContent = state.year;
    updatePauseIcon();
  }
  function updatePauseIcon() {
    const b = app.querySelector('[data-act="pause"]');
    if (!b) return;
    b.innerHTML = state.paused
      ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>';
  }

  function go(i, { fromEnd = false } = {}) {
    stopTimer();
    if (i < 0) i = 0;
    if (i >= state.slides.length) { i = state.slides.length - 1; }
    const prev = stageEl.querySelector(".slide:not(.out)");
    if (prev) { prev.classList.add("out"); setTimeout(() => prev.remove(), 320); }
    state.idx = i;
    const s = state.slides[i];
    const el = document.createElement("section");
    const hasBox = s.html.includes('class="scrollbox"');
    el.className = `slide ${s.scroll ? "scroll" : ""} ${s.scroll && !hasBox ? "scroll-all" : ""}`;
    el.style.cssText = themeStyle(s.theme);
    el.innerHTML = `<div class="bg"></div><div class="slide-body">${s.html}</div>`;
    stageEl.appendChild(el);
    runCounters(el);
    state.dwell = dwellMs(s, el);
    // Someone scrolling a list is reading it: start the countdown again each time they scroll.
    el.addEventListener("scroll", () => { if (state.timer) state.t0 = performance.now(); }, true);
    const bi = s.extra ? barsEl.children.length : i; // extra slides sit "after" the story: every segment is full
    [...barsEl.children].forEach((b, n) => {
      const full = n < bi || (n === bi && s.hold); // held slides never auto-advance, so their segment is full
      b.classList.toggle("done", full);
      b.firstChild.style.transform = full ? "none" : "scaleX(0)";
    });
    history.replaceState(null, "", `#${state.year}/${s.id}`);
    state.elapsed = 0;
    if (!s.hold && !state.paused) startTimer(state.dwell);
  }

  // How long a slide stays up before moving on. Slides set their own time (ms); list slides get more the more
  // rows there are to read. Only the finale (hold) waits for you.
  function dwellMs(s, el) {
    if (s.ms) return s.ms;
    if (!s.scroll) return DEFAULT_MS;
    const rows = el.querySelectorAll(".row, .month-card, .tile").length;
    return Math.min(18000, 7000 + rows * 900);
  }

  function runCounters(root) {
    root.querySelectorAll("[data-count]").forEach((node) => {
      const target = parseFloat(node.dataset.count);
      const dec = parseInt(node.dataset.dec || "0", 10);
      const f = (v) => dec ? v.toLocaleString("en-GB", { minimumFractionDigits: dec, maximumFractionDigits: dec }) : fmt(v);
      if (reduceMotion) { node.textContent = f(target); return; }
      const start = performance.now(), dur = 1500, delay = 350;
      const tick = (now) => {
        const p = Math.min(Math.max((now - start - delay) / dur, 0), 1);
        node.textContent = f(target * (1 - Math.pow(1 - p, 3)));
        if (p < 1 && node.isConnected) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }

  function startTimer(ms) {
    stopTimer();
    state.t0 = performance.now() - state.elapsed;
    const bar = barsEl.children[state.idx]?.firstChild;
    const loop = (now) => {
      state.elapsed = now - state.t0;
      const p = Math.min(state.elapsed / ms, 1);
      if (bar) bar.style.transform = `scaleX(${p})`;
      if (p >= 1) { state.timer = null; if (state.idx < state.slides.length - 1) go(state.idx + 1); return; }
      state.timer = requestAnimationFrame(loop);
    };
    state.timer = requestAnimationFrame(loop);
  }
  // Once per device: if the first few seconds of animation run well below ~40fps, switch to lite effects.
  // Skipped when the user has already chosen (the menu button / ?lite=) or prefers reduced motion.
  let watching = false;
  function watchFrameRate() {
    if (watching || reduceMotion || litePref.get() !== null) return;
    watching = true;
    let last = 0, frames = 0, sum = 0, n = 0;
    const t0 = performance.now();
    const tick = (now) => {
      if (document.hidden) last = 0;
      else if (last) { const dt = now - last; if (dt < 250) { frames++; if (frames > 10) { sum += dt; n++; } } }
      last = now;
      if (now - t0 < 6000 && n < 240) return requestAnimationFrame(tick);
      watching = false;
      if (n >= 60 && sum / n > 26) setLite(true, true);
    };
    requestAnimationFrame(tick);
  }
  function stopTimer() { if (state.timer) cancelAnimationFrame(state.timer); state.timer = null; }
  function resumeTimer() {
    const s = state.slides[state.idx];
    if (s && !s.hold && !state.paused && !state.timer) startTimer(state.dwell || s.ms || DEFAULT_MS);
  }

  /* ---------------- input ---------------- */
  let down = null;
  app.addEventListener("pointerdown", (e) => {
    if (!state.slides.length || e.target.closest("button, .drawer, a")) return;
    down = { x: e.clientX, y: e.clientY, t: performance.now() };
    stopTimer(); // press-and-hold pauses
  });
  // Release is listened for on the window, not just the app column: a press that ends outside the column
  // (dragged off to the side, or on the backdrop) would otherwise never be seen and autoplay would stay stopped.
  window.addEventListener("pointerup", (e) => {
    if (!down) return;
    const dx = e.clientX - down.x, dy = e.clientY - down.y, dt = performance.now() - down.t;
    down = null;
    const moved = Math.hypot(dx, dy);
    if (moved > 45 && Math.abs(dx) > Math.abs(dy) * 1.4) { go(state.idx + (dx < 0 ? 1 : -1)); return; }
    if (moved < 12 && dt < 500) {
      const rect = app.getBoundingClientRect();
      const left = e.clientX - rect.left < rect.width * 0.3;
      go(state.idx + (left ? -1 : 1));
      return;
    }
    resumeTimer();
  });
  const abortPress = () => { if (down) { down = null; resumeTimer(); } };
  window.addEventListener("pointercancel", abortPress);
  window.addEventListener("blur", abortPress); // the release is lost if the window loses focus mid-press
  document.addEventListener("keydown", (e) => {
    if (!state.slides.length) return;
    if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "PageDown") { go(state.idx + 1); e.preventDefault(); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "PageUp") { go(state.idx - 1); e.preventDefault(); }
    else if (e.key === " ") { togglePause(); e.preventDefault(); }
    else if (e.key === "Escape") { closeDrawer() || openMenu(); }
  });

  app.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-act]");
    if (!t) return;
    e.stopPropagation();
    const act = t.dataset.act;
    if (act === "menu") openMenu();
    else if (act === "pause") togglePause();
    else if (act === "replay") { closeDrawer(); go(0); }
    else if (act === "close") closeDrawer();
    else if (act === "jump") { closeDrawer(); go(parseInt(t.dataset.i, 10)); }
    else if (act === "years") { closeDrawer(); stopTimer(); showLanding(); }
    else if (act === "notes") { closeDrawer(); openNotes(); }
    else if (act === "share") { closeDrawer(); openShare(); }
    else if (act === "lite") { setLite(!isLite(), true); t.textContent = liteLabel(); }
    else if (act === "regen") { t.textContent = "Regenerating…"; await regenerate(); }
  });

  function togglePause() {
    state.paused = !state.paused;
    updatePauseIcon();
    if (state.paused) stopTimer(); else resumeTimer();
  }

  /* ---------------- menu ---------------- */
  /* ---------------- share image ---------------- */
  async function openShare() {
    if (!state.report) return;
    stopTimer();
    const d = document.createElement("div");
    d.className = "drawer sharesheet";
    d.setAttribute("role", "dialog"); d.setAttribute("aria-label", "Share your year");
    d.innerHTML = `<h3>Share your ${state.year}</h3><p class="sm" data-share="status">Creating your image…</p>`;
    app.appendChild(d);
    let result;
    try { result = await ReplayShare.render(state.report); }
    catch (err) {
      d.innerHTML = `<h3>Share your ${state.year}</h3><p class="sub">Sorry, the image couldn't be created: ${esc(err.message)}</p><div class="acts"><button class="btn alt" data-act="close">Close</button></div>`;
      return;
    }
    if (!d.isConnected) return; // closed while it was drawing
    const { blob, canvas } = result;
    const file = new File([blob], `replay-${state.year}.png`, { type: "image/png" });
    const canShare = !!(navigator.canShare && navigator.share && navigator.canShare({ files: [file] }));
    d.innerHTML = `<h3>Share your ${state.year}</h3>
      <p class="sm">A one-page summary of your year. Nothing leaves this device until you post it.</p>
      <img class="sharepic" alt="Your ${state.year} RePlay summary: top artists, top tracks and listening totals" src="${canvas.toDataURL("image/png")}">
      <div class="acts">${canShare ? `<button class="btn" data-share="send">Share…</button>` : ""}<button class="btn ${canShare ? "alt" : ""}" data-share="save">Save image</button><button class="btn alt" data-act="close">Close</button></div>
      <p class="sm" data-share="note" aria-live="polite" style="margin-top:10px"></p>`;
    const note = d.querySelector('[data-share="note"]');
    const send = d.querySelector('[data-share="send"]');
    if (send) send.addEventListener("click", async () => {
      try { await navigator.share({ files: [file], title: `My ${state.year} in music` }); }
      catch (err) { if (err.name !== "AbortError") note.textContent = "Sharing didn't work here. Use Save image instead."; }
    });
    d.querySelector('[data-share="save"]').addEventListener("click", () => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = file.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      note.textContent = `Saved as ${file.name}.`;
    });
    (send || d.querySelector('[data-share="save"]')).focus();
  }

  const liteLabel = () => (isLite() ? "Effects: lite (tap for full)" : "Effects: full (tap for lite)");
  function closeDrawer() { const d = app.querySelector(".drawer"); if (d) { d.remove(); resumeTimer(); return true; } return false; }
  function openMenu() {
    if (!state.slides.length) return;
    closeDrawer(); stopTimer();
    const sections = [];
    state.slides.forEach((s, i) => { if (!sections.length || sections[sections.length - 1].name !== s.section) sections.push({ name: s.section, i }); });
    const cur = state.slides[state.idx].section;
    const d = document.createElement("div");
    d.className = "drawer";
    d.innerHTML = `<h3>${state.year} RePlay</h3><p class="sm">${esc(state.report.meta.label)}</p>
      <div role="list" style="margin-top:1rem">${sections.map((s) => `<button class="item ${s.name === cur ? "cur" : ""}" data-act="jump" data-i="${s.i}"><span>${esc(s.name)}</span><small>${s.i + 1}</small></button>`).join("")}</div>
      <div class="acts"><button class="btn" data-act="replay">↺ Replay</button><button class="btn alt" data-act="share">Share my year</button><button class="btn alt" data-act="notes">Behind the numbers</button><button class="btn alt" data-act="years">Years &amp; accounts</button><button class="btn alt" data-act="lite" aria-live="polite">${liteLabel()}</button><button class="btn alt" data-act="close">Close</button></div>`;
    app.appendChild(d);
    d.querySelector(".btn").focus();
  }
  function openNotes() {
    const notes = notesSlide(state.report);
    let i = state.slides.findIndex((s) => s.id === "notes");
    if (i < 0) { state.slides.push(notes); i = state.slides.length - 1; }
    go(i);
  }

  /* ---------------- data / flow ---------------- */
  async function regenerate() {
    try {
      const r = await api(`/api/regenerate?year=${state.year}&account=${state.account}`, { method: "POST" });
      await startStory(state.year, state.account, null, r);
    } catch (err) { alert(err.message); }
  }

  async function startStory(year, account, slideId, preloaded) {
    state.year = year; state.account = account;
    app.innerHTML = `<div class="landing"><p class="kicker">Loading ${year}…</p></div>`;
    try {
      const report = preloaded || await api(`/api/report?year=${year}&account=${account}`);
      state.report = report;
      state.slides = buildSlides(report);
      playerShell(); renderBars();
      const start = slideId ? Math.max(0, state.slides.findIndex((s) => s.id === slideId)) : 0;
      go(start);
      watchFrameRate();
    } catch (err) {
      if (err.signin) return; // the sign-in screen is already showing
      app.innerHTML = `<div class="landing"><div class="logo">${LOGO}RePlay</div><div class="msg">${esc(err.message)}</div><div class="acts" style="margin-top:16px"><button class="btn" data-act="years">Back</button></div></div>`;
    }
  }

  const LOGO = `<svg viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="#c6f432"/><path d="M32 16a16 16 0 1 1-15.2 11" fill="none" stroke="#1a0b3b" stroke-width="6" stroke-linecap="round"/><path d="M12 14v16h16z" fill="#1a0b3b"/><circle cx="32" cy="32" r="4" fill="#ff5fa2"/></svg>`;
  const setupCtx = () => ({ api, onDone: showLanding });
  window.__onSignin = () => { stopTimer(); state.slides = []; ReplaySetup.signIn(app, setupCtx()); };

  async function showLanding() {
    state.slides = []; stopTimer();
    app.innerHTML = `<div class="landing"><p class="kicker">Loading…</p></div>`;
    let setup, info, me;
    try {
      setup = await api("/api/setup");
      if (!setup.configured) return ReplaySetup.wizard(app, setupCtx());
      me = await api("/api/auth/me");
      if (me.signin_required && !me.signed_in) return ReplaySetup.signIn(app, setupCtx());
      info = await api("/api/years");
    } catch (err) {
      if (err.signin) return; // the sign-in screen is already showing
      app.innerHTML = `<div class="landing"><div class="msg">Couldn't reach the server: ${esc(err.message)}</div></div>`; return;
    }
    const isOwner = !me.signin_required || !!(me.user && me.user.is_admin);
    const accts = info.accounts.filter((a) => a.plays > 0);
    if (!accts.length && !isOwner) {
      app.innerHTML = `<div class="landing"><div class="logo">${LOGO}RePlay</div>
        <h1 class="big" style="margin-top:2rem">No listening history yet.</h1>
        <p class="sub">Signed in as ${esc(me.user.name)}, but nothing has been recorded for this account on the server yet. Once you've listened to some music it will appear here.</p>
        <div class="acts" style="margin-top:16px"><button class="btn alt" id="signout">Sign out</button></div></div>`;
      app.querySelector("#signout").onclick = async () => { await api("/api/auth/logout", { method: "POST", body: "{}" }); showLanding(); };
      return;
    }
    if (!accts.length) {
      if (setup.sync && setup.sync.state === "running") return ReplaySetup.progress(app, setupCtx());
      app.innerHTML = `<div class="landing"><div class="logo">${LOGO}RePlay</div>
        <div class="msg">No music plays have been imported yet.</div>
        <div class="acts" style="margin-top:16px;display:flex;gap:10px;flex-wrap:wrap"><button class="btn" id="syncnow">Sync from Plex now</button><button class="btn alt" id="settings">Settings</button></div></div>`;
      app.querySelector("#syncnow").onclick = async () => { try { await api("/api/sync", { method: "POST", body: "{}" }); } catch { /* progress screen shows errors */ } ReplaySetup.progress(app, setupCtx()); };
      app.querySelector("#settings").onclick = () => ReplaySetup.settings(app, setupCtx());
      return;
    }
    let acct = accts.find((a) => a.id === (state.account ?? info.default_account)) || accts[0];
    const draw = () => {
      const now = new Date().getFullYear();
      app.innerHTML = `<div class="landing">
        <div class="logo">${LOGO}RePlay</div>
        <h1 class="huge" style="margin-top:2rem;font-size:clamp(2.8rem,15vw,4.6rem)">Your music,<br><span class="hl" style="color:var(--lime)">replayed.</span></h1>
        <p class="sub">Pick a year to replay. Everything here comes from your own Plex listening history.</p>
        ${me.claim_needed && isOwner ? `<div class="msg" style="margin-top:1.2rem"><b>Several people listen on this server.</b> Sign in as the server owner to give everyone their own private recap.<div style="margin-top:12px"><button class="btn" id="claim">Set up private recaps</button></div></div>` : ""}
        ${accts.length > 1 ? `<div class="acct" role="group" aria-label="Plex account">${accts.map((a) => `<button class="${a.id === acct.id ? "on" : ""}" data-pick="${a.id}">${esc(a.name)}</button>`).join("")}</div>` : ""}
        <div class="years">${acct.years.map((y) => `<button class="ycard" data-year="${y.year}"><div><b>${y.year}</b><small>${fmt(y.plays)} plays${y.year >= now ? " · year to date" : ""}</small></div><span class="go" aria-hidden="true">→</span></button>`).join("")}</div>
        <p class="sm" style="margin-top:auto;padding-top:24px">${[
          info.last_ingest ? `Updated ${new Date(info.last_ingest * 1000).toLocaleString("en-GB")}` : "",
          isOwner ? `<a href="#settings" id="settings" style="color:inherit">Settings</a>` : "",
          me.signed_in ? esc(me.user.name) : "",
          me.signed_in ? `<a href="#out" id="signout" style="color:inherit">Sign out</a>` : "",
        ].filter(Boolean).join(" · ")}</p></div>`;
      app.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => { acct = accts.find((a) => a.id === +b.dataset.pick); state.account = acct.id; draw(); }));
      app.querySelectorAll("[data-year]").forEach((b) => b.addEventListener("click", () => startStory(+b.dataset.year, acct.id)));
      const st = app.querySelector("#settings");
      if (st) st.addEventListener("click", (e) => { e.preventDefault(); ReplaySetup.settings(app, setupCtx()); });
      const so = app.querySelector("#signout");
      if (so) so.addEventListener("click", async (e) => { e.preventDefault(); await api("/api/auth/logout", { method: "POST", body: "{}" }); state.account = null; showLanding(); });
      const cl = app.querySelector("#claim");
      if (cl) cl.addEventListener("click", () => ReplaySetup.signIn(app, setupCtx(), {
        message: "Sign in as the Plex server owner. After that, everyone else signs in with their own Plex account and sees only their own recap.",
        cancel: showLanding }));
    };
    draw();
  }

  async function boot() {
    const m = location.hash.match(/^#(\d{4})(?:\/([\w-]+))?/);
    if (m) {
      try {
        const info = await api("/api/years");
        const acct = info.default_account;
        return startStory(+m[1], acct, m[2]);
      } catch { /* fall through to landing */ }
    }
    showLanding();
  }
  boot();
})();
