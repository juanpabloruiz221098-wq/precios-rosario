const {
  db,
  getAllStores,
  upsertProductAndPrice,
} = require('../db/database');
const { searchVtexStore } = require('../adapters/vtexAdapter');
const { searchRosarioHtmlStore } = require('../adapters/rosarioHtmlAdapter');
const { searchTynaStore } = require('../adapters/tynaAdapter');
const { searchWooCommerceStore } = require('../adapters/woocommerceAdapter');
const { searchTiendanubeStore } = require('../adapters/tiendanubeAdapter');
const { searchCafferataStore } = require('../adapters/cafferataAdapter');
const { searchPublicCatalogStore } = require('../adapters/publicCatalogAdapter');
const { searchDistributors } = require('../adapters/distributorExcelAdapter');
const { matchAndGroupProducts } = require('./matcher');
const { recordCacheMetric } = require('./circuitBreaker');

const HAS_OUTBOUND_PROXY = Boolean(
  process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.http_proxy
);
const LIVE_SEARCH_CONCURRENCY = process.env.RENDER && !HAS_OUTBOUND_PROXY ? 10 : 4;

const SKIP_LIVE_SCRAPE_STORES = new Set([
  'supermercados dar',
  'supermercados arcoiris',
  'hiper libertad rosario',
]);

const STORE_PRIORITY_ORDER = [
  'la gallega',
  'la reina',
  'carrefour rosario',
  'disco rosario',
  'jumbo rosario',
  'vea rosario',
  'changomâs rosario',
  'supermercados día rosario',
  'imán mayorista',
  'tyna mayorista',
  'distribuidora pop',
  'comercial padano',
  'mayorista mendoza',
  'golosinas cafferata rosario',
  'lácteos el puente',
  'almacén saludable rosario',
  'dietética manantial rosario',
  'dietética callao rosario',
  'café magin rosario',
  'pellegrini pet shop rosario',
  'vinoteca grado 14',
  'lo de granado',
  'vintage vinoteca',
  'vinoteca campos rosario',
  'amprowine rosario',
  'decrous rosario',
  'red farma shop',
  'supermercados josimar',
  'supermercados toledo',
  'farmacity rosario',
  'simplicity',
  'perfumerías pigmento',
  'perfumerías las margaritas',
  'farmaplus',
  'supermercados dar',
  'supermercados arcoiris',
  'la anónima rosario',
  'coto rosario',
  'hiper libertad rosario',
];

function getStorePriority(name) {
  const idx = STORE_PRIORITY_ORDER.indexOf(String(name || '').toLowerCase());
  return idx === -1 ? 99 : idx;
}

function buildLiveSearchTasks(stores, cleanQuery, { distributorsFirst = false } = {}) {
  const ordered = [...stores].sort(
    (a, b) => getStorePriority(a.name) - getStorePriority(b.name)
  );
  const webTasks = [];
  for (const store of ordered) {
    if (SKIP_LIVE_SCRAPE_STORES.has(String(store.name || '').toLowerCase())) {
      continue;
    }
    if (store.adapter_type === 'vtex') {
      webTasks.push({
        label: store.name,
        run: () => searchVtexStore(store, cleanQuery, { limit: 20, allowFallback: false }),
      });
    } else if (store.adapter_type === 'rosario_html') {
      webTasks.push({
        label: store.name,
        run: () => searchRosarioHtmlStore(store, cleanQuery, { limit: 24, allowFallback: false }),
      });
    } else if (store.adapter_type === 'tyna_api') {
      webTasks.push({
        label: store.name,
        run: () => searchTynaStore(store, cleanQuery, { limit: 20, allowFallback: false }),
      });
    } else if (store.adapter_type === 'woocommerce_api') {
      webTasks.push({
        label: store.name,
        run: () => searchWooCommerceStore(store, cleanQuery, { limit: 18 }),
      });
    } else if (store.adapter_type === 'tiendanube_html') {
      webTasks.push({
        label: store.name,
        run: () => searchTiendanubeStore(store, cleanQuery, { limit: 18 }),
      });
    } else if (store.adapter_type === 'cafferata_html') {
      webTasks.push({
        label: store.name,
        run: () => searchCafferataStore(store, cleanQuery, { limit: 18 }),
      });
    } else if (
      store.adapter_type === 'padano_html' ||
      store.adapter_type === 'pedix_html' ||
      store.adapter_type === 'vintage_html'
    ) {
      webTasks.push({
        label: store.name,
        run: () => searchPublicCatalogStore(store, cleanQuery, { limit: 18 }),
      });
    }
  }

  const distTask = {
    label: 'Distribuidoras Rosario',
    run: () => Promise.resolve(searchDistributors(cleanQuery)),
  };

  return distributorsFirst ? [distTask, ...webTasks] : [...webTasks, distTask];
}

