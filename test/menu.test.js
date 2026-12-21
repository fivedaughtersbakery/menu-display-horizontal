import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSections, isExcluded, localDayOfWeek, fetchCatalogPrices, isFeaturedCategory, isPreorderOnly } from '../src/buildMenuFromDB.js';
import { patchMenu, menuVariationIds } from '../src/patchMenuInventory.js';
import { DISPLAY_LOCATIONS } from '../src/lib/locations.js';

const row = (sku, vid, cat = 'Hundred Layer Donuts', name = sku) =>
  ({ SKU: sku, Item_Category: cat, Item_Name: name, square_variation_id: vid, PreOrder_Only: 0 });

test('single-variation items carry variation_id and use the ≤3 threshold', () => {
  const items = [row('SKU-A', 'VAR-A'), row('SKU-B', 'VAR-B'), row('SKU-C', null)];
  const prices = new Map([
    ['VAR-A', { price_cents: 450, parent_item_id: 'ITEM-A', variation_name: 'Regular' }],
    ['VAR-B', { price_cents: 500, parent_item_id: 'ITEM-B', variation_name: 'Regular' }],
  ]);
  const counts = new Map([['VAR-A', 3], ['VAR-B', 4]]);
  const [section] = buildSections(items, prices, counts);
  const byId = Object.fromEntries(section.items.map(i => [i.item_id, i]));

  assert.equal(byId['SKU-A'].variation_id, 'VAR-A');
  assert.equal(byId['SKU-A'].sold_out, true);    // 3 → sold out
  assert.equal(byId['SKU-B'].sold_out, false);   // 4 → available
  assert.equal(byId['SKU-A'].price, '$4.50');
  assert.equal(byId['SKU-C'].price, null);       // unmapped item still shown
});

test('multi-variation items group by parent and price as a range', () => {
  const items = [row('S12', 'V12', 'Pastries', 'Cold Brew'), row('S16', 'V16', 'Pastries', 'Cold Brew')];
  const prices = new Map([
    ['V12', { price_cents: 400, parent_item_id: 'P', variation_name: '12 oz' }],
    ['V16', { price_cents: 500, parent_item_id: 'P', variation_name: '16 oz' }],
  ]);
  const [section] = buildSections(items, prices, new Map([['V12', 0]]));
  assert.equal(section.items.length, 1);
  assert.equal(section.items[0].price, '$4.00 – $5.00');
  assert.equal(section.items[0].sold_out, false); // 16 oz untracked → still available
});

test('pre-order-only items are left off the menu, featured or not, mapped or not', () => {
  const pre = (r) => ({ ...r, PreOrder_Only: 1 });
  const items = [
    row('01165', 'V-GLAZE'),
    pre(row('01170', 'V-APPLE', 'Hundred Layer Donuts', 'Apple Pie')),
    pre(row('01209', 'V-HUCK',  'Hundred Layer Donuts', 'Huckleberry Cheesecake')),
    pre(row('PRE-NOVID', null)),                      // no Square mapping
    row('S12', 'V12', 'Pastries', 'Cold Brew'),       // multi-size: only the 16 oz is pre-order
    pre(row('S16', 'V16', 'Pastries', 'Cold Brew')),
  ];
  const prices = new Map([
    ['V-GLAZE', { price_cents: 500, parent_item_id: 'I-GLAZE' }],
    ['V-APPLE', { price_cents: 600, parent_item_id: 'I-APPLE', featured: true }],
    ['V-HUCK',  { price_cents: 600, parent_item_id: 'I-HUCK' }],
    ['V12', { price_cents: 400, parent_item_id: 'P', variation_name: '12 oz' }],
    ['V16', { price_cents: 500, parent_item_id: 'P', variation_name: '16 oz' }],
  ]);
  const sections = buildSections(items, prices, new Map([['V-APPLE', 20]]));
  const all = sections.flatMap(s => s.items);
  assert.deepEqual(all.map(i => i.item_id).sort(), ['01165', 'S12']);
  assert.ok(all.every(i => i.preorder_only === false));
  assert.ok(!all.some(i => i.featured), 'a featured pre-order item is not featured on v2');
  const coldBrew = all.find(i => i.item_id === 'S12');
  assert.equal(coldBrew.price, '$4.00');
  assert.ok(!('variations' in coldBrew), 'the pre-order size is dropped, leaving a single-size item');

  assert.equal(isPreorderOnly({ PreOrder_Only: 1 }), true);
  for (const v of [0, null, undefined]) assert.equal(isPreorderOnly({ PreOrder_Only: v }), false, String(v));
});

