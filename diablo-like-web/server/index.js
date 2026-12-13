'use strict';
// Diablo-like pixel MMORPG server: static files + authoritative WebSocket game loop.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const PUBLIC = path.join(__dirname, '..', 'public');
const SAVE_FILE = path.join(__dirname, '..', 'data', 'saves.json');
const W = 80, WH = 80, DGP = 68, DGN = 8, DG_S = 40, DG_X = 20, H = WH + 20 + DGN * DGP; // world is W x WH; dungeon areas are stacked below it
const TOWN = { x: 40.5, y: 40.5 }, TOWN_R = 8;
const TICK = 20, DT = 1 / TICK;
const STASH_MAX = 30, STASH_BIG = 60, INV_MAX = 24, MAX_PLAYERS = parseInt(process.env.MAX_PLAYERS, 10) || 100, MAX_SAVES = 3000;
const LEGACY_SECRET = 'dark-pixel-online-demo-secret'; // the old public default; accepted only during a short migration window once a private SAVE_SECRET is set
const SAVE_SECRET = process.env.SAVE_SECRET || LEGACY_SECRET;
const LEGACY_UNTIL = Date.parse(process.env.LEGACY_SAVE_UNTIL || '2026-12-18T00:00:00Z'); // after this, saves signed with the old key are rejected
const hmacWith = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const signSave = (data) => hmacWith(SAVE_SECRET, data);
const legacyOk = () => SAVE_SECRET !== LEGACY_SECRET && Date.now() < LEGACY_UNTIL;
const VIEW_R = 26;

// ---------- utils ----------
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const rnd = Math.random;
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
let nextId = 1;
const uid = () => nextId++;

// ---------- map ----------
const tiles = new Uint8Array(W * H); // 0 floor, 1 tree, 2 rock
const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H) ? 2 : tiles[y * W + x];
const solid = (x, y) => at(Math.floor(x), Math.floor(y)) !== 0;
(function genMap() {
  const r = mulberry32(20240607);
  for (let i = 0; i < W * WH; i++) tiles[i] = 0;
  for (let x = 0; x < W; x++) for (let y = 0; y < WH; y++) if (x < 2 || y < 2 || x >= W - 2 || y >= WH - 2) tiles[y * W + x] = 2;
  for (let b = 0; b < 140; b++) {
    const cx = r() * W, cy = r() * WH, rad = 1 + r() * 3.2, kind = r() < 0.6 ? 1 : 2;
    if (Math.hypot(cx - TOWN.x, cy - TOWN.y) < TOWN_R + 2 + rad) continue;
    for (let x = Math.floor(cx - rad - 1); x <= cx + rad + 1; x++) for (let y = Math.floor(cy - rad - 1); y <= cy + rad + 1; y++) {
      if (x < 0 || y < 0 || x >= W || y >= WH) continue;
      if (Math.hypot(x - cx, y - cy) < rad * (0.6 + r() * 0.5)) tiles[y * W + x] = kind;
    }
  }
  for (let i = 0; i < 260; i++) { // scattered single trees/rocks
    const x = ri(2, W - 3), y = ri(2, WH - 3);
    if (Math.hypot(x - TOWN.x, y - TOWN.y) > TOWN_R + 1) tiles[y * W + x] = r() < 0.7 ? 1 : 2;
  }
  // keep only the region connected to town; fill islands
  const seen = new Uint8Array(W * WH), q = [[40, 40]]; seen[40 * W + 40] = 1;
  while (q.length) {
    const [x, y] = q.pop();
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= WH || seen[ny * W + nx] || tiles[ny * W + nx]) continue;
      seen[ny * W + nx] = 1; q.push([nx, ny]);
    }
  }
  for (let i = 0; i < W * WH; i++) if (!seen[i] && !tiles[i]) tiles[i] = 2;
})();

// ---------- dungeon layouts (generated once, stacked below the open world) ----------
const dgOrigin = (sl) => ({ ox: DG_X, oy: WH + 20 + sl * DGP });
const dgSlotOf = (e) => e.y < WH + 6 ? -1 : Math.min(DGN - 1, Math.floor((e.y - (WH + 6)) / DGP));
const DGLAY = [];
function genDungeon(sl, kind) {
  const r = mulberry32(777 + sl * 131), rr = (a, b) => a + Math.floor(r() * (b - a + 1)), { ox, oy } = dgOrigin(sl), N = DG_S;
  const idx = (x, y) => (oy + y) * W + ox + x;
  const set = (x, y, v) => { if (x >= 0 && y >= 0 && x < N && y < N) tiles[idx(x, y)] = v; };
  const get = (x, y) => (x < 0 || y < 0 || x >= N || y >= N) ? 2 : tiles[idx(x, y)];
  const fillRect = (x, y, w, h, v) => { for (let i = 0; i < w; i++) for (let j = 0; j < h; j++) set(x + i, y + j, v); };
  for (let y = -14; y < N + 14; y++) for (let x = 0; x < W; x++) { const yy = oy + y; if (yy >= WH && yy < H) tiles[yy * W + x] = 2; }
  let start = { x: 3, y: N - 4 };
  const carveL = (x1, y1, x2, y2) => { let x = x1, y = y1; while (x !== x2) { fillRect(x, y, 1, 2, 0); x += x2 > x ? 1 : -1; } while (y !== y2) { fillRect(x, y, 2, 1, 0); y += y2 > y ? 1 : -1; } };
  if (kind === 'rooms') {
    const rooms = [];
    for (let t = 0; t < 400 && rooms.length < 8; t++) { const w = rr(6, 10), h = rr(6, 10), x = rr(2, N - w - 3), y = rr(2, N - h - 3); if (rooms.some((o) => x < o.x + o.w + 3 && x + w + 3 > o.x && y < o.y + o.h + 3 && y + h + 3 > o.y)) continue; rooms.push({ x, y, w, h }); }
    for (const o of rooms) fillRect(o.x, o.y, o.w, o.h, 0);
    for (let i = 1; i < rooms.length; i++) { const a = rooms[i - 1], b = rooms[i]; carveL(a.x + (a.w >> 1), a.y + (a.h >> 1), b.x + (b.w >> 1), b.y + (b.h >> 1)); }
    start = { x: rooms[0].x + (rooms[0].w >> 1), y: rooms[0].y + (rooms[0].h >> 1) };
  } else if (kind === 'cave') {
    for (let tries = 0; tries < 40; tries++) {
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) set(x, y, (x < 2 || y < 2 || x >= N - 2 || y >= N - 2 || r() < 0.46) ? 2 : 0);
      for (let it = 0; it < 4; it++) { const nxt = []; for (let y = 2; y < N - 2; y++) for (let x = 2; x < N - 2; x++) { let c = 0; for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) if (get(x + i, y + j)) c++; nxt.push([x, y, c >= 5 ? 2 : 0]); } for (const [x, y, v] of nxt) set(x, y, v); }
      let best = null, bd = 1e9; for (let y = 2; y < N - 2; y++) for (let x = 2; x < N - 2; x++) if (!get(x, y)) { const d = Math.hypot(x - 4, y - (N - 5)); if (d < bd) { bd = d; best = { x, y }; } }
      if (!best) continue; start = best;
      let n = 0; const seen = new Set([best.y * N + best.x]), q = [best]; while (q.length) { const c = q.pop(); n++; for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const nx = c.x + dx, ny = c.y + dy, k = ny * N + nx; if (!get(nx, ny) && !seen.has(k)) { seen.add(k); q.push({ x: nx, y: ny }); } } }
      if (n >= 380) break;
    }
  } else if (kind === 'maze') {
    const CN = 9, cs = 4, vis = new Set(), cx0 = (c) => 2 + c * cs;
    for (let cx = 0; cx < CN; cx++) for (let cy = 0; cy < CN; cy++) fillRect(cx0(cx), cx0(cy), 3, 3, 0);
    const open = (ax, ay, bx, by) => { if (bx > ax) fillRect(cx0(ax) + 3, cx0(ay), 1, 3, 0); else if (bx < ax) fillRect(cx0(bx) + 3, cx0(ay), 1, 3, 0); else if (by > ay) fillRect(cx0(ax), cx0(ay) + 3, 3, 1, 0); else fillRect(cx0(ax), cx0(by) + 3, 3, 1, 0); };
    const st = [[0, CN - 1]]; vis.add((CN - 1) * CN); 
    while (st.length) { const [x, y] = st[st.length - 1], nb = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dy]) => [x + dx, y + dy]).filter(([nx, ny]) => nx >= 0 && ny >= 0 && nx < CN && ny < CN && !vis.has(ny * CN + nx)); if (!nb.length) { st.pop(); continue; } const [nx, ny] = nb[Math.floor(r() * nb.length)]; vis.add(ny * CN + nx); open(x, y, nx, ny); st.push([nx, ny]); }
    for (let i = 0; i < 14; i++) { const x = rr(0, CN - 2), y = rr(0, CN - 2); if (r() < 0.5) open(x, y, x + 1, y); else open(x, y, x, y + 1); }
    start = { x: cx0(0) + 1, y: cx0(CN - 1) + 1 };
  } else { // arena with pillars
    fillRect(2, 2, N - 4, N - 4, 0);
    for (let i = 0; i < 34; i++) { const x = rr(3, N - 5), y = rr(3, N - 5); if (Math.hypot(x - N / 2, y - (N - 5)) < 7) continue; fillRect(x, y, 2, 2, 2); }
    start = { x: N >> 1, y: N - 4 };
  }
  // distances from the start; unreachable floor becomes rock
  const dist2 = new Map([[start.y * N + start.x, 0]]), q = [start], cells = []; let maxd = 0, boss = start;
  for (let qi = 0; qi < q.length; qi++) { const c = q[qi], d = dist2.get(c.y * N + c.x); cells.push({ x: c.x, y: c.y, d }); if (d > maxd) { maxd = d; boss = c; } for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const nx = c.x + dx, ny = c.y + dy, k = ny * N + nx; if (!get(nx, ny) && !dist2.has(k)) { dist2.set(k, d + 1); q.push({ x: nx, y: ny }); } } }
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (!get(x, y) && !dist2.has(y * N + x)) set(x, y, 2);
  DGLAY[sl] = { ox, oy, start: { x: ox + start.x + 0.5, y: oy + start.y + 0.5 }, cells, maxd, boss: { x: ox + boss.x + 0.5, y: oy + boss.y + 0.5 } };
}
const DGS = [
  { n: '💀 지하 묘지', kind: 'rooms', req: 4, zone: 2, base: 6, count: 24, mon: ['skeleton', 'skeleton', 'zombie', 'archer', 'fallen'], bossV: 0, bossLvl: 12, d: '방과 복도로 이어진 묘지. 해골 군단과 해골왕.' },
  { n: '🕷 거미 소굴', kind: 'cave', req: 9, zone: 3, base: 11, count: 28, mon: ['spider', 'spider', 'imp', 'fallen', 'zombie'], bossV: 1, bossLvl: 17, d: '독거미가 득실대는 동굴. 중독 주의, 여왕이 기다립니다.' },
  { n: '❄ 얼음 요새', kind: 'maze', req: 15, zone: 4, base: 17, count: 26, mon: ['wraith', 'skeleton', 'archer', 'zombie', 'demon'], bossV: 2, bossLvl: 22, frost: true, d: '미로 같은 요새. 빙결 공격, 서리 리치.' },
  { n: '🌋 용암 지옥', kind: 'arena', req: 21, zone: 5, base: 23, count: 22, mon: ['ogre', 'demon', 'wraith', 'imp'], bossV: 3, bossLvl: 28, lava: true, d: '기둥 가득한 투기장. 바닥에서 용암이 솟구칩니다. 오우거 왕.' },
];
for (let sl = 0; sl < DGN; sl++) genDungeon(sl, DGS[sl % 4].kind);
const mapString = Array.from(tiles).join('');
const inTown = (e) => dist(e, TOWN) < TOWN_R;

// ---------- A* ----------
function findPath(sx, sy, tx, ty) {
  sx = Math.floor(sx); sy = Math.floor(sy); tx = Math.floor(tx); ty = Math.floor(ty);
  if (at(tx, ty) !== 0) { // nearest open tile around target
    let best = null, bd = 1e9;
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) if (at(tx + dx, ty + dy) === 0 && Math.hypot(dx, dy) < bd) { bd = Math.hypot(dx, dy); best = [tx + dx, ty + dy]; }
    if (!best) return null; [tx, ty] = best;
  }
  const key = (x, y) => y * W + x;
  const g = new Map([[key(sx, sy), 0]]), from = new Map(), open = [[0, sx, sy]], closed = new Set();
  const h = (x, y) => Math.max(Math.abs(x - tx), Math.abs(y - ty)) + 0.41 * Math.min(Math.abs(x - tx), Math.abs(y - ty));
  const push = (n) => { open.push(n); let i = open.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (open[p][0] <= open[i][0]) break; [open[p], open[i]] = [open[i], open[p]]; i = p; } };
  const pop = () => { const top = open[0], last = open.pop(); if (open.length) { open[0] = last; let i = 0; for (;;) { let l = 2 * i + 1, r = l + 1, m = i; if (l < open.length && open[l][0] < open[m][0]) m = l; if (r < open.length && open[r][0] < open[m][0]) m = r; if (m === i) break; [open[m], open[i]] = [open[i], open[m]]; i = m; } } return top; };
  let it = 0;
  while (open.length && it++ < 5000) {
    const [, x, y] = pop(), k = key(x, y);
    if (closed.has(k)) continue; closed.add(k);
    if (x === tx && y === ty) {
      const path = []; let c = k;
      while (c !== key(sx, sy)) { path.push({ x: (c % W) + 0.5, y: Math.floor(c / W) + 0.5 }); c = from.get(c); }
      return path.reverse();
    }
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      if (!dx && !dy) continue;
      const nx = x + dx, ny = y + dy;
      if (at(nx, ny) !== 0) continue;
      if (dx && dy && (at(x + dx, y) !== 0 || at(x, y + dy) !== 0)) continue; // no corner cutting
      const nk = key(nx, ny), ng = g.get(k) + (dx && dy ? 1.41 : 1);
      if (g.has(nk) && g.get(nk) <= ng) continue;
      g.set(nk, ng); from.set(nk, k); push([ng + h(nx, ny), nx, ny]);
    }
  }
  return null;
}

function moveEnt(e, nx, ny) { // axis-separated collision
  if (!solid(nx, e.y)) e.x = nx;
  if (!solid(e.x, ny)) e.y = ny;
}

// ---------- items ----------
const SLOTS = ['weapon', 'helm', 'armor', 'boots', 'ring'];
const BASES = {
  weapon: ['Rusty Blade', 'Short Sword', 'War Axe', 'Spiked Mace', 'Broad Sword', 'Great Cleaver'],
  helm: ['Cap', 'Iron Helm', 'Horned Helm', 'Great Helm'],
  armor: ['Rags', 'Leather Vest', 'Chain Mail', 'Plate Armor'],
  boots: ['Sandals', 'Leather Boots', 'Greaves'],
  ring: ['Copper Ring', 'Silver Ring', 'Gold Ring'],
};
const PREFIX = [['Sturdy', { def: 1.4 }], ['Sharp', { dmg: 1.4 }], ['Vital', { hp: 1 }], ['Arcane', { mp: 1 }], ['Fierce', { dmg: 0.8, hp: 0.5 }], ['Deadly', { crit: 1 }], ['Warded', { def: 0.8, mp: 0.5 }]];
const SUFFIX = [['of the Bear', { hp: 1.2 }], ['of Flame', { dmg: 1.2 }], ['of the Sage', { mp: 1.2 }], ['of Stone', { def: 1.2 }], ['of Doom', { dmg: 1, hp: 0.6 }], ['of the Leech', { ls: 1 }], ['of Fury', { crit: 1, dmg: 0.5 }], ['of Fortune', { mf: 1 }]];
const UNIQUE_NAMES = ['Bonelord\'s Reaver', 'Crown of the Fallen King', 'Heart of the Abyss', 'Ashen Treads', 'Ring of Ending'];
const RARE_NAMES = ['Doom Edge', 'Soul Reaver', 'Grim Visage', 'Dusk Bastion', 'Night Stride', 'Blood Oath', 'Ash Song', 'Wraith Bane'];
// item sets: some rare items and every unique belong to a set; wearing 2 / 3 pieces of one set grants bonuses
const SETS = {
  bone: { n: '뼈 군주', b2: { dmg: 8 }, b3: { dmg: 12, ls: 3 }, t2: '공격력 +8', t3: '공격력 +12, 흡혈 +3%' },
  abyss: { n: '심연', b2: { hp: 40 }, b3: { hp: 60, crit: 6 }, t2: '체력 +40', t3: '체력 +60, 치명타 +6%' },
  frost: { n: '서리', b2: { mp: 40 }, b3: { mp: 50, def: 6 }, t2: '마나 +40', t3: '마나 +50, 방어력 +6' },
  ember: { n: '불씨', b2: { crit: 4 }, b3: { crit: 6, dmg: 10 }, t2: '치명타 +4%', t3: '치명타 +6%, 공격력 +10' },
  ash: { n: '잿빛', b2: { def: 6 }, b3: { def: 8, mp: 30 }, t2: '방어력 +6', t3: '방어력 +8, 마나 +30' },
};
const SET_IDS = Object.keys(SETS);
function setCounts(p) { const c = {}; for (const sl of SLOTS) { const it = p.equip[sl]; if (it && it.set && SETS[it.set]) c[it.set] = (c[it.set] || 0) + 1; } return c; }
function genItem(ilvl, forceRare, minMagic, mf) {
  const slot = pick(SLOTS), roll = mf > 0 ? 1 - rnd() / (1 + mf / 100) : rnd();
  const rarity = forceRare === 'unique' ? 'unique' : forceRare || roll > 0.95 ? 'rare' : (roll > 0.7 || minMagic) ? 'magic' : 'normal';
  const bi = Math.min(BASES[slot].length - 1, Math.floor((ilvl - 1) / 3) + (rnd() < 0.4 ? 1 : 0));
  const base = BASES[slot][clamp(bi, 0, BASES[slot].length - 1)];
  const it = { id: uid(), type: 'gear', slot, rarity, ilvl, name: base, dmg: 0, def: 0, hp: 0, mp: 0, crit: 0, ls: 0, mf: 0 };
  const m = rarity === 'unique' ? 1.9 : rarity === 'rare' ? 1.5 : rarity === 'magic' ? 1.2 : 1;
  if (slot === 'weapon') it.dmg = Math.round((2 + ilvl * 1.6) * m * (0.85 + rnd() * 0.3));
  if (slot === 'helm') it.def = Math.round((1 + ilvl * 0.9) * m);
  if (slot === 'armor') it.def = Math.round((2 + ilvl * 1.4) * m);
  if (slot === 'boots') it.def = Math.round((1 + ilvl * 0.6) * m);
  if (slot === 'ring') { it.hp = Math.round(ilvl * 3 * m); }
  const add = (mods) => { for (const k in mods) it[k] += k === 'crit' ? Math.max(2, Math.round(mods[k] * (2 + ilvl * 0.5))) : k === 'mf' ? Math.max(3, Math.round(mods[k] * (4 + ilvl * 0.8))) : k === 'ls' ? Math.max(1, Math.round(mods[k] * (1 + ilvl * 0.25))) : Math.max(1, Math.round(mods[k] * (2 + ilvl * (k === 'hp' || k === 'mp' ? 4 : 1.1)))); };
  if (rarity === 'magic') { if (rnd() < 0.5) { const [n, mods] = pick(PREFIX); it.name = n + ' ' + it.name; add(mods); } else { const [n, mods] = pick(SUFFIX); it.name += ' ' + n; add(mods); } }
  if (rarity === 'rare') { const [, a] = pick(PREFIX), [, b] = pick(SUFFIX); add(a); add(b); it.name = pick(RARE_NAMES) + ' (' + base + ')'; }
  if (rarity === 'unique') { const [, a] = pick(PREFIX), [, b] = pick(SUFFIX); add(a); add(b); add({ crit: 1, ls: 1 }); it.name = pick(UNIQUE_NAMES) + ' (' + base + ')'; }
  if (rarity === 'unique' || (rarity === 'rare' && rnd() < 0.25)) { it.set = pick(SET_IDS); it.name = `[${SETS[it.set].n}] ` + it.name; }
  return it;
}
// charms (Diablo 2 style): carried in the inventory, the first 3 give their bonus without being equipped
const CHARM_KINDS = [['dmg', '공격'], ['def', '수호'], ['hp', '생명'], ['mp', '지혜'], ['crit', '일격'], ['ls', '흡혈'], ['mf', '행운']];
function genCharm(ilvl) {
  const r = rnd(), size = r < 0.6 ? 0 : r < 0.9 ? 1 : 2, m = [1, 1.8, 3][size], [k, nm] = pick(CHARM_KINDS);
  const val = { dmg: 1 + ilvl * 0.5, def: 1 + ilvl * 0.4, hp: 6 + ilvl * 3, mp: 6 + ilvl * 3, crit: 1 + ilvl * 0.1, ls: 0.7, mf: 2 + ilvl * 0.3 }[k];
  const it = { id: uid(), type: 'charm', slot: 'charm', rarity: ['magic', 'rare', 'unique'][size], ilvl, name: ['작은', '큰', '거대'][size] + ' ' + nm + '의 부적', dmg: 0, def: 0, hp: 0, mp: 0, crit: 0, ls: 0, mf: 0 };
  it[k] = Math.max(1, Math.round(val * m)); return it;
}
function genRejuv(ilvl) { return { id: uid(), type: 'potion', kind: 'rv', rarity: 'magic', name: 'Rejuvenation Potion', amt: 60 + ilvl * 12 }; }
function genPotion(ilvl) { const hp = rnd() < 0.6; return { id: uid(), type: 'potion', kind: hp ? 'hp' : 'mp', rarity: 'normal', name: hp ? 'Healing Potion' : 'Mana Potion', amt: 30 + ilvl * 10 }; }

