/* A small stand-in for the parts of PeerJS that Buzz In uses (Peer, connect, DataConnection),
   carried over public MQTT brokers (see relay.js) instead of a direct phone-to-phone link.
   Direct links (WebRTC) often fail between phones on different networks; brokers relay
   every message over a normal secure web socket, so it works on any Wi-Fi or mobile data. */
(function () {
  const ROOT = 'buzzin-ltg/v2/';
  const PING_MS = 4000, DEAD_MS = 13000, ACK_MS = 6000;
  const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
  const safe = s => String(s).replace(/[^A-Za-z0-9_-]/g, '_');

  class Emitter {
    constructor(){ this._h = {}; }
    on(ev, fn){ (this._h[ev] = this._h[ev] || []).push(fn); return this; }
    _emit(ev, ...a){ for (const fn of (this._h[ev] || []).slice()) { try { fn(...a); } catch (e) { setTimeout(() => { throw e; }); } } }
  }

  class DataConnection extends Emitter {
    constructor(owner, remote, cid){ super(); this._o = owner; this.peer = remote; this.cid = cid; this.open = false; this._seen = Date.now(); }
    send(d){ if (this.open) this._o._pub(this.peer, { k: 'msg', cid: this.cid, d }); }
    close(){ if (!this.open && this._closed) return; this._o._pub(this.peer, { k: 'bye', cid: this.cid }); this._down(); }
    _up(){ if (this.open) return; this.open = true; this._seen = Date.now(); this._emit('open'); }
    _down(){ const was = this.open || !this._closed; this.open = false; this._closed = true; this._o._conns.delete(this.peer + '|' + this.cid); if (was) this._emit('close'); }
  }

  class Peer extends Emitter {
    constructor(id, opts){
      super();
      if (id && typeof id === 'object') { opts = id; id = null; }
      this.id = id || ('p' + rid(10));
      this.open = false; this.disconnected = false; this.destroyed = false;
      this._conns = new Map();
      if (typeof mqtt === 'undefined' || typeof BuzzRelay === 'undefined') { setTimeout(() => this._emit('error', { type: 'network', message: 'connection library missing' })); return; }
      this._r = BuzzRelay([ROOT + safe(this.id)], (topic, m) => this._recv(m), (live) => this._state(live));
      this._timer = setInterval(() => this._tick(), PING_MS);
    }
    get relays(){ return this._r ? this._r.live + '/' + this._r.total : '0/0'; }
    _state(live){
      if (this.destroyed) return;
      if (live > 0) {
        if (!this.open) { this.open = true; setTimeout(() => this._emit('open', this.id), 250); }  // give the subscription a moment
        else if (this.disconnected) this.disconnected = false;
      } else if (this.open && !this.disconnected) { this.disconnected = true; this._emit('disconnected'); }
    }
    _pub(to, m){ if (!this._r) return; m.from = this.id; m.mid = undefined; this._r.pub(ROOT + safe(to), m); }
    _recv(m){
      if (!m || typeof m.from !== 'string' || typeof m.cid !== 'string') return;
      const key = m.from + '|' + m.cid;
      let conn = this._conns.get(key);
      if (m.k === 'hello') {
        if (!conn) { conn = new DataConnection(this, m.from, m.cid); this._conns.set(key, conn); this._emit('connection', conn); }
        this._pub(m.from, { k: 'ack', cid: m.cid });
        setTimeout(() => conn._up(), 0);
        return;
      }
      if (!conn) { if (m.k === 'msg' || m.k === 'ping') this._pub(m.from, { k: 'bye', cid: m.cid }); return; }
      conn._seen = Date.now();
      if (m.k === 'ack') conn._up();
      else if (m.k === 'msg') { if (!conn.open) conn._up(); conn._emit('data', m.d); }
      else if (m.k === 'bye') conn._down();
    }
    _tick(){
      const now = Date.now();
      for (const conn of [...this._conns.values()]) {
        if (!conn.open) continue;
        if (now - conn._seen > DEAD_MS) conn._down();
        else this._pub(conn.peer, { k: 'ping', cid: conn.cid });
      }
    }
    connect(remote){
      const conn = new DataConnection(this, remote, rid(8));
      this._conns.set(remote + '|' + conn.cid, conn);
      const hello = () => this._pub(remote, { k: 'hello', cid: conn.cid });
      hello(); const again = setTimeout(hello, 1500), third = setTimeout(hello, 3500);
      setTimeout(() => { clearTimeout(again); clearTimeout(third); if (!conn.open && !conn._closed && !this.destroyed) { this._conns.delete(remote + '|' + conn.cid); conn._closed = true; this._emit('error', { type: 'peer-unavailable', message: 'Could not reach ' + remote }); } }, ACK_MS);
      return conn;
    }
    reconnect(){ /* the broker clients reconnect by themselves */ }
    destroy(){
      if (this.destroyed) return;
      this.destroyed = true; this.open = false; clearInterval(this._timer);
      for (const conn of [...this._conns.values()]) { try { conn.close(); } catch (e) {} }
      try { this._r && this._r.end(); } catch (e) {}
    }
  }
  window.Peer = Peer;
})();
