const { db, getAllStores } = require('../db/database');
const { searchVtexStore } = require('../adapters/vtexAdapter');
const { searchRosarioHtmlStore } = require('../adapters/rosarioHtmlAdapter');
const { searchTynaStore } = require('../adapters/tynaAdapter');
const { searchWooCommerceStore } = require('../adapters/woocommerceAdapter');
const { searchTiendanubeStore } = require('../adapters/tiendanubeAdapter');
const { searchCafferataStore } = require('../adapters/cafferataAdapter');
const { searchPublicCatalogStore } = require('../adapters/publicCatalogAdapter');
const { searchDistributors } = require('../adapters/distributorExcelAdapter');
const { matchAndGroupProducts } = require('./matcher');
const { stripAccents, extractMeasure } = require('./normalizer');
const { httpClient } = require('./httpClient');
const {
  getStoredOffersByEan,
  persistNormalizedOffers,
  runWithConcurrency,
  LIVE_SEARCH_CONCURRENCY,
} = require('./cacheService');

const EAN_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutos fresco por EAN escaneado

const STOPWORDS = new Set([
  'de',
  'la',
  'el',
  'los',
  'las',
  'del',
  'en',
  'con',
  'sin',
  'por',
  'para',
  'tipo',
  'sabor',
  'x',
  'un',
  'uni',
  'unid',
  'unidad',
  'unidades',
  'pack',
  'botella',
  'lata',
  'paquete',
  'bolsa',
  'caja',
  'sachet',
  'envase',
  'pet',
  'descartable',
  'retornable',
  'clasico',
  'clasica',
  'tradicional',
  'suave',
  'original',
  'elaborada',
  'palo',
]);

function normalizeStoreKey(name) {
  return stripAccents(String(name || ''))
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function storeNamesMatch(a, b) {
  const ka = normalizeStoreKey(a);
  const kb = normalizeStoreKey(b);
  if (!ka || !kb) return false;
  return ka === kb || ka.includes(kb) || kb.includes(ka);
}

/**
 * Extracts a concise, high-recall keyword query from a resolved product title & brand
 * so Rosario-local stores that don't index numeric EANs (La Gallega, La Reina, Imán,
 * Tyna, WooCommerce shops) still return the exact same item for cross-store comparison.
 */
function buildSearchKeywordFromProduct(displayName, brand = '', unitValue = null, unitType = null) {
  const cleanBrand = stripAccents(brand || '').toLowerCase().trim();
  const cleanTitle = stripAccents(displayName || '')
    .toLowerCase()
    .replace(/[^a-z0-9.,\s]/g, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:kg|grs?|g|ml|cc|lts?|l|u|un|uni|unid)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const words = cleanTitle
    .split(' ')
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));

  const picked = [];
  if (cleanBrand && cleanBrand.length >= 3) {
    picked.push(cleanBrand);
  }
  for (const w of words) {
    if (picked.some((p) => p.includes(w) || w.includes(p))) continue;
    picked.push(w);
    if (picked.length >= 3) break;
  }

  let measureHint = '';
  if (Number.isFinite(Number(unitValue)) && Number(unitValue) > 0 && unitType && unitType !== 'u') {
    const uv = Number(unitValue);
    if (unitType === 'g' && uv >= 1000 && uv % 1000 === 0) {
      measureHint = `${uv / 1000} kg`;
    } else if (unitType === 'ml' && uv >= 1000) {
      measureHint = `${Number((uv / 1000).toFixed(2))} l`;
    } else if (unitType === 'kg' || unitType === 'l') {
      measureHint = `${uv} ${unitType}`;
    } else if (uv >= 100) {
      measureHint = `${uv} ${unitType}`;
    }
  }

  const base = picked.join(' ').trim();
  if (!base) return String(displayName || '').trim().slice(0, 32);
  return `${base}${measureHint ? ` ${measureHint}` : ''}`.trim();
}

/**
 * Public read-only barcode identity lookup (OpenFoodFacts) used ONLY if no Argentine
 * catalog returned a product name for the scanned EAN.
 */
