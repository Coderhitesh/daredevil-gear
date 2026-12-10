'use strict';

/* eslint-disable no-console */
/**
 * Seed products from data/DDG_Consolidated_Listing.xlsx (sheet "Consolidated Listing").
 *
 *   node scripts/seed-consolidated.js --offline          # parse only, no DB
 *   node scripts/seed-consolidated.js --dry-run          # check against DB, write nothing
 *   node scripts/seed-consolidated.js --stock=10         # apply; opening stock for NEW products
 *
 * Options: --file=x.xlsx  --allow-no-image (publish products that have no photo)
 * Safe to re-run: upsert by SKU; stock and admin-edited fields are never overwritten.
 */
const path = require('path');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const { run, args } = require('./lib/cli');
const { scanProduct, publishBlockers } = require('../src/services/compliance.service');

const FILE = path.resolve(__dirname, '../data/DDG_Consolidated_Listing.xlsx');
const SHEET = 'Consolidated Listing';
const GST = 18; // sheet "GST" column = price w/o GST x 1.18

// Names for rows where the sheet's Product Name is blank, plus fixes for wrong ones.
const NAMES = {
  'DDG-CMS-104': 'DareDevil Maxsun 3500SR Steel Portable Stove',
  'DDG-CMS-108': 'DareDevil Hard Anodized Camping Cookware Set',
  'DDG-FUR-104': 'DareDevil Folding Camping Table and Chairs Set',
  'DDG-LGT-105': 'DareDevil Rocklite 100W Rechargeable Light',
  'DDG-LGT-107': 'DareDevil 130W Rechargeable Bulb',
  'DDG-LGT-108': 'DareDevil Retro LED Camping Lantern',
  'DDG-LGT-109': 'DareDevil Multi-Function Rechargeable LED Light',
  'DDG-SRV-104': 'DareDevil 12-in-1 Survival Tool Kit',
  'DDG-EYE-101': 'DareDevil Polarized Tactical Sports Glasses',
  'DDG-EYE-102': 'DareDevil Tactical Goggles Three-Lens Box Set',
  'DDG-TAC-106': 'DareDevil Tactical Riggers Belt',
  'DDG-TAC-108': 'DareDevil 3-Section Aluminium Trekking Pole',
  'DDG-MLT-101': 'DareDevil 15-in-1 Pocket Multitool Knife Plier',
  'DDG-MLT-102': 'DareDevil 12-in-1 Multitool',
  'DDG-MLT-103': 'DareDevil Folding Shovel Medium',
  'DDG-WTR-102': 'DareDevil 10L Folding Canvas Bucket',
  'DDG-HED-101': 'DareDevil Tactical Helmet ABS',
  'DDG-HED-102': 'DareDevil Fur-Lined Snow Hat with Mask',
};

function departmentCode(sku) {
  const [, prefix, n] = sku.split('-');
  if (['CMS', 'STV', 'SLB', 'TNT', 'MAT', 'FUR', 'WTR'].includes(prefix) || sku === 'DDG-TAC-108') return 'CMP';
  if (prefix === 'LGT') return 'LGT';
  if (prefix === 'SRV' || prefix === 'MLT') return 'TLS';
  if (prefix === 'EYE') return 'EYE';
  if (prefix === 'HND' || sku === 'DDG-HED-102' || sku === 'DDG-TAC-106') return 'APP';
  if (sku === 'DDG-LEG-102') return 'FTW';
  if (prefix === 'TAC' && ['102', '103', '104'].includes(n)) return 'BAG';
  return 'TAC';
}

function val(cell) {
  let v = cell.value;
  if (v && typeof v === 'object') v = v.richText ? v.richText.map((t) => t.text).join('') : v.result ?? v.text ?? null;
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v;
}

function weightKg(s) {
  const m = String(s || '').match(/([\d.]+)\s*(kg|g)\b/i);
  if (!m) return undefined;
  return Number((m[2].toLowerCase() === 'kg' ? +m[1] : m[1] / 1000).toFixed(3));
}

function dims(s) {
  const m = String(s || '').match(/^([\d.]+) x ([\d.]+) x ([\d.]+) cm/i);
  return m ? { l: +m[1], w: +m[2], h: +m[3] } : undefined;
}

