/* Chasiq — local-first collection tracker with optional cloud accounts (v22+).
   Data lives in IndexedDB; signing in syncs it to chasiq-api and unlocks the live Marketplace. */
(function(){
'use strict';

/* Bump on every user-facing release — shown in More → About so we can tell
   which version a phone is actually running. */
const APP_BUILD = 'v23.5';

/* Offline-first: cache the app shell so it loads with no connection.
   Updates must land in ONE open, not two: check for a new worker on every
   load, and when a new worker takes control reload once so the page never
   sits on stale CSS/JS (the catalog-width bug looked 'unfixed' for exactly
   this reason — the phone was still running the previous cached build). */
if ('serviceWorker' in navigator) {
  let reloadedForUpdate = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloadedForUpdate) return;
    reloadedForUpdate = true;
    location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js')
      .then(reg => { reg.update().catch(()=>{}); })
      .catch(()=>{});
  });
}

/* ============================== utilities ============================== */
const $ = (sel, el) => (el||document).querySelector(sel);
const esc = s => String(s==null?'':s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2,8);

function toast(msg){
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = msg;
  $('#toast-root').appendChild(t);
  setTimeout(()=>{ t.style.opacity='0'; t.style.transition='opacity .4s'; setTimeout(()=>t.remove(), 400); }, 2200);
}
function modal(html){
  const root = $('#modal-root');
  const veil = document.createElement('div');
  veil.className = 'modal-veil';
  veil.innerHTML = '<div class="modal">' + html + '</div>';
  veil.addEventListener('click', e => { if(e.target === veil) closeModal(); });
  root.appendChild(veil);
  return veil;
}
function closeModal(){ $('#modal-root').innerHTML=''; }
function download(filename, text, mime){
  const b = new Blob([text], {type: mime||'application/octet-stream'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(b); a.download = filename;
  document.body.appendChild(a); a.click();
  setTimeout(()=>{ URL.revokeObjectURL(a.href); a.remove(); }, 800);
}

/* ============================== database ============================== */
const DB_NAME = 'chasiq', DB_VER = 1;
let db = null;
function openDB(){
  return new Promise((resolve, reject)=>{
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = e => {
      const d = e.target.result;
      if(!d.objectStoreNames.contains('collection')) d.createObjectStore('collection', {keyPath:'id', autoIncrement:true});
      if(!d.objectStoreNames.contains('wishlist')) d.createObjectStore('wishlist', {keyPath:'cid'});
      if(!d.objectStoreNames.contains('kv')) d.createObjectStore('kv', {keyPath:'k'});
    };
    req.onsuccess = e => { db = e.target.result; resolve(db); };
    req.onerror = e => reject(e.target.error);
  });
}
function tx(store, mode){ return db.transaction(store, mode||'readonly').objectStore(store); }
function all(store){ return new Promise((res, rej)=>{ const r = tx(store).getAll(); r.onsuccess=()=>res(r.result||[]); r.onerror=()=>rej(r.error); }); }
function put(store, val){ return new Promise((res, rej)=>{ const r = tx(store,'readwrite').put(val); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error); }); }
function del(store, key){ return new Promise((res, rej)=>{ const r = tx(store,'readwrite').delete(key); r.onsuccess=()=>res(); r.onerror=()=>rej(r.error); }); }
function kvGet(k){ return new Promise((res)=>{ const r = tx('kv').get(k); r.onsuccess=()=>res(r.result?r.result.v:null); r.onerror=()=>res(null); }); }
function kvSet(k, v){ return put('kv', {k, v}); }

/* ============================== catalog ============================== */
function catalog(){ return (window.DC_CATALOG||[]); }
function catById(cid){ return catalog().find(c=>c.id===cid); }
function brands(){ const s=new Set(); catalog().forEach(c=>s.add(c.brand)); return [...s].sort(); }
function seriesFor(brand){
  const s=new Set();
  catalog().forEach(c=>{ if(!brand||c.brand===brand) s.add(c.series); });
  return [...s].sort();
}
function yearsFor(brand, series){
  const s=new Set();
  catalog().forEach(c=>{ if((!brand||c.brand===brand)&&(!series||c.series===series) && c.year) s.add(c.year); });
  return [...s].sort((a,b)=>b-a);
}
function seriesGroups(){
  const m = {};
  catalog().forEach(c=>{ const k=c.brand+'|||'+c.series; (m[k]=m[k]||[]).push(c); });
  return Object.keys(m).sort().map(k=>({key:k, brand:k.split('|||')[0], series:k.split('|||')[1], items:m[k]}));
}

/* ============================== state ============================== */
const S = {
  tab:'catalog',
  f:{ q:'', brand:'', series:'', year:'' },
  g:{ q:'', sort:'recent' },
  detailId:null, detailTab:null,
  scanStream:null, scanRAF:0,
};

/* ============================== photos ============================== */
function fileToPhoto(file, maxDim){
  maxDim = maxDim||1200;
  return new Promise((resolve, reject)=>{
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = ()=>{
      let w=img.width, h=img.height;
      const sc = Math.min(1, maxDim/Math.max(w,h));
      w=Math.round(w*sc); h=Math.round(h*sc);
      const cv=document.createElement('canvas'); cv.width=w; cv.height=h;
      cv.getContext('2d').drawImage(img,0,0,w,h);
      URL.revokeObjectURL(url);
      resolve(cv.toDataURL('image/jpeg', .82));
    };
    img.onerror = ()=>{ URL.revokeObjectURL(url); reject(new Error('bad image')); };
    img.src = url;
  });
}
function pickPhoto(cb){
  const inp = document.createElement('input');
  inp.type='file'; inp.accept='image/*';
  inp.onchange = async ()=>{
    if(!inp.files||!inp.files[0]) return;
    try{ cb(await fileToPhoto(inp.files[0])); }
    catch(e){ toast('Could not read that photo'); }
  };
  inp.click();
}

/* ============================== catalog images ============================== */
/* PRIMARY image source: wsrv.nl proxy of the ORIGINAL wiki file.
   Fandom's CDN intermittently answers hotlinked thumbnail URLs with a generic
   placeholder IMAGE (HTTP 200!) instead of the photo — indistinguishable from
   a real load except by looking at it. So we never hotlink Fandom directly.
   Images load through a small concurrency queue fed by an IntersectionObserver
   (never all 300 cards at once). onerror swaps in a styled placeholder tile.
   Never a broken-image icon. */
const IMG_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
function imgProxy(u){
  const m = (u||'').match(/^https?:\/\/([^\/]+)(\/[^?#]*)/);
  if(!m) return u;
  const path = m[2].replace(/\/revision\/latest.*$/, '');
  return 'https://wsrv.nl/?url=' + m[1] + path + '&w=800&output=webp';
}
window.__chasiqImgProxy = imgProxy;
const IMG_MAX = 6;
let imgActive = 0;
const imgQueue = [];
function imgPump(){
  while(imgActive < IMG_MAX && imgQueue.length){
    const el = imgQueue.shift();
    if(!el.isConnected) continue;
    imgActive++;
    el.src = el.dataset.src;
  }
}
function imgDone(){ imgActive = Math.max(0, imgActive-1); imgPump(); }
function imgEnqueue(el){ imgQueue.push(el); imgPump(); }
window.__chasiqDbg = ()=>({active:imgActive, queued:imgQueue.length, io:!!imgIO, mo:!!window.__chasiqMO});
const imgIO = ('IntersectionObserver' in window) ? new IntersectionObserver(es=>{
  es.forEach(e=>{ if(e.isIntersecting){ imgIO.unobserve(e.target); imgEnqueue(e.target); } });
},{rootMargin:'600px'}) : null;
function imgWatch(el){
  if(el.dataset.obs) return;
  el.dataset.obs = '1';
  if(imgIO) imgIO.observe(el); else imgEnqueue(el);
}
window.__chasiqImgOk = function(){ imgDone(); };
window.__chasiqImgErr = function(el){
  imgDone();
  const d = document.createElement('div');
  d.className = el.dataset.phcls || 'cimg-ph';
  d.setAttribute('aria-hidden','true');
  d.textContent = el.dataset.ph || '🚗';
  el.replaceWith(d);
};
/* Catch images injected by any render path (views, modals, grid re-renders). */
if('MutationObserver' in window){
  window.__chasiqMO = new MutationObserver(muts=>{
    for(const m of muts) for(const n of m.addedNodes){
      if(n.nodeType!==1) continue;
      if(n.tagName==='IMG' && n.hasAttribute('data-src')) imgWatch(n);
      if(n.querySelectorAll) n.querySelectorAll('img[data-src]:not([data-obs])').forEach(imgWatch);
    }
  }).observe(document.documentElement, {childList:true, subtree:true});
}
function brandInitial(c){ return (((c.brand||'?').trim().charAt(0))||'🚗').toUpperCase(); }
function catImgHTML(c, big){
  const initial = esc(brandInitial(c));
  const cls = big ? 'cimg big' : 'cimg';
  const phcls = big ? 'cimg-ph big' : 'cimg-ph';
  if(c.img){
    return `<div class="${cls}"><img data-src="${imgProxy(c.img)}" src="${IMG_PIXEL}" alt="${esc(c.name)}" data-ph="${initial}" data-phcls="${phcls}" onload="__chasiqImgOk()" onerror="__chasiqImgErr(this)"></div>`;
  }
  return `<div class="${cls}"><div class="${phcls}" aria-hidden="true">${initial}</div></div>`;
}
function thumbHTML(c, emoji){
  if(c.img) return `<img class="g-thumb" data-src="${imgProxy(c.img)}" src="${IMG_PIXEL}" alt="" data-ph="${emoji||'🚗'}" data-phcls="g-thumb ph" onload="__chasiqImgOk()" onerror="__chasiqImgErr(this)">`;
  return `<div class="g-thumb ph">${emoji||'🚗'}</div>`;
}

/* ============================== in-app history ==============================
   Every go() becomes a real history entry, so the Android back button (and
   the browser back button) steps back through screens via popstate instead
   of leaving the app. NAV_LAST dedupes: popstate sets it to the landed
   screen, so the go() it triggers does not push a fresh entry. */
let NAV_LAST = '';
function navTrack(tab, arg){
  const key = tab + '|' + (arg == null ? '' : arg);
  if(key === NAV_LAST) return;
  NAV_LAST = key;
  try{ history.pushState({t: tab, a: (arg == null ? null : arg)}, ''); }catch(e){}
}
window.addEventListener('popstate', e=>{
  if(document.querySelector('.modal-veil')) closeModal();
  const st = e.state;
  NAV_LAST = (st && st.t) ? st.t + '|' + (st.a == null ? '' : st.a) : 'catalog|';
  go((st && st.t) ? st.t : 'catalog', st ? st.a : null);
});

/* ============================== tabs ============================== */
const TABS = ['catalog','collection','wishlist','stats','market','more'];
function go(tab, arg){
  navTrack(tab, arg);
  S.tab = tab;
  document.querySelectorAll('.nav-btn').forEach(b=>b.classList.toggle('active', b.dataset.tab===tab));
  window.scrollTo(0,0);
  if(tab==='catalog') renderCatalog();
  else if(tab==='collection') renderCollection();
  else if(tab==='wishlist') renderWishlist();
  else if(tab==='stats') renderStats();
  else if(tab==='market') renderMarket();
  else if(tab==='history') renderHistory();
  else if(tab==='histbrand') renderHistoryDetail(arg);
  else if(tab==='catdetail') renderCatDetail(arg);
  else if(tab==='more') renderMore();
  else if(tab==='detail') renderDetail(arg);
}
document.addEventListener('DOMContentLoaded', ()=>{
  document.querySelectorAll('.nav-btn').forEach(b=>b.addEventListener('click', ()=>go(b.dataset.tab)));
  $('#hdr-scan').addEventListener('click', openScanner);
  try{ history.replaceState({t:'catalog', a:null}, ''); NAV_LAST = 'catalog|'; }catch(e){}
  openDB().then(()=>{ go('catalog'); refreshMe().then(()=>{ if(ME) syncNow(true); }); }).catch(()=>{ $('#view').innerHTML='<div class="notice">IndexedDB is unavailable in this browser — the app cannot store your collection.</div>'; });
});
document.addEventListener('click', e=>{
  const t = e.target.closest('[data-go]');
  if(t){ go(t.dataset.go, t.dataset.arg||null); }
});

/* ============================== catalog view ============================== */
function renderCatalog(){
  const f = S.f, br = brands();
  const v = $('#view');
  v.innerHTML = `
    <div class="notice">📚 <b>${catalog().length.toLocaleString()} castings</b> across ${br.length} brands — sourced from collector wikis, growing every release. Tap a car for its full story — or browse the 🏷️ Market to buy and sell with other collectors.</div>
    <input id="f-q" class="search" placeholder="🔍 Search casting, series…" value="${esc(f.q)}">
    <button class="btn pri block" id="btn-vm" style="margin:0 0 10px">✨ Visual Match — ID a car from a photo</button>
    <div class="chips" id="f-brands">
      <button class="chip ${!f.brand?'on':''}" data-b="">All brands</button>
      ${br.map(b=>`<button class="chip ${f.brand===b?'on':''}" data-b="${esc(b)}">${esc(b)}</button>`).join('')}
    </div>
    <div class="row2">
      <select id="f-series"><option value="">All series</option>
        ${seriesFor(f.brand).map(s=>`<option ${f.series===s?'selected':''} value="${esc(s)}">${esc(s)}</option>`).join('')}</select>
      <select id="f-year"><option value="">All years</option>
        ${yearsFor(f.brand,f.series).map(y=>`<option ${String(f.year)===String(y)?'selected':''}>${y}</option>`).join('')}</select>
    </div>
    <div class="count-line" id="f-count"></div>
    <div class="grid" id="f-grid"></div>`;
  const apply = ()=>{
    const q = f.q.trim().toLowerCase();
    const list = catalog().filter(c =>
      (!f.brand || c.brand===f.brand) &&
      (!f.series || c.series===f.series) &&
      (!f.year || String(c.year)===String(f.year)) &&
      (!q || (c.name+' '+c.series+' '+c.brand+' '+(c.sku||'')).toLowerCase().includes(q)));
    const CAP = 300;
    const shown = list.slice(0, CAP);
    $('#f-count').textContent = list.length.toLocaleString() + ' casting' + (list.length===1?'':'s')
      + (list.length>CAP ? ` — showing first ${CAP}, refine your search` : '');
    $('#f-grid').innerHTML = shown.map(c=>`
      <div class="card" data-cat="${c.id}">
        <div class="cbrand">${esc(c.brand)}</div>
        ${catImgHTML(c)}
        <div class="cname">${esc(c.name)}</div>
        <div class="cmeta">${esc(c.series)}${c.debut && c.debut!=c.year ? ' · debut '+esc(c.debut) : ''}</div>
        <div class="cpills">
          ${c.year?`<span class="pill">${esc(c.year)}</span>`:''}
          ${c.color?`<span class="pill">${esc(c.color)}</span>`:''}
          ${c.col_no?`<span class="pill acc">#${esc(c.col_no)}</span>`:''}
          ${c.sku?`<span class="pill mono">${esc(c.sku)}</span>`:''}
        </div>
        ${c.upc?`<div class="cscale">UPC ${esc(c.upc)}</div>`:''}
        <div class="crow">
          <button class="btn pri sm" data-add="${c.id}">+ Garage</button>
          <button class="btn sec sm" data-wish="${c.id}">☆ Wish</button>
        </div>
      </div>`).join('') || '<div class="notice">No castings match those filters.</div>';
  };
  $('#f-q').addEventListener('input', e=>{ f.q=e.target.value; apply(); });
  $('#btn-vm').addEventListener('click', visualMatchFlow);
  $('#f-brands').addEventListener('click', e=>{
    const b=e.target.closest('[data-b]'); if(!b) return;
    f.brand=b.dataset.b; f.series=''; f.year='';
    document.querySelectorAll('#f-brands .chip').forEach(x=>x.classList.toggle('on', x===b));
    renderCatalogKeepQ();
  });
  $('#f-series').addEventListener('change', e=>{ f.series=e.target.value; f.year=''; renderCatalogKeepQ(); });
  $('#f-year').addEventListener('change', e=>{ f.year=e.target.value; apply(); });
  if(!v.dataset.catBound){ v.addEventListener('click', onCardButtons); v.dataset.catBound='1'; }
  apply();

  function renderCatalogKeepQ(){
    const q = f.q;
    renderCatalog();
    $('#f-q').value = q;
  }
}
function onCardButtons(e){
  const a = e.target.closest('[data-add]'), w = e.target.closest('[data-wish]');
  if(a){ addToCollection(a.dataset.add); }
  else if(w){ addToWishlist(w.dataset.wish); }
  else if(!e.target.closest('.mate-strip')){ const card = e.target.closest('[data-cat]'); if(card) go('catdetail', card.dataset.cat); }
}
async function addToCollection(cid, extra){
  const c = catById(cid); if(!c) return;
  const item = Object.assign({
    cid, brand:c.brand, name:c.name, series:c.series, year:c.year, scale:c.scale,
    qty:1, condition:'Loose – Mint', price:'', date:'', notes:'', upc:'', photos:[], addedAt:new Date().toISOString()
  }, extra||{});
  const id = await put('collection', item);
  toast('Added to your garage 🏠');
  return id;
}
async function addToWishlist(cid){
  const c = catById(cid); if(!c) return;
  const have = await all('wishlist');
  if(have.some(x=>x.cid===cid)){ toast('Already on your wishlist'); return; }
  await put('wishlist', {cid, addedAt:new Date().toISOString()});
  toast('Added to wishlist ⭐');
}

/* ============================== catalog detail view ============================== */
async function renderCatDetail(cid){
  const c = catById(cid);
  const v = $('#view');
  if(!c){ v.innerHTML='<div class="notice">That casting is gone.</div><button class="btn sec" data-go="catalog">← Catalog</button>'; return; }
  const [items, wish] = await Promise.all([all('collection'), all('wishlist')]);
  const owned = items.filter(i=>i.cid===cid).reduce((n,i)=>n+(+i.qty||1),0);
  const wished = wish.some(w=>w.cid===cid);
  const hIx = (window.DC_HISTORY||[]).findIndex(h=>h.brand===c.brand);
  const h = hIx>=0 ? window.DC_HISTORY[hIx] : null;
  const matesAll = catalog().filter(x=>x.id!==cid && x.brand===c.brand && x.series===c.series);
  const mates = matesAll.slice(0,24);
  v.innerHTML = `
    <button class="btn ghost sm" data-go="catalog">← Catalog</button>
    <div style="height:10px"></div>
    <div class="cd-top">${catImgHTML(c, true)}
    <div class="cd-main">
    <h2 style="font-size:27px;line-height:1.12;margin:12px 0 4px">${esc(c.name)}</h2>
    <div><span class="badge brand">${esc(c.brand)}</span></div>
    <div class="mut small" style="margin-top:6px">${esc(c.series)} · ${c.year||'—'} · ${esc(c.scale)}${c.debut && c.debut!=c.year ? ' · debut '+esc(c.debut) : ''}</div>
    ${(c.sku||c.col_no||c.color||c.base||c.wheels||c.tampo||c.window||c.interior||c.notes||c.country)?`
    <div class="spec-grid">
      ${c.year?`<div class="spec"><span>Release Year</span><b>${esc(c.year)}</b></div>`:''}
      ${c.sku?`<div class="spec"><span>SKU / Toy #</span><b>${esc(c.sku)}</b></div>`:''}
      ${c.col_no?`<div class="spec"><span>Series Index</span><b>${esc(c.col_no)}</b></div>`:''}
      ${c.wiki_series?`<div class="spec"><span>Series</span><b>${esc(c.wiki_series)}</b></div>`:''}
      ${c.color?`<div class="spec"><span>Body Color</span><b>${esc(c.color)}</b></div>`:''}
      ${c.baseColor?`<div class="spec"><span>Base Color</span><b>${esc(c.baseColor)}</b></div>`:''}
      ${c.baseMaterial?`<div class="spec"><span>Base Material</span><b>${esc(c.baseMaterial)}</b></div>`:''}
      ${(!c.baseColor && c.base)?`<div class="spec"><span>Base</span><b>${esc(c.base)}</b></div>`:''}
      ${c.window?`<div class="spec"><span>Window Color</span><b>${esc(c.window)}</b></div>`:''}
      ${c.interior?`<div class="spec"><span>Interior Color</span><b>${esc(c.interior)}</b></div>`:''}
      ${c.wheels?`<div class="spec"><span>Wheel Type</span><b>${esc(c.wheels)}</b></div>`:''}
      ${c.country?`<div class="spec"><span>Country of Origin</span><b>${esc(c.country)}</b></div>`:''}
      ${c.tampo?`<div class="spec wide"><span>Tampo</span><b>${esc(c.tampo)}</b></div>`:''}
      ${c.notes?`<div class="spec wide"><span>Variation notes</span><b>${esc(c.notes)}</b></div>`:''}
    </div>`:''}
    ${owned?`<div class="notice" style="margin-top:10px">🏠 In your garage × ${owned}</div>`:''}
    <div class="row2" style="margin-top:10px">
      <button class="btn pri" id="cd-add" style="flex:1">+ Garage</button>
      <button class="btn sec" id="cd-wish" style="flex:1">${wished?'★ Wished':'☆ Wish'}</button>
    </div>
    </div></div>
    <div class="sec-title">About this casting</div>
    <div class="form small" style="line-height:1.55">
      ${c.debut?`<div style="margin-bottom:8px">🎂 <b>Debut:</b> first released in ${esc(c.debut)}.</div>`:''}
      ${h?`<div>${esc(h.story.split('. ').slice(0,3).join('. '))}.</div>
      <div style="margin-top:8px"><button class="btn ghost sm" data-go="histbrand" data-arg="${hIx}">📚 Full ${esc(h.brand)} history →</button></div>`
      :'<div class="mut">No history notes yet for this brand.</div>'}
      <div class="small mut" style="margin-top:8px">${c.imgKind==='casting'?'Catalog photo: this casting (release-specific photo still being sourced). ':'Catalog photo: community wiki. '}Your own garage photos always take precedence in the Garage tab.</div>
    </div>
    ${mates.length?`<div class="sec-title">Other variations (${matesAll.length})</div>
    <div class="mate-strip">${mates.map(m=>`
      <div class="mate" data-cat="${m.id}">${catImgHTML(m)}<div class="mn">${esc([m.year, m.color].filter(Boolean).join(' · ') || m.name)}</div></div>`).join('')}</div>`:''}
    <div style="height:24px"></div>`;
  $('#cd-add').addEventListener('click', async ()=>{ await addToCollection(cid); renderCatDetail(cid); });
  $('#cd-wish').addEventListener('click', async ()=>{
    const wl = await all('wishlist');
    if(wl.some(w=>w.cid===cid)){ if(confirm('Remove from wishlist?')) await del('wishlist', cid); }
    else await addToWishlist(cid);
    renderCatDetail(cid);
  });
  const strip = v.querySelector('.mate-strip');
  if(strip) strip.addEventListener('click', e=>{
    const m = e.target.closest('[data-cat]'); if(m) go('catdetail', m.dataset.cat);
  });
}

/* ============================== collection view ============================== */
const CONDITIONS = ['Carded – Mint','Carded – Near Mint','Carded – Good','Loose – Mint','Loose – Excellent','Loose – Played','Custom / Repaint','Other'];
async function renderCollection(){
  const items = await all('collection');
  const pieces = items.reduce((n,i)=>n+(+i.qty||1),0);
  const gf = S.g;
  const v = $('#view');
  v.innerHTML = `
    <div class="stat-tiles">
      <div class="tile"><div class="tv" id="g-pieces">${pieces}</div><div class="tl">pieces</div></div>
      <div class="tile"><div class="tv">${items.length}</div><div class="tl">unique castings</div></div>
    </div>
    <div class="sec-title">My garage</div>
    <div class="notice">Tap a car to edit it, add photos, or scan its barcode. <b>+ Custom</b> adds a car not in the catalog yet.</div>
    <button class="btn sec block" id="btn-custom">＋ Add custom car (not in catalog)</button>
    <div style="height:10px"></div>
    <input id="g-q" class="search" placeholder="🔍 Search your garage…" value="${esc(gf.q)}">
    <div class="row2" style="margin-bottom:10px">
      <select id="g-sort" aria-label="Sort garage">
        <option value="recent" ${gf.sort==='recent'?'selected':''}>Recently added</option>
        <option value="name" ${gf.sort==='name'?'selected':''}>Name A–Z</option>
        <option value="brand" ${gf.sort==='brand'?'selected':''}>Brand</option>
        <option value="year" ${gf.sort==='year'?'selected':''}>Year — newest</option>
      </select>
    </div>
    <div id="g-list"></div>
    <button class="btn pri block" id="btn-scan2">📷 Scan a barcode</button>
    <button class="btn sec block" id="btn-vm2">✨ Visual Match — ID a car from a photo</button>`;
  const apply = ()=>{
    const q = gf.q.trim().toLowerCase();
    const list = items.filter(it=> !q || (it.name+' '+it.brand+' '+it.series).toLowerCase().includes(q));
    if(gf.sort==='name') list.sort((a,b)=>(a.name||'').localeCompare(b.name||''));
    else if(gf.sort==='brand') list.sort((a,b)=>(a.brand||'').localeCompare(b.brand||'') || (a.name||'').localeCompare(b.name||''));
    else if(gf.sort==='year') list.sort((a,b)=>(parseInt(b.year,10)||0)-(parseInt(a.year,10)||0));
    else list.sort((a,b)=>(b.addedAt||'').localeCompare(a.addedAt||''));
    $('#g-list').innerHTML = list.length
      ? `<div class="g-grid">${list.map(gCardHTML).join('')}</div>`
      : (items.length
          ? '<div class="notice">No cars match your search.</div>'
          : '<div class="notice">Your garage is empty. Add cars from the Catalog tab 📦</div>');
  };
  apply();
  $('#btn-scan2').addEventListener('click', openScanner);
  $('#btn-vm2').addEventListener('click', visualMatchFlow);
  $('#btn-custom').addEventListener('click', openCustomAdd);
  $('#g-q').addEventListener('input', e=>{ gf.q=e.target.value; apply(); });
  $('#g-sort').addEventListener('change', e=>{ gf.sort=e.target.value; apply(); });
  $('#g-list').addEventListener('click', async e=>{
    const step = e.target.closest('[data-dec],[data-inc]');
    if(step){
      const id = +(step.dataset.dec||step.dataset.inc);
      const it = items.find(x=>x.id===id); if(!it) return;
      const next = Math.max(1, (+it.qty||1) + (step.dataset.inc?1:-1));
      if(next===(+it.qty||1)) return;
      it.qty = next;
      await put('collection', it);
      const card = step.closest('[data-g]');
      const qv = card && card.querySelector('[data-qtyval]'); if(qv) qv.textContent = next;
      const pv = $('#g-pieces'); if(pv) pv.textContent = items.reduce((n,i)=>n+(+i.qty||1),0);
      return;
    }
    const card = e.target.closest('[data-g]'); if(card) go('detail', +card.dataset.g);
  });
}
/* Garage card photo, in priority order: the owner's own photo of the car,
   then the catalog photo of the exact release the item came from (lazy-loaded
   through the same proxy/queue machinery as the catalog), and only then the
   emoji placeholder. Custom cars (no cid) skip the catalog step. */
function gPhotoHTML(it){
  if(it.photos && it.photos[0]) return `<img src="${it.photos[0]}" alt="">`;
  const c = it.cid ? catById(it.cid) : null;
  if(c && c.img){
    return `<img data-src="${imgProxy(c.img)}" src="${IMG_PIXEL}" alt="${esc(it.name)}" data-ph="${esc(brandInitial(c))}" data-phcls="g-well-ph" onload="__chasiqImgOk()" onerror="__chasiqImgErr(this)">`;
  }
  return `<div class="g-well-ph" aria-hidden="true">🚗</div>`;
}
function gCardHTML(it){
  return `<div class="g-card" data-g="${it.id}">
    <div class="g-well">${gPhotoHTML(it)}</div>
    <div class="g-body">
      <div class="g-name">${esc(it.name)}</div>
      <div class="g-meta">${esc(it.brand)} · ${esc(it.year)}</div>
      ${it.series?`<div class="cpills"><span class="pill">${esc(it.series)}</span></div>`:''}
      <div class="g-cond">${esc(it.condition||'')}</div>
      <div class="g-stepper">
        <button class="g-step" data-dec="${it.id}" aria-label="One less">−</button>
        <span class="g-qty" data-qtyval>${esc(+it.qty||1)}</span>
        <button class="g-step" data-inc="${it.id}" aria-label="One more">+</button>
      </div>
    </div>
  </div>`;
}
function openCustomAdd(prefill){
  const br = brands();
  prefill = prefill||{};
  const veil = modal(`<h3>＋ ${prefill.ai?'Confirm identified car':'Custom car'}</h3>
    ${prefill.ai?'<div class="small mut" style="margin-bottom:8px">✨ Pre-filled from the AI identification. Review everything before saving — the AI can be wrong.</div>':''}
    <div class="form">
      <div class="frow"><label>Brand</label><select id="ca-brand">${br.map(b=>`<option ${prefill.brand===b?'selected':''}>${esc(b)}</option>`).join('')}<option ${!prefill.brand||prefill.brand==='Other'?'selected':''}>Other</option></select></div>
      <div class="frow"><label>Name *</label><input id="ca-name" placeholder="e.g. Custom '69 Camaro" value="${esc(prefill.name||'')}"></div>
      <div class="f2">
        <div class="frow"><label>Series</label><input id="ca-series" placeholder="e.g. Mainline" value="${esc(prefill.series||'')}"></div>
        <div class="frow"><label>Year</label><input id="ca-year" inputmode="numeric" placeholder="2024" value="${esc(prefill.year||'')}"></div>
      </div>
      <div class="frow"><label>Scale</label><input id="ca-scale" value="${esc(prefill.scale||'1:64')}"></div>
      <button class="btn pri block" id="ca-save">Add to garage</button>
      <button class="btn ghost block" id="ca-cancel">Cancel</button>
    </div>`);
  veil.querySelector('#ca-cancel').onclick = closeModal;
  veil.querySelector('#ca-save').onclick = async ()=>{
    const name = veil.querySelector('#ca-name').value.trim();
    if(!name){ toast('Give the car a name'); return; }
    await put('collection', {
      cid:prefill.cid||null,
      brand:veil.querySelector('#ca-brand').value, name,
      series:veil.querySelector('#ca-series').value.trim()||'Custom',
      year:veil.querySelector('#ca-year').value.trim()||'—',
      scale:veil.querySelector('#ca-scale').value.trim()||'1:64',
      qty:1, condition:'Loose – Mint', price:'', date:'',
      notes:prefill.notes||'', upc:'', photos:prefill.photo?[prefill.photo]:[],
      addedAt:new Date().toISOString(), custom:!prefill.cid, aiIdentified:!!prefill.ai
    });
    closeModal(); toast('Added to your garage 🏠'); renderCollection();
  };
}

/* ============================== detail view ============================== */
async function renderDetail(id){
  const items = await all('collection');
  const it = items.find(x=>x.id===id);
  const v = $('#view');
  if(!it){ v.innerHTML='<div class="notice">That car is gone.</div><button class="btn sec" data-go="collection">← Back</button>'; return; }
  const apiKey = await kvGet('ebayKey');
  const ph = (it.photos&&it.photos[0]) ? `<img class="big" src="${it.photos[0]}" alt="">` : `<div class="big g-thumb ph">🚗</div>`;
  v.innerHTML = `
    <button class="btn ghost sm" data-go="collection">← Garage</button>
    <div style="height:10px"></div>
    <div class="detail-head">${ph}
      <div><h2 style="font-size:18px">${esc(it.name)}</h2>
      <div class="mut small">${esc(it.brand)} · ${esc(it.series)} · ${esc(it.year)} · ${esc(it.scale)}</div>
      ${it.upc?`<div class="small mut">UPC ${esc(it.upc)}</div>`:''}</div>
    </div>

    <div class="sec-title">Photos</div>
    <div class="photos" id="d-photos">
      ${(it.photos||[]).map((p,i)=>`<img src="${p}" data-ph="${i}" alt="photo ${i+1}">`).join('')}
      <button class="photo-add" id="d-addphoto" title="Add photo">＋</button>
    </div>
    <button class="btn sec block" id="d-identify">✨ Identify from photo</button>

    <div class="sec-title">Details</div>
    <div class="form">
      <div class="f2">
        <div class="frow"><label>Quantity</label><input id="d-qty" type="number" min="1" value="${esc(it.qty||1)}"></div>
        <div class="frow"><label>Condition</label><select id="d-cond">${CONDITIONS.map(c=>`<option ${it.condition===c?'selected':''}>${c}</option>`).join('')}</select></div>
      </div>
      <div class="f2">
        <div class="frow"><label>Paid ($)</label><input id="d-price" inputmode="decimal" value="${esc(it.price||'')}" placeholder="0.00"></div>
        <div class="frow"><label>Date acquired</label><input id="d-date" type="date" value="${esc(it.date||'')}"></div>
      </div>
      <div class="frow"><label>Notes</label><textarea id="d-notes" placeholder="Where you found it, variant details…">${esc(it.notes||'')}</textarea></div>
      <div class="frow"><label>UPC / barcode</label><input id="d-upc" value="${esc(it.upc||'')}" placeholder="Scan or type"></div>
      <div class="row2">
        <button class="btn pri" id="d-save" style="flex:1">💾 Save</button>
        <button class="btn danger" id="d-del">🗑</button>
      </div>
    </div>

    <div class="sec-title">Market value <span class="badge soon">soon</span></div>
    <div class="stub-box"><span class="big">💹</span>
      ${apiKey
        ? 'eBay API key saved on this device. Live sold-price lookup is still being built — your key is stored locally and nothing is sent anywhere yet.'
        : 'Live sold-listing values need an eBay API key. Add one under More → Market values — no fake prices will ever be shown.'}
    </div>

    <div style="height:24px"></div>`;
  $('#d-addphoto').addEventListener('click', ()=>pickPhoto(async dataUrl=>{
    it.photos = (it.photos||[]).concat([dataUrl]);
    await put('collection', it); toast('Photo added 📸'); renderDetail(id);
  }));
  $('#d-photos').addEventListener('click', async e=>{
    const im = e.target.closest('[data-ph]'); if(!im) return;
    if(!confirm('Delete this photo?')) return;
    it.photos.splice(+im.dataset.ph,1); await put('collection', it); renderDetail(id);
  });
  $('#d-identify').addEventListener('click', ()=>identifyCarFlow(it));
  $('#d-save').addEventListener('click', async ()=>{
    it.qty = Math.max(1, +$('#d-qty').value||1);
    it.condition = $('#d-cond').value;
    it.price = $('#d-price').value.trim();
    it.date = $('#d-date').value;
    it.notes = $('#d-notes').value.trim();
    it.upc = $('#d-upc').value.trim();
    await put('collection', it); toast('Saved 💾');
  });
  $('#d-del').addEventListener('click', async ()=>{
    if(!confirm('Remove this car from your garage?')) return;
    await del('collection', it.id); toast('Removed'); go('collection');
  });
}

/* ============================== barcode scanner ============================== */
async function openScanner(){
  const supported = ('BarcodeDetector' in window);
  const veil = modal(`<h3>📷 Barcode scanner</h3>
    ${supported
      ? '<video id="scan-video" class="scan-video" playsinline muted></video><div class="scan-code" id="scan-code">point at a UPC…</div>'
      : '<div class="stub-box"><span class="big">🚫</span>This browser does not support on-device barcode detection.<br>Type the UPC into the car\'s detail page instead.</div>'}
    <div id="scan-actions" class="hidden">
      <button class="btn pri block" id="scan-use">Use this code</button>
    </div>
    <button class="btn ghost block" id="scan-close">Close</button>`);
  let scanned = null;
  veil.querySelector('#scan-close').onclick = stopScanner;
  async function stopScanner(){ 
    if(S.scanRAF) cancelAnimationFrame(S.scanRAF); S.scanRAF=0;
    if(S.scanStream){ S.scanStream.getTracks().forEach(t=>t.stop()); S.scanStream=null; }
    closeModal();
  }
  veil.querySelector('#scan-use').onclick = async ()=>{
    await stopScanner();
    if(scanned) afterScan(scanned);
  };
  if(!supported) return;
  try{
    const stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'}, audio:false});
    S.scanStream = stream;
    const video = veil.querySelector('#scan-video');
    video.srcObject = stream; await video.play();
    const det = new BarcodeDetector({formats:['ean_13','upc_a','upc_e','ean_8','code_128']});
    const loop = async ()=>{
      if(!S.scanStream) return;
      try{
        const codes = await det.detect(video);
        if(codes && codes.length){
          scanned = codes[0].rawValue;
          veil.querySelector('#scan-code').textContent = scanned;
          veil.querySelector('#scan-actions').classList.remove('hidden');
          if(navigator.vibrate) navigator.vibrate(60);
          return; // freeze on first hit
        }
      }catch(e){/* keep trying */}
      S.scanRAF = requestAnimationFrame(loop);
    };
    loop();
  }catch(e){
    veil.querySelector('#scan-code').textContent = 'camera unavailable: ' + e.name;
  }
  async function afterScan(code){
    const items = await all('collection');
    const hit = items.find(i=>i.upc===code);
    if(hit){ toast('Already in your garage ✅'); go('detail', hit.id); return; }
    const veil2 = modal(`<h3>Barcode: ${esc(code)}</h3>
      <div class="notice">Most Hot Wheels barcodes are <b>assortment codes</b> — one code is shared by many different castings in a case — and almost no catalog entry carries a UPC yet. So a barcode alone can't pick the specific car (and we won't guess). Match it from a photo instead, or pick the casting below.</div>
      <button class="btn pri block" id="sc-vm">✨ Visually match this car instead</button>
      <input id="sc-q" class="search" placeholder="🔍 Search the catalog…">
      <div id="sc-list" style="max-height:40vh;overflow-y:auto"></div>
      <button class="btn ghost block" id="sc-custom">＋ Add as custom car with this UPC</button>
      <button class="btn sec block" id="sc-cancel">Cancel</button>`);
    const paint = q=>{
      const list = catalog().filter(c=>!q||(c.name+' '+c.series+' '+c.brand+' '+(c.sku||'')).toLowerCase().includes(q.toLowerCase())).slice(0,30);
      veil2.querySelector('#sc-list').innerHTML = list.map(c=>
        `<div class="g-item" data-sc="${c.id}">${thumbHTML(c)}<div class="g-info"><div class="n">${esc(c.name)}</div><div class="m">${esc(c.brand)} · ${esc(c.series)}</div></div></div>`).join('')
        || '<div class="notice">No matches.</div>';
    };
    veil2.querySelector('#sc-q').addEventListener('input', e=>paint(e.target.value));
    paint('');
    veil2.querySelector('#sc-list').addEventListener('click', async e=>{
      const g=e.target.closest('[data-sc]'); if(!g) return;
      const id = await addToCollection(g.dataset.sc, {upc:code});
      closeModal(); go('detail', id);
    });
    veil2.querySelector('#sc-cancel').onclick = closeModal;
    veil2.querySelector('#sc-vm').onclick = ()=>{ closeModal(); visualMatchFlow(); };
    veil2.querySelector('#sc-custom').onclick = async ()=>{
      const id = await put('collection', {cid:null, brand:'', name:'Scanned item', series:'', year:'', scale:'1:64',
        qty:1, condition:'Carded – Mint', price:'', date:'', notes:'', upc:code, photos:[], addedAt:new Date().toISOString(), custom:true});
      closeModal(); go('detail', id);
    };
  }
}

/* ============================== wishlist + series completion ============================== */
async function renderWishlist(){
  const [wish, items] = await Promise.all([all('wishlist'), all('collection')]);
  const ownedCids = new Set(items.map(i=>i.cid).filter(Boolean));
  const groups = seriesGroups().map(g=>{
    const owned = g.items.filter(c=>ownedCids.has(c.id)).length;
    return Object.assign({}, g, {owned, total:g.items.length});
  }).filter(g=>g.owned>0 || wish.some(w=>g.items.some(c=>c.id===w.cid)));
  groups.sort((a,b)=> (b.owned/b.total) - (a.owned/a.total));
  const v = $('#view');
  v.innerHTML = `
    <div class="sec-title">Series completion <span class="badge live">live</span></div>
    <div class="notice">Progress across the starter catalog. As the catalog grows, so does your hunt list. 🎯</div>
    <div id="prog-list">${groups.map(g=>`
      <div class="prog ${g.owned===g.total?'done':''}">
        <div class="ph"><b>${esc(g.series)}</b><span class="mut">${esc(g.brand)}</span></div>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.round(g.owned/g.total*100)}%"></div></div>
        <div class="ph" style="margin:6px 0 0"><span>${g.owned===g.total?'✅ Complete!':`You own ${g.owned} of ${g.total}`}</span><span class="mut">${g.total-g.owned} to hunt</span></div>
      </div>`).join('') || '<div class="notice">Add cars to your garage or wishlist and series progress will appear here.</div>'}</div>
    <div class="sec-title">Wishlist (${wish.length})</div>
    <div id="w-list">${wish.map(w=>{
      const c = catById(w.cid); if(!c) return '';
      return `<div class="g-item" data-w="${esc(w.cid)}">${thumbHTML(c,'⭐')}
        <div class="g-info"><div class="n">${esc(c.name)}</div><div class="m">${esc(c.brand)} · ${esc(c.series)} · ${esc(c.year)}</div></div>
        <button class="btn pri sm" data-wa="${esc(w.cid)}">+ Garage</button></div>`;
    }).join('') || '<div class="notice">Nothing on the wishlist yet. Tap ☆ on any catalog car.</div>'}</div>`;
  $('#w-list').addEventListener('click', async e=>{
    const add = e.target.closest('[data-wa]');
    if(add){ e.stopPropagation(); await del('wishlist', add.dataset.wa); await addToCollection(add.dataset.wa); renderWishlist(); return; }
    const row = e.target.closest('[data-w]');
    if(row){
      if(confirm('Remove from wishlist?')){ await del('wishlist', row.dataset.w); renderWishlist(); }
    }
  });
}

/* ============================== account & cloud ============================== */
const API = 'https://chasiq-api.onrender.com';
let ME = null;              // public user object when signed in
let SYNCING = false;
const getToken = ()=> localStorage.getItem('dcToken') || '';
async function api(path, method, body){
  const r = await fetch(API + path, { method: method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(getToken() ? { Authorization: 'Bearer ' + getToken() } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(j.detail || ('HTTP ' + r.status));
  return j;
}
async function refreshMe(){
  if(!getToken()){ ME = null; return null; }
  try{ ME = (await api('/me')).user; }
  catch(e){ ME = null; localStorage.removeItem('dcToken'); }
  return ME;
}
async function collectLocal(){ return { collection: await all('collection'), wishlist: await all('wishlist') }; }
function clearStore(store){ return new Promise((res, rej)=>{ const r = tx(store, 'readwrite').clear(); r.onsuccess = ()=>res(); r.onerror = ()=>rej(r.error); }); }
async function applyCloud(d){
  SYNCING = true;
  try{
    await clearStore('collection'); for(const it of (d.collection || [])) await _put('collection', it);
    await clearStore('wishlist'); for(const w of (d.wishlist || [])) await _put('wishlist', w);
  } finally { SYNCING = false; }
}
/* v1 merge: union by local record id, local copy wins. Built for a primary
   single device; true multi-device conflict resolution comes later. */
async function syncNow(silent){
  if(!ME) return false;
  try{
    const remote = await api('/me/data');
    const local = await collectLocal();
    if(!remote.data){
      await api('/me/data', 'PUT', { data: local });
      if(!silent) toast('Garage backed up to the cloud ☁️');
      return true;
    }
    const byId = new Map(); (remote.data.collection || []).forEach(it=>byId.set(it.id, it)); (local.collection || []).forEach(it=>byId.set(it.id, it));
    const wBy = new Map(); (remote.data.wishlist || []).forEach(w=>wBy.set(w.cid, w)); (local.wishlist || []).forEach(w=>wBy.set(w.cid, w));
    const merged = { collection: [...byId.values()], wishlist: [...wBy.values()] };
    await applyCloud(merged);
    await api('/me/data', 'PUT', { data: merged });
    if(!silent) toast('Synced ☁️');
    return true;
  }catch(err){ if(!silent) toast(err.message || 'Sync failed'); return false; }
}
let syncTimer = null;
function scheduleSync(){ if(!ME || SYNCING) return; clearTimeout(syncTimer); syncTimer = setTimeout(()=>syncNow(true), 2500); }
const _put = put, _del = del;
put = function(store, val){ const p = _put(store, val); if(store === 'collection' || store === 'wishlist') p.then(()=>scheduleSync(), ()=>{}); return p; };
del = function(store, key){ const p = _del(store, key); if(store === 'collection' || store === 'wishlist') p.then(()=>scheduleSync(), ()=>{}); return p; };

function accountHTML(){
  if(ME){
    const planName = ME.plan === 'admin' ? 'Admin' : ME.plan === 'premium' ? 'Premium' : 'Free';
    return `<div class="sec-title">👤 Account</div>
    <div class="form">
      <div class="kv"><span class="k">Signed in as</span><b>${esc(ME.name || ME.email)}</b></div>
      <div class="kv"><span class="k">Email</span><span>${esc(ME.email)}</span></div>
      <div class="kv"><span class="k">Plan</span><span class="badge ${ME.plan === 'free' ? 'soon' : 'live'}">${planName}</span></div>
      <div class="kv"><span class="k">Cloud sync</span><span>${ME.plan === 'free' ? 'Up to ' + ME.limits.garage + ' garage cars' : 'Unlimited'}</span></div>
      <div class="kv"><span class="k">Selling</span><span>${ME.plan === 'admin' ? 'Enabled — fee-free (admin)' : ME.limits.canSell ? 'Enabled' : 'Paid plan feature'}</span></div>
      ${ME.plan === 'admin' ? '<div class="small mut" style="margin-top:6px">Admin account: no plan fees, no sales fees, unlimited everything.</div>' : ''}
      ${ME.plan === 'free' ? '<div class="small mut" style="margin-top:6px">The $0.99/mo plan (unlimited sync + selling) opens with the store launch.</div>' : ''}
      <div class="row2" style="margin-top:10px">
        <button class="btn sec" data-acct="sync">☁️ Sync now</button>
        <button class="btn ghost" data-acct="signout">Sign out</button>
      </div>
      <div class="small mut" id="acct-status" style="margin-top:8px"></div>
    </div>`;
  }
  return `<div class="sec-title">👤 Account</div>
  <div class="form">
    <div class="small mut" style="margin-bottom:8px">Sign in to sync your garage to the cloud and buy &amp; sell in the Marketplace. New here? Create an account — it's free.</div>
    <div class="frow"><label>Display name (shown when you sell)</label><input id="acct-name" class="inp" type="text" autocomplete="name" placeholder="e.g. Dixie Diecast"></div>
    <div class="frow"><label>Email</label><input id="acct-email" class="inp" type="email" autocomplete="email" placeholder="you@example.com"></div>
    <div class="frow"><label>Password</label><input id="acct-pass" class="inp" type="password" autocomplete="current-password" placeholder="6+ characters"></div>
    <div class="row2">
      <button class="btn pri" data-acct="signin">Sign in</button>
      <button class="btn sec" data-acct="register">Create account</button>
    </div>
    <div class="small mut" id="acct-status" style="margin-top:8px"></div>
  </div>`;
}
document.addEventListener('click', async e=>{
  const b = e.target.closest('[data-acct]'); if(!b) return;
  const status = m => { const s = $('#acct-status'); if(s) s.textContent = m; };
  try{
    if(b.dataset.acct === 'signout'){
      localStorage.removeItem('dcToken'); ME = null; toast('Signed out');
      if(S.tab === 'more') renderMore(); if(S.tab === 'market') renderMarket();
      return;
    }
    if(b.dataset.acct === 'sync'){ status('Syncing…'); const ok = await syncNow(false); status(ok ? 'Synced ✓' : 'Sync did not complete'); return; }
    const email = ($('#acct-email') || {}).value || '', password = ($('#acct-pass') || {}).value || '';
    if(b.dataset.acct === 'signin' || b.dataset.acct === 'register'){
      status('One moment…');
      const j = await api(b.dataset.acct === 'signin' ? '/auth/login' : '/auth/register', 'POST',
        { email, password, name: ($('#acct-name') || {}).value || '' });
      localStorage.setItem('dcToken', j.token); ME = j.user;
      toast(b.dataset.acct === 'signin' ? 'Welcome back 👋' : 'Account created 🎉');
      await syncNow(true);
      if(S.tab === 'more') renderMore(); if(S.tab === 'market') renderMarket();
    }
  }catch(err){ status(err.message || 'Something went wrong'); toast(err.message || 'Error'); }
});

/* ============================== marketplace ==============================
   Phase 1 (local): listings are created from the user's own Garage and
   stored on-device. Collector accounts + membership (sign-up, monthly fee)
   will open listings to all users later — no fake listings, ever. */
const LIST_KEY = 'dcListingsV1';
const getListings = ()=>{ try{ return JSON.parse(localStorage.getItem(LIST_KEY))||[]; }catch(e){ return []; } };
const saveListings = l => { try{ localStorage.setItem(LIST_KEY, JSON.stringify(l)); }catch(e){ toast('Storage full — listing not saved'); } };
const MK_CONDS = ['Mint in package','Loose — mint','Loose — good','Loose — played with','Project / damaged'];
let MK = { brand:'All', mode:'browse', gid:null, q:'' };

function mkThumbHTML(l){
  if(l.photo) return `<img class="g-thumb" src="${l.photo}" alt="">`;
  return thumbHTML({img:l.img||''}, '🚗');
}
function mkCardHTML(l){
  return `<div class="g-item" data-mk="${l.lid}">${mkThumbHTML(l)}
    <div class="g-info"><div class="n">${esc(l.name)}</div>
      <div class="m">${esc(l.brand)} · ${esc(l.series||'')} · ${esc(l.year||'')}</div>
      <div class="m mut">${esc(l.cond)}${l.qty>1?` · ×${l.qty}`:''}${l.note?` · ${esc(l.note)}`:''}</div>
      <div class="m"><b>$${(+l.price||0).toFixed(2)}</b> <span class="badge">Your listing</span></div></div>
    <div style="display:flex;flex-direction:column;gap:6px">
      <button class="btn pri sm" data-mk-sold="${l.lid}">Mark sold</button>
      <button class="btn ghost sm" data-mk-del="${l.lid}">Remove</button>
    </div></div>`;
}
async function renderMarket(){
  if(MK.mode==='pick') return renderMarketPick();
  if(MK.mode==='form') return renderMarketForm();
  if(ME) return renderMarketCloud();
  const v = $('#view');
  const listings = getListings();
  const brs = brands();
  const counts = {}; listings.forEach(l=>counts[l.brand]=(counts[l.brand]||0)+1);
  const shown = MK.brand==='All' ? listings : listings.filter(l=>l.brand===MK.brand);
  const sections = (MK.brand==='All' ? brs : [MK.brand])
    .map(b=>({b, items: shown.filter(l=>l.brand===b)})).filter(s=>s.items.length);
  v.innerHTML = `
    <div class="sec-title">🏷️ Marketplace</div>
    <div class="notice">Buy & sell with other collectors, organised by manufacturer. <b>Sign in from the More tab</b> to see live listings from everyone — listings you create while signed out are saved on this device only.</div>
    <button class="btn pri block" id="mk-sell">＋ Sell an item from your Garage</button>
    <div style="height:10px"></div>
    <div class="chip-row">
      <button class="chip ${MK.brand==='All'?'on':''}" data-mkb="All">All (${listings.length})</button>
      ${brs.map(b=>`<button class="chip ${MK.brand===b?'on':''}" data-mkb="${esc(b)}">${esc(b)} (${counts[b]||0})</button>`).join('')}
    </div>
    <div id="mk-list">${sections.map(s=>`<div class="sec-title">${esc(s.b)} (${s.items.length})</div>${s.items.map(mkCardHTML).join('')}`).join('')
      || '<div class="notice">No listings here yet. Tap <b>Sell an item</b> to post the first one — listings from other collectors will appear here once membership accounts launch.</div>'}</div>`;
  v.querySelectorAll('img[data-src]').forEach(i=>imgIO && imgIO.observe(i));
  $('#mk-sell').addEventListener('click', ()=>{ MK.mode='pick'; renderMarket(); });
  v.querySelectorAll('[data-mkb]').forEach(b=>b.addEventListener('click', ()=>{ MK.brand=b.dataset.mkb; renderMarket(); }));
  $('#mk-list').addEventListener('click', async e=>{
    const sold = e.target.closest('[data-mk-sold]');
    if(sold){ e.stopPropagation();
      const l = getListings().find(x=>x.lid===sold.dataset.mkSold); if(!l) return;
      if(!confirm(`Mark "${l.name}" as sold for $${(+l.price||0).toFixed(2)}?`)) return;
      saveListings(getListings().filter(x=>x.lid!==l.lid));
      if(l.gid!=null){
        const it = (await all('collection')).find(i=>i.id===l.gid);
        if(it){ const left = (+it.qty||1) - (+l.qty||1);
          if(left>0){ it.qty = left; await put('collection', it); } else { await del('collection', it.id); } }
      }
      toast('Sold 🎉 Garage updated'); renderMarket(); return; }
    const delB = e.target.closest('[data-mk-del]');
    if(delB){ e.stopPropagation();
      if(confirm('Remove this listing?')){ saveListings(getListings().filter(x=>x.lid!==delB.dataset.mkDel)); renderMarket(); } return; }
    const row = e.target.closest('[data-mk]');
    if(row){ const l = getListings().find(x=>x.lid===row.dataset.mk); if(l && l.cid) go('catdetail', l.cid); }
  });
}
function mkCloudCardHTML(l){
  const mine = l.seller_id === ME.id;
  return `<div class="g-item" data-mk="${l.lid}">${thumbHTML({img:l.img||''}, '🚗')}
    <div class="g-info"><div class="n">${esc(l.name)}</div>
      <div class="m">${esc(l.brand)} · ${esc(l.series||'')} · ${esc(l.year||'')}</div>
      <div class="m mut">${esc(l.cond||'')}${l.qty>1?` · ×${l.qty}`:''}${l.note?` · ${esc(l.note)}`:''}</div>
      <div class="m"><b>$${(+l.price||0).toFixed(2)}</b> <span class="mut">from ${esc(l.seller_name||'a collector')}</span></div></div>
    ${mine?`<button class="btn ghost sm" data-mk-del="${l.lid}">Remove</button>`:`<button class="btn pri sm" data-mk-buy="${l.lid}">Buy</button>`}
  </div>`;
}
function orderRowHTML(o){
  return `<div class="g-item"><div class="g-info"><div class="n">${esc(o.listing_name||'Listing')}</div>
    <div class="m">${o.side==='sale'?'You sold':'You bought'} · $${(+o.price||0).toFixed(2)}${o.side==='sale'&&+o.fee>0?` · fee $${(+o.fee).toFixed(2)}`:''} · ${esc(o.status)}</div></div>
    ${o.side==='sale'&&o.status==='reserved'?`<button class="btn pri sm" data-ord-complete="${o.id}">Complete sale</button>`:''}</div>`;
}
async function renderMarketCloud(){
  const v = $('#view');
  v.innerHTML = `<div class="sec-title">🏷️ Marketplace</div><div class="notice">Loading listings…</div>`;
  let listings = [], orders = {bought:[], sold:[]};
  try{ listings = (await api('/listings')).listings || []; }
  catch(e){ v.innerHTML = `<div class="sec-title">🏷️ Marketplace</div><div class="notice">Couldn't reach the marketplace: ${esc(e.message)}</div>`; return; }
  try{ orders = await api('/me/orders'); }catch(e){}
  const brs = [...new Set([...brands(), ...listings.map(l=>l.brand)])].sort();
  const counts = {}; listings.forEach(l=>counts[l.brand]=(counts[l.brand]||0)+1);
  const shown = MK.brand==='All' ? listings : listings.filter(l=>l.brand===MK.brand);
  const sections = (MK.brand==='All' ? brs : [MK.brand]).map(b=>({b, items: shown.filter(l=>l.brand===b)})).filter(s=>s.items.length);
  const myOrders = [...(orders.sold||[]).map(o=>({...o, side:'sale'})), ...(orders.bought||[]).map(o=>({...o, side:'purchase'}))];
  v.innerHTML = `
    <div class="sec-title">🏷️ Marketplace</div>
    <div class="notice">Live listings from Chasiq collectors, organised by manufacturer. ${ME.limits.canSell ? 'You can sell' + (ME.plan==='admin' ? ' — admin accounts pay no sales fees.' : ' — a small fee applies to completed sales.') : 'Selling is part of the paid plan — free accounts can buy.'}</div>
    <button class="btn pri block" id="mk-sell">＋ Sell an item from your Garage</button>
    <div style="height:10px"></div>
    <div class="chip-row">
      <button class="chip ${MK.brand==='All'?'on':''}" data-mkb="All">All (${listings.length})</button>
      ${brs.map(b=>`<button class="chip ${MK.brand===b?'on':''}" data-mkb="${esc(b)}">${esc(b)} (${counts[b]||0})</button>`).join('')}
    </div>
    <div id="mk-list">${sections.map(s=>`<div class="sec-title">${esc(s.b)} (${s.items.length})</div>${s.items.map(mkCloudCardHTML).join('')}`).join('')
      || '<div class="notice">No live listings yet — be the first to sell something. Listings appear here for every signed-in collector.</div>'}</div>
    ${myOrders.length?`<div class="sec-title">Your orders</div><div id="mk-orders">${myOrders.map(orderRowHTML).join('')}</div>`:''}`;
  v.querySelectorAll('img[data-src]').forEach(i=>imgIO && imgIO.observe(i));
  $('#mk-sell').addEventListener('click', ()=>{
    if(!ME.limits.canSell){ toast('Selling unlocks with the paid plan — free accounts can buy'); return; }
    MK.mode='pick'; renderMarket();
  });
  v.querySelectorAll('[data-mkb]').forEach(b=>b.addEventListener('click', ()=>{ MK.brand=b.dataset.mkb; renderMarket(); }));
  $('#mk-list').addEventListener('click', async e=>{
    const buy = e.target.closest('[data-mk-buy]');
    if(buy){ e.stopPropagation();
      const l = listings.find(x=>x.lid===buy.dataset.mkBuy); if(!l) return;
      if(!confirm(`Buy "${l.name}" for $${(+l.price||0).toFixed(2)} from ${l.seller_name}? Payment & shipping are arranged with the seller.`)) return;
      try{ const j = await api('/listings/' + l.lid + '/buy', 'POST', {}); toast('Reserved 🎉 ' + (j.note||'')); }
      catch(err){ toast(err.message||'Buy failed'); }
      renderMarket(); return; }
    const delB = e.target.closest('[data-mk-del]');
    if(delB){ e.stopPropagation();
      if(confirm('Remove this listing?')){ try{ await api('/listings/' + delB.dataset.mkDel, 'DELETE'); }catch(err){ toast(err.message||'Remove failed'); } renderMarket(); } return; }
    const row = e.target.closest('[data-mk]');
    if(row){ const l = listings.find(x=>x.lid===row.dataset.mk); if(l && l.cid) go('catdetail', l.cid); }
  });
  const ordBox = $('#mk-orders');
  if(ordBox) ordBox.addEventListener('click', async e=>{
    const c = e.target.closest('[data-ord-complete]'); if(!c) return;
    try{ const j = await api('/orders/' + c.dataset.ordComplete + '/complete', 'POST', {});
      toast(+j.fee>0 ? `Sale complete — platform fee $${(+j.fee).toFixed(2)} recorded` : 'Sale complete 🎉'); }
    catch(err){ toast(err.message||'Could not complete'); }
    renderMarket();
  });
}
async function renderMarketPick(){
  const v = $('#view');
  const items = (await all('collection')).slice().sort((a,b)=>(b.addedAt||'').localeCompare(a.addedAt||''));
  const q = (MK.q||'').toLowerCase();
  const shown = q ? items.filter(i=>`${i.name} ${i.brand} ${i.series} ${i.year}`.toLowerCase().includes(q)) : items;
  v.innerHTML = `
    <button class="btn ghost sm" id="mk-back">← Marketplace</button>
    <div class="sec-title">Sell an item — pick from your Garage</div>
    <input id="mk-q" class="inp" type="search" placeholder="Search your garage…" value="${esc(MK.q||'')}">
    <div style="height:8px"></div>
    <div id="mk-pick">${shown.map(it=>{
      const c = it.cid ? catById(it.cid) : null;
      const thumb = (it.photos&&it.photos[0]) ? `<img class="g-thumb" src="${it.photos[0]}" alt="">` : thumbHTML(c||{img:''}, '🚗');
      return `<div class="g-item" data-pick="${it.id}">${thumb}
        <div class="g-info"><div class="n">${esc(it.name||'Car')}</div>
        <div class="m">${esc(it.brand||'')} · ${esc(it.series||'')} · ${esc(it.year||'')}</div>
        <div class="m mut">In garage ×${+it.qty||1}</div></div><div class="mut">›</div></div>`;
    }).join('') || '<div class="notice">Your garage is empty — add cars from the Catalog first, then list them here.</div>'}</div>`;
  v.querySelectorAll('img[data-src]').forEach(i=>imgIO && imgIO.observe(i));
  $('#mk-back').addEventListener('click', ()=>{ MK.mode='browse'; renderMarket(); });
  const qi = $('#mk-q');
  qi.addEventListener('input', ()=>{ MK.q = qi.value; clearTimeout(qi._t); qi._t = setTimeout(renderMarketPick, 220); });
  $('#mk-pick').addEventListener('click', e=>{
    const row = e.target.closest('[data-pick]'); if(!row) return;
    MK.gid = +row.dataset.pick; MK.mode='form'; renderMarket();
  });
}
async function renderMarketForm(){
  const v = $('#view');
  const it = (await all('collection')).find(i=>i.id===MK.gid);
  if(!it){ MK.mode='pick'; return renderMarket(); }
  const c = it.cid ? catById(it.cid) : null;
  const thumb = (it.photos&&it.photos[0]) ? `<img class="g-thumb" src="${it.photos[0]}" alt="">` : thumbHTML(c||{img:''}, '🚗');
  v.innerHTML = `
    <button class="btn ghost sm" id="mk-back2">← Pick another car</button>
    <div class="sec-title">List for sale</div>
    <div class="g-item">${thumb}<div class="g-info"><div class="n">${esc(it.name||'Car')}</div>
      <div class="m">${esc(it.brand||'')} · ${esc(it.series||'')} · ${esc(it.year||'')}</div></div></div>
    <div class="form">
      <label>Price (USD)<input id="mk-price" class="inp" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00"></label>
      <label>Condition<select id="mk-cond" class="inp">${MK_CONDS.map(x=>`<option>${x}</option>`).join('')}</select></label>
      <label>Quantity<input id="mk-qty" class="inp" type="number" min="1" max="${+it.qty||1}" step="1" value="1"></label>
      <label>Note (optional)<input id="mk-note" class="inp" type="text" maxlength="80" placeholder="e.g. card has a soft corner"></label>
      <button class="btn pri block" id="mk-create">Create listing</button>
      <div class="small mut">Saved on this device for now — it goes live to other collectors when membership accounts launch.</div>
    </div>`;
  v.querySelectorAll('img[data-src]').forEach(i=>imgIO && imgIO.observe(i));
  $('#mk-back2').addEventListener('click', ()=>{ MK.mode='pick'; renderMarket(); });
  $('#mk-create').addEventListener('click', async ()=>{
    const price = parseFloat($('#mk-price').value);
    if(isNaN(price) || price<0){ toast('Enter a price first'); return; }
    const qty = Math.max(1, Math.min(+it.qty||1, parseInt($('#mk-qty').value)||1));
    const photo = (it.photos&&it.photos[0] && it.photos[0].length<400000) ? it.photos[0] : '';
    const l = { lid:'L'+Date.now().toString(36), gid: it.id, cid: it.cid||'',
      name: it.name||(c&&c.name)||'Car', brand: it.brand||(c&&c.brand)||'Other',
      series: it.series||(c&&c.series)||'', year: it.year||(c&&c.year)||'',
      color: (c&&c.color)||'', img: (c&&c.img)||'', photo,
      price, cond: $('#mk-cond').value, qty, note: $('#mk-note').value.trim(), ts: Date.now() };
    MK.mode='browse'; MK.brand = l.brand; MK.q='';
    if(ME){
      try{ await api('/listings', 'POST', { listing: l }); toast('Listed for sale 🏷️ — live for all collectors'); }
      catch(e){ toast(e.message||'Could not list'); }
    } else {
      const allL = getListings(); allL.unshift(l); saveListings(allL);
      toast('Listed for sale 🏷️');
    }
    renderMarket();
  });
}

/* ============================== stats ============================== */
async function renderStats(){
  const items = await all('collection');
  const pieces = items.reduce((n,i)=>n+(+i.qty||1),0);
  const byBrand = {}, byYear = {};
  let spent = 0, spentKnown = 0;
  items.forEach(i=>{
    const q = +i.qty||1;
    byBrand[i.brand||'Other'] = (byBrand[i.brand||'Other']||0)+q;
    byYear[i.year||'—'] = (byYear[i.year||'—']||0)+q;
    const p = parseFloat(i.price);
    if(!isNaN(p)){ spent += p*q; spentKnown++; }
  });
  const bar = (obj, limit)=>{
    const entries = Object.entries(obj).sort((a,b)=>b[1]-a[1]).slice(0, limit||12);
    const max = entries.length?entries[0][1]:1;
    return entries.map(([k,n])=>`<div class="bar-row"><div class="bl">${esc(k)}</div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.round(n/max*100)}%"></div></div>
      <div class="bv">${n}</div></div>`).join('') || '<div class="notice">No data yet.</div>';
  };
  $('#view').innerHTML = `
    <div class="stat-tiles">
      <div class="tile"><div class="tv">${pieces}</div><div class="tl">total pieces</div></div>
      <div class="tile"><div class="tv">${items.length}</div><div class="tl">unique castings</div></div>
      <div class="tile"><div class="tv">${Object.keys(byBrand).length}</div><div class="tl">brands</div></div>
      <div class="tile"><div class="tv">$${spent.toFixed(0)}</div><div class="tl">spent${spentKnown<items.length?'*':''}</div></div>
    </div>
    ${spentKnown<items.length&&items.length?'<div class="small mut">*spend total only counts cars where you entered a price.</div>':''}
    <div class="sec-title">By brand</div><div class="form">${bar(byBrand)}</div>
    <div class="sec-title">By year</div><div class="form">${bar(byYear)}</div>`;
}

/* ============================== more: import / export / key / about ============================== */
function parseCSV(text){
  const rows=[]; let row=[], cur='', q=false;
  for(let i=0;i<text.length;i++){
    const ch=text[i];
    if(q){
      if(ch==='"'){ if(text[i+1]==='"'){cur+='"';i++;} else q=false; }
      else cur+=ch;
    }else{
      if(ch==='"') q=true;
      else if(ch===','){ row.push(cur); cur=''; }
      else if(ch==='\n'||ch==='\r'){ if(ch==='\r'&&text[i+1]==='\n')i++; row.push(cur); rows.push(row); row=[]; cur=''; }
      else cur+=ch;
    }
  }
  if(cur!==''||row.length){ row.push(cur); rows.push(row); }
  return rows.filter(r=>r.length&&r.some(c=>String(c).trim()!==''));
}
const CSV_COLS = ['name','brand','series','year','scale','quantity','condition','price','date','notes','upc'];
function renderMore(){
  const v = $('#view');
  v.innerHTML = `
    ${accountHTML()}
    <div class="sec-title">📥 Import / 📤 Export</div>
    <div class="form">
      <div class="frow"><label>Import from CSV (Excel → Save as CSV)</label>
        <div class="small mut" style="margin-bottom:8px">Columns: ${CSV_COLS.join(', ')}. Header row optional — if the first row looks like headers it is skipped.</div>
        <button class="btn sec block" id="m-csv">Choose CSV file</button></div>
      <div class="frow"><label>Backup / restore (JSON)</label>
        <div class="row2">
          <button class="btn sec" id="m-exp" style="flex:1">⬇ Export JSON</button>
          <button class="btn sec" id="m-imp" style="flex:1">⬆ Import JSON</button>
        </div></div>
    </div>
    <div class="sec-title">💹 Market values <span class="badge soon">soon</span></div>
    <div class="form">
      <div class="frow"><label>eBay API key (stored only on this device)</label>
        <input id="m-key" type="password" placeholder="paste key when integration is live">
        <div class="small mut" style="margin:6px 0">Honest status: the live sold-price lookup is not built yet. Saving a key does nothing except store it locally for the day the integration ships. No fake prices, ever.</div>
        <div class="row2"><button class="btn sec" id="m-keysave" style="flex:1">Save key</button>
        <button class="btn ghost" id="m-keydel" style="flex:1">Clear</button></div></div>
    </div>
    <div class="sec-title">✨ AI visual ID</div>
    <div class="form">
      <div class="frow"><label>Your own Google AI Studio key (optional — stored only on this device)</label>
        <input id="m-vkey" type="password" placeholder="paste your AI Studio key">
        <div class="small mut" style="margin:6px 0"><b>Signed in?</b> Chasiq's built-in AI handles photo ID for your account automatically — no key needed. This key is an optional fallback: for signed-out use, or if your plan's daily built-in limit runs out. Free key: <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a>. A saved key lives in this browser's local storage only — it is sent to Google's API and nowhere else.</div>
        <div class="small mut" id="m-vstatus" style="margin:6px 0"></div>
        <div class="row2"><button class="btn sec" id="m-vkeysave" style="flex:1">Save key</button>
        <button class="btn ghost" id="m-vkeydel" style="flex:1">Clear</button></div></div>
    </div>
    <div class="sec-title">ℹ️ About</div>
    <div class="form">
      <div class="sec-title" style="margin-top:0">Live today ✅</div>
      ${['Multi-brand catalog ('+catalog().length+' verified castings, 9 brands) — every release & variation, with its own photo','My Garage: quantity, condition, price, dates, notes, photos','UPC barcode scanner + ✨ AI photo ID for loose cars','Wishlist, series completion & stats','Account + cloud sync, and the 🏷️ Marketplace to buy & sell','CSV import & JSON backup'].map(t=>`<div class="about-li"><span class="e">✅</span><span>${t}</span></div>`).join('')}
      <div class="sec-title">Coming soon 🔜</div>
      ${['Live market values from sold listings','Trade matching with nearby collectors','Hunt mode: release calendar + sighting alerts'].map(t=>`<div class="about-li"><span class="e">🔜</span><span>${t}</span></div>`).join('')}
      <div class="small mut" style="margin-top:8px">Chasiq <b id="m-appbuild"></b> · local-first: your collection lives on this device and syncs to your account only when you sign in.</div>
      <div class="small mut" style="margin-top:8px">📚 Catalog data &amp; photos: the collector wikis — <a href="https://hotwheels.fandom.com" target="_blank" rel="noopener">Hot Wheels Wiki</a>, <a href="https://matchbox.fandom.com" target="_blank" rel="noopener">Matchbox Wiki</a>, <a href="https://m2machines.fandom.com" target="_blank" rel="noopener">M2 Machines Wiki</a>, <a href="https://greenlight.fandom.com" target="_blank" rel="noopener">GreenLight Wiki</a>, <a href="https://minigt.fandom.com" target="_blank" rel="noopener">Mini GT Wiki</a>, <a href="https://tomica.fandom.com" target="_blank" rel="noopener">Tomica Wiki</a> — used under <a href="https://creativecommons.org/licenses/by-sa/3.0/" target="_blank" rel="noopener">CC BY-SA</a>. Thanks to every contributor who photographed and documented these cars.</div>
      <div class="frow" style="margin-top:8px"><label>🖼 Photo diagnostics</label>
        <div class="small mut" style="margin:6px 0" id="m-imgdiag">Tap a button to test whether catalog photos can load on this device.</div>
        <button class="btn sec block" id="m-imgtest">Test single photo</button>
        <div style="height:8px"></div>
        <button class="btn sec block" id="m-imgflood">Test 24 photos at once (like the catalog does)</button>
        <div style="height:8px"></div>
        <button class="btn sec block" id="m-imgcarddiag">Diagnose card photos (uses the real card code)</button>
        <div class="small mut" style="margin:6px 0" id="m-imgcarddiag-out"></div>
        <div id="m-imgcarddiag-imgs"></div></div>
    </div>`;
  $('#m-exp').addEventListener('click', async ()=>{
    const [c,w] = await Promise.all([all('collection'), all('wishlist')]);
    download('chasiq-backup.json', JSON.stringify({app:'chasiq', version:1, exportedAt:new Date().toISOString(), collection:c, wishlist:w}, null, 1), 'application/json');
    toast('Backup downloaded ⬇');
  });
  $('#m-imp').addEventListener('click', ()=>{
    const inp=document.createElement('input'); inp.type='file'; inp.accept='.json,application/json';
    inp.onchange = ()=>{
      const f=inp.files[0]; if(!f) return;
      const r=new FileReader();
      r.onload = async ()=>{
        try{
          const data=JSON.parse(r.result);
          if(!data||!Array.isArray(data.collection)) throw new Error('bad file');
          if(!confirm(`Import ${data.collection.length} cars and ${data.wishlist?data.wishlist.length:0} wishlist items? This adds to (does not replace) your data.`)) return;
          for(const it of data.collection){ const c=Object.assign({},it); delete c.id; await put('collection', c); }
          for(const wobj of (data.wishlist||[])){ try{ await put('wishlist', wobj); }catch(e){} }
          toast('Backup imported ✅'); 
        }catch(e){ toast('That file is not a Chasiq backup'); }
      };
      r.readAsText(f);
    };
    inp.click();
  });
  $('#m-csv').addEventListener('click', ()=>{
    const inp=document.createElement('input'); inp.type='file'; inp.accept='.csv,text/csv';
    inp.onchange = ()=>{
      const f=inp.files[0]; if(!f) return;
      const r=new FileReader();
      r.onload = async ()=>{
        try{
          const rows=parseCSV(r.result);
          if(!rows.length){ toast('CSV is empty'); return; }
          let start=0;
          const head=rows[0].map(c=>String(c).toLowerCase().trim());
          if(head.includes('name')||head.includes('brand')) start=1;
          let n=0;
          for(let i=start;i<rows.length;i++){
            const row=rows[i];
            const get=k=>{ const ix=CSV_COLS.indexOf(k); return ix<row.length?String(row[ix]).trim():''; };
            const name=get('name'); if(!name) continue;
            const qty=Math.max(1, parseInt(get('quantity'))||1);
            await put('collection', {
              cid:null, brand:get('brand')||'Other', name,
              series:get('series')||'Imported', year:get('year')||'—', scale:get('scale')||'1:64',
              qty, condition:get('condition')||'Loose – Mint', price:get('price'), date:get('date'),
              notes:get('notes'), upc:get('upc'), photos:[], addedAt:new Date().toISOString(), imported:true
            });
            n++;
          }
          toast(`Imported ${n} cars ✅`);
        }catch(e){ toast('Could not parse that CSV'); }
      };
      r.readAsText(f);
    };
    inp.click();
  });
  kvGet('ebayKey').then(k=>{ if(k) $('#m-key').value=k; });
  $('#m-keysave').addEventListener('click', async ()=>{
    const k=$('#m-key').value.trim();
    if(k) await kvSet('ebayKey', k); else await del('kv','ebayKey');
    toast(k?'Key saved locally 🔑':'Key cleared');
  });
  $('#m-keydel').addEventListener('click', async ()=>{ await del('kv','ebayKey'); $('#m-key').value=''; toast('Key cleared'); });
  // AI visual ID key (localStorage only — never IndexedDB, never transmitted except to Google)
  const vstat = $('#m-vstatus');
  const vkey = visionKey();
  if(vkey){ $('#m-vkey').value = vkey; vstat.innerHTML = '✅ Key saved on this device — photo ID will use it whenever built-in AI can\'t answer.'; }
  else { vstat.innerHTML = '⚪ No key saved — signed-in accounts use Chasiq\'s built-in AI automatically; signed out, photo ID will offer sign-in or this key.'; }
  $('#m-vkeysave').addEventListener('click', ()=>{
    const k = $('#m-vkey').value.trim();
    if(k){ setVisionKey(k); vstat.innerHTML = '✅ Key saved on this device — photo ID will use it whenever built-in AI can\'t answer.'; toast('Vision key saved 🔑'); }
    else { clearVisionKey(); vstat.innerHTML = '⚪ No key saved — signed-in accounts use Chasiq\'s built-in AI automatically; signed out, photo ID will offer sign-in or this key.'; toast('Key cleared'); }
  });
  $('#m-vkeydel').addEventListener('click', ()=>{ clearVisionKey(); $('#m-vkey').value=''; vstat.innerHTML = '⚪ No key saved — signed-in accounts use Chasiq\'s built-in AI automatically; signed out, photo ID will offer sign-in or this key.'; toast('Key cleared'); });
  { const sh = (navigator.userAgent.match(/ChasiqShell\/([0-9.]+)/) || [])[1]; $('#m-appbuild').textContent = APP_BUILD + (sh ? ' · Android shell v' + sh : ''); }
  const testOne = (url, ms)=>new Promise(res=>{
    const im = new Image(); let done = false;
    const fin = v=>{ if(!done){ done = true; res(v); } };
    im.onload = ()=>fin(true); im.onerror = ()=>fin(false);
    setTimeout(()=>fin(false), ms||15000); im.src = url;
  });
  const toProxy = u=>{ const m=(u||'').match(/^https?:\/\/([^\/]+)(\/[^?#]*)/); return m?('https://wsrv.nl/?url='+m[1]+m[2]+'&w=800&output=webp'):u; };
  $('#m-imgtest').addEventListener('click', ()=>{
    const out = $('#m-imgdiag');
    out.textContent = 'Testing…';
    const direct = 'https://static.wikia.nocookie.net/hotwheels/images/6/69/Dream1_orig.jpg/revision/latest/scale-to-width-down/800?cb=20260501141113';
    const primary = imgProxy(direct);
    testOne(primary).then(v=>{
      out.innerHTML = 'Card photo URL (via image proxy): ' + (v?'✅ loads':'❌ blocked')
        + '<br><span class="small">Direct wiki hotlinks are unreliable — the wiki sometimes answers with a placeholder image instead of the photo, so cards always use the proxy.</span>';
    });
  });
  $('#m-imgflood').addEventListener('click', async ()=>{
    const out = $('#m-imgdiag');
    out.textContent = 'Loading 24 card photos at once…';
    const urls = catalog().filter(c=>c.img).slice(0,24).map(c=>imgProxy(c.img));
    const t0 = Date.now();
    const res = await Promise.all(urls.map(u=>testOne(u)));
    const ok = res.filter(Boolean).length;
    const secs = ((Date.now()-t0)/1000).toFixed(0);
    out.innerHTML = 'Card photos: <b>'+ok+'/'+urls.length+'</b> loaded ('+secs+'s)'
      + (ok>=20 ? '<br>✅ Photo pipeline works — screenshot this for Milo.'
        : '<br>❌ Still failing — screenshot this for Milo.');
  });
  $('#m-imgcarddiag').addEventListener('click', ()=>{
    const out = $('#m-imgcarddiag-out');
    const box = $('#m-imgcarddiag-imgs');
    const dbg0 = window.__chasiqDbg ? window.__chasiqDbg() : {err:'no dbg fn'};
    out.textContent = 'Queue before: ' + JSON.stringify(dbg0) + ' — injecting 3 card photos…';
    // EXACT card markup path (same as catImgHTML): data-src + pixel + handlers.
    const url = imgProxy('https://static.wikia.nocookie.net/hotwheels/images/6/69/Dream1_orig.jpg/revision/latest/scale-to-width-down/800?cb=20260501141113');
    box.innerHTML = [0,1,2].map(()=>'<div class="cimg" style="height:120px;margin:6px 0"><img data-src="'+url+'" src="'+IMG_PIXEL+'" alt="t" data-ph="H" data-phcls="cimg-ph" onload="__chasiqImgOk()" onerror="__chasiqImgErr(this)"></div>').join('');
    setTimeout(()=>{
      const imgs = box.querySelectorAll('img');
      let real=0, loaded=0, ph=0;
      imgs.forEach(im=>{ if(/^https?:\/\//.test(im.src)) real++; if(im.naturalWidth>0 && im.naturalHeight>0) loaded++; });
      ph = box.querySelectorAll('.cimg-ph').length;
      const dbg1 = window.__chasiqDbg ? window.__chasiqDbg() : {};
      out.innerHTML = 'Card-path test:<br>• got real URL: <b>'+real+'/3</b><br>• actually rendered: <b>'+loaded+'/3</b><br>• placeholders: <b>'+ph+'/3</b><br>• queue now: '+JSON.stringify(dbg1)+'<br>Screenshot this whole section for Milo.';
    }, 12000);
  });
}

/* ============================== history ============================== */
const BRAND_EMOJI = { 'Hot Wheels':'🔥', 'Matchbox':'📦', 'Tomica':'🗾', 'M2 Machines':'🔧', 'GreenLight':'🚦', 'Mini GT':'🏁', 'Auto World':'🇺🇸', 'Kaido House':'🌊' };
function renderHistory(){
  const v = $('#view');
  const hist = window.DC_HISTORY||[];
  const counts = {}, yrMin = {}, yrMax = {};
  catalog().forEach(c=>{
    counts[c.brand]=(counts[c.brand]||0)+1;
    const y = parseInt(c.year)||0;
    if(y){ yrMin[c.brand]=Math.min(yrMin[c.brand]||9999,y); yrMax[c.brand]=Math.max(yrMax[c.brand]||0,y); }
  });
  v.innerHTML = `
    <div class="sec-title">📚 Brand histories</div>
    <div class="small mut" style="margin-bottom:10px">The stories behind the brands in your garage — researched from public sources. Tap a brand for the full story.</div>
    ${hist.map((h,i)=>`
      <div class="g-item" data-go="histbrand" data-arg="${i}">
        <div class="g-thumb ph">${BRAND_EMOJI[h.brand]||'🏎️'}</div>
        <div class="g-info"><div class="n">${esc(h.brand)}</div>
        <div class="m">Est. ${h.founded} · ${esc(h.founder)}</div>
        <div class="m mut">${(counts[h.brand]||0).toLocaleString()} castings in catalog${yrMin[h.brand]?` · ${yrMin[h.brand]}–${yrMax[h.brand]}`:''}</div></div>
        <div class="mut">›</div></div>`).join('')}
    <div class="sec-title">🔍 Data sources</div>
    <div class="form small">${(window.DC_SOURCES||[]).map(s=>`<div class="about-li"><span class="e">📖</span><span><b>${esc(s.name)}</b> — ${esc(s.what)} (${esc(s.via)})</span></div>`).join('')}</div>
    <div class="small mut" style="margin-top:8px">Catalog data comes from community-maintained collector wikis. Histories were researched Oct 2026 from Wikipedia, manufacturer sites, and hobby press.</div>`;
}
function renderHistoryDetail(ix){
  const h = (window.DC_HISTORY||[])[+ix];
  const v = $('#view');
  if(!h){ go('history'); return; }
  const items = catalog().filter(c=>c.brand===h.brand);
  const years = items.map(c=>parseInt(c.year)||0).filter(y=>y>0).sort((a,b)=>a-b);
  // castings per decade
  const decades = {};
  years.forEach(y=>{ const d = Math.floor(y/10)*10; decades[d]=(decades[d]||0)+1; });
  const maxD = Math.max(1, ...Object.values(decades));
  v.innerHTML = `
    <button class="btn ghost sm" data-go="history">← Histories</button>
    <div style="height:10px"></div>
    <h2 style="font-size:20px">${BRAND_EMOJI[h.brand]||'🏎️'} ${esc(h.brand)}</h2>
    <div class="small mut">Est. ${h.founded} · ${esc(h.founder)} · ${esc(h.hq)}</div>
    <div class="form" style="margin-top:10px"><div class="small" style="line-height:1.55">${esc(h.story)}</div></div>
    <div class="sec-title">Milestones</div>
    <div class="form">${h.milestones.map(m=>`<div class="about-li"><span class="e"><b>${m.year}</b></span><span>${esc(m.text)}</span></div>`).join('')}</div>
    <div class="sec-title">In the Chasiq catalog</div>
    <div class="stat-tiles">
      <div class="tile"><div class="tv">${items.length.toLocaleString()}</div><div class="tl">castings</div></div>
      <div class="tile"><div class="tv">${years.length?years[0]:'—'}</div><div class="tl">earliest</div></div>
      <div class="tile"><div class="tv">${years.length?years[years.length-1]:'—'}</div><div class="tl">latest</div></div>
    </div>
    ${Object.keys(decades).length?`<div class="form">${Object.keys(decades).sort().map(d=>`
      <div class="small" style="display:flex;align-items:center;gap:8px;margin:4px 0">
        <span style="width:44px" class="mut">${d}s</span>
        <span style="flex:1;background:rgba(255,255,255,.06);border-radius:4px"><span style="display:block;height:10px;border-radius:4px;background:linear-gradient(90deg,var(--acc),var(--acc2));width:${Math.round(decades[d]/maxD*100)}%"></span></span>
        <span style="width:52px;text-align:right" class="mut">${decades[d].toLocaleString()}</span>
      </div>`).join('')}</div>`:''}
    <div style="height:24px"></div>`;
}

/* ============================== AI visual ID ============================== */
/* Transport: signed-in users go through the Chasiq API, which holds the
   Gemini key server-side — built-in AI, nothing to paste. A user's own AI
   Studio key (this browser's localStorage only, sent only to Google) is the
   fallback: signed-out use, backend not configured, or daily quota spent.
   Photos are processed in memory and sent only to the vision model. */
const VISION_LS_KEY = 'chasiq_vision_key';
const VISION_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const VISION_MODEL = 'gemini-3.8-flash';
function visionKey(){ try{ return localStorage.getItem(VISION_LS_KEY)||''; }catch(e){ return ''; } }
function setVisionKey(k){ try{ localStorage.setItem(VISION_LS_KEY, k); }catch(e){} }
function clearVisionKey(){ try{ localStorage.removeItem(VISION_LS_KEY); }catch(e){} }

/* One vision chat round-trip, backend-first. Returns Google's parsed JSON
   whichever path answered. Throws 'vision-unavailable' (no path can answer),
   'vision-quota' (only the spent daily cap stands in the way), 'Failed to
   fetch' (backend unreachable, no own key), or 'vision-api-<status>…'. */
async function visionChat(messages, maxTok){
  const ownKey = visionKey();
  if(getToken()){
    let backendErr = '';
    try{
      const res = await fetch(API + '/vision', {
        method:'POST',
        headers:{ 'Content-Type':'application/json', 'Authorization':'Bearer ' + getToken() },
        body: JSON.stringify({ messages: messages, max_tokens: maxTok })
      });
      if(res.ok) return await res.json();
      let detail = '';
      try{ detail = (await res.json()).detail || ''; }catch(e){}
      if(res.status === 503) backendErr = 'vision-unavailable';
      else if(res.status === 429) backendErr = 'vision-quota';
      else if(res.status === 401){ localStorage.removeItem('dcToken'); ME = null; backendErr = 'vision-unavailable'; }
      else throw new Error('vision-api-' + res.status + (detail ? ': ' + detail : ''));
    }catch(e){
      if(String(e.message || '').indexOf('vision-api-') === 0) throw e;
      backendErr = backendErr || 'network';  // fetch itself failed
    }
    if(!ownKey) throw new Error(backendErr === 'network' ? 'Failed to fetch' : backendErr);
    /* own key saved — fall through and ask Google directly */
  }
  if(!ownKey) throw new Error('vision-unavailable');
  const res = await fetch(VISION_ENDPOINT, {
    method:'POST',
    headers:{ 'Content-Type':'application/json', 'Authorization':'Bearer ' + ownKey },
    body: JSON.stringify({ model: VISION_MODEL, max_tokens: maxTok, messages: messages })
  });
  if(!res.ok){
    const t = await res.text().catch(()=>'');
    throw new Error('vision-api-' + res.status + (t ? ': ' + t.slice(0,160) : ''));
  }
  return await res.json();
}

const VISION_PROMPT = 'You are a die-cast model car expert. Look at this photo and identify the die-cast car. '
  + 'Return STRICT JSON only — no markdown, no commentary, just the JSON object: '
  + '{"casting":"<casting name as sold, e.g. \'Bone Shaker\'>","brand":"<one of: Hot Wheels, Matchbox, M2 Machines, GreenLight, Mini GT, Tomica, Auto World, Kaido House, Other>","series":"<series or line if visible, else empty string>","year":"<release year if you know it, else empty string>","confidence":<0-100>,"notes":"<what you actually see: color, tampos, wheels, carded or loose>"} '
  + 'If you cannot identify it, set casting to "" and confidence to 0. Never invent a casting name.';

async function callVisionIdentify(dataUrl, key){
  /* `key` is kept for signature compatibility — visionChat picks the
     transport (backend when signed in, else this device's own key). */
  const j = await visionChat([{ role:'user', content:[
    { type:'text', text:VISION_PROMPT },
    { type:'image_url', image_url:{ url:dataUrl } }
  ]}], 600);
  const text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  const m = text.match(/\{[\s\S]*\}/);
  if(!m) throw new Error('vision-no-json');
  return JSON.parse(m[0]);
}

function normTok(s){ return (s||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim(); }
function fuzzyCandidates(casting, brand){
  const ct = normTok(casting).split(' ').filter(Boolean);
  if(!ct.length) return [];
  const bnorm = normTok(brand);
  return catalog().map(c=>{
    const nt = normTok(c.name).split(' ').filter(Boolean);
    let hit = 0;
    for(const t of ct){ if(nt.indexOf(t)>=0) hit++; }
    let score = hit/ct.length;
    if(normTok(c.name)===normTok(casting)) score += 1.5;      // exact name
    if(bnorm && normTok(c.brand)===bnorm) score += 0.35;      // brand bonus
    else if(bnorm && normTok(c.brand).indexOf(bnorm)>=0) score += 0.15;
    return { c:c, score:score, hit:hit };
  }).filter(x=>x.hit>0 && x.score>0.2).sort((a,b)=>b.score-a.score).slice(0,3);
}

/* ============================== Visual Match ==============================
   The primary identification path. Barcodes on most die-cast (Hot Wheels
   especially) are assortment codes shared across many castings, and the
   catalog carries almost no UPCs — so a barcode can never name the specific
   car. A photo can: the vision model describes what it sees, a pure scorer
   ranks the catalog against that description, and the USER taps the exact
   release. Nothing is ever auto-added. Same key + transport as the detail
   page's identifyCarFlow; a different prompt and a catalog-wide matcher. */
const VM_PROMPT = 'You are a die-cast model car expert. Look at this photo of a die-cast toy car (it may be loose or still on its card/packaging) and describe ONLY what you can actually see. '
  + 'Return STRICT JSON only — no markdown, no commentary, just the JSON object: '
  + '{"casting_guess":"<casting name if you recognize it, else empty string>","vehicle_words":"<words describing the vehicle you see: make, model, body style, distinctive features>","color":"<main body color you see, else empty string>","wheels":"<wheel style/color you see, else empty string>","visible_text":["<any readable words printed on the car or card>"],"series_text":"<series or line name if printed or visible, else empty string>","vehicle_type":"<e.g. pickup truck, open-wheel race car, hot rod, van>","confidence":<0-100>,"notes":"<anything else visible: tampos, carded or loose, packaging text>"} '
  + 'Describe only what is visible. Use empty strings and empty arrays when unsure. Never invent a casting name — an empty casting_guess with honest vehicle_words is far more useful than a made-up name.';

function visionText(j){
  const ch = j && j.choices && j.choices[0];
  const msg = ch && ch.message;
  let c = msg && msg.content;
  if(Array.isArray(c)) c = c.map(p=> (typeof p==='string' ? p : (p && p.text) || '')).join('');
  if(typeof c === 'string' && c) return c;
  const cand = j && j.candidates && j.candidates[0];
  const parts = cand && cand.content && cand.content.parts;
  if(Array.isArray(parts)) return parts.map(p=> (p && p.text) || '').join('');
  return '';
}
/* Parse the vision model's answer into a description object. Returns null
   when there is nothing usable. Tolerates markdown fences, prose around
   the JSON, and slightly malformed JSON (falls back to field salvage). */
function parseVisionDesc(text){
  if(!text) return null;
  const m = text.match(/\{[\s\S]*\}/);
  if(!m) return null;
  try{ const d = JSON.parse(m[0]); if(d && typeof d==='object') return d; }catch(e){/* fall through to salvage */}
  const grab = k=>{ const r = m[0].match(new RegExp('"'+k+'"\\s*:\\s*"([^"]*)"')); return r ? r[1] : ''; };
  const conf = m[0].match(/"confidence"\s*:\s*(\d+)/);
  const vt = m[0].match(/"visible_text"\s*:\s*\[([\s\S]*?)\]/);
  const desc = { casting_guess:grab('casting_guess'), vehicle_words:grab('vehicle_words'), color:grab('color'),
    wheels:grab('wheels'), series_text:grab('series_text'), vehicle_type:grab('vehicle_type'), notes:grab('notes'),
    confidence: conf ? +conf[1] : 50,
    visible_text: vt ? vt[1].split(',').map(x=>x.replace(/["\s]/g,'')).filter(Boolean) : [] };
  return (desc.casting_guess || desc.vehicle_words || desc.color) ? desc : null;
}
async function callVisionMatch(dataUrl, key){
  /* `key` is kept for signature compatibility — visionChat picks the
     transport (backend when signed in, else this device's own key), and
     visionText/parseVisionDesc below work on whichever answer came back. */
  const ask = async (extra, maxTok)=>{
    const j = await visionChat([{ role:'user', content:[
      { type:'text', text:VM_PROMPT + extra },
      { type:'image_url', image_url:{ url:dataUrl } }
    ]}], maxTok);
    return visionText(j);
  };
  let raw = await ask('', 1500);
  let desc = parseVisionDesc(raw);
  if(!desc){
    /* The model sometimes answers in prose, wraps the JSON oddly, or its
       reasoning eats the whole token budget and the visible answer comes
       back empty. One sterner retry before giving up. */
    raw = await ask(' IMPORTANT: Output ONLY the JSON object - no reasoning, no markdown fences, no commentary before or after it.', 1500);
    desc = parseVisionDesc(raw);
  }
  if(!desc){ const e = new Error('vision-no-json'); e.snippet = String(raw||'').slice(0,140); throw e; }
  return desc;
}

/* ---- catalog matcher (pure): AI description -> ranked candidates ----
   Weights: name/casting tokens dominate (60, casting_guess weighted 70/30
   over descriptive words), exact name +15, colour +20, brand +12,
   series +12, visible text +8, wheels +6. Percentages are each score
   against the maximum achievable with the signals the AI actually
   returned — so a weak description honestly produces weak percentages,
   and a top hit under 30% (or no usable tokens, or AI confidence 0)
   yields no candidates at all rather than a fabricated list. */
const VM_STOP = new Set(['the','a','an','of','and','or','with','for','hot','wheels','hotwheels','toy','diecast','die','cast','model','edition','version']);
function vmTokens(s){
  return normTok(s).split(' ').filter(t=>t && !VM_STOP.has(t));
}
/* Colour words get a tiny synonym bridge — the catalog mixes English and
   Italian colour names (e.g. "Rosso Corsa" is a red). */
const VM_COLOR_SYN = { rosso:'red', azul:'blue', verde:'green', giallo:'yellow', nero:'black',
  bianco:'white', grigio:'gray', grey:'gray', rosa:'pink', viola:'purple', marrone:'brown', oro:'gold', plata:'silver' };
/* Near colours get half credit: card art and phone white-balance routinely
   turn a metalflake orange car red (and vice versa), so an exact-token-only
   colour match can push the right release out of the top 5 entirely. */
const VM_COLOR_NEAR = { red:['orange','pink','magenta','maroon'], orange:['red','gold','copper'],
  pink:['red','magenta','purple'], magenta:['pink','purple','red'], purple:['magenta','blue','pink'],
  blue:['purple','teal','turquoise'], teal:['blue','green','turquoise'], green:['teal','turquoise'],
  gold:['yellow','orange','copper'], yellow:['gold','orange'], brown:['maroon','copper','gold'],
  maroon:['red','brown'], copper:['orange','brown','gold'], silver:['gray','chrome'], gray:['silver','chrome'] };
function vmColorSet(s){
  const out = new Set();
  normTok(s).split(' ').forEach(t=>{ if(!t) return; out.add(t); if(VM_COLOR_SYN[t]) out.add(VM_COLOR_SYN[t]); });
  return out;
}
function scoreVisualMatch(desc){
  if(!desc) return [];
  const conf = Math.max(0, Math.min(100, +desc.confidence||0));
  if(conf===0) return [];
  const uniq = a => [...new Set(a)];
  const guessToks = uniq(vmTokens(desc.casting_guess));
  const wordToks = uniq(vmTokens((desc.vehicle_words||'') + ' ' + (desc.vehicle_type||'')));
  const seriesToks = uniq(vmTokens(desc.series_text));
  const visArr = Array.isArray(desc.visible_text) ? desc.visible_text : [];
  const visToks = uniq(vmTokens(visArr.join(' ')));
  const wheelToks = uniq(vmTokens(desc.wheels));
  /* A series fraction read off the card ("1/10") is a strong signal, but as
     loose tokens it also half-matches "1:50" and "2/10". Keep fractions whole
     and match them against the series string as a unit. */
  const vmFrac = t => { const m = String(t||'').match(/(\d+)\s*\/\s*(\d+)/); return m ? m[1]+'/'+m[2] : ''; };
  const visFracs = uniq(visArr.map(vmFrac).filter(Boolean));
  const seriesFrac = vmFrac(desc.series_text);
  const colorBase = normTok(desc.color).split(' ').filter(Boolean);
  /* A description with no name-bearing words at all (colour/series alone)
     is not an identification — never rank on it. */
  if(!guessToks.length && !wordToks.length) return [];
  const rawText = normTok([desc.casting_guess||'', desc.vehicle_words||'', visArr.join(' '), desc.series_text||''].join(' '));
  const brandList = brands();
  const brandHit = {};
  brandList.forEach(b=>{ brandHit[b] = rawText.indexOf(normTok(b))>=0; });
  let maxScore = 0;
  if(guessToks.length || wordToks.length) maxScore += 60;
  if(guessToks.length) maxScore += 15;
  if(brandList.some(b=>brandHit[b])) maxScore += 12;
  if(colorBase.length) maxScore += 20;
  if(seriesToks.length) maxScore += 12;
  if(visToks.length) maxScore += 8;
  if(wheelToks.length) maxScore += 6;
  if(maxScore<=0) return [];
  const scored = [];
  for(const c of catalog()){
    const nt = new Set(vmTokens(c.name));
    if(!nt.size) continue;
    let score = 0; const reasons = [];
    let gHit = 0; guessToks.forEach(t=>{ if(nt.has(t)) gHit++; });
    let wHit = 0; wordToks.forEach(t=>{ if(nt.has(t)) wHit++; });
    const gFrac = guessToks.length ? gHit/guessToks.length : 0;
    const wFrac = wordToks.length ? wHit/wordToks.length : 0;
    let nameScore = 0;
    if(guessToks.length && wordToks.length) nameScore = 60*(0.7*gFrac + 0.3*wFrac);
    else if(guessToks.length) nameScore = 60*gFrac;
    else if(wordToks.length) nameScore = 60*wFrac;
    if(nameScore>0){ score += nameScore; reasons.push('Name match'); }
    if(desc.casting_guess && normTok(c.name)===normTok(desc.casting_guess)){ score += 15; reasons.push('Exact name'); }
    if(brandHit[c.brand]){ score += 12; reasons.push('Brand match'); }
    if(colorBase.length){
      const rc = vmColorSet(c.color && c.color!=='None' ? c.color : '');
      let cHit = 0, cNear = 0;
      colorBase.forEach(t=>{
        if(rc.has(t) || (VM_COLOR_SYN[t] && rc.has(VM_COLOR_SYN[t]))) cHit++;
        else if((VM_COLOR_NEAR[t]||[]).some(n=>rc.has(n))) cNear++;
      });
      if(cHit>0){ score += 20*(cHit/colorBase.length); reasons.push('Color match'); }
      if(cNear>0){ score += 10*(cNear/colorBase.length); reasons.push('Close color'); }
    }
    if(seriesToks.length){
      const st = new Set(vmTokens(c.series));
      let sHit = 0; seriesToks.forEach(t=>{ if(st.has(t)) sHit++; });
      if(sHit>0){ score += 12*(sHit/seriesToks.length); reasons.push('Series match'); }
    }
    if(visToks.length){
      const cFrac = vmFrac(c.series);
      if(visFracs.length && cFrac && visFracs.indexOf(cFrac)>=0){
        score += 8; reasons.push('Series number match');
      } else {
        const vst = new Set([...nt, ...vmTokens(c.series)]);
        const fracToks = new Set(visFracs.flatMap(f=>f.split('/')));
        const plainToks = visToks.filter(t=>!fracToks.has(t));
        let vHit = 0; plainToks.forEach(t=>{ if(vst.has(t)) vHit++; });
        if(vHit>0 && plainToks.length){ score += 8*(vHit/plainToks.length); reasons.push('Visible text match'); }
      }
    }
    if(seriesFrac && vmFrac(c.series)===seriesFrac && visFracs.indexOf(seriesFrac)<0){
      score += 6; reasons.push('Series number match');
    }
    if(wheelToks.length && c.wheels){
      const wt = new Set(vmTokens(c.wheels));
      if(wt.has('aerodisc')) wt.add('disc');
      let whHit = 0; wheelToks.forEach(t=>{ if(wt.has(t) || (t==='aerodisc' && wt.has('disc'))) whHit++; });
      if(whHit>0){ score += 6*(whHit/wheelToks.length); reasons.push('Wheels match'); }
    }
    if(score>0) scored.push({ c:c, score:score, reasons:reasons, nameScore:nameScore });
  }
  /* Anchor rule: a candidate needs a real name anchor (>= 30% of the name
     weight). Colour + one stray shared word is not an identification —
     without this, a nonsense description surfaces confident-looking junk. */
  const anchored = scored.filter(x=>x.nameScore>=18);
  if(!anchored.length) return [];
  anchored.sort((a,b)=>b.score-a.score);
  if(Math.round(100*anchored[0].score/maxScore) < 30) return [];
  return anchored.slice(0,5).map(x=>({ c:x.c, pct:Math.max(1, Math.round(100*x.score/maxScore)), reasons:x.reasons }));
}

function vmErrorText(err){
  const msg = String((err && err.message) || err);
  if(msg.indexOf('vision-api-401')===0||msg.indexOf('vision-api-400')===0) return 'Google rejected the key ('+msg.split(':')[0].replace('vision-api-','HTTP ')+'). Check it under More → AI visual ID — it must be a valid AI Studio key.';
  if(msg.indexOf('vision-api-429')===0) return 'Rate limited by Google (HTTP 429). Wait a minute and try again.';
  if(msg.indexOf('vision-unavailable')===0) return 'Chasiq\'s built-in AI isn\'t switched on yet. For now, add your free Google AI Studio key under More → AI visual ID — it stays on this device.';
  if(msg.indexOf('vision-quota')===0) return 'You\'ve used today\'s built-in AI matches for your plan — they reset tomorrow. Or add your own free AI Studio key under More → AI visual ID and match without a cap.';
  if(msg.indexOf('vision-no-json')===0) return 'The AI answered but not in the expected format. Try again.';
  if(msg.indexOf('Failed to fetch')>=0||msg.indexOf('NetworkError')>=0) return 'Network error — check your connection and try again.';
  return 'Something went wrong talking to the vision API.';
}

function visualMatchFlow(){
  const key = visionKey();
  if(!key && !getToken()){
    const veil = modal(`<h3>✨ Visual Match</h3>
      <div class="stub-box"><span class="big">🔑</span>
      <b>Two ways to switch on Visual Match:</b><br><br>
      <b>1 · Sign in</b> — accounts use Chasiq's built-in AI automatically. No key to paste, nothing to set up.<br><br>
      <b>2 · Your own key</b> — add a free Google AI Studio key under <b>More → ✨ AI visual ID</b> (get one at aistudio.google.com/apikey). It stays on this device — it's only ever sent to Google's API.</div>
      <button class="btn pri block" id="vm-signin">Sign in to use built-in AI</button>
      <button class="btn sec block" id="vm-goset">Use my own AI Studio key</button>
      <button class="btn ghost block" id="vm-cancel0">Cancel</button>`);
    veil.querySelector('#vm-signin').onclick = ()=>{ closeModal(); go('more'); };
    veil.querySelector('#vm-goset').onclick = ()=>{ closeModal(); go('more'); };
    veil.querySelector('#vm-cancel0').onclick = closeModal;
    return;
  }
  let photo = '';
  const veil = modal(`<h3>✨ Visual Match</h3>
    <div class="small mut" style="margin-bottom:8px">Barcodes on most die-cast are assortment codes shared by many castings — a photo is the reliable way to ID the exact car. The AI describes what it sees, Chasiq ranks the closest catalog releases, and <b>you</b> tap the exact one. Nothing is added automatically.</div>
    <div id="vm-prev"></div>
    <div class="row2" style="margin-top:8px">
      <button class="btn sec" id="vm-cam" style="flex:1">📷 Take photo</button>
      <button class="btn sec" id="vm-pick" style="flex:1">🖼️ Choose photo</button>
    </div>
    <input type="file" id="vm-file-cam" accept="image/*" capture="environment" class="hidden">
    <input type="file" id="vm-file-lib" accept="image/*" class="hidden">
    <div id="vm-out"></div>
    <button class="btn pri block" id="vm-go" disabled>🔍 Match this car</button>
    <button class="btn ghost block" id="vm-cancel">Cancel</button>`);
  const goBtn = veil.querySelector('#vm-go');
  const out = veil.querySelector('#vm-out');
  const camInp = veil.querySelector('#vm-file-cam'), libInp = veil.querySelector('#vm-file-lib');
  const onFile = inp => async ()=>{
    if(!inp.files || !inp.files[0]) return;
    try{
      photo = await fileToPhoto(inp.files[0]);
      veil.querySelector('#vm-prev').innerHTML = `<img class="vm-preview" src="${photo}" alt="your car">`;
      out.innerHTML = '';
      goBtn.style.display = ''; goBtn.disabled = false; goBtn.textContent = '🔍 Match this car';
    }catch(e){ toast('Could not read that photo'); }
  };
  veil.querySelector('#vm-cam').onclick = ()=>camInp.click();
  veil.querySelector('#vm-pick').onclick = ()=>libInp.click();
  camInp.addEventListener('change', onFile(camInp));
  libInp.addEventListener('change', onFile(libInp));
  veil.querySelector('#vm-cancel').onclick = closeModal;
  goBtn.onclick = async ()=>{
    if(!photo) return;
    goBtn.disabled = true; goBtn.textContent = '🧠 Asking the AI…';
    out.innerHTML = '<div class="small mut" style="margin:8px 0">Sending the photo to Google\'s vision model…</div>';
    let desc;
    try{
      desc = await callVisionMatch(photo, key);
    }catch(err){
      out.innerHTML = `<div class="stub-box"><span class="big">⚠️</span><b>Visual Match failed.</b><br><br>${esc(vmErrorText(err))}${err.snippet ? '<br><br><span class=\"small mut\">What the AI sent back: ' + esc(err.snippet) + '...</span>' : ''}</div>`;
      goBtn.disabled = false; goBtn.textContent = '🔍 Try again';
      return;
    }
    const conf = Math.max(0, Math.min(100, +desc.confidence||0));
    const cands = scoreVisualMatch(desc);
    const customPrefill = ()=>({ ai:true, name:desc.casting_guess||'', series:desc.series_text||'', photo:photo,
      notes:'Visual Match: ' + (desc.notes||'') });
    if(!cands.length){
      out.innerHTML = `<div class="stub-box"><span class="big">🤷</span><b>Couldn't identify it.</b><br><br>
        ${desc.notes ? 'What the AI saw: ' + esc(desc.notes) + '<br><br>' : ''}No catalog release matched confidently — and we won't guess.<br><br>
        <b>Photo tips:</b> front 3/4 angle, good light, car filling the frame, card text readable if it's still carded.</div>
        <button class="btn sec block" id="vm-custom2">＋ Add as custom car with my photo</button>`;
      out.querySelector('#vm-custom2').onclick = ()=>{ closeModal(); openCustomAdd(customPrefill()); };
      goBtn.disabled = false; goBtn.textContent = '🔍 Try again with this photo';
      return;
    }
    const paintConfirm = x=>{
      const c = x.c;
      const sameName = catalog().filter(y=>y.name===c.name);
      out.innerHTML = `
        ${catImgHTML(c, true)}
        <h3 style="margin-top:10px">${esc(c.name)}</h3>
        <div class="small mut">${esc(c.brand)} · ${esc(c.series)} · ${esc(c.year)} · ${esc(c.scale||'')}</div>
        <div class="cpills" style="margin-top:8px">
          ${c.color && c.color!=='None' ? `<span class="pill">${esc(c.color)}</span>` : ''}
          ${c.wheels ? `<span class="pill">${esc(c.wheels)}</span>` : ''}
          ${c.sku ? `<span class="pill mono">${esc(c.sku)}</span>` : ''}
          <span class="pill acc">${x.pct}% match</span>
        </div>
        ${sameName.length>1 ? `<div class="notice" style="margin-top:10px">⚠️ One of <b>${sameName.length} releases</b> with this name — check the color and wheels match yours, or pick a different release below:</div>
        <div id="vm-vars">${sameName.map(y=>`
          <div class="g-item" data-vmv="${y.id}">${thumbHTML(y)}
            <div class="g-info"><div class="n">${esc(y.color && y.color!=='None' ? y.color : y.name)}</div>
            <div class="m">${esc(y.year)} · ${esc(y.series)}${y.wheels ? ' · ' + esc(y.wheels) : ''}</div></div>
            ${y.id===c.id ? '<div class="vm-pct">✓</div>' : ''}</div>`).join('')}</div>` : ''}
        <button class="btn pri block" id="vm-add">✓ Add this exact car</button>
        <button class="btn ghost block" id="vm-back">← Back to matches</button>`;
      out.querySelector('#vm-back').onclick = paintResults;
      out.querySelector('#vm-add').onclick = async ()=>{
        closeModal();
        const id = await addToCollection(c.id);
        if(id!=null) go('detail', id);
      };
      const vars = out.querySelector('#vm-vars');
      if(vars) vars.addEventListener('click', e=>{
        const row = e.target.closest('[data-vmv]'); if(!row) return;
        const y = catById(row.dataset.vmv); if(!y || y.id===c.id) return;
        paintConfirm({ c:y, pct:x.pct, reasons:x.reasons });
      });
    };
    const paintResults = ()=>{
      const seen = [desc.color, desc.vehicle_words, desc.vehicle_type].filter(Boolean).map(esc).join(' · ');
      out.innerHTML = `
        <div class="vi-ai"><div class="small mut">What the AI saw <span class="badge">${conf}% confident</span></div>
        ${desc.casting_guess ? `<div style="font-weight:700;font-size:16px;margin:4px 0">${esc(desc.casting_guess)}</div>` : ''}
        ${seen ? `<div class="small">${seen}</div>` : ''}
        ${desc.notes ? `<div class="small mut" style="margin-top:6px">👁 ${esc(desc.notes)}</div>` : ''}</div>
        <div class="sec-title" style="margin-top:10px">Closest catalog releases — tap the exact one</div>
        ${cands.map((x,i)=>`
          <div class="g-item" data-vm="${i}">${thumbHTML(x.c)}
            <div class="g-info"><div class="n">${esc(x.c.name)}</div>
            <div class="m">${esc(x.c.brand)} · ${esc(x.c.series)} · ${esc(x.c.year)}${x.c.color && x.c.color!=='None' ? ' · ' + esc(x.c.color) : ''}</div>
            <div class="vm-reasons">${x.reasons.map(esc).join(' · ')}</div></div>
            <div class="vm-pct">${x.pct}%</div></div>`).join('')}
        <button class="btn ghost block" id="vm-none">None of these</button>
        <div class="small mut" style="margin-top:8px">Match % is how strongly the photo description fits each release — always check the color and wheels against your car before adding.</div>`;
      goBtn.style.display = 'none';
      out.querySelectorAll('[data-vm]').forEach(row=>row.addEventListener('click', ()=>paintConfirm(cands[+row.dataset.vm])));
      out.querySelector('#vm-none').onclick = ()=>{
        out.innerHTML = `<div class="notice">No problem — the AI can miss. Retake the photo, search the catalog yourself, or add the car as a custom entry with your photo attached.</div>
          <button class="btn sec block" id="vm-retake">📷 Retake photo</button>
          <button class="btn sec block" id="vm-search">🔍 Search the catalog</button>
          <button class="btn sec block" id="vm-custom3">＋ Add as custom car with my photo</button>`;
        out.querySelector('#vm-retake').onclick = ()=>camInp.click();
        out.querySelector('#vm-search').onclick = ()=>{ closeModal(); go('catalog'); };
        out.querySelector('#vm-custom3').onclick = ()=>{ closeModal(); openCustomAdd(customPrefill()); };
      };
    };
    paintResults();
  };
}

async function identifyCarFlow(it){
  const photos = it.photos||[];
  if(!photos.length){ toast('Add a photo of the car first 📸'); return; }
  const key = visionKey();
  if(!key && !getToken()){
    modal(`<h3>✨ Identify from photo</h3>
      <div class="stub-box"><span class="big">🔑</span>
      <b>Two ways to switch on photo ID:</b><br><br>
      <b>1 · Sign in</b> — accounts use Chasiq's built-in AI automatically. No key to paste, nothing to set up.<br><br>
      <b>2 · Your own key</b> — add a free Google AI Studio key under <b>More → ✨ AI visual ID</b> (get one at aistudio.google.com/apikey). It stays on this device — it's only ever sent to Google's API.</div>
      <button class="btn pri block" id="vi-signin">Sign in to use built-in AI</button>
      <button class="btn sec block" id="vi-goset">Use my own AI Studio key</button>
      <button class="btn ghost block" onclick="document.getElementById('modal-root').innerHTML=''">Cancel</button>`);
    document.getElementById('vi-signin').onclick = ()=>{ closeModal(); go('more'); };
    document.getElementById('vi-goset').onclick = ()=>{ closeModal(); go('more'); };
    return;
  }
  const veil = modal(`<h3>✨ Identify from photo</h3>
    <div class="form">
      <div class="frow"><label>Photo to identify</label>
        <div class="photos" id="vi-pick">${photos.map((p,i)=>`<img src="${p}" data-vi="${i}" class="${i===0?'vi-sel':''}" alt="photo ${i+1}" style="${i===0?'outline:2px solid var(--acc)':''}">`).join('')}</div>
        <div class="small mut">Tap a photo to choose it, then Identify.</div></div>
      <div id="vi-result"></div>
      <button class="btn pri block" id="vi-go">🔍 Identify this car</button>
      <button class="btn ghost block" id="vi-cancel">Cancel</button>
    </div>`);
  let sel = 0;
  veil.querySelector('#vi-pick').addEventListener('click', e=>{
    const im = e.target.closest('[data-vi]'); if(!im) return;
    sel = +im.dataset.vi;
    veil.querySelectorAll('#vi-pick img').forEach(x=>x.style.outline='');
    im.style.outline = '2px solid var(--acc)';
  });
  veil.querySelector('#vi-cancel').onclick = closeModal;
  veil.querySelector('#vi-go').onclick = async ()=>{
    const btn = veil.querySelector('#vi-go'), out = veil.querySelector('#vi-result');
    btn.disabled = true; btn.textContent = '🧠 Asking the AI…';
    out.innerHTML = '<div class="small mut" style="margin:8px 0">Sending the photo to Google\'s vision model…</div>';
    try{
      const r = await callVisionIdentify(photos[sel], key);
      const conf = Math.max(0, Math.min(100, +r.confidence||0));
      if(!r.casting || conf===0){
        out.innerHTML = `<div class="stub-box"><span class="big">🤷</span><b>Couldn't identify it.</b><br><br>The AI couldn't confidently name this car.${r.notes?'<br><br>What it saw: '+esc(r.notes):''}<br><br>Try a clearer photo — front 3/4 angle, good light.</div>`;
        btn.disabled = false; btn.textContent = '🔍 Try again';
        return;
      }
      const cands = fuzzyCandidates(r.casting, r.brand);
      out.innerHTML = `
        <div class="vi-ai"><div class="small mut">AI identification <span class="badge">${conf}% confident</span></div>
        <div style="font-weight:700;font-size:16px;margin:4px 0">${esc(r.casting)}</div>
        <div class="small">${esc(r.brand||'')} ${r.series?'· '+esc(r.series):''} ${r.year?'· '+esc(r.year):''}</div>
        ${r.notes?`<div class="small mut" style="margin-top:6px">👁 ${esc(r.notes)}</div>`:''}</div>
        <div class="sec-title" style="margin-top:10px">Confirm against the catalog</div>
        ${cands.length ? cands.map((x,i)=>`
          <div class="g-item">${thumbHTML(x.c)}
            <div class="g-info"><div class="n">${esc(x.c.name)}</div>
            <div class="m">${esc(x.c.brand)} · ${esc(x.c.series)} · ${esc(x.c.year)}</div></div>
            <button class="btn pri sm" data-viadd="${i}">Review &amp; add</button></div>`).join('')
        : '<div class="notice">No close catalog matches — you can still add it as a custom car with the AI details pre-filled.</div>'}
        <button class="btn sec block" id="vi-custom" style="margin-top:8px">＋ Add as custom (AI details pre-filled)</button>
        <div class="small mut" style="margin-top:8px">Nothing is added automatically — you confirm first. The AI can be wrong; check the notes.</div>`;
      const prefillBase = { ai:true, name:r.casting, brand:r.brand||'', series:r.series||'', year:String(r.year||''), scale:'1:64', photo:photos[sel],
        notes:'AI visual ID ('+conf+'%): '+(r.notes||'') };
      out.querySelectorAll('[data-viadd]').forEach(b=>b.addEventListener('click', ()=>{
        const x = cands[+b.dataset.viadd];
        closeModal();
        openCustomAdd(Object.assign({}, prefillBase, { cid:x.c.id, brand:x.c.brand, name:x.c.name, series:x.c.series, year:String(x.c.year), scale:x.c.scale }));
      }));
      out.querySelector('#vi-custom').addEventListener('click', ()=>{ closeModal(); openCustomAdd(prefillBase); });
      btn.style.display = 'none';
    }catch(err){
      const msg = String(err.message||err);
      let friendly = 'Something went wrong talking to the vision API.';
      if(msg.indexOf('vision-api-401')===0||msg.indexOf('vision-api-400')===0) friendly = 'Google rejected the key ('+msg.split(':')[0].replace('vision-api-','HTTP ')+'). Check it under More → AI visual ID — it must be a valid AI Studio key.';
      else if(msg.indexOf('vision-api-429')===0) friendly = 'Rate limited by Google (HTTP 429). Wait a minute and try again.';
      else if(msg.indexOf('vision-unavailable')===0) friendly = 'Chasiq\'s built-in AI isn\'t switched on yet. For now, add your free Google AI Studio key under More → AI visual ID — it stays on this device.';
      else if(msg.indexOf('vision-quota')===0) friendly = 'You\'ve used today\'s built-in AI identifications for your plan — they reset tomorrow. Or add your own free AI Studio key under More → AI visual ID.';
      else if(msg.indexOf('vision-no-json')===0) friendly = 'The AI answered but not in the expected format. Try again.';
      else if(msg.indexOf('Failed to fetch')>=0||msg.indexOf('NetworkError')>=0) friendly = 'Network error — check your connection and try again.';
      out.innerHTML = `<div class="stub-box"><span class="big">⚠️</span><b>Identification failed.</b><br><br>${esc(friendly)}</div>`;
      btn.disabled = false; btn.textContent = '🔍 Try again';
    }
  };
}

})();
