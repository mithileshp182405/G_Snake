/* Unit tests for the pure logic: rules, economy, daily streak, storage, auth.
   Run:  node tests/unit.test.js        (no dependencies) */
'use strict';
const assert = require('assert');
const path = require('path');

const Rules = require(path.join(__dirname, '..', 'rules.js'));
const Store = require(path.join(__dirname, '..', 'progressStorage.js'));
const Auth = require(path.join(__dirname, '..', 'auth.js'));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function memoryBackend() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    _m: m,
  };
}

/* ------------------------------------------------------------------ levels */

test('targets are a fixed pseudo-random 1..10 per level', () => {
  const t = Array.from({ length: 10000 }, (_, i) => Rules.targetForLevel(i + 1));
  assert.ok(t.every((x) => Number.isInteger(x) && x >= 1 && x <= 10), 'every target is 1..10');
  assert.deepStrictEqual(t.slice(0, 10), [10, 3, 1, 7, 3, 7, 2, 3, 2, 4], 'same on every device');
  assert.deepStrictEqual(Array.from({ length: 10 }, (_, i) => Rules.targetForLevel(i + 1)), t.slice(0, 10), 'deterministic');
  const counts = new Array(11).fill(0);
  for (const x of t) counts[x]++;
  for (let v = 1; v <= 10; v++) assert.ok(counts[v] > 850 && counts[v] < 1150, `value ${v} appears ${counts[v]} times`);
  assert.ok(new Set(t.slice(0, 40)).size >= 7, 'looks random, not a pattern');
  assert.strictEqual(Rules.TARGET_CAP, 10);
  assert.strictEqual(Rules.targetForLevel('nope'), Rules.targetForLevel(1));
  assert.strictEqual(Rules.targetForLevel(-4), Rules.targetForLevel(1));
  assert.ok(Rules.START_LENGTH + Rules.TARGET_CAP < Rules.INNER * Rules.INNER);
});

test('every 5th level is hard', () => {
  assert.deepStrictEqual([1, 4, 5, 6, 10, 15, 20].map(Rules.isHardLevel), [false, false, true, false, true, true, true]);
});

test('speed gets faster, never below the floors', () => {
  let prev = Infinity;
  for (let l = 1; l <= 60; l++) {
    if (Rules.isHardLevel(l)) {
      assert.ok(Rules.speedForLevel(l) >= 70);
      continue;
    }
    const s = Rules.speedForLevel(l);
    assert.ok(s >= 80 && s <= prev, `level ${l}`);
    prev = s;
  }
  assert.strictEqual(Rules.speedForLevel(11), 102);
  assert.strictEqual(Rules.speedForLevel(12), 100, 'smooth hand-over to the slow creep');
  assert.strictEqual(Rules.speedForLevel(171), 80);
  assert.strictEqual(Rules.speedForLevel(9999), 80);
  assert.strictEqual(Rules.speedForLevel(10000), 70, 'level 10,000 is a hard level');
  assert.strictEqual(Rules.speedForLevel(1), 182);
  assert.strictEqual(Rules.speedForLevel(5), 130);
  assert.strictEqual(Rules.speedForLevel(10), 80);
});

test('biomes: hard = volcanic, normal levels cycle and never repeat back-to-back', () => {
  for (let l = 1; l <= 80; l++) {
    const b = Rules.biomeForLevel(l);
    assert.ok(Rules.BIOMES.includes(b));
    if (Rules.isHardLevel(l)) assert.strictEqual(b, 'volcanic');
    else assert.notStrictEqual(b, 'volcanic');
    if (l > 1) assert.notStrictEqual(b, Rules.biomeForLevel(l - 1), `levels ${l - 1}/${l}`);
  }
  assert.deepStrictEqual([1, 2, 3, 4, 5, 6].map(Rules.biomeForLevel), ['jungle', 'desert', 'frost', 'jungle', 'volcanic', 'desert']);
});

