const cheerio = require('cheerio');
const { httpClient, requestWithRetry } = require('../services/httpClient');
const { normalizeProductItem, stripAccents } = require('../services/normalizer');
const { parseArsPrice } = require('./rosarioHtmlAdapter');
const { withHostRateLimit } = require('../services/rateLimiter');
const { canAttempt, recordSuccess, recordFailure } = require('../services/circuitBreaker');

const CATALOG_TIMEOUT_MS = 14000;
const MEMORY_TTL_MS = 15 * 60 * 1000; // 15 min in-memory catalog cache per store URL

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
};

const catalogMemoryCache = new Map();

/**
 * Parses prerendered public product cards from Golosinas Cafferata (Rosario)
 * extracting unit price, wholesale volume discount ("Desde Nu: $X c/u"),
 * category, image, and normalized unit pricing.
 */
function parseCafferataHtml(html, store) {
  const $ = cheerio.load(String(html || ''));
  const baseUrl = store.base_url.replace(/\/$/, '');
  const cards = $('article.group.flex.flex-col.overflow-hidden');
  const items = [];
  const seen = new Set();

  cards.each((_idx, el) => {
    const $card = $(el);
    const title = $card.find('h3').first().text().replace(/\s+/g, ' ').trim();
    if (!title || title.length < 2) return;

    const category = $card
      .find('p.uppercase')
      .first()
      .text()
      .replace(/\s+/g, ' ')
      .trim();

    // Primary unit price (first currency match inside .font-display price paragraph)
    const priceText = $card.find('p.font-display, .text-primary').first().text();
    const priceMatch = String(priceText || '').match(/\$\s*\d+(?:\.\d{3})*(?:,\d{1,2})?/);
    const price = parseArsPrice(priceMatch ? priceMatch[0] : priceText);
    if (!Number.isFinite(price) || price <= 0) return;

    // Optional wholesale tier ("Desde 3u: $1.000 c/u")
    const wholesaleText = $card
      .find('p.text-success, [class*="text-success"]')
      .first()
      .text()
      .replace(/\s+/g, ' ')
      .trim();

    const promoParts = [];
    const offerBadge = $card.find('span.bg-gold').first().text().replace(/\s+/g, ' ').trim();
    if (offerBadge) promoParts.push(offerBadge);
    if (wholesaleText) promoParts.push(wholesaleText);

    const imgSrc = $card.find('img').first().attr('src') || '';
    let imageUrl = '';
    if (imgSrc && !imgSrc.startsWith('data:')) {
      try {
        imageUrl = new URL(imgSrc, baseUrl).href;
      } catch (_e) {
        imageUrl = '';
      }
    }

    const dedupKey = `${title.toLowerCase()}|${price}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);

    const outOfStock = /\bsin\s+stock\b|\bagotado\b/i.test($card.text());

    const normalized = normalizeProductItem({
      ean: null,
      name: title,
      brand: '',
      image_url: imageUrl,
      price,
      promo_text: promoParts.join(' · '),
      in_stock: !outOfStock,
      product_url: baseUrl,
      store_id: store.id,
      store_name: store.name,
      store_type: store.type,
      store_zone: store.zone,
      adapter_type: store.adapter_type,
      is_fallback: false,
    });

    items.push({
      ...normalized,
      _search_haystack: stripAccents(`${title} ${category} ${wholesaleText}`).toLowerCase(),
    });
  });

  return items;
}

function filterCatalogItems(allItems, query, limit = 18) {
  const cleanQ = stripAccents(String(query || '')).toLowerCase().trim();
  const tokens = cleanQ.split(/\s+/).filter((t) => t.length >= 2);
  if (!tokens.length) return allItems.slice(0, limit);

  const scored = [];
  for (const item of allItems) {
    const hay = item._search_haystack || stripAccents(item.raw_name || '').toLowerCase();
    let hits = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) hits += 1;
    }
    if (hits === tokens.length || (tokens.length >= 2 && hits >= Math.ceil(tokens.length * 0.6))) {
      scored.push({ item, score: hits * 10 + (hay.includes(cleanQ) ? 5 : 0) });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.price - b.item.price);
  return scored.slice(0, limit).map(({ item }) => {
    const { _search_haystack, ...clean } = item;
    return clean;
  });
}

async function searchCafferataStore(store, query, options = {}) {
  const startedAt = Date.now();
  const limit = Math.min(Math.max(Number(options.limit) || 18, 1), 30);
  const baseUrl = store.base_url.replace(/\/$/, '');
  const cleanQuery = String(query || '').trim();

  const diagnostics = {
    store_id: store.id,
    store_name: store.name,
    store_type: store.type,
    adapter: 'cafferataAdapter',
    endpoint: baseUrl,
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

  const cached = catalogMemoryCache.get(baseUrl);
  if (cached && Date.now() < cached.expiresAt && !options.forceRefresh) {
    const matched = filterCatalogItems(cached.items, cleanQuery, limit);
    diagnostics.elapsed_ms = Date.now() - startedAt;
    diagnostics.item_count = matched.length;
    diagnostics.message = `Catálogo público en vivo cacheado (${matched.length} coincidencias de ${cached.items.length} ítems en ${diagnostics.elapsed_ms}ms)`;
    return { items: matched, status: diagnostics };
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
        httpClient.get(`${baseUrl}/`, {
          timeout: CATALOG_TIMEOUT_MS,
          headers: BROWSER_HEADERS,
          validateStatus: (status) => status >= 200 && status < 500,
        })
      )
    );

    diagnostics.http_status = response.status;
    diagnostics.elapsed_ms = Date.now() - startedAt;

    if (response.status === 200 && typeof response.data === 'string') {
      const parsedAll = parseCafferataHtml(response.data, store);
      if (parsedAll.length > 0) {
        catalogMemoryCache.set(baseUrl, {
          items: parsedAll,
          expiresAt: Date.now() + MEMORY_TTL_MS,
        });
      }
      const matched = filterCatalogItems(parsedAll, cleanQuery, limit);
      recordSuccess(store.name, diagnostics.elapsed_ms, { itemCount: matched.length });
      diagnostics.item_count = matched.length;
      diagnostics.message = `Live Catálogo OK (${matched.length} coincidencias de ${parsedAll.length} ítems en ${diagnostics.elapsed_ms}ms)`;
      console.log(`[CAFFERATA][${store.name}] ${diagnostics.message}`);
      return { items: matched, status: diagnostics };
    }

    const reason = `Respuesta inesperada catálogo público (HTTP ${response.status})`;
    recordFailure(store.name, reason, {
      permanentLike: response.status === 404 || response.status === 403,
      elapsedMs: diagnostics.elapsed_ms,
    });
    diagnostics.status = 'error';
    diagnostics.message = reason;
  } catch (err) {
    diagnostics.elapsed_ms = Date.now() - startedAt;
    const reason =
      err.code === 'ECONNABORTED' ? `Timeout > ${CATALOG_TIMEOUT_MS}ms` : err.message;
    console.warn(`[CAFFERATA][${store.name}] Error consultando ${baseUrl}: ${reason}`);
    recordFailure(store.name, reason, { permanentLike: false, elapsedMs: diagnostics.elapsed_ms });
    diagnostics.status = 'error';
    diagnostics.message = reason;
  }

  return { items: [], status: diagnostics };
}

function clearCafferataCache() {
  catalogMemoryCache.clear();
}

module.exports = {
  searchCafferataStore,
  parseCafferataHtml,
  filterCatalogItems,
  clearCafferataCache,
};
