const CACHE='vizluna-v20270102bd';
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(['./manifest.json','./icon-192.png','./icon-512.png'])).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  const isNav=e.request.mode==='navigate'||e.request.destination==='document';
  e.respondWith(fetch(e.request,{cache:isNav?'no-cache':'default'}).then(r=>{
    if(!isNav){const copy=r.clone();caches.open(CACHE).then(c=>c.put(e.request,copy));}
    return r;
  }).catch(()=>caches.match(e.request)));
});

self.addEventListener('push',e=>{
  let d={title:'Vizluna',body:'Tap to open Vizluna',url:'./?view=chat'};
  try{ if(e.data){const j=e.data.json();
    /* FCM web payload is nested {notification,data}; Web Push is flat. */
    const n=j.notification||{},dd=j.data||{};
    d=Object.assign(d,j,{title:n.title||j.title||d.title,
      body:n.body||j.body||d.body,url:dd.url||j.url||d.url,
      tag:dd.tag||j.tag||d.tag});} }
  catch(err){ try{ d.body=e.data.text()||d.body; }catch(_){} }
  e.waitUntil(self.registration.showNotification(d.title||'Vizluna',{
    body:d.body||'',icon:'./icon-192.png',badge:'./icon-192.png',
    tag:d.tag||'vizluna',renotify:true,data:{url:d.url||'./?view=chat'}
  }));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const target=new URL((e.notification.data&&e.notification.data.url)||'./?view=chat',self.registration.scope).href;
  e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(list=>{
    for(const c of list){
      if(c.url.startsWith(self.registration.scope)){
        c.postMessage({type:'vizluna-push-open',url:target});
        return c.focus();
      }
    }
    return clients.openWindow(target);
  }));
});
