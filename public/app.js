{
const STEPS = ['Pending', 'Loading', 'In transit', 'Delivered'];
let S = null, filter = 'all', lastTop = 0, formReady = false, offset = 0, firstLoad = true;
const $ = id => document.getElementById(id);
const gbp = v => '£' + Math.round(v).toLocaleString('en-GB');
const num = v => Math.round(v).toLocaleString('en-GB');
const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const tm = iso => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const now = () => Date.now() + offset;

// mobile table labels
new MutationObserver(() => { for (const c of document.querySelectorAll('.stack td:not([data-l])')) { let i = 0, p = c; while (p = p.previousElementSibling) i += p.colSpan; c.dataset.l = c.closest('table').rows[0].cells[i]?.textContent || ''; } })
  .observe(document.body, { childList: true, subtree: true });

const api = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
  .then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'Request failed'); return j; });

// ---------------- Map ----------------
const dark = matchMedia('(prefers-color-scheme: dark)').matches;
const map = L.map('leaf', { zoomControl: true, attributionControl: true, scrollWheelZoom: false }).setView([51.468, -2.60], 12);
L.tileLayer(`https://{s}.basemaps.cartocdn.com/${dark ? 'dark_all' : 'light_all'}/{z}/{x}/{y}{r}.png`, {
  maxZoom: 19, subdomains: 'abcd', attribution: '&copy; OpenStreetMap contributors &copy; CARTO'
}).addTo(map);
map.on('click', () => map.scrollWheelZoom.enable());

const LAYERS = { warehouses: ['Warehouses', L.layerGroup().addTo(map)], customers: ['Customers', L.layerGroup().addTo(map)],
  suppliers: ['Suppliers', L.layerGroup().addTo(map)], routes: ['Routes', L.layerGroup().addTo(map)], trucks: ['Trucks', L.layerGroup().addTo(map)] };
$('layers').innerHTML = Object.entries(LAYERS).map(([k, [n]]) => `<label><input type="checkbox" data-layer="${k}" checked>${n}</label>`).join('');
$('layers').addEventListener('change', e => { const k = e.target.dataset.layer; if (!k) return; e.target.checked ? LAYERS[k][1].addTo(map) : map.removeLayer(LAYERS[k][1]); });

const TRUCK = '<svg viewBox="0 0 24 24"><path d="M3 5h11v9h1V8h3.5L22 12v4h-1.5a2.5 2.5 0 0 1-5 0h-5a2.5 2.5 0 0 1-5 0H3zm15 4.5V12h2.6l-1.8-2.5zM8 15.2a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6zm10 0a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6z"/></svg>';
const whMarkers = {}, trucks = {}, routes = {};
let placesDrawn = false;
const P = id => S.places.find(p => p.id === id);

function drawPlaces() {
  for (const p of S.places) {
    if (p.kind === 'customer') {
      L.circleMarker([p.lat, p.lon], { radius: 6, color: '#fff', weight: 2, fillColor: '#6d6a6b', fillOpacity: 1 })
        .bindTooltip(esc(p.name)).addTo(LAYERS.customers[1]);
    } else if (p.kind === 'supplier') {
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: '<div class="sum"></div>', iconSize: [14, 14] }) })
        .bindTooltip(esc(p.name) + ' (supplier)').addTo(LAYERS.suppliers[1]);
    } else {
      whMarkers[p.id] = L.marker([p.lat, p.lon], { icon: whIcon(p, 0) }).bindPopup('').addTo(LAYERS.warehouses[1]);
    }
  }
  map.fitBounds(L.latLngBounds(S.places.map(p => [p.lat, p.lon])), { padding: [30, 30] });
  placesDrawn = true;
}
function whIcon(p, low) {
  const init = p.name.split(' ').map(w => w[0]).slice(0, 2).join('');
  return L.divIcon({ className: '', iconSize: [0, 0], html: `<div class="whm ${low ? 'bad' : ''}"><b>${esc(init)}</b><span>${esc(p.name.split(' ')[0])}${low ? ' · ' + low + ' low' : ''}</span></div>` });
}
// curved path between two places
function curve(a, b) {
  const mx = (a.lat + b.lat) / 2, my = (a.lon + b.lon) / 2, dx = b.lat - a.lat, dy = b.lon - a.lon;
  const c = { lat: mx - dy * 0.18, lon: my + dx * 0.18 };
  return t => [(1 - t) ** 2 * a.lat + 2 * (1 - t) * t * c.lat + t ** 2 * b.lat, (1 - t) ** 2 * a.lon + 2 * (1 - t) * t * c.lon + t ** 2 * b.lon];
}
const ends = o => { const w = P(o.company_id), x = P(o.party_id) || w; return o.type === 'in' ? [x, w] : [w, x]; };
const progress = o => o.transit_ms ? Math.min(0.995, Math.max(0, (now() - o.transit_ms) / (o.duration_s * 1000))) : 0;
const eta = o => { const s = Math.max(0, Math.round((o.transit_ms + o.duration_s * 1000 - now()) / 1000)); return s > 59 ? Math.ceil(s / 60) + ' min' : s + ' s'; };

