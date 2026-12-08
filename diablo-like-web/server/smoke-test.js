'use strict';
// Smoke test: starts nothing itself; run against a live server: PORT=3000 npm test
const WebSocket = require('ws');
const url = `ws://localhost:${process.env.PORT || 3000}`;
const name = 'bot' + Math.floor(Math.random() * 1e5);
const fail = (m) => { console.error('FAIL:', m); process.exit(1); };
const ws = new WebSocket(url);
let st = null, inv = null, init = null, joinedOther = false, killed = false, startXp = null, lastAtk = 0;
const send = (o) => ws.send(JSON.stringify(o));
ws.on('open', () => send({ t: 'join', name }));
ws.on('message', (raw) => {
  const m = JSON.parse(raw);
  if (m.t === 'init') init = m; else if (m.t === 'inv') inv = m; else if (m.t === 's') st = m;
});
const ok = (c, msg) => { console.log((c ? 'PASS' : 'FAIL') + ': ' + msg); if (!c) process.exitCode = 1; };
(async () => {
  await new Promise((r) => setTimeout(r, 800));
  if (!init || !st) fail('no init/state');
  ok(init.map.length === init.w * init.h, `map ${init.w}x${init.h}`);
  ok(st.p.length >= 1, 'player visible in state');
  ok(st.me.hp > 0 && inv && inv.inv.length >= 1, 'starting hp and potions');
  // duplicate name rejected
  const ws2 = new WebSocket(url); let err = null; ws2.on('open', () => ws2.send(JSON.stringify({ t: 'join', name }))); ws2.on('message', (r) => { const m = JSON.parse(r); if (m.t === 'err') err = m; });
  await new Promise((r) => setTimeout(r, 400)); ok(!!err, 'duplicate name rejected'); ws2.close();
  // click-move
  const x0 = st.me.x, y0 = st.me.y; send({ t: 'move', x: x0 + 8, y: y0 }); await new Promise((r) => setTimeout(r, 1500));
  ok(Math.hypot(st.me.x - x0, st.me.y - y0) > 3, `moved ${Math.hypot(st.me.x - x0, st.me.y - y0).toFixed(1)} tiles`);
  // hunt: head to nearest monster by walking toward far monsters, attack, use skills
  startXp = st.me.xp + (st.me.lvl - 1) * 1e6; const t0 = Date.now(); let sawMon = false, gotLoot = false;
  while (Date.now() - t0 < 90000 && !killed) {
    await new Promise((r) => setTimeout(r, 200));
    const mons = st.m; if (mons.length) sawMon = true;
    if (!mons.length) { send({ t: 'move', x: st.me.x + 6 * (Math.random() - .3), y: st.me.y + 6 * (Math.random() - .3) }); continue; }
    mons.sort((a, b) => Math.hypot(a.x - st.me.x, a.y - st.me.y) - Math.hypot(b.x - st.me.x, b.y - st.me.y));
    const tg = mons[0];
    if (Date.now() - lastAtk > 400) { lastAtk = Date.now(); send({ t: 'attack', id: tg.id }); send({ t: 'skill', n: 1, x: tg.x, y: tg.y }); if (Math.hypot(tg.x - st.me.x, tg.y - st.me.y) < 3) send({ t: 'skill', n: 3, x: tg.x, y: tg.y }); }
    if (st.me.hp < 30) send({ t: 'potion', kind: 'hp' });
    if (st.d.length) { const d = st.d[0]; if (Math.hypot(d.x - st.me.x, d.y - st.me.y) < 8) { send({ t: 'pickup', id: d.id }); gotLoot = true; } }
    if (st.me.xp + (st.me.lvl - 1) * 1e6 > startXp) killed = true;
  }
  ok(sawMon, 'monsters visible near the player'); ok(killed, 'killed a monster and gained XP (lvl ' + st.me.lvl + ', xp ' + st.me.xp + ')');
  await new Promise((r) => setTimeout(r, 1500));
  ok(st.d.length > 0 || inv.gold > 0 || inv.inv.length > 2, 'loot dropped (drops/gold/inventory)');
  send({ t: 'chat', text: 'hello' }); ws.close(); await new Promise((r) => setTimeout(r, 300));
  console.log(process.exitCode ? 'SMOKE TEST FAILED' : 'SMOKE TEST PASSED'); process.exit(process.exitCode || 0);
})();
