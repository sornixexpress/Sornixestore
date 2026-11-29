const CART_STORAGE_KEY = 'sornix_estore_cart_v1';

const state = {
  settings: {},
  products: [],
  storage: null,
  activeCategory: 'all',
  searchQuery: '',
  cart: loadCartFromLocalStorage(),
  uploadedReceiptUrl: ''
};

function loadCartFromLocalStorage() {
  try {
    const raw = localStorage.getItem(CART_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persistCart() {
  try {
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(state.cart));
  } catch {
    // Ignore storage quota errors
  }
}

function formatMoney(amount) {
  const sym = state.settings?.currencySymbol || '₦';
  return `${sym}${Number(amount || 0).toLocaleString('en-NG')}`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadStoreData() {
  try {
    const res = await fetch('/api/store');
    if (res.ok) {
      const payload = await res.json();
      state.settings = payload.settings || {};
      state.products = payload.products || [];
      state.storage = payload.storage || null;
      return;
    }
  } catch {
    // Static GitHub Pages fallback when no API server is running
  }

  const [settingsRes, productsRes] = await Promise.all([
    fetch('./data/settings.json'),
    fetch('./data/products.json')
  ]);
  state.settings = settingsRes.ok ? await settingsRes.json() : {};
  const prodDoc = productsRes.ok ? await productsRes.json() : { products: [] };
  state.products = prodDoc.products || [];
  state.storage = { backend: 'github-static' };
}

function renderHeaderAndWarehouse() {
  if (state.settings.storeName) {
    document.getElementById('storeTitle').textContent = state.settings.storeName;
  }
  if (state.settings.tagline) {
    document.getElementById('storeTagline').textContent = state.settings.tagline;
  }
  if (state.settings.deliveryNote) {
    document.getElementById('deliveryBanner').textContent = state.settings.deliveryNote;
  }

  const storageLabel = document.getElementById('storageLabel');
  if (state.storage?.backend === 'github') {
    storageLabel.textContent = `GitHub Live (${state.storage.branch || 'main'})`;
  } else if (state.storage?.backend === 'local') {
    storageLabel.textContent = 'Git Workspace DB';
  } else {
    storageLabel.textContent = 'GitHub Pages DB';
  }

  const gallery = Array.isArray(state.settings.gallery) ? state.settings.gallery : [];
  const warehouseGrid = document.getElementById('warehouseGrid');
  if (!gallery.length) {
    document.getElementById('warehouseSection').hidden = true;
  } else {
    warehouseGrid.innerHTML = gallery
      .map(
        (g) => `
        <figure class="warehouse-item">
          <img src="${escapeHtml(g.image)}" alt="${escapeHtml(g.title)}" loading="lazy" />
          <figcaption>${escapeHtml(g.title)}</figcaption>
        </figure>
      `
      )
      .join('');
  }
}

function renderCategories() {
  const categories = state.settings.categories || [
    { id: 'all', label: 'All Products' },
    { id: 'inverters', label: 'Inverters' },
    { id: 'batteries', label: 'Batteries' },
    { id: 'powerpacks', label: 'Powerpacks' },
    { id: 'wholesale', label: 'Wholesale' }
  ];

  const container = document.getElementById('categoryPills');
  container.innerHTML = categories
    .map(
      (cat) => `
      <button
        type="button"
        class="pill ${state.activeCategory === cat.id ? 'active' : ''}"
        data-cat="${escapeHtml(cat.id)}"
      >
        ${escapeHtml(cat.label)}
      </button>
    `
    )
    .join('');

  container.querySelectorAll('button[data-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeCategory = btn.dataset.cat;
      renderCategories();
      renderProducts();
    });
  });
}

function renderProducts() {
  const grid = document.getElementById('productGrid');
  const q = state.searchQuery.trim().toLowerCase();

  const filtered = state.products.filter((p) => {
    const matchesCat = state.activeCategory === 'all' || p.category === state.activeCategory;
    if (!matchesCat) return false;
    if (!q) return true;
    const haystack = `${p.name} ${p.sku} ${p.shortDescription || ''} ${(p.specs || []).join(' ')}`.toLowerCase();
    return haystack.includes(q);
  });

  if (filtered.length === 0) {
    grid.innerHTML = `<div class="section-card" style="grid-column: 1 / -1; text-align: center;">
      <p style="margin: 0; color: var(--text-muted);">No products match your filter. Try selecting "All Products" or clearing search.</p>
    </div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((p) => {
      const outOfStock = p.stock <= 0;
      const specsHtml = (p.specs || [])
        .slice(0, 4)
        .map((s) => `<li>${escapeHtml(s)}</li>`)
        .join('');
      return `
        <article class="product-card">
          <div class="product-media">
            <img src="${escapeHtml(p.image)}" alt="${escapeHtml(p.name)}" loading="lazy" />
            ${p.badge ? `<span class="product-badge">${escapeHtml(p.badge)}</span>` : ''}
            <span class="stock-tag">${outOfStock ? 'Out of stock' : `${p.stock} in stock`}</span>
          </div>
          <div class="product-body">
            <span class="product-sku">${escapeHtml(p.sku)}</span>
            <h3 class="product-title">${escapeHtml(p.name)}</h3>
            <p class="product-desc">${escapeHtml(p.shortDescription)}</p>
            ${specsHtml ? `<ul class="spec-list">${specsHtml}</ul>` : ''}
            <div class="product-footer">
              <div class="price-block">
                <strong>${formatMoney(p.price)}</strong>
                ${p.compareAtPrice ? `<span class="price-compare">${formatMoney(p.compareAtPrice)}</span>` : ''}
              </div>
              <button
                type="button"
                class="btn ${outOfStock ? '' : 'btn-primary'} btn-sm"
                data-add-id="${escapeHtml(p.id)}"
                ${outOfStock ? 'disabled' : ''}
              >
                ${outOfStock ? 'Sold Out' : '+ Add to Cart'}
              </button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  grid.querySelectorAll('button[data-add-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      addToCart(btn.dataset.addId);
      openCartDrawer();
    });
  });
}

