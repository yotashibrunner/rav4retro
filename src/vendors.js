// Vendors (marketplace sellers).
//
// Money: the customer pays once, through the store's Stripe account. When an order with vendor items
// is paid, each vendor gets a "vendor order" with their items, their shipping charge, the store's cut
// and their payout (items + their shipping - cut). The payout is sent to the vendor's own Stripe
// account (Stripe Connect, Express) with a transfer, either when they mark it shipped (default) or
// right away, per the "payout timing" setting in Admin > Vendors.
//
// The cut per item = price × percent + flat $ per item. Set per vendor, overridable per product.
// The cut is worked out when the customer checks out and saved on the order, so changing a fee later
// never changes an order already placed. Store discount codes come out of the store's share.
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { db, UPLOAD_DIR, getSetting, setSetting, getCategories, parseProduct, token, slugify } = require('./db');

// ---------- schema ----------
db.exec(`
CREATE TABLE IF NOT EXISTS vendors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  phone TEXT DEFAULT '',
  about TEXT DEFAULT '',
  pw_hash TEXT,
  invite_token TEXT,
  invite_expires TEXT,
  fee_pct REAL DEFAULT 15,            -- percent of the item price
  fee_flat INTEGER DEFAULT 0,         -- cents per item
  ship_flat INTEGER DEFAULT 0,        -- cents, charged once per order to US addresses
  ship_free_over INTEGER DEFAULT 0,   -- cents, 0 = never free
  ship_intl INTEGER,                  -- cents, NULL = US only
  stripe_account TEXT,
  payouts_ready INTEGER DEFAULT 0,    -- Stripe account can receive transfers
  bank_ready INTEGER DEFAULT 0,       -- Stripe can pay out to their bank
  active INTEGER DEFAULT 1,
  auto_approve INTEGER DEFAULT 0,     -- new products go live without review
  admin_notes TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS vendor_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  items TEXT NOT NULL,
  subtotal INTEGER NOT NULL, shipping INTEGER NOT NULL, fee INTEGER NOT NULL, payout INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'to_ship',          -- to_ship | shipped | cancelled
  carrier TEXT, tracking TEXT, vendor_notes TEXT, shipped_at TEXT,
  payout_status TEXT NOT NULL DEFAULT 'held',      -- held | sending | paid | failed | reversed | cancelled
  transfer_id TEXT, payout_error TEXT, paid_out_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(order_id, vendor_id)
);`);
{
  const pcols = db.prepare('PRAGMA table_info(products)').all().map(c => c.name);
  if (!pcols.includes('vendor_id')) db.exec('ALTER TABLE products ADD COLUMN vendor_id INTEGER');
  if (!pcols.includes('fee_pct')) db.exec('ALTER TABLE products ADD COLUMN fee_pct REAL');       // NULL = vendor default
  if (!pcols.includes('fee_flat')) db.exec('ALTER TABLE products ADD COLUMN fee_flat INTEGER'); // NULL = vendor default
  if (!pcols.includes('review')) db.exec("ALTER TABLE products ADD COLUMN review TEXT DEFAULT ''"); // '' | pending | rejected
  const ocols = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
  if (!ocols.includes('vendor_ship')) db.exec("ALTER TABLE orders ADD COLUMN vendor_ship TEXT DEFAULT '{}'");
  if (!ocols.includes('vendor_only')) db.exec('ALTER TABLE orders ADD COLUMN vendor_only INTEGER DEFAULT 0');
}

const money = c => '$' + (Number(c || 0) / 100).toFixed(2);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cents = v => (v === '' || v == null ? null : Math.max(0, Math.round(parseFloat(v) * 100) || 0));
const dollars = c => (c != null ? (c / 100).toFixed(2) : '');
const base = () => (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const stripe = () => require('./commerce').stripe;
const dt = s => (s ? new Date(s.replace(' ', 'T') + (s.includes('Z') ? '' : 'Z')).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) : '');

const get = id => db.prepare('SELECT * FROM vendors WHERE id = ?').get(id);
const ready = v => !!(v && v.active && v.payouts_ready);
// SQL for "product is sellable": house product, or vendor is active with payouts connected
const SELLABLE_SQL = '(vendor_id IS NULL OR vendor_id IN (SELECT id FROM vendors WHERE active = 1 AND payouts_ready = 1))';
const payoutWhen = () => (getSetting('vendor_payout_when') === 'paid' ? 'paid' : 'shipped');

function feeText(pct, flat) {
  const a = [];
  if (pct) a.push(`${+Number(pct).toFixed(2)}%`);
  if (flat) a.push(`${money(flat)} per item`);
  return a.join(' + ') || 'no fee';
}
// store's cut on one cart line, in cents (never more than the line itself)
function lineFee(line, v, p) {
  const pct = p?.fee_pct ?? v.fee_pct ?? 0;
  const flat = p?.fee_flat ?? v.fee_flat ?? 0;
  const total = line.unit * line.qty;
  return Math.min(total, Math.round(total * pct / 100) + flat * line.qty);
}

// ---------- checkout hooks (called from commerce.js) ----------
// Check a vendor product can be sold; returns an error string or null.
function checkSellable(p) {
  if (!p.vendor_id) return null;
  const v = get(p.vendor_id);
  return ready(v) ? null : `${p.title}: not available right now`;
}
// Adds vendor_id/vendor/fee to vendor lines and works out each vendor's shipping charge.
function quote(lines, country) {
  const by = {}, errors = [];
  for (const l of lines) {
    if (!l.vendor_id) continue;
    const v = get(l.vendor_id), p = db.prepare('SELECT fee_pct, fee_flat FROM products WHERE id = ?').get(l.product_id);
    l.vendor = v.name;
    l.fee = lineFee(l, v, p);
    (by[v.id] ||= { v, sub: 0 }).sub += l.unit * l.qty;
  }
  const ship = {};
  for (const { v, sub } of Object.values(by)) {
    if (country !== 'US') {
      if (v.ship_intl == null) { errors.push(`${v.name} ships to the US only. Remove their items or choose United States.`); continue; }
      ship[v.id] = v.ship_intl;
    } else ship[v.id] = v.ship_free_over && sub >= v.ship_free_over ? 0 : v.ship_flat;
  }
  return { ship, errors };
}

// Paid order → one vendor order per vendor, email each vendor, pay out now if set to.
async function onPaid(order) {
  const lines = JSON.parse(order.items).filter(l => l.vendor_id);
  if (!lines.length) return;
  const ship = JSON.parse(order.vendor_ship || '{}');
  const groups = {};
  for (const l of lines) (groups[l.vendor_id] ||= []).push(l);
  for (const [vid, ls] of Object.entries(groups)) {
    const subtotal = ls.reduce((s, l) => s + l.unit * l.qty, 0);
    const fee = ls.reduce((s, l) => s + (l.fee || 0), 0);
    const shipping = ship[vid] || 0;
    const r = db.prepare(`INSERT OR IGNORE INTO vendor_orders (order_id, vendor_id, items, subtotal, shipping, fee, payout) VALUES (?,?,?,?,?,?,?)`)
      .run(order.id, vid, JSON.stringify(ls), subtotal, shipping, fee, subtotal - fee + shipping);
    if (!r.changes) continue;
    const vo = db.prepare('SELECT * FROM vendor_orders WHERE id = ?').get(r.lastInsertRowid);
    const v = get(vid);
    const email = require('./email');
    email.send(v.email, `New order ${order.number}: ship ${ls.reduce((s, l) => s + l.qty, 0)} item(s)`, email.wrap(`<p>You have a new order to ship.</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px">${ls.map(l => `<tr><td style="padding:6px 0;border-bottom:1px solid #eee">${esc(l.title)} × ${l.qty}<br><small style="color:#777">${esc(l.desc || '')}</small></td></tr>`).join('')}</table>
      <p>Your payout: <b>${money(vo.payout)}</b> (${money(subtotal)} items + ${money(shipping)} shipping − ${money(fee)} store fee)${payoutWhen() === 'shipped' ? ', sent when you mark it shipped' : ''}.</p>
      <p><a href="${base()}/vendor/orders/${vo.id}" style="background:#24453a;color:#fff;padding:10px 18px;text-decoration:none;border-radius:4px">Open order &amp; ship-to address</a></p>`)).catch(e => console.error('vendor email', e.message));
    if (payoutWhen() === 'paid') await sendPayout(vo.id).catch(e => console.error('payout', e.message));
  }
}

