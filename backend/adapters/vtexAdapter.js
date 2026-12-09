const { httpClient, requestWithRetry } = require('../services/httpClient');
const { normalizeProductItem } = require('../services/normalizer');
const { getFallbackItemsForStore } = require('../data/fallbackCatalog');
const { withHostRateLimit } = require('../services/rateLimiter');
const { canAttempt, recordSuccess, recordFailure } = require('../services/circuitBreaker');

const VTEX_TIMEOUT_MS = 7500;

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
};

function extractVtexPromo(commertialOffer, price) {
  if (!commertialOffer) return '';

  const promoParts = [];
  const teasers =
    commertialOffer.PromotionTeasers || commertialOffer.Teasers || [];

  if (Array.isArray(teasers)) {
    for (const t of teasers) {
      let name = t && (t.Name || t['<Name>k__BackingField']);
      if (name && typeof name === 'string' && name.trim()) {
        // Clean verbose internal VTEX campaign suffixes (e.g. "PROMO-2do al 50% Max 48 unidades Combinable ...")
        name = name
          .replace(/^PROMO[-\s]*/i, '')
          .replace(/\s*(?:Max|Máx)\s+\d+\s+unidades.*$/i, '')
          .replace(/\s*Combinable.*$/i, '')
          .replace(/\s*-Reg-.*$/i, '')
          .trim();
        if (name && !promoParts.includes(name)) {
          promoParts.push(name);
        }
      }
    }
  }

  // Guard against abnormal ListPrice values (e.g., Jumbo occasionally sends ListPrice in 100x scale)
  const listPrice = Number(commertialOffer.ListPrice);
  if (
    promoParts.length === 0 &&
    Number.isFinite(listPrice) &&
    listPrice > price &&
    listPrice <= price * 2.5
  ) {
    const pct = Math.round(((listPrice - price) / listPrice) * 100);
    if (pct >= 5 && pct <= 75) {
      promoParts.push(`${pct}% OFF`);
    }
  }

  return promoParts.slice(0, 2).join(' · ');
}

function parseVtexProduct(product, store) {
  const items = Array.isArray(product.items) ? product.items : [];
  if (!items.length) return null;

  // Pick first IN-STOCK item/seller with a valid price, else fallback to first priced item
  let chosenItem = items[0];
  let chosenOffer = null;

  for (const item of items) {
    const sellers = Array.isArray(item.sellers) ? item.sellers : [];
    const inStockSeller = sellers.find(
      (s) =>
        s.commertialOffer &&
        s.commertialOffer.Price > 0 &&
        s.commertialOffer.IsAvailable !== false &&
        Number(s.commertialOffer.AvailableQuantity ?? 1) > 0
    );
    if (inStockSeller) {
      chosenItem = item;
      chosenOffer = inStockSeller.commertialOffer;
      break;
    }
    if (!chosenOffer) {
      const anyPriced =
        sellers.find((s) => s.sellerDefault && s.commertialOffer && s.commertialOffer.Price > 0) ||
        sellers.find((s) => s.commertialOffer && s.commertialOffer.Price > 0);
      if (anyPriced) {
        chosenItem = item;
        chosenOffer = anyPriced.commertialOffer;
      }
    }
  }

  if (!chosenOffer || !chosenOffer.Price || chosenOffer.Price <= 0) {
    return null;
  }

  const price = Number(chosenOffer.Price);
  const inStock =
    chosenOffer.IsAvailable !== false &&
    Number(chosenOffer.AvailableQuantity ?? 1) > 0;

  const imageUrl =
    chosenItem.images && chosenItem.images[0] && chosenItem.images[0].imageUrl
      ? chosenItem.images[0].imageUrl
      : '';

  let productUrl = product.link || '';
  if (!productUrl && product.linkText) {
    productUrl = `${store.base_url.replace(/\/$/, '')}/${product.linkText}/p`;
  }

  const rawName = product.productName || chosenItem.nameComplete || chosenItem.name || '';
  const promoText = extractVtexPromo(chosenOffer, price);

  // Detect weighable VTEX items (meat, deli, produce): when measurementUnit === 'kg',
  // VTEX Argentina reports `commertialOffer.Price` as price per 1 KG and `unitMultiplier`
  // as the approximate piece/tray weight (e.g. 0.5kg, 0.8kg, 1.3kg).
  const measUnit = String(chosenItem.measurementUnit || '').trim().toLowerCase();
  const unitMult = Number(chosenItem.unitMultiplier || 1);
  const isWeighableKg = measUnit === 'kg';

  // Detect if the VTEX product title itself is a multipack SKU (e.g., "Pack x 6")
  const isMultipackSku = !isWeighableKg && /\b(?:pack|bulto|caja)\s*(?:x|×)\s*\d+\b/i.test(rawName);

  const normalized = normalizeProductItem({
    ean: chosenItem.ean || null,
    name: rawName,
    brand: product.brand || '',
    image_url: imageUrl,
    price,
    promo_text: promoText,
    in_stock: inStock,
    product_url: productUrl,
    is_multipack_sku: isMultipackSku,
    explicit_measure: isWeighableKg ? { unit_value: 1, unit_type: 'kg' } : null,
    store_id: store.id,
    store_name: store.name,
    store_type: store.type,
    store_zone: store.zone,
    adapter_type: store.adapter_type,
    is_fallback: false,
  });

  return {
    ...normalized,
    categories: Array.isArray(product.categories) ? product.categories : [],
    measurement_unit: measUnit || 'un',
    unit_multiplier: Number.isFinite(unitMult) && unitMult > 0 ? unitMult : 1,
  };
}

