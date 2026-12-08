/* 深圳七上历史真题站 · Service Worker
   目标：第二次打开接近 0 秒；首次打开也不拖慢。
   策略：
     · 核心（html/meta/dict/c 索引）→ install 时预缓存
     · d 题干层 / t 题干池        → 首次访问后空闲时后台补，下次瞬时
     · x 解析片 / images 配图      → 用的时候才缓存（stale-while-revalidate）
     · 导航请求                    → network-first，离线回落缓存
   版本号必须随构建同步，否则旧缓存不会失效。 */
const BUILD = '20261208w';
const CORE_CACHE  = 'sz9h-core-'  + BUILD;
const DATA_CACHE  = 'sz9h-data-'  + BUILD;
const IMG_CACHE   = 'sz9h-img-'   + BUILD;

/* install 阶段必缓存：只放"打开就能用"的最小集合，避免拖慢安装 */
const CORE_ASSETS = [
  './',
  './index.html',
  './data/meta.js',
  './data/dict.js'
];
/* 核心分片不在安装期预取：否则和首屏抢带宽（5 片 290KB）。
   改为运行时首次请求时缓存，用户第二次打开就是秒开。 */

/* 后台补缓存清单：拿题/搜索要用，但不阻塞安装 */
const X_COUNT = 18;   // 解析片数量，随构建同步（当前 x0..x17）
const WARM_ASSETS = ['./data/d1.js','./data/d2.js'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CORE_CACHE);
    // 逐个 add，单个失败不连坐整个安装
    await Promise.all(CORE_ASSETS.map(u =>
      c.add(new Request(u, { cache: 'reload' })).catch(() => {})
    ));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    // 清掉所有非当前版本的缓存
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(k => k.startsWith('sz9h-') && ![CORE_CACHE, DATA_CACHE, IMG_CACHE].includes(k))
      .map(k => caches.delete(k)));
    await self.clients.claim();
    /* 不再在激活后立刻拉 d/t：那会和首屏/首题抢带宽。
       等页面空闲时主动 postMessage({type:'warm'}) 再补，且只补常用片。 */
  })());
});

/* 后台补缓存。分两批：
   第一批 WARM_ASSETS（题干层+题干池，约 1.4MB）——关系到"拿题快"，优先补；
   第二批 X_ASSETS（解析片，约 4MB）——用户在学，迟早要用，空闲时补齐，
   这样断网也能看解析。两批都用串行 + 单文件失败跳过，不跟首屏抢带宽。 */
function allExplPaths() {
  const out = [];
  for (let i = 0; i < X_COUNT; i++) out.push('./data/x' + i + '.js');
  return out;
}
let _warming = null;
function warm(alsoExpl) {
  if (_warming) return _warming;
  _warming = (async () => {
    const c = await caches.open(DATA_CACHE);
    const push = async list => {
      for (const u of list) {
        try {
          const key = new URL(u, self.location.href).toString();  // 不带查询串
          if (await c.match(key)) continue;
          await c.add(new Request(u, { cache: 'reload' }));
        } catch (e) { /* 单个失败跳过 */ }
      }
    };
    await push(WARM_ASSETS);
    if (alsoExpl !== false) await push(allExplPaths());
  })().catch(() => {});
  return _warming;
}

/* 缓存键：保留 ?v= 但只保留版本参数。
   原实现把查询串整个丢掉，导致 data/meta.js?v=旧 和 ?v=新 命中同一条缓存，
   升版本号也不生效（这正是「改了代码线上不变」的根因）。
   现在版本变了就是新 key，旧缓存自然失效；未带版本时退化为不带参路径。 */
function normReq(req){
  const u=new URL(req.url);
  const v = u.searchParams.get('v');
  u.search = v ? '?v=' + v : '';
  return new Request(u.toString(),{method:'GET'});
}

/* 判断请求类型 */
function kindOf(url) {
  const u = new URL(url);
  if (u.origin !== self.location.origin) return 'other';
  const p = u.pathname;
  if (p.endsWith('/') || p.endsWith('.html')) return 'nav';
  if (p.includes('/images/')) return 'img';
  if (p.includes('/data/')) return 'data';
  return 'other';
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const kind = kindOf(req.url);

  /* ① 页面导航：network-first，断网才回缓存
     原先是 stale-while-revalidate（先给旧 HTML），
     结果是每次改版用户都要「打开两次」才看到新版，容易误以为没修好。
     在线时永远拿最新 HTML，离线/超时才用缓存兜底。 */
  if (kind === 'nav') {
    e.respondWith((async () => {
      const c = await caches.open(CORE_CACHE);
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok) c.put('./index.html', fresh.clone()).catch(() => {});
        return fresh;
      } catch (err) {
        const cached = (await c.match('./index.html')) || (await c.match('./'));
        return cached || Response.error();
      }
    })());
    return;
  }

  /* ② 数据：cache-first。命中即秒开；未命中则取网络并写入缓存 */
  if (kind === 'data') {
    e.respondWith((async () => {
      const c = await caches.open(DATA_CACHE);
      const key = normReq(req);
      const hit = await c.match(key);
      if (hit) return hit;
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok) c.put(key, fresh.clone()).catch(() => {});
        return fresh;
      } catch (err) {
        // 数据取不到时，看看核心缓存里有没有（c 索引在 core）
        const core = await caches.open(CORE_CACHE);
        return (await core.match(key)) || Response.error();
      }
    })());
    return;
  }

  /* ③ 图片：cache-first + 后台刷新（图不常变，优先快） */
  if (kind === 'img') {
    e.respondWith((async () => {
      const c = await caches.open(IMG_CACHE);
      const key = normReq(req);
      const hit = await c.match(key);
      if (hit) {
        // 后台静默更新，不阻塞返回
        fetch(req).then(f => { if (f && f.ok) c.put(key, f.clone()); }).catch(() => {});
        return hit;
      }
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok) c.put(key, fresh.clone()).catch(() => {});
        return fresh;
      } catch (err) {
        return Response.error();
      }
    })());
    return;
  }
  /* 其他：交给浏览器 */
});

/* 页面可通过 postMessage 主动要求预热（例如用户点开练习前） */
self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'warm') warm();
  if (d.type === 'skipWaiting') self.skipWaiting();
});