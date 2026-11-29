# Sornix Estore — GitHub-Backed Webstore

Official webstore for **Sornix Express (Home of Smart Technology)** — Solar & Pure Sine Wave Inverters, 51.2V LiFePO4 Battery Banks, Portable Powerpacks, CCTV, Remote Gates, and Smart Security Systems.

---

## Architectural Pattern: GitHub Repository as Database, Files & Upload Store

Instead of paying for or managing an external SQL/NoSQL database or S3 bucket, **Sornix Estore uses GitHub itself as its versioned JSON database and media storage backend**:

```
 Customer / Admin Browser                 Node Server or Cloudflare Worker                 GitHub Repo (Sornixestore)
 ────────────────────────                ──────────────────────────────────               ────────────────────────────
  Storefront (/index.html)  ── GET ───►   /api/store, /api/products          ── REST ──►   data/products.json
  Checkout & Cart Drawer    ── POST ──►   /api/orders (verifies stock/price) ── PUT  ──►   data/orders/<ORDER_ID>.json
                            ── POST ──►   /api/upload (strips EXIF/GPS!)     ── PUT  ──►   public/uploads/receipts/*
  Admin Panel (/admin.html) ── POST ──►   /api/products + /api/upload        ── PUT  ──►   public/uploads/products/*
                            ── PATCH ─►   /api/orders/:id, /api/settings     ── PUT  ──►   data/settings.json
```

### Repository Layout

| Path | Purpose |
|---|---|
| `data/products.json` | Versioned product catalog (SKUs, NGN prices, stock counts, specs, clean image paths) |
| `data/settings.json` | Store branding, WhatsApp checkout number, categories, and warehouse gallery |
| `data/orders/index.json` | Order summary index + individual `data/orders/SX-YYYYMMDD-XXXXXX.json` documents |
| `public/assets/brand/` | Metadata-stripped, true-transparency Sornix logos & favicon (`.webp` + `.png`) |
| `public/assets/products/` | Optimized, cropped, EXIF-free WebP product & warehouse inventory photos |
| `public/uploads/` | User/admin uploaded product photos & bank-transfer receipts committed to GitHub |
| `public/index.html`, `app.js` | Customer storefront, category filter, live search, slide-over cart, WhatsApp/receipt checkout & order tracker |
| `public/admin.html`, `admin.js` | Admin dashboard to upload product photos, add/edit products, update settings, and manage orders |
| `src/github-store.js` | GitHub Contents REST API storage engine (optimistic SHA concurrency, 409 retry, automatic JPEG/PNG EXIF stripper, local fallback) |
| `src/server.js` | Zero-dependency Node.js HTTP server (`npm start`) |
| `src/worker.js` & `wrangler.toml` | Cloudflare Worker edge adapter (`npx wrangler deploy`) matching the `sornix-wifi` stack |
| `scripts/validate-repo.js` | Automated validator checking catalog integrity, file sizes, kebab-case naming, and zero EXIF/GPS leaks |
| `tests/store.test.js` | Automated unit & integration tests (`npm test`) |

---

## Quick Start (Local Development)

Requires **Node.js 20+** (zero external `npm` runtime dependencies required):

```bash
# 1. Run tests and repository/asset validation
npm test

# 2. Start the storefront & admin server locally (http://localhost:3000)
npm start
```

* **Storefront:** `http://localhost:3000/`
* **Admin Dashboard:** `http://localhost:3000/admin.html` (default local dev key: `sornix-dev-admin`, or set `ADMIN_KEY`)

By default during local development (`STORAGE_MODE=local`), writes go to your local `data/` and `public/uploads/` workspace so dev testing never overwrites production `main`. In production, set `STORAGE_MODE=github` (or deploy the Cloudflare Worker) with `GITHUB_TOKEN`, and every product update, order, and image upload commits directly to GitHub via the GitHub Contents API.

---

## Production Deployment (GitHub-Backed Mode)

### 1. Create a Fine-Grained GitHub Token
1. Go to **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens**.
2. Scope it **only** to repository `sornixexpress/Sornixestore`.
3. Under **Repository permissions**, grant **Contents: Read and write**.

### 2A. Publish Automatically to Cloudflare Workers (Zero-Touch via GitHub or Cloudflare Dashboard)

You have **two** zero-CLI ways to publish directly from GitHub to Cloudflare:

#### Option 1 — Cloudflare Dashboard Native Git Integration (Fastest, No Secrets Copy-Paste for Deploy)
1. Merge the open PR into `main` on GitHub.
2. Open **[Cloudflare Dashboard](https://dash.cloudflare.com/) → Compute (Workers) → Workers & Pages → Create → Import a repository**.
3. Select **`sornixexpress/Sornixestore`** (`main` branch). Cloudflare automatically reads `wrangler.toml` (`name = "sornix-estore"`, `main = "src/worker.js"`, `[assets] directory = "public"`).
4. In the Worker's **Settings → Variables and Secrets**, add two encrypted secrets:
   * `STORAGE_GITHUB_TOKEN` — Fine-grained GitHub token with **Contents: Read & Write** on `sornixexpress/Sornixestore`
   * `ADMIN_KEY` — Your password for `/admin.html`
5. *(Optional)* Attach `store.sornix.com.ng` under **Settings → Domains & Routes**.

#### Option 2 — GitHub Actions Auto-Deploy (`.github/workflows/deploy-cloudflare.yml`)
Every push to `main` (or manual **Actions → Deploy to Cloudflare Workers → Run workflow**) automatically runs tests and executes `npx wrangler deploy`:
1. In **GitHub → `sornixexpress/Sornixestore` → Settings → Secrets and variables → Actions**, add:
   * `CLOUDFLARE_API_TOKEN` — Cloudflare API Token using the **"Edit Cloudflare Workers"** template
   * `CLOUDFLARE_ACCOUNT_ID` — Your 32-character Cloudflare Account ID
   * `STORAGE_GITHUB_TOKEN` — Fine-grained GitHub token (`Contents: Read & Write` on `Sornixestore`)
   * `ADMIN_KEY` — Your `/admin.html` password
2. Merge PR / push to `main` (or click **Run workflow** in the GitHub Actions tab).

#### Option 3 — Local CLI Deploy
```bash
npx wrangler secret put STORAGE_GITHUB_TOKEN
npx wrangler secret put ADMIN_KEY
npm run deploy:cloudflare
```

### 2B. Run on Any Node.js Host
Copy `.env.example` to `.env` (never committed to Git) and configure:
```bash
STORAGE_MODE=github
GITHUB_REPO=sornixexpress/Sornixestore
GITHUB_BRANCH=main
GITHUB_TOKEN=github_pat_...
ADMIN_KEY=your-strong-admin-password
```

> **Privacy Note on Public Repositories:** Because `data/orders/*.json` and `public/uploads/receipts/*` are committed to the configured GitHub repository, either keep `sornixexpress/Sornixestore` **Private** when storing live customer addresses/receipts or point `GITHUB_REPO` at a private data repository (e.g., `sornixexpress/sornix-estore-data`). Public `/api/orders/:id` lookups automatically redact customer street addresses and emails.

---

## License

Code is licensed under the [MIT License](./LICENSE). Sornix brand marks and logos in `public/assets/brand/` are proprietary trademarks of Sornix Express.
