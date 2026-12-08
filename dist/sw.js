/* Testify service worker: offline app shell, offline fonts / MathJax, image share target.
 * The list of files to keep comes from /sw-manifest.json, written by the build (vite.config.js),
 * so a new build = a new version = the old caches are removed and the page offers "Update". */
const CORE = "testify-core-";
const RUNTIME = "testify-runtime";
const INBOX = "testify-share-inbox";
const EXT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com", "cdn.jsdelivr.net"];
let version = "dev";

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const m = await (await fetch("/sw-manifest.json", { cache: "no-store" })).json();
    version = m.version;
    const cache = await caches.open(CORE + m.version);
    // the whole app: opens offline from now on. index.html is essential; any other missing file is only skipped.
    await Promise.all(m.files.map(async (f) => {
      try { const r = await fetch(f, { cache: "reload" }); if (!r.ok) throw new Error(String(r.status)); await cache.put(f, r); }
      catch (e) { if (f === "/" || f === "/index.html") throw e; }
    }));
    // Best effort, never blocks the install: MathJax and the web fonts used by the paper.
    await Promise.all((m.external || []).map(async (url) => {
      try {
        if (url.includes("fonts.googleapis.com")) {
          const res = await fetch(url, { mode: "cors" });       // CORS so the css can be read and its font files cached too
          const css = await res.clone().text();
          await cache.put(url, res);
          const files = [...new Set([...css.matchAll(/url\((https:[^)]+)\)/g)].map((x) => x[1]))];
          await Promise.all(files.map((f) => fetch(f, { mode: "cors" }).then((r) => r.ok && cache.put(f, r)).catch(() => {})));
        } else {
          await cache.put(url, await fetch(url, { mode: "no-cors" })); // a script: an opaque copy is enough
        }
      } catch { /* offline while installing – the runtime cache will fill later */ }
    }));
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keep = new Set([RUNTIME, INBOX]);
    for (const k of await caches.keys()) if (!keep.has(k) && k.startsWith(CORE) && !k.endsWith(version) && version !== "dev") await caches.delete(k);
    await purgeBadAssets();
    await self.clients.claim();
  })());
});

/* A server that answers a missing file with index.html (vite preview, SPA hosts) must never end up in the cache under
 * the file's address: the browser then refuses the "script" with "Failed to fetch dynamically imported module".
 * Older versions of this worker did cache such answers, so they are removed here. */
const ASSET_DEST = new Set(["script", "style", "worker", "sharedworker", "font", "image", "audio", "video"]);
const isAssetRequest = (req) => ASSET_DEST.has(req.destination) || /\.(?:m?js|css|woff2?|ttf|png|jpe?g|webp|svg|json|webmanifest)(?:\?|$)/i.test(new URL(req.url).pathname);
const isHtml = (res) => (res.headers.get("content-type") || "").includes("text/html");
async function purgeBadAssets() {
  for (const name of await caches.keys()) {
    if (name === INBOX) continue;
    const cache = await caches.open(name);
    for (const req of await cache.keys()) {
      const u = new URL(req.url);
      if (u.origin !== location.origin || u.pathname === "/" || u.pathname === "/index.html" || u.pathname.startsWith("/__shared/")) continue;
      const res = await cache.match(req);
      if (res && isAssetRequest(req) && isHtml(res)) await cache.delete(req);
    }
  }
}

self.addEventListener("message", (e) => { if (e.data?.type === "SKIP_WAITING") self.skipWaiting(); });

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method === "POST" && url.pathname === "/share-target") { event.respondWith(receiveShare(req)); return; }
  if (req.method !== "GET") return;
  if (req.mode === "navigate") { event.respondWith(navigate(req)); return; }
  if (url.origin === location.origin) {
    if (url.pathname === "/sw.js" || url.pathname === "/sw-manifest.json") return;
    event.respondWith(cacheFirst(req));
  } else if (EXT_HOSTS.includes(url.hostname)) {
    event.respondWith(staleWhileRevalidate(req));
  }
});

async function cacheFirst(req) {
  const asset = isAssetRequest(req);
  const hit = await caches.match(req, { ignoreSearch: false });
  if (hit && !(asset && isHtml(hit))) return hit;
  try {
    const res = await fetch(req);
    // only real files are kept: never an HTML page standing in for a missing script / style / font
    if (res.ok && !(asset && isHtml(res))) (await caches.open(RUNTIME)).put(req, res.clone());
    return res;
  } catch {
    const old = await caches.match(req, { ignoreSearch: true });
    return old && !(asset && isHtml(old)) ? old : Response.error();
  }
}

async function staleWhileRevalidate(req) {
  const hit = await caches.match(req);
  const net = fetch(req).then(async (res) => { if (res.ok || res.type === "opaque") (await caches.open(RUNTIME)).put(req, res.clone()); return res; }).catch(() => null);
  return hit || (await net) || Response.error();
}

/* The page itself: online → always the newest; slow or offline → the saved copy after a short wait. */
async function navigate(req) {
  try {
    const res = await Promise.race([fetch(req), new Promise((_, rej) => setTimeout(rej, 4000))]);
    if (res.ok) (await caches.open(RUNTIME)).put("/index.html", res.clone());
    return res;
  } catch {
    return (await caches.match("/index.html")) || (await caches.match("/")) || new Response("Offline", { status: 503 });
  }
}

/* Android "Share → Testify": the pictures (and project files) are parked in a cache, the app picks them up. */
async function receiveShare(req) {
  try {
    const form = await req.formData();
    const cache = await caches.open(INBOX);
    let n = 0;
    for (const [field, kind] of [["images", "img"], ["projects", "project"]]) {
      for (const f of form.getAll(field)) {
        if (!(f instanceof File) || !f.size) continue;
        await cache.put(new Request(`/__shared/${kind}/${Date.now()}-${n++}`), new Response(f, { headers: { "content-type": f.type || "application/octet-stream", "x-name": encodeURIComponent(f.name || "shared") } }));
      }
    }
    return Response.redirect(`/?shared=${n}`, 303);
  } catch {
    return Response.redirect("/", 303);
  }
}
