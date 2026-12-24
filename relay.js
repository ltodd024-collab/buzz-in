/* BuzzRelay: talks to several public MQTT relays at the same time.
   Every message goes out on every relay and duplicates are dropped on arrival, so two phones
   can always reach each other as long as they share one working relay.

   - Everything on a page shares ONE set of connections (fewer sockets, faster joins).
   - When a phone wakes up or changes network, dead connections are found and replaced right away.
   - The first two relays are on port 443 (the normal secure web port), which almost every network allows.
   Tried on Dec 24, 2026 with 21 devices on one Wi-Fi: Coreflux, FlashMQ and MQTTGO delivered everything (0.1-0.4 s);
   EMQX is quick but dropped a third or more; ConnectMQ takes 10 devices per network; HiveMQ ran 15 s behind;
   mqtt.eclipseprojects.io and test.mosquitto.org weren't answering at all. */
(function () {
  const URLS = window.BUZZ_MQTT_URLS || [
    'wss://iot.coreflux.cloud:443/mqtt',
    'wss://demo.flashmq.org:443/mqtt',
    'wss://broker.emqx.io:8084/mqtt',
    'wss://mqttgo.io:8084/mqtt'
  ];
  const PRE = 'buzzin-ltg/v3/';
  const now = () => Date.now();
  const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
  const oops = e => setTimeout(() => { throw e; });

  /* ---------- steady timers ----------
     Browsers slow ordinary timers right down in background tabs. A tiny worker keeps these ticking,
     so a host who looks at another tab doesn't drop everyone. */
  const jobs = [];
  let ticking = false;
  function tick(){
    const t = now();
    for (const j of jobs.slice()) if (t >= j.at || j.at - t > j.ms * 2) { j.at = t + j.ms; try { j.fn(); } catch (e) { oops(e); } }
  }
  function every(ms, fn){
    const j = { ms, fn, at: now() + ms }; jobs.push(j);
    if (!ticking) {
      ticking = true; setInterval(tick, 250);
      try { const w = new Worker(URL.createObjectURL(new Blob(['setInterval(function(){postMessage(0)},250)'], { type: 'text/javascript' }))); w.onmessage = tick; w.onerror = () => {}; } catch (e) {}
    }
    return () => { const i = jobs.indexOf(j); if (i >= 0) jobs.splice(i, 1); };
  }

  /* ---------- links: one per relay, shared by every channel on the page ---------- */
  const links = [], chans = new Set();
  const keep = new Map();                       // retained messages this page owns: given again to a relay each time it comes back
  const ECHO = PRE + 'echo/' + rid(16);         // private topic for checking that a connection is really alive
  const wakers = [];
  const topicsNow = () => [...new Set([ECHO].concat(...[...chans].map(c => [...c.topics])))];
  const alive = L => !!(L.c && L.c.connected);

  function send(L, topic, s, o){ try { L.c.publish(topic, s, o); return 1; } catch (e) { return 0; } }
  function fire(){ for (const ch of [...chans]) ch.state(); }

  function listen(L, topics){                   // a relay counts as ready once it confirms our subscriptions
    const gen = L.gen, c = L.c; if (!alive(L) || !topics.length) return;
    let done = false;
    const ok = () => { if (done || gen !== L.gen || !c.connected) return; done = true; for (const t of topics) L.on.add(t); if (!L.rtt) probe(L); fire(); };
    c.subscribe(topics, { qos: 1 }, err => {
      if (!err) return ok();
      if (done || gen !== L.gen || !c.connected) return;
      done = true; setTimeout(() => { if (gen === L.gen) listen(L, topics); }, 900);
    });
    setTimeout(ok, 2500);
  }
  function dial(L){
    const gen = ++L.gen; L.t0 = L.rx = now(); L.on = new Set(); L.probing = 0;
    let c;
    try { c = L.c = mqtt.connect(L.url, { clientId: 'bz_' + rid(14), clean: true, reconnectPeriod: 2500, connectTimeout: 8000, keepalive: 20, queueQoSZero: false, resubscribe: false }); }
    catch (e) { L.c = null; return; }
    c.on('connect', () => {
      if (gen !== L.gen) return;
      L.rx = now(); L.on = new Set(); L.fails = 0; c.options.reconnectPeriod = 2500;
      for (const [topic, s] of keep) send(L, topic, s, { qos: 1, retain: true });
      listen(L, topicsNow());
    });
    c.on('reconnect', () => { if (gen === L.gen) L.t0 = now(); });
    const lost = () => { if (gen !== L.gen) return; L.on = new Set(); fire(); };
    c.on('close', () => {                       // a relay that keeps refusing while others work (full, or down): try it less and less often
      if (gen === L.gen) c.options.reconnectPeriod = links.some(x => x !== L && alive(x)) ? Math.min(2500 * 2 ** Math.min(L.fails = (L.fails || 0) + 1, 4), 30000) : 2500;
    });
    c.on('close', lost); c.on('offline', lost); c.on('error', () => {});
    c.on('message', (topic, buf, packet) => {
      if (gen !== L.gen) return;
      L.rx = now();
      let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; }
      if (!m || typeof m !== 'object') return;
      if (topic === ECHO) { if (m.e && m.e === L.probing) { L.rtt = Math.max(1, now() - m.e); L.probing = 0; } return; }
      for (const ch of [...chans]) if (ch.topics.has(topic) && ch.fresh(m.mid)) { try { ch.onMsg(topic, m, !!(packet && packet.retain)); } catch (e) { oops(e); } }
    });
  }
  function redial(L){ const c = L.c; L.c = null; L.gen++; L.on = new Set(); try { c && c.end(true); } catch (e) {} fire(); dial(L); }

  /* Is this "open" connection really alive? Phones that slept or changed network often hold dead ones. */
  function probe(L, ms){
    if (!alive(L) || !L.on.has(ECHO) || L.probing) return;
    const gen = L.gen, t = L.probing = now();
    send(L, ECHO, JSON.stringify({ e: t }), { qos: 0 });
    setTimeout(() => { if (gen === L.gen && L.probing === t) { L.probing = 0; redial(L); } }, ms || 3000);
  }
  function wake(){
    for (const L of links) {
      if (alive(L)) { L.probing = 0; probe(L, 1500); }
      else if (now() - L.t0 > 1500) redial(L);  // don't sit out the retry timer
    }
    for (const fn of wakers) try { fn(); } catch (e) { oops(e); }
  }
  let hidAt = 0, lastTick = now();
  function start(){
    if (links.length || typeof mqtt === 'undefined') return;
    for (const url of URLS) { const L = { url, gen: 0, c: null, on: new Set(), t0: 0, rx: 0, rtt: 0, probing: 0 }; links.push(L); }
    for (const L of links) dial(L);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') hidAt = now();
      else { const away = hidAt ? now() - hidAt : 0; hidAt = 0; if (away > 1500) wake(); }
    });
    window.addEventListener('online', wake);
    every(1000, () => {                         // a long gap between ticks means the device was asleep
      const t = now(), gap = t - lastTick; lastTick = t;
      if (gap > 6000) return wake();
      if (!links.some(alive)) for (const L of links) if (L.fails > 1 && L.c && L.c.reconnectTimer) { L.fails = 0; redial(L); }   // lost the last one: the ones we'd been leaving alone get tried right now
      const quiet = Math.min(...links.filter(alive).map(L => t - L.rx));   // nothing from any relay
      for (const L of links) if (alive(L) && (t - L.rx > 11000 || (quiet > 5500 && quiet < 1e9))) probe(L);
    });
  }
  // a page brought back by the Back button is a frozen copy: load it fresh
  window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });

  /* ---------- channels: what the rest of the code uses ---------- */
  function BuzzRelay(topics, onMsg, onState){
    const seen = new Set(), order = [];
    const ch = {
      topics: new Set(topics), core: topics.slice(), onMsg, n: -1,
      fresh(id){ if (!id) return true; if (seen.has(id)) return false; seen.add(id); order.push(id); if (order.length > 3000) seen.delete(order.shift()); return true; },
      live(){ return links.filter(L => alive(L) && L.on.has(ECHO) && ch.core.every(t => L.on.has(t))).length; },
      state(){ const n = ch.live(); if (n === ch.n) return; ch.n = n; try { onState && onState(n, links.length); } catch (e) { oops(e); } }
    };
    const mine = new Set();
    chans.add(ch); start();
    for (const L of links) listen(L, [...ch.topics].filter(t => !L.on.has(t)));
    setTimeout(() => { if (chans.has(ch)) ch.state(); });
    return {
      get live(){ return ch.live(); },
      get total(){ return links.length; },
      sub(t){ if (ch.topics.has(t)) return; ch.topics.add(t); for (const L of links) if (!L.on.has(t)) listen(L, [t]); },
      pub(topic, obj, opts){
        const o = Object.assign({ qos: 0 }, opts || {}), s = JSON.stringify(Object.assign({}, obj, { mid: rid(10) }));
        if (o.retain) { keep.set(topic, s); mine.add(topic); }
        let sent = 0;
        for (const L of links) if (alive(L)) sent += send(L, topic, s, o);
        return sent;
      },
      end(){
        if (!chans.delete(ch)) return;
        for (const t of mine) keep.delete(t);
        const still = new Set(topicsNow());
        for (const t of ch.topics) if (!still.has(t)) for (const L of links) { if (L.on.delete(t) && alive(L)) try { L.c.unsubscribe(t); } catch (e) {} }
      }
    };
  }
  BuzzRelay.every = every;
  BuzzRelay.onWake = fn => { wakers.push(fn); };
  BuzzRelay.wake = wake;
  BuzzRelay.root = PRE;
  BuzzRelay.info = () => links.map(L => ({ name: L.url.replace(/^wss?:\/\//, '').replace(/[:/].*$/, ''), up: alive(L) && L.on.has(ECHO), ms: L.rtt }));
  BuzzRelay.probe = () => { for (const L of links) { L.probing = 0; probe(L, 4000); } };
  window.BuzzRelay = BuzzRelay;
})();
