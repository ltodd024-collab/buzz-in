/* A small stand-in for the parts of PeerJS that Buzz In uses (Peer, connect, DataConnection),
   carried over a public MQTT message broker instead of a direct phone-to-phone link.
   Direct links (WebRTC) often fail between phones on different networks; a broker relays
   every message over a normal secure web socket, so it works on any Wi-Fi or mobile data. */
(function () {
  const BROKERS = (window.BUZZ_MQTT_URLS || [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt'
  ]);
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
      this._bi = 0;
      this._start();
      this._timer = setInterval(() => this._tick(), PING_MS);
    }
    _inbox(id){ return ROOT + safe(id); }
    _start(){
      if (typeof mqtt === 'undefined') { setTimeout(() => this._emit('error', { type: 'network', message: 'mqtt library missing' })); return; }
      const url = BROKERS[this._bi % BROKERS.length];
      const c = this._c = mqtt.connect(url, { clientId: 'bz_' + rid(12), clean: true, reconnectPeriod: 2000, connectTimeout: 8000, keepalive: 30 });
      let ok = false;
      const fail = setTimeout(() => { if (!ok && !this.destroyed) { try { c.end(true); } catch (e) {} this._bi++; this._start(); } }, 9000);
      c.on('connect', () => {
        ok = true; clearTimeout(fail);
        c.subscribe(this._inbox(this.id), { qos: 0 }, err => {
          if (err) { this._emit('error', { type: 'server-error', message: String(err) }); return; }
          const first = !this.open; this.open = true;
          if (this.disconnected) { this.disconnected = false; }
          if (first) this._emit('open', this.id);
        });
      });
      c.on('offline', () => { if (this.open && !this.disconnected) { this.disconnected = true; this._emit('disconnected'); } });
      c.on('message', (topic, buf) => { let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; } this._recv(m); });
      c.on('error', () => {});
    }
    _pub(to, m){ if (!this._c) return; m.from = this.id; try { this._c.publish(this._inbox(to), JSON.stringify(m), { qos: 0 }); } catch (e) {} }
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
      hello(); const again = setTimeout(hello, 1500);
      setTimeout(() => { clearTimeout(again); if (!conn.open && !conn._closed && !this.destroyed) { this._conns.delete(remote + '|' + conn.cid); conn._closed = true; this._emit('error', { type: 'peer-unavailable', message: 'Could not reach ' + remote }); } }, ACK_MS);
      return conn;
    }
    reconnect(){ /* the MQTT client reconnects by itself */ }
    destroy(){
      if (this.destroyed) return;
      this.destroyed = true; this.open = false; clearInterval(this._timer);
      for (const conn of [...this._conns.values()]) { try { conn.close(); } catch (e) {} }
      try { this._c && this._c.end(true); } catch (e) {}
    }
  }
  window.Peer = Peer;
})();
