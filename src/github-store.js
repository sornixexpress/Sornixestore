/**
 * Sornix Estore — GitHub-Backed Database & Upload Storage Engine
 *
 * Pattern: "GitHub Repository as Database & Media Store"
 * - Structured records live as versioned JSON documents in `data/`:
 *     - `data/products.json`
 *     - `data/settings.json`
 *     - `data/orders/index.json` + individual `data/orders/<ORDER_ID>.json`
 * - Uploaded product images & payment receipts live in `public/uploads/<filename>`
 *   so they are versioned in GitHub and immediately served via GitHub Raw / Pages / Worker / Node.
 *
 * Modes:
 * - `github` (or `auto` when `GITHUB_TOKEN` is configured):
 *     Reads and commits JSON records & binary uploads directly to the GitHub repository
 *     using the GitHub REST Contents API (`PUT /repos/{owner}/{repo}/contents/{path}`)
 *     with optimistic-concurrency SHA checks and automatic conflict retry.
 * - `local` (or `auto` fallback during local dev without `GITHUB_TOKEN`):
 *     Reads/writes directly to the local Git repository workspace so developers and CI
 *     can run and test offline with zero external setup.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const ALLOWED_UPLOAD_MIMES = new Map([
  ['image/webp', '.webp'],
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/gif', '.gif']
]);

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // 4 MB guardrail for Git-backed media

/**
 * Sanitize an arbitrary filename into a safe, lowercase kebab-case slug with no spaces or path traversal.
 */
export function sanitizeAssetFilename(rawName, fallbackExt = '.webp') {
  const base = path.basename(String(rawName || 'upload')).trim();
  const parsed = path.parse(base);
  const extCandidate = (parsed.ext || fallbackExt).toLowerCase().replace(/[^.a-z0-9]/g, '');
  const safeExt = ['.webp', '.png', '.jpg', '.jpeg', '.gif'].includes(extCandidate)
    ? (extCandidate === '.jpeg' ? '.jpg' : extCandidate)
    : fallbackExt;

  const slug = parsed.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'asset';

  return `${slug}${safeExt}`;
}

/**
 * Strip privacy-sensitive EXIF/APPn/COM segments from JPEG buffers and ancillary chunks
 * (eXIf, tEXt, zTXt, iTXt, caBX, tIME) from PNG buffers before committing uploads to GitHub.
 */
export function stripImageMetadata(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return buffer;

  // JPEG: starts with FF D8
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    const chunks = [Buffer.from([0xff, 0xd8])];
    let i = 2;
    while (i < buffer.length) {
      if (buffer[i] !== 0xff) {
        // Malformed marker stream; return original rather than corrupting image data
        return buffer;
      }
      // Skip fill 0xFF bytes
      while (i < buffer.length && buffer[i] === 0xff) i++;
      if (i >= buffer.length) break;
      const marker = buffer[i++];

      // Standalone markers without length
      if (marker === 0xd9) {
        chunks.push(Buffer.from([0xff, 0xd9]));
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        chunks.push(Buffer.from([0xff, marker]));
        continue;
      }
      // Start of Scan (SOS): copy marker + rest of compressed entropy stream verbatim
      if (marker === 0xda) {
        chunks.push(Buffer.from([0xff, 0xda]));
        chunks.push(buffer.subarray(i));
        break;
      }
      if (i + 2 > buffer.length) return buffer;
      const segLen = buffer.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buffer.length) return buffer;

      // Keep JFIF (APP0 = 0xE0) and ICC_PROFILE (APP2 = 0xE2), strip APP1 (EXIF/XMP), APP13..APP15, COM (0xFE)
      const isPrivacySegment =
        marker === 0xe1 || // EXIF / XMP / GPS
        marker === 0xed || // Photoshop IRB
        marker === 0xfe || // Comments
        (marker >= 0xe3 && marker <= 0xef);

      if (!isPrivacySegment) {
        chunks.push(Buffer.from([0xff, marker]));
        chunks.push(buffer.subarray(i, i + segLen));
      }
      i += segLen;
    }
    return Buffer.concat(chunks);
  }

  // PNG: starts with 89 50 4E 47 0D 0A 1A 0A
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.subarray(0, 8).equals(pngSig)) {
    const dropChunks = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'caBX', 'tIME']);
    const out = [pngSig];
    let idx = 8;
    while (idx + 8 <= buffer.length) {
      const length = buffer.readUInt32BE(idx);
      const type = buffer.subarray(idx + 4, idx + 8).toString('ascii');
      const totalChunkBytes = 12 + length;
      if (idx + totalChunkBytes > buffer.length) return buffer;
      if (!dropChunks.has(type)) {
        out.push(buffer.subarray(idx, idx + totalChunkBytes));
      }
      idx += totalChunkBytes;
      if (type === 'IEND') break;
    }
    return Buffer.concat(out);
  }

  return buffer;
}

