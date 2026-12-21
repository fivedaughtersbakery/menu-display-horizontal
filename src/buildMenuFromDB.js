/**
 * buildMenuFromDB.js
 * Builds per-location digital menu JSON from:
 *   - FlavorSchedule (AppSheet/MySQL) — which items are on the menu this month
 *   - Square Catalog API              — prices, photos and descriptions for those items
 *   - Square Inventory API            — sold-out status per location
 *
 * Drop-in replacement for buildMenuFromSheets.js. No Google Sheet needed.
 * Output: output/data/{slug}.json (same format, same downstream pipeline)
 *
 * Usage:
 *   npm run build-menu-db
 */

import mysql                              from 'mysql2/promise';
import { writeFileSync, mkdirSync }       from 'fs';
import { fileURLToPath, pathToFileURL }   from 'url';
import { dirname, resolve }               from 'path';
import { mysqlOptions }                   from './lib/settings.js';
import { squareClient, fetchInventoryCounts, SOLD_OUT_THRESHOLD } from './lib/square.js';
import { DISPLAY_LOCATIONS }              from './lib/locations.js';
import { sectionHeader, sectionSort }     from './lib/sectionHeaders.js';

const __dirname  = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR   = resolve(__dirname, '..');
const DEFAULT_OUTPUT_DIR = resolve(ROOT_DIR, 'output');

// ── Constants ─────────────────────────────────────────────────────────────────

// Section headers and order: ./lib/sectionHeaders.js (Square reporting category + overrides)

/**
 * Items in this Square category are "featured" on portrait v2's panel (when on that store's
 * menu today and not sold out). Matched ignoring case and the kind of dash.
 */
export const FEATURED_CATEGORY = 'Menu Screen – Featured';
const dashless = n => String(n || '').replace(/[\u2010-\u2015-]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
export const isFeaturedCategory = name => !!name && dashless(name) === dashless(FEATURED_CATEGORY);

// Physical display locations live in ./lib/locations.js

// ── Helpers ──────────────────────────────────────────────────────────────────

function formatCents(cents) {
  if (cents == null) return null;
  return `$${(Number(cents) / 100).toFixed(2)}`;
}

/** Returns today's date in Central Time as YYYY-MM-DD */
function todayCST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}

// ── MySQL: FlavorSchedule ────────────────────────────────────────────────────

/**
 * Loads all exclusion rules for the current month.
 * Returns an array of { Exclusion_Type, Item_Category, SKU, Location, DaysOfWeek }.
 */
async function fetchExclusions(conn, year, month) {
  const [rows] = await conn.query(`
    SELECT Exclusion_Type, Item_Category, SKU, Location, DaysOfWeek
    FROM   FlavorSchedule_Exclusions
    WHERE  Sales_Year = ? AND Sales_Month = ?
  `, [year, month]);
  return rows;
}

/**
 * Day of week (0=Sun … 6=Sat) at `date` in the given IANA time zone.
 */
export function localDayOfWeek(timeZone, date = new Date()) {
  const wd = date.toLocaleDateString('en-US', { timeZone, weekday: 'short' });
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd);
}

/**
 * Returns true if the item should be excluded for this location today.
 *
 * DaysOfWeek must be exactly one of these, matching the production forecasts:
 *   'All'      — exclude every day
 *   'Weekdays' — exclude Monday–Thursday
 *   'Weekend'  — exclude Friday–Sunday
 * Any other value (including null, '', 'Weekends' or other casing) is ignored: the rule never applies.
 *
 * @param {object} item       - FlavorSchedule row
 * @param {string} dbName     - Location name as stored in FlavorSchedule_Exclusions
 * @param {Array}  exclusions - Rows from fetchExclusions()
 * @param {number} dow        - Day of week in the store's time zone: 0=Sun, 1=Mon, … 6=Sat
 */
export function isExcluded(item, dbName, exclusions, dow) {
  const appliesToday = {
    All:      true,
    Weekdays: dow >= 1 && dow <= 4,               // Mon–Thu
    Weekend:  dow === 5 || dow === 6 || dow === 0, // Fri–Sun
  };

  for (const ex of exclusions) {
    if (ex.Location !== dbName) continue;
    if (!Object.hasOwn(appliesToday, ex.DaysOfWeek) || !appliesToday[ex.DaysOfWeek]) continue;

    if (ex.Exclusion_Type === 'Category' && ex.Item_Category === item.Item_Category) return true;
    if (ex.Exclusion_Type === 'SKU'      && ex.SKU            === item.SKU)           return true;
  }
  return false;
}

