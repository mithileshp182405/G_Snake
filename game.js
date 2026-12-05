/* ==========================================================================
   ¹²ßñàké — game

   Flow
     intro / loading page → login (Google, e-mail + password, or guest) → lobby
     (Play · Levels · Rewards · Shop, with profile, coins and settings) → game screen
     (only the board and Score · Target · Lives) → back to the lobby.

   Rules
     • Losing a life respawns the snake but KEEPS the score, the target progress and the
       snake's length (it never shrinks).
     • Losing all lives resets the CURRENT level only: full lives, pills back to 0 and the
       score it had when the level began. Cleared levels, coins, skins, streak and best
       score are untouched.
     • Clearing a level pays coins (flawless / hard bonuses), refills lives, may unlock a
       skin, and opens the next level (1 … 10,000).
     • Rival snakes (every 5th level) are solid: touching one costs a life.
   Tech
     • phase state machine: ready → countdown → playing ⇄ paused → dying / levelup / over
     • fixed-timestep logic driven by requestAnimationFrame (no timer drift) with
       frame-interpolated drawing
     • adaptive quality (high → medium → low) when the device can't hold ~45 fps
     • input: keyboard (arrows / WASD, layout-independent) + swipe anywhere
   Modules: config.js · rules.js · progressStorage.js · auth.js · render.js
   ========================================================================== */

