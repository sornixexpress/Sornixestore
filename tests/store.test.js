import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  GitHubRepoStore,
  sanitizeAssetFilename,
  stripImageMetadata,
  validateProductInput,
  buildVerifiedOrder
} from '../src/github-store.js';
import { createStoreApp } from '../src/server.js';
import workerEntry, { stripImageMetadataBytes } from '../src/worker.js';
import { runValidation } from '../scripts/validate-repo.js';

// Minimal valid 1x1 PNG bytes
const ONE_BY_ONE_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('sanitizeAssetFilename removes spaces, path traversal, and double extensions', () => {
  assert.equal(sanitizeAssetFilename('option 2 sornix png.png'), 'option-2-sornix-png.png');
  assert.equal(sanitizeAssetFilename('../../etc/passwd'), 'passwd.webp');
  assert.equal(sanitizeAssetFilename('Powermax 1500VA Inverter!!.JPEG'), 'powermax-1500va-inverter.jpg');
});

test('stripImageMetadata strips JPEG APP1 EXIF/GPS segments while keeping image stream intact', () => {
  const soi = Buffer.from([0xff, 0xd8]);
  // Fake APP1 Exif segment with GPS string
  const exifPayload = Buffer.from('Exif\x00\x00II*\x00GPS-SECRET-COORDS', 'latin1');
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(exifPayload.length + 2);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), app1Len, exifPayload]);

  // SOS + entropy + EOI
  const sosAndData = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x02, 0x03, 0xff, 0xd9]);
  const original = Buffer.concat([soi, app1, sosAndData]);

  const stripped = stripImageMetadata(original);
  assert.equal(stripped.includes(Buffer.from('Exif')), false);
  assert.equal(stripped.includes(Buffer.from('GPS-SECRET-COORDS')), false);
  assert.equal(stripped[0], 0xff);
  assert.equal(stripped[1], 0xd8);
  assert.equal(stripped[stripped.length - 2], 0xff);
  assert.equal(stripped[stripped.length - 1], 0xd9);
});

