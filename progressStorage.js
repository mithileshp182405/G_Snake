/* ==========================================================================
   ¹²ßñàké — saved data, one set per account.

   An "account id" is  guest · g_<google sub> · e_<email hash> · <10-digit mobile> (old saves).

     snake_game_progress:<id>   { level, score, lives, eaten }   the run in progress
     snake_profile:<id>         coins, streak, skins, stats       survives game over
     snake_session              who is signed in on this device
     snake_users                email accounts on this device (salted password hashes, never the password)
     snake_best_score           old device-wide best (seeds the guest profile once)

   Key names and the progress format are unchanged from the mobile-number version,
   so existing saves keep working.
   ========================================================================== */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.progressStorage = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  const Rules = root.SnakeRules || (typeof require === 'function' ? require('./rules.js') : null);

  const PROGRESS_PREFIX = 'snake_game_progress';
  const PROFILE_PREFIX = 'snake_profile';
  const SESSION_KEY = 'snake_session';
  const USERS_KEY = 'snake_users';
  const LAST_MOBILE_KEY = 'snake_last_mobile_number';
  const BEST_KEY = 'snake_best_score';
  const QUALITY_KEY = 'snake_quality';
  const GUEST_ID = 'guest';

  /* ----- storage backend (localStorage, swappable for tests, never throws) ----- */

  let backend = null;
  const memory = new Map();

  function resolveBackend() {
    if (backend) return backend;
    try {
      if (root.localStorage) {
        const probe = '__snake_probe__';
        root.localStorage.setItem(probe, '1');
        root.localStorage.removeItem(probe);
        backend = root.localStorage;
        return backend;
      }
    } catch (error) {
      /* storage blocked (private mode, sandboxed iframe): fall back to memory */
    }
    backend = {
      getItem: (k) => (memory.has(k) ? memory.get(k) : null),
      setItem: (k, v) => memory.set(k, String(v)),
      removeItem: (k) => memory.delete(k),
    };
    return backend;
  }

  function useBackend(b) {
    backend = b;
  }

  function get(key) {
    try {
      return resolveBackend().getItem(key);
    } catch (error) {
      return null;
    }
  }

  function set(key, value) {
    try {
      resolveBackend().setItem(key, value);
      return true;
    } catch (error) {
      return false;
    }
  }

  function remove(key) {
    try {
      resolveBackend().removeItem(key);
    } catch (error) {
      /* ignore */
    }
  }

  function readJson(key) {
    const raw = get(key);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
      return null;
    }
  }

  /* ----- helpers ----- */

  function normalizeMobileNumber(value) {
    const raw = String(value === undefined || value === null ? '' : value).replace(/\D/g, '');
    if (!raw) return '';
    if (raw.length > 10 && raw.startsWith('91')) return raw.slice(2);
    return raw.slice(-10);
  }

  function safeId(id) {
    return String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  }

  function buildProgressKey(accountId) {
    return `${PROGRESS_PREFIX}:${accountId}`;
  }

  function buildProfileKey(accountId) {
    return `${PROFILE_PREFIX}:${accountId}`;
  }

  /* ----- run in progress ----- */

  function readProgress(accountId) {
    const parsed = readJson(buildProgressKey(accountId));
    if (!parsed) return null;
    const level = Rules.intIn(parsed.level, 1, Rules.MAX_LEVEL, 1);
    return {
      level,
      score: Rules.intIn(parsed.score, 0, 1e9, 0),
      lives: Rules.intIn(parsed.lives, 0, Rules.MAX_LIVES, Rules.MAX_LIVES) || Rules.MAX_LIVES,
      // progress toward this level's target (older saves have none → 0)
      eaten: Math.min(Rules.intIn(parsed.eaten, 0, 1e6, 0), Math.max(0, Rules.targetForLevel(level) - 1)),
    };
  }

  function saveProgress(accountId, progress) {
    if (!accountId) return false;
    const p = progress || {};
    const payload = {
      level: Rules.intIn(p.level, 1, Rules.MAX_LEVEL, 1),
      score: Rules.intIn(p.score, 0, 1e9, 0),
      lives: Rules.intIn(p.lives, 0, Rules.MAX_LIVES, Rules.MAX_LIVES) || Rules.MAX_LIVES,
      eaten: Rules.intIn(p.eaten, 0, 1e6, 0),
    };
    return set(buildProgressKey(accountId), JSON.stringify(payload));
  }

  function clearProgress(accountId) {
    if (!accountId) return;
    remove(buildProgressKey(accountId));
  }

  /* ----- wallet profile ----- */

  function readProfile(accountId) {
    return Rules.sanitizeProfile(readJson(buildProfileKey(accountId)));
  }

  function saveProfile(accountId, profile) {
    if (!accountId) return false;
    return set(buildProfileKey(accountId), JSON.stringify(Rules.sanitizeProfile(profile)));
  }

  function hasProfile(accountId) {
    return get(buildProfileKey(accountId)) !== null;
  }

  /* ----- session ----- */

  function readSession() {
    const s = readJson(SESSION_KEY);
    if (!s) return null;
    const provider = s.provider === 'google' || s.provider === 'guest' || s.provider === 'email' ? s.provider : null;
    const id = safeId(s.id);
    if (!provider || !id) return null;
    if (provider === 'guest' && id !== GUEST_ID) return null;
    if (provider === 'email' && !/^e_[0-9a-f]{24}$/.test(id)) return null;
    if (provider === 'google' && !id.startsWith('g_')) return null;
    return {
      provider,
      id,
      name: String(s.name || (provider === 'guest' ? 'Guest' : 'Player')).slice(0, 60),
      email: String(s.email || '').slice(0, 120),
      picture: /^https:\/\//.test(String(s.picture || '')) ? String(s.picture).slice(0, 400) : '',
    };
  }

  function writeSession(user) {
    return set(SESSION_KEY, JSON.stringify(user));
  }

  function clearSession() {
    remove(SESSION_KEY);
  }

  /* ----- email accounts (see auth.js) ----- */

  function readUsers() {
    const u = readJson(USERS_KEY);
    return u && !Array.isArray(u) ? u : {};
  }

  function writeUsers(users) {
    return set(USERS_KEY, JSON.stringify(users || {}));
  }

  /** Deletes an account's saved run and wallet (used when an email account is removed). */
  function removeAccountData(accountId) {
    if (!accountId || accountId === GUEST_ID) return;
    remove(buildProgressKey(accountId));
    remove(buildProfileKey(accountId));
  }

  /* ----- device-level extras ----- */

  function readBest() {
    return Math.max(0, Number(get(BEST_KEY)) || 0);
  }

  function readQuality() {
    const q = get(QUALITY_KEY);
    return q === 'auto' || q === 'high' || q === 'medium' || q === 'low' ? q : null;
  }

  function saveQuality(q) {
    set(QUALITY_KEY, q);
  }

  /**
   * First guest session on a device that used the old mobile-number login:
   * adopt that save (copy, never delete) so nobody loses their level.
   * Returns true when something was imported.
   */
  function importLegacyIntoGuest() {
    if (readProgress(GUEST_ID) || hasProfile(GUEST_ID)) return false;
    const mobile = normalizeMobileNumber(get(LAST_MOBILE_KEY));
    if (!mobile) return false;
    const legacy = readProgress(mobile);
    if (!legacy) return false;
    saveProgress(GUEST_ID, legacy);
    const profile = Rules.defaultProfile();
    profile.best = readBest();
    saveProfile(GUEST_ID, profile);
    return true;
  }

  return {
    GUEST_ID,
    useBackend,
    normalizeMobileNumber,
    buildProgressKey,
    buildProfileKey,
    readProgress,
    saveProgress,
    clearProgress,
    readProfile,
    saveProfile,
    hasProfile,
    readSession,
    writeSession,
    clearSession,
    readUsers,
    writeUsers,
    removeAccountData,
    readBest,
    readQuality,
    saveQuality,
    importLegacyIntoGuest,
  };
});
