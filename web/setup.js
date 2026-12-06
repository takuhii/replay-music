/* RePlay: first-run setup, sync progress and settings screens. */
(() => {
  "use strict";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const LOGO = `<svg viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="#c6f432"/><path d="M32 16a16 16 0 1 1-15.2 11" fill="none" stroke="#1a0b3b" stroke-width="6" stroke-linecap="round"/><path d="M12 14v16h16z" fill="#1a0b3b"/><circle cx="32" cy="32" r="4" fill="#ff5fa2"/></svg>`;
  const TOKEN_HELP = "https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/";

  function shell(inner) {
    return `<div class="landing"><div class="logo">${LOGO}RePlay</div>${inner}</div>`;
  }

  /* ---------- sync progress ---------- */
  let progressRun = 0; // only the newest progress screen keeps polling
  async function progress(root, ctx) {
    const mine = ++progressRun;
    let shown = 6; // the bar never moves backwards
    root.innerHTML = shell(`<h1 class="big" style="margin-top:2rem">Getting your music history…</h1>
      <p class="sub" id="ph">Starting</p>
      <div class="bar" style="height:12px;margin-top:1.4rem"><i id="pb" style="width:6%;animation:none;transform:none;transition:width .6s"></i></div>
      <p class="sm" id="pc" style="margin-top:10px"></p>
      <p class="sm" style="margin-top:2rem">The first sync reads your whole Plex music history and library, so it can take a few minutes on a large library. You can leave this page open.</p>`);
    for (;;) {
      let st;
      try { st = await ctx.api("/api/sync"); } catch { await new Promise((r) => setTimeout(r, 2000)); continue; }
      const ph = root.querySelector("#ph");
      if (!ph || mine !== progressRun) return; // user navigated away, or a newer progress screen took over
      if (st.state === "error") {
        root.innerHTML = shell(`<h1 class="big" style="margin-top:2rem">Couldn't finish syncing</h1>
          <div class="msg">${esc(st.error)}</div>
          <div class="acts" style="margin-top:16px;display:flex;gap:10px;flex-wrap:wrap">
            <button class="btn" data-go="retry">Try again</button><button class="btn alt" data-go="settings">Settings</button></div>`);
        root.querySelector('[data-go="retry"]').onclick = async () => { await ctx.api("/api/sync", { method: "POST", body: "{}" }); progress(root, ctx); };
        root.querySelector('[data-go="settings"]').onclick = () => settings(root, ctx);
        return;
      }
      if (st.state === "idle" && (st.summary || st.phase === "Done")) { ctx.onDone(); return; }
      if (st.state === "idle" && !st.started_at) { ctx.onDone(); return; }
      ph.textContent = st.phase || "Working";
      // The server reports one overall percentage for the whole sync; older servers only gave a per-phase count.
      const pct = typeof st.percent === "number" ? st.percent : st.total ? (st.done / st.total) * 100 : 10;
      shown = Math.max(shown, Math.min(99, pct));
      root.querySelector("#pb").style.width = shown + "%";
      root.querySelector("#pc").textContent = st.total ? `${st.done.toLocaleString("en-GB")} of ${st.total.toLocaleString("en-GB")}` : "";
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  /* ---------- connect wizard ---------- */
  function wizard(root, ctx, opts = {}) {
    const state = { url: "", token: "", pin: null, insecure: false, info: null, account: null };

    const start = () => {
      root.innerHTML = shell(`
        <h1 class="huge" style="margin-top:1.6rem;font-size:clamp(2.6rem,13vw,4.2rem)">Connect<br><span style="color:var(--lime)">your Plex.</span></h1>
        <p class="sub">RePlay only <b>reads</b> your music listening history. It never changes anything in Plex.</p>
        <div class="acts" style="margin-top:1.4rem;display:flex;flex-direction:column;gap:12px">
          <button class="btn" id="signin" style="justify-content:center">Sign in with Plex</button>
          <button class="btn alt" id="manual" style="justify-content:center">Enter server address &amp; token</button>
          ${opts.cancel ? `<button class="btn alt" id="cancel" style="justify-content:center">Cancel</button>` : ""}
        </div><div id="msg"></div>`);
      root.querySelector("#signin").onclick = signIn;
      root.querySelector("#manual").onclick = manual;
      if (opts.cancel) root.querySelector("#cancel").onclick = opts.cancel;
    };

    const say = (text, bad) => { const m = root.querySelector("#msg"); if (m) m.innerHTML = text ? `<div class="msg" ${bad ? 'role="alert"' : ""}>${esc(text)}</div>` : ""; };

    async function signIn() {
      const win = window.open("", "_blank"); // opened inside the click so pop-up blockers allow it
      try {
        const pin = await ctx.api("/api/setup/pin", { method: "POST", body: "{}" });
        state.pin = String(pin.id);
        if (win) win.location.href = pin.auth_url; else say("Allow pop-ups for this page, or use 'Enter server address & token'.", true);
        say("Waiting for you to approve in the Plex window…");
        const until = Date.now() + 5 * 60 * 1000;
        while (Date.now() < until) {
          await new Promise((r) => setTimeout(r, 2000));
          const r = await ctx.api(`/api/setup/pin?id=${state.pin}`);
          if (r.authorized) { try { win && win.close(); } catch { /* ignore */ } return pickServer(); }
        }
        say("Timed out waiting for sign-in. Please try again.", true);
      } catch (e) { try { win && win.close(); } catch { /* ignore */ } say(e.message, true); }
    }

    async function pickServer() {
      say("Looking for your servers…");
      try {
        const { servers } = await ctx.api(`/api/setup/servers?pin=${state.pin}`);
        if (!servers.length) { say("No Plex servers were found on that account. Try entering the address manually.", true); return; }
        root.innerHTML = shell(`<h1 class="big" style="margin-top:1.6rem">Choose your server</h1>
          <p class="sub">Pick the address your Plex server uses on your network.</p>
          <div class="years">${servers.map((s, i) => s.connections.slice(0, 3).map((c, j) => `
            <button class="ycard" data-url="${esc(c.url)}"><div><b style="font-size:1.3rem">${esc(s.name)}</b><small>${esc(c.url)}${c.local ? " · local" : ""}</small></div><span class="go">›</span></button>`).join("")).join("")}</div>
          <div id="msg"></div><div class="acts" style="margin-top:14px"><button class="btn alt" id="manual">Enter address manually</button></div>`);
        root.querySelectorAll("[data-url]").forEach((b) => (b.onclick = () => { state.url = b.dataset.url; test(); }));
        root.querySelector("#manual").onclick = manual;
      } catch (e) { say(e.message, true); }
    }

    function manual() {
      root.innerHTML = shell(`<h1 class="big" style="margin-top:1.6rem">Your Plex server</h1>
        <form id="f" class="form" autocomplete="off">
          <label>Server address<input name="url" inputmode="url" placeholder="http://192.168.1.10:32400" value="${esc(state.url)}" required></label>
          <label>Plex token<input name="token" type="password" placeholder="Paste your X-Plex-Token" required></label>
          <p class="sm"><a href="${TOKEN_HELP}" target="_blank" rel="noopener">How do I find my token?</a> The token stays on this server and is never shown in the browser again.</p>
          <label class="chk"><input type="checkbox" name="insecure"> Allow a self-signed HTTPS certificate</label>
          <div class="acts" style="display:flex;gap:10px;flex-wrap:wrap;margin-top:6px"><button class="btn" type="submit">Connect</button><button class="btn alt" type="button" id="back">Back</button></div>
        </form><div id="msg"></div>`);
      root.querySelector("#back").onclick = start;
      root.querySelector("#f").onsubmit = (e) => {
        e.preventDefault();
        const f = new FormData(e.target);
        state.url = f.get("url"); state.token = f.get("token"); state.insecure = !!f.get("insecure"); state.pin = null;
        test();
      };
    }

    const body = (extra = {}) => JSON.stringify({ url: state.url, token: state.token || undefined, pin: state.pin || undefined, insecure: state.insecure, ...extra });

    async function test() {
      say("Connecting…");
      try {
        state.info = await ctx.api("/api/setup/test", { method: "POST", body: body() });
        confirm();
      } catch (e) { say(e.message, true); }
    }

    function confirm() {
      const i = state.info;
      state.account = null;
      root.innerHTML = shell(`<h1 class="big" style="margin-top:1.6rem">Connected to<br><span style="color:var(--lime)">${esc(i.name)}</span></h1>
        <p class="sub">Plex ${esc(i.version || "")} · music: ${i.libraries.map((l) => esc(l.title)).join(", ")}</p>
        <p class="kicker" style="margin-top:1.4rem">Whose recap should open first?</p>
        <div class="acct" id="accts">${i.accounts.filter((a) => a.id !== 0).map((a) => `<button data-a="${a.id}">${esc(a.name)}</button>`).join("")}<button data-a="" class="on">Automatic</button></div>
        <p class="sm" style="margin-top:8px">You can switch accounts any time on the home screen. Only accounts with listening history appear there.</p>
        <div class="acts" style="margin-top:1.4rem;display:flex;gap:10px;flex-wrap:wrap"><button class="btn" id="go">Start importing</button><button class="btn alt" id="back">Back</button></div><div id="msg"></div>`);
      root.querySelectorAll("#accts button").forEach((b) => (b.onclick = () => {
        root.querySelectorAll("#accts button").forEach((x) => x.classList.remove("on")); b.classList.add("on");
        state.account = b.dataset.a ? +b.dataset.a : null;
      }));
      root.querySelector("#back").onclick = start;
      root.querySelector("#go").onclick = async () => {
        try { await ctx.api("/api/setup/save", { method: "POST", body: body({ account_id: state.account }) }); progress(root, ctx); }
        catch (e) { say(e.message, true); }
      };
    }
    start();
  }

  /* ---------- viewer sign-in ("each person sees only their own recap") ---------- */
  function signIn(root, ctx, opts = {}) {
    root.innerHTML = shell(`<h1 class="huge" style="margin-top:1.6rem;font-size:clamp(2.6rem,13vw,4.2rem)">Sign in<br><span style="color:var(--lime)">to see yours.</span></h1>
      <p class="sub">${esc(opts.message || "Sign in with the Plex account you use on this server and you'll see your own recap.")}</p>
      <div class="acts" style="margin-top:1.4rem;display:flex;flex-direction:column;gap:12px">
        <button class="btn" id="si" style="justify-content:center">Sign in with Plex</button>
        <button class="btn alt" id="link" style="justify-content:center">Use a link code instead</button>
        ${opts.cancel ? `<button class="btn alt" id="cancel" style="justify-content:center">Cancel</button>` : ""}</div>
      <div id="msg"></div>
      <p class="sm" style="margin-top:1.4rem">Plex confirms who you are. RePlay never sees your password and doesn't keep your Plex token.</p>
      <p class="sm" style="margin-top:8px">No Plex login of your own (for example a Plex Home profile)? Ask the server owner for a personal link.</p>`);
    const say = (text, bad) => { const m = root.querySelector("#msg"); if (m) m.innerHTML = text ? `<div class="msg" ${bad ? 'role="alert"' : ""}>${text}</div>` : ""; };
    if (opts.cancel) root.querySelector("#cancel").onclick = opts.cancel;

    async function poll(pinId, win) {
      const until = Date.now() + 5 * 60 * 1000;
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 2000));
        if (!root.querySelector("#msg")) return; // user moved on
        const r = await ctx.api(`/api/auth/pin?id=${pinId}`);
        if (r.signed_in) { try { win && win.close(); } catch { /* ignore */ } return ctx.onDone(); }
      }
      say("Timed out waiting for sign-in. Please try again.", true);
    }
    root.querySelector("#si").onclick = async () => {
      const win = window.open("", "_blank"); // opened inside the click so pop-up blockers allow it
      try {
        const pin = await ctx.api("/api/auth/pin", { method: "POST", body: "{}" });
        if (win) win.location.href = pin.auth_url; else say("Your browser blocked the pop-up. Allow pop-ups, or use a link code instead.", true);
        if (win) say("Waiting for you to approve in the Plex window…");
        await poll(pin.id, win);
      } catch (e) { try { win && win.close(); } catch { /* ignore */ } say(esc(e.message), true); }
    };
    root.querySelector("#link").onclick = async () => {
      try {
        const pin = await ctx.api("/api/auth/pin", { method: "POST", body: JSON.stringify({ link: true }) });
        say(`<div style="text-align:center"><div class="sm">On any device, open <a href="https://plex.tv/link" target="_blank" rel="noopener" style="color:var(--lime)">plex.tv/link</a>, sign in and enter:</div>
          <div class="linkcode" aria-live="polite">${esc(pin.link_code)}</div><div class="sm">Waiting for you…</div></div>`);
        await poll(pin.id, null);
      } catch (e) { say(esc(e.message), true); }
    };
  }

  /* ---------- settings ---------- */
  async function settings(root, ctx) {
    const s = await ctx.api("/api/setup");
    const me = await ctx.api("/api/auth/me");
    const st = s.sync || {};
    const MODES = [
      ["auto", "Automatic", "Each person signs in with Plex and sees only their own recap, as soon as more than one account has listening history. You (the owner) see everyone's."],
      ["open", "Everyone sees everything", "Anyone on your network can open any account's recap. Fine for a household you trust."],
      ["signin", "Always require sign-in", "Everyone, even on a single-user server, signs in first."],
    ];
    const cur = MODES.find((m) => m[0] === me.mode) || MODES[0];
    const CREDIT = [
      ["album", "The album's artist", "Plays count towards the artist an album is filed under, so a DJ mix counts for the DJ. Albums by \"Various Artists\" already use each track's artist."],
      ["track", "Each track's artist", "A DJ mix or compilation counts towards the artists who made each song, not whoever put it together. Tracks with no artist of their own stay with the album's artist."],
      ["auto", "Automatic", "Listen to a mix or compilation all the way through and it counts for whoever put it together. Pick out a few tracks and they count for the artists who made them."],
    ];
    let invites = [], accounts = [];
    try { invites = (await ctx.api("/api/auth/invites")).invites; accounts = (await ctx.api("/api/years")).accounts; } catch { /* not allowed */ }
    root.innerHTML = shell(`<h1 class="big" style="margin-top:1.6rem">Settings</h1>
      <div class="list" style="margin-top:1rem">
        <div class="row"><div class="tx"><div class="t">Data source</div><div class="s">${s.source === "api" ? "Plex server (API)" : s.source === "db" ? "Plex database extract (advanced)" : "Not connected"}</div></div></div>
        ${s.plex_url ? `<div class="row"><div class="tx"><div class="t trunc">${esc(s.plex_url)}</div><div class="s">${s.from_environment ? "Set by environment variables" : "Token saved on this server"}</div></div></div>` : ""}
        <div class="row"><div class="tx"><div class="t">Automatic sync</div><div class="s">${s.sync_interval_minutes > 0 ? `Every ${s.sync_interval_minutes} minutes` : "Off"}</div></div></div>
        <div class="row"><div class="tx"><div class="t">Last sync</div><div class="s">${st.finished_at ? new Date(st.finished_at * 1000).toLocaleString("en-GB") : "Not yet this session"}${st.state === "error" ? " · " + esc(st.error) : ""}</div></div></div>
        ${me.signed_in ? `<div class="row"><div class="tx"><div class="t">Signed in as ${esc(me.user.name)}</div><div class="s">${me.user.is_admin ? "Server owner" : "Viewer"}</div></div></div>` : ""}
      </div>

      <p class="kicker" style="margin-top:1.6rem">Who can see recaps</p>
      <div class="acct" id="modes" role="group" aria-label="Who can see recaps">${MODES.map((m) => `<button data-mode="${m[0]}" class="${m[0] === me.mode ? "on" : ""}" ${me.locked_by_env || (m[0] === "signin" && !me.can_enable) ? "disabled" : ""}>${m[1]}</button>`).join("")}</div>
      <p class="sm" style="margin-top:8px">${esc(cur[2])}${me.locked_by_env ? " (Set by an environment variable.)" : ""}${!me.can_enable ? " Sign-in needs this app connected to your Plex server." : ""}</p>
      ${me.claim_needed ? `<p class="sm" style="margin-top:8px"><b>Almost there:</b> sign in as the server owner once to switch automatic mode on.</p><button class="btn" id="claim" style="margin-top:8px">Sign in as owner</button>` : ""}

      <p class="kicker" style="margin-top:1.6rem">Credit plays on compilations and mixes to</p>
      <div class="acct" id="credit" role="group" aria-label="Credit plays on compilations and mixes to">
        ${CREDIT.map(([v, label]) => `<button data-credit="${v}" class="${v === s.credit_mode ? "on" : ""}" ${s.credit_locked_by_env ? "disabled" : ""}>${label}</button>`).join("")}</div>
      <p class="sm" style="margin-top:8px">${esc((CREDIT.find((c) => c[0] === s.credit_mode) || CREDIT[0])[2])}${s.credit_locked_by_env ? " (Set by an environment variable.)" : " Changing this rebuilds your recaps."}</p>

      ${accounts.length ? `<p class="kicker" style="margin-top:1.6rem">Personal links</p>
      <p class="sm">For people without a Plex login of their own, like Plex Home profiles. Each link opens one account's recap on that device. Revoke it any time.</p>
      <div class="list" id="invites" style="margin-top:.8rem">${invites.map((i) => `<div class="row"><div class="tx"><div class="t trunc">${esc(i.label)}</div><div class="s">${esc(i.account_name)}${i.last_used ? " · used " + new Date(i.last_used * 1000).toLocaleDateString("en-GB") : " · not used yet"}</div></div><button class="chip" data-revoke="${i.id}">Revoke</button></div>`).join("") || `<div class="sm">No links yet.</div>`}</div>
      <form id="inv" class="form" style="margin-top:12px"><label>Account<select name="account">${accounts.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join("")}</select></label>
        <label>Label (optional)<input name="label" placeholder="Kitchen iPad" maxlength="60"></label>
        <button class="btn" type="submit" style="align-self:flex-start">Create link</button></form>
      <div id="newlink"></div>` : ""}

      <div class="acts" style="margin-top:1.6rem;display:flex;gap:10px;flex-wrap:wrap">
        <button class="btn" id="sync">Sync now</button>
        <button class="btn alt" id="full">Full re-sync</button>
        ${me.signed_in ? `<button class="btn alt" id="signout">Sign out</button>` : ""}
        ${s.from_environment ? "" : `<button class="btn alt" id="reconnect">Reconnect Plex</button>`}
        <button class="btn alt" id="back">Back</button></div>
      <p class="sm" style="margin-top:1rem">Version ${esc(s.version)}. Full re-sync re-reads your whole Plex history and rebuilds every recap.</p>
      <p class="sm" style="margin-top:8px">Works with Plex. Plex is a trademark of Plex, Inc. RePlay is an independent project, not affiliated with or endorsed by Plex.</p><div id="msg"></div>`);
    const msg = (t) => { root.querySelector("#msg").innerHTML = t ? `<div class="msg" role="alert">${esc(t)}</div>` : ""; };
    const again = () => settings(root, ctx);
    const ownerSignIn = (message) => signIn(root, { ...ctx, onDone: again }, { message, cancel: again });
    const run = async (rebuild) => { try { await ctx.api("/api/sync", { method: "POST", body: JSON.stringify({ full: rebuild, rebuild }) }); progress(root, ctx); } catch (e) { msg(e.message); } };

    root.querySelectorAll("#modes button").forEach((b) => (b.onclick = async () => {
      try { await ctx.api("/api/auth/settings", { method: "POST", body: JSON.stringify({ access_mode: b.dataset.mode }) }); again(); }
      catch (e) { if (/owner first/i.test(e.message)) ownerSignIn("First sign in as the Plex server owner. That proves you can still get in once sign-in is required."); else msg(e.message); }
    }));
    root.querySelectorAll("#credit button").forEach((b) => (b.onclick = async () => {
      const want = b.dataset.credit;
      if (want === s.credit_mode) return;
      try { await ctx.api("/api/setup/credit", { method: "POST", body: JSON.stringify({ credit_mode: want }) }); progress(root, ctx); }
      catch (e) { msg(e.message); }
    }));
    const cl = root.querySelector("#claim");
    if (cl) cl.onclick = () => ownerSignIn("Sign in as the Plex server owner to switch private recaps on.");

    root.querySelectorAll("[data-revoke]").forEach((b) => (b.onclick = async () => {
      try { await ctx.api("/api/auth/invites/revoke", { method: "POST", body: JSON.stringify({ id: +b.dataset.revoke }) }); again(); } catch (e) { msg(e.message); }
    }));
    const inv = root.querySelector("#inv");
    if (inv) inv.onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(inv);
      try {
        const r = await ctx.api("/api/auth/invites", { method: "POST", body: JSON.stringify({ account_id: +f.get("account"), label: f.get("label") }) });
        const url = location.origin + r.path;
        root.querySelector("#newlink").innerHTML = `<div class="msg" style="margin-top:12px"><b>Copy this link now. It won't be shown again.</b>
          <input readonly value="${esc(url)}" style="width:100%;margin-top:8px;padding:10px;border-radius:10px;border:0;font:inherit">
          <button class="btn" id="copy" style="margin-top:8px">Copy link</button></div>`;
        root.querySelector("#newlink input").addEventListener("click", (ev) => ev.target.select());
        root.querySelector("#copy").onclick = async () => { try { await navigator.clipboard.writeText(url); root.querySelector("#copy").textContent = "Copied"; } catch { root.querySelector("#newlink input").select(); } };
      } catch (err) { msg(err.message); }
    };

    root.querySelector("#sync").onclick = () => run(false);
    root.querySelector("#full").onclick = () => run(true);
    const so = root.querySelector("#signout");
    if (so) so.onclick = async () => { await ctx.api("/api/auth/logout", { method: "POST", body: "{}" }); ctx.onDone(); };
    const rc = root.querySelector("#reconnect"); if (rc) rc.onclick = () => wizard(root, ctx, { cancel: again });
    root.querySelector("#back").onclick = ctx.onDone;
  }

  window.ReplaySetup = { wizard, progress, settings, signIn };
})();