// Transfer a vendor order's payout to the vendor's Stripe account. Safe to call twice.
async function sendPayout(voId) {
  const s = stripe();
  if (!s) throw new Error('Stripe is not configured');
  const claimed = db.prepare("UPDATE vendor_orders SET payout_status = 'sending', payout_error = NULL WHERE id = ? AND payout_status IN ('held','failed')").run(voId).changes;
  if (!claimed) return;
  const vo = db.prepare('SELECT * FROM vendor_orders WHERE id = ?').get(voId);
  const v = get(vo.vendor_id), o = db.prepare('SELECT * FROM orders WHERE id = ?').get(vo.order_id);
  try {
    if (!v.stripe_account) throw new Error('Vendor has not connected payouts');
    if (vo.payout <= 0) { db.prepare("UPDATE vendor_orders SET payout_status = 'paid', paid_out_at = CURRENT_TIMESTAMP WHERE id = ?").run(vo.id); return; }
    const pi = o.stripe_payment_intent ? await s.paymentIntents.retrieve(o.stripe_payment_intent) : null;
    const t = await s.transfers.create({
      amount: vo.payout, currency: 'usd', destination: v.stripe_account, transfer_group: o.number,
      ...(pi?.latest_charge ? { source_transaction: typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge.id } : {}),
      description: `${o.number} payout`, metadata: { site: 'rav4retro', order: o.number, vendor_order: String(vo.id) },
    }, { idempotencyKey: `rr-vo-${vo.id}` });
    db.prepare("UPDATE vendor_orders SET payout_status = 'paid', transfer_id = ?, paid_out_at = CURRENT_TIMESTAMP WHERE id = ?").run(t.id, vo.id);
  } catch (e) {
    db.prepare("UPDATE vendor_orders SET payout_status = 'failed', payout_error = ? WHERE id = ?").run(String(e.message).slice(0, 500), vo.id);
    require('./email').send(process.env.ADMIN_EMAIL, `Vendor payout failed: ${o.number}`, `<p>${esc(v.name)}: ${money(vo.payout)}. ${esc(e.message)}</p><p><a href="${base()}/admin/orders/${o.id}">Open order</a></p>`).catch(() => {});
    throw e;
  }
}

async function reversePayout(voId) {
  const vo = db.prepare('SELECT * FROM vendor_orders WHERE id = ?').get(voId);
  if (!vo?.transfer_id || vo.payout_status !== 'paid') throw new Error('Nothing to reverse');
  await stripe().transfers.createReversal(vo.transfer_id, {}, { idempotencyKey: `rr-rev-${vo.id}` });
  db.prepare("UPDATE vendor_orders SET payout_status = 'reversed' WHERE id = ?").run(vo.id);
}

function onCancel(orderId) {
  db.prepare("UPDATE vendor_orders SET status = 'cancelled' WHERE order_id = ? AND status = 'to_ship'").run(orderId);
  db.prepare("UPDATE vendor_orders SET payout_status = 'cancelled' WHERE order_id = ? AND payout_status IN ('held','failed')").run(orderId);
}

async function markShipped(vo, { carrier, tracking, notes }) {
  db.prepare(`UPDATE vendor_orders SET status = 'shipped', carrier = ?, tracking = ?, vendor_notes = ?, shipped_at = COALESCE(shipped_at, CURRENT_TIMESTAMP) WHERE id = ?`)
    .run(carrier || null, tracking || null, notes || null, vo.id);
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(vo.order_id);
  const v = get(vo.vendor_id);
  // vendor-only order and every vendor has shipped: the whole order is shipped
  if (o.vendor_only && !db.prepare("SELECT 1 FROM vendor_orders WHERE order_id = ? AND status = 'to_ship'").get(o.id) && ['paid', 'printing'].includes(o.status)) {
    db.prepare("UPDATE orders SET status = 'shipped', shipped_at = COALESCE(shipped_at, CURRENT_TIMESTAMP) WHERE id = ?").run(o.id);
  }
  if (vo.status !== 'shipped') {
    const email = require('./email');
    const items = JSON.parse(vo.items).map(l => `${esc(l.title)} × ${l.qty}`).join('<br>');
    email.send(o.email, `Part of order ${o.number} shipped`, email.wrap(`<p>These items from your order <b>${o.number}</b> are on the way, shipped by ${esc(v.name)}:</p><p>${items}</p>
      ${tracking ? `<p>${esc(carrier || 'Tracking')}: <b>${esc(tracking)}</b></p>` : ''}<p><a href="${email.orderUrl(o)}">View your order</a></p>`)).catch(e => console.error(e.message));
  }
  if (payoutWhen() === 'shipped') await sendPayout(vo.id).catch(e => console.error('payout', e.message));
}

// ---------- shared bits for pages ----------
const VO_STATUS = { to_ship: 'To ship', shipped: 'Shipped', cancelled: 'Cancelled' };
const PAY_STATUS = { held: 'Held until shipped', sending: 'Sending', paid: 'Paid out', failed: 'Failed', reversed: 'Reversed', cancelled: 'Cancelled' };
const pill = (s, map, cls = s) => `<span class="pill s-${esc(cls)}">${esc(map[s] || s)}</span>`;
const payPill = vo => pill(vo.payout_status, { ...PAY_STATUS, held: payoutWhen() === 'shipped' ? 'Held until shipped' : 'Held' },
  { held: 'pending', sending: 'printing', paid: 'complete', failed: 'cancelled', reversed: 'cancelled', cancelled: 'cancelled' }[vo.payout_status]);
const voPill = vo => pill(vo.status, VO_STATUS, { to_ship: 'paid', shipped: 'shipped', cancelled: 'cancelled' }[vo.status]);
function addrHtml(o) {
  const a = o.shipping_address ? JSON.parse(o.shipping_address) : null;
  if (!a?.address) return '<p class="muted">No shipping address.</p>';
  const x = a.address;
  return `<p class="addr">${esc(a.name)}<br>${esc(x.line1)}${x.line2 ? '<br>' + esc(x.line2) : ''}<br>${esc(x.city)}, ${esc(x.state)} ${esc(x.postal_code)}${x.country && x.country !== 'US' ? '<br><b>' + esc(x.country) + '</b>' : ''}</p>`;
}
function itemsTable(vo) {
  const ls = JSON.parse(vo.items);
  return `<table class="tbl">${ls.map(l => `<tr><td><b>${esc(l.title)}</b><br><span class="small">${esc(l.desc || '')}</span></td><td>× ${l.qty}</td><td class="r">${money(l.unit * l.qty)}</td></tr>`).join('')}
    <tr><td colspan="2">Shipping you charged</td><td class="r">${money(vo.shipping)}</td></tr>
    <tr><td colspan="2">Store fee</td><td class="r">−${money(vo.fee)}</td></tr>
    <tr class="tot"><td colspan="2">Your payout</td><td class="r">${money(vo.payout)}</td></tr></table>`;
}