async function searchVtexStore(store, query, options = {}) {
  const startedAt = Date.now();
  const limit = options.limit || 20;
  const allowFallback = options.allowFallback !== false;

  const baseUrl = store.base_url.replace(/\/$/, '');
  const cleanQuery = String(query || '').trim();
  const isEanQuery = /^\d{8,14}$/.test(cleanQuery);
  const endpoint = isEanQuery
    ? `${baseUrl}/api/catalog_system/pub/products/search?fq=alternateIds_Ean:${encodeURIComponent(
        cleanQuery
      )}`
    : `${baseUrl}/api/catalog_system/pub/products/search?ft=${encodeURIComponent(
        cleanQuery
      )}&_from=0&_to=${limit - 1}`;

  const diagnostics = {
    store_id: store.id,
    store_name: store.name,
    store_type: store.type,
    adapter: 'vtexAdapter',
    endpoint,
    status: 'ok',
    http_status: null,
    item_count: 0,
    is_fallback: false,
    elapsed_ms: 0,
    message: '',
  };

  const circuit = canAttempt(store.name);
  if (!circuit.allowed) {
    diagnostics.status = 'circuit_open';
    diagnostics.elapsed_ms = 0;
    diagnostics.message = `Circuito abierto (${circuit.last_error || 'fallos repetidos'}). Reintento en ${circuit.remaining_sec}s.`;
  } else {
    try {
      const response = await withHostRateLimit(baseUrl, () =>
        requestWithRetry(() =>
          httpClient.get(endpoint, {
            timeout: VTEX_TIMEOUT_MS,
            headers: {
              ...BROWSER_HEADERS,
              Referer: `${baseUrl}/`,
              Origin: baseUrl,
            },
            // VTEX returns 200 or 206 Partial Content for paginated queries
            validateStatus: (status) => status >= 200 && status < 500,
          })
        )
      );

      diagnostics.http_status = response.status;
      diagnostics.elapsed_ms = Date.now() - startedAt;

      if ((response.status === 200 || response.status === 206) && Array.isArray(response.data)) {
        const normalized = response.data
          .map((prod) => parseVtexProduct(prod, store))
          .filter(Boolean);

        recordSuccess(store.name, diagnostics.elapsed_ms, { itemCount: normalized.length });
        diagnostics.item_count = normalized.length;
        diagnostics.message = `Live VTEX OK (${normalized.length} productos en ${diagnostics.elapsed_ms}ms)`;
        console.log(`[VTEX][${store.name}] ${diagnostics.message}`);
        return { items: normalized, status: diagnostics };
      }

      const reason = `Respuesta inesperada VTEX (HTTP ${response.status}, tipo=${typeof response.data})`;
      console.warn(`[VTEX][${store.name}] ${reason} -> ${endpoint}`);
      recordFailure(store.name, reason, {
        permanentLike: response.status === 404 || response.status === 403,
        elapsedMs: diagnostics.elapsed_ms,
      });
      diagnostics.status = 'error';
      diagnostics.message = reason;
    } catch (err) {
      diagnostics.elapsed_ms = Date.now() - startedAt;
      const reason = err.code === 'ECONNABORTED' ? `Timeout > ${VTEX_TIMEOUT_MS}ms` : err.message;
      console.warn(`[VTEX][${store.name}] Error consultando ${endpoint}: ${reason}`);
      recordFailure(store.name, reason, { permanentLike: false, elapsedMs: diagnostics.elapsed_ms });
      diagnostics.status = 'error';
      diagnostics.message = reason;
    }
  }

  // Fallback only if live request failed
  if (allowFallback) {
    const fallbackRaw = getFallbackItemsForStore(store, query);
    if (fallbackRaw.length > 0) {
      const fallbackItems = fallbackRaw.map((raw) => normalizeProductItem(raw));
      diagnostics.status = 'fallback';
      diagnostics.is_fallback = true;
      diagnostics.item_count = fallbackItems.length;
      diagnostics.message = `${diagnostics.message} · Usando ${fallbackItems.length} precios de respaldo Rosario`;
      return { items: fallbackItems, status: diagnostics };
    }
  }

  return { items: [], status: diagnostics };
}

