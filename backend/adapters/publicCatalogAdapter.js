const cheerio = require('cheerio');
const { httpClient, requestWithRetry } = require('../services/httpClient');
const { normalizeProductItem, stripAccents } = require('../services/normalizer');
const { parseArsPrice } = require('./rosarioHtmlAdapter');
const { withHostRateLimit } = require('../services/rateLimiter');
const { canAttempt, recordSuccess, recordFailure } = require('../services/circuitBreaker');

const CATALOG_TIMEOUT_MS = 13500;
const CATALOG_CACHE_TTL_MS = 15 * 60 * 1000; // 15 min live catalog cache per store

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
};

// In-memory cache keyed by `${adapter_type}:${base_url}` -> { fetchedAt, items }
const catalogCache = new Map();

function resolveUrl(baseUrl, href) {
  if (!href) return baseUrl;
  const s = String(href).trim();
  if (!s || s.startsWith('javascript:') || s.startsWith('#')) return baseUrl;
  if (s.startsWith('//')) return `https:${s}`;
  try {
    return new URL(s, baseUrl).href;
  } catch (_e) {
    return baseUrl;
  }
}

function cleanProductTitle(raw) {
  return String(raw || '')
    .replace(/\$\s*\d+(?:\.\d{3})*(?:,\d{1,2})?/g, ' ')
    .replace(/\s*[·|•–—-]\s*$/g, '')
    .replace(/^\s*[·|•–—-]\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractJsonLdProducts($, store) {
  const out = [];
  const baseUrl = store.base_url;
  $('script[type="application/ld+json"]').each((_i, el) => {
    const raw = $(el).text();
    if (!raw || !raw.includes('{')) return;
    try {
      const parsed = JSON.parse(raw);
      const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (queue.length) {
        const node = queue.shift();
        if (!node || typeof node !== 'object') continue;
        if (Array.isArray(node['@graph'])) queue.push(...node['@graph']);
        if (Array.isArray(node.itemListElement)) {
          for (const it of node.itemListElement) {
            if (it && it.item) queue.push(it.item);
            else if (it) queue.push(it);
          }
        }
        const t = String(node['@type'] || '').toLowerCase();
        if (t === 'product' || t.includes('product')) {
          const name = cleanProductTitle(node.name || '');
          const offer = Array.isArray(node.offers) ? node.offers[0] : node.offers;
          const rawPrice = offer?.price ?? offer?.lowPrice ?? node.price;
          const price = Number(String(rawPrice || '').replace(/[^\d.]/g, ''));
          if (!name || !Number.isFinite(price) || price <= 0) continue;
          const img = Array.isArray(node.image) ? node.image[0] : node.image;
          const imgUrl = typeof img === 'string' ? img : img?.url || '';
          const gtin = String(node.gtin13 || node.gtin || node.sku || '').replace(/\D/g, '');
          const ean = /^\d{8,14}$/.test(gtin) ? gtin : null;
          out.push(
            normalizeProductItem({
              ean,
              name,
              brand: typeof node.brand === 'string' ? node.brand : node.brand?.name || '',
              image_url: imgUrl ? resolveUrl(baseUrl, imgUrl) : '',
              price,
              promo_text: '',
              in_stock: !String(offer?.availability || '').toLowerCase().includes('outofstock'),
              product_url: resolveUrl(baseUrl, node.url || offer?.url || ''),
              store_id: store.id,
              store_name: store.name,
              store_type: store.type,
              store_zone: store.zone,
              adapter_type: store.adapter_type,
              is_fallback: false,
            })
          );
        }
      }
    } catch (_e) {
      // Ignore malformed JSON-LD blocks
    }
  });
  return out;
}

/**
 * Parser for Comercial Padano Rosario (`https://www.padano.com.ar/catalogo`).
 * Extracts prerendered Next.js catalog cards: `<a href="/catalogo/...">Title · $ 8.484,85</a>`.
 */
function parsePadanoHtml(html, store) {
  const $ = cheerio.load(String(html || ''));
  const baseUrl = store.base_url.replace(/\/$/, '');
  const items = [];
  const seen = new Set();

  $('a[href*="/catalogo/"]').each((_idx, el) => {
    const $a = $(el);
    const href = String($a.attr('href') || '').trim();
    if (!href || href === '/catalogo' || href === '/catalogo/') return;

    const $box = $a.closest('.break-inside-avoid, article, li, div');
    const fullText = ($box.length ? $box.text() : $a.text()).replace(/\s+/g, ' ').trim();
    if (!fullText || !fullText.includes('$')) return;

    const priceMatches = fullText.match(/\$\s*\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\$\s*\d+(?:,\d{1,2})?/g) || [];
    let price = 0;
    for (const tok of priceMatches) {
      const p = parseArsPrice(tok);
      if (Number.isFinite(p) && p > 0) {
        price = p;
        break;
      }
    }
    if (price <= 0) return;

    // Title sits before "· $" or inside the anchor text without price
    const rawAnchorText = $a.text().replace(/\s+/g, ' ').trim();
    const rawTitleSource = rawAnchorText.length >= 4 ? rawAnchorText : fullText;
    const beforePrice = rawTitleSource.split(/\$\s*\d/)[0];
    const title = cleanProductTitle(beforePrice);
    if (!title || title.length < 3) return;

    const key = `${stripAccents(title).toLowerCase()}|${price}`;
    if (seen.has(key)) return;
    seen.add(key);

    const imgEl = $box.find('img').first();
    const imgSrc = imgEl.attr('src') || imgEl.attr('data-src') || '';
    const isMultipackSku = /\b(?:pack|bulto|caja|estuche|mix)\s*(?:x|×)?\s*\d+\b/i.test(title);

    items.push(
      normalizeProductItem({
        ean: null,
        name: title,
        brand: '',
        image_url: imgSrc && !imgSrc.startsWith('data:') ? resolveUrl(baseUrl, imgSrc) : '',
        price,
        promo_text: 'Catálogo mayorista Padano',
        in_stock: true,
        product_url: resolveUrl(baseUrl, href),
        is_multipack_sku: isMultipackSku,
        store_id: store.id,
        store_name: store.name,
        store_type: store.type,
        store_zone: store.zone,
        adapter_type: store.adapter_type,
        is_fallback: false,
      })
    );
  });

  // Merge JSON-LD if any additional items exist
  for (const ld of extractJsonLdProducts($, store)) {
    const key = `${ld.normalized_name}|${ld.price}`;
    if (!seen.has(key)) {
      seen.add(key);
      items.push(ld);
    }
  }

  return items;
}

/**
 * Parser for Pedix storefronts (e.g. Mayorista Mendoza · Villa Gobernador Gálvez).
 * Extracts `.comercio__producto-precio` cards + any JSON-LD products.
 */
function parsePedixHtml(html, store) {
  const $ = cheerio.load(String(html || ''));
  const baseUrl = store.base_url;
  const items = [];
  const seen = new Set();

  $('.comercio__producto-precio').each((_idx, el) => {
    const $priceEl = $(el);
    const price = parseArsPrice($priceEl.text());
    if (!Number.isFinite(price) || price <= 0) return;

    const $card = $priceEl.closest('.comercio__producto, article, li, a');
    const $wrap = $card.length ? $card : $priceEl.parent();

    let rawTitle =
      $wrap
        .find('.comercio__producto-nombre, .comercio__producto-titulo, h2, h3, h4, strong')
        .first()
        .text()
        .trim() || '';

    if (!rawTitle) {
      const cloned = $wrap.clone();
      cloned.find('.comercio__producto-precio, button, .comercio__producto-badge').remove();
      rawTitle = cloned.text();
    }

    const title = cleanProductTitle(rawTitle);
    if (!title || title.length < 3 || /^env[ií]o\b/i.test(title)) return;

    const key = `${stripAccents(title).toLowerCase()}|${price}`;
    if (seen.has(key)) return;
    seen.add(key);

    const $link = $wrap.is('a') ? $wrap : $wrap.find('a').first();
    const href = $link.attr('href') || '';
    const imgEl = $wrap.find('img').first();
    const imgSrc = imgEl.attr('src') || imgEl.attr('data-src') || '';
    const isMultipackSku = /\b(?:pack|bulto|caja|x)\s*\d+\b/i.test(title);

    items.push(
      normalizeProductItem({
        ean: null,
        name: title,
        brand: '',
        image_url: imgSrc && !imgSrc.startsWith('data:') ? resolveUrl(baseUrl, imgSrc) : '',
        price,
        promo_text: 'Tienda Pedix VGG',
        in_stock: true,
        product_url: resolveUrl(baseUrl, href),
        is_multipack_sku: isMultipackSku,
        store_id: store.id,
        store_name: store.name,
        store_type: store.type,
        store_zone: store.zone,
        adapter_type: store.adapter_type,
        is_fallback: false,
      })
    );
  });

  for (const ld of extractJsonLdProducts($, store)) {
    const key = `${ld.normalized_name}|${ld.price}`;
    if (!seen.has(key)) {
      seen.add(key);
      items.push(ld);
    }
  }

  return items;
}

/**
 * Parser for Vintage Vinoteca Rosario (`https://vintagevinoteca.com.ar/`).
 * Parses JSON-LD Product schemas + generic product cards displaying ARS `$` prices.
 */
function parseVintageHtml(html, store) {
  const $ = cheerio.load(String(html || ''));
  const baseUrl = store.base_url.replace(/\/$/, '');
  const items = [];
  const seen = new Set();

  for (const ld of extractJsonLdProducts($, store)) {
    const key = `${ld.normalized_name}|${ld.price}`;
    if (!seen.has(key)) {
      seen.add(key);
      items.push(ld);
    }
  }

  // Generic card extractor for visible ARS price nodes
  const priceSelectors = [
    '.price',
    '.product-price',
    '.precio',
    '[class*="price"]',
    '[class*="precio"]',
    'span, p, div, strong',
  ];
  const priceNodes = [];
  for (const sel of priceSelectors.slice(0, 5)) {
    $(sel).each((_i, el) => {
      const ownText = $(el).clone().children().remove().end().text().trim();
      if (/\$\s*\d{1,3}(?:\.\d{3})+(?:,\d{2})?/.test(ownText)) {
        priceNodes.push(el);
      }
    });
    if (priceNodes.length >= 4) break;
  }
  if (priceNodes.length === 0) {
    $('span, p, strong, b, h4, h5').each((_i, el) => {
      const ownText = $(el).clone().children().remove().end().text().trim();
      if (/^\$\s*\d{1,3}(?:\.\d{3})+(?:,\d{2})?$/.test(ownText)) {
        priceNodes.push(el);
      }
    });
  }

  for (const el of priceNodes) {
    const $priceEl = $(el);
    const price = parseArsPrice($priceEl.text());
    if (!Number.isFinite(price) || price < 500) continue;

    const $card = $priceEl.closest('article, li, .product, .product-card, .card, .item, [class*="product"], [class*="item"]');
    const $scope = $card.length ? $card : $priceEl.parent().parent();

    let rawTitle =
      $scope.find('h1, h2, h3, h4, h5, .product-title, .title, .name, a[title]').first().text().trim() ||
      $scope.find('a[title]').first().attr('title') ||
      $scope.find('img[alt]').first().attr('alt') ||
      '';

    const title = cleanProductTitle(rawTitle);
    if (!title || title.length < 4 || title.length > 140) continue;
    if (/env[ií]o|cuotas|carrito|comprar|subtotal|total/i.test(title)) continue;

    const key = `${stripAccents(title).toLowerCase()}|${price}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const href = $scope.find('a[href]').first().attr('href') || '';
    const imgEl = $scope.find('img').first();
    const imgSrc = imgEl.attr('src') || imgEl.attr('data-src') || '';

    items.push(
      normalizeProductItem({
        ean: null,
        name: title,
        brand: '',
        image_url: imgSrc && !imgSrc.startsWith('data:') ? resolveUrl(baseUrl, imgSrc) : '',
        price,
        promo_text: '',
        in_stock: true,
        product_url: resolveUrl(baseUrl, href),
        store_id: store.id,
        store_name: store.name,
        store_type: store.type,
        store_zone: store.zone,
        adapter_type: store.adapter_type,
        is_fallback: false,
      })
    );
  }

  return items;
}

function filterCatalogItems(items, query, limit = 18) {
  const clean = stripAccents(String(query || ''))
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim();
  const tokens = clean.split(/\s+/).filter((t) => t.length >= 2);
  if (!tokens.length) return items.slice(0, limit);

  const scored = [];
  for (const item of items) {
    const hay = stripAccents(
      `${item.raw_name || ''} ${item.normalized_name || ''} ${item.brand || ''} ${item.promo_text || ''} ${item.ean || ''}`
    ).toLowerCase();

    if (tokens.every((tok) => hay.includes(tok))) {
      let score = 0;
      for (const tok of tokens) {
        if (hay.startsWith(tok)) score += 3;
        else if (new RegExp(`\\b${tok}`).test(hay)) score += 2;
        else score += 1;
      }
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.price - b.item.price);
  return scored.slice(0, limit).map((x) => x.item);
}

function getCatalogEndpointAndParser(store) {
  const baseUrl = store.base_url.replace(/\/$/, '');
  if (store.adapter_type === 'padano_html') {
    return {
      adapterLabel: 'padanoAdapter',
      logTag: 'PADANO',
      endpoint: `${baseUrl}/catalogo`,
      parser: parsePadanoHtml,
    };
  }
  if (store.adapter_type === 'pedix_html') {
    return {
      adapterLabel: 'pedixAdapter',
      logTag: 'PEDIX',
      endpoint: store.base_url,
      parser: parsePedixHtml,
    };
  }
  return {
    adapterLabel: 'vintageAdapter',
    logTag: 'VINTAGE',
    endpoint: `${baseUrl}/`,
    parser: parseVintageHtml,
  };
}

async function searchPublicCatalogStore(store, query, options = {}) {
  const startedAt = Date.now();
  const limit = Math.min(Math.max(Number(options.limit) || 18, 1), 40);
  const cleanQuery = String(query || '').trim();
  const { adapterLabel, logTag, endpoint, parser } = getCatalogEndpointAndParser(store);
  const cacheKey = `${store.adapter_type}:${endpoint}`;

  const diagnostics = {
    store_id: store.id,
    store_name: store.name,
    store_type: store.type,
    adapter: adapterLabel,
    endpoint,
    status: 'ok',
    http_status: 200,
    item_count: 0,
    is_fallback: false,
    elapsed_ms: 0,
    message: '',
  };

  if (!cleanQuery) {
    diagnostics.message = 'Consulta vacía';
    return { items: [], status: diagnostics };
  }

  const cached = catalogCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < CATALOG_CACHE_TTL_MS && cached.items.length > 0) {
    const matched = filterCatalogItems(cached.items, cleanQuery, limit);
    diagnostics.elapsed_ms = Date.now() - startedAt;
    diagnostics.item_count = matched.length;
    diagnostics.message = `Catálogo público en vivo cacheado (${matched.length} coincidencias de ${cached.items.length} ítems en ${diagnostics.elapsed_ms}ms)`;
    return { items: matched, status: diagnostics };
  }

  const circuit = canAttempt(store.name);
  if (!circuit.allowed) {
    diagnostics.status = 'circuit_open';
    diagnostics.http_status = null;
    diagnostics.message = `Circuito abierto (${circuit.last_error || 'fallos repetidos'}). Reintento en ${circuit.remaining_sec}s.`;
    return { items: [], status: diagnostics };
  }

  try {
    const response = await withHostRateLimit(
      new URL(endpoint).origin,
      () =>
        requestWithRetry(
          () =>
            httpClient.get(endpoint, {
              timeout: CATALOG_TIMEOUT_MS,
              responseType: 'text',
              headers: BROWSER_HEADERS,
              validateStatus: (status) => status >= 200 && status < 500,
            }),
          { retries: 1, delayMs: 400 }
        ),
      { maxConcurrent: 2, minSpacingMs: 300 }
    );

    diagnostics.http_status = response.status;
    diagnostics.elapsed_ms = Date.now() - startedAt;

    if (response.status === 200 && typeof response.data === 'string' && response.data.length > 500) {
      const allItems = parser(response.data, store);
      if (allItems.length > 0) {
        catalogCache.set(cacheKey, { fetchedAt: Date.now(), items: allItems });
      }
      const matched = filterCatalogItems(allItems, cleanQuery, limit);
      recordSuccess(store.name, diagnostics.elapsed_ms, { itemCount: allItems.length, isHtml: true });
      diagnostics.item_count = matched.length;
      diagnostics.message = `Live Catálogo OK (${matched.length} coincidencias de ${allItems.length} ítems en ${diagnostics.elapsed_ms}ms)`;
      console.log(`[${logTag}][${store.name}] ${diagnostics.message}`);
      return { items: matched, status: diagnostics };
    }

    const reason = `HTTP ${response.status} en ${endpoint}`;
    recordFailure(store.name, reason, {
      permanentLike: response.status === 403 || response.status === 404,
      elapsedMs: diagnostics.elapsed_ms,
    });
    diagnostics.status = 'error';
    diagnostics.message = reason;
    return { items: [], status: diagnostics };
  } catch (err) {
    diagnostics.elapsed_ms = Date.now() - startedAt;
    const reason =
      err.code === 'ECONNABORTED'
        ? `Timeout > ${CATALOG_TIMEOUT_MS}ms`
        : err.message || 'Error consultando catálogo público';
    recordFailure(store.name, reason, { permanentLike: false, elapsedMs: diagnostics.elapsed_ms });
    diagnostics.status = 'error';
    diagnostics.message = reason;
    console.warn(`[${logTag}][${store.name}] Error consultando ${endpoint}: ${reason}`);
    return { items: [], status: diagnostics };
  }
}

module.exports = {
  searchPublicCatalogStore,
  parsePadanoHtml,
  parsePedixHtml,
  parseVintageHtml,
  filterCatalogItems,
};