async function resolveIdentityFromOpenFoodFacts(ean) {
  try {
    const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(
      ean
    )}.json?fields=product_name,product_name_es,brands,quantity,image_front_small_url`;
    const res = await httpClient.get(url, {
      timeout: 3500,
      headers: {
        'User-Agent': 'PreciosRosario/1.0 (https://precios-rosario.onrender.com)',
        Accept: 'application/json',
      },
      validateStatus: (s) => s >= 200 && s < 500,
    });
    if (res.status === 200 && res.data && res.data.status === 1 && res.data.product) {
      const p = res.data.product;
      const name = String(p.product_name_es || p.product_name || '').trim();
      const brand = String(p.brands || '').split(',')[0].trim();
      const quantity = String(p.quantity || '').trim();
      if (!name) return null;
      const fullTitle = [name, brand && !name.toLowerCase().includes(brand.toLowerCase()) ? brand : '', quantity]
        .filter(Boolean)
        .join(' ')
        .trim();
      const measure = extractMeasure(fullTitle);
      return {
        name: fullTitle,
        brand,
        image_url: p.image_front_small_url || '',
        unit_value: measure.unit_value,
        unit_type: measure.unit_type,
      };
    }
  } catch (_err) {
    // Silent fallback: OpenFoodFacts is strictly optional
  }
  return null;
}

function getEanCache(ean) {
  const key = `ean:${ean}`;
  const row = db.prepare('SELECT * FROM search_cache WHERE query_key = ?').get(key);
  if (!row) return null;
  const expiresAt = new Date(row.expires_at).getTime();
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    return null;
  }
  try {
    return {
      cached_at: row.created_at,
      expires_at: row.expires_at,
      payload: JSON.parse(row.results_json),
      adapter_statuses: JSON.parse(row.adapter_status_json),
    };
  } catch (_err) {
    return null;
  }
}

function saveEanCache(ean, payload, adapterStatuses) {
  const key = `ean:${ean}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + EAN_CACHE_TTL_MS);
  db.prepare(
    `INSERT INTO search_cache (query_key, results_json, adapter_status_json, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(query_key) DO UPDATE SET
       results_json = excluded.results_json,
       adapter_status_json = excluded.adapter_status_json,
       created_at = excluded.created_at,
       expires_at = excluded.expires_at`
  ).run(
    key,
    JSON.stringify(payload),
    JSON.stringify(adapterStatuses),
    now.toISOString(),
    expiresAt.toISOString()
  );
  return { cached_at: now.toISOString(), expires_at: expiresAt.toISOString() };
}

/**
 * Computes the in-store aisle comparison summary ("Estoy comprando en X"):
 * - Highlights the exact price at the user's current store (if listed)
 * - Lists every other store where the same product is cheaper, with exact ARS & % savings
 * - Produces a clear verdict ('best' | 'cheaper_elsewhere' | 'not_listed' | 'no_store_selected')
 */
function buildCurrentStoreSummary(product, requestedStoreName = '') {
  const cleanStore = String(requestedStoreName || '').trim();
  const offers = product && Array.isArray(product.offers) ? product.offers : [];

  if (!cleanStore) {
    return {
      requested_store: '',
      offer: null,
      cheaper_stores: [],
      other_stores: offers,
      verdict: 'no_store_selected',
      verdict_title: 'Elegí en qué local estás comprando',
      verdict_detail:
        offers.length > 0
          ? `Mejor precio encontrado: $${Math.round(offers[0].price)} en ${offers[0].store_name}`
          : 'Sin ofertas activas para este código.',
    };
  }

  const currentOffer = offers.find((o) => storeNamesMatch(o.store_name, cleanStore)) || null;
  const otherStores = offers.filter((o) => o !== currentOffer);

  if (!currentOffer) {
    const best = offers[0] || null;
    return {
      requested_store: cleanStore,
      offer: null,
      cheaper_stores: [],
      other_stores: otherStores,
      verdict: 'not_listed',
      verdict_title: `${cleanStore} no publicó este código online`,
      verdict_detail: best
        ? `Referencia en otros comercios desde $${Math.round(best.price)} (${best.store_name}). Podés ingresar el precio de la góndola para comparar.`
        : 'No encontramos precios publicados todavía.',
    };
  }

  const cheaperStores = otherStores
    .filter((o) => !o.is_outlier && o.price < currentOffer.price)
    .map((o) => {
      const diff = Number((currentOffer.price - o.price).toFixed(2));
      const pct = currentOffer.price > 0 ? Math.round((diff / currentOffer.price) * 100) : 0;
      return {
        ...o,
        diff_amount: diff,
        diff_pct: pct,
      };
    });

  const moreExpensiveStores = otherStores
    .filter((o) => o.price >= currentOffer.price)
    .map((o) => ({
      ...o,
      diff_amount: Number((o.price - currentOffer.price).toFixed(2)),
    }));

  if (cheaperStores.length === 0) {
    const highestOther = moreExpensiveStores[moreExpensiveStores.length - 1];
    const saveVsMax = highestOther ? Math.round(highestOther.price - currentOffer.price) : 0;
    return {
      requested_store: cleanStore,
      offer: currentOffer,
      cheaper_stores: [],
      other_stores: otherStores,
      verdict: 'best',
      verdict_title: '¡Conviene acá! Es el mejor precio de Rosario',
      verdict_detail:
        saveVsMax > 0
          ? `Ahorrás hasta $${saveVsMax} frente a ${highestOther.store_name}.`
          : `Comparado en ${offers.length} ${offers.length === 1 ? 'comercio' : 'comercios'}.`,
    };
  }

  const bestCheaper = cheaperStores[0];
  return {
    requested_store: cleanStore,
    offer: currentOffer,
    cheaper_stores: cheaperStores,
    other_stores: otherStores,
    verdict: 'cheaper_elsewhere',
    verdict_title: `Más barato en ${bestCheaper.store_name} (-${bestCheaper.diff_pct}%)`,
    verdict_detail: `En ${bestCheaper.store_name} está $${Math.round(
      bestCheaper.diff_amount
    )} más barato ($${Math.round(bestCheaper.price)} vs $${Math.round(currentOffer.price)}).`,
  };
}