test('spawn layout: right length, in bounds, contiguous, head free to move, for every length', () => {
  const maxLen = (Rules.INNER - 3) * Rules.INNER + Math.floor(Rules.GRID / 2);
  for (let len = 3; len <= maxLen; len++) {
    const body = Rules.buildSpawnSnake(len);
    assert.strictEqual(body.length, len, `length ${len}`);
    const seen = new Set();
    body.forEach((c, i) => {
      assert.ok(c.x >= 1 && c.x <= Rules.INNER && c.y >= 1 && c.y <= Rules.INNER, `bounds @${len}`);
      const k = c.x + ',' + c.y;
      assert.ok(!seen.has(k), `duplicate cell @${len}`);
      seen.add(k);
      if (i) assert.strictEqual(Math.abs(c.x - body[i - 1].x) + Math.abs(c.y - body[i - 1].y), 1, `gap @${len}`);
    });
    const ahead = { x: body[0].x + 1, y: body[0].y };
    assert.ok(ahead.x <= Rules.INNER && !seen.has(ahead.x + ',' + ahead.y), `head blocked @${len}`);
  }
  // asking for more than fits is clamped, not truncated into a broken snake
  assert.strictEqual(Rules.buildSpawnSnake(5000).length, maxLen);
  assert.strictEqual(Rules.buildSpawnSnake(0).length, Rules.START_LENGTH);
});

test('the longest snake any level needs (cap + 3) spawns intact', () => {
  assert.strictEqual(Rules.buildSpawnSnake(Rules.TARGET_CAP + Rules.START_LENGTH).length, Rules.TARGET_CAP + Rules.START_LENGTH);
});

/* --------------------------------------------------------------- rival AI */

function emptyOcc() {
  const occ = new Uint8Array(Rules.GRID * Rules.GRID);
  for (let i = 0; i < Rules.GRID; i++) {
    occ[i] = 1;
    occ[(Rules.GRID - 1) * Rules.GRID + i] = 1;
    occ[i * Rules.GRID] = 1;
    occ[i * Rules.GRID + Rules.GRID - 1] = 1;
  }
  return occ;
}
const at = (x, y) => y * Rules.GRID + x;

test('rival heads straight for the pill in the open', () => {
  const d = Rules.pickRivalMove(emptyOcc(), { x: 5, y: 5 }, { x: 12, y: 5 });
  assert.deepStrictEqual(d, { x: 1, y: 0 });
});

test('rival routes around a wall instead of getting stuck on it', () => {
  const occ = emptyOcc();
  for (let y = 3; y <= 20; y++) occ[at(10, y)] = 1; // a vertical barrier
  let pos = { x: 6, y: 10 };
  const food = { x: 14, y: 10 };
  for (let step = 0; step < 80 && !(pos.x === food.x && pos.y === food.y); step++) {
    const d = Rules.pickRivalMove(occ, pos, food);
    assert.ok(d, 'rival froze');
    pos = { x: pos.x + d.x, y: pos.y + d.y };
    assert.ok(!occ[at(pos.x, pos.y)], 'rival walked into a wall');
  }
  assert.deepStrictEqual(pos, food);
});

test('rival returns null when completely boxed in, and takes the roomier side when there is no path', () => {
  const boxed = emptyOcc();
  [[4, 5], [6, 5], [5, 4], [5, 6]].forEach(([x, y]) => (boxed[at(x, y)] = 1));
  assert.strictEqual(Rules.pickRivalMove(boxed, { x: 5, y: 5 }, { x: 20, y: 20 }), null);

  const split = emptyOcc();
  for (let y = 1; y < Rules.GRID - 1; y++) split[at(15, y)] = 1; // full wall: food unreachable
  const d = Rules.pickRivalMove(split, { x: 3, y: 10 }, { x: 20, y: 10 });
  assert.ok(d && !split[at(3 + d.x, 10 + d.y)]);
});

/* ---------------------------------------------------------------- economy */

test('level reward: base, flawless, hard bonus, replay', () => {
  assert.strictEqual(Rules.levelReward(1).coins, 15);
  assert.strictEqual(Rules.levelReward(1, { flawless: true }).coins, 15 + 8);
  const hard = Rules.levelReward(5);
  assert.strictEqual(hard.coins, 35 + 100);
  assert.deepStrictEqual(hard.parts.map((p) => p.id), ['clear', 'hard']);
  assert.strictEqual(Rules.levelReward(5, { flawless: true }).coins, 35 + 18 + 100);
  assert.strictEqual(Rules.levelReward(1, { replay: true }).coins, 6);
  for (let l = 1; l <= 40; l++) assert.ok(Rules.levelReward(l).coins > 0);
});

test('clearing levels pays coins, tracks highest, and replays pay less', () => {
  let p = Rules.defaultProfile();
  let r = Rules.applyLevelClear(p, 1, { flawless: true });
  assert.strictEqual(r.profile.coins, 23);
  assert.strictEqual(r.profile.stats.highest, 1);
  assert.strictEqual(r.profile.stats.flawless, 1);
  assert.strictEqual(r.replay, false);
  assert.strictEqual(p.coins, 0, 'input must not be mutated');

  r = Rules.applyLevelClear(r.profile, 1, {});
  assert.strictEqual(r.replay, true);
  assert.strictEqual(r.reward.coins, 6);
  assert.strictEqual(r.profile.stats.highest, 1);
  assert.strictEqual(r.profile.coins, 29);
});