// ---------- monsters ----------
const MDEF = {
  skeleton: { name: 'Skeleton', hp: 22, dmg: 3.4, spd: 2.6, xp: 8, cd: 1.2 },
  zombie: { name: 'Zombie', hp: 38, dmg: 5, spd: 1.7, xp: 10, cd: 1.4 },
  fallen: { name: 'Fallen One', hp: 16, dmg: 3, spd: 3.6, xp: 7, cd: 0.9 },
  archer: { name: 'Bone Archer', hp: 18, dmg: 5, spd: 2.2, xp: 12, cd: 1.8, ranged: true },
  goblin: { name: '보물 고블린', hp: 90, dmg: 0, spd: 4.6, xp: 60, cd: 9 },
  spider: { name: 'Venom Spider', hp: 30, dmg: 3.6, spd: 3.5, xp: 15, cd: 1.1 },
  imp: { name: 'Imp', hp: 14, dmg: 4.5, spd: 4.6, xp: 11, cd: 0.8 },
  ogre: { name: 'Ogre', hp: 120, dmg: 14, spd: 1.8, xp: 32, cd: 1.8 },
  wraith: { name: 'Wraith', hp: 50, dmg: 9, spd: 3.0, xp: 22, cd: 1.0 },
  demon: { name: 'Blood Demon', hp: 75, dmg: 11, spd: 2.8, xp: 24, cd: 1.1 },
  necro: { name: 'Necromancer', hp: 150, dmg: 11, spd: 2.2, xp: 130, cd: 2.2, ranged: true },
  boss: { name: 'Bone Lord', hp: 700, dmg: 24, spd: 2.5, xp: 450, cd: 1.0 },
};
const monsters = new Map(), drops = new Map(), projectiles = [], players = new Map();
let events = [];
let reachable = [];
(function collectSpots() {
  for (let y = 2; y < WH - 2; y++) for (let x = 2; x < W - 2; x++) if (!tiles[y * W + x] && Math.hypot(x + .5 - TOWN.x, y + .5 - TOWN.y) > TOWN_R + 3) reachable.push({ x: x + .5, y: y + .5 });
})();
function spawnMonster(spot, forceType, variant, isPack, lvlOv) {
  const d = Math.hypot(spot.x - TOWN.x, spot.y - TOWN.y);
  let type = forceType;
  if (!type) {
    const r = rnd();
    type = d >= 43 ? (r < 0.4 ? 'demon' : r < 0.7 ? 'ogre' : r < 0.9 ? 'wraith' : 'fallen') : d >= 38 ? (r < 0.3 ? 'demon' : r < 0.6 ? 'wraith' : r < 0.78 ? 'ogre' : r < 0.9 ? 'archer' : 'fallen') : d < 20 ? (r < 0.5 ? 'skeleton' : r < 0.8 ? 'zombie' : r < 0.9 ? 'archer' : 'fallen') : d < 30 ? (r < 0.3 ? 'zombie' : r < 0.42 ? 'fallen' : r < 0.52 ? 'imp' : r < 0.64 ? 'spider' : r < 0.8 ? 'archer' : 'skeleton') : (r < 0.35 ? 'demon' : r < 0.52 ? 'wraith' : r < 0.67 ? 'ogre' : r < 0.8 ? 'archer' : r < 0.9 ? 'fallen' : 'zombie');
  }
  const def = MDEF[type];
  const lvl = lvlOv ? lvlOv : type === 'boss' ? (variant === 3 ? 26 : variant === 2 ? 22 : variant ? 18 : 14) : clamp(1 + Math.floor((d - TOWN_R - 3) / 5), 1, 12) + (d >= 38 ? 3 : 0) + (d >= 43 ? 3 : 0);
  const m = { id: uid(), type, name: def.name, lvl, x: spot.x, y: spot.y, home: { x: spot.x, y: spot.y }, hp: 0, maxhp: Math.round(def.hp * (1 + 0.28 * (lvl - 1))), dmg: def.dmg * (1 + 0.18 * (lvl - 1)), spd: def.spd, xp: Math.round(def.xp * (1 + 0.3 * (lvl - 1))), cd: 0, acd: def.cd, target: null, slow: 0, path: null, repath: 0, wander: 0, wx: 0, wy: 0, atk: 0, face: 1 };
  m.ranged = !!def.ranged; m.sumcd = 4; m.minionOf = 0; m.elite = !isPack && type !== 'boss' && type !== 'goblin' && lvl >= 3 && rnd() < 0.08;
  if (m.elite) {
    m.affix = pick(['fast', 'vamp', 'boom', 'drain', 'thorn', 'frost']); m.name = `챔피언(${m.affix === 'fast' ? '신속' : m.affix === 'vamp' ? '흡혈' : m.affix === 'drain' ? '마나흡수' : m.affix === 'thorn' ? '가시' : m.affix === 'frost' ? '빙결' : '폭발'}) ` + m.name; m.maxhp *= 2.5; m.dmg *= 1.4; m.xp *= 3;
    if (m.affix === 'fast') m.spd *= 1.35;
  }
  if (variant === 3) { m.variant = 3; m.name = 'Ogre King'; m.maxhp = Math.round(m.maxhp * 2.6); m.dmg *= 1.5; m.xp = Math.round(m.xp * 2.8); m.spd *= 0.9; }
  else if (variant === 2) { m.variant = 2; m.name = 'Frost Lich'; m.maxhp = Math.round(m.maxhp * 2); m.dmg *= 1.35; m.xp = Math.round(m.xp * 2); }
  else if (variant) { m.variant = 1; m.name = 'Blood Queen'; m.maxhp = Math.round(m.maxhp * 1.5); m.dmg *= 1.25; m.xp = Math.round(m.xp * 1.5); }
  m.hp = m.maxhp; monsters.set(m.id, m);
  if (m.elite && !isPack && !variant) { for (let i = 0; i < 3; i++) { const sp = { x: spot.x + rnd() * 3 - 1.5, y: spot.y + rnd() * 3 - 1.5 }; if (solid(sp.x, sp.y)) continue; const q = spawnMonster(sp, m.type, 0, true); q.pack = true; q.home = { x: spot.x, y: spot.y }; } }
  return m;
}
(function populate() {
  for (let i = 0; i < 110; i++) spawnMonster(pick(reachable));
  let far = reachable[0], fd = 0;
  for (const s of reachable) { const d = Math.hypot(s.x - TOWN.x, s.y - TOWN.y); if (d > fd) { fd = d; far = s; } }
  spawnMonster(far, 'boss');
  let far2 = reachable[0], fd2 = 0; // 2nd boss: far from town AND from the first boss
  for (const s of reachable) { const d = Math.hypot(s.x - TOWN.x, s.y - TOWN.y), d1 = Math.hypot(s.x - far.x, s.y - far.y); if (d > 30 && d1 > 35 && d + d1 > fd2) { fd2 = d + d1; far2 = s; } }
  spawnMonster(far2, 'boss', 1);
  { let far3 = null, fd3 = 0; for (const s of reachable) { const d = Math.hypot(s.x - TOWN.x, s.y - TOWN.y), d1 = Math.hypot(s.x - far.x, s.y - far.y), d2 = Math.hypot(s.x - far2.x, s.y - far2.y); if (d >= 38 && d1 > 22 && d2 > 22 && d + d1 + d2 > fd3) { fd3 = d + d1 + d2; far3 = s; } } if (far3) spawnMonster(far3, 'boss', 2); }
  { let far4 = null, fd4 = 0; for (const s of reachable) { const d = Math.hypot(s.x - TOWN.x, s.y - TOWN.y); if (d < 43) continue; const m3 = Math.min(...[...monsters.values()].filter((b) => b.type === 'boss').map((b) => Math.hypot(s.x - b.x, s.y - b.y))); if (m3 > 12 && d + m3 > fd4) { fd4 = d + m3; far4 = s; } } if (far4) spawnMonster(far4, 'boss', 3); }
  for (let i = 0; i < 3; i++) { let s; do { s = pick(reachable); } while (Math.hypot(s.x - TOWN.x, s.y - TOWN.y) < 24); spawnMonster(s, 'necro'); }
})();

// world event: a treasure goblin appears now and then
// world event: a meteor shower scatters gold in the wilds for a while (anyone can grab it)
const METEOR_EVERY = (parseInt(process.env.METEOR_EVERY_SEC, 10) || 1200) * 1000;
function meteorShower() {
  if (!players.size) return; let n = 0;
  for (let tries = 0; tries < 200 && n < 14; tries++) { const sp = pick(reachable), d = Math.hypot(sp.x - TOWN.x, sp.y - TOWN.y); if (d < 16 || d > 40) continue; const g = ri(30, 70) * (1 + Math.floor(d / 12)); const it = { id: uid(), type: 'gold', amt: g, name: g + ' 골드', rarity: 'normal' }; addDrop(sp.x, sp.y, it); const dd = drops.get(it.id); if (dd) { dd.meteor = true; dd.ttl = 150; } n++; }
  if (n) broadcastChat(null, '☄ 유성우! 마을 바깥 곳곳에 황금 조각이 떨어졌습니다. (미니맵의 노란 점을 찾아보세요)');
}
setInterval(meteorShower, METEOR_EVERY);
const bossDots = () => { const o = []; for (const m of monsters.values()) if (m.type === 'boss' && m.y < WH) o.push([Math.round(m.x), Math.round(m.y), m.variant | 0]); return o; };
const meteorDots = () => { const o = []; for (const d of drops.values()) if (d.meteor) o.push([Math.round(d.x), Math.round(d.y)]); return o; };
const GOBLIN_EVERY = (parseInt(process.env.GOBLIN_EVERY_SEC, 10) || 480) * 1000;
function spawnGoblin() {
  if (!players.size || [...monsters.values()].some((q) => q.type === 'goblin')) return;
  const spots = reachable.filter((s) => dist(s, TOWN) > 14 && dist(s, TOWN) < 34); if (!spots.length) return;
  const g = spawnMonster(pick(spots), 'goblin'); g.ttl = 90; g.elite = false; g.lvl = Math.max(4, g.lvl);
  broadcastChat(null, `💰 보물 고블린이 출현했습니다! 위치 (${Math.round(g.x)}, ${Math.round(g.y)}) — 90초 안에 잡으세요!`);
}
setInterval(spawnGoblin, GOBLIN_EVERY);
// bounty: now and then a normal monster becomes a wanted target worth extra gold
const BOUNTY_EVERY = (parseInt(process.env.BOUNTY_EVERY_SEC, 10) || 600) * 1000;
function spawnBounty() {
  if (![...monsters.values()].every((m) => !m.bounty)) return;
  const c = [...monsters.values()].filter((m) => m.y < WH && m.type !== 'boss' && m.type !== 'goblin' && !m.minionOf && !m.elite && !m.variant && dist(m, TOWN) > 14);
  if (!c.length) return; const m = pick(c);
  m.bounty = true; m.name = '현상수배 ' + m.name; m.maxhp = Math.round(m.maxhp * 3); m.hp = m.maxhp; m.dmg *= 1.3; m.xp *= 4; m.elite = 1;
  const dx = m.x - TOWN.x, dy = m.y - TOWN.y, dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? '동쪽' : '서쪽') : (dy > 0 ? '남쪽' : '북쪽');
  broadcastChat(null, `📜 현상수배! ${m.name} (Lv.${m.lvl})이(가) 마을 ${dir} ${Math.round(dist(m, TOWN))}칸 부근에 나타났습니다. 처치하면 큰 보상!`);
}
setInterval(spawnBounty, BOUNTY_EVERY);
// shrines: touch to get a timed buff (Diablo 2 style)
const SHRINES = [['power', '힘의 제단', '공격력 +40%'], ['haste', '신속의 제단', '이동 속도 +40%'], ['wisdom', '지혜의 제단', '경험치 +50%'], ['life', '생명의 제단', '체력·마나 전부 회복']];
const SHRINE_BUFF_SEC = 45, SHRINE_CD_SEC = +process.env.SHRINE_CD_SEC || 90;
const shrines = [];
for (let i = 0; i < 8; i++) { const sp = pick(reachable); shrines.push({ id: 'sh' + i, x: sp.x, y: sp.y, k: i % 4, cd: 0 }); }
const chests = [];
for (let i = 0; i < 10; i++) { const sp = pick(reachable); chests.push({ x: sp.x, y: sp.y, cd: 0 }); }
function stepChests() {
  for (const c of chests) {
    if (c.cd > 0) { c.cd -= DT; if (c.cd <= 0) { const sp = pick(reachable); c.x = sp.x; c.y = sp.y; c.cd = 0; } continue; }
    for (const p of players.values()) {
      if (p.dead > 0 || inTown(p) || Math.hypot(p.x - c.x, p.y - c.y) > 1.3) continue;
      c.cd = 120; const lv = Math.max(1, Math.min(12, 1 + Math.floor((dist(c, TOWN) - TOWN_R - 3) / 5)) + (dist(c, TOWN) >= 38 ? 3 : 0) + (dist(c, TOWN) >= 43 ? 3 : 0));
      if (rnd() < (parseFloat(process.env.MIMIC_CHANCE) || 0.1)) { // mimic: the chest bites back
        const m = spawnMonster({ x: c.x, y: c.y }, 'ogre', 0, true); m.pack = true; m.mimic = true; m.elite = 1; m.name = '미믹'; m.lvl = Math.max(m.lvl, lv); m.maxhp = Math.round(m.maxhp * 2.2); m.hp = m.maxhp; m.dmg *= 1.3; m.xp *= 3; m.target = p.id;
        log(p, '😱 상자는 미믹이었습니다! 쓰러뜨리면 보물을 줍니다.', '#ff7a5a'); events.push({ t: 'boom', x: c.x, y: c.y }); break;
      }
      const n = ri(1, 2); for (let i = 0; i < n; i++) addDrop(c.x + rnd() - .5, c.y + rnd() - .5, genItem(lv, rnd() < 0.15 ? 'rare' : false, true, p.mf | 0));
      const g = ri(8, 16) * lv; addDrop(c.x, c.y + .5, { id: uid(), type: 'gold', amt: g, name: g + ' 골드', rarity: 'normal' });
      log(p, '📦 보물 상자를 열었습니다!', '#ffd24a'); p.ach.chests++; checkAch(p); events.push({ t: 'heal', x: c.x, y: c.y, k: 'mp' }); break;
    }
  }
}
const PET_COST = 800;
function stepPet(p) {
  if (!p.petOn || p.dead > 0) { p.pe = null; return; }
  if (!p.pe || dist(p.pe, p) > 14) p.pe = { x: p.x + 0.5, y: p.y + 0.5, f: 1, a: 0 };
  const e = p.pe; e.a = Math.max(0, e.a - DT);
  let tgt = null, bd = 6; if (!inTown(p)) for (const m of monsters.values()) { const d = dist(m, e); if (d < bd) { bd = d; tgt = m; } }
  const goal = tgt && bd > 1.4 ? tgt : (dist(e, p) > 2.4 ? p : null);
  if (goal) { const dx = goal.x - e.x, dy = goal.y - e.y, d = Math.hypot(dx, dy) || 1, st = 5.8 * DT; moveEnt(e, e.x + dx / d * st, e.y + dy / d * st); e.f = dx - dy >= 0 ? 1 : -1; }
  p.petCd -= DT;
  if (tgt && bd < 1.8 && p.petCd <= 0) { p.petCd = 1.1; e.a = 0.3; hurtMonster(tgt, Math.max(1, Math.round(p.dmg * 0.45)), p, false); }
}
// rift: a timed pack of monsters near town; clear them all for a reward
// blood moon: a timed world event with tougher monsters and double xp
const BM_EVERY = (parseInt(process.env.BLOODMOON_EVERY_SEC, 10) || 1800) * 1000, BM_SEC = 180; let bloodMoon = 0, bmNextAt = Date.now() + BM_EVERY;
function startBloodMoon() { bmNextAt = Date.now() + BM_EVERY; if (bloodMoon) return; bloodMoon = Date.now() + BM_SEC * 1000; broadcastChat(null, `🌑 블러드 문이 떴습니다! ${BM_SEC}초 동안 몬스터가 강해지는 대신 경험치를 2배로 받습니다.`); }
setInterval(startBloodMoon, BM_EVERY);
setInterval(() => { if (bloodMoon && Date.now() > bloodMoon) { bloodMoon = 0; broadcastChat(null, '🌕 블러드 문이 저물었습니다.'); } }, 1000);
const rifts = new Map(); const RIFT_SEC = 150, RIFT_COOLDOWN = (+process.env.RIFT_CD_SEC || 300) * 1000;
function riftCmd(p) {
  if (!inTown(p)) return log(p, '균열은 마을 안에서 열 수 있습니다.', '#ff8855');
  if ([...rifts.values()].some((r) => r.owner === p.id)) return log(p, '이미 열린 균열이 있습니다.', '#ff8855');
  const wait = (p.riftAt || 0) + RIFT_COOLDOWN - Date.now(); if (wait > 0) return log(p, `균열은 ${Math.ceil(wait / 1000)}초 뒤에 다시 열 수 있습니다.`, '#ff8855');
  const spots = reachable.filter((s) => { const d = dist(s, TOWN); return d > TOWN_R + 4 && d < TOWN_R + 12; }); if (!spots.length) return log(p, '균열을 열 장소가 없습니다.', '#ff8855');
  p.riftAt = Date.now(); const L = clamp(p.level, 3, 40), c = pick(spots), ids = new Set();
  for (let i = 0; i < 10; i++) {
    let sp = { x: c.x + rnd() * 4 - 2, y: c.y + rnd() * 4 - 2 }; if (solid(sp.x, sp.y)) sp = c;
    const m = spawnMonster(sp, pick(['skeleton', 'zombie', 'fallen', 'archer', 'wraith', 'demon']));
    const def = MDEF[m.type]; m.lvl = L; m.maxhp = Math.round(def.hp * (1 + 0.28 * (L - 1)) * 1.4); m.hp = m.maxhp; m.dmg = def.dmg * (1 + 0.18 * (L - 1)); m.xp = Math.round(def.xp * (1 + 0.3 * (L - 1)) * 1.5); m.rift = true; m.name = '균열의 ' + m.name; m.elite = 0;
    ids.add(m.id);
  }
  const rid = uid(); rifts.set(rid, { owner: p.id, ids, until: Date.now() + RIFT_SEC * 1000, L });
  const dx = c.x - TOWN.x, dy = c.y - TOWN.y, dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? '동쪽' : '서쪽') : (dy > 0 ? '남쪽' : '북쪽');
  broadcastChat(null, `🌀 ${p.name} 님이 균열을 열었습니다! 마을 ${dir} ${Math.round(dist(c, TOWN))}칸, ${RIFT_SEC}초 안에 몬스터 10마리를 모두 처치하세요.`);
}
function riftKill(m, p, team) {
  for (const [rid, r] of rifts) {
    if (!r.ids.delete(m.id) || r.ids.size > 0) continue;
    rifts.delete(rid); const gold = 100 * r.L;
    for (const q of team) { q.gold += gold; gainRep(q, 20); q.ach.rifts++; checkAch(q); for (let i = 0; i < 2; i++) { if (q.inv.length < INV_MAX) q.inv.push(genItem(r.L, 'rare', true, q.mf | 0)); } log(q, `🌀 균열 완료! 골드 +${gold}, 희귀 장비 2개, 명성 +20`, '#ffd24a'); q.dirty = true; savePlayer(q); sendInv(q); }
    broadcastChat(null, `🌀 균열이 닫혔습니다! ${p.name} 님이 마지막 몬스터를 처치했습니다.`);
  }
}
function stepRifts() {
  const now = Date.now();
  for (const [rid, r] of rifts) if (now > r.until) {
    for (const id of r.ids) monsters.delete(id); rifts.delete(rid);
    const o = players.get(r.owner); if (o) log(o, '🌀 시간이 지나 균열이 닫혔습니다. (실패)', '#ff8855');
  }
}
const herbs = [];
for (let i = 0; i < 14; i++) { const sp = pick(reachable); herbs.push({ x: sp.x, y: sp.y, cd: 0 }); }
function stepHerbs() {
  for (const h of herbs) {
    if (h.cd > 0) { h.cd -= DT; if (h.cd <= 0) { const sp = pick(reachable); h.x = sp.x; h.y = sp.y; h.cd = 0; } continue; }
    for (const p of players.values()) {
      if (p.dead > 0 || inTown(p) || Math.hypot(p.x - h.x, p.y - h.y) > 1.2) continue;
      h.cd = 60; const n = ri(1, 2); p.herbs += n; p.ach.herbsAll += n; checkAch(p); log(p, `🌿 약초 ${n}개 채집 (보유 ${p.herbs}개)`, '#8fdc7a'); p.dirty = true; break;
    }
  }
}
function brewCmd(p, rest) {
  if (!inTown(p)) return log(p, '조제는 마을 안에서만 할 수 있습니다.', '#ff8855');
  const n = Math.max(1, Math.min(10, parseInt(rest, 10) || 1)), need = 5 * n;
  if (p.herbs < need) return log(p, `약초가 부족합니다. (${need}개 필요, 보유 ${p.herbs}개) 필드에서 초록 풀을 채집하세요.`, '#ff8855');
  if (p.inv.length + n > INV_MAX) return log(p, '인벤토리가 가득 찼습니다.', '#ff8855');
  p.herbs -= need;
  for (let i = 0; i < n; i++) { const hp = i % 2 === 0, amt = 60 + p.level * 14; p.inv.push({ id: uid(), type: 'potion', kind: hp ? 'hp' : 'mp', rarity: 'magic', name: hp ? 'Greater Healing Potion' : 'Greater Mana Potion', amt }); }
  log(p, `⚗ 약초 ${need}개로 상급 포션 ${n}개를 조제했습니다. (남은 약초 ${p.herbs}개)`, '#ffd24a'); p.dirty = true; savePlayer(p); sendInv(p);
}
function stepShrines() {
  for (const sh of shrines) {
    if (sh.cd > 0) { sh.cd -= DT; if (sh.cd <= 0) { const sp = pick(reachable); sh.x = sp.x; sh.y = sp.y; sh.k = ri(0, 3); sh.cd = 0; } continue; }
    for (const p of players.values()) {
      if (p.dead > 0 || inTown(p) || Math.hypot(p.x - sh.x, p.y - sh.y) > 1.3) continue;
      const [key, nm, ds] = SHRINES[sh.k]; sh.cd = SHRINE_CD_SEC;
      if (key === 'life') { p.hp = p.maxhp; p.mp = p.maxmp; } else { p.buff = { k: key, t: SHRINE_BUFF_SEC }; recalc(p); }
      p.ach.shrines++; checkAch(p);
      log(p, `✨ ${nm}: ${ds}${key === 'life' ? '' : ' (' + SHRINE_BUFF_SEC + '초)'}`, '#ffe08a'); events.push({ t: 'heal', x: p.x, y: p.y, k: 'hp' }); p.dirty = true; break;
    }
  }
}