(function () {
  'use strict';

  const Rules = window.SnakeRules;
  const Store = window.progressStorage;
  const Auth = window.SnakeAuth;
  const Render = window.SnakeRender;
  const CFG = window.SNAKE_CONFIG || {};
  const PARAMS = new URLSearchParams(window.location.search);
  const TEST = PARAMS.has('test');

  /* ---------- Constants ---------- */

  const { GRID, MAX_LIVES, START_LENGTH, MAX_LEVEL } = Rules;
  const COUNTDOWN_STEP_MS = 550;
  const DEATH_PAUSE_MS = 700;
  const MAX_QUEUED_TURNS = 2;
  const MAX_STEPS_PER_FRAME = 3;
  const RIVAL_MAX_LEN = 24;
  const RIVAL_SKIP = Rules.intIn(CFG.rivalSkipEvery, 0, 20, 4);
  const FX_MS = 520;

  const PHASE = {
    READY: 'ready',
    COUNTDOWN: 'countdown',
    PLAYING: 'playing',
    PAUSED: 'paused',
    DYING: 'dying',
    LEVEL_UP: 'levelup',
    OVER: 'over',
  };

  /* ---------- DOM ---------- */

  const $ = (id) => document.getElementById(id);

  // game screen
  const appEl = $('app');
  const canvas = $('gameCanvas');
  const boardEl = $('board');
  const eatenLabel = $('eatenLabel');
  const targetLabel = $('targetLabel');
  const livesLabel = $('livesLabel');
  const meterFill = $('meterFill');
  const scoreLabel = $('scoreLabel');
  const statusLive = $('statusLive');
  const overlayEl = $('overlay');
  const overlayKicker = $('overlayKicker');
  const overlayTitle = $('overlayTitle');
  const overlayText = $('overlayText');
  const overlayList = $('overlayRewards');
  const overlayBtn = $('overlayBtn');
  const overlayActions = $('overlayActions');
  const pauseBtn = $('pauseBtn');

  // lobby
  const lobbyEl = $('lobby');
  const accountLabel = $('accountLabel');
  const accountAvatar = $('accountAvatar');
  const profileBtn = $('profileBtn');
  const coinLabel = $('coinLabel');
  const rewardDot = $('rewardDot');
  const accountDialog = $('accountDialog');
  const settingsDialog = $('settingsDialog');
  const gateEl = $('gate');

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- State ---------- */

  const state = {
    screen: 'lobby', // 'lobby' | 'game'
    tab: 'play',
    phase: PHASE.READY,
    level: 1,
    lives: MAX_LIVES,
    score: 0,
    target: 1,
    eatenInLevel: 0,
    levelDeaths: 0, // lives lost on the current level (for the flawless bonus)
    direction: { x: 1, y: 0 },
    queue: [], // buffered turns, so quick swipes / key taps are never dropped
    snake: [],
    prevSnake: [],
    food: null,
    trail: [], // cells where pills were eaten this level
    enemies: [],
    fx: [],
    best: 0,
    newBest: false,
    isHard: false,
    tickMs: 150,
    tickCount: 0,
    acc: 0, // ms accumulated toward the next logic tick
    slither: 0, // seconds of body-wave phase (advances only while playing)
    user: null,
    accountId: null,
    profile: Rules.defaultProfile(),
    phaseTimer: null,
    countdownTimer: null,
  };

  /* ==========================================================================
     Small helpers
     ========================================================================== */

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const fmt = (n) => Number(n).toLocaleString('en-US');

  const ICONS = {
    coin: '<svg class="ico coin" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.2"/><circle cx="12" cy="12" r="6" class="coin-in"/><path d="M12 8.6v6.8"/></svg>',
    flame: '<svg class="ico flame" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8c.9 3.4 4.8 5.2 4.8 9.6A4.8 4.8 0 0 1 12 17.2a4.8 4.8 0 0 1-4.8-4.8c0-2 .9-3.2 1.9-4.4.3 1.5 1 2.2 1.9 2.6C10.6 8 10.6 5.4 12 2.8z"/></svg>',
    gift: '<svg class="ico gift" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="9" width="17" height="11" rx="2"/><path d="M3.5 13h17M12 9v11M12 9c-1-3.6-5.5-3.6-5.5-1S9.5 9 12 9zm0 0c1-3.6 5.5-3.6 5.5-1S14.5 9 12 9z"/></svg>',
    lock: '<svg class="ico lock" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="9.5" rx="2.2"/><path d="M8.2 10.5V8a3.8 3.8 0 0 1 7.6 0v2.5"/></svg>',
    check: '<svg class="ico check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.8l4.4 4.4L19 7.6"/></svg>',
  };

  const HEART_SVG =
    '<svg class="heart" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-7.5-4.6-9.6-9.2C.9 8.4 2.7 4.8 6.2 4.5c2-.2 3.9.9 5.8 3.1 1.9-2.2 3.8-3.3 5.8-3.1 3.5.3 5.3 3.9 3.8 7.3C19.5 16.4 12 21 12 21z"/></svg>';

  const HOWTO_ROWS = [
    ['Steer', '<span class="hint-keys"><kbd>←</kbd><kbd>↑</kbd><kbd>↓</kbd><kbd>→</kbd> / <kbd>WASD</kbd></span><span class="hint-touch">Swipe anywhere</span>'],
    ['Pause', '<span class="hint-keys"><kbd>Space</kbd> / <kbd>P</kbd></span><span class="hint-touch">Pause button</span>'],
    ['Goal', 'Eat pills to reach the target and clear the level'],
    ['Walls', 'Purple crystal walls cost a life'],
    ['Lives', 'Lose a life: score, target and snake size stay. Lose all 5: only this level restarts'],
    ['Levels', '10,000 levels. Replay any cleared level from the Levels tab'],
    ['Rewards', 'Every cleared level pays coins. Flawless runs pay extra'],
    ['Daily', 'Claim a reward every day. A 7-day streak unlocks a skin'],
    ['Hard level', 'Every 5th level adds rival snakes. Touching one costs a life'],
  ];

  function renderHowTo(list) {
    list.textContent = '';
    for (const [label, html] of HOWTO_ROWS) {
      const li = el('li');
      li.appendChild(el('span', '', label));
      const value = el('span', 'how-val');
      value.innerHTML = html; // constant strings above, never user data
      li.appendChild(value);
      list.appendChild(li);
    }
  }

  function openDialog(dlg) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
  }

  function closeDialog(dlg) {
    if (typeof dlg.close === 'function') dlg.close();
    else dlg.removeAttribute('open');
  }

  function anyDialogOpen() {
    return accountDialog.open || settingsDialog.open;
  }

  function gateOpen() {
    return !gateEl.hidden;
  }

  /** After a dialog / login screen closes, hand the keyboard back to the game
      (a focused-but-hidden button would otherwise swallow Space and Enter). */
  function releaseFocus() {
    const a = document.activeElement;
    if (a && a !== document.body && typeof a.blur === 'function') a.blur();
  }

  function pillsText(n) {
    return `${n} ${n === 1 ? 'pill' : 'pills'}`;
  }

  const BIOME_NAMES = { jungle: 'Jungle', desert: 'Desert', frost: 'Frost', volcanic: 'Volcano' };

  /* ==========================================================================
     Profile, progress, account
     ========================================================================== */

  /** Score the run had when the current level began (pills eaten on this level are not banked yet). */
  function levelStartScore() {
    return Math.max(0, state.score - state.eatenInLevel);
  }

  function saveProgress(override) {
    if (!state.accountId) return false;
    const data = override || { level: state.level, score: state.score, lives: state.lives, eaten: state.eatenInLevel };
    return Store.saveProgress(state.accountId, data);
  }

  function persistProfile() {
    if (!state.accountId) return;
    state.profile.best = Math.max(state.profile.best, state.best);
    Store.saveProfile(state.accountId, state.profile);
  }

  function persistAll() {
    if (!state.accountId) return;
    if (state.phase !== PHASE.OVER && state.phase !== PHASE.LEVEL_UP) saveProgress();
    persistProfile();
  }

  function updateBest() {
    if (state.score <= state.best) return false;
    if (state.best > 0) state.newBest = true;
    state.best = state.score;
    return true;
  }

  function initials(name) {
    const t = String(name || '').trim();
    return t ? Array.from(t)[0].toUpperCase() : '?';
  }

  function fillAvatar(host, user) {
    host.textContent = '';
    if (user && user.picture) {
      const img = document.createElement('img');
      img.src = user.picture;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.decoding = 'async';
      img.addEventListener('error', () => {
        host.textContent = initials(user.name);
      });
      host.appendChild(img);
    } else {
      host.textContent = user ? initials(user.name) : '?';
    }
  }

  function updateAccountUI() {
    const user = state.user;
    accountLabel.textContent = user ? Auth.firstName(user) : 'Sign in';
    const kind = !user ? 'Not signed in' : user.provider === 'google' ? 'Google' : user.provider === 'email' ? 'E-mail' : 'Guest';
    $('accountSub').textContent = `${kind} · Level ${state.level}`;
    profileBtn.setAttribute('aria-label', user ? `Profile: ${user.name}` : 'Sign in');
    fillAvatar(accountAvatar, user);
  }

  /** Switches to an account: loads its run + wallet and lands in the lobby. */
  function applyAccount(user) {
    persistAll();
    clearTimers();

    state.user = user;
    state.accountId = user.id;
    Store.writeSession(user);
    if (user.provider === 'guest') Store.importLegacyIntoGuest();

    const profile = Store.readProfile(user.id);
    if (user.provider === 'guest' && !Store.hasProfile(user.id)) profile.best = Math.max(profile.best, Store.readBest());

    const saved = Store.readProgress(user.id);
    state.score = saved ? saved.score : 0;
    state.level = saved ? saved.level : 1;
    state.lives = saved ? saved.lives : MAX_LIVES;
    state.eatenInLevel = saved ? saved.eaten : 0;
    state.newBest = false;
    state.trail = [];
    state.levelDeaths = 0;

    const rec = Rules.reconcileProfile(profile, state.level);
    state.profile = rec.profile;
    state.best = state.profile.best;
    persistProfile();
    if (!saved) saveProgress();

    resetLevel(true);
    enterReady();
    showScreen('lobby');
    setTab('play');
    updateAccountUI();
    updateHud();
    refreshLobby();
    setStatus(saved ? 'Saved level loaded' : 'Ready');
  }

  /** Guest → account: carry the guest run + wallet over once, if the new account has nothing yet. */
  function adoptGuestInto(newUser) {
    if (!state.user || state.user.provider !== 'guest') return;
    persistAll();
    const hasRun = Store.readProgress(newUser.id);
    if (hasRun || Store.hasProfile(newUser.id)) return;
    const run = Store.readProgress(Store.GUEST_ID);
    if (run) Store.saveProgress(newUser.id, run);
    if (Store.hasProfile(Store.GUEST_ID)) Store.saveProfile(newUser.id, Store.readProfile(Store.GUEST_ID));
  }

  function finishLogin(user) {
    applyAccount(user);
    closeGate();
    closeAccount();
  }

  /* ==========================================================================
     Login screen (gate): Google, e-mail + password, guest
     ========================================================================== */

  const emailForm = $('emailForm');
  const emailInput = $('emailInput');
  const passwordInput = $('passwordInput');
  const nameField = $('nameField');
  const nameInput = $('emailName');
  const emailMsg = $('emailError');
  const emailSubmit = $('emailSubmit');
  const forgotWrap = $('forgotWrap');
  const forgotBox = $('forgotBox');
  const removeBtn = $('removeAccountBtn');

  let gateMode = 'signin'; // 'signin' | 'create'
  let emailBusy = false;
  let removeArmed = false;
  let removeTimer = null;

  const EMAIL_ERRORS = {
    'no-crypto': 'E-mail sign-in needs a secure page (https:// or localhost). Open the game from a local server or GitHub Pages, or play as a guest.',
    'invalid-email': 'Enter a valid e-mail address, like you@gmail.com.',
    'weak-password': `Use a password of ${Auth.MIN_PASSWORD} to 128 characters.`,
    exists: 'An account with this e-mail already exists on this device. Switch to Sign in.',
    'no-account': 'There is no account for this e-mail on this device. Choose Create account first.',
    'wrong-password': 'That password is not right. Try again.',
    storage: 'The account could not be saved because browser storage is blocked. Try another window, or play as a guest.',
  };

  function showEmailMessage(text, tone) {
    emailMsg.textContent = text;
    emailMsg.dataset.tone = tone || 'warn';
    emailMsg.hidden = !text;
  }

  function clearEmailMessage() {
    showEmailMessage('');
  }

  function disarmRemove() {
    removeArmed = false;
    clearTimeout(removeTimer);
    removeBtn.classList.remove('is-armed');
    removeBtn.textContent = 'Remove this account';
  }

  function setGateMode(mode) {
    gateMode = mode === 'create' ? 'create' : 'signin';
    const create = gateMode === 'create';
    for (const btn of emailForm.querySelectorAll('.seg-btn')) {
      const on = btn.dataset.mode === gateMode;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-selected', String(on));
    }
    nameField.hidden = !create;
    emailSubmit.textContent = create ? 'Create account' : 'Sign in';
    passwordInput.autocomplete = create ? 'new-password' : 'current-password';
    passwordInput.placeholder = create ? `At least ${Auth.MIN_PASSWORD} characters` : 'Your password';
    forgotWrap.hidden = create;
    forgotBox.hidden = true;
    $('forgotBtn').setAttribute('aria-expanded', 'false');
    disarmRemove();
    clearEmailMessage();
  }

  function showGate(opts) {
    const o = opts || {};
    const upgrade = Boolean(o.upgrade);
    gateEl.hidden = false;
    gateEl.dataset.upgrade = upgrade ? '1' : '0';
    $('gateBackBtn').hidden = !upgrade;
    $('gateGuest').hidden = upgrade;
    $('gateSub').textContent = upgrade
      ? 'Create an account (or sign in) to keep your progress. Your guest run carries over the first time.'
      : 'Sign in to keep your level, coins and daily streak.';
    document.body.classList.add('gate-active');
    lobbyEl.inert = true;
    appEl.inert = true;
    passwordInput.value = '';
    setGateMode(o.mode || 'signin');
    setupGoogleButton($('gateGoogle'), $('gateGoogleNote'));
  }

  function closeGate() {
    gateEl.hidden = true;
    document.body.classList.remove('gate-active');
    lobbyEl.inert = false;
    appEl.inert = false;
    passwordInput.value = '';
    clearEmailMessage();
    releaseFocus();
  }

  const GOOGLE_ERRORS = {
    'no-client-id': 'Google sign-in is not set up yet. Add your Client ID in config.js (see the README), or use e-mail or guest.',
    'file-protocol': 'Google sign-in needs the game served over http(s). Open it from a local server or GitHub Pages instead of as a file.',
    network: 'Could not reach Google. Check your connection, or use e-mail or guest.',
    timeout: 'Google took too long to respond. Check your connection, or use e-mail or guest.',
    unavailable: 'Google sign-in is unavailable right now. You can use e-mail or play as a guest.',
    audience: 'This Google token was issued for a different app. Check googleClientId in config.js.',
    issuer: 'Google sign-in returned an unexpected response. Please try again.',
    expired: 'That Google sign-in expired. Please try again.',
    subject: 'Google sign-in returned an unexpected response. Please try again.',
    malformed: 'Google sign-in returned an unexpected response. Please try again.',
  };

  function googlePlaceholder(host) {
    host.textContent = '';
    const b = el('button', 'btn btn-lg btn-block btn-google');
    b.type = 'button';
    b.disabled = true;
    b.innerHTML =
      '<svg class="g-mark" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.6 5.9c4.5-4.2 7-10.3 7-17.6z"/><path fill="#FBBC05" d="M10.5 28.7a14.5 14.5 0 0 1 0-9.4l-7.9-6.1a24 24 0 0 0 0 21.6l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.6-5.9c-2.1 1.4-4.9 2.3-8.3 2.3-6.3 0-11.6-4.1-13.5-9.9l-7.9 6.1C6.5 42.6 14.6 48 24 48z"/></svg><span>Continue with Google</span>';
    host.appendChild(b);
  }

  function setupGoogleButton(host, noteEl) {
    noteEl.hidden = true;
    noteEl.textContent = '';
    const fail = (code) => {
      googlePlaceholder(host);
      noteEl.textContent = GOOGLE_ERRORS[code] || GOOGLE_ERRORS.unavailable;
      noteEl.hidden = false;
    };

    if (!Auth.isConfigured()) return fail('no-client-id');
    if (window.location.protocol === 'file:') return fail('file-protocol');

    host.textContent = '';
    host.appendChild(el('span', 'g-loading', 'Loading Google…'));
    Auth.mountGoogleButton(
      host,
      {
        onUser: (user) => {
          adoptGuestInto(user);
          finishLogin(user);
        },
        onError: (error) => fail(error && error.message),
      },
      { width: host.clientWidth || 280 }
    ).catch((error) => fail(error && error.message));
    return undefined;
  }

  function emailErrorText(code, email) {
    if (code === 'locked') {
      const secs = Math.max(1, Math.ceil(Auth.lockedMs(Auth.normalizeEmail(email) || '') / 1000));
      return `Too many wrong passwords. Try again in ${secs} second${secs === 1 ? '' : 's'}.`;
    }
    return EMAIL_ERRORS[code] || 'Something went wrong. Please try again.';
  }

  emailForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (emailBusy) return;
    clearEmailMessage();
    const input = { email: emailInput.value, password: passwordInput.value, name: nameInput.value };
    emailBusy = true;
    emailSubmit.disabled = true;
    emailSubmit.textContent = 'Please wait…';
    try {
      const user = gateMode === 'create' ? await Auth.registerEmail(input) : await Auth.signInEmail(input);
      adoptGuestInto(user);
      finishLogin(user);
    } catch (error) {
      showEmailMessage(emailErrorText(error && error.message, input.email), 'warn');
      passwordInput.focus();
    } finally {
      emailBusy = false;
      emailSubmit.disabled = false;
      emailSubmit.textContent = gateMode === 'create' ? 'Create account' : 'Sign in';
    }
  });

  for (const btn of emailForm.querySelectorAll('.seg-btn')) {
    btn.addEventListener('click', () => setGateMode(btn.dataset.mode));
  }

  $('pwToggle').addEventListener('click', () => {
    const show = passwordInput.type === 'password';
    passwordInput.type = show ? 'text' : 'password';
    $('pwToggle').textContent = show ? 'Hide' : 'Show';
    $('pwToggle').setAttribute('aria-pressed', String(show));
    $('pwToggle').setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });

  $('forgotBtn').addEventListener('click', () => {
    forgotBox.hidden = !forgotBox.hidden;
    $('forgotBtn').setAttribute('aria-expanded', String(!forgotBox.hidden));
    disarmRemove();
  });

  removeBtn.addEventListener('click', async () => {
    if (!Auth.normalizeEmail(emailInput.value)) {
      showEmailMessage(EMAIL_ERRORS['invalid-email'], 'warn');
      emailInput.focus();
      return;
    }
    if (!removeArmed) {
      removeArmed = true;
      removeBtn.classList.add('is-armed');
      removeBtn.textContent = 'Tap again to remove it';
      removeTimer = setTimeout(disarmRemove, 4000);
      return;
    }
    disarmRemove();
    const email = emailInput.value;
    const removed = await Auth.removeEmailAccount(email);
    if (removed) {
      setGateMode('create');
      emailInput.value = email;
      passwordInput.value = '';
      showEmailMessage('Account removed from this device. Create it again with a new password.', 'ok');
    } else {
      showEmailMessage('There is no account for this e-mail on this device.', 'warn');
    }
  });

  $('guestBtn').addEventListener('click', () => {
    applyAccount(Auth.guestUser());
    closeGate();
  });

  $('gateBackBtn').addEventListener('click', closeGate);

  function signOut() {
    persistAll();
    clearTimers();
    Auth.googleSignOut();
    Store.clearSession();
    closeAccount();
    state.user = null;
    state.accountId = null;
    state.profile = Rules.defaultProfile();
    state.level = 1;
    state.score = 0;
    state.lives = MAX_LIVES;
    state.eatenInLevel = 0;
    state.best = 0;
    resetLevel(false);
    enterReady();
    showScreen('lobby');
    setTab('play');
    updateAccountUI();
    updateHud();
    refreshLobby();
    showGate();
  }

  /* ==========================================================================
     Screens: lobby (outside the game) ⇄ game (board + score, target, lives)
     ========================================================================== */

  function showScreen(name) {
    const game = name === 'game';
    if (!game && state.screen === 'game') pause();
    state.screen = name;
    appEl.hidden = !game;
    lobbyEl.hidden = game;
    document.body.dataset.screen = name;
    if (game) {
      Render.setBiome(Rules.biomeForLevel(state.level));
      resizeCanvas(); // the board only has a size once it is visible
      markDirty();
    } else {
      persistAll();
      refreshLobby();
    }
    releaseFocus();
  }

  /** Home button / Esc on a result screen: back to the lobby, leaving the game in a clean, saved state. */
  function goHome() {
    clearTimers();
    switch (state.phase) {
      case PHASE.PLAYING:
      case PHASE.COUNTDOWN:
        pause();
        break;
      case PHASE.LEVEL_UP:
        resetLevel(false); // the next level is loaded, but not started
        setPhase(PHASE.READY);
        break;
      case PHASE.OVER:
        restartLevel(); // a fresh attempt at the same level
        break;
      case PHASE.DYING:
        resetLevel(true);
        setPhase(PHASE.READY);
        break;
      default:
        break;
    }
    setOverlay(null);
    persistAll();
    showScreen('lobby');
  }

  /** Starts (or resumes) the level the player picked, with a 3-2-1 countdown. */
  function openGame(level) {
    if (!state.user || gateOpen()) return false;
    if (level !== undefined && level !== null && !selectLevel(level)) return false;
    clearTimers();
    if (state.phase === PHASE.OVER) restartLevel();
    else if (state.phase === PHASE.LEVEL_UP) resetLevel(false);
    else if (state.phase === PHASE.DYING) resetLevel(true);
    showScreen('game');
    startCountdown();
    return true;
  }

  /**
   * Makes `n` the level to play. Only levels up to the newest unlocked one are allowed.
   * Switching away from a half-played level drops that attempt (its pills leave the score).
   */
  function selectLevel(n) {
    const target = Rules.toLevel(n);
    if (target > Rules.unlockedLevel(state.profile)) return false;
    if (target !== state.level) {
      clearTimers();
      state.score = levelStartScore();
      state.level = target;
      state.eatenInLevel = 0;
      state.lives = MAX_LIVES;
      state.levelDeaths = 0;
      state.trail = [];
      resetLevel(false);
      setPhase(PHASE.READY);
      saveProgress();
    }
    return true;
  }

  /**
   * Retry the CURRENT level only: full lives, no pills eaten, the score it had when the level began.
   * Earlier levels stay cleared; coins, skins, streak and best score are untouched.
   */
  function restartLevel() {
    clearTimers();
    state.score = levelStartScore();
    state.eatenInLevel = 0;
    state.lives = MAX_LIVES;
    state.levelDeaths = 0;
    state.trail = [];
    state.newBest = false;
    resetLevel(false);
    setPhase(PHASE.READY);
    saveProgress();
    updateHud();
  }

  /* ==========================================================================
     HUD (score, target, lives) + screen-reader status
     ========================================================================== */

  const hudCache = {};

  function setText(node, value) {
    const next = String(value);
    if (hudCache[node.id] === next) return false;
    hudCache[node.id] = next;
    node.textContent = next;
    return true;
  }

  function buildHearts() {
    livesLabel.innerHTML = HEART_SVG.repeat(MAX_LIVES);
  }

  /** The game screen has no status bar; messages go to a hidden live region for screen readers. */
  function setStatus(text) {
    statusLive.textContent = text;
  }

  function popEl(node) {
    if (reducedMotion) return;
    node.classList.remove('pop');
    void node.offsetWidth; // restart the animation
    node.classList.add('pop');
  }

  function updateHud() {
    setText(targetLabel, state.target);
    if (setText(scoreLabel, fmt(state.score)) && state.score > 0) popEl(scoreLabel);
    if (setText(eatenLabel, state.eatenInLevel) && state.eatenInLevel > 0) popEl(eatenLabel);
    if (setText(coinLabel, fmt(state.profile.coins)) && state.profile.coins > 0) popEl(coinLabel);

    meterFill.style.width = `${Math.min(100, (state.eatenInLevel / state.target) * 100)}%`;

    const hearts = livesLabel.children;
    for (let i = 0; i < hearts.length; i++) hearts[i].classList.toggle('off', i >= state.lives);
    livesLabel.setAttribute('aria-label', `${state.lives} of ${MAX_LIVES} lives`);
  }

  /* ==========================================================================
     Overlay (countdown / paused / toast / reward / out of lives)
     ========================================================================== */

  function setOverlay(variant, config) {
    if (!variant) {
      overlayEl.classList.remove('is-open');
      return;
    }
    const c = config || {};
    overlayEl.dataset.variant = variant;
    overlayKicker.textContent = c.kicker || '';
    overlayKicker.hidden = !c.kicker;
    overlayTitle.textContent = c.title || '';
    overlayText.textContent = c.text || '';
    overlayText.hidden = !c.text;
    overlayBtn.textContent = c.button || '';
    overlayBtn.hidden = !c.button;

    overlayList.textContent = '';
    overlayList.hidden = !(c.list && c.list.length);
    for (const row of c.list || []) {
      const li = el('li', row.cls || '');
      li.appendChild(el('span', '', row.label));
      li.appendChild(el('b', '', row.value));
      overlayList.appendChild(li);
    }

    overlayActions.textContent = '';
    overlayActions.hidden = !(c.actions && c.actions.length);
    for (const a of c.actions || []) {
      const b = el('button', 'btn', a.label);
      b.type = 'button';
      b.dataset.action = a.action;
      overlayActions.appendChild(b);
    }
    overlayEl.classList.add('is-open');
  }

  function levelTag() {
    return `Level ${state.level}${state.isHard ? ' · Hard' : ''}`;
  }

  const HOME_ACTION = { label: 'Home', action: 'home' };
  const RESTART_ACTION = { label: 'Restart level', action: 'restart' };

  function showReadyOverlay() {
    setOverlay('ready', {
      kicker: levelTag(),
      title: 'Ready?',
      text: state.isHard
        ? `Eat ${pillsText(state.target)}. Rival snakes are hunting the same pills. Don't touch them.`
        : `Eat ${pillsText(state.target)} to clear the level. Stay clear of the purple walls.`,
      button: 'Play',
      actions: [HOME_ACTION],
    });
  }

  function showPausedOverlay() {
    setOverlay('paused', {
      kicker: levelTag(),
      title: 'Paused',
      text: `${state.eatenInLevel} of ${state.target} eaten.`,
      button: 'Resume',
      actions: [RESTART_ACTION, HOME_ACTION],
    });
  }

  function showOverOverlay() {
    setOverlay('over', {
      kicker: state.newBest ? `Level ${state.level} · New best score!` : `Level ${state.level}`,
      title: 'Out of lives',
      text: `You ate ${state.eatenInLevel} of ${state.target}. Only this level restarts: your cleared levels, coins, skins and streak are safe.`,
      button: 'Retry level',
      actions: [HOME_ACTION],
    });
  }

  overlayActions.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'home') goHome();
    else if (btn.dataset.action === 'restart') {
      restartLevel();
      startCountdown();
    }
  });

  /* ==========================================================================
     Phases
     ========================================================================== */

  let dirty = true;
  function markDirty() {
    dirty = true;
  }

  function setPhase(phase) {
    state.phase = phase;
    updatePauseButton();
    markDirty();
  }

  function updatePauseButton() {
    const { phase } = state;
    const running = phase === PHASE.PLAYING || phase === PHASE.COUNTDOWN;
    const canResume = phase === PHASE.PAUSED || phase === PHASE.READY;
    pauseBtn.dataset.state = running ? 'pause' : 'play';
    pauseBtn.disabled = !(running || canResume);
    pauseBtn.setAttribute('aria-label', running ? 'Pause game' : phase === PHASE.READY ? 'Start game' : 'Resume game');
  }

  function clearTimers() {
    clearTimeout(state.countdownTimer);
    clearTimeout(state.phaseTimer);
    state.countdownTimer = null;
    state.phaseTimer = null;
  }

  function snapshotPositions() {
    state.prevSnake = state.snake.map((seg) => ({ x: seg.x, y: seg.y }));
    for (const enemy of state.enemies) enemy.prev = enemy.body.map((seg) => ({ x: seg.x, y: seg.y }));
  }

  function enterReady() {
    clearTimers();
    setPhase(PHASE.READY);
    if (state.screen === 'game') showReadyOverlay();
    else setOverlay(null);
  }

  function beginPlay() {
    setPhase(PHASE.PLAYING);
    // Tab hidden, a dialog open or not on the game screen? Don't start the clock behind the user's back.
    if (document.hidden || anyDialogOpen() || gateOpen() || state.screen !== 'game') {
      pause();
      return;
    }
    setOverlay(null);
    state.tickMs = Rules.speedForLevel(state.level);
    state.acc = 0;
    snapshotPositions();
  }

  function startCountdown() {
    clearTimers();
    setPhase(PHASE.COUNTDOWN);
    setStatus(state.isHard ? 'Hard level. Get ready' : 'Get ready');

    let n = 3;
    const step = () => {
      if (state.phase !== PHASE.COUNTDOWN) return;
      if (n === 0) {
        setStatus('Go!');
        beginPlay();
        return;
      }
      setOverlay('countdown', { kicker: levelTag(), title: String(n) });
      n -= 1;
      state.countdownTimer = setTimeout(step, COUNTDOWN_STEP_MS);
    };
    step();
  }

  function pause() {
    if (state.phase !== PHASE.PLAYING && state.phase !== PHASE.COUNTDOWN) return;
    clearTimers();
    setPhase(PHASE.PAUSED);
    setStatus('Paused');
    if (state.screen === 'game') showPausedOverlay();
  }

  /** After the reward screen: load the next level and count in. */
  function continueAfterClear() {
    if (state.phase !== PHASE.LEVEL_UP) return;
    clearTimers();
    resetLevel(false);
    startCountdown();
  }

  function primaryAction() {
    if (state.screen !== 'game') return;
    switch (state.phase) {
      case PHASE.READY:
      case PHASE.PAUSED:
        startCountdown();
        break;
      case PHASE.OVER:
        restartLevel();
        startCountdown();
        break;
      case PHASE.LEVEL_UP:
        continueAfterClear();
        break;
      default:
        break;
    }
  }

  function togglePause() {
    if (state.phase === PHASE.PLAYING || state.phase === PHASE.COUNTDOWN) pause();
    else primaryAction();
  }

  /* ==========================================================================
     Level setup, food, rivals
     ========================================================================== */

  const WALL_OCC = new Uint8Array(GRID * GRID);
  for (let i = 0; i < GRID; i++) {
    WALL_OCC[i] = 1;
    WALL_OCC[(GRID - 1) * GRID + i] = 1;
    WALL_OCC[i * GRID] = 1;
    WALL_OCC[i * GRID + GRID - 1] = 1;
  }
  const occ = new Uint8Array(GRID * GRID);

  const isWall = (x, y) => x <= 0 || y <= 0 || x >= GRID - 1 || y >= GRID - 1;

  /** Blocked cells: walls, the player, every rival (the `skip` rival's tail is free: it is about to move). */
  function fillOcc(skip) {
    occ.set(WALL_OCC);
    for (const seg of state.snake) occ[seg.y * GRID + seg.x] = 1;
    for (const e of state.enemies) {
      const end = e === skip ? e.body.length - 1 : e.body.length;
      for (let i = 0; i < end; i++) occ[e.body[i].y * GRID + e.body[i].x] = 1;
    }
  }

  /** A random free cell, or null when the field is full. */
  function findFood() {
    fillOcc(null);
    const free = [];
    for (let y = 1; y < GRID - 1; y++) {
      for (let x = 1; x < GRID - 1; x++) if (!occ[y * GRID + x]) free.push(y * GRID + x);
    }
    if (!free.length) return null;
    const i = free[Math.floor(Math.random() * free.length)];
    return { x: i % GRID, y: (i / GRID) | 0 };
  }

  function createEnemy(minDist) {
    const head = state.snake[0];
    for (let attempt = 0; attempt < 300; attempt++) {
      const x = 5 + Math.floor(Math.random() * (GRID - 10));
      const y = 3 + Math.floor(Math.random() * (GRID - 6));
      const body = [{ x, y }, { x: x - 1, y }, { x: x - 2, y }];
      const d = minDist - Math.floor(attempt / 100) * 3; // relax the spacing if the field is crowded
      const blocked = body.some(
        (c) =>
          state.snake.some((s) => s.x === c.x && s.y === c.y) ||
          state.enemies.some((e) => e.body.some((s) => Math.abs(s.x - c.x) + Math.abs(s.y - c.y) < 4)) ||
          Math.abs(c.x - head.x) + Math.abs(c.y - head.y) < d
      );
      if (!blocked) return { body, prev: body.map((s) => ({ x: s.x, y: s.y })), direction: { x: 1, y: 0 } };
    }
    return { body: [{ x: 6, y: 4 }, { x: 5, y: 4 }, { x: 4, y: 4 }], prev: [], direction: { x: 1, y: 0 } };
  }

  /**
   * Prepares a level (snake, food, rivals, HUD) without starting the clock.
   * keepProgress = true (after losing a life, or restoring a save): target and pills
   * already eaten stay exactly as they were; only the snake / food / rivals are re-placed.
   */
  function resetLevel(keepProgress) {
    state.target = Rules.targetForLevel(state.level);
    if (!keepProgress) {
      state.eatenInLevel = 0;
      state.levelDeaths = 0;
      state.trail = [];
    }
    state.isHard = Rules.isHardLevel(state.level);
    state.direction = { x: 1, y: 0 };
    state.queue = [];
    state.fx = [];
    state.tickCount = 0;
    state.acc = 0;
    state.tickMs = Rules.speedForLevel(state.level);

    // Every pill adds one segment: length = START_LENGTH + pills eaten this level.
    state.snake = Rules.buildSpawnSnake(START_LENGTH + (keepProgress ? state.eatenInLevel : 0));
    state.enemies = [];
    for (let i = 0; i < Rules.rivalCountForLevel(state.level); i++) state.enemies.push(createEnemy(9));
    state.food = findFood();
    snapshotPositions();

    Render.setBiome(Rules.biomeForLevel(state.level));
    updateHud();
    setStatus(state.isHard ? 'Hard level' : 'Normal level');
    markDirty();
  }

  /** Start over from level 1 (Settings). Level progress goes back; coins, skins, streak and best score stay. */
  function startNewGame() {
    clearTimers();
    state.level = 1;
    state.score = 0;
    state.lives = MAX_LIVES;
    state.newBest = false;
    state.eatenInLevel = 0;
    state.levelDeaths = 0;
    state.trail = [];
    state.profile = Rules.resetLevelProgress(state.profile);
    resetLevel(false);
    setPhase(PHASE.READY);
    saveProgress();
    persistProfile();
  }

  /* ==========================================================================
     Steering
     ========================================================================== */

  function setDirection(dir) {
    if (!dir || (state.phase !== PHASE.PLAYING && state.phase !== PHASE.COUNTDOWN)) return;
    const last = state.queue.length ? state.queue[state.queue.length - 1] : state.direction;
    if (dir.x === last.x && dir.y === last.y) return; // already heading that way
    if (dir.x === -last.x && dir.y === -last.y) return; // no 180° turns
    if (state.queue.length >= MAX_QUEUED_TURNS) return;
    state.queue.push(dir);
  }

  function setDirectionFromVector(x, y) {
    if (Math.abs(x) > Math.abs(y)) setDirection({ x: x > 0 ? 1 : -1, y: 0 });
    else if (y !== 0) setDirection({ x: 0, y: y > 0 ? 1 : -1 });
  }

  /* ==========================================================================
     Game tick
     ========================================================================== */

  function advanceEnemy(enemy) {
    fillOcc(enemy);
    const head = enemy.body[0];
    const dir = Rules.pickRivalMove(occ, head, state.food);
    if (!dir) return; // boxed in: waits a turn

    enemy.direction = dir;
    const nh = { x: head.x + dir.x, y: head.y + dir.y };
    const ate = state.food && nh.x === state.food.x && nh.y === state.food.y;
    const grow = ate && enemy.body.length < RIVAL_MAX_LEN;
    enemy.body.unshift(nh);
    if (!grow) enemy.body.pop();
    if (ate) state.food = findFood();
  }

  function gameTick() {
    if (state.phase !== PHASE.PLAYING) return;

    snapshotPositions();
    state.tickCount += 1;
    if (state.queue.length) state.direction = state.queue.shift();

    const head = state.snake[0];
    const nx = head.x + state.direction.x;
    const ny = head.y + state.direction.y;

    // walls
    if (isWall(nx, ny)) return handleDeath('wall');
    // own body (the tail cell is about to be vacated, so it is safe)
    for (let i = 0; i < state.snake.length - 1; i++) {
      if (state.snake[i].x === nx && state.snake[i].y === ny) return handleDeath('self');
    }
    // rival snakes are solid
    for (const e of state.enemies) {
      for (const seg of e.body) if (seg.x === nx && seg.y === ny) return handleDeath('rival');
    }

    state.snake.unshift({ x: nx, y: ny });

    if (state.food && nx === state.food.x && ny === state.food.y) {
      state.eatenInLevel += 1;
      state.score += 1;
      state.profile.stats.pills += 1;
      updateBest();
      state.trail.push({ x: nx, y: ny });
      state.fx.push({ x: nx, y: ny, t0: performance.now() });
      state.food = findFood();
      if (state.eatenInLevel >= state.target || !state.food) {
        moveToNextLevel();
        return undefined;
      }
    } else {
      state.snake.pop();
    }

    if (state.isHard && !(RIVAL_SKIP > 0 && state.tickCount % RIVAL_SKIP === 0)) {
      for (const enemy of state.enemies) advanceEnemy(enemy);
    }

    updateHud();
    return undefined;
  }

  /* ==========================================================================
     Level clear → rewards
     ========================================================================== */

  function moveToNextLevel() {
    setPhase(PHASE.LEVEL_UP);
    updateHud(); // show the final pill (full meter) before the reward

    const cleared = state.level;
    const flawless = state.levelDeaths === 0 && state.lives === MAX_LIVES;
    const result = Rules.applyLevelClear(state.profile, cleared, { flawless });
    state.profile = result.profile;

    const finished = cleared >= MAX_LEVEL;
    state.eatenInLevel = 0; // the next level starts from zero (also what gets saved)
    state.level = Math.min(MAX_LEVEL, cleared + 1);
    state.lives = MAX_LIVES;
    state.levelDeaths = 0;
    saveProgress();
    persistProfile();
    updateHud();
    refreshLobby();
    setStatus('Level cleared!');

    const list = result.reward.parts.map((p) => ({ label: p.label, value: `+${p.coins}`, cls: p.id }));
    for (const id of result.unlocked) {
      const skin = Rules.skinById(id);
      list.push({ label: 'New skin unlocked', value: skin ? skin.name : id, cls: 'unlock' });
    }

    let text;
    if (finished) text = 'You cleared all 10,000 levels. Level 10,000 stays open to replay.';
    else if (result.replay) text = `Replay clear (${Math.round(Rules.REWARD.replayPct * 100)} % coins). Next: level ${state.level}.`;
    else if (Rules.isHardLevel(state.level)) text = `Next: level ${state.level}, a hard level with rival snakes.`;
    else text = `Next: level ${state.level}, eat ${pillsText(Rules.targetForLevel(state.level))}.`;

    setOverlay('reward', {
      kicker: `Level ${cleared} cleared`,
      title: `+${result.reward.coins} coins`,
      text,
      list,
      button: finished ? 'Play again' : 'Next level',
      actions: [HOME_ACTION],
    });

    // build the next biome's ground while the reward is on screen
    state.phaseTimer = setTimeout(() => Render.setBiome(Rules.biomeForLevel(state.level)), 80);
  }

  function handleDeath(cause) {
    if (state.phase !== PHASE.PLAYING) return undefined;

    setPhase(PHASE.DYING);
    state.lives -= 1;
    state.levelDeaths += 1;
    shakeBoard();

    if (state.lives <= 0) {
      // Out of lives: ONLY this level restarts. Bank the best score first, then save the retry
      // state right now (full lives, level-start score) so a reload on this screen can't bring
      // the failed attempt back. Earlier levels, coins, skins and the streak are not touched.
      updateBest();
      state.profile.stats.games += 1;
      saveProgress({ level: state.level, score: levelStartScore(), lives: MAX_LIVES, eaten: 0 });
      persistProfile();
      updateHud(); // shows the score reached and 0 lives behind the overlay
      setPhase(PHASE.OVER);
      setStatus(`Out of lives on level ${state.level}`);
      showOverOverlay();
      return undefined;
    }

    // A life was lost: the level restarts, but the score and progress are kept.
    saveProgress();
    persistProfile();
    updateHud();
    const left = `${state.lives} ${state.lives === 1 ? 'life' : 'lives'} left`;
    const why = cause === 'rival' ? 'Hit a rival snake' : cause === 'self' ? 'Bit your own tail' : 'Hit the wall';
    setStatus(`${why}. ${left}`);
    setOverlay('toast', {
      kicker: why,
      title: left,
      text: `Score ${fmt(state.score)}, target ${state.eatenInLevel}/${state.target} and snake length kept`,
    });

    state.phaseTimer = setTimeout(() => {
      if (state.phase !== PHASE.DYING) return;
      resetLevel(true); // a life lost: same target, same progress
      beginPlay();
    }, DEATH_PAUSE_MS);
    return undefined;
  }

  function shakeBoard() {
    if (reducedMotion) return;
    boardEl.classList.remove('shake');
    void boardEl.offsetWidth;
    boardEl.classList.add('shake');
  }
  boardEl.addEventListener('animationend', () => boardEl.classList.remove('shake'));

  /* ==========================================================================
     Lobby: tabs (Play · Levels · Rewards · Shop), hero, quick stats
     ========================================================================== */

  const TABS = ['play', 'levels', 'rewards', 'shop'];
  const tabButtons = Array.from(document.querySelectorAll('.tabbar .tab'));
  const tabPanels = Array.from(document.querySelectorAll('.tab-panel'));

  const heroLevel = $('heroLevel');
  const heroBiome = $('heroBiome');
  const heroTarget = $('heroTarget');
  const heroHard = $('heroHard');
  const heroNote = $('heroNote');
  const dailyBanner = $('dailyBanner');
  const dailyBannerText = $('dailyBannerText');

  function todayInfo() {
    return Rules.streakInfo(state.profile.streak, Rules.dateKey());
  }

  function highestCleared() {
    return state.profile.stats.highest;
  }

  function setTab(name) {
    const next = TABS.includes(name) ? name : 'play';
    state.tab = next;
    for (const btn of tabButtons) {
      const on = btn.dataset.tab === next;
      btn.setAttribute('aria-selected', String(on));
      btn.tabIndex = on ? 0 : -1;
    }
    for (const panel of tabPanels) panel.hidden = panel.dataset.tab !== next;
    if (next === 'levels') enterLevels();
    refreshLobby();
  }

  for (const btn of tabButtons) btn.addEventListener('click', () => setTab(btn.dataset.tab));

  $('lobby').querySelector('.tabbar').addEventListener('keydown', (event) => {
    const dir = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    event.preventDefault();
    const i = (TABS.indexOf(state.tab) + dir + TABS.length) % TABS.length;
    setTab(TABS[i]);
    tabButtons[i].focus();
  });

  const skinPaint = {}; // canvas id → skin id last drawn there (the previews only repaint when the skin changes)

  function paintSkin(canvasId, skinId) {
    if (skinPaint[canvasId] === skinId) return;
    skinPaint[canvasId] = skinId;
    Render.drawSkinPreview($(canvasId), skinId);
  }

  let starSig = '';

  /** Ten stars = the current set of ten levels: ticks for cleared, a red star for the one you are on. */
  function renderStars() {
    const block = Math.floor((state.level - 1) / 10);
    const highest = highestCleared();
    const sig = `${block}|${highest}|${state.level}`;
    if (sig === starSig) return;
    starSig = sig;
    const row = $('starRow');
    row.textContent = '';
    for (let i = 0; i < 10; i++) {
      const n = block * 10 + i + 1;
      const star = el('span', n <= highest ? 'star done' : n === state.level ? 'star now' : 'star');
      star.innerHTML =
        n <= highest
          ? ICONS.check
          : '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.2l2.7 5.6 6.1.8-4.5 4.2 1.1 6-5.4-3-5.4 3 1.1-6L3.2 9.6l6.1-.8z"/></svg>';
      row.appendChild(star);
    }
    row.setAttribute('aria-label', `Levels ${block * 10 + 1} to ${block * 10 + 10}: you are on level ${state.level}`);
  }

  function renderRewardStrip(level) {
    const replay = level <= state.profile.stats.paid;
    const base = Rules.levelReward(level, { replay });
    const flawless = Rules.levelReward(level, { replay, flawless: true });
    const clear = base.parts.find((p) => p.id === 'clear').coins;
    const bonus = flawless.parts.find((p) => p.id === 'flawless').coins;
    const hard = flawless.parts.find((p) => p.id === 'hard');
    const items = [
      { cls: 'rs-state', html: level <= highestCleared() ? ICONS.check : '', label: level <= highestCleared() ? 'Cleared' : 'Not cleared yet' },
      { cls: '', html: `${ICONS.coin}<b>+${clear}</b>`, label: `Clear: ${clear} coins` },
      { cls: '', html: `${ICONS.coin}<b>+${bonus}</b>`, label: `Flawless bonus: ${bonus} coins` },
      hard
        ? { cls: 'rs-hard', html: `${ICONS.flame}<b>+${hard.coins}</b>`, label: `Hard level bonus: ${hard.coins} coins` }
        : { cls: 'rs-dim', html: `${ICONS.flame}<b>+0</b>`, label: 'Not a hard level' },
      { cls: 'rs-total', html: `${ICONS.coin}<b>${flawless.coins}</b>`, label: `Best case: ${flawless.coins} coins` },
    ];
    const strip = $('rewardStrip');
    const sig = items.map((i) => i.html).join('|');
    if (strip.dataset.sig === sig) return;
    strip.dataset.sig = sig;
    strip.textContent = '';
    for (const it of items) {
      const li = el('li', it.cls);
      li.innerHTML = it.html;
      li.title = it.label;
      li.setAttribute('aria-label', it.label);
      strip.appendChild(li);
    }
  }

  /** Which locked skin is closest to being earned, and how far along you are. */
  function nextSkin() {
    const p = state.profile;
    let best = null;
    for (const skin of Rules.SKINS) {
      if (p.skins.owned.includes(skin.id)) continue;
      const u = skin.unlock;
      let done;
      let need;
      if (u.type === 'level') [done, need] = [highestCleared(), u.level];
      else if (u.type === 'streak') [done, need] = [Math.max(todayInfo().current, p.streak.max), u.days];
      else [done, need] = [p.coins, u.price];
      const ratio = Math.min(1, done / need);
      if (!best || ratio > best.ratio) best = { skin, ratio, done: Math.min(done, need), need };
    }
    return best;
  }

  function updatePanels() {
    const info = Rules.levelInfo(state.level);
    const highest = highestCleared();
    $('panelLevelSub').textContent = `${BIOME_NAMES[info.biome] || 'Jungle'}${info.hard ? ' · Hard' : ''}`;
    setText($('panelLevelTitle'), `Level ${fmt(state.level)}`);
    $('panelLevelFill').style.width = `${highest > 0 ? Math.max(3, (highest / MAX_LEVEL) * 100) : 0}%`;
    setText($('panelLevelText'), `${fmt(highest)} / ${fmt(MAX_LEVEL)} cleared`);

    const next = nextSkin();
    if (next) {
      paintSkin('panelNextCv', next.skin.id);
      $('panelNextSub').textContent = 'Next skin';
      setText($('panelNextTitle'), next.skin.name);
      $('panelNextFill').style.width = `${Math.max(3, next.ratio * 100)}%`;
      setText($('panelNextText'), `${next.skin.how} · ${fmt(next.done)} / ${fmt(next.need)}`);
    } else {
      paintSkin('panelNextCv', state.profile.skins.selected);
      $('panelNextSub').textContent = 'Collection';
      setText($('panelNextTitle'), 'All skins unlocked');
      $('panelNextFill').style.width = '100%';
      setText($('panelNextText'), `${Rules.SKINS.length} / ${Rules.SKINS.length}`);
    }

    const skin = Rules.skinById(state.profile.skins.selected) || Rules.SKINS[0];
    paintSkin('tileSkinCv', skin.id);
    paintSkin('featureCv', skin.id);
    setText($('tileSkinLabel'), skin.name);
    const streak = todayInfo().current;
    setText($('tileStreakLabel'), streak > 0 ? `${streak} day${streak === 1 ? '' : 's'}` : 'Streak');
    setText($('streakChipLabel'), streak);
  }

  function updateHero() {
    const info = Rules.levelInfo(state.level);
    const frontier = Rules.unlockedLevel(state.profile);
    setText(heroLevel, fmt(state.level));
    setText($('playLevel'), fmt(state.level));
    heroBiome.textContent = BIOME_NAMES[info.biome] || 'Jungle';
    heroTarget.textContent = pillsText(info.target);
    heroHard.hidden = !info.hard;
    heroHard.textContent = `Hard · ${info.rivals} rivals`;
    $('featureCard').dataset.biome = info.biome;
    $('heroPillFill').style.width = `${Math.min(100, (state.eatenInLevel / info.target) * 100)}%`;
    setText($('heroPillText'), `${state.eatenInLevel} / ${info.target}`);
    renderStars();
    renderRewardStrip(state.level);

    let note = '';
    if (highestCleared() >= MAX_LEVEL) note = 'You have cleared all 10,000 levels. Replay any of them from the Levels tab.';
    else if (state.level < frontier) note = `Replaying a cleared level pays ${Math.round(Rules.REWARD.replayPct * 100)} % coins. Your newest level is ${fmt(frontier)}.`;
    else if (state.eatenInLevel > 0 || state.lives < MAX_LIVES) note = `Continues with ${state.eatenInLevel} of ${state.target} pills and ${state.lives} ${state.lives === 1 ? 'life' : 'lives'}.`;
    heroNote.textContent = note;
    heroNote.hidden = !note;
  }

  /** Keeps every lobby widget in step with the profile (cheap bits always; heavy tabs only while shown). */
  function refreshLobby() {
    const info = todayInfo();
    const claimable = Boolean(state.user) && info.claimable;
    rewardDot.hidden = !claimable;
    setText(coinLabel, fmt(state.profile.coins));
    setText($('shopCoins'), fmt(state.profile.coins));

    dailyBanner.hidden = !claimable;
    if (claimable) dailyBannerText.textContent = `Day ${info.nextDay}: +${info.reward}`;

    updateAccountUI();
    updateHero();
    updatePanels();

    if (lobbyEl.hidden) return;
    if (state.tab === 'levels') {
      updateLevelsSummary();
      renderLevels(true);
      updateLevelSheet();
    } else if (state.tab === 'rewards') {
      renderStreak();
      renderRewardStats();
    } else if (state.tab === 'shop') {
      renderSkins();
    }
    if (accountDialog.open) fillProfile(false);
  }

  $('playBtn').addEventListener('click', () => openGame());
  dailyBanner.addEventListener('click', () => setTab('rewards'));
  $('coinsBtn').addEventListener('click', () => setTab('shop'));
  for (const [id, tab] of [['panelLevels', 'levels'], ['tileLevels', 'levels'], ['panelNext', 'shop'], ['tileSkin', 'shop'], ['streakChip', 'rewards'], ['tileStreak', 'rewards']]) {
    $(id).addEventListener('click', () => setTab(tab));
  }

  /* ==========================================================================
     Levels tab: 1 … 10,000, drawn on demand (only the rows on screen exist)
     ========================================================================== */

  // sizes are in rem so the grid scales with the screen (including 4K)
  const LEVEL_CELL_REM = 3.6;
  const LEVEL_GAP_REM = 0.5;
  const LEVEL_MIN_REM = 3.9;

  const levelsScroll = $('levelsScroll');
  const levelsSpacer = $('levelsSpacer');
  const levelsGrid = $('levelsGrid');
  const gotoInput = $('gotoInput');
  const lsPlay = $('lsPlay');

  const lv = { cols: 5, rows: 0, selected: 0, first: -1, last: -1, raf: 0, cellH: 58, gap: 8, rowH: 66 };

  function layoutLevels() {
    const w = levelsSpacer.clientWidth || levelsScroll.clientWidth;
    if (!w) return false;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    lv.cellH = Math.round(LEVEL_CELL_REM * rem);
    lv.gap = Math.round(LEVEL_GAP_REM * rem);
    lv.rowH = lv.cellH + lv.gap;
    const minW = LEVEL_MIN_REM * rem;
    const cols = Math.max(3, Math.min(10, Math.floor((w + lv.gap) / (minW + lv.gap))));
    lv.cols = cols;
    lv.rows = Math.ceil(MAX_LEVEL / cols);
    levelsGrid.style.setProperty('--cols', String(cols));
    levelsGrid.style.setProperty('--cell-h', `${lv.cellH}px`);
    levelsGrid.style.setProperty('--lvl-gap', `${lv.gap}px`);
    levelsSpacer.style.height = `${lv.rows * lv.rowH - lv.gap}px`;
    lv.first = -1;
    lv.last = -1;
    return true;
  }

  function levelCell(n, highest, frontier) {
    const locked = n > frontier;
    const cleared = n <= highest;
    const hard = Rules.isHardLevel(n);
    const btn = el('button', 'lvl');
    btn.type = 'button';
    btn.dataset.level = String(n);
    if (cleared) btn.classList.add('cleared');
    else if (locked) btn.classList.add('locked');
    else btn.classList.add('next');
    if (hard) btn.classList.add('hard');
    if (n === state.level && !locked) btn.classList.add('current');
    if (n === lv.selected) btn.classList.add('sel');

    btn.appendChild(el('span', 'lvl-n', fmt(n)));
    const mark = el('span', 'lvl-mark');
    if (locked) mark.innerHTML = ICONS.lock;
    else if (cleared) mark.innerHTML = ICONS.check;
    else if (hard) mark.innerHTML = ICONS.flame;
    else mark.textContent = 'NEW';
    btn.appendChild(mark);

    const status = locked ? 'locked' : cleared ? 'cleared' : 'next level';
    btn.setAttribute('aria-label', `Level ${n}${hard ? ', hard' : ''}, ${status}`);
    return btn;
  }

  function renderLevels(force) {
    if (!lv.rows || !levelsScroll.clientHeight) return;
    const top = levelsScroll.scrollTop;
    const view = levelsScroll.clientHeight;
    const firstRow = Math.max(0, Math.floor(top / lv.rowH) - 2);
    const lastRow = Math.min(lv.rows - 1, Math.ceil((top + view) / lv.rowH) + 2);
    if (!force && firstRow === lv.first && lastRow === lv.last) return;
    lv.first = firstRow;
    lv.last = lastRow;

    const highest = highestCleared();
    const frontier = Rules.unlockedLevel(state.profile);
    const from = firstRow * lv.cols + 1;
    const to = Math.min(MAX_LEVEL, (lastRow + 1) * lv.cols);
    const frag = document.createDocumentFragment();
    for (let n = from; n <= to; n++) frag.appendChild(levelCell(n, highest, frontier));
    levelsGrid.textContent = '';
    levelsGrid.appendChild(frag);
    levelsGrid.style.transform = `translateY(${firstRow * lv.rowH}px)`;
  }

  function scrollToLevel(n) {
    if (!lv.rows) return;
    const row = Math.floor((Rules.toLevel(n) - 1) / lv.cols);
    const y = row * lv.rowH - (levelsScroll.clientHeight - lv.cellH) / 2;
    levelsScroll.scrollTop = Math.max(0, y);
    renderLevels();
  }

  function updateLevelsSummary() {
    $('levelsSummary').textContent = `Cleared ${fmt(highestCleared())} of ${fmt(MAX_LEVEL)}`;
  }

  function updateLevelSheet() {
    const n = lv.selected || Math.min(state.level, Rules.unlockedLevel(state.profile));
    const info = Rules.levelInfo(n);
    const frontier = Rules.unlockedLevel(state.profile);
    const locked = n > frontier;
    const cleared = n <= highestCleared();

    $('lsTitle').textContent = `Level ${fmt(n)}`;
    const parts = [BIOME_NAMES[info.biome] || 'Jungle', pillsText(info.target)];
    if (info.hard) parts.push(`Hard · ${info.rivals} rivals`);
    if (locked) parts.push(`Locked: clear level ${fmt(frontier)} first`);
    else if (cleared) parts.push(`Replay +${Rules.levelReward(n, { replay: true }).coins} coins`);
    else parts.push(`Reward +${info.coins} coins`);
    $('lsMeta').textContent = parts.join(' · ');

    lsPlay.disabled = locked;
    lsPlay.textContent = cleared ? 'Replay' : 'Play';
    $('levelSheet').dataset.state = locked ? 'locked' : cleared ? 'cleared' : 'next';
  }

  function selectInGrid(n) {
    lv.selected = Rules.toLevel(n);
    renderLevels(true);
    updateLevelSheet();
  }

  function goToLevel(n) {
    const level = Rules.toLevel(n);
    lv.selected = level;
    layoutLevels();
    scrollToLevel(level);
    renderLevels(true);
    updateLevelSheet();
    return level;
  }

  function enterLevels() {
    if (!lv.selected) lv.selected = Math.min(state.level, Rules.unlockedLevel(state.profile));
    layoutLevels();
    updateLevelsSummary();
    scrollToLevel(lv.selected);
    renderLevels(true);
    updateLevelSheet();
  }

  levelsScroll.addEventListener(
    'scroll',
    () => {
      if (lv.raf) return;
      lv.raf = requestAnimationFrame(() => {
        lv.raf = 0;
        renderLevels();
      });
    },
    { passive: true }
  );

  levelsGrid.addEventListener('click', (event) => {
    const cell = event.target.closest('.lvl');
    if (cell) selectInGrid(Number(cell.dataset.level));
  });

  $('gotoForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const raw = gotoInput.value.trim();
    if (!/^\d{1,6}$/.test(raw)) {
      gotoInput.focus();
      return;
    }
    gotoInput.value = String(goToLevel(Number(raw)));
  });

  $('gotoCurrent').addEventListener('click', () => {
    gotoInput.value = '';
    goToLevel(Rules.unlockedLevel(state.profile));
  });

  lsPlay.addEventListener('click', () => {
    if (!lsPlay.disabled) openGame(lv.selected);
  });

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      if (lobbyEl.hidden || state.tab !== 'levels') return;
      layoutLevels();
      renderLevels(true);
    }).observe(levelsScroll);
  }

  /* ==========================================================================
     Rewards tab: daily streak, level rewards, progress
     ========================================================================== */

  const streakTiles = $('streakTiles');
  const streakCount = $('streakCount');
  const streakNote = $('streakNote');
  const claimBtn = $('claimBtn');
  let claimFlash = null; // { text, until } shown under the streak for a few seconds after claiming

  function formatWait(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m ${total % 60}s`;
  }

  function renderStreak() {
    const info = todayInfo();
    streakTiles.textContent = '';
    for (let d = 1; d <= 7; d++) {
      const li = el('li', 'day');
      const done = d <= info.done;
      const isNext = info.claimable && d === info.nextDay;
      if (done) li.classList.add('done');
      if (isNext) li.classList.add('today');
      li.appendChild(el('span', 'day-n', `Day ${d}`));
      const val = el('span', 'day-v');
      if (done) val.innerHTML = ICONS.check;
      else if (d === 7) val.innerHTML = ICONS.gift;
      else val.innerHTML = ICONS.coin;
      li.appendChild(val);
      li.appendChild(el('span', 'day-c', `+${Rules.DAILY_REWARDS[d - 1]}`));
      streakTiles.appendChild(li);
    }

    streakCount.innerHTML = ICONS.flame;
    streakCount.appendChild(
      el('span', '', info.current > 0 ? `${info.current}-day streak` : info.broken ? 'Streak lapsed' : 'No streak yet')
    );

    if (info.claimable) {
      claimBtn.disabled = false;
      claimBtn.textContent = `Claim +${info.reward} coins`;
      streakNote.textContent = info.broken
        ? 'Your streak lapsed. Claim today to start a new one.'
        : info.nextDay === 7
          ? `Day 7 pays ${info.reward} coins and unlocks the Royal Python skin.`
          : 'Come back every day to keep it going.';
    } else {
      claimBtn.disabled = true;
      claimBtn.textContent = 'Claimed today';
      streakNote.textContent = `Next reward in ${formatWait(Rules.msUntilTomorrow())}.`;
    }
    if (!state.user) {
      claimBtn.disabled = true;
      streakNote.textContent = 'Sign in or choose Guest to start collecting rewards.';
    }
    if (claimFlash && Date.now() < claimFlash.until) streakNote.textContent = claimFlash.text;
  }

  function renderRewardStats() {
    const st = state.profile.stats;
    setText($('rsHighest'), fmt(st.highest));
    setText($('rsCleared'), fmt(st.cleared));
    setText($('rsFlawless'), fmt(st.flawless));
    setText($('rsPills'), fmt(st.pills));
    setText($('rsBest'), fmt(state.best));
    setText($('rsEarned'), fmt(state.profile.earned));
  }

  function claimDaily() {
    if (!state.user) return;
    const res = Rules.claimDaily(state.profile, Rules.dateKey());
    if (!res.ok) return;
    state.profile = res.profile;
    persistProfile();
    const names = res.unlocked.map((id) => (Rules.skinById(id) || {}).name).filter(Boolean);
    const text = names.length
      ? `Day ${res.day} reward: +${res.reward} coins. Unlocked ${names.join(', ')}.`
      : `Day ${res.day} reward: +${res.reward} coins.`;
    claimFlash = { text, until: Date.now() + 6000 };
    setStatus(text);
    updateHud();
    refreshLobby();
    const day = streakTiles.querySelector(`.day:nth-child(${res.day})`);
    if (day && !reducedMotion) day.classList.add('burst');
  }

  claimBtn.addEventListener('click', claimDaily);

  /* ==========================================================================
     Shop tab: snake skins
     ========================================================================== */

  const skinGrid = $('skinGrid');
  const shopMsg = $('shopMsg');
  let shopMsgTimer = null;

  function shopFlash(text) {
    shopMsg.textContent = text;
    shopMsg.hidden = !text;
    clearTimeout(shopMsgTimer);
    if (text) shopMsgTimer = setTimeout(() => (shopMsg.hidden = true), 3500);
  }

  function skinStatus(skin) {
    const p = state.profile;
    const owned = p.skins.owned.includes(skin.id);
    if (owned) return { owned: true, selected: p.skins.selected === skin.id, label: p.skins.selected === skin.id ? 'Equipped' : 'Equip' };
    if (skin.unlock.type === 'coins') return { owned: false, buy: true, label: `Buy ${skin.unlock.price}`, affordable: p.coins >= skin.unlock.price };
    return { owned: false, label: skin.how };
  }

  function renderSkins() {
    skinGrid.textContent = '';
    for (const skin of Rules.SKINS) {
      const st = skinStatus(skin);
      const card = el('button', 'skin');
      card.type = 'button';
      card.dataset.skin = skin.id;
      if (st.selected) card.classList.add('selected');
      if (!st.owned) card.classList.add('locked');
      card.setAttribute('aria-label', `${skin.name}. ${st.owned ? (st.selected ? 'Equipped' : 'Owned, tap to equip') : st.buy ? `${st.label} coins` : `Locked: ${skin.how}`}`);

      const cv = document.createElement('canvas');
      cv.width = 320;
      cv.height = 128;
      cv.className = 'skin-cv';
      card.appendChild(cv);
      card.appendChild(el('span', 'skin-name', skin.name));
      const tag = el('span', 'skin-tag');
      if (st.owned) tag.textContent = st.label;
      else if (st.buy) {
        tag.innerHTML = ICONS.coin;
        tag.appendChild(el('span', '', st.label));
        if (!st.affordable) card.classList.add('poor');
      } else {
        tag.innerHTML = ICONS.lock;
        tag.appendChild(el('span', '', st.label));
      }
      card.appendChild(tag);
      skinGrid.appendChild(card);
      Render.drawSkinPreview(cv, skin.id);
    }
  }

  skinGrid.addEventListener('click', (event) => {
    const card = event.target.closest('.skin');
    if (!card) return;
    const skin = Rules.skinById(card.dataset.skin);
    if (!skin) return;
    const owned = state.profile.skins.owned.includes(skin.id);
    let res;
    if (owned) res = Rules.selectSkin(state.profile, skin.id);
    else if (skin.unlock.type === 'coins') res = Rules.buySkin(state.profile, skin.id);
    else {
      shopFlash(`${skin.name} is locked: ${skin.how}.`);
      return;
    }
    if (!res.ok) {
      shopFlash(res.reason === 'poor' ? `Not enough coins for ${skin.name}.` : `${skin.name} is still locked.`);
      return;
    }
    state.profile = res.profile;
    persistProfile();
    shopFlash(owned ? `${skin.name} equipped.` : `${skin.name} bought and equipped.`);
    updateHud();
    refreshLobby();
    markDirty();
  });

  /* ==========================================================================
     Profile + settings dialogs (lobby only)
     ========================================================================== */

  const resetBtn = $('resetProgressBtn');
  const qualitySelect = $('qualitySelect');
  let resetArmed = false;
  let resetTimer = null;

  function disarmReset() {
    resetArmed = false;
    clearTimeout(resetTimer);
    resetBtn.classList.remove('is-armed');
    resetBtn.textContent = 'Start over from level 1';
  }

  function fillProfile(mountGoogle) {
    const user = state.user || Auth.guestUser();
    fillAvatar($('accountBigAvatar'), user);
    $('accountName').textContent = user.name;
    $('accountMeta').textContent =
      user.provider === 'google'
        ? user.email || 'Signed in with Google'
        : user.provider === 'email'
          ? `${user.email} · account stored on this device`
          : 'Guest · progress is saved on this device only';
    const isGuest = user.provider === 'guest';
    $('accountUpgrade').hidden = !isGuest;
    $('signOutBtn').textContent = isGuest ? 'Switch account' : 'Sign out';
    setText($('psLevel'), fmt(state.level));
    setText($('psBest'), fmt(state.best));
    setText($('psStreak'), todayInfo().current);
    if (isGuest && mountGoogle) setupGoogleButton($('accountGoogle'), $('accountGoogleNote'));
  }

  function openAccount() {
    if (gateOpen() || state.screen !== 'lobby') return;
    fillProfile(true);
    openDialog(accountDialog);
  }

  function closeAccount() {
    closeDialog(accountDialog);
  }

  function openSettings() {
    if (gateOpen() || state.screen !== 'lobby') return;
    qualitySelect.value = quality.pref;
    $('qualityNow').textContent = `Now: ${Render.getQuality()}`;
    renderHowTo($('settingsHowTo'));
    disarmReset();
    openDialog(settingsDialog);
  }

  function closeSettings() {
    disarmReset();
    closeDialog(settingsDialog);
  }

  profileBtn.addEventListener('click', openAccount);
  $('settingsBtn').addEventListener('click', openSettings);
  $('closeAccountBtn').addEventListener('click', closeAccount);
  $('closeSettingsBtn').addEventListener('click', closeSettings);
  accountDialog.addEventListener('close', releaseFocus);
  settingsDialog.addEventListener('close', () => {
    disarmReset();
    releaseFocus();
  });
  for (const dlg of [accountDialog, settingsDialog]) {
    dlg.addEventListener('click', (event) => {
      if (event.target === dlg) closeDialog(dlg);
    });
  }

  $('signOutBtn').addEventListener('click', signOut);
  $('upgradeEmailBtn').addEventListener('click', () => {
    closeAccount();
    showGate({ upgrade: true, mode: 'create' });
  });

  resetBtn.addEventListener('click', () => {
    if (!resetArmed) {
      resetArmed = true;
      resetBtn.classList.add('is-armed');
      resetBtn.textContent = 'Tap again to start over';
      resetTimer = setTimeout(disarmReset, 4000);
      return;
    }
    closeSettings();
    startNewGame();
    lv.selected = 0;
    setTab('play');
    setStatus('Progress reset to level 1');
  });

  qualitySelect.addEventListener('change', () => setQualityPref(qualitySelect.value));

  /* Full screen (phones, tablets, laptops). Where the browser has no Fullscreen API (iPhone Safari),
     the button explains the "Add to Home Screen" route, which opens the game full screen. */
  const fullscreenBtn = $('fullscreenBtn');
  const fsRoot = document.documentElement;
  const fsSupported = Boolean(fsRoot.requestFullscreen || fsRoot.webkitRequestFullscreen);

  function updateFullscreenBtn() {
    const on = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    fullscreenBtn.textContent = on ? 'Exit full screen' : fsSupported ? 'Full screen' : 'Full screen: Add to Home Screen';
  }

  fullscreenBtn.addEventListener('click', () => {
    if (!fsSupported) {
      fullscreenBtn.textContent = 'Use your browser menu → Add to Home Screen';
      return;
    }
    const on = document.fullscreenElement || document.webkitFullscreenElement;
    const req = on ? (document.exitFullscreen || document.webkitExitFullscreen) : (fsRoot.requestFullscreen || fsRoot.webkitRequestFullscreen);
    try {
      const r = req.call(on ? document : fsRoot);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch (e) {
      /* denied: nothing to do */
    }
  });
  document.addEventListener('fullscreenchange', updateFullscreenBtn);
  document.addEventListener('webkitfullscreenchange', updateFullscreenBtn);
  updateFullscreenBtn();

  /* ==========================================================================
     Graphics quality: pick a tier, watch the frame rate, step down if needed
     ========================================================================== */

  const quality = {
    pref: 'auto',
    autoStart: 'high',
    ceiling: 0, // lowest index we may climb back to (0 = high)
    samples: 0,
    sum: 0,
    goodWindows: 0,
    lastChange: 0,
    fps: 60,
  };

  function guessTier() {
    const mem = navigator.deviceMemory || 8;
    const cores = navigator.hardwareConcurrency || 8;
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    if (mem <= 2) return 'low';
    if (mem <= 4 || cores <= 4 || coarse) return 'medium';
    return 'high';
  }

  function initQuality() {
    const stored = Store.readQuality();
    const cfg = ['auto', 'high', 'medium', 'low'].includes(CFG.quality) ? CFG.quality : 'auto';
    quality.pref = stored || cfg;
    quality.autoStart = guessTier();
    const tierName = quality.pref === 'auto' ? quality.autoStart : quality.pref;
    quality.ceiling = Render.TIER_ORDER.indexOf(tierName);
    Render.init(canvas, tierName);
    document.documentElement.dataset.quality = Render.getQuality();
  }

  function applyTier(name) {
    if (!Render.setQuality(name)) return;
    document.documentElement.dataset.quality = Render.getQuality(); // CSS drops blur effects on weaker tiers
    Render.rebuild(boardEl.clientWidth); // no-op until the board is visible; it is rebuilt when the game opens
    markDirty();
    updateDebug();
  }

  function setQualityPref(pref) {
    quality.pref = pref;
    Store.saveQuality(pref);
    quality.samples = 0;
    quality.sum = 0;
    quality.goodWindows = 0;
    if (pref === 'auto') {
      quality.ceiling = Render.TIER_ORDER.indexOf(quality.autoStart);
      applyTier(quality.autoStart);
    } else {
      applyTier(pref);
    }
    $('qualityNow').textContent = `Now: ${Render.getQuality()}`;
  }

  /** Called once per frame while playing. 90-frame windows: >24 ms average → step down; steady 60 fps → step up. */
  function monitorFrame(dt, now) {
    quality.sum += dt;
    quality.samples += 1;
    if (quality.samples < 90) return;
    const avg = quality.sum / quality.samples;
    quality.fps = 1000 / avg;
    quality.sum = 0;
    quality.samples = 0;
    updateDebug();
    if (quality.pref !== 'auto' || now - quality.lastChange < 4000) return;

    const idx = Render.TIER_ORDER.indexOf(Render.getQuality());
    if (avg > 24 && idx < Render.TIER_ORDER.length - 1) {
      quality.ceiling = Math.max(quality.ceiling, idx + 1); // don't come back up into a tier that struggled
      quality.goodWindows = 0;
      quality.lastChange = now;
      applyTier(Render.TIER_ORDER[idx + 1]);
    } else if (avg < 19 && idx > quality.ceiling) {
      quality.goodWindows += 1;
      if (quality.goodWindows >= 3) {
        quality.goodWindows = 0;
        quality.lastChange = now;
        applyTier(Render.TIER_ORDER[idx - 1]);
      }
    } else {
      quality.goodWindows = 0;
    }
  }

  let debugEl = null;
  function updateDebug() {
    if (!debugEl) return;
    debugEl.textContent = `${Math.round(quality.fps)} fps · ${Render.getQuality()} · ${canvas.width}px · bg ${Math.round(Render.stats.bgMs)}ms`;
  }

  /* ==========================================================================
     Rendering + main loop (runs only while the game screen is showing)
     ========================================================================== */

  /** Cell-centre points (grid units) for a snake, blended between two ticks. */
  function blendBody(cur, prev, t) {
    const out = new Array(cur.length);
    const last = prev.length - 1;
    for (let i = 0; i < cur.length; i++) {
      const c = cur[i];
      const p = prev[i] || prev[last] || c; // a freshly grown tail unrolls from the old tail
      out[i] = { x: p.x + (c.x - p.x) * t + 0.5, y: p.y + (c.y - p.y) * t + 0.5 };
    }
    return out;
  }

  function motionT() {
    if (state.phase !== PHASE.PLAYING || reducedMotion) return 1;
    return Math.min(1, Math.max(0, state.acc / state.tickMs));
  }

  function render(now) {
    const t = motionT();
    if (state.fx.length) state.fx = state.fx.filter((f) => now - f.t0 < FX_MS);
    const dead = state.phase === PHASE.DYING || state.phase === PHASE.OVER;
    Render.draw({
      now,
      dead,
      skin: state.profile.skins.selected,
      slither: state.slither,
      food: state.food,
      trail: state.trail,
      fx: state.fx,
      player: blendBody(state.snake, state.prevSnake, t),
      rivals: state.isHard ? state.enemies.map((e) => blendBody(e.body, e.prev || e.body, t)) : [],
    });
  }

  let lastFrame = 0;
  let lastDraw = 0;

  function frame(now) {
    requestAnimationFrame(frame);
    const dt = lastFrame ? Math.min(100, now - lastFrame) : 16.7;
    lastFrame = now;

    if (state.screen !== 'game') return; // the lobby is plain HTML: no canvas work at all

    if (state.phase === PHASE.PLAYING) {
      // fixed-timestep logic: ticks happen exactly every tickMs of play time, whatever the frame rate
      state.acc += dt;
      state.slither += dt / 1000;
      let steps = 0;
      while (state.acc >= state.tickMs && steps < MAX_STEPS_PER_FRAME && state.phase === PHASE.PLAYING) {
        state.acc -= state.tickMs;
        gameTick();
        steps += 1;
      }
      if (state.phase === PHASE.PLAYING && state.acc >= state.tickMs) state.acc %= state.tickMs; // drop a backlog after a long stall
      monitorFrame(dt, now);
    }

    // Idle screens (countdown / paused / results) only need a gentle refresh
    const idle = state.phase !== PHASE.PLAYING;
    if (idle && !dirty && now - lastDraw < 33) return;
    dirty = false;
    lastDraw = now;
    render(now);
  }

  function resizeCanvas() {
    if (state.screen !== 'game') return;
    if (Render.resize(boardEl.clientWidth)) markDirty();
  }

  if (typeof ResizeObserver === 'function') new ResizeObserver(resizeCanvas).observe(boardEl);
  window.addEventListener('resize', resizeCanvas);

  /* ==========================================================================
     Input: keyboard + swipe (no on-screen controls)
     ========================================================================== */

  const KEY_DIRS = {
    arrowup: { x: 0, y: -1 }, w: { x: 0, y: -1 },
    arrowdown: { x: 0, y: 1 }, s: { x: 0, y: 1 },
    arrowleft: { x: -1, y: 0 }, a: { x: -1, y: 0 },
    arrowright: { x: 1, y: 0 }, d: { x: 1, y: 0 },
  };
  // physical keys, so WASD also works on non-Latin keyboard layouts
  const CODE_DIRS = {
    ArrowUp: KEY_DIRS.arrowup, KeyW: KEY_DIRS.w,
    ArrowDown: KEY_DIRS.arrowdown, KeyS: KEY_DIRS.s,
    ArrowLeft: KEY_DIRS.arrowleft, KeyA: KEY_DIRS.a,
    ArrowRight: KEY_DIRS.arrowright, KeyD: KEY_DIRS.d,
  };

  function handleKey(event) {
    if (document.body.classList.contains('intro-active') || gateOpen()) return; // intro / login screen
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (anyDialogOpen()) return;

    const tag = event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target.isContentEditable) return;

    if (event.key === 'F3') {
      event.preventDefault();
      toggleDebug();
      return;
    }
    if (state.screen !== 'game') return; // the lobby is for tapping, not steering

    const key = String(event.key).toLowerCase();
    const dir = KEY_DIRS[key] || CODE_DIRS[event.code];
    if (dir) {
      event.preventDefault();
      setDirection(dir);
      return;
    }

    // Holding Space / P / Enter must not flip pause on and off
    if (event.repeat) {
      if (key === ' ' || key === 'spacebar') event.preventDefault();
      return;
    }

    // Let a focused button handle its own Space / Enter
    if (tag === 'BUTTON' && (key === ' ' || key === 'enter') && event.target.offsetParent !== null) return;

    if (key === ' ' || key === 'spacebar') {
      event.preventDefault();
      togglePause();
    } else if (key === 'p' || key === 'escape') {
      // pause while running, resume from the pause screen; never "continue" past a result screen
      if (state.phase === PHASE.PLAYING || state.phase === PHASE.COUNTDOWN) pause();
      else if (state.phase === PHASE.PAUSED) primaryAction();
    } else if (key === 'enter') {
      event.preventDefault();
      primaryAction();
    }
  }

  document.addEventListener('keydown', handleKey);

  function toggleDebug() {
    if (!debugEl) {
      debugEl = el('div', 'debug-hud');
      document.body.appendChild(debugEl);
      updateDebug();
    } else {
      debugEl.remove();
      debugEl = null;
    }
  }

  /* Swipe: drag anywhere to steer. Turns register as soon as the finger has travelled
     far enough, so you can chain turns without lifting. */

  const swipe = { id: null, x: 0, y: 0 };

  function swipeThreshold() {
    return Math.min(36, Math.max(16, boardEl.clientWidth * 0.05));
  }

  document.addEventListener('pointerdown', (event) => {
    if (state.screen !== 'game') return;
    if (event.pointerType === 'mouse' || !event.isPrimary) return;
    if (event.target.closest('button, input, select, a, label, dialog, .gate')) return;
    swipe.id = event.pointerId;
    swipe.x = event.clientX;
    swipe.y = event.clientY;
  });

  document.addEventListener('pointermove', (event) => {
    if (event.pointerId !== swipe.id) return;
    const dx = event.clientX - swipe.x;
    const dy = event.clientY - swipe.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < swipeThreshold()) return;
    setDirectionFromVector(dx, dy);
    swipe.x = event.clientX;
    swipe.y = event.clientY;
  });

  function endSwipe(event) {
    if (event.pointerId === swipe.id) swipe.id = null;
  }
  document.addEventListener('pointerup', endSwipe);
  document.addEventListener('pointercancel', endSwipe);

  // Never let the game keep running while the page is hidden
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      pause();
      persistAll();
    } else {
      lastFrame = 0;
      refreshLobby(); // a new day may have started
      markDirty();
    }
  });
  window.addEventListener('pagehide', persistAll);

  overlayBtn.addEventListener('click', () => {
    overlayBtn.blur();
    primaryAction();
  });

  pauseBtn.addEventListener('click', () => {
    pauseBtn.blur();
    togglePause();
  });

  /* ==========================================================================
     Boot
     ========================================================================== */

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || !/^https?:$/.test(window.location.protocol)) return;
    if (TEST || PARAMS.has('nosw')) return;
    navigator.serviceWorker.register('sw.js').catch(() => {
      /* offline caching is a bonus, never a requirement */
    });
  }

  function boot() {
    buildHearts();
    renderHowTo($('gateHowTo'));
    initQuality();

    state.best = 0;
    resetLevel(false);
    enterReady();

    // An e-mail session whose account was removed meanwhile (another tab) is not a session any more.
    let session = Store.readSession();
    if (session && session.provider === 'email' && !Store.readUsers()[session.id]) {
      Store.clearSession();
      session = null;
    }

    if (session) {
      applyAccount(session);
    } else {
      showScreen('lobby');
      setTab('play');
      showGate();
    }
    updateAccountUI();
    refreshLobby();

    setInterval(refreshLobby, 60000);
    setInterval(() => {
      // the "next reward in …" countdown
      if (state.screen === 'lobby' && state.tab === 'rewards' && !document.hidden) renderStreak();
    }, 1000);

    if (CFG.debug) toggleDebug();
    requestAnimationFrame(frame);
    registerServiceWorker();
  }

  boot();

  if (TEST) {
    window.__snake = {
      state, PHASE, Rules, Store, Auth, Render, quality, lv,
      gameTick, resetLevel, setPhase, enterReady, startCountdown, beginPlay, pause, primaryAction, togglePause,
      moveToNextLevel, handleDeath, findFood, claimDaily, openAccount, openSettings, applyAccount, signOut,
      setDirection, startNewGame, restartLevel, selectLevel, openGame, goHome, showScreen, setTab, goToLevel,
      fillOcc, occ, createEnemy, advanceEnemy, render, setQualityPref, monitorFrame,
      refreshLobby, updateRewardsUI: refreshLobby, updateHud, saveProgress, persistProfile,
    };
  }
})();