test('level skins unlock at levels 3, 5 and 10', () => {
  let p = Rules.defaultProfile();
  const unlockedAt = {};
  for (let l = 1; l <= 10; l++) {
    const r = Rules.applyLevelClear(p, l, {});
    p = r.profile;
    r.unlocked.forEach((id) => (unlockedAt[id] = l));
  }
  assert.deepStrictEqual(unlockedAt, { viper: 3, ember: 5, obsidian: 10 });
  assert.ok(!p.skins.owned.includes('python') && !p.skins.owned.includes('albino'));
});

test('old saves are reconciled: a save at level 6 has cleared 5 levels', () => {
  const { profile, unlocked } = Rules.reconcileProfile(Rules.defaultProfile(), 6);
  assert.strictEqual(profile.stats.highest, 5);
  assert.deepStrictEqual(unlocked.sort(), ['ember', 'viper']);
  assert.strictEqual(Rules.reconcileProfile(profile, 1).profile.stats.highest, 5, 'never lowers');
});

test('buying and selecting skins', () => {
  let p = Rules.defaultProfile();
  assert.strictEqual(Rules.buySkin(p, 'albino').reason, 'poor');
  assert.strictEqual(Rules.buySkin(p, 'viper').reason, 'locked');
  assert.strictEqual(Rules.buySkin(p, 'coral').reason, 'owned');
  assert.strictEqual(Rules.buySkin(p, 'nope').reason, 'unknown');
  p.coins = 450;
  const r = Rules.buySkin(p, 'albino');
  assert.ok(r.ok);
  assert.strictEqual(r.profile.coins, 50);
  assert.strictEqual(r.profile.skins.selected, 'albino');
  assert.ok(Rules.selectSkin(r.profile, 'coral').ok);
  assert.ok(!Rules.selectSkin(r.profile, 'obsidian').ok);
});

/* ----------------------------------------------------------- daily streak */

test('dateKey uses the local calendar day', () => {
  assert.strictEqual(Rules.dateKey(new Date(2026, 10, 29, 23, 59, 59)), '2026-11-29');
  assert.strictEqual(Rules.dateKey(new Date(2026, 0, 5, 0, 0, 1)), '2026-01-05');
});

test('dayDiff handles month, year and leap-day boundaries', () => {
  assert.strictEqual(Rules.dayDiff('2026-12-31', '2027-01-01'), 1);
  assert.strictEqual(Rules.dayDiff('2028-02-28', '2028-02-29'), 1);
  assert.strictEqual(Rules.dayDiff('2028-02-29', '2028-03-01'), 1);
  assert.strictEqual(Rules.dayDiff('2026-03-01', '2026-03-29'), 28);
  assert.strictEqual(Rules.dayDiff('2026-11-29', '2026-11-28'), -1);
});

test('daily streak: first claim, consecutive days, one claim per day', () => {
  let p = Rules.defaultProfile();
  let info = Rules.streakInfo(p.streak, '2026-11-01');
  assert.ok(info.claimable && info.nextDay === 1 && info.reward === 20 && info.current === 0);

  let r = Rules.claimDaily(p, '2026-11-01');
  assert.ok(r.ok);
  assert.strictEqual(r.reward, 20);
  assert.strictEqual(r.profile.coins, 20);
  assert.strictEqual(r.profile.streak.count, 1);

  const again = Rules.claimDaily(r.profile, '2026-11-01');
  assert.ok(!again.ok, 'second claim the same day must be refused');
  assert.strictEqual(Rules.streakInfo(r.profile.streak, '2026-11-01').claimedToday, true);

  r = Rules.claimDaily(r.profile, '2026-11-02');
  assert.strictEqual(r.reward, 30);
  assert.strictEqual(r.profile.streak.count, 2);
  assert.strictEqual(r.day, 2);
});

test('daily streak: a missed day resets to day 1, and the lapse is visible beforehand', () => {
  let p = Rules.claimDaily(Rules.defaultProfile(), '2026-11-01').profile;
  p = Rules.claimDaily(p, '2026-11-02').profile;
  const info = Rules.streakInfo(p.streak, '2026-11-04'); // skipped the 3rd
  assert.ok(info.claimable && info.broken);
  assert.strictEqual(info.current, 0);
  assert.strictEqual(info.nextDay, 1);
  const r = Rules.claimDaily(p, '2026-11-04');
  assert.strictEqual(r.profile.streak.count, 1);
  assert.strictEqual(r.reward, 20);
  assert.strictEqual(r.profile.streak.max, 2, 'best streak is remembered');
});