test('day-scoped exclusions: All every day, Weekdays Mon–Thu, Weekend Fri–Sun', () => {
  const item = row('SKU-A', 'VAR-A');
  const rule = DaysOfWeek => [{ Exclusion_Type: 'SKU', SKU: 'SKU-A', Location: 'Medley', DaysOfWeek }];
  //                 Sun    Mon    Tue    Wed    Thu    Fri    Sat
  const expected = {
    All:      [true,  true,  true,  true,  true,  true,  true ],
    Weekdays: [false, true,  true,  true,  true,  false, false],
    Weekend:  [true,  false, false, false, false, true,  true ],
  };
  for (const [scope, days] of Object.entries(expected))
    days.forEach((want, dow) => assert.equal(isExcluded(item, 'Medley', rule(scope), dow), want, `${scope} dow=${dow}`));
  // Other stores are unaffected
  assert.equal(isExcluded(item, 'The Gulch', rule('All'), 6), false);
});

test('day-scoped exclusions: any other DaysOfWeek value is ignored', () => {
  const item = row('SKU-A', 'VAR-A');
  for (const v of [null, undefined, '', 'Weekends', 'all', 'WEEKDAYS', 'weekend', ' All', 'All ', 'Mon', 'toString', '__proto__'])
    for (let dow = 0; dow < 7; dow++)
      assert.equal(isExcluded(item, 'Medley', [{ Exclusion_Type: 'SKU', SKU: 'SKU-A', Location: 'Medley', DaysOfWeek: v }], dow), false, `${JSON.stringify(v)} dow=${dow}`);
});

test('day-scoped exclusions: Category rules follow the same days', () => {
  const item = row('SKU-A', 'VAR-A', 'Paleo');
  const ex = [{ Exclusion_Type: 'Category', Item_Category: item.Item_Category, Location: 'Medley', DaysOfWeek: 'Weekdays' }];
  assert.equal(isExcluded(item, 'Medley', ex, 4), true);   // Thursday
  assert.equal(isExcluded(item, 'Medley', ex, 5), false);  // Friday
});

test("localDayOfWeek uses the store's time zone, not UTC or the host's", () => {
  // 2026-12-12 03:30 UTC = Friday 21:30 in Nashville, already Saturday in UTC
  const t = new Date('2026-12-12T03:30:00Z');
  assert.equal(localDayOfWeek('America/Chicago', t), 5);
  assert.equal(localDayOfWeek('UTC', t), 6);
  // Midnight boundary: 06:00 UTC on Dec 11 is exactly 00:00 Friday Central (CST, UTC−6)
  assert.equal(localDayOfWeek('America/Chicago', new Date('2026-12-11T05:59:59Z')), 4);
  assert.equal(localDayOfWeek('America/Chicago', new Date('2026-12-11T06:00:00Z')), 5);
  // Summer (CDT, UTC−5)
  assert.equal(localDayOfWeek('America/Chicago', new Date('2026-07-03T04:59:59Z')), 4);
  assert.equal(localDayOfWeek('America/Chicago', new Date('2026-07-03T05:00:00Z')), 5);
});

test('every display location has a valid time zone', () => {
  for (const loc of DISPLAY_LOCATIONS) {
    assert.ok(loc.timeZone, `${loc.slug} has no timeZone`);
    const d = localDayOfWeek(loc.timeZone);
    assert.ok(d >= 0 && d <= 6, `${loc.slug}: ${loc.timeZone} → ${d}`);
  }
});

