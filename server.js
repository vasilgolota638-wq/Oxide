// OLD OXIDE — сервер мультиплеера (socket.io)
// Работает и с "type":"module", и без него. Нужен только пакет socket.io.
(async () => {
  const http = await import('http');
  const fs = await import('fs');
  const path = await import('path');
  const sio = await import('socket.io');
  const Server = sio.Server || (sio.default && sio.default.Server);
  const ROOT = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  const PORT = process.env.PORT || 3000;

  // ---------- раздача index.html ----------
  const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    if (url === '/' || url === '/index.html') {
      fs.readFile(path.join(ROOT, 'index.html'), (err, data) => {
        if (err) { res.writeHead(500); res.end('index.html not found'); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(data);
      });
    } else if (url === '/health') {
      res.writeHead(200); res.end('ok');
    } else {
      res.writeHead(404); res.end('not found');
    }
  });

  const io = new Server(server, { cors: { origin: '*' } });

  // ---------- общие подарки у ёлки ----------
  // Волны подарков идут по часам сервера (каждые 30 минут), сервер помнит только какие уже открыты.
  const GIFT_INTERVAL = 30 * 60 * 1000;
  const GIFT_FILE = path.join(ROOT, 'gifts-state.json');
  const giftsOpened = new Map();                 // id подарка -> номер волны
  try {
    const saved = JSON.parse(fs.readFileSync(GIFT_FILE, 'utf8'));
    if (Array.isArray(saved)) for (const e of saved) if (Array.isArray(e) && typeof e[0] === 'string') giftsOpened.set(e[0], +e[1] || 0);
  } catch (e) { /* файла ещё нет — это нормально */ }
  function saveGifts() { fs.writeFile(GIFT_FILE, JSON.stringify([...giftsOpened]), () => {}); }
  function giftPayload() {
    const cur = Math.floor(Date.now() / GIFT_INTERVAL);
    for (const [id, w] of giftsOpened) if (w < cur - 5) giftsOpened.delete(id);
    return { opened: [...giftsOpened.keys()], now: Date.now() };
  }

  // ---------- игроки ----------
  const players = {};
  const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

  function cleanBags(a) {
    const out = [];
    if (!Array.isArray(a)) return out;
    for (const b of a.slice(0, 5)) {
      if (!b || typeof b.i !== 'string') continue;
      const it = [];
      if (Array.isArray(b.it)) {
        for (const e of b.it.slice(0, 40)) {
          if (!Array.isArray(e) || typeof e[0] !== 'string') continue;
          const c = Math.floor(num(e[1]));
          if (c > 0) it.push([e[0].slice(0, 20), Math.min(9999, c)]);
        }
      }
      if (!it.length) continue;
      out.push({ i: b.i.slice(0, 60), x: clamp(num(b.x), -2000, 2000), z: clamp(num(b.z), -2000, 2000), n: str(b.n, 24) || 'игрок', it });
    }
    return out;
  }
  function cleanLooted(a) {
    return Array.isArray(a) ? a.filter(s => typeof s === 'string').slice(0, 10).map(s => s.slice(0, 60)) : [];
  }
  function cleanHits(a) {
    const out = [];
    if (!Array.isArray(a)) return out;
    for (const h of a.slice(0, 10)) {
      if (!h || typeof h.to !== 'string') continue;
      out.push({ to: h.to.slice(0, 60), dmg: clamp(Math.floor(num(h.dmg)), 0, 60), seq: Math.floor(num(h.seq)) });
    }
    return out;
  }

  io.on('connection', socket => {
    players[socket.id] = { active: false, name: 'Игрок', x: 0, z: 0, yaw: 0, hp: 100, held: null, bags: [], looted: [], hits: [] };
    let hitTimes = [];
    socket.emit('gifts', giftPayload());           // время сервера + уже открытые подарки

    // открыть подарок: получает тот, кто успел первым
    socket.on('gift', (d, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (!d || typeof d.id !== 'string' || !/^\d{1,9}:[0-5]$/.test(d.id)) return reply({ ok: false });
      const w = +d.id.split(':')[0], cur = Math.floor(Date.now() / GIFT_INTERVAL);
      if (w > cur + 1 || w < cur - 4) return reply({ ok: false });
      if (giftsOpened.has(d.id)) return reply({ ok: false });
      giftsOpened.set(d.id, w);
      saveGifts();
      reply({ ok: true });
      io.emit('gifts', giftPayload());
    });

    // позиция, здоровье, предмет в руках, сумки
    socket.on('me', d => {
      const p = players[socket.id];
      if (!p || !d || typeof d !== 'object') return;
      p.active = !!d.active;
      const nm = str(d.name, 24).trim();
      p.name = nm || p.name;
      p.x = clamp(num(d.x), -2000, 2000);
      p.z = clamp(num(d.z), -2000, 2000);
      p.yaw = num(d.yaw);
      p.hp = clamp(num(d.hp, 100), 0, 100);
      p.held = typeof d.held === 'string' ? d.held.slice(0, 20) : null;
      p.bags = cleanBags(d.bags);
      p.looted = cleanLooted(d.looted);
      p.hits = cleanHits(d.hits);
    });

    // удар по игроку: пересылаем жертве
    socket.on('hit', d => {
      if (!d || typeof d.to !== 'string' || d.to === socket.id) return;
      const t = players[d.to];
      if (!players[socket.id] || !t || !t.active) return;
      const now = Date.now();
      hitTimes = hitTimes.filter(x => now - x < 1000);
      if (hitTimes.length >= 25) return;          // защита от спама
      hitTimes.push(now);
      const dmg = clamp(Math.floor(num(d.dmg)), 0, 60);
      if (!dmg) return;
      io.to(d.to).emit('hit', { from: socket.id, to: d.to, dmg, seq: Math.floor(num(d.seq)) });
    });

    socket.on('disconnect', () => { delete players[socket.id]; });
  });

  // рассылка состояния ~20 раз в секунду
  setInterval(() => {
    if (io.engine && io.engine.clientsCount) io.volatile.emit('state', players);
  }, 50);

  // раз в 30 секунд пересылаем всем время сервера и список открытых подарков
  setInterval(() => { if (io.engine && io.engine.clientsCount) io.emit('gifts', giftPayload()); }, 30000);

  server.listen(PORT, () => console.log('OLD OXIDE server on port ' + PORT));
})();
