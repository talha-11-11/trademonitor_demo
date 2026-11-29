// FizzTrade Live Monitor — Express + Postgres (Neon) + Server-Sent Events
const express = require('express');
const path = require('path');
const { Pool, types } = require('pg');

types.setTypeParser(1700, v => parseFloat(v)); // numeric -> number
types.setTypeParser(20, v => parseInt(v, 10));  // bigint  -> number

const PORT = process.env.PORT || 3000;
const SIMULATE = process.env.SIMULATE !== 'false';
const TICK_MS = parseInt(process.env.TICK_MS || '3000', 10);
const LOW = 120;

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Add your Neon connection string.');
  process.exit(1);
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
  max: 5
});

// ---------- Sample master data (fictional businesses, real Bristol areas) ----------
const COMPANIES = [
  ['av', 'Avonside Beverages Ltd', 'Avonmouth, BS11'],
  ['cl', 'Clifton Fizz Wholesale', 'Clifton, BS8'],
  ['hb', 'Harbourside Drinks Co.', 'Bedminster, BS3']
];
const PRODUCTS = [
  ['cola', 'Cola 330ml can ×24', 9.6],
  ['lem', 'Lemonade 2L ×6', 7.2],
  ['ora', 'Orange Fizz 500ml ×24', 13.8],
  ['wat', 'Sparkling Water 500ml ×24', 8.4],
  ['gin', 'Ginger Beer 330ml ×24', 12.5],
  ['nrg', 'Energy Drink 250ml ×24', 16.9]
];
// Map places: warehouses (partner companies), suppliers (inbound), customers (outbound)
const PLACES = [
  { id: 'av', kind: 'warehouse', name: 'Avonside Beverages Ltd', lat: 51.5048, lon: -2.6985 },
  { id: 'cl', kind: 'warehouse', name: 'Clifton Fizz Wholesale', lat: 51.4560, lon: -2.6190 },
  { id: 'hb', kind: 'warehouse', name: 'Harbourside Drinks Co.', lat: 51.4395, lon: -2.5985 },
  { id: 's1', kind: 'supplier', name: 'Severnside Bottling Plant', lat: 51.5470, lon: -2.6560 },
  { id: 's2', kind: 'supplier', name: 'Eastgate Import Depot', lat: 51.4890, lon: -2.5560 },
  { id: 'c1', kind: 'customer', name: 'Cabot Mini Mart', lat: 51.4590, lon: -2.5880 },
  { id: 'c2', kind: 'customer', name: 'Gloucester Road Convenience', lat: 51.4770, lon: -2.5915 },
  { id: 'c3', kind: 'customer', name: 'Southville Corner Shop', lat: 51.4445, lon: -2.6060 },
  { id: 'c4', kind: 'customer', name: 'Redland Superstore', lat: 51.4705, lon: -2.6070 },
  { id: 'c5', kind: 'customer', name: 'Easton Food & Wine', lat: 51.4630, lon: -2.5650 },
  { id: 'c6', kind: 'customer', name: 'Filton Leisure Centre', lat: 51.5070, lon: -2.5740 },
  { id: 'c7', kind: 'customer', name: 'Hotwells Pub Company', lat: 51.4490, lon: -2.6160 },
  { id: 'c8', kind: 'customer', name: 'Kingswood Cash & Carry', lat: 51.4570, lon: -2.5060 },
  { id: 'c9', kind: 'customer', name: 'Knowle Express Store', lat: 51.4300, lon: -2.5750 },
  { id: 'c10', kind: 'customer', name: 'Henleaze Café Supplies', lat: 51.4860, lon: -2.6060 }
];
const CUSTOMERS = PLACES.filter(p => p.kind === 'customer').map(p => p.id);
const SUPPLIERS = PLACES.filter(p => p.kind === 'supplier').map(p => p.id);
const placeName = id => (PLACES.find(p => p.id === id) || {}).name || id;

const STEPS = ['Pending', 'Loading', 'In transit', 'Delivered'];
const DELAY_REASONS = ['traffic on the M32', 'roadworks on Cumberland Basin', 'congestion at Avonmouth docks', 'heavy traffic on the A4'];
const short = s => s.split(' ').slice(0, 2).join(' ');
const first = s => s.split(' ')[0];
const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const pick = a => a[Math.floor(Math.random() * a.length)];