test('patchMenu matches single items by variation_id (the old SKU match never hit)', () => {
  const menu = { sections: [{ items: [
    { item_id: 'SKU-A', variation_id: 'VAR-A', sold_out: false },
    { item_id: 'SKU-B', variation_id: 'VAR-B', sold_out: true },
  ] }] };
  const n = patchMenu(menu, { 'VAR-A': 1, 'VAR-B': 20 });
  assert.equal(n, 2);
  assert.equal(menu.sections[0].items[0].sold_out, true);
  assert.equal(menu.sections[0].items[1].sold_out, false);
  assert.ok(menu.inventory_patched_at);
});

test('patchMenu falls back to item_id for older menu files', () => {
  const menu = { sections: [{ items: [{ item_id: 'VAR-X', sold_out: false }] }] };
  assert.equal(patchMenu(menu, { 'VAR-X': 0 }), 1);
});

test('patchMenu leaves the file untouched when nothing changed', () => {
  const menu = { sections: [{ items: [{ item_id: 'S', variation_id: 'V', sold_out: false }] }] };
  assert.equal(patchMenu(menu, { V: 10 }), 0);
  assert.equal(menu.inventory_patched_at, undefined);
});

test('patchMenu rolls up multi-variation items', () => {
  const menu = { sections: [{ items: [{
    item_id: 'S', sold_out: false,
    variations: [{ variation_id: 'V1', sold_out: false }, { variation_id: 'V2', sold_out: false }],
  }] }] };
  patchMenu(menu, { V1: 0, V2: 2 });
  assert.equal(menu.sections[0].items[0].sold_out, true);
  patchMenu(menu, { V1: 0, V2: 9 });
  assert.equal(menu.sections[0].items[0].sold_out, false);
  assert.deepEqual(menuVariationIds(menu).sort(), ['V1', 'V2']);
});

test('catalog lookup adds the item photo and description from related objects', async () => {
  let asked;
  const client = { catalog: { batchGet: async req => {
    asked = req;
    return {
      objects: [
        { type: 'ITEM_VARIATION', id: 'VAR-A', itemVariationData: { itemId: 'ITEM-A', priceMoney: { amount: 535 } } },
        { type: 'ITEM_VARIATION', id: 'VAR-B', itemVariationData: { itemId: 'ITEM-B', priceMoney: { amount: 300 } } },
      ],
      relatedObjects: [
        { type: 'ITEM', id: 'ITEM-A', itemData: { imageIds: ['IMG-GONE', 'IMG-A'], descriptionPlaintext: '  Vanilla\n buttercream ' } },
        { type: 'ITEM', id: 'ITEM-B', itemData: {} },
        { type: 'IMAGE', id: 'IMG-A', imageData: { url: 'https://example.test/a.jpeg' } },
      ],
    };
  } } };
  const map = await fetchCatalogPrices(client, ['VAR-A', 'VAR-B']);
  assert.equal(asked.includeRelatedObjects, true);
  assert.deepEqual(map.get('VAR-A'), { price_cents: 535, parent_item_id: 'ITEM-A', variation_name: null,
    image_url: 'https://example.test/a.jpeg', description: 'Vanilla buttercream', category: null, featured: false });
  assert.equal(map.get('VAR-B').image_url, null);
  assert.equal(map.get('VAR-B').description, null);

  const [section] = buildSections([row('SKU-A', 'VAR-A'), row('SKU-B', 'VAR-B')], map, new Map());
  const [a, b] = section.items;
  assert.equal(a.photo_url, 'https://example.test/a.jpeg');
  assert.ok(!('image_url' in a));   // v1 displays would draw it as a row thumbnail
  assert.equal(a.description, 'Vanilla buttercream');
  assert.ok(!('photo_url' in b) && !('description' in b));   // absent, not null
});

