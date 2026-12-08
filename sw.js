// Chess Coach service worker: makes the app installable and usable offline.
// Engine, pieces and icons are cached for good (they're big and rarely change);
// the page and app code are fetched fresh when online so updates show up.
const CACHE = "chess-coach-v44";          // page + app code: replaced on every update
const STATIC_CACHE = "chess-coach-static-1"; // engine, pieces, icons: kept across updates (no 33 MB re-download)
const STATIC = [
  "engine/explanation-engine.js", "engine/explanation-engine.wasm", "engine/coach.bzp", "engine/stockfish-19-lite.js", "engine/stockfish-19-lite.wasm",
  ...["w", "b"].flatMap((c) => ["k", "q", "r", "b", "n", "p"].map((t) => `pieces/${c}${t}.webp`)),
  ...["brilliant", "great", "best", "excellent", "good", "book", "inaccuracy", "mistake", "miss", "blunder", "forced"].map((k) => `icons/${k}.svg`),
  ...["winner", "mate", "checkmate_white", "checkmate_black", "resign_white", "resign_black", "timeout_white", "timeout_black", "draw_white", "draw_black"].map((k) => `icons/result/${k}.webp`),
  "app-icons/icon-192.png", "app-icons/icon-512.png", "manifest.webmanifest",
];
const SHELL = ["./", "index.html", "app.js?v=44"];

self.addEventListener("install", (e) => {
  const req = (u) => new Request(u, { credentials: "same-origin" });
  e.waitUntil(Promise.all([
    caches.open(CACHE).then((c) => c.addAll(SHELL.map(req))),
    caches.open(STATIC_CACHE).then(async (c) => {
      const missing = [];
      for (const u of STATIC) if (!(await c.match(u, { ignoreSearch: true }))) missing.push(req(u));
      if (missing.length) await c.addAll(missing);
    }),
  ]).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("chess-coach-") && k !== CACHE && k !== STATIC_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // Chess.com lookups etc. go straight to the network
  const path = url.pathname;
  const isStatic = /\/(engine|pieces|icons|app-icons)\//.test(path);
  if (isStatic) {
    // cache first
    e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request).then((r) => {
      if (r.ok) { const copy = r.clone(); caches.open(STATIC_CACHE).then((c) => c.put(e.request, copy)); }
      return r;
    })));
  } else {
    // network first, fall back to cache when offline
    e.respondWith(fetch(e.request).then((r) => {
      if (r.ok && r.type === "basic") { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || caches.match("index.html"))));
  }
});