async function q(text, params) { return (await pool.query(text, params)).rows; }

async function init() {
  await q(`
  CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, area TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, name TEXT NOT NULL, price NUMERIC(10,2) NOT NULL);
  CREATE TABLE IF NOT EXISTS stock (company_id TEXT REFERENCES companies(id), product_id TEXT REFERENCES products(id),
    qty INT NOT NULL DEFAULT 0, PRIMARY KEY (company_id, product_id));
  CREATE TABLE IF NOT EXISTS accounts (company_id TEXT PRIMARY KEY REFERENCES companies(id),
    bought NUMERIC(14,2) NOT NULL DEFAULT 0, sold NUMERIC(14,2) NOT NULL DEFAULT 0);
  CREATE SEQUENCE IF NOT EXISTS order_seq START 1041;
  CREATE TABLE IF NOT EXISTS orders (no TEXT PRIMARY KEY, company_id TEXT REFERENCES companies(id),
    type TEXT NOT NULL CHECK (type IN ('in','out')), product_id TEXT REFERENCES products(id),
    qty INT NOT NULL, value NUMERIC(14,2) NOT NULL, step INT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now());
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS party_id TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS transit_at TIMESTAMPTZ;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS duration_s INT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delayed TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
  CREATE TABLE IF NOT EXISTS events (id SERIAL PRIMARY KEY, at TIMESTAMPTZ DEFAULT now(), msg TEXT NOT NULL, kind TEXT DEFAULT '');
  CREATE TABLE IF NOT EXISTS sales (id SERIAL PRIMARY KEY, at TIMESTAMPTZ DEFAULT now(), company_id TEXT, product_id TEXT, qty INT, value NUMERIC(14,2));
  CREATE TABLE IF NOT EXISTS snapshots (id SERIAL PRIMARY KEY, at TIMESTAMPTZ DEFAULT now(), total INT NOT NULL);
  `);
  const [{ n }] = await q('SELECT count(*)::int AS n FROM companies');
  if (n === 0) await seed();
}