test('section headers come from the Square reporting category, with overrides', async () => {
  const calls = [];
  const client = { catalog: { batchGet: async req => {
    calls.push(req);
    if (calls.length === 1) return {
      objects: [
        { type: 'ITEM_VARIATION', id: 'V-MINI', itemVariationData: { itemId: 'I-MINI' } },
        { type: 'ITEM_VARIATION', id: 'V-PALEO', itemVariationData: { itemId: 'I-PALEO' } },
        { type: 'ITEM_VARIATION', id: 'V-ROLL', itemVariationData: { itemId: 'I-ROLL' } },
        { type: 'ITEM_VARIATION', id: 'V-NOCAT', itemVariationData: { itemId: 'I-NOCAT' } },
      ],
      relatedObjects: [
        { type: 'ITEM', id: 'I-MINI',  itemData: { reportingCategory: { id: 'C-MINI' } } },
        { type: 'ITEM', id: 'I-PALEO', itemData: { reportingCategory: { id: 'C-PALEO' } } },
        { type: 'ITEM', id: 'I-ROLL',  itemData: { reportingCategory: { id: 'C-ROLL' } } },
        { type: 'ITEM', id: 'I-NOCAT', itemData: {} },
      ],
    };
    return { objects: [
      { type: 'CATEGORY', id: 'C-MINI',  categoryData: { name: 'Mini Hundred Layer Donuts' } },
      { type: 'CATEGORY', id: 'C-PALEO', categoryData: { name: 'Paleo' } },
      { type: 'CATEGORY', id: 'C-ROLL',  categoryData: { name: 'Rolls' } },
    ] };
  } } };
  const map = await fetchCatalogPrices(client, ['V-MINI', 'V-PALEO', 'V-ROLL', 'V-NOCAT']);
  assert.deepEqual(calls[1].objectIds.sort(), ['C-MINI', 'C-PALEO', 'C-ROLL']);

  // FlavorSchedule says otherwise for the first three; Square wins. No Square category → FlavorSchedule's.
  const items = [
    row('ROLL', 'V-ROLL', 'Pastries'), row('NOCAT', 'V-NOCAT', 'Cookies'), row('NOVID', null, 'Breakfast'),
    row('PALEO', 'V-PALEO', 'Cookies'), row('MINI', 'V-MINI', 'Hundred Layer Donuts'),
  ];
  const sections = buildSections(items, map, new Map());
  assert.deepEqual(sections.map(s => [s.name, s.items.map(i => i.item_id)]), [
    ['Mini Hundred Layer Donuts', ['MINI']],
    ['Paleo Donuts',              ['PALEO']],
    ['Cinnamon Rolls',            ['ROLL']],
    ['Breakfast',                 ['NOVID']],
    ['Cookies',                   ['NOCAT']],
  ]);
});

test('items in the "Menu Screen – Featured" category are marked featured', async () => {
  const client = { catalog: { batchGet: async req => {
    if (req.includeRelatedObjects) return {
      objects: [
        { type: 'ITEM_VARIATION', id: 'V-F', itemVariationData: { itemId: 'I-F' } },
        { type: 'ITEM_VARIATION', id: 'V-N', itemVariationData: { itemId: 'I-N' } },
      ],
      relatedObjects: [
        { type: 'ITEM', id: 'I-F', itemData: { reportingCategory: { id: 'C-HL' }, categories: [{ id: 'C-HL' }, { id: 'C-FEAT' }] } },
        { type: 'ITEM', id: 'I-N', itemData: { reportingCategory: { id: 'C-HL' }, categories: [{ id: 'C-HL' }] } },
      ],
    };
    return { objects: [
      { type: 'CATEGORY', id: 'C-HL',   categoryData: { name: 'Hundred Layer Donuts' } },
      { type: 'CATEGORY', id: 'C-FEAT', categoryData: { name: 'Menu Screen – Featured' } },
    ] };
  } } };
  const map = await fetchCatalogPrices(client, ['V-F', 'V-N']);
  const [section] = buildSections([row('F', 'V-F'), row('N', 'V-N')], map, new Map());
  assert.equal(section.items[0].featured, true);
  assert.ok(!('featured' in section.items[1]));   // absent, not false
  assert.equal(section.name, 'Hundred Layer Donuts');   // the featured category never becomes a header
});

test('featured category name matches with any dash and case', () => {
  for (const n of ['Menu Screen – Featured', 'Menu Screen - Featured', 'menu screen — featured', ' Menu  Screen – Featured ']) {
    assert.equal(isFeaturedCategory(n), true, n);
  }
  assert.equal(isFeaturedCategory('Menu Screen'), false);
  assert.equal(isFeaturedCategory(null), false);
});