test('GitHubRepoStore (github mode) commits JSON DB records & uploads via GitHub Contents API with 409 retry', async () => {
  const inMemoryGitHubFiles = new Map();
  let forcedConflictOnce = false;

  const mockFetch = async (url, init = {}) => {
    const parsedUrl = new URL(url);
    const match = parsedUrl.pathname.match(/^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/);
    const repoPath = match ? match[1].split('/').map(decodeURIComponent).join('/') : '';
    const method = (init.method || 'GET').toUpperCase();

    if (method === 'GET') {
      const entry = inMemoryGitHubFiles.get(repoPath);
      if (!entry) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          sha: entry.sha,
          content: entry.content,
          download_url: `https://raw.githubusercontent.com/sornixexpress/Sornixestore/main/${repoPath}`
        }),
        { status: 200 }
      );
    }

    if (method === 'PUT') {
      const body = JSON.parse(init.body);
      const current = inMemoryGitHubFiles.get(repoPath);

      // Simulate one concurrent 409 SHA mismatch on data/products.json
      if (repoPath === 'data/products.json' && current && !forcedConflictOnce) {
        forcedConflictOnce = true;
        return new Response(JSON.stringify({ message: 'sha does not match' }), { status: 409 });
      }

      if (current && body.sha !== current.sha) {
        return new Response(JSON.stringify({ message: 'sha conflict' }), { status: 409 });
      }

      const nextSha = `sha-${Math.random().toString(36).slice(2, 9)}`;
      inMemoryGitHubFiles.set(repoPath, { sha: nextSha, content: body.content, message: body.message });
      return new Response(
        JSON.stringify({
          content: {
            sha: nextSha,
            html_url: `https://github.com/sornixexpress/Sornixestore/blob/main/${repoPath}`,
            download_url: `https://raw.githubusercontent.com/sornixexpress/Sornixestore/main/${repoPath}`
          },
          commit: { sha: `commit-${nextSha}` }
        }),
        { status: 200 }
      );
    }

    return new Response('Unsupported', { status: 405 });
  };

  const ghStore = new GitHubRepoStore({
    mode: 'github',
    repo: 'sornixexpress/Sornixestore',
    branch: 'main',
    token: 'ghp_mock_token_for_unit_test',
    fetchImpl: mockFetch
  });

  assert.equal(ghStore.getInfo().backend, 'github');

  // 1. Upload an image directly to GitHub `public/uploads/products/`
  const upload = await ghStore.saveUpload({
    filename: 'New Solar Inverter.png',
    mimeType: 'image/png',
    base64Data: ONE_BY_ONE_PNG_B64,
    category: 'products'
  });
  assert.match(upload.repoPath, /^public\/uploads\/products\/.+-new-solar-inverter\.png$/);
  assert.equal(inMemoryGitHubFiles.has(upload.repoPath), true);

  // 2. Upsert two products (second triggers simulated 409 conflict and automatic retry)
  await ghStore.upsertProduct({
    sku: 'PMX-TEST-1',
    name: 'Test Solar Inverter 1kVA',
    category: 'inverters',
    price: 185000,
    stock: 5,
    image: upload.url
  });

  const { catalog } = await ghStore.upsertProduct({
    sku: 'PMX-TEST-2',
    name: 'Test LiFePO4 Battery 5kWh',
    category: 'batteries',
    price: 920000,
    stock: 4,
    image: upload.url
  });

  assert.equal(forcedConflictOnce, true, '409 conflict path was exercised and recovered');
  assert.equal(catalog.length, 2);

  // 3. Create customer order & verify stock decrements + order files committed to GitHub
  const order = await ghStore.createOrder({
    customerName: 'Adebayo Ogunlesi',
    customerPhone: '08031234567',
    deliveryState: 'Lagos',
    deliveryAddress: '14 Admiralty Way, Lekki Phase 1',
    paymentMethod: 'whatsapp',
    items: [{ productId: catalog[0].id, quantity: 2 }]
  });

  assert.equal(order.subtotal, 920000 * 2);
  assert.equal(inMemoryGitHubFiles.has(`data/orders/${order.id}.json`), true);
  assert.equal(inMemoryGitHubFiles.has('data/orders/index.json'), true);

  const updatedProducts = await ghStore.listProducts();
  const boughtProduct = updatedProducts.find((p) => p.id === catalog[0].id);
  assert.equal(boughtProduct.stock, 2);
});

