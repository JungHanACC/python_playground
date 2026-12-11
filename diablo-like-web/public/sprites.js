'use strict';
// Procedurally generated pixel-art sprites (no external image assets).
const Sprites = (() => {
  const OUT = '#0b0806';
  function mk(w, h, draw) { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); g.imageSmoothingEnabled = false; draw(g, w, h); return c; }
  const px = (g, x, y, w, h, col) => { g.fillStyle = col; g.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h)); };
  function outline(src, col = OUT) {
    const w = src.width, h = src.height, sg = src.getContext('2d'), d = sg.getImageData(0, 0, w, h).data;
    const o = sg.createImageData(w, h), od = o.data;
    const a = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? 0 : d[(y * w + x) * 4 + 3];
    const r = parseInt(col.slice(1, 3), 16), g2 = parseInt(col.slice(3, 5), 16), b = parseInt(col.slice(5, 7), 16);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (d[i + 3] > 0) { od[i] = d[i]; od[i + 1] = d[i + 1]; od[i + 2] = d[i + 2]; od[i + 3] = 255; }
      else if (a(x - 1, y) || a(x + 1, y) || a(x, y - 1) || a(x, y + 1)) { od[i] = r; od[i + 1] = g2; od[i + 2] = b; od[i + 3] = 255; }
    }
    sg.putImageData(o, 0, 0); return src;
  }
  function scale(src, k) { return mk(src.width * k, src.height * k, (g, w, h) => g.drawImage(src, 0, 0, w, h)); }
  function hsl(h, s, l) { return `hsl(${h},${s}%,${l}%)`; }
  const sword = (g, bob, atk, col = '#c9ced6') => {
    if (atk) { for (let i = 0; i < 9; i++) px(g, 19 + i, 6 + bob + i, 2, 2, col); px(g, 18, 5 + bob, 3, 2, '#6b4a2a'); }
    else { px(g, 20, 5 + bob, 2, 11, col); px(g, 19, 15 + bob, 4, 2, '#6b4a2a'); }
  };

  // ---- characters (face right; drawn flipped for left). frame: 0 idle, 1/2 walk, 3 attack ----
  const RC = { normal: '#8a8f99', magic: '#7f9fff', rare: '#ffe066', unique: '#ff9a2a' };
  function human(hue, wrare, arare, hrare, frame) {
    return outline(mk(32, 32, (g) => {
      const bob = (frame === 1 || frame === 2) ? -1 : 0, lu = frame === 1 ? 2 : 0, ru = frame === 2 ? 2 : 0;
      const tunic = arare === 'unique' ? hsl(28, 80, 45) : arare === 'rare' ? hsl(45, 65, 42) : arare === 'magic' ? hsl(225, 50, 44) : arare === 'normal' ? hsl(hue, 20, 36) : hsl(hue, 45, 38), cape = hsl(hue, 55, 24);
      px(g, 6, 11 + bob, 3, 11, cape);
      px(g, 9, 21, 3, 9 - lu, '#3b3550'); px(g, 9, 28 - lu, 3, 2, '#2a1c12');
      px(g, 13, 21, 3, 9 - ru, '#4a4465'); px(g, 13, 28 - ru, 3, 2, '#2a1c12');
      px(g, 8, 11 + bob, 10, 10, tunic); px(g, 8, 18 + bob, 10, 1, '#2b1d10'); px(g, 12, 12 + bob, 2, 6, hsl(hue, 45, 48));
      px(g, 7, 12 + bob, 2, 7, hsl(hue, 40, 30)); px(g, 18, 12 + bob, 2, 7, hsl(hue, 40, 34)); px(g, 18, 18 + bob, 2, 2, '#e0b48a');
      px(g, 10, 4 + bob, 7, 7, '#e0b48a'); px(g, 10, 3 + bob, 7, 3, '#5a3a22'); px(g, 9, 4 + bob, 1, 5, '#5a3a22'); px(g, 15, 7 + bob, 1, 1, '#1a1a1a');
      if (hrare) { px(g, 10, 1 + bob, 7, 3, RC[hrare] || '#8a8f99'); px(g, 9, 3 + bob, 1, 3, RC[hrare] || '#8a8f99'); if (hrare !== 'normal') px(g, 12, 0 + bob, 3, 1, RC[hrare]); }
      if (arare && arare !== 'normal') { px(g, 6, 11 + bob, 3, 3, RC[arare]); px(g, 17, 11 + bob, 3, 3, RC[arare]); }
      const wc = wrare === 'rare' ? '#ffe9a0' : wrare === 'magic' ? '#9fb4ff' : '#c9ced6';
      sword(g, bob, frame === 3, wc);
    }));
  }
  function skeleton(frame, boss, archer) {
    const base = outline(mk(32, 32, (g) => {
      const bob = (frame === 1 || frame === 2) ? -1 : 0, lu = frame === 1 ? 2 : 0, ru = frame === 2 ? 2 : 0;
      const bone = '#d9d5c0', sh = '#9d9a88', dk = '#2a2724';
      px(g, 10, 21, 2, 9 - lu, bone); px(g, 14, 21, 2, 9 - ru, bone); px(g, 9, 29 - lu, 4, 1, sh); px(g, 13, 29 - ru, 4, 1, sh);
      px(g, 9, 11 + bob, 9, 9, sh); for (let i = 0; i < 4; i++) px(g, 9, 12 + bob + i * 2, 9, 1, bone); px(g, 13, 11 + bob, 1, 10, bone);
      px(g, 8, 12 + bob, 1, 8, bone); px(g, 18, 12 + bob, 1, 8, bone);
      px(g, 10, 3 + bob, 7, 7, bone); px(g, 11, 9 + bob, 5, 2, sh);
      const eye = boss ? '#ff3b2a' : dk; px(g, 13, 5 + bob, 2, 2, eye); px(g, 11, 5 + bob, 2, 2, eye); px(g, 12, 8 + bob, 3, 1, dk);
      if (boss) { px(g, 10, 1 + bob, 7, 2, '#e0b020'); px(g, 10, 0 + bob, 1, 1, '#e0b020'); px(g, 13, 0 + bob, 1, 1, '#e0b020'); px(g, 16, 0 + bob, 1, 1, '#e0b020'); }
      if (archer) { px(g, 9, 11 + bob, 9, 3, '#4a6a3a'); px(g, 9, 3 + bob, 7, 2, '#4a6a3a'); for (let i = 0; i < 12; i++) { const bx = 20 + Math.round(Math.sin(i / 11 * Math.PI) * 3); px(g, bx, 6 + bob + i, 1, 1, '#8a5a2a'); } px(g, 20, 6 + bob, 1, 12, '#d8d0b0'); if (frame === 3) px(g, 14, 12 + bob, 8, 1, '#c9ced6'); }
      else sword(g, bob, frame === 3, '#8a6a4a');
    }));
    return boss ? outline(scale(base, 2)) : base;
  }
  function necro(frame) {
    return outline(mk(32, 34, (g) => {
      const bob = (frame === 1 || frame === 2) ? -1 : 0;
      px(g, 8, 12 + bob, 12, 20, '#3a1f5a'); px(g, 8, 28, 12, 4, '#2a1442'); px(g, 12, 12 + bob, 4, 18, '#5a2f8a'); px(g, 7, 14 + bob, 2, 8, '#2f1850'); px(g, 19, 14 + bob, 2, 8, '#2f1850');
      px(g, 10, 3 + bob, 9, 9, '#2a1442'); px(g, 11, 5 + bob, 7, 6, '#d9d5c0'); px(g, 12, 7 + bob, 2, 2, '#9cff6a'); px(g, 15, 7 + bob, 2, 2, '#9cff6a');
      px(g, 22, 4 + bob, 2, 26, '#5a3a1a'); px(g, 20, 2 + bob, 6, 4, '#9cff6a'); px(g, 21, 3 + bob, 4, 2, '#e8ffd0');
      if (frame === 3) px(g, 26, 6 + bob, 4, 4, '#9cff6a');
    }));
  }
  function zombie(frame) {
    return outline(mk(32, 32, (g) => {
      const bob = (frame === 1 || frame === 2) ? -1 : 0, lu = frame === 1 ? 2 : 0, ru = frame === 2 ? 2 : 0;
      px(g, 9, 21, 3, 9 - lu, '#4a4a3a'); px(g, 14, 21, 3, 9 - ru, '#3d3d30');
      px(g, 8, 11 + bob, 10, 11, '#59623f'); px(g, 8, 17 + bob, 10, 3, '#3b3b2c'); px(g, 10, 13 + bob, 2, 2, '#7a2a2a');
      px(g, 12, 3 + bob, 8, 8, '#7e9a5a'); px(g, 17, 6 + bob, 2, 2, '#ffe05a'); px(g, 15, 9 + bob, 4, 1, '#3a2a2a');
      px(g, 18, 12 + bob + (frame === 3 ? -2 : 0), 9, 3, '#7e9a5a'); px(g, 7, 13 + bob, 2, 6, '#6d8a4c');
    }));
  }
  function fallen(frame) {
    return outline(mk(24, 26, (g) => {
      const bob = (frame === 1 || frame === 2) ? -1 : 0, lu = frame === 1 ? 2 : 0, ru = frame === 2 ? 2 : 0;
      px(g, 7, 17, 2, 8 - lu, '#7c2a1e'); px(g, 11, 17, 2, 8 - ru, '#7c2a1e');
      px(g, 6, 9 + bob, 8, 9, '#b23a28'); px(g, 5, 10 + bob, 1, 6, '#8e2a1c'); px(g, 14, 10 + bob, 2, 6, '#8e2a1c');
      px(g, 7, 3 + bob, 7, 6, '#c24a34'); px(g, 7, 1 + bob, 1, 3, '#e8d9b0'); px(g, 13, 1 + bob, 1, 3, '#e8d9b0');
      px(g, 11, 5 + bob, 2, 2, '#ffe14a'); px(g, 8, 5 + bob, 2, 2, '#ffe14a');
      if (frame === 3) { for (let i = 0; i < 6; i++) px(g, 15 + i, 8 + bob + i, 1, 2, '#c9ced6'); } else px(g, 17, 6 + bob, 1, 8, '#c9ced6');
    }));
  }
  function demon(frame) {
    return outline(mk(44, 46, (g) => {
      const bob = (frame === 1 || frame === 2) ? -1 : 0, lu = frame === 1 ? 3 : 0, ru = frame === 2 ? 3 : 0;
      for (let i = 0; i < 12; i++) { px(g, 4 + i, 8 + bob + i, 3, 2, '#3a0e12'); px(g, 33 - i * 0 + 0, 0, 0, 0, '#000'); }
      px(g, 4, 6 + bob, 4, 14, '#4a1216');
      px(g, 13, 28, 5, 16 - lu, '#5a1414'); px(g, 21, 28, 5, 16 - ru, '#4a1010'); px(g, 12, 42 - lu, 7, 3, '#1c0a0a'); px(g, 20, 42 - ru, 7, 3, '#1c0a0a');
      px(g, 10, 14 + bob, 18, 16, '#8a1f1f'); px(g, 12, 16 + bob, 14, 3, '#b8302a'); px(g, 12, 21 + bob, 14, 3, '#a02828'); px(g, 18, 14 + bob, 2, 15, '#6a1414');
      px(g, 7, 15 + bob, 4, 12, '#7a1818'); px(g, 28, 15 + bob, 5, 12, '#7a1818'); px(g, 30, 26 + bob, 6, 3, '#e8d9b0');
      px(g, 14, 4 + bob, 12, 11, '#a62424'); px(g, 12, 0 + bob, 3, 7, '#e8d9b0'); px(g, 25, 0 + bob, 3, 7, '#e8d9b0'); px(g, 15, 1 + bob, 1, 3, '#e8d9b0'); px(g, 24, 1 + bob, 1, 3, '#e8d9b0');
      px(g, 22, 8 + bob, 3, 3, '#ffd23a'); px(g, 16, 8 + bob, 3, 3, '#ffd23a'); px(g, 17, 12 + bob, 7, 2, '#2a0808');
      if (frame === 3) px(g, 32, 10 + bob, 10, 4, '#e8d9b0');
    }));
  }
  const makeSet = (fn) => [0, 1, 2, 3].map((f) => fn(f));
  const cache = { human: {}, skeleton: makeSet((f) => skeleton(f, false)), archer: makeSet((f) => skeleton(f, false, true)), necro: makeSet(necro), zombie: makeSet(zombie), fallen: makeSet(fallen), demon: makeSet(demon), boss: makeSet((f) => skeleton(f, true)) };
  const tint = (cv, col) => { const c = document.createElement('canvas'); c.width = cv.width; c.height = cv.height; const g = c.getContext('2d'); g.imageSmoothingEnabled = false; g.drawImage(cv, 0, 0); g.globalCompositeOperation = 'source-atop'; g.fillStyle = col; g.fillRect(0, 0, c.width, c.height); return c; };
  cache.wraith = cache.skeleton.map((cv) => { const t = tint(cv, 'rgba(90,150,255,0.6)'); const c = document.createElement('canvas'); c.width = t.width; c.height = t.height; const g = c.getContext('2d'); g.globalAlpha = 0.8; g.drawImage(t, 0, 0); return c; });
  cache.goblin = cache.fallen.map((cv) => tint(cv, 'rgba(255,205,40,0.65)'));
  cache.spider = cache.fallen.map((cv) => tint(cv, 'rgba(90,200,60,0.6)'));
  cache.imp = cache.fallen.map((cv) => tint(cv, 'rgba(190,60,230,0.55)'));
  cache.ogre = cache.zombie.map((cv) => tint(cv, 'rgba(210,120,40,0.5)'));
  cache.boss2 = cache.boss.map((cv) => tint(cv, 'rgba(150,40,220,0.55)'));
  cache.boss4 = cache.boss.map((cv) => tint(cv, 'rgba(230,110,30,0.6)'));
  cache.boss3 = cache.boss.map((cv) => tint(cv, 'rgba(90,200,255,0.6)'));
  function humanFrames(hue, w, a = '', h = '') { const k = hue + '|' + w + '|' + a + '|' + h; return cache.human[k] || (cache.human[k] = makeSet((f) => human(hue, w, a, h, f))); }

  // ---- terrain ----
  function hash(x, y) { let h = (x * 374761393 + y * 668265263) ^ 0x5bd1e995; h = (h ^ (h >>> 13)) * 1274126177; return ((h ^ (h >>> 16)) >>> 0); }
  function diamond(base, speck, variantSeed, brick) {
    return mk(32, 16, (g) => {
      for (let y = 0; y < 16; y++) {
        const hw = y < 8 ? (y + 1) * 2 : (16 - y) * 2;
        for (let x = 16 - hw; x < 16 + hw; x++) {
          const hh = hash(x + variantSeed * 31, y + variantSeed * 17);
          let col = base[hh % base.length];
          if (hh % 11 === 0) col = speck;
          if (brick && ((y + (x >> 3)) % 4 === 0 || x % 8 === 0 && y % 4 === 1)) col = brick;
          px(g, x, y, 1, 1, col);
        }
      }
    });
  }
  const ground = {
    town: [0, 1, 2].map((v) => diamond(['#6d665a', '#736c60', '#686154'], '#8a8272', v, '#4f493f')),
    grass: [0, 1, 2].map((v) => diamond(['#26391f', '#2b4022', '#223319'], '#3d5a2c', v)),
    dirt: [0, 1, 2].map((v) => diamond(['#4a3a28', '#51402c', '#443523'], '#6a5338', v)),
    ash: [0, 1, 2].map((v) => diamond(['#3a2a2c', '#40302f', '#33262a'], '#6a2a22', v)),
    hell: [0, 1, 2].map((v) => diamond(['#3a1210', '#431614', '#32100e'], '#d8501a', v)),
    ice: [0, 1, 2].map((v) => diamond(['#8fa8bc', '#9ab2c6', '#839cb2'], '#d6e8f5', v)),
  };
  const tree = [0, 1, 2].map((v) => outline(mk(36, 48, (g) => {
    px(g, 16, 30, 4, 16, '#3a2415'); px(g, 15, 42, 6, 3, '#2a190e');
    const cols = ['#173018', '#1d3a1c', '#23471f'];
    for (let i = 0; i < 40; i++) { const hh = hash(i, v + 5), cx = 6 + (hh % 24), cy = 4 + ((hh >> 5) % 28), r = 3 + ((hh >> 9) % 4); px(g, cx - r / 2, cy - r / 2, r, r, cols[(hh >> 12) % 3]); }
    px(g, 12, 14, 8, 8, '#1d3a1c');
  })));
  const rock = [0, 1].map((v) => outline(mk(36, 30, (g) => {
    const cols = ['#4b4a50', '#5a5960', '#3d3c42'];
    for (let y = 8; y < 28; y++) { const hw = 14 - Math.abs(y - 18) * 0.5 - (y < 12 ? 6 - (y - 8) * 1.5 : 0); for (let x = 18 - hw; x < 18 + hw; x++) px(g, x, y, 1, 1, cols[hash(x + v * 9, y) % 3]); }
    px(g, 10, 12, 8, 2, '#76757e');
  })));
  const decor = {
    tuft: [0, 1].map((v) => outline(mk(12, 10, (g) => { for (let i = 0; i < 5; i++) px(g, 2 + i * 2, 2 + (i + v) % 3, 1, 6 - (i + v) % 3, i % 2 ? '#3f6a2e' : '#2f5223'); }), '#0f1a0a')),
    bones: [outline(mk(14, 8, (g) => { px(g, 2, 3, 9, 2, '#d9d5c0'); px(g, 1, 2, 2, 2, '#d9d5c0'); px(g, 10, 4, 2, 2, '#d9d5c0'); px(g, 5, 1, 4, 3, '#cfc9b0'); px(g, 6, 2, 1, 1, '#2a2724'); px(g, 8, 2, 1, 1, '#2a2724'); }))],
    pebbles: [outline(mk(12, 6, (g) => { px(g, 1, 2, 4, 3, '#6a6870'); px(g, 6, 1, 5, 4, '#58565e'); px(g, 3, 1, 2, 1, '#8a8890'); }))],
    shroom: [outline(mk(10, 10, (g) => { px(g, 4, 5, 2, 4, '#d8cfb0'); px(g, 2, 2, 6, 4, '#b02a2a'); px(g, 3, 3, 1, 1, '#fff'); px(g, 6, 4, 1, 1, '#fff'); }))],
    blood: [outline(mk(16, 8, (g) => { px(g, 3, 3, 9, 3, '#6a0f12'); px(g, 5, 2, 5, 5, '#7a1418'); px(g, 1, 4, 3, 1, '#5a0c10'); }), '#2a0507')],
    crack: [mk(18, 8, (g) => { px(g, 2, 3, 3, 1, '#1b1410'); px(g, 5, 4, 4, 1, '#1b1410'); px(g, 9, 3, 3, 1, '#1b1410'); px(g, 12, 4, 3, 1, '#1b1410'); })],
  };
  const dropIcons = {};
  function dropIcon(kind, rarity) {
    const k = kind + rarity; if (dropIcons[k]) return dropIcons[k];
    const col = rarity === 'unique' ? '#ff9a2a' : rarity === 'rare' ? '#ffe066' : rarity === 'magic' ? '#6f8fff' : '#cfcfcf';
    return dropIcons[k] = outline(mk(14, 14, (g) => {
      if (kind === 'gold') { px(g, 3, 8, 8, 3, '#b8860b'); px(g, 4, 6, 6, 3, '#ffd24a'); px(g, 5, 4, 4, 3, '#ffe88a'); }
      else if (kind === 'potion-hp' || kind === 'potion-mp') { const c = kind === 'potion-hp' ? '#d83a3a' : '#3a6ad8'; px(g, 5, 2, 4, 3, '#8a6a4a'); px(g, 3, 5, 8, 7, c); px(g, 4, 6, 2, 3, '#ffffff66'); }
      else { px(g, 2, 4, 10, 8, col); px(g, 3, 5, 8, 6, '#00000044'); px(g, 4, 5, 3, 2, '#ffffffaa'); }
    }));
  }
  return { decor, mk, px, outline, humanFrames, mon: cache, ground, tree, rock, dropIcon, hash };
})();