async function seed() {
  for (const c of COMPANIES) await q('INSERT INTO companies VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', c);
  for (const p of PRODUCTS) await q('INSERT INTO products VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', p);
  for (const [i, c] of COMPANIES.entries())
    for (const [j, p] of PRODUCTS.entries())
      await q('INSERT INTO stock VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [c[0], p[0], 180 + ((i * 7 + j * 13) % 9) * 70]);
  await q(`UPDATE stock SET qty=105 WHERE company_id='cl' AND product_id='nrg'`);
  await q(`UPDATE stock SET qty=96 WHERE company_id='hb' AND product_id='lem'`);
  for (const a of [['av', 18420, 22950], ['cl', 9310, 14280], ['hb', 12760, 11040]])
    await q('INSERT INTO accounts VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', a);
  for (const o of [['hb', 'out', 'lem', 60, 1], ['cl', 'in', 'nrg', 300, 2], ['av', 'out', 'wat', 120, 3],
                   ['hb', 'in', 'gin', 150, 0], ['cl', 'out', 'ora', 80, 2], ['av', 'in', 'cola', 240, 2], ['hb', 'out', 'cola', 90, 2]]) {
    const ord = await addOrder(...o.slice(0, 4), 0);
    for (let s = 0; s < o[4]; s++) await advance(ord.no, true);
  }
  // past sales for today's charts
  for (let i = 0; i < 24; i++) {
    const c = pick(COMPANIES)[0], p = pick(PRODUCTS), qty = rnd(5, 30);
    await q(`INSERT INTO sales(at,company_id,product_id,qty,value) VALUES (now() - ($1||' minutes')::interval,$2,$3,$4,$5)`, [rnd(5, 300), c, p[0], qty, qty * p[2]]);
  }
  await q('DELETE FROM events');
  await log('Night stock count synced from 3 warehouses');
  await log('Low stock: Energy Drink at Clifton Fizz', 'w');
  const t = await totalStock();
  for (let i = 0; i < 20; i++) await q('INSERT INTO snapshots(total) VALUES ($1)', [t + rnd(-60, 60)]);
}

async function addOrder(c, type, p, qty, step = 0, party) {
  const [{ price }] = await q('SELECT price FROM products WHERE id=$1', [p]);
  const partyId = party || (type === 'in' ? pick(SUPPLIERS) : pick(CUSTOMERS));
  const [o] = await q(`INSERT INTO orders(no,company_id,type,product_id,qty,value,step,party_id)
    VALUES ('BR-'||nextval('order_seq'),$1,$2,$3,$4,$5,$6,$7) RETURNING *`, [c, type, p, qty, qty * price, step, partyId]);
  return o;
}
const log = (msg, kind = '') => q('INSERT INTO events(msg,kind) VALUES ($1,$2)', [msg, kind]);
const totalStock = async () => (await q('SELECT COALESCE(SUM(qty),0)::int AS t FROM stock'))[0].t;
const names = async () => {
  const c = Object.fromEntries((await q('SELECT id,name FROM companies')).map(r => [r.id, r.name]));
  const p = Object.fromEntries((await q('SELECT id,name,price FROM products')).map(r => [r.id, r]));
  return { c, p };
};

// Move an order one step forward. Loading -> In transit starts a truck on the map.
async function advance(no, quiet = false) {
  const [o] = await q('SELECT * FROM orders WHERE no=$1', [no]);
  if (!o || o.step >= 3) return false;
  const { c, p } = await names();
  const step = o.step + 1;
  if (step === 2) {
    const delayed = Math.random() < 0.12 ? pick(DELAY_REASONS) : null;
    const dur = Math.round(rnd(50, 80) * (delayed ? 1.6 : 1));
    await q('UPDATE orders SET step=2, transit_at=now(), duration_s=$1, delayed=$2 WHERE no=$3', [dur, delayed, no]);
    if (!quiet) {
      await log(`${no} truck left ${o.type === 'in' ? placeName(o.party_id) : first(c[o.company_id])} → ${o.type === 'in' ? first(c[o.company_id]) : placeName(o.party_id)}`);
      if (delayed) await log(`${no} delayed: ${delayed}. ETA pushed back`, 'w');
    }
    return true;
  }
  await q('UPDATE orders SET step=$1, delivered_at=CASE WHEN $1=3 THEN now() ELSE delivered_at END WHERE no=$2', [step, no]);
  if (step === 3) {
    if (o.type === 'in') {
      await q('UPDATE stock SET qty=LEAST(qty+$1, 1080) WHERE company_id=$2 AND product_id=$3', [o.qty, o.company_id, o.product_id]);
      await q('UPDATE accounts SET bought=bought+$1 WHERE company_id=$2', [o.value, o.company_id]);
      if (!quiet) await log(`${no} delivered: +${o.qty} cases into ${first(c[o.company_id])}`, 'g');
    } else {
      await q('UPDATE stock SET qty=GREATEST(qty-$1, 0) WHERE company_id=$2 AND product_id=$3', [o.qty, o.company_id, o.product_id]);
      await q('UPDATE accounts SET sold=sold+$1 WHERE company_id=$2', [o.value, o.company_id]);
      await q('INSERT INTO sales(company_id,product_id,qty,value) VALUES ($1,$2,$3,$4)', [o.company_id, o.product_id, o.qty, o.value]);
      if (!quiet) await log(`${no} delivered to ${placeName(o.party_id)}: −${o.qty} cases`, 'g');
    }
  } else if (!quiet) await log(`${no} ${STEPS[step].toLowerCase()} (${short(p[o.product_id].name)})`);
  return true;
}

// ---------- Weather (real, from Open-Meteo, no API key) ----------
let weather = null;
const WMO = c => c === 0 ? 'Clear' : c <= 3 ? 'Partly cloudy' : c <= 48 ? 'Fog' : c <= 57 ? 'Drizzle' : c <= 67 ? 'Rain' : c <= 77 ? 'Snow' : c <= 82 ? 'Showers' : 'Thunderstorm';
async function loadWeather() {
  try {
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=51.4545&longitude=-2.5879&current=temperature_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,weather_code&timezone=Europe%2FLondon&forecast_days=5';
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    weather = {
      live: true, temp: j.current.temperature_2m, wind: j.current.wind_speed_10m, sky: WMO(j.current.weather_code),
      days: j.daily.time.map((d, i) => ({ date: d, max: j.daily.temperature_2m_max[i], sky: WMO(j.daily.weather_code[i]) }))
    };
  } catch (e) {
    if (!weather) {
      const base = 9;
      weather = { live: false, temp: base, wind: 14, sky: 'Partly cloudy',
        days: [0, 1, 2, 3, 4].map(i => ({ date: new Date(Date.now() + i * 864e5).toISOString().slice(0, 10), max: base + [1, 3, 0, 4, 2][i], sky: ['Partly cloudy', 'Clear', 'Rain', 'Clear', 'Showers'][i] })) };
    }
  }
}

// Demand model: soft drink demand rises ~4% per °C above 15°C, falls ~2% per °C below
const demandFactor = t => 1 + (t >= 15 ? (t - 15) * 0.04 : (t - 15) * 0.02);
let paused = false, busy = false, heatwave = false;
const effTemp = () => (heatwave ? 31 : (weather ? weather.temp : 12));

async function tick() {
  if (paused || busy) return;
  busy = true;
  try {
    const { c, p } = await names();
    // deliver trucks that have arrived
    const arrived = await q(`SELECT no FROM orders WHERE step=2 AND transit_at IS NOT NULL AND now() >= transit_at + (duration_s||' seconds')::interval`);
    for (const a of arrived) await advance(a.no);

    const boost = demandFactor(effTemp());
    const r = Math.random();
    if (r < 0.45 * Math.min(1.6, boost)) {
      const ci = pick(Object.keys(c)), pi = pick(Object.keys(p)), qty = Math.max(2, Math.round(rnd(3, 18) * boost));
      const [s] = await q('SELECT qty FROM stock WHERE company_id=$1 AND product_id=$2', [ci, pi]);
      if (s && s.qty > qty) {
        const val = qty * p[pi].price;
        await q('UPDATE stock SET qty=qty-$1 WHERE company_id=$2 AND product_id=$3', [qty, ci, pi]);
        await q('UPDATE accounts SET sold=sold+$1 WHERE company_id=$2', [val, ci]);
        await q('INSERT INTO sales(company_id,product_id,qty,value) VALUES ($1,$2,$3,$4)', [ci, pi, qty, val]);
        await log(`${qty} cases ${short(p[pi].name)} sold from ${first(c[ci])}`, 's');
        if (s.qty - qty < LOW && s.qty >= LOW) await log(`Low stock: ${short(p[pi].name)} at ${short(c[ci])}`, 'w');
      }
    } else if (r < 0.78) {
      // keep the map readable: at most 9 trucks on the road at once
      const [{ n: onRoad }] = await q('SELECT count(*)::int AS n FROM orders WHERE step=2');
      const open = await q(`SELECT no FROM orders WHERE step<${onRoad >= 9 ? 1 : 2} ORDER BY random() LIMIT 1`);
      if (open[0]) await advance(open[0].no);
    } else {
      // like a real buyer: restock a low line that has nothing on the way
      const lows = await q(`SELECT s.company_id, s.product_id, s.qty FROM stock s WHERE s.qty < $1 AND NOT EXISTS
        (SELECT 1 FROM orders o WHERE o.type='in' AND o.step<3 AND o.company_id=s.company_id AND o.product_id=s.product_id)`, [LOW]);
      if (lows.length && Math.random() < 0.7) {
        const l = pick(lows), qty = Math.ceil((400 - l.qty) / 10) * 10;
        const o = await addOrder(l.company_id, 'in', l.product_id, qty);
        await log(`Auto-reorder ${o.no}: ${qty} cases ${short(p[l.product_id].name)} for ${first(c[l.company_id])}`, 'y');
        await afterChange(); return;
      }
      const ci = pick(Object.keys(c)), pi = pick(Object.keys(p)), t = Math.random() < 0.5 ? 'in' : 'out', qty = rnd(3, 20) * 10;
      const o = await addOrder(ci, t, pi, qty);
      await log(`New ${t === 'in' ? 'purchase' : 'sale'} ${o.no}: ${qty} cases ${t === 'in' ? 'from ' + placeName(o.party_id) : 'for ' + placeName(o.party_id)}`, 'y');
    }
    await afterChange();
  } catch (e) { console.error('tick', e.message); }
  finally { busy = false; }
}

async function afterChange() {
  await q('INSERT INTO snapshots(total) SELECT COALESCE(SUM(qty),0) FROM stock');
  await q('DELETE FROM snapshots WHERE id NOT IN (SELECT id FROM snapshots ORDER BY id DESC LIMIT 40)');
  await q('DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 200)');
  await q(`DELETE FROM orders WHERE step=3 AND no NOT IN (SELECT no FROM orders ORDER BY created_at DESC LIMIT 40)`);
  broadcast(await state());
}

const TODAY = `at >= date_trunc('day', now() AT TIME ZONE 'Europe/London') AT TIME ZONE 'Europe/London'`;
async function state() {
  const [companies, products, stock, orders, events, accounts, hist, [today], byProduct, byCompany, [{ deliveredToday }]] = await Promise.all([
    q('SELECT * FROM companies ORDER BY name'),
    q('SELECT * FROM products ORDER BY name'),
    q('SELECT company_id, product_id, qty FROM stock'),
    q(`SELECT no, company_id, type, product_id, qty, value, step, party_id, delayed, duration_s, created_at,
       EXTRACT(EPOCH FROM transit_at)*1000 AS transit_ms FROM orders ORDER BY created_at DESC LIMIT 14`),
    q('SELECT id, at, msg, kind FROM events ORDER BY id DESC LIMIT 30'),
    q('SELECT * FROM accounts'),
    q('SELECT total FROM snapshots ORDER BY id DESC LIMIT 40'),
    q(`SELECT COALESCE(SUM(value),0) AS v, COALESCE(SUM(qty),0)::int AS cases FROM sales WHERE ${TODAY}`),
    q(`SELECT product_id, SUM(qty)::int AS qty, SUM(value) AS value FROM sales WHERE ${TODAY} GROUP BY product_id`),
    q(`SELECT company_id, SUM(value) AS value FROM sales WHERE ${TODAY} GROUP BY company_id`),
    q(`SELECT count(*)::int AS "deliveredToday" FROM orders WHERE delivered_at IS NOT NULL AND delivered_at >= date_trunc('day', now() AT TIME ZONE 'Europe/London') AT TIME ZONE 'Europe/London'`)
  ]);
  // in-transit trucks are always included even if older than the latest 14 orders
  const transit = await q(`SELECT no, company_id, type, product_id, qty, value, step, party_id, delayed, duration_s, created_at,
       EXTRACT(EPOCH FROM transit_at)*1000 AS transit_ms FROM orders WHERE step=2`);
  // reorder suggestions: low stock lines, top up to 400 cases, cheapest route = same company
  const pmap = Object.fromEntries(products.map(p => [p.id, p]));
  const reorder = stock.filter(s => s.qty < LOW).map(s => {
    const incoming = transit.concat(orders).filter(o => o.type === 'in' && o.step < 3 && o.company_id === s.company_id && o.product_id === s.product_id)
      .reduce((a, o, i, arr) => arr.findIndex(x => x.no === o.no) === i ? a + o.qty : a, 0);
    const need = Math.max(0, Math.ceil((400 - s.qty - incoming) / 10) * 10);
    return { ...s, incoming, suggest: need, cost: need * pmap[s.product_id].price };
  });
  const t = effTemp(), f = demandFactor(t);
  const outlook = (weather ? weather.days : []).map((d, i) => {
    const tt = heatwave ? 31 - i : d.max; const ff = demandFactor(tt);
    return { ...d, max: tt, factor: ff, cases: Math.round(1450 * ff) };
  });
  return {
    companies, products, stock, accounts, events, places: PLACES,
    orders, transit, reorder, byProduct, byCompany, outlook,
    history: hist.map(h => h.total).reverse(),
    salesToday: today.v, casesToday: today.cases, deliveredToday,
    weather: weather && { ...weather, temp: heatwave ? 31 : weather.temp, sky: heatwave ? 'Clear, hot' : weather.sky },
    demandFactor: f, heatwave, paused, low: LOW, serverTime: Date.now()
  };
}

// ---------- SSE ----------
const clients = new Set();
function broadcast(s) {
  const data = `data: ${JSON.stringify(s)}\n\n`;
  for (const res of clients) res.write(data);
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_, res) => res.send('ok'));
app.get('/api/state', async (_, res, next) => { try { res.json(await state()); } catch (e) { next(e); } });
app.get('/api/stream', async (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  clients.add(res);
  try { res.write(`data: ${JSON.stringify(await state())}\n\n`); } catch {}
  const hb = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(hb); clients.delete(res); });
});