/**
 * Validate a product payload before writing to the GitHub/local JSON database.
 */
export function validateProductInput(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('Product payload must be a JSON object.');
  }
  const name = String(input.name || '').trim();
  if (name.length < 3 || name.length > 160) {
    throw new Error('Product name must be between 3 and 160 characters.');
  }
  const sku = String(input.sku || '').trim().toUpperCase().replace(/[^A-Z0-9-_]/g, '');
  if (sku.length < 3 || sku.length > 48) {
    throw new Error('Product SKU must be 3–48 alphanumeric characters.');
  }
  const price = Number(input.price);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error('Product price must be a positive number.');
  }
  const compareAtPrice = input.compareAtPrice ? Number(input.compareAtPrice) : null;
  if (compareAtPrice !== null && (!Number.isFinite(compareAtPrice) || compareAtPrice < price)) {
    throw new Error('Compare-at price must be empty or greater than/equal to the active price.');
  }
  const stock = input.stock === undefined ? 10 : Math.max(0, Math.floor(Number(input.stock) || 0));
  const category = String(input.category || 'inverters').trim().toLowerCase().replace(/[^a-z0-9-_]/g, '');
  const image = String(input.image || '').trim();
  if (!image || /\s/.test(image) || (!image.startsWith('/') && !image.startsWith('https://'))) {
    throw new Error('Product image must be a clean root-relative path (/assets/... or /uploads/...) or https:// URL without spaces.');
  }
  const id = String(
    input.id ||
      `sx-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)}`
  ).trim();

  const specs = Array.isArray(input.specs)
    ? input.specs.map((s) => String(s).trim()).filter(Boolean).slice(0, 10)
    : [];

  return {
    id,
    sku,
    name,
    category: category || 'inverters',
    price: Math.round(price),
    ...(compareAtPrice ? { compareAtPrice: Math.round(compareAtPrice) } : {}),
    stock,
    badge: String(input.badge || '').trim().slice(0, 32),
    featured: Boolean(input.featured),
    image,
    ...(input.fallbackImage ? { fallbackImage: String(input.fallbackImage).trim() } : {}),
    shortDescription: String(input.shortDescription || '').trim().slice(0, 400),
    specs
  };
}

/**
 * Validate and build a server-verified order record against current catalog prices.
 */