test('HTTP API server enforces Admin Key on writes, serves catalog, creates orders, and redacts PII on public order lookup', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sornix-estore-test-'));
  await fs.mkdir(path.join(tmpRoot, 'public'), { recursive: true });
  await fs.mkdir(path.join(tmpRoot, 'data', 'orders'), { recursive: true });
  await fs.writeFile(path.join(tmpRoot, 'public', 'index.html'), '<h1>Sornix Test</h1>');
  await fs.writeFile(
    path.join(tmpRoot, 'data', 'settings.json'),
    JSON.stringify({ storeName: 'Sornix Test Store', currency: 'NGN' })
  );
  await fs.writeFile(
    path.join(tmpRoot, 'data', 'products.json'),
    JSON.stringify({
      version: 1,
      products: [
        {
          id: 'sx-item-1',
          sku: 'SX-ITEM-1',
          name: 'Sornix Smart Gate Kit',
          category: 'security',
          price: 310000,
          stock: 6,
          image: '/assets/products/powermax-1500va-12v-inverter.webp'
        }
      ]
    })
  );
  await fs.writeFile(path.join(tmpRoot, 'data', 'orders', 'index.json'), JSON.stringify({ version: 1, orders: [] }));

  const { server } = createStoreApp({
    rootDir: tmpRoot,
    adminKey: 'secret-test-key',
    storeOptions: { mode: 'local' }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Public catalog works
    const storeRes = await fetch(`${base}/api/store`);
    assert.equal(storeRes.status, 200);
    const storeBody = await storeRes.json();
    assert.equal(storeBody.products.length, 1);

    // Unauthenticated product creation rejected with 401
    const unauthRes = await fetch(`${base}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sku: 'HACK-1', name: 'Unauthorized', price: 100, image: '/x.webp' })
    });
    assert.equal(unauthRes.status, 401);

    // Place valid customer order
    const orderRes = await fetch(`${base}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Ngozi Eze',
        customerPhone: '08099887766',
        customerEmail: 'ngozi@example.com',
        deliveryAddress: '22 Isaac John Street, Ikeja GRA',
        deliveryState: 'Lagos',
        paymentMethod: 'bank_transfer',
        items: [{ productId: 'sx-item-1', quantity: 1 }]
      })
    });
    assert.equal(orderRes.status, 201);
    const { order } = await orderRes.json();
    assert.equal(order.subtotal, 310000);

    // Public status lookup succeeds but redacts private home address & email
    const publicLookup = await fetch(`${base}/api/orders/${order.id}`);
    assert.equal(publicLookup.status, 200);
    const publicOrder = (await publicLookup.json()).order;
    assert.equal(publicOrder.status, 'pending');
    assert.equal(publicOrder.customer.address, undefined);
    assert.equal(publicOrder.customer.email, undefined);

    // Admin order list returns full index when X-Admin-Key is supplied
    const adminOrders = await fetch(`${base}/api/orders`, {
      headers: { 'X-Admin-Key': 'secret-test-key' }
    });
    assert.equal(adminOrders.status, 200);
    const adminList = await adminOrders.json();
    assert.equal(adminList.orders.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Repository asset & catalog validator passes cleanly on the real Sornixestore workspace', async () => {
  const errors = await runValidation();
  assert.deepEqual(errors, []);
});

test('Input validators reject tampered negative prices and oversold quantities', () => {
  assert.throws(() =>
    validateProductInput({ sku: 'BAD', name: 'Bad Item', price: -500, image: '/assets/x.webp' })
  );
  assert.throws(() =>
    buildVerifiedOrder(
      {
        customerName: 'Test Buyer',
        customerPhone: '08031112222',
        deliveryAddress: '10 Marina Road, Lagos',
        items: [{ productId: 'p1', quantity: 5 }]
      },
      [{ id: 'p1', sku: 'P1', name: 'Battery', price: 100000, stock: 2 }]
    )
  );
});

test('Cloudflare Worker entrypoint handles /api/health, auth guards, and edge EXIF stripping', async () => {
  // Verify edge Uint8Array EXIF stripper
  const soi = new Uint8Array([0xff, 0xd8]);
  const app1 = new Uint8Array([0xff, 0xe1, 0x00, 0x0a, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x47, 0x50]);
  const eos = new Uint8Array([0xff, 0xda, 0x01, 0x02, 0xff, 0xd9]);
  const combined = new Uint8Array(soi.length + app1.length + eos.length);
  combined.set(soi, 0);
  combined.set(app1, soi.length);
  combined.set(eos, soi.length + app1.length);
  const stripped = stripImageMetadataBytes(combined);
  assert.equal(stripped.length, soi.length + eos.length);

  // Verify Worker /api/health & admin guard
  const healthRes = await workerEntry.fetch(new Request('https://store.sornix.com.ng/api/health'), {
    GITHUB_REPO: 'sornixexpress/Sornixestore',
    GITHUB_BRANCH: 'main',
    STORAGE_GITHUB_TOKEN: 'ghp_test',
    ADMIN_KEY: 'worker-secret'
  });
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.service, 'sornix-estore-worker');
  assert.equal(healthJson.storage.githubConnected, true);

  const unauthOrders = await workerEntry.fetch(new Request('https://store.sornix.com.ng/api/orders'), {
    ADMIN_KEY: 'worker-secret'
  });
  assert.equal(unauthOrders.status, 401);
});
