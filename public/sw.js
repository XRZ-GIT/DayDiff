// DayDiff service worker：本地优先产品的离线底线（design §7）
// 不做构建期预缓存（Vite 产物是哈希名，硬编码清单必然过期），改运行期缓存：
// 同站 GET → 先命中缓存，未命中走网络并回填；导航请求网络失败时回退到缓存的 index.html。
const CACHE = 'daydiff-v3';
const SHELL = './';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.add(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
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
