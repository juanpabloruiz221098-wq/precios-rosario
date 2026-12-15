const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  db,
  getAllStores,
  getAllBankPromos,
} = require('../db/database');
const { getButcheryCatalog } = require('../services/butcheryService');
const { getRosarioBasketReport } = require('../services/basketJobService');
const { getSourcesLegalReport } = require('../services/sourcesLegalService');
const { matchAndGroupProducts } = require('../services/matcher');
const { normalizeProductItem } = require('../services/normalizer');

const OUTPUT_HTML_PATH = path.resolve(__dirname, '../../precios-rosario.html');
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PUBLIC_INDEX_PATH = path.join(PUBLIC_DIR, 'index.html');

function detectServerCandidates() {
  // Never embed internal cloud container IPs or localhost into production/Render builds
  if (process.env.RENDER || process.env.NODE_ENV === 'production') {
    return process.env.PUBLIC_API_URL
      ? [String(process.env.PUBLIC_API_URL).replace(/\/$/, '')]
      : [];
  }

  const port = process.env.PORT || 3001;
  const candidates = [];
  if (process.env.PUBLIC_API_URL) {
    candidates.push(String(process.env.PUBLIC_API_URL).replace(/\/$/, ''));
  }
  candidates.push(`http://localhost:${port}`, `http://127.0.0.1:${port}`);

  const lanPrimary = [];
  const lanSecondary = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    const lower = String(name || '').toLowerCase();
    const isVirtual = /virtualbox|vmware|vbox|hyper-v|wsl|docker|vethernet|loopback/.test(lower);
    for (const addr of list || []) {
      if (addr.family !== 'IPv4' || addr.internal || addr.address.startsWith('169.254.')) continue;
      const url = `http://${addr.address}:${port}`;
      if (!isVirtual && !addr.address.startsWith('192.168.56.')) lanPrimary.push(url);
      else lanSecondary.push(url);
    }
  }
  return Array.from(new Set([...candidates, ...lanPrimary, ...lanSecondary]));
}

function buildEmbeddedSnapshot() {
  const stores = getAllStores();
  const promos = getAllBankPromos();
  const butchery = getButcheryCatalog();
  const basket = getRosarioBasketReport();
  const legalSources = getSourcesLegalReport();

  // Pull top real multi-store grocery products from SQLite (non-butchery) for instant boot & offline fallback
  const rows = db
    .prepare(
      `SELECT
        p.id AS product_id,
        p.ean,
        p.normalized_name,
        p.brand,
        p.image_url,
        p.unit_value,
        p.unit_type,
        pr.price,
        pr.promo_text,
        pr.unit_price,
        pr.in_stock,
        pr.product_url,
        pr.raw_name,
        pr.pack_qty,
        pr.bulk_price,
        pr.is_fallback,
        pr.updated_at,
        s.id AS store_id,
        s.name AS store_name,
        s.type AS store_type,
        s.zone AS store_zone,
        s.adapter_type
      FROM prices pr
      JOIN products p ON p.id = pr.product_id
      JOIN stores s ON s.id = pr.store_id
      WHERE pr.price > 0
        AND pr.is_fallback = 0
        AND p.id NOT IN (SELECT product_id FROM butchery_items)
      ORDER BY pr.updated_at DESC
      LIMIT 650`
    )
    .all();

  const normalized = rows.map((r) =>
    normalizeProductItem({
      ean: r.ean,
      name: r.raw_name || r.normalized_name,
      brand: r.brand,
      image_url: r.image_url,
      price: r.price,
      bulk_price: r.bulk_price,
      pack_qty: r.pack_qty,
      price_is_bulk: false,
      promo_text: r.promo_text,
      in_stock: Boolean(r.in_stock),
      product_url: r.product_url,
      store_id: r.store_id,
      store_name: r.store_name,
      store_type: r.store_type,
      store_zone: r.store_zone,
      adapter_type: r.adapter_type,
      is_fallback: Boolean(r.is_fallback),
      updated_at: r.updated_at,
    })
  );

  const groceryGroups = matchAndGroupProducts(normalized)
    .slice(0, 90)
    .map((g) => ({
      id: g.id,
      ean: g.ean,
      display_name: g.display_name,
      normalized_name: g.normalized_name,
      brand: g.brand,
      image_url: g.image_url,
      unit_value: g.unit_value,
      unit_type: g.unit_type,
      measure_label: g.measure_label,
      unit_price_label: g.unit_price_label,
      best_price: g.best_price,
      best_unit_price: g.best_unit_price,
      best_store_name: g.best_store_name,
      max_price: g.max_price,
      savings_amount: g.savings_amount,
      savings_pct: g.savings_pct,
      offers: g.offers.map((o) => ({
        store_id: o.store_id,
        store_name: o.store_name,
        store_type: o.store_type,
        adapter_type: o.adapter_type,
        price: o.price,
        unit_price: o.unit_price,
        unit_price_label: o.unit_price_label,
        promo_text: o.promo_text,
        in_stock: o.in_stock,
        product_url: o.product_url,
        is_fallback: o.is_fallback,
        source_type: o.source_type || (o.is_fallback ? 'fallback' : 'live'),
        is_outlier: o.is_outlier,
        is_best_price: o.is_best_price,
        updated_at: o.updated_at,
      })),
    }));

  const compactButchery = {
    ...butchery,
    cuts: (butchery.cuts || []).map((c) => ({
      ...c,
      all_variants: (c.all_variants || []).slice(0, 8),
    })),
  };

  return {
    generated_at: new Date().toISOString(),
    server_candidates: detectServerCandidates(),
    stores,
    promos,
    grocery_products: groceryGroups,
    butchery: compactButchery,
    basket,
    legal_sources: legalSources,
  };
}

function escapeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderStandaloneHtml(snapshot) {
  const embeddedJson = escapeJsonForScript(snapshot);
  const storeCount = Array.isArray(snapshot.stores) ? snapshot.stores.length : 59;
  return `<!DOCTYPE html>
<html lang="es-AR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>Precios Rosario · Comparador en Vivo (Móvil, Tablet y PC)</title>
  <meta name="description" content="Comparador de precios en vivo en ${storeCount} comercios, supermercados, carnicerías y mayoristas de Rosario con streaming SSE, promos bancarias y transparencia legal de fuentes." />
  <meta name="theme-color" content="#059669" />
  <meta name="color-scheme" content="light dark" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-title" content="Precios Rosario" />
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --surface-2: #f1f5f9;
      --border: #e2e8f0;
      --border-strong: #cbd5e1;
      --text: #0f172a;
      --text-2: #334155;
      --muted: #64748b;
      --emerald: #059669;
      --emerald-dark: #047857;
      --emerald-soft: #ecfdf5;
      --emerald-border: #a7f3d0;
      --rose: #e11d48;
      --rose-soft: #fff1f2;
      --rose-border: #fecdd3;
      --indigo: #4f46e5;
      --indigo-soft: #eef2ff;
      --indigo-border: #c7d2fe;
      --amber: #d97706;
      --amber-soft: #fffbeb;
      --amber-border: #fde68a;
      --sky: #0284c7;
      --sky-soft: #f0f9ff;
      --sky-border: #bae6fd;
      --dark-btn: #0f172a;
      --dark-btn-text: #ffffff;
      --shadow: 0 1px 3px rgba(15,23,42,.06), 0 1px 2px rgba(15,23,42,.04);
      --shadow-lg: 0 12px 32px rgba(15,23,42,.14);
      --safe-bottom: env(safe-area-inset-bottom, 0px);
      --safe-top: env(safe-area-inset-top, 0px);
    }
    [data-theme="dark"] {
      --bg: #0b1120;
      --surface: #111827;
      --surface-2: #1e293b;
      --border: #263248;
      --border-strong: #334155;
      --text: #f1f5f9;
      --text-2: #cbd5e1;
      --muted: #94a3b8;
      --emerald: #10b981;
      --emerald-dark: #34d399;
      --emerald-soft: rgba(16,185,129,.14);
      --emerald-border: rgba(52,211,153,.35);
      --rose: #fb7185;
      --rose-soft: rgba(244,63,94,.14);
      --rose-border: rgba(251,113,133,.35);
      --indigo: #818cf8;
      --indigo-soft: rgba(99,102,241,.16);
      --indigo-border: rgba(129,140,248,.35);
      --amber: #fbbf24;
      --amber-soft: rgba(245,158,11,.14);
      --amber-border: rgba(251,191,36,.35);
      --sky: #38bdf8;
      --sky-soft: rgba(14,165,233,.14);
      --sky-border: rgba(56,189,248,.35);
      --dark-btn: #e2e8f0;
      --dark-btn-text: #0f172a;
      --shadow: 0 1px 4px rgba(0,0,0,.35);
      --shadow-lg: 0 14px 36px rgba(0,0,0,.55);
    }

    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html { scroll-behavior: smooth; -webkit-text-size-adjust: 100%; overscroll-behavior-y: contain; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.48;
      min-height: 100dvh;
      transition: background-color .18s ease, color .18s ease;
    }
    button, input, select { font-family: inherit; touch-action: manipulation; }
    button { cursor: pointer; border: none; background: transparent; color: inherit; }
    a { color: inherit; text-decoration: none; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: .92em; background: var(--surface-2); padding: 1px 5px; border-radius: 6px;
    }
    :focus-visible { outline: 2.5px solid var(--emerald); outline-offset: 2px; border-radius: 8px; }
    @media (max-width: 639px) {
      input[type="text"], input[type="search"], input[type="number"], select { font-size: 16px !important; }
    }
    .skip-link {
      position: absolute; left: -9999px; top: 8px; z-index: 100;
      background: var(--emerald); color: #fff; padding: 8px 14px; border-radius: 10px; font-weight: 800; font-size: 13px;
    }
    .skip-link:focus { left: 12px; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; }

    /* Adaptive App Shell: Phone (bottom nav), Tablet (left rail), Desktop (top header) */
    .app-shell { display: flex; min-height: 100dvh; }
    .tablet-rail {
      display: none; position: sticky; top: 0; height: 100dvh; width: 86px; flex-shrink: 0;
      background: var(--surface); border-right: 1px solid var(--border);
      flex-direction: column; align-items: center; justify-content: space-between;
      padding: 14px 8px; z-index: 30;
    }
    .main-col { flex: 1; min-width: 0; display: flex; flex-direction: column; padding-bottom: calc(132px + var(--safe-bottom)); }
    .top-header {
      position: sticky; top: 0; z-index: 30;
      background: var(--surface); border-bottom: 1px solid var(--border);
      padding-top: var(--safe-top);
      box-shadow: 0 1px 2px rgba(15,23,42,.04);
    }
    .top-header-inner {
      max-width: 1260px; margin: 0 auto; padding: 10px 14px;
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
    }
    .brand { display: flex; align-items: center; gap: 10px; min-width: 0; text-align: left; }
    .brand-icon {
      width: 38px; height: 38px; border-radius: 12px; flex-shrink: 0;
      background: linear-gradient(135deg, #059669, #0284c7);
      color: #fff; display: inline-flex; align-items: center; justify-content: center;
      font-weight: 900; font-size: 15px; box-shadow: 0 3px 8px rgba(5,150,105,.25);
    }
    .brand-title { font-size: 15px; font-weight: 900; letter-spacing: -.02em; margin: 0; }
    .brand-sub { font-size: 11px; color: var(--muted); margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

    .desktop-nav {
      display: none; align-items: center; gap: 4px;
      background: var(--surface-2); border: 1px solid var(--border);
      padding: 4px; border-radius: 14px;
    }
    .nav-btn {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 8px 12px; border-radius: 10px; font-size: 12px; font-weight: 700;
      color: var(--muted); transition: all .15s;
    }
    .nav-btn:hover { color: var(--text); }
    .nav-btn.active { background: var(--surface); color: var(--text); box-shadow: var(--shadow); }
    .nav-btn.active.rose { background: #e11d48; color: #fff; }
    .nav-btn.active.emerald { background: #059669; color: #fff; }
    .nav-btn.active.sky { background: #0284c7; color: #fff; }
    .nav-btn.active.indigo { background: #4f46e5; color: #fff; }

    .header-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
    .icon-btn {
      width: 38px; height: 38px; border-radius: 11px;
      border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2);
      display: inline-flex; align-items: center; justify-content: center; transition: all .15s;
    }
    .icon-btn:hover { border-color: var(--border-strong); color: var(--text); }
    .pill-status {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 6px 10px; border-radius: 11px; font-size: 11.5px; font-weight: 800;
      border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2);
      min-height: 38px;
    }
    .pill-status.live { background: var(--emerald-soft); border-color: var(--emerald-border); color: var(--emerald-dark); }
    .pill-status.reconnecting { background: var(--sky-soft); border-color: var(--sky-border); color: var(--sky); }
    .pill-status.offline { background: var(--amber-soft); border-color: var(--amber-border); color: var(--amber); }
    .reconnect-bar {
      display: none; background: var(--amber-soft); border-bottom: 1px solid var(--amber-border);
      color: var(--text); padding: 9px 14px; font-size: 12px;
    }
    .reconnect-bar.show { display: block; }
    .reconnect-bar-inner {
      max-width: 1260px; margin: 0 auto; display: flex; flex-wrap: wrap; align-items: center;
      justify-content: space-between; gap: 8px;
    }
    .dot { width: 8px; height: 8px; border-radius: 999px; background: currentColor; flex-shrink: 0; }
    .dot.pulse { animation: pulseDot 1.6s infinite; }
    @keyframes pulseDot { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: .45; transform: scale(.85); } }

    .btn-dark {
      display: inline-flex; align-items: center; justify-content: center; gap: 7px;
      padding: 8px 13px; border-radius: 12px; background: var(--dark-btn); color: var(--dark-btn-text);
      font-size: 12px; font-weight: 800; min-height: 38px; transition: opacity .15s;
    }
    .btn-dark:hover { opacity: .9; }
    .btn-emerald {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 9px 14px; border-radius: 12px; background: #059669; color: #fff;
      font-size: 12px; font-weight: 800; min-height: 40px; transition: background .15s;
    }
    .btn-emerald:hover { background: #047857; }
    .btn-rose {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 9px 14px; border-radius: 12px; background: #e11d48; color: #fff;
      font-size: 12px; font-weight: 800; min-height: 40px;
    }
    .btn-indigo {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 9px 14px; border-radius: 12px; background: #4f46e5; color: #fff;
      font-size: 12px; font-weight: 800; min-height: 40px;
    }
    .btn-outline {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 8px 12px; border-radius: 12px; background: var(--surface); color: var(--text-2);
      border: 1px solid var(--border-strong); font-size: 12px; font-weight: 700; min-height: 38px;
    }
    .btn-outline:hover { background: var(--surface-2); }
    .badge-count {
      display: inline-flex; align-items: center; justify-content: center;
      min-width: 19px; height: 19px; padding: 0 5px; border-radius: 999px;
      background: #059669; color: #fff; font-size: 10px; font-weight: 800;
    }

    /* Mobile Fixed Bottom Nav (< 768px) */
    .mobile-bottom-nav {
      position: fixed; left: 0; right: 0; bottom: 0; z-index: 40;
      background: var(--surface); border-top: 1px solid var(--border);
      box-shadow: 0 -6px 24px rgba(15,23,42,.1);
      padding: 4px 4px calc(4px + var(--safe-bottom));
      display: grid; grid-template-columns: repeat(5, 1fr); gap: 2px;
    }
    .mob-tab {
      position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center;
      gap: 3px; min-height: 54px; border-radius: 14px; color: var(--muted);
      font-size: 10px; font-weight: 700; transition: all .15s;
    }
    .mob-tab.active { background: var(--emerald-soft); color: var(--emerald-dark); font-weight: 800; }
    .mob-tab.active.rose { background: var(--rose-soft); color: var(--rose); }
    .mob-tab.active.sky { background: var(--sky-soft); color: var(--sky); }
    .mob-tab.active.indigo { background: var(--indigo-soft); color: var(--indigo); }
    .mob-badge {
      position: absolute; top: 4px; right: calc(50% - 20px);
      min-width: 17px; height: 17px; padding: 0 4px; border-radius: 999px;
      background: #059669; color: #fff; font-size: 9px; font-weight: 800;
      display: inline-flex; align-items: center; justify-content: center;
    }

    @media (min-width: 768px) and (max-width: 1279px) {
      .tablet-rail { display: flex; }
      .top-header { display: none; }
      .mobile-bottom-nav { display: none; }
      .main-col { padding-bottom: 16px; }
    }
    @media (min-width: 1280px) {
      .desktop-nav { display: flex; }
      .mobile-bottom-nav { display: none; }
      .main-col { padding-bottom: 16px; }
    }

    .rail-btn {
      position: relative; width: 70px; padding: 9px 4px; border-radius: 14px;
      display: flex; flex-direction: column; align-items: center; gap: 4px;
      font-size: 10.5px; font-weight: 700; color: var(--muted); transition: all .15s;
    }
    .rail-btn:hover { background: var(--surface-2); color: var(--text); }
    .rail-btn.active { background: #059669; color: #fff; }
    .rail-btn.active.rose { background: #e11d48; color: #fff; }
    .rail-btn.active.sky { background: #0284c7; color: #fff; }
    .rail-btn.active.indigo { background: #4f46e5; color: #fff; }

    /* Layout & Hero */
    .container { max-width: 1260px; width: 100%; margin: 0 auto; padding: 14px; }
    @media (min-width: 640px) { .container { padding: 20px 24px; } }
    .hero {
      background: linear-gradient(180deg, var(--surface) 0%, var(--sky-soft) 55%, var(--bg) 100%);
      border-bottom: 1px solid var(--border);
      padding: 18px 14px 16px;
    }
    .hero-inner { max-width: 840px; margin: 0 auto; text-align: center; }
    .hero h2 { margin: 0; font-size: 23px; font-weight: 900; letter-spacing: -.025em; }
    @media (min-width: 640px) { .hero h2 { font-size: 31px; } }
    .hero .grad { background: linear-gradient(90deg, #059669, #0284c7); -webkit-background-clip: text; color: transparent; }
    .hero p { margin: 6px auto 0; font-size: 13px; color: var(--muted); max-width: 650px; }

    .search-box {
      margin: 14px auto 0; max-width: 680px; position: relative;
      display: flex; align-items: center; gap: 6px;
      background: var(--surface); border: 1.5px solid var(--border-strong); border-radius: 16px;
      padding: 5px 6px 5px 12px; box-shadow: var(--shadow);
    }
    .search-box:focus-within { border-color: var(--emerald); box-shadow: 0 0 0 4px rgba(5,150,105,.15); }
    .search-box input {
      flex: 1; min-width: 0; border: none; outline: none; background: transparent;
      padding: 8px 4px; font-size: 15px; color: var(--text);
    }
    .autocomplete-drop {
      position: absolute; top: calc(100% + 6px); left: 0; right: 0; z-index: 35;
      background: var(--surface); border: 1px solid var(--border); border-radius: 16px;
      box-shadow: var(--shadow-lg); overflow: hidden; text-align: left;
    }
    .ac-item {
      width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 11px 14px; font-size: 12.5px; border-bottom: 1px solid var(--border); text-align: left;
    }
    .ac-item:hover { background: var(--emerald-soft); }
    .ac-item:last-child { border-bottom: none; }

    /* Live Freshness & Telemetry Strip */
    .live-strip {
      background: var(--surface); border: 1px solid var(--border); border-radius: 16px;
      padding: 10px 12px; margin-bottom: 14px; box-shadow: var(--shadow);
      display: flex; flex-direction: column; gap: 8px;
    }
    .live-strip-top {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
      font-size: 12px;
    }
    .progress-track {
      width: 100%; height: 5px; border-radius: 999px; background: var(--surface-2); overflow: hidden;
    }
    .progress-fill {
      height: 100%; background: linear-gradient(90deg, #059669, #0284c7); transition: width .25s ease;
    }
    .store-health-rail {
      display: flex; flex-wrap: nowrap; gap: 6px; overflow-x: auto; scrollbar-width: none; padding-bottom: 2px;
    }
    .store-health-rail::-webkit-scrollbar { display: none; }
    @media (min-width: 768px) { .store-health-rail { flex-wrap: wrap; } }
    .health-pill {
      flex-shrink: 0; display: inline-flex; align-items: center; gap: 5px;
      padding: 3px 8px; border-radius: 999px; font-size: 10.5px; font-weight: 700;
      border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2);
    }
    .health-pill.ok { background: var(--emerald-soft); border-color: var(--emerald-border); color: var(--emerald-dark); }
    .health-pill.warn { background: var(--amber-soft); border-color: var(--amber-border); color: var(--amber); }

    /* Swipeable Filter Rails */
    .chip-rail {
      display: flex; flex-wrap: nowrap; align-items: center; gap: 7px;
      overflow-x: auto; padding: 4px 14px 6px; margin: 10px -14px 0;
      scrollbar-width: none; scroll-snap-type: x mandatory; -webkit-overflow-scrolling: touch;
    }
    .chip-rail::-webkit-scrollbar { display: none; }
    @media (min-width: 640px) {
      .chip-rail { flex-wrap: wrap; justify-content: flex-start; margin: 12px 0 0; padding: 0; }
      .chip-rail.center-sm { justify-content: center; }
    }
    .chip {
      scroll-snap-align: start; flex-shrink: 0;
      display: inline-flex; align-items: center; gap: 5px;
      padding: 7px 12px; min-height: 36px; border-radius: 999px;
      border: 1px solid var(--border); background: var(--surface); color: var(--text-2);
      font-size: 12px; font-weight: 700; transition: all .15s;
    }
    .chip.active { background: #059669; border-color: #059669; color: #fff; }
    .chip.active.rose { background: #e11d48; border-color: #e11d48; color: #fff; }
    .chip.active.indigo { background: #4f46e5; border-color: #4f46e5; color: #fff; }
    .chip.active.dark { background: var(--dark-btn); border-color: var(--dark-btn); color: var(--dark-btn-text); }
    .chip-cnt { padding: 1px 6px; border-radius: 999px; font-size: 10px; font-weight: 800; background: rgba(148,163,184,.2); }
    .chip.active .chip-cnt { background: rgba(255,255,255,.22); color: #fff; }

    /* Grids & Cards */
    .grid-2 { display: grid; gap: 14px; grid-template-columns: 1fr; }
    @media (min-width: 768px) { .grid-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .grid-3 { display: grid; gap: 12px; grid-template-columns: 1fr; }
    @media (min-width: 640px) { .grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (min-width: 1024px) { .grid-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); } }

    .card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 18px;
      box-shadow: var(--shadow); overflow: hidden; display: flex; flex-direction: column;
    }
    .card-head { display: flex; gap: 12px; padding: 14px; }
    .thumb {
      position: relative; width: 78px; height: 78px; flex-shrink: 0;
      border-radius: 12px; border: 1px solid var(--border); background: #fff;
      display: flex; align-items: center; justify-content: center; overflow: hidden; padding: 4px;
    }
    .thumb img { width: 100%; height: 100%; object-fit: contain; }
    .sav-tag {
      position: absolute; top: 4px; left: 4px;
      background: #059669; color: #fff; font-size: 10px; font-weight: 800;
      padding: 2px 6px; border-radius: 6px;
    }
    .meta-row { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 5px; }
    .tag {
      display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 6px;
      font-size: 10px; font-weight: 700; border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2);
    }
    .tag.sky { background: var(--sky-soft); border-color: var(--sky-border); color: var(--sky); }
    .tag.rose { background: var(--rose-soft); border-color: var(--rose-border); color: var(--rose); }
    .tag.amber { background: var(--amber-soft); border-color: var(--amber-border); color: var(--amber); }
    .tag.emerald { background: var(--emerald-soft); border-color: var(--emerald-border); color: var(--emerald-dark); }
    .tag.indigo { background: var(--indigo-soft); border-color: var(--indigo-border); color: var(--indigo); }

    .prod-title { margin: 0; font-size: 14px; font-weight: 800; line-height: 1.32; color: var(--text); }
    .best-box {
      margin-top: 8px; padding: 8px 10px; border-radius: 12px;
      background: var(--emerald-soft); border: 1px solid var(--emerald-border);
      display: flex; align-items: flex-end; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    }
    .best-label { font-size: 10px; font-weight: 800; text-transform: uppercase; color: var(--emerald-dark); }
    .best-price { font-size: 20px; font-weight: 900; color: var(--emerald-dark); letter-spacing: -.02em; }
    .best-unit { font-size: 11px; font-weight: 700; color: var(--emerald-dark); margin-left: 6px; }

    .offers-list {
      flex: 1; border-top: 1px solid var(--border); background: var(--bg);
      padding: 8px 14px; margin: 0; list-style: none;
    }
    .offer-row {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 8px 0; border-bottom: 1px solid var(--border);
    }
    .offer-row:last-child { border-bottom: none; }
    .offer-store { font-size: 12.5px; font-weight: 800; color: var(--text); }
    .offer-store.best { color: var(--emerald-dark); }
    .offer-sub { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 250px; }
    .offer-price { font-size: 14.5px; font-weight: 900; text-align: right; white-space: nowrap; }
    .offer-price.best { color: var(--emerald-dark); }

    .card-foot {
      border-top: 1px solid var(--border); background: var(--surface); padding: 10px 14px;
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
    }
    .stepper {
      display: inline-flex; align-items: center; gap: 6px;
      background: var(--emerald-soft); border: 1px solid var(--emerald-border);
      padding: 3px; border-radius: 12px;
    }
    .step-btn {
      width: 36px; height: 36px; border-radius: 9px; font-size: 17px; font-weight: 800;
      display: flex; align-items: center; justify-content: center;
      background: var(--surface); color: var(--emerald-dark); box-shadow: 0 1px 2px rgba(0,0,0,.08);
    }
    .step-btn.plus { background: #059669; color: #fff; }
    .step-val { min-width: 30px; text-align: center; font-size: 12px; font-weight: 800; color: var(--emerald-dark); }

    /* Skeleton Loader */
    .skel-card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 18px; padding: 16px;
      display: flex; flex-direction: column; gap: 10px;
    }
    .skel-bar {
      height: 14px; border-radius: 8px;
      background: linear-gradient(90deg, var(--surface-2) 25%, var(--border) 50%, var(--surface-2) 75%);
      background-size: 200% 100%; animation: shimmer 1.2s infinite linear;
    }
    @keyframes shimmer { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } }

    /* Banners, Panels & Calculator */
    .section-banner {
      border-radius: 22px; border: 1px solid var(--border);
      background: linear-gradient(120deg, var(--surface), var(--emerald-soft) 55%, var(--sky-soft));
      padding: 16px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      margin-bottom: 14px;
    }
    .section-banner.rose { background: linear-gradient(120deg, var(--surface), var(--rose-soft) 55%, var(--amber-soft)); border-color: var(--rose-border); }
    .section-banner.indigo { background: linear-gradient(120deg, var(--surface), var(--indigo-soft) 55%, var(--sky-soft)); border-color: var(--indigo-border); }
    .section-banner h2 { margin: 4px 0 2px; font-size: 20px; font-weight: 900; }
    .section-banner p { margin: 0; font-size: 12.5px; color: var(--text-2); max-width: 680px; }

    .calc-mob-tabs {
      position: sticky; top: 58px; z-index: 20;
      background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
      padding: 4px; display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px;
      margin-bottom: 14px; box-shadow: var(--shadow);
    }
    @media (min-width: 768px) and (max-width: 1023px) { .calc-mob-tabs { top: 8px; } }
    @media (min-width: 1024px) { .calc-mob-tabs { display: none; } }
    .calc-tab-btn { min-height: 40px; border-radius: 10px; font-size: 11.5px; font-weight: 800; color: var(--muted); }
    .calc-tab-btn.active { background: var(--dark-btn); color: var(--dark-btn-text); }
    .calc-tab-btn.active.indigo { background: #4f46e5; color: #fff; }
    .calc-tab-btn.active.emerald { background: #059669; color: #fff; }

    .calc-grid { display: grid; gap: 16px; grid-template-columns: 1fr; align-items: start; }
    @media (min-width: 1024px) { .calc-grid { grid-template-columns: 5fr 7fr; } }
    .hide-mobile { display: none; }
    @media (min-width: 1024px) { .hide-mobile { display: block !important; } }

    .panel {
      background: var(--surface); border: 1px solid var(--border); border-radius: 18px;
      padding: 15px; box-shadow: var(--shadow); margin-bottom: 14px;
    }
    .panel h3 { margin: 0 0 10px; font-size: 15px; font-weight: 800; }

    .promo-grid { display: grid; gap: 8px; grid-template-columns: 1fr; max-height: 360px; overflow-y: auto; padding-right: 2px; }
    @media (min-width: 640px) { .promo-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .promo-card {
      border: 1.5px solid var(--border); border-radius: 13px; padding: 10px;
      background: var(--surface); transition: all .15s; text-align: left;
    }
    .promo-card.selected { border-color: var(--indigo); background: var(--indigo-soft); }
    .promo-card.dim { opacity: .58; }

    .days-grid { display: grid; gap: 6px; grid-template-columns: repeat(2, 1fr); }
    @media (min-width: 520px) { .days-grid { grid-template-columns: repeat(4, 1fr); } }
    @media (min-width: 1024px) { .days-grid { grid-template-columns: repeat(7, 1fr); } }
    .day-card {
      border: 1px solid var(--border); border-radius: 12px; padding: 8px; background: var(--surface);
      text-align: left; display: flex; flex-direction: column; gap: 2px;
    }
    .day-card.best { border-color: var(--emerald-border); background: var(--emerald-soft); }
    .day-card.active { border-color: var(--indigo); background: var(--indigo-soft); box-shadow: 0 0 0 2px rgba(79,70,229,.22); }

    .ticket {
      border: 1.5px solid var(--border); border-radius: 16px; padding: 14px; background: var(--surface); margin-bottom: 10px;
    }
    .ticket.best { border-color: var(--emerald-border); background: var(--emerald-soft); }
    .ticket-lines {
      background: var(--bg); border: 1px solid var(--border); border-radius: 12px;
      padding: 10px; margin-top: 10px; font-size: 12px; display: flex; flex-direction: column; gap: 5px;
    }
    .t-row { display: flex; justify-content: space-between; gap: 8px; }
    .t-total { border-top: 1px solid var(--border); padding-top: 6px; font-size: 14px; font-weight: 900; }
    .alert-box {
      margin-top: 8px; padding: 9px 11px; border-radius: 11px; font-size: 11.5px; line-height: 1.4;
    }
    .alert-box.indigo { background: var(--indigo-soft); border: 1px solid var(--indigo-border); color: var(--text); }
    .alert-box.amber { background: var(--amber-soft); border: 1px solid var(--amber-border); color: var(--text); }
    .alert-box.emerald { background: var(--emerald-soft); border: 1px solid var(--emerald-border); color: var(--text); }

    /* Legal Table */
    .table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid var(--border); border-radius: 14px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; min-width: 640px; }
    th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { background: var(--surface-2); font-size: 11px; text-transform: uppercase; letter-spacing: .03em; color: var(--muted); }
    tr:last-child td { border-bottom: none; }

    /* Modals / Bottom Sheets */
    .modal-backdrop {
      position: fixed; inset: 0; z-index: 60; background: rgba(2,6,23,.58);
      backdrop-filter: blur(4px); display: none; align-items: flex-end; justify-content: center;
    }
    .modal-backdrop.open { display: flex; }
    @media (min-width: 768px) {
      .modal-backdrop.drawer-mode { align-items: stretch; justify-content: flex-end; }
      .modal-backdrop.center-mode { align-items: center; padding: 16px; }
    }
    .sheet {
      width: 100%; max-height: 90dvh; background: var(--bg);
      border-radius: 24px 24px 0 0; box-shadow: var(--shadow-lg);
      display: flex; flex-direction: column; overflow: hidden;
      padding-bottom: var(--safe-bottom);
    }
    @media (min-width: 768px) {
      .modal-backdrop.drawer-mode .sheet { max-width: 490px; height: 100dvh; max-height: 100dvh; border-radius: 0; }
      .modal-backdrop.center-mode .sheet { max-width: 560px; border-radius: 22px; }
    }
    .sheet-handle { width: 44px; height: 5px; border-radius: 999px; background: var(--border-strong); margin: 10px auto 4px; }
    @media (min-width: 768px) { .sheet-handle { display: none; } }
    .sheet-head {
      background: var(--surface); border-bottom: 1px solid var(--border); padding: 12px 16px;
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
    }
    .sheet-body { flex: 1; overflow-y: auto; padding: 14px 16px; }

    .input-std {
      width: 100%; border: 1px solid var(--border-strong); background: var(--surface); color: var(--text);
      border-radius: 11px; padding: 9px 11px; font-size: 13px;
    }
    .kpi-hero { display: grid; gap: 10px; grid-template-columns: 1fr; margin-bottom: 14px; }
    @media (min-width: 640px) { .kpi-hero { grid-template-columns: repeat(2, 1fr); } }
    .kpi-dark { background: #0f172a; color: #fff; border-radius: 16px; padding: 14px; }
    .kpi-green { background: linear-gradient(135deg, #059669, #0d9488); color: #fff; border-radius: 16px; padding: 14px; }
    .muted { color: var(--muted); }
    .toast {
      position: fixed; bottom: calc(84px + var(--safe-bottom)); left: 50%; transform: translateX(-50%);
      z-index: 80; background: #0f172a; color: #fff; padding: 10px 16px; border-radius: 12px;
      font-size: 12px; font-weight: 800; box-shadow: 0 8px 24px rgba(0,0,0,.28); display: none; max-width: 92vw; text-align: center;
    }
    .toast.show { display: block; }
    .footer-bar {
      border-top: 1px solid var(--border); background: var(--surface); padding: 16px 14px;
      text-align: center; font-size: 11.5px; color: var(--muted);
    }
    .footer-bar .legal-link {
      color: var(--sky); font-weight: 800; text-decoration: underline; margin-left: 6px;
    }

    /* ==================== IN-STORE BARCODE SCANNER & CART COMPARE ==================== */
    .btn-scan {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      background: linear-gradient(135deg, #059669, #0284c7); color: #fff;
      font-weight: 800; font-size: 12px; padding: 8px 12px; border-radius: 12px;
      min-height: 38px; white-space: nowrap; box-shadow: 0 2px 8px rgba(5,150,105,.25); transition: transform .12s, opacity .15s;
    }
    .btn-scan:active { transform: scale(.96); }
    .search-scan-btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 5px;
      min-width: 40px; height: 40px; padding: 0 10px; border-radius: 11px; flex-shrink: 0;
      background: var(--emerald-soft); border: 1.5px solid var(--emerald-border); color: var(--emerald-dark);
      font-size: 11.5px; font-weight: 800; transition: transform .12s, background .15s;
    }
    .search-scan-btn:active { transform: scale(.95); }
    .search-submit-btn { min-height: 40px; padding: 8px 16px; flex-shrink: 0; white-space: nowrap; }
    .mob-scan-fab {
      display: none;
    }
    @media (max-width: 767px) {
      .top-header-inner { padding: 8px 10px; gap: 6px; }
      .brand { gap: 7px; flex: 1; min-width: 0; }
      .brand-icon { width: 34px; height: 34px; border-radius: 10px; font-size: 13px; }
      .brand-title { font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .brand-sub { font-size: 10px; }
      .header-actions { gap: 5px; flex-shrink: 0; }
      #header-scan-btn { min-height: 36px; height: 36px; padding: 0 10px; border-radius: 10px; font-size: 11.5px; gap: 5px; }
      #theme-toggle-btn { width: 36px; height: 36px; border-radius: 10px; }
      #api-status-pill { min-height: 36px; height: 36px; width: 34px; padding: 0; justify-content: center; border-radius: 10px; }
      #api-status-pill .status-lbl { display: none; }
      #header-cart-btn { min-height: 36px; height: 36px; padding: 0 9px; border-radius: 10px; gap: 5px; }
      #header-cart-btn .cart-lbl { display: none; }
      .mob-scan-fab {
        position: fixed; right: 14px; bottom: calc(72px + var(--safe-bottom)); z-index: 38;
        display: inline-flex; align-items: center; justify-content: center; gap: 7px;
        height: 46px; padding: 0 16px; border-radius: 999px;
        background: linear-gradient(135deg, #059669, #0284c7); color: #fff;
        font-size: 13px; font-weight: 800; letter-spacing: -.01em; white-space: nowrap;
        border: 1.5px solid rgba(255,255,255,.24);
        box-shadow: 0 8px 22px rgba(5,150,105,.38), 0 2px 6px rgba(15,23,42,.18);
        transition: transform .15s, opacity .15s;
      }
      .mob-scan-fab:active { transform: scale(.94); }
      body.modal-open .mob-scan-fab { opacity: 0; pointer-events: none; transform: scale(.9); }
    }
    @media (max-width: 480px) {
      .search-box { padding: 4px 5px 4px 10px; gap: 5px; }
      .search-scan-btn { width: 40px; padding: 0; }
      .search-scan-btn .search-scan-lbl { display: none; }
      .search-submit-btn { padding: 8px 12px; font-size: 12.5px; }
    }
    @media (max-width: 410px) {
      #header-scan-btn { width: 36px; padding: 0; }
      #header-scan-btn .scan-lbl { display: none; }
    }
    .store-bar {
      background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
      padding: 10px 12px; display: flex; flex-direction: column; gap: 8px;
    }
    .store-bar-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .scanner-viewport {
      position: relative; width: 100%; min-height: 210px; max-height: 290px;
      border-radius: 16px; overflow: hidden; background: #020617;
      display: flex; align-items: center; justify-content: center;
      border: 2px solid var(--emerald-border);
    }
    .scanner-viewport video { width: 100%; height: 100%; max-height: 290px; object-fit: cover; display: block; }
    .scan-reticle {
      position: absolute; inset: 18% 10%; border: 2px solid rgba(52,211,153,.9);
      border-radius: 12px; pointer-events: none; box-shadow: 0 0 0 999px rgba(2,6,23,.32);
    }
    .scan-laser {
      position: absolute; left: 6%; right: 6%; height: 2px; top: 50%;
      background: #10b981; box-shadow: 0 0 10px #10b981;
      animation: scanMove 2s ease-in-out infinite;
    }
    @keyframes scanMove { 0%, 100% { top: 20%; } 50% { top: 80%; } }
    .scan-controls {
      position: absolute; bottom: 8px; right: 8px; display: flex; gap: 6px; z-index: 4;
    }
    .scan-ctrl-btn {
      background: rgba(15,23,42,.82); color: #fff; border: 1px solid rgba(255,255,255,.2);
      border-radius: 10px; padding: 6px 10px; font-size: 11px; font-weight: 800;
      backdrop-filter: blur(4px);
    }
    .scan-ctrl-btn.on { background: #f59e0b; color: #0f172a; border-color: #fbbf24; }
    .scan-store-hero {
      border-radius: 16px; padding: 12px 14px; border: 1.5px solid var(--border);
      background: var(--surface);
    }
    .scan-store-hero.best { background: var(--emerald-soft); border-color: var(--emerald-border); }
    .scan-store-hero.warn { background: var(--amber-soft); border-color: var(--amber-border); }
    .scan-store-hero.neutral { background: var(--sky-soft); border-color: var(--sky-border); }
    .cart-item-card {
      background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
      padding: 11px 12px; margin-bottom: 10px;
    }
    .cart-other-list {
      margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--border);
      display: flex; flex-wrap: wrap; gap: 5px;
    }
    .cart-other-pill {
      display: inline-flex; align-items: center; gap: 4px; font-size: 10.5px; font-weight: 700;
      padding: 3px 8px; border-radius: 8px; background: var(--surface-2); color: var(--text-2);
      border: 1px solid var(--border);
    }
    .cart-other-pill.cheaper {
      background: var(--emerald-soft); color: var(--emerald-dark); border-color: var(--emerald-border);
    }
    .cart-other-pill.current {
      background: var(--sky-soft); color: var(--sky); border-color: var(--sky-border);
    }
  </style>
</head>
<body>
  <a href="#app-main" class="skip-link">Saltar al contenido principal</a>
  <div id="live-announcer" class="sr-only" aria-live="polite" aria-atomic="true"></div>

  <div class="app-shell">
    <!-- TABLET LEFT RAIL (768px - 1279px) -->
    <aside class="tablet-rail" aria-label="Navegación Tablet">
      <button type="button" class="brand-icon" data-act="tab" data-val="search" title="Precios Rosario">PR</button>
      <nav style="display:flex;flex-direction:column;gap:8px;align-items:center;" id="tablet-nav" aria-label="Secciones"></nav>
      <div style="display:flex;flex-direction:column;gap:8px;align-items:center;">
        <button type="button" class="rail-btn" style="background:linear-gradient(135deg,#059669,#0284c7);color:#fff;" data-act="open-scanner" title="Escanear código de barras (EAN)"><span>EAN</span></button>
        <button type="button" class="rail-btn" data-act="toggle-theme" title="Cambiar tema claro/oscuro" id="rail-theme-btn">Tema</button>
        <button type="button" class="rail-btn" data-act="open-api" title="Conexión en vivo y CSV">En vivo</button>
        <button type="button" class="rail-btn" style="background:var(--dark-btn);color:var(--dark-btn-text);" data-act="open-cart" id="rail-cart-btn">Lista</button>
      </div>
    </aside>

    <div class="main-col">
      <!-- TOP HEADER (Mobile compact & Desktop xl+) -->
      <header class="top-header">
        <div class="top-header-inner">
          <button type="button" class="brand" data-act="tab" data-val="search">
            <span class="brand-icon">PR</span>
            <span style="min-width:0;display:block;">
              <span class="brand-title" style="display:block;">Precios Rosario</span>
              <span class="brand-sub" style="display:block;">En vivo · ${storeCount} comercios · Carnicería · Legal</span>
            </span>
          </button>

          <nav class="desktop-nav" id="desktop-nav" aria-label="Navegación principal"></nav>

          <div class="header-actions">
            <button type="button" class="btn-scan" data-act="open-scanner" id="header-scan-btn" aria-label="Escanear código de barras con cámara" title="Escanear código de barras en la góndola">
              <span id="header-scan-icon"></span>
              <span class="scan-lbl">Escanear</span>
            </button>
            <button type="button" class="icon-btn" data-act="toggle-theme" aria-label="Cambiar tema claro u oscuro" title="Cambiar tema claro/oscuro" id="theme-toggle-btn"></button>
            <button type="button" class="pill-status" id="api-status-pill" data-act="open-api" title="Estado de actualización en vivo y conexión">
              <span class="dot" id="api-status-dot"></span>
              <span id="api-status-text" class="status-lbl">Conectando...</span>
            </button>
            <button type="button" class="btn-dark" data-act="open-cart" id="header-cart-btn" aria-label="Abrir changuito comparador">
              <span id="header-cart-icon"></span>
              <span class="cart-lbl">Changuito</span>
              <span class="badge-count" id="header-cart-count" style="display:none;">0</span>
            </button>
          </div>
        </div>
      </header>

      <!-- ALWAYS-ONLINE AUTO-RECONNECT BANNER -->
      <div id="reconnect-bar" class="reconnect-bar" role="alert" aria-live="polite"></div>

      <!-- MAIN DYNAMIC VIEW -->
      <main id="app-main" tabindex="-1" style="flex:1;"></main>

      <footer class="footer-bar">
        <div>
          <strong>Precios Rosario</strong> · Herramienta independiente sin afiliación comercial con los comercios listados. Los precios son orientativos y deben confirmarse en cada comercio.
          <button type="button" class="legal-link" data-act="tab" data-val="legal">Ver URLs fuente y Marco Legal</button>
        </div>
        <div style="margin-top:4px;font-size:10.5px;">
          Snapshot base: <span id="snap-date"></span> · Última sincronización en vivo: <span id="live-sync-date">pendiente</span>
        </div>
      </footer>
    </div>
  </div>

  <!-- MOBILE FIXED BOTTOM NAV (< 768px) -->
  <nav class="mobile-bottom-nav" id="mobile-nav" aria-label="Navegación móvil"></nav>

  <!-- MOBILE FLOATING ONE-HANDED EAN SCANNER BUTTON (< 768px) -->
  <button type="button" class="mob-scan-fab" id="mobile-scan-fab" data-act="open-scanner" aria-label="Escanear código de barras con cámara" title="Escanear código de barras en la góndola">
    <span id="mob-fab-scan-icon"></span>
    <span>Escanear</span>
  </button>

  <!-- CART BOTTOM SHEET / SIDE DRAWER -->
  <div class="modal-backdrop drawer-mode" id="cart-modal" role="dialog" aria-modal="true" aria-labelledby="cart-modal-title" data-act="backdrop-close" data-val="cart">
    <div class="sheet">
      <div class="sheet-handle"></div>
      <div class="sheet-head">
        <div>
          <div id="cart-modal-title" style="font-weight:900;font-size:15px;">Changuito Comparador</div>
          <div style="font-size:11px;color:var(--muted);" id="cart-subtitle">0 productos</div>
        </div>
        <div style="display:flex;gap:6px;align-items:center;">
          <button type="button" class="btn-outline" style="min-height:34px;padding:4px 10px;color:var(--rose);border-color:var(--rose-border);" data-act="clear-cart">Vaciar</button>
          <button type="button" class="btn-outline" style="min-height:34px;padding:4px 10px;" data-act="close-cart" aria-label="Cerrar changuito">✕</button>
        </div>
      </div>
      <div class="sheet-body" id="cart-body"></div>
    </div>
  </div>

  <!-- IN-STORE BARCODE / EAN CAMERA SCANNER MODAL -->
  <div class="modal-backdrop center-mode" id="scanner-modal" role="dialog" aria-modal="true" aria-labelledby="scanner-modal-title" data-act="backdrop-close" data-val="scanner">
    <div class="sheet" style="max-height:94dvh;">
      <div class="sheet-handle"></div>
      <div class="sheet-head">
        <div>
          <div id="scanner-modal-title" style="font-weight:900;font-size:15px;">Escáner en Góndola (EAN)</div>
          <div style="font-size:11px;color:var(--muted);">Escaneá con tu cámara, mirá tu local y compará al instante</div>
        </div>
        <button type="button" class="btn-outline" style="min-height:34px;padding:4px 10px;" data-act="close-scanner" aria-label="Cerrar escáner">✕</button>
      </div>
      <div class="sheet-body" style="display:flex;flex-direction:column;gap:12px;">
        <!-- Store Selector: Where are you shopping right now? -->
        <div class="store-bar">
          <div class="store-bar-row">
            <label for="scanner-store-select" style="font-size:12px;font-weight:800;white-space:nowrap;">📍 Estás comprando en:</label>
            <select id="scanner-store-select" class="input-std" style="flex:1;min-width:0;width:100%;font-weight:800;padding:7px 10px;" data-act="set-current-store"></select>
          </div>
          <div id="scanner-store-quick" class="chip-rail" style="margin-top:0;padding-bottom:2px;"></div>
        </div>

        <!-- Live Camera Viewport (Native BarcodeDetector OR same-origin html5-qrcode for iOS Safari) -->
        <div id="scanner-camera-wrap">
          <div class="scanner-viewport" id="scanner-viewport">
            <video id="scanner-video" autoplay playsinline muted style="display:none;"></video>
            <div id="scanner-html5-host" style="width:100%;"></div>
            <div class="scan-reticle" id="scanner-reticle" style="display:none;"><div class="scan-laser"></div></div>
            <div id="scanner-cam-status" style="color:#cbd5e1;font-size:12px;font-weight:700;text-align:center;padding:16px;">Iniciando cámara trasera...</div>
            <div class="scan-controls" id="scanner-cam-controls" style="display:none;">
              <button type="button" class="scan-ctrl-btn" id="scanner-torch-btn" data-act="toggle-torch" style="display:none;">🔦 Linterna</button>
              <button type="button" class="scan-ctrl-btn" id="scanner-toggle-cam-btn" data-act="toggle-camera">⏸ Pausar</button>
            </div>
          </div>
          <div id="scanner-cam-error" class="alert-box amber" style="display:none;margin-top:8px;"></div>
        </div>

        <!-- Live Scan Result Panel -->
        <div id="scanner-result-host"></div>

        <!-- Manual EAN Fallback + Quick Rosario Test Barcodes -->
        <form id="manual-ean-form" style="display:flex;gap:6px;align-items:center;">
          <input type="text" id="manual-ean-input" inputmode="numeric" pattern="[0-9]*" class="input-std" style="flex:1;min-width:0;font-family:monospace;font-weight:700;" placeholder="Código EAN (ej: 7793704000928)" />
          <button type="submit" class="btn-emerald" style="min-height:40px;white-space:nowrap;flex-shrink:0;">Buscar</button>
        </form>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span style="font-size:11px;color:var(--muted);font-weight:700;">Probar código:</span>
          <button type="button" class="chip" style="min-height:28px;padding:3px 9px;font-size:11px;" data-act="scan-sample" data-val="7793704000928">Playadito 1kg</button>
          <button type="button" class="chip" style="min-height:28px;padding:3px 9px;font-size:11px;" data-act="scan-sample" data-val="7790895000997">Coca Cola 2.25L</button>
          <button type="button" class="chip" style="min-height:28px;padding:3px 9px;font-size:11px;" data-act="scan-sample" data-val="7792798012923">Quilmes 473ml</button>
        </div>
      </div>
    </div>
  </div>

  <!-- LIVE CONNECTION & CSV IMPORT MODAL -->
  <div class="modal-backdrop center-mode" id="api-modal" role="dialog" aria-modal="true" aria-labelledby="api-modal-title" data-act="backdrop-close" data-val="api">
    <div class="sheet">
      <div class="sheet-handle"></div>
      <div class="sheet-head">
        <div id="api-modal-title" style="font-weight:900;font-size:15px;">Sincronización en Vivo y Lista CSV</div>
        <button type="button" class="btn-outline" style="min-height:34px;padding:4px 10px;" data-act="close-api" aria-label="Cerrar configuración">✕</button>
      </div>
      <div class="sheet-body" style="display:flex;flex-direction:column;gap:14px;">
        <div class="panel" style="margin:0;">
          <div style="font-size:12.5px;font-weight:800;margin-bottom:6px;">Modo Siempre Online (Auto-descubrimiento + Reconexión)</div>
          <p style="font-size:11.5px;color:var(--muted);margin:0 0 8px;">
            La app busca automáticamente tu backend en vivo (mismo origen, <code>localhost:3001</code> y tu IP Wi-Fi LAN) y reconecta sola si se corta la red. Para usarla <strong>24/7 desde 4G/5G fuera de tu casa</strong>, pegá acá la URL HTTPS de tu servidor en la nube (Render, Railway, VPS o túnel HTTPS) o abrila con <code>?api=https://tu-servidor</code>.
          </p>
          <div style="display:flex;gap:6px;margin-bottom:8px;">
            <input type="text" id="api-url-input" class="input-std" placeholder="Vacío = auto / https://tu-servidor.com" />
            <button type="button" class="btn-emerald" data-act="save-api">Conectar</button>
          </div>
          <div id="api-candidates-host" style="display:flex;flex-wrap:wrap;gap:5px;margin-bottom:10px;"></div>
          <label style="display:flex;align-items:center;gap:8px;font-size:12px;font-weight:700;cursor:pointer;">
            <input type="checkbox" id="auto-live-chk" />
            <span>Mantener precios sincronizados en vivo automáticamente (SSE + heartbeat cada 30s + refresco al volver)</span>
          </label>
          <div id="api-test-msg" style="margin-top:8px;font-size:11.5px;font-weight:700;"></div>
        </div>

        <div class="panel" style="margin:0;">
          <div style="font-size:12.5px;font-weight:800;margin-bottom:6px;">Importar lista CSV de Distribuidora (100% local en navegador)</div>
          <p style="font-size:11.5px;color:var(--muted);margin:0 0 8px;">
            Soporta comas entre comillas (RFC-4180), punto y coma y decimales argentinos. Columnas: <code>Nombre, Precio, Cantidad/Bulto, EAN</code>.
          </p>
          <input type="text" id="csv-store-name" class="input-std" value="DR Distribuciones" style="margin-bottom:8px;" placeholder="Nombre de la distribuidora" />
          <input type="file" id="csv-file-input" accept=".csv" style="width:100%;font-size:12px;margin-bottom:8px;" />
          <button type="button" class="btn-dark" style="width:100%;" data-act="import-csv">Importar CSV al comparador</button>
        </div>

        <div class="alert-box indigo" style="margin:0;">
          <strong>Transparencia legal:</strong> Podés auditar todas las URLs que consulta el servidor y su marco legal en la pestaña
          <button type="button" style="color:var(--sky);font-weight:800;text-decoration:underline;" data-act="open-legal-from-modal">Fuentes y Legal</button>.
        </div>
      </div>
    </div>
  </div>

  <div class="toast" id="toast" role="status" aria-live="polite"></div>

  <script id="rosario-snapshot" type="application/json">${embeddedJson}</script>
  <script>
  (function () {
    'use strict';
    const SNAPSHOT = JSON.parse(document.getElementById('rosario-snapshot').textContent);
    document.getElementById('snap-date').textContent = new Date(SNAPSHOT.generated_at).toLocaleString('es-AR');

    const STORAGE = {
      cart: 'pr_html_cart_v2',
      promos: 'pr_html_active_promos_v2',
      caps: 'pr_html_used_caps_v2',
      stop: 'pr_html_min_stop_v2',
      api: 'pr_html_api_url_v2',
      autoLive: 'pr_html_auto_live_v2',
      liveOnly: 'pr_html_live_only_v3',
      localCsv: 'pr_html_local_csv_v2',
      theme: 'pr_html_theme_v2',
      currentStore: 'pr_html_current_store_v1',
    };

    const loadJson = (k, fallback) => {
      try {
        const v = localStorage.getItem(k);
        if (v) return JSON.parse(v);
        // Migrate v1 keys smoothly if present
        const legacy = localStorage.getItem(k.replace('_v2', '_v1'));
        return legacy ? JSON.parse(legacy) : fallback;
      } catch (_e) { return fallback; }
    };
    const saveJson = (k, val) => { try { localStorage.setItem(k, JSON.stringify(val)); } catch (_e) {} };

    const isLocalHostName = (host) => {
      const h = String(host || '').toLowerCase();
      return !h || h === 'localhost' || h === '127.0.0.1' || /^192\\.168\\./.test(h) || /^10\\./.test(h) || /^172\\.(1[6-9]|2\\d|3[0-1])\\./.test(h);
    };
    const isPublicWebOrigin = () =>
      location.protocol === 'https:' || (location.protocol === 'http:' && !isLocalHostName(location.hostname));
    const isPrivateUrl = (u) => /^http:\\/\\/(?:localhost|127\\.0\\.0\\.1|192\\.168\\.|10\\.|172\\.(?:1[6-9]|2\\d|3[0-1])\\.)/i.test(String(u || ''));

    const defaultApiBase = () => {
      try {
        const qp = new URLSearchParams(location.search || '');
        const fromUrl = qp.get('api');
        if (fromUrl && /^https?:\\/\\//i.test(fromUrl.trim())) {
          const clean = fromUrl.trim().replace(/\\/$/, '');
          localStorage.setItem(STORAGE.api, clean);
          return clean;
        }
      } catch (_e) {}
      // When served from a public HTTPS / Render origin, ALWAYS default to window.location.origin (same origin)
      if (isPublicWebOrigin()) {
        const saved = localStorage.getItem(STORAGE.api);
        if (saved && /^https:\\/\\//i.test(saved.trim()) && !isPrivateUrl(saved.trim())) {
          return saved.trim().replace(/\\/$/, '');
        }
        return '';
      }
      if (location.protocol === 'http:' || location.protocol === 'https:') {
        const saved = localStorage.getItem(STORAGE.api);
        return saved !== null ? saved : '';
      }
      const saved = localStorage.getItem(STORAGE.api);
      if (saved !== null && saved.trim()) return saved.trim().replace(/\\/$/, '');
      return (SNAPSHOT.server_candidates && SNAPSHOT.server_candidates[0]) || 'http://localhost:3001';
    };

    const initialTheme = () => {
      const saved = localStorage.getItem(STORAGE.theme);
      if (saved === 'dark' || saved === 'light') return saved;
      if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
      return 'light';
    };

    const STATE = {
      tab: 'search', // search | butchery | calculator | basket | legal
      theme: initialTheme(),
      apiBase: defaultApiBase(),
      apiLive: false,
      apiReconnecting: true,
      apiLatencyMs: null,
      apiLastDbUpdate: null,
      reconnectAttempt: 0,
      reconnectCountdown: 0,
      lastDisconnectReason: '',
      autoLive: localStorage.getItem(STORAGE.autoLive) !== '0',
      lastLiveSyncAt: null,
      lastHiddenAt: 0,

      query: 'Playadito',
      loadingSearch: false,
      streamingProgress: null, // { completed, total, statuses }
      searchMeta: { cached: false, updated_at: SNAPSHOT.generated_at, statuses: [] },
      searchResults: [],
      searchFilter: 'all',
      searchSort: 'compare',
      liveOnly: localStorage.getItem(STORAGE.liveOnly) !== '0',
      sepa: { portal_url: 'https://datos.produccion.gob.ar/dataset/sepa-precios', sync: { running: false, phase: 'idle' }, available_datasets: [], sepa_stores: [] },
      sepaPollTimer: null,
      autocomplete: [],
      showAc: false,

      butchery: SNAPSHOT.butchery,
      butcheryCat: 'all',
      butcheryStore: '',
      butcheryQuery: '',
      butcherySort: 'compare',
      importingButchery: false,

      basket: SNAPSHOT.basket,
      legal: SNAPSHOT.legal_sources || { sources: [], legal_framework_ar: [], technical_safeguards: [] },
      legalFilter: 'all',

      promos: SNAPSHOT.promos || [],
      activePromos: loadJson(STORAGE.promos, ['billetera_sf_casar', 'bsf_gallega_nfc', 'bna_modo_mie']),
      usedCaps: loadJson(STORAGE.caps, {}),
      selectedDay: 'all',
      minStopSavings: Number(localStorage.getItem(STORAGE.stop) ?? 2500),
      calcMobSection: 'list',
      totalsView: 'by_store',

      cart: loadJson(STORAGE.cart, []),
      requotingCart: false,
      lastRequoteSummary: null,
      localCsvProducts: loadJson(STORAGE.localCsv, []),
      expandedTickets: {},

      currentStore: localStorage.getItem(STORAGE.currentStore) || 'La Gallega',
      scannerOpen: false,
      scannerLoading: false,
      scannerLastEan: '',
      scannerResult: null, // { ean, found, product, current_store, resolved_via, elapsed_ms }
      scannerError: '',
      scannerQty: 1,
      scannerEngine: '', // 'native' | 'html5qrcode'
      scannerCameraRunning: false,
      scannerTorchOn: false,
    };

    // ==================== SVG ICONS (ZERO EXTERNAL DEPS) ====================
    const ICONS = {
      search: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
      butchery: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2c4.5 0 9 3 9 8.5 0 4.5-3.5 8.5-9 11.5-5.5-3-9-7-9-11.5C3 5 7.5 2 12 2Z"/><circle cx="12" cy="10" r="2.5"/></svg>',
      calculator: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="2" width="16" height="20" rx="2"/><path d="M8 6h8M8 10h2M14 10h2M8 14h2M14 14h2M8 18h8"/></svg>',
      basket: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>',
      legal: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/></svg>',
      cart: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/></svg>',
      sun: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
      moon: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
      barcode: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 8v8M11 8v8M14 8v8M17 8v8"/></svg>',
    };

    // ==================== SAFE HELPERS & COMPATIBILITY ====================
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
    const stripAcc = (s) => String(s || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase();
    const safeHttpUrl = (raw) => {
      const s = String(raw || '').trim();
      if (!s) return '';
      try {
        const u = new URL(s, location.protocol.startsWith('http') ? location.origin : 'https://example.invalid');
        return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : '';
      } catch (_e) {
        return '';
      }
    };
    const fmtArs = (v) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return '$0';
      return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 }).format(n);
    };
    const fmtRelTime = (iso) => {
      if (!iso) return 'sin fecha';
      const diffMs = Date.now() - new Date(iso).getTime();
      if (!Number.isFinite(diffMs)) return 'reciente';
      const min = Math.floor(diffMs / 60000);
      if (min < 1) return 'recién';
      if (min < 60) return 'hace ' + min + ' min';
      const hrs = Math.floor(min / 60);
      if (hrs < 24) return 'hace ' + hrs + ' h';
      return new Date(iso).toLocaleDateString('es-AR');
    };
    const announce = (msg) => {
      const el = document.getElementById('live-announcer');
      if (el) el.textContent = msg;
    };
    const showToast = (msg) => {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.add('show');
      announce(msg);
      clearTimeout(showToast._t);
      showToast._t = setTimeout(() => el.classList.remove('show'), 2800);
    };

    // Cross-browser AbortController timeout (fixes iOS Safari < 16.4 where AbortSignal.timeout does not exist)
    function fetchWithTimeout(url, options, timeoutMs) {
      const opts = options ? { ...options } : {};
      if (typeof AbortController === 'undefined') return fetch(url, opts);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
      opts.signal = ctrl.signal;
      return fetch(url, opts).finally(() => clearTimeout(timer));
    }

    function applyTheme() {
      document.documentElement.setAttribute('data-theme', STATE.theme);
      const btn = document.getElementById('theme-toggle-btn');
      if (btn) btn.innerHTML = STATE.theme === 'dark' ? ICONS.sun : ICONS.moon;
      const sbtn = document.getElementById('header-scan-icon');
      if (sbtn && !sbtn.innerHTML) sbtn.innerHTML = ICONS.barcode;
      const cbtn = document.getElementById('header-cart-icon');
      if (cbtn && !cbtn.innerHTML) cbtn.innerHTML = ICONS.cart;
      const fabIcon = document.getElementById('mob-fab-scan-icon');
      if (fabIcon && !fabIcon.innerHTML) fabIcon.innerHTML = ICONS.barcode;
      const rbtn = document.getElementById('rail-theme-btn');
      if (rbtn) rbtn.innerHTML = (STATE.theme === 'dark' ? ICONS.sun : ICONS.moon) + '<span>' + (STATE.theme === 'dark' ? 'Claro' : 'Oscuro') + '</span>';
    }

    function getBucket(o) {
      const n = stripAcc(o.store_name || '');
      if (o.store_type === 'mayorista' || o.store_type === 'distribuidora' || o.adapter_type === 'tyna_api' || o.adapter_type === 'cafferata_html' || o.adapter_type === 'padano_html' || o.adapter_type === 'pedix_html') return 'mayoristas';
      if (o.adapter_type === 'woocommerce_api' || o.adapter_type === 'tiendanube_html' || o.adapter_type === 'vintage_html' || o.adapter_type === 'rosario_html' || o.adapter_type === 'distributor_file' || n.includes('gallega') || n.includes('reina') || n.includes('dar') || n.includes('arcoiris') || n.includes('almacen saludable') || n.includes('dietetica manantial') || n.includes('dietetica callao') || n.includes('cafe magin') || n.includes('el puente') || n.includes('pellegrini pet') || n.includes('vinoteca campos') || n.includes('amprowine') || n.includes('grado 14') || n.includes('granado') || n.includes('vintage') || n.includes('red farma') || n.includes('decrous') || n.includes('canaima') || n.includes('unico supermercado') || n.includes('todo chen')) return 'rosarinos';
      return 'cadenas';
    }
    function getBadge(o) {
      const b = getBucket(o);
      if (b === 'rosarinos') return { cls: 'sky', label: (o.adapter_type === 'woocommerce_api' || o.adapter_type === 'tiendanube_html' || o.adapter_type === 'vintage_html') ? 'Comercio Rosarino' : 'Súper Rosarino' };
      if (b === 'mayoristas') return { cls: 'amber', label: o.store_type === 'mayorista' ? 'Mayorista' : 'Distribuidora' };
      return { cls: 'indigo', label: 'Cadena' };
    }

    // ==================== PROMO & DISCOUNT ENGINE (SAFARI-SAFE: NO LOOKBEHIND) ====================
    const DAYS = [
      { id: 'all', short: 'Todos', full: 'Cualquier día' },
      { id: 1, short: 'Lun', full: 'Lunes' },
      { id: 2, short: 'Mar', full: 'Martes' },
      { id: 3, short: 'Mié', full: 'Miércoles' },
      { id: 4, short: 'Jue', full: 'Jueves' },
      { id: 5, short: 'Vie', full: 'Viernes' },
      { id: 6, short: 'Sáb', full: 'Sábado' },
      { id: 0, short: 'Dom', full: 'Domingo' },
    ];

    function getMonthKey() {
      const d = new Date();
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    }
    function getWeekKey() {
      const d = new Date();
      const u = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
      const dn = u.getUTCDay() || 7;
      u.setUTCDate(u.getUTCDate() + 4 - dn);
      const ys = new Date(Date.UTC(u.getUTCFullYear(), 0, 1));
      const wn = Math.ceil(((u - ys) / 86400000 + 1) / 7);
      return u.getUTCFullYear() + '-W' + String(wn).padStart(2, '0');
    }
    function getCapKey(rule) {
      if (!rule || rule.cap_period === 'per_tx') return null;
      const base = rule.cap_group_id || rule.id;
      return rule.cap_period === 'weekly' ? 'weekly:' + getWeekKey() + ':' + base : 'monthly:' + getMonthKey() + ':' + base;
    }
    function getUsedCap(rule) {
      const k = getCapKey(rule);
      if (!k) return 0;
      return Math.max(0, Number(STATE.usedCaps[k] ?? STATE.usedCaps[rule.cap_group_id] ?? STATE.usedCaps[rule.id] ?? 0));
    }
    function getRemainingCap(rule) {
      if (!rule || !rule.cap || Number(rule.cap) <= 0) return null;
      return Math.max(0, Number(rule.cap) - getUsedCap(rule));
    }

    function parseGondolaPromo(offer, qty) {
      const txt = String(offer?.promo_text || '').trim();
      const price = Number(offer?.price || 0);
      const count = Math.max(1, Number(qty) || 1);
      if (!txt || price <= 0) return { discount: 0, label: '' };
      const m2 = txt.match(/2(?:do|da|º|ª)\\s*(?:unid(?:ad|\\.)?\\s*)?(?:al\\s*)?(\\d{2,3})%/i);
      if (m2) {
        const pct = parseInt(m2[1], 10);
        if (pct >= 10 && pct <= 100) return { discount: Math.round(Math.floor(count / 2) * price * (pct / 100)), label: '2da al ' + pct + '%' };
      }
      // Safari-safe NxM detection without regex negative lookbehind
      const nxRe = /\\b(\\d{1,2})\\s*[x×]\\s*(\\d{1,2})\\b/gi;
      let mnx;
      while ((mnx = nxRe.exec(txt)) !== null) {
        const before = txt.slice(Math.max(0, mnx.index - 14), mnx.index);
        if (/\\b(?:bulto|pack|caja|display)\\s*$/i.test(before)) continue;
        const n = parseInt(mnx[1], 10), m = parseInt(mnx[2], 10);
        if (n > m && m >= 1 && n <= 12) return { discount: Math.round(Math.floor(count / n) * (n - m) * price), label: n + 'x' + m };
      }
      return { discount: 0, label: '' };
    }

    function promoApplies(rule, store, day) {
      if (day !== 'all' && Array.isArray(rule.days) && rule.days.length && !rule.days.includes(Number(day))) return false;
      const b = getBucket(store);
      const sn = stripAcc(store.store_name || '');
      if (rule.store_scope === 'all') return true;
      if (rule.store_scope === 'all_super') return b !== 'mayoristas';
      if (rule.store_scope === 'rosarinos') return b === 'rosarinos';
      if (rule.store_scope === 'cadenas') return b === 'cadenas';
      if (rule.store_scope === 'mayoristas') return b === 'mayoristas';
      if (rule.store_scope === 'specific') return (rule.store_matches || []).some((m) => sn.includes(stripAcc(m)));
      return false;
    }

    function applyBestBankPromo(store, base, day) {
      base = Math.max(0, Number(base) || 0);
      if (!base || !STATE.activePromos.length) return { discount: 0, finalTotal: Math.round(base), appliedPromo: null, splitTip: null, minGap: null };
      const act = new Set(STATE.activePromos);
      const cands = [];
      let minGap = null;
      for (const r of STATE.promos) {
        if (!act.has(r.id) || !promoApplies(r, store, day)) continue;
        const rem = getRemainingCap(r);
        if (rem !== null && rem <= 0) continue;
        const minP = Number(r.min_purchase || 0);
        if (minP > 0 && base < minP) {
          const miss = Math.ceil(minP - base);
          if (!minGap || miss < minGap.miss) minGap = { rule: r, miss, minP };
          continue;
        }
        const raw = (base * Number(r.percent || 0)) / 100;
        const eff = rem !== null && raw > rem ? rem : raw;
        if (eff > 0) cands.push({ rule: r, eff, rem, hitCap: rem !== null && raw > rem });
      }
      cands.sort((a, b) => b.eff - a.eff);
      const win = cands[0];
      if (!win) return { discount: 0, finalTotal: Math.round(base), appliedPromo: null, splitTip: null, minGap };

      let splitTip = null;
      if (win.hitCap && win.rem > 0 && cands.length >= 2) {
        const spend1 = Math.ceil(win.rem / (Number(win.rule.percent) / 100));
        const remSpend = Math.max(0, base - spend1);
        if (remSpend >= 1000) {
          for (let i = 1; i < cands.length; i++) {
            const c = cands[i];
            if (win.rule.cap_group_id && c.rule.cap_group_id && win.rule.cap_group_id === c.rule.cap_group_id) continue;
            const d2 = Math.min((remSpend * Number(c.rule.percent)) / 100, c.rem !== null ? c.rem : Infinity);
            if (d2 >= 500) {
              splitTip = { p1: win.rule, spend1, d1: Math.round(win.eff), p2: c.rule, spend2: Math.round(remSpend), extra: Math.round(d2), total: Math.max(0, Math.round(base - win.eff - d2)) };
              break;
            }
          }
        }
      }
      const disc = Math.round(win.eff);
      return { discount: disc, finalTotal: Math.max(0, Math.round(base - disc)), appliedPromo: win.rule, splitTip, minGap };
    }

    function computeAnalytics(dayOverride) {
      const day = dayOverride !== undefined ? dayOverride : STATE.selectedDay;
      if (!STATE.cart.length) return { storeTotals: [], smartSplit: null, smartSavings: 0, smartSavingsPct: 0 };
      const sm = new Map();
      for (const entry of STATE.cart) {
        const offers = (entry.product.offers || []).filter((o) => o.in_stock && !o.is_outlier);
        const pool = offers.length ? offers : (entry.product.offers || []);
        for (const o of pool) {
          if (!sm.has(o.store_name)) {
            sm.set(o.store_name, { store_name: o.store_name, store_type: o.store_type, adapter_type: o.adapter_type, gross: 0, gondola: 0, afterG: 0, covered: 0, units: 0, items: [] });
          }
          const st = sm.get(o.store_name);
          const gSub = Math.round(o.price * entry.qty);
          const gp = parseGondolaPromo(o, entry.qty);
          const ag = Math.max(0, gSub - gp.discount);
          st.gross += gSub; st.gondola += gp.discount; st.afterG += ag; st.covered += 1; st.units += entry.qty;
          st.items.push({ name: entry.product.display_name, qty: entry.qty, unitPrice: o.price, ag, gp });
        }
      }
      for (const st of sm.values()) {
        st.is_complete = st.covered === STATE.cart.length;
        const b = applyBestBankPromo(st, st.afterG, day);
        st.bank = b.discount; st.promo = b.appliedPromo; st.splitTip = b.splitTip; st.minGap = b.minGap;
        st.net = b.finalTotal; st.totalDisc = st.gondola + st.bank;
        st.discPct = st.gross > 0 ? Math.round((st.totalDisc / st.gross) * 100) : 0;
      }
      const storeTotals = Array.from(sm.values()).sort((a, b) => (a.is_complete !== b.is_complete ? (a.is_complete ? -1 : 1) : b.covered - a.covered || a.net - b.net));

      const buildPlan = (bankAware) => {
        const buckets = new Map();
        let gross = 0, gondola = 0;
        for (const entry of STATE.cart) {
          const pool = (entry.product.offers || []).filter((o) => o.in_stock && !o.is_outlier);
          const list = (pool.length ? pool : (entry.product.offers || [])).map((o) => {
            const gSub = Math.round(o.price * entry.qty);
            const gp = parseGondolaPromo(o, entry.qty);
            const ag = Math.max(0, gSub - gp.discount);
            const score = bankAware ? applyBestBankPromo(o, ag, day).finalTotal : ag;
            return { o, gSub, gp, ag, score };
          }).sort((a, b) => a.score - b.score);
          if (!list.length) continue;
          const best = list[0];
          gross += best.gSub; gondola += best.gp.discount;
          if (!buckets.has(best.o.store_name)) {
            buckets.set(best.o.store_name, { store_name: best.o.store_name, store_type: best.o.store_type, adapter_type: best.o.adapter_type, ag: 0, gondola: 0, items: [] });
          }
          const bk = buckets.get(best.o.store_name);
          bk.ag += best.ag; bk.gondola += best.gp.discount;
          bk.items.push({ name: entry.product.display_name, qty: entry.qty, ag: best.ag, gp: best.gp });
        }
        const list = Array.from(buckets.values()).map((bk) => {
          const b = applyBestBankPromo(bk, bk.ag, day);
          return { ...bk, bank: b.discount, promo: b.appliedPromo, net: b.finalTotal };
        });
        return { gross, gondola, stops: list, total: list.reduce((a, x) => a + x.net, 0), bankTotal: list.reduce((a, x) => a + x.bank, 0) };
      };

      let plan = buildPlan(false);
      const bankPlan = buildPlan(true);
      if (bankPlan.total < plan.total) plan = bankPlan;

      const bestSingle = storeTotals.find((s) => s.is_complete);
      let consolidatedReason = null;
      if (bestSingle && (bestSingle.net < plan.total || (plan.stops.length > 1 && STATE.minStopSavings > 0 && (bestSingle.net - plan.total) < (plan.stops.length - 1) * STATE.minStopSavings))) {
        if (plan.stops.length > 1 && bestSingle.net >= plan.total) {
          consolidatedReason = { originalStops: plan.stops.length, skipped: Math.round(bestSingle.net - plan.total), storeName: bestSingle.store_name };
        }
        plan = {
          gross: bestSingle.gross, gondola: bestSingle.gondola, total: bestSingle.net, bankTotal: bestSingle.bank,
          stops: [{ store_name: bestSingle.store_name, store_type: bestSingle.store_type, adapter_type: bestSingle.adapter_type, ag: bestSingle.afterG, gondola: bestSingle.gondola, bank: bestSingle.bank, promo: bestSingle.promo, net: bestSingle.net, items: bestSingle.items }],
        };
      }

      const baseline = bestSingle ? bestSingle.gross : plan.gross;
      const smartSavings = Math.max(0, Math.round(baseline - plan.total));
      const smartSavingsPct = baseline > 0 ? Math.round((smartSavings / baseline) * 100) : 0;
      return { storeTotals, smartSplit: { ...plan, consolidatedReason }, smartSavings, smartSavingsPct };
    }

    // ==================== ALWAYS-ONLINE ENGINE (AUTO-DISCOVER + BACKOFF + SSE) ====================
    let activeEventSource = null;
    let probeInFlight = null;
    let reconnectTimer = null;
    let countdownTimer = null;

    function apiUrl(p) {
      const base = STATE.apiBase
        ? STATE.apiBase.replace(/\\/$/, '')
        : (location.protocol === 'http:' || location.protocol === 'https:' ? location.origin : '');
      return base + p;
    }

    function markLiveSynced() {
      STATE.lastLiveSyncAt = new Date().toISOString();
      const el = document.getElementById('live-sync-date');
      if (el) el.textContent = new Date(STATE.lastLiveSyncAt).toLocaleTimeString('es-AR');
    }

    function buildCandidateList() {
      const list = [];
      const pub = isPublicWebOrigin();
      const push = (u) => {
        const clean = String(u ?? '').trim().replace(/\\/$/, '');
        // On HTTPS / public cloud origins, never probe localhost or local LAN IPs (prevents mixed-content & PNA blocks)
        if (pub && clean && isPrivateUrl(clean)) return;
        if (!list.includes(clean)) list.push(clean);
      };
      if (location.protocol === 'http:' || location.protocol === 'https:') push('');
      if (STATE.apiBase !== undefined) push(STATE.apiBase);
      if (!pub) {
        (SNAPSHOT.server_candidates || []).forEach(push);
      }
      return list;
    }

    async function probeServer(base, timeoutMs) {
      const started = Date.now();
      const resolvedBase = base
        ? base.replace(/\\/$/, '')
        : (location.protocol === 'http:' || location.protocol === 'https:' ? location.origin : '');
      const url = resolvedBase + '/api/health?_ping=' + started;
      const effectiveTimeout = timeoutMs || (isPublicWebOrigin() ? 8000 : 2800);
      const r = await fetchWithTimeout(url, { cache: 'no-store' }, effectiveTimeout);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      if (!data || !data.ok) throw new Error('Invalid health payload');
      return { base: base ? base.replace(/\\/$/, '') : '', latencyMs: Math.max(1, Date.now() - started), data };
    }

    // Safari-safe parallel first-fulfilled probe (no Promise.any dependency)
    function probeFirstAvailable(candidates, timeoutMs) {
      return new Promise((resolve, reject) => {
        if (!candidates.length) { reject(new Error('No candidates')); return; }
        let settled = false;
        let pending = candidates.length;
        candidates.forEach((cand) => {
          probeServer(cand, timeoutMs)
            .then((res) => {
              if (!settled) { settled = true; resolve(res); }
            })
            .catch(() => {
              pending -= 1;
              if (!settled && pending === 0) reject(new Error('Ningún servidor respondió'));
            });
        });
      });
    }

    function clearReconnectTimers() {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
      STATE.reconnectCountdown = 0;
    }

    function updateConnectionUi() {
      const pill = document.getElementById('api-status-pill');
      const dot = document.getElementById('api-status-dot');
      const txt = document.getElementById('api-status-text');
      const bar = document.getElementById('reconnect-bar');

      if (pill && dot && txt) {
        if (STATE.apiLive) {
          pill.className = 'pill-status live';
          dot.className = 'dot pulse';
          txt.textContent = STATE.apiLatencyMs ? 'Online · ' + STATE.apiLatencyMs + 'ms' : 'Online';
        } else if (STATE.apiReconnecting) {
          pill.className = 'pill-status reconnecting';
          dot.className = 'dot pulse';
          txt.textContent = 'Conectando...';
        } else {
          pill.className = 'pill-status offline';
          dot.className = 'dot';
          txt.textContent = STATE.reconnectCountdown > 0 ? 'Reconectando (' + STATE.reconnectCountdown + 's)' : 'Sin conexión';
        }
      }

      if (bar) {
        if (STATE.apiLive) {
          bar.className = 'reconnect-bar';
          bar.innerHTML = '';
        } else {
          bar.className = 'reconnect-bar show';
          const reason = STATE.lastDisconnectReason || 'Servidor local o red momentáneamente inaccesible';
          bar.innerHTML = '<div class="reconnect-bar-inner">' +
            '<div><strong>Modo respaldo temporal:</strong> ' + esc(reason) + '. ' +
              (STATE.apiReconnecting
                ? '<strong>Buscando servidor en vivo ahora...</strong>'
                : 'Reintento automático en <strong>' + Math.max(1, STATE.reconnectCountdown) + 's</strong> (intento #' + (STATE.reconnectAttempt + 1) + ').') +
            '</div>' +
            '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
              '<button type="button" class="btn-emerald" style="min-height:30px;padding:4px 10px;font-size:11px;" data-act="retry-now">↻ Reconectar ya</button>' +
              '<button type="button" class="btn-outline" style="min-height:30px;padding:4px 10px;font-size:11px;" data-act="open-api">Cambiar servidor</button>' +
            '</div>' +
          '</div>';
        }
      }
    }

    function scheduleReconnect(reason) {
      clearReconnectTimers();
      STATE.apiLive = false;
      STATE.apiReconnecting = false;
      if (reason) STATE.lastDisconnectReason = reason;
      const delays = [3, 6, 10, 15, 20, 30];
      const sec = delays[Math.min(STATE.reconnectAttempt, delays.length - 1)];
      STATE.reconnectCountdown = sec;
      updateConnectionUi();

      countdownTimer = setInterval(() => {
        if (STATE.reconnectCountdown > 1) {
          STATE.reconnectCountdown -= 1;
          updateConnectionUi();
        }
      }, 1000);

      reconnectTimer = setTimeout(() => {
        STATE.reconnectAttempt += 1;
        ensureOnline({ forceDiscover: true, silent: true });
      }, sec * 1000);
    }

    async function syncLiveCatalogMetadata() {
      const jobs = [
        fetchWithTimeout(apiUrl('/api/promos'), { cache: 'no-store' }, 5000).then((r) => r.ok ? r.json() : null).then((d) => { if (d?.promos?.length) STATE.promos = d.promos; }),
        fetchWithTimeout(apiUrl('/api/butchery'), { cache: 'no-store' }, 6000).then((r) => r.ok ? r.json() : null).then((d) => { if (d?.cuts) STATE.butchery = d; }),
        fetchWithTimeout(apiUrl('/api/basket/rosario'), { cache: 'no-store' }, 5000).then((r) => r.ok ? r.json() : null).then((d) => { if (d?.latest) STATE.basket = d; }),
        fetchWithTimeout(apiUrl('/api/sources/legal'), { cache: 'no-store' }, 5000).then((r) => r.ok ? r.json() : null).then((d) => { if (d?.sources) STATE.legal = d; }),
        fetchWithTimeout(apiUrl('/api/sepa/status'), { cache: 'no-store' }, 5000).then((r) => r.ok ? r.json() : null).then((d) => { if (d?.sync) STATE.sepa = d; }),
      ];
      await Promise.allSettled(jobs);
      markLiveSynced();
      render();
    }

    async function ensureOnline(opts) {
      if (probeInFlight) return probeInFlight;
      const options = opts || {};
      const wasOffline = !STATE.apiLive;
      STATE.apiReconnecting = true;
      updateConnectionUi();

      probeInFlight = (async () => {
        try {
          let hit = null;
          const probeMs = isPublicWebOrigin() ? 8000 : 2600;
          // 1. Try active apiBase / same-origin first (fast path)
          try {
            hit = await probeServer(STATE.apiBase, probeMs);
          } catch (_e) {
            // 2. Auto-discover any reachable backend (same-origin, localhost, Wi-Fi LAN IP when local)
            if (options.forceDiscover !== false) {
              const others = buildCandidateList().filter((c) => c !== (STATE.apiBase || '').replace(/\\/$/, ''));
              if (others.length) {
                hit = await probeFirstAvailable(others, probeMs);
              }
            }
          }

          if (hit) {
            clearReconnectTimers();
            const dbChanged = hit.data.last_db_price_update && STATE.apiLastDbUpdate && hit.data.last_db_price_update !== STATE.apiLastDbUpdate;
            STATE.apiBase = hit.base;
            STATE.apiLive = true;
            STATE.apiReconnecting = false;
            STATE.apiLatencyMs = hit.latencyMs;
            STATE.apiLastDbUpdate = hit.data.last_db_price_update || STATE.apiLastDbUpdate;
            STATE.reconnectAttempt = 0;
            STATE.lastDisconnectReason = '';
            try { localStorage.setItem(STORAGE.api, STATE.apiBase); } catch (_e) {}
            updateConnectionUi();

            if (wasOffline || dbChanged) {
              syncLiveCatalogMetadata();
              if (wasOffline && STATE.autoLive && STATE.query.length >= 2) {
                doSearch(STATE.query, false);
              }
              if (wasOffline && !options.boot && !options.silent) {
                showToast('Conexión en vivo restablecida (' + hit.latencyMs + 'ms)');
              }
            }
            return true;
          }
        } catch (_err) {}

        const offlineHint = typeof navigator !== 'undefined' && navigator.onLine === false
          ? 'Tu dispositivo está sin red Wi-Fi / datos'
          : isPublicWebOrigin()
            ? 'Despertando servidor en la nube (en plan gratuito puede demorar unos segundos)'
            : 'No se encontró el servidor backend activo';
        scheduleReconnect(offlineHint);
        return false;
      })().finally(() => {
        probeInFlight = null;
      });

      return probeInFlight;
    }

    function checkApiHealth() {
      return ensureOnline({ forceDiscover: true });
    }

    function offlineSearch(q) {
      const tokens = stripAcc(q).split(/\\s+/).filter((t) => t.length >= 2);
      const all = [...STATE.localCsvProducts, ...SNAPSHOT.grocery_products, ...(STATE.butchery?.cuts || [])];
      if (!tokens.length) return SNAPSHOT.grocery_products.slice(0, 24);
      const syns = { birra: 'cerveza', asucar: 'azucar', gaseosa: 'coca', fideo: 'fideos', yerva: 'yerba', lavandina: 'ayudin' };
      const expanded = tokens.map((t) => syns[t] || t);
      return all.filter((p) => {
        const hay = stripAcc((p.display_name || '') + ' ' + (p.brand || '') + ' ' + (p.ean || '') + ' ' + (p.offers || []).map((o) => o.store_name).join(' '));
        return expanded.every((t) => hay.includes(t));
      });
    }

    function stopActiveStream() {
      if (activeEventSource) {
        try { activeEventSource.close(); } catch (_e) {}
        activeEventSource = null;
      }
    }

    async function fetchSearchRest(clean, forceRefresh) {
      const url = apiUrl('/api/search?q=' + encodeURIComponent(clean) + (forceRefresh ? '&refresh=true' : ''));
      const r = await fetchWithTimeout(url, null, 30000);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      STATE.searchResults = d.results || [];
      STATE.searchMeta = {
        cached: Boolean(d.cached),
        updated_at: d.cached_at || new Date().toISOString(),
        statuses: d.adapter_statuses || [],
      };
      STATE.loadingSearch = false;
      STATE.streamingProgress = null;
      markLiveSynced();
      render();
    }

    async function doSearch(term, forceRefresh) {
      stopActiveStream();
      const clean = String(term !== undefined ? term : STATE.query).trim();
      STATE.query = clean;
      STATE.showAc = false;
      if (clean.length < 2) {
        STATE.searchResults = SNAPSHOT.grocery_products.slice(0, 24);
        STATE.loadingSearch = false;
        STATE.streamingProgress = null;
        render();
        return;
      }

      if (!STATE.apiLive) {
        const recovered = await ensureOnline({ forceDiscover: true, silent: true });
        if (!recovered) {
          STATE.searchResults = offlineSearch(clean);
          STATE.searchMeta = { cached: true, updated_at: SNAPSHOT.generated_at, statuses: [] };
          STATE.loadingSearch = false;
          render();
          return;
        }
      }

      STATE.loadingSearch = true;
      STATE.streamingProgress = { completed: 0, total: 10, statuses: [] };
      render();

      // Progressive live streaming via SSE (shows each Rosario store the millisecond it answers!)
      if (typeof EventSource !== 'undefined') {
        const streamUrl = apiUrl('/api/search/stream?q=' + encodeURIComponent(clean) + (forceRefresh ? '&refresh=true' : ''));
        let receivedDone = false;
        try {
          const es = new EventSource(streamUrl);
          activeEventSource = es;

          es.addEventListener('start', (evt) => {
            try {
              const d = JSON.parse(evt.data);
              STATE.streamingProgress = { completed: 0, total: d.total_sources || 10, statuses: [] };
              updateSearchResultsHost();
            } catch (_e) {}
          });

          es.addEventListener('chunk', (evt) => {
            try {
              const d = JSON.parse(evt.data);
              if (Array.isArray(d.results)) STATE.searchResults = d.results;
              STATE.streamingProgress = {
                completed: d.completed_sources || 0,
                total: d.total_sources || 10,
                statuses: d.adapter_statuses || [],
              };
              STATE.searchMeta = {
                cached: false,
                updated_at: new Date().toISOString(),
                statuses: d.adapter_statuses || [],
              };
              updateSearchResultsHost();
            } catch (_e) {}
          });

          es.addEventListener('done', (evt) => {
            receivedDone = true;
            stopActiveStream();
            try {
              const d = JSON.parse(evt.data);
              STATE.searchResults = d.results || [];
              STATE.searchMeta = {
                cached: Boolean(d.cached),
                updated_at: d.cached_at || new Date().toISOString(),
                statuses: d.adapter_statuses || [],
              };
            } catch (_e) {}
            STATE.loadingSearch = false;
            STATE.streamingProgress = null;
            markLiveSynced();
            updateSearchResultsHost();
            announce('Búsqueda completada: ' + STATE.searchResults.length + ' productos comparados.');
          });

          es.onerror = () => {
            if (receivedDone) return;
            stopActiveStream();
            // Seamless fallback to REST /api/search; if server dropped, trigger auto-reconnect immediately
            fetchSearchRest(clean, forceRefresh).catch(() => {
              STATE.searchResults = offlineSearch(clean);
              STATE.loadingSearch = false;
              STATE.streamingProgress = null;
              scheduleReconnect('Se perdió la conexión durante la búsqueda en vivo');
              render();
            });
          };
          return;
        } catch (_e) {
          stopActiveStream();
        }
      }

      try {
        await fetchSearchRest(clean, forceRefresh);
      } catch (_e) {
        STATE.searchResults = offlineSearch(clean);
        STATE.loadingSearch = false;
        STATE.streamingProgress = null;
        render();
      }
    }

    async function requoteCartLive(silent) {
      if (!STATE.cart.length) return;
      if (!STATE.apiLive) {
        const ok = await ensureOnline({ forceDiscover: true, silent: true });
        if (!ok) {
          if (!silent) { showToast('Conectá el servidor para re-cotizar en vivo'); openApiModal(); }
          return;
        }
      }
      if (STATE.requotingCart) return;
      STATE.requotingCart = true;
      render();
      if (document.getElementById('cart-modal').classList.contains('open')) renderCartModal();
      try {
        const r = await fetchWithTimeout(apiUrl('/api/cart/requote'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: STATE.cart, forceRefresh: true }),
        }, 25000);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const d = await r.json();
        if (Array.isArray(d.items) && d.items.length) {
          STATE.cart = d.items.map((x) => ({ product: x.product, qty: x.qty }));
          persistCart();
          STATE.lastRequoteSummary = {
            updated_at: d.updated_at,
            delta_amount: d.delta_amount,
            delta_pct: d.delta_pct,
            refreshed_count: d.refreshed_count,
          };
          markLiveSynced();
          if (!silent) {
            const deltaTxt = d.delta_amount === 0
              ? 'sin cambios de precio'
              : (d.delta_amount > 0 ? 'subió +' + fmtArs(d.delta_amount) : 'bajó -' + fmtArs(Math.abs(d.delta_amount)));
            showToast('Changuito actualizado en vivo (' + d.refreshed_count + ' ítems · ' + deltaTxt + ')');
          }
        }
      } catch (e) {
        if (!silent) showToast('No se pudo re-cotizar: ' + e.message);
      } finally {
        STATE.requotingCart = false;
        render();
        if (document.getElementById('cart-modal').classList.contains('open')) renderCartModal();
      }
    }

    // ==================== CART, PROMOS & SHARE OPERATIONS ====================
    function persistCart() { saveJson(STORAGE.cart, STATE.cart); updateNavBadges(); }

    function addToCart(productId, source) {
      let prod = null;
      if (source === 'butchery') prod = (STATE.butchery?.cuts || []).find((c) => c.id === productId);
      else if (source === 'basket') {
        const bi = (STATE.basket?.latest?.items || []).find((x) => x.product_snapshot?.id === productId);
        prod = bi?.product_snapshot;
      } else {
        prod = STATE.searchResults.find((p) => p.id === productId) || SNAPSHOT.grocery_products.find((p) => p.id === productId) || STATE.localCsvProducts.find((p) => p.id === productId);
      }
      if (!prod) return;
      const ex = STATE.cart.find((i) => i.product.id === prod.id);
      if (ex) ex.qty += 1;
      else STATE.cart.push({ product: prod, qty: 1 });
      persistCart();
      showToast('+1 ' + prod.display_name);
      render();
    }

    function updateQty(productId, nextQty) {
      if (nextQty <= 0) STATE.cart = STATE.cart.filter((i) => i.product.id !== productId);
      else STATE.cart = STATE.cart.map((i) => (i.product.id === productId ? { ...i, qty: nextQty } : i));
      persistCart();
      render();
      if (document.getElementById('cart-modal').classList.contains('open')) renderCartModal();
    }

    function addAsadoPack() {
      const keys = ['vacuno_asado', 'vacuno_vacio', 'chorizo_fresco', 'morcilla'];
      let added = 0;
      for (const k of keys) {
        const cut = (STATE.butchery?.cuts || []).find((c) => c.cut_key === k);
        if (cut && !STATE.cart.some((i) => i.product.id === cut.id)) {
          STATE.cart.push({ product: cut, qty: 1 });
          added++;
        }
      }
      persistCart();
      showToast(added ? 'Asado cargado (' + added + ' cortes)' : 'Cortes de asado ya en tu lista');
      STATE.tab = 'calculator';
      STATE.calcMobSection = 'totals';
      render();
    }

    async function shareOrCopyWhatsApp() {
      if (!STATE.cart.length) return;
      const a = computeAnalytics();
      const lines = ['🛒 *Mi Compra · Precios Rosario*', ''];
      STATE.cart.forEach((c) => lines.push('• ' + c.qty + 'x ' + c.product.display_name + ' (' + c.product.measure_label + ')'));
      if (a.smartSplit) {
        lines.push('', '✨ *Compra Inteligente:* ' + fmtArs(a.smartSplit.total) + ' (ahorrás ' + fmtArs(a.smartSavings) + ')');
        a.smartSplit.stops.forEach((st) => lines.push('  - ' + st.store_name + ': ' + fmtArs(st.net)));
      }
      lines.push('', '_Precios orientativos sujetos a confirmación en tienda._');
      const text = lines.join('\\n');

      // 1. Native Mobile Share Sheet (works over HTTP LAN & opens WhatsApp directly!)
      if (navigator.share) {
        try {
          await navigator.share({ title: 'Mi Compra · Precios Rosario', text });
          return;
        } catch (_e) {}
      }
      // 2. Modern Clipboard API (HTTPS / localhost)
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          showToast('Resumen copiado para WhatsApp');
          return;
        } catch (_e) {}
      }
      // 3. Universal fallback for HTTP Wi-Fi LAN origins
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToast('Resumen copiado para WhatsApp');
      } catch (_e) {
        showToast('No se pudo copiar automáticamente');
      }
    }

    async function runLiveButcheryImport() {
      if (!STATE.apiLive) {
        const ok = await ensureOnline({ forceDiscover: true, silent: true });
        if (!ok) { showToast('Conectá el servidor backend para importar en vivo'); openApiModal(); return; }
      }
      STATE.importingButchery = true;
      render();
      try {
        const r = await fetchWithTimeout(apiUrl('/api/butchery/import'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, 60000);
        const d = await r.json();
        if (d.catalog) STATE.butchery = d.catalog;
        markLiveSynced();
        showToast('Carnicería actualizada en vivo: ' + (d.total_items || 0) + ' precios en ' + (d.stores_ok || 0) + ' comercios');
      } catch (e) {
        showToast('Error al importar Carnicería: ' + e.message);
      } finally {
        STATE.importingButchery = false;
        render();
      }
    }

    // ==================== RFC-4180 CSV PARSER ====================
    function parseCsvLine(line, delim) {
      const out = [];
      let cur = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
          else inQuotes = !inQuotes;
        } else if (ch === delim && !inQuotes) {
          out.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      out.push(cur.trim());
      return out;
    }

    function parseArNumber(raw) {
      const s = String(raw || '').replace(/[$\\s]/g, '');
      if (!s) return NaN;
      // Handle both 4.850,50 (AR) and 4850.50 (US)
      if (s.includes(',') && s.includes('.')) {
        return s.lastIndexOf(',') > s.lastIndexOf('.')
          ? parseFloat(s.replace(/\\./g, '').replace(',', '.'))
          : parseFloat(s.replace(/,/g, ''));
      }
      if (s.includes(',')) return parseFloat(s.replace(',', '.'));
      if (/^\\d{1,3}(\\.\\d{3})+$/.test(s)) return parseFloat(s.replace(/\\./g, ''));
      return parseFloat(s);
    }

    function importLocalCsv() {
      const file = document.getElementById('csv-file-input').files?.[0];
      const storeName = document.getElementById('csv-store-name').value.trim() || 'Distribuidora Rosario';
      if (!file) { showToast('Elegí un archivo .csv primero'); return; }
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result || '').replace(/^\\uFEFF/, '');
        const lines = text.split(/\\r?\\n/).filter((l) => l.trim());
        if (lines.length < 2) { showToast('El archivo CSV está vacío'); return; }
        const delim = (lines[0].match(/;/g) || []).length > (lines[0].match(/,/g) || []).length ? ';' : ',';
        const headers = parseCsvLine(lines[0], delim).map((h) => stripAcc(h).replace(/[^a-z0-9]/g, ''));
        const iName = headers.findIndex((h) => /nombre|producto|descripcion|articulo/.test(h));
        const iPrice = headers.findIndex((h) => /precio|importe|valor/.test(h));
        const iQty = headers.findIndex((h) => /bulto|cant|pack/.test(h));
        const iEan = headers.findIndex((h) => /ean|codigo|barcode/.test(h));
        if (iName < 0 || iPrice < 0) { showToast('Faltan columnas Nombre y Precio'); return; }
        const imported = [];
        for (let i = 1; i < lines.length; i++) {
          const cols = parseCsvLine(lines[i], delim);
          const rawName = (cols[iName] || '').replace(/^[=+\\-@\\t\\r]+/, '').trim();
          const rawPrice = parseArNumber(cols[iPrice]);
          const qty = iQty >= 0 ? Math.max(1, parseInt(cols[iQty], 10) || 1) : 1;
          if (!rawName || !Number.isFinite(rawPrice) || rawPrice <= 0) continue;
          const unitP = Math.round(rawPrice / qty);
          imported.push({
            id: 'csv-' + i + '-' + Date.now(),
            ean: iEan >= 0 ? (cols[iEan] || '').replace(/[^0-9]/g, '') || null : null,
            display_name: rawName,
            normalized_name: stripAcc(rawName),
            brand: '',
            image_url: '',
            measure_label: qty > 1 ? 'x ' + qty + ' u (bulto)' : '1 u',
            best_price: unitP,
            best_unit_price: unitP,
            unit_price_label: '$/u',
            best_store_name: storeName,
            max_price: unitP,
            savings_amount: 0,
            savings_pct: 0,
            offers: [{
              store_id: 'csv-' + storeName, store_name: storeName, store_type: 'distribuidora',
              adapter_type: 'distributor_file', price: unitP, unit_price: unitP, unit_price_label: '$/u',
              promo_text: qty > 1 ? 'Bulto x' + qty + ' (' + fmtArs(rawPrice) + ')' : 'Lista CSV usuario',
              in_stock: true, is_best_price: true, is_fallback: false, is_outlier: false,
              updated_at: new Date().toISOString(),
            }],
          });
        }
        STATE.localCsvProducts = imported;
        saveJson(STORAGE.localCsv, imported);
        showToast('Importados ' + imported.length + ' ítems de ' + storeName);
        closeApiModal();
        doSearch(STATE.query, false);
      };
      reader.readAsText(file, 'UTF-8');
    }

    // ==================== MODALS & NAVIGATION ====================
    function syncModalBodyClass() {
      const anyOpen = ['cart-modal', 'scanner-modal', 'api-modal'].some((id) => {
        const el = document.getElementById(id);
        return el && el.classList.contains('open');
      });
      document.body.classList.toggle('modal-open', anyOpen);
    }
    function openCart() { renderCartModal(); document.getElementById('cart-modal').classList.add('open'); syncModalBodyClass(); }
    function closeCart() { document.getElementById('cart-modal').classList.remove('open'); syncModalBodyClass(); }
    function openApiModal() {
      document.getElementById('api-url-input').value = STATE.apiBase;
      document.getElementById('auto-live-chk').checked = STATE.autoLive;
      const candHost = document.getElementById('api-candidates-host');
      if (candHost) {
        const cands = buildCandidateList();
        candHost.innerHTML = cands.map((c) =>
          '<button type="button" class="chip ' + (STATE.apiBase === c ? 'active' : '') + '" style="min-height:28px;padding:3px 9px;font-size:10.5px;" data-act="pick-api" data-val="' + esc(c) + '">' +
            esc(c || 'Mismo origen (auto)') +
          '</button>'
        ).join('');
      }
      document.getElementById('api-test-msg').textContent = STATE.apiLive
        ? '✓ Online en vivo (' + (STATE.apiBase || location.origin) + (STATE.apiLatencyMs ? ' · ' + STATE.apiLatencyMs + 'ms' : '') + '). Heartbeat 30s + SSE activos.'
        : '⚠ Reintentando conexión automática en ' + Math.max(1, STATE.reconnectCountdown) + 's. Verificá que el backend esté corriendo o pegá tu URL pública.';
      document.getElementById('api-modal').classList.add('open');
      syncModalBodyClass();
    }
    function closeApiModal() { document.getElementById('api-modal').classList.remove('open'); syncModalBodyClass(); }

    function setTab(tab) {
      STATE.tab = tab;
      if (window.scrollTo) window.scrollTo({ top: 0, behavior: 'smooth' });
      render();
    }

    function updateNavBadges() {
      const units = STATE.cart.reduce((a, i) => a + i.qty, 0);
      const hc = document.getElementById('header-cart-count');
      if (hc) { hc.style.display = units > 0 ? 'inline-flex' : 'none'; hc.textContent = units; }
      const rc = document.getElementById('rail-cart-btn');
      if (rc) rc.innerHTML = ICONS.cart + '<span>' + (units > 0 ? 'Lista (' + units + ')' : 'Lista') + '</span>';

      const tabs = [
        { id: 'search', label: 'Buscar', cls: '', icon: ICONS.search },
        { id: 'butchery', label: 'Carnes', cls: 'rose', icon: ICONS.butchery },
        { id: 'calculator', label: 'Compra', cls: 'emerald', badge: units, icon: ICONS.calculator },
        { id: 'basket', label: 'Canasta', cls: 'sky', icon: ICONS.basket },
        { id: 'legal', label: 'Legal/URLs', cls: 'indigo', icon: ICONS.legal },
      ];

      document.getElementById('desktop-nav').innerHTML = tabs.map((t) =>
        '<button type="button" class="nav-btn ' + (STATE.tab === t.id ? 'active ' + t.cls : '') + '" data-act="tab" data-val="' + t.id + '"' + (STATE.tab === t.id ? ' aria-current="page"' : '') + '>' +
        t.icon + '<span>' + t.label + '</span>' +
        (t.badge ? '<span class="badge-count" style="background:' + (STATE.tab === t.id ? 'rgba(255,255,255,.25)' : '#059669') + '">' + t.badge + '</span>' : '') +
        '</button>'
      ).join('');

      document.getElementById('tablet-nav').innerHTML = tabs.map((t) =>
        '<button type="button" class="rail-btn ' + (STATE.tab === t.id ? 'active ' + t.cls : '') + '" data-act="tab" data-val="' + t.id + '"' + (STATE.tab === t.id ? ' aria-current="page"' : '') + '>' +
        t.icon + '<span>' + t.label + '</span>' +
        (t.badge ? '<span class="mob-badge" style="top:3px;right:8px;">' + t.badge + '</span>' : '') +
        '</button>'
      ).join('');

      document.getElementById('mobile-nav').innerHTML = tabs.map((t) =>
        '<button type="button" class="mob-tab ' + (STATE.tab === t.id ? 'active ' + t.cls : '') + '" data-act="tab" data-val="' + t.id + '"' + (STATE.tab === t.id ? ' aria-current="page"' : '') + '>' +
        t.icon + '<span>' + (t.id === 'legal' ? 'Legal' : t.label) + '</span>' +
        (t.badge ? '<span class="mob-badge">' + t.badge + '</span>' : '') +
        '</button>'
      ).join('');
    }

    // ==================== RENDERERS (ZERO INLINE JS HANDLERS) ====================
    function renderProductCard(prod, source) {
      const inCart = STATE.cart.find((i) => i.product.id === prod.id);
      const qty = inCart ? inCart.qty : 0;
      const offers = prod.offers || [];
      const best = offers.find((o) => o.is_best_price) || offers[0];
      const unitLabel = source === 'butchery' ? '/kg' : (best?.unit_price ? ' ' + best.unit_price_label : '');
      const imgUrl = safeHttpUrl(prod.image_url);

      return '<article class="card">' +
        '<div class="card-head">' +
          '<div class="thumb">' +
            (imgUrl ? '<img src="' + esc(imgUrl) + '" loading="lazy" alt="' + esc(prod.display_name) + '" data-hide-on-err="1">' : '<span style="font-size:22px;color:var(--muted);">' + (source === 'butchery' ? ICONS.butchery : ICONS.search) + '</span>') +
            (prod.savings_pct >= 5 && offers.length > 1 ? '<span class="sav-tag">-' + prod.savings_pct + '%</span>' : '') +
          '</div>' +
          '<div style="flex:1;min-width:0;">' +
            '<div class="meta-row">' +
              (prod.brand ? '<span class="tag">' + esc(prod.brand) + '</span>' : '') +
              '<span class="tag sky">' + esc(prod.measure_label || '1 u') + '</span>' +
              (source === 'butchery' ? '<span class="tag rose">Carnicería $/kg</span>' : '') +
              (prod.ean ? '<span class="tag">EAN ' + esc(prod.ean) + '</span>' : '') +
            '</div>' +
            '<h3 class="prod-title">' + esc(prod.display_name) + '</h3>' +
            (best ? '<div class="best-box"><div><div class="best-label">Mejor Precio · ' + esc(best.store_name) + '</div><div><span class="best-price">' + fmtArs(best.price) + (source === 'butchery' ? '<span style="font-size:12px;">/kg</span>' : '') + '</span>' +
              (source !== 'butchery' && best.unit_price ? '<span class="best-unit">' + fmtArs(best.unit_price) + unitLabel + '</span>' : '') +
            '</div></div>' +
            (prod.savings_amount > 0 && offers.length > 1 ? '<span class="tag emerald" style="background:#059669;color:#fff;border-color:#059669;">Ahorrás ' + fmtArs(prod.savings_amount) + '</span>' : '') +
            '</div>' : '') +
          '</div>' +
        '</div>' +
        '<ul class="offers-list">' +
          offers.slice(0, 8).map((o) => {
            const bd = getBadge(o);
            const extUrl = safeHttpUrl(o.product_url);
            return '<li class="offer-row" style="' + (!o.in_stock ? 'opacity:.55;' : '') + '">' +
              '<div style="min-width:0;flex:1;">' +
                '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:5px;">' +
                  '<span class="offer-store ' + (o.is_best_price ? 'best' : '') + '">' + esc(o.store_name) + '</span>' +
                  '<span class="tag ' + bd.cls + '">' + bd.label + '</span>' +
                  (o.is_best_price ? '<span class="tag emerald">Mejor</span>' : '') +
                  (o.source_type === 'sepa' && !o.is_fallback ? '<span class="tag indigo" title="Precio oficial diario SEPA / Precios Claros">SEPA Oficial</span>' : (!o.is_fallback ? '<span class="tag emerald" title="Dato real consultado al comercio">● En vivo</span>' : '<span class="tag" title="Precio referencial porque el sitio no respondió o exige login">Ref.</span>')) +
                  (o.is_outlier ? '<span class="tag amber">Verificar</span>' : '') +
                  (extUrl ? '<a href="' + esc(extUrl) + '" target="_blank" rel="noopener noreferrer nofollow" style="font-size:11px;color:var(--sky);font-weight:800;" title="Verificar en sitio oficial del comercio">Ver ↗</a>' : '') +
                '</div>' +
                (o.raw_name && source === 'butchery' ? '<div class="offer-sub">' + esc(o.raw_name) + '</div>' : '') +
                (o.promo_text ? '<div style="font-size:10.5px;font-weight:700;color:var(--amber);">Promo: ' + esc(o.promo_text) + '</div>' : '') +
              '</div>' +
              '<div class="offer-price ' + (o.is_best_price ? 'best' : '') + '">' +
                fmtArs(o.price) + (source === 'butchery' ? '<span style="font-size:10px;color:var(--muted);">/kg</span>' : '') +
                (source !== 'butchery' && o.unit_price ? '<div style="font-size:10px;font-weight:600;color:var(--muted);">' + fmtArs(o.unit_price) + ' ' + esc(o.unit_price_label || '') + '</div>' : '') +
              '</div>' +
            '</li>';
          }).join('') +
        '</ul>' +
        '<div class="card-foot">' +
          '<span style="font-size:11px;color:var(--muted);font-weight:600;">' + offers.length + (offers.length === 1 ? ' comercio' : ' comercios') + '</span>' +
          (qty > 0
            ? '<div class="stepper"><button type="button" class="step-btn" data-act="qty" data-id="' + esc(prod.id) + '" data-val="' + (qty - 1) + '" aria-label="Quitar uno">−</button><span class="step-val">' + qty + (source === 'butchery' ? ' kg' : '') + '</span><button type="button" class="step-btn plus" data-act="qty" data-id="' + esc(prod.id) + '" data-val="' + (qty + 1) + '" aria-label="Sumar uno">+</button></div>'
            : '<button type="button" class="btn-dark" data-act="add" data-id="' + esc(prod.id) + '" data-src="' + source + '">+ Sumar' + (source === 'butchery' ? ' 1 kg' : '') + '</button>') +
        '</div>' +
      '</article>';
    }

    function renderAutocompleteHtml() {
      if (!STATE.showAc || !STATE.autocomplete.length) return '';
      return '<div class="autocomplete-drop" role="listbox">' + STATE.autocomplete.map((s) =>
        '<button type="button" class="ac-item" data-act="pick-ac" data-val="' + esc(s.label) + '"><span><strong>' + esc(s.label) + '</strong></span><span style="color:var(--emerald-dark);font-weight:800;">' + (s.best_price ? fmtArs(s.best_price) : '') + '</span></button>'
      ).join('') + '</div>';
    }

    function renderLiveStripHtml() {
      const prog = STATE.streamingProgress;
      const statuses = (prog && prog.statuses.length ? prog.statuses : STATE.searchMeta.statuses) || [];
      const pct = prog && prog.total > 0 ? Math.min(100, Math.round((prog.completed / prog.total) * 100)) : 100;
      const liveCount = statuses.filter((s) => s.status === 'live' || s.status === 'ok').length;

      return '<div class="live-strip">' +
        '<div class="live-strip-top">' +
          '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
            (STATE.loadingSearch
              ? '<span class="tag emerald"><span class="dot pulse"></span> Consultando comercios en vivo (' + (prog?.completed || 0) + '/' + (prog?.total || 10) + ')...</span>'
              : STATE.apiLive
                ? '<span class="tag emerald">● Precios en vivo · ' + fmtRelTime(STATE.searchMeta.updated_at) + '</span>' +
                  (liveCount > 0 ? '<span class="tag sky">' + liveCount + ' tiendas en vivo</span>' : '')
                : '<span class="tag amber">Modo offline · Snapshot ' + fmtRelTime(SNAPSHOT.generated_at) + '</span>') +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:6px;">' +
            (STATE.apiLive
              ? '<button type="button" class="btn-outline" style="min-height:30px;padding:4px 10px;font-size:11px;" data-act="force-search">↻ Actualizar precios ahora</button>'
              : '<button type="button" class="btn-outline" style="min-height:30px;padding:4px 10px;font-size:11px;" data-act="open-api">Conectar en vivo</button>') +
            '<button type="button" class="btn-outline" style="min-height:30px;padding:4px 10px;font-size:11px;" data-act="tab" data-val="legal">Fuentes y Legal</button>' +
          '</div>' +
        '</div>' +
        (STATE.loadingSearch ? '<div class="progress-track"><div class="progress-fill" style="width:' + Math.max(12, pct) + '%;"></div></div>' : '') +
        (statuses.length
          ? '<div class="store-health-rail">' + statuses.map((st) => {
              const isLive = (st.status === 'live' || st.status === 'ok') && !st.is_fallback;
              const isAuth = String(st.message || '').toLowerCase().includes('login');
              return '<span class="health-pill ' + (isLive ? 'ok' : isAuth ? 'warn' : '') + '" title="' + esc(st.message || '') + '">' +
                esc(st.store_name) + (isLive ? ' ✓' + (st.elapsed_ms ? ' ' + st.elapsed_ms + 'ms' : '') : isAuth ? ' · Login respetado' : ' · Ref.') +
              '</span>';
            }).join('') + '</div>'
          : '') +
      '</div>';
    }

    function renderSearchResultsHtml() {
      let raw = STATE.searchResults;
      if (STATE.liveOnly) {
        raw = raw.map((p) => {
          const real = (p.offers || []).filter((o) => !o.is_fallback);
          if (!real.length) return null;
          real.sort((a, b) => a.price - b.price);
          const maxP = real[real.length - 1].price;
          const sav = Math.max(0, Math.round(maxP - real[0].price));
          const savPct = maxP > 0 ? Math.round((sav / maxP) * 100) : 0;
          return {
            ...p,
            offers: real.map((o, i) => ({ ...o, is_best_price: i === 0 })),
            best_price: real[0].price,
            best_unit_price: real[0].unit_price,
            best_store_name: real[0].store_name,
            max_price: maxP,
            savings_amount: sav,
            savings_pct: savPct,
          };
        }).filter(Boolean);
      }
      const counts = { all: raw.length, rosarinos: 0, cadenas: 0, mayoristas: 0 };
      raw.forEach((p) => {
        const bs = new Set((p.offers || []).map(getBucket));
        if (bs.has('rosarinos')) counts.rosarinos++;
        if (bs.has('cadenas')) counts.cadenas++;
        if (bs.has('mayoristas')) counts.mayoristas++;
      });

      let visible = raw;
      if (STATE.searchFilter !== 'all') {
        visible = raw.map((p) => {
          const matched = (p.offers || []).filter((o) => getBucket(o) === STATE.searchFilter);
          if (!matched.length) return null;
          matched.sort((a, b) => a.price - b.price);
          const maxP = matched[matched.length - 1].price;
          const sav = Math.max(0, Math.round(maxP - matched[0].price));
          return { ...p, offers: matched.map((o, i) => ({ ...o, is_best_price: i === 0 })), best_price: matched[0].price, best_store_name: matched[0].store_name, savings_amount: sav, savings_pct: maxP > 0 ? Math.round((sav / maxP) * 100) : 0 };
        }).filter(Boolean);
      }
      visible = [...visible].sort((a, b) => {
        if (STATE.searchSort === 'price_asc') return a.best_price - b.best_price;
        if (STATE.searchSort === 'unit_asc') return (a.best_unit_price || 1e9) - (b.best_unit_price || 1e9);
        if (STATE.searchSort === 'savings_desc') return (b.savings_pct || 0) - (a.savings_pct || 0);
        return (b.offers.length - a.offers.length) || (a.best_price - b.best_price);
      });

      const skeletons = '<div class="grid-2">' + [1, 2, 3, 4].map(() =>
        '<div class="skel-card"><div class="skel-bar" style="width:45%;"></div><div class="skel-bar" style="width:85%;height:18px;"></div><div class="skel-bar" style="width:100%;height:52px;"></div><div class="skel-bar" style="width:70%;"></div></div>'
      ).join('') + '</div>';

      return renderLiveStripHtml() +
        '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px;">' +
          '<div class="chip-rail" style="margin-top:0;">' +
            [['all','Todos'],['rosarinos','Rosarinos'],['cadenas','Cadenas'],['mayoristas','Mayoristas']].map(([id, lbl]) =>
              '<button type="button" class="chip ' + (STATE.searchFilter === id ? 'active' : '') + '" data-act="search-filter" data-val="' + id + '">' + lbl + ' <span class="chip-cnt">' + counts[id] + '</span></button>'
            ).join('') +
            '<button type="button" class="chip ' + (STATE.liveOnly ? 'active dark' : '') + '" data-act="toggle-live-only" title="Oculta precios Ref. y muestra solo comercios en vivo, SEPA Oficial y planillas cargadas">● Solo en vivo</button>' +
          '</div>' +
          '<select class="input-std" style="width:auto;min-width:170px;font-weight:700;" data-act="search-sort" aria-label="Ordenar resultados">' +
            '<option value="compare" ' + (STATE.searchSort==='compare'?'selected':'') + '>Más comercios</option>' +
            '<option value="price_asc" ' + (STATE.searchSort==='price_asc'?'selected':'') + '>Menor precio</option>' +
            '<option value="unit_asc" ' + (STATE.searchSort==='unit_asc'?'selected':'') + '>Menor $/kg o $/L</option>' +
            '<option value="savings_desc" ' + (STATE.searchSort==='savings_desc'?'selected':'') + '>Mayor ahorro %</option>' +
          '</select>' +
        '</div>' +
        (STATE.loadingSearch && !visible.length
          ? skeletons
          : visible.length
            ? '<div class="grid-2">' + visible.map((p) => renderProductCard(p, 'search')).join('') + '</div>'
            : '<div class="panel" style="text-align:center;padding:40px;"><div style="font-weight:800;margin-bottom:8px;">Sin resultados para ese filtro</div><button type="button" class="btn-emerald" data-act="search-filter" data-val="all">Ver todos los comercios</button></div>');
    }

    function updateSearchResultsHost() {
      const host = document.getElementById('search-results-host');
      if (host) host.innerHTML = renderSearchResultsHtml();
      else if (STATE.tab === 'search') render();
    }

    function renderSearchView() {
      const quickTerms = ['Playadito', 'Coca Cola 2.25', 'Aceite Natura', 'Fideos Matarazzo', 'Cerveza Quilmes', 'Asado', 'Fernet Branca'];
      return '<section class="hero"><div class="hero-inner">' +
        '<h2>Compará precios en <span class="grad">Rosario en vivo</span></h2>' +
        '<p>La Gallega, La Reina, Carrefour, Jumbo, Vea, ChangoMâs, Día, Imán, Tyna y distribuidoras locales · Streaming SSE en tiempo real con atribución directa.</p>' +
        '<form class="search-box" id="search-form" role="search">' +
          '<input id="q-inp" type="search" value="' + esc(STATE.query) + '" placeholder="Buscar yerba, coca, asado, aceite, birra o EAN..." autocomplete="off" aria-label="Buscar productos en Rosario" />' +
          '<button type="button" class="search-scan-btn" data-act="open-scanner" title="Escanear código de barras con cámara" aria-label="Escanear código de barras">' + ICONS.barcode + '<span class="search-scan-lbl">EAN</span></button>' +
          '<button type="submit" class="btn-emerald search-submit-btn">' + (STATE.loadingSearch ? 'En vivo...' : 'Comparar') + '</button>' +
          '<div id="ac-host">' + renderAutocompleteHtml() + '</div>' +
        '</form>' +
        '<div class="chip-rail center-sm">' +
          quickTerms.map((t) => '<button type="button" class="chip" data-act="quick-search" data-val="' + esc(t) + '">' + esc(t) + '</button>').join('') +
        '</div>' +
      '</div></section>' +
      '<div class="container" id="search-results-host">' + renderSearchResultsHtml() + '</div>';
    }

    function getFilteredButcheryCuts() {
      const b = STATE.butchery || { categories: [], category_counts: {}, stores_covered: [], cuts: [] };
      const cleanQ = stripAcc(STATE.butcheryQuery);
      let cuts = (b.cuts || []).filter((c) => STATE.butcheryCat === 'all' || c.category === STATE.butcheryCat);
      if (STATE.butcheryStore) {
        cuts = cuts.map((c) => {
          const mo = (c.offers || []).filter((o) => o.store_name === STATE.butcheryStore);
          return mo.length ? { ...c, offers: mo, best_price: mo[0].price, best_store_name: mo[0].store_name } : null;
        }).filter(Boolean);
      }
      if (cleanQ) {
        cuts = cuts.filter((c) => stripAcc(c.display_name + ' ' + (c.offers || []).map((o) => o.raw_name + ' ' + o.store_name).join(' ')).includes(cleanQ));
      }
      return [...cuts].sort((a, c2) => {
        if (STATE.butcherySort === 'price_asc') return a.best_price - c2.best_price;
        if (STATE.butcherySort === 'savings_desc') return c2.savings_pct - a.savings_pct;
        return (c2.offers.length - a.offers.length) || (a.best_price - c2.best_price);
      });
    }

    function renderButcheryGridHtml() {
      const cuts = getFilteredButcheryCuts();
      if (!cuts.length) {
        return '<div class="panel" style="text-align:center;padding:36px;"><div style="font-weight:800;margin-bottom:8px;">No hay cortes que coincidan con ese filtro</div><button type="button" class="btn-rose" data-act="reset-butchery">Ver todos los cortes</button></div>';
      }
      return '<div class="grid-2">' + cuts.map((c) => renderProductCard(c, 'butchery')).join('') + '</div>';
    }

    function renderButcheryView() {
      const b = STATE.butchery || { categories: [], category_counts: {}, stores_covered: [], cuts: [] };
      return '<div class="container">' +
        '<div class="section-banner rose">' +
          '<div>' +
            '<span class="tag rose">Carnicería Rosario · ' + (b.total_skus || 0) + ' precios $/kg · ' + fmtRelTime(b.last_imported_at) + '</span>' +
            '<h2>Vacuno, Pollo, Cerdo y Achuras por Kilo</h2>' +
            '<p>Precios reales importados en vivo de La Gallega, La Reina, Carrefour, Jumbo, Vea, ChangoMâs y Día.</p>' +
          '</div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
            '<button type="button" class="btn-rose" data-act="asado-pack">Armar Asado + Promos</button>' +
            '<button type="button" class="btn-dark" data-act="import-butchery">' + (STATE.importingButchery ? 'Importando en vivo...' : '↻ Actualizar en vivo') + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="chip-rail">' +
          '<button type="button" class="chip ' + (!STATE.butcheryStore ? 'active dark' : '') + '" data-act="butchery-store" data-val="">Todos (' + (b.stores_covered?.length || 0) + ')</button>' +
          (b.stores_covered || []).map((s) =>
            '<button type="button" class="chip ' + (STATE.butcheryStore === s.store_name ? 'active rose' : '') + '" data-act="butchery-store" data-val="' + esc(s.store_name) + '">' + esc(s.store_name) + ' <span class="chip-cnt">' + s.items_count + '</span></button>'
          ).join('') +
        '</div>' +
        '<div class="chip-rail">' +
          (b.categories || []).map((cat) =>
            '<button type="button" class="chip ' + (STATE.butcheryCat === cat.id ? 'active rose' : '') + '" data-act="butchery-cat" data-val="' + esc(cat.id) + '">' + esc(cat.label) + ' <span class="chip-cnt">' + (b.category_counts?.[cat.id] || 0) + '</span></button>'
          ).join('') +
        '</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:12px 0;">' +
          '<input id="butchery-q-inp" class="input-std" type="search" value="' + esc(STATE.butcheryQuery) + '" placeholder="Filtrar corte (asado, vacío, nalga, pechuga, bondiola...)" style="flex:1;min-width:200px;" aria-label="Filtrar cortes de carnicería" />' +
          '<select class="input-std" style="width:auto;min-width:165px;font-weight:700;" data-act="butchery-sort" aria-label="Ordenar cortes">' +
            '<option value="compare" ' + (STATE.butcherySort==='compare'?'selected':'') + '>Más comercios</option>' +
            '<option value="price_asc" ' + (STATE.butcherySort==='price_asc'?'selected':'') + '>Menor $/kg</option>' +
            '<option value="savings_desc" ' + (STATE.butcherySort==='savings_desc'?'selected':'') + '>Mayor ahorro %</option>' +
          '</select>' +
        '</div>' +
        '<div id="butchery-grid-host">' + renderButcheryGridHtml() + '</div>' +
      '</div>';
    }

    function renderCalculatorView() {
      const a = computeAnalytics();
      const bestDayDays = STATE.cart.length ? DAYS.filter((d) => d.id !== 'all').map((d) => {
        const r = computeAnalytics(d.id);
        return { ...d, total: r.smartSplit ? r.smartSplit.total : 0, bank: r.smartSplit ? r.smartSplit.bankTotal : 0 };
      }) : [];
      const minDayTotal = bestDayDays.length ? Math.min(...bestDayDays.map((x) => x.total)) : 0;
      const bestSingle = a.storeTotals.find((s) => s.is_complete) || a.storeTotals[0];
      const rq = STATE.lastRequoteSummary;

      return '<div class="container">' +
        '<div class="section-banner">' +
          '<div>' +
            '<span class="tag emerald">Calculadora Rosario · Góndola + Bancos</span>' +
            '<h2>Armá tu Compra y Sumá Descuentos</h2>' +
            '<p>Calcula promos 2da al 50% / 3x2, topes semanales y mensuales compartidos, tip de pago dividido y re-cotización en vivo.</p>' +
          '</div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
            '<button type="button" class="btn-emerald" data-act="asado-pack">Sumar Asado</button>' +
            (STATE.cart.length ? '<button type="button" class="btn-indigo" data-act="requote-cart">' + (STATE.requotingCart ? 'Re-cotizando...' : '↻ Re-cotizar en vivo') + '</button>' : '') +
            (STATE.cart.length ? '<button type="button" class="btn-outline" data-act="share-wa">Compartir WhatsApp</button>' : '') +
          '</div>' +
        '</div>' +

        (rq ? '<div class="alert-box emerald" style="margin:0 0 12px;">✓ Changuito re-cotizado en vivo (' + fmtRelTime(rq.updated_at) + ' · ' + rq.refreshed_count + ' ítems actualizados): ' +
          (rq.delta_amount === 0 ? '<strong>sin variación de precio</strong>.' : (rq.delta_amount > 0 ? '<strong>subió +' + fmtArs(rq.delta_amount) + ' (+' + rq.delta_pct + '%)</strong>.' : '<strong>bajó -' + fmtArs(Math.abs(rq.delta_amount)) + ' (' + rq.delta_pct + '%)</strong>.')) +
        '</div>' : '') +

        '<div class="calc-mob-tabs">' +
          '<button type="button" class="calc-tab-btn ' + (STATE.calcMobSection==='list'?'active':'') + '" data-act="calc-sec" data-val="list">1. Lista (' + STATE.cart.length + ')</button>' +
          '<button type="button" class="calc-tab-btn ' + (STATE.calcMobSection==='promos'?'active indigo':'') + '" data-act="calc-sec" data-val="promos">2. Promos (' + STATE.activePromos.length + ')</button>' +
          '<button type="button" class="calc-tab-btn ' + (STATE.calcMobSection==='totals'?'active emerald':'') + '" data-act="calc-sec" data-val="totals">' + (a.smartSplit ? '3. ' + fmtArs(a.smartSplit.total) : '3. Totales') + '</button>' +
        '</div>' +

        '<div class="calc-grid">' +
          '<div class="' + (STATE.calcMobSection === 'list' ? '' : 'hide-mobile') + '">' +
            '<div class="panel">' +
              '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
                '<h3 style="margin:0;">1. Tu Lista (' + STATE.cart.length + ')</h3>' +
                (STATE.cart.length ? '<button type="button" style="color:var(--rose);font-size:12px;font-weight:800;" data-act="clear-cart">Vaciar</button>' : '') +
              '</div>' +
              (!STATE.cart.length
                ? '<p class="muted" style="font-size:12.5px;text-align:center;padding:22px 10px;">Sumá productos desde <strong>Buscar</strong> o <strong>Carnes</strong>, o agregá un ítem manual abajo.</p>'
                : STATE.cart.map((c) =>
                    '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 0;border-bottom:1px solid var(--border);">' +
                      '<div style="min-width:0;flex:1;"><div style="font-size:13px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + esc(c.product.display_name) + '</div>' +
                      '<div style="font-size:11px;color:var(--muted);">' + esc(c.product.measure_label) + ' · Desde <strong style="color:var(--emerald-dark);">' + fmtArs(c.product.best_price) + '</strong></div></div>' +
                      '<div class="stepper"><button type="button" class="step-btn" data-act="qty" data-id="' + esc(c.product.id) + '" data-val="' + (c.qty - 1) + '">−</button><span class="step-val">' + c.qty + '</span><button type="button" class="step-btn plus" data-act="qty" data-id="' + esc(c.product.id) + '" data-val="' + (c.qty + 1) + '">+</button></div>' +
                    '</div>'
                  ).join('')) +
              '<form id="manual-item-form" style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);display:grid;gap:8px;">' +
                '<div style="font-size:11.5px;font-weight:800;color:var(--sky);">+ Agregar ítem manual (verdulería, panadería...)</div>' +
                '<input id="man-name" class="input-std" type="text" placeholder="Ej: Pan francés 1kg" required />' +
                '<div style="display:grid;grid-template-columns:1fr 90px;gap:6px;">' +
                  '<input id="man-price" class="input-std" type="number" min="1" placeholder="Precio ($)" required />' +
                  '<input id="man-qty" class="input-std" type="number" min="1" value="1" />' +
                '</div>' +
                '<button type="submit" class="btn-outline" style="width:100%;">Sumar ítem manual</button>' +
              '</form>' +
            '</div>' +
          '</div>' +

          '<div class="' + (STATE.calcMobSection !== 'list' ? '' : 'hide-mobile') + '">' +
            '<div class="' + (STATE.calcMobSection === 'promos' ? '' : 'hide-mobile') + '">' +
              '<div class="panel">' +
                '<h3>2. Promos Bancarias y Billeteras (' + STATE.promos.length + ')</h3>' +
                '<div class="chip-rail" style="margin:0 0 10px;padding:0;">' +
                  DAYS.map((d) => '<button type="button" class="chip ' + (STATE.selectedDay === d.id ? 'active indigo' : '') + '" data-act="set-day" data-val="' + d.id + '">' + d.short + '</button>').join('') +
                '</div>' +
                '<div class="promo-grid">' +
                  STATE.promos.map((p) => {
                    const sel = STATE.activePromos.includes(p.id);
                    const appliesDay = STATE.selectedDay === 'all' || !(p.days || []).length || p.days.includes(Number(STATE.selectedDay));
                    const ck = getCapKey(p);
                    const used = getUsedCap(p);
                    const rem = getRemainingCap(p);
                    const period = p.cap_period === 'weekly' ? 'semanal' : p.cap_period === 'per_tx' ? 'por compra' : 'mensual';
                    return '<div class="promo-card ' + (sel ? 'selected' : '') + (!appliesDay ? ' dim' : '') + '">' +
                      '<button type="button" style="width:100%;text-align:left;" data-act="toggle-promo" data-id="' + esc(p.id) + '">' +
                        '<div style="display:flex;justify-content:space-between;gap:6px;align-items:center;">' +
                          '<div><span class="tag indigo" style="background:#4f46e5;color:#fff;border-color:#4f46e5;">' + p.percent + '% OFF</span> <strong style="font-size:12px;">' + esc(p.bank_name) + '</strong></div>' +
                          '<span style="font-weight:900;color:var(--indigo);">' + (sel ? '✓' : '○') + '</span>' +
                        '</div>' +
                        '<div style="font-size:11.5px;font-weight:700;margin-top:4px;">' + esc(p.title) + '</div>' +
                        '<div style="font-size:10px;color:var(--muted);margin-top:3px;">' + (p.cap ? 'Tope ' + fmtArs(p.cap) + '/' + period : 'Sin tope') + (p.cap_group_id ? ' · Tope compartido' : '') + '</div>' +
                      '</button>' +
                      (sel && p.cap && ck
                        ? '<div style="margin-top:7px;padding-top:7px;border-top:1px solid var(--indigo-border);display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:10.5px;">' +
                            '<span>Disp: <strong style="color:' + (rem <= 0 ? 'var(--rose)' : 'var(--emerald-dark)') + '">' + fmtArs(rem) + '</strong></span>' +
                            '<label style="display:flex;align-items:center;gap:4px;">Usado: <input type="number" min="0" step="500" value="' + (used || '') + '" placeholder="0" data-act="cap-used" data-id="' + esc(ck) + '" style="width:72px;border:1px solid var(--border-strong);background:var(--surface);color:var(--text);border-radius:6px;padding:3px 5px;font-size:11px;text-align:right;" /></label>' +
                          '</div>'
                        : '') +
                    '</div>';
                  }).join('') +
                '</div>' +
              '</div>' +
              (bestDayDays.length
                ? '<div class="panel"><h3>¿Qué día conviene comprar?</h3><div class="days-grid">' +
                    bestDayDays.map((d) =>
                      '<button type="button" class="day-card ' + (d.total === minDayTotal ? 'best' : '') + (STATE.selectedDay === d.id ? ' active' : '') + '" data-act="set-day" data-val="' + d.id + '">' +
                        '<span style="font-size:11px;font-weight:800;">' + d.short + (d.total === minDayTotal ? ' ★' : '') + '</span>' +
                        '<span style="font-size:13px;font-weight:900;color:' + (d.total === minDayTotal ? 'var(--emerald-dark)' : 'var(--text)') + ';">' + fmtArs(d.total) + '</span>' +
                        (d.bank > 0 ? '<span style="font-size:9.5px;font-weight:700;color:var(--indigo);">-' + fmtArs(d.bank) + ' bco</span>' : '') +
                      '</button>'
                    ).join('') +
                  '</div></div>'
                : '') +
            '</div>' +

            '<div class="' + (STATE.calcMobSection === 'totals' ? '' : 'hide-mobile') + '">' +
              '<div class="panel">' +
                '<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;">' +
                  '<h3 style="margin:0;">3. Suma Total por Comercio</h3>' +
                  '<div style="display:flex;gap:4px;background:var(--surface-2);padding:3px;border-radius:10px;">' +
                    '<button type="button" class="nav-btn ' + (STATE.totalsView==='by_store'?'active':'') + '" data-act="totals-view" data-val="by_store">Por Comercio</button>' +
                    '<button type="button" class="nav-btn ' + (STATE.totalsView==='smart'?'active emerald':'') + '" data-act="totals-view" data-val="smart">Inteligente</button>' +
                  '</div>' +
                '</div>' +

                '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;background:var(--surface-2);padding:8px 10px;border-radius:12px;margin-bottom:12px;font-size:11px;font-weight:700;">' +
                  '<span>Umbral mínimo por parada extra:</span>' +
                  '<div style="display:flex;gap:4px;flex-wrap:wrap;">' +
                    [0, 1500, 2500, 5000, 8000].map((v) =>
                      '<button type="button" class="chip ' + (STATE.minStopSavings === v ? 'active' : '') + '" style="min-height:28px;padding:3px 8px;font-size:10.5px;" data-act="min-stop" data-val="' + v + '">' + (v === 0 ? '$0' : fmtArs(v)) + '</button>'
                    ).join('') +
                  '</div>' +
                '</div>' +

                (!STATE.cart.length
                  ? '<p class="muted" style="text-align:center;padding:24px;font-size:12.5px;">Agregá productos para ver la comparativa final con descuentos.</p>'
                  : (bestSingle && a.smartSplit
                      ? '<div class="kpi-hero">' +
                          '<div class="kpi-dark"><div style="font-size:10px;text-transform:uppercase;color:#94a3b8;font-weight:700;">Mejor en 1 comercio</div><div style="font-size:14px;font-weight:800;color:#34d399;margin-top:2px;">' + esc(bestSingle.store_name) + '</div><div style="font-size:24px;font-weight:900;margin-top:4px;">' + fmtArs(bestSingle.net) + '</div>' +
                            (bestSingle.totalDisc > 0 ? '<div style="font-size:11px;color:#cbd5e1;">Desc: -' + fmtArs(bestSingle.totalDisc) + ' (' + bestSingle.discPct + '%)</div>' : '') +
                          '</div>' +
                          '<div class="kpi-green"><div style="font-size:10px;text-transform:uppercase;color:#a7f3d0;font-weight:700;">Compra Inteligente (' + a.smartSplit.stops.length + (a.smartSplit.stops.length === 1 ? ' parada' : ' paradas') + ')</div><div style="font-size:14px;font-weight:800;color:#fde047;margin-top:2px;">' + (a.smartSplit.consolidatedReason ? 'Consolidado en ' + esc(a.smartSplit.consolidatedReason.storeName) : 'Óptimo con reintegros') + '</div><div style="font-size:24px;font-weight:900;margin-top:4px;">' + fmtArs(a.smartSplit.total) + '</div><div style="font-size:11px;color:#d1fae5;">Ahorrás ' + fmtArs(a.smartSavings) + ' (' + a.smartSavingsPct + '%)</div></div>' +
                        '</div>'
                      : '') +
                    (a.smartSplit?.consolidatedReason
                      ? '<div class="alert-box emerald" style="margin-bottom:10px;">Consolidado en <strong>' + esc(a.smartSplit.consolidatedReason.storeName) + '</strong>: dividir en ' + a.smartSplit.consolidatedReason.originalStops + ' comercios ahorraba ' + fmtArs(a.smartSplit.consolidatedReason.skipped) + ' (menor a tu umbral de ' + fmtArs(STATE.minStopSavings) + ').</div>'
                      : '') +
                    (STATE.totalsView === 'by_store'
                      ? a.storeTotals.map((st, idx) => {
                          const isBest = idx === 0 && st.is_complete;
                          return '<div class="ticket ' + (isBest ? 'best' : '') + '">' +
                            '<div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start;">' +
                              '<div><strong style="font-size:15px;">' + esc(st.store_name) + '</strong> ' + (isBest ? '<span class="tag emerald">MEJOR FINAL</span>' : '') +
                              '<div style="font-size:11px;color:' + (st.is_complete ? 'var(--emerald-dark)' : 'var(--amber)') + ';font-weight:700;margin-top:2px;">' + (st.is_complete ? '✓ Lista completa (' + st.covered + '/' + STATE.cart.length + ')' : 'Tiene ' + st.covered + ' de ' + STATE.cart.length + ' ítems') + '</div></div>' +
                              '<div style="text-align:right;"><div style="font-size:20px;font-weight:900;">' + fmtArs(st.net) + '</div>' + (st.totalDisc > 0 ? '<div style="font-size:11px;font-weight:700;color:var(--emerald-dark);">-' + fmtArs(st.totalDisc) + '</div>' : '') + '</div>' +
                            '</div>' +
                            '<div class="ticket-lines">' +
                              '<div class="t-row"><span>Subtotal lista (' + st.units + ' u.)</span><strong>' + fmtArs(st.gross) + '</strong></div>' +
                              (st.gondola > 0 ? '<div class="t-row" style="color:var(--amber);font-weight:700;"><span>Descuentos góndola</span><span>-' + fmtArs(st.gondola) + '</span></div>' : '') +
                              (st.bank > 0 && st.promo ? '<div class="t-row" style="color:var(--indigo);font-weight:700;"><span>' + esc(st.promo.bank_name) + ' (' + st.promo.percent + '%)</span><span>-' + fmtArs(st.bank) + '</span></div>' : '') +
                              '<div class="t-row t-total"><span>Total final</span><span style="color:' + (isBest ? 'var(--emerald-dark)' : 'inherit') + ';">' + fmtArs(st.net) + '</span></div>' +
                            '</div>' +
                            (st.minGap ? '<div class="alert-box amber">Te faltan <strong>' + fmtArs(st.minGap.miss) + '</strong> para activar ' + esc(st.minGap.rule.bank_name) + ' (mín. ' + fmtArs(st.minGap.minP) + ').</div>' : '') +
                            (st.splitTip ? '<div class="alert-box indigo"><strong>Tip de caja (pago dividido):</strong> Pagá <strong>' + fmtArs(st.splitTip.spend1) + '</strong> con ' + esc(st.splitTip.p1.bank_name) + ' y el resto (<strong>' + fmtArs(st.splitTip.spend2) + '</strong>) con ' + esc(st.splitTip.p2.bank_name) + ' para ahorrar <strong>+' + fmtArs(st.splitTip.extra) + ' extra</strong> (total: ' + fmtArs(st.splitTip.total) + ').</div>' : '') +
                            '<div style="margin-top:8px;">' +
                              '<button type="button" style="font-size:11.5px;font-weight:800;color:var(--sky);" data-act="toggle-ticket" data-id="' + esc(st.store_name) + '">' + (STATE.expandedTickets[st.store_name] ? '▲ Ocultar detalle' : '▼ Ver detalle (' + st.items.length + ' ítems)') + '</button>' +
                              (STATE.expandedTickets[st.store_name]
                                ? '<div style="margin-top:6px;padding-top:6px;border-top:1px dashed var(--border);font-size:11.5px;display:flex;flex-direction:column;gap:4px;">' +
                                    st.items.map((it) => '<div class="t-row"><span>' + it.qty + 'x ' + esc(it.name) + (it.gp.label ? ' <strong style="color:var(--amber);">(' + esc(it.gp.label) + ')</strong>' : '') + '</span><strong>' + fmtArs(it.ag) + '</strong></div>').join('') +
                                  '</div>'
                                : '') +
                            '</div>' +
                          '</div>';
                        }).join('')
                      : (a.smartSplit?.stops || []).map((b) =>
                          '<div class="ticket">' +
                            '<div style="display:flex;justify-content:space-between;font-weight:900;font-size:14px;margin-bottom:6px;"><span>' + esc(b.store_name) + '</span><span style="color:var(--emerald-dark);">' + fmtArs(b.net) + '</span></div>' +
                            (b.promo && b.bank > 0 ? '<div style="font-size:11px;font-weight:700;color:var(--indigo);margin-bottom:6px;">' + esc(b.promo.bank_name) + ' (' + b.promo.percent + '%): -' + fmtArs(b.bank) + '</div>' : '') +
                            b.items.map((it) => '<div class="t-row" style="font-size:12px;padding:3px 0;border-bottom:1px solid var(--border);"><span>' + it.qty + 'x ' + esc(it.name) + '</span><strong>' + fmtArs(it.ag) + '</strong></div>').join('') +
                          '</div>'
                        ).join(''))) +
              '</div>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
    }

    function renderBasketView() {
      const latest = STATE.basket?.latest;
      const items = latest?.items || [];
      return '<div class="container">' +
        '<div class="section-banner">' +
          '<div>' +
            '<span class="tag sky">Canasta Básica Rosarina · ' + items.length + ' productos · ' + fmtRelTime(latest?.recorded_at) + '</span>' +
            '<h2>Canasta Básica e Índice Rosario</h2>' +
            '<p>Relevamiento diario automático de productos esenciales en Rosario comparando mejor precio vs promedio local.</p>' +
          '</div>' +
          (latest ? '<div style="text-align:right;"><div style="font-size:11px;color:var(--muted);font-weight:700;">Mejor precio canasta</div><div style="font-size:26px;font-weight:900;color:var(--emerald-dark);">' + fmtArs(latest.total_best) + '</div><div style="font-size:11px;color:var(--muted);">Promedio: ' + fmtArs(latest.total_avg) + '</div></div>' : '') +
        '</div>' +
        '<div class="grid-3">' +
          items.map((it) =>
            '<div class="panel" style="margin:0;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">' +
              '<div>' +
                '<div class="tag sky" style="margin-bottom:5px;">' + esc(it.label) + '</div>' +
                '<div style="font-size:13px;font-weight:800;">' + esc(it.display_name) + '</div>' +
                '<div style="margin-top:6px;"><span style="font-size:20px;font-weight:900;color:var(--emerald-dark);">' + fmtArs(it.best_price) + '</span> <span style="font-size:11px;color:var(--muted);">Prom: ' + fmtArs(it.avg_price) + '</span></div>' +
                '<div style="font-size:11px;color:var(--muted);margin-top:2px;">Mejor en <strong>' + esc(it.best_store_name) + '</strong> (' + it.stores_count + ' comercios)</div>' +
              '</div>' +
              '<div style="display:flex;justify-content:space-between;align-items:center;border-top:1px solid var(--border);padding-top:8px;">' +
                '<button type="button" style="color:var(--sky);font-size:12px;font-weight:800;" data-act="basket-search" data-val="' + esc(it.query) + '">Comparar en vivo</button>' +
                (it.product_snapshot ? '<button type="button" class="btn-dark" style="min-height:34px;padding:6px 10px;" data-act="add" data-id="' + esc(it.product_snapshot.id) + '" data-src="basket">+ Sumar</button>' : '') +
              '</div>' +
            '</div>'
          ).join('') +
        '</div>' +
      '</div>';
    }

    function renderLegalView() {
      const L = STATE.legal || {};
      const sources = L.sources || [];
      const filtered = STATE.legalFilter === 'all'
        ? sources
        : sources.filter((s) => s.access_status === STATE.legalFilter);

      const statusCounts = {
        all: sources.length,
        live_public: sources.filter((s) => s.access_status === 'live_public').length,
        sepa_official: sources.filter((s) => s.access_status === 'sepa_official').length,
        auth_respected: sources.filter((s) => s.access_status === 'auth_respected').length,
        user_upload: sources.filter((s) => s.access_status === 'user_upload').length,
      };

      const S = STATE.sepa || { sync: {}, available_datasets: [], sepa_stores: [] };
      const latestDs = (S.available_datasets || [])[0];
      const syncInfo = S.sync || {};

      return '<div class="container">' +
        '<div class="section-banner indigo">' +
          '<div>' +
            '<span class="tag indigo">Transparencia Técnica, SEPA Oficial y Marco Legal (Argentina)</span>' +
            '<h2>Uso de URLs, Fuentes Oficiales y Buenas Prácticas</h2>' +
            '<p>' + esc(L.disclaimer_short || '') + '</p>' +
          '</div>' +
          '<div style="text-align:right;font-size:11.5px;">' +
            '<div style="font-weight:800;color:var(--emerald-dark);">Último dato real en DB</div>' +
            '<div>' + esc(L.last_db_price_update ? new Date(L.last_db_price_update).toLocaleString('es-AR') : 'Snapshot local') + '</div>' +
          '</div>' +
        '</div>' +

        '<div class="panel" style="border-color:var(--indigo-border);">' +
          '<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">' +
            '<h3 style="margin:0;">Sincronizador Oficial SEPA / Precios Claros (Rosario · Res. 12/2016)</h3>' +
            '<a href="https://datos.produccion.gob.ar/dataset/sepa-precios" target="_blank" rel="noopener noreferrer nofollow" style="font-size:11.5px;font-weight:800;color:var(--sky);">Portal Datos Abiertos ↗</a>' +
          '</div>' +
          '<p style="font-size:12px;color:var(--text-2);margin:0 0 10px;">' +
            'Alternativa 100% legal y oficial para sumar precios diarios de cadenas sin API abierta o con login (La Anónima/Libertad, Makro, Micropack, Coto y comercios adheridos de Rosario) sin evadir ningún control de acceso.' +
          '</p>' +
          (syncInfo.running
            ? '<div class="alert-box indigo" style="margin:0 0 10px;display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;">' +
                '<span><strong>Sincronizando SEPA oficial (' + esc(syncInfo.dataset_name) + '):</strong> ' + syncInfo.downloaded_mb + ' MB' + (syncInfo.total_mb ? ' / ' + syncInfo.total_mb + ' MB' : '') + ' · ' + syncInfo.chains_scanned + ' cadenas leídas · <strong>' + syncInfo.products_imported + ' precios Rosario ya cargados</strong></span>' +
                '<button type="button" class="btn-outline" style="min-height:30px;padding:4px 10px;color:var(--rose);" data-act="sepa-cancel">Detener</button>' +
              '</div>'
            : '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px;">' +
                '<button type="button" class="btn-indigo" data-act="sepa-sync">↻ Sincronizar SEPA Rosario en vivo' + (latestDs ? ' (' + esc(latestDs.name) + ')' : '') + '</button>' +
                '<label class="btn-outline" style="cursor:pointer;"><span>Subir SEPA .zip / .csv</span><input id="sepa-file-inp" type="file" accept=".zip,.csv" data-act="sepa-upload-file" style="display:none;" /></label>' +
              '</div>') +
          (syncInfo.last_error ? '<div style="font-size:11.5px;font-weight:700;color:var(--rose);margin-bottom:8px;">Aviso SEPA: ' + esc(syncInfo.last_error) + '</div>' : '') +
          ((S.sepa_stores || []).length
            ? '<div style="display:flex;flex-wrap:wrap;gap:6px;">' + S.sepa_stores.map((st) => '<span class="tag indigo">' + esc(st.name) + ': ' + st.products_count + ' oficiales</span>').join('') + '</div>'
            : '<div style="font-size:11px;color:var(--muted);">Aún no importaste un dataset SEPA diario. Podés sincronizarlo online o subir el archivo oficial descargado desde datos.produccion.gob.ar.</div>') +
        '</div>' +

        '<div class="panel">' +
          '<h3>1. Marco Legal Aplicable en Argentina (Resumen para Usuarios y Desarrolladores)</h3>' +
          '<div class="grid-2">' +
            (L.legal_framework_ar || []).map((item) =>
              '<div style="border:1px solid var(--border);border-radius:14px;padding:12px;background:var(--bg);">' +
                '<div style="font-size:12.5px;font-weight:800;color:var(--indigo);margin-bottom:5px;">' + esc(item.norm) + '</div>' +
                '<div style="font-size:12px;color:var(--text-2);line-height:1.5;">' + esc(item.summary) + '</div>' +
              '</div>'
            ).join('') +
          '</div>' +
          '<div class="alert-box amber" style="margin-top:12px;"><strong>Nota importante:</strong> ' + esc(L.legal_notice || '') + '</div>' +
        '</div>' +

        '<div class="panel">' +
          '<h3>2. Salvaguardas Técnicas Implementadas en este Software</h3>' +
          '<ul style="margin:0;padding-left:18px;font-size:12.5px;color:var(--text-2);display:grid;gap:6px;">' +
            (L.technical_safeguards || []).map((t) => '<li>' + esc(t) + '</li>').join('') +
          '</ul>' +
        '</div>' +

        '<div class="panel">' +
          '<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;">' +
            '<h3 style="margin:0;">3. Inventario Transparente de los ' + sources.length + ' Comercios y URLs de Rosario</h3>' +
            '<div class="chip-rail" style="margin:0;padding:0;">' +
              [['all','Todas'],['live_public','En vivo público'],['sepa_official','SEPA Oficial'],['auth_respected','Login respetado'],['user_upload','Planilla usuario']].map(([id, lbl]) =>
                '<button type="button" class="chip ' + (STATE.legalFilter === id ? 'active indigo' : '') + '" data-act="legal-filter" data-val="' + id + '">' + lbl + ' <span class="chip-cnt">' + (statusCounts[id] || 0) + '</span></button>'
              ).join('') +
            '</div>' +
          '</div>' +
          '<div class="table-wrap"><table>' +
            '<thead><tr><th>Comercio / Zona</th><th>URL y Endpoint consultado</th><th>Método y Estado</th><th>Política de Acceso</th><th>Datos reales</th></tr></thead>' +
            '<tbody>' +
              filtered.map((s) => {
                const href = safeHttpUrl(s.base_url);
                const cls = s.access_status === 'live_public' ? 'emerald' : s.access_status === 'sepa_official' ? 'indigo' : s.access_status === 'auth_respected' ? 'amber' : s.access_status === 'user_upload' ? 'sky' : '';
                return '<tr>' +
                  '<td><strong>' + esc(s.name) + '</strong><div style="font-size:10.5px;color:var(--muted);">' + esc(s.zone) + '</div></td>' +
                  '<td>' + (href ? '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer nofollow" style="color:var(--sky);font-weight:700;">' + esc(s.base_url) + ' ↗</a>' : esc(s.base_url)) +
                    '<div style="font-size:10.5px;color:var(--muted);margin-top:2px;word-break:break-all;"><code>' + esc(s.endpoint_hint) + '</code></div></td>' +
                  '<td><span class="tag ' + cls + '">' + esc(s.access_status_label) + '</span><div style="font-size:10.5px;color:var(--muted);margin-top:3px;">' + esc(s.method_label) + '</div></td>' +
                  '<td style="font-size:11.5px;color:var(--text-2);">' + esc(s.auth_policy) + '</td>' +
                  '<td><strong>' + s.live_items_count + '</strong> en vivo<div style="font-size:10.5px;color:var(--muted);">' + (s.last_updated_at ? fmtRelTime(s.last_updated_at) : '—') + '</div></td>' +
                '</tr>';
              }).join('') +
            '</tbody>' +
          '</table></div>' +
        '</div>' +
      '</div>';
    }

    // ==================== IN-STORE EAN BARCODE SCANNER (DUAL ENGINE: NATIVE + LOCAL HTML5-QRCODE) ====================
    const QUICK_STORES = [
      'La Gallega',
      'La Reina',
      'Carrefour Rosario',
      'Disco Rosario',
      'Jumbo Rosario',
      'Vea Rosario',
      'ChangoMâs Rosario',
      'Supermercados Día Rosario',
      'La Anónima Rosario',
      'Coto Rosario',
      'Imán Mayorista',
      'Tyna Mayorista',
    ];
    let nativeStream = null;
    let nativeVideoTrack = null;
    let nativeDetector = null;
    let nativeScanRaf = null;
    let nativeLastTick = 0;
    let html5QrInst = null;
    let html5ScriptPromise = null;
    let lastScanTriggerAt = 0;

    function storeMatchesName(a, b) {
      const ka = stripAcc(a || '').replace(/\\s+/g, ' ').trim();
      const kb = stripAcc(b || '').replace(/\\s+/g, ' ').trim();
      if (!ka || !kb) return false;
      return ka === kb || ka.includes(kb) || kb.includes(ka);
    }

    function computeLocalStoreSummary(prod, storeName) {
      const offers = prod && Array.isArray(prod.offers) ? [...prod.offers].sort((a, b) => a.price - b.price) : [];
      const cur = offers.find((o) => storeMatchesName(o.store_name, storeName)) || null;
      const others = offers.filter((o) => o !== cur);
      if (!storeName) {
        return { requested_store: '', offer: null, cheaper_stores: [], other_stores: offers, verdict: 'no_store_selected', verdict_title: 'Elegí en qué local estás comprando', verdict_detail: '' };
      }
      if (!cur) {
        const best = offers[0] || null;
        return {
          requested_store: storeName,
          offer: null,
          cheaper_stores: [],
          other_stores: others,
          verdict: 'not_listed',
          verdict_title: storeName + ' no publicó este código online',
          verdict_detail: best ? ('En otros comercios desde ' + fmtArs(best.price) + ' (' + best.store_name + '). Podés ingresar el precio de góndola abajo.') : 'Sin ofertas online todavía.',
        };
      }
      const cheaper = others.filter((o) => !o.is_outlier && o.price < cur.price).map((o) => {
        const diff = Math.round(cur.price - o.price);
        return { ...o, diff_amount: diff, diff_pct: cur.price > 0 ? Math.round((diff / cur.price) * 100) : 0 };
      });
      if (!cheaper.length) {
        const highest = others.length ? others[others.length - 1] : null;
        const save = highest && highest.price > cur.price ? Math.round(highest.price - cur.price) : 0;
        return {
          requested_store: storeName,
          offer: cur,
          cheaper_stores: [],
          other_stores: others,
          verdict: 'best',
          verdict_title: '¡Conviene acá! Es el precio más bajo de Rosario',
          verdict_detail: save > 0 ? ('Ahorrás hasta ' + fmtArs(save) + ' frente a ' + highest.store_name + '.') : ('Comparado en ' + offers.length + ' comercio(s).'),
        };
      }
      const top = cheaper[0];
      return {
        requested_store: storeName,
        offer: cur,
        cheaper_stores: cheaper,
        other_stores: others,
        verdict: 'cheaper_elsewhere',
        verdict_title: 'Más barato en ' + top.store_name + ' (-' + top.diff_pct + '%)',
        verdict_detail: 'Ahorrás ' + fmtArs(top.diff_amount) + ' (' + fmtArs(top.price) + ' vs ' + fmtArs(cur.price) + ' acá).',
      };
    }

    function playScanBeep() {
      try { if (navigator.vibrate) navigator.vibrate(65); } catch (_e) {}
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        const ctx = new Ctx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = 1046;
        gain.gain.value = 0.08;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.09);
      } catch (_e) {}
    }

    function setCurrentStore(storeName) {
      const clean = String(storeName || '').trim() || 'La Gallega';
      STATE.currentStore = clean;
      try { localStorage.setItem(STORAGE.currentStore, clean); } catch (_e) {}
      if (STATE.scannerResult && STATE.scannerResult.product) {
        STATE.scannerResult.current_store = computeLocalStoreSummary(STATE.scannerResult.product, clean);
      }
      renderScannerStoreSelector();
      renderScannerResult();
      if (document.getElementById('cart-modal').classList.contains('open')) renderCartModal();
    }

    function renderScannerStoreSelector() {
      const sel = document.getElementById('scanner-store-select');
      const quick = document.getElementById('scanner-store-quick');
      if (!sel || !quick) return;
      const stores = (SNAPSHOT.stores || []).map((s) => s.name);
      const uniqueStores = Array.from(new Set([...QUICK_STORES, ...stores]));
      sel.innerHTML = uniqueStores.map((name) =>
        '<option value="' + esc(name) + '"' + (name === STATE.currentStore ? ' selected' : '') + '>' + esc(name) + '</option>'
      ).join('');
      quick.innerHTML = QUICK_STORES.slice(0, 8).map((name) =>
        '<button type="button" class="chip ' + (name === STATE.currentStore ? 'active' : '') + '" style="min-height:28px;padding:3px 9px;font-size:11px;" data-act="pick-quick-store" data-val="' + esc(name) + '">' + esc(name.replace(/ Rosario$/i, '').replace(/^Supermercados /i, '')) + '</button>'
      ).join('');
    }

    function loadHtml5QrcodeScript() {
      if (window.Html5Qrcode) return Promise.resolve(true);
      if (html5ScriptPromise) return html5ScriptPromise;
      html5ScriptPromise = new Promise((resolve, reject) => {
        const sc = document.createElement('script');
        sc.src = (STATE.apiBase ? STATE.apiBase.replace(/\\/$/, '') : '') + '/vendor/html5-qrcode.min.js';
        sc.async = true;
        sc.onload = () => resolve(Boolean(window.Html5Qrcode));
        sc.onerror = () => reject(new Error('No se pudo cargar el lector de cámara alternativo.'));
        document.head.appendChild(sc);
      });
      return html5ScriptPromise;
    }

    async function stopScannerCamera() {
      STATE.scannerCameraRunning = false;
      STATE.scannerTorchOn = false;
      if (nativeScanRaf) { cancelAnimationFrame(nativeScanRaf); nativeScanRaf = null; }
      if (nativeStream) {
        try { nativeStream.getTracks().forEach((t) => t.stop()); } catch (_e) {}
        nativeStream = null;
        nativeVideoTrack = null;
      }
      if (html5QrInst) {
        try { if (html5QrInst.isScanning) await html5QrInst.stop(); } catch (_e) {}
        try { await html5QrInst.clear(); } catch (_e) {}
        html5QrInst = null;
      }
      const vid = document.getElementById('scanner-video');
      if (vid) { vid.srcObject = null; vid.style.display = 'none'; }
      const ret = document.getElementById('scanner-reticle');
      if (ret) ret.style.display = 'none';
      const ctrls = document.getElementById('scanner-cam-controls');
      if (ctrls) ctrls.style.display = 'none';
      const tbtn = document.getElementById('scanner-torch-btn');
      if (tbtn) { tbtn.style.display = 'none'; tbtn.classList.remove('on'); }
    }

    async function toggleTorch() {
      if (!nativeVideoTrack || typeof nativeVideoTrack.applyConstraints !== 'function') return;
      try {
        const next = !STATE.scannerTorchOn;
        await nativeVideoTrack.applyConstraints({ advanced: [{ torch: next }] });
        STATE.scannerTorchOn = next;
        const tbtn = document.getElementById('scanner-torch-btn');
        if (tbtn) {
          tbtn.classList.toggle('on', next);
          tbtn.textContent = next ? '🔦 Apagar' : '🔦 Linterna';
        }
      } catch (_e) {
        showToast('Este dispositivo no permite activar la linterna desde el navegador');
      }
    }

    function onBarcodeDetectedRaw(rawCode) {
      const digits = String(rawCode || '').replace(/\\D/g, '');
      if (digits.length < 8 || digits.length > 14) return;
      const now = Date.now();
      if (now - lastScanTriggerAt < 1800 && digits === STATE.scannerLastEan) return;
      lastScanTriggerAt = now;
      playScanBeep();
      stopScannerCamera().finally(() => {
        lookupScannedEan(digits, false);
      });
    }

    async function startScannerCamera() {
      await stopScannerCamera();
      const errBox = document.getElementById('scanner-cam-error');
      const statusEl = document.getElementById('scanner-cam-status');
      const vid = document.getElementById('scanner-video');
      const ret = document.getElementById('scanner-reticle');
      const ctrls = document.getElementById('scanner-cam-controls');
      const toggleBtn = document.getElementById('scanner-toggle-cam-btn');
      const tbtn = document.getElementById('scanner-torch-btn');
      if (errBox) { errBox.style.display = 'none'; errBox.textContent = ''; }
      if (statusEl) { statusEl.style.display = 'block'; statusEl.textContent = 'Iniciando cámara trasera...'; }

      if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
        if (statusEl) statusEl.style.display = 'none';
        if (errBox) {
          errBox.style.display = 'block';
          errBox.innerHTML = '<strong>Requiere HTTPS en celular:</strong> Abrí tu link seguro de Render (<code>https://...</code>) para activar la cámara trasera. Mientras tanto, podés escribir el código EAN abajo.';
        }
        return;
      }

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if (statusEl) statusEl.style.display = 'none';
        if (errBox) {
          errBox.style.display = 'block';
          errBox.textContent = 'Este navegador no expone acceso a la cámara. Ingresá el código de barras (EAN) manualmente abajo.';
        }
        return;
      }

      // Engine 1: Native BarcodeDetector API (Chrome Android / Edge — ultra-fast 60fps + torch)
      let useNative = false;
      if ('BarcodeDetector' in window) {
        try {
          const fmts = typeof window.BarcodeDetector.getSupportedFormats === 'function'
            ? await window.BarcodeDetector.getSupportedFormats()
            : ['ean_13', 'ean_8'];
          if (Array.isArray(fmts) && (fmts.includes('ean_13') || fmts.includes('ean_8'))) {
            useNative = true;
          }
        } catch (_e) {}
      }

      if (useNative) {
        try {
          nativeStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
          });
          vid.srcObject = nativeStream;
          await vid.play();
          vid.style.display = 'block';
          if (ret) ret.style.display = 'block';
          if (statusEl) statusEl.style.display = 'none';
          if (ctrls) ctrls.style.display = 'flex';
          if (toggleBtn) toggleBtn.textContent = '⏸ Pausar';

          nativeVideoTrack = nativeStream.getVideoTracks()[0] || null;
          if (nativeVideoTrack && typeof nativeVideoTrack.getCapabilities === 'function') {
            const caps = nativeVideoTrack.getCapabilities();
            if (caps && caps.torch && tbtn) {
              tbtn.style.display = 'inline-flex';
              tbtn.textContent = '🔦 Linterna';
            }
          }

          nativeDetector = new window.BarcodeDetector({
            formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'],
          });
          STATE.scannerEngine = 'native';
          STATE.scannerCameraRunning = true;

          const scanLoop = async (ts) => {
            if (!STATE.scannerCameraRunning || !STATE.scannerOpen) return;
            if (ts - nativeLastTick >= 140 && vid.readyState >= 2) {
              nativeLastTick = ts;
              try {
                const hits = await nativeDetector.detect(vid);
                if (hits && hits.length && hits[0].rawValue) {
                  onBarcodeDetectedRaw(hits[0].rawValue);
                  return;
                }
              } catch (_e) {}
            }
            nativeScanRaf = requestAnimationFrame(scanLoop);
          };
          nativeScanRaf = requestAnimationFrame(scanLoop);
          return;
        } catch (err) {
          await stopScannerCamera();
          const msg = String(err && (err.name || err.message) || '');
          if (/NotAllowed|Permission/i.test(msg)) {
            if (statusEl) statusEl.style.display = 'none';
            if (errBox) {
              errBox.style.display = 'block';
              errBox.textContent = 'Permiso de cámara denegado. Habilitá la cámara en tu navegador o ingresá el EAN manualmente abajo.';
            }
            return;
          }
          // Fall through to Engine 2 on hardware/detector quirk
        }
      }

      // Engine 2: Same-origin local html5-qrcode fallback (iPhone iOS Safari / Firefox / Desktop)
      try {
        if (statusEl) statusEl.textContent = 'Cargando lector compatible (iOS/Safari)...';
        await loadHtml5QrcodeScript();
        const host = document.getElementById('scanner-html5-host');
        if (host) host.innerHTML = '';
        const F = window.Html5QrcodeSupportedFormats;
        html5QrInst = new window.Html5Qrcode('scanner-html5-host', {
          formatsToSupport: F ? [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128] : undefined,
          verbose: false,
        });
        await html5QrInst.start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 250, height: 130 }, aspectRatio: 1.5 },
          (decodedText) => onBarcodeDetectedRaw(decodedText),
          () => {}
        );
        STATE.scannerEngine = 'html5qrcode';
        STATE.scannerCameraRunning = true;
        if (statusEl) statusEl.style.display = 'none';
        if (ctrls) ctrls.style.display = 'flex';
        if (toggleBtn) toggleBtn.textContent = '⏸ Pausar';
      } catch (err) {
        if (statusEl) statusEl.style.display = 'none';
        if (errBox) {
          errBox.style.display = 'block';
          const m = String(err && err.message || err || '');
          errBox.textContent = /NotAllowed|Permission/i.test(m)
            ? 'Permiso de cámara denegado. Habilitalo en tu celular o escribí el código EAN abajo.'
            : 'No detectamos cámara activa en este dispositivo. Podés escribir o probar un código EAN abajo.';
        }
      }
    }

    async function lookupScannedEan(ean, forceRefresh) {
      const digits = String(ean || '').replace(/\\D/g, '');
      if (digits.length < 8) { showToast('Ingresá un código EAN de 8 a 14 dígitos'); return; }
      STATE.scannerLastEan = digits;
      STATE.scannerLoading = true;
      STATE.scannerError = '';
      STATE.scannerQty = 1;
      const inp = document.getElementById('manual-ean-input');
      if (inp) inp.value = digits;
      renderScannerResult();

      const buildOfflineEanResult = () => {
        const pool = [...STATE.searchResults, ...SNAPSHOT.grocery_products, ...STATE.localCsvProducts];
        const hit = pool.find((p) => String(p.ean || '').replace(/\\D/g, '') === digits);
        if (!hit) return null;
        return {
          ean: digits,
          found: true,
          resolved_via: 'offline_snapshot',
          elapsed_ms: 0,
          product: hit,
          current_store: computeLocalStoreSummary(hit, STATE.currentStore),
        };
      };

      if (!STATE.apiLive) {
        await ensureOnline({ forceDiscover: true, silent: true });
      }

      if (STATE.apiLive) {
        try {
          const url = apiUrl('/api/ean/' + encodeURIComponent(digits) + '?store=' + encodeURIComponent(STATE.currentStore) + (forceRefresh ? '&refresh=true' : ''));
          const r = await fetchWithTimeout(url, { cache: 'no-store' }, 25000);
          const d = await r.json();
          if (!r.ok) throw new Error(d.error || 'Error HTTP ' + r.status);
          STATE.scannerResult = d;
          STATE.scannerLoading = false;
          markLiveSynced();
          renderScannerResult();
          return;
        } catch (err) {
          const off = buildOfflineEanResult();
          if (off) {
            STATE.scannerResult = off;
            STATE.scannerLoading = false;
            renderScannerResult();
            return;
          }
          STATE.scannerError = err.message || 'No se pudo consultar el código de barras en vivo.';
          STATE.scannerResult = null;
          STATE.scannerLoading = false;
          renderScannerResult();
          return;
        }
      }

      const off = buildOfflineEanResult();
      STATE.scannerLoading = false;
      if (off) {
        STATE.scannerResult = off;
      } else {
        STATE.scannerResult = null;
        STATE.scannerError = 'Sin conexión al servidor en vivo y este EAN no está en el snapshot offline.';
      }
      renderScannerResult();
    }

    function applyCustomShelfPrice() {
      const inp = document.getElementById('shelf-price-inp');
      const price = parseArNumber(inp ? inp.value : '');
      if (!Number.isFinite(price) || price <= 0) {
        showToast('Ingresá un precio válido de góndola');
        return;
      }
      const res = STATE.scannerResult;
      if (!res || !res.product) return;
      const storeMeta = (SNAPSHOT.stores || []).find((s) => storeMatchesName(s.name, STATE.currentStore)) || {
        id: 'shelf-' + stripAcc(STATE.currentStore),
        name: STATE.currentStore,
        type: 'supermercado',
        adapter_type: 'rosario_html',
      };
      const uv = Number(res.product.unit_value || 1);
      const ut = res.product.unit_type || 'u';
      let unitPrice = price;
      if (ut === 'g' && uv > 0) unitPrice = Number(((price / uv) * 1000).toFixed(2));
      else if (ut === 'kg' && uv > 0) unitPrice = Number((price / uv).toFixed(2));
      else if (ut === 'ml' && uv > 0) unitPrice = Number(((price / uv) * 1000).toFixed(2));
      else if (ut === 'l' && uv > 0) unitPrice = Number((price / uv).toFixed(2));

      const filtered = (res.product.offers || []).filter((o) => !storeMatchesName(o.store_name, STATE.currentStore));
      filtered.push({
        store_id: storeMeta.id,
        store_name: storeMeta.name,
        store_type: storeMeta.type,
        adapter_type: storeMeta.adapter_type,
        price: Number(price.toFixed(2)),
        unit_price: unitPrice,
        unit_price_label: res.product.unit_price_label || '$/u',
        promo_text: 'Precio de góndola ingresado',
        in_stock: true,
        is_fallback: false,
        is_outlier: false,
        source_type: 'shelf_user',
        updated_at: new Date().toISOString(),
      });
      filtered.sort((a, b) => a.price - b.price);
      const maxP = filtered[filtered.length - 1].price;
      const sav = Math.max(0, Math.round(maxP - filtered[0].price));
      res.product = {
        ...res.product,
        offers: filtered.map((o, i) => ({ ...o, is_best_price: i === 0 })),
        best_price: filtered[0].price,
        best_unit_price: filtered[0].unit_price,
        best_store_name: filtered[0].store_name,
        max_price: maxP,
        savings_amount: sav,
        savings_pct: maxP > 0 ? Math.round((sav / maxP) * 100) : 0,
      };
      res.found = true;
      res.current_store = computeLocalStoreSummary(res.product, STATE.currentStore);
      showToast('Precio de góndola aplicado para ' + STATE.currentStore);
      renderScannerResult();
    }

    function addScannedProductToCart() {
      const res = STATE.scannerResult;
      if (!res || !res.product || !(res.product.offers || []).length) return;
      const prod = res.product;
      const qtyToAdd = Math.max(1, Number(STATE.scannerQty) || 1);
      const ex = STATE.cart.find((i) => i.product.id === prod.id || (prod.ean && i.product.ean === prod.ean));
      if (ex) {
        ex.product = prod;
        ex.qty += qtyToAdd;
      } else {
        STATE.cart.push({ product: prod, qty: qtyToAdd });
      }
      persistCart();
      render();
      const cs = res.current_store;
      const extraMsg = cs && cs.verdict === 'cheaper_elsewhere' && cs.cheaper_stores[0]
        ? (' · Más barato en ' + cs.cheaper_stores[0].store_name + ' (' + fmtArs(cs.cheaper_stores[0].price) + ')')
        : cs && cs.verdict === 'best'
          ? ' · ¡Mejor precio acá!'
          : '';
      showToast('+' + qtyToAdd + ' ' + prod.display_name + extraMsg);
      renderScannerResult();
    }

    function renderScannerResult() {
      const host = document.getElementById('scanner-result-host');
      if (!host) return;
      if (STATE.scannerLoading) {
        host.innerHTML =
          '<div class="panel" style="margin:0;text-align:center;padding:22px 14px;">' +
            '<div style="font-weight:900;font-size:14px;margin-bottom:6px;">Consultando EAN ' + esc(STATE.scannerLastEan) + ' en vivo...</div>' +
            '<div style="font-size:12px;color:var(--muted);">Buscando en <strong>' + esc(STATE.currentStore) + '</strong> y cruzando contra los demás comercios de Rosario</div>' +
            '<div class="progress-track" style="margin-top:12px;"><div class="progress-fill" style="width:65%;"></div></div>' +
          '</div>';
        return;
      }
      if (STATE.scannerError) {
        host.innerHTML =
          '<div class="alert-box amber" style="margin:0;">' +
            '<strong>No encontramos ese código:</strong> ' + esc(STATE.scannerError) +
            '<div style="margin-top:8px;"><button type="button" class="btn-emerald" style="min-height:34px;padding:6px 12px;" data-act="scan-next">📷 Reintentar con cámara</button></div>' +
          '</div>';
        return;
      }
      const res = STATE.scannerResult;
      if (!res) {
        host.innerHTML =
          '<div style="text-align:center;font-size:12px;color:var(--muted);padding:4px 8px;">' +
            'Apuntá la cámara al código de barras del paquete. Apenas lo lea, vas a ver el precio en <strong>' + esc(STATE.currentStore) + '</strong> y en qué otros comercios está más barato.' +
          '</div>';
        return;
      }
      const prod = res.product;
      if (!prod) {
        host.innerHTML =
          '<div class="alert-box amber" style="margin:0;">' +
            '<strong>Código ' + esc(res.ean) + ' no encontrado en los catálogos online.</strong>' +
            '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap;">' +
              '<button type="button" class="btn-emerald" style="min-height:34px;" data-act="scan-next">📷 Escanear otro</button>' +
              '<button type="button" class="btn-outline" style="min-height:34px;" data-act="close-scanner">Buscar por nombre</button>' +
            '</div>' +
          '</div>';
        return;
      }

      const cs = res.current_store || computeLocalStoreSummary(prod, STATE.currentStore);
      const curOffer = cs.offer;
      const heroCls = cs.verdict === 'best' ? 'best' : cs.verdict === 'cheaper_elsewhere' ? 'warn' : 'neutral';
      const offers = (prod.offers || []).slice().sort((a, b) => a.price - b.price);
      const otherOffers = offers.filter((o) => !curOffer || o.store_name !== curOffer.store_name);
      const imgUrl = safeHttpUrl(prod.image_url);
      const inCartEntry = STATE.cart.find((i) => i.product.id === prod.id || (prod.ean && i.product.ean === prod.ean));

      host.innerHTML =
        '<div class="panel" style="margin:0;display:flex;flex-direction:column;gap:10px;">' +
          '<div style="display:flex;gap:10px;align-items:center;">' +
            (imgUrl ? '<img src="' + esc(imgUrl) + '" alt="' + esc(prod.display_name) + '" style="width:54px;height:54px;object-fit:contain;border-radius:10px;border:1px solid var(--border);background:#fff;padding:4px;" data-hide-on-err="1">' : '') +
            '<div style="min-width:0;flex:1;">' +
              '<div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:3px;">' +
                '<span class="tag">EAN ' + esc(res.ean) + '</span>' +
                (prod.measure_label ? '<span class="tag sky">' + esc(prod.measure_label) + '</span>' : '') +
                (res.elapsed_ms ? '<span class="tag">' + res.elapsed_ms + 'ms</span>' : '') +
              '</div>' +
              '<div style="font-size:14px;font-weight:900;line-height:1.25;">' + esc(prod.display_name) + '</div>' +
            '</div>' +
          '</div>' +

          // Price at USER'S CURRENT STORE hero box
          '<div class="scan-store-hero ' + heroCls + '">' +
            '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">' +
              '<div>' +
                '<div style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.03em;color:var(--text-2);">Precio en ' + esc(STATE.currentStore) + '</div>' +
                (curOffer
                  ? '<div style="font-size:26px;font-weight:900;line-height:1.1;margin-top:2px;">' + fmtArs(curOffer.price) + '</div>' +
                    (curOffer.unit_price ? '<div style="font-size:11px;color:var(--muted);font-weight:700;">' + fmtArs(curOffer.unit_price) + ' ' + esc(curOffer.unit_price_label || '') + (curOffer.promo_text ? ' · ' + esc(curOffer.promo_text) : '') + '</div>' : '')
                  : '<div style="font-size:14px;font-weight:900;margin-top:3px;color:var(--text);">No publicado online en este local</div>') +
              '</div>' +
              '<span class="tag ' + (cs.verdict === 'best' ? 'emerald' : cs.verdict === 'cheaper_elsewhere' ? 'amber' : 'sky') + '" style="font-size:11px;">' +
                (cs.verdict === 'best' ? '★ Mejor precio' : cs.verdict === 'cheaper_elsewhere' ? '⚠ Hay más barato' : 'Comparar') +
              '</span>' +
            '</div>' +
            '<div style="margin-top:6px;font-size:12px;font-weight:800;">' + esc(cs.verdict_title) + '</div>' +
            (cs.verdict_detail ? '<div style="font-size:11.5px;color:var(--text-2);margin-top:2px;">' + esc(cs.verdict_detail) + '</div>' : '') +

            // Optional shelf-price override / entry for the physical label you see in the aisle
            '<div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--border-strong);display:flex;gap:6px;align-items:center;">' +
              '<input type="text" inputmode="decimal" id="shelf-price-inp" class="input-std" style="flex:1;padding:6px 9px;font-size:12px;" placeholder="' + (curOffer ? '¿Otro precio en etiqueta? ($)' : 'Ingresá el precio de la góndola ($)') + '" />' +
              '<button type="button" class="btn-outline" style="min-height:32px;padding:4px 10px;font-size:11px;white-space:nowrap;" data-act="apply-shelf-price">Aplicar $</button>' +
            '</div>' +
          '</div>' +

          // Price comparison in OTHER STORES
          (otherOffers.length
            ? '<div>' +
                '<div style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.03em;color:var(--muted);margin-bottom:6px;">En otros comercios (' + otherOffers.length + ')</div>' +
                '<div style="display:flex;flex-direction:column;gap:5px;max-height:175px;overflow-y:auto;">' +
                  otherOffers.map((o) => {
                    const diff = curOffer ? Math.round(o.price - curOffer.price) : null;
                    const cheaper = diff !== null && diff < 0;
                    const badge = getBadge(o);
                    return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:10px;border:1px solid ' + (cheaper ? 'var(--emerald-border)' : 'var(--border)') + ';background:' + (cheaper ? 'var(--emerald-soft)' : 'var(--bg)') + ';">' +
                      '<div style="min-width:0;flex:1;">' +
                        '<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">' +
                          '<strong style="font-size:12px;">' + esc(o.store_name) + '</strong>' +
                          '<span class="tag ' + badge.cls + '">' + badge.label + '</span>' +
                          (o.is_best_price ? '<span class="tag emerald">Más barato</span>' : '') +
                        '</div>' +
                        (o.promo_text ? '<div style="font-size:10.5px;color:var(--amber);font-weight:700;">' + esc(o.promo_text) + '</div>' : '') +
                      '</div>' +
                      '<div style="text-align:right;flex-shrink:0;">' +
                        '<div style="font-size:13.5px;font-weight:900;color:' + (cheaper || o.is_best_price ? 'var(--emerald-dark)' : 'var(--text)') + ';">' + fmtArs(o.price) + '</div>' +
                        (diff !== null && diff !== 0
                          ? '<div style="font-size:10.5px;font-weight:800;color:' + (cheaper ? 'var(--emerald-dark)' : 'var(--muted)') + ';">' + (cheaper ? ('−' + fmtArs(Math.abs(diff))) : ('+' + fmtArs(diff))) + '</div>'
                          : '') +
                      '</div>' +
                    '</div>';
                  }).join('') +
                '</div>' +
              '</div>'
            : '') +

          // Action bar: Quantity + Add to Cart + Scan Next + Open Cart
          '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px;">' +
            '<div class="stepper">' +
              '<button type="button" class="step-btn" data-act="scan-qty" data-val="' + Math.max(1, STATE.scannerQty - 1) + '">−</button>' +
              '<span class="step-val">' + STATE.scannerQty + '</span>' +
              '<button type="button" class="step-btn plus" data-act="scan-qty" data-val="' + (STATE.scannerQty + 1) + '">+</button>' +
            '</div>' +
            '<button type="button" class="btn-emerald" style="flex:1;min-height:42px;" data-act="add-scanned" ' + (!offers.length ? 'disabled' : '') + '>' +
              (inCartEntry ? ('+ Sumar más (tenés ' + inCartEntry.qty + ')') : '+ Sumar al Changuito') +
            '</button>' +
          '</div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
            '<button type="button" class="btn-outline" style="flex:1;min-height:36px;" data-act="scan-next">📷 Escanear otro</button>' +
            '<button type="button" class="btn-dark" style="flex:1;min-height:36px;" data-act="scan-goto-cart">🛒 Ver Changuito (' + STATE.cart.reduce((a, i) => a + i.qty, 0) + ')</button>' +
          '</div>' +
        '</div>';
    }

    function openScannerModal() {
      STATE.scannerOpen = true;
      renderScannerStoreSelector();
      renderScannerResult();
      document.getElementById('scanner-modal').classList.add('open');
      syncModalBodyClass();
      setTimeout(() => {
        if (STATE.scannerOpen) startScannerCamera();
      }, 120);
    }

    function closeScannerModal() {
      STATE.scannerOpen = false;
      stopScannerCamera();
      document.getElementById('scanner-modal').classList.remove('open');
      syncModalBodyClass();
    }

    function renderCartModal() {
      const a = computeAnalytics();
      const totalUnits = STATE.cart.reduce((s, i) => s + i.qty, 0);
      document.getElementById('cart-subtitle').textContent = STATE.cart.length + ' productos (' + totalUnits + ' unid.) · Comparando desde ' + STATE.currentStore;
      const body = document.getElementById('cart-body');

      const storeOpts = Array.from(new Set([...QUICK_STORES, ...(SNAPSHOT.stores || []).map((s) => s.name)]));
      const storeBarHtml =
        '<div class="store-bar" style="margin-bottom:12px;">' +
          '<div class="store-bar-row">' +
            '<label style="font-size:11.5px;font-weight:800;white-space:nowrap;">📍 Comprando en:</label>' +
            '<select class="input-std" style="flex:1;min-width:140px;font-weight:800;padding:6px 9px;font-size:12px;" data-act="set-current-store">' +
              storeOpts.map((n) => '<option value="' + esc(n) + '"' + (n === STATE.currentStore ? ' selected' : '') + '>' + esc(n) + '</option>').join('') +
            '</select>' +
            '<button type="button" class="btn-scan" style="min-height:34px;padding:6px 10px;font-size:11.5px;" data-act="open-scanner-from-cart">' + ICONS.barcode + ' Escanear</button>' +
          '</div>' +
        '</div>';

      if (!STATE.cart.length) {
        body.innerHTML = storeBarHtml +
          '<div style="text-align:center;padding:34px 16px;color:var(--muted);font-size:13px;">' +
            '<div style="font-weight:800;color:var(--text);margin-bottom:6px;">Tu changuito está vacío</div>' +
            'Escaneá códigos de barras en la góndola o sumá productos desde el Buscador para ver su precio acá y en los demás comercios de Rosario.' +
            '<div style="margin-top:14px;"><button type="button" class="btn-scan" data-act="open-scanner-from-cart">' + ICONS.barcode + ' Abrir Escáner con Cámara</button></div>' +
          '</div>';
        return;
      }

      // Compute total specifically in the user's CURRENT STORE vs Best Alternative / Smart Split
      let curStoreTotal = 0;
      let curStoreCovered = 0;
      STATE.cart.forEach((c) => {
        const curOff = (c.product.offers || []).find((o) => storeMatchesName(o.store_name, STATE.currentStore));
        if (curOff) {
          curStoreTotal += curOff.price * c.qty;
          curStoreCovered += 1;
        }
      });
      const bestSingle = a.storeTotals && a.storeTotals[0] ? a.storeTotals[0] : null;
      const smartTotal = a.smartSplit ? a.smartSplit.total : (bestSingle ? bestSingle.net : 0);
      const diffVsSmart = curStoreCovered === STATE.cart.length && smartTotal > 0 ? Math.round(curStoreTotal - smartTotal) : 0;

      const curStoreBanner =
        '<div class="kpi-dark" style="margin-bottom:10px;">' +
          '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">' +
            '<div>' +
              '<div style="font-size:11px;font-weight:700;opacity:.85;">Total en ' + esc(STATE.currentStore) + ' (' + curStoreCovered + '/' + STATE.cart.length + ' ítems)</div>' +
              '<div style="font-size:24px;font-weight:900;">' + (curStoreCovered > 0 ? fmtArs(curStoreTotal) : 'Sin precios online') + '</div>' +
            '</div>' +
            (diffVsSmart > 0
              ? '<div style="text-align:right;"><div style="font-size:10.5px;opacity:.85;">En otros ahorrás</div><div style="font-size:17px;font-weight:900;color:#34d399;">' + fmtArs(diffVsSmart) + '</div></div>'
              : (curStoreCovered === STATE.cart.length && curStoreCovered > 0 ? '<span class="tag emerald" style="background:#059669;color:#fff;border-color:#059669;">★ Conveniente</span>' : '')) +
          '</div>' +
          (bestSingle && !storeMatchesName(bestSingle.store_name, STATE.currentStore)
            ? '<div style="margin-top:6px;font-size:11px;opacity:.9;border-top:1px solid rgba(255,255,255,.15);padding-top:6px;">Mejor 1 solo local: <strong>' + esc(bestSingle.store_name) + '</strong> (' + fmtArs(bestSingle.net) + ' · ' + bestSingle.covered + '/' + STATE.cart.length + ')</div>'
            : '') +
        '</div>';

      body.innerHTML =
        storeBarHtml +
        curStoreBanner +
        (a.smartSplit ? '<div class="kpi-green" style="margin-bottom:12px;"><div style="font-size:11px;font-weight:700;opacity:.9;">Compra Inteligente (' + a.smartSplit.stops.length + ' parada/s con promos)</div><div style="font-size:24px;font-weight:900;">' + fmtArs(a.smartSplit.total) + '</div><div style="font-size:11.5px;">Ahorrás ' + fmtArs(a.smartSavings) + ' (' + a.smartSavingsPct + '%)</div></div>' : '') +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">' +
          '<button type="button" class="btn-emerald" style="flex:1;" data-act="goto-totals">Tickets y promos</button>' +
          '<button type="button" class="btn-indigo" data-act="requote-cart">' + (STATE.requotingCart ? '...' : '↻ En vivo') + '</button>' +
          '<button type="button" class="btn-outline" data-act="share-wa">Compartir</button>' +
        '</div>' +
        STATE.cart.map((c) => {
          const sortedOffers = (c.product.offers || []).slice().sort((x, y) => x.price - y.price);
          const curOffer = sortedOffers.find((o) => storeMatchesName(o.store_name, STATE.currentStore)) || null;
          const otherOffers = sortedOffers.filter((o) => o !== curOffer);

          return '<div class="cart-item-card">' +
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
              '<div style="min-width:0;flex:1;">' +
                '<div style="font-size:13px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + esc(c.product.display_name) + '</div>' +
                '<div style="font-size:11.5px;margin-top:2px;">' +
                  (curOffer
                    ? '<span style="color:var(--sky);font-weight:800;">En ' + esc(STATE.currentStore) + ': ' + fmtArs(curOffer.price) + (c.qty > 1 ? ' (' + fmtArs(curOffer.price * c.qty) + ')' : '') + '</span>'
                    : '<span style="color:var(--muted);">No publicado en ' + esc(STATE.currentStore) + ' · Mejor: <strong style="color:var(--emerald-dark);">' + fmtArs(c.product.best_price) + '</strong> (' + esc(c.product.best_store_name) + ')</span>') +
                '</div>' +
              '</div>' +
              '<div class="stepper"><button type="button" class="step-btn" data-act="qty" data-id="' + esc(c.product.id) + '" data-val="' + (c.qty - 1) + '">−</button><span class="step-val">' + c.qty + '</span><button type="button" class="step-btn plus" data-act="qty" data-id="' + esc(c.product.id) + '" data-val="' + (c.qty + 1) + '">+</button></div>' +
            '</div>' +
            (otherOffers.length
              ? '<div class="cart-other-list">' +
                  '<span style="font-size:10px;font-weight:800;color:var(--muted);width:100%;margin-bottom:1px;">Otros comercios:</span>' +
                  otherOffers.slice(0, 6).map((o) => {
                    const diff = curOffer ? Math.round(o.price - curOffer.price) : null;
                    const isCheaper = diff !== null ? diff < 0 : o.is_best_price;
                    return '<span class="cart-other-pill ' + (isCheaper ? 'cheaper' : '') + '">' +
                      (o.is_best_price ? '★ ' : '') + esc(o.store_name.replace(/ Rosario$/i, '').replace(/^Supermercados /i, '')) + ' ' + fmtArs(o.price) +
                      (diff !== null && diff !== 0 ? ' (' + (diff < 0 ? ('−' + fmtArs(Math.abs(diff))) : ('+' + fmtArs(diff))) + ')' : '') +
                    '</span>';
                  }).join('') +
                '</div>'
              : '') +
          '</div>';
        }).join('');
    }

    function render() {
      applyTheme();
      updateNavBadges();
      const main = document.getElementById('app-main');
      if (STATE.tab === 'butchery') main.innerHTML = renderButcheryView();
      else if (STATE.tab === 'calculator') main.innerHTML = renderCalculatorView();
      else if (STATE.tab === 'basket') main.innerHTML = renderBasketView();
      else if (STATE.tab === 'legal') main.innerHTML = renderLegalView();
      else main.innerHTML = renderSearchView();
    }

    // ==================== CENTRAL EVENT DELEGATION (XSS-SAFE & CLEAN) ====================
    let acTimer = null;
    function updateAcHost() {
      const host = document.getElementById('ac-host');
      if (host) host.innerHTML = renderAutocompleteHtml();
    }

    document.addEventListener('error', (e) => {
      if (e.target && e.target.tagName === 'IMG' && e.target.getAttribute('data-hide-on-err')) {
        e.target.style.display = 'none';
      }
    }, true);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeCart();
        closeApiModal();
        closeScannerModal();
        STATE.showAc = false;
        updateAcHost();
      }
    });

    document.addEventListener('mousedown', (e) => {
      const acBtn = e.target.closest && e.target.closest('[data-act="pick-ac"]');
      if (acBtn) {
        e.preventDefault();
        doSearch(acBtn.getAttribute('data-val'), false);
      }
    });

    document.addEventListener('click', (e) => {
      const el = e.target.closest && e.target.closest('[data-act]');
      if (!el) {
        if (STATE.showAc && !(e.target.closest && e.target.closest('#search-form'))) {
          STATE.showAc = false;
          updateAcHost();
        }
        return;
      }
      const act = el.getAttribute('data-act');
      const id = el.getAttribute('data-id');
      const val = el.getAttribute('data-val');
      const src = el.getAttribute('data-src');

      if (act === 'backdrop-close') {
        if (e.target === el) {
          if (val === 'cart') closeCart();
          else if (val === 'api') closeApiModal();
          else if (val === 'scanner') closeScannerModal();
        }
        return;
      }
      if (act === 'open-scanner') { openScannerModal(); return; }
      if (act === 'open-scanner-from-cart') { closeCart(); openScannerModal(); return; }
      if (act === 'close-scanner') { closeScannerModal(); return; }
      if (act === 'toggle-torch') { toggleTorch(); return; }
      if (act === 'toggle-camera') {
        if (STATE.scannerCameraRunning) {
          stopScannerCamera().then(() => {
            const st = document.getElementById('scanner-cam-status');
            if (st) { st.style.display = 'block'; st.textContent = 'Cámara en pausa · Tocá "Escanear otro" para reanudar'; }
          });
        } else {
          startScannerCamera();
        }
        return;
      }
      if (act === 'pick-quick-store') { setCurrentStore(val); return; }
      if (act === 'scan-sample') { stopScannerCamera().finally(() => lookupScannedEan(val, false)); return; }
      if (act === 'scan-qty') { STATE.scannerQty = Math.max(1, Number(val) || 1); renderScannerResult(); return; }
      if (act === 'apply-shelf-price') { applyCustomShelfPrice(); return; }
      if (act === 'add-scanned') { addScannedProductToCart(); return; }
      if (act === 'scan-next') {
        STATE.scannerResult = null;
        STATE.scannerError = '';
        STATE.scannerLastEan = '';
        STATE.scannerQty = 1;
        renderScannerResult();
        startScannerCamera();
        return;
      }
      if (act === 'scan-goto-cart') { closeScannerModal(); openCart(); return; }
      if (act === 'tab') { setTab(val); return; }
      if (act === 'toggle-theme') {
        STATE.theme = STATE.theme === 'dark' ? 'light' : 'dark';
        localStorage.setItem(STORAGE.theme, STATE.theme);
        applyTheme();
        return;
      }
      if (act === 'open-cart') { openCart(); return; }
      if (act === 'close-cart') { closeCart(); return; }
      if (act === 'clear-cart') { STATE.cart = []; STATE.lastRequoteSummary = null; persistCart(); render(); renderCartModal(); return; }
      if (act === 'open-api') { openApiModal(); return; }
      if (act === 'close-api') { closeApiModal(); return; }
      if (act === 'open-legal-from-modal') { closeApiModal(); setTab('legal'); return; }
      if (act === 'retry-now') {
        STATE.reconnectAttempt = 0;
        ensureOnline({ forceDiscover: true, silent: false });
        return;
      }
      if (act === 'pick-api') {
        document.getElementById('api-url-input').value = val || '';
        STATE.apiBase = val || '';
        localStorage.setItem(STORAGE.api, STATE.apiBase);
        ensureOnline({ forceDiscover: false, silent: false }).then((ok) => {
          openApiModal();
          if (ok) doSearch(STATE.query, true);
        });
        return;
      }
      if (act === 'save-api') {
        STATE.apiBase = document.getElementById('api-url-input').value.trim().replace(/\\/$/, '');
        STATE.autoLive = document.getElementById('auto-live-chk').checked;
        localStorage.setItem(STORAGE.api, STATE.apiBase);
        localStorage.setItem(STORAGE.autoLive, STATE.autoLive ? '1' : '0');
        ensureOnline({ forceDiscover: STATE.apiBase === '', silent: false }).then((ok) => {
          document.getElementById('api-test-msg').textContent = ok
            ? '✓ Online en vivo (' + (STATE.apiBase || location.origin) + '). Actualizando precios...'
            : '✗ No respondió ese servidor. Se reintentará automáticamente en segundo plano.';
          if (ok) doSearch(STATE.query, true);
        });
        return;
      }
      if (act === 'import-csv') { importLocalCsv(); return; }
      if (act === 'add') { addToCart(id, src); return; }
      if (act === 'qty') { updateQty(id, Number(val)); return; }
      if (act === 'quick-search') { doSearch(val, false); return; }
      if (act === 'force-search') { doSearch(STATE.query, true); return; }
      if (act === 'search-filter') { STATE.searchFilter = val; updateSearchResultsHost(); return; }
      if (act === 'toggle-live-only') {
        STATE.liveOnly = !STATE.liveOnly;
        try { localStorage.setItem(STORAGE.liveOnly, STATE.liveOnly ? '1' : '0'); } catch (_e) {}
        updateSearchResultsHost();
        showToast(STATE.liveOnly ? 'Mostrando solo precios reales / en vivo' : 'Mostrando todos los comercios (incl. referencia)');
        return;
      }
      if (act === 'sepa-sync') {
        ensureOnline({ forceDiscover: true, silent: true }).then(async (ok) => {
          if (!ok) { showToast('Conectá el servidor para sincronizar SEPA'); openApiModal(); return; }
          try {
            const r = await fetchWithTimeout(apiUrl('/api/sepa/sync'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, 15000);
            const d = await r.json();
            if (!r.ok) throw new Error(d.error || 'Error SEPA');
            showToast('Sincronización oficial SEPA iniciada en segundo plano');
            if (STATE.sepaPollTimer) clearInterval(STATE.sepaPollTimer);
            const poll = async () => {
              try {
                const sr = await fetchWithTimeout(apiUrl('/api/sepa/status'), { cache: 'no-store' }, 6000);
                if (sr.ok) {
                  STATE.sepa = await sr.json();
                  if (!STATE.sepa.sync?.running) {
                    clearInterval(STATE.sepaPollTimer);
                    STATE.sepaPollTimer = null;
                    if (STATE.sepa.sync?.phase === 'done') {
                      showToast('SEPA Rosario importado: ' + STATE.sepa.sync.products_imported + ' precios oficiales');
                      syncLiveCatalogMetadata();
                    }
                  }
                  if (STATE.tab === 'legal') render();
                }
              } catch (_e) {}
            };
            poll();
            STATE.sepaPollTimer = setInterval(poll, 2500);
          } catch (err) {
            showToast('SEPA: ' + err.message);
          }
        });
        return;
      }
      if (act === 'sepa-cancel') {
        fetchWithTimeout(apiUrl('/api/sepa/cancel'), { method: 'POST' }, 4000).then(() => {
          if (STATE.sepaPollTimer) { clearInterval(STATE.sepaPollTimer); STATE.sepaPollTimer = null; }
          syncLiveCatalogMetadata();
          showToast('Sincronización SEPA cancelada');
        }).catch(() => {});
        return;
      }
      if (act === 'asado-pack') { addAsadoPack(); return; }
      if (act === 'import-butchery') { runLiveButcheryImport(); return; }
      if (act === 'butchery-store') { STATE.butcheryStore = STATE.butcheryStore === val ? '' : val; render(); return; }
      if (act === 'butchery-cat') { STATE.butcheryCat = val; render(); return; }
      if (act === 'reset-butchery') { STATE.butcheryCat = 'all'; STATE.butcheryStore = ''; STATE.butcheryQuery = ''; render(); return; }
      if (act === 'calc-sec') { STATE.calcMobSection = val; render(); return; }
      if (act === 'set-day') { STATE.selectedDay = val === 'all' ? 'all' : Number(val); render(); return; }
      if (act === 'toggle-promo') {
        STATE.activePromos = STATE.activePromos.includes(id) ? STATE.activePromos.filter((x) => x !== id) : [...STATE.activePromos, id];
        saveJson(STORAGE.promos, STATE.activePromos);
        render();
        return;
      }
      if (act === 'totals-view') { STATE.totalsView = val; render(); return; }
      if (act === 'min-stop') { STATE.minStopSavings = Math.max(0, Number(val) || 0); localStorage.setItem(STORAGE.stop, String(STATE.minStopSavings)); render(); return; }
      if (act === 'toggle-ticket') { STATE.expandedTickets[id] = !STATE.expandedTickets[id]; render(); return; }
      if (act === 'requote-cart') { requoteCartLive(false); return; }
      if (act === 'share-wa') { shareOrCopyWhatsApp(); return; }
      if (act === 'goto-totals') { closeCart(); STATE.tab = 'calculator'; STATE.calcMobSection = 'totals'; render(); return; }
      if (act === 'basket-search') { STATE.tab = 'search'; doSearch(val, true); return; }
      if (act === 'legal-filter') { STATE.legalFilter = val; render(); return; }
    });

    document.addEventListener('change', (e) => {
      const el = e.target;
      const act = el.getAttribute && el.getAttribute('data-act');
      if (act === 'search-sort') { STATE.searchSort = el.value; updateSearchResultsHost(); }
      else if (act === 'set-current-store') { setCurrentStore(el.value); }
      else if (act === 'butchery-sort') { STATE.butcherySort = el.value; render(); }
      else if (act === 'sepa-upload-file') {
        const file = el.files && el.files[0];
        if (!file) return;
        ensureOnline({ forceDiscover: true, silent: true }).then(async (ok) => {
          if (!ok) { showToast('Conectá el servidor para subir archivos SEPA'); return; }
          showToast('Importando archivo SEPA filtrado a Rosario...');
          try {
            const fd = new FormData();
            fd.append('file', file);
            const r = await fetchWithTimeout(apiUrl('/api/sepa/upload'), { method: 'POST', body: fd }, 120000);
            const d = await r.json();
            if (!r.ok) throw new Error(d.error || 'Error subiendo SEPA');
            showToast(d.message || 'SEPA Rosario importado');
            syncLiveCatalogMetadata();
          } catch (err) {
            showToast('Error SEPA: ' + err.message);
          }
        });
      }
      else if (act === 'cap-used') {
        const key = el.getAttribute('data-id');
        STATE.usedCaps[key] = Math.max(0, Number(el.value) || 0);
        saveJson(STORAGE.caps, STATE.usedCaps);
        render();
      }
    });

    document.addEventListener('input', (e) => {
      const el = e.target;
      if (!el) return;
      if (el.id === 'q-inp') {
        const val = el.value;
        STATE.query = val;
        clearTimeout(acTimer);
        if (val.trim().length < 2) { STATE.autocomplete = []; STATE.showAc = false; updateAcHost(); return; }
        acTimer = setTimeout(async () => {
          if (STATE.apiLive) {
            try {
              const r = await fetchWithTimeout(apiUrl('/api/autocomplete?q=' + encodeURIComponent(val.trim()) + '&limit=6'), null, 3500);
              if (r.ok) {
                const d = await r.json();
                STATE.autocomplete = d.suggestions || [];
                STATE.showAc = STATE.autocomplete.length > 0;
                updateAcHost();
                return;
              }
            } catch (_err) {}
          }
          STATE.autocomplete = offlineSearch(val).slice(0, 6).map((p) => ({ label: p.display_name, best_price: p.best_price }));
          STATE.showAc = STATE.autocomplete.length > 0;
          updateAcHost();
        }, 200);
      } else if (el.id === 'butchery-q-inp') {
        STATE.butcheryQuery = el.value;
        const host = document.getElementById('butchery-grid-host');
        if (host) host.innerHTML = renderButcheryGridHtml();
      }
    });

    document.addEventListener('submit', (e) => {
      if (e.target && e.target.id === 'search-form') {
        e.preventDefault();
        const inp = document.getElementById('q-inp');
        doSearch(inp ? inp.value : STATE.query, false);
      } else if (e.target && e.target.id === 'manual-ean-form') {
        e.preventDefault();
        const inp = document.getElementById('manual-ean-input');
        const digits = String(inp ? inp.value : '').replace(/\\D/g, '');
        if (digits.length < 8) { showToast('Ingresá un código de barras válido (8 a 14 dígitos)'); return; }
        stopScannerCamera().finally(() => lookupScannedEan(digits, false));
      } else if (e.target && e.target.id === 'manual-item-form') {
        e.preventDefault();
        const name = document.getElementById('man-name').value.trim();
        const price = parseFloat(document.getElementById('man-price').value);
        const qty = Math.max(1, parseInt(document.getElementById('man-qty').value, 10) || 1);
        if (!name || !price || price <= 0) return;
        const prod = {
          id: 'manual-' + Date.now(), display_name: name, measure_label: '1 u', best_price: price, best_store_name: 'Estimado',
          offers: SNAPSHOT.stores.map((st) => ({ store_id: st.id, store_name: st.name, store_type: st.type, adapter_type: st.adapter_type, price, in_stock: true, promo_text: 'Ítem manual', is_fallback: false })),
        };
        STATE.cart.push({ product: prod, qty });
        persistCart();
        showToast('Agregado: ' + name);
        render();
      }
    });

    // Always-Online Network, Focus & Visibility Recovery Listeners
    window.addEventListener('online', () => {
      STATE.reconnectAttempt = 0;
      ensureOnline({ forceDiscover: true, silent: false });
    });
    window.addEventListener('offline', () => {
      stopActiveStream();
      scheduleReconnect('Tu dispositivo perdió conexión a internet');
    });
    window.addEventListener('focus', () => {
      if (!STATE.apiLive) {
        STATE.reconnectAttempt = 0;
        ensureOnline({ forceDiscover: true, silent: true });
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        STATE.lastHiddenAt = Date.now();
      } else if (!STATE.apiLive) {
        STATE.reconnectAttempt = 0;
        ensureOnline({ forceDiscover: true, silent: true });
      } else if (STATE.autoLive && STATE.lastHiddenAt && Date.now() - STATE.lastHiddenAt > 3 * 60 * 1000) {
        ensureOnline({ forceDiscover: false, silent: true }).then((ok) => {
          if (ok) {
            syncLiveCatalogMetadata();
            if (STATE.tab === 'search' && STATE.query.length >= 2) doSearch(STATE.query, true);
          }
        });
      }
    });

    // Live Heartbeat every 30 seconds while tab is visible: verifies real connectivity & detects new DB prices
    setInterval(() => {
      if (document.hidden) return;
      if (STATE.apiLive) {
        ensureOnline({ forceDiscover: false, silent: true });
      }
    }, 30 * 1000);

    // Boot: render instant preview while probing & streaming LIVE prices immediately!
    STATE.searchResults = offlineSearch(STATE.query);
    if (!STATE.searchResults.length) STATE.searchResults = SNAPSHOT.grocery_products.slice(0, 24);
    render();
    ensureOnline({ forceDiscover: true, boot: true });
  })();
  </script>
</body>
</html>`;
}

