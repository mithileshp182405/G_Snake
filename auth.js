/* ==========================================================================
   ¹²ßñàké — sign-in: Google (Google Identity Services), email + password, or guest.

   • Google: needs config.js → googleClientId and an http(s) page (not file://).
     The Google script is only requested when a Client ID is set.
   • The returned ID token is decoded and sanity-checked in the browser
     (issuer, audience, expiry). That is enough for a client-only game that saves
     progress on the device; if you add a server, verify the token there too.
   • Email + password: an account that lives on THIS device. The password is never
     stored: only a salted PBKDF2-SHA256 hash (150,000 rounds). There is no server,
     so the address is not verified, a forgotten password cannot be e-mailed, and
     the account does not follow the player to another device.
   • Guest: progress stays on this device.
   ========================================================================== */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SnakeAuth = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  const Store = root.progressStorage || (typeof require === 'function' ? require('./progressStorage.js') : null);

  const GSI_SRC = 'https://accounts.google.com/gsi/client';
  const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
  const CLOCK_SKEW_MS = 5 * 60 * 1000;

  function clientId() {
    const cfg = root.SNAKE_CONFIG || {};
    return String(cfg.googleClientId || '').trim();
  }

  /* ----- token decoding (works in browsers and Node) ----- */

  function base64UrlToString(input) {
    let b64 = String(input).replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const binary = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }

  function decodeJwt(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || !parts[1]) throw new Error('malformed');
    try {
      return JSON.parse(base64UrlToString(parts[1]));
    } catch (error) {
      throw new Error('malformed');
    }
  }

  /**
   * Turns a Google ID token into a user. Throws Error('malformed' | 'issuer' |
   * 'audience' | 'subject' | 'expired') when the token should not be trusted.
   */
  function userFromCredential(token, options) {
    const opts = options || {};
    const expected = opts.clientId === undefined ? clientId() : opts.clientId;
    const now = opts.now === undefined ? Date.now() : opts.now;
    const p = decodeJwt(token);

    if (!ISSUERS.includes(p.iss)) throw new Error('issuer');
    if (expected && p.aud !== expected) throw new Error('audience');
    if (!p.sub || !/^[0-9A-Za-z_-]{1,64}$/.test(String(p.sub))) throw new Error('subject');
    if (!p.exp || p.exp * 1000 < now - CLOCK_SKEW_MS) throw new Error('expired');

    const email = String(p.email || '');
    return {
      provider: 'google',
      id: 'g_' + p.sub,
      name: String(p.name || p.given_name || email.split('@')[0] || 'Player').slice(0, 60),
      email: email.slice(0, 120),
      picture: /^https:\/\//.test(String(p.picture || '')) ? String(p.picture) : '',
    };
  }

  /* ----- email + password accounts (device-local) ----- */

  const PBKDF2_ROUNDS = 150000;
  const MIN_PASSWORD = 8;
  const MAX_PASSWORD = 128;
  const MAX_FAILS = 5;
  const LOCK_MS = 30 * 1000;
  const fails = new Map(); // email → { n, until } (this page session only)

  function subtle() {
    const c = root.crypto;
    return c && c.subtle ? c.subtle : null;
  }

  function cryptoAvailable() {
    return Boolean(subtle());
  }

  const toB64 = (bytes) => {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  };

  const fromB64 = (b64) => {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };

  /** Lower-cased address, or '' when it is not a plausible e-mail address. */
  function normalizeEmail(raw) {
    const e = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
    if (e.length > 120 || /\s/.test(e)) return '';
    return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)*\.[a-z0-9-]{2,}$/i.test(e) ? e : '';
  }

  /** '' when fine, otherwise 'short' | 'long'. */
  function passwordProblem(password) {
    const p = String(password === undefined || password === null ? '' : password);
    if (p.length < MIN_PASSWORD) return 'short';
    if (p.length > MAX_PASSWORD) return 'long';
    return '';
  }

  async function emailId(email) {
    const digest = await subtle().digest('SHA-256', new TextEncoder().encode('snake-account:' + email));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return 'e_' + hex.slice(0, 24);
  }

  async function hashPassword(password, salt, rounds) {
    const key = await subtle().importKey('raw', new TextEncoder().encode(String(password)), 'PBKDF2', false, ['deriveBits']);
    const bits = await subtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, key, 256);
    return new Uint8Array(bits);
  }

  function sameBytes(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  function cleanName(name, email) {
    const n = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 30);
    return n || email.split('@')[0].slice(0, 30) || 'Player';
  }

  function sessionUser(id, rec) {
    return { provider: 'email', id, name: rec.name, email: rec.email, picture: '' };
  }

  function lockedMs(email) {
    const f = fails.get(email);
    return f && f.until > Date.now() ? f.until - Date.now() : 0;
  }

  /**
   * Creates an account and returns the signed-in user.
   * Throws Error('no-crypto' | 'invalid-email' | 'weak-password' | 'exists' | 'storage').
   */
  async function registerEmail(input) {
    if (!cryptoAvailable()) throw new Error('no-crypto');
    const email = normalizeEmail(input && input.email);
    if (!email) throw new Error('invalid-email');
    if (passwordProblem(input && input.password)) throw new Error('weak-password');

    const id = await emailId(email);
    const users = Store.readUsers();
    if (users[id]) throw new Error('exists');

    const salt = root.crypto.getRandomValues(new Uint8Array(16));
    const hash = await hashPassword(input.password, salt, PBKDF2_ROUNDS);
    const rec = {
      email,
      name: cleanName(input.name, email),
      salt: toB64(salt),
      hash: toB64(hash),
      rounds: PBKDF2_ROUNDS,
      created: Date.now(),
    };
    users[id] = rec;
    if (!Store.writeUsers(users)) throw new Error('storage');
    return sessionUser(id, rec);
  }

  /**
   * Checks an e-mail + password and returns the user.
   * Throws Error('no-crypto' | 'invalid-email' | 'no-account' | 'wrong-password' | 'locked').
   * Five wrong passwords lock that address for 30 seconds (until the page is reloaded or the time is up).
   */
  async function signInEmail(input) {
    if (!cryptoAvailable()) throw new Error('no-crypto');
    const email = normalizeEmail(input && input.email);
    if (!email) throw new Error('invalid-email');
    if (lockedMs(email)) throw new Error('locked');

    const id = await emailId(email);
    const rec = Store.readUsers()[id];
    if (!rec || typeof rec.hash !== 'string' || typeof rec.salt !== 'string') throw new Error('no-account');

    const rounds = Math.min(1000000, Math.max(1000, Number(rec.rounds) || PBKDF2_ROUNDS));
    const hash = await hashPassword(String((input && input.password) || ''), fromB64(rec.salt), rounds);
    if (!sameBytes(hash, fromB64(rec.hash))) {
      const f = fails.get(email) || { n: 0, until: 0 };
      f.n += 1;
      if (f.n >= MAX_FAILS) {
        f.until = Date.now() + LOCK_MS;
        f.n = 0;
      }
      fails.set(email, f);
      throw new Error('wrong-password');
    }
    fails.delete(email);
    return sessionUser(id, { email: rec.email || email, name: rec.name || cleanName('', email) });
  }

  /** Removes an account from this device (its saved run and wallet too). Returns true if it existed. */
  async function removeEmailAccount(rawEmail) {
    if (!cryptoAvailable()) return false;
    const email = normalizeEmail(rawEmail);
    if (!email) return false;
    const id = await emailId(email);
    const users = Store.readUsers();
    if (!users[id]) return false;
    delete users[id];
    Store.writeUsers(users);
    Store.removeAccountData(id);
    fails.delete(email);
    return true;
  }

  function guestUser() {
    return { provider: 'guest', id: 'guest', name: 'Guest', email: '', picture: '' };
  }

  function firstName(user) {
    const n = String((user && user.name) || '').trim();
    return n.split(/\s+/)[0] || 'Player';
  }

  /* ----- Google Identity Services (browser only) ----- */

  let gsiPromise = null;
  let initialized = false;
  let handlers = { onUser: null, onError: null };

  function loadGsi(timeoutMs) {
    if (root.google && root.google.accounts && root.google.accounts.id) return Promise.resolve();
    if (gsiPromise) return gsiPromise;
    gsiPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = GSI_SRC;
      script.async = true;
      script.defer = true;
      const fail = (message) => {
        gsiPromise = null;
        script.remove();
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail('timeout'), timeoutMs || 10000);
      script.onload = () => {
        clearTimeout(timer);
        if (root.google && root.google.accounts && root.google.accounts.id) resolve();
        else fail('unavailable');
      };
      script.onerror = () => {
        clearTimeout(timer);
        fail('network');
      };
      document.head.appendChild(script);
    });
    return gsiPromise;
  }

  function handleCredential(response) {
    try {
      const user = userFromCredential(response && response.credential);
      if (handlers.onUser) handlers.onUser(user);
    } catch (error) {
      if (handlers.onError) handlers.onError(error);
    }
  }

  /**
   * Draws Google's official "Continue with Google" button inside `host`.
   * Resolves when the button is on screen; rejects with Error('no-client-id' |
   * 'network' | 'timeout' | 'unavailable') so the UI can explain what is wrong.
   */
  function mountGoogleButton(host, callbacks, options) {
    handlers = { onUser: callbacks && callbacks.onUser, onError: callbacks && callbacks.onError };
    const id = clientId();
    if (!id) return Promise.reject(new Error('no-client-id'));

    return loadGsi().then(() => {
      const gid = root.google.accounts.id;
      if (!initialized) {
        gid.initialize({
          client_id: id,
          callback: handleCredential,
          auto_select: false,
          cancel_on_tap_outside: true,
          itp_support: true,
        });
        initialized = true;
      }
      host.textContent = '';
      const o = options || {};
      gid.renderButton(host, {
        type: 'standard',
        theme: o.theme || 'filled_black',
        size: 'large',
        shape: 'pill',
        text: 'continue_with',
        logo_alignment: 'left',
        width: Math.max(200, Math.min(400, Math.round(o.width || 280))),
      });
    });
  }

  /** Call on sign-out so Google doesn't silently sign the same account straight back in. */
  function googleSignOut() {
    try {
      if (root.google && root.google.accounts && root.google.accounts.id) {
        root.google.accounts.id.disableAutoSelect();
      }
    } catch (error) {
      /* ignore */
    }
  }

  return {
    GSI_SRC,
    clientId,
    isConfigured: () => Boolean(clientId()),
    decodeJwt,
    userFromCredential,
    cryptoAvailable,
    normalizeEmail,
    passwordProblem,
    registerEmail,
    signInEmail,
    removeEmailAccount,
    lockedMs,
    MIN_PASSWORD,
    guestUser,
    firstName,
    mountGoogleButton,
    googleSignOut,
  };
});
