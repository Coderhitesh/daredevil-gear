'use strict';

/* eslint-disable no-console */
/**
 * Seed products from the client SKU catalogue (data/DDG_SKU_Catalogue.xlsx, sheet "SKU Catalogue").
 *
 *   npm run seed:catalogue                  # apply (idempotent, safe to re-run)
 *   npm run seed:catalogue -- --dry-run     # parse + validate against DB, write nothing
 *   npm run seed:catalogue -- --offline     # parse only, no DB / no Cloudinary
 *   npm run seed:catalogue -- --stock=10    # opening stock for NEW products without a Quantity in the sheet
 *   npm run seed:catalogue -- --skip-images # don't upload sheet photos
 *   npm run seed:catalogue -- --file=x.xlsx
 *
 * Rules
 *  - Upsert key: sourceKey = "ddg-catalogue:<SKU>". SKU from the sheet is kept as the product/variant SKU.
 *  - Price (incl. GST) = Selling Price if filled, else Landing Price (+25%) + GST (= "Total Cost / Unit incl. Tax").
 *  - A draft created by this script is auto-published on re-run once its price/photo/notes are fixed.
 *  - Rows with no price / no photo / needing review are created as draft/review (NOT visible on the storefront).
 *  - Re-run never touches stock, or fields an admin edited in the panel (manuallyEditedFields).
 */
const path = require('path');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const { run, args } = require('./lib/cli');

const DEFAULT_FILE = path.resolve(__dirname, '../data/DDG_SKU_Catalogue.xlsx');
const SHEET = 'SKU Catalogue';
const FIRST_ROW = 5;

const CATEGORY_MAP = {
  Shawl: { name: 'Shawls', slug: 'shawls', sortOrder: 21 },
  Stole: { name: 'Stoles & Scarves', slug: 'stoles-scarves', sortOrder: 22 },
  Jacket: { name: 'Jackets', slug: 'jackets', sortOrder: 23 },
  Cape: { name: 'Capes', slug: 'capes', sortOrder: 24 },
  Kaftan: { name: 'Kaftans', slug: 'kaftans', sortOrder: 25 },
  Saree: { name: 'Sarees', slug: 'sarees', sortOrder: 26 },
  'Ethnic Set': { name: 'Ethnic Sets', slug: 'ethnic-sets', sortOrder: 27 },
};

const SIZE_RE = /^(XXS|XS|S|M|L|XL|XXL|XXXL)(\s*,\s*(XXS|XS|S|M|L|XL|XXL|XXXL))*$/i;

// ---------- parsing ----------
function cellVal(cell) {
  let v = cell.value;
  if (v && typeof v === 'object') {
    if ('result' in v) v = v.result;
    else if ('richText' in v) v = v.richText.map((t) => t.text).join('');
    else if ('text' in v) v = v.text;
  }
  if (v === undefined || v === null || (typeof v === 'object' && !(v instanceof Date))) return null; // error cells etc.
  if (typeof v === 'string') v = v.replace(/\u00a0/g, ' ').trim();
  return v === '' ? null : v;
}
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function parseWeightKg(s) {
  if (!s) return undefined;
  const m = String(s).match(/([\d.]+)(?:\s*-\s*([\d.]+))?\s*(kg|gms?|g)\b/i);
  if (!m) return undefined;
  const n = parseFloat(m[2] || m[1]);
  return Math.round((/^kg$/i.test(m[3]) ? n : n / 1000) * 1000) / 1000;
}
function parseDims(s) {
  const m = String(s || '').match(/([\d.]+)\s*[*xX]\s*([\d.]+)\s*[*xX]\s*([\d.]+)/);
  return m ? { l: +m[1], w: +m[2], h: +m[3] } : undefined;
}

