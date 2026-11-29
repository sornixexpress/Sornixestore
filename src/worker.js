/**
 * Sornix Estore — Cloudflare Worker Entrypoint (Zero Dependencies, GitHub-Backed DB & Uploads)
 *
 * Full parity with `src/server.js` for edge deployment on Cloudflare Workers (`npx wrangler deploy`)
 * while persisting all database JSON (`data/*.json`) and media uploads (`public/uploads/*`)
 * directly into the GitHub repository via the GitHub Contents REST API.
 */

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // 4 MB limit

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function constantTimeEquals(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isAdminAuthorized(request, env) {
  const expected = String(env.ADMIN_KEY || '');
  if (!expected) return false;
  const header =
    request.headers.get('x-admin-key') ||
    (request.headers.get('authorization')?.startsWith('Bearer ')
      ? request.headers.get('authorization').slice(7).trim()
      : '');
  return constantTimeEquals(String(header || ''), expected);
}

function sanitizeFilename(rawName, fallbackExt = '.webp') {
  const base = String(rawName || 'upload').split(/[\\/]/).pop().trim();
  const dot = base.lastIndexOf('.');
  const namePart = dot > 0 ? base.slice(0, dot) : base;
  const extPart = dot > 0 ? base.slice(dot).toLowerCase() : fallbackExt;
  const safeExt = ['.webp', '.png', '.jpg', '.jpeg', '.gif'].includes(extPart)
    ? (extPart === '.jpeg' ? '.jpg' : extPart)
    : fallbackExt;
  const slug = namePart.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'asset';
  return `${slug}${safeExt}`;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function utf8ToBase64(str) {
  return bytesToBase64(new TextEncoder().encode(str));
}

function concatUint8Arrays(arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

/**
 * Strip JPEG APP1/EXIF/GPS/COM segments and PNG eXIf/zTXt/tEXt/iTXt/caBX/tIME chunks at the edge
 * before committing customer/admin uploads to GitHub.
 */
export function stripImageMetadataBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return bytes;

  // JPEG: FF D8
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const parts = [new Uint8Array([0xff, 0xd8])];
    let i = 2;
    while (i < bytes.length) {
      if (bytes[i] !== 0xff) return bytes;
      while (i < bytes.length && bytes[i] === 0xff) i++;
      if (i >= bytes.length) break;
      const marker = bytes[i++];
      if (marker === 0xd9) {
        parts.push(new Uint8Array([0xff, 0xd9]));
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        parts.push(new Uint8Array([0xff, marker]));
        continue;
      }
      if (marker === 0xda) {
        parts.push(new Uint8Array([0xff, 0xda]));
        parts.push(bytes.subarray(i));
        break;
      }
      if (i + 2 > bytes.length) return bytes;
      const segLen = (bytes[i] << 8) | bytes[i + 1];
      if (segLen < 2 || i + segLen > bytes.length) return bytes;
      const isPrivacy =
        marker === 0xe1 || marker === 0xed || marker === 0xfe || (marker >= 0xe3 && marker <= 0xef);
      if (!isPrivacy) {
        parts.push(new Uint8Array([0xff, marker]));
        parts.push(bytes.subarray(i, i + segLen));
      }
      i += segLen;
    }
    return concatUint8Arrays(parts);
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  const isPng =
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;

  if (isPng) {
    const drop = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'caBX', 'tIME']);
    const parts = [bytes.subarray(0, 8)];
    let idx = 8;
    while (idx + 8 <= bytes.length) {
      const len =
        ((bytes[idx] << 24) >>> 0) + (bytes[idx + 1] << 16) + (bytes[idx + 2] << 8) + bytes[idx + 3];
      const type = String.fromCharCode(bytes[idx + 4], bytes[idx + 5], bytes[idx + 6], bytes[idx + 7]);
      const totalChunk = 12 + len;
      if (idx + totalChunk > bytes.length) return bytes;
      if (!drop.has(type)) {
        parts.push(bytes.subarray(idx, idx + totalChunk));
      }
      idx += totalChunk;
      if (type === 'IEND') break;
    }
    return concatUint8Arrays(parts);
  }

  return bytes;
}

