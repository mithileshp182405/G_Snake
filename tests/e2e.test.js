/* ==========================================================================
   End-to-end test: drives the real game in headless Chromium.

   Run:   npm install && npx playwright install chromium   (once)
          npm run test:e2e

   Covers: login gate, guest + (mocked) Google sign-in, controls, collisions,
   level rewards, daily streak, skins, saves, graphics quality, offline mode and
   a screenshot sweep. Set SHOTS=some/folder to keep the screenshots.
   ========================================================================== */
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let playwright;
try {
  playwright = require('playwright');
} catch (error) {
  console.error('Playwright is not installed. Run:  npm install && npx playwright install chromium');
  process.exit(2);
}

const ROOT = path.resolve(__dirname, '..');
const T = require(path.join(ROOT, 'rules.js')).targetForLevel; // pill target of a level (fixed pseudo-random 1..10)
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
};

const CLIENT_ID = 'test-client-123.apps.googleusercontent.com';

/* ----- tiny static server ----- */

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      let file = path.join(ROOT, decodeURIComponent(url.pathname));
      if (url.pathname === '/') file = path.join(ROOT, 'index.html');
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/* ----- helpers ----- */

let BASE = '';
let browser;
const results = [];
const liveContexts = new Set();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function makeToken(overrides) {
  const payload = Object.assign(
    {
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      sub: '1234567890',
      email: 'priya@example.com',
      name: 'Priya Sharma',
      picture: '',
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    overrides || {}
  );
  return `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}

const FAKE_GSI = `
  window.google = { accounts: { id: {
    initialize: function (cfg) { window.__gsiCb = cfg.callback; window.__gsiInit = (window.__gsiInit || 0) + 1; },
    renderButton: function (host) {
      host.innerHTML = '<button type="button" class="fake-google">Continue with Google (mock)</button>';
      host.firstChild.addEventListener('click', function () { window.__gsiCb({ credential: window.__nextCredential }); });
    },
    disableAutoSelect: function () { window.__autoSelectOff = true; }
  } } };
`;

/**
 * Opens a fresh page (empty localStorage) with errors collected.
 *   opts.google   serve a Client ID in config.js and a mocked Google script
 *   opts.viewport, opts.contextOptions, opts.query, opts.seed (localStorage seed object)
 */
async function open(opts) {
  const o = opts || {};
  const context = await browser.newContext(
    Object.assign({ viewport: o.viewport || { width: 1280, height: 800 }, timezoneId: 'Asia/Kolkata', locale: 'en-IN' }, o.contextOptions || {})
  );
  liveContexts.add(context);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`);
  });
  page.on('requestfailed', (r) => {
    if (r.url().startsWith(BASE)) errors.push('requestfailed: ' + r.url());
  });

  if (o.google) {
    await page.route('**/config.js', async (route) => {
      const res = await route.fetch();
      const body = (await res.text()).replace("googleClientId: ''", `googleClientId: '${CLIENT_ID}'`);
      await route.fulfill({ response: res, body });
    });
    await page.route('https://accounts.google.com/gsi/client', (route) =>
      route.fulfill({ status: 200, contentType: 'text/javascript', body: FAKE_GSI })
    );
  }
  if (o.seed) {
    await page.addInitScript((seed) => {
      if (sessionStorage.getItem('__seeded')) return;
      sessionStorage.setItem('__seeded', '1');
      for (const k of Object.keys(seed)) localStorage.setItem(k, seed[k]);
    }, o.seed);
  }
  await page.goto(`${BASE}/index.html?${o.query === undefined ? 'test&nointro&nosw' : o.query}`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.fonts.ready.then(() => true));
  return { page, context, errors };
}

const S = (page, fn, arg) => page.evaluate(fn, arg);

async function phase(page) {
  return S(page, () => window.__snake.state.phase);
}

async function waitPhase(page, want, ms) {
  await page.waitForFunction((p) => window.__snake.state.phase === p, want, { timeout: ms || 5000 });
}

async function playAsGuest(page) {
  await page.click('#guestBtn');
  await page.waitForSelector('#gate', { state: 'hidden' });
  await page.waitForSelector('#lobby', { state: 'visible' });
}

const gotoTab = async (page, name) => {
  await page.click(`#tabbtn-${name}`);
  await page.waitForSelector(`#tab-${name}`, { state: 'visible' });
};

/** Starts a level instantly and freezes the clock, so the test decides when each move happens. */
async function startLevel(page, o) {
  await S(
    page,
    (a) => {
      const s = window.__snake;
      s.state.level = a.level;
      s.state.eatenInLevel = a.eaten || 0;
      s.state.lives = a.lives || 5;
      s.state.levelDeaths = a.deaths || 0;
      s.state.enemies = [];
      s.showScreen('game');
      s.resetLevel(true);
      s.beginPlay();
      s.state.tickMs = 1e9;
    },
    o
  );
}

/** Puts the snake (head first) and the pill where a test needs them. */
async function place(page, a) {
  await S(
    page,
    (p) => {
      const s = window.__snake;
      s.state.snake = p.snake.map(([x, y]) => ({ x, y }));
      s.state.prevSnake = s.state.snake.map((c) => ({ x: c.x, y: c.y }));
      s.state.direction = { x: p.dir[0], y: p.dir[1] };
      s.state.queue = [];
      s.state.food = p.food ? { x: p.food[0], y: p.food[1] } : s.state.food;
    },
    a
  );
}

const tick = (page) => S(page, () => window.__snake.gameTick());
const snap = (page) =>
  S(page, () => {
    const s = window.__snake.state;
    return {
      phase: s.phase,
      level: s.level,
      lives: s.lives,
      score: s.score,
      eaten: s.eatenInLevel,
      target: s.target,
      len: s.snake.length,
      head: s.snake[0],
      dir: s.direction,
      coins: s.profile.coins,
      streak: s.profile.streak.count,
      best: s.best,
    };
  });
const store = (page, key) => S(page, (k) => JSON.parse(localStorage.getItem(k) || 'null'), key);

async function shot(page, name) {
  if (!SHOTS) return;
  await wait(350); // let dialog / overlay animations finish
  await page.screenshot({ path: path.join(SHOTS, name + '.png') });
}

function noErrors(errors, label) {
  assert.deepStrictEqual(errors, [], `${label || 'page'} logged errors:\n${errors.join('\n')}`);
}

function test(name, fn) {
  results.push({ name, fn });
}

/* ==========================================================================
   Tests
   ========================================================================== */

test('login screen: Google disabled without a Client ID, guest works, how-to is here and not on the game screen', async () => {
  const { page, context, errors } = await open();
  assert.ok(await page.isVisible('#gate'), 'gate visible');
  assert.ok(await page.isDisabled('#gateGoogle button'), 'google button is a disabled placeholder');
  assert.match(await page.textContent('#gateGoogleNote'), /not set up/i);
  assert.ok((await page.locator('#gateHowTo li').count()) >= 6, 'how-to on the login screen');
  assert.strictEqual(await page.locator('#app .help, #app .help-card, #app .help-list').count(), 0, 'no How-to-play panel on the game screen');

  await page.keyboard.press('Space');
  await wait(150);
  assert.strictEqual(await phase(page), 'ready', 'Space must not start the game behind the login screen');
  assert.ok(await page.isVisible('#emailForm'), 'e-mail form on the login screen');

  await page.click('#guestBtn');
  assert.ok(await page.isHidden('#gate'));
  assert.strictEqual((await page.textContent('#accountLabel')).trim(), 'Guest');
  const session = await store(page, 'snake_session');
  assert.strictEqual(session.provider, 'guest');
  await shot(page, 'gate-then-guest');
  noErrors(errors);
  await context.close();
});

test('legacy mobile-number save is adopted by the guest profile', async () => {
  const { page, context, errors } = await open({
    seed: {
      snake_last_mobile_number: '9876543210',
      'snake_game_progress:9876543210': JSON.stringify({ level: 4, score: 12, lives: 3 }),
    },
  });
  await playAsGuest(page);
  const s = await snap(page);
  assert.strictEqual(s.level, 4);
  assert.strictEqual(s.score, 12);
  assert.strictEqual(s.lives, 3);
  assert.ok(await store(page, 'snake_game_progress:9876543210'), 'the old save is copied, never deleted');
  noErrors(errors);
  await context.close();
});

