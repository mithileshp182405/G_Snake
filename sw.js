/* ==========================================================================
   ¹²ßñàké — service worker (offline + faster repeat loads)

   • Code (html / js / css / manifest): network first, so a new version is picked
     up as soon as you are online; the cached copy is the offline fallback.
   • Images and the font: cache first (they never change between versions).
   • Anything on another origin (Google sign-in) is never touched.

   Bump VERSION when you ship a new build to drop the old caches.
   ========================================================================== */
const VERSION = 'v3.1.0';
const CACHE = 'snake-' + VERSION;

const SHELL = [
  './',
  'index.html',
  'style.css',
  'config.js',
  'rules.js',
  'progressStorage.js',
  'auth.js',
  'intro.js',
  'render.js',
  'game.js',
  'manifest.webmanifest',
  'fonts/space-grotesk-latin-wght-normal.woff2',
  'assets/logo.png',
  'assets/logo-192.png',
  'assets/logo-512.png',
  'assets/apple-touch-icon.png',
  'assets/favicon-32.png',
  'assets/favicon-64.png',
  'assets/intro-art.jpg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // one missing file must not stop the worker from installing
      .then((cache) => Promise.all(SHELL.map((url) => cache.add(url).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('snake-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isStatic(url) {
  return /\.(png|jpe?g|webp|svg|ico|woff2?)$/i.test(url.pathname);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (isStatic(url)) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((c) => c.put(req, copy));
            }
            return res;
          })
      )
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() =>
        caches.match(req, { ignoreSearch: true }).then((hit) => hit || (req.mode === 'navigate' ? caches.match('index.html') : Response.error()))
      )
  );
});