function addToCart(productId) {
  const product = state.products.find((p) => p.id === productId);
  if (!product || product.stock <= 0) return;

  const existing = state.cart.find((item) => item.productId === productId);
  if (existing) {
    existing.quantity = Math.min(product.stock, existing.quantity + 1);
  } else {
    state.cart.push({ productId, quantity: 1 });
  }
  persistCart();
  renderCart();
}

function updateCartQuantity(productId, delta) {
  const idx = state.cart.findIndex((c) => c.productId === productId);
  if (idx < 0) return;
  const product = state.products.find((p) => p.id === productId);
  const maxStock = product ? product.stock : 99;
  const nextQty = state.cart[idx].quantity + delta;
  if (nextQty <= 0) {
    state.cart.splice(idx, 1);
  } else {
    state.cart[idx].quantity = Math.min(maxStock, nextQty);
  }
  persistCart();
  renderCart();
}

function renderCart() {
  const totalCount = state.cart.reduce((sum, item) => sum + item.quantity, 0);
  document.getElementById('cartCount').textContent = String(totalCount);

  const container = document.getElementById('cartItemsContainer');
  const summaryEl = document.getElementById('cartSummary');
  const checkoutForm = document.getElementById('checkoutForm');

  if (state.cart.length === 0) {
    container.innerHTML = `<p style="color: var(--text-muted); padding: 18px 0;">Your cart is empty. Add an inverter, battery, or bundle from the catalog.</p>`;
    summaryEl.hidden = true;
    checkoutForm.hidden = true;
    return;
  }

  let subtotal = 0;
  const rows = [];

  for (const item of state.cart) {
    const product = state.products.find((p) => p.id === item.productId);
    if (!product) continue;
    const lineTotal = product.price * item.quantity;
    subtotal += lineTotal;
    rows.push(`
      <div class="cart-item">
        <div style="flex: 1;">
          <strong style="display: block; font-size: 0.92rem;">${escapeHtml(product.name)}</strong>
          <span style="color: var(--text-muted); font-size: 0.8rem;">${formatMoney(product.price)} each</span>
        </div>
        <div class="qty-controls">
          <button type="button" class="qty-btn" data-qty-id="${escapeHtml(product.id)}" data-delta="-1">−</button>
          <span style="min-width: 22px; text-align: center; font-weight: 700;">${item.quantity}</span>
          <button type="button" class="qty-btn" data-qty-id="${escapeHtml(product.id)}" data-delta="1">+</button>
        </div>
        <strong style="min-width: 88px; text-align: right; color: var(--accent-amber);">${formatMoney(lineTotal)}</strong>
      </div>
    `);
  }

  container.innerHTML = rows.join('');
  document.getElementById('cartSubtotal').textContent = formatMoney(subtotal);
  summaryEl.hidden = false;
  checkoutForm.hidden = false;

  container.querySelectorAll('button[data-qty-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateCartQuantity(btn.dataset.qtyId, Number(btn.dataset.delta));
    });
  });
}

function openCartDrawer() {
  document.getElementById('orderConfirmation').hidden = true;
  document.getElementById('cartBackdrop').hidden = false;
  renderCart();
}

function closeCartDrawer() {
  document.getElementById('cartBackdrop').hidden = true;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function buildWhatsAppUrl(order) {
  const rawPhone = String(state.settings.whatsappNumber || '2348000000000').replace(/\D/g, '');
  const lines = [
    `*New Sornix Estore Order: ${order.id}*`,
    `Customer: ${order.customer.name} (${order.customer.phone})`,
    `Delivery: ${order.customer.address}, ${order.customer.state}`,
    '',
    '*Items:*',
    ...order.items.map((i) => `• ${i.quantity}x ${i.name} (${i.sku}) — ${formatMoney(i.lineTotal)}`),
    '',
    `*Total: ${formatMoney(order.subtotal)}*`,
    `Payment Method: ${order.paymentMethod}`
  ];
  if (order.notes) lines.push(`Notes: ${order.notes}`);
  return `https://wa.me/${rawPhone}?text=${encodeURIComponent(lines.join('\n'))}`;
}

async function handleReceiptFileChange(event) {
  const file = event.target.files?.[0];
  const statusEl = document.getElementById('receiptUploadStatus');
  state.uploadedReceiptUrl = '';
  if (!file) {
    statusEl.textContent = '';
    return;
  }
  statusEl.textContent = 'Uploading & stripping EXIF metadata...';
  try {
    const base64Data = await fileToBase64(file);
    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type,
        base64Data,
        category: 'receipts'
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Receipt upload failed.');
    }
    state.uploadedReceiptUrl = data.upload.url;
    statusEl.textContent = `Uploaded to GitHub store: ${data.upload.repoPath}`;
  } catch (err) {
    statusEl.textContent = `Upload error: ${err.message}`;
  }
}

