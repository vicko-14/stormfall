'use strict';

// Last Fort game server: rooms, matches, storm, building, bots.
const http = require('http');
const path = require('path');
const os = require('os');
const express = require('express');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const TICK_MS = 50;
const GRID = 2.5;
const MAX_PLAYERS = 12;
const WOOD_START = 150;
const BUILD_COST = 10;
const MATCH_LIMIT_MS = 5 * 60 * 1000;
const BOT_GRACE_MS = 5000;
const REGEN_DELAY_MS = 7000;
const REGEN_PER_SEC = 3;
const PIECE_HEIGHT = { wall: 2.5, floor: 0.25, ramp: 2.5, roof: 0.25 };
const MATERIAL_HP = { wood: 150, stone: 320, metal: 500 };
const MAT_COST = 10;
const START_MATS = { wood: 200, stone: 140, metal: 100 };
const KINDS = ['wall', 'floor', 'ramp', 'roof'];
const MATERIALS = ['wood', 'stone', 'metal'];

const PHASES = [
  { wait: 12, from: 68, to: 44, time: 16 },
  { wait: 8, from: 44, to: 28, time: 13 },
  { wait: 7, from: 28, to: 16, time: 11 },
  { wait: 6, from: 16, to: 8, time: 9 },
  { wait: 5, from: 8, to: 1.5, time: 9 },
];

const COLORS = [
  '#ffcf3d', '#3fc8ff', '#ff6f8f', '#72e35f', '#b184ff', '#ff9633',
  '#f1f6ff', '#5f86ff', '#ffd27a', '#41e8b0', '#ff8585', '#b9f24d',
];

const app = express();
const ROOT = __dirname;
for (const file of ['index.html', 'style.css', 'bundle.js']) {
  app.get(file === 'index.html' ? '/' : `/${file}`, (req, res) => {
    res.sendFile(path.join(ROOT, file));
  });
}

/** @type {Map<string, any>} */
const rooms = new Map();
let structureSeq = 0;

const DOWNLOADS = ['package.json', 'server.js', 'index.html', 'style.css', 'bundle.js'];