function syncMap() {
  if (!placesDrawn) drawPlaces();
  for (const c of S.companies) {
    const m = whMarkers[c.id]; if (!m) continue;
    const rows = S.stock.filter(s => s.company_id === c.id), low = rows.filter(s => s.qty < S.low);
    m.setIcon(whIcon(P(c.id), low.length));
    const tot = rows.reduce((a, s) => a + s.qty, 0), inbound = S.transit.filter(o => o.company_id === c.id && o.type === 'in').length, outbound = S.transit.filter(o => o.company_id === c.id && o.type === 'out').length;
    m.setPopupContent(`<h4>${esc(c.name)}</h4>${esc(c.area)}<br><strong>${num(tot)}</strong> cases in stock<br>${inbound} inbound · ${outbound} outbound trucks` +
      (low.length ? `<br><span style="color:#b3261e">Low: ${low.map(s => esc(S.products.find(p => p.id === s.product_id).name.split(' ').slice(0, 2).join(' '))).join(', ')}</span>` : ''));
  }
  const live = new Set(S.transit.map(o => o.no));
  for (const no of Object.keys(trucks)) if (!live.has(no)) { LAYERS.trucks[1].removeLayer(trucks[no].m); LAYERS.routes[1].removeLayer(routes[no]); delete trucks[no]; delete routes[no]; }
  for (const o of S.transit) {
    const [a, b] = ends(o); if (!a || !b) continue;
    const f = curve(a, b), pr = S.products.find(p => p.id === o.product_id);
    if (!trucks[o.no]) {
      routes[o.no] = L.polyline(Array.from({ length: 31 }, (_, i) => f(i / 30)), { color: o.type === 'in' ? '#1f6fb2' : '#e8590c', weight: 3, opacity: .55, dashArray: '6 8' }).addTo(LAYERS.routes[1]);
      trucks[o.no] = { f, m: L.marker(f(progress(o)), { icon: L.divIcon({ className: '', iconSize: [0, 0], html: `<div class="trk ${o.type} ${o.delayed ? 'late' : ''}">${TRUCK}</div>` }) }).addTo(LAYERS.trucks[1]) };
      trucks[o.no].m.bindTooltip('');
    }
    trucks[o.no].o = o;
    trucks[o.no].m.setTooltipContent(`<strong>${esc(o.no)}</strong> · ${o.qty} cases ${esc(pr.name.split(' ').slice(0, 2).join(' '))}<br>${esc(a.name)} → ${esc(b.name)}<br>ETA ${eta(o)}${o.delayed ? '<br><span style="color:#b3261e">Delayed: ' + esc(o.delayed) + '</span>' : ''}`);
  }
}
// smooth truck movement
setInterval(() => {
  if (!S) return;
  for (const t of Object.values(trucks)) {
    t.m.setLatLng(t.f(progress(t.o)));
    const el = t.m.getTooltip(); if (el && el.isOpen()) el.setContent(el.getContent().replace(/ETA [^<]+/, 'ETA ' + eta(t.o)));
  }
  document.querySelectorAll('[data-prog]').forEach(b => { const o = S.transit.find(x => x.no === b.dataset.prog); if (o) b.style.width = (progress(o) * 100).toFixed(1) + '%'; });
}, 250);