async function parse(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.getWorksheet(SHEET);
  if (!ws) throw new Error(`Sheet "${SHEET}" not found`);

  const images = new Map();
  for (const img of ws.getImages()) {
    const row = img.range.tl.nativeRow + 1;
    const media = wb.getImage(Number(img.imageId));
    if (media?.buffer) images.set(row, [...(images.get(row) || []), Buffer.from(media.buffer)]);
  }

  const records = [];
  ws.eachRow((row, r) => {
    const g = (c) => val(row.getCell(c));
    const sku = String(g(4) || '').toUpperCase();
    if (!/^DDG-[A-Z]{3}-\d{3}$/.test(sku)) return;
    const name = NAMES[sku] || String(g(5) || '').replace(/^daredevil/i, 'DareDevil');
    const description = String(g(6) || '');
    const base = Number(g(8));
    const price = Number(g(11)) || Number(g(10)) || base * (1 + GST / 100);
    const size = String(g(7) || '');
    const weight = String(g(9) || '');
    const specifications = [
      size && { label: 'Packaging size', value: size, isPublic: true },
      weight && { label: 'Weight (approx.)', value: weight, isPublic: true },
    ].filter(Boolean);
    const scan = scanProduct({ name, description, specifications });
    const rec = {
      row: r, sku, name, description, specifications,
      code: departmentCode(sku),
      sourceCategory: String(g(2) || ''),
      priceInclusive: Math.round(price * 100),
      sourceBasePrice: Math.round(base * 100),
      weightKg: weightKg(weight),
      dimensionsCm: dims(size),
      images: images.get(r) || [],
      flags: scan.flags,
      restrictions: scan.restrictions,
    };
    if (!name || !(rec.priceInclusive > 0)) throw new Error(`Row ${r} (${sku}): name or price missing`);
    rec.hash = crypto.createHash('sha1').update(JSON.stringify({ ...rec, images: rec.images.length, row: undefined })).digest('hex');
    records.push(rec);
  });
  return records;
}

function buildDoc(r, category) {
  const { truncate } = require('../src/utils/text');
  const x = r.restrictions;
  return {
    name: r.name,
    description: r.description,
    shortDescription: truncate(r.description, 220),
    specifications: r.specifications,
    pricing: { priceInclusive: r.priceInclusive, gstRule: 'fixed', gstRate: GST, sourceBasePrice: r.sourceBasePrice },
    weightKg: r.weightKg,
    dimensionsCm: r.dimensionsCm,
    category: category._id,
    categoryPath: [category._id],
    tags: [r.sourceCategory.toLowerCase()],
    compliance: {
      minAge: x.minAge, domesticOnly: x.domesticOnly, dangerousGoods: x.dangerousGoods || /butane|gas can/i.test(r.name + r.description) && /DDG-CMS-10[67]/.test(r.sku),
      returnable: x.returnable,
      legalReview: x.legalReview ? { required: true, status: 'pending' } : { required: false, status: 'not_required' },
    },
    seo: { title: truncate(`${r.name} | DareDevil Gears`, 70), description: truncate(r.description || r.name, 160) },
  };
}