test('controls: arrows, WASD, no 180° turn, buffered turns, swipe, pause keys, held Space', async () => {
  const { page, context, errors } = await open();
  await playAsGuest(page);

  // Play in the lobby opens the game screen and counts in
  await page.click('#playBtn');
  await waitPhase(page, 'countdown', 1500);
  await waitPhase(page, 'playing', 6000);
  await S(page, () => (window.__snake.state.tickMs = 1e9));

  await place(page, { snake: [[10, 10], [9, 10], [8, 10]], dir: [1, 0], food: [20, 20] });
  await page.keyboard.press('ArrowLeft'); // straight back into itself: ignored
  await tick(page);
  assert.deepStrictEqual((await snap(page)).dir, { x: 1, y: 0 }, 'reverse turn ignored');

  await page.keyboard.press('ArrowDown');
  await tick(page);
  let s = await snap(page);
  assert.deepStrictEqual(s.dir, { x: 0, y: 1 });
  assert.deepStrictEqual(s.head, { x: 11, y: 11 });

  await page.keyboard.press('ArrowUp'); // reverse of down: ignored
  await tick(page);
  assert.deepStrictEqual((await snap(page)).dir, { x: 0, y: 1 });

  await page.keyboard.press('KeyD'); // WASD works too
  await tick(page);
  assert.deepStrictEqual((await snap(page)).dir, { x: 1, y: 0 }, 'D = right');

  // two quick taps are both kept (buffered), applied one per move
  await place(page, { snake: [[10, 10], [9, 10], [8, 10]], dir: [1, 0] });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowLeft');
  await tick(page);
  await tick(page);
  s = await snap(page);
  assert.deepStrictEqual(s.head, { x: 9, y: 11 }, 'down, then left');
  assert.deepStrictEqual(s.dir, { x: -1, y: 0 }, 'second buffered turn applied');

  // swipe (touch pointer events)
  await place(page, { snake: [[10, 10], [9, 10], [8, 10]], dir: [1, 0] });
  await S(page, () => {
    const fire = (type, x, y) =>
      document.getElementById('board').dispatchEvent(new PointerEvent(type, { pointerType: 'touch', isPrimary: true, pointerId: 7, clientX: x, clientY: y, bubbles: true }));
    fire('pointerdown', 300, 300);
    fire('pointermove', 300, 380);
    fire('pointerup', 300, 380);
  });
  await tick(page);
  assert.deepStrictEqual((await snap(page)).dir, { x: 0, y: 1 }, 'swipe down');

  // P pauses, Space resumes via countdown
  await page.keyboard.press('KeyP');
  assert.strictEqual(await phase(page), 'paused');
  await page.keyboard.press('Space');
  assert.strictEqual(await phase(page), 'countdown');
  await page.keyboard.press('Space'); // pause during countdown
  assert.strictEqual(await phase(page), 'paused');

  // a held Space key (auto-repeat) must not flip pause on and off
  await page.keyboard.down('Space'); // → countdown
  await page.keyboard.down('Space'); // repeat: ignored
  await page.keyboard.down('Space'); // repeat: ignored
  await page.keyboard.up('Space');
  assert.strictEqual(await phase(page), 'countdown', 'auto-repeat must not toggle pause');
  await page.keyboard.press('Escape');
  assert.strictEqual(await phase(page), 'paused');

  // tab hidden → paused
  await waitPhase(page, 'paused');
  await page.keyboard.press('Space');
  await waitPhase(page, 'playing', 6000);
  await S(page, () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.strictEqual(await phase(page), 'paused', 'hiding the tab pauses');

  noErrors(errors);
  await context.close();
});

test('rules in play: targets, speeds, hard levels, biomes', async () => {
  const { page, context, errors } = await open();
  await playAsGuest(page);
  const table = await S(page, () => {
    const R = window.__snake.Rules;
    const out = [];
    for (let l = 1; l <= 14; l++) out.push({ l, t: R.targetForLevel(l), ms: R.speedForLevel(l), hard: R.isHardLevel(l), biome: R.biomeForLevel(l) });
    return out;
  });
  assert.deepStrictEqual(table.slice(0, 9).map((r) => r.t), [10, 3, 1, 7, 3, 7, 2, 3, 2]);
  assert.ok(table.every((r) => r.t >= 1 && r.t <= 10), 'every target is 1..10');
  assert.ok(table.every((r) => r.t <= 256), 'targets capped so every level fits the field');
  assert.ok(table.every((r) => r.ms >= 70 && r.ms <= 190), 'speed stays in a playable range');
  assert.deepStrictEqual(table.filter((r) => r.hard).map((r) => r.l), [5, 10]);
  assert.ok(table.filter((r) => r.hard).every((r) => r.biome === 'volcanic'));
  assert.ok(new Set(table.filter((r) => !r.hard).map((r) => r.biome)).size === 3);

  // level 5 has two rivals, level 4 none, and the HUD says so
  await startLevel(page, { level: 5 });
  await S(page, () => {
    const s = window.__snake;
    s.resetLevel(false);
  });
  const hard = await S(page, () => ({ n: window.__snake.state.enemies.length }));
  assert.deepStrictEqual(hard, { n: 2 });
  await startLevel(page, { level: 4 });
  assert.strictEqual(await S(page, () => window.__snake.state.enemies.length), 0);

  noErrors(errors);
  await context.close();
});

test('collisions: wall, own body, tail cell is safe, rivals are solid; a life lost keeps score, target and length', async () => {
  const { page, context, errors } = await open();
  await playAsGuest(page);

  // wall
  await startLevel(page, { level: 3 });
  await place(page, { snake: [[28, 10], [27, 10], [26, 10]], dir: [1, 0], food: [5, 5] });
  await tick(page);
  let s = await snap(page);
  assert.strictEqual(s.phase, 'dying');
  assert.strictEqual(s.lives, 4);

  // own body
  await startLevel(page, { level: 3 });
  await place(page, { snake: [[10, 10], [11, 10], [11, 11], [10, 11], [9, 11]], dir: [0, 1], food: [5, 5] });
  await tick(page);
  assert.strictEqual((await snap(page)).phase, 'dying', 'biting the body is fatal');

  // the tail is about to move away, so stepping onto it is allowed
  await startLevel(page, { level: 3 });
  await place(page, { snake: [[10, 10], [11, 10], [11, 11], [10, 11]], dir: [0, 1], food: [5, 5] });
  await tick(page);
  assert.strictEqual((await snap(page)).phase, 'playing', 'the tail cell is free');

  // rival snakes are solid (the old game let you pass straight through them)
  await startLevel(page, { level: 5 });
  await S(page, () => {
    window.__snake.resetLevel(false);
    const st = window.__snake.state;
    st.enemies[0].body = [{ x: 10, y: 12 }, { x: 10, y: 13 }, { x: 10, y: 14 }];
    st.enemies[1].body = [{ x: 20, y: 20 }, { x: 21, y: 20 }, { x: 22, y: 20 }];
    st.tickMs = 1e9;
  });
  await place(page, { snake: [[10, 11], [9, 11], [8, 11]], dir: [0, 1], food: [3, 3] });
  await tick(page);
  s = await snap(page);
  assert.strictEqual(s.phase, 'dying', 'running into a rival costs a life');
  assert.strictEqual(s.lives, 4);

  // life lost: level restarts with the same score, target progress and snake length
  await startLevel(page, { level: 4, eaten: 2 });
  await S(page, () => {
    window.__snake.state.score = 9;
    window.__snake.resetLevel(true);
    window.__snake.state.tickMs = 1e9;
  });
  const before = await snap(page);
  await place(page, { snake: [[28, 10], [27, 10], [26, 10], [25, 10], [24, 10]], dir: [1, 0], food: [3, 3] });
  await tick(page);
  await waitPhase(page, 'playing', 3000);
  s = await snap(page);
  assert.strictEqual(s.lives, 4);
  assert.strictEqual(s.score, 9, 'score kept');
  assert.strictEqual(s.eaten, 2, 'pills eaten kept');
  assert.strictEqual(s.target, before.target, 'target kept');
  assert.strictEqual(s.len, 3 + 2, 'snake length = start + pills eaten');

  noErrors(errors);
  await context.close();
});

test('eating: pill grows the snake and the score; a new pill never spawns on a snake or wall', async () => {
  const { page, context, errors } = await open();
  await playAsGuest(page);
  await startLevel(page, { level: 1 });
  await place(page, { snake: [[10, 10], [9, 10], [8, 10]], dir: [1, 0], food: [11, 10] });
  const before = await snap(page);
  await tick(page);
  const after = await snap(page);
  assert.strictEqual(after.len, before.len + 1);
  assert.strictEqual(after.score, before.score + 1);
  assert.strictEqual(after.eaten, 1);
  assert.strictEqual(after.phase, 'playing');

  // 500 respawns, with two rivals on the board: never on top of anything
  await startLevel(page, { level: 5 });
  await S(page, () => window.__snake.resetLevel(false));
  const bad = await S(page, () => {
    const s = window.__snake;
    let wrong = 0;
    for (let i = 0; i < 500; i++) {
      const f = s.findFood();
      s.fillOcc();
      if (!f || s.occ[f.y * 30 + f.x]) wrong++;
    }
    return wrong;
  });
  assert.strictEqual(bad, 0);

  // a full board must not hang the game (this used to loop forever)
  const full = await S(page, () => {
    const s = window.__snake;
    s.state.enemies = [];
    const cells = [];
    for (let y = 1; y <= 28; y++) for (let x = 1; x <= 28; x++) cells.push({ x, y });
    s.state.snake = cells;
    const t0 = performance.now();
    const f = s.findFood();
    return { f, ms: performance.now() - t0 };
  });
  assert.strictEqual(full.f, null);
  assert.ok(full.ms < 200);

  noErrors(errors);
  await context.close();
});

test('level clear: coins (flawless / not), reward screen, saves, manual continue, skin unlock', async () => {
  const { page, context, errors } = await open();
  await playAsGuest(page);
  await page.waitForTimeout(100);

  // flawless clear of level 3
  await startLevel(page, { level: 3, eaten: T(3) - 1 });
  await place(page, { snake: [[10, 10], [9, 10], [8, 10], [7, 10], [6, 10]], dir: [1, 0], food: [11, 10] });
  await tick(page);
  let s = await snap(page);
  assert.strictEqual(s.phase, 'levelup');
  const expected = await S(page, () => window.__snake.Rules.levelReward(3, { flawless: true }));
  assert.strictEqual(s.coins, expected.coins, 'coins = base + level bonus + flawless bonus');
  assert.strictEqual(s.level, 4);
  assert.strictEqual(s.lives, 5);
  assert.strictEqual(await page.getAttribute('#overlay', 'data-variant'), 'reward');
  const rows = await page.locator('#overlayRewards li').allTextContents();
  assert.ok(rows.some((r) => /Level clear/.test(r)), rows.join('|'));
  assert.ok(rows.some((r) => /Flawless/.test(r)), rows.join('|'));
  assert.ok(rows.some((r) => /Emerald Viper/.test(r)), 'clearing level 3 unlocks a skin');
  await shot(page, 'reward-overlay');

  const savedProfile = await store(page, 'snake_profile:guest');
  assert.strictEqual(savedProfile.coins, expected.coins, 'wallet saved immediately');
  assert.ok(savedProfile.skins.owned.includes('viper'));
  const savedRun = await store(page, 'snake_game_progress:guest');
  assert.strictEqual(savedRun.level, 4, 'run saved at the next level');

  // the reward screen waits for the player (Next level + Home)
  await wait(3000);
  assert.strictEqual(await phase(page), 'levelup', 'no auto-advance: the player reads the reward');
  assert.deepStrictEqual(await page.locator('#overlayActions button').allTextContents(), ['Home']);
  await page.click('#overlayBtn');
  await waitPhase(page, 'countdown', 1500);
  await waitPhase(page, 'playing', 6000);
  s = await snap(page);
  assert.strictEqual(s.level, 4);
  assert.strictEqual(s.eaten, 0);

  // a clear after losing a life pays no flawless bonus
  await startLevel(page, { level: 4, eaten: T(4) - 1, lives: 4, deaths: 1 });
  await place(page, { snake: [[10, 10], [9, 10], [8, 10]], dir: [1, 0], food: [11, 10] });
  const c0 = (await snap(page)).coins;
  await tick(page);
  s = await snap(page);
  const plain = await S(page, () => window.__snake.Rules.levelReward(4, { flawless: false }).coins);
  assert.strictEqual(s.coins - c0, plain, 'no flawless bonus after a lost life');

  await page.click('#overlayBtn');
  assert.strictEqual(await phase(page), 'countdown');
  await waitPhase(page, 'playing', 6000);

  // hard level pays the bonus
  await startLevel(page, { level: 5, eaten: T(5) - 1 });
  await S(page, () => {
    const st = window.__snake.state;
    st.enemies = [];
    st.tickMs = 1e9;
  });
  await place(page, { snake: [[10, 10], [9, 10], [8, 10]], dir: [1, 0], food: [11, 10] });
  const c1 = (await snap(page)).coins;
  await tick(page);
  s = await snap(page);
  const hardExpected = await S(page, () => window.__snake.Rules.levelReward(5, { flawless: true }));
  assert.ok(hardExpected.parts.some((p) => p.id === 'hard'));
  assert.strictEqual(s.coins - c1, hardExpected.coins);
  assert.ok(await S(page, () => window.__snake.state.profile.skins.owned.includes('ember')), 'level 5 unlocks Scarlet King');

  noErrors(errors);
  await context.close();
});

test('game over retries the CURRENT level only: earlier levels, coins, skins, streak and best score stay', async () => {
  const { page, context, errors } = await open();
  await playAsGuest(page);
  await S(page, () => {
    const s = window.__snake;
    s.state.profile.coins = 120;
    s.state.profile.stats.highest = 4; // levels 1-4 cleared, playing level 5
    s.persistProfile();
  });
  await startLevel(page, { level: 5, eaten: 2, lives: 1 });
  await S(page, () => {
    window.__snake.state.score = 33; // 31 banked from earlier levels + 2 eaten here
    window.__snake.state.best = 0;
    window.__snake.state.enemies = [];
  });
  await place(page, { snake: [[28, 10], [27, 10], [26, 10], [25, 10], [24, 10]], dir: [1, 0], food: [3, 3] });
  await tick(page);
  const s = await snap(page);
  assert.strictEqual(s.phase, 'over');
  assert.strictEqual(s.lives, 0);
  assert.strictEqual(await page.getAttribute('#overlay', 'data-variant'), 'over');
  assert.strictEqual((await page.textContent('#overlayBtn')).trim(), 'Retry level');
  assert.deepStrictEqual(await page.locator('#overlayActions button').allTextContents(), ['Home']);
  const run = await store(page, 'snake_game_progress:guest');
  assert.deepStrictEqual({ l: run.level, sc: run.score, li: run.lives, e: run.eaten }, { l: 5, sc: 31, li: 5, e: 0 }, 'retry state saved right away: same level, level-start score, full lives');
  const profile = await store(page, 'snake_profile:guest');
  assert.strictEqual(profile.coins, 120, 'coins kept');
  assert.strictEqual(profile.stats.highest, 4, 'cleared levels stay cleared');
  assert.ok(profile.best >= 33, 'best score kept');
  assert.strictEqual(profile.stats.games, 1);

  // a reload on the game-over screen must not bring the failed attempt back
  await page.reload({ waitUntil: 'load' });
  const r = await snap(page);
  assert.deepStrictEqual({ l: r.level, sc: r.score, li: r.lives, e: r.eaten }, { l: 5, sc: 31, li: 5, e: 0 });
  await page.evaluate(() => window.__snake.startCountdown); // still the same page, nothing else needed

  // lose again, then retry with the button
  await startLevel(page, { level: 5, eaten: 2, lives: 1 });
  await S(page, () => { window.__snake.state.score = 33; window.__snake.state.enemies = []; });
  await place(page, { snake: [[28, 10], [27, 10], [26, 10], [25, 10], [24, 10]], dir: [1, 0], food: [3, 3] });
  await tick(page);
  assert.strictEqual(await phase(page), 'over');
  await page.keyboard.press('Space');
  await waitPhase(page, 'countdown', 1500);
  const n = await snap(page);
  assert.deepStrictEqual({ l: n.level, sc: n.score, li: n.lives, e: n.eaten }, { l: 5, sc: 31, li: 5, e: 0 }, 'level 5 restarts, not level 1');

  // Home from the game-over screen: back in the lobby, still level 5 with full lives
  await waitPhase(page, 'playing', 6000);
  await S(page, () => { window.__snake.state.tickMs = 1e9; window.__snake.state.lives = 1; window.__snake.state.enemies = []; });
  await place(page, { snake: [[28, 10], [27, 10], [26, 10], [25, 10], [24, 10]], dir: [1, 0], food: [3, 3] });
  await tick(page);
  assert.strictEqual(await phase(page), 'over');
  await page.click('#overlayActions button[data-action="home"]');
  await page.waitForSelector('#lobby', { state: 'visible' });
  assert.ok(await page.isHidden('#app'));
  assert.strictEqual((await page.textContent('#heroLevel')).trim(), '5');

  // level 4 was cleared before: replaying it pays 40 %
  await gotoTab(page, 'levels');
  await page.fill('#gotoInput', '4');
  await page.click('#gotoForm button[type=submit]');
  assert.match(await page.textContent('#lsMeta'), /Replay \+/);
  await page.click('#lsPlay');
  await waitPhase(page, 'playing', 6000);
  assert.strictEqual((await snap(page)).level, 4);
  await S(page, () => { window.__snake.state.tickMs = 1e9; window.__snake.state.enemies = []; });
  await place(page, { snake: [[10, 10], [9, 10], [8, 10]], dir: [1, 0], food: [11, 10] });
  await S(page, () => { window.__snake.state.eatenInLevel = window.__snake.state.target - 1; });
  const before = (await snap(page)).coins;
  await tick(page);
  const after = await snap(page);
  const replay = await S(page, () => window.__snake.Rules.levelReward(4, { flawless: true, replay: true }).coins);
  assert.strictEqual(after.coins - before, replay);
  assert.ok(replay < (await S(page, () => window.__snake.Rules.levelReward(4, { flawless: true }).coins)));

  noErrors(errors);
  await context.close();
});

test('progress survives a reload (level, score, lives, pills eaten, coins)', async () => {
  const { page, context, errors } = await open();
  await playAsGuest(page);
  await startLevel(page, { level: 4, eaten: 3, lives: 3 });
  await S(page, () => {
    window.__snake.state.score = 21;
    window.__snake.saveProgress();
    window.__snake.state.profile.coins = 77;
    window.__snake.persistProfile();
  });
  await page.reload({ waitUntil: 'load' });
  const s = await snap(page);
  assert.strictEqual(s.level, 4);
  assert.strictEqual(s.score, 21);
  assert.strictEqual(s.lives, 3);
  assert.strictEqual(s.eaten, 3);
  assert.strictEqual(s.coins, 77);
  assert.ok(await page.isHidden('#gate'), 'still signed in as guest after a reload');
  assert.strictEqual(s.phase, 'ready');
  assert.strictEqual(s.len, 3 + 3, 'snake length restored from pills eaten');
  noErrors(errors);
  await context.close();
});

test('daily streak: claim, once per day, consecutive days grow, a gap resets, day 7 unlocks a skin, clock going backwards is safe', async () => {
  const { page, context, errors } = await open({ contextOptions: { timezoneId: 'Asia/Kolkata' } });
  const day = (d) => new Date(`2026-03-${String(d).padStart(2, '0')}T12:00:00+05:30`);
  await page.clock.setFixedTime(day(10));
  await page.reload({ waitUntil: 'load' });
  await page.click('#guestBtn');
  await page.waitForSelector('#dailyBanner', { state: 'visible' }); // the lobby says a reward is waiting
  assert.ok(await page.isVisible('#rewardDot'), 'red dot on the Rewards tab');
  await page.click('#dailyBanner');
  await page.waitForSelector('#tab-rewards', { state: 'visible' });
  assert.ok(await page.isEnabled('#claimBtn'));
  assert.match(await page.textContent('#claimBtn'), /\+20/);
  await shot(page, 'rewards-day1');
  await page.click('#claimBtn');
  let s = await snap(page);
  assert.strictEqual(s.coins, 20);
  assert.strictEqual(s.streak, 1);
  assert.ok(await page.isDisabled('#claimBtn'), 'only once a day');
  assert.ok(await page.isHidden('#dailyBanner'), 'banner gone after claiming');
  await S(page, () => window.__snake.claimDaily());
  assert.strictEqual((await snap(page)).coins, 20, 'a second claim on the same day pays nothing');

  // next day → day 2 (+30)
  await page.clock.setFixedTime(day(11));
  await S(page, () => window.__snake.updateRewardsUI());
  assert.ok(await page.isVisible('#rewardDot'), 'red dot says a reward is waiting');
  await S(page, () => window.__snake.claimDaily());
  s = await snap(page);
  assert.strictEqual(s.coins, 50);
  assert.strictEqual(s.streak, 2);

  // clock set back: still claimed, nothing breaks
  await page.clock.setFixedTime(day(9));
  await S(page, () => {
    window.__snake.updateRewardsUI();
    window.__snake.claimDaily();
  });
  assert.strictEqual((await snap(page)).coins, 50);
  assert.strictEqual((await snap(page)).streak, 2);

  // a missed day resets the streak to day 1
  await page.clock.setFixedTime(day(14));
  await S(page, () => window.__snake.claimDaily());
  s = await snap(page);
  assert.strictEqual(s.streak, 1, 'missed days reset the streak');
  assert.strictEqual(s.coins, 70);

  // seven days in a row: 20 + 30 + 40 + 60 + 80 + 120 + 250, and the Royal Python skin
  for (let d = 15; d <= 20; d++) {
    await page.clock.setFixedTime(day(d));
    await S(page, () => window.__snake.claimDaily());
  }
  s = await snap(page);
  assert.strictEqual(s.streak, 7);
  assert.strictEqual(s.coins, 70 + 30 + 40 + 60 + 80 + 120 + 250);
  const owned = await S(page, () => window.__snake.state.profile.skins.owned);
  assert.ok(owned.includes('python'), 'a 7-day streak unlocks Royal Python');

  // day 8 wraps back to the start of the cycle
  await page.clock.setFixedTime(day(21));
  await S(page, () => window.__snake.claimDaily());
  assert.strictEqual((await snap(page)).coins, 70 + 30 + 40 + 60 + 80 + 120 + 250 + 20);

  // and the streak is saved
  const saved = await store(page, 'snake_profile:guest');
  assert.strictEqual(saved.streak.lastClaim, '2026-03-21');
  noErrors(errors);
  await context.close();
});

test('skins: buy with coins, equip, locked skins stay locked, choice is saved', async () => {
  const { page, context, errors } = await open();
  await playAsGuest(page);
  await S(page, () => {
    window.__snake.state.profile.coins = 399;
    window.__snake.persistProfile();
    window.__snake.updateRewardsUI();
  });
  await gotoTab(page, 'shop');
  await page.click('.skin[data-skin="albino"]');
  assert.strictEqual((await snap(page)).coins, 399, 'cannot buy with 399 coins');
  assert.match(await page.textContent('#shopMsg'), /not enough coins/i);
  await page.click('.skin[data-skin="obsidian"]');
  assert.ok(!(await S(page, () => window.__snake.state.profile.skins.owned.includes('obsidian'))), 'level-locked skin stays locked');

  await S(page, () => {
    window.__snake.state.profile.coins = 450;
    window.__snake.updateRewardsUI();
  });
  await page.click('.skin[data-skin="albino"]');
  let s = await snap(page);
  assert.strictEqual(s.coins, 50, '400 coins spent');
  assert.strictEqual(await S(page, () => window.__snake.state.profile.skins.selected), 'albino', 'bought skin is equipped');
  await shot(page, 'shop-skins');
  await page.click('.skin[data-skin="coral"]');
  assert.strictEqual(await S(page, () => window.__snake.state.profile.skins.selected), 'coral');
  await page.click('.skin[data-skin="albino"]');
  assert.strictEqual((await snap(page)).coins, 50, 'owned skins are free to re-equip');
  await page.reload({ waitUntil: 'load' });
  assert.strictEqual(await S(page, () => window.__snake.state.profile.skins.selected), 'albino', 'skin saved');
  assert.strictEqual((await snap(page)).coins, 50);
  noErrors(errors);
  await context.close();
});

test('Google sign-in (mocked Google): sign in, separate wallet, sign out, sign back in', async () => {
  const { page, context, errors } = await open({ google: true });
  await page.waitForSelector('#gateGoogle .fake-google');
  assert.ok(await page.isHidden('#gateGoogleNote'), 'no warning when a Client ID is set');
  assert.strictEqual(await S(page, () => window.__gsiInit), 1);

  await S(page, (t) => (window.__nextCredential = t), makeToken());
  await page.click('#gateGoogle .fake-google');
  await page.waitForSelector('#gate', { state: 'hidden' });
  assert.strictEqual((await page.textContent('#accountLabel')).trim(), 'Priya');
  const session = await store(page, 'snake_session');
  assert.deepStrictEqual({ p: session.provider, id: session.id, name: session.name, email: session.email }, {
    p: 'google',
    id: 'g_1234567890',
    name: 'Priya Sharma',
    email: 'priya@example.com',
  });

  // claim the daily reward in the Rewards tab
  await page.waitForSelector('#dailyBanner', { state: 'visible' });
  await gotoTab(page, 'rewards');
  await page.click('#claimBtn');
  assert.strictEqual((await snap(page)).coins, 20);
  assert.ok(await store(page, 'snake_profile:g_1234567890'), 'wallet saved under the Google account');
  assert.strictEqual(await store(page, 'snake_profile:guest'), null, 'guest wallet untouched');

  // account dialog shows who is signed in
  await page.click('#profileBtn');
  assert.match(await page.textContent('#accountName'), /Priya Sharma/);
  assert.match(await page.textContent('#accountMeta'), /priya@example\.com/);
  assert.ok(await page.isHidden('#accountUpgrade'), 'no "sign in with Google" prompt for a Google account');
  assert.match(await page.textContent('#signOutBtn'), /Sign out/);
  await shot(page, 'account-google');
  await page.click('#signOutBtn');
  assert.ok(await page.isVisible('#gate'), 'back to the login screen');
  assert.strictEqual(await store(page, 'snake_session'), null);
  assert.strictEqual(await S(page, () => window.__autoSelectOff), true, 'Google auto sign-in switched off');
  assert.ok(await store(page, 'snake_profile:g_1234567890'), 'signing out keeps the saved progress');
  assert.strictEqual((await snap(page)).coins, 0, 'nothing of the old account stays on screen');

  // guest has its own empty wallet
  await page.click('#guestBtn');
  assert.strictEqual((await snap(page)).coins, 0);

  // sign in again from the account dialog → the old wallet is back
  await page.click('#profileBtn');
  await page.click('#signOutBtn'); // "Switch account"
  await page.waitForSelector('#gateGoogle .fake-google');
  await S(page, (t) => (window.__nextCredential = t), makeToken());
  await page.click('#gateGoogle .fake-google');
  await page.waitForSelector('#gate', { state: 'hidden' });
  assert.strictEqual((await snap(page)).coins, 20, 'same Google account → same wallet');
  noErrors(errors);
  await context.close();
});

test('guest → Google: the guest run and wallet carry over once', async () => {
  const { page, context, errors } = await open({ google: true });
  await playAsGuest(page);
  await S(page, () => {
    const s = window.__snake;
    s.state.level = 4;
    s.state.score = 15;
    s.state.profile.coins = 90;
    s.saveProgress();
    s.persistProfile();
  });
  await page.click('#profileBtn');
  await page.waitForSelector('#accountGoogle .fake-google');
  await S(page, (t) => (window.__nextCredential = t), makeToken({ sub: '555' }));
  await page.click('#accountGoogle .fake-google');
  await page.waitForSelector('#accountDialog', { state: 'hidden' });
  const s = await snap(page);
  assert.strictEqual(s.level, 4);
  assert.strictEqual(s.score, 15);
  assert.strictEqual(s.coins, 90);
  assert.strictEqual((await store(page, 'snake_session')).id, 'g_555');
  assert.strictEqual((await store(page, 'snake_profile:guest')).coins, 90, 'guest data is copied, not moved');
  noErrors(errors);
  await context.close();
});

test('flow: lobby first, game screen shows only the board + score, target, lives; settings, profile and coins stay outside', async () => {
  const { page, context, errors } = await open({ viewport: { width: 390, height: 844 } });
  await playAsGuest(page);
  // lobby: all four tabs, profile, coins, settings
  for (const id of ['#profileBtn', '#coinsBtn', '#settingsBtn', '#tabbtn-play', '#tabbtn-levels', '#tabbtn-rewards', '#tabbtn-shop', '#playBtn']) {
    assert.ok(await page.isVisible(id), `${id} visible in the lobby`);
  }
  assert.ok(await page.isHidden('#app'), 'game screen hidden in the lobby');
  assert.strictEqual(await phase(page), 'ready', 'nothing runs in the lobby');

  await page.click('#coinsBtn');
  assert.ok(await page.isVisible('#tab-shop'), 'coin chip opens the shop');

  await gotoTab(page, 'play');
  await page.click('#playBtn');
  await page.waitForSelector('#app', { state: 'visible' });
  assert.ok(await page.isHidden('#lobby'));
  await waitPhase(page, 'countdown', 1500);
  for (const id of ['#profileBtn', '#coinsBtn', '#settingsBtn', '#coinLabel', '#accountLabel', '.tabbar', '#levelLabel', '#bestLabel']) {
    assert.ok(!(await page.locator(id).first().isVisible().catch(() => false)), `${id} must not show inside the game`);
  }
  for (const id of ['#scoreLabel', '#eatenLabel', '#targetLabel', '#livesLabel', '#gameCanvas', '#pauseBtn']) {
    assert.ok(await page.isVisible(id), `${id} visible inside the game`);
  }
  const hudText = (await page.textContent('.stats')).replace(/\s+/g, ' ').trim();
  assert.ok(!/level|coin|best/i.test(hudText), `HUD text: ${hudText}`);
  assert.deepStrictEqual(await page.locator('#app .stat-label').allTextContents(), ['Score', 'Target', 'Lives']);

  // the level only appears in the overlay text
  assert.match(await page.textContent('#overlayKicker'), /Level 1/);
  await waitPhase(page, 'playing', 6000);
  await page.keyboard.press('Space');
  assert.strictEqual(await phase(page), 'paused');
  assert.deepStrictEqual(await page.locator('#overlayActions button').allTextContents(), ['Restart level', 'Home']);
  await shot(page, 'flow-paused');

  // settings keys do nothing in the lobby: Space must not start a game from there
  await page.click('#overlayActions button[data-action="home"]');
  await page.waitForSelector('#lobby', { state: 'visible' });
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowUp');
  await wait(150);
  assert.ok(['paused', 'ready'].includes(await phase(page)), 'keys are ignored in the lobby');
  assert.ok(await page.isHidden('#app'));

  // back in: the paused level resumes where it was
  await page.click('#playBtn');
  await waitPhase(page, 'countdown', 1500);
  assert.strictEqual((await snap(page)).level, 1);
  noErrors(errors);
  await context.close();
});

test('levels tab: 1-10,000, only the visible rows exist, unlock rule, jump to a level, play and replay', async () => {
  const { page, context, errors } = await open({ viewport: { width: 390, height: 844 } });
  await playAsGuest(page);
  await S(page, () => {
    const s = window.__snake;
    s.state.profile.stats.highest = 12; // levels 1-12 cleared, 13 is next
    s.state.profile.stats.paid = 12;
    s.state.level = 13;
    s.persistProfile();
    s.saveProgress();
    s.resetLevel(false);
    s.refreshLobby();
  });
  await gotoTab(page, 'levels');
  assert.match(await page.textContent('#levelsSummary'), /Cleared 12 of 10,000/);
  const cells = await page.locator('.lvl').count();
  assert.ok(cells > 6 && cells < 300, `virtualized: ${cells} cells in the DOM`);
  assert.ok(await page.locator('.lvl[data-level="1"].cleared').count(), 'level 1 marked cleared');
  assert.ok(await page.locator('.lvl[data-level="13"].next').count() || (await page.locator('.lvl[data-level="13"]').count()) === 0, 'level 13 is the next one');

  // jump far ahead: locked, cannot be played
  await page.fill('#gotoInput', '9999');
  await page.click('#gotoForm button[type=submit]');
  await page.waitForSelector('.lvl[data-level="9999"]');
  assert.ok(await page.locator('.lvl[data-level="9999"].locked').count());
  assert.match(await page.textContent('#lsTitle'), /9,999/);
  assert.match(await page.textContent('#lsMeta'), /Locked/);
  assert.ok(await page.isDisabled('#lsPlay'));
  assert.ok((await page.locator('.lvl').count()) < 300, 'still virtualized far down the list');
  await shot(page, 'levels-9999');

  // 10,000 exists and is clamped
  await page.fill('#gotoInput', '99999');
  await page.click('#gotoForm button[type=submit]');
  assert.strictEqual(await page.inputValue('#gotoInput'), '10000');
  await page.waitForSelector('.lvl[data-level="10000"]');
  assert.match(await page.textContent('#lsTitle'), /10,000/);

  // the real scroll also renders new rows
  await S(page, () => { document.getElementById('levelsScroll').scrollTop = 0; });
  await page.waitForSelector('.lvl[data-level="1"]');
  await S(page, () => { document.getElementById('levelsScroll').scrollTop = 40000; });
  await page.waitForFunction(() => !document.querySelector('.lvl[data-level="1"]'));

  // "Latest" goes to the next unlocked level; Play starts it
  await page.click('#gotoCurrent');
  await page.waitForSelector('.lvl[data-level="13"]');
  assert.match(await page.textContent('#lsTitle'), /Level 13/);
  assert.ok(await page.isEnabled('#lsPlay'));
  assert.strictEqual((await page.textContent('#lsPlay')).trim(), 'Play');

  // replay a cleared level (5, a hard one): label says Replay, and the half-played level 13 is dropped
  await page.fill('#gotoInput', '5');
  await page.click('#gotoForm button[type=submit]');
  assert.strictEqual((await page.textContent('#lsPlay')).trim(), 'Replay');
  assert.match(await page.textContent('#lsMeta'), /Hard/);
  await page.click('#lsPlay');
  await waitPhase(page, 'countdown', 1500);
  let s = await snap(page);
  assert.strictEqual(s.level, 5);
  assert.strictEqual(await S(page, () => window.__snake.state.enemies.length), 2, 'level 5 has two rivals');
  const saved = await store(page, 'snake_game_progress:guest');
  assert.strictEqual(saved.level, 5);

  // a level beyond the frontier cannot be forced
  assert.strictEqual(await S(page, () => window.__snake.selectLevel(14)), false);
  assert.strictEqual(await S(page, () => window.__snake.selectLevel(13)), true);

  // clearing level 10,000 stays on 10,000
  await S(page, () => {
    const st = window.__snake;
    st.state.profile.stats.highest = 9999;
    st.state.profile.stats.paid = 9999;
    st.state.level = 10000;
  });
  await startLevel(page, { level: 10000, eaten: T(10000) - 1 });
  await S(page, () => { window.__snake.state.enemies = []; });
  await place(page, { snake: [[10, 10], [9, 10], [8, 10]], dir: [1, 0], food: [11, 10] });
  await tick(page);
  s = await snap(page);
  assert.strictEqual(s.phase, 'levelup');
  assert.strictEqual(s.level, 10000, 'the ladder ends at 10,000');
  assert.match(await page.textContent('#overlayText'), /all 10,000 levels/);
  assert.strictEqual(await S(page, () => window.__snake.state.profile.stats.highest), 10000);
  noErrors(errors);
  await context.close();
});

test('e-mail accounts: create, sign in, wrong password, lockout, duplicate, guest carry-over, forgot password, separate saves', async () => {
  const { page, context, errors } = await open({ viewport: { width: 390, height: 844 } });
  const submit = () => page.click('#emailSubmit');
  const msg = async () => (await page.textContent('#emailError')).trim();

  // create-account validation
  await page.click('#modeCreate');
  assert.ok(await page.isVisible('#nameField'));
  await page.fill('#emailInput', 'not-an-email');
  await page.fill('#passwordInput', 'longenough1');
  await submit();
  assert.match(await msg(), /valid e-mail/i);
  await page.fill('#emailInput', 'Kiran@Gmail.com');
  await page.fill('#passwordInput', 'short');
  await submit();
  assert.match(await msg(), /8 to 128/);

  // show/hide password
  assert.strictEqual(await page.getAttribute('#passwordInput', 'type'), 'password');
  await page.click('#pwToggle');
  assert.strictEqual(await page.getAttribute('#passwordInput', 'type'), 'text');
  await page.click('#pwToggle');

  // create → lobby, signed in under an e_ id, password not stored in clear
  await page.fill('#nameField input', 'Kiran Kumar');
  await page.fill('#passwordInput', 'correct horse 42');
  await submit();
  await page.waitForSelector('#gate', { state: 'hidden' });
  assert.strictEqual((await page.textContent('#accountLabel')).trim(), 'Kiran');
  const session = await store(page, 'snake_session');
  assert.strictEqual(session.provider, 'email');
  assert.match(session.id, /^e_[0-9a-f]{24}$/);
  assert.strictEqual(session.email, 'kiran@gmail.com');
  const raw = await S(page, () => localStorage.getItem('snake_users'));
  assert.ok(!raw.includes('correct horse'), 'password never stored');
  assert.ok(raw.includes('"hash"') && raw.includes('"salt"'));
  await S(page, () => { const s = window.__snake; s.state.profile.coins = 55; s.persistProfile(); s.refreshLobby(); });
  await page.click('#profileBtn');
  assert.match(await page.textContent('#accountMeta'), /kiran@gmail\.com/);
  assert.ok(await page.isHidden('#accountUpgrade'));
  await page.click('#closeAccountBtn');

  // survives a reload
  await page.reload({ waitUntil: 'load' });
  assert.ok(await page.isHidden('#gate'));
  assert.strictEqual((await snap(page)).coins, 55);

  // sign out → gate; wrong password, unknown account, duplicate create
  await page.click('#profileBtn');
  await page.click('#signOutBtn');
  await page.waitForSelector('#gate', { state: 'visible' });
  await page.fill('#emailInput', 'kiran@gmail.com');
  await page.fill('#passwordInput', 'nope nope nope');
  await submit();
  await page.waitForFunction(() => /not right/.test(document.getElementById('emailError').textContent));
  await page.fill('#emailInput', 'nobody@example.com');
  await submit();
  await page.waitForFunction(() => /no account/i.test(document.getElementById('emailError').textContent));
  await page.click('#modeCreate');
  await page.fill('#emailInput', 'kiran@gmail.com');
  await page.fill('#passwordInput', 'another password');
  await submit();
  await page.waitForFunction(() => /already exists/i.test(document.getElementById('emailError').textContent));
  assert.ok(await page.isVisible('#gate'), 'still on the login screen');
  await page.click('#modeSignIn');

  // five wrong passwords lock the address
  await page.fill('#emailInput', 'kiran@gmail.com');
  for (let i = 0; i < 5; i++) {
    await page.fill('#passwordInput', 'wrong password ' + i);
    await submit();
    await page.waitForFunction((n) => document.getElementById('emailError').textContent.length > 0 && !document.getElementById('emailSubmit').disabled, i);
  }
  await page.fill('#passwordInput', 'correct horse 42');
  await submit();
  await page.waitForFunction(() => /too many/i.test(document.getElementById('emailError').textContent));
  assert.ok(await page.isVisible('#gate'), 'locked out even with the right password for a moment');

  // forgot password: two-tap remove, then create again with a new password (old save is gone)
  const oldId = await S(page, () => Object.keys(JSON.parse(localStorage.getItem('snake_users')))[0]);
  assert.ok(await store(page, 'snake_profile:' + oldId), 'the old account has a saved wallet');
  await page.click('#forgotBtn');
  assert.ok(await page.isVisible('#forgotBox'));
  await page.click('#removeAccountBtn');
  assert.match(await page.textContent('#removeAccountBtn'), /again/i);
  await page.click('#removeAccountBtn');
  await page.waitForFunction(() => /removed/i.test(document.getElementById('emailError').textContent));
  assert.strictEqual(await page.getAttribute('#modeCreate', 'aria-selected'), 'true');
  assert.strictEqual(await store(page, 'snake_profile:' + oldId), null, 'removing the account deletes its save');
  await page.fill('#passwordInput', 'brand new password');
  await submit();
  await page.waitForSelector('#gate', { state: 'hidden' });
  assert.strictEqual((await snap(page)).coins, 0, 'a recreated account starts fresh');

  // a second account has its own save
  await page.click('#profileBtn');
  await page.click('#signOutBtn');
  await page.click('#modeCreate');
  await page.fill('#emailInput', 'second@example.com');
  await page.fill('#passwordInput', 'second password 1');
  await submit();
  await page.waitForSelector('#gate', { state: 'hidden' });
  const ids = await S(page, () => Object.keys(JSON.parse(localStorage.getItem('snake_users'))));
  assert.strictEqual(ids.length, 2);
  noErrors(errors);
  await context.close();
});

test('guest → e-mail: the guest run and wallet carry over once when the guest creates an account', async () => {
  const { page, context, errors } = await open({ viewport: { width: 390, height: 844 } });
  await playAsGuest(page);
  await S(page, () => {
    const s = window.__snake;
    s.state.level = 6;
    s.state.score = 40;
    s.state.profile.coins = 210;
    s.state.profile.stats.highest = 5;
    s.saveProgress();
    s.persistProfile();
  });
  await page.click('#profileBtn');
  assert.ok(await page.isVisible('#accountUpgrade'));
  await page.click('#upgradeEmailBtn');
  await page.waitForSelector('#gate', { state: 'visible' });
  assert.ok(await page.isVisible('#gateBackBtn'), 'can go back');
  assert.ok(await page.isHidden('#gateGuest'), 'no guest button while upgrading');
  assert.strictEqual(await page.getAttribute('#modeCreate', 'aria-selected'), 'true');
  await page.fill('#emailInput', 'carry@example.com');
  await page.fill('#passwordInput', 'carry over 123');
  await page.click('#emailSubmit');
  await page.waitForSelector('#gate', { state: 'hidden' });
  const s = await snap(page);
  assert.strictEqual(s.level, 6);
  assert.strictEqual(s.score, 40);
  assert.strictEqual(s.coins, 210);
  assert.strictEqual((await store(page, 'snake_profile:guest')).coins, 210, 'guest data is copied, not moved');
  assert.strictEqual((await store(page, 'snake_session')).provider, 'email');

  // "Start over" in Settings: level 1 again, coins kept, replays pay less
  await page.click('#settingsBtn');
  await page.click('#resetProgressBtn');
  assert.match(await page.textContent('#resetProgressBtn'), /again/i);
  await page.click('#resetProgressBtn');
  const r = await snap(page);
  assert.strictEqual(r.level, 1);
  assert.strictEqual(r.score, 0);
  assert.strictEqual(r.coins, 210, 'coins kept');
  assert.strictEqual(await S(page, () => window.__snake.state.profile.stats.highest), 0, 'level progress reset');
  assert.strictEqual(await S(page, () => window.__snake.state.profile.stats.paid), 5, 'paid levels remembered, so they cannot be farmed');
  noErrors(errors);
  await context.close();
});

test('Google sign-in rejects a wrong audience, an expired token and garbage', async () => {
  const { page, context, errors } = await open({ google: true });
  await page.waitForSelector('#gateGoogle .fake-google');
  const cases = [
    [makeToken({ aud: 'someone-elses-app' }), /different app/i],
    [makeToken({ exp: Math.floor(Date.now() / 1000) - 3600 }), /expired/i],
    ['not-a-token', /unexpected response/i],
    [makeToken({ iss: 'https://evil.example' }), /unexpected response/i],
  ];
  for (const [token, message] of cases) {
    await S(page, (t) => (window.__nextCredential = t), token);
    await page.click('#gateGoogle button');
    await page.waitForSelector('#gateGoogleNote:not([hidden])');
    assert.match(await page.textContent('#gateGoogleNote'), message);
    assert.ok(await page.isVisible('#gate'), 'stays on the login screen');
    assert.strictEqual(await store(page, 'snake_session'), null);
    // the real button is replaced by the placeholder after an error: reload the page for the next case
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#gateGoogle .fake-google');
  }
  noErrors(errors);
  await context.close();
});

test('Google sign-in explains itself when Google cannot be reached', async () => {
  const ctx2 = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  const p2 = await ctx2.newPage();
  await p2.route('**/config.js', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replace("googleClientId: ''", `googleClientId: '${CLIENT_ID}'`) });
  });
  await p2.route('https://accounts.google.com/**', (route) => route.abort());
  await p2.goto(`${BASE}/index.html?test&nointro&nosw`);
  await p2.waitForSelector('#gateGoogleNote:not([hidden])', { timeout: 15000 });
  assert.match(await p2.textContent('#gateGoogleNote'), /could not reach google/i);
  assert.ok(await p2.isDisabled('#gateGoogle button'));
  await p2.click('#guestBtn'); // the game is still playable
  assert.ok(await p2.isHidden('#gate'));
  await ctx2.close();
});