/**
 * Checks whether a Phase-2 text-matched candidate item belongs to the exact same SKU
 * as the scanned EAN product (same unit measure, strong token match, zero EAN conflict).
 */
function isCompatiblePhase2Candidate(candidate, anchor, scannedEan) {
  if (!candidate || !anchor) return false;
  // Hard barrier: if candidate carries a DIFFERENT barcode, never merge it!
  if (candidate.ean && candidate.ean !== scannedEan) return false;
  if (candidate.ean && candidate.ean === scannedEan) return true;

  // Measure check: must match normalized unit/size within 8%
  const toBase = (val, type) => {
    const v = Number(val) || 1;
    if (type === 'kg') return { dim: 'mass', amt: v * 1000 };
    if (type === 'g') return { dim: 'mass', amt: v };
    if (type === 'l') return { dim: 'vol', amt: v * 1000 };
    if (type === 'ml') return { dim: 'vol', amt: v };
    return { dim: 'unit', amt: v };
  };
  const mA = toBase(anchor.unit_value, anchor.unit_type);
  const mC = toBase(candidate.unit_value, candidate.unit_type);
  if (mA.dim !== mC.dim) return false;
  const ratio = Math.max(mA.amt, mC.amt) / Math.max(1, Math.min(mA.amt, mC.amt));
  if (ratio > 1.08) return false;

  // Variant conflict guard (zero/sin azucar/light/descremada/sin palo)
  const variantFlags = [
    /\bsin\s+azucar\b|\bzero\b|\blight\b/i,
    /\bdescremad[oa]\b/i,
    /\benter[oa]\b/i,
    /\bsin\s+palo\b|\bdespalada\b/i,
    /\bsin\s+tacc\b|\bsin\s+gluten\b/i,
    /\bintegral\b/i,
    /\bcompuesta\b|\bhierbas\b|\bmenta\b|\bnaranja\b|\blimon\b/i,
  ];
  const nA = stripAccents(anchor.normalized_name || anchor.raw_name || '').toLowerCase();
  const nC = stripAccents(candidate.normalized_name || candidate.raw_name || '').toLowerCase();
  for (const re of variantFlags) {
    if (re.test(nA) !== re.test(nC)) return false;
  }

  // Brand + significant token overlap
  const bA = stripAccents(anchor.brand || '').toLowerCase().trim();
  if (bA && bA.length >= 3 && !nC.includes(bA) && !stripAccents(candidate.brand || '').toLowerCase().includes(bA)) {
    return false;
  }

  const toks = (s) =>
    s
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));

  const setA = new Set(toks(nA));
  const setC = new Set(toks(nC));
  if (!setA.size || !setC.size) return false;
  let common = 0;
  for (const t of setA) {
    if (setC.has(t)) common++;
  }
  const overlap = common / Math.min(setA.size, setC.size);
  return overlap >= 0.5;
}

/**
 * Two-phase live EAN barcode lookup across all 27 Rosario stores:
 *  Phase 1: Exact EAN lookup in SQLite + local distributors + all VTEX supermarkets/pharmacies.
 *  Phase 2: Once product name/brand/measure is identified (from Phase 1 or OpenFoodFacts),
 *           automatically searches Rosario-local stores (La Gallega, La Reina, Imán, Tyna,
 *           Almacén Saludable, Vinoteca Campos, AmproWINE, Distributors) by resolved name
 *           so scanning a barcode inside ANY Rosario shop shows BOTH that shop's price
 *           AND the full multi-store comparison!
 */