function buildStandaloneHtml() {
  const snapshot = buildEmbeddedSnapshot();
  const html = renderStandaloneHtml(snapshot);
  fs.writeFileSync(OUTPUT_HTML_PATH, html, 'utf8');
  if (!fs.existsSync(PUBLIC_DIR)) {
    fs.mkdirSync(PUBLIC_DIR, { recursive: true });
  }
  fs.writeFileSync(PUBLIC_INDEX_PATH, html, 'utf8');
  const kb = Math.round(Buffer.byteLength(html, 'utf8') / 1024);
  console.log(
    `[BUILD-HTML] Generado ${OUTPUT_HTML_PATH} y ${PUBLIC_INDEX_PATH} (${kb} KB) · ${snapshot.grocery_products.length} productos almacén + ${snapshot.butchery.total_skus} SKUs carnicería (${snapshot.butchery.total_cuts} cortes) + ${snapshot.promos.length} promos bancarias + ${snapshot.legal_sources.sources.length} URLs auditadas.`
  );
  return { path: OUTPUT_HTML_PATH, publicPath: PUBLIC_INDEX_PATH, sizeKb: kb, snapshot };
}

if (require.main === module) {
  buildStandaloneHtml();
}

module.exports = { buildStandaloneHtml, OUTPUT_HTML_PATH, PUBLIC_DIR, PUBLIC_INDEX_PATH };
