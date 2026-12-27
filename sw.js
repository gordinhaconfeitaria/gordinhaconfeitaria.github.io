/* Gordinha · service worker (o que torna o app instalável e rápido de abrir).
   - Sempre tenta a internet primeiro: o cliente nunca fica com uma versão velha do app.
   - Sem internet, abre a última cópia guardada das telas.
   - Não guarda nada do servidor de pedidos (api-gordinha): pedidos e cardápio vêm sempre ao vivo.
   Ao publicar uma versão nova de app.js/styles.css (?v=N), atualize os dois nomes abaixo e o CACHE. */
var CACHE = 'gordinha-v13';
var BASE = ['./', 'index.html', 'styles.css?v=13', 'app.js?v=13', 'manifest.json', 'assets/icone-192.png', 'assets/logo-gordinha.jpg'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(BASE); }).catch(function () {}));
  self.skipWaiting();
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var r = e.request;
  if (r.method !== 'GET') return;
  if (new URL(r.url).origin !== self.location.origin) return;   // API, fotos e fontes: direto, sem guardar
  e.respondWith(fetch(r).then(function (res) {
    if (res && res.ok && res.type === 'basic') { var cp = res.clone(); caches.open(CACHE).then(function (c) { c.put(r, cp); }); }
    return res;
  }).catch(function () {
    return caches.match(r).then(function (m) {
      return m || caches.match(r, { ignoreSearch: true }).then(function (m2) {
        return m2 || (r.mode === 'navigate' ? caches.match('./') : Response.error());
      });
    });
  }));
});