// ---------- players ----------
const skillPoints = (p) => (p.level - 1) - [1, 2, 3, 4, 5].reduce((a, k) => a + p.skills[k] - 1, 0);
const statPoints = (p) => (p.level - 1) * 5 - p.stats.str - p.stats.dex - p.stats.vit - p.stats.ene;
const QUESTS = [['skeleton', 8], ['zombie', 8], ['fallen', 10], ['archer', 6], ['any', 30], ['demon', 8], ['necro', 2], ['boss', 1], ['imp', 10], ['ogre', 5], ['wraith', 8], ['necro', 3]];
const questOf = (p) => { const [ty, n] = QUESTS[p.quest.i % QUESTS.length]; return { ty, n: Math.ceil(n * (1 + 0.5 * Math.floor(p.quest.i / QUESTS.length))) }; };
// ---------- achievements ----------
const ACH = [
  { id: 'k1', n: '첫 사냥', d: '몬스터 1마리 처치', g: 20, ok: (p) => p.ach.kills >= 1 },
  { id: 'k100', n: '사냥꾼', d: '몬스터 100마리 처치', g: 150, ok: (p) => p.ach.kills >= 100 },
  { id: 'k500', n: '학살자', d: '몬스터 500마리 처치', g: 600, ok: (p) => p.ach.kills >= 500 },
  { id: 'el10', n: '정예 사냥꾼', d: '정예 몬스터 10마리 처치', g: 300, ok: (p) => p.ach.elites >= 10 },
  { id: 'dgall', n: '던전 마스터', d: '던전 4종 모두 클리어', g: 1500, ok: (p) => (p.ach.dgmask & 15) === 15 },
  { id: 'dghard', n: '악몽 정복자', d: '악몽 던전 클리어', g: 1500, ok: (p) => p.ach.dghard > 0 },
  { id: 'dungeon', n: '던전 정복자', d: '던전 클리어', g: 600, ok: (p) => p.ach.dungeons >= 1 },
  { id: 'boss', n: '보스 슬레이어', d: '보스 처치', g: 500, ok: (p) => p.ach.bosses >= 1 },
  { id: 'lich', n: '얼음 군주 사냥꾼', d: '프로스트 리치 처치', g: 1500, ok: (p) => p.ach.liches >= 1 },
  { id: 'rift1', n: '균열 수호자', d: '균열 1회 완료', g: 300, ok: (p) => p.ach.rifts >= 1 },
  { id: 'rift5', n: '균열 지배자', d: '균열 5회 완료', g: 1000, ok: (p) => p.ach.rifts >= 5 },
  { id: 'chest10', n: '보물 사냥꾼', d: '보물 상자 10개 열기', g: 400, ok: (p) => p.ach.chests >= 10 },
  { id: 'shrine10', n: '제단의 축복', d: '제단 10번 사용', g: 400, ok: (p) => p.ach.shrines >= 10 },
  { id: 'herb50', n: '약초꾼', d: '약초 50개 채집', g: 400, ok: (p) => p.ach.herbsAll >= 50 },
  { id: 'king', n: '오우거 왕 처치', d: '오우거 왕(지옥 지대 보스) 처치', g: 2500, ok: (p) => p.ach.kings >= 1 },
  { id: 'queen', n: '피의 여왕 처치', d: '블러드 퀸 처치', g: 1000, ok: (p) => p.ach.queens >= 1 },
  { id: 'hell', n: '지옥의 문턱', d: '지옥 지대(마을에서 43칸 이상) 도달', g: 800, ok: (p) => p.ach.hell >= 1 },
  { id: 'frost', n: '얼어붙은 땅', d: '얼음 지대(마을에서 38칸 이상) 도달', g: 400, ok: (p) => p.ach.ice >= 1 },
  { id: 'rare', n: '반짝이는 보물', d: '희귀/유니크 장비 획득', g: 200, ok: (p) => p.ach.rares >= 1 },
  { id: 'l10', n: '숙련자', d: '레벨 10 달성', g: 200, ok: (p) => p.level >= 10 },
  { id: 'l20', n: '베테랑', d: '레벨 20 달성', g: 600, ok: (p) => p.level >= 20 },
  { id: 'rich', n: '부자', d: '골드 2000 보유', g: 300, ok: (p) => p.gold >= 2000 },
  { id: 'l30', n: '영웅', d: '레벨 30 달성', g: 1500, ok: (p) => p.level >= 30 },
  { id: 'rich2', n: '대부호', d: '골드 20000 보유', g: 1000, ok: (p) => p.gold >= 20000 },
  { id: 'chest25', n: '보물 왕', d: '보물 상자 25개 열기', g: 800, ok: (p) => p.ach.chests >= 25 },
  { id: 'rift15', n: '균열의 군주', d: '균열 15회 완료', g: 2000, ok: (p) => p.ach.rifts >= 15 },
  { id: 'k1000', n: '학살자', d: '몬스터 1000마리 처치', g: 1500, ok: (p) => p.ach.kills >= 1000 },
  { id: 'el50', n: '정예 학살자', d: '정예 몬스터 50마리 처치', g: 1200, ok: (p) => p.ach.elites >= 50 },
];
function checkAch(p) {
  let got = false;
  for (const a of ACH) if (!p.ach.ids.includes(a.id) && a.ok(p)) {
    p.ach.ids.push(a.id); p.gold += a.g; got = true;
    log(p, `🏆 업적 달성: ${a.n} (골드 +${a.g})`, '#ffd24a'); events.push({ t: 'lvl', x: p.x, y: p.y, id: p.id });
  }
  if (got) { p.dirty = true; savePlayer(p); }
}
const REP_RANKS = [[0, '낯선 사람', 0], [100, '우호', 0.1], [400, '존경', 0.2], [1000, '숭배', 0.3]];
const repRank = (p) => { let i = 0; for (let k = 0; k < REP_RANKS.length; k++) if (p.rep >= REP_RANKS[k][0]) i = k; return i; };
const repDisc = (p) => 1 - REP_RANKS[repRank(p)][2];
function gainRep(p, n) { const b = repRank(p); p.rep += n; const a = repRank(p); if (a > b) { log(p, `🏅 마을 명성이 '${REP_RANKS[a][1]}'이(가) 되었습니다! 상점 가격 ${Math.round(REP_RANKS[a][2] * 100)}% 할인`, '#ffd24a'); events.push({ t: 'lvl', x: p.x, y: p.y, id: p.id }); } p.dirty = true; }
const DAILY_N = +process.env.DAILY_N || 40;
const dayKey = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
function cleanDaily(d) { const k = dayKey(); return d && d.d === k ? { d: k, prog: Math.min(DAILY_N, d.prog | 0), done: d.done ? 1 : 0 } : { d: k, prog: 0, done: 0 }; }
function dailyKill(p) {
  if (p.daily.d !== dayKey()) p.daily = cleanDaily(null);
  if (p.daily.done) return;
  if (++p.daily.prog < DAILY_N) return;
  p.daily.done = 1; const gold = 150 * p.level, xp = 200 * p.level; p.gold += gold; if (p.inv.length < INV_MAX) p.inv.push(genItem(p.level, 'rare', false));
  log(p, `🌅 일일 퀘스트 완료! 골드 +${gold}, 경험치 +${xp}, 희귀 장비 1개 (내일 다시 도전)`, '#ffd24a'); events.push({ t: 'lvl', x: p.x, y: p.y, id: p.id }); gainXp(p, xp); p.dirty = true; savePlayer(p); sendInv(p);
}
// ---------- quest board (WoW-style quest log: up to 5 at once, accept/abandon/turn in at town, repeatable daily) ----------
const BOARD = [
  { id: 0, nm: '해골 사냥', ty: 'skeleton', n: 15, lv: 1 }, { id: 1, nm: '좀비 소탕', ty: 'zombie', n: 15, lv: 3 }, { id: 2, nm: '타락한 자 토벌', ty: 'fallen', n: 20, lv: 5 },
  { id: 3, nm: '궁수 정리', ty: 'archer', n: 12, lv: 6 }, { id: 4, nm: '거미 소굴 청소', ty: 'spider', n: 12, lv: 9 }, { id: 5, nm: '보스 사냥', ty: 'boss', n: 1, lv: 10 },
  { id: 6, nm: '임프 퇴치', ty: 'imp', n: 15, lv: 12 }, { id: 7, nm: '오우거 사냥', ty: 'ogre', n: 8, lv: 15 }, { id: 8, nm: '망령 퇴치', ty: 'wraith', n: 12, lv: 18 },
  { id: 9, nm: '악마 토벌', ty: 'demon', n: 12, lv: 20 }, { id: 10, nm: '강령술사 척결', ty: 'necro', n: 4, lv: 22 }, { id: 11, nm: '대사냥꾼', ty: 'any', n: 60, lv: 1 },
];
const QL_MAX = 5;
const bqReward = (b) => ({ xp: Math.round(b.n * (12 + 4 * b.lv) * (b.ty === 'boss' ? 4 : 1)), g: Math.round(b.n * (6 + 2 * b.lv) * (b.ty === 'boss' ? 4 : 1)) });
function cleanQl(a) { const seen = new Set(); return (Array.isArray(a) ? a : []).filter((q) => q && BOARD[q.id | 0] && !seen.has(q.id | 0) && seen.add(q.id | 0)).slice(0, QL_MAX).map((q) => ({ id: q.id | 0, prog: Math.max(0, Math.min(BOARD[q.id | 0].n, q.prog | 0)) })); }
function cleanQd(d) { const k = dayKey(); return d && d.d === k && Array.isArray(d.ids) ? { d: k, ids: d.ids.map((x) => x | 0).filter((x) => BOARD[x]).slice(0, 20) } : { d: k, ids: [] }; }
function qbView(p) {
  p.qd = cleanQd(p.qd);
  send(p, { t: 'qb', ql: p.ql.map((q) => q.id), board: BOARD.filter((b) => b.lv <= p.level + 3).map((b) => { const q = p.ql.find((x) => x.id === b.id), r = bqReward(b); return { id: b.id, nm: b.nm, ty: b.ty, n: b.n, lv: b.lv, xp: r.xp, g: r.g, st: p.qd.ids.includes(b.id) ? 3 : q ? (q.prog >= b.n ? 2 : 1) : 0, pr: q ? q.prog : 0 }; }) });
}
function qbCmd(p, msg) {
  if (p.dead) return; const k = msg.k, id = msg.id | 0, b = BOARD[id]; p.qd = cleanQd(p.qd);
  if (k === 'open') return qbView(p);
  if (!inTown(p)) return log(p, '퀘스트 게시판은 마을 안에서만 쓸 수 있습니다.', '#ff8855');
  if (!b) return;
  const q = p.ql.find((x) => x.id === id);
  if (k === 'take') { if (q || p.qd.ids.includes(id)) return; if (b.lv > p.level + 3) return log(p, '레벨이 너무 낮습니다.', '#ff8855'); if (p.ql.length >= QL_MAX) return log(p, `퀘스트는 ${QL_MAX}개까지만 받을 수 있습니다.`, '#ff8855'); p.ql.push({ id, prog: 0 }); log(p, `📜 [${b.nm}] 수락: ${({ skeleton: '해골', zombie: '좀비', fallen: '타락한 자', archer: '해골 궁수', spider: '거미', boss: '보스', imp: '임프', ogre: '오우거', wraith: '망령', demon: '악마', necro: '강령술사' })[b.ty] || '아무'} ${b.ty === 'boss' ? '' : '몬스터 '}${b.n}마리`, '#ffd24a'); p.dirty = true; savePlayer(p); }
  else if (k === 'drop') { if (q) { p.ql.splice(p.ql.indexOf(q), 1); log(p, `📜 [${b.nm}] 포기했습니다.`, '#aaddff'); p.dirty = true; savePlayer(p); } }
  else if (k === 'turn') { if (!q || q.prog < b.n) return; const r = bqReward(b); p.ql.splice(p.ql.indexOf(q), 1); p.qd.ids.push(id); p.gold += r.g; if (p.inv.length < INV_MAX) p.inv.push(genPotion(p.level)); gainRep(p, 15); log(p, `📜 [${b.nm}] 완료! 골드 +${r.g}, 경험치 +${r.xp}, 포션 1개 (오늘은 다시 못 받음)`, '#ffd24a'); events.push({ t: 'lvl', x: p.x, y: p.y, id: p.id }); gainXp(p, r.xp); p.dirty = true; sendInv(p); savePlayer(p); }
  qbView(p);
}
function boardKill(p, m) { for (const q of p.ql) { const b = BOARD[q.id]; if (q.prog >= b.n || (b.ty !== 'any' && b.ty !== m.type)) continue; q.prog++; if (q.prog >= b.n) log(p, `📜 [${b.nm}] 목표 달성! 마을 게시판에서 보상을 받으세요.`, '#ffd24a'); } }
function questKill(p, m) {
  if (m.minionOf) return; boardKill(p, m); dailyKill(p); gainRep(p, m.type === 'boss' ? 25 : m.elite ? 4 : 1); const q = questOf(p); if (q.ty !== 'any' && q.ty !== m.type) return;
  if (++p.quest.prog < q.n) return;
  const k = p.quest.i + 1, gold = 40 * k, xp = 60 * k; p.quest.i++; p.quest.prog = 0; p.gold += gold; p.inv.length < INV_MAX && p.inv.push(genPotion(p.level)); if (k % 4 === 0 && p.inv.length < INV_MAX) { p.inv.push(genRejuv(p.level + 3)); log(p, '💖 보너스: 회복의 물약을 받았습니다!', '#ff9ad0'); }
  log(p, `퀘스트 완료! 골드 +${gold}, 경험치 +${xp}, 포션 1개`, '#ffd24a'); events.push({ t: 'lvl', x: p.x, y: p.y, id: p.id }); gainXp(p, xp); p.dirty = true; savePlayer(p);
}
const xpNext = (l) => Math.floor(40 * Math.pow(l, 1.6));
const TALENTS = [
  { lvl: 10, o: [['날카로운 일격: 공격력 +8%', { dmgp: 0.08 }], ['강인한 육체: 최대 체력 +10%', { hpp: 0.1 }]] },
  { lvl: 20, o: [['급소 노리기: 치명타 +5%', { crit: 5 }], ['흡혈: 생명력 흡수 +3%', { ls: 3 }]] },
  { lvl: 30, o: [['행운아: 마법 발견 +15%', { mf: 15 }], ['철벽: 방어력 +12%', { defp: 0.12 }]] },
];
const talBonus = (p) => { const b = { dmgp: 0, hpp: 0, crit: 0, ls: 0, mf: 0, defp: 0 }; TALENTS.forEach((t, i) => { const c = p.tal[i]; if (c && p.level >= t.lvl) for (const k in t.o[c - 1][1]) b[k] += t.o[c - 1][1][k]; }); return b; };
function talentCmd(p, rest) {
  const n = parseInt(rest, 10), i = p.tal.findIndex((c, k) => !c && p.level >= TALENTS[k].lvl);
  if (!rest) { const lines = TALENTS.map((t, k) => p.tal[k] ? `Lv${t.lvl}: ${t.o[p.tal[k] - 1][0]}` : p.level >= t.lvl ? `Lv${t.lvl}: [선택 필요] /특성 1 → ${t.o[0][0]} · /특성 2 → ${t.o[1][0]}` : `Lv${t.lvl}: (잠김)`); for (const l of lines) log(p, '🌟 ' + l, '#ffe08a'); return; }
  if (i < 0) return log(p, '지금 고를 수 있는 특성이 없습니다.', '#ff8855');
  if (n !== 1 && n !== 2) return log(p, '/특성 1 또는 /특성 2 로 선택하세요.', '#ff8855');
  p.tal[i] = n; recalc(p); p.hp = Math.min(p.hp, p.maxhp); log(p, `🌟 특성 선택: ${TALENTS[i].o[n - 1][0]}`, '#ffd24a'); p.dirty = true; savePlayer(p); sendInv(p);
}
function recalc(p) {
  const st = p.stats; let dmg = 4 + p.level * 1.8 + st.str * 0.8, def = 1 + p.level + Math.floor(st.dex * 0.5), hp = 80 + p.level * 14 + st.vit * 5, mp = 30 + p.level * 5 + st.ene * 3;
  for (const s of SLOTS) { const it = p.equip[s]; if (it) { const u = 1 + 0.1 * (it.up | 0); dmg += it.dmg * u; def += it.def * u; hp += it.hp * u; mp += it.mp * u; } }
  const charms = p.inv.filter((x) => x && x.type === 'charm').slice(0, 3); for (const c of charms) { dmg += c.dmg || 0; def += c.def || 0; hp += c.hp || 0; mp += c.mp || 0; }
  p.crit = 10 + Math.floor(st.dex * 0.15); p.ls = 0; p.mf = 0; for (const c of charms) { p.crit += c.crit || 0; p.ls += c.ls || 0; p.mf += c.mf || 0; } for (const s of SLOTS) { const it = p.equip[s]; if (it) { p.crit += it.crit || 0; p.ls += it.ls || 0; p.mf += it.mf || 0; } }
  const sc = setCounts(p); p.sets = [];
  for (const id in sc) { const S = SETS[id], n = sc[id]; p.sets.push({ n: S.n, c: n, t2: S.t2, t3: S.t3 }); for (const [need, b] of [[2, S.b2], [3, S.b3]]) if (n >= need) { dmg += b.dmg || 0; def += b.def || 0; hp += b.hp || 0; mp += b.mp || 0; p.crit += b.crit || 0; p.ls += b.ls || 0; } }
  const tb = talBonus(p); dmg *= 1 + tb.dmgp; hp = Math.round(hp * (1 + tb.hpp)); def = Math.round(def * (1 + tb.defp)); p.crit += tb.crit; p.ls += tb.ls; p.mf += tb.mf;
  { const cm = CLASSES[p.cls | 0] || CLASSES[0]; dmg *= cm.dm; hp = Math.round(hp * cm.hm); mp = Math.round(mp * cm.mm); if (p.cls === 1) def = Math.round(def * 1.2); if (p.cls === 3) p.crit += 10; }
  { const f = fateOf(p); if (f) { dmg *= f.dm || 1; hp = Math.round(hp * (f.hm || 1)); mp = Math.round(mp * (f.mm || 1)); def = Math.round(def * (f.defm || 1)); p.ls += f.ls || 0; p.mf += f.mf || 0; p.crit += f.crit || 0; } }
  if (p.buff && p.buff.k === 'power') dmg *= 1.4;
  if (p.warcry > 0) dmg *= 1.3;
  p.dmg = Math.round(dmg); p.def = def; p.maxhp = hp; p.maxmp = mp; if (p.hp > p.maxhp) p.hp = p.maxhp; if (p.mp > p.maxmp) p.mp = p.maxmp;
  p.hp = Math.min(p.hp, hp); p.mp = Math.min(p.mp, mp);
}
const CLASSES = { 0: { n: '모험가', dm: 1, hm: 1, mm: 1 }, 1: { n: '전사', dm: 1.2, hm: 1.35, mm: 0.8 }, 2: { n: '마법사', dm: 1.25, hm: 0.85, mm: 1.5 }, 3: { n: '궁수', dm: 1.2, hm: 1, mm: 1 }, 4: { n: '성직자', dm: 0.95, hm: 1.15, mm: 1.35 } };
const SKILLS = { 1: { mana: 6, cd: 0.45, lvl: 1 }, 2: { mana: 16, cd: 3, lvl: 3 }, 3: { mana: 9, cd: 1.6, lvl: 5 }, 4: { mana: 12, cd: 5, lvl: 7 }, 5: { mana: 28, cd: 7, lvl: 10 } };
let saves = Object.create(null);
try { saves = Object.assign(Object.create(null), JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8'))); } catch (e) { saves = Object.create(null); }
let saveTimer = null;
function writeSaves() { saveTimer = null; const names = Object.keys(saves); if (names.length > MAX_SAVES) { names.sort((a, b) => saves[a].level - saves[b].level).slice(0, names.length - MAX_SAVES).forEach((n) => { if (![...players.values()].some((q) => q.name === n)) delete saves[n]; }); } try { fs.mkdirSync(path.dirname(SAVE_FILE), { recursive: true }); fs.writeFileSync(SAVE_FILE + '.tmp', JSON.stringify(saves)); fs.renameSync(SAVE_FILE + '.tmp', SAVE_FILE); } catch (e) { console.error('save failed', e.message); } }
function savePlayer(p) {
  saves[p.name] = { level: p.level, xp: p.xp, gold: p.gold, inv: p.inv, equip: p.equip, stats: p.stats, skills: p.skills, quest: p.quest, ach: p.ach, stash: p.stash, wp: p.wp, mount: p.mount, daily: p.daily, rep: p.rep, rested: Math.round(p.rested), guild: p.guild, pet: p.pet, tal: p.tal, diff: p.diff, title: p.title, herbs: p.herbs, login: p.login, bank: p.bank | 0, stashX: p.stashX | 0, cls: p.cls | 0, ff: p.fateFree | 0, dgd: p.dgd, dgb: p.dgb, dw: p.dw | 0, ml: p.mail, ql: p.ql, qd: p.qd }; if (!saveTimer) saveTimer = setTimeout(writeSaves, 1000);
  const data = JSON.stringify({ name: p.name, ...saves[p.name] }); send(p, { t: 'save', data, sig: signSave(data) });
}

function verifySave(blob, name) {
  try {
    if (!blob || typeof blob.data !== 'string' || typeof blob.sig !== 'string' || blob.data.length > 60000) return null;
    const a = Buffer.from(blob.sig), b = Buffer.from(signSave(blob.data));
    let ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!ok && legacyOk()) { const l = Buffer.from(hmacWith(LEGACY_SECRET, blob.data)); ok = a.length === l.length && crypto.timingSafeEqual(a, l); } // migration: old-key save is accepted once and re-signed with the new key when the server sends the save back
    if (!ok) return null;
    const d = JSON.parse(blob.data); return d && d.name === name ? d : null;
  } catch (e) { return null; }
}
function cleanStash(a) {
  if (!Array.isArray(a)) return [];
  return a.filter((it) => it && typeof it === 'object' && typeof it.name === 'string' && (it.type === 'gear' || it.type === 'potion')).slice(0, STASH_BIG).map((it) => { it.id = uid(); return it; });
}
function cleanAch(a) {
  const o = { kills: 0, elites: 0, bosses: 0, queens: 0, liches: 0, kings: 0, hell: 0, rifts: 0, chests: 0, shrines: 0, herbsAll: 0, ice: 0, rares: 0, dungeons: 0, dgmask: 0, dghard: 0, ids: [] }; if (!a || typeof a !== 'object') return o;
  for (const k of ['kills', 'elites', 'bosses', 'queens', 'liches', 'kings', 'hell', 'rifts', 'chests', 'shrines', 'herbsAll', 'ice', 'rares', 'dungeons', 'dgmask', 'dghard']) o[k] = Math.max(0, Math.min(1e7, a[k] | 0));
  if (Array.isArray(a.ids)) o.ids = a.ids.filter((x) => ACH.some((y) => y.id === x)).filter((x, i, arr) => arr.indexOf(x) === i);
  return o;
}
const ITEM_CAP = (il, k) => (k === 'crit' ? 60 : k === 'ls' ? 30 : k === 'mf' ? 300 : (il + 5) * 14);
function sanitizeItem(it, slotWanted) {
  if (!it || typeof it !== 'object') return null;
  const type = it.type === 'potion' || it.type === 'charm' ? it.type : it.type === 'gear' ? 'gear' : null; if (!type) return null;
  const o = { id: uid(), type, rarity: ['normal', 'magic', 'rare', 'unique'].includes(it.rarity) ? it.rarity : 'normal', name: String(it.name || '?').slice(0, 60) };
  if (type === 'potion') { o.kind = it.kind === 'mp' ? 'mp' : it.kind === 'rv' ? 'rv' : 'hp'; o.amt = Math.max(1, Math.min(1500, +it.amt | 0 || 30)); return o; }
  o.ilvl = Math.max(1, Math.min(80, +it.ilvl | 0 || 1));
  if (type === 'charm') o.slot = 'charm'; else { if (!SLOTS.includes(it.slot) || (slotWanted && it.slot !== slotWanted)) return null; o.slot = it.slot; }
  for (const k of ['dmg', 'def', 'hp', 'mp', 'crit', 'ls', 'mf']) { const v = +it[k]; o[k] = Number.isFinite(v) ? Math.max(0, Math.min(ITEM_CAP(o.ilvl, k), Math.round(v))) : 0; }
  if (it.up > 0) o.up = Math.min(5, it.up | 0); if (typeof it.set === 'string' && SETS[it.set]) o.set = it.set;
  return o;
}
function sanitizeSave(s) {
  const o = { ...s }; o.level = Math.max(1, Math.min(99, +s.level | 0 || 1)); o.xp = Math.max(0, Math.min(1e12, +s.xp || 0)); o.gold = Math.max(0, Math.min(1e9, Math.floor(+s.gold || 0)));
  o.inv = (Array.isArray(s.inv) ? s.inv : []).map((it) => sanitizeItem(it)).filter(Boolean).slice(0, INV_MAX);
  o.equip = {}; if (s.equip && typeof s.equip === 'object') for (const k of SLOTS) { const it = sanitizeItem(s.equip[k], k); if (it && it.type === 'gear') o.equip[k] = it; }
  const st = s.stats && typeof s.stats === 'object' ? s.stats : {}; o.stats = {}; let budget = Math.max(0, (o.level - 1) * 5); for (const k of ['str', 'dex', 'vit', 'ene']) { const v = Math.max(0, Math.min(budget, +st[k] | 0)); o.stats[k] = v; budget -= v; }
  return o;
}
process.on('uncaughtException', (e) => { console.error('uncaught', e && e.stack || e); }); // one bad message must not take the whole game server down
function createPlayer(ws, name, blob) {
  let s = saves[name]; const c = verifySave(blob, name);
  if (c && !s) s = c; // browser-held signed save is used only when the server has none (e.g. free hosting restarted); the server save is authoritative so an old blob cannot be replayed
  if (s) { s = sanitizeSave(s); }
  const p = { id: uid(), ws, name, x: TOWN.x + rnd() * 2 - 1, y: TOWN.y + 1.5 + rnd(), level: s ? s.level : 1, xp: s ? s.xp : 0, gold: s ? s.gold : 0, inv: s ? s.inv : ['hp', 'hp', 'hp', 'mp'].map((k) => { const po = genPotion(1); po.kind = k; po.name = k === 'hp' ? 'Healing Potion' : 'Mana Potion'; return po; }), equip: s ? s.equip : {}, stats: s && s.stats ? { str: s.stats.str | 0, dex: s.stats.dex | 0, vit: s.stats.vit | 0, ene: s.stats.ene | 0 } : { str: 0, dex: 0, vit: 0, ene: 0 }, token: crypto.randomBytes(8).toString('hex'), recall: 0, skills: (() => { const o = { 1: 1, 2: 1, 3: 1, 4: 1, 5: 1 }; if (s && s.skills) for (const k of [1, 2, 3, 4, 5]) o[k] = Math.max(1, Math.min(10, s.skills[k] | 0 || 1)); return o; })(), ach: cleanAch(s && s.ach), stash: cleanStash(s && s.stash), wp: cleanWp(s && s.wp), wpTo: null, daily: cleanDaily(s && s.daily), login: cleanLogin(s && s.login), bank: s ? Math.max(0, Math.min(1e9, s.bank | 0)) : 0, cls: s ? Math.max(0, Math.min(4, s.cls | 0)) : 0, fateFree: s ? Math.max(0, Math.min(3, s.ff | 0)) : 0, dgb: [0, 1, 2, 3].map((i) => (s && Array.isArray(s.dgb) ? Math.max(0, Math.min(99999, s.dgb[i] | 0)) : 0)), dw: s ? Math.max(0, Math.min(999999, s.dw | 0)) : 0, mail: cleanMail(s && s.ml), ql: cleanQl(s && s.ql), qd: cleanQd(s && s.qd), dgd: s && s.dgd && typeof s.dgd === 'object' ? { d: Math.max(0, s.dgd.d | 0), m: (s.dgd.m | 0) & 15 } : { d: 0, m: 0 }, stashX: s ? Math.max(0, Math.min(5, s.stashX | 0)) : 0, herbs: s && s.herbs > 0 ? Math.min(9999, s.herbs | 0) : 0, title: s && typeof s.title === 'string' ? s.title.slice(0, 12) : '', diff: s && s.diff === 1 ? 1 : 0, tal: (s && Array.isArray(s.tal) ? s.tal : []).slice(0, 3).map((v) => (v === 1 || v === 2 ? v : 0)).concat([0, 0, 0]).slice(0, 3), pet: s && s.pet ? 1 : 0, petOn: false, pe: null, petCd: 0, guild: s && typeof s.guild === 'string' ? s.guild.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 8) : '', rested: s && s.rested > 0 ? Math.min(1e7, +s.rested) : 0, rep: s && s.rep > 0 ? Math.min(1e7, s.rep | 0) : 0, mount: s && s.mount ? (s.mount === 2 ? 2 : 1) : 0, mounted: false, quest: s && s.quest ? { i: s.quest.i | 0, prog: s.quest.prog | 0 } : { i: 0, prog: 0 }, hp: 1, mp: 1, path: null, order: null, atkCd: 0, atk: 0, skillCd: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, dead: 0, face: 1, moving: false, repath: 0, regen: 0, dirty: true, msgCount: 0, hue: ri(0, 359) };
  recalc(p); p.hp = p.maxhp; p.mp = p.maxmp; return p;
}
function send(p, msg) { if (p.ws.readyState === 1) { const str = JSON.stringify(msg); stats.bytes += str.length; p.ws.send(str); } }
function log(p, text, color) { send(p, { t: 'log', text, color }); }
const MOUNT_COST = 500;
function cleanWp(w) { const o = {}; if (w && typeof w === 'object') for (const z of [2, 3, 4, 5]) { const q = w[z]; if (q && Number.isFinite(q.x) && Number.isFinite(q.y) && q.x > 1 && q.y > 1 && q.x < W - 1 && q.y < H - 1) o[z] = { x: +q.x, y: +q.y }; } return o; }
function sendInv(p) { recalc(p); send(p, { t: 'inv', pet: p.pet, mount: p.mount, wp: Object.keys(p.wp).map(Number), sets: p.sets || [], stash: p.stash, sx: p.stashX | 0, cls: p.cls | 0, ach: p.ach, inv: p.inv, equip: p.equip, gold: p.gold, dmg: p.dmg, def: p.def, crit: p.crit, mf: p.mf | 0, ls: p.ls, stats: p.stats, pts: statPoints(p), skills: p.skills, spts: skillPoints(p) }); }
function gainXp(p, amt) {
  if (p.rested > 0) { const b = Math.floor(Math.min(amt, p.rested)); p.rested -= b; amt += b; }
  if (p.buff && p.buff.k === 'wisdom') amt = Math.round(amt * 1.5);
  { const f = fateOf(p); if (f && f.xm) amt = Math.round(amt * f.xm); }
  if (p.guild) { for (const q of players.values()) if (q !== p && q.guild === p.guild && !q.dead && dist(q, p) < 24) { amt = Math.round(amt * 1.1); break; } } // guild perk: +10% xp while a guildmate is nearby
  p.xp += amt;
  while (p.xp >= xpNext(p.level)) {
    p.xp -= xpNext(p.level); p.level++; recalc(p); p.hp = p.maxhp; p.mp = p.maxmp;
    events.push({ t: 'lvl', x: p.x, y: p.y, id: p.id }); log(p, `레벨 업! Lv.${p.level} 달성`, '#ffd24a'); checkAch(p); broadcastChat(null, `${p.name} 님이 Lv.${p.level}에 도달했습니다!`); if (p.level % 10 === 0) { const g = p.level * 100; p.gold += g; for (let q = 0; q < 2 && p.inv.length < INV_MAX; q++) p.inv.push(genRejuv(p.level)); log(p, `🎁 Lv.${p.level} 기념 보상: ${g}G와 회복의 물약!`, '#ffd24a'); } if (TALENTS.some((t, k) => t.lvl === p.level && !p.tal[k])) log(p, '🌟 새 특성을 고를 수 있습니다! 채팅에 /특성 을 입력하세요.', '#ffe08a');
    p.dirty = true;
  }
}
const SLOT_KO = { 무기: 'weapon', 투구: 'helm', 갑옷: 'armor', 신발: 'boots', 반지: 'ring' };
function craftCmd(p, rest) {
  const slot = SLOT_KO[rest.trim()];
  if (!slot) return log(p, '사용법: /합성 무기|투구|갑옷|신발|반지 — 같은 부위의 같은 등급 장비 3개를 합쳐 한 단계 높은 장비 1개를 만듭니다(일반→마법, 마법→희귀).', '#aaddff');
  if (!inTown(p)) return log(p, '합성은 마을 안에서만 할 수 있습니다.', '#ff8855');
  for (const [from, to] of [['normal', 'magic'], ['magic', 'rare']]) {
    const idx = []; p.inv.forEach((it, i) => { if (it && it.type === 'gear' && it.slot === slot && it.rarity === from && !it.set) idx.push(i); });
    if (idx.length < 3) continue;
    const use = idx.slice(0, 3), ilvl = Math.max(...use.map((i) => p.inv[i].ilvl | 0), 1);
    for (const i of use.sort((a, b) => b - a)) p.inv.splice(i, 1);
    let it; for (let k = 0; k < 200; k++) { it = to === 'rare' ? genItem(ilvl, 'rare', true, p.mf | 0) : genItem(ilvl, false, true, 0); if (it.slot === slot && it.rarity !== 'normal') break; }
    p.inv.push(it); log(p, `⚗ 합성 성공! ${it.name} (${it.rarity === 'rare' ? '희귀' : it.rarity === 'magic' ? '마법' : it.rarity}) 획득`, rarityColor(it.rarity)); p.dirty = true; savePlayer(p); sendInv(p); return;
  }
  log(p, '합성할 장비가 부족합니다. (같은 부위·같은 등급의 일반 또는 마법 장비 3개 필요, 세트 장비 제외)', '#ff8855');
}
const EMOTES = { 춤: ['💃', '춤을 춥니다'], 인사: ['👋', '인사합니다'], 웃음: ['😄', '크게 웃습니다'], 박수: ['👏', '박수를 칩니다'], 울음: ['😭', '웁니다'], 도발: ['😈', '도발합니다'], 절: ['🙇', '정중히 절합니다'] };
function emoteCmd(p, c0) {
  const e = Object.prototype.hasOwnProperty.call(EMOTES, c0) ? EMOTES[c0] : null; if (!e) return false; const now = Date.now(); if (p.lastEmote && now - p.lastEmote < 2000) return true; p.lastEmote = now;
  for (const q of players.values()) if (dist(q, p) < 24) send(q, { t: 'chat', from: null, text: `${e[0]} ${p.name} 님이 ${e[1]}.`, id: undefined, bub: { id: p.id, text: e[0] } });
  return true;
}
function diffCmd(p, rest) {
  const r = rest.trim();
  if (!r) return log(p, `현재 난이도: ${p.diff ? '🔥 악몽' : '보통'} · 악몽: 받는 피해 +50%, 몬스터 체력 +60%, 경험치 +50%, 드롭 +40%. ${p.ach.bosses >= 1 ? '/난이도 악몽 · /난이도 보통 (마을에서)' : '(보스를 한 번 처치하면 열립니다)'}`, '#ffd24a');
  if (!inTown(p)) return log(p, '난이도는 마을 안에서만 바꿀 수 있습니다.', '#ff8855');
  if (r === '악몽') { if (p.ach.bosses < 1) return log(p, '보스를 한 번 처치해야 악몽 난이도가 열립니다.', '#ff8855'); p.diff = 1; } else if (r === '보통') p.diff = 0; else return log(p, '/난이도 악몽 또는 /난이도 보통', '#ff8855');
  log(p, p.diff ? '🔥 악몽 난이도로 변경했습니다. 더 위험하지만 보상이 큽니다.' : '보통 난이도로 변경했습니다.', '#ffd24a'); p.dirty = true; savePlayer(p);
}
function titleCmd(p, rest) {
  const earned = ACH.filter((a) => p.ach.ids.includes(a.id)); const r = rest.trim();
  if (!r) { log(p, `🏷 현재 칭호: ${p.title || '없음'}`, '#ffe08a'); if (!earned.length) log(p, '아직 얻은 업적이 없습니다. 업적을 달성하면 칭호로 쓸 수 있습니다.', '#aaddff'); else earned.forEach((a, i) => log(p, `  ${i + 1}. ${a.n}`, '#aaddff')); log(p, '/칭호 번호 로 선택, /칭호 해제', '#aaddff'); return; }
  if (r === '해제') { p.title = ''; p.dirty = true; savePlayer(p); return log(p, '칭호를 해제했습니다.', '#aaddff'); }
  const a = earned[(parseInt(r, 10) | 0) - 1]; if (!a) return log(p, '해당 번호의 칭호가 없습니다. /칭호 로 목록을 확인하세요.', '#ff8855');
  p.title = a.n.slice(0, 12); p.dirty = true; savePlayer(p); log(p, `🏷 칭호 '${p.title}' 장착!`, '#ffd24a');
}
const bets = new Map(); // targetId -> {from, amt, t}
function rollCmd(p, c0, rest) {
  const now = Date.now();
  if (c0 === '주사위') { if (p.lastRoll && now - p.lastRoll < 2000) return; p.lastRoll = now; const n = 1 + Math.floor(Math.random() * 100); for (const q of players.values()) if (dist(q, p) < 24) send(q, { t: 'chat', from: null, text: `🎲 ${p.name} 님이 주사위를 굴려 ${n}이(가) 나왔습니다. (1-100)`, id: undefined, bub: { id: p.id, text: '🎲' + n } }); return; }
  if (c0 === '내기수락') {
    const b = bets.get(p.id); if (!b || now - b.t > 30000) return log(p, '받은 내기 신청이 없습니다.', '#ff8855'); bets.delete(p.id);
    const o = players.get(b.from); if (!o || dist(o, p) > 12) return log(p, '상대가 접속 중이 아니거나 너무 멉니다.', '#ff8855');
    if (p.gold < b.amt || o.gold < b.amt) return log(p, '둘 중 한 명의 골드가 부족합니다.', '#ff8855');
    let a = 1 + Math.floor(Math.random() * 100), c = 1 + Math.floor(Math.random() * 100); while (a === c) c = 1 + Math.floor(Math.random() * 100);
    const w = a > c ? o : p, l = a > c ? p : o; w.gold += b.amt; l.gold -= b.amt; p.dirty = o.dirty = true; savePlayer(p); savePlayer(o);
    for (const q of [p, o]) log(q, `🎲 내기: ${o.name} ${a} vs ${p.name} ${c} → ${w.name} 승리! (${b.amt}G)`, '#ffd24a'); return;
  }
  const m = rest.trim().match(/^(\S+)\s+(\d+)$/); if (!m) return log(p, '사용법: /내기 이름 금액 (최대 5000G)', '#aaddff');
  const amt = parseInt(m[2], 10), t = [...players.values()].find((q) => q.name === m[1]);
  if (!t || t === p) return log(p, '접속 중인 다른 플레이어를 지정하세요.', '#ff8855'); if (dist(t, p) > 12) return log(p, '상대가 너무 멉니다.', '#ff8855');
  if (amt < 1 || amt > 5000 || p.gold < amt) return log(p, '금액은 1~5000G, 보유 골드 이내여야 합니다.', '#ff8855');
  bets.set(t.id, { from: p.id, amt, t: now }); log(p, `🎲 ${t.name} 님에게 ${amt}G 내기를 신청했습니다.`, '#aaddff'); log(t, `🎲 ${p.name} 님이 ${amt}G 주사위 내기를 신청했습니다. /내기수락 (30초)`, '#ffd24a');
}
function rankCmd(p, rest) {
  const byKills = rest.trim() === '처치'; const all = new Map();
  for (const [n, v] of Object.entries(saves)) all.set(n, { n, lv: v.level | 0, xp: v.xp | 0, k: (v.ach && v.ach.kills) | 0 });
  for (const q of players.values()) all.set(q.name, { n: q.name, lv: q.level, xp: q.xp | 0, k: q.ach.kills | 0 });
  const arr = [...all.values()].sort(byKills ? (a, b) => b.k - a.k || b.lv - a.lv : (a, b) => b.lv - a.lv || b.xp - a.xp).slice(0, 8);
  log(p, byKills ? '🏆 처치 수 랭킹' : '🏆 레벨 랭킹 (/랭킹 처치 로 처치 수 순위)', '#ffd24a');
  arr.forEach((r, i) => log(p, `${i + 1}. ${r.n} · Lv${r.lv} · 처치 ${r.k}${r.n === p.name ? ' ◀ 나' : ''}`, r.n === p.name ? '#ffe08a' : '#aaddff'));
  const rk = [...all.values()].sort((a, b) => b.lv - a.lv || b.xp - a.xp).findIndex((r) => r.n === p.name) + 1; if (rk > 8) log(p, `내 순위: ${rk}위 / ${all.size}명`, '#ffe08a');
}
function respecCmd(p, rest) {
  const cost = 150 * p.level, spent = p.stats.str + p.stats.dex + p.stats.vit + p.stats.ene;
  if (rest.trim() !== '확인') return log(p, `♻ 능력치 초기화: ${cost}G (투자한 ${spent}포인트 반환). 마을에서 /초기화 확인`, '#ffd24a');
  if (!inTown(p)) return log(p, '능력치 초기화는 마을 안에서만 가능합니다.', '#ff8855');
  if (!spent) return log(p, '투자한 능력치 포인트가 없습니다.', '#ff8855');
  if (p.gold < cost) return log(p, `골드가 부족합니다. (${cost}G 필요)`, '#ff8855');
  p.gold -= cost; p.stats = { str: 0, dex: 0, vit: 0, ene: 0 }; recalc(p); p.hp = Math.min(p.hp, p.maxhp); p.dirty = true; savePlayer(p); sendInv(p);
  log(p, `♻ 능력치를 초기화했습니다. 포인트 ${spent}개를 다시 분배하세요.`, '#ffd24a');
}
function whisperCmd(p, rest) {
  const m = rest.trim().match(/^(\S+)\s+([\s\S]+)$/); if (!m) return log(p, '사용법: /귓 이름 메시지', '#aaddff');
  const now = Date.now(); if (p.lastChat && now - p.lastChat < 1000) return; p.lastChat = now;
  const t = [...players.values()].find((q) => q.name === m[1]); if (!t) return log(p, '접속 중인 그 이름의 플레이어가 없습니다.', '#ff8855');
  const text = m[2].replace(/[\u0000-\u001f]/g, '').slice(0, 100); if (!text) return;
  send(t, { t: 'chat', from: null, text: `💌 ${p.name} → 나: ${text}`, id: undefined }); if (t !== p) send(p, { t: 'chat', from: null, text: `💌 나 → ${t.name}: ${text}`, id: undefined });
  t.lastWhisper = p.name;
}
function bulkSellCmd(p, rest) {
  const r = rest.trim(), lim = r === '마법' ? 2 : r === '일반' ? 1 : 0;
  if (!lim) return log(p, '사용법: /정리 일반 (일반 등급 장비 전부 판매) · /정리 마법 (일반+마법). 희귀·고유·포션·부적은 유지됩니다.', '#aaddff');
  if (!inTown(p)) return log(p, '마을 안에서만 판매할 수 있습니다.', '#ff8855');
  const rk = { normal: 1, magic: 2 }; let n = 0, g = 0;
  p.inv = p.inv.filter((it) => { if (it.type !== 'gear' || !(rk[it.rarity] <= lim)) return true; n++; g += Math.max(1, Math.round(it.ilvl * 4 * (it.rarity === 'magic' ? 2 : 1))); return false; });
  if (!n) return log(p, '판매할 장비가 없습니다.', '#ff8855');
  p.gold += g; p.dirty = true; savePlayer(p); sendInv(p); log(p, `🧹 장비 ${n}개 판매 (+${g}G)`, '#ffd24a');
}
function autoPotCmd(p) { p.autoPot = !p.autoPot; log(p, p.autoPot ? '🧪 자동 물약 켜짐: 체력 35% 미만이면 체력 물약을 자동 사용(4초 간격). 접속마다 다시 켜야 합니다.' : '🧪 자동 물약 꺼짐.', '#7fe08a'); }
function whereCmd(p) {
  { const sl = dgSlotOf(p); if (sl >= 0 && dgInst[sl]) { const i = dgInst[sl]; return log(p, `📍 ${DGS[i.ti].n}${i.hard ? ' (악몽)' : ''} · 남은 몬스터 ${i.left}마리 · 보스 ${i.cleared ? '처치 완료' : '생존'} · 남은 시간 ${Math.max(0, Math.round((i.ends - Date.now()) / 1000))}초`, '#aaddff'); } }
  const d = dist(p, TOWN), z = d < 20 ? '초원' : d < 30 ? '메마른 땅' : d < 38 ? '잿빛 황무지' : d < 43 ? '얼음 지대' : '지옥';
  const dir = ['동', '남동', '남', '남서', '서', '북서', '북', '북동'][Math.round(((Math.atan2(p.y - TOWN.y, p.x - TOWN.x) * 180 / Math.PI + 360) % 360) / 45) % 8];
  log(p, inTown(p) ? '📍 마을 안' : `📍 ${z} · 마을에서 ${dir}쪽 ${Math.round(d)}칸 · 좌표 (${Math.round(p.x)}, ${Math.round(p.y)})`, '#aaddff');
}
function elixirCmd(p) {
  const cost = 200 * p.level; if (!inTown(p)) return log(p, '영약은 마을 안에서만 마실 수 있습니다.', '#ff8855');
  if (p.buff) return log(p, '이미 제단/영약 효과가 적용 중입니다.', '#ff8855');
  if (p.gold < cost) return log(p, `골드가 부족합니다. (${cost}G 필요)`, '#ff8855');
  p.gold -= cost; p.buff = { k: 'wisdom', t: 600 }; recalc(p); p.dirty = true; savePlayer(p); sendInv(p); log(p, `🍷 지혜의 영약! 10분간 경험치 +50% (-${cost}G)`, '#ffd24a');
}
function eventCmd(p) {
  const fmt = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}분 ${s % 60}초`; };
  log(p, bloodMoon ? `🌑 블러드 문 진행 중! 남은 시간 ${fmt(bloodMoon - Date.now())}` : `🌑 다음 블러드 문까지 약 ${fmt(bmNextAt - Date.now())}`, '#ff9a9a');
  log(p, `👥 접속 중 ${players.size}명 · 몬스터 ${monsters.size}마리`, '#aaddff');
}
function fishCmd(p) {
  if (!inTown(p)) return log(p, '🎣 낚시는 마을 안에서만 할 수 있습니다.', '#ff8855');
  const now = Date.now(); if (p.lastFish && now - p.lastFish < 8000) return log(p, `🎣 찌를 다시 던지려면 ${Math.ceil((8000 - (now - p.lastFish)) / 1000)}초 기다리세요.`, '#aaddff'); p.lastFish = now;
  const r = rnd();
  if (r < 0.35) log(p, '🎣 아무것도 낚지 못했습니다...', '#aaddff');
  else if (r < 0.75) { const g = ri(10, 40) + p.level * 3; p.gold += g; log(p, `🎣 낡은 주머니를 낚았습니다! 골드 +${g}`, '#ffd24a'); }
  else if (r < 0.97) { if (p.inv.length >= INV_MAX) log(p, '🎣 물약을 낚았지만 가방이 가득 찼습니다.', '#ff8855'); else { const it = genPotion(Math.max(1, p.level)); p.inv.push(it); log(p, `🎣 ${it.name}을(를) 낚았습니다!`, '#7fe08a'); } }
  else { const g = 300 + p.level * 30; p.gold += g; log(p, `🎣 황금 물고기! 골드 +${g}`, '#ffd24a'); }
  p.dirty = true; savePlayer(p); sendInv(p);
}
function sortInvCmd(p) {
  const rk = { unique: 0, rare: 1, magic: 2, normal: 3 }, ty = { charm: 0, gear: 1, potion: 2 };
  p.inv.sort((a, b) => (ty[a.type] ?? 3) - (ty[b.type] ?? 3) || (rk[a.rarity] ?? 4) - (rk[b.rarity] ?? 4) || (b.ilvl | 0) - (a.ilvl | 0) || String(a.slot || a.kind || '').localeCompare(String(b.slot || b.kind || '')));
  p.dirty = true; savePlayer(p); sendInv(p); log(p, '🎒 가방을 정리했습니다. (부적 → 장비 → 물약, 장비는 고유·희귀·마법·일반 순)', '#aaddff');
}
function bankCmd(p, c0, rest) {
  if (c0 === '잔액') return log(p, `🏦 은행 잔액 ${p.bank}G (사망 시 골드 손실 없음)`, '#ffd24a');
  if (!inTown(p)) return log(p, '은행은 마을 안에서만 이용할 수 있습니다.', '#ff8855');
  const r = rest.trim(), n = r === '전부' ? (c0 === '저금' ? p.gold : p.bank) : parseInt(r, 10);
  if (!(n > 0)) return log(p, `사용법: /${c0} 금액 (또는 /${c0} 전부) · /잔액`, '#aaddff');
  if (c0 === '저금') { if (p.gold < n) return log(p, '골드가 부족합니다.', '#ff8855'); p.gold -= n; p.bank += n; } else { if (p.bank < n) return log(p, '은행 잔액이 부족합니다.', '#ff8855'); p.bank -= n; p.gold += n; }
  p.dirty = true; savePlayer(p); sendInv(p); log(p, `🏦 ${c0} ${n}G 완료 · 소지 ${p.gold}G · 잔액 ${p.bank}G`, '#ffd24a');
}
function statsCmd(p) {
  const a = p.ach; log(p, `📊 ${p.name} Lv${p.level} 통계`, '#ffd24a');
  log(p, `처치 ${a.kills} · 정예 ${a.elites} · 보스 ${a.bosses} (여왕 ${a.queens}, 리치 ${a.liches})`, '#aaddff');
  log(p, `균열 ${a.rifts} · 상자 ${a.chests} · 제단 ${a.shrines} · 약초 ${a.herbsAll} · 희귀 획득 ${a.rares}`, '#aaddff');
  log(p, `업적 ${a.ids.length}/${ACH.length} · 골드 ${p.gold} · 은행 ${p.bank}`, '#aaddff');
  log(p, '던전 최단 기록 ' + DGS.map((d, i) => d.n.split(' ')[1] + ' ' + (p.dgb[i] ? Math.floor(p.dgb[i] / 60) + ':' + String(p.dgb[i] % 60).padStart(2, '0') : '-')).join(' · '), '#aaddff');
  log(p, `직업 ${(CLASSES[p.cls | 0] || CLASSES[0]).n} · 던전 클리어 ${a.dungeons | 0}회${p.fate ? ' · 카드 ' + (fateOf(p) || {}).n : ''}`, '#aaddff');
}
function newsCmd(p) {
  for (const l of ['📰 최근 새 소식', '• 🏰던전: 클리어 기록/업적(던전 마스터·악몽 정복자)/파티 모집 📢 버튼 추가', '• 🎓직업(전사/마법사/궁수/성직자)과 직업 패시브, 🏰던전 4종(악몽 난이도, 파티 입장), 🃏운명 카드 16종 추가', '• 🎒창의 탭 메뉴로 모든 명령을 버튼으로 사용 (정보/마을/전투/합성/금융/소셜)', '• 새 몬스터 임프, 4번째 보스 오우거 왕(지옥 지대), 지옥 지대(43칸 이상)', '• 챔피언 무리와 속성(마나흡수·가시·빙결), 세트 장비 5종, 💖 회복의 물약', '• 월드 이벤트: 블러드 문, 유성우(미니맵 노란 점), 낮밤·비 날씨', '• 은행·낚시·영약·주사위 내기·귓속말·랭킹·통계 (모두 🎒창 버튼에 있음)', '• 미니맵에 보스 위치가 항상 표시됩니다']) log(p, l, '#ffe08a');
}
function skillResetCmd(p, rest) {
  const cost = 120 * p.level, spent = [1, 2, 3, 4, 5].reduce((a, k) => a + p.skills[k] - 1, 0);
  if (rest.trim() !== '확인') return log(p, `♻ 스킬 초기화: ${cost}G (투자한 ${spent}포인트 반환). 마을에서 /스킬초기화 확인`, '#ffd24a');
  if (!inTown(p)) return log(p, '스킬 초기화는 마을 안에서만 가능합니다.', '#ff8855');
  if (!spent) return log(p, '투자한 스킬 포인트가 없습니다.', '#ff8855');
  if (p.gold < cost) return log(p, `골드가 부족합니다. (${cost}G 필요)`, '#ff8855');
  p.gold -= cost; p.skills = { 1: 1, 2: 1, 3: 1, 4: 1, 5: 1 }; p.dirty = true; savePlayer(p); sendInv(p);
  log(p, `♻ 스킬을 초기화했습니다. 포인트 ${spent}개를 다시 분배하세요.`, '#ffd24a');
}
const stashCap = (p) => STASH_MAX + 6 * (p.stashX | 0);
function stashExpandCmd(p, rest) {
  const x = p.stashX | 0, cost = 2000 * (x + 1);
  if (x >= 5) return log(p, '창고가 이미 최대 크기(60칸)입니다.', '#ff8855');
  if (rest.trim() !== '확인') return log(p, `📦 창고 확장 +6칸 (현재 ${stashCap(p)}칸): ${cost}G. 마을에서 /창고확장 확인`, '#ffd24a');
  if (!inTown(p)) return log(p, '창고 확장은 마을 안에서만 가능합니다.', '#ff8855');
  if (p.gold < cost) return log(p, `골드가 부족합니다. (${cost}G 필요)`, '#ff8855');
  p.gold -= cost; p.stashX = x + 1; p.dirty = true; savePlayer(p); sendInv(p); log(p, `📦 창고를 확장했습니다! 이제 ${stashCap(p)}칸 (-${cost}G)`, '#ffd24a');
}
function helpCmd(p) {
  for (const l of ['📖 채팅(💬) 명령어', '/파티 이름 · /수락 · /탈퇴 — 파티', '/거래 이름 · /거래수락 — 플레이어 거래', '/길드 이름 · /길 메시지 · /길드탈퇴 — 길드(근처 길드원이 있으면 경험치 +10%)', '/특성 — Lv10·20·30 특성 선택', '/합성 무기|투구|갑옷|신발|반지 — 장비 3개 합성(마을)', '/난이도 악몽|보통 — 난이도(보스 처치 후)', '/칭호 — 업적 칭호', '/송금 이름 금액 — 골드 보내기', '/랭킹 [처치] — 서버 순위', '/새소식 — 최근 업데이트 목록', '/통계 — 내 활동 통계', '/저금 · /출금 금액 · /잔액 — 은행(마을)', '/정렬 — 가방 자동 정렬', '/낚시 — 마을에서 낚시(8초 간격)', '/이벤트 — 블러드 문 남은 시간', '/영약 — 200G×레벨, 10분간 경험치 +50%(마을)', '/위치 — 현재 지대와 방향', '/자동물약 — 체력 35% 미만 자동 물약 켜기/끄기', '/정리 일반|마법 — 가방 장비 일괄 판매(마을)', '/귓 이름 메시지 · /답 메시지 — 귓속말', '/초기화 — 능력치 재분배(마을, 150G×레벨)', '/스킬초기화 — 스킬 포인트 재분배(마을, 120G×레벨)', '/창고확장 — 창고 +6칸(마을, 최대 60칸)', '/주사위 · /내기 이름 금액 · /내기수락 — 주사위 내기', '/정보 [이름] — 플레이어 정보 보기', '/탈것강화 — 3000G로 금빛 군마(마을)', '/강화 부위 — 착용 장비 +1(최대 +5, 마을)', '/균열 — 마을 근처 균열(10마리 처치 보상)', '/조제 N — 약초로 상급 포션', '/춤 /인사 /웃음 /박수 /울음 /도발 /절 — 이모트', '🐎 탈것 · 🐺 동물 친구 · 🌀 웨이포인트(🎒창)는 버튼으로 사용']) log(p, l, '#ffe08a');
}
function giftCmd(p, rest) {
  const m = rest.trim().match(/^(\S+)\s+(\d+)$/); if (!m) return log(p, '사용법: /송금 이름 금액', '#aaddff');
  const amt = parseInt(m[2], 10), t = [...players.values()].find((q) => q.name === m[1]);
  if (!t) return log(p, '접속 중인 그 이름의 플레이어가 없습니다.', '#ff8855'); if (t === p) return log(p, '자신에게는 보낼 수 없습니다.', '#ff8855');
  if (amt < 1 || amt > p.gold) return log(p, '골드가 부족하거나 금액이 올바르지 않습니다.', '#ff8855');
  if (amt > 1e7) return log(p, '금액이 너무 큽니다.', '#ff8855');
  p.gold -= amt; t.gold += amt; p.dirty = t.dirty = true; savePlayer(p); savePlayer(t);
  log(p, `💰 ${t.name} 님에게 ${amt}G를 보냈습니다.`, '#ffd24a'); log(t, `💰 ${p.name} 님이 ${amt}G를 보내왔습니다!`, '#ffd24a');
}
function inspectCmd(p, rest) {
  const t = rest.trim() ? [...players.values()].find((q) => q.name === rest.trim()) : p; if (!t) return log(p, '접속 중인 그 이름의 플레이어가 없습니다.', '#ff8855');
  const eq = SLOTS.map((sl) => t.equip[sl] ? `${t.equip[sl].name}` : '-').join(' / ');
  log(p, `🔎 ${t.title ? '[' + t.title + '] ' : ''}${t.guild ? '<' + t.guild + '> ' : ''}${t.name} · Lv.${t.level} · 공격 ${t.dmg} 방어 ${t.def} 체력 ${t.maxhp}${t.diff ? ' · 악몽' : ''}`, '#9fd0ff');
  log(p, `   명성 ${REP_RANKS[repRank(t)][1]} · 업적 ${t.ach.ids.length}/${ACH.length} · 처치 ${t.ach.kills}`, '#9fd0ff');
  log(p, `   장비: ${eq}`, '#9fd0ff');
}
const dayKeyOf = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
function cleanLogin(l) { return l && typeof l.d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(l.d) ? { d: l.d, streak: Math.max(0, Math.min(9999, l.streak | 0)) } : { d: '', streak: 0 }; }
function dailyLogin(p) {
  const today = dayKey(); if (p.login.d === today) return;
  const yday = dayKeyOf(Date.now() - 86400e3); p.login.streak = p.login.d === yday ? p.login.streak + 1 : 1; p.login.d = today;
  const k = p.login.streak, gold = 50 * p.level * Math.min(k, 7); p.gold += gold;
  let extra = ''; if (k % 3 === 0 && p.inv.length < INV_MAX) { p.inv.push(genPotion(p.level + 5)); extra += ', 포션 1개'; } if (k % 7 === 0 && p.inv.length < INV_MAX) { p.inv.push(genItem(p.level, 'rare', true, 0)); extra += ', 희귀 장비 1개'; }
  log(p, `🎁 출석 ${k}일차! 골드 +${gold}${extra}${k % 7 === 6 ? ' (내일은 희귀 장비!)' : ''}`, '#ffd24a');
}
const SLOT_KO2 = SLOT_KO;
function enhanceCmd(p, rest) {
  if (!inTown(p)) return log(p, '강화는 마을 안에서만 할 수 있습니다.', '#ff8855');
  const slot = SLOT_KO2[rest.trim()]; if (!slot) return log(p, '사용법: /강화 무기|투구|갑옷|신발|반지 — 착용 중인 장비를 +1 강화(최대 +5, 단계당 능력치 +10%).', '#aaddff');
  const it = p.equip[slot]; if (!it) return log(p, '그 부위에 착용 중인 장비가 없습니다.', '#ff8855');
  const up = it.up | 0; if (up >= 5) return log(p, '이미 최대(+5)까지 강화했습니다.', '#aaddff');
  const cost = 100 * Math.max(1, it.ilvl | 0) * (up + 1); if (p.gold < cost) return log(p, `골드가 부족합니다. (${cost}G 필요)`, '#ff8855');
  p.gold -= cost; it.up = up + 1; it.name = it.name.replace(/ \+\d$/, '') + ' +' + it.up; recalc(p); p.dirty = true; savePlayer(p);
  log(p, `🔨 ${it.name} 강화 성공! (-${cost}G)`, '#ffd24a');
}
const MOUNT2_COST = 3000;
function mountUpCmd(p) {
  if (!inTown(p)) return log(p, '탈것 강화는 마을 안에서만 할 수 있습니다.', '#ff8855');
  if (!p.mount) return log(p, '먼저 탈것을 구매하세요. (🐎 버튼, 500G)', '#ff8855'); if (p.mount === 2) return log(p, '이미 최고 등급 탈것입니다.', '#aaddff');
  if (p.gold < MOUNT2_COST) return log(p, `골드가 부족합니다. (${MOUNT2_COST}G)`, '#ff8855');
  p.gold -= MOUNT2_COST; p.mount = 2; log(p, '🐎✨ 탈것을 강화했습니다! 이동 속도가 더 빨라졌습니다(+27%). 금빛 군마입니다.', '#ffd24a'); p.dirty = true; savePlayer(p); sendInv(p);
}
function guildCmd(p, c0, rest) {
  if (c0 === '길') { // guild chat
    const t = rest.replace(/[\u0000-\u001f]/g, '').slice(0, 100).trim(); if (!p.guild) return log(p, '길드가 없습니다. /길드 이름 으로 가입하세요.', '#ff8855');
    if (!t) return; for (const q of players.values()) if (q.guild === p.guild) send(q, { t: 'chat', from: `[길드] ${p.name}`, text: t }); return;
  }
  const name = rest.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 8);
  if (c0 === '길드탈퇴') { if (!p.guild) return log(p, '길드가 없습니다.', '#ff8855'); log(p, `길드 <${p.guild}>에서 탈퇴했습니다.`, '#aaddff'); p.guild = ''; p.dirty = true; savePlayer(p); return; }
  if (!name) return log(p, p.guild ? `현재 길드: <${p.guild}> (/길 메시지 = 길드 채팅, /길드탈퇴)` : '사용법: /길드 이름 (이름이 같은 사람끼리 같은 길드, 최대 8자)', '#aaddff');
  p.guild = name; p.dirty = true; savePlayer(p); log(p, `길드 <${name}>에 가입했습니다. /길 메시지 로 길드 채팅을 할 수 있습니다.`, '#ffd24a');
}
function broadcastChat(from, text, id) { const msg = { t: 'chat', from, text, id }; for (const p of players.values()) send(p, msg); }

function hurtPlayer(p, raw, m) {
  if (p.dead || inTown(p)) return;
  if (p.diff) raw *= 1.5;
  if (bloodMoon) raw *= 1.3;
  { const f = fateOf(p); if (f && f.tk) raw *= f.tk; }
  const dmg = Math.max(1, Math.round(raw * (1 - p.def / (p.def + 30 + m.lvl * 8)) * (0.85 + rnd() * 0.3)));
  let dmg2 = dmg; if (p.shield > 0) { const ab = Math.min(p.shield, dmg2); p.shield -= ab; dmg2 -= ab; }
  p.hp -= dmg2; events.push({ t: 'dmg', x: p.x, y: p.y, v: dmg, k: 'p' });
  if (p.autoPot && p.hp > 0 && p.hp < p.maxhp * 0.35 && Date.now() - (p.lastAutoPot || 0) > 4000) { const pi = p.inv.findIndex((x) => x.type === 'potion' && x.kind === 'hp'); if (pi >= 0) { const pt = p.inv.splice(pi, 1)[0]; p.hp = Math.min(p.maxhp, p.hp + pt.amt); p.lastAutoPot = Date.now(); events.push({ t: 'heal', x: p.x, y: p.y, k: 'hp' }); log(p, '🧪 자동 물약 사용!', '#7fe08a'); p.dirty = true; } }
  if (m.affix === 'vamp') { m.hp = Math.min(m.maxhp, m.hp + dmg * 0.4); events.push({ t: 'heal', x: m.x, y: m.y, k: 'hp' }); }
  if (m.type === 'spider' && !p.dead) { if (!(p.poison > 0)) log(p, '☠ 독에 중독되었습니다!', '#9be36b'); p.poison = 5; p.poisonDps = Math.max(1, Math.round(m.dmg * 0.35)); }
  if (m.affix === 'frost') { if (!(p.chill > 0)) log(p, '❄ 빙결! 이동 속도가 느려집니다.', '#8fd0ff'); p.chill = 3; }
  if (m.affix === 'drain' && p.mp > 0) { const lost = Math.min(p.mp, Math.round(dmg * 0.8) + 3); p.mp -= lost; events.push({ t: 'dmg', x: p.x, y: p.y - 0.4, v: lost, k: 'p' }); }
  if (p.mounted) { p.mounted = false; log(p, '피격으로 탈것에서 떨어졌습니다!', '#ff8855'); }
  if (p.recall > 0) { p.recall = 0; p.wpTo = null; log(p, '피격으로 귀환이 취소되었습니다.', '#ff8855'); }
  if (p.hp <= 0) {
    p.hp = 0; p.dead = 3; p.order = null; p.path = null; if (p.fate) { p.fate = null; recalc(p); log(p, '🃏 쓰러져서 운명 카드의 효과가 사라졌습니다.', '#ff8855'); }
    const lost = Math.floor(p.gold * 0.1); p.gold -= lost; p.dirty = true;
    log(p, `${m.name}에게 쓰러졌습니다. (골드 -${lost})`, '#ff5555'); broadcastChat(null, `${p.name} 님이 ${m.name}에게 쓰러졌습니다.`);
  }
}
// ---------- auction house + mailbox (🏪 tab) ----------
const AH_FILE = path.join(__dirname, '..', 'data', 'auction.json'), AH_MAX = 60, AH_PER = 5, AH_HOURS = 24, MAIL_MAX = 40;
let ah = [], ahTimer = null;
try { ah = (JSON.parse(fs.readFileSync(AH_FILE, 'utf8')) || []).map((e) => ({ id: uid(), seller: String(e.seller || '?').slice(0, 14), item: sanitizeItem(e.item), price: Math.max(1, Math.min(1e7, e.price | 0)), exp: +e.exp || 0 })).filter((e) => e.item).slice(0, AH_MAX); } catch (e) { ah = []; }
function writeAh() { if (ahTimer) return; ahTimer = setTimeout(() => { ahTimer = null; try { fs.mkdirSync(path.dirname(AH_FILE), { recursive: true }); fs.writeFileSync(AH_FILE + '.tmp', JSON.stringify(ah.map((e) => ({ seller: e.seller, item: e.item, price: e.price, exp: e.exp })))); fs.renameSync(AH_FILE + '.tmp', AH_FILE); } catch (e) { console.error('ah save failed', e.message); } }, 1000); }
function cleanMail(a) { return (Array.isArray(a) ? a : []).slice(0, MAIL_MAX).map((m) => m && typeof m === 'object' ? { f: String(m.f || '?').slice(0, 20), g: Math.max(0, Math.min(1e9, m.g | 0)), it: m.it ? sanitizeItem(m.it) : null } : null).filter((m) => m && (m.g > 0 || m.it)); }
function addMail(name, m) {
  const q = [...players.values()].find((x) => x.name === name);
  if (q) { if (q.mail.length < MAIL_MAX) q.mail.push(m); q.dirty = true; savePlayer(q); log(q, `📬 새 우편이 도착했습니다. (${m.f})`, '#ffd24a'); return; }
  const sv = saves[name]; if (!sv) return;
  sv.ml = cleanMail(sv.ml); if (sv.ml.length < MAIL_MAX) sv.ml.push(m); if (!saveTimer) saveTimer = setTimeout(writeSaves, 1000);
}
function ahView(p) {
  const now = Date.now();
  send(p, { t: 'ah', gold: p.gold, list: ah.map((e) => ({ id: e.id, s: e.seller, it: e.item, pr: e.price, h: Math.max(0, Math.ceil((e.exp - now) / 3600000)) })), mail: p.mail.map((m, i) => ({ i, f: m.f, g: m.g, it: m.it })), inv: p.inv.map((it, i) => ({ i, it })) });
}
function ahCmd(p, msg) {
  if (!inTown(p) || p.dead) return log(p, '경매장과 우편함은 마을 안에서만 쓸 수 있습니다.', '#ff8855');
  const k = msg.k;
  if (k === 'open') return ahView(p);
  if (k === 'list') {
    const it = p.inv[msg.i | 0], price = Math.floor(+msg.price);
    if (!it) return; if (!Number.isFinite(price) || price < 1 || price > 1e7) return log(p, '가격은 1~10,000,000 골드입니다.', '#ff8855');
    if (ah.length >= AH_MAX) return log(p, '경매장이 가득 찼습니다.', '#ff8855');
    if (ah.filter((e) => e.seller === p.name).length >= AH_PER) return log(p, `한 번에 ${AH_PER}개까지만 등록할 수 있습니다.`, '#ff8855');
    p.inv.splice(msg.i | 0, 1); ah.push({ id: uid(), seller: p.name, item: it, price, exp: Date.now() + AH_HOURS * 3600000 }); writeAh();
    log(p, `🏪 ${it.name} 을(를) ${price}G에 등록했습니다. (${AH_HOURS}시간, 판매 수수료 5%)`, '#ffd24a'); sendInv(p); savePlayer(p); return ahView(p);
  }
  if (k === 'buy') {
    const e = ah.find((x) => x.id === (msg.id | 0)); if (!e) { log(p, '이미 팔렸거나 사라진 물건입니다.', '#ff8855'); return ahView(p); }
    if (e.seller === p.name) return log(p, '내 물건은 살 수 없습니다. (취소는 [회수] 버튼)', '#ff8855');
    if (p.gold < e.price) return log(p, '골드가 부족합니다.', '#ff8855');
    if (p.inv.length >= INV_MAX) return log(p, '가방이 가득 찼습니다.', '#ff8855');
    ah.splice(ah.indexOf(e), 1); writeAh(); p.gold -= e.price; p.inv.push(e.item); p.dirty = true;
    addMail(e.seller, { f: '경매장 판매', g: Math.floor(e.price * 0.95), it: null });
    log(p, `🏪 ${e.item.name} 구매 완료 (-${e.price}G)`, rarityColor(e.item.rarity)); sendInv(p); savePlayer(p); return ahView(p);
  }
  if (k === 'cancel') {
    const e = ah.find((x) => x.id === (msg.id | 0) && x.seller === p.name); if (!e) return ahView(p);
    ah.splice(ah.indexOf(e), 1); writeAh(); addMail(p.name, { f: '경매장 회수', g: 0, it: e.item }); return ahView(p);
  }
  if (k === 'mail') {
    const idxs = msg.i === -1 ? p.mail.map((_, i) => i) : [msg.i | 0]; let got = 0;
    for (const i of idxs.sort((a, b) => b - a)) { const m = p.mail[i]; if (!m) continue; if (m.it && p.inv.length >= INV_MAX) { log(p, '가방이 가득 차서 아이템 우편은 받을 수 없습니다.', '#ff8855'); continue; } if (m.g) { p.gold = Math.min(1e9, p.gold + m.g); log(p, `📬 ${m.f}: ${m.g} 골드를 받았습니다.`, '#ffd24a'); } if (m.it) { p.inv.push(m.it); log(p, `📬 ${m.f}: ${m.it.name} 획득`, rarityColor(m.it.rarity)); } p.mail.splice(i, 1); got++; }
    if (got) { p.dirty = true; sendInv(p); savePlayer(p); } return ahView(p);
  }
}
// ---------- PvP duel (button: 결투 신청/수락, 포기) ----------
const DUEL_RANGE = 8, DUEL_MAX_SEC = 180;
const duelOf = (p) => p.duel ? players.get(p.duel.id) : null;
function endDuel(p, winner, why) {
  const q = duelOf(p); const a = p, b = q;
  for (const x of [a, b]) if (x) { x.duel = null; x.hp = Math.max(Math.ceil(x.maxhp * 0.5), x.hp); x.dirty = true; }
  if (winner && b) { winner.dw = (winner.dw | 0) + 1; const l = winner === a ? b : a; broadcastChat(null, `⚔ ${winner.name} 님이 ${l.name} 님과의 결투에서 승리했습니다! (통산 ${winner.dw}승)`); savePlayer(winner); }
  else for (const x of [a, b]) if (x) log(x, '⚔ 결투가 끝났습니다. ' + (why || ''), '#ffd24a');
}
function duelCmd(p) {
  if (p.dead || p.y >= WH) return log(p, '던전 안에서는 결투할 수 없습니다.', '#ff8855');
  if (p.duel) return log(p, '이미 결투 중입니다. (🏳 결투 포기 버튼으로 항복)', '#ff8855');
  const now = Date.now();
  for (const q of players.values()) if (q !== p && q.duelReq && q.duelReq.id === p.id && now < q.duelReq.until && !q.duel && !q.dead && q.y < WH && dist(p, q) < DUEL_RANGE * 2) {
    q.duelReq = p.duelReq = null; p.duel = { id: q.id, t: now }; q.duel = { id: p.id, t: now }; p.hp = p.maxhp; q.hp = q.maxhp; p.mp = p.maxmp; q.mp = q.maxmp;
    for (const x of [p, q]) log(x, '⚔ 결투 시작! 상대를 탭해서 공격하세요. (체력 절반 이하로 회복되며 결투가 끝납니다)', '#ffd24a');
    broadcastChat(null, `⚔ ${q.name} 님과 ${p.name} 님의 결투가 시작되었습니다!`); return;
  }
  let best = null, bd = DUEL_RANGE; for (const q of players.values()) if (q !== p && !q.dead && !q.duel && q.y < WH) { const d = dist(p, q); if (d < bd) { bd = d; best = q; } }
  if (!best) return log(p, `가까이(${DUEL_RANGE}칸 안)에 결투할 상대가 없습니다.`, '#ff8855');
  p.duelReq = { id: best.id, until: now + 30000 };
  log(p, `⚔ ${best.name} 님에게 결투를 신청했습니다. (30초 안에 상대가 ⚔ 결투 버튼을 누르면 시작)`, '#ffd24a');
  log(best, `⚔ ${p.name} 님이 결투를 신청했습니다! 🏘마을 탭의 ⚔ 결투 버튼으로 수락하세요. (30초)`, '#ffd24a');
}
function duelHit(a, b, raw, crit) {
  if (!a.duel || a.duel.id !== b.id || b.dead || a.dead) return;
  const dmg = Math.max(1, Math.round(raw * (1 - b.def / (b.def + 30 + a.level * 8)) * 0.6));
  b.hp -= dmg; events.push({ t: 'dmg', x: b.x, y: b.y, v: dmg, k: 'p', crit: !!crit });
  if (b.mounted) b.mounted = false;
  if (b.hp <= 0) { b.hp = 1; endDuel(b, a); }
}
function hurtMonster(m, dmg, p, crit) {
  if (m.hp <= 0) return;
  (m.hit || (m.hit = new Set())).add(p.id);
  if (p.diff) dmg = Math.max(1, Math.round(dmg / 1.6));
  m.hp -= dmg; events.push({ t: 'dmg', x: m.x, y: m.y, v: dmg, k: 'm', crit: !!crit });
  if (p.ls && !p.dead) p.hp = Math.min(p.maxhp, p.hp + Math.max(0, Math.round(dmg * p.ls / 100)));
  if (m.affix === 'thorn' && !p.dead && !inTown(p)) { const r = Math.max(1, Math.round(dmg * 0.12)); p.hp = Math.max(1, p.hp - r); events.push({ t: 'dmg', x: p.x, y: p.y - 0.4, v: r, k: 'p' }); }
  if (!m.target) m.target = p.id;
  if (m.hp <= 0) killMonster(m, p);
}
// ---------- parties (chat commands: /파티 이름, /수락, /탈퇴) ----------
const PARTY_MAX = 4;
const partyOf = (p) => p.party ? [...p.party].map((id) => players.get(id)).filter(Boolean) : [];
function leaveParty(p, quiet) {
  if (!p.party) return; const set = p.party; set.delete(p.id); p.party = null;
  for (const id of set) { const q = players.get(id); if (q) { if (set.size < 2) q.party = null; if (!quiet) log(q, `${p.name} 님이 파티를 떠났습니다.` + (set.size < 2 ? ' (파티 해산)' : ''), '#9fd0ff'); } }
  if (set.size < 2) set.clear();
}
// ---------- player-to-player trade (chat: /거래 이름, /거래수락) ----------
const TRADE_RANGE = 8, TRADE_MAX_ITEMS = 12;
function tradeOther(p) { return p.trade ? players.get(p.trade.with) : null; }
function tradeSide(p) { return { items: p.trade.items.map((id) => p.inv.find((i) => i.id === id)).filter(Boolean), gold: p.trade.gold, ok: p.trade.ok }; }
function pushTrade(p) { const q = tradeOther(p); if (!q || !q.trade) return endTrade(p, '거래가 취소되었습니다.'); for (const [a, b] of [[p, q], [q, p]]) send(a, { t: 'trade', with: b.name, mine: tradeSide(a), theirs: tradeSide(b) }); }
function endTrade(p, msg) { const q = tradeOther(p); for (const x of [p, q]) if (x) { x.trade = null; send(x, { t: 'trade', end: 1 }); if (msg) log(x, msg, '#ffd24a'); } }
function tradeReset(p) { p.trade.ok = false; const q = tradeOther(p); if (q && q.trade) q.trade.ok = false; }
function tradeCmd(p, cmd, arg) {
  if (cmd === '거래' && arg) {
    const t = [...players.values()].find((q) => q.name === arg);
    if (!t || t === p) { log(p, '그런 접속자가 없습니다.', '#ff8855'); return; }
    if (p.trade || t.trade) { log(p, '이미 거래 중인 사람이 있습니다.', '#ff8855'); return; }
    if (p.dead || t.dead || dist(p, t) > TRADE_RANGE) { log(p, `거래는 ${TRADE_RANGE}칸 안에서만 가능합니다.`, '#ff8855'); return; }
    t.tradeReq = { from: p.id, until: Date.now() + 30000 }; log(p, `${t.name} 님에게 거래를 신청했습니다.`, '#ffd24a'); log(t, `${p.name} 님이 거래를 신청했습니다. 채팅에 /거래수락 을 입력하세요. (30초)`, '#ffd24a');
  } else if (cmd === '거래수락') {
    const r = p.tradeReq, from = r && r.until > Date.now() ? players.get(r.from) : null; p.tradeReq = null;
    if (!from) { log(p, '유효한 거래 신청이 없습니다.', '#ff8855'); return; }
    if (p.trade || from.trade || dist(p, from) > TRADE_RANGE) { log(p, '거래를 시작할 수 없습니다.', '#ff8855'); return; }
    p.trade = { with: from.id, items: [], gold: 0, ok: false }; from.trade = { with: p.id, items: [], gold: 0, ok: false }; pushTrade(p);
  } else log(p, '거래 명령: /거래 이름 (신청) · /거래수락', '#ffd24a');
}
function tradeMsg(p, msg) {
  if (!p.trade) return; const q = tradeOther(p); if (!q || !q.trade) return endTrade(p, '거래가 취소되었습니다.');
  const T = p.trade;
  switch (msg.t) {
    case 'tradecancel': return endTrade(p, `${p.name} 님이 거래를 취소했습니다.`);
    case 'tradeadd': { const it = p.inv.find((i) => i.id === msg.id); if (!it || T.items.includes(it.id) || T.items.length >= TRADE_MAX_ITEMS) return; T.items.push(it.id); tradeReset(p); return pushTrade(p); }
    case 'tradedel': { T.items = T.items.filter((id) => id !== msg.id); tradeReset(p); return pushTrade(p); }
    case 'tradegold': { const g = Math.max(0, Math.min(p.gold, msg.gold | 0)); if (g === T.gold) return pushTrade(p); T.gold = g; tradeReset(p); return pushTrade(p); }
    case 'tradeok': {
      T.ok = !!msg.ok; if (!(T.ok && q.trade.ok)) return pushTrade(p);
      const a = tradeSide(p), b = tradeSide(q);
      if (dist(p, q) > TRADE_RANGE + 4) return endTrade(p, '거리가 멀어져 거래가 취소되었습니다.');
      if (p.gold < T.gold || q.gold < q.trade.gold || a.items.length !== T.items.length || b.items.length !== q.trade.items.length) return endTrade(p, '거래 내용이 바뀌어 취소되었습니다.');
      if (p.inv.length - a.items.length + b.items.length > INV_MAX || q.inv.length - b.items.length + a.items.length > INV_MAX) return endTrade(p, '인벤토리 공간이 부족해 거래가 취소되었습니다.');
      const ga = T.gold, gb = q.trade.gold;
      p.inv = p.inv.filter((i) => !a.items.includes(i)).concat(b.items); q.inv = q.inv.filter((i) => !b.items.includes(i)).concat(a.items);
      p.gold += gb - ga; q.gold += ga - gb;
      endTrade(p, '거래가 완료되었습니다.'); sendInv(p); sendInv(q); savePlayer(p); savePlayer(q); return;
    }
  }
}
function partyCmd(p, text) {
  const [cmd, ...rest] = text.slice(1).trim().split(/\s+/), arg = rest.join(' ');
  if (cmd === '파티' && arg) {
    const t = [...players.values()].find((q) => q.name === arg);
    if (!t || t === p) { log(p, '그런 접속자가 없습니다.', '#ff8855'); return; }
    if (t.party && p.party === t.party) { log(p, '이미 같은 파티입니다.', '#ff8855'); return; }
    if (t.party) { log(p, '상대가 이미 다른 파티에 있습니다.', '#ff8855'); return; }
    if (p.party && p.party.size >= PARTY_MAX) { log(p, `파티는 최대 ${PARTY_MAX}명입니다.`, '#ff8855'); return; }
    t.invite = { from: p.id, until: Date.now() + 30000 }; log(p, `${t.name} 님에게 파티 초대를 보냈습니다.`, '#9fd0ff'); log(t, `${p.name} 님이 파티에 초대했습니다. 채팅에 /수락 을 입력하세요. (30초)`, '#ffd24a');
  } else if (cmd === '수락') {
    const inv = p.invite, from = inv && inv.until > Date.now() ? players.get(inv.from) : null; p.invite = null;
    if (!from) { log(p, '유효한 초대가 없습니다.', '#ff8855'); return; }
    if (!from.party) { from.party = new Set([from.id]); }
    if (from.party.size >= PARTY_MAX) { log(p, '파티가 가득 찼습니다.', '#ff8855'); return; }
    for (const q of partyOf(from)) log(q, `${p.name} 님이 파티에 참가했습니다.`, '#9fd0ff');
    from.party.add(p.id); p.party = from.party; log(p, '파티에 참가했습니다. 파티원이 처치한 몬스터의 경험치도 함께 받습니다.', '#9fd0ff');
  } else if (cmd === '탈퇴') { if (!p.party) log(p, '파티가 없습니다.', '#ff8855'); else { leaveParty(p); log(p, '파티를 떠났습니다.', '#9fd0ff'); } }
  else log(p, '파티 명령: /파티 이름 (초대) · /수락 · /탈퇴', '#9fd0ff');
}
function killMonster(m, p) {
  monsters.delete(m.id);
  events.push({ t: 'die', x: m.x, y: m.y, type: m.type });
  m.hit = m.hit || new Set(); m.hit.add(p.id); // everyone who helped (within range) shares the kill
  const team = [...m.hit].map((id) => players.get(id)).filter((q) => q && dist(q, m) < 22);
  for (const q of [...team]) for (const r of partyOf(q)) if (!team.includes(r) && !r.dead && !inTown(r) && dist(r, m) < 40) team.push(r); // party members share the kill if nearby
  for (const q of team) { gainXp(q, Math.max(1, Math.round(m.xp * (q.level > m.lvl + 5 ? 0.4 : 1) * (team.length > 1 ? 1.15 : 1) * (q.diff ? 1.5 : 1) * (bloodMoon ? 2 : 1)))); questKill(q, m); if (!m.minionOf) { q.ach.kills++; if (m.elite) q.ach.elites++; if (m.type === 'boss') { q.ach.bosses++; if (m.variant === 1) q.ach.queens++; if (m.variant === 2) q.ach.liches++; if (m.variant === 3) q.ach.kings++; } checkAch(q); } }
  if (m.affix === 'boom') { events.push({ t: 'boom', x: m.x, y: m.y }); for (const q of players.values()) if (!q.dead && dist(q, m) < 3) hurtPlayer(q, m.dmg * 2, m); }
  const boss = m.type === 'boss';
  if (m.bounty) { const bg = 120 * m.lvl; for (const q of team) { q.gold += bg; log(q, `📜 현상금 +${bg}G!`, '#ffd24a'); gainRep(q, 15); q.dirty = true; } broadcastChat(null, `📜 ${p.name} 님이 ${m.name}을(를) 처치하고 현상금을 받았습니다!`); }
  if (!m.minionOf && m.type !== 'goblin') { const now = Date.now(); p.streak = now - (p.streakAt || 0) < 6000 ? (p.streak | 0) + 1 : 1; p.streakAt = now; if (p.streak % 5 === 0) { const bonus = Math.max(1, Math.round(m.xp * 0.5 * Math.min(5, p.streak / 5))); gainXp(p, bonus); log(p, `🔥 ${p.streak}연속 처치! 보너스 경험치 +${bonus}`, '#ffaa33'); } }
  if (m.type === 'goblin') { broadcastChat(null, `💰 ${p.name} 님이 보물 고블린을 잡았습니다!`); for (let i = 0; i < 6; i++) addDrop(m.x + rnd() * 2 - 1, m.y + rnd() * 2 - 1, { id: uid(), type: 'gold', amt: ri(40, 90) * Math.max(1, m.lvl), name: '골드', rarity: 'normal' }); for (let i = 0; i < 3; i++) addDrop(m.x + rnd() * 2 - 1, m.y + rnd() * 2 - 1, genItem(Math.max(2, m.lvl + 2), i === 0 ? 'rare' : false, true)); }
  const gold = ri(1, 4) * m.lvl + (boss ? 300 : 0);
  addDrop(m.x, m.y, { id: uid(), type: 'gold', amt: gold, name: gold + ' 골드', rarity: 'normal' });
  const mfp = (p.mf | 0) + (p.diff ? 40 : 0) + (dist(m, TOWN) >= 43 ? 35 : 0) + (bloodMoon ? 25 : 0), n = boss ? 4 : m.elite ? 2 : (rnd() < 0.28 * (1 + mfp / 100) ? 1 : 0);
  for (let i = 0; i < n; i++) addDrop(m.x + rnd() - .5, m.y + rnd() - .5, genItem(Math.max(1, m.lvl), boss ? 'unique' : false, m.elite, mfp));
  if (rnd() < 0.2) addDrop(m.x + rnd() - .5, m.y + rnd() - .5, genPotion(m.lvl));
  if (rnd() < (boss ? 0.6 : m.elite ? 0.12 : 0.025)) addDrop(m.x + rnd() * 0.6, m.y + rnd() * 0.6, genRejuv(m.lvl));
  if (boss || rnd() < 0.035 * (1 + mfp / 100)) addDrop(m.x + rnd() - .5, m.y + rnd() - .5, genCharm(Math.max(1, m.lvl)));
  if (m.mimic) { for (let i = 0; i < 3; i++) addDrop(m.x + rnd() - .5, m.y + rnd() - .5, genItem(Math.max(1, m.lvl), i === 0 ? 'rare' : false, true, mfp + 30)); const g = 40 * Math.max(1, m.lvl); addDrop(m.x, m.y + .5, { id: uid(), type: 'gold', amt: g, name: g + ' 골드', rarity: 'normal' }); log(p, '🎁 미믹이 보물을 쏟아냈습니다!', '#ffd24a'); }
  if (boss) broadcastChat(null, `${p.name} 님이 ${m.name}를 처치했습니다!`);
  if (boss) for (const q of team) { const bg = 60 * m.lvl; q.gold += bg; gainRep(q, 25); q.dirty = true; log(q, `🏆 보스 처치 공훈: +${bg}G, 명성 +25 (함께 싸운 모두에게 지급)`, '#ffd24a'); }
  if (m.rift) { riftKill(m, p, team); return; }
  if (dgSlotOf(m) >= 0) { dgKill(m); return; }
  if (m.minionOf || m.type === 'goblin') return;
  if (m.pack) return; // elite pack members do not respawn on their own (the elite's replacement brings a new pack)
  setTimeout(() => { const s = boss || m.type === 'necro' ? m.home : pick(reachable); const nm = spawnMonster(s, boss ? 'boss' : m.type === 'necro' ? 'necro' : undefined, boss ? m.variant : 0); if (boss && nm) broadcastChat(null, `💀 ${nm.name}이(가) 다시 나타났습니다! (Lv${nm.lvl}, 미니맵에서 위치 확인)`); }, boss ? 120000 : m.type === 'necro' ? 60000 : 18000);
}
function addDrop(x, y, item) {
  if (solid(x, y)) { x = Math.floor(x) + .5; y = Math.floor(y) + .5; }
  const d = { id: item.id, x, y, item, ttl: 120 }; drops.set(d.id, d); return d;
}

// ---------- skills ----------

// ---------- class skills: each class replaces some of the 5 skill slots ----------
function classSkill(p, n, dx, dy, len) {
  const c = p.cls | 0; if (!c) return false;
  const L = p.skills[n] - 1, f = 1 + 0.15 * L, ang = Math.atan2(dy, dx);
  const near = (x, y, r) => [...monsters.values()].filter((m) => Math.hypot(m.x - x, m.y - y) < r);
  const shot = (a, mul, extra) => projectiles.push(Object.assign({ id: uid(), x: p.x + Math.cos(a) * .6, y: p.y + Math.sin(a) * .6, vx: Math.cos(a) * 14, vy: Math.sin(a) * 14, life: 1.1, owner: p.id, dmg: Math.round(mul * f) }, extra || {}));
  const healAll = (r, pct) => { const grp = new Set([p, ...partyOf(p)]); for (const q of grp) if (!q.dead && dist(q, p) < r) { q.hp = Math.min(q.maxhp, q.hp + Math.ceil(q.maxhp * pct)); events.push({ t: 'heal', x: q.x, y: q.y, k: 'hp' }); } };
  if (c === 1) { // 전사
    if (n === 2) { p.warcry = 8; p.hp = Math.min(p.maxhp, p.hp + Math.ceil(p.maxhp * 0.1)); recalc(p); events.push({ t: 'nova', x: p.x, y: p.y }); log(p, '📣 전투 함성! 8초간 공격력 +30%', '#ffd24a'); return true; }
    if (n === 3) { events.push({ t: 'cleave', x: p.x, y: p.y }); for (const m of near(p.x, p.y, 3 + 0.1 * L)) hurtMonster(m, Math.round(p.dmg * 1.9 * f), p, true); return true; }
    if (n === 4) { let d = 0; events.push({ t: 'blink', x: p.x, y: p.y }); while (d + 0.4 <= Math.min(6, len) && !solid(p.x + dx * (d + 0.4), p.y + dy * (d + 0.4))) d += 0.4; p.x += dx * d; p.y += dy * d; p.path = null; p.order = null; p.skillCd[4] = 4; for (const m of near(p.x, p.y, 2)) hurtMonster(m, Math.round(p.dmg * 1.5 * f), p, true); events.push({ t: 'cleave', x: p.x, y: p.y }); return true; }
    if (n === 5) { events.push({ t: 'boom', x: p.x, y: p.y }); events.push({ t: 'nova', x: p.x, y: p.y }); for (const m of near(p.x, p.y, 4 + 0.1 * L)) { m.slow = 3; hurtMonster(m, Math.round(p.dmg * 2.4 * f + p.level * 2), p, true); } return true; }
  }
  if (c === 2 && n === 3) { // 마법사: 연쇄 번개
    let from = { x: p.x, y: p.y }, hit = new Set(); events.push({ t: 'nova', x: p.x, y: p.y });
    for (let i = 0; i < 4; i++) { let best = null, bd = 8; for (const m of monsters.values()) if (!hit.has(m)) { const d = Math.hypot(m.x - from.x, m.y - from.y); if (d < bd) { bd = d; best = m; } } if (!best) break; hit.add(best); events.push({ t: 'boom', x: best.x, y: best.y }); hurtMonster(best, Math.round((p.dmg * 1.5 + p.level) * f * (1 - 0.15 * i)), p); from = best; }
    return true;
  }
  if (c === 3) { // 궁수
    if (n === 1) { shot(ang, (p.dmg * 1.6 + p.level * 2) * 1); return true; }
    if (n === 2) { for (const o of [-0.25, 0, 0.25]) shot(ang + o, p.dmg * 1.0 + p.level); return true; }
    if (n === 3) { shot(ang, p.dmg * 1.6 + p.level * 2, { slow: true }); return true; }
    if (n === 4) { let d = 0; events.push({ t: 'blink', x: p.x, y: p.y }); while (d + 0.4 <= 5 && !solid(p.x - dx * (d + 0.4), p.y - dy * (d + 0.4))) d += 0.4; p.x -= dx * d; p.y -= dy * d; p.path = null; p.order = null; p.skillCd[4] = 3.5; events.push({ t: 'blink', x: p.x, y: p.y }); return true; }
    if (n === 5) { const r = Math.min(9, len), mx = p.x + dx * r, my = p.y + dy * r; events.push({ t: 'boom', x: mx, y: my }); events.push({ t: 'nova', x: mx, y: my }); for (const m of near(mx, my, 3.5)) { m.slow = 2; hurtMonster(m, Math.round((p.dmg * 2.2 + p.level * 2) * f), p); } return true; }
  }
  if (c === 4) { // 성직자
    if (n === 2) { healAll(10, 0.3 + 0.02 * L); events.push({ t: 'nova', x: p.x, y: p.y }); log(p, '✨ 치유의 빛!', '#9be3ff'); return true; }
    if (n === 3) { events.push({ t: 'cleave', x: p.x, y: p.y }); let hits = 0; for (const m of near(p.x, p.y, 2.6)) { hits++; hurtMonster(m, Math.round(p.dmg * 1.5 * f), p, true); } if (hits) { p.hp = Math.min(p.maxhp, p.hp + Math.ceil(p.maxhp * 0.04 * Math.min(hits, 4))); } return true; }
    if (n === 4) { p.shield = Math.round(p.maxhp * 0.3); p.shieldT = 8; events.push({ t: 'nova', x: p.x, y: p.y }); log(p, `🛡 신성한 보호막! (${p.shield} 흡수, 8초)`, '#9be3ff'); return true; }
    if (n === 5) { events.push({ t: 'boom', x: p.x, y: p.y }); events.push({ t: 'nova', x: p.x, y: p.y }); for (const m of near(p.x, p.y, 5)) hurtMonster(m, Math.round((p.dmg * 2.2 + p.level * 2) * f), p); healAll(8, 0.2); return true; }
  }
  return false;
}
function castSkill(p, n, tx, ty) {
  const sk = SKILLS[n]; if (!sk || p.dead) return;
  if (p.level < sk.lvl) return log(p, `이 스킬은 Lv.${sk.lvl}에 사용할 수 있습니다.`, '#ff8855');
  if (p.skillCd[n] > 0 || p.mp < sk.mana) return;
  let dx = tx - p.x, dy = ty - p.y; const len = Math.hypot(dx, dy) || 1; dx /= len; dy /= len;
  p.mp -= sk.mana; p.skillCd[n] = sk.cd; p.atk = 0.3; p.face = (dx - dy) >= 0 ? 1 : -1;
  if (classSkill(p, n, dx, dy, len)) { p.dirty = true; return; }
  if (n === 1) { projectiles.push({ id: uid(), x: p.x + dx * .6, y: p.y + dy * .6, vx: dx * 13, vy: dy * 13, life: 1.1, owner: p.id, dmg: Math.round((p.dmg * 1.8 + p.level * 2) * (1 + 0.15 * (p.skills[1] - 1))) }); }
  if (n === 2) {
    events.push({ t: 'nova', x: p.x, y: p.y });
    for (const m of [...monsters.values()]) if (dist(m, p) < 3.6 + 0.15 * (p.skills[2] - 1)) { m.slow = 2.5; hurtMonster(m, Math.round((p.dmg * 1.2 + p.level) * (1 + 0.15 * (p.skills[2] - 1))), p); }
  }
  if (n === 4) { // blink: teleport up to 6 tiles toward the target, stopping before walls
    const want = Math.min(6 + 0.5 * (p.skills[4] - 1), len); p.skillCd[4] = Math.max(2.5, 5 - 0.4 * (p.skills[4] - 1)); let d = 0; events.push({ t: 'blink', x: p.x, y: p.y });
    while (d + 0.4 <= want && !solid(p.x + dx * (d + 0.4), p.y + dy * (d + 0.4))) d += 0.4;
    p.x += dx * d; p.y += dy * d; p.path = null; p.order = null; events.push({ t: 'blink', x: p.x, y: p.y });
  }
  if (n === 5) { // meteor: crashes down on the target spot (up to 9 tiles away), big area damage
    const reach = Math.min(9, len), mx = p.x + dx * reach, my = p.y + dy * reach, rad = 3 + 0.15 * (p.skills[5] - 1);
    events.push({ t: 'boom', x: mx, y: my }); events.push({ t: 'nova', x: mx, y: my });
    for (const m of [...monsters.values()]) if (Math.hypot(m.x - mx, m.y - my) < rad) hurtMonster(m, Math.round((p.dmg * 2.6 + p.level * 3) * (1 + 0.15 * (p.skills[5] - 1))), p);
  }
  if (n === 3) {
    events.push({ t: 'cleave', x: p.x, y: p.y });
    for (const m of [...monsters.values()]) if (dist(m, p) < 2.3 + 0.1 * (p.skills[3] - 1)) hurtMonster(m, Math.round(p.dmg * 1.6 * (1 + 0.15 * (p.skills[3] - 1))), p, true);
  }
  p.dirty = true;
}



// ---------- 운명 카드: a roguelike-style risk/reward card you draft (3 random cards, pick 1) for a timed run ----------
const FATE_SEC = 900;
const FATES = [
  { id: 'glass', n: '🗡 유리 대포', d: '공격력 +60%, 받는 피해 +50%', dm: 1.6, tk: 1.5 },
  { id: 'wall', n: '🛡 철벽', d: '받는 피해 -40%, 공격력 -15%', dm: 0.85, tk: 0.6 },
  { id: 'greed', n: '💰 탐욕', d: '골드 획득 ×2, 마법 발견 +60, 받는 피해 +25%', gm: 2, mf: 60, tk: 1.25 },
  { id: 'vamp', n: '🩸 흡혈', d: '피 흡수 +12%, 최대 체력 -20%', ls: 12, hm: 0.8 },
  { id: 'wind', n: '⚡ 질풍', d: '이동 속도 +30%, 최대 체력 -15%', sp: 1.3, hm: 0.85 },
  { id: 'sage', n: '📚 학자', d: '경험치 ×1.5, 공격력 -15%', xm: 1.5, dm: 0.85 },
  { id: 'fury', n: '🔥 광폭', d: '공격력 +35%, 치명타 +15%, 방어력 -30%', dm: 1.35, crit: 15, defm: 0.7 },
  { id: 'luck', n: '🍀 행운', d: '마법 발견 +100, 공격력 -20%', mf: 100, dm: 0.8 },
  { id: 'mage', n: '🔮 마력 폭주', d: '마나 +70%, 공격력 +15%, 최대 체력 -10%', mm: 1.7, dm: 1.15, hm: 0.9 },
  { id: 'titan', n: '🏔 거인', d: '최대 체력 +50%, 공격력 -20%, 이동 속도 -15%', hm: 1.5, dm: 0.8, sp: 0.85 },
  { id: 'rogue', n: '🗝 도적', d: '치명타 +30%, 골드 ×1.5, 방어력 -40%', crit: 30, gm: 1.5, defm: 0.6 },
  { id: 'monk', n: '🧘 수행자', d: '받는 피해 -25%, 체력 +20%, 마나 +30%, 공격력 -20%', tk: 0.75, hm: 1.2, mm: 1.3, dm: 0.8 },
  { id: 'hunter', n: '🎯 사냥꾼', d: '경험치 ×1.3, 마법 발견 +40, 받는 피해 +20%', xm: 1.3, mf: 40, tk: 1.2 },
  { id: 'berserk', n: '💢 폭주', d: '공격력 +90%, 이동 속도 +20%, 받는 피해 +80%', dm: 1.9, sp: 1.2, tk: 1.8 },
  { id: 'miser', n: '🪙 구두쇠', d: '골드 ×3, 공격력 -25%', gm: 3, dm: 0.75 },
  { id: 'gamble', n: '🎲 도박사', d: '경험치 ×2, 골드 ×2, 받는 피해 +80%', xm: 2, gm: 2, tk: 1.8 },
];
const fateOf = (p) => (p.fate && FATES.find((f) => f.id === p.fate.id)) || null;
function fateCmd(p) {
  if (p.dead) return;
  if (!inTown(p)) return log(p, '운명 카드는 마을 안에서만 뽑을 수 있습니다.', '#ff8855');
  if (p.fateOpt) return send(p, { t: 'fate', opts: p.fateOpt.map((i) => ({ i, n: FATES[i].n, d: FATES[i].d })) });
  const free = (p.fateFree | 0) > 0, cost = free ? 0 : 100 * p.level;
  if (p.gold < cost) return log(p, `운명 카드를 뽑으려면 ${cost}G가 필요합니다.`, '#ff8855');
  p.gold -= cost; if (free) p.fateFree--;
  const ids = FATES.map((_, i) => i); for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
  p.fateOpt = ids.slice(0, 3); p.dirty = true; savePlayer(p);
  log(p, cost ? `🃏 운명 카드를 뽑았습니다. (-${cost}G) 한 장을 고르세요.` : '🃏 무료 운명 카드를 뽑았습니다. 한 장을 고르세요.', '#ffd24a');
  send(p, { t: 'fate', opts: p.fateOpt.map((i) => ({ i, n: FATES[i].n, d: FATES[i].d })) });
}
function fatePick(p, k) {
  if (!p.fateOpt || !p.fateOpt.includes(k)) return; const f = FATES[k];
  p.fate = { id: f.id, t: FATE_SEC }; p.fateOpt = null; recalc(p); p.dirty = true; sendInv(p);
  log(p, `🃏 ${f.n} 발동! ${f.d} (${FATE_SEC / 60}분, 죽으면 사라짐)`, '#ffd24a');
}

// ---------- dungeon instances ----------
const dgInst = new Array(DGN).fill(null), dgHaz = [], DG_MIN = 25;
const dgIn = (p) => dgSlotOf(p);
function dgMembers(sl) { return [...players.values()].filter((q) => dgSlotOf(q) === sl); }
function dgToTown(q) { q.x = TOWN.x + rnd() * 2 - 1; q.y = TOWN.y + 1.5; q.path = null; q.order = null; q.recall = 0; q.back = null; }
function dgClose(sl) {
  for (const [id, m] of monsters) if (dgSlotOf(m) === sl) monsters.delete(id);
  for (const [id, d] of drops) if (dgSlotOf(d) === sl) drops.delete(id);
  for (let i = projectiles.length - 1; i >= 0; i--) if (dgSlotOf(projectiles[i]) === sl) projectiles.splice(i, 1);
  for (let i = dgHaz.length - 1; i >= 0; i--) if (dgHaz[i].sl === sl) dgHaz.splice(i, 1);
  dgInst[sl] = null;
}
function dgSpawn(inst, n) {
  const before = new Set(monsters.keys());
  const hb = inst.hard ? 6 : 0, D0 = DGS[inst.ti], D = { ...D0, base: D0.base + hb, bossLvl: D0.bossLvl + hb }, L = DGLAY[inst.slot], pool = L.cells.filter((c) => c.d >= 9 && Math.hypot(L.ox + c.x + .5 - L.boss.x, L.oy + c.y + .5 - L.boss.y) > 6);
  for (let i = 0; i < D.count && pool.length; i++) { const c = pick(pool), m = spawnMonster({ x: L.ox + c.x + .5, y: L.oy + c.y + .5 }, pick(D.mon), 0, false, D.base + ri(0, 2)); if (D.frost && !m.elite && rnd() < 0.35) m.affix = 'frost'; m.pack = true; }
  const loot = L.cells.filter((c) => c.d >= 6);
  for (let i = 0; i < 7 && loot.length; i++) { const c = pick(loot), g = D.base * ri(20, 40); addDrop(L.ox + c.x + .5, L.oy + c.y + .5, { id: uid(), type: 'gold', amt: g, name: g + ' 골드', rarity: 'normal' }).ttl = 1500; }
  for (let i = 0; i < 2 && loot.length; i++) { const c = pick(loot); addDrop(L.ox + c.x + .5, L.oy + c.y + .5, genPotion(D.base)).ttl = 1500; }
  { const far = loot.filter((c) => c.d > L.maxd * 0.7); if (far.length) { const c = pick(far); addDrop(L.ox + c.x + .5, L.oy + c.y + .5, genItem(D.base, 'rare', false, 30)).ttl = 1500; } }
  const b = spawnMonster(L.boss, 'boss', D.bossV, false, D.bossLvl); b.pack = true; inst.boss = b.id;
  const near = L.cells.filter((c) => { const d = Math.hypot(L.ox + c.x + .5 - L.boss.x, L.oy + c.y + .5 - L.boss.y); return d > 2 && d < 5; });
  for (let i = 0; i < 4 && near.length; i++) { const c = pick(near), g = spawnMonster({ x: L.ox + c.x + .5, y: L.oy + c.y + .5 }, pick(D.mon), 0, true, D.base + 3); g.pack = true; }
  if (n > 1) { const k = 1 + 0.3 * (n - 1); for (const [id, m] of monsters) if (!before.has(id)) { m.maxhp = Math.round(m.maxhp * k); m.hp = m.maxhp; } }
}
function enterDungeon(p, ti, hard) {
  const D = DGS[ti]; if (!D || p.dead) return;
  if (dgSlotOf(p) >= 0) return log(p, '이미 던전 안에 있습니다. (🏠로 귀환)', '#ff8855');
  if (p.duel) return log(p, '결투 중에는 던전에 들어갈 수 없습니다.', '#ff8855');
  if (!inTown(p)) return log(p, '던전은 마을에서만 입장할 수 있습니다.', '#ff8855');
  hard = hard ? 1 : 0; const need = D.req + (hard ? 5 : 0);
  if (p.level < need) return log(p, `${D.n}${hard ? ' (악몽)' : ''}은(는) Lv.${need} 이상만 입장할 수 있습니다.`, '#ff8855');
  const group = [p, ...partyOf(p).filter((q) => q !== p && !q.dead && inTown(q) && q.level >= need)];
  let inst = null;
  for (const q of partyOf(p)) { const sl = dgSlotOf(q); if (sl >= 0 && dgInst[sl] && dgInst[sl].ti === ti && !!dgInst[sl].hard === !!hard && !dgInst[sl].cleared) { inst = dgInst[sl]; break; } }
  if (!inst) {
    const sl = [ti, ti + 4].find((x) => !dgInst[x]);
    if (sl === undefined) return log(p, '이 던전은 지금 다른 파티가 모두 사용 중입니다. 잠시 후 다시 시도해 주세요.', '#ff8855');
    inst = { slot: sl, ti, hard, t0: Date.now(), ends: Date.now() + DG_MIN * 60000, boss: 0, cleared: false, left: 0 }; dgInst[sl] = inst; dgSpawn(inst, group.length);
  }
  const L = DGLAY[inst.slot];
  for (const q of group) { q.x = L.start.x + rnd() - .5; q.y = L.start.y + rnd() - .5; q.path = null; q.order = null; q.recall = 0; q.dirty = true; log(q, `🏰 ${D.n} ${hard ? ' (악몽)' : ''} 입장! 제한 시간 ${DG_MIN}분. 안쪽 깊은 곳의 보스를 처치하세요. (🏠로 귀환)`, '#ffd24a'); }
  if (group.length > 1) log(p, `👥 파티원 ${group.length - 1}명이 함께 입장했습니다. (몬스터 체력 +${30 * (group.length - 1)}%)`, '#9be3ff');
}
setInterval(() => {
  const now = Date.now();
  for (let i = ah.length - 1; i >= 0; i--) if (ah[i].exp < now) { const e = ah.splice(i, 1)[0]; addMail(e.seller, { f: '경매장 기간 만료', g: 0, it: e.item }); writeAh(); }
  for (const p of players.values()) { if (p.duel) { const q = duelOf(p); if (!q || !q.duel || p.dead || q.dead || dist(p, q) > 24 || now - p.duel.t > DUEL_MAX_SEC * 1000) { if (q && q.duel && !q.dead && p.dead) endDuel(p, q); else if (!q || !q.duel) { p.duel = null; } else if (p.id < q.id) endDuel(p, null, '(무승부)'); } } if (p.duelReq && now > p.duelReq.until) p.duelReq = null; }
  for (let sl = 0; sl < DGN; sl++) {
    const inst = dgInst[sl]; if (!inst) continue;
    const mem = dgMembers(sl);
    if (!mem.length) { dgClose(sl); continue; }
    if (now >= inst.ends) { for (const q of mem) { dgToTown(q); log(q, '⏰ 던전 제한 시간이 끝나 마을로 돌아왔습니다.', '#ffd24a'); q.dirty = true; } dgClose(sl); continue; }
    let left = 0; for (const m of monsters.values()) if (dgSlotOf(m) === sl && m.id !== inst.boss && !m.minionOf) left++; inst.left = left;
    if (DGS[inst.ti].lava) for (const q of mem) if (!q.dead && rnd() < 0.6) { const a = rnd() * 6.28, r = 1 + rnd() * 4, x = q.x + Math.cos(a) * r, y = q.y + Math.sin(a) * r; if (!solid(x, y)) { dgHaz.push({ x, y, t: 1.3, sl }); events.push({ t: 'nova', x, y }); } }
  }
}, 1000);
setInterval(() => {
  for (let i = dgHaz.length - 1; i >= 0; i--) { const h = dgHaz[i]; h.t -= 0.1; if (h.t > 0) continue; dgHaz.splice(i, 1); events.push({ t: 'boom', x: h.x, y: h.y }); for (const q of players.values()) if (!q.dead && dgSlotOf(q) === h.sl && Math.hypot(q.x - h.x, q.y - h.y) < 1.8) hurtPlayer(q, 14 + q.level * 2.5, { lvl: 20, name: '용암 분출', type: 'hazard' }); }
}, 100);
function dgKill(m) {
  const sl = dgSlotOf(m), inst = dgInst[sl]; if (!inst || m.id !== inst.boss) return;
  inst.cleared = true; inst.ends = Math.min(inst.ends, Date.now() + 180000); const secs = Math.max(1, Math.round((Date.now() - inst.t0) / 1000));
  const D = DGS[inst.ti];
  for (let i = 0; i < (inst.hard ? 5 : 3); i++) addDrop(m.x + rnd() * 2 - 1, m.y + rnd() * 2 - 1, genItem(Math.max(1, m.lvl), i === 0 && inst.hard ? 'unique' : 'rare', true, inst.hard ? 100 : 60));
  const g = 150 * m.lvl * (inst.hard ? 2 : 1); addDrop(m.x, m.y + 1, { id: uid(), type: 'gold', amt: g, name: g + ' 골드', rarity: 'normal' });
  for (const q of dgMembers(sl)) { q.ach.dungeons = (q.ach.dungeons | 0) + 1; q.ach.dgmask = (q.ach.dgmask | 0) | (1 << inst.ti); if (inst.hard) q.ach.dghard = (q.ach.dghard | 0) + 1; { const day = Math.floor(Date.now() / 86400000); if (!q.dgd || q.dgd.d !== day) q.dgd = { d: day, m: 0 }; if (!(q.dgd.m & (1 << inst.ti))) { q.dgd.m |= 1 << inst.ti; const bg = 300 * q.level; q.gold += bg; gainXp(q, Math.round(xpNext(q.level) * 0.5)); log(q, `🌅 오늘의 첫 ${D.n} 클리어 보너스! +${bg}G, 경험치 보너스`, '#ffd24a'); } } { if (!inst.hard) { if (!q.dgb[inst.ti] || secs < q.dgb[inst.ti]) { const first = !q.dgb[inst.ti]; q.dgb[inst.ti] = secs; log(q, `⏱ 클리어 시간 ${Math.floor(secs / 60)}분 ${secs % 60}초${first ? '' : ' (개인 신기록!)'}`, '#ffd24a'); } else log(q, `⏱ 클리어 시간 ${Math.floor(secs / 60)}분 ${secs % 60}초 (최고 ${Math.floor(q.dgb[inst.ti] / 60)}분 ${q.dgb[inst.ti] % 60}초)`, '#aaddff'); } }
  q.fateFree = Math.min(3, (q.fateFree | 0) + 1); checkAch(q); log(q, `🃏 무료 운명 카드 1장을 받았습니다. (🎒→🏘마을→운명 카드)`, '#ffd24a'); log(q, `🏆 ${D.n} 클리어! 보물이 떨어졌습니다. 3분 뒤 자동으로 마을로 돌아갑니다.`, '#ffd24a'); q.dirty = true; }
  broadcastChat(null, `🏰 ${D.n}이(가) 클리어되었습니다!`);
}

// ---------- tick ----------
function stepPlayer(p) {
  if (p.dead <= 0 && tickN % 5 === 0) for (const d of [...drops.values()]) if (d.item.type === 'gold' && Math.abs(d.x - p.x) < 1.5 && Math.abs(d.y - p.y) < 1.5) pickUp(p, d);
  if (p.dead <= 0 && inTown(p)) { const cap = xpNext(p.level) * 1.5; if (p.rested < cap) p.rested = Math.min(cap, p.rested + cap / 600 * DT); }
  if (p.buff) { p.buff.t -= DT; if (p.buff.t <= 0) { p.buff = null; recalc(p); p.dirty = true; log(p, '제단의 효과가 사라졌습니다.', '#aaa'); } }
  if (p.dead <= 0 && !p.wpTo && p.y < WH) { const dd = dist(p, TOWN), zz = dd >= 43 ? 5 : dd >= 38 ? 4 : dd >= 30 ? 3 : dd >= 20 ? 2 : 0; if (zz && !p.wp[zz] && !solid(p.x, p.y)) { p.wp[zz] = { x: +p.x.toFixed(2), y: +p.y.toFixed(2) }; log(p, '🌀 웨이포인트 등록! 마을에서 바로 이동할 수 있습니다.', '#bfe6ff'); p.dirty = true; savePlayer(p); sendInv(p); } }
  if (!p.ach.hell && p.dead <= 0 && p.y < WH && dist(p, TOWN) >= 43) { p.ach.hell = 1; log(p, '🌋 지옥의 문턱에 들어섰습니다. 이곳의 몬스터는 극도로 위험합니다!', '#ff9a6a'); checkAch(p); }
  if (!p.ach.ice && p.dead <= 0 && p.y < WH && dist(p, TOWN) >= 38) { p.ach.ice = 1; log(p, '❄ 얼음 지대에 들어섰습니다. 이곳의 몬스터는 훨씬 강합니다!', '#bfe6ff'); checkAch(p); }
  if (p.dead > 0) {
    p.dead -= DT;
    if (p.dead <= 0) { p.dead = 0; p.hp = Math.ceil(p.maxhp / 2); p.x = TOWN.x + rnd() * 2 - 1; p.y = TOWN.y + 1.5; p.path = null; sendInv(p); }
    return;
  }
  p.atkCd -= DT; p.atk = Math.max(0, p.atk - DT); p.repath -= DT;
  if (p.recall > 0) { p.recall -= DT; if (p.recall <= 0) { p.recall = 0; if (p.wpTo && p.wp[p.wpTo] && inTown(p)) { const wz = p.wpTo; p.x = p.wp[wz].x; p.y = p.wp[wz].y; p.wpTo = null; } else if (p.recallBack && p.back && !solid(p.back.x, p.back.y)) { p.x = p.back.x; p.y = p.back.y; p.back = null; } else { if (!inTown(p) && dgSlotOf(p) < 0) p.back = { x: p.x, y: p.y }; p.x = TOWN.x + rnd() * 2 - 1; p.y = TOWN.y + 1.5; } p.wpTo = null; p.recallBack = false; p.path = null; p.order = null; events.push({ t: 'heal', x: p.x, y: p.y, k: 'mp' }); log(p, inTown(p) ? '마을로 귀환했습니다. (🏠를 다시 누르면 이전 장소로 돌아갑니다)' : '이전 장소로 돌아왔습니다.', '#aaddff'); } }
  for (const k in p.skillCd) p.skillCd[k] -= DT;
  if (p.chill > 0) p.chill = Math.max(0, p.chill - DT);
  if (p.fate) { p.fate.t -= DT; if (p.fate.t <= 0) { p.fate = null; recalc(p); p.dirty = true; log(p, '🃏 운명 카드의 효과가 끝났습니다. 새 카드를 뽑아 보세요.', '#ffd24a'); } }
  if (p.warcry > 0) { p.warcry -= DT; if (p.warcry <= 0) { p.warcry = 0; recalc(p); } }
  if (p.shieldT > 0) { p.shieldT -= DT; if (p.shieldT <= 0) { p.shield = 0; p.shieldT = 0; } }
  if (p.poison > 0) { p.poison = Math.max(0, p.poison - DT); if (!p.dead && !inTown(p)) { p.poisonAcc = (p.poisonAcc || 0) + (p.poisonDps || 1) * DT; if (p.poisonAcc >= 1) { const t = Math.floor(p.poisonAcc); p.poisonAcc -= t; p.hp = Math.max(1, p.hp - t); events.push({ t: 'dmg', x: p.x, y: p.y, v: t, k: 'p' }); } } else if (inTown(p)) p.poison = 0; }
  p.regen += DT;
  if (p.regen >= 1) { p.regen = 0; const f = inTown(p) ? 0.12 : 0.015 * (p.cls === 4 ? 2.5 : 1); p.hp = Math.min(p.maxhp, p.hp + Math.ceil(p.maxhp * f)); p.mp = Math.min(p.maxmp, p.mp + Math.ceil(p.maxmp * (inTown(p) ? 0.12 : 0.05 * (p.cls === 2 ? 2 : 1)))); }
  for (const d of drops.values()) if (d.item.type === 'gold' && Math.abs(d.x - p.x) < 1.3 && Math.abs(d.y - p.y) < 1.3) pickUp(p, d);
  if (p.autoLoot && !p.dead && !p.trade && ((p.lootT = (p.lootT || 0) - DT) <= 0)) {
    p.lootT = 0.3;
    for (const d of drops.values()) {
      if (d.item.type === 'gold' || Math.abs(d.x - p.x) > 1.6 || Math.abs(d.y - p.y) > 1.6) continue;
      if (p.autoLoot === 1 && !(d.item.type === 'potion' || d.item.rarity === 'magic' || d.item.rarity === 'rare' || d.item.rarity === 'unique' || d.item.set)) continue;
      if (p.inv.length >= INV_MAX) { if (Date.now() - (p.lootFull || 0) > 8000) { p.lootFull = Date.now(); log(p, '🎒 가방이 가득 차서 자동 습득을 못 합니다.', '#ff8855'); } break; }
      pickUp(p, d); break;
    }
  }
  const o = p.order; p.moving = false;
  let goal = null, reach = 0.2;
  if (o) {
    if (o.t === 'attack') {
      const m = monsters.get(o.id) || (p.duel && p.duel.id === o.id ? players.get(o.id) : null);
      if (!m || (m.ws && (!p.duel || p.duel.id !== m.id))) { p.order = null; p.path = null; }
      else {
        const d = dist(m, p); p.face = (m.x - m.y) - (p.x - p.y) >= 0 ? 1 : -1;
        if (d <= 1.8) { p.path = null; if (p.atkCd <= 0) { p.atkCd = 0.75 / (1 + p.stats.dex * 0.01); p.atk = 0.28; const crit = rnd() < p.crit / 100; if (m.ws) duelHit(p, m, Math.round(p.dmg * (0.85 + rnd() * 0.3) * (crit ? 2 : 1)), crit); else hurtMonster(m, Math.round(p.dmg * (0.85 + rnd() * 0.3) * (crit ? 2 : 1)), p, crit); } }
        else if (p.repath <= 0 || !p.path) { p.repath = 0.4; p.path = findPath(p.x, p.y, m.x, m.y); }
      }
    } else if (o.t === 'pickup') {
      const d = drops.get(o.id);
      if (!d) { p.order = null; p.path = null; }
      else if (dist(d, p) < 1.1) { pickUp(p, d); p.order = null; p.path = null; }
      else if (!p.path) p.path = findPath(p.x, p.y, d.x, d.y);
    } else if (o.t === 'move' && (!p.path || !p.path.length)) p.order = null;
  }
  if (p.path && p.path.length) {
    const w = p.path[0], dx = w.x - p.x, dy = w.y - p.y, d = Math.hypot(dx, dy), step = (p.mounted ? (p.mount === 2 ? 8.4 : 6.6) : 4.4) * (p.buff && p.buff.k === 'haste' ? 1.4 : 1) * (p.chill > 0 ? 0.6 : 1) * ((fateOf(p) || {}).sp || 1) * DT;
    if (d <= step) { p.x = w.x; p.y = w.y; p.path.shift(); }
    else { moveEnt(p, p.x + dx / d * step, p.y + dy / d * step); }
    p.moving = true; p.face = (dx - dy) >= 0 ? 1 : -1;
  }
}
function pickUp(p, d) {
  if (d.item.type === 'gold') { const f = fateOf(p), a = Math.round(d.item.amt * (f && f.gm ? f.gm : 1)); p.gold += a; log(p, `${a} 골드를 주웠습니다.`, '#ffd24a'); }
  else { if (p.inv.length >= INV_MAX) { log(p, '인벤토리가 가득 찼습니다.', '#ff8855'); return; } p.inv.push(d.item); log(p, `${d.item.name} 획득`, rarityColor(d.item.rarity)); if (d.item.rarity === 'unique' || d.item.set) broadcastChat(null, `🌟 ${p.name} 님이 ${d.item.set ? '세트' : '고유'} 장비 ${d.item.name.slice(0, 40)}을(를) 획득했습니다!`); if (d.item.rarity === 'rare' || d.item.rarity === 'unique') p.ach.rares++; }
  drops.delete(d.id); checkAch(p); sendInv(p); savePlayer(p);
}
const rarityColor = (r) => r === 'unique' ? '#ff9a2a' : r === 'rare' ? '#ffe066' : r === 'magic' ? '#6f8fff' : '#dddddd';

function stepMonster(m) {
  if (m.type === 'goblin') { // treasure goblin: never fights, runs from players, vanishes after a while
    m.ttl -= DT; m.slow = Math.max(0, m.slow - DT); m.atk = 0;
    if (m.ttl <= 0) { monsters.delete(m.id); broadcastChat(null, '💨 보물 고블린이 사라졌습니다...'); return; }
    let np = null, nd = 11; for (const p of players.values()) { if (p.dead) continue; const d = dist(p, m); if (d < nd) { nd = d; np = p; } }
    if (np) { const ux = (m.x - np.x) / nd, uy = (m.y - np.y) / nd, sp = m.spd * (m.slow > 0 ? 0.5 : 1) * DT; m.face = ux - uy >= 0 ? 1 : -1; const ox = m.x, oy = m.y; moveEnt(m, m.x + ux * sp + (rnd() - .5) * sp, m.y + uy * sp + (rnd() - .5) * sp); if (Math.hypot(m.x - ox, m.y - oy) < sp * 0.3) moveEnt(m, m.x - uy * sp, m.y + ux * sp); }
    return;
  }
  m.cd -= DT; m.slow = Math.max(0, m.slow - DT); m.atk = Math.max(0, m.atk - DT); m.repath -= DT;
  let tgt = m.target ? players.get(m.target) : null;
  if (tgt && (tgt.dead || inTown(tgt) || dist(tgt, m.home) > 22)) { tgt = null; m.target = null; }
  if (!tgt) { // aggro
    let bd = 7;
    for (const p of players.values()) { if (p.dead || inTown(p)) continue; const d = dist(p, m); if (d < bd) { bd = d; tgt = p; } }
    if (tgt) m.target = tgt.id;
  }
  if (m.type === 'boss' && !m.adds && m.hp < m.maxhp * 0.5 && m.y >= WH) { const sl = dgSlotOf(m), inst = dgInst[sl]; if (inst) { m.adds = true; const D = DGS[inst.ti]; for (let i = 0; i < 4; i++) { const sp = { x: m.x + rnd() * 4 - 2, y: m.y + rnd() * 4 - 2 }; if (solid(sp.x, sp.y)) continue; const g = spawnMonster(sp, pick(D.mon), 0, true, D.base + (inst.hard ? 6 : 0) + 3); g.pack = true; } for (const q of dgMembers(sl)) log(q, '💢 보스가 분노하며 부하들을 불러냈습니다!', '#ff7a5a'); events.push({ t: 'boom', x: m.x, y: m.y }); } }
  if (m.type === 'boss' && tgt) { // telegraphed slam + enrage phase
    const bd = dist(tgt, m);
    if (m.slamT > 0) { m.slamT -= DT; if (m.slamT <= 0) { for (const q of players.values()) if (!q.dead && dist(q, m.slamPos) < 3.2) hurtPlayer(q, m.dmg * 1.8, m); events.push({ t: 'slam', x: m.slamPos.x, y: m.slamPos.y }); } }
    else { m.slamCd = (m.slamCd === undefined ? 4 : m.slamCd) - DT; if (m.slamCd <= 0 && bd < 9) { m.slamCd = m.enraged ? 4.5 : 7; m.slamT = 1.3; m.slamPos = { x: tgt.x, y: tgt.y }; m.atk = 0.4; events.push({ t: 'warn', x: tgt.x, y: tgt.y, r: 3.2, d: 1.3 }); } }
    if (!m.enraged && m.hp < m.maxhp * 0.5) {
      m.enraged = true; m.spd *= 1.3; m.acd *= 0.8; broadcastChat(null, `${m.name}가 분노했습니다!`);
      for (let i = 0; i < 4; i++) { const sp = { x: m.x + rnd() * 4 - 2, y: m.y + rnd() * 4 - 2 }; if (solid(sp.x, sp.y)) continue; const q = spawnMonster(sp, 'skeleton'); q.minionOf = m.id; q.elite = false; q.target = m.target; q.xp = Math.round(q.xp / 3); }
    }
  }
  const spd = m.spd * (m.slow > 0 ? 0.4 : 1) * DT;
  if (tgt) {
    const d = dist(tgt, m); m.face = (tgt.x - tgt.y) - (m.x - m.y) >= 0 ? 1 : -1;
    if (m.type === 'wraith') { // blinks next to its target when it is a few tiles away
      m.blinkCd = (m.blinkCd === undefined ? 2 : m.blinkCd) - DT;
      if (m.blinkCd <= 0 && d > 4 && d < 10) {
        m.blinkCd = 5 + rnd() * 2; const ux = (m.x - tgt.x) / d, uy = (m.y - tgt.y) / d, nx = tgt.x + ux * 1.6, ny = tgt.y + uy * 1.6;
        if (!solid(nx, ny) && !solid(tgt.x + ux * 0.8, tgt.y + uy * 0.8)) { events.push({ t: 'blink', x: m.x, y: m.y }); m.x = nx; m.y = ny; m.path = null; events.push({ t: 'blink', x: m.x, y: m.y }); }
      }
    }
    if (m.type === 'necro') { m.sumcd -= DT; if (m.sumcd <= 0 && d < 10) { let n = 0; for (const q of monsters.values()) if (q.minionOf === m.id) n++; m.sumcd = 8; if (n < 3) for (let i = 0; i < 2; i++) { const sp = { x: m.x + rnd() * 2 - 1, y: m.y + rnd() * 2 - 1 }; if (solid(sp.x, sp.y)) continue; const q = spawnMonster(sp, 'skeleton'); q.minionOf = m.id; q.elite = false; q.target = m.target; q.xp = Math.round(q.xp / 3); events.push({ t: 'boom', x: sp.x, y: sp.y }); } } }
    if (m.ranged && d < 8 && d > 3.5 && !solid(m.x, m.y)) {
      if (m.cd <= 0) { m.cd = m.acd; m.atk = 0.3; const dx = (tgt.x - m.x) / d, dy = (tgt.y - m.y) / d; projectiles.push({ id: uid(), x: m.x + dx * .5, y: m.y + dy * .5, vx: dx * 9, vy: dy * 9, life: 1.2, hostile: true, mon: m, dmg: m.dmg }); }
    } else if (m.ranged && d <= 3.5) { const dx = (m.x - tgt.x) / d, dy = (m.y - tgt.y) / d; moveEnt(m, m.x + dx * spd, m.y + dy * spd); if (m.cd <= 0 && d < 2) { m.cd = m.acd; m.atk = 0.3; hurtPlayer(tgt, m.dmg, m); } }
    else if (d <= 1.3) { if (m.cd <= 0) { m.cd = m.acd * (m.slow > 0 ? 1.5 : 1); m.atk = 0.3; hurtPlayer(tgt, m.dmg, m); } }
    else {
      if (d < 3 || !m.path || m.repath <= 0) { // direct chase when close, A* otherwise
        if (d < 3 && !solid(m.x + (tgt.x - m.x) / d * .8, m.y + (tgt.y - m.y) / d * .8)) m.path = null;
        else if (m.repath <= 0) { m.repath = 0.6 + rnd() * 0.4; m.path = findPath(m.x, m.y, tgt.x, tgt.y); }
      }
      let wx = tgt.x, wy = tgt.y;
      if (m.path && m.path.length) { const w = m.path[0]; wx = w.x; wy = w.y; if (Math.hypot(wx - m.x, wy - m.y) < 0.2) m.path.shift(); }
      const dx = wx - m.x, dy = wy - m.y, dd = Math.hypot(dx, dy) || 1;
      moveEnt(m, m.x + dx / dd * spd, m.y + dy / dd * spd);
    }
  } else { // return home / idle wander
    if (dist(m, m.home) > 10) { const dx = m.home.x - m.x, dy = m.home.y - m.y, dd = Math.hypot(dx, dy) || 1; moveEnt(m, m.x + dx / dd * spd * 1.5, m.y + dy / dd * spd * 1.5); m.hp = Math.min(m.maxhp, m.hp + m.maxhp * DT * 0.1); }
    else { m.wander -= DT; if (m.wander <= 0) { m.wander = 2 + rnd() * 4; const a = rnd() * 6.28; m.wx = Math.cos(a); m.wy = Math.sin(a); if (rnd() < 0.5) { m.wx = 0; m.wy = 0; } }
      if (m.wx || m.wy) { const nx = m.x + m.wx * spd * 0.4, ny = m.y + m.wy * spd * 0.4; if (dist({ x: nx, y: ny }, TOWN) > TOWN_R + 1) moveEnt(m, nx, ny); m.face = (m.wx - m.wy) >= 0 ? 1 : -1; } }
  }
}
function stepProjectiles() {
  for (let i = projectiles.length - 1; i >= 0; i--) {
    const pr = projectiles[i]; pr.life -= DT;
    const steps = 2;
    let dead = pr.life <= 0;
    for (let s = 0; s < steps && !dead; s++) {
      pr.x += pr.vx * DT / steps; pr.y += pr.vy * DT / steps;
      if (solid(pr.x, pr.y)) { dead = true; events.push({ t: 'boom', x: pr.x, y: pr.y }); break; }
      if (pr.hostile) {
        for (const q of players.values()) if (!q.dead && Math.hypot(q.x - pr.x, q.y - pr.y) < 0.6) { hurtPlayer(q, pr.dmg, pr.mon); dead = true; break; }
        continue;
      }
      { const ow = players.get(pr.owner), dq = ow && ow.duel ? players.get(ow.duel.id) : null; if (dq && !dq.dead && Math.hypot(dq.x - pr.x, dq.y - pr.y) < 0.7) { duelHit(ow, dq, pr.dmg * (0.85 + rnd() * 0.3), false); events.push({ t: 'boom', x: pr.x, y: pr.y }); dead = true; break; } }
      for (const m of monsters.values()) {
        if (Math.hypot(m.x - pr.x, m.y - pr.y) < 0.7) {
          const owner = players.get(pr.owner);
          if (owner) {
            if (pr.slow) m.slow = 3;
            hurtMonster(m, Math.round(pr.dmg * (0.85 + rnd() * 0.3)), owner, false);
            for (const o of [...monsters.values()]) if (o !== m && Math.hypot(o.x - m.x, o.y - m.y) < 1.6) hurtMonster(o, Math.round(pr.dmg * 0.5), owner, false); // splash
          }
          events.push({ t: 'boom', x: pr.x, y: pr.y }); dead = true; break;
        }
      }
    }
    if (dead) projectiles.splice(i, 1);
  }
}

let tickN = 0;
const SNAP_EVERY = 2; // 스냅샷 10Hz (대역폭 절반). 클라이언트가 보간함
let evBuf = [];
const stats = { ms: 0, max: 0, bytes: 0, since: Date.now() };
setInterval(() => {
  const t0 = process.hrtime.bigint();
  tickN++;
  for (const p of players.values()) stepPlayer(p);
  for (const p of players.values()) stepPet(p);
  stepShrines(); stepChests(); stepHerbs(); if (tickN % 10 === 0) stepRifts();
  for (const m of [...monsters.values()]) stepMonster(m);
  stepProjectiles();
  for (const [id, d] of drops) { d.ttl -= DT; if (d.ttl <= 0) drops.delete(id); }
  // snapshot per player (interest management by radius)
  evBuf.push(...events); events = [];
  if (tickN % SNAP_EVERY === 0) {
  const ev = evBuf; evBuf = [];
  for (const p of players.values()) {
    if (p.ws.readyState !== 1) continue;
    const near = (e) => Math.abs(e.x - p.x) < VIEW_R && Math.abs(e.y - p.y) < VIEW_R;
    const st = {
      t: 's', tick: tickN, bm: bloodMoon ? 1 : 0,
      me: { bu: [['⚔', '함성', p.warcry, 0], ['🛡', '보호막', p.shieldT, 0], ['☠', '중독', p.poison, 1], ['❄', '빙결', p.chill, 1], p.buff ? [({ power: '💪', haste: '💨', wisdom: '📖' })[p.buff.k] || '✨', ({ power: '힘', haste: '신속', wisdom: '지혜' })[p.buff.k] || '버프', p.buff.t, 0] : null, p.fate ? ['🃏', '운명', p.fate.t, 0] : null, bloodMoon ? ['🌑', '블러드문', (bloodMoon - Date.now()) / 1000, 1] : null].filter((b) => b && b[2] > 0.2).map((b) => [b[0], b[1], Math.ceil(b[2]), b[3]]), ql: p.ql.map((q) => [q.id, q.prog]), du: p.duel && duelOf(p) ? [duelOf(p).name, Math.round(100 * duelOf(p).hp / duelOf(p).maxhp), duelOf(p).id] : null, dw: p.dw | 0, ft: p.fate ? [(fateOf(p) || {}).n, Math.ceil(p.fate.t)] : undefined, dg: (() => { const sl = dgSlotOf(p), i = sl >= 0 ? dgInst[sl] : null; return i ? [i.ti, Math.max(0, Math.round((i.ends - Date.now()) / 1000)), i.left, i.cleared ? 1 : 0, i.hard ? 1 : 0, (() => { const b = monsters.get(i.boss); return b ? [Math.round(b.x), Math.round(b.y)] : null; })()] : undefined; })(), x: +p.x.toFixed(2), y: +p.y.toFixed(2), hp: p.hp, mp: p.mp, maxhp: p.maxhp, maxmp: p.maxmp, xp: p.xp, xpn: xpNext(p.level), lvl: p.level, bk: p.back ? 1 : 0, hbn: p.herbs, df: p.diff, rs: Math.round(p.rested), bf: p.buff ? [p.buff.k, Math.ceil(p.buff.t)] : 0, rp: [repRank(p), p.rep, (REP_RANKS[repRank(p) + 1] || [0])[0]], dq: p.daily.d === dayKey() ? (p.daily.done ? -1 : p.daily.prog) : 0, pm: p.party ? partyOf(p).filter((q) => q !== p).map((q) => ({ n: q.name, hp: q.hp, mh: q.maxhp, l: q.level })) : [], q: [questOf(p).ty, p.quest.prog, questOf(p).n], dead: Math.ceil(p.dead), cd: [1, 2, 3, 4, 5].map((k) => +Math.max(0, p.skillCd[k]).toFixed(1)) },
      p: [], m: [], d: [], pr: [], sh: [], ch: [], pt: [], hb: [], mz: meteorDots(), bz: bossDots(), ev: ev.filter(near),
    };
    for (const q of players.values()) if (near(q)) st.p.push({ id: q.id, n: q.name, x: +q.x.toFixed(2), y: +q.y.toFixed(2), hp: q.hp, mh: q.maxhp, l: q.level, f: q.face, mv: q.moving ? 1 : 0, a: q.atk > 0 ? 1 : 0, mt: q.mounted ? q.mount : 0, g: q.guild || '', ti: q.title || '', c: q.cls | 0, dead: q.dead > 0 ? 1 : 0, hue: q.hue, w: q.equip.weapon ? q.equip.weapon.rarity : '', ar: q.equip.armor ? q.equip.armor.rarity : '', hr: q.equip.helm ? q.equip.helm.rarity : '' });
    for (const m of monsters.values()) if (near(m)) st.m.push({ id: m.id, ty: m.type, n: m.name, l: m.lvl, x: +m.x.toFixed(2), y: +m.y.toFixed(2), hp: m.hp, mh: m.maxhp, f: m.face, a: m.atk > 0 ? 1 : 0, sl: m.slow > 0 ? 1 : 0, aggro: m.target ? 1 : 0, e: m.elite ? 1 : 0, v: m.variant | 0 });
    for (const d of drops.values()) if (near(d)) st.d.push({ id: d.id, x: +d.x.toFixed(2), y: +d.y.toFixed(2), n: d.item.name, r: d.item.rarity, ty: d.item.type, sl: d.item.slot || d.item.kind || '' });
    for (const q of players.values()) if (q.pe && near(q.pe)) st.pt.push({ x: +q.pe.x.toFixed(2), y: +q.pe.y.toFixed(2), f: q.pe.f, a: q.pe.a > 0 ? 1 : 0 });
    for (const h of herbs) if (h.cd <= 0 && near(h)) st.hb.push({ x: +h.x.toFixed(1), y: +h.y.toFixed(1) });
    for (const c of chests) if (c.cd <= 0 && near(c)) st.ch.push({ x: +c.x.toFixed(1), y: +c.y.toFixed(1) });
    for (const sh of shrines) if (sh.cd <= 0 && near(sh)) st.sh.push({ x: +sh.x.toFixed(1), y: +sh.y.toFixed(1), k: sh.k });
    for (const pr of projectiles) if (near(pr)) st.pr.push({ x: +pr.x.toFixed(2), y: +pr.y.toFixed(2), vx: pr.vx, vy: pr.vy, h: pr.hostile ? 1 : 0 });
    send(p, st);
    if (p.dirty) { p.dirty = false; sendInv(p); }
  }
  }
  if (tickN % (TICK * 30) === 0) for (const p of players.values()) savePlayer(p);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6; stats.ms = stats.ms * 0.95 + ms * 0.05; stats.max = Math.max(stats.max * 0.999, ms);
}, 1000 / TICK);

// ---------- network ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon' };
const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  if (urlPath === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, players: players.size, monsters: monsters.size, bosses: [...monsters.values()].filter((m) => m.type === 'boss').map((m) => ({ n: m.name, lvl: m.lvl, hp: m.maxhp, x: Math.round(m.x), y: Math.round(m.y) })), tickMsAvg: +stats.ms.toFixed(2), tickMsMax: +stats.max.toFixed(2), kbPerSecOut: +(stats.bytes / 1024 / Math.max(1, (Date.now() - stats.since) / 1000)).toFixed(1) })); }
  const file = path.normalize(path.join(PUBLIC, urlPath));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }); res.end(data);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });
const num = (v) => typeof v === 'number' && isFinite(v);

wss.on('connection', (ws) => {
  let p = null; ws.alive = true; ws.on('pong', () => { ws.alive = true; });
  const rl = setInterval(() => { if (p) p.msgCount = 0; }, 1000);
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;
    if (p && ++p.msgCount > 80) return;
    if (!p) {
      if (msg.t !== 'join') return;
      const name = String(msg.name || '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 14);
      if (name.length < 1) return ws.send(JSON.stringify({ t: 'err', text: '이름을 입력하세요.' }));
      for (const q of players.values()) if (q.name === name) {
        if (msg.token && q.token === msg.token) { savePlayer(q); players.delete(q.id); try { q.ws.terminate(); } catch (e) {} } // same browser reconnecting: take over the stale session
        else return ws.send(JSON.stringify({ t: 'err', text: '이미 접속 중인 이름입니다.', dup: true }));
      }
      if (players.size >= MAX_PLAYERS) return ws.send(JSON.stringify({ t: 'err', text: '서버가 가득 찼습니다. 잠시 후 다시 시도하세요.' }));
      p = createPlayer(ws, name, msg.save); players.set(p.id, p);
      send(p, { t: 'init', achDefs: ACH.map((x) => ({ id: x.id, n: x.n, d: x.d, g: x.g })), token: p.token, id: p.id, w: W, h: H, wh: WH, dgp: DGP, dgn: DGN, dgs: DGS.map((d) => ({ n: d.n, req: d.req, zone: d.zone, d: d.d })), map: mapString, town: { x: TOWN.x, y: TOWN.y, r: TOWN_R } });
      dailyLogin(p); checkAch(p); sendInv(p); savePlayer(p); log(p, `${name} 님, 환영합니다. 마을 밖으로 나가 몬스터를 처치하세요.`, '#aaddff'); if (p.mail.length) log(p, `📬 우편 ${p.mail.length}통이 있습니다. (🏪 경매장 탭)`, '#ffd24a');
      broadcastChat(null, `${name} 님이 접속했습니다. (온라인 ${players.size}명)`);
      return;
    }
    if (p.dead) return;
    switch (msg.t) {
      case 'move': if (num(msg.x) && num(msg.y)) { p.order = { t: 'move' }; p.path = findPath(p.x, p.y, clamp(msg.x, 0, W), clamp(msg.y, 0, H)); } break;
      case 'duel': duelCmd(p); break;
      case 'qb': if (msg && typeof msg === 'object') qbCmd(p, msg); break;
      case 'ah': if (msg && typeof msg === 'object') ahCmd(p, msg); break;
      case 'loot': { const m = msg.m | 0; p.autoLoot = m >= 0 && m <= 2 ? m : 0; break; }
      case 'duelx': if (p.duel) { const q = duelOf(p); endDuel(p, q, ''); } break;
      case 'attack': if (monsters.has(msg.id) || (p.duel && p.duel.id === msg.id)) { p.order = { t: 'attack', id: msg.id }; p.path = null; p.repath = 0; } break;
      case 'pickup': if (drops.has(msg.id)) { p.order = { t: 'pickup', id: msg.id }; p.path = null; } break;
      case 'skill': if (num(msg.x) && num(msg.y)) castSkill(p, msg.n | 0, msg.x, msg.y); break;
      case 'equip': {
        const it = p.inv[msg.idx | 0]; if (!it) break;
        if (it.type === 'potion') { // use potion
          if (it.kind === 'hp' || it.kind === 'rv') p.hp = Math.min(p.maxhp, p.hp + it.amt); if (it.kind === 'mp' || it.kind === 'rv') p.mp = Math.min(p.maxmp, p.mp + it.amt);
          p.inv.splice(msg.idx | 0, 1); events.push({ t: 'heal', x: p.x, y: p.y, k: it.kind }); p.dirty = true; break;
        }
        if (it.type === 'charm') { log(p, '부적은 인벤토리에 가지고만 있으면 효과가 적용됩니다(앞의 3개).', '#aaddff'); break; }
        const old = p.equip[it.slot]; p.inv.splice(msg.idx | 0, 1); if (old) p.inv.push(old); p.equip[it.slot] = it; recalc(p); p.dirty = true; savePlayer(p); break;
      }
      case 'unequip': { const it = SLOTS.includes(msg.slot) ? p.equip[msg.slot] : null; if (it && p.inv.length < INV_MAX) { delete p.equip[msg.slot]; p.inv.push(it); recalc(p); p.dirty = true; savePlayer(p); } break; }
      case 'potion': { // quick use first potion of kind
        const i = p.inv.findIndex((x) => x.type === 'potion' && x.kind === msg.kind); if (i < 0) { log(p, '포션이 없습니다.', '#ff8855'); break; }
        const it = p.inv.splice(i, 1)[0]; if (it.kind === 'hp') p.hp = Math.min(p.maxhp, p.hp + it.amt); else p.mp = Math.min(p.maxmp, p.mp + it.amt);
        events.push({ t: 'heal', x: p.x, y: p.y, k: it.kind }); p.dirty = true; break;
      }
      case 'tradeadd': case 'tradedel': case 'tradegold': case 'tradeok': case 'tradecancel': tradeMsg(p, msg); break;
      case 'drop': { const it = p.inv[msg.idx | 0]; if (it) { p.inv.splice(msg.idx | 0, 1); addDrop(p.x, p.y, it); p.dirty = true; } break; }
      case 'sellall': {
        if (!inTown(p)) { log(p, '마을 안에서만 판매할 수 있습니다.', '#ff8855'); break; }
        let total = 0, n = 0; p.inv = p.inv.filter((it) => { if (it.type === 'gear' && it.rarity === 'normal') { total += Math.max(1, Math.round(it.ilvl * 4)); n++; return false; } return true; });
        p.gold += total; log(p, n ? `일반 장비 ${n}개 판매 (+${total} 골드)` : '판매할 일반 장비가 없습니다.', '#ffd24a'); p.dirty = true; savePlayer(p); break;
      }
      case 'stash': { const it = p.inv[msg.idx | 0]; if (!it) break; if (!inTown(p)) { log(p, '창고는 마을 안에서만 쓸 수 있습니다.', '#ff8855'); break; } if (p.stash.length >= stashCap(p)) { log(p, '창고가 가득 찼습니다.', '#ff8855'); break; } p.stash.push(p.inv.splice(msg.idx | 0, 1)[0]); p.dirty = true; savePlayer(p); break; }
      case 'unstash': { const it = p.stash[msg.idx | 0]; if (!it) break; if (!inTown(p)) { log(p, '창고는 마을 안에서만 쓸 수 있습니다.', '#ff8855'); break; } if (p.inv.length >= INV_MAX) { log(p, '인벤토리가 가득 찼습니다.', '#ff8855'); break; } p.inv.push(p.stash.splice(msg.idx | 0, 1)[0]); p.dirty = true; savePlayer(p); break; }
      case 'sell': { const it = p.inv[msg.idx | 0]; if (it && inTown(p)) { const v = it.type === 'potion' ? 5 : Math.max(1, Math.round(it.ilvl * 4 * (it.rarity === 'unique' ? 15 : it.rarity === 'rare' ? 5 : it.rarity === 'magic' ? 2 : 1))); p.inv.splice(msg.idx | 0, 1); p.gold += v; log(p, `${it.name} 판매 (+${v} 골드)`, '#ffd24a'); p.dirty = true; savePlayer(p); } else if (it) log(p, '마을 안에서만 판매할 수 있습니다.', '#ff8855'); break; }
      case 'buy': { if (!inTown(p)) { log(p, '마을 안에서만 구매할 수 있습니다.', '#ff8855'); break; } const cost = Math.round(25 * repDisc(p)); if (p.gold < cost) { log(p, '골드가 부족합니다.', '#ff8855'); break; } if (p.inv.length >= INV_MAX) { log(p, '인벤토리가 가득 찼습니다.', '#ff8855'); break; }
        p.gold -= cost; const pot = genPotion(p.level); pot.kind = msg.kind === 'mp' ? 'mp' : 'hp'; pot.name = pot.kind === 'hp' ? 'Healing Potion' : 'Mana Potion'; pot.amt = 40 + p.level * 12; p.inv.push(pot); p.dirty = true; savePlayer(p); break; }
      case 'stat': { const k = msg.k; if (!['str', 'dex', 'vit', 'ene'].includes(k) || statPoints(p) <= 0) break; p.stats[k]++; recalc(p); p.dirty = true; savePlayer(p); break; }
      case 'cls': { const c = msg.c | 0; if (!CLASSES[c] || c === (p.cls | 0) || c === 0) break; if (!inTown(p)) { log(p, '직업은 마을에서만 바꿀 수 있습니다.', '#ff8855'); break; } const cost = (p.cls | 0) ? 300 * p.level : 0; if (p.gold < cost) { log(p, `직업을 바꾸려면 ${cost}G가 필요합니다.`, '#ff8855'); break; } p.gold -= cost; p.cls = c; p.warcry = 0; p.shield = 0; p.dirty = true; recalc(p); savePlayer(p); sendInv(p); log(p, `🎓 ${CLASSES[c].n}(으)로 전직했습니다!${cost ? ' (-' + cost + 'G)' : ''}`, '#ffd24a'); broadcastChat(null, `🎓 ${p.name} 님이 ${CLASSES[c].n}(으)로 전직했습니다!`); break; }
      case 'dg': enterDungeon(p, msg.k | 0, msg.h); break;
      case 'lfg': { const k = msg.k | 0, D = DGS[k]; if (!D || p.dead) break; if (Date.now() - (p.lastLfg || 0) < 30000) { log(p, '모집 공지는 30초에 한 번만 할 수 있습니다.', '#ff8855'); break; } p.lastLfg = Date.now(); broadcastChat(null, `📢 [파티 모집] ${p.name} (Lv${p.level} ${(CLASSES[p.cls | 0] || CLASSES[0]).n}) 님이 ${D.n}${msg.h ? ' 악몽' : ''} 파티원을 모집합니다! (귓속말 또는 /파티 ${p.name})`); break; }
      case 'fate': fateCmd(p); break;
      case 'fatepick': fatePick(p, msg.i | 0); break;
      case 'skup': { const k = msg.n | 0; if (!SKILLS[k] || skillPoints(p) <= 0 || p.skills[k] >= 10) break; p.skills[k]++; p.dirty = true; savePlayer(p); break; }
      case 'mount': { if (p.dead > 0) break; if (!p.mount) { if (!inTown(p)) { log(p, '탈것은 마을에서 구매할 수 있습니다.', '#ff8855'); break; } if (p.gold < MOUNT_COST) { log(p, `골드가 부족합니다. (${MOUNT_COST}G)`, '#ff8855'); break; } p.gold -= MOUNT_COST; p.mount = 1; log(p, '🐎 탈것을 구매했습니다! 🐎 버튼으로 타고 내립니다. (이동속도 +50%, 피격 시 낙마)', '#ffd24a'); p.dirty = true; savePlayer(p); sendInv(p); break; } p.mounted = !p.mounted; log(p, p.mounted ? '🐎 탈것에 올랐습니다.' : '탈것에서 내렸습니다.', '#aaddff'); break; }
      case 'pet': { if (p.dead > 0) break; if (!p.pet) { if (!inTown(p)) { log(p, '동물 친구는 마을에서 구매할 수 있습니다.', '#ff8855'); break; } if (p.gold < PET_COST) { log(p, `골드가 부족합니다. (${PET_COST}G)`, '#ff8855'); break; } p.gold -= PET_COST; p.pet = 1; p.petOn = true; log(p, '🐺 동물 친구를 데려왔습니다! 🐺 버튼으로 부르고 돌려보냅니다.', '#ffd24a'); p.dirty = true; savePlayer(p); sendInv(p); break; } p.petOn = !p.petOn; log(p, p.petOn ? '🐺 동물 친구를 불렀습니다.' : '동물 친구를 돌려보냈습니다.', '#aaddff'); break; }
      case 'wp': { const z = msg.z | 0; if (!p.wp[z]) break; if (!inTown(p)) { log(p, '웨이포인트는 마을에서만 쓸 수 있습니다.', '#ff8855'); break; } if (p.recall > 0) break; p.wpTo = z; p.recallBack = false; p.recall = 3; log(p, '3초 후 웨이포인트로 이동합니다... (피격 시 취소)', '#aaddff'); break; }
      case 'town':
        if (p.recall <= 0) p.wpTo = null;
        if (p.recall > 0) break;
        if (!inTown(p)) { p.recallBack = false; p.recall = 3; log(p, '3초 후 마을로 귀환합니다... (피격 시 취소)', '#aaddff'); }
        else if (p.back) { p.recallBack = true; p.recall = 3; log(p, '3초 후 이전 장소로 이동합니다... (피격 시 취소)', '#aaddff'); }
        break;
      case 'buygear': { if (!inTown(p)) { log(p, '마을 안에서만 구매할 수 있습니다.', '#ff8855'); break; } const cost = Math.round(40 * p.level * repDisc(p)); if (p.gold < cost) { log(p, `골드가 부족합니다. (${cost} 필요)`, '#ff8855'); break; } if (p.inv.length >= INV_MAX) { log(p, '인벤토리가 가득 찼습니다.', '#ff8855'); break; }
        p.gold -= cost; const it = genItem(p.level); p.inv.push(it); log(p, `${it.name} 구매`, rarityColor(it.rarity)); p.dirty = true; savePlayer(p); break; }
      case 'rank': {
        const all = new Map(); for (const [n, s] of Object.entries(saves)) all.set(n, { n, l: s.level, x: s.xp, on: 0 });
        for (const q of players.values()) all.set(q.name, { n: q.name, l: q.level, x: q.xp, on: 1 });
        const list = [...all.values()].sort((a, b) => b.l - a.l || b.x - a.x).slice(0, 10);
        send(p, { t: 'rank', list, online: [...players.values()].map((q) => ({ n: q.name, l: q.level })) }); break;
      }
      case 'chat': { if (typeof msg.text === 'string' && msg.text[0] === '/') { const [c0, ...r0] = msg.text.slice(1, 80).trim().split(/\s+/); if (c0 === '거래' || c0 === '거래수락') tradeCmd(p, c0, r0.join(' ')); else if (c0 === '도움말' || c0 === '도움') helpCmd(p); else if (c0 === '초기화') respecCmd(p, r0.join(' ')); else if (c0 === '스킬초기화') skillResetCmd(p, r0.join(' ')); else if (c0 === '창고확장') stashExpandCmd(p, r0.join(' ')); else if (c0 === '귓' || c0 === '귓속말' || c0 === 'w') whisperCmd(p, r0.join(' ')); else if (c0 === '답' || c0 === '답장') { if (p.lastWhisper) whisperCmd(p, p.lastWhisper + ' ' + r0.join(' ')); else log(p, '답장할 귓속말이 없습니다.', '#ff8855'); } else if (c0 === '정리') bulkSellCmd(p, r0.join(' ')); else if (c0 === '자동물약') autoPotCmd(p); else if (c0 === '위치') whereCmd(p); else if (c0 === '영약') elixirCmd(p); else if (c0 === '이벤트') eventCmd(p); else if (c0 === '낚시') fishCmd(p); else if (c0 === '가방정리' || c0 === '정렬') sortInvCmd(p); else if (c0 === '저금' || c0 === '출금' || c0 === '잔액') bankCmd(p, c0, r0.join(' ')); else if (c0 === '통계') statsCmd(p); else if (c0 === '새소식') newsCmd(p); else if (c0 === '랭킹') rankCmd(p, r0.join(' ')); else if (c0 === '주사위' || c0 === '내기' || c0 === '내기수락') rollCmd(p, c0, r0.join(' ')); else if (c0 === '강화') enhanceCmd(p, r0.join(' ')); else if (c0 === '탈것강화') mountUpCmd(p); else if (c0 === '정보') inspectCmd(p, r0.join(' ')); else if (c0 === '송금') giftCmd(p, r0.join(' ')); else if (c0 === '균열') riftCmd(p); else if (c0 === '조제') brewCmd(p, r0.join(' ')); else if (c0 === '칭호') titleCmd(p, r0.join(' ')); else if (c0 === '난이도') diffCmd(p, r0.join(' ')); else if (Object.prototype.hasOwnProperty.call(EMOTES, c0)) emoteCmd(p, c0); else if (c0 === '합성') craftCmd(p, r0.join(' ')); else if (c0 === '특성') talentCmd(p, r0.join(' ')); else if (c0 === '길드' || c0 === '길' || c0 === '길드탈퇴') guildCmd(p, c0, msg.text.slice(1 + c0.length).trim()); else partyCmd(p, msg.text.slice(0, 80)); break; } const nowc = Date.now(); if (p.lastChat && nowc - p.lastChat < 1000) break; p.lastChat = nowc; const text = String(msg.text || '').replace(/[\u0000-\u001f]/g, '').slice(0, 120).trim(); if (text) broadcastChat(p.name, text, p.id); break; }
    }
  });
  ws.on('close', () => {
    clearInterval(rl);
    if (p && players.get(p.id) === p) { if (p.duel) { const q = duelOf(p); if (q) endDuel(p, q, ''); } bets.delete(p.id); for (const [k, v] of bets) if (v.from === p.id) bets.delete(k); if (p.trade) endTrade(p, `${p.name} 님의 접속이 끊겨 거래가 취소되었습니다.`); leaveParty(p); savePlayer(p); players.delete(p.id); broadcastChat(null, `${p.name} 님이 떠났습니다.`); }
  });
  ws.on('error', () => {});
});

setInterval(() => { for (const c of wss.clients) { if (!c.alive) { c.terminate(); continue; } c.alive = false; try { c.ping(); } catch (e) {} } }, 15000);
process.on('SIGINT', () => { writeSaves(); process.exit(0); });
process.on('SIGTERM', () => { writeSaves(); process.exit(0); });
server.listen(PORT, () => console.log(`Diablo-like server running: http://localhost:${PORT}  (monsters: ${monsters.size})`));