// ---------------- Render ----------------
function render() {
  const co = id => S.companies.find(c => c.id === id), pr = id => S.products.find(p => p.id === id);
  const st = (c, p) => (S.stock.find(x => x.company_id === c && x.product_id === p) || { qty: 0 }).qty;
  const total = S.stock.reduce((a, x) => a + x.qty, 0);
  const value = S.stock.reduce((a, x) => a + x.qty * pr(x.product_id).price, 0);
  const lowN = S.stock.filter(x => x.qty < S.low).length, late = S.transit.filter(o => o.delayed).length;
  const vis = filter === 'all' ? S.companies : S.companies.filter(c => c.id === filter);

  const k = [['Cases in stock', num(total), 'across 3 warehouses'], ['Stock value', gbp(value), 'at trade price'],
    ['Sales today', gbp(S.salesToday), num(S.casesToday) + ' cases'], ['Trucks on the road', S.transit.length, late ? late + ' delayed' : 'all on time'],
    ['Delivered today', S.deliveredToday, 'orders completed'], ['Alerts', lowN + late, lowN + ' low stock · ' + late + ' late']];
  $('kpis').innerHTML = k.map(x => `<div class="kpi"><span>${x[0]}</span><strong>${esc(x[1])}</strong><br><em>${esc(x[2])}</em></div>`).join('');

  // weather
  const w = S.weather;
  if (w) {
    const pct = Math.round((S.demandFactor - 1) * 100);
    $('weather').innerHTML = `<div class="head" style="margin:0 0 8px"><h2>Bristol weather</h2><span class="tag ${S.heatwave ? 'w' : w.live ? 'g' : ''}">${S.heatwave ? 'Scenario' : w.live ? 'Live' : 'Estimate'}</span></div>
      <div class="now"><span class="t">${Math.round(w.temp)}°C</span><div>${esc(w.sky)}<br><span class="sub" style="margin:0">Wind ${Math.round(w.wind)} km/h</span></div></div>
      <p style="margin:10px 0 0;font-size:15px">Soft drink demand today: <strong style="color:${pct >= 0 ? 'var(--ok)' : 'var(--warn)'}">${pct >= 0 ? '+' : ''}${pct}%</strong> vs a 15°C day</p>`;
  }
  // feed + toasts
  const top = S.events[0]?.id || 0;
  if (!firstLoad) for (const e of S.events.filter(e => e.id > lastTop && (e.kind === 'w' || e.kind === 'g')).slice(0, 3)) toast(e);
  $('feed').innerHTML = S.events.map((f, i) => `<li class="${i === 0 && lastTop && top !== lastTop ? 'new' : ''}"><time>${tm(f.at)}</time><span>${f.kind ? `<span class="tag ${esc(f.kind)}">${{ w: 'Alert', g: 'Delivered', y: 'New', s: 'Sale' }[f.kind] || ''}</span> ` : ''}${esc(f.msg)}</span></li>`).join('');
  lastTop = top; firstLoad = false;

  // stock board
  $('tabs').innerHTML = [{ id: 'all', name: 'All companies' }, ...S.companies].map(c => `<button type="button" data-f="${esc(c.id)}" aria-pressed="${c.id === filter}">${esc(c.name)}</button>`).join('');
  $('board').innerHTML = vis.map(c => `<div class="wh"><h3>${esc(c.name)}</h3><small>${esc(c.area)}</small>` +
    S.products.map(p => { const v = st(c.id, p.id); return `<div class="row ${v < S.low ? 'low' : ''}"><span>${esc(p.name)}</span><span class="n">${v}</span><div class="bar"><b style="width:${Math.min(100, v / 900 * 100)}%"></b></div></div>`; }).join('') + `</div>`).join('');

  // insights: outlook
  $('outSub').textContent = S.heatwave ? 'Heatwave scenario: forecast raised to 31°C.' : `Expected cases per day, from the ${S.weather?.live ? 'live' : 'estimated'} Bristol forecast.`;
  const maxC = Math.max(...S.outlook.map(d => d.cases), 1);
  $('outlook').innerHTML = S.outlook.map((d, i) => `<div class="hb"><span>${i === 0 ? 'Today' : new Date(d.date).toLocaleDateString('en-GB', { weekday: 'short' })} · ${Math.round(d.max)}°</span><div class="tr"><b class="${d.factor > 1.05 ? 'hot' : ''}" style="width:${d.cases / maxC * 100}%"></b></div><span class="v">${num(d.cases)}</span></div>`).join('');
  // reorder
  $('reorder').innerHTML = S.reorder.length ? S.reorder.map(r => `<div class="ro"><div><strong>${esc(pr(r.product_id).name)}</strong><small>${esc(co(r.company_id).name)} · ${r.qty} left${r.incoming ? ' · ' + r.incoming + ' on the way' : ''}</small></div>` +
    (r.suggest > 0 ? `<button type="button" class="small btn-p" data-ro="${esc(r.company_id)}|${esc(r.product_id)}|${r.suggest}">Order ${r.suggest} · ${gbp(r.cost)}</button>` : `<span class="tag g">Covered</span>`) + `</div>`).join('') : '<p class="empty">All lines are above the low-stock level.</p>';
  // sales by product / company
  const bp = S.products.map(p => ({ n: p.name.split(' ').slice(0, 2).join(' '), v: (S.byProduct.find(x => x.product_id === p.id) || { value: 0 }).value })).sort((a, b) => b.v - a.v);
  const mp = Math.max(...bp.map(x => x.v), 1);
  $('byProduct').innerHTML = bp.map(x => `<div class="hb"><span>${esc(x.n)}</span><div class="tr"><b style="width:${x.v / mp * 100}%"></b></div><span class="v">${gbp(x.v)}</span></div>`).join('');
  const bc = S.companies.map(c => ({ n: c.name.split(' ')[0], v: (S.byCompany.find(x => x.company_id === c.id) || { value: 0 }).value }));
  const mc = Math.max(...bc.map(x => x.v), 1);
  $('byCompany').innerHTML = bc.map(x => `<div class="hb"><span>${esc(x.n)}</span><div class="tr"><b style="width:${x.v / mc * 100}%;background:var(--blue)"></b></div><span class="v">${gbp(x.v)}</span></div>`).join('');

  // orders
  const all = [...S.transit, ...S.orders].filter((o, i, a) => a.findIndex(x => x.no === o.no) === i).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const ov = all.filter(o => filter === 'all' || o.company_id === filter).slice(0, 14);
  $('orderRows').innerHTML = ov.length ? ov.map(o => { const [a, b] = ends(o); return `<tr><td><strong>${esc(o.no)}</strong></td><td>${esc(co(o.company_id).name)}</td><td>${o.type === 'in' ? 'Buy in' : 'Sell out'}</td><td>${esc(pr(o.product_id).name)}</td><td>${esc(a?.name)} → ${esc(b?.name)}</td><td class="r">${o.qty}</td><td class="r">${gbp(o.value)}</td>
    <td><span class="tag ${o.delayed && o.step === 2 ? 'w' : ['y', '', '', 'g'][o.step]}">${o.delayed && o.step === 2 ? 'Delayed' : STEPS[o.step]}</span>${o.step === 2 ? ` <span class="sub">ETA ${eta(o)}</span><div class="prog"><b data-prog="${esc(o.no)}" style="width:${progress(o) * 100}%"></b></div>` : ''}${o.step < 3 ? ` <button type="button" class="small" data-adv="${esc(o.no)}">${o.step === 2 ? 'Mark delivered' : 'Next step'}</button>` : ''}</td></tr>`; }).join('') : '<tr><td colspan="8">No orders for this company yet.</td></tr>';

  // accounts
  $('ledger').innerHTML = vis.map(c => { const a = S.accounts.find(x => x.company_id === c.id) || { bought: 0, sold: 0 }, b = a.sold - a.bought;
    return `<tr><td><strong>${esc(c.name)}</strong></td><td>${esc(c.area)}</td><td class="r">${gbp(a.bought)}</td><td class="r">${gbp(a.sold)}</td><td class="r" style="color:${b >= 0 ? 'var(--ok)' : 'var(--warn)'}">${b >= 0 ? '+' : '−'}${gbp(Math.abs(b))}</td></tr>`; }).join('');

  $('pause').textContent = S.paused ? 'Resume live' : 'Pause live';
  $('heat').setAttribute('aria-pressed', S.heatwave);
  $('heat').textContent = S.heatwave ? 'Heatwave on' : 'Heatwave scenario';
  $('live').classList.toggle('paused', S.paused);
  $('clock').textContent = S.paused ? 'Paused' : 'Live · ' + new Date(S.serverTime).toLocaleTimeString('en-GB');
  if (!formReady) {
    $('fCo').innerHTML = S.companies.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
    $('fPr').innerHTML = S.products.map(p => `<option value="${esc(p.id)}">${esc(p.name)} · £${p.price.toFixed(2)}</option>`).join('');
    formReady = true;
  }
  syncMap(); draw();
}

