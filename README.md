# ¹²ßñàké

A realistic snake game: a scaled blue-striped coral snake crawling over live-rendered ground (jungle, desert, ice, lava), five lives, levels that each ask for **1 to 10 pills** (assigned at random, fixed per level), rival snakes on hard levels, **coins for every level you clear**, a **7-day daily streak**, collectable **snake skins**, **10,000 levels**, a lobby with Play / Levels / Rewards / Shop tabs, and sign-in with **Google**, **e-mail + password** or as a **guest**. A chunky blue cartoon UI that fills the whole screen on phones, tablets, laptops and 4K screens (Settings → *Full screen*; on iPhone use Share → Add to Home Screen), and offline once it has been opened.

## Quick start

Google sign-in and the offline mode need the game to be served over `http(s)`, so don't double-click `index.html`; serve the folder:

```bash
python3 -m http.server 8000      # or: npm start
```

Open `http://localhost:8000`. Without any setup you can already **play as a guest** or **create an e-mail account**.

## Sign in with Google (5 minutes)

The game cannot create a Google Client ID for you, so there is one thing to paste in:

1. Go to <https://console.cloud.google.com/> → create (or pick) a project.
2. **APIs & Services → OAuth consent screen**: choose *External*, give the app a name, save. (While the app is in *Testing*, add your Google account under *Test users*.)
3. **APIs & Services → Credentials → Create credentials → OAuth client ID → Web application**.
4. Under **Authorised JavaScript origins** add every address the game is served from, for example
   `http://localhost:8000` and `https://your-username.github.io` (origin only, no path, no trailing slash).
5. Copy the Client ID (`1234567890-abc….apps.googleusercontent.com`) into `config.js`:
   ```js
   googleClientId: '1234567890-abc….apps.googleusercontent.com',
   ```
6. Reload. The login screen now shows Google's official **Continue with Google** button.

Notes
* The Google script is only requested when a Client ID is set, and never from `file://`.
* The returned ID token is decoded in the browser and checked for issuer, audience (your Client ID), subject and expiry. That is enough for a game that keeps progress on the player's own device. **If you ever add a server or a shared leaderboard, verify the token on the server too.**
* Progress is stored per account in the browser's `localStorage` (`snake_game_progress:<id>`, `snake_profile:<id>`). Signing out keeps it, so signing back in brings everything back. A guest who signs in with Google for the first time carries their run and coins over to the Google account (copied, not moved).
* Saves live on the device. There is no cloud sync, so the same Google account on a second device starts fresh.
* The sign-in code was tested against a mock of Google's script (valid token, wrong audience, expired, malformed, wrong issuer, Google unreachable). It has not been run against a live Client ID, so do one real sign-in after pasting yours.

## E-mail + password accounts

The login screen has **Sign in / Create account** with e-mail and password (8–128 characters, show/hide button), next to Google and Guest.

**Read this before you rely on it.** There is no server, so these accounts live **on the player's own device**:

* The password is never stored. Only a salted PBKDF2-SHA256 hash (150,000 rounds, Web Crypto) is kept in `localStorage` (`snake_users`).
* The e-mail address is **not verified** (nobody is sent a mail), and **"forgot password" cannot e-mail a reset link**. The *Forgot password?* box offers *Remove this account*, which deletes the account **and its saved progress** from this device so it can be created again.
* An account does not follow the player to another device or browser. Google sign-in has the same limit; real cross-device accounts need a backend (for example Firebase Auth).
* Five wrong passwords lock that address for 30 seconds (until the time passes or the page is reloaded). This slows guessing in the page, but anyone with access to the browser's storage can still try offline.
* E-mail sign-in needs a secure page (`https://` or `localhost`) because it uses Web Crypto. On plain `http://` it says so and you can use guest.
* A guest who creates an account (Profile → *Use email and password*) carries their run and coins over once (copied, not moved).

## Rewards

### Level-clear coins

| | Coins |
| --- | --- |
| Clear level *L* | 10 + 5 × *L* |
| **Flawless** (no life lost on that level) | + 50 % of the clear coins |
| **Hard level** (every 5th) | + 100 |
| Replaying a level you already cleared | 40 % of the above |

Examples: level 1 → 15 (23 flawless) · level 3 → 25 (38) · level 5 hard → 135 (153) · level 10 hard → 160 (190).
A reward screen shows the breakdown and any new skin and waits for you: **Next level** or **Home**.

### Daily streak