/**
 * Fetches an entire VTEX category path (e.g., "321/322" for Carrefour Carne Vacuna)
 * using paginated `_from/_to` calls up to `maxItems`.
 */
async function fetchVtexCategory(store, categoryPath, { maxItems = 50, timeoutMs = 9500 } = {}) {
  const baseUrl = store.base_url.replace(/\/$/, '');
  const cleanPath = String(categoryPath || '').replace(/^\/+|\/+$/g, '');
  if (!cleanPath) return { items: [], error: 'Ruta de categoría vacía' };

  const allItems = [];
  const pageSize = Math.min(50, Math.max(10, maxItems));
  let from = 0;

  while (from < maxItems) {
    const to = Math.min(maxItems - 1, from + pageSize - 1);
    const endpoint = `${baseUrl}/api/catalog_system/pub/products/search?fq=C:/${cleanPath}/&_from=${from}&_to=${to}`;
    try {
      const response = await withHostRateLimit(
        baseUrl,
        () =>
          requestWithRetry(() =>
            httpClient.get(endpoint, {
              timeout: timeoutMs,
              headers: {
                ...BROWSER_HEADERS,
                Referer: `${baseUrl}/`,
                Origin: baseUrl,
              },
              validateStatus: (status) => status >= 200 && status < 500,
            })
          ),
        { maxConcurrent: 2, minSpacingMs: 180 }
      );

      if ((response.status === 200 || response.status === 206) && Array.isArray(response.data)) {
        const parsed = response.data.map((p) => parseVtexProduct(p, store)).filter(Boolean);
        allItems.push(...parsed);
        if (response.data.length < pageSize) break;
        from += pageSize;
      } else {
        return { items: allItems, error: `HTTP ${response.status} en C:/${cleanPath}/` };
      }
    } catch (err) {
      return { items: allItems, error: err.message };
    }
  }

  return { items: allItems, error: null };
}

module.exports = {
  searchVtexStore,
  parseVtexProduct,
  fetchVtexCategory,
  VTEX_TIMEOUT_MS,
};
