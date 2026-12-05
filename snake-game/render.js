/* ==========================================================================
   ¹²ßñàké — renderer.  Pure drawing, no game rules.

   What you see
     • four procedural biomes (jungle · desert · frost · volcanic): value-noise ground,
       hand-scattered grass blades, leaves, pebbles, sand ripples, ice, lava cracks,
       dappled light, sun glow and a vignette — all baked once per biome/size
     • amethyst crystal walls: bevelled, faceted blocks with cast shadows and a glowing,
       breathing inner edge (the "poison" cue)
     • glossy 3-D capsule pills with a contact shadow and a pulsing halo
     • scaled, slithering snakes in six skins (patterns, slit eyes, tongue flick)
     • floating ambience per biome (fireflies / dust / snow / embers)

   Performance
     • three quality tiers (high · medium · low): canvas resolution cap, detail
       density, scale mesh, shadows, particles. game.js switches them automatically.
     • ground + walls are cached per biome; per frame only a blit + the moving parts
     • snake paths are re-sampled at a length-aware step and reuse Path2D objects
   ========================================================================== */
(function (root) {
  'use strict';

  const Rules = root.SnakeRules;
  const GRID = Rules.GRID;
  const TAU = Math.PI * 2;

  /* ---------- quality tiers ---------- */

  const TIERS = {
    high: { maxPx: 4096, dpr: 4, particles: 26, mesh: true, softShadow: true, detail: 1, samples: 3200, tex: 256 },
    medium: { maxPx: 2048, dpr: 2, particles: 12, mesh: true, softShadow: false, detail: 0.6, samples: 1800, tex: 192 },
    low: { maxPx: 1024, dpr: 1.5, particles: 0, mesh: false, softShadow: false, detail: 0.3, samples: 900, tex: 128 },
  };
  const TIER_ORDER = ['high', 'medium', 'low'];

  /* ---------- module state ---------- */

  let canvas = null;
  let ctx = null;
  let cell = 20;
  let tierName = 'high';
  let biomeId = 'jungle';
  let bg = null;
  let sized = false; // true once the canvas has been given a real size (the board is hidden behind the lobby until then)
  let innerPath = null;
  const bgCache = new Map();
  const stats = { bgMs: 0, bgBuilds: 0 };
  const sprites = {};

  const tier = () => TIERS[tierName];

  /* ---------- small helpers ---------- */

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth01 = (t) => {
    const k = clamp(t, 0, 1);
    return k * k * (3 - 2 * k);
  };
  const smoothstep = smooth01;

  function mulberry(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hash2(x, y, s) {
    let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(s, 1274126177)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  function vnoise(x, y, s) {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const xf = x - xi;
    const yf = y - yi;
    const u = xf * xf * (3 - 2 * xf);
    const v = yf * yf * (3 - 2 * yf);
    const a = hash2(xi, yi, s);
    const b = hash2(xi + 1, yi, s);
    const c = hash2(xi, yi + 1, s);
    const d = hash2(xi + 1, yi + 1, s);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }

  function fbm(x, y, s, oct) {
    let amp = 0.5;
    let f = 1;
    let sum = 0;
    let norm = 0;
    for (let i = 0; i < oct; i++) {
      sum += amp * vnoise(x * f, y * f, s + i * 17);
      norm += amp;
      amp *= 0.5;
      f *= 2;
    }
    return sum / norm;
  }

  function hex2rgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  const rgb = (c, k) => `rgb(${clamp(Math.round(c[0] * k), 0, 255)},${clamp(Math.round(c[1] * k), 0, 255)},${clamp(Math.round(c[2] * k), 0, 255)})`;

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  function roundRectPath(g, x, y, w, h, r) {
    if (typeof g.roundRect === 'function') {
      g.roundRect(x, y, w, h, r);
      return;
    }
    const rr = Math.min(r, w / 2, h / 2);
    g.moveTo(x + rr, y);
    g.arcTo(x + w, y, x + w, y + h, rr);
    g.arcTo(x + w, y + h, x, y + h, rr);
    g.arcTo(x, y + h, x, y, rr);
    g.arcTo(x, y, x + w, y, rr);
    g.closePath();
  }

  /* ==========================================================================
     Biomes
     ========================================================================== */

  const PAL = {
    jungle: {
      ground: ['#1a2c14', '#2b4520', '#3d5f29', '#557a35'],
      soil: [72, 52, 32],
      shade: 0.5, shadeColor: [3, 12, 5], shadeScale: 4.6,
      sun: 'rgba(255,240,175,0.17)', vignette: 0.5,
      amb: 'firefly', ambRgb: '255,236,140',
    },
    desert: {
      ground: ['#977644', '#b5915a', '#ceab72', '#e3c78f'],
      soil: [140, 100, 56],
      shade: 0.2, shadeColor: [70, 36, 10], shadeScale: 3,
      sun: 'rgba(255,226,160,0.24)', vignette: 0.38,
      amb: 'dust', ambRgb: '236,206,150',
    },
    frost: {
      ground: ['#8aa2ba', '#b0c4d7', '#d4e0ec', '#f0f6fb'],
      soil: [120, 140, 165],
      shade: 0.26, shadeColor: [18, 38, 84], shadeScale: 3.4,
      sun: 'rgba(205,232,255,0.26)', vignette: 0.42,
      amb: 'snow', ambRgb: '255,255,255',
    },
    volcanic: {
      ground: ['#0d0909', '#190f0d', '#291a14', '#3b2a20'],
      soil: [60, 40, 30],
      shade: 0.42, shadeColor: [0, 0, 0], shadeScale: 3.8,
      sun: 'rgba(255,110,50,0.16)', vignette: 0.62,
      amb: 'ember', ambRgb: '255,150,60',
    },
  };

  /** Value-noise ground colour map, scaled up with smoothing later. */
  function buildGround(pal, N, seed, biome) {
    const cv = makeCanvas(N, N);
    const g = cv.getContext('2d');
    const img = g.createImageData(N, N);
    const d = img.data;
    const stops = pal.ground.map(hex2rgb);
    const last = stops.length - 1;
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const u = x / N;
        const v = y / N;
        const n = fbm(u * 5, v * 5, seed, 5);
        let t = clamp((n - 0.27) / 0.46, 0, 1);
        if (biome === 'desert') t = clamp(t + 0.11 * Math.sin((u * 46 + v * 18 + n * 14) * 1.2), 0, 1);
        const grain = vnoise(u * 110, v * 110, seed + 3) - 0.5;
        const p = t * last;
        const i = Math.min(last - 1, p | 0);
        const f = p - i;
        let r = lerp(stops[i][0], stops[i + 1][0], f);
        let gg = lerp(stops[i][1], stops[i + 1][1], f);
        let b = lerp(stops[i][2], stops[i + 1][2], f);
        if (biome === 'jungle' || biome === 'volcanic') {
          // bare soil / ash patches
          const m = smoothstep((fbm(u * 3.2 + 9, v * 3.2 + 4, seed + 7, 3) - 0.6) / 0.14) * 0.5;
          r = lerp(r, pal.soil[0], m);
          gg = lerp(gg, pal.soil[1], m);
          b = lerp(b, pal.soil[2], m);
        }
        const k = grain * 26;
        const o = (y * N + x) * 4;
        d[o] = clamp(r + k, 0, 255);
        d[o + 1] = clamp(gg + k, 0, 255);
        d[o + 2] = clamp(b + k, 0, 255);
        d[o + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    return cv;
  }

  /* ----- scatter helpers (all draw into the baked ground) ----- */

  function scatterPatches(g, rnd, n, size, c, tones) {
    for (let i = 0; i < n; i++) {
      const x = c + rnd() * (size - 2 * c);
      const y = c + rnd() * (size - 2 * c);
      const r = c * (0.35 + rnd() * 1.2);
      const t = tones[(rnd() * tones.length) | 0];
      const gr = g.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, t);
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr;
      g.fillRect(x - r, y - r, r * 2, r * 2);
    }
  }

  function drawBlades(g, rnd, n, size, c, cols, len0, len1) {
    const buckets = cols.map(() => new Path2D());
    for (let i = 0; i < n; i++) {
      const x = c + rnd() * (size - 2 * c);
      const y = c + rnd() * (size - 2 * c);
      const a = -Math.PI / 2 + (rnd() - 0.5) * 1.5;
      const L = c * (len0 + rnd() * (len1 - len0));
      const bend = (rnd() - 0.5) * L * 0.5;
      const p = buckets[(rnd() * cols.length) | 0];
      p.moveTo(x, y);
      p.quadraticCurveTo(x + Math.cos(a) * L * 0.5 + bend, y + Math.sin(a) * L * 0.5, x + Math.cos(a) * L, y + Math.sin(a) * L);
    }
    g.lineCap = 'round';
    g.lineWidth = Math.max(1, c * 0.022);
    cols.forEach((col, i) => {
      g.strokeStyle = col;
      g.stroke(buckets[i]);
    });
  }

  function drawPebbles(g, rnd, n, size, c, tone, snowCap) {
    for (let i = 0; i < n; i++) {
      const x = c * 1.1 + rnd() * (size - 2.2 * c);
      const y = c * 1.1 + rnd() * (size - 2.2 * c);
      const rx = c * (0.05 + rnd() * 0.12);
      const ry = rx * (0.6 + rnd() * 0.3);
      const a = rnd() * Math.PI;
      const k = 0.72 + rnd() * 0.55;
      g.fillStyle = 'rgba(0,0,0,0.33)';
      g.beginPath();
      g.ellipse(x + rx * 0.42, y + ry * 0.58, rx * 1.05, ry * 0.9, a, 0, TAU);
      g.fill();
      const gr = g.createRadialGradient(x - rx * 0.35, y - ry * 0.45, rx * 0.1, x, y, rx * 1.15);
      gr.addColorStop(0, rgb(tone, k * 1.4));
      gr.addColorStop(0.6, rgb(tone, k));
      gr.addColorStop(1, rgb(tone, k * 0.5));
      g.fillStyle = gr;
      g.beginPath();
      g.ellipse(x, y, rx, ry, a, 0, TAU);
      g.fill();
      g.fillStyle = snowCap ? 'rgba(255,255,255,0.8)' : 'rgba(255,255,255,0.25)';
      g.beginPath();
      g.ellipse(x - rx * 0.25, y - ry * 0.4, rx * 0.5, ry * 0.3, a, 0, TAU);
      g.fill();
    }
  }

  function drawLeaves(g, rnd, n, size, c, cols) {
    for (let i = 0; i < n; i++) {
      const x = c + rnd() * (size - 2 * c);
      const y = c + rnd() * (size - 2 * c);
      const L = c * (0.16 + rnd() * 0.14);
      const W = L * 0.5;
      g.save();
      g.translate(x, y);
      g.rotate(rnd() * TAU);
      g.fillStyle = 'rgba(0,0,0,0.28)';
      g.beginPath();
      g.moveTo(-L + L * 0.1, L * 0.14);
      g.quadraticCurveTo(L * 0.1, -W + L * 0.14, L + L * 0.1, L * 0.14);
      g.quadraticCurveTo(L * 0.1, W + L * 0.14, -L + L * 0.1, L * 0.14);
      g.fill();
      g.fillStyle = cols[(rnd() * cols.length) | 0];
      g.beginPath();
      g.moveTo(-L, 0);
      g.quadraticCurveTo(0, -W * 1.1, L, 0);
      g.quadraticCurveTo(0, W * 1.1, -L, 0);
      g.fill();
      g.strokeStyle = 'rgba(0,0,0,0.3)';
      g.lineWidth = Math.max(0.7, c * 0.01);
      g.beginPath();
      g.moveTo(-L, 0);
      g.lineTo(L, 0);
      g.stroke();
      g.restore();
    }
  }

  function drawTwigs(g, rnd, n, size, c) {
    g.lineCap = 'round';
    for (let i = 0; i < n; i++) {
      const x = c + rnd() * (size - 2 * c);
      const y = c + rnd() * (size - 2 * c);
      const a = rnd() * TAU;
      const L = c * (0.3 + rnd() * 0.4);
      const ex = x + Math.cos(a) * L;
      const ey = y + Math.sin(a) * L;
      g.strokeStyle = 'rgba(0,0,0,0.3)';
      g.lineWidth = Math.max(1.4, c * 0.04);
      g.beginPath();
      g.moveTo(x + 1, y + c * 0.03);
      g.lineTo(ex + 1, ey + c * 0.03);
      g.stroke();
      g.strokeStyle = '#5a4126';
      g.lineWidth = Math.max(1, c * 0.028);
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(ex, ey);
      g.moveTo(x + Math.cos(a) * L * 0.5, y + Math.sin(a) * L * 0.5);
      g.lineTo(x + Math.cos(a + 0.7) * L * 0.8, y + Math.sin(a + 0.7) * L * 0.8);
      g.stroke();
    }
  }

  function drawFlowers(g, rnd, n, size, c) {
    const cols = ['#fff6d8', '#ffe27a', '#f6b7d2'];
    for (let i = 0; i < n; i++) {
      const x = c + rnd() * (size - 2 * c);
      const y = c + rnd() * (size - 2 * c);
      const r = c * (0.03 + rnd() * 0.03);
      g.fillStyle = cols[(rnd() * cols.length) | 0];
      for (let k = 0; k < 5; k++) {
        g.beginPath();
        g.arc(x + Math.cos((k / 5) * TAU) * r * 1.2, y + Math.sin((k / 5) * TAU) * r * 1.2, r, 0, TAU);
        g.fill();
      }
      g.fillStyle = '#d8a21a';
      g.beginPath();
      g.arc(x, y, r * 0.8, 0, TAU);
      g.fill();
    }
  }

  function drawRipples(g, rnd, n, size, c) {
    g.lineCap = 'round';
    for (let i = 0; i < n; i++) {
      const x0 = c + rnd() * (size - 2 * c) * 0.6;
      const y0 = c + rnd() * (size - 2 * c);
      const len = c * (2 + rnd() * 5);
      const amp = c * (0.05 + rnd() * 0.1);
      const f = 0.8 + rnd() * 1.2;
      const ph = rnd() * TAU;
      const dark = new Path2D();
      const light = new Path2D();
      for (let s = 0; s <= len; s += c * 0.25) {
        const y = y0 + Math.sin(s / c * f + ph) * amp + s * 0.12;
        if (s === 0) {
          dark.moveTo(x0 + s, y);
          light.moveTo(x0 + s, y - c * 0.05);
        } else {
          dark.lineTo(x0 + s, y);
          light.lineTo(x0 + s, y - c * 0.05);
        }
      }
      g.lineWidth = Math.max(1, c * 0.05);
      g.strokeStyle = 'rgba(110,70,25,0.2)';
      g.stroke(dark);
      g.lineWidth = Math.max(1, c * 0.035);
      g.strokeStyle = 'rgba(255,240,205,0.24)';
      g.stroke(light);
    }
  }

  function drawFlecks(g, rnd, n, size, c, lightCol, darkCol) {
    const light = new Path2D();
    const dark = new Path2D();
    const s = Math.max(1, c * 0.018);
    for (let i = 0; i < n; i++) {
      const x = c + rnd() * (size - 2 * c);
      const y = c + rnd() * (size - 2 * c);
      (rnd() < 0.5 ? light : dark).rect(x, y, s, s);
    }
    g.fillStyle = lightCol;
    g.fill(light);
    g.fillStyle = darkCol;
    g.fill(dark);
  }

  function drawTufts(g, rnd, n, size, c) {
    g.lineCap = 'round';
    g.lineWidth = Math.max(1, c * 0.02);
    for (let i = 0; i < n; i++) {
      const x = c * 1.2 + rnd() * (size - 2.4 * c);
      const y = c * 1.2 + rnd() * (size - 2.4 * c);
      g.strokeStyle = rnd() < 0.5 ? 'rgba(120,98,44,0.85)' : 'rgba(168,140,78,0.85)';
      g.beginPath();
      for (let k = 0; k < 9; k++) {
        const a = -Math.PI / 2 + (k - 4) * 0.28 + (rnd() - 0.5) * 0.2;
        const L = c * (0.18 + rnd() * 0.2);
        g.moveTo(x, y);
        g.quadraticCurveTo(x + Math.cos(a) * L * 0.5 + (rnd() - 0.5) * c * 0.06, y + Math.sin(a) * L * 0.5, x + Math.cos(a) * L, y + Math.sin(a) * L);
      }
      g.stroke();
    }
  }

  function drawIce(g, rnd, n, size, c) {
    for (let i = 0; i < n; i++) {
      const cx = c * 1.5 + rnd() * (size - 3 * c);
      const cy = c * 1.5 + rnd() * (size - 3 * c);
      const r = c * (0.5 + rnd() * 0.9);
      g.beginPath();
      const pts = 9;
      for (let k = 0; k < pts; k++) {
        const a = (k / pts) * TAU;
        const rr = r * (0.7 + rnd() * 0.5);
        const px = cx + Math.cos(a) * rr * 1.2;
        const py = cy + Math.sin(a) * rr * 0.85;
        if (k === 0) g.moveTo(px, py);
        else g.lineTo(px, py);
      }
      g.closePath();
      const gr = g.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
      gr.addColorStop(0, 'rgba(220,242,255,0.65)');
      gr.addColorStop(1, 'rgba(110,160,215,0.45)');
      g.fillStyle = gr;
      g.fill();
      g.strokeStyle = 'rgba(255,255,255,0.65)';
      g.lineWidth = Math.max(1, c * 0.02);
      g.stroke();
      g.strokeStyle = 'rgba(255,255,255,0.7)';
      g.lineWidth = Math.max(1, c * 0.035);
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(cx - r * 0.55, cy - r * 0.1);
      g.lineTo(cx - r * 0.1, cy - r * 0.42);
      g.stroke();
    }
  }

  function drawCracks(g, rnd, n, size, c) {
    const path = new Path2D();
    const walk = (x, y, a, steps) => {
      path.moveTo(x, y);
      for (let s = 0; s < steps; s++) {
        a += (rnd() - 0.5) * 1.1;
        const L = c * (0.3 + rnd() * 0.4);
        x += Math.cos(a) * L;
        y += Math.sin(a) * L;
        if (x < c || y < c || x > size - c || y > size - c) break;
        path.lineTo(x, y);
        if (rnd() < 0.14) walk(x, y, a + (rnd() < 0.5 ? 1 : -1) * 0.9, 3 + ((rnd() * 4) | 0));
        path.moveTo(x, y);
      }
    };
    for (let i = 0; i < n; i++) walk(c + rnd() * (size - 2 * c), c + rnd() * (size - 2 * c), rnd() * TAU, 8 + ((rnd() * 10) | 0));
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.strokeStyle = 'rgba(255,50,0,0.14)';
    g.lineWidth = c * 0.2;
    g.stroke(path);
    g.strokeStyle = 'rgba(255,100,10,0.5)';
    g.lineWidth = c * 0.075;
    g.stroke(path);
    g.strokeStyle = 'rgba(255,226,150,0.95)';
    g.lineWidth = Math.max(1, c * 0.026);
    g.stroke(path);
  }

  /** Soft dappled shade: low-res noise mask scaled up (canopy shadow, drifting cloud, ash haze). */
  function drawShade(g, size, pal, seed) {
    const M = 128;
    const cv = makeCanvas(M, M);
    const mg = cv.getContext('2d');
    const img = mg.createImageData(M, M);
    const d = img.data;
    for (let y = 0; y < M; y++) {
      for (let x = 0; x < M; x++) {
        const n = fbm((x / M) * pal.shadeScale, (y / M) * pal.shadeScale, seed + 31, 4);
        const o = (y * M + x) * 4;
        d[o] = pal.shadeColor[0];
        d[o + 1] = pal.shadeColor[1];
        d[o + 2] = pal.shadeColor[2];
        d[o + 3] = smoothstep((n - 0.46) / 0.3) * pal.shade * 255;
      }
    }
    mg.putImageData(img, 0, 0);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(cv, 0, 0, size, size);
  }

  /* ----- walls ----- */

  function drawWalls(g, size, c, rnd, pal) {
    // shadows the walls throw onto the field (light comes from the upper left,
    // so the top and left walls throw long ones)
    const field = (x, y, w, h, x2, y2, a) => {
      const gr = g.createLinearGradient(x, y, x2, y2);
      gr.addColorStop(0, `rgba(0,0,0,${a})`);
      gr.addColorStop(0.45, `rgba(0,0,0,${a * 0.38})`);
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr;
      g.fillRect(x, y, w, h);
    };
    field(c, c, size - 2 * c, c * 1.1, c, c * 2.1, 0.62); // under the top wall
    field(c, c, c * 1.1, size - 2 * c, c * 2.1, c, 0.55); // beside the left wall
    field(size - c, c, -c * 0.45, size - 2 * c, size - c * 1.45, c, 0.35); // right wall (short)
    field(c, size - c, size - 2 * c, -c * 0.45, c, size - c * 1.45, 0.3); // bottom wall (short)

    // frame outline (outer rounded rect minus inner)
    const frame = new Path2D();
    const outer = new Path2D();
    const inner = new Path2D();
    roundRectPath(outer, 0, 0, size, size, c * 0.96);
    roundRectPath(inner, c, c, size - c * 2, size - c * 2, c * 0.4);
    frame.addPath(outer);
    frame.addPath(inner);

    g.save();
    g.clip(frame, 'evenodd');
    const base = g.createLinearGradient(0, 0, size, size);
    base.addColorStop(0, '#6a3fd0');
    base.addColorStop(1, '#2a1070');
    g.fillStyle = base;
    g.fillRect(0, 0, size, size);

    const pad = c * 0.035;
    const lw = Math.max(1, c * 0.045);
    for (let i = 0; i < GRID; i++) {
      for (const [x, y] of [[i, 0], [i, GRID - 1], [0, i], [GRID - 1, i]]) {
        const px = x * c;
        const py = y * c;
        // crystal body: lit from the upper left
        const gr = g.createLinearGradient(px, py, px + c, py + c);
        const k = 0.9 + rnd() * 0.2;
        gr.addColorStop(0, rgb([176, 140, 255], k));
        gr.addColorStop(0.5, rgb([102, 60, 205], k));
        gr.addColorStop(1, rgb([38, 14, 98], k));
        g.fillStyle = gr;
        g.fillRect(px + pad, py + pad, c - pad * 2, c - pad * 2);
        // facets
        for (let f = 0; f < 3; f++) {
          const pts = [0, 1, 2].map(() => [px + rnd() * c, py + rnd() * c]);
          const lit = rnd() < 0.5;
          g.fillStyle = lit ? `rgba(240,228,255,${(0.05 + rnd() * 0.14).toFixed(3)})` : `rgba(12,0,44,${(0.1 + rnd() * 0.16).toFixed(3)})`;
          g.beginPath();
          g.moveTo(pts[0][0], pts[0][1]);
          g.lineTo(pts[1][0], pts[1][1]);
          g.lineTo(pts[2][0], pts[2][1]);
          g.closePath();
          g.fill();
        }
        // bevel: bright top/left, dark bottom/right
        g.lineCap = 'butt';
        g.lineWidth = lw;
        g.strokeStyle = 'rgba(236,222,255,0.55)';
        g.beginPath();
        g.moveTo(px + pad, py + c - pad);
        g.lineTo(px + pad, py + pad);
        g.lineTo(px + c - pad, py + pad);
        g.stroke();
        g.strokeStyle = 'rgba(14,2,46,0.7)';
        g.beginPath();
        g.moveTo(px + c - pad, py + pad);
        g.lineTo(px + c - pad, py + c - pad);
        g.lineTo(px + pad, py + c - pad);
        g.stroke();
        if (rnd() < 0.45) {
          g.strokeStyle = 'rgba(255,255,255,0.75)';
          g.lineWidth = Math.max(1, c * 0.03);
          g.lineCap = 'round';
          const gx = px + c * (0.18 + rnd() * 0.3);
          const gy = py + c * (0.16 + rnd() * 0.3);
          g.beginPath();
          g.moveTo(gx, gy);
          g.lineTo(gx + c * 0.16, gy - c * 0.08);
          g.stroke();
        }
      }
    }
    g.restore();

    // outer rim light
    g.strokeStyle = 'rgba(235,220,255,0.2)';
    g.lineWidth = Math.max(1, c * 0.05);
    g.beginPath();
    roundRectPath(g, c * 0.03, c * 0.03, size - c * 0.06, size - c * 0.06, c * 0.93);
    g.stroke();

    // glowing inner edge: this is what says "touch it and you lose a life"
    g.save();
    g.strokeStyle = 'rgba(205,192,255,0.72)';
    g.lineWidth = Math.max(1.5, c * 0.07);
    g.shadowColor = 'rgba(167,139,250,0.95)';
    g.shadowBlur = c * 0.7;
    g.beginPath();
    roundRectPath(g, c, c, size - c * 2, size - c * 2, c * 0.4);
    g.stroke();
    g.restore();
  }

  /* ----- one biome, start to finish ----- */

  function buildBackground(id, px) {
    const T = tier();
    const pal = PAL[id];
    const seed = { jungle: 7311, desert: 4129, frost: 9931, volcanic: 2207 }[id];
    const rnd = mulberry(seed);
    const c = px / GRID;
    const size = px;
    const cv = makeCanvas(size, size);
    const g = cv.getContext('2d');
    const det = T.detail;

    // 1. ground colour from layered noise
    const tex = buildGround(pal, T.tex, seed, id);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(tex, 0, 0, size, size);

    // faint cell checker: keeps the grid readable without looking like a board
    g.fillStyle = 'rgba(255,255,255,0.022)';
    for (let x = 1; x < GRID - 1; x++) for (let y = 1; y < GRID - 1; y++) if ((x + y) & 1) g.fillRect(x * c, y * c, c, c);

    // 2. fine detail
    if (id === 'jungle') {
      scatterPatches(g, rnd, Math.round(150 * det) + 20, size, c, ['rgba(112,168,66,0.2)', 'rgba(92,70,42,0.2)', 'rgba(10,22,10,0.24)']);
      drawBlades(g, rnd, Math.round(784 * 18 * det), size, c, ['rgba(34,70,22,0.85)', 'rgba(62,108,36,0.85)', 'rgba(104,150,52,0.8)', 'rgba(150,186,80,0.7)'], 0.12, 0.36);
      drawLeaves(g, rnd, Math.round(48 * det) + 6, size, c, ['#7a4f1f', '#9b6a2a', '#5c3a14', '#a68033', '#6e5a1c']);
      drawPebbles(g, rnd, Math.round(38 * det) + 6, size, c, [130, 124, 112], false);
      drawTwigs(g, rnd, Math.round(10 * det) + 2, size, c);
      drawFlowers(g, rnd, Math.round(22 * det), size, c);
    } else if (id === 'desert') {
      scatterPatches(g, rnd, Math.round(110 * det) + 16, size, c, ['rgba(255,236,190,0.16)', 'rgba(120,80,30,0.16)']);
      drawRipples(g, rnd, Math.round(80 * det) + 10, size, c);
      drawFlecks(g, rnd, Math.round(7000 * det) + 600, size, c, 'rgba(255,244,214,0.5)', 'rgba(110,72,28,0.4)');
      drawPebbles(g, rnd, Math.round(54 * det) + 8, size, c, [150, 124, 90], false);
      drawTufts(g, rnd, Math.round(16 * det) + 2, size, c);
    } else if (id === 'frost') {
      scatterPatches(g, rnd, Math.round(120 * det) + 16, size, c, ['rgba(255,255,255,0.3)', 'rgba(110,150,205,0.18)']);
      drawIce(g, rnd, Math.round(16 * det) + 3, size, c);
      drawPebbles(g, rnd, Math.round(26 * det) + 5, size, c, [96, 104, 118], true);
      drawFlecks(g, rnd, Math.round(3600 * det) + 400, size, c, 'rgba(255,255,255,0.8)', 'rgba(90,130,190,0.3)');
    } else {
      scatterPatches(g, rnd, Math.round(120 * det) + 16, size, c, ['rgba(70,50,40,0.22)', 'rgba(0,0,0,0.3)', 'rgba(150,40,10,0.1)']);
      drawPebbles(g, rnd, Math.round(44 * det) + 8, size, c, [58, 46, 40], false);
      drawFlecks(g, rnd, Math.round(4200 * det) + 400, size, c, 'rgba(170,150,140,0.35)', 'rgba(0,0,0,0.45)');
      drawCracks(g, rnd, Math.round(14 * det) + 4, size, c);
    }

    // 3. light: dappled shade, warm sun from the upper left, vignette
    drawShade(g, size, pal, seed);
    const sun = g.createRadialGradient(size * 0.22, size * 0.16, 0, size * 0.22, size * 0.16, size * 0.95);
    sun.addColorStop(0, pal.sun);
    sun.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = sun;
    g.fillRect(0, 0, size, size);
    const vg = g.createRadialGradient(size / 2, size / 2, size * 0.24, size / 2, size / 2, size * 0.74);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, `rgba(0,0,0,${pal.vignette})`);
    g.fillStyle = vg;
    g.fillRect(0, 0, size, size);

    // 4. crystal walls and their shadows
    drawWalls(g, size, c, rnd, pal);
    return cv;
  }

  function ensureBackground() {
    if (!canvas) return;
    const key = `${biomeId}|${canvas.width}|${tierName}`;
    let entry = bgCache.get(key);
    if (!entry) {
      const t0 = performance.now();
      entry = buildBackground(biomeId, canvas.width);
      stats.bgMs = performance.now() - t0;
      stats.bgBuilds++;
      bgCache.set(key, entry);
      const maxEntries = canvas.width >= 2400 ? 2 : 4;
      while (bgCache.size > maxEntries) bgCache.delete(bgCache.keys().next().value);
    }
    bg = entry;
  }

  function buildInnerPath() {
    innerPath = new Path2D();
    roundRectPath(innerPath, cell, cell, canvas.width - cell * 2, canvas.height - cell * 2, cell * 0.4);
  }

  /* ==========================================================================
     Sprites (glow blobs used for halos and ambience)
     ========================================================================== */

  function glowSprite(rgbStr) {
    if (sprites[rgbStr]) return sprites[rgbStr];
    const s = 64;
    const cv = makeCanvas(s, s);
    const g = cv.getContext('2d');
    const gr = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    gr.addColorStop(0, `rgba(${rgbStr},1)`);
    gr.addColorStop(0.35, `rgba(${rgbStr},0.45)`);
    gr.addColorStop(1, `rgba(${rgbStr},0)`);
    g.fillStyle = gr;
    g.fillRect(0, 0, s, s);
    sprites[rgbStr] = cv;
    return cv;
  }

  /* ==========================================================================
     Snake skins
     ========================================================================== */

  const LOOKS = {
    coral: {
      body: '#090c13', stripe: '#6ab8ee', outline: 'rgba(6,26,52,0.8)', seam: 'rgba(2,5,10,0.8)',
      mesh: '132,180,226', sheen: '176,208,255', tail: '255,96,28', tailMesh: '112,20,4',
      headA: '#ff8a3c', headB: '#df380c', headEdge: 'rgba(104,20,4,0.85)', tongue: '#e0122c',
      eye: null, pattern: null,
    },
    viper: {
      body: '#16381b', stripe: '#a7e45f', outline: 'rgba(8,36,10,0.8)', seam: 'rgba(2,12,4,0.8)',
      mesh: '170,230,110', sheen: '215,255,170', tail: '120,160,40', tailMesh: '30,50,6',
      headA: '#c4ee7a', headB: '#4c8a1f', headEdge: 'rgba(18,52,6,0.85)', tongue: '#d4163a',
      eye: { iris: '#f0b21e', slit: true },
      pattern: { type: 'blotch', color: 'rgba(5,24,9,0.78)', center: 'rgba(160,215,90,0.35)', period: 1.15, size: 0.34 },
    },
    ember: {
      body: '#b3121a', stripe: '#ecc44c', outline: 'rgba(60,4,6,0.8)', seam: 'rgba(20,0,2,0.8)',
      mesh: '255,150,130', sheen: '255,205,190', tail: '20,16,18', tailMesh: '90,70,70',
      headA: '#d92a2e', headB: '#6e0a10', headEdge: 'rgba(40,0,2,0.85)', tongue: '#12060a',
      eye: { iris: '#150608', slit: false },
      pattern: { type: 'bands', color: 'rgba(8,6,8,0.95)', accent: 'rgba(236,196,76,0.95)', period: 1.5, width: 0.46 },
    },
    python: {
      body: '#6e4c22', stripe: '#dcb86e', outline: 'rgba(48,30,8,0.8)', seam: 'rgba(24,12,2,0.8)',
      mesh: '235,200,130', sheen: '255,232,180', tail: '150,106,52', tailMesh: '60,34,10',
      headA: '#94693a', headB: '#4e3417', headEdge: 'rgba(30,16,4,0.85)', tongue: '#7a2a2e',
      eye: { iris: '#d89a22', slit: true },
      pattern: { type: 'blotch', color: 'rgba(30,18,6,0.85)', center: 'rgba(214,170,98,0.5)', period: 1.3, size: 0.4 },
    },
    albino: {
      body: '#f4e6a6', stripe: '#fff7d8', outline: 'rgba(150,110,30,0.7)', seam: 'rgba(130,96,20,0.55)',
      mesh: '210,160,60', sheen: '255,255,235', tail: '245,200,90', tailMesh: '150,100,20',
      headA: '#fff2c0', headB: '#e0b552', headEdge: 'rgba(140,96,20,0.8)', tongue: '#e0486a',
      eye: { iris: '#e0344c', slit: true },
      pattern: { type: 'blotch', color: 'rgba(240,172,48,0.85)', center: 'rgba(255,236,160,0.55)', period: 1.2, size: 0.36 },
    },
    obsidian: {
      body: '#07070c', stripe: '#43377a', outline: 'rgba(20,14,50,0.85)', seam: 'rgba(0,0,6,0.85)',
      mesh: '150,122,255', sheen: '196,176,255', tail: '110,70,220', tailMesh: '30,10,80',
      headA: '#322a62', headB: '#0c0a1c', headEdge: 'rgba(12,8,36,0.9)', tongue: '#b04cff',
      eye: { iris: '#b98cff', slit: true },
      pattern: null,
    },
    rival: {
      body: '#15110a', stripe: '#e4b13a', outline: 'rgba(60,38,4,0.8)', seam: 'rgba(8,5,0,0.8)',
      mesh: '220,176,76', sheen: '255,232,160', tail: '255,190,60', tailMesh: '120,70,0',
      headA: '#ffe27a', headB: '#d28a10', headEdge: 'rgba(92,54,0,0.85)', tongue: '#c2182b',
      eye: null, pattern: null,
    },
    dead: {
      body: '#15161b', stripe: '#7b8794', outline: 'rgba(20,24,30,0.8)', seam: 'rgba(0,0,0,0.8)',
      mesh: '120,128,140', sheen: '200,210,225', tail: '150,100,92', tailMesh: '60,30,26',
      headA: '#b9857a', headB: '#7c4a44', headEdge: 'rgba(40,14,12,0.85)', tongue: '#7a2a32',
      eye: null, pattern: null,
    },
  };

  const BODY_F = 0.82; // dark body width as a fraction of the full tube (the rest is the side stripe)

  /** Chaikin corner cutting: turns a polyline of cell centres into a smooth curve. */
  function smoothPath(pts, iterations) {
    let p = pts;
    for (let k = 0; k < iterations && p.length > 2; k++) {
      const q = [p[0]];
      for (let i = 0; i < p.length - 1; i++) {
        const a = p[i];
        const b = p[i + 1];
        q.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 });
        q.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 });
      }
      q.push(p[p.length - 1]);
      p = q;
    }
    return p;
  }

  /** Re-samples a polyline at an even arc-length step. Sample i sits at distance i·step from the head. */
  function resample(path, step) {
    const out = [{ x: path[0].x, y: path[0].y, s: 0 }];
    let travelled = 0;
    let next = step;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1];
      const b = path[i];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len === 0) continue;
      while (travelled + len >= next) {
        const t = (next - travelled) / len;
        out.push({ x: a.x + dx * t, y: a.y + dy * t, s: next });
        next += step;
      }
      travelled += len;
    }
    const end = path[path.length - 1];
    if (out[out.length - 1].s < travelled - 1e-6) out.push({ x: end.x, y: end.y, s: travelled });
    return { samples: out, total: travelled };
  }

  /** Closed outline of the body between samples i0…i1 at `f` × the local half-width (context or Path2D). */
  function tubePath(g, S, i0, i1, f) {
    const a = S[i0];
    g.moveTo(a.x + a.nx * a.h * f, a.y + a.ny * a.h * f);
    for (let i = i0 + 1; i <= i1; i++) g.lineTo(S[i].x + S[i].nx * S[i].h * f, S[i].y + S[i].ny * S[i].h * f);
    for (let i = i1; i >= i0; i--) g.lineTo(S[i].x - S[i].nx * S[i].h * f, S[i].y - S[i].ny * S[i].h * f);
    g.closePath();
  }

  function headPath(g) {
    g.moveTo(0.7, 0);
    g.bezierCurveTo(0.68, -0.2, 0.42, -0.37, 0.1, -0.38);
    g.bezierCurveTo(-0.2, -0.39, -0.46, -0.24, -0.5, 0);
    g.bezierCurveTo(-0.46, 0.24, -0.2, 0.39, 0.1, 0.38);
    g.bezierCurveTo(0.42, 0.37, 0.68, 0.2, 0.7, 0);
    g.closePath();
  }

  function drawTongueLocal(now, color) {
    const flick = (Math.sin(now / 210) + Math.sin(now / 97)) / 2;
    if (flick < 0.35) return;
    const bx = 0.62;
    const tx = bx + 0.28 + 0.2 * flick;
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(0.05, 1.4 / cell);
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(bx, 0);
    ctx.lineTo(tx, 0);
    ctx.moveTo(tx, 0);
    ctx.lineTo(tx + 0.11, 0.09);
    ctx.moveTo(tx, 0);
    ctx.lineTo(tx + 0.11, -0.09);
    ctx.stroke();
  }

  function drawSnakeHead(S, c, step, L, o) {
    const lookBack = S[Math.min(S.length - 1, Math.max(2, Math.round((0.7 * c) / step)))];
    const ang = Math.atan2(S[0].y - lookBack.y, S[0].x - lookBack.x);

    ctx.save();
    ctx.translate(S[0].x, S[0].y);
    ctx.rotate(ang);
    ctx.scale(c, c);
    ctx.lineJoin = 'round';

    if (o.tongue && !o.dead) drawTongueLocal(o.now, L.tongue);

    const hg = ctx.createRadialGradient(0.16, -0.13, 0.02, 0.05, 0, 0.66);
    hg.addColorStop(0, L.headA);
    hg.addColorStop(1, L.headB);
    ctx.save();
    if (tier().softShadow) {
      ctx.shadowColor = 'rgba(0,0,0,0.55)';
      ctx.shadowBlur = c * 0.25;
      ctx.shadowOffsetX = c * 0.05;
      ctx.shadowOffsetY = c * 0.1;
    }
    ctx.fillStyle = hg;
    ctx.beginPath();
    headPath(ctx);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = L.headEdge;
    ctx.lineWidth = 0.028;
    ctx.beginPath();
    headPath(ctx);
    ctx.stroke();

    ctx.fillStyle = 'rgba(255,244,228,0.3)';
    ctx.beginPath();
    ctx.ellipse(0.26, -0.13, 0.22, 0.06, -0.2, 0, TAU);
    ctx.fill();

    // mouth line and head plates
    ctx.strokeStyle = 'rgba(40,10,4,0.5)';
    ctx.lineWidth = 0.018;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const s of [-1, 1]) {
      ctx.moveTo(0.66, s * 0.05);
      ctx.bezierCurveTo(0.46, s * 0.2, 0.2, s * 0.3, -0.04, s * 0.3);
    }
    ctx.moveTo(0.5, 0);
    ctx.lineTo(0.0, 0);
    for (const s of [-1, 1]) {
      ctx.moveTo(0.4, s * 0.1);
      ctx.bezierCurveTo(0.26, s * 0.1, 0.12, s * 0.17, 0.0, s * 0.2);
    }
    ctx.stroke();

    ctx.fillStyle = 'rgba(30,6,2,0.75)';
    ctx.beginPath();
    for (const s of [-1, 1]) {
      ctx.moveTo(0.57 + 0.016, s * 0.06);
      ctx.arc(0.57, s * 0.06, 0.016, 0, TAU);
    }
    ctx.fill();

    // eyes
    for (const s of [-1, 1]) {
      const ex = 0.3;
      const ey = s * 0.2;
      if (o.dead) {
        ctx.strokeStyle = '#1b0505';
        ctx.lineWidth = 0.035;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(ex - 0.055, ey - 0.055);
        ctx.lineTo(ex + 0.055, ey + 0.055);
        ctx.moveTo(ex + 0.055, ey - 0.055);
        ctx.lineTo(ex - 0.055, ey + 0.055);
        ctx.stroke();
        continue;
      }
      if (L.eye && L.eye.iris) {
        const ir = L.eye.slit ? 0.066 : 0.058;
        ctx.fillStyle = '#05070a';
        ctx.beginPath();
        ctx.arc(ex, ey, ir * 1.18, 0, TAU);
        ctx.fill();
        const eg = ctx.createRadialGradient(ex - 0.015, ey - 0.02, 0.005, ex, ey, ir);
        eg.addColorStop(0, '#ffffff');
        eg.addColorStop(0.25, L.eye.iris);
        eg.addColorStop(1, '#2a1404');
        ctx.fillStyle = eg;
        ctx.beginPath();
        ctx.arc(ex, ey, ir, 0, TAU);
        ctx.fill();
        ctx.fillStyle = '#020203';
        ctx.beginPath();
        if (L.eye.slit) ctx.ellipse(ex, ey, 0.014, 0.05, 0, 0, TAU);
        else ctx.arc(ex, ey, 0.032, 0, TAU);
        ctx.fill();
      } else {
        ctx.fillStyle = '#04060a';
        ctx.beginPath();
        ctx.arc(ex, ey, 0.05, 0, TAU);
        ctx.fill();
      }
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.beginPath();
      ctx.arc(ex - 0.016, ey - 0.02, 0.015, 0, TAU);
      ctx.fill();
    }
    ctx.restore();
  }

  /**
   * Draws one snake. gridPts = cell centres in grid units, head first.
   * look = skin id. opts: { dead, tongue, now, slither }  (slither = seconds, drives the body wave)
   */
  function drawSnake(gridPts, look, opts) {
    const o = opts || {};
    const n = gridPts.length;
    if (n < 2) return;
    const T = tier();
    const c = cell;
    const L = LOOKS[o.dead ? 'dead' : look] || LOOKS.coral;

    // 1. centre line in canvas pixels, a little past the tail, smoothed + re-sampled
    const pts = new Array(n + 1);
    let rawLen = 0;
    for (let i = 0; i < n; i++) {
      pts[i] = { x: gridPts[i].x * c, y: gridPts[i].y * c };
      if (i) rawLen += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    }
    const a = pts[n - 2];
    const b = pts[n - 1];
    pts[n] = { x: b.x + (b.x - a.x) * 0.45, y: b.y + (b.y - a.y) * 0.45 };

    const step = Math.max(c * 0.11, rawLen / T.samples);
    const { samples: S, total } = resample(smoothPath(pts, n > 260 ? 2 : 3), step);
    const m = S.length;
    if (m < 4) return;

    // 2. normals, half-width (slim neck, fuller body, tapering tail) and the slither wave
    const tailLen = Math.min(total * 0.28, 2.8 * c);
    const k = TAU / (3.4 * c);
    const wave = (o.slither || 0) * 5.2;
    for (let i = 0; i < m; i++) {
      const p0 = S[Math.max(0, i - 1)];
      const p1 = S[Math.min(m - 1, i + 1)];
      const tl = Math.hypot(p1.x - p0.x, p1.y - p0.y) || 1;
      const p = S[i];
      p.nx = -(p1.y - p0.y) / tl;
      p.ny = (p1.x - p0.x) / tl;
      const taper = total - p.s >= tailLen ? 1 : Math.pow(Math.max((total - p.s) / tailLen, 0), 0.7);
      p.h = c * 0.4 * (0.82 + 0.18 * smooth01(p.s / (2.4 * c))) * Math.max(0.16, taper);
      if (o.slither !== undefined && !o.dead) {
        const off = c * 0.05 * smooth01(p.s / (1.8 * c)) * Math.min(1, taper * 1.4) * Math.sin(p.s * k - wave);
        p.x += p.nx * off;
        p.y += p.ny * off;
      }
    }

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // reusable outlines
    const full = new Path2D();
    tubePath(full, S, 0, m - 1, 1);
    const core = new Path2D();
    tubePath(core, S, 0, m - 1, BODY_F);

    // 3. ground shadow (offset away from the light), then the full-width tube = the side stripe
    ctx.save();
    ctx.translate(c * 0.06, c * 0.11);
    ctx.fillStyle = 'rgba(0,0,0,0.14)';
    const sh1 = new Path2D();
    tubePath(sh1, S, 0, m - 1, 1.24);
    ctx.fill(sh1);
    ctx.fillStyle = 'rgba(0,0,0,0.26)';
    const sh2 = new Path2D();
    tubePath(sh2, S, 0, m - 1, 1.08);
    ctx.fill(sh2);
    ctx.restore();
    ctx.fillStyle = L.stripe;
    ctx.fill(full);
    ctx.strokeStyle = L.outline;
    ctx.lineWidth = Math.max(1, c * 0.025);
    ctx.stroke(full);

    // 4. body colour on top, leaving the stripe visible along both flanks
    ctx.fillStyle = L.body;
    ctx.fill(core);

    // 4b. skin pattern (clipped to the body)
    if (L.pattern) {
      const pt = L.pattern;
      ctx.save();
      ctx.clip(core);
      if (pt.type === 'bands') {
        const bandsPath = new Path2D();
        const accentPath = new Path2D();
        const per = pt.period * c;
        const wid = pt.width * c;
        for (let s0 = c * 1.1; s0 < total - c * 0.4; s0 += per) {
          const i0 = Math.min(m - 2, Math.round(s0 / step));
          const i1 = Math.min(m - 1, Math.round((s0 + wid) / step));
          if (i1 > i0) tubePath(bandsPath, S, i0, i1, BODY_F);
          const j0 = Math.min(m - 2, Math.round((s0 + wid + c * 0.05) / step));
          const j1 = Math.min(m - 1, Math.round((s0 + wid + c * 0.15) / step));
          if (j1 > j0) tubePath(accentPath, S, j0, j1, BODY_F);
        }
        ctx.fillStyle = pt.color;
        ctx.fill(bandsPath);
        ctx.fillStyle = pt.accent;
        ctx.fill(accentPath);
      } else if (pt.type === 'blotch') {
        const blot = new Path2D();
        const cen = new Path2D();
        const per = pt.period * c;
        for (let s0 = c * 1.2; s0 < total - c * 0.3; s0 += per) {
          const i = Math.min(m - 1, Math.round(s0 / step));
          const p = S[i];
          const rot = Math.atan2(-p.nx, p.ny);
          const rx = pt.size * c * 0.9;
          const ry = p.h * BODY_F * 0.7;
          blot.moveTo(p.x + Math.cos(rot) * rx, p.y + Math.sin(rot) * rx);
          blot.ellipse(p.x, p.y, rx, ry, rot, 0, TAU);
          cen.moveTo(p.x + Math.cos(rot) * rx * 0.45, p.y + Math.sin(rot) * rx * 0.45);
          cen.ellipse(p.x, p.y, rx * 0.45, ry * 0.4, rot, 0, TAU);
        }
        ctx.fillStyle = pt.color;
        ctx.fill(blot);
        ctx.fillStyle = pt.center;
        ctx.fill(cen);
      }
      ctx.restore();
    }

    // 5. tail tip fading in over the last stretch
    let iTail = m - 1;
    while (iTail > 0 && S[iTail - 1].s >= total - tailLen) iTail--;
    if (m - 1 - iTail > 2) {
      const g0 = S[iTail];
      const g1 = S[m - 1];
      const tg = ctx.createLinearGradient(g0.x, g0.y, g1.x, g1.y);
      tg.addColorStop(0, `rgba(${L.tail}, 0)`);
      tg.addColorStop(0.22, `rgba(${L.tail}, 0.95)`);
      tg.addColorStop(1, `rgba(${L.tail}, 1)`);
      ctx.fillStyle = tg;
      const tp = new Path2D();
      tubePath(tp, S, iTail, m - 1, 1);
      ctx.fill(tp);
    }

    // 6. scales, lighting
    ctx.save();
    ctx.clip(core);
    ctx.strokeStyle = 'rgba(0,0,0,0.4)'; // darker flanks make the body read as a round tube
    ctx.lineWidth = c * 0.16;
    ctx.stroke(core);

    if (T.mesh) {
      let rowEvery = n > 60 ? 2 : 1;
      rowEvery = Math.max(rowEvery, Math.ceil(4 / (step * 0.85)));
      const rowStep = step * rowEvery;
      const pitch = rowStep / 0.85;
      const meshBody = new Path2D();
      const meshTail = new Path2D();
      for (let i = 0, r = 0; i < m; i += rowEvery, r++) {
        const p = S[i];
        const half = p.h * BODY_F;
        if (half < pitch * 0.3) continue;
        const path = p.s > total - tailLen * 0.9 ? meshTail : meshBody;
        const tx = p.ny;
        const ty = -p.nx;
        const off0 = r & 1 ? pitch / 2 : 0;
        const kmax = Math.ceil(half / pitch) + 1;
        for (let q = -kmax; q <= kmax; q++) {
          const off = q * pitch + off0;
          if (Math.abs(off) - pitch * 0.5 > half) continue;
          const cx = p.x + p.nx * off;
          const cy = p.y + p.ny * off;
          path.moveTo(cx + tx * rowStep, cy + ty * rowStep);
          path.lineTo(cx + p.nx * pitch * 0.5, cy + p.ny * pitch * 0.5);
          path.lineTo(cx - tx * rowStep, cy - ty * rowStep);
        }
      }
      const meshAlpha = 0.3 + 0.24 * clamp((pitch - 4) / 8, 0, 1);
      ctx.lineWidth = Math.max(0.8, c * 0.012);
      ctx.strokeStyle = `rgba(${L.mesh}, ${meshAlpha.toFixed(2)})`;
      ctx.stroke(meshBody);
      ctx.strokeStyle = `rgba(${L.tailMesh}, ${(meshAlpha + 0.2).toFixed(2)})`;
      ctx.stroke(meshTail);
    }

    // sheen: light falling from the upper left
    ctx.translate(-c * 0.05, -c * 0.08);
    ctx.fillStyle = `rgba(${L.sheen}, 0.13)`;
    const s1 = new Path2D();
    tubePath(s1, S, 0, m - 1, 0.32);
    ctx.fill(s1);
    ctx.fillStyle = `rgba(${L.sheen}, 0.17)`;
    const s2 = new Path2D();
    tubePath(s2, S, 0, m - 1, 0.12);
    ctx.fill(s2);
    ctx.restore();

    // 7. crisp seam between body and stripe
    ctx.strokeStyle = L.seam;
    ctx.lineWidth = Math.max(1, c * 0.03);
    ctx.stroke(core);

    // 8. head last, so it sits on top of the neck
    drawSnakeHead(S, c, step, L, o);
  }

  /* ==========================================================================
     Pills, effects, ambience
     ========================================================================== */

  function drawPill(food, now) {
    const c = cell;
    const t = now / 1000;
    const pulse = (Math.sin(t * 4.2) + 1) / 2;
    const cx = (food.x + 0.5) * c;
    const cy = (food.y + 0.5) * c;
    const bob = Math.sin(t * 2.4) * c * 0.025;
    const L = c * 0.66;
    const W = c * 0.34;

    // halo
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.42 + 0.22 * pulse;
    const hs = c * (2.5 + 0.3 * pulse);
    ctx.drawImage(glowSprite('255,70,120'), cx - hs / 2, cy - hs / 2, hs, hs);
    ctx.restore();

    // contact shadow on the ground
    ctx.fillStyle = 'rgba(0,0,0,0.2)';
    ctx.beginPath();
    ctx.ellipse(cx + c * 0.11, cy + c * 0.25, L * 0.62, W * 0.4, 0, 0, TAU);
    ctx.fill();
    ctx.fillStyle = 'rgba(0,0,0,0.26)';
    ctx.beginPath();
    ctx.ellipse(cx + c * 0.09, cy + c * 0.23, L * 0.46, W * 0.28, 0, 0, TAU);
    ctx.fill();

    // body: rotated capsule, two halves, clipped
    ctx.save();
    ctx.translate(cx, cy + bob);
    ctx.save();
    ctx.rotate(t * 1.1);
    ctx.beginPath();
    roundRectPath(ctx, -L / 2, -W / 2, L, W, W / 2);
    ctx.clip();
    ctx.fillStyle = '#e8244f';
    ctx.fillRect(-L / 2, -W / 2, L / 2, W);
    ctx.fillStyle = '#f6f0e4';
    ctx.fillRect(0, -W / 2, L / 2, W);
    ctx.fillStyle = 'rgba(40,0,10,0.45)';
    ctx.fillRect(-c * 0.012, -W / 2, c * 0.024, W);
    ctx.rotate(-t * 1.1); // lighting is applied in screen space so it stays upper-left
    const sh = ctx.createLinearGradient(-L * 0.4, -W * 0.7, L * 0.3, W * 0.8);
    sh.addColorStop(0, 'rgba(255,255,255,0.5)');
    sh.addColorStop(0.45, 'rgba(255,255,255,0)');
    sh.addColorStop(1, 'rgba(10,0,20,0.5)');
    ctx.fillStyle = sh;
    ctx.fillRect(-L, -L, L * 2, L * 2);
    ctx.restore();
    ctx.strokeStyle = 'rgba(70,0,20,0.45)';
    ctx.lineWidth = Math.max(1, c * 0.02);
    ctx.save();
    ctx.rotate(t * 1.1);
    ctx.beginPath();
    roundRectPath(ctx, -L / 2, -W / 2, L, W, W / 2);
    ctx.stroke();
    ctx.restore();
    // specular glints (screen space)
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.beginPath();
    ctx.ellipse(-c * 0.07, -c * 0.1, c * 0.12, c * 0.035, -0.5, 0, TAU);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.beginPath();
    ctx.arc(c * 0.09, c * 0.08, c * 0.02, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  function drawTrail(trail) {
    if (!trail || !trail.length) return;
    ctx.fillStyle = 'rgba(251,191,36,0.32)';
    ctx.beginPath();
    const r = cell * 0.07;
    for (let i = 0; i < trail.length; i++) {
      const x = (trail[i].x + 0.5) * cell;
      const y = (trail[i].y + 0.5) * cell;
      ctx.moveTo(x + r, y);
      ctx.arc(x, y, r, 0, TAU);
    }
    ctx.fill();
  }

  const FX_MS = 520;

  function drawFx(fx, now) {
    for (const f of fx) {
      const p = clamp((now - f.t0) / FX_MS, 0, 1);
      const cx = (f.x + 0.5) * cell;
      const cy = (f.y + 0.5) * cell;
      const fade = (1 - p).toFixed(3);
      ctx.strokeStyle = `rgba(255,120,170,${fade})`;
      ctx.lineWidth = Math.max(1.5, cell * 0.09 * (1 - p));
      ctx.beginPath();
      ctx.arc(cx, cy, cell * (0.3 + 1.05 * p), 0, TAU);
      ctx.stroke();
      ctx.fillStyle = `rgba(255,214,230,${fade})`;
      ctx.beginPath();
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * TAU + 0.4;
        const d = cell * (0.25 + 0.9 * p);
        const rr = cell * 0.07 * (1 - p);
        ctx.moveTo(cx + Math.cos(a) * d + rr, cy + Math.sin(a) * d);
        ctx.arc(cx + Math.cos(a) * d, cy + Math.sin(a) * d, rr, 0, TAU);
      }
      ctx.fill();
    }
  }

  /** Breathing glow along the inside of the wall: the deadly edge. */
  function drawWallPulse(now) {
    if (!innerPath) return;
    const k = (Math.sin(now / 520) + 1) / 2;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = `rgba(150,120,255,${(0.05 + 0.07 * k).toFixed(3)})`;
    ctx.lineWidth = cell * 0.5;
    ctx.stroke(innerPath);
    ctx.strokeStyle = `rgba(215,200,255,${(0.16 + 0.22 * k).toFixed(3)})`;
    ctx.lineWidth = Math.max(1.5, cell * 0.06);
    ctx.stroke(innerPath);
    ctx.restore();
  }

  const particleSeeds = (() => {
    const r = mulberry(99);
    return Array.from({ length: 40 }, () => ({ u: r(), v: r(), w: r(), ph: r() * TAU }));
  })();

  function drawAmbient(now) {
    const count = tier().particles;
    if (!count) return;
    const pal = PAL[biomeId];
    const size = canvas.width;
    const c = cell;
    const t = now / 1000;
    const spr = glowSprite(pal.ambRgb);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < count && i < particleSeeds.length; i++) {
      const p = particleSeeds[i];
      let x;
      let y;
      let s;
      let a;
      switch (pal.amb) {
        case 'firefly':
          x = p.u * size + Math.sin(t * 0.3 + p.ph) * c * 1.6;
          y = p.v * size + Math.cos(t * 0.25 + p.ph * 1.3) * c * 1.2;
          s = c * (0.34 + 0.3 * p.w);
          a = Math.pow(Math.max(0, Math.sin(t * 1.5 + p.ph)), 2) * 0.85;
          break;
        case 'dust':
          x = (p.u * size + t * c * (0.5 + p.w)) % size;
          y = p.v * size + Math.sin(t * 0.5 + p.ph) * c * 0.8;
          s = c * (0.16 + 0.22 * p.w);
          a = 0.18 + 0.1 * Math.sin(t + p.ph);
          break;
        case 'snow':
          x = p.u * size + Math.sin(t * 0.6 + p.ph) * c * 0.7;
          y = (p.v * size + t * c * (0.8 + p.w)) % size;
          s = c * (0.12 + 0.14 * p.w);
          a = 0.7;
          break;
        default: // ember
          x = p.u * size + Math.sin(t + p.ph) * c * 0.6;
          y = size - ((p.v * size + t * c * (0.9 + p.w)) % size);
          s = c * (0.16 + 0.2 * p.w);
          a = 0.45 + 0.4 * Math.sin(t * 5 + p.ph);
      }
      if (a <= 0.02) continue;
      ctx.globalAlpha = clamp(a, 0, 1);
      ctx.drawImage(spr, x - s / 2, y - s / 2, s, s);
    }
    ctx.restore();
  }

  /* ==========================================================================
     Public API
     ========================================================================== */

  function init(canvasEl, quality) {
    canvas = canvasEl;
    ctx = canvas.getContext('2d', { alpha: false });
    if (quality && TIERS[quality]) tierName = quality;
  }

  function setQuality(name) {
    if (!TIERS[name] || name === tierName) return false;
    tierName = name;
    bgCache.clear();
    return true;
  }

  function resize(cssSize) {
    if (!canvas || !cssSize) return false;
    const T = tier();
    const dpr = Math.min(root.devicePixelRatio || 1, T.dpr);
    const wanted = Math.min(T.maxPx, Math.round(cssSize * dpr));
    // whole pixels per cell: razor-sharp edges, no seams between tiles
    const px = Math.max(GRID * 10, Math.floor(wanted / GRID) * GRID);
    if (canvas.width === px && canvas.height === px && bg && bg.width === px) return false;
    canvas.width = px;
    canvas.height = px;
    sized = true;
    cell = px / GRID;
    bgCache.clear();
    buildInnerPath();
    ensureBackground();
    return true;
  }

  /** Re-render the static layer after a quality change. */
  function rebuild(cssSize) {
    bgCache.clear();
    bg = null;
    return resize(cssSize);
  }

  function setBiome(id) {
    if (!PAL[id]) id = 'jungle';
    if (!sized) {
      biomeId = id; // built when the board first gets a size
      return;
    }
    if (id === biomeId && bg) return;
    biomeId = id;
    ensureBackground();
  }

  /**
   * view = { now, dead, skin, slither, food, trail, fx, player: pts[], rivals: pts[][] }
   * (points are cell centres in grid units, head first)
   */
  function draw(view) {
    if (!bg) return;
    const now = view.now;
    ctx.drawImage(bg, 0, 0);
    drawWallPulse(now);
    drawTrail(view.trail);
    if (view.food) drawPill(view.food, now);
    for (const r of view.rivals) drawSnake(r, 'rival', { tongue: true, now, slither: view.slither });
    drawSnake(view.player, view.skin, { dead: view.dead, tongue: true, now, slither: view.slither });
    drawFx(view.fx, now);
    drawAmbient(now);
  }

  /** Draws a skin on a small canvas (used by the rewards dialog). */
  function drawSkinPreview(cv, skinId) {
    const g = cv.getContext('2d');
    const keep = { ctx, cell };
    ctx = g;
    cell = cv.height / 2.2;
    g.clearRect(0, 0, cv.width, cv.height);
    const w = cv.width / cell;
    const pts = [];
    for (let i = 0; i <= 15; i++) pts.push({ x: w - 0.75 - i * ((w - 1.2) / 15), y: 1.1 + Math.sin(i * 0.62) * 0.46 });
    drawSnake(pts, skinId, { tongue: false, now: 0, slither: 0 });
    ctx = keep.ctx;
    cell = keep.cell;
  }

  root.SnakeRender = {
    TIERS,
    TIER_ORDER,
    init,
    setQuality,
    getQuality: () => tierName,
    resize,
    rebuild,
    setBiome,
    draw,
    drawSkinPreview,
    getCell: () => cell,
    stats,
    LOOKS,
  };
})(typeof window !== 'undefined' ? window : globalThis);
