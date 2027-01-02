const CACHE_NAME = "docsafe-vault-shell-v1";
const APP_SHELL = [
    "/ui",
    "/style.css",
    "/script.js",
    "/manifest.json",
    "/icon.svg"
];

self.addEventListener("install", (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
    );
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(
                keys
                    .filter((key) => key !== CACHE_NAME)
                    .map((key) => caches.delete(key))
            )
        )
    );
    self.clients.claim();
});

self.addEventListener("fetch", (event) => {
    const req = event.request;
    if (req.method !== "GET") return;

    const url = new URL(req.url);
    // Never cache API endpoints or external Supabase requests
    if (
        url.origin !== self.location.origin ||
        url.pathname.startsWith("/verify") ||
        url.pathname.startsWith("/extract-expiry") ||
        url.pathname.startsWith("/chat") ||
        url.pathname.startsWith("/health") ||
        url.pathname.startsWith("/api/")
    ) {
        return;
    }

    // Network-first for shell so updates appear right away, fallback to cache offline
    event.respondWith(
        fetch(req)
            .then((res) => {
                if (res && res.ok) {
                    const copy = res.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
                }
                return res;
            })
            .catch(() => caches.match(req).then((cached) => cached || caches.match("/ui")))
    );
});
