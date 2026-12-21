// 오프라인에서도 열리게: 앱 파일만 저장해 둔다(녹화·대본은 사용자가 고른 작업 폴더에 있음)
const CACHE = 'hanjul-rec-v0.13.5';
const FILES = ['./', './index.html', './render.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  // 새 판이 있으면 받고, 인터넷이 없으면 저장해 둔 것
  e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request)));
});
