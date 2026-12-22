/* Game Night: one room code for the whole night.
   The host picks a game; every player's phone follows to that game by itself.
   Uses the same public MQTT relay as peer-mqtt.js. The current game is a "retained"
   message, so a phone that joins late (or reloads) goes straight to the right game. */
(function () {
  const BROKERS = (window.BUZZ_MQTT_URLS || ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt']);
  const ROOT = 'buzzin-ltg/v2/night/';
  const GAMES = {
    lobby: { n: 'Lobby', host: 'night.html#host', play: 'night.html' },
    buzz:  { n: 'Buzz In', host: 'index.html#host', play: 'index.html?room={c}#play', code: 'bz-host-code', name: 'bz-name' },
    show:  { n: 'Category Showdown', host: 'duel.html', play: 'duel.html?screen={c}', code: 'bz-duel-code' },
    meme:  { n: "Don't Forget the Meme", host: 'meme.html#host', play: 'meme.html?room={c}#play', code: 'bz-meme-code', name: 'bz-meme-name' },
    geo:   { n: 'Where in the World?', host: 'geo.html#host', play: 'geo.html?room={c}#play', code: 'bz-geo-code', name: 'bz-geo-name' }
  };
  const ls = { get(k){ try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v){ try { localStorage.setItem(k, v); } catch (e) {} } };
  const ss = { get(k){ try { return sessionStorage.getItem(k); } catch (e) { return null; } }, set(k, v){ try { sessionStorage.setItem(k, v); } catch (e) {} }, del(k){ try { sessionStorage.removeItem(k); } catch (e) {} } };
  const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');

  function here(){
    const f = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
    if (f === 'night.html') return 'lobby';
    if (f === 'duel.html') return 'show';
    if (f === 'meme.html') return 'meme';
    if (f === 'geo.html') return 'geo';
    return 'buzz';
  }
  function urlFor(g, role, code){ return GAMES[g][role].replace('{c}', code); }
  /* Before going to a game: hosts reuse the night's room code, players reuse their name. */
  function prep(g, role, code, name){
    const G = GAMES[g];
    if (role === 'host' && G.code) ls.set(G.code, code);
    if (role === 'play' && G.name && name) ls.set(G.name, name);
  }

  const Night = {
    GAMES, here,
    state(){ try { return JSON.parse(ss.get('bz-night') || 'null'); } catch (e) { return null; } },
    begin(st){ ss.set('bz-night', JSON.stringify(st)); },
    leave(){ ss.del('bz-night'); if (Night._c) try { Night._c.end(true); } catch (e) {} },
    roster: new Map(), now: null, _subs: [],
    onChange(fn){ Night._subs.push(fn); },
    _fire(){ for (const fn of Night._subs) try { fn(); } catch (e) {} },
    players(){ const t = Date.now(); return [...Night.roster.values()].filter(p => t - p.t < 25000).sort((a, b) => a.n.localeCompare(b.n)); },
    /* Host only: switch everyone to a game. */
    go(g){
      const st = Night.state(); if (!st || st.r !== 'host' || !GAMES[g]) return;
      const msg = JSON.stringify({ g, t: Date.now() });
      let left = false;
      const move = () => { if (left) return; left = true; prep(g, 'host', st.c, ''); location.href = urlFor(g, 'host', st.c); };
      try { Night._c.publish(ROOT + st.c + '/now', msg, { qos: 1, retain: true }, move); } catch (e) {}
      setTimeout(move, 1200);
    },
    _connect(st){
      if (typeof mqtt === 'undefined') return;
      let bi = 0;
      const start = () => {
        const c = Night._c = mqtt.connect(BROKERS[bi % BROKERS.length], { clientId: 'bzn_' + rid(12), clean: true, reconnectPeriod: 2000, connectTimeout: 8000, keepalive: 30 });
        let ok = false;
        const fail = setTimeout(() => { if (!ok) { try { c.end(true); } catch (e) {} bi++; start(); } }, 9000);
        c.on('connect', () => {
          ok = true; clearTimeout(fail); Night.online = true; Night._fire();
          c.subscribe([ROOT + st.c + '/now', ROOT + st.c + '/hi'], { qos: 1 });
          if (st.r === 'host' && st.fresh) { st.fresh = false; Night.begin(st); c.publish(ROOT + st.c + '/now', JSON.stringify({ g: 'lobby', t: Date.now() }), { qos: 1, retain: true }); }
          if (st.r === 'play') hi();
        });
        c.on('offline', () => { Night.online = false; Night._fire(); });
        c.on('error', () => {});
        c.on('message', (topic, buf) => {
          let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; }
          if (topic.endsWith('/hi')) {
            if (m && typeof m.id === 'string' && typeof m.n === 'string') {
              if (m.bye) Night.roster.delete(m.id); else Night.roster.set(m.id, { id: m.id, n: m.n.slice(0, 20), g: m.g, t: Date.now() });
              Night._fire();
            }
            return;
          }
          if (!m || !GAMES[m.g]) return;
          Night.now = m.g; Night._fire();
          if (st.r === 'play' && m.g !== here()) {
            prep(m.g, 'play', st.c, st.n);
            setTimeout(() => { location.href = urlFor(m.g, 'play', st.c); }, here() === 'lobby' ? 600 : 1500);
          }
        });
      };
      const hi = () => { try { Night._c.publish(ROOT + st.c + '/hi', JSON.stringify({ id: st.id, n: st.n, g: here() }), { qos: 0 }); } catch (e) {} };
      start();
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
    const draw = () => {
      if (st.r === 'host') {
        const n = Night.players().length;
        pill.innerHTML = `🎉 Game night <b>${st.c}</b> · ${n} in · Switch ▴`;
        sheet.innerHTML = `<p>Everyone's phone follows you to the game you pick.</p>` +
          Object.keys(GAMES).map(g => `<button type="button" data-g="${g}" class="${g === here() ? 'on' : ''}">${g === here() ? '● ' : ''}${GAMES[g].n}</button>`).join('');
      } else {
        pill.innerHTML = `🎉 Game night <b>${st.c}</b>`;
        sheet.innerHTML = `<p>You're in as ${st.n.replace(/[<>&"]/g, '')}. Your phone switches games by itself.</p><button type="button" class="x" data-leave="1">Leave game night</button>`;
      }
    };
    pill.addEventListener('click', () => { const open = sheet.classList.toggle('hide') === false; pill.setAttribute('aria-expanded', String(open)); });
    sheet.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.leave) { Night.leave(); el.remove(); return; }
      if (b.dataset.g && b.dataset.g !== here()) { b.textContent = 'Switching…'; Night.go(b.dataset.g); }
    });
    Night.onChange(() => { if (st.r === 'host' && sheet.classList.contains('hide')) draw(); });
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