test('daily streak: day 7 pays 250 and unlocks the python skin, then a new cycle starts', () => {
  let p = Rules.defaultProfile();
  const paid = [];
  let last;
  for (let d = 1; d <= 9; d++) {
    last = Rules.claimDaily(p, '2026-11-' + String(d).padStart(2, '0'));
    assert.ok(last.ok, 'day ' + d);
    p = last.profile;
    paid.push(last.reward);
    if (d === 7) assert.deepStrictEqual(last.unlocked, ['python']);
    else assert.deepStrictEqual(last.unlocked, []);
  }
  assert.deepStrictEqual(paid, [20, 30, 40, 60, 80, 120, 250, 20, 30]);
  assert.strictEqual(p.streak.count, 9);
  assert.strictEqual(last.day, 2);
  assert.ok(p.skins.owned.includes('python'));
});

test('daily streak: tiles filled in the current cycle', () => {
  let p = Rules.defaultProfile();
  for (let d = 1; d <= 7; d++) p = Rules.claimDaily(p, '2026-11-' + String(d).padStart(2, '0')).profile;
  assert.strictEqual(Rules.streakInfo(p.streak, '2026-11-07').done, 7, 'week finished, shown full today');
  assert.strictEqual(Rules.streakInfo(p.streak, '2026-11-08').done, 0, 'new week starts empty');
  assert.strictEqual(Rules.streakInfo(p.streak, '2026-11-08').nextDay, 1);
});

test('daily streak: device clock moved backwards can not claim twice', () => {
  const p = Rules.claimDaily(Rules.defaultProfile(), '2026-11-10').profile;
  assert.ok(!Rules.claimDaily(p, '2026-11-05').ok);
  assert.ok(!Rules.claimDaily(p, '2026-11-10').ok);
});

test('daily streak survives a year boundary', () => {
  let p = Rules.claimDaily(Rules.defaultProfile(), '2026-12-31').profile;
  const r = Rules.claimDaily(p, '2027-01-01');
  assert.ok(r.ok);
  assert.strictEqual(r.profile.streak.count, 2);
});

test('msUntilTomorrow is between 0 and 25 hours', () => {
  const ms = Rules.msUntilTomorrow(new Date(2026, 5, 15, 13, 0, 0).getTime());
  assert.ok(ms > 0 && ms <= 25 * 3600 * 1000);
  assert.strictEqual(Rules.msUntilTomorrow(new Date(2026, 5, 15, 23, 59, 59).getTime()), 1000);
});

test('sanitizeProfile repairs junk without throwing', () => {
  const junk = [null, undefined, 5, 'x', [], {}, { coins: -9, skins: { owned: ['nope', 'viper'], selected: 'obsidian' }, streak: { count: 9, lastClaim: 'garbage' }, stats: { highest: 'a' } }];
  for (const j of junk) {
    const p = Rules.sanitizeProfile(j);
    assert.ok(p.coins >= 0);
    assert.ok(p.skins.owned.includes('coral'));
    assert.ok(p.skins.owned.includes(p.skins.selected));
    assert.ok(p.streak.lastClaim === '' ? p.streak.count === 0 : true);
  }
  const p = Rules.sanitizeProfile(junk[6]);
  assert.deepStrictEqual(p.skins.owned.sort(), ['coral', 'viper']);
  assert.strictEqual(p.skins.selected, 'coral');
});

/* ---------------------------------------------------------------- storage */

test('progress round-trips and is sanitised', () => {
  Store.useBackend(memoryBackend());
  assert.strictEqual(Store.readProgress('guest'), null);
  Store.saveProgress('guest', { level: 4, score: 17, lives: 3, eaten: 5 });
  assert.deepStrictEqual(Store.readProgress('guest'), { level: 4, score: 17, lives: 3, eaten: 5 });
  // eaten can never reach the target (that would have been a cleared level)
  Store.saveProgress('guest', { level: 2, score: 1, lives: 5, eaten: 99 });
  assert.strictEqual(Store.readProgress('guest').eaten, Rules.targetForLevel(2) - 1);
  // accounts are isolated
  Store.saveProgress('g_42', { level: 9, score: 1, lives: 2, eaten: 0 });
  assert.strictEqual(Store.readProgress('guest').level, 2);
  assert.strictEqual(Store.readProgress('g_42').level, 9);
  Store.clearProgress('g_42');
  assert.strictEqual(Store.readProgress('g_42'), null);
});