app.post('/api/orders', async (req, res, next) => {
  try {
    const { company, type, product } = req.body || {};
    const qty = parseInt(req.body?.qty, 10);
    if (!['in', 'out'].includes(type) || !(qty > 0 && qty <= 2000)) return res.status(400).json({ error: 'Enter between 1 and 2,000 cases.' });
    const [s] = await q('SELECT qty FROM stock WHERE company_id=$1 AND product_id=$2', [company, product]);
    if (!s) return res.status(400).json({ error: 'Unknown company or product.' });
    if (type === 'out' && s.qty < qty) return res.status(400).json({ error: `Only ${s.qty} cases in that warehouse.` });
    const party = PLACES.some(p => p.id === req.body?.party) ? req.body.party : undefined;
    const o = await addOrder(company, type, product, qty, 0, party);
    const { c } = await names();
    await log(`You placed ${o.no}: ${qty} cases ${type === 'in' ? 'into' : 'from'} ${first(c[company])}`, 'y');
    await afterChange();
    res.json({ ok: true, no: o.no });
  } catch (e) { next(e); }
});
app.post('/api/orders/:no/advance', async (req, res, next) => {
  try { const ok = await advance(req.params.no); if (ok) await afterChange(); res.json({ ok }); } catch (e) { next(e); }
});
app.post('/api/pause', async (req, res, next) => {
  try { paused = !!req.body?.paused; broadcast(await state()); res.json({ paused }); } catch (e) { next(e); }
});
app.post('/api/scenario', async (req, res, next) => {
  try {
    heatwave = !!req.body?.heatwave;
    await log(heatwave ? 'Scenario: heatwave 31°C — demand forecast raised' : 'Scenario off: back to live Bristol weather', heatwave ? 'w' : '');
    await afterChange(); res.json({ heatwave });
  } catch (e) { next(e); }
});
app.post('/api/reset', async (_, res, next) => {
  try {
    while (busy) await new Promise(r => setTimeout(r, 100));
    busy = true;
    await q('DROP TABLE IF EXISTS snapshots, sales, events, orders, accounts, stock, products, companies CASCADE; DROP SEQUENCE IF EXISTS order_seq;');
    heatwave = false;
    await init();
    busy = false;
    broadcast(await state());
    res.json({ ok: true });
  } catch (e) { busy = false; next(e); }
});

