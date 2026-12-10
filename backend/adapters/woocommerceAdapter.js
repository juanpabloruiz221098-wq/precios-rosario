const { httpClient, requestWithRetry } = require('../services/httpClient');
const { normalizeProductItem } = require('../services/normalizer');
const { withHostRateLimit } = require('../services/rateLimiter');
const { canAttempt, recordSuccess, recordFailure } = require('../services/circuitBreaker');

const WOOCOMMERCE_TIMEOUT_MS = 7500;

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
};

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#039;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseMinorPrice(rawVal, minorUnit) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return 0;
  const num = Number(String(rawVal).replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(num) || num <= 0) return 0;
  const divisor = Math.pow(10, minorUnit);
  return Number((num / divisor).toFixed(2));
}

function parseWooCommerceProduct(product, store) {
  if (!product || typeof product !== 'object') return null;

  const prices = product.prices || {};
  const minorUnitRaw = Number(prices.currency_minor_unit);
  const minorUnit = Number.isInteger(minorUnitRaw) && minorUnitRaw >= 0 && minorUnitRaw <= 4 ? minorUnitRaw : 2;

  let price = parseMinorPrice(prices.price, minorUnit);
  if (price <= 0 && prices.price_range && prices.price_range.min_amount) {
    price = parseMinorPrice(prices.price_range.min_amount, minorUnit);
  }
  if (!Number.isFinite(price) || price <= 0) return null;

  const regularPrice = parseMinorPrice(prices.regular_price, minorUnit);
  let promoText = '';
  if (
    regularPrice > price &&
    regularPrice <= price * 2.5
  ) {
    const pct = Math.round(((regularPrice - price) / regularPrice) * 100);
    if (pct >= 5 && pct <= 75) {
      promoText = `${pct}% OFF`;
    }
  } else if (product.on_sale) {
    promoText = 'Oferta';
  }

  const rawName = decodeHtmlEntities(product.name || '');
  if (!rawName) return null;

  const skuClean = String(product.sku || '').trim();
  const ean = /^\d{8,14}$/.test(skuClean) ? skuClean : null;

  const brand =
    Array.isArray(product.brands) && product.brands[0] && product.brands[0].name
      ? decodeHtmlEntities(product.brands[0].name)
      : '';

  const imageUrl =
    Array.isArray(product.images) && product.images[0]
      ? product.images[0].src || product.images[0].thumbnail || ''
      : '';

  const productUrl = product.permalink || store.base_url;
  const inStock = product.is_in_stock !== false;

  const isMultipackSku = /\b(?:pack|bulto|caja)\s*(?:x|×)\s*\d+\b/i.test(rawName);

  return normalizeProductItem({
    ean,
    name: rawName,
    brand,
    image_url: imageUrl,
    price,
    promo_text: promoText,
    in_stock: inStock,
    product_url: productUrl,
    is_multipack_sku: isMultipackSku,
    store_id: store.id,
    store_name: store.name,
    store_type: store.type,
    store_zone: store.zone,
    adapter_type: store.adapter_type,
    is_fallback: false,
  });
}

async function searchWooCommerceStore(store, query, options = {}) {
  const startedAt = Date.now();
  const limit = Math.min(Math.max(Number(options.limit) || 18, 1), 40);
  const baseUrl = store.base_url.replace(/\/$/, '');
  const cleanQuery = String(query || '').trim();
  const endpoint = `${baseUrl}/wp-json/wc/store/v1/products?search=${encodeURIComponent(
    cleanQuery
  )}&per_page=${limit}`;

  const diagnostics = {
    store_id: store.id,
    store_name: store.name,
    store_type: store.type,
    adapter: 'woocommerceAdapter',
    endpoint,
    status: 'ok',
    http_status: null,
    item_count: 0,
    is_fallback: false,
    elapsed_ms: 0,
    message: '',
  };

  if (!cleanQuery) {
    diagnostics.message = 'Consulta vacía';
    return { items: [], status: diagnostics };
  }

  const circuit = canAttempt(store.name);
  if (!circuit.allowed) {
    diagnostics.status = 'circuit_open';
    diagnostics.message = `Circuito abierto (${circuit.last_error || 'fallos repetidos'}). Reintento en ${circuit.remaining_sec}s.`;
    return { items: [], status: diagnostics };
  }

  try {
    const response = await withHostRateLimit(baseUrl, () =>
      requestWithRetry(() =>
        httpClient.get(endpoint, {
          timeout: WOOCOMMERCE_TIMEOUT_MS,
          headers: {
            ...BROWSER_HEADERS,
            Referer: `${baseUrl}/`,
            Origin: baseUrl,
          },
          validateStatus: (status) => status >= 200 && status < 500,
        })
      )
    );

    diagnostics.http_status = response.status;
    diagnostics.elapsed_ms = Date.now() - startedAt;

    if (response.status === 200 && Array.isArray(response.data)) {
      const normalized = response.data
        .map((prod) => parseWooCommerceProduct(prod, store))
        .filter(Boolean);

      recordSuccess(store.name, diagnostics.elapsed_ms, { itemCount: normalized.length });
      diagnostics.item_count = normalized.length;
      diagnostics.message = `Live WooCommerce OK (${normalized.length} productos en ${diagnostics.elapsed_ms}ms)`;
      console.log(`[WC-API][${store.name}] ${diagnostics.message}`);
      return { items: normalized, status: diagnostics };
    }

    const reason = `Respuesta inesperada WooCommerce (HTTP ${response.status})`;
    console.warn(`[WC-API][${store.name}] ${reason} -> ${endpoint}`);
    recordFailure(store.name, reason, {
      permanentLike: response.status === 404 || response.status === 403,
      elapsedMs: diagnostics.elapsed_ms,
    });
    diagnostics.status = 'error';
    diagnostics.message = reason;
  } catch (err) {
    diagnostics.elapsed_ms = Date.now() - startedAt;
    const reason =
      err.code === 'ECONNABORTED' ? `Timeout > ${WOOCOMMERCE_TIMEOUT_MS}ms` : err.message;
    console.warn(`[WC-API][${store.name}] Error consultando ${endpoint}: ${reason}`);
    recordFailure(store.name, reason, { permanentLike: false, elapsedMs: diagnostics.elapsed_ms });
    diagnostics.status = 'error';
    diagnostics.message = reason;
  }

  return { items: [], status: diagnostics };
}

module.exports = {
  searchWooCommerceStore,
  parseWooCommerceProduct,
  decodeHtmlEntities,
  WOOCOMMERCE_TIMEOUT_MS,
};
