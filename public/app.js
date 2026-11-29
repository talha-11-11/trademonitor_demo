{
const STEPS = ['Pending', 'Loading', 'In transit', 'Delivered'];
let S = null, filter = 'all', lastTop = null, formReady = false;
const $ = id => document.getElementById(id);
const gbp = v => '£' + Math.round(v).toLocaleString('en-GB');
const esc = s => String(s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const tm = iso => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

const api = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
  .then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'Request failed'); return j; });

function render() {
  if (!S) return;
  const co = id => S.companies.find(c => c.id === id), pr = id => S.products.find(p => p.id === id);
  const st = (c, p) => (S.stock.find(x => x.company_id === c && x.product_id === p) || { qty: 0 }).qty;
  const total = S.stock.reduce((a, x) => a + x.qty, 0);
  const value = S.stock.reduce((a, x) => a + x.qty * pr(x.product_id).price, 0);
  const lowN = S.stock.filter(x => x.qty < S.low).length;
  const open = S.orders.filter(o => o.step < 3).length, transit = S.orders.filter(o => o.step === 2).length;
  const vis = filter === 'all' ? S.companies : S.companies.filter(c => c.id === filter);

  const k = [['Cases in stock', total.toLocaleString('en-GB'), 'all 3 warehouses'], ['Stock value', gbp(value), 'at trade price'],
    ['Sales today', gbp(S.salesToday), 'UK time, live'], ['Open orders', open, transit + ' in transit'], ['Low stock alerts', lowN, 'under ' + S.low + ' cases']];
  $('kpis').innerHTML = k.map(x => `<div class="kpi"><span>${x[0]}</span><strong>${esc(x[1])}</strong><br><em>${esc(x[2])}</em></div>`).join('');

  $('board').innerHTML = vis.map(c => `<div class="wh"><h3>${esc(c.name)}</h3><small>${esc(c.area)}</small>` +
    S.products.map(p => { const v = st(c.id, p.id); return `<div class="row ${v < S.low ? 'low' : ''}"><span>${esc(p.name)}</span><span class="n">${v}</span><div class="bar"><b style="width:${Math.min(100, v / 900 * 100)}%"></b></div></div>`; }).join('') + `</div>`).join('');

  const top = S.events[0]?.id;
  $('feed').innerHTML = S.events.map((f, i) => `<li class="${i === 0 && lastTop && top !== lastTop ? 'new' : ''}"><time>${tm(f.at)}</time><span>${f.kind ? `<span class="tag ${esc(f.kind)}">${f.kind === 'w' ? 'Alert' : f.kind === 'g' ? 'Delivered' : 'New'}</span> ` : ''}${esc(f.msg)}</span></li>`).join('');
  lastTop = top;

  const ov = S.orders.filter(o => filter === 'all' || o.company_id === filter);
  $('orders').innerHTML = ov.length ? ov.map(o => `<tr><td><strong>${esc(o.no)}</strong></td><td>${esc(co(o.company_id).name)}</td><td>${o.type === 'in' ? 'Buy in' : 'Sell out'}</td><td>${esc(pr(o.product_id).name)}</td><td class="r">${o.qty}</td><td class="r">${gbp(o.value)}</td><td><span class="tag ${['y', '', '', 'g'][o.step]}">${STEPS[o.step]}</span>${o.step < 3 ? ` <button type="button" data-adv="${esc(o.no)}" style="min-height:36px;padding:0 10px;font-size:14px">Next step</button>` : ''}</td></tr>`).join('') : '<tr><td colspan="7">No orders for this company yet.</td></tr>';

  $('ledger').innerHTML = vis.map(c => { const a = S.accounts.find(x => x.company_id === c.id) || { bought: 0, sold: 0 }, b = a.sold - a.bought;
    return `<tr><td><strong>${esc(c.name)}</strong></td><td>${esc(c.area)}</td><td class="r">${gbp(a.bought)}</td><td class="r">${gbp(a.sold)}</td><td class="r" style="color:${b >= 0 ? 'var(--ok)' : 'var(--warn)'}">${b >= 0 ? '+' : '−'}${gbp(Math.abs(b))}</td></tr>`; }).join('');

  $('pause').textContent = S.paused ? 'Resume live' : 'Pause live';
  $('live').classList.toggle('paused', S.paused);
  $('clock').textContent = S.paused ? 'Paused' : 'Live · ' + new Date(S.serverTime).toLocaleTimeString('en-GB');

  $('tabs').innerHTML = [{ id: 'all', name: 'All companies' }, ...S.companies].map(c => `<button type="button" data-f="${esc(c.id)}" aria-pressed="${c.id === filter}">${esc(c.name)}</button>`).join('');
  if (!formReady) {
    $('fCo').innerHTML = S.companies.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
    $('fPr').innerHTML = S.products.map(p => `<option value="${esc(p.id)}">${esc(p.name)} · £${p.price.toFixed(2)}</option>`).join('');
    formReady = true;
  }
  draw();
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
  es.onmessage = e => { S = JSON.parse(e.data); render(); };
  es.onerror = () => { $('clock').textContent = 'Reconnecting…'; };
}

$('tabs').addEventListener('click', e => { const b = e.target.closest('[data-f]'); if (!b) return; filter = b.dataset.f; render(); });
$('orders').addEventListener('click', e => { const b = e.target.closest('[data-adv]'); if (!b) return; b.disabled = true; api(`/api/orders/${encodeURIComponent(b.dataset.adv)}/advance`).catch(() => { b.disabled = false; }); });
$('pause').addEventListener('click', () => api('/api/pause', { paused: !(S && S.paused) }));
$('reset').addEventListener('click', e => { e.target.disabled = true; api('/api/reset').finally(() => { e.target.disabled = false; }); });
$('form').addEventListener('submit', e => {
  e.preventDefault();
  const m = $('fMsg');
  api('/api/orders', { company: $('fCo').value, type: $('fType').value, product: $('fPr').value, qty: $('fQty').value })
    .then(r => { m.textContent = `${r.no} placed — watch it move through the steps.`; })
    .catch(err => { m.textContent = err.message; });
});
connect();
}