async function runWithConcurrency(tasks, concurrency, onComplete) {
  const limit = Math.max(1, Math.min(concurrency, tasks.length || 1));
  let cursor = 0;

  async function worker() {
    while (cursor < tasks.length) {
      const idx = cursor++;
      const task = tasks[idx];
      try {
        const value = await task.run();
        onComplete({ status: 'fulfilled', value, task, index: idx });
      } catch (reason) {
        onComplete({ status: 'rejected', reason, task, index: idx });
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
}

const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutos fresco para mantener precios en vivo de las webs
const STALE_MAX_AGE_MS = 2 * 60 * 60 * 1000; // Hasta 2h usable como stale-while-revalidate mientras refresca en vivo

// Deduplicates in-flight background revalidations per queryKey
const inFlightRevalidations = new Map();

function normalizeQueryKey(query) {
  return String(query || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function getCacheEntry(queryKey) {
  const row = db
    .prepare('SELECT * FROM search_cache WHERE query_key = ?')
    .get(queryKey);

  if (!row) return null;

  const now = Date.now();
  const createdAt = new Date(row.created_at).getTime();
  const expiresAt = new Date(row.expires_at).getTime();

  // Discard very old entries (>48h)
  if (!Number.isFinite(createdAt) || now - createdAt > STALE_MAX_AGE_MS) {
    db.prepare('DELETE FROM search_cache WHERE query_key = ?').run(queryKey);
    return null;
  }

  try {
    const isFresh = Number.isFinite(expiresAt) && now < expiresAt;
    return {
      query: queryKey,
      cached: true,
      stale: !isFresh,
      cached_at: row.created_at,
      expires_at: row.expires_at,
      results: JSON.parse(row.results_json),
      adapter_statuses: JSON.parse(row.adapter_status_json),
    };
  } catch (_err) {
    db.prepare('DELETE FROM search_cache WHERE query_key = ?').run(queryKey);
    return null;
  }
}

function getCachedSearch(queryKey) {
  const entry = getCacheEntry(queryKey);
  return entry && !entry.stale ? entry : null;
}

function saveSearchCache(queryKey, results, adapterStatuses) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CACHE_TTL_MS);

  db.prepare(
    `INSERT INTO search_cache (query_key, results_json, adapter_status_json, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(query_key) DO UPDATE SET
       results_json = excluded.results_json,
       adapter_status_json = excluded.adapter_status_json,
       created_at = excluded.created_at,
       expires_at = excluded.expires_at`
  ).run(
    queryKey,
    JSON.stringify(results),
    JSON.stringify(adapterStatuses),
    now.toISOString(),
    expiresAt.toISOString()
  );

  return {
    cached_at: now.toISOString(),
    expires_at: expiresAt.toISOString(),
  };
}

function clearSearchCache() {
  db.prepare('DELETE FROM search_cache').run();
}

function persistNormalizedOffers(items) {
  const persistTx = db.transaction((list) => {
    for (const item of list) {
      if (!item || !item.store_id || !item.price || item.price <= 0) continue;
      if (item.adapter_type === 'distributor_file' || item.adapter_type === 'sepa_official') continue;

      try {
        upsertProductAndPrice({
          ean: item.ean,
          normalized_name: item.normalized_name,
          brand: item.brand,
          image_url: item.image_url,
          unit_value: item.unit_value,
          unit_type: item.unit_type,
          store_id: item.store_id,
          price: item.price,
          promo_text: item.promo_text,
          unit_price: item.unit_price,
          in_stock: item.in_stock ? 1 : 0,
          product_url: item.product_url,
          raw_name: item.raw_name,
          pack_qty: item.pack_qty,
          bulk_price: item.bulk_price,
          is_fallback: item.is_fallback ? 1 : 0,
        });
      } catch (err) {
        console.warn(`[CACHE-PERSIST] Error guardando "${item.raw_name}": ${err.message}`);
      }
    }
  });

  persistTx(items);
}

/**
 * When a user scans an exact numeric EAN barcode (8-14 digits), also pull any previously
 * indexed offers for that EAN from SQLite (e.g. La Gallega / La Reina / Imán) so barcode
 * scans show complete multi-store coverage even if an HTML store doesn't index numeric EANs.
 */
function getStoredOffersByEan(ean) {
  const rows = db
    .prepare(
      `SELECT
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
        pr.source_type,
        pr.updated_at,
        s.id AS store_id,
        s.name AS store_name,
        s.type AS store_type,
        s.zone AS store_zone,
        s.adapter_type
      FROM products p
      JOIN prices pr ON pr.product_id = p.id
      JOIN stores s ON s.id = pr.store_id
      WHERE p.ean = ? AND pr.is_fallback = 0`
    )
    .all(ean);

  return rows.map((r) => ({
    ean: r.ean,
    raw_name: r.raw_name || r.normalized_name,
    normalized_name: r.normalized_name,
    brand: r.brand || '',
    image_url: r.image_url || '',
    unit_value: r.unit_value,
    unit_type: r.unit_type,
    measure_label: `${r.unit_value} ${r.unit_type === 'l' ? 'L' : r.unit_type}`,
    pack_qty: r.pack_qty || 1,
    price: r.price,
    bulk_price: r.bulk_price,
    unit_price: r.unit_price,
    unit_price_label:
      r.unit_type === 'g' || r.unit_type === 'kg'
        ? '$/kg'
        : r.unit_type === 'ml' || r.unit_type === 'l'
        ? '$/L'
        : '$/u',
    promo_text: r.promo_text || '',
    in_stock: Boolean(r.in_stock),
    product_url: r.product_url || '',
    store_id: r.store_id,
    store_name: r.store_name,
    store_type: r.store_type,
    store_zone: r.store_zone || 'Rosario',
    adapter_type: r.adapter_type,
    is_fallback: false,
    source_type: r.source_type || 'live',
    updated_at: r.updated_at,
  }));
}

async function executeLiveFetch(rawQuery, queryKey) {
  const cleanQuery = rawQuery.trim();
  const isEanQuery = /^\d{8,14}$/.test(cleanQuery);

  const stores = getAllStores();
  const tasks = buildLiveSearchTasks(stores, cleanQuery, { distributorsFirst: false });

  const allItems = [];
  const adapterStatuses = [];

  await runWithConcurrency(tasks, LIVE_SEARCH_CONCURRENCY, (outcome) => {
    const taskMeta = outcome.task;
    if (outcome.status === 'fulfilled' && outcome.value) {
      const { items = [], status } = outcome.value;
      allItems.push(...items);
      if (status) adapterStatuses.push(status);
    } else {
      const errMsg = outcome.reason ? outcome.reason.message : 'Error desconocido';
      console.error(`[SEARCH][${taskMeta.label}] Fallo aislado: ${errMsg}`);
      adapterStatuses.push({
        store_name: taskMeta.label,
        adapter: 'unknown',
        status: 'error',
        item_count: 0,
        is_fallback: false,
        message: errMsg,
      });
    }
  });

  if (isEanQuery) {
    const storedForEan = getStoredOffersByEan(cleanQuery);
    if (storedForEan.length > 0) {
      allItems.push(...storedForEan);
    }
  }

  persistNormalizedOffers(allItems);
  const groupedResults = matchAndGroupProducts(allItems);

  const liveWebOkCount = adapterStatuses.filter(
    (s) =>
      s.adapter !== 'distributorExcelAdapter' &&
      s.status === 'ok' &&
      !s.is_fallback
  ).length;

  const isDegraded = liveWebOkCount < 2;
  let cacheMeta = {
    cached_at: new Date().toISOString(),
    expires_at: null,
  };

  if (!isDegraded) {
    cacheMeta = saveSearchCache(queryKey, groupedResults, adapterStatuses);
  } else {
    recordCacheMetric('degraded');
    console.warn(
      `[CACHE] Búsqueda degradada para "${queryKey}" (solo ${liveWebOkCount} fuentes web en vivo). No se sobrescribe caché de 4h.`
    );
  }

  return {
    query: cleanQuery,
    cached: false,
    stale: false,
    revalidating: false,
    degraded: isDegraded,
    cached_at: cacheMeta.cached_at,
    expires_at: cacheMeta.expires_at,
    total_products: groupedResults.length,
    total_offers: groupedResults.reduce((acc, g) => acc + g.offers.length, 0),
    results: groupedResults,
    adapter_statuses: adapterStatuses,
  };
}

function triggerBackgroundRevalidate(rawQuery, queryKey) {
  if (inFlightRevalidations.has(queryKey)) return;
  const job = executeLiveFetch(rawQuery, queryKey)
    .catch((err) => {
      console.warn(`[SWR] Error revalidando "${queryKey}" en segundo plano:`, err.message);
    })
    .finally(() => {
      inFlightRevalidations.delete(queryKey);
    });
  inFlightRevalidations.set(queryKey, job);
}

/**
 * Stale-While-Revalidate live search orchestrator:
 * - Fresh cache (<4h): instant return.
 * - Stale cache (4h–48h) & !forceRefresh: instant return + background live revalidation.
 * - Miss or forceRefresh: parallel live fetch with graceful fallback to stale cache if degraded.
 */
async function searchLiveAndCache(rawQuery, { forceRefresh = false } = {}) {
  const queryKey = normalizeQueryKey(rawQuery);
  if (!queryKey || queryKey.length < 2) {
    return {
      query: rawQuery,
      cached: false,
      stale: false,
      results: [],
      adapter_statuses: [],
      total_offers: 0,
    };
  }

  const existingCache = getCacheEntry(queryKey);

  if (!forceRefresh && existingCache) {
    if (!existingCache.stale) {
      recordCacheMetric('fresh');
      return {
        ...existingCache,
        query: rawQuery.trim(),
        revalidating: false,
        degraded: false,
        total_products: existingCache.results.length,
        total_offers: existingCache.results.reduce((acc, g) => acc + g.offers.length, 0),
      };
    }

    // Stale-While-Revalidate: serve stale instantly and refresh in background
    recordCacheMetric('stale');
    triggerBackgroundRevalidate(rawQuery, queryKey);
    return {
      ...existingCache,
      query: rawQuery.trim(),
      revalidating: true,
      degraded: false,
      total_products: existingCache.results.length,
      total_offers: existingCache.results.reduce((acc, g) => acc + g.offers.length, 0),
    };
  }

  recordCacheMetric('miss');
  const liveResult = await executeLiveFetch(rawQuery, queryKey);

  // If live fetch was severely degraded and we had a previous valid cache, return previous valid cache flagged stale+degraded
  if (liveResult.degraded && existingCache && existingCache.results.length > liveResult.results.length) {
    return {
      ...existingCache,
      query: rawQuery.trim(),
      stale: true,
      degraded: true,
      revalidating: false,
      total_products: existingCache.results.length,
      total_offers: existingCache.results.reduce((acc, g) => acc + g.offers.length, 0),
    };
  }

  return liveResult;
}

/**
 * Progressive SSE streaming search:
 * Fires all adapters in parallel and invokes `onProgress` as each store resolves,
 * sending updated grouped results incrementally so the UI renders fast stores (<400ms)
 * without waiting for slower scrapers.
 */
async function searchLiveStreaming(rawQuery, { forceRefresh = false, onProgress } = {}) {
  const queryKey = normalizeQueryKey(rawQuery);
  const cleanQuery = String(rawQuery || '').trim();
  const emit = typeof onProgress === 'function' ? onProgress : () => {};

  if (!queryKey || queryKey.length < 2) {
    const empty = {
      query: cleanQuery,
      cached: false,
      stale: false,
      revalidating: false,
      degraded: false,
      total_products: 0,
      total_offers: 0,
      results: [],
      adapter_statuses: [],
    };
    emit({ type: 'done', payload: empty });
    return empty;
  }

  const existingCache = getCacheEntry(queryKey);
  if (!forceRefresh && existingCache) {
    if (!existingCache.stale) {
      recordCacheMetric('fresh');
      const payload = {
        ...existingCache,
        query: cleanQuery,
        revalidating: false,
        degraded: false,
        total_products: existingCache.results.length,
        total_offers: existingCache.results.reduce((acc, g) => acc + g.offers.length, 0),
      };
      emit({ type: 'done', payload });
      return payload;
    }

    // SWR hit: emit stale instantly and revalidate in background
    recordCacheMetric('stale');
    triggerBackgroundRevalidate(rawQuery, queryKey);
    const payload = {
      ...existingCache,
      query: cleanQuery,
      revalidating: true,
      degraded: false,
      total_products: existingCache.results.length,
      total_offers: existingCache.results.reduce((acc, g) => acc + g.offers.length, 0),
    };
    emit({ type: 'done', payload });
    return payload;
  }

  recordCacheMetric('miss');
  const isEanQuery = /^\d{8,14}$/.test(cleanQuery);
  const stores = getAllStores();
  const tasks = buildLiveSearchTasks(stores, cleanQuery, { distributorsFirst: true });

  const allItems = [];
  const adapterStatuses = [];
  let completed = 0;
  const totalTasks = tasks.length;

  if (isEanQuery) {
    const storedForEan = getStoredOffersByEan(cleanQuery);
    if (storedForEan.length > 0) allItems.push(...storedForEan);
  }

  emit({ type: 'start', total_sources: totalTasks, query: cleanQuery });

  await runWithConcurrency(tasks, LIVE_SEARCH_CONCURRENCY, (outcome) => {
    const taskMeta = outcome.task;
    if (outcome.status === 'fulfilled' && outcome.value) {
      const { items = [], status } = outcome.value;
      if (items.length) allItems.push(...items);
      if (status) adapterStatuses.push(status);
    } else {
      const errMsg = outcome.reason ? outcome.reason.message : 'Error desconocido';
      adapterStatuses.push({
        store_name: taskMeta.label,
        adapter: 'unknown',
        status: 'error',
        item_count: 0,
        is_fallback: false,
        message: errMsg,
      });
    }

    completed += 1;
    const groupedPartial = matchAndGroupProducts(allItems);
    emit({
      type: 'chunk',
      completed,
      total_sources: totalTasks,
      last_source: taskMeta.label,
      total_products: groupedPartial.length,
      total_offers: groupedPartial.reduce((acc, g) => acc + g.offers.length, 0),
      results: groupedPartial,
      adapter_statuses: adapterStatuses,
    });
  });

  persistNormalizedOffers(allItems);
  const groupedResults = matchAndGroupProducts(allItems);

  const liveWebOkCount = adapterStatuses.filter(
    (s) =>
      s.adapter !== 'distributorExcelAdapter' &&
      s.status === 'ok' &&
      !s.is_fallback
  ).length;

  const isDegraded = liveWebOkCount < 2;
  let cacheMeta = {
    cached_at: new Date().toISOString(),
    expires_at: null,
  };

  if (!isDegraded) {
    cacheMeta = saveSearchCache(queryKey, groupedResults, adapterStatuses);
  } else {
    recordCacheMetric('degraded');
  }

  const finalPayload = {
    query: cleanQuery,
    cached: false,
    stale: false,
    revalidating: false,
    degraded: isDegraded,
    cached_at: cacheMeta.cached_at,
    expires_at: cacheMeta.expires_at,
    total_products: groupedResults.length,
    total_offers: groupedResults.reduce((acc, g) => acc + g.offers.length, 0),
    results: groupedResults,
    adapter_statuses: adapterStatuses,
  };

  emit({ type: 'done', payload: finalPayload });
  return finalPayload;
}

module.exports = {
  searchLiveAndCache,
  searchLiveStreaming,
  clearSearchCache,
  getCachedSearch,
  normalizeQueryKey,
  getStoredOffersByEan,
  persistNormalizedOffers,
  runWithConcurrency,
  LIVE_SEARCH_CONCURRENCY,
  CACHE_TTL_MS,
  STALE_MAX_AGE_MS,
};