async function parseWorkbook(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.getWorksheet(SHEET);
  if (!ws) throw new Error(`Sheet "${SHEET}" not found in ${file}`);

  const imageByRow = new Map();
  for (const img of ws.getImages()) {
    const row = img.range.tl.nativeRow + 1;
    const media = wb.getImage(Number(img.imageId));
    if (media?.buffer && !imageByRow.has(row)) imageByRow.set(row, { buffer: Buffer.from(media.buffer), ext: media.extension });
  }

  const records = [];
  for (let r = FIRST_ROW; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const g = (c) => cellVal(row.getCell(c));
    const sku = g(2);
    if (!sku || !/^DDG-\d+/i.test(String(sku))) continue;

    const name = String(g(4) || '').trim();
    const sourceCategory = String(g(5) || '').trim();
    const colour = g(6);
    const gstPct = num(g(13)) !== null ? Math.round(num(g(13)) * 100) : null;
    const landing = num(g(21));
    const selling = num(g(17));
    const qty = num(g(8));
    const dimRaw = g(22) ? String(g(22)) : null;
    const weightRaw = g(23) ? String(g(23)) : null;
    const sizes = dimRaw && SIZE_RE.test(dimRaw) ? dimRaw.split(',').map((s) => s.trim().toUpperCase()) : [];
    const remarks = g(20) ? String(g(20)) : null;

    let priceInclusive = 0;
    let priceSource = null;
    if (selling > 0) { priceInclusive = Math.round(selling * 100); priceSource = 'selling'; }
    else if (landing > 0 && gstPct !== null) { priceInclusive = Math.round(landing * (1 + gstPct / 100) * 100); priceSource = 'landing+gst'; }

    const rec = {
      row: r,
      sku: String(sku).toUpperCase(),
      name,
      sourceCategory,
      colour,
      hsn: g(7) && /^\d{4,8}$/.test(String(g(7)).trim()) ? String(g(7)).trim() : undefined,
      hsnNote: g(7) && !/^\d{4,8}$/.test(String(g(7)).trim()) ? String(g(7)) : null,
      qty,
      gstRate: gstPct,
      priceInclusive,
      priceSource,
      sourceBasePrice: landing > 0 ? Math.round(landing * 100) : undefined,
      weightRaw,
      weightKg: parseWeightKg(weightRaw),
      dimRaw: sizes.length ? null : dimRaw,
      sizes,
      packDims: parseDims(g(24)),
      remarks,
      image: imageByRow.get(r) || null,
      flags: [],
    };

    if (!CATEGORY_MAP[sourceCategory]) rec.flags.push({ code: 'CATEGORY_UNMAPPED', severity: 'blocking', field: 'category', message: `Category "${sourceCategory}" has no mapping in CATEGORY_MAP` });
    if (!(priceInclusive > 0)) rec.flags.push({ code: 'PRICE_MISSING', severity: 'blocking', field: 'pricing', message: 'No price in the catalogue sheet yet' });
    else if (![0, 5, 12, 18, 28, 40].includes(gstPct)) rec.flags.push({ code: 'GST_INVALID', severity: 'blocking', field: 'pricing', message: `GST rate "${gstPct}" is not allowed` });
    if (!rec.image) rec.flags.push({ code: 'IMAGE_MISSING', severity: 'blocking', field: 'images', message: 'No photo found in the sheet row' });
    if (rec.hsnNote) rec.flags.push({ code: 'SHEET_NOTE', severity: 'blocking', field: 'hsnCode', message: `HSN cell has a note instead of an HSN code: "${rec.hsnNote}". Confirm price/HSN, then re-run`, evidence: rec.hsnNote });
    if (/split into 2 rows|2 designs/i.test(`${remarks || ''} ${name}`)) rec.flags.push({ code: 'SHEET_NOTE', severity: 'blocking', field: 'name', message: 'Sheet says this row holds 2 designs — split into separate products', evidence: remarks || name });

    rec.hash = crypto.createHash('sha1').update(JSON.stringify({ ...rec, image: !!rec.image, row: undefined })).digest('hex');
    records.push(rec);
  }
  return records;
}

