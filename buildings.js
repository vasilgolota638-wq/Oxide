// buildings.js — серверные постройки OLD OXIDE (Socket.IO v4).
// Подключение в server.js, СРАЗУ после создания io:   require('./buildings')(io);
// Хранит постройки в buildings.json (рядом с файлом или BUILD_FILE=/путь/файл.json).
const fs = require('fs'), path = require('path');
const FILE = process.env.BUILD_FILE || path.join(__dirname, 'buildings.json');
const BS = 3, T = 0.1, MAX_PER_UID = 2500, WARD_CAP = { box: 8, ward: 12 };

let S = { floors: {}, walls: {}, roofs: {}, wards: {}, next: 1, imported: {} };
try { S = Object.assign(S, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) {}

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
const count = uid => [S.floors, S.walls, S.roofs, S.wards].reduce((n, m) => n + Object.values(m).filter(x => x.own === uid).length, 0);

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
      for (const f of (d.f || [])) if (Array.isArray(f) && int(f[0]) && int(f[1]) && num(f[2]) && num(f[3]) && room()) {
        const k = f[0] + ',' + f[1]; if (!S.floors[k]) S.floors[k] = { i: f[0], j: f[1], top: f[2], bot: f[3], own: uid };
      }
      for (const w of (d.w || [])) if (Array.isArray(w) && (w[0] === 0 || w[0] === 1) && int(w[1]) && int(w[2]) && (w[3] === 'wall' || w[3] === 'doorway') && num(w[4]) && room()) {
        const k = w[0] + ',' + w[1] + ',' + w[2]; if (S.walls[k]) continue;
        let door = null;
        if (w[3] === 'doorway' && w[5] && typeof w[5] === 'object') {
          const lk = !!w[5].locked && /^\d{4}$/.test(String(w[5].code));
          door = { open: !!w[5].open && !lk, locked: lk, code: lk ? String(w[5].code) : '', auth: lk ? [uid] : [] };
        }
        S.walls[k] = { o: w[0], i: w[1], j: w[2], kind: w[3], base: w[4], own: uid, door };
      }
      for (const r of (d.r || [])) if (Array.isArray(r) && int(r[0]) && int(r[1]) && num(r[2]) && room()) {
        const k = r[0] + ',' + r[1]; if (!S.roofs[k]) S.roofs[k] = { i: r[0], j: r[1], y: r[2], own: uid };
      }
      for (const a of (d.k || [])) if (Array.isArray(a) && num(a[0]) && num(a[1]) && num(a[2]) && num(a[3]) && room()) {
        const kind = a[8] === 'box' ? 'box' : 'ward', lk = !!a[5] && /^\d{4}$/.test(String(a[6]));
        const id = String(S.next++);
        S.wards[id] = { id, x: a[0], z: a[1], y: a[2], yaw: a[3], kind, own: uid, items: cleanItems(a[4], WARD_CAP[kind]), locked: lk, code: lk ? String(a[6]) : '', auth: lk ? [uid] : [] };
      }
      S.imported[uid] = 1; changed(); return { ok: true };
    }

    case 'floor': {
      if (!int(m.i) || !int(m.j) || !num(m.top) || !num(m.bot)) return no('Ошибка');
      if (!near(sock, m.i * BS, m.j * BS, 14)) return no('Слишком далеко');
      const k = m.i + ',' + m.j; if (S.floors[k]) return no('Здесь уже есть пол');
      if (count(uid) >= MAX_PER_UID) return no('Лимит построек');
      S.floors[k] = { i: m.i, j: m.j, top: m.top, bot: m.bot, own: uid }; changed(); return { ok: true };
    }
    case 'wall': {
      if (!(m.o === 0 || m.o === 1) || !int(m.i) || !int(m.j) || !num(m.base) || (m.kind !== 'wall' && m.kind !== 'doorway')) return no('Ошибка');
      const [cx, cz] = wpos(m.o, m.i, m.j); if (!near(sock, cx, cz, 14)) return no('Слишком далеко');
      const k = m.o + ',' + m.i + ',' + m.j; if (S.walls[k]) return no('Здесь уже стоит стена');
      if (!wcells(m.o, m.i, m.j).some(c => S.floors[c[0] + ',' + c[1]])) return no('Стену можно ставить только на пол');
      if (count(uid) >= MAX_PER_UID) return no('Лимит построек');
      S.walls[k] = { o: m.o, i: m.i, j: m.j, kind: m.kind, base: m.base, own: uid, door: null }; changed(); return { ok: true };
    }
    case 'roof': {
      if (!int(m.i) || !int(m.j) || !num(m.y)) return no('Ошибка');
      if (!near(sock, m.i * BS, m.j * BS, 14)) return no('Слишком далеко');
      const k = m.i + ',' + m.j; if (!S.floors[k]) return no('Крышу можно ставить только над полом');
      if (S.roofs[k]) return no('Здесь уже есть крыша');
      if (count(uid) >= MAX_PER_UID) return no('Лимит построек');
      S.roofs[k] = { i: m.i, j: m.j, y: m.y, own: uid }; changed(); return { ok: true };
    }
    case 'ward': {
      const kind = m.kind === 'box' ? 'box' : 'ward';
      if (!num(m.x) || !num(m.z) || !num(m.y) || !num(m.yaw)) return no('Ошибка');
      if (!near(sock, m.x, m.z, 12)) return no('Слишком далеко');
      for (const a of Object.values(S.wards)) if (Math.abs(a.x - m.x) < .9 && Math.abs(a.z - m.z) < .9) return no('Здесь занято');
      if (count(uid) >= MAX_PER_UID) return no('Лимит построек');
      const id = String(S.next++);
      S.wards[id] = { id, x: m.x, z: m.z, y: m.y, yaw: m.yaw, kind, own: uid, items: [], locked: false, code: '', auth: [] }; changed(); return { ok: true };
    }
    case 'door': {
      const w = S.walls[m.o + ',' + m.i + ',' + m.j];
      if (!w || w.kind !== 'doorway' || w.door) return no('Нет проёма');
      if (w.own !== uid) return no('Это не твоя постройка');
      const [cx, cz] = wpos(w.o, w.i, w.j); if (!near(sock, cx, cz, 10)) return no('Слишком далеко');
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
      return { ok: true, items: a.items };
    }
    case 'wset': {
      const a = S.wards[m.id]; if (!a) return no('Нет такого контейнера');
      if (!near(sock, a.x, a.z, 6) || !los(sock, a.x, a.z, .6)) return no('Слишком далеко');
      if (a.locked && !a.auth.includes(uid)) return no('Заперто');
      a.items = cleanItems(m.items, WARD_CAP[a.kind]); dirty(); return { ok: true };
    }
    case 'del': {
      if (m.k === 'floor') {
        const f = S.floors[m.i + ',' + m.j]; if (!f) return no('Нет такой детали'); if (f.own !== uid) return no('Это не твоя постройка');
        if (!near(sock, f.i * BS, f.j * BS, 14)) return no('Слишком далеко');
        if (edges(f.i, f.j).some(k => S.walls[k]) || S.roofs[f.i + ',' + f.j]) return no('Сначала убери стены и крышу');
        delete S.floors[m.i + ',' + m.j];
      } else if (m.k === 'roof') {
        const r = S.roofs[m.i + ',' + m.j]; if (!r) return no('Нет такой детали'); if (r.own !== uid) return no('Это не твоя постройка');
        if (!near(sock, r.i * BS, r.j * BS, 14)) return no('Слишком далеко');
        delete S.roofs[m.i + ',' + m.j];
      } else if (m.k === 'wall') {
        const key = m.o + ',' + m.i + ',' + m.j, w = S.walls[key]; if (!w) return no('Нет такой детали'); if (w.own !== uid) return no('Это не твоя постройка');
        const [cx, cz] = wpos(w.o, w.i, w.j); if (!near(sock, cx, cz, 14)) return no('Слишком далеко');
        if (w.door && w.door.locked && !w.door.auth.includes(uid)) return no('🔒 Заперто — сначала введи код');
        delete S.walls[key];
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

// ---------- снимок для конкретного игрока (коды и чужое содержимое НЕ отправляются) ----------
let io, bt = null;
function snap(uid) {
  return {
    f: Object.values(S.floors).map(f => [f.i, f.j, f.top, f.bot]),
    w: Object.values(S.walls).map(w => [w.o, w.i, w.j, w.kind, w.base, w.door ? { open: w.door.open ? 1 : 0, locked: w.door.locked ? 1 : 0, auth: (!w.door.locked || w.door.auth.includes(uid)) ? 1 : 0 } : 0]),
    r: Object.values(S.roofs).map(r => [r.i, r.j, r.y]),
    k: Object.values(S.wards).map(a => [a.id, a.x, a.z, a.y, a.yaw, a.kind, a.locked ? 1 : 0, (!a.locked || a.auth.includes(uid)) ? 1 : 0])
  };
}
const sendSnap = s => s.emit('b:snap', snap(s.uid));
function changed() {
  dirty();
  if (bt) return;
  bt = setTimeout(() => { bt = null; for (const s of io.sockets.sockets.values()) sendSnap(s); }, 80);
}

module.exports = function attach(_io) {
  io = _io;
  io.on('connection', socket => {
    const raw = socket.handshake.auth && socket.handshake.auth.uid;
    socket.uid = /^[0-9a-f]{32}$/.test(raw || '') ? raw : 'anon-' + socket.id;
    socket.on('me', d => { if (d && num(d.x) && num(d.z)) P[socket.id] = { x: d.x, z: d.z }; });
    socket.on('b:act', (m, cb) => {
      cb = typeof cb === 'function' ? cb : () => {};
      try { cb(act(socket, m)); } catch (e) { console.warn('[build]', e); cb({ ok: false, msg: 'Ошибка сервера' }); }
    });
    socket.on('disconnect', () => { delete P[socket.id]; });
  });
  console.log('[build] постройки подключены, файл:', FILE);
};