test('corrupted storage never throws', () => {
  const b = memoryBackend();
  Store.useBackend(b);
  b.setItem('snake_game_progress:guest', '{not json');
  b.setItem('snake_profile:guest', '[1,2');
  b.setItem('snake_session', '"x"');
  assert.strictEqual(Store.readProgress('guest'), null);
  assert.deepStrictEqual(Store.readProfile('guest'), Rules.defaultProfile());
  assert.strictEqual(Store.readSession(), null);

  Store.useBackend({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } });
  assert.strictEqual(Store.readProgress('guest'), null);
  assert.strictEqual(Store.saveProgress('guest', { level: 1 }), false);
  Store.clearProgress('guest');
});

test('profile survives game over (stored separately from progress)', () => {
  Store.useBackend(memoryBackend());
  const p = Rules.defaultProfile();
  p.coins = 300;
  Store.saveProfile('guest', p);
  Store.saveProgress('guest', { level: 7, score: 50, lives: 1, eaten: 3 });
  Store.saveProgress('guest', { level: 1, score: 0, lives: 5, eaten: 0 }); // game over resets the run
  assert.strictEqual(Store.readProfile('guest').coins, 300);
});

test('session: guest and google round-trip, forged sessions are rejected', () => {
  const b = memoryBackend();
  Store.useBackend(b);
  Store.writeSession({ provider: 'google', id: 'g_123', name: 'Mk', email: 'a@b.c', picture: 'https://x/y.png' });
  assert.strictEqual(Store.readSession().id, 'g_123');
  Store.writeSession({ provider: 'guest', id: 'guest', name: 'Guest' });
  assert.strictEqual(Store.readSession().provider, 'guest');
  Store.writeSession({ provider: 'guest', id: 'g_999' });
  assert.strictEqual(Store.readSession(), null, 'guest session may only use the guest id');
  Store.writeSession({ provider: 'admin', id: 'x' });
  assert.strictEqual(Store.readSession(), null);
  Store.writeSession({ provider: 'google', id: '../../etc', name: 'x' });
  assert.strictEqual(Store.readSession(), null, 'a Google session must use a g_ id');
  Store.writeSession({ provider: 'google', id: 'g_../..etc', name: 'x' });
  assert.strictEqual(Store.readSession().id, 'g_etc', 'ids are stripped to safe characters');
  Store.writeSession({ provider: 'email', id: 'e_0123456789abcdef01234567', name: 'P', email: 'p@x.io' });
  assert.strictEqual(Store.readSession().provider, 'email');
  Store.writeSession({ provider: 'email', id: 'guest', name: 'P' });
  assert.strictEqual(Store.readSession(), null, 'an email session needs an e_ hash id');
  Store.writeSession({ provider: 'email', id: 'e_xyz', name: 'P' });
  assert.strictEqual(Store.readSession(), null);
  Store.writeSession({ provider: 'google', id: 'g_1', picture: 'http://insecure/img.png' });
  assert.strictEqual(Store.readSession().picture, '');
  Store.clearSession();
  assert.strictEqual(Store.readSession(), null);
});

test('old mobile-number save is copied (not moved) into the guest profile once', () => {
  const b = memoryBackend();
  Store.useBackend(b);
  b.setItem('snake_last_mobile_number', '9876543210');
  b.setItem('snake_game_progress:9876543210', JSON.stringify({ level: 6, score: 40, lives: 4 }));
  b.setItem('snake_best_score', '55');
  assert.ok(Store.importLegacyIntoGuest());
  assert.strictEqual(Store.readProgress('guest').level, 6);
  assert.strictEqual(Store.readProfile('guest').best, 55);
  assert.strictEqual(Store.readProgress('9876543210').level, 6, 'original save untouched');
  assert.ok(!Store.importLegacyIntoGuest(), 'only once');
});

/* ------------------------------------------------------------------- auth */

const b64url = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
function makeJwt(payload) {
  return [b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })), b64url(JSON.stringify(payload)), 'sig'].join('.');
}
const CID = '123-abc.apps.googleusercontent.com';
const NOW = Date.UTC(2026, 10, 29, 6, 0, 0);
const goodPayload = () => ({
  iss: 'https://accounts.google.com', aud: CID, sub: '109876543210', exp: NOW / 1000 + 3600,
  name: 'மணி Kumar 🐍', email: 'mk@example.com', picture: 'https://lh3.googleusercontent.com/a/x',
});