// ---------- CSV exports ----------
const csv = rows => {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const cell = v => { const s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\n');
};
const sendCsv = (res, name, rows) => { res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` }); res.send('﻿' + csv(rows)); };
app.get('/api/export/stock.csv', async (_, res, next) => {
  try { sendCsv(res, 'fizztrade-stock.csv', await q(`SELECT c.name AS company, c.area, p.name AS product, s.qty AS cases, p.price AS price_gbp, s.qty*p.price AS value_gbp
    FROM stock s JOIN companies c ON c.id=s.company_id JOIN products p ON p.id=s.product_id ORDER BY c.name, p.name`)); } catch (e) { next(e); }
});
app.get('/api/export/orders.csv', async (_, res, next) => {
  try {
    const rows = await q(`SELECT o.no AS order_no, o.created_at, c.name AS company, CASE WHEN o.type='in' THEN 'Buy in' ELSE 'Sell out' END AS type,
      p.name AS product, o.qty AS cases, o.value AS value_gbp, o.step, o.party_id, o.delayed AS delay_reason
      FROM orders o JOIN companies c ON c.id=o.company_id JOIN products p ON p.id=o.product_id ORDER BY o.created_at DESC`);
    sendCsv(res, 'fizztrade-orders.csv', rows.map(r => ({ ...r, step: STEPS[r.step], party_id: undefined, counterparty: placeName(r.party_id) })).map(({ party_id, ...r }) => r));
  } catch (e) { next(e); }
});

app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: 'Server error' }); });

init().then(async () => {
  await loadWeather();
  setInterval(loadWeather, 15 * 60 * 1000);
  app.listen(PORT, () => console.log(`FizzTrade running on :${PORT}`));
  if (SIMULATE) setInterval(tick, TICK_MS);
}).catch(e => { console.error('DB init failed:', e.message); process.exit(1); });
