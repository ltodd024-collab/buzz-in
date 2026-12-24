/* The host's own phone as the remote, so the big screen never has to show an answer.

   The host opens phone.html on their phone. It asks which host screen is open, connects by itself, and gets
   the answers and the buttons. (Scanning the code on the host screen does the same thing.)
   - The link belongs to this device, not to a room: the phone finds its way back after a refresh,
     a change of game or a new room code, so it's set up once for the night.
   - The first phone gets it. Another phone has to tap "Use this phone", and then the first one is out.
   - With two tabs open on this device, the one you're looking at is the one the phone runs.
   - If the phone drops off, the buttons come back on the host screen by themselves (still without answers). */
(function () {
  const KEY = 'bz-host-phone', HERE = 'bz-ans-here', NAME = 'hostphone-', FIND = 'buzzin-ltg/v3/hostphone/';
  const ls = { get(k){ try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v){ try { localStorage.setItem(k, v); } catch (e) {} } };
  const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
  const load = () => { try { const r = JSON.parse(ls.get(KEY) || 'null'); return r && /^\w{10,}$/.test(r.k || '') ? r : null; } catch (e) { return null; } };
  const keep = r => { ls.set(KEY, JSON.stringify(r)); return r; };
  const link = k => location.origin + location.pathname.replace(/[^/]*$/, '') + 'phone.html#' + k;
  const small = window.matchMedia('(max-width:640px)');

  const CSS = `
.hpbox{display:flex;flex-wrap:wrap;gap:10px 14px;align-items:center;background:var(--card);border:2px dashed var(--line);border-radius:16px;padding:12px 14px;margin:12px 0}
.hpbox>div{flex:1 1 220px}.hpbox p{margin:2px 0 0}.hpbox.on{border-style:solid;border-color:var(--ok)}
.hprow{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;background:var(--card);border:2px dashed var(--line);border-radius:14px;padding:10px 14px}
.hprow .hl{font-size:13px;font-weight:700;color:var(--muted)}
.hprow .hv{flex:1 1 160px;font:400 clamp(20px,3vw,28px)/1.1 "Bowlby One",Impact,sans-serif;overflow-wrap:anywhere}
.hprow .hoff{flex:1 1 180px;font-weight:600}
#hpOv{position:fixed;inset:0;z-index:9999;background:rgba(13,10,11,.88);display:flex;align-items:center;justify-content:center;padding:16px}
#hpOv .bx{background:var(--bg);color:var(--ink);border-radius:20px;padding:22px;width:min(420px,100%);max-height:100%;overflow:auto;text-align:center}
#hpOv h2{margin:0 0 10px}#hpOv p{margin:10px 0}
#hpOv .hq{background:#fff;border-radius:12px;padding:10px;width:min(250px,64vw);margin:0 auto}#hpOv .hq svg{width:100%;height:auto;display:block}
#hpOv .ln{font-size:12px;color:var(--muted);overflow-wrap:anywhere}
#hpOv .bs{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}`;

  /* o: state() -> what the phone should show · act(m) -> do what a button on the phone asks · change(on) · before() -> about to cover the screen with the code
     code() -> the room code · name -> the game · dead() -> this page has been replaced by another one */
  window.HostPhone = function (o) {
    let rec = load() || keep({ k: rid(16), id: '' }), peer = null, conn = null, was = null, box = null, row = null, ansNow = null, ov = null, lost = false, finder = null;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    const on = () => !!(conn && conn.open && Date.now() - conn._seen < 8000);
    const here = () => { const v = ls.get(HERE); return v === '1' || (v !== '0' && small.matches); };   // a phone-sized host page is the host's own phone
    const put = (el, h) => { if (el && el._h !== h) { el._h = h; el.innerHTML = h; } };
    const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    function push(){ if (conn && conn.open) conn.send(Object.assign({ t: 'hs' }, o.state())); }
    function check(){
      const v = on(); if (v === was) return;
      was = v; document.body.classList.toggle('hp', v); draw(); if (v) close(); o.change && o.change(v);
    }
    function start(){
      if (peer) peer.destroy(true); conn = null; lost = false;
      if (typeof Peer === 'undefined') return;
      const me = peer = new Peer(NAME + rec.k);
      me.on('connection', c => {
        c.on('data', m => {
          if (!m || typeof m !== 'object' || peer !== me) return;
          if (m.t === 'hi' && typeof m.id === 'string') {
            const id = m.id.slice(0, 40);
            if (rec.id && rec.id !== id && !m.take) { c.send({ t: 'no' }); return; }
            if (rec.id !== id) { if (conn && conn !== c && conn.open) conn.send({ t: 'no' }); rec.id = id; keep(rec); }
            conn = c; push(); check(); draw();
          } else if (m.t === 'do' && c === conn) o.act(m);
        });
        c.on('close', () => { if (conn === c) { conn = null; check(); } });
      });
      me.on('error', e => { if (e && e.type === 'taken' && peer === me) { peer = conn = null; lost = true; check(); draw(); } });    // another tab on this device has it now
    }
    /* back to this tab: the phone comes along */
    function back(){ if (lost && document.visibilityState === 'visible' && !(o.dead && o.dead())) { rec = load() || rec; start(); draw(); } }
    document.addEventListener('visibilitychange', back); window.addEventListener('focus', back); document.addEventListener('pointerdown', back);
    /* a phone asks which host screen is open: tell it how to get in */
    function listen(){
      if (typeof BuzzRelay === 'undefined' || typeof mqtt === 'undefined') return;
      finder = BuzzRelay([FIND + 'ask'], (topic, m) => {
        if (!m || m.k !== 'ask' || !/^h\w{10,40}$/.test(m.from || '') || !peer || lost || (o.dead && o.dead())) return;
        finder.pub(FIND + m.from, { k: 'here', key: rec.k, code: o.code ? o.code() : '', game: o.name || '', mine: rec.id === m.from, free: !rec.id });
      });
    }
    /* a new code: whichever phone had the old one is out */
    function fresh(){
      const old = peer; if (conn && conn.open) conn.send({ t: 'no' });
      peer = conn = null; if (old) setTimeout(() => old.destroy(true), 2000);      // long enough for the old phone to hear it's out
      rec = keep({ k: rid(16), id: '' }); start(); check(); draw(); open();
    }

    function draw(){
      const v = on();
      if (box) {
        box.className = 'hpbox' + (v ? ' on' : '');
        put(box, small.matches && !rec.id ? `<div><b>This phone is your host phone</b><p class="note">It shows the answers and the buttons. For the big screen, use the TV link above: it shows neither.</p></div>`
          : v ? `<div><b>Host phone connected ✓</b><p class="note">It has the answers and the buttons. This screen has neither.</p></div><button class="btn small" type="button" data-hp="new">Use a different phone</button>`
          : rec.id ? `<div><b>Looking for your host phone…</b><p class="note">Open the host phone link on it again. It connects by itself.</p></div><button class="btn small" type="button" data-hp="show">Show the code</button><button class="btn small" type="button" data-hp="new">Use a different phone</button>`
          : `<div><b>Host phone</b><p class="note">Open your host phone link on your phone. It connects by itself and gets the answer with Yes and No. This screen shows neither.</p></div><button class="btn small" type="button" data-hp="show">Scan a code instead</button>`);
      }
      if (row && ansNow) {
        const a = ansNow;
        row.classList.toggle('open', !!a.open);
        put(row, a.open ? `<span class="hl">${esc(a.label || 'Answer')}</span><span class="hv">${esc(a.text)}</span>`
          : here() ? `<span class="hl">Answer</span><span class="hv">${esc(a.text)}</span><button class="btn small" type="button" data-hp="hide">Hide</button>`
          : `<span class="hoff">Answers stay off this screen.</span><button class="btn small" type="button" data-hp="show">Connect your phone</button><button class="btn small" type="button" data-hp="here">Show here</button>`);
      }
    }
    function open(){
      if (on()) return; close(); o.before && o.before();
      const u = link(rec.k); ov = document.createElement('div'); ov.id = 'hpOv'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-label', 'Connect your phone');
      let q = ''; try { const c = qrcode(0, 'M'); c.addData(u); c.make(); q = c.createSvgTag({ cellSize: 4, margin: 2, scalable: true }); } catch (e) {}
      ov.innerHTML = `<div class="bx"><h2>Host phone</h2><div class="hq">${q}</div><p>Scan this with <b>your own phone</b>. It gets the answers, so don't let a guest scan it.</p><p class="ln">${esc(u)}</p><div class="bs"><button class="btn small" type="button" data-hp="copy">Copy link</button><button class="btn small" type="button" data-hp="close">Close</button></div></div>`;
      document.body.appendChild(ov);
    }
    function close(){ if (ov) { ov.remove(); ov = null; } }
    document.addEventListener('click', async e => {
      if (ov && e.target === ov) return close();
      const b = e.target.closest && e.target.closest('[data-hp]'); if (!b) return;
      const k = b.dataset.hp;
      if (k === 'show') open(); else if (k === 'close') close(); else if (k === 'new') fresh();
      else if (k === 'here' || k === 'hide') { ls.set(HERE, k === 'here' ? '1' : '0'); draw(); }
      else if (k === 'copy') { try { await navigator.clipboard.writeText(link(rec.k)); b.textContent = 'Copied!'; } catch (x) { b.textContent = 'Copy the link above'; } }
    });
    document.addEventListener('keydown', e => { if (ov && e.key === 'Escape') close(); });
    small.addEventListener && small.addEventListener('change', draw);

    start(); listen();
    const tick = typeof BuzzRelay !== 'undefined' && BuzzRelay.every ? BuzzRelay.every : (ms, fn) => setInterval(fn, ms); tick(1000, check);
    return {
      push, get on(){ return on(); },
      box(el){ box = el; draw(); },
      row(el){ row = el; el.classList.add('hprow'); draw(); },
      /* the answer to the card on screen. open: it's been revealed to everyone, so it can show anywhere */
      ans(text, opened, label){ ansNow = { text, open: opened, label }; draw(); }
    };
  };
})();
