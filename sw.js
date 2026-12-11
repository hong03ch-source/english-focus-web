const release = '2026.12.11-focus.18';
const cacheName = 'english-focus-shell-' + release;
const prefix = 'english-focus-shell-';
const scope = self.registration.scope;
const page = new URL('./index.html',scope).href;
const start = new URL(scope).pathname;
const core = ['index.html','listen.css','listen.js','engine.js','runtime.js','listen-data.js','segments.js','feed.js',
  'manifest.webmanifest','icon-192.png','icon-512.png','bbc-easy-english.png','merge-sync.js','library-backup.js','device-sync.js','connect.html'];
const optional = ['pdf-transcript.js','vendor/pdfjs/pdf.min.mjs','vendor/pdfjs/pdf.worker.min.mjs','translate-worker.js','podcast-audio.js'];
const allowed = new Set(core.concat(optional).map(name=>new URL(name,scope).href));

self.addEventListener('install',event=>{
  const requests=core.map(name=>new Request(new URL(name,scope),{cache:'reload'}));
  event.waitUntil(caches.open(cacheName).then(cache=>cache.addAll(requests)));
});
self.addEventListener('message',event=>{
  if(event.data?.type==='activate-update')event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    const names=await caches.keys();
    await Promise.all(names.filter(name=>name.startsWith(prefix)&&name!==cacheName).map(name=>caches.delete(name)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const url=new URL(event.request.url);
  if(url.origin!==self.location.origin)return;
  const home=event.request.mode==='navigate'&&(url.pathname===start||url.pathname===new URL(page).pathname);
  const key=home?page:url.href;
  if(!allowed.has(key))return;
  event.respondWith((async()=>{
    const cache=await caches.open(cacheName).catch(()=>null);
    const cached=await cache?.match(key);
    if(cached)return cached;
    const response=await fetch(event.request);
    if(cache&&response.ok&&!response.redirected)await cache.put(key,response.clone()).catch(()=>{});
    return response;
  })());
});