async function handleCheckoutSubmit(event) {
  event.preventDefault();
  const alertEl = document.getElementById('checkoutAlert');
  const submitBtn = document.getElementById('submitOrderBtn');
  alertEl.hidden = true;
  submitBtn.disabled = true;
  submitBtn.textContent = 'Saving Order...';

  const payload = {
    customerName: document.getElementById('custName').value.trim(),
    customerPhone: document.getElementById('custPhone').value.trim(),
    customerEmail: document.getElementById('custEmail').value.trim(),
    deliveryState: document.getElementById('custState').value.trim(),
    deliveryAddress: document.getElementById('custAddress').value.trim(),
    paymentMethod: document.getElementById('paymentMethod').value,
    notes: document.getElementById('orderNotes').value.trim(),
    receiptUrl: state.uploadedReceiptUrl,
    items: state.cart
  };

  try {
    const res = await fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Could not place order.');
    }

    const order = data.order;
    state.cart = [];
    state.uploadedReceiptUrl = '';
    persistCart();
    await loadStoreData();
    renderProducts();
    renderCart();

    const waUrl = buildWhatsAppUrl(order);
    const confirmEl = document.getElementById('orderConfirmation');
    confirmEl.hidden = false;
    confirmEl.innerHTML = `
      <div class="alert alert-ok">
        <strong style="font-size: 1rem; display: block; margin-bottom: 6px;">Order Saved! ID: <code>${escapeHtml(order.id)}</code></strong>
        <p style="margin: 0 0 12px;">Your order record (<code>data/orders/${escapeHtml(order.id)}.json</code>) has been recorded with verified total <strong>${formatMoney(order.subtotal)}</strong>.</p>
        <a href="${escapeHtml(waUrl)}" target="_blank" rel="noopener" class="btn btn-whatsapp" style="width: 100%;">
          Send Order Confirmation on WhatsApp →
        </a>
      </div>
    `;
    document.getElementById('checkoutForm').reset();
  } catch (err) {
    alertEl.className = 'alert alert-err';
    alertEl.textContent = err.message;
    alertEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Place Order & Save to Store';
  }
}

async function handleTrackOrder(event) {
  event.preventDefault();
  const input = document.getElementById('trackOrderIdInput');
  const resultEl = document.getElementById('trackOrderResult');
  const orderId = input.value.trim().toUpperCase();
  if (!orderId) return;

  resultEl.innerHTML = `<span style="color: var(--text-muted);">Looking up ${escapeHtml(orderId)}...</span>`;
  try {
    const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}`);
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Order not found.');
    }
    const o = data.order;
    resultEl.innerHTML = `
      <div class="alert alert-ok" style="max-width: 600px;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
          <strong>Order ${escapeHtml(o.id)}</strong>
          <span class="status-chip">${escapeHtml(o.status)}</span>
        </div>
        <div style="font-size: 0.85rem;">
          Customer: ${escapeHtml(o.customer?.name || '')} (${escapeHtml(o.customer?.state || '')})<br />
          Total: <strong>${formatMoney(o.subtotal)}</strong> • Placed: ${new Date(o.createdAt).toLocaleString()}
        </div>
      </div>
    `;
  } catch (err) {
    resultEl.innerHTML = `<div class="alert alert-err" style="max-width: 540px;">${escapeHtml(err.message)}</div>`;
  }
}

async function init() {
  await loadStoreData();
  renderHeaderAndWarehouse();
  renderCategories();
  renderProducts();
  renderCart();

  document.getElementById('searchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderProducts();
  });

  document.getElementById('openCartBtn').addEventListener('click', openCartDrawer);
  document.getElementById('closeCartBtn').addEventListener('click', closeCartDrawer);
  document.getElementById('cartBackdrop').addEventListener('click', (e) => {
    if (e.target.id === 'cartBackdrop') closeCartDrawer();
  });

  document.getElementById('paymentMethod').addEventListener('change', (e) => {
    document.getElementById('receiptUploadGroup').hidden = e.target.value !== 'bank_transfer';
  });

  document.getElementById('receiptFile').addEventListener('change', handleReceiptFileChange);
  document.getElementById('checkoutForm').addEventListener('submit', handleCheckoutSubmit);
  document.getElementById('trackOrderForm').addEventListener('submit', handleTrackOrder);
}

init();