Claim once per calendar day (your local date). Come back the next day to keep the streak; miss a day and it restarts at day 1.

| Day | 1 | 2 | 3 | 4 | 5 | 6 | 7 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Coins | 20 | 30 | 40 | 60 | 80 | 120 | 250 |

After day 7 the cycle starts again, and the longest streak is remembered. Setting the device clock back cannot claim twice or break a streak. When a reward is waiting, the Play tab shows a banner and the Rewards tab a red dot; claim it in the **Rewards** tab.

### Skins

| Skin | How to get it |
| --- | --- |
| Blue Coral | starter |
| Emerald Viper | clear level 3 |
| Scarlet King | clear level 5 |
| Royal Python | reach a 7-day streak |
| Golden Albino | buy for 400 coins |
| Obsidian Mamba | clear level 10 |

Open the **Shop** tab (or tap the coin chip) to buy or equip one. The choice is saved with the account.

## Screens

1. **Intro / loading page** (MKLOFT splash, then the loading screen).
2. **Login** if nobody is signed in (Google, e-mail + password, or guest).
3. **Lobby**, the "outside" of the game: profile, coins and settings are only visible here, with four tabs: **Play** (current level, big Play button, daily-reward banner), **Levels**, **Rewards** (daily streak, level rewards, stats) and **Shop** (skins).
4. **Game screen**, after Play: only the board plus **Score, Target and Lives** (and a small pause button). No settings, profile, coins or level counter. The level shows only in the 3-2-1 countdown, pause and result screens. Pause gives **Resume / Restart level / Home**.

## Levels 1 to 10,000

The **Levels** tab lists all 10,000 levels (only the rows on screen are built, so it stays fast). Cleared levels show a tick, the next one is highlighted, hard levels have an orange underline, later ones are locked. Type a number and press **Go** to jump (try 5000), **Latest** jumps to your next level. Tap a level for its details and **Play** (or **Replay**, which pays 40 % coins). You can replay any cleared level; you cannot skip ahead. Clearing level 10,000 keeps you on 10,000.

## Rules

* Eat the pills to reach the level target. Every level has its own target between **1 and 10**, picked pseudo-randomly from the level number, so it is the same on every device and every time (levels 1 to 10 ask for 10, 3, 1, 7, 3, 7, 2, 3, 2, 4 pills). Across 10,000 levels each number from 1 to 10 appears about 1,000 times. The rule is `targetForLevel` in `rules.js` if you want to change it (for example to make the first levels easy).
* **Lose a life** (wall, your own body, or a rival): the level restarts but your **score, pills eaten and snake length are kept**.
* **Lose all 5 lives: only the current level restarts.** Example: you use all lives on level 5, you retry level 5 with full lives, 0 pills and the score you had when level 5 began. Levels 1 to 4 stay cleared, and coins, skins, streak and best score are untouched. (Settings → *Start over from level 1* is the only way to send level progress back; coins, skins, streak and best score are kept, and levels already paid for pay only 40 % again so they cannot be farmed.)
* Clearing a level refills your lives.
* Every 5th level is **hard**: 2 rival snakes (3 from level 50, 4 from level 200) hunt the same pills. They are solid (touching one costs a life) and move at 75 % of your speed.
* Speed: it ramps up over the first levels (190 ms per move at level 1, down to 100 ms at level 11) and then creeps toward a floor of 80 ms; hard levels are faster (floor 70 ms).
* Coin rewards grow with the level up to level 200 (10 + 5 × level), then stay flat.
* Level look: jungle → desert → ice, hard levels are always lava.

## Controls

| Device | Steer | Pause |
| --- | --- | --- |
| PC / laptop | Arrow keys or `W` `A` `S` `D` | `Space`, `P` or `Esc` |
| Phone / tablet | Swipe anywhere (chain turns without lifting your finger) | Pause button |

You can queue two turns between moves, so quick taps are never lost; reversing straight into yourself is ignored. Holding Space no longer flips pause on and off. The game also pauses by itself when you switch tabs or open a window. The how-to-play list is on the login screen and in Settings (it is not on the game screen).

## Graphics and performance

The board is drawn on one canvas with a custom renderer (`render.js`): noise-based ground textures per biome, crystal border walls, a snake with scale patterns, a belly, a head with eyes and tongue and a slithering wave along its body, glowing capsule pills, eat sparkles and drifting ambient particles.

What makes it fast:

