const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads'); // public images
const FILE_DIR = path.join(DATA_DIR, 'files');     // private STL files
const REQUEST_DIR = path.join(DATA_DIR, 'requests'); // private customer uploads
for (const d of [DATA_DIR, UPLOAD_DIR, FILE_DIR, REQUEST_DIR]) fs.mkdirSync(d, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'store.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'misc',
  description TEXT DEFAULT '',
  images TEXT DEFAULT '[]',
  colors TEXT DEFAULT '',
  pricing_mode TEXT DEFAULT 'fixed',       -- fixed | sqft
  physical_enabled INTEGER DEFAULT 1,
  physical_price INTEGER DEFAULT 0,        -- cents
  sqft_price INTEGER DEFAULT 0,            -- cents per sq ft
  min_price INTEGER DEFAULT 0,             -- cents, sqft minimum
  stock INTEGER,                           -- NULL = made to order
  lead_time TEXT DEFAULT '',
  digital_enabled INTEGER DEFAULT 0,
  digital_price INTEGER DEFAULT 0,
  stl_path TEXT,
  stl_name TEXT,
  featured INTEGER DEFAULT 0,
  active INTEGER DEFAULT 1,
  sort INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT UNIQUE NOT NULL,
  access_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | paid | printing | shipped | complete | cancelled
  email TEXT, name TEXT, phone TEXT,
  items TEXT NOT NULL,
  subtotal INTEGER, shipping INTEGER, total INTEGER,
  has_physical INTEGER DEFAULT 0,
  request_id INTEGER,
  stripe_session TEXT, stripe_payment_intent TEXT,
  shipping_address TEXT,
  carrier TEXT, tracking TEXT, admin_notes TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  paid_at TEXT, shipped_at TEXT
);
CREATE TABLE IF NOT EXISTS downloads (
  token TEXT PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER,
  file_path TEXT NOT NULL,
  file_name TEXT NOT NULL,
  count INTEGER DEFAULT 0,
  max_count INTEGER DEFAULT 5,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT UNIQUE NOT NULL,
  access_key TEXT NOT NULL,
  type TEXT NOT NULL,                      -- custom_print | organizer | part_request | scan | design
  status TEXT NOT NULL DEFAULT 'new',      -- new | reviewing | quoted | accepted | paid | in_progress | done | declined
  name TEXT, email TEXT, phone TEXT,
  title TEXT, details TEXT,
  vehicle TEXT, dimensions TEXT, material TEXT, color TEXT, quantity INTEGER DEFAULT 1,
  deadline TEXT, budget TEXT, delivery TEXT DEFAULT 'ship',
  files TEXT DEFAULT '[]',
  quote_price INTEGER, quote_shipping INTEGER, quote_message TEXT, quote_lead TEXT,
  admin_notes TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  quoted_at TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
`);

// migrations for columns added after first release
const pcols = db.prepare('PRAGMA table_info(products)').all().map(c => c.name);
if (!pcols.includes('fitment')) db.exec("ALTER TABLE products ADD COLUMN fitment TEXT DEFAULT ''");
if (!pcols.includes('oem_part')) db.exec("ALTER TABLE products ADD COLUMN oem_part TEXT DEFAULT ''");
if (!pcols.includes('bodies')) db.exec("ALTER TABLE products ADD COLUMN bodies TEXT DEFAULT ''"); // body-style options, e.g. '2-door, 4-door, Cabriolet'
if (!pcols.includes('sides')) db.exec("ALTER TABLE products ADD COLUMN sides TEXT DEFAULT ''"); // drive-side options, e.g. 'LHD, RHD'
const ocols = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
if (!ocols.includes('discount')) db.exec('ALTER TABLE orders ADD COLUMN discount INTEGER DEFAULT 0');
if (!ocols.includes('ship_country')) db.exec("ALTER TABLE orders ADD COLUMN ship_country TEXT DEFAULT 'US'");
if (!ocols.includes('label_url')) db.exec("ALTER TABLE orders ADD COLUMN label_url TEXT DEFAULT ''");
if (!ocols.includes('promo_code')) db.exec("ALTER TABLE orders ADD COLUMN promo_code TEXT DEFAULT ''");
// Printify print-on-demand
if (!pcols.includes('printify_id')) db.exec('ALTER TABLE products ADD COLUMN printify_id TEXT');
if (!pcols.includes('printify_variants')) db.exec('ALTER TABLE products ADD COLUMN printify_variants TEXT');
if (!ocols.includes('printify_order_id')) db.exec('ALTER TABLE orders ADD COLUMN printify_order_id TEXT');
if (!ocols.includes('printify_status')) db.exec("ALTER TABLE orders ADD COLUMN printify_status TEXT DEFAULT ''");

const DEFAULTS = {
  store_name: 'RAV4 Retro',
  tagline: 'Parts for the first-gen RAV4.',
  announcement: '',
  categories: "interior|Interior\nexterior|Exterior\naudio|Audio\nlighting|Lighting\nrecovery|Trail & Recovery\nmerch|Stickers & Merch",
  shipping_flat: '800',
  free_shipping_over: '7500',
  download_days: '30',
  download_max: '5',
  local_pickup: 'Ohio',
  about: "I've owned first-gen RAV4s for the last ten years, and for the past few I've been parting them out and selling what I pull to other owners. Every year that gets harder. Good used parts are drying up, and most of the aftermarket stuff made for these is long gone.\n\nRAV4 Retro is my way of keeping these on the road and keeping the community going. I make the parts that are getting hard to find, test-fit them on my own vehicles, and sell them to the people who still drive and wrench on these. If you need something that isn't here yet, send me a photo. Chances are someone else needs it too.",
  intro: "Reproduction and upgrade parts for 1996–2000 Toyota RAV4s, printed in Ohio and test-fit on our own vehicles.",
  contact_email: '',
  facebook_url: '',
  next_drop: '',
  ship_from_name: '',
  ship_from_street: '',
  ship_from_city: '',
  ship_from_state: 'OH',
  ship_from_zip: '',
  ship_from_phone: '',
  parcel_default: '10x8x4, 1',
  merch_margin: '30',
  intl_shipping: 'CA|Canada|18.00\nAU|Australia|30.00\nNZ|New Zealand|30.00\nGB|United Kingdom|30.00',
};
const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [k, v] of Object.entries(DEFAULTS)) ins.run(k, v);
// replace the first-draft About text if it was never edited
db.prepare('UPDATE settings SET value = ? WHERE key = ? AND value = ?').run(DEFAULTS.about, 'about', "RAV4 Retro is one guy in Ohio with too many first-gen RAV4s. When a part on mine broke and Toyota stopped making it, I scanned it, fixed the design and printed a better one.\n\nEverything here is made to order in UV-resistant ASA or PETG, test-fit on my own vehicles before it goes up for sale. If you need a part that isn't listed, send a photo and I'll see what I can do.");

function getSetting(k) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
  return r ? r.value : DEFAULTS[k];
}
function setSetting(k, v) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
}
function getCategories() {
  return getSetting('categories').split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const [key, label] = l.split('|');
    return { key: key.trim(), label: (label || key).trim() };
  });
}
function parseProduct(p) {
  if (!p) return p;
  return {
    ...p,
    images: JSON.parse(p.images || '[]'),
    colors: (p.colors || '').split(',').map(s => s.trim()).filter(Boolean),
    sides: (p.sides || '').split(',').map(s => s.trim()).filter(Boolean),
    bodies: (p.bodies || '').split(',').map(s => s.trim()).filter(Boolean),
    // print-on-demand item from Printify: { options: [{name, values}], variants: [{id, price, title, opts}] }
    pod: p.printify_id ? (() => { try { return JSON.parse(p.printify_variants || 'null'); } catch { return null; } })() : null,
  };
}
function token(n = 24) { return crypto.randomBytes(n).toString('base64url'); }
function shortCode(prefix) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (const b of crypto.randomBytes(6)) s += chars[b % chars.length];
  return `${prefix}-${s}`;
}
function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'item';
}

// placeholder web addresses (e.g. /p/test) get a real one from the title; the old one 301s to it
function fixPlaceholderSlugs() {
  let map = {};
  try { map = JSON.parse(getSetting('slug_redirects') || '{}'); } catch {}
  const rows = db.prepare('SELECT id, slug, title FROM products').all().filter(r => /^(test|untitled|item|new-product|product)(-\d+)?$/i.test(r.slug));
  for (const r of rows) {
    const base = slugify(r.title);
    if (!base || base === r.slug || /^(test|item)$/.test(base)) continue;
    let slug = base, i = 2;
    while (db.prepare('SELECT 1 FROM products WHERE slug = ? AND id != ?').get(slug, r.id)) slug = `${base}-${i++}`;
    db.prepare('UPDATE products SET slug = ? WHERE id = ?').run(slug, r.id);
    map[r.slug] = slug;
    console.log('slug', r.slug, '->', slug);
  }
  if (rows.length) setSetting('slug_redirects', JSON.stringify(map));
}
try { fixPlaceholderSlugs(); } catch (e) { console.error('slug fix', e.message); }
function slugRedirect(slug) {
  try { return JSON.parse(getSetting('slug_redirects') || '{}')[slug] || null; } catch { return null; }
}

module.exports = { slugRedirect, db, DATA_DIR, UPLOAD_DIR, FILE_DIR, REQUEST_DIR, getSetting, setSetting, getCategories, parseProduct, token, shortCode, slugify };

// ---------- sitewide sale (Admin > Settings: sale_pct, sale_ends) ----------
function salePct() {
  const pct = Math.max(0, Math.min(50, parseInt(getSetting('sale_pct'), 10) || 0));
  if (!pct) return 0;
  const ends = String(getSetting('sale_ends') || '').trim();
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  return !ends || today <= ends ? pct : 0;
}
const salePrice = cents => { const pct = salePct(); return pct && cents ? Math.round(cents * (100 - pct) / 100) : cents; };
// presale items (title or ships-in mentions 'presale') never get the sitewide sale
const saleExcluded = p => !!p && (!!p.printify_id || !!p.vendor_id || /presale/i.test(`${p.title || ''} ${p.lead_time || ''}`));
module.exports.saleExcluded = saleExcluded;
module.exports.salePct = salePct;
module.exports.salePrice = salePrice;


// RAV4 body styles a product can be offered in (customer picks one)
const BODY_STYLES = ['2-door', '4-door', 'Cabriolet'];
const cleanBodies = v => [].concat(v || []).flatMap(x => String(x).split(',')).map(x => BODY_STYLES.find(b => b.toLowerCase() === x.trim().toLowerCase())).filter((x, i, a) => x && a.indexOf(x) === i).join(', ');
const bodyChecks = (sel = []) => `<fieldset class="body-checks"><legend>Body styles (customer picks one; none ticked = not asked)</legend>${BODY_STYLES.map(b => `<label class="check"><input type="checkbox" name="bodies" value="${b}" ${sel.includes(b) ? 'checked' : ''}> ${b}</label>`).join('')}</fieldset>`;
module.exports.BODY_STYLES = BODY_STYLES;
module.exports.cleanBodies = cleanBodies;
module.exports.bodyChecks = bodyChecks;
