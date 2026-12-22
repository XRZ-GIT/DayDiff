// DayDiff service worker：本地优先产品的离线底线（design §7）
// 首次成功安装时缓存各页脚本和样式，离线首次打开次级页面也可用。
const CACHE = 'daydiff-v4';
const SHELL = './';
const ASSETS = [/* build-assets */];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll([
    new Request(SHELL, {cache:'no-cache'}), new Request('./kb.json', {cache:'no-cache'}), ...ASSETS,
  ])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('daydiff-v') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    // index.html 没有哈希名，默认 fetch 会吃浏览器 HTTP 缓存——整站因此能停在旧版本上（11-26 线上 ?demo=1 就疑似这个）。
    // no-cache = 每次都向服务器确认一次（304 也来得及）；只有离线才回退到缓存的那份壳。
    e.respondWith(
      fetch(req, { cache: 'no-cache' })
        .then((res) => {
          // 只缓存 200：部署中的 5xx/404 一旦落进 SHELL，离线时会一直打开一张错误页
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(SHELL, copy));
          }
          return res;
        })
        .catch(() => caches.match(SHELL).then((hit) => hit || Response.error())),
    );
    return;
  }
  e.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((c) => c.put(req, copy));
            }
            return res;
          })
          .catch(() => Response.error()),
    ),
  );
});
