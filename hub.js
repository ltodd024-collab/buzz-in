/* Game Night: one room code for the whole night.
   The host picks a game; every player's phone follows to that game by itself.
   Uses the same public MQTT relays as peer-mqtt.js. The current game and the teams are "retained"
   messages, and the host also re-sends them to any phone that says it's behind, so a phone that
   joins late, reloads or wakes up goes straight to the right place. */
(function () {
  const ROOT = 'buzzin-ltg/v3/night/', VER = '19';
  const GAMES = {
    /* page: which page the game runs on. Both trivia rounds are Buzz In, so players' phones stay put between them. */
    lobby: { n: 'Home', page: 'lobby', host: 'night.html#host', play: 'night.html' },
    buzz:  { n: 'Trivia · Round 1', page: 'buzz', host: 'index.html#host', play: 'index.html?room={c}#play', code: 'bz-host-code', name: 'bz-name' },
    buzz2: { n: 'Trivia · Round 2', page: 'buzz', host: 'index.html?round=2#host', play: 'index.html?room={c}#play', code: 'bz-host-code', name: 'bz-name' },
    show:  { n: 'Category Showdown', page: 'show', host: 'duel.html', play: 'duel.html?screen={c}', code: 'bz-duel-code' },
    geo:   { n: 'Where in the World?', page: 'geo', host: 'geo.html#host', play: 'geo.html?room={c}#play', code: 'bz-geo-code', name: 'bz-geo-name' },
    face:  { n: 'Face Off', page: 'face', host: 'face.html#host', play: 'face.html?room={c}#play', code: 'bz-face-code', name: 'bz-face-name' }
  };
  const ls = { get(k){ try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v){ try { localStorage.setItem(k, v); } catch (e) {} } };
  const ss = { get(k){ try { return sessionStorage.getItem(k); } catch (e) { return null; } }, set(k, v){ try { sessionStorage.setItem(k, v); } catch (e) {} }, del(k){ try { sessionStorage.removeItem(k); } catch (e) {} } };
  const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
  const later = t => Math.max(Date.now(), (t || 0) + 1);   // always moves forward, so the newest message wins on every phone

  function here(){
    const f = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
    if (f.startsWith('night')) return 'lobby';
    if (f.startsWith('duel')) return 'show';
    if (f.startsWith('geo')) return 'geo';
    if (f.startsWith('face')) return 'face';
    return 'buzz';
  }
  /* a fresh query value each time so phones never reuse an old cached copy of a page */
  function urlFor(g, role, code){
    const u = GAMES[g][role].replace('{c}', code), [path, hash] = u.split('#');
    return path + (path.includes('?') ? '&' : '?') + 'v=' + Date.now().toString(36) + (hash ? '#' + hash : '');
  }
  /* Before going to a game: hosts reuse the night's room code, players reuse their name. */
  function prep(g, role, code, name){
    const G = GAMES[g];
    if (role === 'host' && G.code) ls.set(G.code, code);
    if (role === 'play' && G.name && name) ls.set(G.name, name);
  }

  const COLORS = ['#2364d2', '#e0701a', '#178a4a', '#8a4fd8', '#d12f7a'];
  /* set: the host has chosen how many teams (0 = solo). Until then phones show "setting up teams". */
  /* re: teams in a revote -> the tied ideas; dec: teams whose name is already settled while others revote */
  const blankT = () => ({ n: 0, set: false, pick: true, a: {}, who: {}, names: [], phase: 'set', sug: {}, votes: {}, re: {}, dec: {} });
  const cleanName = (s, n) => String(s || '').replace(/[<>\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, n || 20);
  function smallestTeam(T){ const c = Array(T.n).fill(0); for (const id in T.a) if (T.a[id] < T.n) c[T.a[id]]++; return c.indexOf(Math.min(...c)); }

  /* ---- keep the screen on while a game page is open (a locked phone drops out of the game) ---- */
  let lock = null, wantAwake = false;
  async function awake(){
    if (!wantAwake || document.visibilityState !== 'visible' || (lock && !lock.released) || !navigator.wakeLock) return;
    try { lock = await navigator.wakeLock.request('screen'); } catch (e) { lock = null; }
  }
  document.addEventListener('visibilitychange', awake);
  document.addEventListener('pointerdown', awake, { passive: true });

  const Night = {
    GAMES, here, COLORS, VER, cleanName, T: blankT(), gotT: false, hostAt: 0, dead: false,
    awake(){ wantAwake = true; awake(); },
    /* this phone's own id: the same after a reload, a locked screen or a change of game, so points stay with the player */
    phoneId(){ let id = ls.get('bz-night-id'); if (!id) { id = 'u' + rid(9); ls.set('bz-night-id', id); } return id; },
    /* ---- teams (host keeps the master copy and publishes it) ---- */
    _tKey(){ const st = Night.state(); return st ? 'bz-night-teams-' + st.c : ''; },
    _loadT(){ try { const t = JSON.parse(ls.get(Night._tKey()) || 'null'); if (t && typeof t.n === 'number') { Night.T = Object.assign(blankT(), t); if (t.set == null) Night.T.set = t.n >= 2; } } catch (e) {} },
    setT(T){
      const st = Night.state(); if (!st || st.r !== 'host' || Night.dead) return;
      T.t = later(Math.max(T.t || 0, Night.T.t || 0)); Night.T = T; ls.set(Night._tKey(), JSON.stringify(T));
      Night._pub(ROOT + st.c + '/teams', T, { qos: 1, retain: true });
      Night._fire();
    },
    teamNames(){ const T = Night.T; return T.n >= 2 ? Array.from({ length: T.n }, (_, i) => T.names[i] || 'Team ' + (i + 1)) : null; },
    myTeam(){ const st = Night.state(); if (!st || st.r !== 'play') return null; const t = Night.T.a[st.id]; return Night.T.n >= 2 && Number.isInteger(t) && t < Night.T.n ? t : null; },
    /* host: which team is this phone on? (null = no teams, or not on one) */
    teamOf(id){ const st = Night.state(); if (!st || st.r !== 'host' || Night.T.n < 2) return null; const t = Night.T.a[id]; return Number.isInteger(t) && t < Night.T.n ? t : null; },
    teamsOn(){ return !!Night.state() && Night.T.n >= 2; },
    up(m){ const st = Night.state(); if (!st || st.r !== 'play') return; Night._pub(ROOT + st.c + '/up', Object.assign({ id: st.id, n: st.n }, m), { qos: 1 }); },
    /* player -> host requests (a team, a name idea, a vote): repeated until the host's copy shows them */
    _asks: {}, _askS: 0, _upS: null,
    ask(k, m){ Night._asks[k] = { m: Object.assign({ k, s: Night._askS = later(Night._askS) }, m), at: 0, until: Date.now() + 25000 }; Night._askTick(); },
    _askTick(){
      const st = Night.state(), T = Night.T; if (!st || st.r !== 'play') return;
      const done = { join: a => T.a[st.id] === a.m.team, sug: a => T.phase !== 'suggest' || (T.sug[st.id] || '') === a.m.t, vote: a => T.phase !== 'vote' || T.votes[st.id] === a.m.for };
      for (const k of Object.keys(Night._asks)) {
        const a = Night._asks[k];
        if (done[k](a) || Date.now() > a.until) { delete Night._asks[k]; continue; }
        if (Date.now() - a.at > 1300) { a.at = Date.now(); Night.up(a.m); }
      }
    },
    /* Called by a game page when it starts hosting. The page's home link goes to the host's home screen, and a game
       hosted on its own tells the join screen which game its code belongs to (a game night's lobby already does). */
    hostPage(code){
      Night.awake();
      for (const a of document.querySelectorAll('.top a[href="./"], .top h1 a')) { a.href = 'night.html?v=' + VER + '#host'; if (!a.closest('h1')) { a.textContent = 'Home'; a.classList.remove('hide'); } }
      if (Night.state() || typeof BuzzRelay === 'undefined' || typeof mqtt === 'undefined' || !/^[A-Z]{4}$/.test(code || '')) return;
      if (Night._solo) Night._solo.end();
      const r = Night._solo = BuzzRelay([ROOT + code + '/hi'], () => tell(), () => {}), t = Date.now();
      let at = 0;
      const tell = () => { if (Date.now() - at < 1500) return; at = Date.now(); r.pub(ROOT + code + '/now', { g: here(), t, solo: 1 }, { qos: 1, retain: true }); r.pub(ROOT + code + '/teams', { n: 0, set: true, t }, { qos: 1, retain: true }); };
      tell();
    },
    /* host's own device: the families the locked question pack has questions for (none if it isn't unlocked here) */
    async packTeams(){
      try {
        const pass = ls.get('bz-pack-pass'); if (!pass) return [];
        let enc; try { enc = await (await fetch('pack.enc.json?t=' + Date.now(), { cache: 'no-store' })).json(); } catch (e) { enc = JSON.parse(ls.get('bz-pack-copy')); }
        const b = s => Uint8Array.from(atob(s), c => c.charCodeAt(0)), base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
        const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b(enc.salt), iterations: enc.it, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
        return (JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b(enc.iv) }, key, b(enc.ct)))).fam || []).map(x => x.f);
      } catch (e) { return []; }
    },
    /* a player who still has to get onto a team (teams are on and they aren't on one) */
    needsTeam(){ const T = Night.T; return !!(Night.gotT && T.set && T.n >= 2 && Night.myTeam() == null); },
    /* the join link for the whole night, used by the game pages' QR codes while hosting a night */
    joinUrl(){ const st = Night.state(); if (!st || st.r !== 'host') return null; return location.origin + location.pathname.replace(/[^/]*$/, '') + 'night.html?room=' + st.c; },
    /* Count each team's votes. A clear winner names the team; a tie sends just that team to a revote
       between the tied ideas (tap Lock in again after the revote). Returns how many teams are tied. */
    lockNames(){
      const T = JSON.parse(JSON.stringify(Night.T)), order = Object.keys(T.sug);
      T.re = T.re || {}; T.dec = T.dec || {};
      let ties = 0;
      for (let i = 0; i < T.n; i++) {
        if (T.dec[i]) continue;
        const settle = name => { T.names[i] = name; T.dec[i] = true; delete T.re[i]; };
        let cands = order.filter(id => T.a[id] === i && T.sug[id]);
        if (T.re[i]) cands = cands.filter(id => T.re[i].includes(id));
        if (!cands.length) { settle(T.names[i] || 'Team ' + (i + 1)); continue; }
        const tally = id => Object.keys(T.votes).filter(v => T.votes[v] === id && T.a[v] === i).length;
        const top = Math.max(...cands.map(tally)), best = cands.filter(id => tally(id) === top);
        if (best.length === 1) settle(T.sug[best[0]]);
        else {
          T.re[i] = best; ties++;
          for (const v of Object.keys(T.votes)) if (T.a[v] === i) delete T.votes[v];   // everyone on that team votes again
        }
      }
      if (ties) T.phase = 'vote'; else { T.phase = 'done'; T.re = {}; T.dec = {}; }
      Night.setT(T);
      return ties;
    },
    /* host's way out of a tie that won't break: pick one of the tied ideas at random */
    breakTie(i){
      const T = JSON.parse(JSON.stringify(Night.T)), opts = (T.re || {})[i]; if (!opts || !opts.length) return;
      const pick = opts[Math.floor(Math.random() * opts.length)];
      T.names[i] = T.sug[pick]; T.dec = T.dec || {}; T.dec[i] = true; delete T.re[i];
      for (const v of Object.keys(T.votes)) if (T.a[v] === i) delete T.votes[v];
      if (!Object.keys(T.re).length) { T.phase = 'done'; T.re = {}; T.dec = {}; }
      Night.setT(T);
    },
    _hostUp(m){
      const T = Night.T; if (!m || typeof m.id !== 'string' || T.n < 2) return;
      /* a slow relay can deliver an old request many seconds late: never let it undo a newer one from the same phone */
      if (m.s) {
        const sk = m.id + '|' + m.k; if (!Night._upS) try { Night._upS = JSON.parse(ss.get('bz-night-ups')) || {}; } catch (e) { Night._upS = {}; }   // kept when the host changes games
        if (m.s < (Night._upS[sk] || 0)) return;
        if (m.s > (Night._upS[sk] || 0)) { Night._upS[sk] = m.s; ss.set('bz-night-ups', JSON.stringify(Night._upS)); }
      }
      if (m.k === 'join') {
        if (!T.pick || !Number.isInteger(m.team) || m.team < 0 || m.team >= T.n) return;
        const cur = T.a[m.id], has = Number.isInteger(cur) && cur < T.n;
        if (has && cur !== m.team && T.phase !== 'set') return Night._sync();   // no switching once naming has started; late joiners can still pick
        const nt = JSON.parse(JSON.stringify(T)), n = cleanName(m.n) || (Night.roster.get(m.id) || {}).n || nt.who[m.id] || 'Player';
        if (cur === m.team && nt.who[m.id] === n) return Night._sync();          // asked again: they just haven't seen the answer yet
        if (cur !== m.team) { nt.a[m.id] = m.team; delete nt.votes[m.id]; delete nt.sug[m.id]; }
        nt.who[m.id] = n;
        Night.setT(nt); return;
      }
      const team = T.a[m.id]; if (!Number.isInteger(team)) return;
      const nt = JSON.parse(JSON.stringify(T));
      if (m.k === 'sug' && T.phase === 'suggest') { const t = cleanName(m.t, 24); if ((nt.sug[m.id] || '') === t) return Night._sync(); if (!t) delete nt.sug[m.id]; else nt.sug[m.id] = t; }
      else if (m.k === 'vote' && T.phase === 'vote' && m.for !== m.id && T.a[m.for] === team && T.sug[m.for]   // never your own idea
        && !(T.dec || {})[team] && (!(T.re || {})[team] || T.re[team].includes(m.for))) {                       // in a revote, only the tied ideas
        if (nt.votes[m.id] === m.for) return Night._sync();
        nt.votes[m.id] = m.for;
      } else return;
      Night.setT(nt);
    },
    /* host: keep names current, drop players from teams that no longer exist, and in Random mode put newcomers on the smallest team */
    _hostAuto(){
      const st = Night.state(), T = Night.T; if (!st || st.r !== 'host' || T.n < 2) return;
      const nt = JSON.parse(JSON.stringify(T)); let changed = false;
      for (const p of Night.players()) {
        if (Number.isInteger(nt.a[p.id]) && nt.a[p.id] >= nt.n) { delete nt.a[p.id]; changed = true; }
        if (!nt.pick && !Number.isInteger(nt.a[p.id])) { nt.a[p.id] = smallestTeam(nt); changed = true; }
        if (Number.isInteger(nt.a[p.id]) && nt.who[p.id] !== p.n) { nt.who[p.id] = p.n; changed = true; }
      }
      if (changed) Night.setT(nt);
    },
    state(){ try { return JSON.parse(ss.get('bz-night') || 'null'); } catch (e) { return null; } },
    begin(st){ ss.set('bz-night', JSON.stringify(st)); },
    leave(){
      ss.del('bz-night'); Night._gen++; clearTimeout(Night._jump); for (const s of Night._stops) s(); Night._stops = [];
      if (Night._r) { Night._r.end(); Night._r = null; } Night.online = false; Night._asks = {};
    },
    roster: new Map(), now: null, _subs: [], _stops: [], _gen: 0, _jump: null,
    onChange(fn){ Night._subs.push(fn); },
    _fire(){ for (const fn of Night._subs) try { fn(); } catch (e) { setTimeout(() => { throw e; }); } },
    players(){ const t = Date.now(); return [...Night.roster.values()].filter(p => t - p.t < 25000).sort((a, b) => a.n.localeCompare(b.n)); },
    /* Host only: switch everyone to a game. */
    go(g){
      const st = Night.state(); if (!st || st.r !== 'host' || !GAMES[g] || Night.dead || Night._going) return;
      Night._going = true;
      st.now = { g, t: later((st.now || {}).t) }; Night.begin(st); Night.now = g;
      Night._pubNow();
      setTimeout(() => { prep(g, 'host', st.c, ''); location.href = urlFor(g, 'host', st.c); }, 900);
      setTimeout(() => { Night._going = false; }, 9000);
    },
    /* host: the trivia page tells the switcher which round it's really in (both rounds share a page, and Undo can cross between them) */
    mark(g){
      const st = Night.state(); if (!st || st.r !== 'host' || !st.now || st.now.g === g || GAMES[g].page !== here() || Night.dead || Night._going) return;
      st.now = { g, t: later(st.now.t) }; Night.begin(st); Night.now = g; Night._pubNow(); Night._fire();
    },
    _pub(topic, obj, opts){ return Night._r ? Night._r.pub(topic, obj, opts) : 0; },
    _pubNow(){ const st = Night.state(); if (st && st.r === 'host' && st.now) Night._pub(ROOT + st.c + '/now', { g: st.now.g, t: st.now.t }, { qos: 1, retain: true }); },
    /* host: say again which game is on and who's on which team (at most about once a second) */
    _sync(){
      if (Night._syncT || Night.dead) return;
      Night._syncT = setTimeout(() => {
        Night._syncT = null; const st = Night.state(); if (!st || st.r !== 'host') return;
        Night._pubNow(); Night._pub(ROOT + st.c + '/teams', Night.T, { qos: 1, retain: true });
      }, Math.max(60, 1100 - (Date.now() - (Night._syncAt || 0)))); Night._syncAt = Date.now();
    },
    /* The same room opened in a second tab: the newest one hosts, this one steps aside. */
    taken(){
      if (Night.dead) return; Night.dead = true;
      const d = document.createElement('div'); d.id = 'gnTaken'; d.setAttribute('role', 'alertdialog');
      d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(20,16,18,.96);color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:14px;padding:24px;font:600 18px/1.45 Archivo,system-ui,sans-serif';
      d.innerHTML = '<div style="font:400 30px/1.1 \'Bowlby One\',Impact,sans-serif">You\'re hosting this in another tab</div><div style="max-width:420px">That one is running the game now. Close this tab, or take over from here.</div><button type="button" style="min-height:52px;border:0;border-radius:12px;background:#e3262f;color:#fff;font:700 17px Archivo,system-ui,sans-serif;padding:10px 22px;cursor:pointer">Host from here</button>';
      d.querySelector('button').addEventListener('click', () => location.reload());
      (document.body || document.documentElement).appendChild(d);
    },
    _connect(st){
      if (typeof mqtt === 'undefined' || typeof BuzzRelay === 'undefined') return;
      for (const s of Night._stops) s(); Night._stops = []; clearTimeout(Night._jump);
      const gen = ++Night._gen, R = ROOT + st.c, host = st.r === 'host', born = Date.now(), sid = rid(8);
      Night.awake(); Night.T = blankT(); Night.gotT = false; Night.now = null; Night.solo = false; Night.hostAt = 0; Night.roster.clear(); Night._asks = {};
      let nowT = 0, goal = null, wasLive = 0;
      /* players follow the host to the current game, but only once they're on a team (when teams are on) */
      const target = () => {
        if (Night.needsTeam()) return here() === 'lobby' ? null : 'lobby';   // in a game without a team: go back to the lobby to pick one
        const g = Night.now;
        return g && GAMES[g] && GAMES[g].page !== here() ? g : null;
      };
      const follow = () => {
        if (host || gen !== Night._gen) return;
        const to = target(), key = to && to + '|' + Night.gotT; if (key === goal) return;
        clearTimeout(Night._jump); goal = key; if (!to) return;
        const wait = to === 'lobby' ? 2500 : !Night.gotT ? 4000 : here() === 'lobby' ? 600 : 1200;   // teams may still be on their way
        Night._jump = setTimeout(() => {
          goal = null; if (target() !== to) return follow();
          prep(to, 'play', st.c, st.n); location.href = urlFor(to, 'play', st.c);
          Night._jump = setTimeout(() => { goal = null; follow(); }, 9000);     // still here? (no signal at that moment) try again
        }, wait + Math.random() * 500);                                         // spread out, so 16 phones don't all load at the same instant
      };
      const hi = () => Night._pub(R + '/hi', { id: st.id, n: st.n, g: here(), nt: nowT, tt: Night.gotT ? Night.T.t || 0 : -1 });
      const claim = () => Night._pub(R + '/host', { sid, born });
      Night._r = BuzzRelay([R + '/now', R + '/teams', R + '/host'].concat(host ? [R + '/up', R + '/hi'] : []), (topic, m) => {
        if (gen !== Night._gen) return;
        const what = topic.slice(R.length + 1);
        if (what === 'host') {
          if (!host) { const was = Night.hostAt; Night.hostAt = Date.now(); if (Night.hostAt - was > 15000) Night._fire(); return; }
          if (m.sid && m.sid !== sid && !Night.dead) { if ((m.born || 0) > born) { Night.taken(); Night._r.end(); } else claim(); }
          return;
        }
        if (host) {
          if (Night.dead) return;
          if (what === 'up' && typeof m.id === 'string') { Night.roster.set(m.id, { id: m.id, n: cleanName(m.n) || (Night.roster.get(m.id) || {}).n || 'Player', g: (Night.roster.get(m.id) || {}).g, t: Date.now() }); Night._hostUp(m); return; }
          if (what === 'hi' && typeof m.id === 'string' && typeof m.n === 'string') {
            const isNew = !Night.roster.has(m.id), was = Night.roster.get(m.id);
            if (m.bye) Night.roster.delete(m.id); else Night.roster.set(m.id, { id: m.id, n: cleanName(m.n) || 'Player', g: m.g, t: Date.now() });
            const cur = Night.state();
            if (!m.bye && cur && cur.now && ((m.nt || 0) < cur.now.t || (m.tt == null ? 0 : m.tt) < (Night.T.t || 0))) Night._sync();   // this phone is behind: tell it again
            Night._hostAuto();
            if (isNew || !was || was.n !== m.n || Date.now() - was.t > 9000) Night._fire();
          }
          return;
        }
        if (what === 'teams') {
          if (typeof m.n === 'number' && (m.t || 0) >= (Night.T.t || 0)) {
            const had = Night.gotT && Night.T.n >= 2;
            Night.T = Object.assign(blankT(), m); if (m.set == null) Night.T.set = m.n >= 2;
            Night.gotT = true;
            const t = Night.myTeam(); if (t != null || Night.T.n >= 2 || had) ls.set('bz-team-' + st.c, t == null ? '' : String(t));
            Night._askTick(); Night._fire(); follow();
          }
          return;
        }
        if (what === 'now') {
          if (!GAMES[m.g] || (m.t || 0) < nowT) return;   // ignore an older game choice left on a slower relay
          nowT = m.t || 0; const ch = Night.now !== m.g; Night.now = m.g; Night.solo = !!m.solo; if (ch) Night._fire();
          follow();
        }
      }, (live, total) => {
        if (gen !== Night._gen) return;
        Night.online = live > 0; Night.relays = live + '/' + total;
        if (live > wasLive) { if (host) claim(); else hi(); }
        wasLive = live; Night._fire();
      });
      if (host) {
        Night._loadT();
        if (!Night.T.t) Night.T.t = Date.now();
        /* The page the host has open decides which game is on. Say so again on every load, so every relay has it,
           even one that was down when the host switched. */
        let nw = st.now;
        if (st.fresh || !nw || !GAMES[nw.g] || GAMES[nw.g].page !== here()) nw = { g: here(), t: later((nw || {}).t) };
        st.fresh = false; st.now = nw; Night.begin(st); Night.now = nw.g;
        Night._pubNow(); Night._pub(R + '/teams', Night.T, { qos: 1, retain: true });
        const mark = () => { if (ls.get('bz-night-code') === st.c) ls.set('bz-night-at', String(Date.now())); };
        mark(); claim(); Night._stops.push(BuzzRelay.every(4000, () => { if (!Night.dead) claim(); }), BuzzRelay.every(30000, mark));
      } else {
        Night._stops.push(BuzzRelay.every(6000, hi), BuzzRelay.every(500, () => Night._askTick()));
      }
      Night._stops.push(BuzzRelay.every(8000, () => Night._fire()));
    }
  };
  window.Night = Night;
  if (typeof BuzzRelay !== 'undefined') BuzzRelay.onWake(() => Night._fire());

  /* ---------- small floating bar on the game pages ---------- */
  function bar(st){
    const css = document.createElement('style');
    css.textContent = `
#gnBar{font:600 14px/1.2 Archivo,system-ui,sans-serif;position:relative;z-index:50}
#gnBar button{font:inherit;cursor:pointer;touch-action:manipulation}
#gnBar .pill{display:flex;align-items:center;gap:8px;background:#1a1517;color:#fff;border:0;min-height:44px}
#gnBar .pill b{color:#ffc928;letter-spacing:.06em}
#gnBar.gnhost .pill{width:100%;padding:9px max(5vw,16px);text-align:left}
#gnBar.gnhost .pill .gnsw{margin-left:auto;white-space:nowrap;flex:none;background:#ffc928;color:#1a1517;border-radius:99px;padding:6px 12px;font-weight:700}
#gnBar.gnplay{text-align:center;padding:26px 16px 30px}
#gnBar.gnplay .pill{margin:0 auto;border-radius:99px;padding:9px 16px}
#gnBar .sheet{background:#1a1517;color:#fff;border-radius:16px;padding:12px;width:min(320px,calc(100vw - 20px));box-shadow:0 8px 30px rgba(0,0,0,.4);text-align:left}
#gnBar.gnhost .sheet{position:absolute;right:max(4vw,10px);top:52px}
#gnBar.gnplay .sheet{margin:10px auto 0}
#gnBar .sheet p{margin:0 0 8px;color:#cfc6c8;font-weight:400}
#gnBar .sheet button{display:block;width:100%;text-align:left;margin:6px 0 0;min-height:46px;border-radius:10px;border:1.5px solid #4a3f42;background:#26201f;color:#fff;font-weight:700;font-size:15px;padding:8px 12px}
#gnBar .sheet button.on{border-color:#ffc928;color:#ffc928}
#gnBar .sheet button.x{background:transparent;border-color:transparent;color:#cfc6c8;font-weight:600}
#gnBar .hide{display:none}`;
    document.head.appendChild(css);
    /* host: a strip under the title, always in the same place. players: at the very bottom of the page, never over the buzzer. */
    const el = document.createElement('div'), top = document.querySelector('.top'); el.id = 'gnBar'; el.className = st.r === 'host' ? 'gnhost' : 'gnplay';
    el.innerHTML = `<button class="pill" type="button" aria-expanded="false"></button><div class="sheet hide"></div>`;
    if (st.r === 'host' && top) top.after(el); else document.body.appendChild(el);
    const pill = el.querySelector('.pill'), sheet = el.querySelector('.sheet');
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    // the game on now: the one the host last picked, if this is its page (both trivia rounds share a page)
    const cur = () => (Night.now && GAMES[Night.now] && GAMES[Night.now].page === here()) ? Night.now : here();
    let html = '';
    const draw = () => {
      let p, s;
      if (st.r === 'host') {
        const n = Night.players().length, c = cur();
        p = `<span>🎉 Game night <b>${st.c}</b> · ${n} in</span><span class="gnsw">Switch game ▾</span>`;
        s = `<p>Everyone's phone follows you to the game you pick.</p>` +
          Object.keys(GAMES).map(g => `<button type="button" data-g="${g}" class="${g === c ? 'on' : ''}">${g === c ? '● ' : ''}${GAMES[g].n}</button>`).join('');
      } else {
        p = `🎉 Game night <b>${st.c}</b>`;
        s = `<p>You're in as ${esc(st.n)}. Your phone switches games by itself.</p><button type="button" class="x" data-leave="1">Leave game night</button>`;
      }
      if (p + s === html) return; html = p + s; pill.innerHTML = p; sheet.innerHTML = s;
    };
    pill.addEventListener('click', () => { html = ''; draw(); const open = sheet.classList.toggle('hide') === false; pill.setAttribute('aria-expanded', String(open)); });
    let armed = 0;
    sheet.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.leave) {                                            // easy to hit by accident, so ask twice
        if (Date.now() - armed > 4000) { armed = Date.now(); b.textContent = 'Tap again to leave the game night'; return; }
        Night.leave(); el.remove(); location.href = './'; return;
      }
      if (b.dataset.g && b.dataset.g !== cur()) { b.textContent = 'Switching…'; Night.go(b.dataset.g); }
    });
    Night.onChange(() => {
      if (st.r === 'host') { if (sheet.classList.contains('hide')) draw(); }
      else el.style.display = Night.solo ? 'none' : '';   // a single game, not a game night: nothing to show
    });
    draw();
  }

  /* Is this page really the host's screen? (The host can also open the join screen in the same tab; that must not pull everyone's phones along.) */
  const hostScreen = () => here() === 'show' ? !/[?&]screen=/.test(location.search) : here() === 'lobby' ? location.hash !== '#join' : location.hash === '#host';
  const st = Night.state();
  if (st && /^[A-Z]{4}$/.test(st.c) && (st.r !== 'host' || hostScreen())) {
    Night._connect(st);
    if (here() !== 'lobby') {
      if (document.body) bar(st); else document.addEventListener('DOMContentLoaded', () => bar(st));
    }
  }
})();
