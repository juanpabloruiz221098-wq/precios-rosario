const { httpClient, requestWithRetry } = require('../services/httpClient');
const { normalizeProductItem } = require('../services/normalizer');
const { getFallbackItemsForStore } = require('../data/fallbackCatalog');
const { withHostRateLimit } = require('../services/rateLimiter');
const { canAttempt, recordSuccess, recordFailure } = require('../services/circuitBreaker');

const TYNA_TIMEOUT_MS = 7500;
const TYNA_API_BASE = 'https://tyna.estudiorocha.ar';

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
  Origin: 'https://www.tyna.com.ar',
  Referer: 'https://www.tyna.com.ar/',
};

function getAttr(product, code) {
  if (!Array.isArray(product.atributos)) return null;
  const found = product.atributos.find((a) => a && a.codigo === code);
  return found ? found.valor : null;
}

function cleanTynaTitle(raw) {
  return String(raw || '')
    .replace(/\(\s*(?:UNI|BUL|CAJ|PACK)\s*\)\s*$/i, '')
    // Convert "6*2250 cc." into "6 x 2250 cc." before stripping standalone leading asterisks like "*500 gr."
    .replace(/(\d+)\s*\*\s*(\d+)/g, '$1 x $2')
    .replace(/(?<!\d)\*(\d+(?:[.,]\d+)?\s*(?:grs?|g|kg|kgs|ml|cc|lts?|l|uni\.?|unid\.?))/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTynaProduct(prod, store) {
  if (!prod || prod.estado === false) return null;

  const rawPrice = Number(
    prod.price ||
      prod.precio_minorista ||
      (Array.isArray(prod.precios) && prod.precios[0] && prod.precios[0].monto) ||
      0
  );
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) return null;

  const uomCode = String(prod.sap_uom_code || getAttr(prod, 'sap_uom_code') || 'UNIDAD').toUpperCase();
  const baseQty = Number(getAttr(prod, 'sap_base_qty') || 1);
  const uBulto = Number(getAttr(prod, 'sap_u_bulto') || 1);

  const isBulkItem = uomCode !== 'UNIDAD' && Number.isFinite(baseQty) && baseQty > 1;
  const stock = Number(prod.stock || 0);
  const inStock = stock > 0;

  const promoParts = [];
  if (prod.promocion && prod.promocion.activa) {
    promoParts.push(
      prod.promocion.descripcion ||
        (prod.promocion.tipo === 'descuento' ? 'Oferta Mayorista' : 'Promoción Tyna')
    );
  }
  if (!isBulkItem && Number.isFinite(uBulto) && uBulto > 1) {
    promoParts.push(`Mayorista (bulto x${uBulto})`);
  }

  const imageUrl =
    prod.media && Array.isArray(prod.media.imagenes) && prod.media.imagenes[0]
      ? prod.media.imagenes[0]
      : '';

  const productUrl = prod.slug
    ? `https://www.tyna.com.ar/productos/${prod.slug}`
    : store.base_url;

  const ean = prod.bar_code || getAttr(prod, 'sap_bar_code') || null;
  const cleanTitle = cleanTynaTitle(prod.titulo || prod.nombre || prod.name || '');

  return normalizeProductItem({
    ean,
    name: cleanTitle,
    brand: prod.marca || prod.brand || '',
    image_url: imageUrl,
    price: rawPrice,
    pack_qty: isBulkItem ? baseQty : 1,
    price_is_bulk: isBulkItem,
    promo_text: promoParts.join(' · '),
    in_stock: inStock,
    product_url: productUrl,
    store_id: store.id,
    store_name: store.name,
    store_type: store.type,
    store_zone: store.zone,
    adapter_type: store.adapter_type,
    is_fallback: false,
  });
}

async function searchTynaStore(store, query, options = {}) {
  const startedAt = Date.now();
  const limit = options.limit || 20;
  const allowFallback = options.allowFallback !== false;

  const endpoint = `${TYNA_API_BASE}/producto?search=${encodeURIComponent(
    query
  )}&limit=${limit}&page=1`;

  const diagnostics = {
    store_id: store.id,
    store_name: store.name,
    store_type: store.type,
    adapter: 'tynaAdapter',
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
      const response = await withHostRateLimit(TYNA_API_BASE, () =>
        requestWithRetry(() =>
          httpClient.get(endpoint, {
            timeout: TYNA_TIMEOUT_MS,
            headers: BROWSER_HEADERS,
            validateStatus: (status) => status >= 200 && status < 500,
          })
        )
      );

      diagnostics.http_status = response.status;
      diagnostics.elapsed_ms = Date.now() - startedAt;

      if (
        response.status === 200 &&
        response.data &&
        Array.isArray(response.data.data)
      ) {
        const normalized = response.data.data
          .map((prod) => parseTynaProduct(prod, store))
          .filter(Boolean);

        recordSuccess(store.name, diagnostics.elapsed_ms, { itemCount: normalized.length });
        diagnostics.item_count = normalized.length;
        diagnostics.message = `Live Tyna API OK (${normalized.length} productos en ${diagnostics.elapsed_ms}ms)`;
        console.log(`[TYNA-API][${store.name}] ${diagnostics.message}`);
        return { items: normalized, status: diagnostics };
      }

      const reason = `Respuesta inesperada Tyna API (HTTP ${response.status})`;
      console.warn(`[TYNA-API][${store.name}] ${reason}`);
      recordFailure(store.name, reason, {
        permanentLike: response.status === 404 || response.status === 403,
        elapsedMs: diagnostics.elapsed_ms,
      });
      diagnostics.status = 'error';
      diagnostics.message = reason;
    } catch (err) {
      diagnostics.elapsed_ms = Date.now() - startedAt;
      const reason =
        err.code === 'ECONNABORTED' ? `Timeout > ${TYNA_TIMEOUT_MS}ms` : err.message;
      console.warn(`[TYNA-API][${store.name}] Error: ${reason}`);
      recordFailure(store.name, reason, { permanentLike: false, elapsedMs: diagnostics.elapsed_ms });
      diagnostics.status = 'error';
      diagnostics.message = reason;
    }
  }

  if (allowFallback) {
    const fallbackRaw = getFallbackItemsForStore(store, query);
    if (fallbackRaw.length > 0) {
      const fallbackItems = fallbackRaw.map((raw) => normalizeProductItem(raw));
      diagnostics.status = 'fallback';
      diagnostics.is_fallback = true;
      diagnostics.item_count = fallbackItems.length;
      diagnostics.message = `${diagnostics.message} · Fallback transparente activo (${fallbackItems.length} ítems)`;
      return { items: fallbackItems, status: diagnostics };
    }
  }

  return { items: [], status: diagnostics };
}

module.exports = {
  searchTynaStore,
  parseTynaProduct,
  cleanTynaTitle,
  TYNA_TIMEOUT_MS,
};