async function lookupProductByEan(rawEan, { storeName = '', forceRefresh = false } = {}) {
  const startedAt = Date.now();
  const ean = String(rawEan || '').replace(/\D/g, '');
  if (ean.length < 8 || ean.length > 14) {
    throw new Error('Código de barras inválido. Debe tener entre 8 y 14 dígitos (EAN-8 / EAN-13).');
  }

  if (!forceRefresh) {
    const cached = getEanCache(ean);
    if (cached && cached.payload && cached.payload.product) {
      return {
        ...cached.payload,
        cached: true,
        cached_at: cached.cached_at,
        expires_at: cached.expires_at,
        elapsed_ms: Date.now() - startedAt,
        current_store: buildCurrentStoreSummary(cached.payload.product, storeName),
      };
    }
  }

  const stores = getAllStores();
  const prioritizeRequested = (list) =>
    [...list].sort((a, b) => {
      const aMatch = storeNamesMatch(a.name, storeName) ? 0 : 1;
      const bMatch = storeNamesMatch(b.name, storeName) ? 0 : 1;
      return aMatch - bMatch;
    });

  const vtexStores = prioritizeRequested(
    stores.filter(
      (s) => s.adapter_type === 'vtex' && s.name.toLowerCase() !== 'hiper libertad rosario'
    )
  );
  const localNonVtexStores = prioritizeRequested(
    stores.filter(
      (s) =>
        (s.adapter_type === 'rosario_html' &&
          !['supermercados dar', 'supermercados arcoiris'].includes(s.name.toLowerCase())) ||
        s.adapter_type === 'tyna_api' ||
        s.adapter_type === 'woocommerce_api' ||
        s.adapter_type === 'tiendanube_html' ||
        s.adapter_type === 'cafferata_html' ||
        s.adapter_type === 'padano_html' ||
        s.adapter_type === 'pedix_html' ||
        s.adapter_type === 'vintage_html'
    )
  );

  const adapterStatuses = [];
  const exactItems = [];

  // 1a. Stored SQLite offers (previous live scans + SEPA oficial AR-S + local distributors)
  const storedOffers = getStoredOffersByEan(ean);
  if (storedOffers.length > 0) {
    exactItems.push(...storedOffers);
  }

  // 1b. Local distributors direct EAN match
  const distEan = searchDistributors(ean);
  if (distEan && Array.isArray(distEan.items) && distEan.items.length > 0) {
    exactItems.push(...distEan.items);
  }

  // 1c. Live VTEX exact EAN search across all chains
  const vtexTasks = vtexStores.map((store) => ({
    label: store.name,
    run: () => searchVtexStore(store, ean, { limit: 6, allowFallback: false }),
  }));

  await runWithConcurrency(vtexTasks, LIVE_SEARCH_CONCURRENCY, (outcome) => {
    if (outcome.status === 'fulfilled' && outcome.value) {
      const { items = [], status } = outcome.value;
      if (items.length > 0) exactItems.push(...items);
      if (status) adapterStatuses.push(status);
    }
  });

  // Determine anchor product identity (name + brand + measure)
  let anchorItem = exactItems.find((it) => !it.is_fallback) || exactItems[0] || null;
  let resolvedVia = exactItems.length > 0 ? 'ean_exact' : 'none';
  let offIdentity = null;

  if (!anchorItem) {
    offIdentity = await resolveIdentityFromOpenFoodFacts(ean);
    if (offIdentity) {
      resolvedVia = 'openfoodfacts';
      anchorItem = {
        raw_name: offIdentity.name,
        normalized_name: stripAccents(offIdentity.name).toLowerCase(),
        brand: offIdentity.brand,
        image_url: offIdentity.image_url,
        unit_value: offIdentity.unit_value,
        unit_type: offIdentity.unit_type,
      };
    }
  }

  const enrichedItems = [...exactItems];
  let resolvedKeyword = '';

  // Phase 2: Cross-store Rosario local lookup using resolved product name!
  if (anchorItem) {
    resolvedKeyword = buildSearchKeywordFromProduct(
      anchorItem.raw_name || anchorItem.normalized_name,
      anchorItem.brand,
      anchorItem.unit_value,
      anchorItem.unit_type
    );

    if (resolvedKeyword.length >= 3) {
      const phase2Stores =
        resolvedVia === 'openfoodfacts'
          ? prioritizeRequested([...localNonVtexStores, ...vtexStores.slice(0, 6)])
          : localNonVtexStores;

      const phase2Tasks = phase2Stores.map((store) => ({
        label: store.name,
        run: () => {
          if (store.adapter_type === 'rosario_html') {
            return searchRosarioHtmlStore(store, resolvedKeyword, { limit: 16, allowFallback: false });
          }
          if (store.adapter_type === 'tyna_api') {
            return searchTynaStore(store, resolvedKeyword, { limit: 12, allowFallback: false });
          }
          if (store.adapter_type === 'woocommerce_api') {
            return searchWooCommerceStore(store, resolvedKeyword, { limit: 10 });
          }
          if (store.adapter_type === 'tiendanube_html') {
            return searchTiendanubeStore(store, resolvedKeyword, { limit: 10 });
          }
          if (store.adapter_type === 'cafferata_html') {
            return searchCafferataStore(store, resolvedKeyword, { limit: 10 });
          }
          if (
            store.adapter_type === 'padano_html' ||
            store.adapter_type === 'pedix_html' ||
            store.adapter_type === 'vintage_html'
          ) {
            return searchPublicCatalogStore(store, resolvedKeyword, { limit: 10 });
          }
          return searchVtexStore(store, resolvedKeyword, { limit: 10, allowFallback: false });
        },
      }));

      // Also check local distributors by resolved keyword
      const distByName = searchDistributors(resolvedKeyword);
      const phase2RawCandidates = [];
      if (distByName && Array.isArray(distByName.items)) {
        phase2RawCandidates.push(...distByName.items);
      }

      await runWithConcurrency(phase2Tasks, LIVE_SEARCH_CONCURRENCY, (outcome) => {
        if (outcome.status === 'fulfilled' && outcome.value) {
          const { items = [], status } = outcome.value;
          if (items.length > 0) phase2RawCandidates.push(...items);
          if (status) adapterStatuses.push(status);
        }
      });

      const alreadyHaveStores = new Set(exactItems.map((it) => it.store_id));
      let addedLocal = 0;

      for (const cand of phase2RawCandidates) {
        if (alreadyHaveStores.has(cand.store_id)) continue;
        if (!isCompatiblePhase2Candidate(cand, anchorItem, ean)) continue;
        // Attach the scanned EAN for unified grouping across all Rosario stores
        enrichedItems.push({
          ...cand,
          ean: cand.ean || ean,
        });
        alreadyHaveStores.add(cand.store_id);
        addedLocal += 1;
      }

      if (addedLocal > 0) {
        resolvedVia = `${resolvedVia}+rosario_cross`;
      }
    }
  }

  // Persist real offers to SQLite so future scans, autocomplete & history benefit immediately
  if (enrichedItems.length > 0) {
    persistNormalizedOffers(enrichedItems);
  }

  const grouped = matchAndGroupProducts(enrichedItems);
  const primaryProduct =
    grouped.find((g) => g.ean === ean) ||
    grouped[0] ||
    (offIdentity
      ? {
          id: `ean-${ean}`,
          ean,
          display_name: offIdentity.name,
          normalized_name: stripAccents(offIdentity.name).toLowerCase(),
          brand: offIdentity.brand,
          image_url: offIdentity.image_url,
          unit_value: offIdentity.unit_value,
          unit_type: offIdentity.unit_type,
          measure_label: `${offIdentity.unit_value} ${offIdentity.unit_type}`,
          unit_price_label: '$/u',
          best_price: 0,
          best_unit_price: 0,
          best_store_name: '',
          max_price: 0,
          savings_amount: 0,
          savings_pct: 0,
          offers: [],
        }
      : null);

  const basePayload = {
    ean,
    found: Boolean(primaryProduct && primaryProduct.offers && primaryProduct.offers.length > 0),
    identity_only: Boolean(primaryProduct && (!primaryProduct.offers || primaryProduct.offers.length === 0)),
    resolved_via: resolvedVia,
    resolved_keyword: resolvedKeyword,
    product: primaryProduct,
    alternatives: grouped.filter((g) => g !== primaryProduct).slice(0, 4),
    adapter_statuses: adapterStatuses,
  };

  let cacheMeta = { cached_at: new Date().toISOString(), expires_at: null };
  if (basePayload.found) {
    cacheMeta = saveEanCache(ean, basePayload, adapterStatuses);
  }

  return {
    ...basePayload,
    cached: false,
    cached_at: cacheMeta.cached_at,
    expires_at: cacheMeta.expires_at,
    elapsed_ms: Date.now() - startedAt,
    current_store: buildCurrentStoreSummary(primaryProduct, storeName),
  };
}

module.exports = {
  lookupProductByEan,
  buildSearchKeywordFromProduct,
  buildCurrentStoreSummary,
  isCompatiblePhase2Candidate,
  storeNamesMatch,
};