test('auth: a valid Google token becomes a user (unicode names intact)', () => {
  const u = Auth.userFromCredential(makeJwt(goodPayload()), { clientId: CID, now: NOW });
  assert.deepStrictEqual(u, { provider: 'google', id: 'g_109876543210', name: 'மணி Kumar 🐍', email: 'mk@example.com', picture: 'https://lh3.googleusercontent.com/a/x' });
  assert.strictEqual(Auth.firstName(u), 'மணி');
});

test('auth: bad tokens are rejected for the right reason', () => {
  const t = (mutate, clientId = CID) => {
    const p = goodPayload();
    mutate(p);
    return () => Auth.userFromCredential(makeJwt(p), { clientId, now: NOW });
  };
  assert.throws(t((p) => (p.aud = 'someone-else')), /audience/);
  assert.throws(t((p) => (p.iss = 'https://evil.example')), /issuer/);
  assert.throws(t((p) => delete p.sub), /subject/);
  assert.throws(t((p) => (p.sub = '../x')), /subject/);
  assert.throws(t((p) => (p.exp = NOW / 1000 - 3600)), /expired/);
  assert.throws(t((p) => delete p.exp), /expired/);
  assert.doesNotThrow(t((p) => (p.exp = NOW / 1000 - 60)), 'a minute of clock skew is tolerated');
  assert.throws(() => Auth.userFromCredential('abc', { clientId: CID }), /malformed/);
  assert.throws(() => Auth.userFromCredential('a.!!!.c', { clientId: CID }), /malformed/);
  assert.throws(() => Auth.userFromCredential(null, { clientId: CID }), /malformed/);
  const u = Auth.userFromCredential(makeJwt({ ...goodPayload(), picture: 'http://x/y.png' }), { clientId: CID, now: NOW });
  assert.strictEqual(u.picture, '', 'non-https avatar dropped');
});

test('auth: unconfigured by default, guest user shape', () => {
  assert.strictEqual(Auth.isConfigured(), false);
  assert.deepStrictEqual(Auth.guestUser(), { provider: 'guest', id: 'guest', name: 'Guest', email: '', picture: '' });
  assert.strictEqual(Auth.firstName({ name: '' }), 'Player');
});

/* ------------------------------------------------ the 10,000-level ladder */

test('ladder: levels are clamped to 1…10,000 and every level is described', () => {
  assert.strictEqual(Rules.MAX_LEVEL, 10000);
  assert.strictEqual(Rules.toLevel(10001), 10000);
  assert.strictEqual(Rules.toLevel(1e9), 10000);
  assert.strictEqual(Rules.toLevel(0), 1);
  for (let l = 1; l <= 10000; l += 7) {
    const i = Rules.levelInfo(l);
    assert.ok(i.target >= 1 && i.target <= 256 && i.speedMs >= 70 && i.speedMs <= 182, `level ${l}`);
    assert.ok(['jungle', 'desert', 'frost', 'volcanic'].includes(i.biome));
    assert.strictEqual(i.hard, i.rivals > 0);
    assert.ok(i.coins > 0);
  }
  assert.strictEqual(Rules.levelInfo(10000).hard, true);
});

test('ladder: more rivals on later hard levels, none on normal ones', () => {
  assert.deepStrictEqual([1, 4, 5, 10, 45, 50, 195, 200, 10000].map(Rules.rivalCountForLevel), [0, 0, 2, 2, 2, 3, 3, 4, 4]);
});

test('ladder: coin growth stops at level 200', () => {
  assert.strictEqual(Rules.levelReward(200).coins, 10 + 5 * 200 + 100);
  assert.strictEqual(Rules.levelReward(10000).coins, Rules.levelReward(200).coins);
  assert.strictEqual(Rules.levelReward(199).coins, 10 + 5 * 199);
});

test('ladder: unlocked level is one past the best cleared level, never above 10,000', () => {
  const p = Rules.defaultProfile();
  assert.strictEqual(Rules.unlockedLevel(p), 1);
  p.stats.highest = 4;
  assert.strictEqual(Rules.unlockedLevel(p), 5);
  p.stats.highest = 10000;
  assert.strictEqual(Rules.unlockedLevel(p), 10000);
  assert.strictEqual(Rules.unlockedLevel(null), 1);
  const cleared = Rules.applyLevelClear(Rules.defaultProfile(), 7, { flawless: false });
  assert.strictEqual(Rules.unlockedLevel(cleared.profile), 8);
  const replay = Rules.applyLevelClear(cleared.profile, 2, { flawless: false });
  assert.strictEqual(Rules.unlockedLevel(replay.profile), 8, 'replaying an old level never lowers the ladder');
  assert.strictEqual(replay.replay, true);
});

