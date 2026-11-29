/**
 * Sornix Estore — Cloudflare Worker Entrypoint (Zero Dependencies, GitHub-Backed DB & Uploads)
 *
 * Mirrors `src/server.js` for edge deployment on Cloudflare Workers (`npx wrangler deploy`)
 * while persisting all database JSON (`data/*.json`) and media uploads (`public/uploads/*`)
 * directly into the GitHub repository via the GitHub Contents REST API.
 */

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

async function ghGetJson(env, repoPath, fallback) {
  const repo = env.GITHUB_REPO || 'sornixexpress/Sornixestore';
  const branch = env.GITHUB_BRANCH || 'main';
  const encodedPath = repoPath.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Sornix-Estore-Worker/1.0',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;

  const res = await fetch(url, { headers });
  if (res.status === 404) return { data: fallback, sha: undefined };
  if (!res.ok) throw new Error(`GitHub read failed (${res.status}) for ${repoPath}`);
  const payload = await res.json();
  const binary = atob(String(payload.content || '').replace(/\s+/g, ''));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const text = new TextDecoder().decode(bytes);
  return { data: JSON.parse(text), sha: payload.sha };
}

async function ghPutContent(env, repoPath, base64Content, message, sha) {
  if (!env.GITHUB_TOKEN) {
    throw new Error('GITHUB_TOKEN secret is required on Cloudflare Worker to write to GitHub.');
  }
  const repo = env.GITHUB_REPO || 'sornixexpress/Sornixestore';
  const branch = env.GITHUB_BRANCH || 'main';
  const encodedPath = repoPath.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}`;

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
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

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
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

      const storageInfo = {
        backend: 'github',
        repo,
        branch,
        githubConnected: Boolean(env.GITHUB_TOKEN),
        paths: {
          products: 'data/products.json',
          settings: 'data/settings.json',
          ordersIndex: 'data/orders/index.json',
          uploadsDir: 'public/uploads/'
        }
      };

      if (pathname === '/api/health' && method === 'GET') {
        return jsonResponse(200, { ok: true, service: 'sornix-estore-worker', storage: storageInfo });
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
        const sku = String(body.sku || '').trim().toUpperCase();
        const name = String(body.name || '').trim();
        const price = Math.round(Number(body.price));
        if (!name || !sku || !(price > 0) || !body.image) {
          return jsonResponse(400, { ok: false, error: 'Name, SKU, positive price, and image are required.' });
        }
        const product = {
          id: body.id || `sx-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}`,
          sku,
          name,
          category: String(body.category || 'inverters').toLowerCase(),
          price,
          ...(body.compareAtPrice ? { compareAtPrice: Math.round(Number(body.compareAtPrice)) } : {}),
          stock: Math.max(0, Math.floor(Number(body.stock ?? 10))),
          badge: String(body.badge || '').slice(0, 32),
          featured: Boolean(body.featured),
          image: String(body.image).trim(),
          shortDescription: String(body.shortDescription || '').slice(0, 400),
          specs: Array.isArray(body.specs) ? body.specs.map(String).filter(Boolean) : []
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

      if (pathname === '/api/orders' && method === 'POST') {
        const body = await request.json();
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
                throw new Error(`Invalid item or insufficient stock for ${it.productId}`);
              }
              subtotal += p.price * qty;
              p.stock -= qty;
              return { productId: p.id, sku: p.sku, name: p.name, unitPrice: p.price, quantity: qty, lineTotal: p.price * qty };
            });
            if (!items.length) throw new Error('Order must contain at least one item.');
            const rand = Math.random().toString(16).slice(2, 8).toUpperCase();
            const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
            createdOrder = {
              id: `SX-${datePart}-${rand}`,
              createdAt: new Date().toISOString(),
              status: 'pending',
              paymentMethod: body.paymentMethod || 'whatsapp',
              customer: {
                name: String(body.customerName || '').trim(),
                phone: String(body.customerPhone || '').trim(),
                email: String(body.customerEmail || '').trim(),
                address: String(body.deliveryAddress || '').trim(),
                state: String(body.deliveryState || 'Lagos').trim()
              },
              items,
              subtotal,
              currency: 'NGN',
              ...(body.receiptUrl ? { receiptUrl: String(body.receiptUrl) } : {}),
              ...(body.notes ? { notes: String(body.notes).slice(0, 500) } : {})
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
                itemCount: createdOrder.items.reduce((s, i) => s + i.quantity, 0)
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

      if (pathname === '/api/upload' && method === 'POST') {
        const body = await request.json();
        const category = ['products', 'receipts', 'brand'].includes(body.category) ? body.category : 'products';
        if (category !== 'receipts' && !isAdminAuthorized(request, env)) {
          return jsonResponse(401, { ok: false, error: 'Unauthorized: Admin Key required.' });
        }
        const cleanB64 = String(body.base64Data || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
        const finalName = `${Date.now().toString(36)}-${sanitizeFilename(body.filename, '.webp')}`;
        const repoPath = `public/uploads/${category}/${finalName}`;
        const res = await ghPutContent(env, repoPath, cleanB64, `feat(uploads): add ${finalName}`);
        const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${repoPath}`;
        return jsonResponse(201, {
          ok: true,
          upload: {
            filename: finalName,
            repoPath,
            url: res.content?.download_url || rawUrl,
            githubRawUrl: rawUrl,
            backend: 'github'
          }
        });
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
