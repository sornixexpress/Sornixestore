const ADMIN_KEY_STORAGE = 'sornix_estore_admin_key';

let adminKey = sessionStorage.getItem(ADMIN_KEY_STORAGE) || '';
let catalog = [];
let settings = {};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatNgn(amount) {
  return `₦${Number(amount || 0).toLocaleString('en-NG')}`;
}

function showBanner(msg, ok = true) {
  const el = document.getElementById('adminStatusBanner');
  el.className = `alert ${ok ? 'alert-ok' : 'alert-err'}`;
  el.textContent = msg;
  el.hidden = false;
}

function authHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json',
    'X-Admin-Key': adminKey,
    ...extra
  };
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function loadPublicStore() {
  const res = await fetch('/api/store');
  const data = await res.json();
  catalog = data.products || [];
  settings = data.settings || {};

  const info = data.storage || {};
  document.getElementById('adminStorageSub').textContent =
    `Mode: ${info.backend || 'local'} • Repo: ${info.repo || 'local'}@${info.branch || 'main'}`;

  document.getElementById('setWhatsapp').value = settings.whatsappNumber || '';
  document.getElementById('setEmail').value = settings.supportEmail || '';
  document.getElementById('setDeliveryNote').value = settings.deliveryNote || '';

  renderCatalogTable();
}

function renderCatalogTable() {
  const tbody = document.getElementById('adminProductsBody');
  if (!catalog.length) {
    tbody.innerHTML = `<tr><td colspan="6" style="color: var(--text-muted);">No products in catalog.</td></tr>`;
    return;
  }

  tbody.innerHTML = catalog
    .map(
      (p) => `
      <tr>
        <td><code>${escapeHtml(p.sku)}</code></td>
        <td><strong>${escapeHtml(p.name)}</strong></td>
        <td>${escapeHtml(p.category)}</td>
        <td>${formatNgn(p.price)}</td>
        <td>${p.stock}</td>
        <td style="display: flex; gap: 6px;">
          <button type="button" class="btn btn-sm" data-edit-id="${escapeHtml(p.id)}">Edit</button>
          <button type="button" class="btn btn-sm" style="color: var(--danger);" data-del-id="${escapeHtml(p.id)}">Delete</button>
        </td>
      </tr>
    `
    )
    .join('');

  tbody.querySelectorAll('button[data-edit-id]').forEach((btn) => {
    btn.addEventListener('click', () => populateProductForm(btn.dataset.editId));
  });

  tbody.querySelectorAll('button[data-del-id]').forEach((btn) => {
    btn.addEventListener('click', () => deleteProduct(btn.dataset.delId));
  });
}