function toast(e) {
  const d = document.createElement('div');
  d.className = 'toast ' + e.kind; d.textContent = e.msg;
  $('toasts').prepend(d);
  setTimeout(() => d.remove(), 4500);
  while ($('toasts').children.length > 3) $('toasts').lastChild.remove();
}

const s = $('spark');
function draw() {
  if (!S) return;
  const hist = S.history.length > 1 ? S.history : [0, 0];
  const W = s.clientWidth, H = s.clientHeight; if (!W || !H) return;
  const mn = Math.min(...hist), mx = Math.max(...hist), pad = 24, sp = Math.max(1, mx - mn);
  const pts = hist.map((v, i) => [pad + i * (W - pad * 2) / (hist.length - 1), H - pad - (v - mn) / sp * (H - pad * 2)]);
  const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' '); const l = pts[pts.length - 1];
  s.innerHTML = `<path d="${d} L${l[0]} ${H - pad} L${pad} ${H - pad}Z" fill="#7a142418"/><path d="${d}" fill="none" stroke="var(--cola)" stroke-width="2.5" stroke-linejoin="round"/><circle cx="${l[0]}" cy="${l[1]}" r="5" fill="var(--lemon)" stroke="var(--cola)" stroke-width="2"/>` +
    (W > 520 ? `<text x="${pad}" y="14" font-size="13" fill="var(--mute)">${mx.toLocaleString('en-GB')} cases</text><text x="${pad}" y="${H - 6}" font-size="13" fill="var(--mute)">${mn.toLocaleString('en-GB')}</text>` : '');
}
const ro = new ResizeObserver(draw); ro.observe(s);

