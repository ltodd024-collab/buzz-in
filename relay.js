/* BuzzRelay: talks to several public MQTT brokers at the same time.
   Every message goes out on every broker and duplicates are dropped on arrival,
   so two phones can always reach each other as long as they share one working broker.
   The first broker is on port 443 (the normal secure web port), which almost every
   Wi-Fi and mobile network allows. */
(function () {
  const URLS = window.BUZZ_MQTT_URLS || [
    'wss://mqtt.eclipseprojects.io:443/mqtt',
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt'
  ];
  const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');

  function BuzzRelay(topics, onMsg, onState){
    const seen = new Set(), order = [];
    const mark = id => { if (seen.has(id)) return false; seen.add(id); order.push(id); if (order.length > 2000) seen.delete(order.shift()); return true; };
    const clients = [];
    let ended = false;
    const live = () => clients.filter(c => c.connected).length;
    const fire = () => { try { onState && onState(live(), clients.length); } catch (e) {} };
    for (const url of URLS) {
      let c;
      try { c = mqtt.connect(url, { clientId: 'bz_' + rid(12), clean: true, reconnectPeriod: 3000, connectTimeout: 8000, keepalive: 30, queueQoSZero: false }); }
      catch (e) { continue; }
      c._url = url;
      clients.push(c);
      c.on('connect', () => { if (topics.length) c.subscribe(topics.slice(), { qos: 1 }); fire(); });
      c.on('offline', fire); c.on('close', fire);
      c.on('error', () => {});
      c.on('message', (topic, buf, packet) => {
        let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; }
        if (!m || typeof m !== 'object') return;
        if (m.mid && !mark(m.mid + '|' + topic)) return;
        try { onMsg(topic, m, !!(packet && packet.retain)); } catch (e) { setTimeout(() => { throw e; }); }
      });
    }
    return {
      get live(){ return live(); },
      get total(){ return clients.length; },
      sub(t){ topics.push(t); for (const c of clients) if (c.connected) c.subscribe(t, { qos: 1 }); },
      pub(topic, obj, opts, cb){
        obj.mid = obj.mid || rid(10);
        const s = JSON.stringify(obj), o = Object.assign({ qos: 0 }, opts || {});
        let sent = 0;
        for (const c of clients) {
          if (!c.connected && !o.retain) continue;   // live messages only go where they can arrive now
          try { c.publish(topic, s, o); sent++; } catch (e) {}
        }
        if (cb) setTimeout(cb, sent ? 150 : 0);
        return sent;
      },
      end(){ if (ended) return; ended = true; for (const c of clients) try { c.end(true); } catch (e) {} }
    };
  }
  window.BuzzRelay = BuzzRelay;
})();