async function fetchScheduledItems(conn, today) {
  const [year, month] = today.split('-');
  const [rows] = await conn.query(`
    SELECT
      fs.SKU,
      fs.Item_Category,
      fs.Item_Name,
      fs.Start_Date,
      fs.End_Date,
      fs.PreOrder_Only,
      ssm.square_variation_id
    FROM FlavorSchedule fs
    LEFT JOIN Square_SKU_Mapping ssm ON fs.SKU = ssm.sku
    WHERE fs.Sales_Year  = ?
      AND fs.Sales_Month = ?
      AND (fs.Start_Date IS NULL OR fs.Start_Date <= ?)
      AND (fs.End_Date   IS NULL OR fs.End_Date   >= ?)
    ORDER BY fs.Item_Category, fs.SKU
  `, [year, month, today, today]);
  return rows;
}

// ── Square: Catalog prices ────────────────────────────────────────────────────

/**
 * Returns a Map of { variation_id → { price_cents, parent_item_id, variation_name,
 * image_url, description, category } } for the given variation IDs. The parent ITEM and its
 * IMAGE objects come back in the same call as related objects; image_url is the item's first
 * image and description its plain-text description (both null when Square has none).
 * category is the item's reporting category name, looked up in a second call because Square
 * doesn't return categories as related objects of a variation (null when unset). featured is
 * true when the item is in the FEATURED_CATEGORY category (same second call).
 */
export async function fetchCatalogPrices(client, variationIds) {
  const priceMap = new Map();
  if (!variationIds.length) return priceMap;

  const BATCH = 1000;
  const categoryIds = new Map();   // variation id → reporting category id
  const itemCats    = new Map();   // variation id → all of the item's category ids
  for (let i = 0; i < variationIds.length; i += BATCH) {
    const res = await client.catalog.batchGet({
      objectIds: variationIds.slice(i, i + BATCH),
      includeRelatedObjects: true,
    });
    // Square SDK: catalog.batchGet puts results directly at res.objects / res.relatedObjects
    const related = new Map((res.relatedObjects || []).map(o => [o.id, o]));
    for (const obj of res.objects || []) {
      if (obj.type !== 'ITEM_VARIATION') continue;
      const vd = obj.itemVariationData || {};
      const itemData = related.get(vd.itemId)?.itemData || {};
      const imageUrl = (itemData.imageIds || [])
        .map(id => related.get(id)?.imageData?.url)
        .find(Boolean);
      const description = (itemData.descriptionPlaintext ?? itemData.description ?? '')
        .replace(/\s+/g, ' ').trim();
      priceMap.set(obj.id, {
        price_cents:    vd.priceMoney?.amount ?? null,
        parent_item_id: vd.itemId            ?? null,
        variation_name: vd.name              ?? null,
        image_url:      imageUrl             || null,
        description:    description          || null,
        category:       null,
        featured:       false,
      });
      if (itemData.reportingCategory?.id) categoryIds.set(obj.id, itemData.reportingCategory.id);
      itemCats.set(obj.id, (itemData.categories || []).map(c => c.id).filter(Boolean));
    }
  }

  const ids = [...new Set([...categoryIds.values(), ...[...itemCats.values()].flat()])];
  const names = new Map();
  for (let i = 0; i < ids.length; i += BATCH) {
    const res = await client.catalog.batchGet({ objectIds: ids.slice(i, i + BATCH) });
    for (const o of res.objects || []) if (o.categoryData?.name) names.set(o.id, o.categoryData.name);
  }
  for (const [vid, cid] of categoryIds) priceMap.get(vid).category = names.get(cid) ?? null;
  for (const [vid, cids] of itemCats) priceMap.get(vid).featured = cids.some(c => isFeaturedCategory(names.get(c)));
  return priceMap;
}

// ── Square: Inventory counts — see ./lib/square.js

// ── Menu assembly ─────────────────────────────────────────────────────────────

/**
 * photo_url / description from Square, only when present (keeps the JSON lean).
 * Deliberately not "image_url": the v1 portrait and horizontal displays draw a thumbnail
 * on every row that has an image_url, which would change all four stores' screens.
 * Only portrait v2's panel (staff picks, featured items) reads photo_url and featured.
 */
const squareExtras = pi => ({
  ...(pi?.image_url   ? { photo_url:   pi.image_url }   : {}),
  ...(pi?.description ? { description: pi.description } : {}),
  ...(pi?.featured    ? { featured:    true }           : {}),
});

/**
 * FlavorSchedule rows marked PreOrder_Only can only be ordered ahead, not bought from the
 * case, so they're left off every screen. Leaving them out of {slug}.json also keeps them out
 * of the admin app's item lists, portrait v2's featured items and the staff picks (the
 * displays only show picks and featured items that are on today's menu).
 */
export const isPreorderOnly = item => !!item.PreOrder_Only;

