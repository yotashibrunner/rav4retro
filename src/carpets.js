// RAV4 carpet: one product per body style + piece, each offered in Gray and Confetti.
// Products are created once on startup (missing slugs only), so prices, photos and text
// edited in Admin > Products are never overwritten. /carpets is the guided picker.
const { db, getSetting, setSetting, parseProduct } = require('./db');

const BODIES = [
  { key: '3dr', label: '3-door', hint: '2 side doors + rear hatch (short wheelbase)' },
  { key: '5dr', label: '5-door', hint: '4 side doors + rear hatch (long wheelbase)' },
];
const PIECES = [
  { key: 'set', label: 'Complete set', short: 'Front, rear and cargo carpet together', sort: 0, sided: true },
  { key: 'front', label: 'Front floor carpet', short: 'Driver and passenger footwells', sort: 1, sided: true },
  { key: 'rear', label: 'Rear floor carpet', short: 'Rear seat footwell area', sort: 2 },
  { key: 'cargo', label: 'Rear cargo carpet', short: 'Trunk area behind the rear seat', sort: 3 },
];
const COLORS = ['Gray', 'Confetti'];
const FITMENT = '1st gen Toyota RAV4 (1996–2000)';
const slugFor = (body, piece) => `rav4-${body}-carpet-${piece}`;

function seed() {
  // add the category if it isn't in Settings yet
  const cats = getSetting('categories') || '';
  if (!/^carpet\|/m.test(cats)) setSetting('categories', `${cats.trim()}\ncarpet|Carpet`);

  const exists = db.prepare('SELECT 1 FROM products WHERE slug = ?');
  const ins = db.prepare(`INSERT INTO products (slug, title, category, description, images, colors, pricing_mode, physical_enabled, physical_price,
    lead_time, digital_enabled, featured, active, sort, fitment, sides) VALUES (?, ?, 'carpet', ?, ?, ?, 'fixed', 1, 0, '', 0, 0, 1, ?, ?, ?)`);
  for (const b of BODIES) for (const pc of PIECES) {
    const slug = slugFor(b.key, pc.key);
    if (exists.get(slug)) continue;
    const title = `RAV4 ${b.label} ${pc.label}`;
    const desc = `${pc.label} for the ${FITMENT} ${b.label}. ${pc.short}.\n\nAvailable in Gray or Confetti. Pick your color above.${pc.sided ? ' Made for left-hand drive (LHD) or right-hand drive (RHD) trucks: choose yours above.' : ' Fits both LHD and RHD trucks.'}\n\nNot sure which body you have? The ${b.label} has ${b.hint}.`;
    ins.run(slug, title, desc, JSON.stringify([`/static/img/carpets/carpet-${b.key}-${pc.key}.webp`]), COLORS.join(', '), 900 + pc.sort + (b.key === '5dr' ? 10 : 0), `${FITMENT}, ${b.label}`, pc.sided ? 'LHD, RHD' : '');
  }
}

function load() {
  const get = db.prepare('SELECT * FROM products WHERE slug = ? AND active = 1');
  const out = {};
  for (const b of BODIES) out[b.key] = PIECES.map(pc => ({ piece: pc, p: parseProduct(get.get(slugFor(b.key, pc.key))) })).filter(x => x.p);
  return out;
}

function page(body) {
  const views = require('./views');
  const { esc, money, layout } = views;
  const all = load();
  const cur = BODIES.find(b => b.key === body) || null;
  const phone = getSetting('contact_phone');
  const priceOf = p => (p.physical_price > 0 ? money(p.physical_price) : 'Price coming soon');
  const swatches = (p) => `<span class="cp-sw">${p.colors.map(c => `<i title="${esc(c)}" class="sw-${esc(c.toLowerCase())}"></i>`).join('')}</span>`;
  const drive = p => (p.sides.length ? `<span class="cp-lr">${p.sides.map(esc).join(' / ')}</span>` : '');
  const card = ({ piece, p }) => `<a class="cp-card${piece.key === 'set' ? ' cp-set' : ''}" href="/p/${esc(p.slug)}">
      <div class="thumb">${p.images[0] ? `<img src="${esc(p.images[0])}" alt="${esc(p.title)}" loading="lazy">` : '<div class="noimg">Photo coming</div>'}</div>
      <div class="cp-body">${piece.key === 'set' ? '<span class="cp-tag">Best value</span>' : ''}
        <h3>${esc(piece.label)} ${drive(p)}</h3><p class="card-sub">${esc(piece.short)}</p>
        <p class="cp-foot"><b>${priceOf(p)}</b>${swatches(p)}</p></div></a>`;

  const picker = BODIES.map(b => `<a class="cp-body-pick${cur && cur.key === b.key ? ' on' : ''}" href="/carpets?body=${b.key}#pieces">
      <b>${esc(b.label)}</b><span>${esc(b.hint)}</span></a>`).join('');

  const sections = (cur ? [cur] : BODIES).map(b => all[b.key].length ? `<section class="cp-group" id="${cur ? 'pieces' : 'body-' + b.key}">
      <div class="sec-row"><h2 class="sec-title">${esc(b.label)} carpet</h2>${cur ? '<a class="text-link" href="/carpets">Show both body styles</a>' : ''}</div>
      <div class="cp-grid">${all[b.key].map(card).join('')}</div></section>` : '').join('');

  return layout('RAV4 carpet', `
  <div class="page-head"><p class="crumbs"><a href="/shop">Shop</a> / Carpet</p>
    <h1>Carpet</h1>
    <p class="lede">Replacement floor carpet for the 1996–2000 Toyota RAV4, in Gray or Confetti. Buy the complete set or just the piece you need.</p></div>
  <ol class="cp-steps"><li><b>1</b>Pick your body style</li><li><b>2</b>Choose a set or a single piece</li><li><b>3</b>Pick Gray or Confetti, and LHD or RHD, on the next page</li></ol>
  <div class="cp-picker">${picker}</div>
  <div class="cp-colors"><span><i class="sw-gray"></i>Gray</span><span><i class="sw-confetti"></i>Confetti (gray with colored flecks)</span><span class="cp-drive"><b>LHD</b> or <b>RHD</b> for front carpet and sets</span></div>
  ${sections}
  <p class="small muted cp-help">Not sure what you need? ${phone ? `Call or text <a href="tel:${esc(phone.replace(/[^0-9+]/g, ''))}">${esc(phone)}</a>, or ` : ''}<a href="/request?type=part_request&title=${encodeURIComponent('RAV4 carpet question')}">send us a question</a>.</p>`,
  { desc: 'Replacement floor carpet for the 1996–2000 Toyota RAV4, 3-door and 5-door, in Gray or Confetti. Complete sets or single front, rear and cargo pieces.' });
}

module.exports = { seed, page, BODIES, PIECES, slugFor };