export function buildVerifiedOrder(orderInput, catalogProducts) {
  if (!orderInput || typeof orderInput !== 'object') {
    throw new Error('Order payload must be an object.');
  }
  const customerName = String(orderInput.customerName || '').trim();
  const customerPhone = String(orderInput.customerPhone || '').trim();
  const customerEmail = String(orderInput.customerEmail || '').trim();
  const deliveryAddress = String(orderInput.deliveryAddress || '').trim();
  const deliveryState = String(orderInput.deliveryState || 'Lagos').trim();
  const paymentMethod = ['whatsapp', 'bank_transfer', 'pod_lagos'].includes(orderInput.paymentMethod)
    ? orderInput.paymentMethod
    : 'whatsapp';
  const notes = String(orderInput.notes || '').trim().slice(0, 500);
  const receiptUrl = orderInput.receiptUrl ? String(orderInput.receiptUrl).trim() : '';

  if (customerName.length < 2) {
    throw new Error('Customer name is required.');
  }
  if (customerPhone.replace(/\D/g, '').length < 7) {
    throw new Error('A valid phone / WhatsApp number is required.');
  }
  if (deliveryAddress.length < 5) {
    throw new Error('Delivery address is required.');
  }
  if (!Array.isArray(orderInput.items) || orderInput.items.length === 0) {
    throw new Error('Order must contain at least one item.');
  }

  const productMap = new Map(catalogProducts.map((p) => [p.id, p]));
  const verifiedItems = [];
  let subtotal = 0;

  for (const rawItem of orderInput.items) {
    const product = productMap.get(String(rawItem.productId || rawItem.id || ''));
    if (!product) {
      throw new Error(`Unknown product in cart: ${rawItem.productId || rawItem.id}`);
    }
    const qty = Math.floor(Number(rawItem.quantity));
    if (!Number.isFinite(qty) || qty < 1 || qty > 99) {
      throw new Error(`Invalid quantity for ${product.name}.`);
    }
    if (product.stock < qty) {
      throw new Error(`Insufficient stock for ${product.name} (${product.stock} available).`);
    }
    const lineTotal = product.price * qty;
    subtotal += lineTotal;
    verifiedItems.push({
      productId: product.id,
      sku: product.sku,
      name: product.name,
      unitPrice: product.price,
      quantity: qty,
      lineTotal
    });
  }

  const now = new Date();
  const datePart = now.toISOString().slice(0, 10).replace(/-/g, '');
  const randPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  const orderId = `SX-${datePart}-${randPart}`;

  return {
    id: orderId,
    createdAt: now.toISOString(),
    status: 'pending',
    paymentMethod,
    customer: {
      name: customerName.slice(0, 120),
      phone: customerPhone.slice(0, 32),
      email: customerEmail.slice(0, 120),
      address: deliveryAddress.slice(0, 300),
      state: deliveryState.slice(0, 60)
    },
    items: verifiedItems,
    subtotal,
    currency: 'NGN',
    ...(receiptUrl ? { receiptUrl } : {}),
    ...(notes ? { notes } : {})
  };
}

export class GitHubRepoStore {
  /**
   * @param {object} options
   * @param {string} [options.rootDir] - Local workspace root fallback
   * @param {'auto'|'github'|'local'} [options.mode]
   * @param {string} [options.repo] - e.g. "sornixexpress/Sornixestore"
   * @param {string} [options.branch] - e.g. "main"
   * @param {string} [options.token] - GitHub Personal Access Token / Fine-grained token
   * @param {typeof fetch} [options.fetchImpl] - Custom fetch (used in unit tests)
   */
  constructor(options = {}) {
    this.rootDir = options.rootDir || process.cwd();
    this.repo = options.repo || process.env.GITHUB_REPO || 'sornixexpress/Sornixestore';
    this.branch = options.branch || process.env.GITHUB_BRANCH || 'main';
    this.token = options.token ?? process.env.STORAGE_GITHUB_TOKEN ?? process.env.GITHUB_TOKEN ?? '';
    this.fetchImpl = options.fetchImpl || globalThis.fetch;

    // Default to `local` during interactive development unless STORAGE_MODE=github is explicitly enabled,
    // so dev sandboxes never accidentally mutate `origin/main` before a branch/PR is merged.
    const requestedMode = (options.mode || process.env.STORAGE_MODE || 'local').toLowerCase();
    if (requestedMode === 'github') {
      if (!this.token) {
        throw new Error('STORAGE_MODE=github requires GITHUB_TOKEN to be configured.');
      }
      this.backend = 'github';
    } else if (requestedMode === 'auto') {
      this.backend = this.token ? 'github' : 'local';
    } else {
      this.backend = 'local';
    }

    // Simple per-key write mutex to serialize concurrent JSON updates safely
    this._locks = new Map();
  }

  getInfo() {
    return {
      backend: this.backend,
      repo: this.repo,
      branch: this.branch,
      githubConnected: Boolean(this.token),
      paths: {
        products: 'data/products.json',
        settings: 'data/settings.json',
        ordersIndex: 'data/orders/index.json',
        uploadsDir: 'public/uploads/'
      }
    };
  }