test('graphics quality: tiers, canvas size caps, saved choice, auto step-down', async () => {
  const { page, context, errors } = await open({ viewport: { width: 1280, height: 800 }, contextOptions: { deviceScaleFactor: 2 } });
  await playAsGuest(page);

  const sizeOf = async () => S(page, () => { window.__snake.showScreen('game'); return { q: window.__snake.Render.getQuality(), w: document.getElementById('gameCanvas').width }; });
  await S(page, () => window.__snake.setQualityPref('low'));
  let q = await sizeOf();
  assert.strictEqual(q.q, 'low');
  assert.ok(q.w <= 1024, `low tier canvas ${q.w}px`);
  await S(page, () => window.__snake.setQualityPref('medium'));
  const m = await sizeOf();
  assert.strictEqual(m.q, 'medium');
  assert.ok(m.w <= 2048 && m.w >= q.w);
  await S(page, () => window.__snake.setQualityPref('high'));
  const h = await sizeOf();
  assert.strictEqual(h.q, 'high');
  assert.ok(h.w <= 4096 && h.w >= m.w);

  // through the real settings dialog (it lives in the lobby)
  await S(page, () => window.__snake.showScreen('lobby'));
  await page.click('#settingsBtn');
  await page.selectOption('#qualitySelect', 'low');
  assert.strictEqual((await sizeOf()).q, 'low');
  assert.match(await page.textContent('#qualityNow'), /low/);
  await page.click('#closeSettingsBtn');
  await page.reload({ waitUntil: 'load' });
  assert.strictEqual((await sizeOf()).q, 'low', 'quality choice saved');

  // auto: sustained slow frames step the tier down; a fast streak does not bounce it back up
  await S(page, () => window.__snake.setQualityPref('auto'));
  await S(page, () => {
    const s = window.__snake;
    s.Render.setQuality('high');
    s.quality.ceiling = 0;
    s.quality.lastChange = 0;
    for (let i = 0; i < 90; i++) s.monitorFrame(45, 10000);
  });
  assert.strictEqual((await sizeOf()).q, 'medium', 'slow window → one tier down');
  await S(page, () => {
    for (let i = 0; i < 90 * 4; i++) window.__snake.monitorFrame(16, 20000 + i);
  });
  assert.strictEqual((await sizeOf()).q, 'medium', 'does not climb back into a tier that struggled');
  noErrors(errors);
  await context.close();
});

