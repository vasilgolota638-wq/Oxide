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

  // ---------- раздача index.html (gzip + ETag: на телефоне грузится в разы быстрее) ----------
  const zlib = await import('zlib');
  const INDEX = path.join(ROOT, 'index.html');
  let _idx = null;   // кэш в памяти: перечитывается и пережимается только если файл изменился
  function loadIndex(cb) {
    fs.stat(INDEX, (e, st) => {
      if (e) return cb(e);
      if (_idx && _idx.mtime === st.mtimeMs && _idx.size === st.size) return cb(null, _idx);
      fs.readFile(INDEX, (e2, raw) => {
        if (e2) return cb(e2);
        const tag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16);
        _idx = { mtime: st.mtimeMs, size: st.size, raw, gz: zlib.gzipSync(raw, { level: 9 }), etag: tag + '"', etagGz: tag + '-gz"' };
        cb(null, _idx);
      });
    });
  }
  const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    if (url === '/' || url === '/index.html') {
      loadIndex((err, f) => {
        if (err) { res.writeHead(500); res.end('index.html not found'); return; }
        const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
        const etag = gz ? f.etagGz : f.etag;
        const h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'ETag': etag, 'Vary': 'Accept-Encoding' };
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, h); res.end(); return; }   // файл не менялся — ничего не качаем
        if (gz) { h['Content-Encoding'] = 'gzip'; res.writeHead(200, h); res.end(f.gz); }
        else { res.writeHead(200, h); res.end(f.raw); }
      });
    } else if (url === '/health') {
      res.writeHead(200); res.end('ok');
    } else {
      res.writeHead(404); res.end('not found');
    }
  });

  const io = new Server(server, { cors: { origin: '*' } });

  // ---------- игровой ID, кик и бан ----------
  const crypto = await import('crypto');
  const BAN_FILE = path.join(ROOT, 'bans.json');
  const bans = new Map();                        // ID -> { n: имя, r: причина }
  try { for (const [id, n] of JSON.parse(fs.readFileSync(BAN_FILE, 'utf8'))) bans.set(id, typeof n === 'string' ? { n, r: '' } : n); } catch (e) { /* банов ещё нет */ }
  const saveBans = () => fs.writeFile(BAN_FILE, JSON.stringify([...bans]), () => {});
  const gidOf = uid => crypto.createHash('sha256').update('oo-gid|' + uid).digest('hex').slice(0, 8).toUpperCase();
  const checks = new Set();                      // кто сейчас на проверке
  const fails = new Map();                       // защита от подбора пароля
  io.use((socket, next) => {
    const raw = String((socket.handshake.auth && socket.handshake.auth.uid) || '');
    if (!/^[0-9a-f]{32}$/.test(raw)) return next(new Error('bad-id'));
    socket.gid = gidOf(raw);
    const ban = bans.get(socket.gid);
    next(ban ? Object.assign(new Error('banned'), { data: { reason: ban.r } }) : undefined);
  });
  io.on('connection', socket => {
    socket.emit('gid', socket.gid);
    if (checks.has(socket.gid)) socket.emit('check', true);   // перезаход не снимает проверку
    socket.on('adm', (d, ack) => {
      if (typeof ack !== 'function') return;
      const ip = socket.handshake.address, now = Date.now();
      const bad = (fails.get(ip) || []).filter(t => now - t < 60000);
      if (bad.length >= 5) return ack({ ok: false, msg: 'Слишком много попыток, подожди минуту' });
      // тот же пароль, что открывает админ-панель (ADMIN_PASSWORD тоже подходит, если задан)
      const given = String((d && d.pass) || ''), extra = process.env.ADMIN_PASSWORD;
      const right = crypto.createHash('sha256').update('oo-admin|' + given).digest('hex') === ADMIN_HASH || (!!extra && given === extra);
      if (!right) { bad.push(now); fails.set(ip, bad); return ack({ ok: false, msg: 'Неверный пароль', auth: true }); }
      const id = String(d.gid || '').trim().toUpperCase();
      const targets = [...io.sockets.sockets.values()].filter(s => s.gid === id);
      const reason = String(d.reason || '').trim().slice(0, 120);
      if (d.cmd === 'ban' || d.cmd === 'kick') {
        if (!/^[0-9A-F]{8}$/.test(id)) return ack({ ok: false, msg: 'ID состоит из 8 знаков' });
        if (id === socket.gid) return ack({ ok: false, msg: 'Это твой ID' });
        if (d.cmd === 'ban') { bans.set(id, { n: (targets[0] && players[targets[0].id] && players[targets[0].id].name) || 'игрок', r: reason }); saveBans(); }
        for (const s of targets) { s.emit('kicked', d.cmd, reason); s.disconnect(true); }
      } else if (d.cmd === 'unban') { bans.delete(id); saveBans(); }
      else if (d.cmd === 'check' || d.cmd === 'uncheck') {
        if (id === socket.gid) return ack({ ok: false, msg: 'Это твой ID' });
        if (d.cmd === 'check') checks.add(id); else checks.delete(id);
        for (const s of targets) s.emit('check', d.cmd === 'check');
      } else if (d.cmd === 'tp') {
        const p = targets[0] && players[targets[0].id];
        return ack(p && p.active !== false ? { ok: true, tp: { x: p.x, z: p.z } } : { ok: false, msg: 'Игрок не в игре' });
      }
      const online = new Map();
      for (const s of io.sockets.sockets.values()) if (!targets.includes(s) || (d.cmd !== 'ban' && d.cmd !== 'kick')) online.set(s.gid, (players[s.id] && players[s.id].name) || 'игрок');
      ack({ ok: true, me: socket.gid, online: [...online].map(([i, n]) => [i, n, checks.has(i)]), bans: [...bans].map(([i, b]) => [i, b.n, b.r]) });
    });
  });

  // ---------- ПОСТРОЙКИ (сервер хранит, все видят, коды проверяет сервер) ----------
  {
// buildings.js — серверные постройки OLD OXIDE (Socket.IO v4).
// Подключение в server.js, СРАЗУ после создания io:   require('./buildings')(io);
// Хранит постройки в buildings.json (рядом с файлом или BUILD_FILE=/путь/файл.json).
const FILE = process.env.BUILD_FILE || path.join(ROOT, 'buildings.json');
const BS = 3, T = 0.1, MAX_PER_UID = 2500, WARD_CAP = { box: 8, ward: 12, furnace: 6 };
const PRIV_R = 30;   // радиус шкафа: строить и сносить рядом можно только авторизованным
const FURN = { woodT: 6, itemT: 3, cap: 6, recipes: { ironore: 'metal', sulfurore: 'sulfur', meat: 'cooked' }, stack: { metal: 1000, sulfur: 1000, cooked: 100 } };

let S = { floors: {}, walls: {}, roofs: {}, wards: {}, stairs: {}, next: 1, imported: {} };
try { S = Object.assign(S, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) {}
for (const a of Object.values(S.wards)) if (a.kind === 'ward' && !Array.isArray(a.priv)) a.priv = [a.own];

let saveT = null;
function saveNow() {
  try { fs.writeFileSync(FILE + '.tmp', JSON.stringify(S)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.warn('[build] save', e.message); }
}
const dirty = () => { if (!saveT) saveT = setTimeout(() => { saveT = null; saveNow(); }, 2000); };
process.on('exit', saveNow);

const num = v => typeof v === 'number' && Number.isFinite(v);
const int = v => Number.isInteger(v) && Math.abs(v) < 10000;
const wpos = (o, i, j) => o === 0 ? [i * BS, (j + .5) * BS] : [(i + .5) * BS, j * BS];
const wcells = (o, i, j) => o === 0 ? [[i, j], [i, j + 1]] : [[i, j], [i + 1, j]];
const edges = (i, j) => ['0,' + i + ',' + j, '0,' + i + ',' + (j - 1), '1,' + i + ',' + j, '1,' + (i - 1) + ',' + j];
const count = uid => [S.floors, S.walls, S.roofs, S.wards, S.stairs].reduce((n, m) => n + Object.values(m).filter(x => x.own === uid).length, 0);

function cleanItems(arr, cap) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const x of arr) {
    if (!x || typeof x.id !== 'string' || !/^[A-Za-z0-9_]{1,32}$/.test(x.id)) continue;
    const c = Math.floor(x.count);
    if (!(c >= 1 && c <= 9999)) continue;
    out.push({ id: x.id, count: c });
    if (out.length >= cap) break;
  }
  return out;
}

// ---------- позиции игроков (берём из обычных сообщений 'me') ----------
const P = {};

// ---------- геометрия: стены как прямоугольники, линия видимости ----------
function rects(w) {
  const [cx, cz] = wpos(w.o, w.i, w.j);
  const mk = (a, b) => w.o === 0 ? [cx + a, cx + b, cz - T, cz + T] : [cx - T, cx + T, cz + a, cz + b];
  if (w.kind === 'wall') return [mk(-1.5, 1.5)];
  const r = [mk(-1.5, -.75), mk(.75, 1.5)];
  if (w.door && !w.door.open) r.push(mk(-.75, .75));
  return r;
}
function segHit(ax, az, bx, bz, r) {
  let t0 = 0, t1 = 1;
  const d = [bx - ax, bz - az], a = [ax, az];
  for (let k = 0; k < 2; k++) {
    const q0 = r[k * 2], q1 = r[k * 2 + 1];
    if (Math.abs(d[k]) < 1e-9) { if (a[k] < q0 || a[k] > q1) return false; }
    else {
      let u0 = (q0 - a[k]) / d[k], u1 = (q1 - a[k]) / d[k];
      if (u0 > u1) { const t = u0; u0 = u1; u1 = t; }
      t0 = Math.max(t0, u0); t1 = Math.min(t1, u1);
      if (t0 > t1) return false;
    }
  }
  return true;
}
// Видит ли игрок точку (tx,tz)? gap — на сколько не доходим до цели; skipKey — стена, которую не считаем (сама дверь)
function los(sock, tx, tz, gap, skipKey) {
  const p = P[sock.id]; if (!p) return false;
  const dx = tx - p.x, dz = tz - p.z, L = Math.hypot(dx, dz);
  if (L < 1e-6) return true;
  const k = Math.max(0, L - (gap || 0)) / L, bx = p.x + dx * k, bz = p.z + dz * k;
  for (const key in S.walls) {
    if (key === skipKey) continue;
    const w = S.walls[key], [cx, cz] = wpos(w.o, w.i, w.j);
    if (Math.abs(cx - p.x) > 12 || Math.abs(cz - p.z) > 12) continue;
    for (const r of rects(w)) if (segHit(p.x, p.z, bx, bz, r)) return false;
  }
  return true;
}
const NOACC = '🔒 Рядом чужой шкаф — нужен доступ (авторизуйся в шкафу)';
const privOf = a => a.priv || (a.priv = [a.own]);
function access(uid, x, z, own) {
  const c = Object.values(S.wards).filter(a => a.kind === 'ward' && Math.hypot(a.x - x, a.z - z) < PRIV_R);
  if (c.length) return c.every(a => privOf(a).includes(uid)) ? { ok: true } : { ok: false, msg: NOACC };
  return (own === undefined || own === uid) ? { ok: true } : { ok: false, msg: 'Это не твоя постройка' };
}
function furnStep(a) {
  const it = a.items, find = id => it.find(x => x && x.id === id);
  let src = null;
  for (const id in FURN.recipes) {
    const s = find(id); if (!s || s.count <= 0) continue;
    const oid = FURN.recipes[id], o = find(oid);
    if (o ? o.count < FURN.stack[oid] : (it.length < FURN.cap || s.count === 1)) { src = s; break; }
  }
  if (!src) { a.on = false; a.prog = 0; return; }
  if (!(a.burn > 0)) {
    const w = find('wood');
    if (!w || w.count <= 0) { a.on = false; a.prog = 0; a.burn = 0; return; }
    w.count--; a.burn = FURN.woodT; if (w.count <= 0) it.splice(it.indexOf(w), 1);
  }
  a.burn--; a.prog = (a.prog | 0) + 1;
  if (a.prog >= FURN.itemT) {
    a.prog = 0; src.count--;
    const oid = FURN.recipes[src.id], o = find(oid);
    if (o) o.count++; else it.push({ id: oid, count: 1 });
    if (src.count <= 0) it.splice(it.indexOf(src), 1);
  }
}
const near = (sock, x, z, r) => { const p = P[sock.id]; return !!p && Math.hypot(p.x - x, p.z - z) <= r; };

// ---------- коды ----------
function checkLock(sock, L, code) {
  if (!L.locked || L.auth.includes(sock.uid)) return { ok: true };
  const f = sock.fail || (sock.fail = { n: 0, until: 0 }), now = Date.now();
  if (now < f.until) return { ok: false, msg: 'Подожди ' + Math.ceil((f.until - now) / 1000) + ' с' };
  if (typeof code !== 'string' || !/^\d{4}$/.test(code)) return { ok: false, msg: 'Нужен код' };
  if (code === L.code) { L.auth.push(sock.uid); f.n = 0; dirty(); return { ok: true, fresh: true }; }
  if (++f.n >= 5) { f.n = 0; f.until = now + 30000; return { ok: false, msg: 'Неверный код. Подожди 30 с' }; }
  return { ok: false, msg: 'Неверный код' };
}

// ---------- действия ----------
function act(sock, m) {
  if (!m || typeof m !== 'object') return { ok: false, msg: 'Ошибка' };
  const uid = sock.uid, no = msg => ({ ok: false, msg });
  switch (m.t) {
    case 'hello': sendSnap(sock); return { ok: true };

    case 'import': {                       // перенос старых построек с телефона (один раз на игрока)
      if (S.imported[uid]) return no('Уже импортировано');
      const d = m.d || {}; let n = count(uid);
      const room = () => n++ < MAX_PER_UID;
      for (const f of (d.f || [])) if (Array.isArray(f) && int(f[0]) && int(f[1]) && num(f[2]) && num(f[3]) && access(uid, f[0] * BS, f[1] * BS).ok && room()) {
        const k = f[0] + ',' + f[1]; if (!S.floors[k]) S.floors[k] = { i: f[0], j: f[1], top: f[2], bot: f[3], own: uid };
      }
      for (const w of (d.w || [])) if (Array.isArray(w) && (w[0] === 0 || w[0] === 1) && int(w[1]) && int(w[2]) && (w[3] === 'wall' || w[3] === 'doorway') && num(w[4]) && access(uid, ...wpos(w[0], w[1], w[2])).ok && room()) {
        const k = w[0] + ',' + w[1] + ',' + w[2]; if (S.walls[k]) continue;
        let door = null;
        if (w[3] === 'doorway' && w[5] && typeof w[5] === 'object') {
          const lk = !!w[5].locked && /^\d{4}$/.test(String(w[5].code));
          door = { open: !!w[5].open && !lk, locked: lk, code: lk ? String(w[5].code) : '', auth: lk ? [uid] : [] };
        }
        S.walls[k] = { o: w[0], i: w[1], j: w[2], kind: w[3], base: w[4], own: uid, door };
      }
      for (const r of (d.r || [])) if (Array.isArray(r) && int(r[0]) && int(r[1]) && num(r[2]) && access(uid, r[0] * BS, r[1] * BS).ok && room()) {
        const k = r[0] + ',' + r[1]; if (!S.roofs[k]) S.roofs[k] = { i: r[0], j: r[1], y: r[2], own: uid };
      }
      for (const a of (d.k || [])) if (Array.isArray(a) && num(a[0]) && num(a[1]) && num(a[2]) && num(a[3]) && access(uid, a[0], a[1]).ok && room()) {
        const kind = (a[8] === 'box' || a[8] === 'furnace') ? a[8] : 'ward', lk = !!a[5] && /^\d{4}$/.test(String(a[6]));
        const id = String(S.next++);
        S.wards[id] = { id, x: a[0], z: a[1], y: a[2], yaw: a[3], kind, own: uid, items: cleanItems(a[4], WARD_CAP[kind]), locked: lk, code: lk ? String(a[6]) : '', auth: lk ? [uid] : [], priv: kind === 'ward' ? [uid] : undefined, on: false, burn: 0, prog: 0 };
      }
      S.imported[uid] = 1; changed(); return { ok: true };
    }

    case 'floor': {
      if (!int(m.i) || !int(m.j) || !num(m.top) || !num(m.bot)) return no('Ошибка');
      if (!near(sock, m.i * BS, m.j * BS, 14)) return no('Слишком далеко');
      { const ac = access(uid, m.i * BS, m.j * BS); if (!ac.ok) return no(ac.msg); }
      const k = m.i + ',' + m.j; if (S.floors[k]) return no('Здесь уже есть пол');
      if (count(uid) >= MAX_PER_UID) return no('Лимит построек');
      S.floors[k] = { i: m.i, j: m.j, top: m.top, bot: m.bot, own: uid }; changed(); return { ok: true };
    }
    case 'wall': {
      if (!(m.o === 0 || m.o === 1) || !int(m.i) || !int(m.j) || !num(m.base) || (m.kind !== 'wall' && m.kind !== 'doorway')) return no('Ошибка');
      const [cx, cz] = wpos(m.o, m.i, m.j); if (!near(sock, cx, cz, 14)) return no('Слишком далеко');
      { const ac = access(uid, cx, cz); if (!ac.ok) return no(ac.msg); }
      const k = m.o + ',' + m.i + ',' + m.j; if (S.walls[k]) return no('Здесь уже стоит стена');
      if (!wcells(m.o, m.i, m.j).some(c => S.floors[c[0] + ',' + c[1]])) return no('Стену можно ставить только на пол');
      if (count(uid) >= MAX_PER_UID) return no('Лимит построек');
      S.walls[k] = { o: m.o, i: m.i, j: m.j, kind: m.kind, base: m.base, own: uid, door: null }; changed(); return { ok: true };
    }
    case 'roof': {
      if (!int(m.i) || !int(m.j) || !num(m.y)) return no('Ошибка');
      if (!near(sock, m.i * BS, m.j * BS, 14)) return no('Слишком далеко');
      { const ac = access(uid, m.i * BS, m.j * BS); if (!ac.ok) return no(ac.msg); }
      const k = m.i + ',' + m.j; if (!S.floors[k]) return no('Крышу можно ставить только над полом');
      if (S.roofs[k]) return no('Здесь уже есть крыша');
      if (count(uid) >= MAX_PER_UID) return no('Лимит построек');
      S.roofs[k] = { i: m.i, j: m.j, y: m.y, own: uid }; changed(); return { ok: true };
    }
    case 'ward': {
      const kind = (m.kind === 'box' || m.kind === 'furnace') ? m.kind : 'ward';
      if (!num(m.x) || !num(m.z) || !num(m.y) || !num(m.yaw)) return no('Ошибка');
      if (!near(sock, m.x, m.z, 12)) return no('Слишком далеко');
      { const ac = access(uid, m.x, m.z); if (!ac.ok) return no(ac.msg); }
      for (const a of Object.values(S.wards)) if (Math.abs(a.x - m.x) < .9 && Math.abs(a.z - m.z) < .9) return no('Здесь занято');
      if (count(uid) >= MAX_PER_UID) return no('Лимит построек');
      const id = String(S.next++);
      S.wards[id] = { id, x: m.x, z: m.z, y: m.y, yaw: m.yaw, kind, own: uid, items: [], locked: false, code: '', auth: [], priv: kind === 'ward' ? [uid] : undefined, on: false, burn: 0, prog: 0 }; changed(); return { ok: true };
    }
    case 'door': {
      const w = S.walls[m.o + ',' + m.i + ',' + m.j];
      if (!w || w.kind !== 'doorway' || w.door) return no('Нет проёма');
      const [cx, cz] = wpos(w.o, w.i, w.j); if (!near(sock, cx, cz, 10)) return no('Слишком далеко');
      { const ac = access(uid, cx, cz, w.own); if (!ac.ok) return no(ac.msg); }
      w.door = { open: false, locked: false, code: '', auth: [] }; changed(); return { ok: true };
    }
    case 'lock': {
      if (typeof m.code !== 'string' || !/^\d{4}$/.test(m.code)) return no('Код — 4 цифры');
      let L, x, z, skip = null;
      if (m.k === 'door') {
        const w = S.walls[m.o + ',' + m.i + ',' + m.j];
        if (!w || !w.door) return no('Нет двери'); if (w.own !== uid) return no('Это не твоя постройка');
        L = w.door; [x, z] = wpos(w.o, w.i, w.j); skip = m.o + ',' + m.i + ',' + m.j;
      } else {
        const a = S.wards[m.id]; if (!a) return no('Нет такого контейнера'); if (a.own !== uid) return no('Это не твоя постройка');
        L = a; x = a.x; z = a.z;
      }
      if (L.locked) return no('Уже заперто');
      if (!near(sock, x, z, 8) || !los(sock, x, z, .6, skip)) return no('Слишком далеко');
      L.locked = true; L.code = m.code; L.auth = [uid]; changed(); return { ok: true };
    }
    case 'toggle': {
      const key = m.o + ',' + m.i + ',' + m.j, w = S.walls[key];
      if (!w || !w.door) return no('Нет двери');
      const [cx, cz] = wpos(w.o, w.i, w.j);
      if (!near(sock, cx, cz, 7) || !los(sock, cx, cz, 0, key)) return no('Слишком далеко');
      const d = w.door;
      if (!d.open) { const c = checkLock(sock, d, m.code); if (!c.ok) return c; d.open = true; changed(); return { ok: true, msg: c.fresh ? '🔓 Код верный' : '' }; }
      const gap = w.o === 0 ? [cx - .75 - .5, cx + .75 + .5, cz - T - .5, cz + T + .5] : [cx - T - .5, cx + T + .5, cz - .75 - .5, cz + .75 + .5];
      for (const id in P) { const p = P[id]; if (p.x > gap[0] && p.x < gap[1] && p.z > gap[2] && p.z < gap[3]) return no('Что-то мешает закрыть дверь'); }
      d.open = false; changed(); return { ok: true };
    }
    case 'wopen': {
      const a = S.wards[m.id]; if (!a) return no('Нет такого контейнера');
      if (!near(sock, a.x, a.z, 5) || !los(sock, a.x, a.z, .6)) return no('Слишком далеко');
      const c = checkLock(sock, a, m.code); if (!c.ok) return c;
      if (c.fresh) changed();
      if (a.kind === 'furnace') { if (sock.furnRoom && sock.furnRoom !== a.id) sock.leave('furn:' + sock.furnRoom); sock.join('furn:' + a.id); sock.furnRoom = a.id; }
      const r = { ok: true, items: a.items };
      if (a.kind === 'ward') { const pr = privOf(a); Object.assign(r, { priv: pr.includes(uid) ? 1 : 0, own: a.own === uid ? 1 : 0, n: pr.length }); }
      if (a.kind === 'furnace') Object.assign(r, { on: a.on ? 1 : 0, burn: a.burn | 0, prog: a.prog | 0 });
      return r;
    }
    case 'wset': {
      const a = S.wards[m.id]; if (!a) return no('Нет такого контейнера');
      if (!near(sock, a.x, a.z, 6) || !los(sock, a.x, a.z, .6)) return no('Слишком далеко');
      if (a.locked && !a.auth.includes(uid)) return no('Заперто');
      a.items = cleanItems(m.items, WARD_CAP[a.kind]); dirty(); return { ok: true };
    }
    case 'fon': {
      const a = S.wards[m.id]; if (!a || a.kind !== 'furnace') return no('Нет такой печки');
      if (!near(sock, a.x, a.z, 5) || !los(sock, a.x, a.z, .6)) return no('Слишком далеко');
      if (a.locked && !a.auth.includes(uid)) return no('Заперто');
      if (m.on) {
        if (a.on) return { ok: true, on: 1 };
        if (!a.items.some(x => FURN.recipes[x.id])) return no('Положи руду или мясо внутрь печки');
        if (!(a.burn > 0) && !a.items.some(x => x.id === 'wood')) return no('Нужны дрова — положи дерево внутрь');
        a.on = true; a.prog = 0; changed(); return { ok: true, on: 1 };
      }
      a.on = false; a.prog = 0; changed(); return { ok: true, on: 0 };
    }
    case 'priv': {
      const a = S.wards[m.id]; if (!a || a.kind !== 'ward') return no('Это не шкаф');
      if (!near(sock, a.x, a.z, 5) || !los(sock, a.x, a.z, .6)) return no('Слишком далеко');
      const c = checkLock(sock, a, m.code); if (!c.ok) return c;
      const pr = privOf(a);
      if (m.on === 'clear') { if (a.own !== uid) return no('Только владелец'); a.priv = [a.own]; }
      else if (m.on) { if (!pr.includes(uid)) { if (pr.length >= 40) return no('Список доступа полон'); pr.push(uid); } }
      else { if (uid === a.own) return no('Владелец не может снять свой доступ'); a.priv = pr.filter(x => x !== uid); }
      changed(); return { ok: true, priv: privOf(a).includes(uid) ? 1 : 0, n: privOf(a).length };
    }
    case 'stairs': {
      if (!int(m.i) || !int(m.j) || ![0, 1, 2, 3].includes(m.d) || !num(m.L) || !num(m.top) || m.L < 0.9 || m.L > 7.1) return no('Ошибка');
      const f = S.floors[m.i + ',' + m.j]; if (!f) return no('Лестницу можно ставить только к полу');
      if (Math.abs(f.top - m.top) > 0.05) return no('Ошибка');
      if (!near(sock, m.i * BS, m.j * BS, 14)) return no('Слишком далеко');
      if (S.floors[(m.i + [1, -1, 0, 0][m.d]) + ',' + (m.j + [0, 0, 1, -1][m.d])]) return no('Лестница ставится только с края пола');
      { const ac = access(uid, m.i * BS, m.j * BS); if (!ac.ok) return no(ac.msg); }
      const k = m.i + ',' + m.j + ',' + m.d; if (S.stairs[k]) return no('Здесь уже есть лестница');
      if (count(uid) >= MAX_PER_UID) return no('Лимит построек');
      S.stairs[k] = { i: m.i, j: m.j, d: m.d, L: m.L, top: m.top, own: uid }; changed(); return { ok: true };
    }
    case 'boom': {                         // ракета сносит одну деталь (стену, пол или крышу), любую, не только свою
      if (!num(m.x) || !num(m.z)) return no('Ошибка');
      const now = Date.now(); if (now - (sock.lastBoom || 0) < 700) return no('Слишком часто'); sock.lastBoom = now;
      let cx, cz, tbl, key;
      if (m.k === 'floor' || m.k === 'roof') {
        if (!int(m.i) || !int(m.j)) return no('Ошибка');
        tbl = m.k === 'floor' ? S.floors : S.roofs; key = m.i + ',' + m.j; cx = m.i * BS; cz = m.j * BS;
      } else {
        if (!(m.o === 0 || m.o === 1) || !int(m.i) || !int(m.j)) return no('Ошибка');
        tbl = S.walls; key = m.o + ',' + m.i + ',' + m.j; [cx, cz] = wpos(m.o, m.i, m.j);
      }
      if (!tbl[key]) return no('Нет такой детали');
      if (!near(sock, cx, cz, 200)) return no('Слишком далеко');
      if (Math.hypot(m.x - cx, m.z - cz) > 4) return no('Мимо');
      const p = tbl[key], need = [1, 2, 4][p.tier | 0] || 1;   // дерево 1 ракета, камень 2, металл 4
      p.hit = (p.hit || 0) + 1 / need;
      if (num(m.y)) sock.broadcast.emit('b:boom', { x: m.x, y: m.y, z: m.z });
      if (p.hit >= .999) { delete tbl[key]; const bags = m.k === 'floor' ? dropWards(p) : []; changed(); return { ok: true, gone: 1, bags }; }
      dirty(); return { ok: true, hit: Math.max(1, Math.floor(p.hit * need)), need };
    }

    case 'c4': {                           // С4: взрыв через 8 с, дерево и камень 1 шт, металл 2
      if (![m.x, m.y, m.z, m.nx, m.ny, m.nz].every(num) || !int(m.i) || !int(m.j)) return no('Ошибка');
      let tbl, key;
      if (m.k === 'floor' || m.k === 'roof') { tbl = m.k === 'floor' ? S.floors : S.roofs; key = m.i + ',' + m.j; }
      else if (m.k === 'wall' && (m.o === 0 || m.o === 1)) { tbl = S.walls; key = m.o + ',' + m.i + ',' + m.j; }
      else return no('Ошибка');
      const p = tbl[key]; if (!p) return no('Нет такой детали');
      const [cx, cz] = m.k === 'wall' ? wpos(m.o, m.i, m.j) : [m.i * BS, m.j * BS];
      if (!near(sock, m.x, m.z, 7) || Math.hypot(m.x - cx, m.z - cz) > 3) return no('Слишком далеко');
      const now = Date.now(); if (now - (sock.lastC4 || 0) < 500) return no('Слишком часто'); sock.lastC4 = now;
      const d = { x: m.x, y: m.y, z: m.z, nx: m.nx, ny: m.ny, nz: m.nz };
      io.emit('b:c4', d);
      setTimeout(() => {
        io.emit('b:boom', d);
        if (tbl[key] !== p) return;          // деталь уже снесли
        p.hit = (p.hit || 0) + 1 / ([1, 1, 2][p.tier | 0] || 1);
        if (p.hit < .999) return dirty();
        delete tbl[key];
        const bags = m.k === 'floor' ? dropWards(p) : [];
        if (bags.length) (sock.connected ? sock : io).emit('b:bags', bags);
        changed();
      }, 8000);
      return { ok: true };
    }

    case 'up': {                           // киянка: улучшение своей детали (дерево → камень → металл)
      let tbl, key, cx, cz;
      if (m.k === 'floor' || m.k === 'roof') {
        if (!int(m.i) || !int(m.j)) return no('Ошибка');
        tbl = m.k === 'floor' ? S.floors : S.roofs; key = m.i + ',' + m.j; cx = m.i * BS; cz = m.j * BS;
      } else if (m.k === 'wall') {
        if (!(m.o === 0 || m.o === 1) || !int(m.i) || !int(m.j)) return no('Ошибка');
        tbl = S.walls; key = m.o + ',' + m.i + ',' + m.j; [cx, cz] = wpos(m.o, m.i, m.j);
      } else return no('Ошибка');
      const p = tbl[key]; if (!p) return no('Нет такой детали'); if (!near(sock, cx, cz, 14)) return no('Слишком далеко');
      { const ac = access(uid, cx, cz, p.own); if (!ac.ok) return no(ac.msg); }
      if ((p.tier | 0) >= 2) return no('Уже металл');
      p.tier = (p.tier | 0) + 1; p.hit = 0; changed(); return { ok: true, tier: p.tier };
    }

    case 'del': {
      if (m.k === 'floor') {
        const f = S.floors[m.i + ',' + m.j]; if (!f) return no('Нет такой детали'); if (!near(sock, f.i * BS, f.j * BS, 14)) return no('Слишком далеко');
        { const ac = access(uid, f.i * BS, f.j * BS, f.own); if (!ac.ok) return no(ac.msg); }
        if (edges(f.i, f.j).some(k => S.walls[k]) || S.roofs[f.i + ',' + f.j] || [0, 1, 2, 3].some(d => S.stairs[f.i + ',' + f.j + ',' + d])) return no('Сначала убери стены, крышу и лестницу');
        delete S.floors[m.i + ',' + m.j]; const bags = dropWards(f); changed(); return { ok: true, bags };
      } else if (m.k === 'roof') {
        const r = S.roofs[m.i + ',' + m.j]; if (!r) return no('Нет такой детали'); if (!near(sock, r.i * BS, r.j * BS, 14)) return no('Слишком далеко');
        { const ac = access(uid, r.i * BS, r.j * BS, r.own); if (!ac.ok) return no(ac.msg); }
        delete S.roofs[m.i + ',' + m.j];
      } else if (m.k === 'wall') {
        const key = m.o + ',' + m.i + ',' + m.j, w = S.walls[key]; if (!w) return no('Нет такой детали'); const [cx, cz] = wpos(w.o, w.i, w.j); if (!near(sock, cx, cz, 14)) return no('Слишком далеко');
        { const ac = access(uid, cx, cz, w.own); if (!ac.ok) return no(ac.msg); }
        if (w.door && w.door.locked && !w.door.auth.includes(uid)) return no('🔒 Заперто — сначала введи код');
        delete S.walls[key];
      } else if (m.k === 'stairs') {
        const key = m.i + ',' + m.j + ',' + m.d, s = S.stairs[key]; if (!s) return no('Нет такой детали');
        if (!near(sock, s.i * BS, s.j * BS, 14)) return no('Слишком далеко');
        { const ac = access(uid, s.i * BS, s.j * BS, s.own); if (!ac.ok) return no(ac.msg); }
        delete S.stairs[key];
      } else if (m.k === 'ward') {
        const a = S.wards[m.id]; if (!a) return no('Нет такой детали'); if (a.own !== uid) return no('Это не твоя постройка');
        if (!near(sock, a.x, a.z, 14)) return no('Слишком далеко');
        if (a.locked && !a.auth.includes(uid)) return no('🔒 Заперто — сначала введи код');
        if (a.items.length) return no('Сначала забери всё из контейнера');
        delete S.wards[m.id];
      } else return no('Ошибка');
      changed(); return { ok: true };
    }
  }
  return { ok: false, msg: 'Неизвестная команда' };
}

// фундамент сломан: всё, что стояло на нём, ломается, содержимое возвращается для мешочков
function dropWards(f) {
  const bags = [];
  for (const a of Object.values(S.wards)) {
    if (Math.abs(a.x - f.i * BS) > BS / 2 || Math.abs(a.z - f.j * BS) > BS / 2 || a.y < f.bot - .2 || a.y > f.top + .6) continue;
    if (a.items.length) bags.push({ x: a.x, z: a.z, items: a.items });
    delete S.wards[a.id];
  }
  return bags;
}

// ---------- снимок для конкретного игрока (коды и чужое содержимое НЕ отправляются) ----------
let bt = null;
function snap(uid) {
  return {
    f: Object.values(S.floors).map(f => [f.i, f.j, f.top, f.bot, f.tier | 0]),
    w: Object.values(S.walls).map(w => [w.o, w.i, w.j, w.kind, w.base, w.door ? { open: w.door.open ? 1 : 0, locked: w.door.locked ? 1 : 0, auth: (!w.door.locked || w.door.auth.includes(uid)) ? 1 : 0 } : 0, w.tier | 0]),
    r: Object.values(S.roofs).map(r => [r.i, r.j, r.y, r.tier | 0]),
    s: Object.values(S.stairs).map(s => [s.i, s.j, s.d, s.L, s.top]),
    k: Object.values(S.wards).map(a => [a.id, a.x, a.z, a.y, a.yaw, a.kind, a.locked ? 1 : 0, (!a.locked || a.auth.includes(uid)) ? 1 : 0, a.on ? 1 : 0, a.kind === 'ward' ? (privOf(a).includes(uid) ? 1 : 0) : 1])
  };
}
const sendSnap = s => s.emit('b:snap', snap(s.uid));
function changed() {
  dirty();
  if (bt) return;
  bt = setTimeout(() => { bt = null; for (const s of io.sockets.sockets.values()) sendSnap(s); }, 80);
}

setInterval(() => {
  let snap = false;
  for (const a of Object.values(S.wards)) {
    if (a.kind !== 'furnace' || !a.on) continue;
    furnStep(a); if (!a.on) snap = true;
    io.to('furn:' + a.id).emit('b:furn', { id: a.id, items: a.items, on: a.on ? 1 : 0, burn: a.burn | 0, prog: a.prog | 0 });
    dirty();
  }
  if (snap) changed();
}, 1000);

(function attach(_io) {
  io.on('connection', socket => {
    const raw = socket.handshake.auth && socket.handshake.auth.uid;
    socket.uid = /^[0-9a-f]{32}$/.test(raw || '') ? raw : 'anon-' + socket.id;
    socket.on('me', d => { if (d && num(d.x) && num(d.z)) P[socket.id] = { x: d.x, z: d.z }; });
    socket.on('b:act', (m, cb) => {
      cb = typeof cb === 'function' ? cb : () => {};
      try { const r = act(socket, m); if (m && m.t !== 'hello' && m.t !== 'wset') console.log('[build]', m.t, r && r.ok ? 'ok' : 'FAIL ' + (r && r.msg), socket.uid.slice(0, 6)); cb(r); } catch (e) { console.warn('[build]', e); cb({ ok: false, msg: 'Ошибка сервера' }); }
    });
    socket.on('disconnect', () => { delete P[socket.id]; });
  });
  console.log('[build] постройки подключены, файл:', FILE);
})(io);
  }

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
    for (const b of a.slice(0, 12)) {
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

  // ---------- аирдроп от Санты: общий для всех ----------
  const ADMIN_HASH = '46c52c824c2f053ad271ca34b5cacaff3a37ca147c0f94a6220fd04abb8cc9f5';
  const AIR_EVERY = 20 * 60 * 1000, AIR_LIFE = 10 * 60 * 1000;
  let air = null;
  const airData = () => ({ id: air.id, u: air.u, v: air.v, a: air.a, age: (Date.now() - air.t) / 1000 });
  function spawnAir() {
    const ang = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random());
    air = { id: 'a' + Date.now(), u: Math.cos(ang) * r, v: Math.sin(ang) * r, a: Math.random() * Math.PI * 2, t: Date.now() };
    io.emit('air', airData());
  }
  setInterval(() => { if (io.engine && io.engine.clientsCount) spawnAir(); }, AIR_EVERY);

  io.on('connection', socket => {
    if (air && Date.now() - air.t < AIR_LIFE) socket.emit('air', airData());
    socket.on('airSpawn', (d, ack) => {
      const ok = !!d && d.key === ADMIN_HASH;
      if (ok) spawnAir();
      if (typeof ack === 'function') ack({ ok });
    });
    socket.on('airTake', (d, ack) => {
      const ok = !!(air && d && d.id === air.id);
      if (ok) { air = null; socket.broadcast.emit('air', null); }
      if (typeof ack === 'function') ack({ ok });
    });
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

    // звук выстрела: рассылаем остальным с позицией стрелка (позицию берём свою, а не от клиента)
    const SND_OK = new Set(['pistol', 'revolver', 'rifle', 'smg', 'lmg', 'shotgun', 'pump', 'sniper', 'bow', 'rocket', 'nade', 'big', 'katana']);
    let sndT = [];
    socket.on('snd', d => {
      const me = players[socket.id];
      if (!d || !me || !SND_OK.has(d.k)) return;
      const now = Date.now(); sndT = sndT.filter(x => now - x < 1000);
      if (sndT.length >= 12) return; sndT.push(now);
      socket.broadcast.volatile.emit('snd', { k: d.k, x: me.x, z: me.z });
    });

    // чат: не чаще раза в 0,7 с, до 120 символов
    let lastChat = 0;
    socket.on('chat', t => {
      if (typeof t !== 'string') return;
      const now = Date.now(); if (now - lastChat < 700) return; lastChat = now;
      t = t.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120); if (!t) return;
      io.emit('chat', { n: players[socket.id] ? players[socket.id].name : 'игрок', t });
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