// ---------- doc builders ----------
function buildDoc(r, category) {
  const { truncate } = require('../src/utils/text');
  const specs = [];
  if (r.colour) specs.push({ label: 'Colour / Pattern', value: String(r.colour) });
  if (r.dimRaw) specs.push({ label: 'Size', value: r.dimRaw });
  if (r.sizes.length) specs.push({ label: 'Available sizes', value: r.sizes.join(', ') });
  if (r.weightRaw) specs.push({ label: 'Weight', value: r.weightRaw });
  const typeWords = (r.name.match(/jacquard|kani|jamawar|printed|plain|reversible|embroidered|kalamkari|cape|kaftan|saree|jacket|stole|scarf|shawl/gi) || []).map((w) => w.toLowerCase());
  const short = `${r.name}${r.colour ? ` — ${r.colour}` : ''}.`;
  return {
    name: r.name,
    shortDescription: truncate(short, 500),
    description: `${r.name} from the DareDevil Gears ${category.name.toLowerCase()} range.${r.colour ? ` ${r.colour}.` : ''}`,
    specifications: specs,
    pricing: { priceInclusive: r.priceInclusive, gstRule: 'fixed', gstRate: r.gstRate ?? 0, sourceBasePrice: r.sourceBasePrice },
    hsnCode: r.hsn,
    weightKg: r.weightKg,
    dimensionsCm: r.packDims,
    tags: [...new Set([category.name.toLowerCase(), r.sourceCategory.toLowerCase(), ...typeWords])],
    seo: { title: truncate(`${r.name} | DareDevil Gears`, 70), description: truncate(short, 160) },
  };
}
const EDITABLE = ['name', 'shortDescription', 'description', 'specifications', 'pricing', 'hsnCode', 'weightKg', 'dimensionsCm', 'tags', 'seo'];