function connect() {
  const es = new EventSource('/api/stream');
  es.onmessage = e => { S = JSON.parse(e.data); offset = S.serverTime - Date.now(); render(); };
  es.onerror = () => { $('clock').textContent = 'Reconnecting…'; };
}

// ---------------- Events ----------------
$('tabs').addEventListener('click', e => { const b = e.target.closest('[data-f]'); if (!b) return; filter = b.dataset.f; render(); if (filter !== 'all') { const p = P(filter); map.flyTo([p.lat, p.lon], 13); } });
$('orderRows').addEventListener('click', e => { const b = e.target.closest('[data-adv]'); if (!b) return; b.disabled = true; api(`/api/orders/${encodeURIComponent(b.dataset.adv)}/advance`).catch(() => { b.disabled = false; }); });
$('reorder').addEventListener('click', e => { const b = e.target.closest('[data-ro]'); if (!b) return; const [company, product, qty] = b.dataset.ro.split('|'); b.disabled = true;
  api('/api/orders', { company, product, qty, type: 'in' }).then(r => toast({ kind: 'g', msg: `${r.no} created: ${qty} cases on order` })).catch(err => { b.disabled = false; toast({ kind: 'w', msg: err.message }); }); });
$('pause').addEventListener('click', () => api('/api/pause', { paused: !(S && S.paused) }));
$('heat').addEventListener('click', () => api('/api/scenario', { heatwave: !(S && S.heatwave) }));
$('reset').addEventListener('click', e => { e.target.disabled = true; Object.keys(trucks).forEach(no => { LAYERS.trucks[1].removeLayer(trucks[no].m); LAYERS.routes[1].removeLayer(routes[no]); delete trucks[no]; delete routes[no]; });
  api('/api/reset').finally(() => { e.target.disabled = false; }); });
$('form').addEventListener('submit', e => {
  e.preventDefault();
  const m = $('fMsg');
  api('/api/orders', { company: $('fCo').value, type: $('fType').value, product: $('fPr').value, qty: $('fQty').value })
    .then(r => { m.textContent = `${r.no} placed — watch it move through the steps and onto the map.`; })
    .catch(err => { m.textContent = err.message; });
});
connect();
}
