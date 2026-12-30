/**
 * OHFD TX Offline Service Worker (/tx/sw.js)
 *
 * Pre-caches the complete /tx/ WASM audio generator so field/POTA/SOTA operators
 * can open ohfd.org/tx in Airplane Mode (or on weak/hanging LTE) and transmit
 * OHFD30 / OHFD60 / OHFD120 bursts with zero network connectivity.
 *
 * Strategy:
 *   - Precache all /tx/ app-shell + WASM + icon assets on install.
 *   - Stale-while-revalidate for cached same-origin static assets & /tx/ navigation
 *     so opening the app on 1-bar dead LTE is instant (<10 ms) rather than hanging.
 *   - Never cache /api/ requests (pass straight through to network).
 */

const CACHE_NAME = "ohfd-tx-v5";
const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./ohfd-audio.js",
  "./ohfd_encode.wasm",
  "./ohfd-rx.js",
  "./ohfd-rx-worker.js",
  "./ohfd-mic-worklet.js",
  "./ohfd_decode.wasm",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-maskable-512.png",
  "/favicon.png",
  "/images/logo.webp",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("ohfd-tx-") && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/dl/")) return;

  const isTxNav =
    req.mode === "navigate" &&
    (url.pathname === "/tx" || url.pathname === "/tx/" || url.pathname === "/tx/index.html");
  const isPrecachedAsset =
    url.pathname.startsWith("/tx/") ||
    url.pathname === "/favicon.png" ||
    url.pathname === "/images/logo.webp";

  if (!isTxNav && !isPrecachedAsset) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const lookupKey = isTxNav ? new Request(new URL("./", self.location).toString()) : req;
      const cached = (await cache.match(lookupKey)) || (isTxNav ? await cache.match("./index.html") : undefined);

      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.ok && res.type === "basic") {
            cache.put(lookupKey, res.clone()).catch(() => {});
          }
          return res;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkFetch);
        return cached;
      }

      const fresh = await networkFetch;
      if (fresh) return fresh;

      return new Response("Offline — open ohfd.org/tx once while online to cache the WASM TX/RX transceiver.", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    })
  );
});