test('performance: a bot plays a 10-pill level; ticks stay cheap and rendering keeps up', async () => {
  const { page, context, errors } = await open();
  await playAsGuest(page);
  await startLevel(page, { level: 1 });
  const out = await S(page, () => {
    const s = window.__snake;
    const R = s.Rules;
    let ticks = 0;
    let worst = 0;
    const t0 = performance.now();
    const startLevelNo = s.state.level;
    while (ticks < 6000 && s.state.phase === 'playing' && s.state.level === startLevelNo) {
      s.fillOcc();
      const dir = R.pickRivalMove(s.occ, s.state.snake[0], s.state.food);
      if (dir) s.setDirection(dir);
      const a = performance.now();
      s.gameTick();
      worst = Math.max(worst, performance.now() - a);
      ticks++;
    }
    return { ticks, worst, avg: (performance.now() - t0) / ticks, phase: s.state.phase, level: s.state.level, eaten: s.state.eatenInLevel, target: s.state.target };
  });
  assert.ok(out.avg < 2, `average logic tick ${out.avg.toFixed(3)} ms`);
  assert.ok(out.worst < 25, `worst logic tick ${out.worst.toFixed(2)} ms`);
  assert.ok(out.level > 1 || out.phase === 'levelup' || out.eaten >= 5, `bot got through the level or far into it: ${JSON.stringify(out)}`);

  // rendering: measure real frames in the browser at the high tier
  await S(page, () => {
    const s = window.__snake;
    s.setQualityPref('high');
    s.resetLevel(false);
    s.state.tickMs = 120;
    s.beginPlay();
  });
  const fps = await page.evaluate(
    () =>
      new Promise((resolve) => {
        let n = 0;
        const t0 = performance.now();
        const loop = (t) => {
          n++;
          if (t - t0 < 2000) requestAnimationFrame(loop);
          else resolve((n * 1000) / (t - t0));
        };
        requestAnimationFrame(loop);
      })
  );
  console.log(`      (headless software rendering: ${fps.toFixed(0)} fps at the high tier)`);
  assert.ok(fps > 20, `fps ${fps}`);
  noErrors(errors);
  await context.close();
});