test('ladder: saved progress may be any level up to 10,000', () => {
  Store.useBackend(memoryBackend());
  Store.saveProgress('guest', { level: 9876, score: 5, lives: 3, eaten: 0 });
  assert.strictEqual(Store.readProgress('guest').level, 9876);
  Store.saveProgress('guest', { level: 99999, score: 5, lives: 3, eaten: 0 });
  assert.strictEqual(Store.readProgress('guest').level, 10000);
});

/* ------------------------------------------------- email + password sign-in */

test('email: addresses are normalised and checked', () => {
  assert.strictEqual(Auth.normalizeEmail('  Priya.S@Gmail.COM '), 'priya.s@gmail.com');
  for (const bad of ['', 'plain', 'a@b', 'a b@c.com', '@x.com', 'x@.com', 'x@y..com', 'a@b.c', null, undefined]) {
    assert.strictEqual(Auth.normalizeEmail(bad), '', String(bad));
  }
  assert.strictEqual(Auth.normalizeEmail('a'.repeat(120) + '@x.com'), '');
});

test('email: password rules', () => {
  assert.strictEqual(Auth.passwordProblem('1234567'), 'short');
  assert.strictEqual(Auth.passwordProblem('12345678'), '');
  assert.strictEqual(Auth.passwordProblem('x'.repeat(129)), 'long');
  assert.strictEqual(Auth.passwordProblem(undefined), 'short');
});

test('email: register, sign in, wrong password, duplicate, only a hash is stored', async () => {
  const b = memoryBackend();
  Store.useBackend(b);
  const user = await Auth.registerEmail({ email: 'Priya@Gmail.com', password: 'correct horse', name: '  Priya   S ' });
  assert.strictEqual(user.provider, 'email');
  assert.match(user.id, /^e_[0-9a-f]{24}$/);
  assert.strictEqual(user.email, 'priya@gmail.com');
  assert.strictEqual(user.name, 'Priya S');

  const raw = b._m.get('snake_users');
  assert.ok(!raw.includes('correct horse'), 'the password itself is never stored');
  const rec = JSON.parse(raw)[user.id];
  assert.ok(rec.salt && rec.hash && rec.rounds === 150000);

  const again = await Auth.signInEmail({ email: 'PRIYA@gmail.com', password: 'correct horse' });
  assert.strictEqual(again.id, user.id, 'same account whatever the capitalisation');
  await assert.rejects(Auth.signInEmail({ email: 'priya@gmail.com', password: 'wrong horse' }), /wrong-password/);
  await assert.rejects(Auth.signInEmail({ email: 'nobody@gmail.com', password: 'correct horse' }), /no-account/);
  await assert.rejects(Auth.registerEmail({ email: 'priya@gmail.com', password: 'another one 1' }), /exists/);
  await assert.rejects(Auth.registerEmail({ email: 'nope', password: 'long enough pw' }), /invalid-email/);
  await assert.rejects(Auth.registerEmail({ email: 'new@gmail.com', password: 'short' }), /weak-password/);
  await assert.rejects(Auth.signInEmail({ email: '', password: 'x' }), /invalid-email/);
});

test('email: two accounts never share a salt or a hash, and have separate ids', async () => {
  const b = memoryBackend();
  Store.useBackend(b);
  const a = await Auth.registerEmail({ email: 'a@x.io', password: 'same password' });
  const c = await Auth.registerEmail({ email: 'c@x.io', password: 'same password' });
  assert.notStrictEqual(a.id, c.id);
  const users = JSON.parse(b._m.get('snake_users'));
  assert.notStrictEqual(users[a.id].salt, users[c.id].salt);
  assert.notStrictEqual(users[a.id].hash, users[c.id].hash);
  assert.strictEqual(a.name, 'a', 'name defaults to the part before the @');
});

test('email: five wrong passwords lock the address for a while; a right one resets the count', async () => {
  Store.useBackend(memoryBackend());
  await Auth.registerEmail({ email: 'lock@x.io', password: 'right password' });
  for (let i = 0; i < 4; i++) await assert.rejects(Auth.signInEmail({ email: 'lock@x.io', password: 'bad' + i }), /wrong-password/);
  await Auth.signInEmail({ email: 'lock@x.io', password: 'right password' }); // resets the counter
  for (let i = 0; i < 5; i++) await assert.rejects(Auth.signInEmail({ email: 'lock@x.io', password: 'bad' + i }), /wrong-password/);
  await assert.rejects(Auth.signInEmail({ email: 'lock@x.io', password: 'right password' }), /locked/, 'even the right password waits');
  assert.ok(Auth.lockedMs('lock@x.io') > 20000 && Auth.lockedMs('lock@x.io') <= 30000);
  assert.strictEqual(Auth.lockedMs('other@x.io'), 0);
});

