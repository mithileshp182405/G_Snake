/* ==========================================================================
   ¹²ßñàké — game rules (pure functions, no DOM).

   Everything here is deterministic and unit-tested (tests/unit.test.js):
     • level rules      target, speed, hard levels, biome
     • spawn layout     where a snake of any length starts
     • rival AI         shortest path to the pill, safest move otherwise
     • economy          level-clear coins, daily streak, skins, wallet profile
   ========================================================================== */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SnakeRules = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  const CFG = root.SNAKE_CONFIG || {};

  const GRID = 30; // cells per side, border included
  const INNER = GRID - 2; // playable cells per side
  const MAX_LIVES = 5;
  const START_LENGTH = 3;

  function intIn(value, lo, hi, fallback) {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
  }

  const TARGET_CAP = 10; // every level asks for 1 to 10 pills
  const MAX_LEVEL = 10000; // the level ladder: 1 … 10,000

  /* ------------------------------------------------------------------ levels */

  function toLevel(level) {
    return Math.min(MAX_LEVEL, Math.max(1, Math.floor(Number(level)) || 1));
  }

  /**
   * Pills needed to clear a level: a fixed pseudo-random number from 1 to 10 for each level.
   * It is a hash of the level number, so it looks random but is the same on every device,
   * every visit, and for every player (no stored table needed for 10,000 levels).
   */
  function targetForLevel(level) {
    let x = Math.imul(toLevel(level), 0x9e3779b1) >>> 0;
    x = Math.imul(x ^ (x >>> 15), 0x85ebca6b) >>> 0;
    x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
    x = (x ^ (x >>> 16)) >>> 0;
    return 1 + (x % TARGET_CAP);
  }

  function isHardLevel(level) {
    return toLevel(level) % 5 === 0;
  }

  /**
   * Milliseconds per move. Levels 1-11 speed up quickly; after that normal levels creep
   * from 100 ms down to 80 ms (reached at level 171) so the long ladder keeps getting harder.
   */
  function speedForLevel(level) {
    const l = toLevel(level);
    if (isHardLevel(l)) return Math.max(70, 180 - l * 10);
    if (l <= 11) return Math.max(100, 190 - l * 8);
    return Math.max(80, 100 - Math.floor((l - 11) / 8));
  }

  /** Rival snakes on a level: none on normal levels, 2 on hard ones, 3 from level 50, 4 from level 200. */
  function rivalCountForLevel(level) {
    const l = toLevel(level);
    if (!isHardLevel(l)) return 0;
    return 2 + (l >= 50 ? 1 : 0) + (l >= 200 ? 1 : 0);
  }

  const BIOMES = ['jungle', 'desert', 'frost', 'volcanic'];

  /** Hard levels are always volcanic; the others cycle jungle → desert → frost. */
  function biomeForLevel(level) {
    const l = toLevel(level);
    if (isHardLevel(l)) return 'volcanic';
    const n = l - 1 - Math.floor(l / 5);
    return BIOMES[n % 3];
  }

  /* ------------------------------------------------------------- spawn layout */

  /**
   * Cells of a fresh snake, head first. Short snakes are a straight line heading right.
   * Long ones are laid out as a serpentine so the whole length always fits, with the
   * head row left clear in front so the snake can still move.
   */
  function buildSpawnSnake(length) {
    const cx = Math.floor(GRID / 2);
    const cy = Math.floor(GRID / 2);
    const maxLen = (INNER - 3) * INNER + cx; // longest layout that fits
    const len = Math.max(START_LENGTH, Math.min(Math.floor(length) || START_LENGTH, maxLen));
    const body = [];

    if (len <= cx - 1) {
      for (let i = 0; i < len; i++) body.push({ x: cx - i, y: cy });
      return body;
    }

    const headRoom = cx; // cells of the head row behind the head (x = cx … 1)
    const rowsBelow = Math.ceil((len - headRoom) / INNER);
    const headY = Math.max(3, Math.min(cy, INNER - rowsBelow));

    for (let x = cx; x >= 1 && body.length < len; x--) body.push({ x, y: headY });
    for (let y = headY + 1; y <= INNER && body.length < len; y++) {
      const leftToRight = (y - headY) % 2 === 1;
      for (let i = 0; i < INNER && body.length < len; i++) {
        body.push({ x: leftToRight ? 1 + i : INNER - i, y });
      }
    }
    return body;
  }

  /* --------------------------------------------------------------- rival AI */

  const DIRS = [
    { x: 0, y: -1 },
    { x: 0, y: 1 },
    { x: -1, y: 0 },
    { x: 1, y: 0 },
  ];
  const CELLS = GRID * GRID;
  const bfsPrev = new Int16Array(CELLS);
  const bfsQueue = new Int16Array(CELLS);
  const floodSeen = new Uint8Array(CELLS);

  function floodArea(occ, start) {
    floodSeen.fill(0);
    let head = 0;
    let tail = 0;
    bfsQueue[tail++] = start;
    floodSeen[start] = 1;
    while (head < tail) {
      const cur = bfsQueue[head++];
      const cx = cur % GRID;
      const cy = (cur / GRID) | 0;
      for (const d of DIRS) {
        const nx = cx + d.x;
        const ny = cy + d.y;
        if (nx < 0 || ny < 0 || nx >= GRID || ny >= GRID) continue;
        const ni = ny * GRID + nx;
        if (floodSeen[ni] || occ[ni]) continue;
        floodSeen[ni] = 1;
        bfsQueue[tail++] = ni;
      }
    }
    return tail;
  }

  /**
   * Picks a rival's next move.
   *   occ   Uint8Array(GRID*GRID), 1 = blocked (walls, every snake; the rival's own tail left free)
   *   head  {x, y}        food {x, y} | null
   * Returns a direction {x, y}, or null when boxed in. Shortest path to the pill when one
   * exists; otherwise the move that keeps the most open space (so rivals don't trap themselves).
   */
  function pickRivalMove(occ, head, food) {
    const start = head.y * GRID + head.x;

    if (food) {
      const target = food.y * GRID + food.x;
      bfsPrev.fill(-1);
      let qh = 0;
      let qt = 0;
      bfsQueue[qt++] = start;
      bfsPrev[start] = start;
      let found = false;
      while (qh < qt && !found) {
        const cur = bfsQueue[qh++];
        const cx = cur % GRID;
        const cy = (cur / GRID) | 0;
        for (const d of DIRS) {
          const nx = cx + d.x;
          const ny = cy + d.y;
          if (nx < 0 || ny < 0 || nx >= GRID || ny >= GRID) continue;
          const ni = ny * GRID + nx;
          if (bfsPrev[ni] !== -1) continue;
          if (occ[ni] && ni !== target) continue;
          bfsPrev[ni] = cur;
          if (ni === target) {
            found = true;
            break;
          }
          bfsQueue[qt++] = ni;
        }
      }
      if (found) {
        let step = target;
        while (bfsPrev[step] !== start) step = bfsPrev[step];
        return { x: (step % GRID) - head.x, y: ((step / GRID) | 0) - head.y };
      }
    }

    let best = null;
    let bestArea = -1;
    for (const d of DIRS) {
      const nx = head.x + d.x;
      const ny = head.y + d.y;
      if (nx < 0 || ny < 0 || nx >= GRID || ny >= GRID) continue;
      const ni = ny * GRID + nx;
      if (occ[ni]) continue;
      const area = floodArea(occ, ni);
      if (area > bestArea) {
        bestArea = area;
        best = d;
      }
    }
    return best;
  }

  /* ---------------------------------------------------------------- economy */

  // the per-level part of the reward stops growing at level 200 (otherwise level 10,000 would pay 50,000 coins)
  const REWARD = { base: 10, perLevel: 5, levelCap: 200, flawlessPct: 0.5, hardBonus: 100, replayPct: 0.4 };
  const DAILY_REWARDS = [20, 30, 40, 60, 80, 120, 250];

  const SKINS = [
    { id: 'coral', name: 'Blue Coral', how: 'Starter skin', unlock: { type: 'default' } },
    { id: 'viper', name: 'Emerald Viper', how: 'Clear level 3', unlock: { type: 'level', level: 3 } },
    { id: 'ember', name: 'Scarlet King', how: 'Clear level 5', unlock: { type: 'level', level: 5 } },
    { id: 'python', name: 'Royal Python', how: '7-day streak', unlock: { type: 'streak', days: 7 } },
    { id: 'albino', name: 'Golden Albino', how: '400 coins', unlock: { type: 'coins', price: 400 } },
    { id: 'obsidian', name: 'Obsidian Mamba', how: 'Clear level 10', unlock: { type: 'level', level: 10 } },
  ];

  function skinById(id) {
    return SKINS.find((s) => s.id === id) || null;
  }

  /** Coins for clearing `level`. A replay of an already-cleared level pays 40 %. */
  function levelReward(level, opts) {
    const o = opts || {};
    const l = toLevel(level);
    const replay = Boolean(o.replay);
    const scale = replay ? REWARD.replayPct : 1;
    const parts = [];

    const clear = Math.round((REWARD.base + REWARD.perLevel * Math.min(l, REWARD.levelCap)) * scale);
    parts.push({ id: 'clear', label: replay ? 'Replay clear' : 'Level clear', coins: clear });

    if (o.flawless) {
      parts.push({ id: 'flawless', label: 'Flawless run', coins: Math.ceil(clear * REWARD.flawlessPct) });
    }
    if (isHardLevel(l)) {
      parts.push({ id: 'hard', label: 'Hard level bonus', coins: Math.round(REWARD.hardBonus * scale) });
    }
    return { coins: parts.reduce((sum, p) => sum + p.coins, 0), parts, replay };
  }

  function defaultProfile() {
    return {
      v: 1,
      coins: 0,
      earned: 0,
      best: 0,
      streak: { count: 0, lastClaim: '', max: 0 },
      skins: { owned: ['coral'], selected: 'coral' },
      stats: { cleared: 0, highest: 0, paid: 0, flawless: 0, pills: 0, games: 0 },
    };
  }

  function clone(o) {
    return JSON.parse(JSON.stringify(o));
  }

  /** Makes any stored / hand-edited / old profile safe to use. Never throws. */
  function sanitizeProfile(raw) {
    const d = defaultProfile();
    const r = raw && typeof raw === 'object' ? raw : {};
    const s = r.streak && typeof r.streak === 'object' ? r.streak : {};
    const k = r.skins && typeof r.skins === 'object' ? r.skins : {};
    const st = r.stats && typeof r.stats === 'object' ? r.stats : {};

    d.coins = intIn(r.coins, 0, 1e9, 0);
    d.earned = intIn(r.earned, 0, 1e12, d.coins);
    d.best = intIn(r.best, 0, 1e9, 0);

    d.streak.count = intIn(s.count, 0, 100000, 0);
    d.streak.max = Math.max(d.streak.count, intIn(s.max, 0, 100000, 0));
    d.streak.lastClaim = typeof s.lastClaim === 'string' && !Number.isNaN(parseKey(s.lastClaim)) ? s.lastClaim : '';
    if (!d.streak.lastClaim) d.streak.count = 0;

    const owned = Array.isArray(k.owned) ? k.owned.filter((id) => skinById(id)) : [];
    d.skins.owned = Array.from(new Set(['coral'].concat(owned)));
    d.skins.selected = d.skins.owned.includes(k.selected) ? k.selected : 'coral';

    d.stats.cleared = intIn(st.cleared, 0, 1e9, 0);
    d.stats.highest = intIn(st.highest, 0, MAX_LEVEL, 0);
    // highest level whose clear coins were ever paid; survives "start over" so levels can't be farmed
    d.stats.paid = Math.max(d.stats.highest, intIn(st.paid, 0, MAX_LEVEL, 0));
    d.stats.flawless = intIn(st.flawless, 0, 1e9, 0);
    d.stats.pills = intIn(st.pills, 0, 1e12, 0);
    d.stats.games = intIn(st.games, 0, 1e9, 0);
    return d;
  }

  /** Unlocks every level / streak skin the profile has earned. Mutates `p`, returns new ids. */
  function unlockEarned(p) {
    const fresh = [];
    for (const skin of SKINS) {
      if (p.skins.owned.includes(skin.id)) continue;
      const u = skin.unlock;
      const earned =
        (u.type === 'level' && p.stats.highest >= u.level) || (u.type === 'streak' && p.streak.max >= u.days);
      if (earned) {
        p.skins.owned.push(skin.id);
        fresh.push(skin.id);
      }
    }
    return fresh;
  }

  /** A level was cleared. Returns { profile, reward, replay, unlocked } without touching the input. */
  function applyLevelClear(profile, level, opts) {
    const o = opts || {};
    const p = sanitizeProfile(clone(profile || {}));
    const l = toLevel(level);
    const replay = l <= p.stats.paid;
    const reward = levelReward(l, { flawless: Boolean(o.flawless), replay });

    p.coins += reward.coins;
    p.earned += reward.coins;
    p.stats.cleared += 1;
    p.stats.highest = Math.max(p.stats.highest, l);
    p.stats.paid = Math.max(p.stats.paid, l);
    if (o.flawless) p.stats.flawless += 1;

    return { profile: p, reward, replay, unlocked: unlockEarned(p) };
  }

  /** The highest level the player may start: one past the best level cleared. */
  function unlockedLevel(profile) {
    const highest = profile && profile.stats ? intIn(profile.stats.highest, 0, MAX_LEVEL, 0) : 0;
    return Math.min(MAX_LEVEL, highest + 1);
  }

  /** Everything the level list needs to describe a level. */
  function levelInfo(level) {
    const l = toLevel(level);
    return {
      level: l,
      target: targetForLevel(l),
      speedMs: speedForLevel(l),
      hard: isHardLevel(l),
      biome: biomeForLevel(l),
      rivals: rivalCountForLevel(l),
      coins: levelReward(l, {}).coins,
    };
  }

  /** Brings an old save up to date: levels below the saved level count as cleared. */
  function reconcileProfile(profile, savedLevel) {
    const p = sanitizeProfile(clone(profile || {}));
    p.stats.highest = Math.max(p.stats.highest, toLevel(savedLevel) - 1);
    return { profile: p, unlocked: unlockEarned(p) };
  }

  /** "Start over": level progress goes back to the beginning; coins, skins, streak, best score stay. */
  function resetLevelProgress(profile) {
    const p = sanitizeProfile(clone(profile || {}));
    p.stats.highest = 0;
    return p;
  }

  function buySkin(profile, id) {
    const p = sanitizeProfile(clone(profile || {}));
    const skin = skinById(id);
    if (!skin) return { ok: false, reason: 'unknown', profile: p };
    if (p.skins.owned.includes(id)) return { ok: false, reason: 'owned', profile: p };
    if (skin.unlock.type !== 'coins') return { ok: false, reason: 'locked', profile: p };
    if (p.coins < skin.unlock.price) return { ok: false, reason: 'poor', profile: p };
    p.coins -= skin.unlock.price;
    p.skins.owned.push(id);
    p.skins.selected = id;
    return { ok: true, profile: p };
  }

  function selectSkin(profile, id) {
    const p = sanitizeProfile(clone(profile || {}));
    if (!p.skins.owned.includes(id)) return { ok: false, profile: p };
    p.skins.selected = id;
    return { ok: true, profile: p };
  }

  /* ----------------------------------------------------------- daily streak */

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  /** Local calendar day as YYYY-MM-DD. */
  function dateKey(date) {
    const d = date instanceof Date ? date : new Date(date === undefined ? Date.now() : date);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function parseKey(key) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  }

  /** Whole days from key `a` to key `b` (b − a). */
  function dayDiff(a, b) {
    return Math.round((parseKey(b) - parseKey(a)) / 86400000);
  }

  function cycleDay(count) {
    return ((Math.max(1, count) - 1) % 7) + 1;
  }

  /**
   * Where a streak stands on `today` (a dateKey).
   *   current     streak length the player can still see (0 when it has lapsed)
   *   claimable   a reward can be claimed right now
   *   nextDay     which of the 7 day-tiles the next claim fills (1…7)
   *   done        how many tiles of the current 7-day cycle are already filled
   */
  function streakInfo(streak, today) {
    const count = intIn(streak && streak.count, 0, 100000, 0);
    const last = (streak && streak.lastClaim) || '';
    const diff = last ? dayDiff(last, today) : NaN;
    let info;

    if (!last || Number.isNaN(diff)) {
      info = { current: 0, claimable: true, claimedToday: false, broken: false, nextCount: 1, done: 0 };
    } else if (diff <= 0) {
      // claimed today (or the device clock moved backwards: never allow a second claim)
      info = { current: count, claimable: false, claimedToday: true, broken: false, nextCount: count + 1, done: cycleDay(count) };
    } else if (diff === 1) {
      info = { current: count, claimable: true, claimedToday: false, broken: false, nextCount: count + 1, done: count % 7 };
    } else {
      info = { current: 0, claimable: true, claimedToday: false, broken: true, nextCount: 1, done: 0 };
    }
    info.nextDay = cycleDay(info.nextCount);
    info.reward = DAILY_REWARDS[info.nextDay - 1];
    return info;
  }

  /** Claims today's reward. Returns { ok, profile, reward, count, day, unlocked }. */
  function claimDaily(profile, today) {
    const p = sanitizeProfile(clone(profile || {}));
    const info = streakInfo(p.streak, today);
    if (!info.claimable) return { ok: false, profile: p, info };

    p.streak.count = info.nextCount;
    p.streak.lastClaim = today;
    p.streak.max = Math.max(p.streak.max, p.streak.count);
    p.coins += info.reward;
    p.earned += info.reward;
    return { ok: true, profile: p, reward: info.reward, count: p.streak.count, day: info.nextDay, unlocked: unlockEarned(p) };
  }

  /** Milliseconds until the next local midnight. */
  function msUntilTomorrow(now) {
    const n = new Date(now === undefined ? Date.now() : now);
    const next = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1);
    return next - n;
  }

  return {
    GRID, INNER, MAX_LIVES, START_LENGTH, TARGET_CAP, MAX_LEVEL, BIOMES, SKINS, DAILY_REWARDS, REWARD,
    intIn, toLevel, targetForLevel, isHardLevel, speedForLevel, rivalCountForLevel, biomeForLevel,
    unlockedLevel, levelInfo,
    buildSpawnSnake, pickRivalMove,
    skinById, levelReward, defaultProfile, sanitizeProfile, applyLevelClear, reconcileProfile, resetLevelProgress,
    buySkin, selectSkin, unlockEarned,
    dateKey, parseKey, dayDiff, cycleDay, streakInfo, claimDaily, msUntilTomorrow,
  };
});