test('layouts: no horizontal scroll, board fully visible, on phones, tablets, laptops and 4K', async () => {
  const sizes = [
    ['phone-portrait', { width: 390, height: 844 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 3 }],
    ['phone-small', { width: 320, height: 568 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
    ['phone-landscape', { width: 844, height: 390 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 3 }],
    ['tablet', { width: 820, height: 1180 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
    ['laptop', { width: 1366, height: 768 }, {}],
    ['4k', { width: 3840, height: 2160 }, {}],
  ];
  for (const [name, viewport, contextOptions] of sizes) {
    const { page, context, errors } = await open({ viewport, contextOptions });
    const gate = await S(page, () => ({ over: document.documentElement.scrollWidth > innerWidth + 1 }));
    assert.ok(!gate.over, `${name}: login screen scrolls sideways`);
    await shot(page, `${name}-gate`);
    await playAsGuest(page);
    const lob = await S(page, () => ({ over: document.documentElement.scrollWidth - innerWidth, tabbarBottom: document.querySelector('.tabbar').getBoundingClientRect().bottom, ih: innerHeight }));
    assert.ok(lob.over <= 1, `${name}: lobby scrolls sideways`);
    assert.ok(lob.tabbarBottom <= lob.ih + 1, `${name}: tab bar on screen`);
    await shot(page, `${name}-lobby`);
    await gotoTab(page, 'levels');
    await wait(200);
    const lev = await S(page, () => ({ over: document.documentElement.scrollWidth - innerWidth, cells: document.querySelectorAll('.lvl').length }));
    assert.ok(lev.over <= 1 && lev.cells > 6 && lev.cells < 400, `${name}: levels grid ${JSON.stringify(lev)}`);
    await shot(page, `${name}-levels`);
    await gotoTab(page, 'play');
    await startLevel(page, { level: 5 });
    await S(page, () => {
      window.__snake.state.tickMs = 130;
    });
    await wait(900);
    const m = await S(page, () => {
      const r = document.getElementById('gameCanvas').getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        w: r.width,
        h: r.height,
        iw: innerWidth,
        ih: innerHeight,
      };
    });
    assert.ok(m.overflow <= 1, `${name}: horizontal overflow ${m.overflow}px`);
    assert.ok(m.left >= -1 && m.top >= -1 && m.right <= m.iw + 1 && m.bottom <= m.ih + 1, `${name}: board inside the viewport ${JSON.stringify(m)}`);
    assert.ok(Math.abs(m.w - m.h) < 2, `${name}: board is square`);
    assert.ok(m.w >= Math.min(m.iw, m.ih) * 0.55, `${name}: board is large enough (${Math.round(m.w)}px)`);
    await shot(page, `${name}-play`);
    noErrors(errors, name);
    await context.close();
  }
});

test('screenshot sweep: every biome, every skin, reward + account dialogs', async () => {
  const { page, context, errors } = await open({ viewport: { width: 1280, height: 800 } });
  await playAsGuest(page);
  for (const level of [1, 2, 3, 5]) {
    await startLevel(page, { level, eaten: Math.min(4, T(level) - 1) });
    await S(page, () => (window.__snake.state.tickMs = 140));
    await wait(1100);
    await shot(page, `level-${level}`);
  }
  for (const skin of ['coral', 'viper', 'ember', 'python', 'albino', 'obsidian']) {
    await S(page, (id) => {
      const s = window.__snake;
      s.state.profile.skins.owned = s.Rules.SKINS.map((k) => k.id);
      s.state.profile.skins.selected = id;
      s.state.profile.stats.highest = 10;
      s.markDirty && s.markDirty();
    }, skin);
    await wait(250);
    await shot(page, `skin-${skin}`);
  }
  await S(page, () => window.__snake.pause());
  await shot(page, 'game-paused');
  await S(page, () => window.__snake.goHome());
  for (const tab of ['play', 'levels', 'rewards', 'shop']) {
    await gotoTab(page, tab);
    await shot(page, `lobby-${tab}`);
  }
  await S(page, () => window.__snake.openAccount());
  await shot(page, 'profile-guest');
  await page.click('#closeAccountBtn');
  await page.click('#settingsBtn');
  await shot(page, 'settings');
  noErrors(errors);
  await context.close();
});

test('blue lobby: stars, reward strip, panels, tiles, fullscreen button and a full-bleed layout on every screen', async () => {
  const { page, context, errors } = await open();
  await playAsGuest(page);
  assert.strictEqual(await page.locator('#starRow .star').count(), 10, '10 stars for this block of levels');
  assert.strictEqual(await page.locator('#rewardStrip li').count(), 5, 'reward strip');
  assert.strictEqual((await page.textContent('#heroTarget')).trim(), `${T(1)} pill${T(1) === 1 ? '' : 's'}`.replace(/^10 pill$/, '10 pills'));
  for (const id of ['#profileBtn', '#coinsBtn', '#streakChip', '#settingsBtn', '#panelLevels', '#panelNext', '#playBtn', '#tileLevels', '#featureCard']) {
    assert.ok(await page.locator(id).isVisible(), `${id} visible`);
  }
  await page.click('#tileLevels');
  assert.ok(await page.locator('#tab-levels').isVisible(), 'Levels tile opens the Levels tab');
  await gotoTab(page, 'play');
  await page.click('#settingsBtn');
  assert.ok(await page.locator('#fullscreenBtn').isVisible(), 'Fullscreen button in Settings');
  await page.click('#closeSettingsBtn');

  for (const [w, h] of [[390, 844], [844, 390], [820, 1180], [1366, 768], [3840, 2160]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(150);
    const m = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
      play: document.querySelector('#playBtn').getBoundingClientRect().toJSON(),
      bar: document.querySelector('.tabbar').getBoundingClientRect().toJSON(),
    }));
    assert.ok(m.sw <= m.cw, `${w}x${h}: no horizontal scroll`);
    assert.ok(m.play.right <= w + 1 && m.play.left >= -1 && m.play.bottom <= m.bar.top + 1, `${w}x${h}: Play button is on screen above the nav`);
    assert.ok(Math.abs(m.bar.width - w) < 2, `${w}x${h}: nav spans the full width`);
  }
  noErrors(errors);
  await context.close();
});

test('offline: the service worker caches the game and it reloads without a network', async () => {
  const { page, context, errors } = await open({ query: 'nointro' });
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(() => navigator.serviceWorker.controller || true);
  // wait until the shell is cached
  await page.waitForFunction(async () => {
    const keys = await caches.keys();
    if (!keys.length) return false;
    const c = await caches.open(keys[0]);
    return (await c.keys()).length >= 10;
  }, null, { timeout: 15000 });
  await page.reload({ waitUntil: 'load' }); // now controlled by the worker
  await context.setOffline(true);
  await page.reload({ waitUntil: 'load' });
  assert.ok(await page.isVisible('#gate'), 'the login screen loads offline');
  await page.click('#guestBtn');
  assert.ok(await page.isHidden('#gate'));
  assert.ok(await page.isVisible('#lobby'));
  assert.strictEqual(await page.locator('#gameCanvas').count(), 1);
  const real = errors.filter((e) => !/Failed to load resource|net::ERR_INTERNET_DISCONNECTED/.test(e));
  noErrors(real);
  await context.close();
});

test('storage blocked (private mode): the game still runs in memory', async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new DOMException('denied', 'SecurityError');
      },
    });
  });
  await page.goto(`${BASE}/index.html?test&nointro&nosw`);
  await page.click('#guestBtn');
  await S(page, () => window.__snake.openGame());
  await waitPhase(page, 'playing', 6000);
  assert.deepStrictEqual(errors, []);
  await context.close();
});

/* ==========================================================================
   Runner
   ========================================================================== */

(async () => {
  const server = await startServer();
  BASE = `http://127.0.0.1:${server.address().port}`;
  browser = await playwright.chromium.launch();
  const only = process.argv[2];

  let failed = 0;
  let ran = 0;
  for (const t of results) {
    if (only && !t.name.toLowerCase().includes(only.toLowerCase())) continue;
    ran++;
    const t0 = Date.now();
    try {
      await t.fn();
      console.log(`  ✓ ${t.name}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    } catch (error) {
      failed++;
      console.log(`  ✗ ${t.name}\n      ${String(error && error.stack ? error.stack : error).split('\n').slice(0, 6).join('\n      ')}`);
    }
    // a failed test must not leave a game running and eating CPU for the next one
    for (const c of liveContexts) await c.close().catch(() => {});
    liveContexts.clear();
  }
  await browser.close();
  server.close();
  console.log(failed ? `\n${failed} e2e test(s) failed` : `\nAll ${ran} e2e tests passed`);
  process.exit(failed ? 1 : 0);
})();