function populateProductForm(productId) {
  const p = catalog.find((item) => item.id === productId);
  if (!p) return;
  document.getElementById('prodId').value = p.id;
  document.getElementById('prodName').value = p.name;
  document.getElementById('prodSku').value = p.sku;
  document.getElementById('prodCategory').value = p.category || 'inverters';
  document.getElementById('prodBadge').value = p.badge || '';
  document.getElementById('prodPrice').value = p.price;
  document.getElementById('prodStock').value = p.stock;
  document.getElementById('prodImageUrl').value = p.image;
  document.getElementById('prodDesc').value = p.shortDescription || '';
  document.getElementById('prodSpecs').value = (p.specs || []).join('\n');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function deleteProduct(productId) {
  if (!adminKey) {
    showBanner('Enter your Admin Key at the top before deleting products.', false);
    return;
  }
  const res = await fetch(`/api/products/${encodeURIComponent(productId)}`, {
    method: 'DELETE',
    headers: authHeaders()
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    showBanner(data.error || 'Delete failed.', false);
    return;
  }
  catalog = data.catalog || [];
  renderCatalogTable();
  showBanner(`Deleted product ${productId} from data/products.json.`);
}

async function loadOrders() {
  if (!adminKey) return;
  const res = await fetch('/api/orders', { headers: authHeaders() });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    showBanner(data.error || 'Invalid Admin Key.', false);
    return;
  }
  showBanner(`Admin unlocked • Loaded ${data.orders.length} order(s) from data/orders/index.json.`);
  renderOrdersTable(data.orders || []);
}

function renderOrdersTable(orders) {
  const tbody = document.getElementById('adminOrdersBody');
  if (!orders.length) {
    tbody.innerHTML = `<tr><td colspan="7" style="color: var(--text-muted);">No orders recorded yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = orders
    .map(
      (o) => `
      <tr>
        <td><code>${escapeHtml(o.id)}</code></td>
        <td>${new Date(o.createdAt).toLocaleDateString()}</td>
        <td>
          <strong>${escapeHtml(o.customerName)}</strong><br />
          <small style="color: var(--text-muted);">${escapeHtml(o.customerPhone)} • ${escapeHtml(o.state || '')}</small>
          ${o.receiptUrl ? `<br /><a href="${escapeHtml(o.receiptUrl)}" target="_blank" style="color: var(--accent-amber); font-size: 0.78rem;">View Receipt ↗</a>` : ''}
        </td>
        <td><strong>${formatNgn(o.subtotal)}</strong> (${o.itemCount}x)</td>
        <td>${escapeHtml(o.paymentMethod)}</td>
        <td><span class="status-chip">${escapeHtml(o.status)}</span></td>
        <td>
          <select data-order-status="${escapeHtml(o.id)}" style="padding: 5px 8px; font-size: 0.8rem;">
            ${['pending', 'paid', 'dispatched', 'completed', 'cancelled']
              .map((st) => `<option value="${st}" ${o.status === st ? 'selected' : ''}>${st}</option>`)
              .join('')}
          </select>
        </td>
      </tr>
    `
    )
    .join('');

  tbody.querySelectorAll('select[data-order-status]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const orderId = sel.dataset.orderStatus;
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ status: sel.value })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showBanner(data.error || 'Failed to update status.', false);
        return;
      }
      showBanner(`Order ${orderId} marked as "${sel.value}".`);
      loadOrders();
    });
  });
}

async function handleProductPhotoUpload(event) {
  const file = event.target.files?.[0];
  const hintEl = document.getElementById('prodUploadHint');
  if (!file) return;
  if (!adminKey) {
    hintEl.textContent = 'Enter Admin Key above before uploading product images.';
    return;
  }
  hintEl.textContent = 'Uploading & stripping EXIF metadata...';
  try {
    const base64Data = await fileToBase64(file);
    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type,
        base64Data,
        category: 'products'
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Upload failed.');
    }
    document.getElementById('prodImageUrl').value = data.upload.url;
    hintEl.textContent = `Saved to ${data.upload.repoPath} (${data.upload.strippedBytes} EXIF bytes stripped)`;
  } catch (err) {
    hintEl.textContent = `Upload failed: ${err.message}`;
  }
}

async function handleProductSubmit(event) {
  event.preventDefault();
  if (!adminKey) {
    showBanner('Enter your Admin Key at the top before saving products.', false);
    return;
  }

  const payload = {
    id: document.getElementById('prodId').value.trim() || undefined,
    name: document.getElementById('prodName').value.trim(),
    sku: document.getElementById('prodSku').value.trim(),
    category: document.getElementById('prodCategory').value,
    badge: document.getElementById('prodBadge').value.trim(),
    price: Number(document.getElementById('prodPrice').value),
    stock: Number(document.getElementById('prodStock').value),
    image: document.getElementById('prodImageUrl').value.trim(),
    shortDescription: document.getElementById('prodDesc').value.trim(),
    specs: document
      .getElementById('prodSpecs')
      .value.split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
  };

  const res = await fetch('/api/products', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    showBanner(data.error || 'Failed to save product.', false);
    return;
  }

  catalog = data.catalog || [];
  renderCatalogTable();
  document.getElementById('productForm').reset();
  document.getElementById('prodId').value = '';
  showBanner(`Saved product ${data.product.sku} to data/products.json.`);
}

async function handleSettingsSubmit(event) {
  event.preventDefault();
  if (!adminKey) {
    showBanner('Enter your Admin Key at the top before updating settings.', false);
    return;
  }
  const payload = {
    whatsappNumber: document.getElementById('setWhatsapp').value.trim(),
    supportEmail: document.getElementById('setEmail').value.trim(),
    deliveryNote: document.getElementById('setDeliveryNote').value.trim()
  };
  const res = await fetch('/api/settings', {
    method: 'PUT',
    headers: authHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    showBanner(data.error || 'Failed to save settings.', false);
    return;
  }
  showBanner('Updated store settings in data/settings.json.');
}

async function init() {
  if (adminKey) {
    document.getElementById('adminKeyInput').value = adminKey;
  }
  await loadPublicStore();
  if (adminKey) {
    await loadOrders();
  }

  document.getElementById('unlockAdminBtn').addEventListener('click', () => {
    adminKey = document.getElementById('adminKeyInput').value.trim();
    sessionStorage.setItem(ADMIN_KEY_STORAGE, adminKey);
    loadOrders();
  });

  document.getElementById('prodImageFile').addEventListener('change', handleProductPhotoUpload);
  document.getElementById('productForm').addEventListener('submit', handleProductSubmit);
  document.getElementById('resetProdFormBtn').addEventListener('click', () => {
    document.getElementById('productForm').reset();
    document.getElementById('prodId').value = '';
  });
  document.getElementById('settingsForm').addEventListener('submit', handleSettingsSubmit);
}

init();