app.get('/get', (req, res) => {
  const rows = DOWNLOADS.map(
    (file) => `<li><a href="/get/${file}" download>${file}<span>${file === 'bundle.js' ? '556 KB - required' : 'required'}</span></a></li>`
  ).join('');
  res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Last Fort files</title>
<style>
body{margin:0;padding:24px;background:#0a0d16;color:#eaf0ff;font-family:system-ui,-apple-system,sans-serif;line-height:1.5}
h1{font-size:22px;margin:0 0 4px}p{color:#94a2c4;font-size:14px;margin:0 0 18px}
ul{list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:8px}
a{display:flex;justify-content:space-between;align-items:center;padding:14px 16px;border-radius:10px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);color:#7ce0ff;text-decoration:none;font-weight:600}
a span{color:#94a2c4;font-size:11px;font-weight:400}
ol li{color:#ffcf5c}
</style></head><body>
<h1>Last Fort files</h1>
<p>Tap each file. It goes to your Downloads folder. Keep all five, flat, then upload them to GitHub together.</p>
<ol style="list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:8px">${rows}</ol>
<p style="margin-top:18px">Play the game: <a style="display:inline;padding:0;background:none;border:none" href="/">open</a></p>
</body></html>`);
});

for (const file of DOWNLOADS) {
  app.get(`/get/${file}`, (req, res) => {
    res.download(path.join(ROOT, file), file);
  });
}

const infoHandler = (req, res) => {
  const lan = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) lan.push(net.address);
    }
  }
  const open = [...rooms.values()]
    .filter((r) => !r.started && !r.matchOver)
    .map((r) => ({
      code: r.code,
      players: [...r.players.values()].filter((p) => !p.bot).length,
      max: r.settings.maxPlayers,
      host: r.players.get(r.hostId)?.name || '',
    }));
  res.json({ port: PORT, lan, rooms: open });
};
app.get('/api/info', infoHandler);

const server = http.createServer(app);
const io = new Server(server, { pingInterval: 4000, pingTimeout: 8000 });

function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = '';
    for (let i = 0; i < 4; i += 1) code += alphabet[Math.floor(Math.random() * alphabet.length)];
  } while (rooms.has(code));
  return code;
}

function makePlayer(id, name, bot) {
  return {
    id,
    name,
    bot: !!bot,
    ready: false,
    color: COLORS[Math.floor(Math.random() * COLORS.length)],
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    hp: 100,
    shield: 50,
    alive: true,
    kills: 0,
    wood: WOOD_START,
    mats: { ...START_MATS },
    lastShot: 0,
    lastBuild: 0,
    lastDamageAt: 0,
  };
}

function createRoom(host, name, bots) {
  const room = {
    code: makeCode(),
    hostId: host.id,
    started: false,
    matchOver: false,
    seed: Math.floor(Math.random() * 1e9),
    players: new Map(),
    structures: [],
    storm: null,
    startedAt: 0,
    participants: 0,
    settings: { maxPlayers: MAX_PLAYERS, bots: Math.max(0, Math.min(8, bots | 0)) },
    finishAt: 0,
  };
  const hostPlayer = makePlayer(host.id, name, false);
  room.players.set(host.id, hostPlayer);
  rooms.set(room.code, room);
  return room;
}

function publicPlayer(p) {
  return {
    id: p.id,
    name: p.name,
    ready: p.ready,
    host: false,
    bot: p.bot,
    color: p.color,
    hp: Math.max(0, Math.round(p.hp)),
    kills: p.kills,
    alive: p.alive,
  };
}

function sendRoom(room) {
  const players = [...room.players.values()].map((p) => ({
    ...publicPlayer(p),
    host: p.id === room.hostId,
  }));
  io.to(room.code).emit('room:update', {
    code: room.code,
    started: room.started,
    matchOver: room.matchOver,
    bots: room.settings.bots,
    players,
  });
}

function resetToLobby(room) {
  room.started = false;
  room.matchOver = false;
  room.structures = [];
  room.storm = null;
  room.participants = 0;
  for (const [id, p] of [...room.players.entries()]) {
    if (p.bot) {
      room.players.delete(id);
      continue;
    }
    p.hp = 100;
    p.shield = 50;
    p.alive = true;
    p.kills = 0;
    p.wood = WOOD_START;
    p.mats = { ...START_MATS };
    p.ready = false;
    p.x = 0;
    p.y = 0;
    p.z = 0;
    p.yaw = 0;
    p.pitch = 0;
  }
  io.to(room.code).emit('lobby:return');
  sendRoom(room);
}

function aliveList(room) {
  return [...room.players.values()].filter((p) => p.alive);
}

function endMatch(room, winner) {
  if (!room.started || room.matchOver) return;
  room.matchOver = true;
  const standings = [...room.players.values()]
    .filter((p) => !p.bot || p.kills > 0 || p.alive)
    .map((p) => ({ name: p.name, kills: p.kills, hp: Math.max(0, Math.round(p.hp)), alive: p.alive, bot: p.bot }))
    .sort((a, b) => Number(b.alive) - Number(a.alive) || b.kills - a.kills);
  io.to(room.code).emit('match:end', {
    winner: winner ? { id: winner.id, name: winner.name } : null,
    standings,
  });
  sendRoom(room);
}

function checkWin(room) {
  if (!room.started || room.matchOver) return;
  const alive = aliveList(room);
  if (alive.length <= 1 && room.participants >= 2) {
    endMatch(room, alive[0] || null);
  }
}

function damagePlayer(room, victim, amount, attacker) {
  if (!room.started || room.matchOver || !victim.alive) return;
  let left = amount;
  if (victim.shield > 0) {
    const absorbed = Math.min(victim.shield, left);
    victim.shield -= absorbed;
    left -= absorbed;
  }
  victim.hp -= left;
  victim.lastDamageAt = Date.now();
  if (victim.hp <= 0) {
    victim.hp = 0;
    victim.alive = false;
    if (attacker && attacker !== victim) attacker.kills += 1;
    io.to(room.code).emit('killed', {
      victim: { id: victim.id, name: victim.name },
      by: attacker ? { id: attacker.id, name: attacker.name } : null,
    });
    checkWin(room);
  }
}

function spawnPoint(index, total) {
  const angle = (index / Math.max(1, total)) * Math.PI * 2 + Math.random() * 0.5;
  const radius = 22 + Math.random() * 8;
  return {
    x: Math.cos(angle) * radius,
    y: 0,
    z: Math.sin(angle) * radius,
    yaw: Math.atan2(-Math.cos(angle), -Math.sin(angle)),
  };
}

function startMatch(room) {
  if (room.started) return;
  const humans = [...room.players.values()].filter((p) => !p.bot);
  if (humans.length === 0) return;
  const botCount = room.settings.bots;
  for (let i = 0; i < botCount; i += 1) {
    const bot = makePlayer(`bot_${room.code}_${i}_${Date.now()}`, `Bot ${i + 1}`, true);
    room.players.set(bot.id, bot);
  }
  room.started = true;
  room.matchOver = false;
  room.startedAt = Date.now();
  room.structures = [];
  room.participants = room.players.size;

  const total = room.players.size;
  let i = 0;
  const spawns = [];
  for (const p of room.players.values()) {
    const sp = spawnPoint(i, total);
    i += 1;
    p.x = sp.x;
    p.y = sp.y;
    p.z = sp.z;
    p.yaw = sp.yaw;
    p.pitch = 0;
    p.hp = 100;
    p.shield = 50;
    p.alive = true;
    p.kills = 0;
    p.wood = WOOD_START;
    p.mats = { ...START_MATS };
    p.ready = false;
    p.lastShot = 0;
    p.lastBuild = 0;
    spawns.push({ id: p.id, name: p.name, bot: p.bot, color: p.color, x: p.x, y: 0, z: p.z, yaw: p.yaw });
  }

  const stormCenter = {
    x: (Math.random() * 2 - 1) * 8,
    z: (Math.random() * 2 - 1) * 8,
  };
  room.storm = {
    x: stormCenter.x,
    z: stormCenter.z,
    r: PHASES[0].from,
    phase: 0,
    phaseStart: Date.now(),
    next: PHASES[0].wait,
    shrinking: false,
  };

  io.to(room.code).emit('match:start', {
    seed: room.seed,
    players: spawns,
    structures: [],
    storm: { x: room.storm.x, z: room.storm.z, r: room.storm.r },
  });
  sendRoom(room);
}

function updateStorm(room, now) {
  const s = room.storm;
  if (!s) return;
  const phase = PHASES[s.phase];
  if (!phase) {
    s.r = Math.max(1, s.r);
    s.next = 0;
    return;
  }
  const elapsed = (now - s.phaseStart) / 1000;
  if (elapsed < phase.wait) {
    s.r = phase.from;
    s.next = Math.max(0, Math.ceil(phase.wait - elapsed));
    s.shrinking = false;
  } else {
    const t = Math.min(1, (elapsed - phase.wait) / phase.time);
    s.r = phase.from + (phase.to - phase.from) * t;
    s.next = Math.max(0, Math.ceil(phase.time - (elapsed - phase.wait)));
    s.shrinking = true;
    if (t >= 1) {
      s.phase += 1;
      s.phaseStart = now;
      const angle = Math.random() * Math.PI * 2;
      const move = s.phase >= 2 ? 6 : 10;
      s.x = Math.max(-24, Math.min(24, s.x + Math.cos(angle) * move));
      s.z = Math.max(-24, Math.min(24, s.z + Math.sin(angle) * move));
    }
  }
  const dps = 2 + s.phase * 2.5;
  for (const p of aliveList(room)) {
    const d = Math.hypot(p.x - s.x, p.z - s.z);
    if (d > s.r) damagePlayer(room, p, dps * (TICK_MS / 1000), null);
  }
}

function structureTop(st) {
  return st.y + (PIECE_HEIGHT[st.kind] || 2.5);
}

// One piece can have several boxes (door gaps, window holes, ramp steps).
function localBox(st, x0, x1, y0, y1, z0, z1) {
  const c = Math.cos(st.yaw || 0);
  const s = Math.sin(st.yaw || 0);
  const xs = [];
  const zs = [];
  for (const x of [x0, x1]) {
    for (const z of [z0, z1]) {
      xs.push(st.x + x * c + z * s);
      zs.push(st.z - x * s + z * c);
    }
  }
  return {
    minX: Math.min(...xs), maxX: Math.max(...xs),
    minY: st.y + y0, maxY: st.y + y1,
    minZ: Math.min(...zs), maxZ: Math.max(...zs),
  };
}

function structBoxes(st) {
  const t = 0.22;
  if (st.kind === 'floor') return [localBox(st, -1.25, 1.25, 0, 0.25, -1.25, 1.25)];
  if (st.kind === 'roof') return [localBox(st, -1.25, 1.25, 0, 0.25, -1.25, 1.25)];
  if (st.kind === 'ramp') {
    const boxes = [];
    for (let i = 0; i < 5; i += 1) {
      const z0 = 1.25 - (i + 1) * 0.5;
      const z1 = 1.25 - i * 0.5;
      boxes.push(localBox(st, -1.25, 1.25, 0, (i + 1) * 0.5, z0, z1));
    }
    return boxes;
  }
  if (st.kind !== 'wall') return [localBox(st, -1.25, 1.25, 0, 2.5, -t, t)];
  if (!st.edit) return [localBox(st, -1.25, 1.25, 0, 2.5, -t, t)];
  if (st.edit === 'door') {
    return [
      localBox(st, -1.25, -0.55, 0, 2.5, -t, t),
      localBox(st, 0.55, 1.25, 0, 2.5, -t, t),
      localBox(st, -0.55, 0.55, 2.0, 2.5, -t, t),
    ];
  }
  return [
    localBox(st, -1.25, 1.25, 0, 1.0, -t, t),
    localBox(st, -1.25, 1.25, 1.9, 2.5, -t, t),
    localBox(st, -1.25, -0.6, 1.0, 1.9, -t, t),
    localBox(st, 0.6, 1.25, 1.0, 1.9, -t, t),
  ];
}

function rayBox(ox, oy, oz, dx, dy, dz, b, maxT) {
  let t0 = 0;
  let t1 = maxT;
  for (const [o, d, lo, hi] of [
    [ox, dx, b.minX, b.maxX],
    [oy, dy, b.minY, b.maxY],
    [oz, dz, b.minZ, b.maxZ],
  ]) {
    if (Math.abs(d) < 1e-6) {
      if (o < lo || o > hi) return null;
    } else {
      let ta = (lo - o) / d;
      let tb = (hi - o) / d;
      if (ta > tb) [ta, tb] = [tb, ta];
      t0 = Math.max(t0, ta);
      t1 = Math.min(t1, tb);
      if (t0 > t1) return null;
    }
  }
  return t0;
}

function supportedSet(list) {
  const supported = new Set();
  const queue = [];
  for (const st of list) {
    if (st.y <= 0.06) {
      supported.add(st.id);
      queue.push(st);
    }
  }
  const touches = (a, b) => {
    const dy = Math.abs(b.y - a.y);
    if (dy < 0.4) {
      const dx = Math.abs(a.x - b.x);
      const dz = Math.abs(a.z - b.z);
      if (Math.abs(dx - GRID) < 0.35 && dz < 0.35) return true;
      if (Math.abs(dz - GRID) < 0.35 && dx < 0.35) return true;
    }
    const top = structureTop(a);
    return Math.abs(b.y - top) < 0.35 && Math.abs(a.x - b.x) < 1.3 && Math.abs(a.z - b.z) < 1.3;
  };
  while (queue.length) {
    const a = queue.pop();
    for (const b of list) {
      if (supported.has(b.id)) continue;
      if (touches(a, b)) {
        supported.add(b.id);
        queue.push(b);
      }
    }
  }
  return supported;
}

function dropUnsupported(room) {
  if (!room.structures.length) return;
  const supported = supportedSet(room.structures);
  const falling = room.structures.filter((st) => !supported.has(st.id));
  if (!falling.length) return;
  room.structures = room.structures.filter((st) => supported.has(st.id));
  io.to(room.code).emit('structures:fall', { ids: falling.map((st) => st.id) });
}

function damageStructure(room, st, amount) {
  st.hp -= amount;
  io.to(room.code).emit('structure:damage', { id: st.id, hp: Math.max(0, Math.round(st.hp)), maxHp: st.maxHp });
  if (st.hp > 0) return;
  room.structures = room.structures.filter((s) => s.id !== st.id);
  io.to(room.code).emit('structure:destroy', { id: st.id });
  dropUnsupported(room);
}

function raySphere(ox, oy, oz, dx, dy, dz, cx, cy, cz, radius) {
  const lx = cx - ox;
  const ly = cy - oy;
  const lz = cz - oz;
  const tca = lx * dx + ly * dy + lz * dz;
  if (tca < 0) return null;
  const d2 = lx * lx + ly * ly + lz * lz - tca * tca;
  const r2 = radius * radius;
  if (d2 > r2) return null;
  const thc = Math.sqrt(r2 - d2);
  const t = tca - thc;
  return t >= 0 ? t : null;
}

function updateBots(room, now, dt) {
  const s = room.storm;
  const graceOver = now - room.startedAt > BOT_GRACE_MS;
  const humans = [...room.players.values()].filter((p) => !p.bot && p.alive);
  for (const bot of room.players.values()) {
    if (!bot.bot || !bot.alive) continue;
    const targets = humans.length ? humans : aliveList(room).filter((p) => p !== bot);
    let target = null;
    let bestDist = Infinity;
    for (const t of targets) {
      const d = Math.hypot(t.x - bot.x, t.z - bot.z);
      if (d < bestDist) { bestDist = d; target = t; }
    }
    let dirX = 0;
    let dirZ = 0;
    const stormDist = s ? Math.hypot(bot.x - s.x, bot.z - s.z) : 0;
    if (s && stormDist > Math.max(2, s.r - 5)) {
      dirX = (s.x - bot.x) / (stormDist || 1);
      dirZ = (s.z - bot.z) / (stormDist || 1);
    } else if (target) {
      const d = Math.max(0.001, bestDist);
      if (d > 11) {
        dirX = (target.x - bot.x) / d;
        dirZ = (target.z - bot.z) / d;
      } else if (d < 6) {
        dirX = -(target.x - bot.x) / d;
        dirZ = -(target.z - bot.z) / d;
      }
      bot.yaw = Math.atan2(-(target.x - bot.x), -(target.z - bot.z));
      if (graceOver && bestDist < 42 && now - bot.lastShot > 1400) {
        bot.lastShot = now;
        const hit = Math.random() < 0.32;
        const spread = hit ? 0 : 0.9;
        const end = {
          x: target.x + (Math.random() * 2 - 1) * spread,
          y: 1.2,
          z: target.z + (Math.random() * 2 - 1) * spread,
        };
        io.to(room.code).emit('botshot', {
          from: { x: bot.x, y: 1.3, z: bot.z },
          to: end,
        });
        if (hit) {
          damagePlayer(room, target, 6 + Math.random() * 6, bot);
        }
      }
    }
    const speed = 3.4 * dt;
    bot.x += dirX * speed;
    bot.z += dirZ * speed;
    const fromCenter = Math.hypot(bot.x, bot.z);
    if (fromCenter > 88) {
      bot.x = (bot.x / fromCenter) * 88;
      bot.z = (bot.z / fromCenter) * 88;
    }
    bot.y = 0;
  }
}

function broadcastSnapshot(room) {
  if (!room.started) return;
  const s = room.storm;
  io.to(room.code).emit('snapshot', {
    t: Date.now(),
    storm: s ? { x: s.x, z: s.z, r: s.r, phase: s.phase, next: s.next, shrinking: s.shrinking } : null,
    players: [...room.players.values()].map((p) => ({
      id: p.id,
      x: Math.round(p.x * 100) / 100,
      y: Math.round(p.y * 100) / 100,
      z: Math.round(p.z * 100) / 100,
      yaw: Math.round(p.yaw * 1000) / 1000,
      pitch: Math.round(p.pitch * 1000) / 1000,
      hp: Math.max(0, Math.round(p.hp)),
      shield: Math.max(0, Math.round(p.shield)),
      wood: p.wood,
      mats: p.mats,
      kills: p.kills,
      alive: p.alive,
    })),
    alive: aliveList(room).length,
    total: room.players.size,
  });
}

io.on('connection', (socket) => {
  socket.on('lobby:create', (data, reply) => {
    const name = String(data?.name || 'Player').slice(0, 14).trim() || 'Player';
    if (socket.data.code) return reply?.({ ok: false, error: 'You are already in a room.' });
    const room = createRoom(socket, name, data?.bots);
    socket.join(room.code);
    socket.data.code = room.code;
    reply?.({ ok: true, code: room.code, youId: socket.id, bots: room.settings.bots });
    sendRoom(room);
  });

  socket.on('lobby:join', (data, reply) => {
    const code = String(data?.code || '').toUpperCase().trim();
    const name = String(data?.name || 'Player').slice(0, 14).trim() || 'Player';
    const room = rooms.get(code);
    if (!room) return reply?.({ ok: false, error: 'No room has that code.' });
    if (room.started || room.matchOver) return reply?.({ ok: false, error: 'That match has started.' });
    const humans = [...room.players.values()].filter((p) => !p.bot).length;
    if (humans >= room.settings.maxPlayers) return reply?.({ ok: false, error: 'That room is full.' });
    if (socket.data.code) return reply?.({ ok: false, error: 'You are already in a room.' });
    const player = makePlayer(socket.id, name, false);
    room.players.set(socket.id, player);
    socket.join(room.code);
    socket.data.code = room.code;
    reply?.({ ok: true, code: room.code, youId: socket.id, bots: room.settings.bots });
    sendRoom(room);
  });

  socket.on('lobby:configure', (data) => {
    const room = rooms.get(socket.data.code);
    if (!room || room.started) return;
    if (room.hostId !== socket.id) return;
    room.settings.bots = Math.max(0, Math.min(8, Number(data?.bots) | 0));
    sendRoom(room);
  });

  socket.on('lobby:ready', (data) => {
    const room = rooms.get(socket.data.code);
    if (!room || room.started) return;
    const p = room.players.get(socket.id);
    if (!p) return;
    p.ready = !!data?.ready;
    sendRoom(room);
  });

  socket.on('lobby:start', () => {
    const room = rooms.get(socket.data.code);
    if (!room || room.started) return;
    if (room.hostId !== socket.id) return;
    startMatch(room);
  });

  socket.on('lobby:leave', (reply) => {
    const code = socket.data.code;
    const room = rooms.get(code);
    socket.data.code = null;
    if (!room) return reply?.({ ok: true });
    const player = room.players.get(socket.id);
    room.players.delete(socket.id);
    socket.leave(code);
    if (player) io.to(code).emit('player:left', { id: socket.id, name: player.name });
    if (room.players.size === 0) {
      rooms.delete(code);
      return reply?.({ ok: true });
    }
    if (room.hostId === socket.id) {
      const next = [...room.players.values()].find((pl) => !pl.bot);
      room.hostId = next ? next.id : null;
    }
    sendRoom(room);
    if (room.started) checkWin(room);
    reply?.({ ok: true });
  });

  socket.on('lobby:return', () => {
    const room = rooms.get(socket.data.code);
    if (!room) return;
    if (room.started && !room.matchOver) return;
    resetToLobby(room);
  });

  socket.on('game:state', (data) => {
    const room = rooms.get(socket.data.code);
    if (!room || !room.started) return;
    const p = room.players.get(socket.id);
    if (!p || !p.alive) return;
    const x = Number(data?.x);
    const y = Number(data?.y);
    const z = Number(data?.z);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    if (Math.abs(x) > 120 || Math.abs(z) > 120 || y < -5 || y > 120) return;
    const dist = Math.hypot(x - p.x, z - p.z);
    if (dist > 8) return; // ignore teleport jumps
    p.x = x;
    p.y = Math.max(-2, y);
    p.z = z;
    p.yaw = Number(data?.yaw) || 0;
    p.pitch = Number(data?.pitch) || 0;
  });

  socket.on('game:shoot', (data) => {
    const room = rooms.get(socket.data.code);
    if (!room || !room.started || room.matchOver) return;
    const shooter = room.players.get(socket.id);
    if (!shooter || !shooter.alive) return;
    const now = Date.now();
    if (now - shooter.lastShot < 90) return;
    shooter.lastShot = now;
    const o = data?.origin;
    const d = data?.dir;
    if (!o || !d) return;
    let ox = Number(o.x), oy = Number(o.y), oz = Number(o.z);
    let dx = Number(d.x), dy = Number(d.y), dz = Number(d.z);
    if (![ox, oy, oz, dx, dy, dz].every(Number.isFinite)) return;
    const len = Math.hypot(dx, dy, dz) || 1;
    dx /= len; dy /= len; dz /= len;

    let hitPlayer = null;
    let hitT = Infinity;
    for (const t of room.players.values()) {
      if (t === shooter || !t.alive) continue;
      const th = raySphere(ox, oy, oz, dx, dy, dz, t.x, t.y + 1.1, t.z, 0.85);
      if (th !== null && th < hitT && th < 220) {
        hitT = th;
        hitPlayer = t;
      }
    }
    let hitStruct = null;
    let structT = Infinity;
    for (const st of room.structures) {
      for (const box of structBoxes(st)) {
        const th = rayBox(ox, oy, oz, dx, dy, dz, box, 220);
        if (th !== null && th < structT && th < hitT) {
          structT = th;
          hitStruct = st;
        }
      }
    }
    if (hitStruct) {
      const scale = hitStruct.mat === 'metal' ? 0.42 : hitStruct.mat === 'stone' ? 0.62 : 1;
      const dmg = (20 + Math.random() * 9) * scale;
      damageStructure(room, hitStruct, dmg);
      socket.emit('hit', { target: null, structure: true });
    } else if (hitPlayer) {
      const dmg = 19 + Math.random() * 9;
      damagePlayer(room, hitPlayer, dmg, shooter);
      socket.emit('hit', { target: hitPlayer.id, damage: Math.round(dmg), killed: !hitPlayer.alive });
    } else {
      socket.emit('hit', { target: null });
    }
  });

  socket.on('game:build', (data) => {
    const room = rooms.get(socket.data.code);
    if (!room || !room.started || room.matchOver) return;
    const p = room.players.get(socket.id);
    if (!p || !p.alive) return;
    let kind = data?.kind === 'stairs' ? 'ramp' : data?.kind;
    if (!KINDS.includes(kind)) return;
    const mat = MATERIALS.includes(data?.mat) ? data.mat : 'wood';
    const now = Date.now();
    if (now - p.lastBuild < 90) return;
    const pos = data?.pos;
    if (!pos) return;
    let x = Number(pos.x), y = Number(pos.y), z = Number(pos.z);
    if (![x, y, z].every(Number.isFinite)) return;
    x = Math.round(x / GRID) * GRID;
    y = Math.round(y / GRID) * GRID;
    z = Math.round(z / GRID) * GRID;
    if (Math.hypot(x - p.x, z - p.z) > 10) return;
    if (Math.abs(y - p.y) > 6) return;
    if ((p.mats?.[mat] || 0) < MAT_COST) {
      socket.emit('toast', { message: `No ${mat} left.` });
      return;
    }
    if (room.structures.length > 600) {
      socket.emit('toast', { message: 'Too many builds here. Break some first.' });
      return;
    }
    const yawRaw = Number(data?.yaw) || 0;
    const yaw = (Math.round(yawRaw / (Math.PI / 2)) * Math.PI) / 2;
    const duplicate = room.structures.some(
      (s) => s.kind === kind && Math.abs(s.x - x) < 0.1 && Math.abs(s.y - y) < 0.1 && Math.abs(s.z - z) < 0.1
    );
    if (duplicate) return;
    structureSeq += 1;
    const st = {
      id: structureSeq, kind, x, y, z, yaw, mat, edit: null,
      hp: MATERIAL_HP[mat], maxHp: MATERIAL_HP[mat], owner: p.id,
    };
    const supported = supportedSet([...room.structures, st]);
    if (!supported.has(st.id)) {
      socket.emit('toast', { message: 'That piece needs support.' });
      return;
    }
    p.mats[mat] -= MAT_COST;
    p.wood = p.mats.wood;
    p.lastBuild = now;
    room.structures.push(st);
    io.to(room.code).emit('structure', st);
  });

  socket.on('game:edit', (data) => {
    const room = rooms.get(socket.data.code);
    if (!room || !room.started || room.matchOver) return;
    const p = room.players.get(socket.id);
    if (!p || !p.alive) return;
    const st = room.structures.find((s) => s.id === data?.id);
    if (!st || st.kind !== 'wall') return;
    const edit = data?.edit === 'door' || data?.edit === 'window' ? data.edit : null;
    if (Math.hypot(st.x - p.x, st.z - p.z) > 9) return;
    st.edit = edit;
    io.to(room.code).emit('structure:edit', { id: st.id, edit });
  });

  socket.on('chat', (data) => {
    const room = rooms.get(socket.data.code);
    const p = room?.players.get(socket.id);
    if (!room || !p) return;
    const text = String(data?.text || '').slice(0, 120).trim();
    if (!text) return;
    io.to(room.code).emit('chat', { name: p.name, text });
  });

  socket.on('disconnect', () => {
    const code = socket.data.code;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;
    const p = room.players.get(socket.id);
    room.players.delete(socket.id);
    if (p) {
      io.to(room.code).emit('player:left', { id: socket.id, name: p.name });
    }
    if (room.players.size === 0) {
      rooms.delete(code);
      return;
    }
    if (room.hostId === socket.id) {
      const next = [...room.players.values()].find((pl) => !pl.bot);
      room.hostId = next ? next.id : null;
    }
    sendRoom(room);
    if (room.started) checkWin(room);
  });
});

setInterval(() => {
  const now = Date.now();
  const dt = TICK_MS / 1000;
  for (const room of rooms.values()) {
    if (!room.started) continue;
    if (room.matchOver) {
      if (!room.finishAt) room.finishAt = now;
      continue;
    }
    room.finishAt = 0;
    updateStorm(room, now);
    updateBots(room, now, dt);
    for (const p of aliveList(room)) {
      if (p.bot) continue;
      if (now - p.lastDamageAt > REGEN_DELAY_MS && p.hp < 100) {
        p.hp = Math.min(100, p.hp + REGEN_PER_SEC * dt);
      }
    }
    broadcastSnapshot(room);
    if (now - room.startedAt > MATCH_LIMIT_MS) {
      const alive = aliveList(room).sort((a, b) => b.kills - a.kills);
      endMatch(room, alive[0] || null);
    }
  }
}, TICK_MS);

server.listen(PORT, '0.0.0.0', () => {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
    }
  }
  console.log(`Last Fort server on http://localhost:${PORT}`);
  for (const ip of ips) console.log(`  LAN: http://${ip}:${PORT}`);
});
