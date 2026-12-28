// オフラインでも使えるようにするサービスワーカー ＋ スマホの共有ボタン（Web Share Target）の受け取り
const VERSION = 'v11';
const SHELL_CACHE = 'note-shell-' + VERSION;
const SDK_CACHE = 'note-sdk-' + VERSION;
const SHELL = [
  './', 'index.html', 'css/style.css', 'manifest.webmanifest',
  'js/app.js', 'js/db.js', 'js/notes.js', 'js/crypto.js', 'js/vault.js', 'js/images.js', 'js/map.js', 'js/share.js',
  'js/cloud.js', 'js/blobs.js', 'js/biometric.js', 'js/back-nav.js', 'js/gdrive.js', 'js/sync.js', 'js/voice.js', 'js/firebase-config.js', 'js/links.js', 'js/gmaps.js', 'js/maps-share.js', 'js/enex.js', 'js/version.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  // 同じサイト（samtoshi.github.io）の別アプリのキャッシュは消さない。このアプリの note-shell- / note-sdk- だけ
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => /^note-(shell|sdk)-/.test(k) && k !== SHELL_CACHE && k !== SDK_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// ---- 共有ボタンから届いたデータを IndexedDB（note-app / shares）に入れる ----
function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('note-app', 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('attachments')) {
        const s = db.createObjectStore('attachments', { keyPath: 'id' });
        s.createIndex('noteId', 'noteId', { unique: false });
      }
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('shares')) db.createObjectStore('shares', { keyPath: 'id', autoIncrement: true });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function saveShare(payload) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('shares', 'readwrite');
    tx.objectStore('shares').add(payload);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function handleShareTarget(request) {
  const redirect = Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
  try {
    const form = await request.formData();
    const files = [];
    for (const f of form.getAll('files')) {
      if (f && typeof f === 'object' && 'size' in f && f.size > 0) files.push({ name: f.name || 'shared', type: f.type || '', blob: f });
    }
    await saveShare({
      title: String(form.get('title') || ''),
      text: String(form.get('text') || ''),
      url: String(form.get('url') || ''),
      files,
      receivedAt: Date.now(),
    });
  } catch (err) {
    // 受け取れなくてもアプリは開く
  }
  return redirect;
}

async function handleShareTargetGet(url) {
  const redirect = Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
  try {
    await saveShare({
      title: String(url.searchParams.get('title') || ''),
      text: String(url.searchParams.get('text') || ''),
      url: String(url.searchParams.get('url') || ''),
      files: [],
      receivedAt: Date.now(),
    });
  } catch (err) {
    // 受け取れなくてもアプリは開く
  }
  return redirect;
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  const scopePath = new URL(self.registration.scope).pathname;

  // 共有ボタン（POST）
  if (e.request.method === 'POST' && url.origin === location.origin && url.pathname.replace(/\/$/, '') === (scopePath + 'share-target')) {
    e.respondWith(handleShareTarget(e.request));
    return;
  }
  // 共有ボタン（GET：/share-target?title=…&text=…&url=…）
  if (e.request.method === 'GET' && url.origin === location.origin && url.pathname.replace(/\/$/, '') === (scopePath + 'share-target')
      && (url.searchParams.has('title') || url.searchParams.has('text') || url.searchParams.has('url'))) {
    e.respondWith(handleShareTargetGet(url));
    return;
  }
  if (e.request.method !== 'GET') return;

  // Firebase SDK と Leaflet（バージョンつき URL）はキャッシュ優先
  const isSdk = (url.origin === 'https://www.gstatic.com' && url.pathname.startsWith('/firebasejs/'))
    || (url.origin === 'https://unpkg.com' && url.pathname.startsWith('/leaflet@'));
  if (isSdk) {
    e.respondWith(caches.open(SDK_CACHE).then(async (c) => (await c.match(e.request)) || fetch(e.request).then((res) => { if (res.ok) c.put(e.request, res.clone()); return res; })));
    return;
  }
  if (url.origin !== location.origin) return;

  // アプリ本体は「ネット優先・だめならキャッシュ」
  e.respondWith(
    fetch(e.request).then((res) => {
      const copy = res.clone();
      if (res.ok) caches.open(SHELL_CACHE).then((c) => c.put(e.request, copy));
      return res;
    }).catch(async () => {
      const hit = await caches.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      if (e.request.mode === 'navigate') return caches.match('./');
      return Response.error();
    })
  );
});
