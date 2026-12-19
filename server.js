const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const path = require('path');
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const players = {}; // id -> { name, x, z, yaw }
const num = (v, lim) => (Number.isFinite(v) ? Math.max(-lim, Math.min(lim, v)) : 0);
let dirty = false;

io.on('connection', (socket) => {
  socket.on('me', (d) => {
    if (!d || typeof d !== 'object') return;
    if (!d.active) {
      if (players[socket.id]) { delete players[socket.id]; dirty = true; }
      return;
    }
    players[socket.id] = {
      name: String(d.name || 'Survivor').slice(0, 16),
      x: num(d.x, 2000),
      z: num(d.z, 2000),
      yaw: num(d.yaw, 100),
    };
    dirty = true;
  });

  socket.on('disconnect', () => {
    if (players[socket.id]) { delete players[socket.id]; dirty = true; }
  });
});

// рассылаем состояние 15 раз в секунду, и только если что-то поменялось
setInterval(() => {
  if (!dirty) return;
  dirty = false;
  io.emit('state', players);
}, 66);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('OLD OXIDE server: http://localhost:' + PORT));