async function ghGetJson(env, repoPath, fallback) {
  const repo = env.GITHUB_REPO || 'sornixexpress/Sornixestore';
  const branch = env.GITHUB_BRANCH || 'main';
  const token = env.STORAGE_GITHUB_TOKEN || env.GITHUB_TOKEN || '';
  const encodedPath = repoPath.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Sornix-Estore-Worker/1.0',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, { headers });
  if (res.status === 404) return { data: fallback, sha: undefined };
  if (!res.ok) throw new Error(`GitHub read failed (${res.status}) for ${repoPath}`);
  const payload = await res.json();
  const bytes = base64ToBytes(String(payload.content || '').replace(/\s+/g, ''));
  const text = new TextDecoder().decode(bytes);
  return { data: JSON.parse(text), sha: payload.sha };
}

async function ghPutContent(env, repoPath, base64Content, message, sha) {
  const token = env.STORAGE_GITHUB_TOKEN || env.GITHUB_TOKEN || '';
  if (!token) {
    throw new Error('STORAGE_GITHUB_TOKEN (or GITHUB_TOKEN) secret is required on Cloudflare Worker to write to GitHub.');
  }
  const repo = env.GITHUB_REPO || 'sornixexpress/Sornixestore';
  const branch = env.GITHUB_BRANCH || 'main';
  const encodedPath = repoPath.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}`;

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'Sornix-Estore-Worker/1.0',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message,
      content: base64Content,
      branch,
      ...(sha ? { sha } : {})
    })
  });
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`GitHub write failed (${res.status}): ${text}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function ghUpdateJson(env, repoPath, mutator, message, fallback) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, sha } = await ghGetJson(env, repoPath, structuredClone(fallback));
    const next = await mutator(structuredClone(data ?? fallback));
    const encoded = utf8ToBase64(`${JSON.stringify(next, null, 2)}\n`);
    try {
      const res = await ghPutContent(env, repoPath, encoded, message, sha);
      return { data: next, commit: res };
    } catch (err) {
      if (err.status === 409 && attempt < 3) continue;
      throw err;
    }
  }
  throw new Error(`Conflict retries exceeded for ${repoPath}`);
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const pathname = decodeURIComponent(url.pathname);
      const method = request.method.toUpperCase();
      const repo = env.GITHUB_REPO || 'sornixexpress/Sornixestore';
      const branch = env.GITHUB_BRANCH || 'main';
      const token = env.STORAGE_GITHUB_TOKEN || env.GITHUB_TOKEN || '';

      const storageInfo = {
        backend: 'github',
        repo,
        branch,
        githubConnected: Boolean(token),
        paths: {
          products: 'data/products.json',
          settings: 'data/settings.json',
          ordersIndex: 'data/orders/index.json',
          uploadsDir: 'public/uploads/'
        }
      };

      if (pathname === '/api/health' && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          service: 'sornix-estore-worker',
          storage: storageInfo,
          timestamp: new Date().toISOString()
        });
      }

      if (pathname === '/api/store' && method === 'GET') {
        const [{ data: settings }, { data: prodDoc }] = await Promise.all([
          ghGetJson(env, 'data/settings.json', {}),
          ghGetJson(env, 'data/products.json', { products: [] })
        ]);
        return jsonResponse(200, {
          ok: true,
          storage: storageInfo,
          settings,
          products: prodDoc.products || []
        });
      }

      if (pathname === '/api/products' && method === 'GET') {
        const { data } = await ghGetJson(env, 'data/products.json', { products: [] });
        return jsonResponse(200, { ok: true, products: data.products || [] });
      }

      if (pathname === '/api/products' && method === 'POST') {
        if (!isAdminAuthorized(request, env)) {
          return jsonResponse(401, { ok: false, error: 'Unauthorized: valid Admin Key required.' });
        }
        const body = await request.json();
        const sku = String(body.sku || '').trim().toUpperCase().replace(/[^A-Z0-9-_]/g, '');
        const name = String(body.name || '').trim();
        const price = Math.round(Number(body.price));
        const image = String(body.image || '').trim();
        if (!name || !sku || !(price > 0) || !image || /\s/.test(image)) {
          return jsonResponse(400, {
            ok: false,
            error: 'Valid name, SKU, positive price, and whitespace-free image path/URL are required.'
          });
        }
        const product = {
          id: body.id || `sx-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)}`,
          sku,
          name,
          category: String(body.category || 'inverters').toLowerCase(),
          price,
          ...(body.compareAtPrice ? { compareAtPrice: Math.round(Number(body.compareAtPrice)) } : {}),
          stock: Math.max(0, Math.floor(Number(body.stock ?? 10))),
          badge: String(body.badge || '').slice(0, 32),
          featured: Boolean(body.featured),
          image,
          shortDescription: String(body.shortDescription || '').slice(0, 400),
          specs: Array.isArray(body.specs) ? body.specs.map(String).filter(Boolean).slice(0, 10) : []
        };
        const { data } = await ghUpdateJson(
          env,
          'data/products.json',
          (doc) => {
            const list = Array.isArray(doc.products) ? [...doc.products] : [];
            const idx = list.findIndex((p) => p.id === product.id || p.sku === product.sku);
            if (idx >= 0) {
              product.id = list[idx].id;
              list[idx] = product;
            } else {
              list.unshift(product);
            }
            return { version: (doc.version || 1) + 1, updatedAt: new Date().toISOString(), products: list };
          },
          `feat(catalog): upsert ${product.sku}`,
          { version: 1, products: [] }
        );
        return jsonResponse(200, { ok: true, product, catalog: data.products });
      }

      if (pathname.startsWith('/api/products/') && method === 'DELETE') {
        if (!isAdminAuthorized(request, env)) {
          return jsonResponse(401, { ok: false, error: 'Unauthorized: valid Admin Key required.' });
        }
        const productId = pathname.slice('/api/products/'.length).trim();
        const { data } = await ghUpdateJson(
          env,
          'data/products.json',
          (doc) => {
            const before = Array.isArray(doc.products) ? doc.products : [];
            const after = before.filter((p) => p.id !== productId);
            if (after.length === before.length) throw new Error(`Product not found: ${productId}`);
            return { version: (doc.version || 1) + 1, updatedAt: new Date().toISOString(), products: after };
          },
          `chore(catalog): remove ${productId}`,
          { version: 1, products: [] }
        );
        return jsonResponse(200, { ok: true, deletedId: productId, catalog: data.products });
      }

      if (pathname === '/api/settings' && method === 'PUT') {
        if (!isAdminAuthorized(request, env)) {
          return jsonResponse(401, { ok: false, error: 'Unauthorized: valid Admin Key required.' });
        }
        const patch = await request.json();
        const { data } = await ghUpdateJson(
          env,
          'data/settings.json',
          (curr) => ({
            ...curr,
            ...patch,
            bankTransfer: patch.bankTransfer
              ? { ...(curr.bankTransfer || {}), ...patch.bankTransfer }
              : curr.bankTransfer
          }),
          'chore(settings): update store configuration via Cloudflare Worker',
          {}
        );
        return jsonResponse(200, { ok: true, settings: data });
      }

      if (pathname === '/api/orders' && method === 'POST') {
        const body = await request.json();
        const customerName = String(body.customerName || '').trim();
        const customerPhone = String(body.customerPhone || '').trim();
        const deliveryAddress = String(body.deliveryAddress || '').trim();
        if (customerName.length < 2 || customerPhone.replace(/\D/g, '').length < 7 || deliveryAddress.length < 5) {
          return jsonResponse(400, { ok: false, error: 'Customer name, valid phone, and delivery address are required.' });
        }

        let createdOrder = null;
        await ghUpdateJson(
          env,
          'data/products.json',
          (doc) => {
            const products = Array.isArray(doc.products) ? [...doc.products] : [];
            const map = new Map(products.map((p) => [p.id, p]));
            let subtotal = 0;
            const items = (body.items || []).map((it) => {
              const p = map.get(it.productId || it.id);
              const qty = Math.floor(Number(it.quantity));
              if (!p || !(qty > 0) || p.stock < qty) {
                throw new Error(`Invalid item or insufficient stock for ${it.productId || it.id}`);
              }
              subtotal += p.price * qty;
              p.stock -= qty;
              return { productId: p.id, sku: p.sku, name: p.name, unitPrice: p.price, quantity: qty, lineTotal: p.price * qty };
            });
            if (!items.length) throw new Error('Order must contain at least one item.');
            const randBytes = new Uint8Array(3);
            crypto.getRandomValues(randBytes);
            const rand = Array.from(randBytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
            const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
            createdOrder = {
              id: `SX-${datePart}-${rand}`,
              createdAt: new Date().toISOString(),
              status: 'pending',
              paymentMethod: ['whatsapp', 'bank_transfer', 'pod_lagos'].includes(body.paymentMethod)
                ? body.paymentMethod
                : 'whatsapp',
              customer: {
                name: customerName.slice(0, 120),
                phone: customerPhone.slice(0, 32),
                email: String(body.customerEmail || '').trim().slice(0, 120),
                address: deliveryAddress.slice(0, 300),
                state: String(body.deliveryState || 'Lagos').trim().slice(0, 60)
              },
              items,
              subtotal,
              currency: 'NGN',
              ...(body.receiptUrl ? { receiptUrl: String(body.receiptUrl).trim() } : {}),
              ...(body.notes ? { notes: String(body.notes).trim().slice(0, 500) } : {})
            };
            return { version: (doc.version || 1) + 1, updatedAt: new Date().toISOString(), products };
          },
          'chore(inventory): reserve stock for order',
          { version: 1, products: [] }
        );

        await ghPutContent(
          env,
          `data/orders/${createdOrder.id}.json`,
          utf8ToBase64(`${JSON.stringify(createdOrder, null, 2)}\n`),
          `feat(orders): record ${createdOrder.id}`
        );

        await ghUpdateJson(
          env,
          'data/orders/index.json',
          (idx) => ({
            version: (idx.version || 1) + 1,
            updatedAt: new Date().toISOString(),
            orders: [
              {
                id: createdOrder.id,
                createdAt: createdOrder.createdAt,
                status: createdOrder.status,
                paymentMethod: createdOrder.paymentMethod,
                customerName: createdOrder.customer.name,
                customerPhone: createdOrder.customer.phone,
                state: createdOrder.customer.state,
                subtotal: createdOrder.subtotal,
                itemCount: createdOrder.items.reduce((s, i) => s + i.quantity, 0),
                ...(createdOrder.receiptUrl ? { receiptUrl: createdOrder.receiptUrl } : {})
              },
              ...(idx.orders || [])
            ]
          }),
          `feat(orders): index ${createdOrder.id}`,
          { version: 1, orders: [] }
        );
        return jsonResponse(201, { ok: true, order: createdOrder });
      }

      if (pathname === '/api/orders' && method === 'GET') {
        if (!isAdminAuthorized(request, env)) {
          return jsonResponse(401, { ok: false, error: 'Unauthorized: valid Admin Key required.' });
        }
        const { data } = await ghGetJson(env, 'data/orders/index.json', { orders: [] });
        return jsonResponse(200, { ok: true, orders: data.orders || [] });
      }

      if (pathname.startsWith('/api/orders/') && method === 'GET') {
        const cleanId = pathname.slice('/api/orders/'.length).trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
        const { data: order } = await ghGetJson(env, `data/orders/${cleanId}.json`, null);
        if (!order) {
          return jsonResponse(404, { ok: false, error: 'Order not found.' });
        }
        const isAdmin = isAdminAuthorized(request, env);
        const safeOrder = isAdmin
          ? order
          : {
              id: order.id,
              createdAt: order.createdAt,
              status: order.status,
              paymentMethod: order.paymentMethod,
              subtotal: order.subtotal,
              currency: order.currency,
              items: order.items,
              customer: {
                name: order.customer?.name,
                state: order.customer?.state
              }
            };
        return jsonResponse(200, { ok: true, order: safeOrder });
      }

      if (pathname.startsWith('/api/orders/') && method === 'PATCH') {
        if (!isAdminAuthorized(request, env)) {
          return jsonResponse(401, { ok: false, error: 'Unauthorized: valid Admin Key required.' });
        }
        const cleanId = pathname.slice('/api/orders/'.length).trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
        const body = await request.json();
        const status = String(body.status || '');
        const allowed = ['pending', 'paid', 'dispatched', 'completed', 'cancelled'];
        if (!allowed.includes(status)) {
          return jsonResponse(400, { ok: false, error: `Status must be one of: ${allowed.join(', ')}` });
        }
        const { data: existing } = await ghGetJson(env, `data/orders/${cleanId}.json`, null);
        if (!existing) {
          return jsonResponse(404, { ok: false, error: `Order not found: ${cleanId}` });
        }
        const { data: updatedOrder } = await ghUpdateJson(
          env,
          `data/orders/${cleanId}.json`,
          (doc) => ({ ...doc, status, updatedAt: new Date().toISOString() }),
          `chore(orders): mark ${cleanId} as ${status}`,
          existing
        );
        await ghUpdateJson(
          env,
          'data/orders/index.json',
          (idx) => ({
            version: (idx.version || 1) + 1,
            updatedAt: new Date().toISOString(),
            orders: (idx.orders || []).map((o) => (o.id === cleanId ? { ...o, status } : o))
          }),
          `chore(orders): sync index status for ${cleanId}`,
          { version: 1, orders: [] }
        );
        return jsonResponse(200, { ok: true, order: updatedOrder });
      }

      if (pathname === '/api/upload' && method === 'POST') {
        const body = await request.json();
        const category = ['products', 'receipts', 'brand'].includes(body.category) ? body.category : 'products';
        if (category !== 'receipts' && !isAdminAuthorized(request, env)) {
          return jsonResponse(401, { ok: false, error: 'Unauthorized: Admin Key required.' });
        }
        const cleanB64 = String(body.base64Data || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
        if (!cleanB64) {
          return jsonResponse(400, { ok: false, error: 'Upload data cannot be empty.' });
        }
        const rawBytes = base64ToBytes(cleanB64);
        if (rawBytes.length === 0 || rawBytes.length > MAX_UPLOAD_BYTES) {
          return jsonResponse(400, { ok: false, error: 'Upload file size must be <= 4 MB.' });
        }
        const isJpeg = rawBytes[0] === 0xff && rawBytes[1] === 0xd8;
        const isPng = rawBytes[0] === 0x89 && rawBytes[1] === 0x50 && rawBytes[2] === 0x4e && rawBytes[3] === 0x47;
        const isWebp =
          rawBytes.length > 12 &&
          String.fromCharCode(rawBytes[0], rawBytes[1], rawBytes[2], rawBytes[3]) === 'RIFF' &&
          String.fromCharCode(rawBytes[8], rawBytes[9], rawBytes[10], rawBytes[11]) === 'WEBP';
        const isGif = String.fromCharCode(rawBytes[0], rawBytes[1], rawBytes[2], rawBytes[3]) === 'GIF8';
        if (!isJpeg && !isPng && !isWebp && !isGif) {
          return jsonResponse(400, { ok: false, error: 'Uploaded file does not match valid JPEG, PNG, WebP, or GIF magic bytes.' });
        }

        const strippedBytes = stripImageMetadataBytes(rawBytes);
        const finalName = `${Date.now().toString(36)}-${sanitizeFilename(body.filename, '.webp')}`;
        const repoPath = `public/uploads/${category}/${finalName}`;
        const res = await ghPutContent(env, repoPath, bytesToBase64(strippedBytes), `feat(uploads): add ${finalName}`);
        const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${repoPath}`;
        return jsonResponse(201, {
          ok: true,
          upload: {
            filename: finalName,
            repoPath,
            url: res.content?.download_url || rawUrl,
            githubRawUrl: rawUrl,
            bytes: strippedBytes.length,
            strippedBytes: Math.max(0, rawBytes.length - strippedBytes.length),
            backend: 'github'
          }
        });
      }

      if (pathname.startsWith('/api/')) {
        return jsonResponse(404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return jsonResponse(404, { ok: false, error: 'Not found' });
    } catch (err) {
      return jsonResponse(err.status || 500, { ok: false, error: err.message || 'Worker error' });
    }
  }
};
