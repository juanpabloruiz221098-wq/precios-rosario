const cheerio = require('cheerio');
const { httpClient, requestWithRetry } = require('../services/httpClient');
const { normalizeProductItem } = require('../services/normalizer');
const { parseArsPrice } = require('./rosarioHtmlAdapter');
const { withHostRateLimit } = require('../services/rateLimiter');
const { canAttempt, recordSuccess, recordFailure } = require('../services/circuitBreaker');

const TIENDANUBE_TIMEOUT_MS = 10500;

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
};

function resolveTiendanubeImage($card, baseUrl) {
  const img = $card.find('img').first();
  if (!img.length) return '';

  const candidates = [
    img.attr('data-src'),
    img.attr('data-srcset'),
    img.attr('srcset'),
    img.attr('src'),
  ];

  for (const raw of candidates) {
    if (!raw) continue;
    const firstPart = String(raw).split(',')[0].trim().split(/\s+/)[0].trim();
    if (!firstPart || firstPart.startsWith('data:')) continue;
    if (firstPart.startsWith('//')) return `https:${firstPart}`;
    try {
      return new URL(firstPart, baseUrl).href;
    } catch (_e) {
      continue;
    }
  }
  return '';
}

function extractTiendanubePrice($card, selectorList) {
  for (const sel of selectorList) {
    const els = $card.find(sel);
    for (let i = 0; i < els.length; i += 1) {
      const el = els.eq(i);
      const cls = String(el.attr('class') || '');
      if (sel.includes('js-price-display') && cls.includes('compare')) continue;

      // Scan every currency token inside the element (Tiendanube often keeps a hidden "$0" sibling)
      const rawText = String(el.text() || '');
      const matches = rawText.match(/\$\s*\d+(?:\.\d{3})*(?:,\d{1,2})?|\b\d+(?:\.\d{3})*(?:,\d{1,2})\b/g) || [];
      for (const token of matches) {
        const parsed = parseArsPrice(token);
        if (Number.isFinite(parsed) && parsed > 0) {
          return parsed;
        }
      }

      const fallbackParsed = parseArsPrice(rawText);
      if (Number.isFinite(fallbackParsed) && fallbackParsed > 0) {
        return fallbackParsed;
      }

      // Tiendanube `data-product-price` is stored in integer cents (e.g. "640000" => $6400.00)
      const attrVal = String(el.attr('data-product-price') || '').replace(/[^\d]/g, '');
      if (attrVal && attrVal.length >= 3) {
        const num = Number(attrVal) / 100;
        if (Number.isFinite(num) && num > 0) return Number(num.toFixed(2));
      }
    }
  }
  return null;
}

/**
 * Parses public SSR search results from Argentine Tiendanube / Nuvemshop stores.
 */