export function buildSections(allItems, priceMap, inventoryCounts) {
  const items = allItems.filter(item => !isPreorderOnly(item));

  // Group variations by Square parent item ID so multi-size items are combined
  const parentMap = new Map(); // parentId → [{ item, vid, priceInfo }]
  const noVidItems = [];

  for (const item of items) {
    if (!item.square_variation_id) {
      noVidItems.push(item);
      continue;
    }
    const vid       = item.square_variation_id;
    const priceInfo = priceMap.get(vid);
    // If catalog lookup failed, use the vid itself as the parent key
    const parentId  = priceInfo?.parent_item_id || vid;

    if (!parentMap.has(parentId)) parentMap.set(parentId, []);
    parentMap.get(parentId).push({ item, vid, priceInfo });
  }

  const sectionItems = new Map(); // category → [menuItem]
  // Square reporting category when we have it, else FlavorSchedule's category
  const categoryOf = (item, pi) => pi?.category || item.Item_Category;

  const addItem = (category, menuItem) => {
    if (!sectionItems.has(category)) sectionItems.set(category, []);
    sectionItems.get(category).push(menuItem);
  };

  // Items with no Square mapping — show without price/inventory
  for (const item of noVidItems) {
    addItem(categoryOf(item, null), {
      item_id:       item.SKU,
      name:          item.Item_Name,
      price:         null,
      sold_out:      false,
      preorder_only: !!item.PreOrder_Only,
    });
  }

  // Items with Square mapping
  const seen = new Set();
  for (const item of items) {
    if (!item.square_variation_id) continue;
    const vid       = item.square_variation_id;
    const priceInfo = priceMap.get(vid);
    const parentId  = priceInfo?.parent_item_id || vid;
    if (seen.has(parentId)) continue;
    seen.add(parentId);

    const siblings = parentMap.get(parentId) || [];

    if (siblings.length === 1) {
      // ── Single-variation item ───────────────────────────────────────────
      const { item: it, vid: v, priceInfo: pi } = siblings[0];
      const qty     = inventoryCounts.get(v) ?? null;
      const soldOut = qty !== null ? qty <= SOLD_OUT_THRESHOLD : false;
      addItem(categoryOf(it, pi), {
        item_id:       it.SKU,
        variation_id:  v,   // lets patchMenuInventory match this item to Square counts
        name:          it.Item_Name,
        price:         formatCents(pi?.price_cents ?? null),
        sold_out:      soldOut,
        preorder_only: !!it.PreOrder_Only,
        ...squareExtras(pi),
      });
    } else {
      // ── Multi-variation item (e.g. 12 oz / 16 oz) ──────────────────────
      const allCents = siblings.map(s => s.priceInfo?.price_cents).filter(c => c != null);
      const lo = allCents.length ? Math.min(...allCents) : null;
      const hi = allCents.length ? Math.max(...allCents) : null;
      const priceStr = lo == null ? null
        : lo === hi ? formatCents(lo)
        : `${formatCents(lo)} – ${formatCents(hi)}`;

      const variations = siblings.map(({ item: it, vid: v, priceInfo: pi }) => {
        const qty = inventoryCounts.get(v) ?? null;
        return {
          variation_id:   v,
          variation_name: pi?.variation_name || null,
          price:          formatCents(pi?.price_cents ?? null),
          sold_out:       qty !== null ? qty <= SOLD_OUT_THRESHOLD : false,
        };
      });

      const rep = siblings[0].item;
      addItem(categoryOf(rep, siblings.find(s => s.priceInfo)?.priceInfo), {
        item_id:       rep.SKU,
        name:          rep.Item_Name,
        price:         priceStr,
        sold_out:      variations.every(v => v.sold_out),
        preorder_only: !!rep.PreOrder_Only,
        ...squareExtras(siblings.find(s => s.priceInfo)?.priceInfo),
        variations,
      });
    }
  }

  // Sort sections by configured order, then sort items within each section
  return [...sectionItems.entries()]
    .map(([cat, catItems]) => ({
      name:  sectionHeader(cat),
      _sort: sectionSort(cat),
      items: catItems,
    }))
    .sort((a, b) => a._sort - b._sort)
    .map(({ name, items }) => ({ name, items }));
}

// ── Main ──────────────────────────────────────────────────────────────────────

/**
 * Builds every location's pastry menu and writes {outputDir}/data/{slug}.json.
 * Returns the list of files written.
 */