async function main(opts) {
  const records = await parse(opts.file ? path.resolve(opts.file) : FILE);
  console.log(`Parsed ${records.length} products`);
  if (opts.offline) {
    console.table(records.map((r) => ({ sku: r.sku, name: r.name.slice(0, 50), dept: r.code, price: r.priceInclusive / 100, kg: r.weightKg, photos: r.images.length, blocked: r.flags.filter((f) => f.severity === 'blocking').map((f) => f.code).join(',') })));
    return;
  }

  const dryRun = Boolean(opts['dry-run']);
  const stock = Math.max(0, parseInt(opts.stock, 10) || 0);
  const { Product, ProductVariant, Category, InventoryMovement } = require('../src/models');
  const { ensureTaxonomy } = require('../src/services/import/product-importer');
  const { DEPARTMENTS } = require('../src/services/import/catalog-map');
  const { slugify } = require('../src/utils/text');
  const env = require('../src/config/env');
  const upload = require('../src/services/upload.service');
  const { bust } = require('../src/services/storefront-cache.service');
  if (!env.cloudinaryConfigured) console.warn('⚠ Cloudinary not configured — photos will not upload.');
  const { categories } = await ensureTaxonomy({ dryRun });

  const rows = [];
  for (const r of records) {
    const dept = DEPARTMENTS.find((d) => d.code === r.code);
    const category = categories[r.code] || { _id: null, name: dept.name };
    const sourceKey = `ddg-consolidated:${r.sku}`;
    const existing = await Product.findOne({ sourceKey });
    if (!existing && (await ProductVariant.exists({ sku: r.sku }))) {
      rows.push({ sku: r.sku, action: 'skipped', status: 'SKU already used by another product' });
      continue;
    }

    let images = [];
    if (!dryRun && env.cloudinaryConfigured && !existing?.images?.length) {
      for (const [i, buffer] of r.images.entries()) {
        try {
          const up = await upload.uploadImage({ buffer }, { folder: 'products', publicIdPrefix: `${r.sku.toLowerCase()}-${i}` });
          images.push({ url: up.url, publicId: up.publicId, alt: r.name, width: up.width, height: up.height, sortOrder: i });
        } catch (e) {
          console.warn(`  photo upload failed ${r.sku}: ${e.message}`);
        }
      }
    }

    const doc = buildDoc(r, category);
    const hasImage = images.length > 0 || existing?.images?.length > 0 || (dryRun && r.images.length > 0);
    const flags = [...r.flags];
    if (!hasImage) flags.push({ code: 'image_missing', severity: opts['allow-no-image'] ? 'warning' : 'blocking', field: 'images', message: 'No product photo' });
    const blockers = publishBlockers({ ...doc, flags });
    const status = blockers.length ? 'review' : 'published';

    let action = 'create';
    if (existing) {
      action = existing.source?.hash === r.hash && !images.length && existing.status === status ? 'unchanged' : 'update';
      if (action === 'update' && !dryRun) {
        const locked = new Set(existing.manuallyEditedFields || []);
        for (const [k, v] of Object.entries(doc)) if (!locked.has(k)) existing.set(k, v);
        if (images.length) existing.images = images;
        existing.flags = flags;
        // only promote products this script held back; never undo an admin's status change
        const note = existing.statusHistory.at(-1)?.note || '';
        if (existing.status === 'review' && status === 'published' && note.startsWith('Consolidated import')) {
          existing.statusHistory.push({ from: 'review', to: 'published', note: 'Consolidated import: blockers cleared' });
          existing.status = 'published';
          existing.publishedAt = new Date();
        }
        existing.source.hash = r.hash;
        await existing.save();
      }
    } else if (!dryRun) {
      let slug = slugify(r.name);
      for (let i = 2; await Product.exists({ slug }); i++) slug = `${slugify(r.name)}-${i}`;
      const product = await Product.create({
        ...doc, slug, sourceKey, sku: r.sku, flags, images, status,
        publishedAt: status === 'published' ? new Date() : undefined,
        statusHistory: [{ from: null, to: status, note: `Consolidated import (row ${r.row}) ${blockers.join('; ')}` }],
        availableQty: stock,
        stockStatus: stock > 0 ? 'in_stock' : 'out_of_stock',
        source: { sheet: SHEET, row: r.row, importedAt: new Date(), hash: r.hash, sourceCategory: r.sourceCategory },
      });
      const variant = await ProductVariant.create({ product: product._id, sku: r.sku, title: 'Default', isDefault: true, stock, available: stock, reserved: 0, weightKg: r.weightKg });
      if (stock > 0) await InventoryMovement.create({ variant: variant._id, product: product._id, sku: r.sku, type: 'import', quantity: stock, stockAfter: stock, availableAfter: stock, reason: 'Opening stock — consolidated listing' });
    }
    rows.push({ sku: r.sku, action, status: existing ? existing.status : status, why: blockers.join('; ').slice(0, 70) });
  }

  if (!dryRun) {
    for (const c of Object.values(categories)) await Category.updateOne({ _id: c._id }, { $set: { productCount: await Product.countDocuments({ category: c._id, status: 'published' }) } });
    bust(['home', 'shell', 'products']);
  }
  console.table(rows);
}

const opts = args();
run('seed:consolidated', () => main(opts), { db: !opts.offline });