function parseTiendanubeHtml(html, store, limit = 18) {
  const $ = cheerio.load(String(html || ''));
  const baseUrl = store.base_url.replace(/\/$/, '');
  const cards = $('.js-item-product, [data-product-id].item, .item-product');
  const results = [];
  const seenUrls = new Set();

  cards.each((_idx, el) => {
    if (results.length >= limit) return false;
    const $card = $(el);

    const title =
      $card
        .find('.js-item-name, .item-name, [data-store^="product-item-name"]')
        .first()
        .clone()
        .find('.js-price-display, .js-compare-price-display, .item-price, .price-compare')
        .remove()
        .end()
        .text()
        .trim() ||
      $card.find('a[title]').first().attr('title') ||
      '';
    const cleanTitle = String(title)
      .replace(/\$\s*\d+(?:\.\d{3})*(?:,\d{1,2})?/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleanTitle || cleanTitle.length < 3) return;

    const price = extractTiendanubePrice($card, [
      '.js-price-display',
      '[data-store^="product-item-price"]',
      '.item-price',
    ]);
    if (!Number.isFinite(price) || price <= 0) return;

    const comparePrice = extractTiendanubePrice($card, [
      '.js-compare-price-display',
      '.price-compare',
    ]);

    let promoText = '';
    if (
      Number.isFinite(comparePrice) &&
      comparePrice > price &&
      comparePrice <= price * 2.5
    ) {
      const pct = Math.round(((comparePrice - price) / comparePrice) * 100);
      if (pct >= 5 && pct <= 75) {
        promoText = `${pct}% OFF`;
      }
    } else {
      const rawPromo = $card
        .find('.js-offer-label, .label-accent, .js-item-discount-text')
        .first()
        .text()
        .replace(/\s+/g, ' ')
        .trim();
      if (rawPromo && !/^0%\s*OFF$/i.test(rawPromo) && rawPromo.length <= 45) {
        promoText = rawPromo;
      }
    }

    const href =
      $card.find('a.item-link, a.js-item-link, a[href*="/productos/"], a[href]').first().attr('href') ||
      '';
    let productUrl = baseUrl;
    if (href) {
      try {
        productUrl = new URL(href, baseUrl).href;
      } catch (_e) {
        productUrl = baseUrl;
      }
    }

    const dedupKey = `${cleanTitle.toLowerCase()}|${price}`;
    if (seenUrls.has(dedupKey)) return;
    seenUrls.add(dedupKey);

    const imageUrl = resolveTiendanubeImage($card, baseUrl);
    const outOfStockText = $card
      .find('.js-stock-label-empty, .label-out-of-stock, .item-label-soldout')
      .text()
      .trim();
    const inStock = !outOfStockText && !/\bsin\s+stock\b|\bagotado\b/i.test($card.text());

    const isMultipackSku = /\b(?:pack|bulto|caja)\s*(?:x|×)\s*\d+\b/i.test(cleanTitle);

    const normalized = normalizeProductItem({
      ean: null,
      name: cleanTitle,
      brand: '',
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

    results.push(normalized);
  });

  return results;
}

async function searchTiendanubeStore(store, query, options = {}) {
  const startedAt = Date.now();
  const limit = Math.min(Math.max(Number(options.limit) || 18, 1), 30);
  const baseUrl = store.base_url.replace(/\/$/, '');
  const cleanQuery = String(query || '').trim();
  const endpoint = `${baseUrl}/search/?q=${encodeURIComponent(cleanQuery)}`;

  const diagnostics = {
    store_id: store.id,
    store_name: store.name,
    store_type: store.type,
    adapter: 'tiendanubeAdapter',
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
          timeout: TIENDANUBE_TIMEOUT_MS,
          headers: BROWSER_HEADERS,
          validateStatus: (status) => status >= 200 && status < 500,
        })
      )
    );

    diagnostics.http_status = response.status;
    diagnostics.elapsed_ms = Date.now() - startedAt;

    if (response.status === 200 && typeof response.data === 'string') {
      const normalized = parseTiendanubeHtml(response.data, store, limit);
      recordSuccess(store.name, diagnostics.elapsed_ms, { itemCount: normalized.length });
      diagnostics.item_count = normalized.length;
      diagnostics.message = `Live Tiendanube OK (${normalized.length} productos en ${diagnostics.elapsed_ms}ms)`;
      console.log(`[TIENDANUBE][${store.name}] ${diagnostics.message}`);
      return { items: normalized, status: diagnostics };
    }

    const reason = `Respuesta inesperada Tiendanube (HTTP ${response.status})`;
    console.warn(`[TIENDANUBE][${store.name}] ${reason} -> ${endpoint}`);
    recordFailure(store.name, reason, {
      permanentLike: response.status === 404 || response.status === 403,
      elapsedMs: diagnostics.elapsed_ms,
    });
    diagnostics.status = 'error';
    diagnostics.message = reason;
  } catch (err) {
    diagnostics.elapsed_ms = Date.now() - startedAt;
    const reason =
      err.code === 'ECONNABORTED' ? `Timeout > ${TIENDANUBE_TIMEOUT_MS}ms` : err.message;
    console.warn(`[TIENDANUBE][${store.name}] Error consultando ${endpoint}: ${reason}`);
    recordFailure(store.name, reason, { permanentLike: false, elapsedMs: diagnostics.elapsed_ms });
    diagnostics.status = 'error';
    diagnostics.message = reason;
  }

  return { items: [], status: diagnostics };
}

module.exports = {
  searchTiendanubeStore,
  parseTiendanubeHtml,
  TIENDANUBE_TIMEOUT_MS,
};
