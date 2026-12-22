/* Game Night: one room code for the whole night.
   The host picks a game; every player's phone follows to that game by itself.
   Uses the same public MQTT relay as peer-mqtt.js. The current game is a "retained"
   message, so a phone that joins late (or reloads) goes straight to the right game. */
(function () {
  const ROOT = 'buzzin-ltg/v2/night/';
  const GAMES = {
    /* page: which page the game runs on. Both trivia rounds are Buzz In, so players' phones stay put between them. */
    lobby: { n: 'Lobby', page: 'lobby', host: 'night.html#host', play: 'night.html' },
    buzz:  { n: 'Trivia · Round 1', page: 'buzz', host: 'index.html#host', play: 'index.html?room={c}#play', code: 'bz-host-code', name: 'bz-name' },
    buzz2: { n: 'Trivia · Round 2', page: 'buzz', host: 'index.html?round=2#host', play: 'index.html?room={c}#play', code: 'bz-host-code', name: 'bz-name' },
    show:  { n: 'Category Showdown', page: 'show', host: 'duel.html', play: 'duel.html?screen={c}', code: 'bz-duel-code' },
    geo:   { n: 'Where in the World?', page: 'geo', host: 'geo.html#host', play: 'geo.html?room={c}#play', code: 'bz-geo-code', name: 'bz-geo-name' }
  };
  const ls = { get(k){ try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v){ try { localStorage.setItem(k, v); } catch (e) {} } };
  const ss = { get(k){ try { return sessionStorage.getItem(k); } catch (e) { return null; } }, set(k, v){ try { sessionStorage.setItem(k, v); } catch (e) {} }, del(k){ try { sessionStorage.removeItem(k); } catch (e) {} } };
  const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');

  function here(){
    const f = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
    if (f === 'night.html') return 'lobby';
    if (f === 'duel.html') return 'show';
    if (f === 'geo.html') return 'geo';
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
  const cleanName = s => String(s || '').replace(/[<>&"]/g, '').trim().slice(0, 20);
  function smallestTeam(T){ const c = Array(T.n).fill(0); for (const id in T.a) if (T.a[id] < T.n) c[T.a[id]]++; return c.indexOf(Math.min(...c)); }
  const Night = {
    GAMES, here, COLORS, T: blankT(),
    /* ---- teams (host keeps the master copy and publishes it) ---- */
    _tKey(){ const st = Night.state(); return st ? 'bz-night-teams-' + st.c : ''; },
    _loadT(){ try { const t = JSON.parse(ls.get(Night._tKey()) || 'null'); if (t && typeof t.n === 'number') { Night.T = Object.assign(blankT(), t); if (t.set == null) Night.T.set = t.n >= 2; } } catch (e) {} },
    setT(T){
      const st = Night.state(); if (!st || st.r !== 'host') return;
      T.t = Date.now(); delete T.mid; Night.T = T; ls.set(Night._tKey(), JSON.stringify(T));
      Night._pub(ROOT + st.c + '/teams', Object.assign({}, T), { qos: 1, retain: true });
      Night._fire();
    },
    teamNames(){ const T = Night.T; return T.n >= 2 ? Array.from({ length: T.n }, (_, i) => T.names[i] || 'Team ' + (i + 1)) : null; },
    myTeam(){ const st = Night.state(); if (!st || st.r !== 'play') return null; const t = Night.T.a[st.id]; return Night.T.n >= 2 && Number.isInteger(t) && t < Night.T.n ? t : null; },
    up(m){ const st = Night.state(); if (!st || st.r !== 'play') return; m.id = st.id; m.n = st.n; Night._pub(ROOT + st.c + '/up', m, { qos: 1 }); },
    /* Called by a game page when it starts hosting. The page's home link goes to the host menu, and a game
       hosted on its own tells the join screen which game its code belongs to (a game night's lobby already does). */
    hostPage(code){
      for (const a of document.querySelectorAll('.top a[href="./"], .top h1 a')) a.href = 'host.html';
      if (Night.state() || typeof BuzzRelay === 'undefined' || typeof mqtt === 'undefined' || !/^[A-Z]{4}$/.test(code || '')) return;
      const r = BuzzRelay([], () => {}, () => {}), t = Date.now();
      r.pub(ROOT + code + '/now', { g: here(), t, solo: 1 }, { qos: 1, retain: true });
      r.pub(ROOT + code + '/teams', { n: 0, set: true, t }, { qos: 1, retain: true });
      setTimeout(() => r.end(), 20000);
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
      if (m.k === 'join') {
        if (!T.pick || !Number.isInteger(m.team) || m.team < 0 || m.team >= T.n) return;
        const cur = T.a[m.id], has = Number.isInteger(cur) && cur < T.n;
        if (has && cur !== m.team && T.phase !== 'set') return;   // no switching once naming has started; late joiners can still pick
        const nt = JSON.parse(JSON.stringify(T));
        if (cur !== m.team) { nt.a[m.id] = m.team; delete nt.votes[m.id]; delete nt.sug[m.id]; }
        nt.who[m.id] = cleanName(m.n) || (Night.roster.get(m.id) || {}).n || nt.who[m.id] || 'Player';
        Night.setT(nt); return;
      }
      const team = T.a[m.id]; if (!Number.isInteger(team)) return;
      const nt = JSON.parse(JSON.stringify(T));
      if (m.k === 'sug' && T.phase === 'suggest') { const t = String(m.t || '').replace(/[<>&"]/g, '').trim().slice(0, 24); if (!t) delete nt.sug[m.id]; else nt.sug[m.id] = t; }
      else if (m.k === 'vote' && T.phase === 'vote' && m.for !== m.id && T.a[m.for] === team && T.sug[m.for]   // never your own idea
        && !(T.dec || {})[team] && (!(T.re || {})[team] || T.re[team].includes(m.for))) nt.votes[m.id] = m.for;   // in a revote, only the tied ideas
      else return;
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
    leave(){ ss.del('bz-night'); if (Night._r) { Night._r.end(); Night._r = null; } Night.online = false; },
    roster: new Map(), now: null, _subs: [],
    onChange(fn){ Night._subs.push(fn); },
    _fire(){ for (const fn of Night._subs) try { fn(); } catch (e) {} },
    players(){ const t = Date.now(); return [...Night.roster.values()].filter(p => t - p.t < 25000).sort((a, b) => a.n.localeCompare(b.n)); },
    /* Host only: switch everyone to a game. */
    go(g){
      const st = Night.state(); if (!st || st.r !== 'host' || !GAMES[g]) return;
      let left = false;
      const move = () => { if (left) return; left = true; prep(g, 'host', st.c, ''); location.href = urlFor(g, 'host', st.c); };
      Night._pub(ROOT + st.c + '/now', { g, t: Date.now() }, { qos: 1, retain: true });
      setTimeout(move, 900);
    },
    _pub(topic, obj, opts, cb){ if (Night._r) return Night._r.pub(topic, obj, opts, cb); if (cb) cb(); },
    _connect(st){
      if (typeof mqtt === 'undefined' || typeof BuzzRelay === 'undefined') return;
      const topics = [ROOT + st.c + '/now', ROOT + st.c + '/hi', ROOT + st.c + '/teams'].concat(st.r === 'host' ? [ROOT + st.c + '/up'] : []);
      let nowT = 0, jump = null, wasLive = 0;
      /* players follow the host to the current game, but only once they're on a team (when teams are on) */
      const follow = () => {
        if (st.r !== 'play') return;
        clearTimeout(jump);
        if (Night.needsTeam()) {
          // somehow in a game without a team: go back to the lobby to pick one (re-checked, in case a newer team list is on its way)
          if (here() !== 'lobby') jump = setTimeout(() => { if (Night.needsTeam()) location.href = urlFor('lobby', 'play', st.c); }, 2500);
          return;
        }
        const g = Night.now;
        if (!g || !GAMES[g] || GAMES[g].page === here()) return;
        prep(g, 'play', st.c, st.n);
        jump = setTimeout(() => { location.href = urlFor(g, 'play', st.c); }, here() === 'lobby' ? 700 : 1500);
      };
      const hi = () => Night._pub(ROOT + st.c + '/hi', { id: st.id, n: st.n, g: here() });
      Night._r = BuzzRelay(topics, (topic, m) => {
        if (topic.endsWith('/up')) { if (st.r === 'host') Night._hostUp(m); return; }
        if (topic.endsWith('/teams')) {
          if (st.r === 'play' && typeof m.n === 'number' && (m.t || 0) >= (Night.T.t || 0)) {
            Night.T = Object.assign(blankT(), m); if (m.set == null) Night.T.set = m.n >= 2;
            Night.gotT = true;
            const t = Night.myTeam(); ls.set('bz-team-' + st.c, t == null ? '' : String(t));
            Night._fire(); follow();
          }
          return;
        }
        if (topic.endsWith('/hi')) {
          if (typeof m.id === 'string' && typeof m.n === 'string') {
            if (m.bye) Night.roster.delete(m.id); else Night.roster.set(m.id, { id: m.id, n: cleanName(m.n) || 'Player', g: m.g, t: Date.now() });
            if (st.r === 'host') Night._hostAuto();
            Night._fire();
          }
          return;
        }
        if (!GAMES[m.g] || (m.t || 0) < nowT) return;   // ignore an older game choice left on a slower relay
        nowT = m.t || 0; Night.now = m.g; Night.solo = !!m.solo; Night._fire();
        follow();
      }, (live, total) => {
        Night.online = live > 0; Night.relays = live + '/' + total;
        if (live > 0 && !wasLive && st.r === 'play') hi();
        wasLive = live; Night._fire();
      });
      if (st.r === 'host') {
        Night.T = blankT(); Night._loadT();
        Night._pub(ROOT + st.c + '/teams', Object.assign({}, Night.T), { qos: 1, retain: true });
        if (st.fresh) { st.fresh = false; Night.begin(st); Night._pub(ROOT + st.c + '/now', { g: 'lobby', t: Date.now() }, { qos: 1, retain: true }); }
      }
      if (st.r === 'play') setInterval(hi, 8000);
      setInterval(() => Night._fire(), 10000);
    }
  };
  window.Night = Night;

  /* ---------- small floating bar on the game pages ---------- */
  function bar(st){
    const css = document.createElement('style');
    css.textContent = `
#gnBar{position:fixed;left:10px;bottom:10px;z-index:9999;font:600 14px/1.2 Archivo,system-ui,sans-serif}
#gnBar .pill{display:flex;align-items:center;gap:8px;background:#1a1517;color:#fff;border:0;border-radius:99px;padding:9px 14px;box-shadow:0 4px 16px rgba(0,0,0,.3);cursor:pointer;min-height:40px}
#gnBar .pill b{color:#ffc928;letter-spacing:.06em}
#gnBar .sheet{position:absolute;left:0;bottom:50px;background:#1a1517;color:#fff;border-radius:16px;padding:12px;width:min(300px,calc(100vw - 20px));box-shadow:0 8px 30px rgba(0,0,0,.4)}
#gnBar .sheet p{margin:0 0 8px;color:#cfc6c8;font-weight:400}
#gnBar .sheet button{display:block;width:100%;text-align:left;margin:6px 0 0;min-height:44px;border-radius:10px;border:1.5px solid #4a3f42;background:#26201f;color:#fff;font:700 15px Archivo,system-ui,sans-serif;padding:8px 12px;cursor:pointer}
#gnBar .sheet button.on{border-color:#ffc928;color:#ffc928}
#gnBar .sheet button.x{background:transparent;border-color:transparent;color:#cfc6c8;font-weight:600}
#gnBar .hide{display:none}
body{padding-bottom:64px}`;
    document.head.appendChild(css);
    const el = document.createElement('div'); el.id = 'gnBar';
    el.innerHTML = `<div class="sheet hide"></div><button class="pill" type="button" aria-expanded="false"></button>`;
    document.body.appendChild(el);
    const pill = el.querySelector('.pill'), sheet = el.querySelector('.sheet');
    // the game on now: the one the host last picked, if this is its page (both trivia rounds share a page)
    const cur = () => (Night.now && GAMES[Night.now] && GAMES[Night.now].page === here()) ? Night.now : here();
    const draw = () => {
      if (st.r === 'host') {
        const n = Night.players().length, c = cur();
        pill.innerHTML = `🎉 Game night <b>${st.c}</b> · ${n} in · Switch ▴`;
        sheet.innerHTML = `<p>Everyone's phone follows you to the game you pick.</p>` +
          Object.keys(GAMES).map(g => `<button type="button" data-g="${g}" class="${g === c ? 'on' : ''}">${g === c ? '● ' : ''}${GAMES[g].n}</button>`).join('');
      } else {
        pill.innerHTML = `🎉 Game night <b>${st.c}</b>`;
        sheet.innerHTML = `<p>You're in as ${st.n.replace(/[<>&"]/g, '')}. Your phone switches games by itself.</p><button type="button" class="x" data-leave="1">Leave game night</button>`;
      }
    };
    pill.addEventListener('click', () => { const open = sheet.classList.toggle('hide') === false; pill.setAttribute('aria-expanded', String(open)); });
    sheet.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.leave) { Night.leave(); el.remove(); return; }
      if (b.dataset.g && b.dataset.g !== cur()) { b.textContent = 'Switching…'; Night.go(b.dataset.g); }
    });
    Night.onChange(() => {
      if (st.r === 'host') { if (sheet.classList.contains('hide')) draw(); }
      else el.style.display = Night.solo ? 'none' : '';   // a single game, not a game night: nothing to show
    });
    draw();
  }

  const st = Night.state();
  if (st && /^[A-Z]{4}$/.test(st.c)) {
    Night._connect(st);
    if (here() !== 'lobby') {
      if (document.body) bar(st); else document.addEventListener('DOMContentLoaded', () => bar(st));
    }
  }
})();
