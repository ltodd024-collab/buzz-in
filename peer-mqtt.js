/* Host <-> phones link for the games, carried over public MQTT relays (see relay.js).
   Same basic shape as PeerJS (Peer, connect, DataConnection), plus what a party needs:

   - share(state): the host publishes the current state once and every phone gets it. Each version is
     numbered, the host keeps repeating the latest number, and a phone that missed one asks for it.
     So every phone always ends up on the newest state, never an older one.
   - send(): anything a phone sends (a buzz, a guess) is repeated until the host confirms it got it,
     and is delivered once and in order.
   - A phone that reconnects replaces its old connection instead of fighting with it.
   - Only one page can host a room: the newest one wins and older ones step aside. */
(function () {
  const ROOT = 'buzzin-ltg/v3/';
  const BEAT = 3000, HOST_DEAD = 10000, PHONE_DEAD = 16000, ACK_MS = 6000;
  const now = () => Date.now();
  const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
  const safe = s => String(s).replace(/[^A-Za-z0-9_-]/g, '_');

  class Emitter {
    constructor(){ this._h = {}; }
    on(ev, fn){ (this._h[ev] = this._h[ev] || []).push(fn); return this; }
    _emit(ev, ...a){ for (const fn of (this._h[ev] || []).slice()) { try { fn(...a); } catch (e) { setTimeout(() => { throw e; }); } } }
  }

  class DataConnection extends Emitter {
    constructor(owner, remote, cid){
      super(); this._o = owner; this.peer = remote; this.cid = cid; this.open = false; this._closed = false; this._seen = now();
      this._n = 0; this._out = new Map();          // sent, not confirmed yet
      this._next = 1; this._buf = new Map();       // received, waiting for an earlier one
      this._cn = 0; this._knocks = 0; this._knockAt = 0; this._needAt = 0; this._by = 0;
    }
    send(d){ if (!this.open) return false; this._out.set(++this._n, { d, at: 0, tries: 0 }); this._tx(this._n); return true; }
    close(){ if (this._closed) return; this._o._pub(this.peer, { k: 'bye', cid: this.cid }); this._down(); }
    _tx(n){ const o = this._out.get(n); if (!o) return; o.at = now(); o.tries++; this._o._pub(this.peer, { k: 'msg', cid: this.cid, n, d: o.d }); }
    _retry(t){ for (const [n, o] of [...this._out]) if (t - o.at > Math.min(350 * o.tries, 2000)) this._tx(n); }
    _rx(n, d){
      this._o._pub(this.peer, { k: 'ok', cid: this.cid, n });
      if (!Number.isInteger(n) || n < this._next || this._buf.has(n) || this._buf.size > 200) return;
      this._buf.set(n, d);
      while (this._buf.has(this._next)) { const x = this._buf.get(this._next); this._buf.delete(this._next++); this._emit('data', x); }
    }
    _state(cn, d){ if (cn > this._cn) { this._cn = cn; this._emit('data', d); } }
    _up(){ if (this.open || this._closed) return; this.open = true; this._seen = now(); this._emit('open'); }
    _down(){ if (this._closed) return; this.open = false; this._closed = true; this._out.clear(); this._o._conns.delete(this.peer + '|' + this.cid); this._emit('close'); }
  }

  class Peer extends Emitter {
    constructor(id, opts){
      super();
      if (id && typeof id === 'object') { opts = id; id = null; }
      this.isHost = !!id; this.id = id || ('p' + rid(12)); this.sid = rid(8); this.born = now();
      this.open = false; this.disconnected = false; this.destroyed = false; this._was = 0;
      this._conns = new Map(); this._cn = 0; this._last = null; this._say = []; this._alls = new Set(); this._hostUpAt = 0; this._stops = [];
      if (typeof mqtt === 'undefined' || typeof BuzzRelay === 'undefined') { setTimeout(() => this._emit('error', { type: 'network', message: 'connection library missing' })); return; }
      this._in = ROOT + safe(this.id); this._all = this._in + '/all';
      this._r = BuzzRelay(this.isHost ? [this._in, this._all] : [this._in], (topic, m) => topic === this._in ? this._recv(m) : this._heard(topic, m), live => this._links(live));
      this._stops = [BuzzRelay.every(BEAT, () => this._beat()), BuzzRelay.every(250, () => this._work())];
      BuzzRelay.onWake(() => this._woke());
      if (!this.isHost) { this._gone = () => { for (const c of this._conns.values()) if (c.open) this._pub(c.peer, { k: 'bye', cid: c.cid }); }; window.addEventListener('pagehide', this._gone); }
    }
    get relays(){ return this._r ? this._r.live + '/' + this._r.total : '0/0'; }
    get live(){ return this._r ? this._r.live : 0; }

    /* ---- host: one state for everyone ---- */
    share(d){
      if (this.destroyed || !this._r) return;
      this._cn = Math.max(now(), this._cn + 1); this._last = d;
      this._r.pub(this._all, { k: 'cast', sid: this.sid, cn: this._cn, d });
      const t = now(); this._say = [t + 300, t + 900, t + 1800];   // repeat just the number soon after, so a phone that missed it finds out quickly
    }
    _hb(to, cid){ const m = { k: 'hb', sid: this.sid, born: this.born, cn: this._cn }; if (to) { m.cid = cid; this._pub(to, m); } else if (this._r) this._r.pub(this._all, m); }
    _give(c){ if (this._last !== null) this._pub(c.peer, { k: 'cast', cid: c.cid, sid: this.sid, cn: this._cn, d: this._last }); }

    /* ---- plumbing ---- */
    _pub(to, m){ if (!this._r) return; m.from = this.id; this._r.pub(ROOT + safe(to), m); }
    _links(live){
      if (this.destroyed) return;
      const more = live > this._was; this._was = live;
      if (live > 0) {
        if (!this.open) { this.open = true; if (this.isHost) this._hb(); this._emit('open', this.id); }
        else if (this.disconnected) { this.disconnected = false; this._emit('reconnected'); }
        if (more) this._woke();                     // a relay just came (back): catch up through it
      } else if (this.open && !this.disconnected) { this.disconnected = true; this._emit('disconnected'); }
    }
    _woke(){
      if (this.destroyed || !this.open) return;
      const t = now();
      if (this.isHost) {
        if (t - (this._beatAt || t) > 6000) for (const c of this._conns.values()) c._seen = t;   // we were the ones asleep: don't hold the silence against the phones
        return this._hb();
      }
      for (const c of [...this._conns.values()]) {
        if (!c.open) { this._knock(c); continue; }
        if (t - c._seen > 5000 && !c._by) c._by = t + 3000;              // silence for a while: if nobody answers soon, start over
        this._ask(c, true); for (const n of [...c._out.keys()]) c._tx(n);
      }
    }
    _beat(){
      const t = now(), late = t - (this._beatAt || t) > 9000; this._beatAt = t;
      if (this.isHost) {
        if (late) for (const c of this._conns.values()) c._seen = t;
        this._hb();
        for (const c of [...this._conns.values()]) if (t - c._seen > PHONE_DEAD) c._down();
      } else for (const c of [...this._conns.values()]) {
        if (!c.open) continue;
        if (late) { c._by = t + 3000; this._ask(c, true); }            // this phone was asleep: check in first, start over only if nobody answers
        else if (!c._by && t - c._seen > HOST_DEAD) c._down();
        else this._pub(c.peer, { k: 'ping', cid: c.cid });
      }
    }
    _work(){
      const t = now();
      if (this._say.length && t >= this._say[0]) { while (this._say.length && t >= this._say[0]) this._say.shift(); this._hb(); }
      for (const c of [...this._conns.values()]) {
        if (c.open) { if (c._by && t > c._by) c._down(); else c._retry(t); }
        else if (!this.isHost) {
          if (t - c._t0 > ACK_MS) { this._conns.delete(c.peer + '|' + c.cid); c._closed = true; this._emit('error', { type: 'peer-unavailable', message: 'Could not reach ' + c.peer }); }
          else if (t - c._knockAt > Math.min(500 + 300 * c._knocks, 1800)) this._knock(c);
        }
      }
    }
    _knock(c){ if (now() - c._knockAt < 250) return; c._knockAt = now(); c._knocks++; this._pub(c.peer, { k: 'hello', cid: c.cid }); }
    /* phone: "am I up to date?" The host answers with the newest state, or just its number, or "I don't know you" (then we say hello again) */
    _ask(c, force){ const t = now(); if (!force && t - c._needAt < 700) return; c._needAt = t; this._pub(c.peer, { k: 'need', cid: c.cid, cn: c._cn }); }

    /* messages on a room's "everyone" topic */
    _heard(topic, m){
      if (this.isHost) {                            // only other hosts of this room talk here
        if (m.k !== 'hb' || !m.sid || m.sid === this.sid || this.destroyed) return;
        if ((m.born || 0) > this.born) { this._emit('error', { type: 'taken', message: 'Hosted from another page' }); this.destroy(true); }
        else if (now() - (this._tellAt || 0) > 800) { this._tellAt = now(); this._hb(); }
        return;
      }
      let c = null; for (const x of this._conns.values()) if (ROOT + safe(x.peer) + '/all' === topic) c = x;
      if (!c) { if (m.k === 'hb' && now() - this._hostUpAt > 800) { this._hostUpAt = now(); this._emit('hostup'); } return; }
      if (!c.open) { if (m.k === 'hb') this._knock(c); return; }
      if (m.sid !== c.sid) {
        if (m.k === 'hb' && (m.born || 0) > (c.born || 0)) { this._hostUpAt = now(); c._down(); this._emit('hostup'); }   // the host's page was reloaded: join the new one now
        return;
      }
      c._seen = now(); c._by = 0;
      if (m.k === 'cast') c._state(m.cn, m.d);
      else if (m.k === 'hb' && m.cn > c._cn) this._ask(c);
    }
    /* messages to this page only */
    _recv(m){
      if (this.destroyed || !m || typeof m.from !== 'string' || typeof m.cid !== 'string') return;
      const key = m.from + '|' + m.cid; let c = this._conns.get(key);
      if (this.isHost && m.k === 'hello') {
        if (!c) {
          for (const old of [...this._conns.values()]) if (old.peer === m.from) old._down();   // same phone, new connection: finish with the old one first
          c = new DataConnection(this, m.from, m.cid); this._conns.set(key, c); this._emit('connection', c);
        }
        c._seen = now();
        this._pub(m.from, { k: 'ack', cid: m.cid, sid: this.sid, born: this.born });
        c._up(); this._give(c);
        return;
      }
      if (!c) { if (this.isHost && (m.k === 'msg' || m.k === 'ping' || m.k === 'need')) this._pub(m.from, { k: 'bye', cid: m.cid }); return; }
      c._seen = now(); c._by = 0;
      if (m.k === 'ack') { if (!c.open) { c.sid = m.sid; c.born = m.born; c._up(); } }
      else if (m.k === 'msg') { if (c.open) c._rx(m.n, m.d); }
      else if (m.k === 'ok') c._out.delete(m.n);
      else if (m.k === 'need') { if (this._cn > (m.cn || 0) && this._last !== null) this._give(c); else this._hb(c.peer, c.cid); }
      else if (m.k === 'cast') { if (c.open && m.sid === c.sid) c._state(m.cn, m.d); }
      else if (m.k === 'bye') c._down();
    }
    connect(remote){
      const c = new DataConnection(this, remote, rid(8)), all = ROOT + safe(remote) + '/all';
      c._t0 = now(); this._conns.set(remote + '|' + c.cid, c);
      if (this._r && !this._alls.has(all)) { this._alls.add(all); this._r.sub(all); }
      this._knock(c);
      return c;
    }
    reconnect(){ /* the relay links look after themselves */ }
    destroy(quiet){
      if (this.destroyed) return;
      this.destroyed = true; this.open = false; for (const s of this._stops) s();
      if (this._gone) window.removeEventListener('pagehide', this._gone);
      for (const c of [...this._conns.values()]) { try { quiet ? c._down() : c.close(); } catch (e) {} }
      try { this._r && this._r.end(); } catch (e) {}
    }
  }
  window.Peer = Peer;
})();
