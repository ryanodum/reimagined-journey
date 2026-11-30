// Cache only application code and static assets. API traffic always uses current authorization.
const prefix='fieldwork-installed-shell-';
self.addEventListener('install', event=>{
 event.waitUntil((async()=>{
  const response=await fetch('/field-shell.json',{cache:'no-store'});
  if(!response.ok)throw new Error('Could not install the offline field application.');
  const manifest=await response.json();
  const storage=await caches.open(prefix+manifest.version);
  await storage.addAll(manifest.files);
  await self.skipWaiting();
 })());
});
self.addEventListener('activate',e=>e.waitUntil((async()=>{
 const keys=(await caches.keys()).filter(k=>k.startsWith(prefix));
 await Promise.all(keys.slice(0,-2).map(key=>caches.delete(key)));
 await self.clients.claim();
})()));
self.addEventListener('fetch',event=>{
 const req=event.request,url=new URL(req.url);if(req.method!=='GET'||url.origin!==self.location.origin||url.pathname.startsWith('/mobile-api/')||url.pathname==='/field-shell.json'||url.pathname==='/field-sw.js')return;
 event.respondWith((async()=>{
  if(req.mode==='navigate'){
    try{return await fetch(req);}catch{const keys=(await caches.keys()).filter(k=>k.startsWith(prefix));for(const name of keys.reverse()){const r=await (await caches.open(name)).match('/');if(r)return r;}throw new Error('Open your field workspace online first.');}
  }
  const cached=await caches.match(req);return cached??fetch(req);
 })());
});
