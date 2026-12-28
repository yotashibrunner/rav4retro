// Roof rack foot pads (set of 4, pair, single). Added to the shop once, then managed in
// Admin > Products like anything else: edits stick, and a deleted product stays deleted.
const { db, getSetting, setSetting } = require('./db');

const IMG = ['1-installed', '2-installed-other-side', '3-set-roof-side', '5-set-foot-side', '4-detail'].map(n => `/static/img/rack-pads/rack-pad-${n}.webp`);
const PACKS = [
  { slug: 'roof-rack-foot-pads-set-of-4', title: 'Roof Rack Foot Pads, Set of 4', price: 4500, get: '4 pads, enough for both factory crossbars', sort: 0 },
  { slug: 'roof-rack-foot-pads-pair', title: 'Roof Rack Foot Pads, Pair', price: 2700, get: '2 pads, enough for one crossbar', sort: 1 },
  { slug: 'roof-rack-foot-pad-single', title: 'Roof Rack Foot Pad, Single', price: 1600, get: '1 pad', sort: 2 },
];
const describe = get => `Factory rack pads cracked, flattened or gone? These take their place under the original crossbar feet. Scanned from an original, redrawn, and printed in flexible black TPU in Toledo, Ohio.

FITS
- 1996–2000 RAV4 with the factory roof rack crossbars
- Replaces pads marked 121553. Check yours before ordering.
- Same pad fits all four corners.

YOU GET
- ${get}, with the roof-side ridges bonded on
- Install card
- No crossbars, bolts or hardware

PLEASE READ
- Aftermarket 3D printed part. Not made or endorsed by Toyota.
- The small holes on the foot side may not line up with your original's. They don't affect fit.
- Firmer than the original rubber. Fine layer lines are normal.
- Not a water seal. Keep your factory gaskets or sealant.
- Tighten to Toyota's torque spec. Recheck after the first drive, after the first hot days, and before every loaded trip.
- Stay under the roof load limit in your owner's manual.
- Stop using them if they crack, thin out, or the bolts keep loosening.`;

function seed() {
  if (getSetting('seeded_rack_pads')) return;
  const ins = db.prepare(`INSERT OR IGNORE INTO products (slug, title, category, description, images, pricing_mode, physical_enabled, physical_price, active, sort, fitment, oem_part)
    VALUES (?, ?, 'exterior', ?, ?, 'fixed', 1, ?, 1, ?, '1996–2000 Toyota RAV4, factory roof rack', '121553')`);
  db.transaction(() => {
    for (const p of PACKS) ins.run(p.slug, p.title, describe(p.get), JSON.stringify(IMG), p.price, p.sort);
    setSetting('seeded_rack_pads', '1');
  })();
}

module.exports = { seed };