* **Quality tiers** (High / Medium / Low). *Auto* starts at the best tier your device should handle and steps down by itself if the frame rate stays under ~40 fps; it never climbs back into a tier that struggled. Pick a tier yourself in **Settings → Graphics**; the choice is remembered.
* Backgrounds are painted once per level and cached; shapes are pre-built (`Path2D`), textures are generated at a size that matches the tier, and the canvas is capped at 4096 / 2048 / 1024 px.
* A fixed-time-step game loop with interpolation: logic runs at the level's speed, drawing runs every display frame, so motion is smooth on 60 and 120 Hz screens and the game speed never depends on the frame rate.
* Idle screens (ready, paused, dialogs) redraw at a reduced rate; the game stops completely while the tab is hidden.
* Rival AI uses breadth-first search on a flat grid with a flood-fill fallback, and costs well under a millisecond per move.
* Blur effects over the live canvas are only used on the High tier.
* A service worker (`sw.js`) caches the game for offline play: code is network-first (updates arrive as soon as you are online), images and the font are cache-first. Bump `VERSION` in `sw.js` when you publish a new build.

Press **F3** in the game for a small frame-rate / tier readout.

## What changed in version 3

* Lives all used now retries **only the current level** (it used to reset the whole run).
* E-mail + password accounts (device-local, see above).
* Levels 1 to 10,000 with a Levels tab; lobby with Play / Levels / Rewards / Shop; a stripped-down game screen.
* The reward screen waits for **Next level** instead of auto-advancing.
* The rewards pop-up window became the Rewards and Shop tabs.

Old saves keep working, including the mobile-number save from the first version.

## Tests

```bash
npm install                      # once
npx playwright install chromium  # once
npm test                         # 46 unit tests + save-progress test (rules, economy, tokens, storage)
npm run test:e2e                 # 25 browser tests (needs the two installs above)
npm run test:all
SHOTS=./shots npm run test:e2e   # also keeps screenshots of every layout, biome and skin
```

The browser tests play the real game in headless Chromium: login screen, guest, e-mail and (mocked) Google sign-in, the lobby and levels tab, all controls, every collision, level rewards, the daily streak with a faked clock, skins, saves and reloads, quality tiers, offline mode, and layouts from a 320 px phone to 4K.

## Deploy to GitHub Pages

1. Push this folder to a GitHub repository.
2. **Settings → Pages → Deploy from a branch**, pick your branch and the `/ (root)` folder, save.
3. Your game is at `https://your-username.github.io/your-repository-name/`. Add `https://your-username.github.io` to the Google **Authorised JavaScript origins** (step 4 above).

## Intro

On every launch the game plays an intro: a black screen with a silver **MKLOFT** (3 s) → a cinematic loading screen painted live on a canvas from the key art (`assets/intro-art.jpg`) → login → lobby. It adapts to the device (a lighter version if it can't hold ~40 fps, a still version for `prefers-reduced-motion`). Add `?nointro` to the address to skip it while developing.

**Changing the artwork:** replace `assets/intro-art.jpg` with any 4:3 picture. If the head isn't in the middle, adjust `FOCAL`, `EYES` and `TONGUE` at the top of the art section in `intro.js`.

**Rendering the intro as a video:** serve the folder, open `index.html?export=1` in a 3840×2160 window and call `window.__intro.seek(milliseconds)` for each frame, then encode with ffmpeg. Add `&art=path/to/image.png` to use a different image.

## Files

| File | What it is |
| --- | --- |
| `index.html`, `style.css` | page and styles (no build step) |
| `config.js` | **your settings**: Google Client ID, target cap, quality, rival speed |
| `rules.js` | levels, rival AI, coins, streak, skins: pure functions, unit-tested |
| `progressStorage.js` | saved runs, wallets, sessions (per account) |
| `auth.js` | Google sign-in, e-mail + password (hashed, device-local), guest |
| `render.js` | the canvas renderer and quality tiers |
| `game.js` | game loop, controls, screens |
| `intro.js` | MKLOFT splash and loading screen |
| `sw.js`, `manifest.webmanifest` | offline cache, installable app |
| `tests/unit.test.js`, `tests/e2e.test.js`, `save-progress.test.js` | tests |
| `assets/`, `fonts/` | logo, icons, intro art, Space Grotesk (SIL Open Font License) |
| `masai.py` | the original Python/tkinter version, kept for reference |

## Not included

* Rival snakes that split when eaten, or multiplayer / friends: these were not in the code you sent, so they were not added.
* Cloud sync between devices, verified e-mail accounts and e-mailed password resets (all need a server).
