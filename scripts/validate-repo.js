/**
 * Repository Asset & Catalog Integrity Validator (`npm run validate`)
 *
 * Enforces all audit recommendations automatically in local dev and CI:
 * 1. No loose image dumps in the repository root.
 * 2. Every file under `public/assets/` and `public/uploads/` uses clean kebab-case (no spaces),
 *    stays under 400 KB (assets) / 4 MB (uploads), and contains ZERO camera EXIF/GPS/C2PA blocks.
 * 3. `data/products.json` and `data/settings.json` parse cleanly, have unique SKUs/IDs,
 *    positive prices, and every local `image` path resolves to a real file inside `public/`.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function walkFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function hasEmbeddedPrivacyMetadata(buf) {
  // Check JPEG APP1 Exif / XMP
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 4 < buf.length) {
      if (buf[i] !== 0xff) break;
      while (i < buf.length && buf[i] === 0xff) i++;
      const marker = buf[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const segLen = buf.readUInt16BE(i);
      const seg = buf.subarray(i + 2, i + segLen);
      if (marker === 0xe1 && (seg.subarray(0, 4).toString('ascii') === 'Exif' || seg.includes(Buffer.from('http://ns.adobe.com/xap')))) {
        return 'JPEG APP1 EXIF/XMP metadata';
      }
      i += segLen;
    }
  }
  // Check PNG eXIf / caBX / zTXt
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length > 8 && buf.subarray(0, 8).equals(pngSig)) {
    let idx = 8;
    while (idx + 8 <= buf.length) {
      const len = buf.readUInt32BE(idx);
      const type = buf.subarray(idx + 4, idx + 8).toString('ascii');
      if (['eXIf', 'caBX', 'zTXt'].includes(type)) {
        return `PNG ${type} metadata chunk`;
      }
      idx += 12 + len;
      if (type === 'IEND') break;
    }
  }
  return null;
}

export async function runValidation(rootDir = ROOT) {
  const errors = [];

  // 1. Ensure no loose images in repo root
  const rootEntries = await fs.readdir(rootDir, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (entry.isFile() && /\.(jpg|jpeg|png|webp|gif)$/i.test(entry.name)) {
      errors.push(`Loose image found in repository root: "${entry.name}" (move to public/assets/).`);
    }
  }

  // 2. Validate all images in public/assets/ and public/uploads/
  const assetFiles = await walkFiles(path.join(rootDir, 'public', 'assets'));
  const uploadFiles = await walkFiles(path.join(rootDir, 'public', 'uploads'));

  for (const file of [...assetFiles, ...uploadFiles]) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const base = path.basename(file);
    if (base === '.gitkeep') continue;

    if (/\s/.test(rel)) {
      errors.push(`Asset path contains whitespace: "${rel}"`);
    }
    const buf = await fs.readFile(file);
    const maxBytes = rel.startsWith('public/assets/') ? 400 * 1024 : 4 * 1024 * 1024;
    if (buf.length > maxBytes) {
      errors.push(`Asset exceeds size budget (${buf.length} > ${maxBytes} bytes): "${rel}"`);
    }
    const metaIssue = hasEmbeddedPrivacyMetadata(buf);
    if (metaIssue) {
      errors.push(`Asset contains unstripped ${metaIssue}: "${rel}"`);
    }
  }

  // 3. Validate data/products.json & data/settings.json
  const productsRaw = await fs.readFile(path.join(rootDir, 'data', 'products.json'), 'utf8');
  const productsDoc = JSON.parse(productsRaw);
  if (!Array.isArray(productsDoc.products) || productsDoc.products.length === 0) {
    errors.push('data/products.json must contain a non-empty products array.');
  } else {
    const seenIds = new Set();
    const seenSkus = new Set();
    for (const p of productsDoc.products) {
      if (!p.id || seenIds.has(p.id)) errors.push(`Duplicate or missing product id: ${p.id}`);
      if (!p.sku || seenSkus.has(p.sku)) errors.push(`Duplicate or missing product SKU: ${p.sku}`);
      seenIds.add(p.id);
      seenSkus.add(p.sku);

      if (typeof p.price !== 'number' || p.price <= 0) {
        errors.push(`Product ${p.sku} has invalid price: ${p.price}`);
      }
      if (!p.image || /\s/.test(p.image)) {
        errors.push(`Product ${p.sku} has missing or whitespace-containing image path: ${p.image}`);
      } else if (p.image.startsWith('/')) {
        const diskPath = path.join(rootDir, 'public', p.image.slice(1));
        const exists = await fs.stat(diskPath).then((s) => s.isFile()).catch(() => false);
        if (!exists) {
          errors.push(`Product ${p.sku} references missing local image: ${p.image}`);
        }
      }
    }
  }

  const settingsRaw = await fs.readFile(path.join(rootDir, 'data', 'settings.json'), 'utf8');
  const settingsDoc = JSON.parse(settingsRaw);
  if (!settingsDoc.storeName || !settingsDoc.currency) {
    errors.push('data/settings.json must define storeName and currency.');
  }

  return errors;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const errors = await runValidation();
  if (errors.length > 0) {
    console.error('Validation failed:');
    for (const err of errors) console.error(`  ✗ ${err}`);
    process.exit(1);
  }
  console.log('✓ Repository assets, metadata hygiene, and GitHub JSON database validated cleanly.');
}