  async _withLock(key, fn) {
    const prev = this._locks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    this._locks.set(key, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  _assertSafeRepoPath(repoPath) {
    const normalized = path.posix.normalize(String(repoPath).replace(/\\/g, '/')).replace(/^\/+/, '');
    if (!normalized || normalized.startsWith('..') || normalized.includes('/../') || normalized.startsWith('.git')) {
      throw new Error(`Unsafe repository path rejected: ${repoPath}`);
    }
    return normalized;
  }

  _githubContentsUrl(repoPath, includeRef = false) {
    const clean = this._assertSafeRepoPath(repoPath)
      .split('/')
      .map(encodeURIComponent)
      .join('/');
    const base = `https://api.github.com/repos/${this.repo}/contents/${clean}`;
    return includeRef ? `${base}?ref=${encodeURIComponent(this.branch)}` : base;
  }

  _githubHeaders() {
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Sornix-Estore-GitHubDB/1.0',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  async readRawFile(repoPath) {
    const safePath = this._assertSafeRepoPath(repoPath);
    if (this.backend === 'github') {
      const res = await this.fetchImpl(this._githubContentsUrl(safePath, true), {
        method: 'GET',
        headers: this._githubHeaders()
      });
      if (res.status === 404) {
        return null;
      }
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`GitHub read failed (${res.status}) for ${safePath}: ${errText}`);
      }
      const payload = await res.json();
      const buffer = Buffer.from(String(payload.content || '').replace(/\s+/g, ''), 'base64');
      return { buffer, sha: payload.sha, htmlUrl: payload.html_url, downloadUrl: payload.download_url };
    }

    const fullPath = path.join(this.rootDir, safePath);
    try {
      const buffer = await fs.readFile(fullPath);
      const sha = crypto.createHash('sha1').update(buffer).digest('hex');
      return { buffer, sha, htmlUrl: null, downloadUrl: null };
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async writeRawFile(repoPath, buffer, commitMessage, expectedSha = undefined) {
    const safePath = this._assertSafeRepoPath(repoPath);
    const dataBuf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

    if (this.backend === 'github') {
      let sha = expectedSha;
      if (sha === undefined) {
        const existing = await this.readRawFile(safePath);
        sha = existing?.sha;
      }
      const body = {
        message: commitMessage || `chore(store): update ${safePath}`,
        content: dataBuf.toString('base64'),
        branch: this.branch,
        ...(sha ? { sha } : {})
      };
      const res = await this.fetchImpl(this._githubContentsUrl(safePath, false), {
        method: 'PUT',
        headers: {
          ...this._githubHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });
      if (!res.ok) {
        const errText = await res.text();
        const err = new Error(`GitHub write failed (${res.status}) for ${safePath}: ${errText}`);
        err.status = res.status;
        throw err;
      }
      const result = await res.json();
      return {
        path: safePath,
        sha: result.content?.sha,
        commitSha: result.commit?.sha,
        htmlUrl: result.content?.html_url || null,
        downloadUrl: result.content?.download_url || null
      };
    }

    const fullPath = path.join(this.rootDir, safePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, dataBuf);
    return {
      path: safePath,
      sha: crypto.createHash('sha1').update(dataBuf).digest('hex'),
      commitSha: null,
      htmlUrl: null,
      downloadUrl: null
    };
  }

  async readJson(repoPath, fallbackValue = null) {
    const record = await this.readRawFile(repoPath);
    if (!record) return { data: fallbackValue, sha: undefined };
    const parsed = JSON.parse(record.buffer.toString('utf8'));
    return { data: parsed, sha: record.sha };
  }

  /**
   * Optimistic-concurrency read-modify-write helper for JSON files in GitHub/local repo.
   * Retries up to 3 times if a concurrent GitHub commit produces a 409 SHA conflict.
   */
  async updateJson(repoPath, mutatorFn, commitMessage, defaultDoc = {}) {
    const safePath = this._assertSafeRepoPath(repoPath);
    return this._withLock(safePath, async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const { data, sha } = await this.readJson(safePath, structuredClone(defaultDoc));
        const nextData = await mutatorFn(structuredClone(data ?? defaultDoc));
        const serialized = Buffer.from(`${JSON.stringify(nextData, null, 2)}\n`, 'utf8');
        try {
          const writeRes = await this.writeRawFile(safePath, serialized, commitMessage, sha);
          return { data: nextData, commit: writeRes };
        } catch (err) {
          if (err.status === 409 && attempt < 3) {
            continue;
          }
          throw err;
        }
      }
      throw new Error(`Exceeded conflict retries updating ${safePath}`);
    });
  }

  // --- Domain Methods: Settings, Products, Orders, Uploads ---

  async getSettings() {
    const { data } = await this.readJson('data/settings.json', {});
    return data;
  }

  async updateSettings(patch) {
    return this.updateJson(
      'data/settings.json',
      (current) => ({
        ...current,
        ...patch,
        bankTransfer: patch.bankTransfer
          ? { ...(current.bankTransfer || {}), ...patch.bankTransfer }
          : current.bankTransfer
      }),
      'chore(settings): update store configuration via Estore admin',
      {}
    );
  }

  async listProducts() {
    const { data } = await this.readJson('data/products.json', { version: 1, products: [] });
    return Array.isArray(data?.products) ? data.products : [];
  }

  async upsertProduct(productInput) {
    const validated = validateProductInput(productInput);
    const { data } = await this.updateJson(
      'data/products.json',
      (doc) => {
        const products = Array.isArray(doc.products) ? [...doc.products] : [];
        const existingIdx = products.findIndex((p) => p.id === validated.id || p.sku === validated.sku);
        if (existingIdx >= 0) {
          validated.id = products[existingIdx].id;
          products[existingIdx] = validated;
        } else {
          products.unshift(validated);
        }
        return {
          version: (doc.version || 1) + 1,
          updatedAt: new Date().toISOString(),
          products
        };
      },
      `feat(catalog): upsert product ${validated.sku}`,
      { version: 1, products: [] }
    );
    return { product: validated, catalog: data.products };
  }

  async deleteProduct(productId) {
    const targetId = String(productId || '').trim();
    if (!targetId) throw new Error('Product ID is required.');
    let removed = false;
    const { data } = await this.updateJson(
      'data/products.json',
      (doc) => {
        const before = Array.isArray(doc.products) ? doc.products : [];
        const after = before.filter((p) => p.id !== targetId);
        removed = after.length !== before.length;
        if (!removed) {
          throw new Error(`Product not found: ${targetId}`);
        }
        return {
          version: (doc.version || 1) + 1,
          updatedAt: new Date().toISOString(),
          products: after
        };
      },
      `chore(catalog): remove product ${targetId}`,
      { version: 1, products: [] }
    );
    return { deletedId: targetId, catalog: data.products };
  }

  async createOrder(orderInput) {
    // Atomically validate stock, decrement product stock, write order file & append to orders/index.json
    let createdOrder = null;

    await this.updateJson(
      'data/products.json',
      (doc) => {
        const products = Array.isArray(doc.products) ? [...doc.products] : [];
        createdOrder = buildVerifiedOrder(orderInput, products);
        const qtyByProduct = new Map(createdOrder.items.map((i) => [i.productId, i.quantity]));
        const nextProducts = products.map((p) => {
          const used = qtyByProduct.get(p.id) || 0;
          return used > 0 ? { ...p, stock: Math.max(0, p.stock - used) } : p;
        });
        return {
          version: (doc.version || 1) + 1,
          updatedAt: new Date().toISOString(),
          products: nextProducts
        };
      },
      `chore(inventory): reserve stock for order`,
      { version: 1, products: [] }
    );

    const orderRepoPath = `data/orders/${createdOrder.id}.json`;
    await this.writeRawFile(
      orderRepoPath,
      Buffer.from(`${JSON.stringify(createdOrder, null, 2)}\n`, 'utf8'),
      `feat(orders): record order ${createdOrder.id}`
    );

    await this.updateJson(
      'data/orders/index.json',
      (idxDoc) => {
        const orders = Array.isArray(idxDoc.orders) ? [...idxDoc.orders] : [];
        orders.unshift({
          id: createdOrder.id,
          createdAt: createdOrder.createdAt,
          status: createdOrder.status,
          paymentMethod: createdOrder.paymentMethod,
          customerName: createdOrder.customer.name,
          customerPhone: createdOrder.customer.phone,
          state: createdOrder.customer.state,
          subtotal: createdOrder.subtotal,
          itemCount: createdOrder.items.reduce((sum, item) => sum + item.quantity, 0),
          ...(createdOrder.receiptUrl ? { receiptUrl: createdOrder.receiptUrl } : {})
        });
        return {
          version: (idxDoc.version || 1) + 1,
          updatedAt: new Date().toISOString(),
          orders
        };
      },
      `feat(orders): index order ${createdOrder.id}`,
      { version: 1, orders: [] }
    );

    return createdOrder;
  }

  async listOrders() {
    const { data } = await this.readJson('data/orders/index.json', { version: 1, orders: [] });
    return Array.isArray(data?.orders) ? data.orders : [];
  }

  async getOrder(orderId) {
    const cleanId = String(orderId || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
    if (!cleanId) return null;
    const { data } = await this.readJson(`data/orders/${cleanId}.json`, null);
    return data;
  }

  async updateOrderStatus(orderId, status) {
    const allowed = ['pending', 'paid', 'dispatched', 'completed', 'cancelled'];
    if (!allowed.includes(status)) {
      throw new Error(`Order status must be one of: ${allowed.join(', ')}`);
    }
    const cleanId = String(orderId || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
    const orderPath = `data/orders/${cleanId}.json`;
    const existing = await this.getOrder(cleanId);
    if (!existing) {
      throw new Error(`Order not found: ${cleanId}`);
    }

    const { data: updatedOrder } = await this.updateJson(
      orderPath,
      (doc) => ({
        ...doc,
        status,
        updatedAt: new Date().toISOString()
      }),
      `chore(orders): mark ${cleanId} as ${status}`,
      existing
    );

    await this.updateJson(
      'data/orders/index.json',
      (idxDoc) => ({
        version: (idxDoc.version || 1) + 1,
        updatedAt: new Date().toISOString(),
        orders: (idxDoc.orders || []).map((o) => (o.id === cleanId ? { ...o, status } : o))
      }),
      `chore(orders): sync index status for ${cleanId}`,
      { version: 1, orders: [] }
    );

    return updatedOrder;
  }

  /**
   * Save an uploaded image (product photo or payment receipt) into `public/uploads/`
   * inside the GitHub repository (or local checkout), stripping EXIF/GPS metadata automatically.
   */
  async saveUpload({ filename, mimeType, base64Data, category = 'products' }) {
    const mime = String(mimeType || '').toLowerCase().trim();
    const ext = ALLOWED_UPLOAD_MIMES.get(mime);
    if (!ext) {
      throw new Error(`Unsupported upload MIME type "${mime}". Allowed: WebP, PNG, JPEG, GIF.`);
    }

    const cleanBase64 = String(base64Data || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
    if (!cleanBase64) {
      throw new Error('Upload data cannot be empty.');
    }

    const rawBuffer = Buffer.from(cleanBase64, 'base64');
    if (rawBuffer.length === 0 || rawBuffer.length > MAX_UPLOAD_BYTES) {
      throw new Error(`Upload file size must be between 1 byte and ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB.`);
    }

    // Verify magic bytes match an actual image before committing to GitHub
    const isJpeg = rawBuffer[0] === 0xff && rawBuffer[1] === 0xd8;
    const isPng = rawBuffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const isWebp =
      rawBuffer.length > 12 &&
      rawBuffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      rawBuffer.subarray(8, 12).toString('ascii') === 'WEBP';
    const isGif = rawBuffer.subarray(0, 4).toString('ascii') === 'GIF8';

    if (!isJpeg && !isPng && !isWebp && !isGif) {
      throw new Error('Uploaded file bytes do not match a valid JPEG, PNG, WebP, or GIF image.');
    }

    const strippedBuffer = stripImageMetadata(rawBuffer);
    const safeCategory = ['products', 'receipts', 'brand'].includes(category) ? category : 'products';
    const cleanName = sanitizeAssetFilename(filename, ext);
    const stamp = Date.now().toString(36);
    const shortHash = crypto.createHash('sha1').update(strippedBuffer).digest('hex').slice(0, 6);
    const finalFilename = `${stamp}-${shortHash}-${cleanName}`;
    const repoPath = `public/uploads/${safeCategory}/${finalFilename}`;

    const commitRes = await this.writeRawFile(
      repoPath,
      strippedBuffer,
      `feat(uploads): add ${safeCategory} asset ${finalFilename}`
    );

    const localUrl = `/uploads/${safeCategory}/${finalFilename}`;
    const githubRawUrl = `https://raw.githubusercontent.com/${this.repo}/${encodeURIComponent(this.branch)}/${repoPath}`;

    return {
      filename: finalFilename,
      repoPath,
      url: this.backend === 'github' ? (commitRes.downloadUrl || githubRawUrl) : localUrl,
      localUrl,
      githubRawUrl,
      bytes: strippedBuffer.length,
      strippedBytes: Math.max(0, rawBuffer.length - strippedBuffer.length),
      backend: this.backend,
      commitSha: commitRes.commitSha
    };
  }
}