async function main(opts) {
  const file = opts.file ? path.resolve(opts.file) : DEFAULT_FILE;
  const defaultStock = opts.stock ? parseInt(opts.stock, 10) : 0;
  const dryRun = Boolean(opts['dry-run']);
  const records = await parseWorkbook(file);
  console.log(`Parsed ${records.length} SKU rows from ${path.basename(file)}`);

  const rows = [];
  if (opts.offline) {
    for (const r of records) rows.push({ sku: r.sku, name: r.name, category: r.sourceCategory, price: r.priceInclusive / 100, gst: r.gstRate, stock: r.qty ?? defaultStock, image: !!r.image, flags: r.flags.map((f) => f.code).join(',') });
    console.table(rows);
    return;
  }

  const { Product, ProductVariant, Category, InventoryMovement } = require('../src/models');
  const { slugify } = require('../src/utils/text');
  const env = require('../src/config/env');
  const upload = require('../src/services/upload.service');
  const { bust } = require('../src/services/storefront-cache.service');
  const useImages = !opts['skip-images'] && env.cloudinaryConfigured;
  if (!opts['skip-images'] && !env.cloudinaryConfigured) console.warn('⚠ Cloudinary not configured — photos NOT uploaded; products will stay in draft. Set CLOUDINARY_* and re-run.');
  if (!defaultStock) console.warn('⚠ No stock given (sheet has no Quantity) — products will show out of stock. Use --stock=N or set stock in admin → Inventory.');

  const categories = {};
  for (const [src, c] of Object.entries(CATEGORY_MAP)) {
    let cat = await Category.findOne({ slug: c.slug });
    if (!cat && !dryRun) cat = await Category.create({ name: c.name, slug: c.slug, sortOrder: c.sortOrder, isActive: true, showInNav: true, description: `${c.name} by DareDevil Gears.`, seo: { title: `${c.name} | DareDevil Gears` } });
    categories[src] = cat || { _id: null, ...c };
  }

  const uniqueSlug = async (base, excludeId) => {
    let slug = base;
    for (let i = 2; await Product.exists({ slug, ...(excludeId ? { _id: { $ne: excludeId } } : {}) }); i++) slug = `${base}-${i}`;
    return slug;
  };

  const tally = { created: 0, updated: 0, unchanged: 0, published: 0, draft: 0 };
  for (const r of records) {
    const catDef = CATEGORY_MAP[r.sourceCategory];
    if (!catDef) { rows.push({ sku: r.sku, name: r.name, action: 'skipped', status: '-', note: 'unmapped category' }); continue; }
    const category = categories[r.sourceCategory];
    const sourceKey = `ddg-catalogue:${r.sku}`;
    const existing = await Product.findOne({ sourceKey });
    const doc = buildDoc(r, catDef);

    // photo
    let images = [];
    if (r.image && useImages && !dryRun && !(existing?.images?.length)) {
      try {
        const up = await upload.uploadImage({ buffer: r.image.buffer }, { folder: 'products', publicIdPrefix: r.sku.toLowerCase() });
        images = [{ url: up.url, publicId: up.publicId, alt: r.name, width: up.width, height: up.height }];
      } catch (e) { console.warn(`  ✖ photo upload failed for ${r.sku}: ${e.message}`); }
    }
    const hasImage = images.length > 0 || existing?.images?.length > 0 || (dryRun && r.image && useImages);
    const flags = r.flags.filter((f) => f.code !== 'IMAGE_MISSING' || !hasImage);
    if (r.image && !hasImage) flags.push({ code: 'IMAGE_MISSING', severity: 'blocking', field: 'images', message: 'Photo not uploaded yet (Cloudinary not configured / upload failed)' });
    const blocking = flags.some((f) => f.severity === 'blocking');
    const status = blocking ? 'draft' : 'published';

    let action;
    if (!existing) {
      action = 'create';
      if (!dryRun) {
        const stock = r.qty ?? defaultStock;
        const product = await Product.create({
          ...doc,
          slug: await uniqueSlug(slugify(r.name)),
          sourceKey,
          sku: r.sizes.length ? `${r.sku}-${r.sizes[0]}` : r.sku,
          category: category._id,
          categoryPath: [category._id],
          status,
          publishedAt: status === 'published' ? new Date() : undefined,
          statusHistory: [{ from: null, to: status, note: `Imported from SKU catalogue (row ${r.row})${blocking ? ': ' + flags.map((f) => f.code).join(', ') : ''}` }],
          flags,
          images,
          availableQty: 0,
          source: { sheet: SHEET, row: r.row, importedAt: new Date(), hash: r.hash, sourceCategory: r.sourceCategory },
        });
        const variantDefs = r.sizes.length ? r.sizes.map((s, i) => ({ sku: `${r.sku}-${s}`, title: s, options: { Size: s }, isDefault: i === 0, sortOrder: i })) : [{ sku: r.sku, title: 'Default', options: {}, isDefault: true, sortOrder: 0 }];
        let total = 0;
        for (const v of variantDefs) {
          const variant = await ProductVariant.create({ product: product._id, ...v, stock, available: stock, reserved: 0, weightKg: r.weightKg });
          total += stock;
          if (stock > 0) await InventoryMovement.create({ variant: variant._id, product: product._id, sku: v.sku, type: 'import', quantity: stock, stockAfter: stock, availableAfter: stock, reason: `Opening stock — SKU catalogue row ${r.row}` });
        }
        if (total > 0) await Product.updateOne({ _id: product._id }, { $set: { availableQty: total, stockStatus: 'in_stock' } });
      }
      tally.created += 1;
    } else if (existing.source?.hash === r.hash && (existing.images?.length || !images.length)) {
      action = 'unchanged';
      tally.unchanged += 1;
    } else {
      action = 'update';
      if (!dryRun) {
        const locked = new Set(existing.manuallyEditedFields || []);
        for (const f of EDITABLE) if (!locked.has(f)) existing.set(f, doc[f]);
        if (images.length) existing.images = images;
        existing.flags = flags;
        const lastNote = existing.statusHistory?.[existing.statusHistory.length - 1]?.note || '';
        if (existing.status === 'draft' && !blocking && /^Imported from SKU catalogue/.test(lastNote)) {
          existing.statusHistory.push({ from: 'draft', to: 'published', note: 'Catalogue re-import: price/photo now complete' });
          existing.status = 'published';
          existing.publishedAt = new Date();
        }
        existing.source = { ...existing.source, importedAt: new Date(), hash: r.hash, row: r.row, sourceCategory: r.sourceCategory };
        await existing.save();
      }
      tally.updated += 1;
    }
    tally[status === 'published' ? 'published' : 'draft'] += 1;
    rows.push({ sku: r.sku, name: r.name.slice(0, 44), action, status, 'price ₹': r.priceInclusive / 100, gst: r.gstRate, issues: flags.map((f) => f.code).join(',') });
  }

  if (!dryRun) {
    for (const c of Object.values(categories)) if (c?._id) await Category.updateOne({ _id: c._id }, { $set: { productCount: await Product.countDocuments({ category: c._id, status: 'published' }) } });
    bust(['home', 'shell', 'products']);
  }
  console.table(rows);
  console.log(`\nCatalogue seed ${dryRun ? '(dry run) ' : ''}→`, tally);
  const drafts = rows.filter((x) => x.status === 'draft');
  if (drafts.length) console.log(`${drafts.length} product(s) kept as DRAFT (not on site) — fill missing price/photo in the sheet or admin panel, then re-run / publish.`);
}

const opts = args();
run('seed:catalogue', () => main(opts), { db: !opts.offline });