// ---------- vendor auth ----------
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const hmac = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
const cookieSig = (v, exp) => hmac(`vendor:${v.id}:${exp}:${String(v.pw_hash || '').slice(-16)}`); // new password logs out old sessions
function hashPw(pw) { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`; }
function checkPw(pw, stored) {
  const [salt, h] = String(stored || '').split(':');
  if (!salt || !h) return false;
  const a = crypto.scryptSync(pw, salt, 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=').map(decodeURIComponent)).filter(a => a[0]));
function sessionVendor(req) {
  const [id, exp, sig] = String(cookies(req).rr_vendor || '').split('.');
  if (!id || !exp || !sig || Number(exp) < Date.now()) return null;
  const v = get(parseInt(id, 10));
  if (!v || !v.active || !v.pw_hash) return null;
  const good = cookieSig(v, exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good)) ? v : null;
}
// SameSite=Lax so the return trip from Stripe's onboarding pages keeps you logged in
function setSession(req, res, v) {
  const exp = String(Date.now() + 30 * 864e5);
  res.setHeader('Set-Cookie', `rr_vendor=${v.id}.${exp}.${cookieSig(v, exp)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${req.secure ? '; Secure' : ''}`);
}

const { layout } = require('./views');
const vpage = (title, body, v) => layout(title, body, { admin: true, vendor: v || {} });

// ---------- vendor portal (/vendor) ----------
const portal = express.Router();
const attempts = new Map();

portal.get('/login', (req, res) => res.send(vpage('Seller login', `<form class="form narrow" method="post" action="/vendor/login">
  <h1 class="page">Seller login</h1>${req.query.e ? '<div class="notice err">Wrong email or password.</div>' : ''}${req.query.out ? '<div class="notice">Logged out.</div>' : ''}
  <label>Email<input type="email" name="email" autocomplete="username" required autofocus></label>
  <label>Password<input type="password" name="password" autocomplete="current-password" required></label><button class="btn">Log in</button>
  <p class="small muted">Forgot your password? Ask the store for a new setup link.</p></form>`)));

portal.post('/login', (req, res) => {
  const ip = req.ip, now = Date.now();
  const a = (attempts.get(ip) || []).filter(t => now - t < 15 * 60e3);
  if (a.length >= 10) return res.status(429).send('Too many attempts, wait 15 minutes.');
  const v = db.prepare('SELECT * FROM vendors WHERE email = ? COLLATE NOCASE').get(String(req.body.email || '').trim());
  if (!v || !v.active || !checkPw(String(req.body.password || ''), v.pw_hash)) { a.push(now); attempts.set(ip, a); return res.redirect('/vendor/login?e=1'); }
  setSession(req, res, v);
  res.redirect('/vendor');
});
portal.post('/logout', (req, res) => { res.setHeader('Set-Cookie', 'rr_vendor=; Path=/; Max-Age=0'); res.redirect('/vendor/login?out=1'); });

const inviteVendor = t => db.prepare('SELECT * FROM vendors WHERE invite_token = ?').get(String(t || '')) || null;
const inviteOk = v => v && v.active && v.invite_expires && new Date(v.invite_expires) > new Date();
portal.get('/join/:t', (req, res) => {
  const v = inviteVendor(req.params.t);
  if (!inviteOk(v)) return res.status(404).send(vpage('Link expired', '<h1 class="page">This link has expired</h1><p>Ask the store for a new setup link.</p>'));
  res.send(vpage('Set up your seller account', `<form class="form narrow" method="post" action="/vendor/join/${esc(req.params.t)}">
    <h1 class="page">Welcome, ${esc(v.name)}</h1><p>Set a password for <b>${esc(v.email)}</b>. Next you'll connect your bank through Stripe so you get paid for your sales.</p>
    ${req.query.e ? '<div class="notice err">Passwords must match and be at least 10 characters.</div>' : ''}
    <label>Password<input type="password" name="password" minlength="10" autocomplete="new-password" required autofocus></label>
    <label>Same password again<input type="password" name="password2" minlength="10" autocomplete="new-password" required></label>
    <button class="btn">Continue</button></form>`));
});
portal.post('/join/:t', (req, res) => {
  const v = inviteVendor(req.params.t);
  if (!inviteOk(v)) return res.redirect(`/vendor/join/${encodeURIComponent(req.params.t)}`);
  const pw = String(req.body.password || '');
  if (pw.length < 10 || pw !== req.body.password2) return res.redirect(`/vendor/join/${encodeURIComponent(req.params.t)}?e=1`);
  db.prepare('UPDATE vendors SET pw_hash = ?, invite_token = NULL, invite_expires = NULL WHERE id = ?').run(hashPw(pw), v.id);
  setSession(req, res, get(v.id));
  res.redirect('/vendor/payouts');
});

portal.use((req, res, next) => { const v = sessionVendor(req); if (!v) return res.redirect('/vendor/login'); req.vendor = v; next(); });

// dashboard: setup checklist + orders
portal.get('/', (req, res) => {
  const v = req.vendor;
  const toShip = db.prepare("SELECT vo.*, o.number, o.name cust, o.paid_at FROM vendor_orders vo JOIN orders o ON o.id = vo.order_id WHERE vo.vendor_id = ? AND vo.status = 'to_ship' ORDER BY vo.id").all(v.id);
  const recent = db.prepare("SELECT vo.*, o.number, o.name cust, o.paid_at FROM vendor_orders vo JOIN orders o ON o.id = vo.order_id WHERE vo.vendor_id = ? AND vo.status != 'to_ship' ORDER BY vo.id DESC LIMIT 25").all(v.id);
  const s30 = db.prepare("SELECT COALESCE(SUM(subtotal),0) sales, COALESCE(SUM(payout),0) payout, COUNT(*) n FROM vendor_orders WHERE vendor_id = ? AND status != 'cancelled' AND created_at >= datetime('now','-30 days')").get(v.id);
  const held = db.prepare("SELECT COALESCE(SUM(payout),0) n FROM vendor_orders WHERE vendor_id = ? AND payout_status IN ('held','sending','failed') AND status != 'cancelled'").get(v.id).n;
  const nProducts = db.prepare('SELECT COUNT(*) n FROM products WHERE vendor_id = ?').get(v.id).n;
  const steps = [
    [!!v.payouts_ready, 'Connect payouts', 'so you get paid', '/vendor/payouts'],
    [v.ship_flat > 0 || v.ship_free_over > 0, 'Set your shipping charge', 'what customers pay you to ship', '/vendor/settings'],
    [nProducts > 0, 'Add your first product', '', '/vendor/products/new'],
  ];
  const todo = steps.filter(s => !s[0]);
  res.send(vpage('Orders', `
  ${todo.length ? `<div class="notice"><b>Finish setting up</b>${v.payouts_ready ? '' : ' (your products stay hidden until payouts are connected)'}<ol class="checklist">${steps.map(([done, t, d, href]) => `<li class="${done ? 'done' : ''}">${done ? `<s>${t}</s>` : `<a href="${href}">${t}</a>`}${d && !done ? ` <span class="muted">${d}</span>` : ''}</li>`).join('')}</ol></div>` : ''}
  <div class="stats"><div><b>${toShip.length}</b>to ship</div><div><b>${money(s30.sales)}</b>sales, 30 days</div><div><b>${money(s30.payout)}</b>your payouts, 30 days</div><div><b>${money(held)}</b>waiting to pay out</div></div>
  <h2>To ship</h2>${voTable(toShip)}
  <h2>Recent</h2>${voTable(recent)}
  <p class="small muted">Store fee: ${feeText(v.fee_pct, v.fee_flat)}${payoutWhen() === 'shipped' ? '. Each payout is sent when you mark the order shipped' : '. Each payout is sent as soon as the order is paid'}, then Stripe moves it to your bank on your payout schedule.</p>
  <form method="post" action="/vendor/logout"><button class="linkbtn">Log out</button></form>`, v));
});
function voTable(rows, { admin = false } = {}) {
  if (!rows.length) return '<p class="muted">None.</p>';
  return `<table class="tbl"><tr><th>Order</th>${admin ? '<th>Vendor</th>' : ''}<th>Items</th><th>Status</th><th class="r">Payout</th></tr>${rows.map(r => `<tr>
    <td><a href="${admin ? `/admin/orders/${r.order_id}` : `/vendor/orders/${r.id}`}">${esc(r.number)}</a><br><span class="small muted">${esc(r.cust || '')} · ${dt(r.paid_at || r.created_at)}</span></td>
    ${admin ? `<td>${esc(r.vname || '')}</td>` : ''}
    <td class="small">${JSON.parse(r.items).map(l => `${esc(l.title)} × ${l.qty}`).join('<br>')}</td>
    <td>${voPill(r)} ${payPill(r)}</td><td class="r">${money(r.payout)}</td></tr>`).join('')}</table>`;
}

const ownVo = (req, res) => {
  const vo = db.prepare('SELECT * FROM vendor_orders WHERE id = ? AND vendor_id = ?').get(parseInt(req.params.id, 10), req.vendor.id);
  if (!vo) res.status(404).send(vpage('Not found', '<p>Order not found.</p>', req.vendor));
  return vo;
};
portal.get('/orders/:id', (req, res) => {
  const vo = ownVo(req, res); if (!vo) return;
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(vo.order_id);
  res.send(vpage(`Order ${o.number}`, `<p><a href="/vendor">← Orders</a></p>
  <h1 class="page">${esc(o.number)} ${voPill(vo)}</h1>
  <div class="two"><div>${itemsTable(vo)}<p>Payout: ${payPill(vo)}${vo.payout_error ? ` <span class="small muted">${esc(vo.payout_error)}</span>` : ''}</p>
    <p class="small muted">Paid ${dt(o.paid_at)}${vo.shipped_at ? ` · shipped ${dt(vo.shipped_at)}` : ''}</p></div>
  <div><h3>Ship to</h3>${addrHtml(o)}${o.phone ? `<p class="small">Phone: ${esc(o.phone)}</p>` : ''}
    ${vo.status === 'cancelled' ? '<div class="notice err">This order was cancelled. Don\'t ship it.</div>' : `
    <form class="form" method="post" action="/vendor/orders/${vo.id}/ship">
      <h3>${vo.status === 'shipped' ? 'Shipping info' : 'Mark shipped'}</h3>
      <div class="row2"><label>Carrier<input name="carrier" value="${esc(vo.carrier || '')}" placeholder="USPS"></label><label>Tracking #<input name="tracking" value="${esc(vo.tracking || '')}" ${vo.status === 'shipped' ? '' : 'required'}></label></div>
      <label>Note to the store (optional)<input name="notes" value="${esc(vo.vendor_notes || '')}" maxlength="300"></label>
      <button class="btn">${vo.status === 'shipped' ? 'Update' : 'Mark shipped and email the customer'}</button></form>`}
  </div></div>`, req.vendor));
});
portal.post('/orders/:id/ship', async (req, res) => {
  const vo = ownVo(req, res); if (!vo) return;
  if (vo.status === 'cancelled') return res.redirect(`/vendor/orders/${vo.id}`);
  const s = (x, n) => String(x || '').trim().slice(0, n);
  await markShipped(vo, { carrier: s(req.body.carrier, 40), tracking: s(req.body.tracking, 80), notes: s(req.body.notes, 300) });
  res.redirect(`/vendor/orders/${vo.id}`);
});

// ----- vendor products -----
const upload = multer({
  storage: multer.diskStorage({ destination: UPLOAD_DIR, filename: (req, f, cb) => cb(null, `${Date.now()}-${token(6)}${path.extname(f.originalname).toLowerCase().slice(0, 10)}`) }),
  limits: { fileSize: 30 * 1024 * 1024, files: 10 },
  fileFilter: (req, f, cb) => cb(null, /\.(jpe?g|png|gif|webp|heic)$/i.test(f.originalname)),
}).array('images', 10);
async function savePhotos(files) {
  const sharp = require('sharp'), out = [];
  for (const f of files || []) {
    const name = f.filename.replace(/\.[^.]+$/, '') + '.webp';
    try {
      await sharp(f.path).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(path.join(UPLOAD_DIR, name));
      out.push('/uploads/' + name);
    } catch (e) { console.error('vendor image', e.message); }
    fs.unlink(f.path, () => {});
  }
  return out;
}
const reviewPill = p => p.review === 'pending' ? '<span class="pill s-pending">Waiting for review</span>' : p.review === 'rejected' ? '<span class="pill s-cancelled">Not approved</span>' : p.active ? '<span class="pill s-complete">Live</span>' : '<span class="pill">Hidden</span>';

portal.get('/products', (req, res) => {
  const v = req.vendor;
  const rows = db.prepare('SELECT * FROM products WHERE vendor_id = ? ORDER BY id DESC').all(v.id).map(parseProduct);
  res.send(vpage('Products', `<h1 class="page">Your products <a class="btn sm" href="/vendor/products/new">Add a product</a></h1>
  ${v.payouts_ready ? '' : '<div class="notice">Your products are hidden from the shop until you <a href="/vendor/payouts">connect payouts</a>.</div>'}
  <table class="tbl"><tr><th></th><th>Product</th><th>Price</th><th>Stock</th><th>Status</th><th></th></tr>${rows.map(p => `<tr>
    <td>${p.images[0] ? `<img class="mini" src="${esc(p.images[0])}" alt="">` : ''}</td>
    <td><a href="/vendor/products/${p.id}">${esc(p.title)}</a></td><td>${money(p.physical_price)}<br><span class="small muted">you get ${money(p.physical_price - lineFee({ unit: p.physical_price, qty: 1 }, v, p))}</span></td>
    <td>${p.stock == null ? 'to order' : p.stock}</td><td>${reviewPill(p)}</td><td>${p.active && !p.review ? `<a target="_blank" href="/p/${esc(p.slug)}">view ↗</a>` : ''}</td></tr>`).join('')}</table>
  ${rows.length ? '' : '<p class="muted">No products yet.</p>'}`, v));
});

function productForm(v, p, err = '') {
  const n = !p.id;
  const pct = p.fee_pct ?? v.fee_pct, flat = p.fee_flat ?? v.fee_flat;
  return vpage(n ? 'New product' : p.title, `<p><a href="/vendor/products">← Products</a></p><h1 class="page">${n ? 'Add a product' : esc(p.title)} ${n ? '' : reviewPill(p)}</h1>
  ${err ? `<div class="notice err">${esc(err)}</div>` : ''}
  ${n && !v.auto_approve ? '<p class="muted">New products are reviewed by the store before they go live, usually within a day.</p>' : ''}
  ${p.review === 'rejected' ? '<div class="notice err">The store didn\'t approve this product. Edit it and save to send it for review again.</div>' : ''}
  <form class="form" method="post" enctype="multipart/form-data" action="/vendor/products/${n ? 'new' : p.id}">
    <label>Product name<input name="title" required maxlength="200" value="${esc(p.title || '')}"></label>
    <div class="row3">
      <label>Price ($)<input name="price" id="vprice" type="number" step="0.01" min="1" required inputmode="decimal" value="${dollars(p.physical_price)}"></label>
      <label>Category<select name="category">${getCategories().filter(c => c.key !== 'merch').map(c => `<option value="${esc(c.key)}" ${c.key === p.category ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select></label>
      <label>Fits<input name="fitment" maxlength="160" value="${esc(p.fitment ?? "'96–'00 RAV4")}"></label>
    </div>
    <p class="small muted" style="margin-top:-8px">Store fee: ${feeText(pct, flat)}. <span id="vkeep"></span></p>
    <label>Photos${(p.images || []).length ? ' (add more)' : ''}<input type="file" name="images" multiple accept="image/*"></label>
    ${(p.images || []).length ? `<div class="imgedit">${p.images.map(i => `<label><img src="${esc(i)}" alt=""><span><input type="checkbox" name="remove_images" value="${esc(i)}"> remove</span></label>`).join('')}</div>` : ''}
    <label>Description<textarea name="description" rows="6" placeholder="Condition, what it fits, what's included…">${esc(p.description || '')}</textarea></label>
    <div class="row3"><label>Colors (comma-separated, optional)<input name="colors" value="${esc((p.colors || []).join(', '))}"></label>
      <label>Stock (blank = made to order)<input name="stock" type="number" min="0" value="${p.stock ?? ''}"></label>
      <label>Ships in<input name="lead_time" maxlength="40" value="${esc(p.lead_time || '')}" placeholder="2–3 days"></label></div>
    <div class="row3"><label>OEM part # (optional)<input name="oem_part" maxlength="60" value="${esc(p.oem_part || '')}"></label>
      <label>Drive side choices (optional)<input name="sides" value="${esc((p.sides || []).join(', '))}" placeholder="LHD, RHD"></label>
      <label class="check"><input type="checkbox" name="active" ${p.active !== 0 || n ? 'checked' : ''}> Show in shop</label></div>
    ${require('./db').bodyChecks(p.bodies || [])}
    <button class="btn">${n ? 'Add product' : 'Save changes'}</button>
  </form>
  ${n ? '' : `<form method="post" action="/vendor/products/${p.id}/delete" onsubmit="return confirm('Delete this product?')" style="margin-top:22px"><button class="linkbtn danger">Delete product</button></form>`}
  <script>(function(){var i=document.getElementById('vprice'),o=document.getElementById('vkeep');function f(){var c=Math.round(parseFloat(i.value||0)*100);if(!(c>0)){o.textContent='';return}var fee=Math.min(c,Math.round(c*${Number(pct) || 0}/100)+${Number(flat) || 0});o.textContent='You get $'+((c-fee)/100).toFixed(2)+' per item, plus your shipping charge.'}i.addEventListener('input',f);f()})()</script>`, v);
}
const ownProduct = (req) => parseProduct(db.prepare('SELECT * FROM products WHERE id = ? AND vendor_id = ?').get(parseInt(req.params.id, 10), req.vendor.id));
portal.get('/products/new', (req, res) => res.send(productForm(req.vendor, { category: getCategories()[0]?.key })));
portal.get('/products/:id', (req, res) => { const p = ownProduct(req); if (!p) return res.redirect('/vendor/products'); res.send(productForm(req.vendor, p)); });
portal.post('/products/:id', (req, res, next) => upload(req, res, err => {
  if (err) { (req.files || []).forEach(f => fs.unlink(f.path, () => {})); return res.status(400).send(productForm(req.vendor, { ...req.body, id: req.params.id === 'new' ? undefined : req.params.id }, err.code === 'LIMIT_FILE_SIZE' ? 'A photo is over 30 MB.' : err.message)); }
  next();
}), async (req, res) => {
  const v = req.vendor, b = req.body, isNew = req.params.id === 'new';
  const existing = isNew ? null : ownProduct(req);
  if (!isNew && !existing) return res.sendStatus(404);
  const price = cents(b.price);
  const removed = [].concat(b.remove_images || []);
  const images = (existing?.images || []).filter(i => !removed.includes(i));
  removed.filter(i => (existing?.images || []).includes(i)).forEach(i => fs.unlink(path.join(UPLOAD_DIR, path.basename(i)), () => {}));
  images.push(...await savePhotos(req.files));
  const cats = getCategories().map(c => c.key);
  const row = {
    title: String(b.title || '').trim().slice(0, 200) || 'Untitled', category: cats.includes(b.category) && b.category !== 'merch' ? b.category : cats[0],
    fitment: String(b.fitment || '').slice(0, 160), oem_part: String(b.oem_part || '').slice(0, 60), description: String(b.description || '').slice(0, 8000),
    images: JSON.stringify(images.slice(0, 12)), colors: String(b.colors || '').slice(0, 300),
    bodies: require('./db').cleanBodies(b.bodies),
    sides: String(b.sides || '').split(',').map(s => s.trim().toUpperCase()).filter(s => s === 'LHD' || s === 'RHD').join(', '),
    physical_price: price || 0, stock: b.stock === '' || b.stock == null ? null : Math.max(0, parseInt(b.stock, 10) || 0), lead_time: String(b.lead_time || '').slice(0, 40),
  };
  // only reviewed products can be shown; new or rejected ones go (back) to review unless the vendor is trusted
  const wantActive = b.active ? 1 : 0;
  let review = existing ? existing.review : (v.auto_approve ? '' : 'pending');
  if (existing?.review === 'rejected') review = v.auto_approve ? '' : 'pending';
  const active = review ? 0 : wantActive;
  let id;
  if (isNew) {
    let slug = slugify(row.title), i = 1;
    while (db.prepare('SELECT 1 FROM products WHERE slug = ?').get(slug)) slug = `${slugify(row.title)}-${++i}`;
    id = db.prepare(`INSERT INTO products (slug, vendor_id, review, active, pricing_mode, physical_enabled, digital_enabled, ${Object.keys(row).join(',')})
      VALUES (@slug, @vendor_id, @review, @active, 'fixed', 1, 0, ${Object.keys(row).map(k => '@' + k).join(',')})`).run({ ...row, slug, vendor_id: v.id, review, active }).lastInsertRowid;
    if (review === 'pending') require('./email').send(process.env.ADMIN_EMAIL, `Vendor product to review: ${row.title}`, `<p>${esc(v.name)} added <b>${esc(row.title)}</b> at ${money(row.physical_price)}.</p><p><a href="${base()}/admin/vendors">Review in admin</a></p>`).catch(() => {});
  } else {
    id = existing.id;
    db.prepare(`UPDATE products SET ${Object.keys(row).map(k => `${k} = @${k}`).join(', ')}, review = @review, active = @active WHERE id = @id AND vendor_id = @vid`).run({ ...row, review, active, id, vid: v.id });
  }
  res.redirect(`/vendor/products/${id}`);
});
portal.post('/products/:id/delete', (req, res) => {
  const p = ownProduct(req);
  if (p) { db.prepare('DELETE FROM products WHERE id = ?').run(p.id); p.images.forEach(i => fs.unlink(path.join(UPLOAD_DIR, path.basename(i)), () => {})); }
  res.redirect('/vendor/products');
});

// ----- payouts (Stripe Connect Express) -----
async function refreshStripe(v) {
  if (!v.stripe_account || !stripe()) return v;
  try {
    const a = await stripe().accounts.retrieve(v.stripe_account);
    const ok = a.capabilities?.transfers === 'active' && a.details_submitted ? 1 : 0;
    db.prepare('UPDATE vendors SET payouts_ready = ?, bank_ready = ? WHERE id = ?').run(ok, a.payouts_enabled ? 1 : 0, v.id);
    v = get(v.id); v._req = a.requirements?.currently_due?.length || 0;
  } catch (e) { console.error('stripe account', e.message); }
  return v;
}
async function onboardingLink(v) {
  const s = stripe();
  if (!s) throw new Error('Payments are not set up on the store yet.');
  if (!v.stripe_account) {
    const a = await s.accounts.create({
      type: 'express', country: 'US', email: v.email,
      capabilities: { transfers: { requested: true } },
      business_profile: { product_description: `Parts sold through ${getSetting('store_name')}`, url: base().startsWith('https') ? `${base()}/v/${v.slug}` : undefined },
      metadata: { site: 'rav4retro', vendor_id: String(v.id) },
    });
    db.prepare('UPDATE vendors SET stripe_account = ? WHERE id = ? AND stripe_account IS NULL').run(a.id, v.id);
    v = get(v.id);
  }
  const link = await s.accountLinks.create({ account: v.stripe_account, type: 'account_onboarding', refresh_url: `${base()}/vendor/payouts/connect`, return_url: `${base()}/vendor/payouts?back=1` });
  return link.url;
}
portal.get('/payouts', async (req, res) => {
  const v = await refreshStripe(req.vendor);
  const rows = db.prepare("SELECT vo.*, o.number, o.name cust, o.paid_at FROM vendor_orders vo JOIN orders o ON o.id = vo.order_id WHERE vo.vendor_id = ? ORDER BY vo.id DESC LIMIT 100").all(v.id);
  const paid = db.prepare("SELECT COALESCE(SUM(payout),0) n FROM vendor_orders WHERE vendor_id = ? AND payout_status = 'paid'").get(v.id).n;
  res.send(vpage('Payouts', `<h1 class="page">Payouts</h1>
  ${req.query.err ? `<div class="notice err">${esc(req.query.err)}</div>` : ''}
  ${v.payouts_ready ? `<div class="notice"><b>Payouts connected.</b> ${v.bank_ready ? 'Stripe sends your money to your bank on your payout schedule.' : 'Stripe still needs a few details before it can send money to your bank.'}
      <form class="inline" method="post" action="/vendor/payouts/stripe"><button class="btn sm">Open your Stripe payouts page</button></form></div>`
    : `<div class="notice"><b>Connect payouts to start selling.</b> You'll set up a free Stripe account (bank details and ID check, about 5 minutes). Stripe pays you directly; the store never sees your bank details.
      <form method="post" action="/vendor/payouts/connect" style="margin-top:10px"><button class="btn">${v.stripe_account ? 'Finish Stripe setup' : 'Connect with Stripe'}</button></form></div>`}
  <div class="stats"><div><b>${money(paid)}</b>paid out, all time</div><div><b>${feeText(v.fee_pct, v.fee_flat)}</b>store fee</div></div>
  <h2>History</h2>${voTable(rows)}`, v));
});
const connect = async (req, res) => {
  try { res.redirect(303, await onboardingLink(req.vendor)); }
  catch (e) { console.error('connect', e.message); res.redirect('/vendor/payouts?err=' + encodeURIComponent(e.message)); }
};
portal.post('/payouts/connect', connect);
portal.get('/payouts/connect', connect); // Stripe sends people here when an onboarding link expires
portal.post('/payouts/stripe', async (req, res) => {
  try { res.redirect(303, (await stripe().accounts.createLoginLink(req.vendor.stripe_account)).url); }
  catch (e) { res.redirect('/vendor/payouts?err=' + encodeURIComponent(e.message)); }
});

// ----- vendor settings -----
portal.get('/settings', (req, res) => {
  const v = req.vendor;
  res.send(vpage('Settings', `<h1 class="page">Settings</h1>${req.query.ok ? '<div class="notice">Saved.</div>' : ''}${req.query.e ? `<div class="notice err">${esc(req.query.e)}</div>` : ''}
  <form class="form" method="post" action="/vendor/settings">
    <h3>Shipping you charge</h3>
    <p class="small muted">Charged once per order for all your items, added to the customer's shipping at checkout, and paid to you in full.</p>
    <div class="row3"><label>US shipping ($)<input name="ship_flat" type="number" step="0.01" min="0" value="${dollars(v.ship_flat)}"></label>
    <label>Free US shipping over ($, blank = never)<input name="ship_free_over" type="number" step="0.01" min="0" value="${v.ship_free_over ? dollars(v.ship_free_over) : ''}"></label>
    <label>International ($, blank = US only)<input name="ship_intl" type="number" step="0.01" min="0" value="${dollars(v.ship_intl)}"></label></div>
    <h3>Your seller page</h3>
    <label>About you (shown on <a href="/v/${esc(v.slug)}" target="_blank">your seller page</a>)<textarea name="about" rows="4" maxlength="2000">${esc(v.about || '')}</textarea></label>
    <label>Phone (store use only)<input name="phone" maxlength="40" value="${esc(v.phone || '')}"></label>
    <button class="btn">Save</button></form>
  <form class="form" method="post" action="/vendor/password" style="margin-top:30px"><h3>Change password</h3>
    <div class="row2"><label>Current password<input type="password" name="current" required autocomplete="current-password"></label><label>New password (10+ characters)<input type="password" name="password" minlength="10" required autocomplete="new-password"></label></div>
    <button class="btn ghost">Change password</button></form>`, v));
});
portal.post('/settings', (req, res) => {
  const b = req.body;
  db.prepare('UPDATE vendors SET ship_flat = ?, ship_free_over = ?, ship_intl = ?, about = ?, phone = ? WHERE id = ?')
    .run(cents(b.ship_flat) || 0, cents(b.ship_free_over) || 0, cents(b.ship_intl), String(b.about || '').slice(0, 2000), String(b.phone || '').slice(0, 40), req.vendor.id);
  res.redirect('/vendor/settings?ok=1');
});
portal.post('/password', (req, res) => {
  const v = req.vendor, pw = String(req.body.password || '');
  if (!checkPw(String(req.body.current || ''), v.pw_hash)) return res.redirect('/vendor/settings?e=' + encodeURIComponent('Current password is wrong.'));
  if (pw.length < 10) return res.redirect('/vendor/settings?e=' + encodeURIComponent('New password must be at least 10 characters.'));
  db.prepare('UPDATE vendors SET pw_hash = ? WHERE id = ?').run(hashPw(pw), v.id);
  setSession(req, res, get(v.id));
  res.redirect('/vendor/settings?ok=1');
});

// ---------- admin (/admin/vendors, behind admin login) ----------
const admin = express.Router();
const apage = (title, body) => layout(title, body, { admin: true });
function newInvite(id) {
  const t = token(24);
  db.prepare('UPDATE vendors SET invite_token = ?, invite_expires = ? WHERE id = ?').run(t, new Date(Date.now() + 14 * 864e5).toISOString(), id);
  return `${base()}/vendor/join/${t}`;
}
function sendInvite(v, link) {
  const email = require('./email');
  return email.send(v.email, `Sell on ${getSetting('store_name')}: set up your seller account`, email.wrap(`<p>Hi ${esc(v.name)},</p>
    <p>You're set up as a seller on ${esc(getSetting('store_name'))}. Set your password, connect payouts through Stripe, and add your products.</p>
    <p>Store fee: ${feeText(v.fee_pct, v.fee_flat)}. You set your own prices and shipping, ship your own orders, and get paid through Stripe.</p>
    <p><a href="${link}" style="background:#24453a;color:#fff;padding:10px 18px;text-decoration:none;border-radius:4px">Set up your account</a></p>
    <p style="font-size:12px;color:#777">This link works for 14 days.</p>`));
}

admin.get('/', (req, res) => {
  const vs = db.prepare(`SELECT v.*, (SELECT COUNT(*) FROM products p WHERE p.vendor_id = v.id AND p.active = 1) live,
    (SELECT COALESCE(SUM(subtotal),0) FROM vendor_orders vo WHERE vo.vendor_id = v.id AND vo.status != 'cancelled' AND vo.created_at >= datetime('now','-30 days')) sales,
    (SELECT COALESCE(SUM(fee),0) FROM vendor_orders vo WHERE vo.vendor_id = v.id AND vo.status != 'cancelled' AND vo.created_at >= datetime('now','-30 days')) fees
    FROM vendors v ORDER BY v.active DESC, v.name`).all();
  const pending = db.prepare("SELECT p.*, v.name vname FROM products p JOIN vendors v ON v.id = p.vendor_id WHERE p.review = 'pending' ORDER BY p.id").all().map(parseProduct);
  const toShip = db.prepare("SELECT vo.*, o.number, o.name cust, o.paid_at, v.name vname FROM vendor_orders vo JOIN orders o ON o.id = vo.order_id JOIN vendors v ON v.id = vo.vendor_id WHERE vo.status = 'to_ship' ORDER BY vo.id").all();
  const failed = db.prepare("SELECT vo.*, o.number, o.name cust, o.paid_at, v.name vname FROM vendor_orders vo JOIN orders o ON o.id = vo.order_id JOIN vendors v ON v.id = vo.vendor_id WHERE vo.payout_status = 'failed' ORDER BY vo.id").all();
  const fees30 = vs.reduce((s, v) => s + v.fees, 0), sales30 = vs.reduce((s, v) => s + v.sales, 0);
  res.send(apage('Vendors', `<h1 class="page">Vendors</h1>
  ${stripe() ? '' : '<div class="notice err">Stripe isn\'t configured, so vendors can\'t connect payouts.</div>'}
  <div class="stats"><div><b>${vs.filter(v => v.active).length}</b>active vendors</div><div><b>${money(sales30)}</b>vendor sales, 30 days</div><div><b>${money(fees30)}</b>your fees, 30 days</div><div><b>${toShip.length}</b>vendor orders to ship</div></div>
  ${failed.length ? `<h2>Payouts that failed</h2>${voTable(failed, { admin: true })}` : ''}
  ${pending.length ? `<h2>Products to review</h2><table class="tbl">${pending.map(p => `<tr><td>${p.images[0] ? `<img class="mini" src="${esc(p.images[0])}" alt="">` : ''}</td>
    <td><a href="/admin/products/${p.id}">${esc(p.title)}</a><br><span class="small muted">${esc(p.vname)} · ${money(p.physical_price)}</span><br><span class="small">${esc(String(p.description || '').slice(0, 160))}</span></td>
    <td class="r"><form class="inline" method="post" action="/admin/vendors/products/${p.id}/approve"><button class="btn sm">Approve</button></form>
    <form class="inline" method="post" action="/admin/vendors/products/${p.id}/reject"><button class="linkbtn danger">Reject</button></form></td></tr>`).join('')}</table>` : ''}
  <h2>Vendors</h2>
  ${vs.length ? `<table class="tbl"><tr><th>Vendor</th><th>Fee</th><th>Payouts</th><th>Live products</th><th class="r">Sales / your fees, 30 days</th></tr>${vs.map(v => `<tr class="${v.active ? '' : 'dim'}">
    <td><a href="/admin/vendors/${v.id}">${esc(v.name)}</a><br><span class="small muted">${esc(v.email)}${v.active ? '' : ' · paused'}</span></td><td>${feeText(v.fee_pct, v.fee_flat)}</td>
    <td>${v.payouts_ready ? '<span class="pill s-complete">Connected</span>' : !v.pw_hash ? '<span class="pill">Invite sent</span>' : '<span class="pill s-pending">Not connected</span>'}</td>
    <td>${v.live}</td><td class="r">${money(v.sales)} / ${money(v.fees)}</td></tr>`).join('')}</table>` : '<p class="muted">No vendors yet.</p>'}
  <div class="two"><form class="form" method="post" action="/admin/vendors/new"><h3>Add a vendor</h3>
    <div class="row2"><label>Business or seller name<input name="name" required maxlength="80"></label><label>Email<input type="email" name="email" required></label></div>
    <div class="row2"><label>Your cut, % of price<input name="fee_pct" type="number" step="0.01" min="0" max="100" value="15"></label><label>Plus $ per item<input name="fee_flat" type="number" step="0.01" min="0" value="0"></label></div>
    <label class="check"><input type="checkbox" name="send" checked> Email them the setup link</label>
    <button class="btn">Add vendor</button></form>
  <form class="form" method="post" action="/admin/vendors/settings"><h3>Payout timing</h3>
    <label class="check"><input type="radio" name="when" value="shipped" ${payoutWhen() === 'shipped' ? 'checked' : ''}> Pay the vendor when they mark the order shipped with tracking (recommended)</label>
    <label class="check"><input type="radio" name="when" value="paid" ${payoutWhen() === 'paid' ? 'checked' : ''}> Pay the vendor as soon as the customer pays</label>
    <p class="small muted">Stripe's card fee comes out of your share, and store discount codes come out of your share too. Set your cut to cover them.</p>
    <button class="btn ghost">Save</button></form></div>
  <h2>Vendor orders to ship</h2>${voTable(toShip, { admin: true })}`));
});

admin.post('/settings', (req, res) => { setSetting('vendor_payout_when', req.body.when === 'paid' ? 'paid' : 'shipped'); res.redirect('/admin/vendors'); });

admin.post('/new', async (req, res) => {
  const b = req.body, name = String(b.name || '').trim().slice(0, 80), em = String(b.email || '').trim().toLowerCase();
  if (!name || !/^\S+@\S+\.\S+$/.test(em)) return res.redirect('/admin/vendors');
  if (db.prepare('SELECT 1 FROM vendors WHERE email = ?').get(em)) return res.send(apage('Vendor exists', `<p><a href="/admin/vendors">← Vendors</a></p><div class="notice err">A vendor with ${esc(em)} already exists.</div>`));
  let slug = slugify(name), i = 1;
  while (db.prepare('SELECT 1 FROM vendors WHERE slug = ?').get(slug)) slug = `${slugify(name)}-${++i}`;
  const id = db.prepare('INSERT INTO vendors (name, slug, email, fee_pct, fee_flat) VALUES (?,?,?,?,?)')
    .run(name, slug, em, Math.min(100, Math.max(0, parseFloat(b.fee_pct) || 0)), cents(b.fee_flat) || 0).lastInsertRowid;
  const link = newInvite(id);
  if (b.send) await sendInvite(get(id), link).catch(e => console.error('invite', e.message));
  res.redirect(`/admin/vendors/${id}?invite=${encodeURIComponent(link)}`);
});

admin.get('/:id(\\d+)', (req, res) => {
  const v = get(parseInt(req.params.id, 10));
  if (!v) return res.status(404).send(apage('Not found', ''));
  const products = db.prepare('SELECT * FROM products WHERE vendor_id = ? ORDER BY id DESC').all(v.id).map(parseProduct);
  const orders = db.prepare('SELECT vo.*, o.number, o.name cust, o.paid_at, ? vname FROM vendor_orders vo JOIN orders o ON o.id = vo.order_id WHERE vo.vendor_id = ? ORDER BY vo.id DESC LIMIT 100').all(v.name, v.id);
  const tot = db.prepare("SELECT COALESCE(SUM(subtotal),0) sales, COALESCE(SUM(fee),0) fees FROM vendor_orders WHERE vendor_id = ? AND status != 'cancelled'").get(v.id);
  const link = req.query.invite;
  res.send(apage(v.name, `<p><a href="/admin/vendors">← Vendors</a></p><h1 class="page">${esc(v.name)} ${v.payouts_ready ? '<span class="pill s-complete">Payouts connected</span>' : '<span class="pill s-pending">Payouts not connected</span>'}</h1>
  ${link ? `<div class="notice"><b>Setup link</b> (works 14 days${v.pw_hash ? ', also resets their password' : ''}):<br><input readonly value="${esc(link)}" onclick="this.select()" style="width:100%;margin-top:6px"></div>` : ''}
  <div class="stats"><div><b>${money(tot.sales)}</b>sales, all time</div><div><b>${money(tot.fees)}</b>your fees, all time</div><div><b>${products.filter(p => p.active).length}</b>live products</div></div>
  <div class="two"><form class="form" method="post" action="/admin/vendors/${v.id}"><h3>Vendor</h3>
    <div class="row2"><label>Name<input name="name" required maxlength="80" value="${esc(v.name)}"></label><label>Email (login)<input type="email" name="email" required value="${esc(v.email)}"></label></div>
    <div class="row2"><label>Your cut, % of price<input name="fee_pct" type="number" step="0.01" min="0" max="100" value="${+Number(v.fee_pct || 0).toFixed(2)}"></label><label>Plus $ per item<input name="fee_flat" type="number" step="0.01" min="0" value="${dollars(v.fee_flat)}"></label></div>
    <p class="small muted">Fee changes apply to new orders only. Override it for one product on that product's page.</p>
    <label class="check"><input type="checkbox" name="active" ${v.active ? 'checked' : ''}> Active (unticked: their products are hidden and they can't log in)</label>
    <label class="check"><input type="checkbox" name="auto_approve" ${v.auto_approve ? 'checked' : ''}> Trusted: new products go live without review</label>
    <label>Private notes<textarea name="admin_notes" rows="3">${esc(v.admin_notes || '')}</textarea></label>
    <button class="btn">Save</button></form>
  <div><h3>Account</h3><p class="small">Seller page: <a target="_blank" href="/v/${esc(v.slug)}">/v/${esc(v.slug)} ↗</a><br>
    Shipping: ${money(v.ship_flat)} per order${v.ship_free_over ? `, free over ${money(v.ship_free_over)}` : ''}${v.ship_intl != null ? `, international ${money(v.ship_intl)}` : ', US only'}<br>
    ${v.stripe_account ? `Stripe: <a target="_blank" href="https://dashboard.stripe.com/connect/accounts/${esc(v.stripe_account)}">${esc(v.stripe_account)} ↗</a>${v.bank_ready ? '' : ' (bank payouts not enabled yet)'}` : 'Stripe: not started'}</p>
    <form class="inline" method="post" action="/admin/vendors/${v.id}/invite"><button class="btn sm ghost">${v.pw_hash ? 'New password-reset link' : 'Resend setup link'}</button></form>
    <form class="inline" method="post" action="/admin/vendors/${v.id}/login-as"><button class="btn sm ghost">Open their dashboard</button></form>
    <form class="inline" method="post" action="/admin/vendors/${v.id}/refresh"><button class="linkbtn">Re-check Stripe status</button></form>
  </div></div>
  <h2>Products</h2>${products.length ? `<table class="tbl">${products.map(p => `<tr class="${p.active ? '' : 'dim'}"><td><a href="/admin/products/${p.id}">${esc(p.title)}</a></td><td>${money(p.physical_price)}</td>
    <td>${p.fee_pct != null || p.fee_flat != null ? `custom fee: ${feeText(p.fee_pct ?? v.fee_pct, p.fee_flat ?? v.fee_flat)}` : ''}</td><td>${reviewPill(p)}</td></tr>`).join('')}</table>` : '<p class="muted">None yet.</p>'}
  <h2>Orders</h2>${voTable(orders, { admin: true })}`));
});
admin.post('/:id(\\d+)', (req, res) => {
  const b = req.body, id = parseInt(req.params.id, 10);
  db.prepare('UPDATE vendors SET name = ?, email = ?, fee_pct = ?, fee_flat = ?, active = ?, auto_approve = ?, admin_notes = ? WHERE id = ?')
    .run(String(b.name || '').slice(0, 80), String(b.email || '').trim().toLowerCase(), Math.min(100, Math.max(0, parseFloat(b.fee_pct) || 0)), cents(b.fee_flat) || 0, b.active ? 1 : 0, b.auto_approve ? 1 : 0, b.admin_notes || '', id);
  res.redirect(`/admin/vendors/${id}`);
});
admin.post('/:id(\\d+)/invite', async (req, res) => {
  const v = get(parseInt(req.params.id, 10)); if (!v) return res.sendStatus(404);
  const link = newInvite(v.id);
  await sendInvite(v, link).catch(e => console.error('invite', e.message));
  res.redirect(`/admin/vendors/${v.id}?invite=${encodeURIComponent(link)}`);
});
admin.post('/:id(\\d+)/refresh', async (req, res) => { const v = get(parseInt(req.params.id, 10)); if (v) await refreshStripe(v); res.redirect(`/admin/vendors/${req.params.id}`); });
admin.post('/:id(\\d+)/login-as', (req, res) => {
  const v = get(parseInt(req.params.id, 10));
  if (!v?.pw_hash) return res.send(apage('Not set up', `<p><a href="/admin/vendors/${req.params.id}">← Back</a></p><div class="notice err">They haven't set a password yet.</div>`));
  setSession(req, res, v); res.redirect('/vendor');
});
admin.post('/products/:pid/approve', (req, res) => { db.prepare("UPDATE products SET review = '', active = 1 WHERE id = ? AND vendor_id IS NOT NULL").run(parseInt(req.params.pid, 10)); res.redirect('/admin/vendors'); });
admin.post('/products/:pid/reject', (req, res) => {
  const p = db.prepare('SELECT p.title, v.email FROM products p JOIN vendors v ON v.id = p.vendor_id WHERE p.id = ?').get(parseInt(req.params.pid, 10));
  db.prepare("UPDATE products SET review = 'rejected', active = 0 WHERE id = ? AND vendor_id IS NOT NULL").run(parseInt(req.params.pid, 10));
  if (p) require('./email').send(p.email, `Product not approved: ${p.title}`, `<p>"${esc(p.title)}" wasn't approved for the shop. Reply to this email to ask why, or edit it in your seller dashboard and save to send it for review again.</p>`).catch(() => {});
  res.redirect('/admin/vendors');
});
admin.post('/vo/:id/:action(release|reverse|cancel)', async (req, res) => {
  const vo = db.prepare('SELECT * FROM vendor_orders WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!vo) return res.sendStatus(404);
  try {
    if (req.params.action === 'release') await sendPayout(vo.id);
    if (req.params.action === 'reverse') await reversePayout(vo.id);
    if (req.params.action === 'cancel') db.prepare("UPDATE vendor_orders SET status = CASE WHEN status = 'to_ship' THEN 'cancelled' ELSE status END, payout_status = 'cancelled' WHERE id = ? AND payout_status IN ('held','failed')").run(vo.id);
    res.redirect(`/admin/orders/${vo.order_id}`);
  } catch (e) { res.send(apage('Payout error', `<p><a href="/admin/orders/${vo.order_id}">← Order</a></p><div class="notice err">${esc(e.message)}</div>`)); }
});

// panel for the admin order page
function adminOrderPanel(o) {
  const rows = db.prepare('SELECT vo.*, v.name vname FROM vendor_orders vo JOIN vendors v ON v.id = vo.vendor_id WHERE vo.order_id = ?').all(o.id);
  if (!rows.length) return JSON.parse(o.items).some(l => l.vendor_id) && o.status === 'pending' ? '<p class="small muted">Vendor items are routed to the vendor once paid.</p>' : '';
  return `<h3>Vendor items</h3>${rows.map(vo => `<div class="vo-box"><p><b><a href="/admin/vendors/${vo.vendor_id}">${esc(vo.vname)}</a></b> ${voPill(vo)} ${payPill(vo)}</p>
    <p class="small">${JSON.parse(vo.items).map(l => `${esc(l.title)} × ${l.qty}`).join('<br>')}</p>
    <p class="small">Items ${money(vo.subtotal)} + shipping ${money(vo.shipping)} − your fee <b>${money(vo.fee)}</b> = payout <b>${money(vo.payout)}</b></p>
    ${vo.tracking ? `<p class="small">${esc(vo.carrier || 'Tracking')}: ${esc(vo.tracking)}</p>` : ''}${vo.vendor_notes ? `<p class="small">Note: ${esc(vo.vendor_notes)}</p>` : ''}
    ${vo.payout_error ? `<p class="small" style="color:#6E241B">${esc(vo.payout_error)}</p>` : ''}
    ${vo.transfer_id ? `<p class="small"><a target="_blank" href="https://dashboard.stripe.com/connect/transfers/${esc(vo.transfer_id)}">Transfer ↗</a></p>` : ''}
    ${['held', 'failed'].includes(vo.payout_status) ? `<form class="inline" method="post" action="/admin/vendors/vo/${vo.id}/release"><button class="btn sm ghost">Pay out now</button></form>
      <form class="inline" method="post" action="/admin/vendors/vo/${vo.id}/cancel" onsubmit="return confirm('Cancel this vendor\\'s part? They won\\'t be paid. Refund the customer in Stripe.')"><button class="linkbtn danger">Cancel their part</button></form>` : ''}
    ${vo.payout_status === 'paid' && vo.transfer_id ? `<form class="inline" method="post" action="/admin/vendors/vo/${vo.id}/reverse" onsubmit="return confirm('Take the payout back from the vendor\\'s Stripe balance?')"><button class="linkbtn danger">Reverse payout</button></form>` : ''}
  </div>`).join('')}`;
}
// fields for the admin product form
function adminProductFields(p) {
  if (!p.vendor_id) return '';
  const v = get(p.vendor_id);
  return `<fieldset><legend>Sold by <a href="/admin/vendors/${v.id}">${esc(v.name)}</a>${p.review === 'pending' ? ' <span class="pill s-pending">waiting for review</span>' : ''}</legend>
    <div class="row2"><label>Your cut for this product, % (blank = vendor's ${+Number(v.fee_pct || 0).toFixed(2)}%)<input name="fee_pct" type="number" step="0.01" min="0" max="100" value="${p.fee_pct ?? ''}"></label>
    <label>Plus $ per item (blank = vendor's ${money(v.fee_flat)})<input name="fee_flat" type="number" step="0.01" min="0" value="${p.fee_flat != null ? dollars(p.fee_flat) : ''}"></label></div></fieldset>`;
}
function saveAdminProductFields(id, b) {
  const p = db.prepare('SELECT vendor_id, review FROM products WHERE id = ?').get(id);
  if (!p?.vendor_id) return;
  const pct = b.fee_pct === '' || b.fee_pct == null ? null : Math.min(100, Math.max(0, parseFloat(b.fee_pct) || 0));
  db.prepare('UPDATE products SET fee_pct = ?, fee_flat = ? WHERE id = ?').run(pct, cents(b.fee_flat), id);
  // admin saving with "Show in shop" ticked approves it
  if (p.review && b.active) db.prepare("UPDATE products SET review = '' WHERE id = ?").run(id);
}

// ---------- storefront bits ----------
function sellerLine(p) {
  if (!p.vendor_id) return '';
  const v = get(p.vendor_id);
  return v ? `<p class="sold-by">Sold and shipped by <a href="/v/${esc(v.slug)}">${esc(v.name)}</a></p>` : '';
}
function shipmentsHtml(o) {
  const rows = db.prepare('SELECT vo.*, v.name vname FROM vendor_orders vo JOIN vendors v ON v.id = vo.vendor_id WHERE vo.order_id = ?').all(o.id);
  if (!rows.length) return '';
  return `<div class="vo-ship">${rows.map(vo => `<p><b>${esc(vo.vname)}</b> (${JSON.parse(vo.items).map(l => esc(l.title)).join(', ')}): ${vo.status === 'shipped' ? `shipped${vo.tracking ? `, ${esc(vo.carrier || 'tracking')} <b>${esc(vo.tracking)}</b>` : ''}` : vo.status === 'cancelled' ? 'cancelled' : 'preparing to ship'}</p>`).join('')}</div>`;
}
function storefront(slug) {
  const v = db.prepare('SELECT * FROM vendors WHERE slug = ? AND active = 1').get(slug);
  if (!v) return null;
  const products = v.payouts_ready ? db.prepare("SELECT * FROM products WHERE vendor_id = ? AND active = 1 AND COALESCE(review,'') = '' ORDER BY sort, id DESC").all(v.id).map(parseProduct) : [];
  const { productCard } = require('./views');
  return layout(v.name, `<div class="page-head"><p class="crumbs"><a href="/shop">Shop</a> / Sellers</p><h1>${esc(v.name)}</h1>${v.about ? `<p class="lede">${esc(v.about).replace(/\n/g, '<br>')}</p>` : ''}</div>
    ${products.length ? `<div class="grid">${products.map(productCard).join('')}</div>` : '<p class="muted">No products listed right now.</p>'}`, { desc: `Parts from ${v.name} on ${getSetting('store_name')}` });
}

module.exports = { portal, admin, SELLABLE_SQL, checkSellable, quote, onPaid, onCancel, sendPayout, adminOrderPanel, adminProductFields, saveAdminProductFields, sellerLine, shipmentsHtml, storefront, lineFee, feeText };