test('email: removing an account deletes its login, run and wallet but not other accounts', async () => {
  const b = memoryBackend();
  Store.useBackend(b);
  const a = await Auth.registerEmail({ email: 'gone@x.io', password: 'password one' });
  const keep = await Auth.registerEmail({ email: 'keep@x.io', password: 'password two' });
  Store.saveProgress(a.id, { level: 5, score: 9, lives: 3, eaten: 0 });
  const p = Rules.defaultProfile();
  p.coins = 50;
  Store.saveProfile(a.id, p);
  Store.saveProgress(keep.id, { level: 3, score: 1, lives: 5, eaten: 0 });
  Store.saveProgress('guest', { level: 2, score: 1, lives: 5, eaten: 0 });

  assert.strictEqual(await Auth.removeEmailAccount('GONE@x.io'), true);
  assert.strictEqual(await Auth.removeEmailAccount('gone@x.io'), false, 'already gone');
  assert.strictEqual(Store.readProgress(a.id), null);
  assert.strictEqual(Store.hasProfile(a.id), false);
  await assert.rejects(Auth.signInEmail({ email: 'gone@x.io', password: 'password one' }), /no-account/);
  assert.strictEqual(Store.readProgress(keep.id).level, 3);
  assert.strictEqual(Store.readProgress('guest').level, 2, 'guest data is never touched');
  assert.strictEqual((await Auth.signInEmail({ email: 'keep@x.io', password: 'password two' })).id, keep.id);
});

test('email: corrupted user records fail safely', async () => {
  const b = memoryBackend();
  Store.useBackend(b);
  b._m.set('snake_users', '[1,2,3]');
  assert.deepStrictEqual(Store.readUsers(), {});
  b._m.set('snake_users', 'not json');
  assert.deepStrictEqual(Store.readUsers(), {});
  const u = await Auth.registerEmail({ email: 'ok@x.io', password: 'password ok1' });
  const users = JSON.parse(b._m.get('snake_users'));
  users[u.id].hash = 12345;
  b._m.set('snake_users', JSON.stringify(users));
  await assert.rejects(Auth.signInEmail({ email: 'ok@x.io', password: 'password ok1' }), /no-account/);
});

/* ----------------------------------------------------------------- runner */

test('start over: level progress resets, coins/skins/streak stay, and paid levels cannot be farmed', () => {
  let p = Rules.defaultProfile();
  for (let l = 1; l <= 6; l++) p = Rules.applyLevelClear(p, l, { flawless: true }).profile;
  p.skins.selected = p.skins.owned[p.skins.owned.length - 1];
  const coins = p.coins;
  const q = Rules.resetLevelProgress(p);
  assert.strictEqual(q.stats.highest, 0);
  assert.strictEqual(Rules.unlockedLevel(q), 1);
  assert.strictEqual(q.coins, coins);
  assert.deepStrictEqual(q.skins, p.skins);
  const again = Rules.applyLevelClear(q, 1, {});
  assert.strictEqual(again.replay, true, 'level 1 was paid before: replay rate');
  assert.strictEqual(again.reward.coins, Rules.levelReward(1, { replay: true }).coins);
  assert.strictEqual(again.profile.stats.highest, 1);
  const fresh = Rules.applyLevelClear(again.profile, 7, {});
  assert.strictEqual(fresh.replay, false, 'beyond the paid ladder is a new clear');
});

test('retry rules: level 10,000 is the end of the ladder and nothing unlocks beyond it', () => {
  const p = Rules.defaultProfile();
  p.stats.highest = Rules.MAX_LEVEL;
  assert.strictEqual(Rules.unlockedLevel(p), Rules.MAX_LEVEL);
  assert.strictEqual(Rules.toLevel(10001), Rules.MAX_LEVEL);
  assert.strictEqual(Rules.sanitizeProfile({ stats: { highest: 99999999 } }).stats.highest, Rules.MAX_LEVEL);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log('  ✓ ' + name);
    } catch (error) {
      failed++;
      console.log('  ✗ ' + name + '\n      ' + (error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n      ') : error));
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} unit tests passed`);
  process.exit(failed ? 1 : 0);
})();