export async function buildMenuFromDB({ outputDir = DEFAULT_OUTPUT_DIR } = {}) {
  const conn   = await mysql.createConnection(mysqlOptions());
  const client = squareClient();

  const today = todayCST();
  const [yr, mo] = today.split('-');
  const now = new Date();
  const dow = now.toLocaleDateString('en-US', { timeZone: 'America/Chicago', weekday: 'short' });
  console.log(`\n📅  Building menu — ${today} (${dow}, month ${mo}/${yr})`);

  // 1. FlavorSchedule items + exclusion rules for this month
  console.log('📋  Querying FlavorSchedule...');
  const items      = await fetchScheduledItems(conn, today);
  const exclusions = await fetchExclusions(conn, parseInt(yr, 10), parseInt(mo, 10));
  await conn.end();
  console.log(`    ${items.length} items on schedule today`);
  const preorder = items.filter(isPreorderOnly);
  if (preorder.length) console.log(`    Pre-order only (left off the screens): ${preorder.map(i => `${i.SKU} ${i.Item_Name}`).join(', ')}`);
  console.log(`    ${exclusions.length} exclusion rules for ${mo}/${yr}`);

  const variationIds = [...new Set(items.map(i => i.square_variation_id).filter(Boolean))];
  console.log(`    ${variationIds.length} mapped to Square variation IDs`);

  // 2. Prices from Square catalog
  console.log('💲  Fetching Square catalog prices...');
  const priceMap = await fetchCatalogPrices(client, variationIds);
  console.log(`    ${priceMap.size} prices found`);

  // 3. Build per-location menus
  mkdirSync(resolve(outputDir, 'data'), { recursive: true });
  const written = [];

  for (const loc of DISPLAY_LOCATIONS) {
    console.log(`\n📍  ${loc.name}`);

    // Apply location + day-of-week exclusions (store's local day) before building the menu
    const locDow = localDayOfWeek(loc.timeZone, now);
    const locItems = items.filter(item => !isExcluded(item, loc.dbName, exclusions, locDow));
    const excluded = items.length - locItems.length;
    if (excluded > 0) console.log(`    Excluded: ${excluded} item(s) via FlavorSchedule_Exclusions`);

    // Only fetch inventory for variations that survived the exclusion filter
    const locVarIds = [...new Set(locItems.map(i => i.square_variation_id).filter(Boolean))];
    const inventoryCounts = loc.skipInventory
      ? new Map()  // inventory not yet configured — show all items as available
      : await fetchInventoryCounts(client, loc.sqId, locVarIds);
    const soldOutCount    = [...inventoryCounts.values()].filter(q => q <= SOLD_OUT_THRESHOLD).length;
    console.log(`    Inventory: ${loc.skipInventory ? 'skipped (all available)' : `${inventoryCounts.size} tracked, ${soldOutCount} sold out`}`);

    const sections  = buildSections(locItems, priceMap, inventoryCounts);

    // ── Static section injections (per location) ──────────────────────────
    // These sections are not in Square/AppSheet; they are hardcoded here.
    const STATIC_INSERTS = {
      medley: [
        {
          after: 'Hundred Layer Donuts',
          section: {
            name: 'Build Your Own Boxes',
            items: [
              { item_id: 'static-box-mix6',  name: 'Mixed 6-Count Box', price: '$28', sold_out: false, preorder_only: false },
              { item_id: 'static-box-mix12', name: 'Mixed Dozen Box',   price: '$54', sold_out: false, preorder_only: false },
              { item_id: 'static-box-mini4', name: 'Mini 4-Count Box',  price: '$10', sold_out: false, preorder_only: false },
              { item_id: 'static-box-mini12',name: 'Mini Dozen Box',    price: '$27', sold_out: false, preorder_only: false },
            ],
          },
        },
      ],
    };
    for (const { after, section } of (STATIC_INSERTS[loc.slug] || [])) {
      const idx = sections.findIndex(s => s.name === after);
      sections.splice(idx === -1 ? sections.length : idx + 1, 0, section);
    }
    // ─────────────────────────────────────────────────────────────────────

    const itemCount = sections.reduce((n, s) => n + s.items.length, 0);

    const menu = {
      location_id:   loc.sqId,
      location_name: loc.name,
      generated_at:  new Date().toISOString(),
      source:        'FlavorSchedule+Square',
      section_count: sections.length,
      item_count:    itemCount,
      sections,
    };

    const outPath = resolve(outputDir, 'data', `${loc.slug}.json`);
    writeFileSync(outPath, JSON.stringify(menu, null, 2));
    written.push(outPath);
    console.log(`    ✅  ${sections.length} sections, ${itemCount} items`);
    for (const s of sections) {
      const so = s.items.filter(i => i.sold_out).length;
      console.log(`       • ${s.name.padEnd(28)} ${String(s.items.length).padStart(2)} items${so ? `  (${so} sold out)` : ''}`);
    }
  }

  console.log('\n✅  All locations done.\n');
  return written;
}

// CLI: `npm run build-menu-db` (Mac mini launchd path — unchanged behaviour)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildMenuFromDB().catch(err => {
    console.error('\n❌  Fatal:', err.message);
    process.exit(1);
  });
}
