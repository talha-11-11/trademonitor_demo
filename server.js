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
const STEPS = ['Pending', 'Loading', 'In transit', 'Delivered'];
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
                   ['hb', 'in', 'gin', 150, 0], ['cl', 'out', 'ora', 80, 1], ['av', 'in', 'cola', 240, 2]])
    await addOrder(...o);
  await log('Night stock count synced from 3 warehouses');
  await log('Low stock: Energy Drink at Clifton Fizz', 'w');
  const t = await totalStock();
  for (let i = 0; i < 20; i++) await q('INSERT INTO snapshots(total) VALUES ($1)', [t + rnd(-60, 60)]);
}

async function addOrder(c, type, p, qty, step = 0) {
  const [{ price }] = await q('SELECT price FROM products WHERE id=$1', [p]);
  const [o] = await q(`INSERT INTO orders(no,company_id,type,product_id,qty,value,step)
    VALUES ('BR-'||nextval('order_seq'),$1,$2,$3,$4,$5,$6) RETURNING *`, [c, type, p, qty, qty * price, step]);
  return o;
}
const log = (msg, kind = '') => q('INSERT INTO events(msg,kind) VALUES ($1,$2)', [msg, kind]);
const totalStock = async () => (await q('SELECT COALESCE(SUM(qty),0)::int AS t FROM stock'))[0].t;
const names = async () => {
  const c = Object.fromEntries((await q('SELECT id,name FROM companies')).map(r => [r.id, r.name]));
  const p = Object.fromEntries((await q('SELECT id,name,price FROM products')).map(r => [r.id, r]));
  return { c, p };
};

async function advance(no) {
  const [o] = await q('SELECT * FROM orders WHERE no=$1', [no]);
  if (!o || o.step >= 3) return false;
  const { c, p } = await names();
  const step = o.step + 1;
  await q('UPDATE orders SET step=$1 WHERE no=$2', [step, no]);
  if (step === 3) {
    if (o.type === 'in') {
      await q('UPDATE stock SET qty=LEAST(qty+$1, 1080) WHERE company_id=$2 AND product_id=$3', [o.qty, o.company_id, o.product_id]);
      await q('UPDATE accounts SET bought=bought+$1 WHERE company_id=$2', [o.value, o.company_id]);
      await log(`${no} delivered: +${o.qty} cases into ${first(c[o.company_id])}`, 'g');
    } else {
      await q('UPDATE stock SET qty=GREATEST(qty-$1, 0) WHERE company_id=$2 AND product_id=$3', [o.qty, o.company_id, o.product_id]);
      await q('UPDATE accounts SET sold=sold+$1 WHERE company_id=$2', [o.value, o.company_id]);
      await log(`${no} delivered to ${first(c[o.company_id])}: −${o.qty} cases`, 'g');
    }
  } else await log(`${no} ${STEPS[step].toLowerCase()} (${short(p[o.product_id].name)})`);
  return true;
}

let paused = false, busy = false;
async function tick() {
  if (paused || busy) return;
  busy = true;
  try {
    const { c, p } = await names();
    const r = Math.random();
    if (r < 0.45) {
      const ci = pick(Object.keys(c)), pi = pick(Object.keys(p)), qty = rnd(4, 30);
      const [s] = await q('SELECT qty FROM stock WHERE company_id=$1 AND product_id=$2', [ci, pi]);
      if (s && s.qty > qty) {
        const val = qty * p[pi].price;
        await q('UPDATE stock SET qty=qty-$1 WHERE company_id=$2 AND product_id=$3', [qty, ci, pi]);
        await q('UPDATE accounts SET sold=sold+$1 WHERE company_id=$2', [val, ci]);
        await q('INSERT INTO sales(company_id,product_id,qty,value) VALUES ($1,$2,$3,$4)', [ci, pi, qty, val]);
        await log(`${qty} cases ${short(p[pi].name)} sold from ${first(c[ci])}`);
        if (s.qty - qty < LOW && s.qty >= LOW) await log(`Low stock: ${short(p[pi].name)} at ${short(c[ci])}`, 'w');
      }
    } else if (r < 0.85) {
      const open = await q('SELECT no FROM orders WHERE step<3 ORDER BY random() LIMIT 1');
      if (open[0]) await advance(open[0].no);
    } else {
      const ci = pick(Object.keys(c)), pi = pick(Object.keys(p)), t = Math.random() < 0.5 ? 'in' : 'out', qty = rnd(3, 20) * 10;
      const o = await addOrder(ci, t, pi, qty);
      await log(`New ${t === 'in' ? 'purchase' : 'sale'} ${o.no}: ${qty} cases with ${first(c[ci])}`, 'y');
    }
    await afterChange();
  } catch (e) { console.error('tick', e.message); }
  finally { busy = false; }
}

async function afterChange() {
  await q('INSERT INTO snapshots(total) SELECT COALESCE(SUM(qty),0) FROM stock');
  // keep tables small for the demo
  await q('DELETE FROM snapshots WHERE id NOT IN (SELECT id FROM snapshots ORDER BY id DESC LIMIT 40)');
  await q('DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 200)');
  await q(`DELETE FROM orders WHERE step=3 AND no NOT IN (SELECT no FROM orders ORDER BY created_at DESC LIMIT 30)`);
  broadcast(await state());
}

async function state() {
  const [companies, products, stock, orders, events, accounts, hist, [today]] = await Promise.all([
    q('SELECT * FROM companies ORDER BY name'),
    q('SELECT * FROM products ORDER BY name'),
    q('SELECT company_id, product_id, qty FROM stock'),
    q('SELECT * FROM orders ORDER BY created_at DESC LIMIT 12'),
    q('SELECT id, at, msg, kind FROM events ORDER BY id DESC LIMIT 30'),
    q('SELECT * FROM accounts'),
    q('SELECT total FROM snapshots ORDER BY id DESC LIMIT 40'),
    q(`SELECT COALESCE(SUM(value),0) AS v FROM sales WHERE at >= date_trunc('day', now() AT TIME ZONE 'Europe/London') AT TIME ZONE 'Europe/London'`)
  ]);
  return { companies, products, stock, orders, events, accounts, history: hist.map(h => h.total).reverse(),
           salesToday: today.v, paused, low: LOW, serverTime: new Date().toISOString() };
}

// ---- SSE ----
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
    const o = await addOrder(company, type, product, qty);
    const { c } = await names();
    await log(`You placed ${o.no}: ${qty} cases ${type === 'in' ? 'from' : 'to'} ${first(c[company])}`, 'y');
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
app.post('/api/reset', async (_, res, next) => {
  try {
    await q('DROP TABLE IF EXISTS snapshots, sales, events, orders, accounts, stock, products, companies CASCADE; DROP SEQUENCE IF EXISTS order_seq;');
    await init();
    broadcast(await state());
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: 'Server error' }); });

init().then(() => {
  app.listen(PORT, () => console.log(`FizzTrade running on :${PORT}`));
  if (SIMULATE) setInterval(tick, TICK_MS);
}).catch(e => { console.error('DB init failed:', e.message); process.exit(1); });
