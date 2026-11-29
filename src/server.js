import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GitHubRepoStore } from './github-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 7 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request payload too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function verifyAdminKey(req, configuredKey) {
  const expected = String(configuredKey || '');
  if (!expected) return false;
  const headerKey =
    req.headers['x-admin-key'] ||
    (req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7).trim()
      : '');
  const provided = String(headerKey || '');
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function createStoreApp(options = {}) {
  const rootDir = options.rootDir || DEFAULT_ROOT;
  const publicDir = path.join(rootDir, 'public');
  const adminKey = options.adminKey ?? process.env.ADMIN_KEY ?? 'sornix-dev-admin';
  const store = options.store || new GitHubRepoStore({ rootDir, ...options.storeOptions });

  const handler = async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = decodeURIComponent(urlObj.pathname);
      const method = (req.method || 'GET').toUpperCase();

      // --- API Routes ---
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          service: 'sornix-estore',
          storage: store.getInfo(),
          timestamp: new Date().toISOString()
        });
      }

      if (pathname === '/api/store' && method === 'GET') {
        const [settings, products] = await Promise.all([store.getSettings(), store.listProducts()]);
        return sendJson(res, 200, {
          ok: true,
          storage: store.getInfo(),
          settings,
          products
        });
      }

      if (pathname === '/api/products' && method === 'GET') {
        const products = await store.listProducts();
        return sendJson(res, 200, { ok: true, products });
      }

      if (pathname === '/api/products' && method === 'POST') {
        if (!verifyAdminKey(req, adminKey)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized: valid Admin Key required.' });
        }
        const body = await readJsonBody(req);
        const result = await store.upsertProduct(body);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname.startsWith('/api/products/') && method === 'DELETE') {
        if (!verifyAdminKey(req, adminKey)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized: valid Admin Key required.' });
        }
        const productId = pathname.slice('/api/products/'.length);
        const result = await store.deleteProduct(productId);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname === '/api/settings' && method === 'PUT') {
        if (!verifyAdminKey(req, adminKey)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized: valid Admin Key required.' });
        }
        const body = await readJsonBody(req);
        const { data } = await store.updateSettings(body);
        return sendJson(res, 200, { ok: true, settings: data });
      }

      if (pathname === '/api/orders' && method === 'POST') {
        const body = await readJsonBody(req);
        const order = await store.createOrder(body);
        return sendJson(res, 201, { ok: true, order });
      }

      if (pathname === '/api/orders' && method === 'GET') {
        if (!verifyAdminKey(req, adminKey)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized: valid Admin Key required.' });
        }
        const orders = await store.listOrders();
        return sendJson(res, 200, { ok: true, orders });
      }

      if (pathname.startsWith('/api/orders/') && method === 'GET') {
        const orderId = pathname.slice('/api/orders/'.length);
        const order = await store.getOrder(orderId);
        if (!order) {
          return sendJson(res, 404, { ok: false, error: 'Order not found.' });
        }
        // Redact street address & email for unauthenticated order status lookups
        const isAdmin = verifyAdminKey(req, adminKey);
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
        return sendJson(res, 200, { ok: true, order: safeOrder });
      }

      if (pathname.startsWith('/api/orders/') && method === 'PATCH') {
        if (!verifyAdminKey(req, adminKey)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized: valid Admin Key required.' });
        }
        const orderId = pathname.slice('/api/orders/'.length);
        const body = await readJsonBody(req);
        const updated = await store.updateOrderStatus(orderId, body.status);
        return sendJson(res, 200, { ok: true, order: updated });
      }

      // Uploads endpoint:
      // - Category "receipts" allowed during customer checkout (rate/size/magic-byte bounded, EXIF stripped)
      // - Category "products" or "brand" requires Admin Key
      if (pathname === '/api/upload' && method === 'POST') {
        const body = await readJsonBody(req);
        const category = String(body.category || 'products');
        if (category !== 'receipts' && !verifyAdminKey(req, adminKey)) {
          return sendJson(res, 401, {
            ok: false,
            error: 'Unauthorized: Admin Key required to upload product or brand assets.'
          });
        }
        const upload = await store.saveUpload({
          filename: body.filename,
          mimeType: body.mimeType,
          base64Data: body.base64Data,
          category
        });
        return sendJson(res, 201, { ok: true, upload });
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
      }

      // --- Static File Serving (also serves `/data/*.json` read-only for static/GitHub-Pages parity, excluding private orders) ---
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed.' });
      }

      if (pathname === '/data/products.json' || pathname === '/data/settings.json') {
        const jsonName = pathname.slice('/data/'.length);
        const { data } = await store.readJson(`data/${jsonName}`, {});
        return sendJson(res, 200, data);
      }

      let relPath = pathname === '/' ? '/index.html' : pathname;
      if (relPath === '/admin') relPath = '/admin.html';

      const resolved = path.resolve(publicDir, `.${relPath}`);
      if (!resolved.startsWith(publicDir + path.sep) && resolved !== publicDir) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      let stat = await fs.stat(resolved).catch(() => null);
      let fileToServe = resolved;
      if (stat && stat.isDirectory()) {
        fileToServe = path.join(resolved, 'index.html');
        stat = await fs.stat(fileToServe).catch(() => null);
      }

      if (!stat || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(fileToServe).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const cacheHeader = ext === '.html' ? 'no-cache' : 'public, max-age=3600';
      const content = await fs.readFile(fileToServe);

      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': cacheHeader
      });
      if (method === 'HEAD') {
        res.end();
      } else {
        res.end(content);
      }
    } catch (err) {
      const status = err.status || (/required|Invalid|must be|Unknown product|Insufficient|Unsupported|not match/i.test(err.message) ? 400 : 500);
      sendJson(res, status, {
        ok: false,
        error: err.message || 'Internal server error'
      });
    }
  };

  const server = http.createServer(handler);
  return { server, store, handler };
}

// Start server when executed directly (`node src/server.js`)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const { server, store } = createStoreApp();
  server.listen(port, host, () => {
    const info = store.getInfo();
    console.log(
      `[Sornix Estore] Listening on http://${host}:${port} | storage=${info.backend} | repo=${info.repo}@${info.branch}`
    );
  });
}
