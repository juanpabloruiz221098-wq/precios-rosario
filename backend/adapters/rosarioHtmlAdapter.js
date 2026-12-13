const cheerio = require('cheerio');
const { httpClient, requestWithRetry } = require('../services/httpClient');
const { normalizeProductItem, stripAccents } = require('../services/normalizer');
const { getFallbackItemsForStore } = require('../data/fallbackCatalog');
const { withHostRateLimit } = require('../services/rateLimiter');
const { canAttempt, recordSuccess, recordFailure } = require('../services/circuitBreaker');

const HTML_TIMEOUT_MS = 12000;

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
};

/**
 * Selectores configurables por comercio rosarino con HTML clásico / SSR.
 * Cada tienda declara su método HTTP, ruta de búsqueda, selectores CSS y hooks opcionales.
 */
const STORE_CONFIGS = {
  'la gallega': {
    method: 'POST',
    buildUrl: (baseUrl) => `${baseUrl}/productosnl.asp`,
    buildPayload: (query) => new URLSearchParams({ cpoB: query, TM: 'Bus' }).toString(),
    selectors: {
      card: '.cuadProd',
      title: '.InfoProd .desc',
      titleFallbackAttr: { selector: '.FotoProd img', attr: 'alt' },
      price: '.InfoProd .precio .izq',
      priceFallback: '.InfoProd .precio',
      promo: '.InfoProd .OferProd, .InfoProd [id^="AhOferta"], .Oferta',
      image: '.FotoProd img',
      link: '.FotoProd a',
      outOfStockHint: '.SinStock, .sin-stock',
    },
    extractEan: ($, cardEl) => {
      // La Gallega suele incluir el EAN-13 al inicio del alt de la foto: "7793704000928 - yerba ..."
      const alt = $(cardEl).find('.FotoProd img').attr('alt') || '';
      const match = alt.match(/^\s*(\d{13})\s*-/);
      if (match && !match[1].startsWith('0000')) {
        return match[1];
      }
      return null;
    },
  },
  'la reina': {
    method: 'POST',
    buildUrl: (baseUrl) => `${baseUrl}/productosnl.asp`,
    buildPayload: (query) => new URLSearchParams({ cpoB: query, TM: 'Bus' }).toString(),
    selectors: {
      card: '.cuadProd',
      title: '.InfoProd .desc',
      titleFallbackAttr: { selector: '.FotoProd img', attr: 'alt' },
      price: '.InfoProd .precio .izq',
      priceFallback: '.InfoProd .precio',
      promo: '.InfoProd .OferProd, .InfoProd [id^="AhOferta"], .Oferta',
      image: '.FotoProd img',
      link: '.FotoProd a',
      outOfStockHint: '.SinStock, .sin-stock',
    },
    extractEan: ($, cardEl) => {
      // La Reina expone el EAN-13 en `productosdet.asp?Pr=779...`
      const href = $(cardEl).find('.FotoProd a').attr('href') || '';
      const match = href.match(/Pr=(\d{13})\b/i);
      if (match && !match[1].startsWith('0000')) {
        return match[1];
      }
      return null;
    },
  },
  'imán mayorista': {
    method: 'GET',
    buildUrl: (baseUrl, query) =>
      `${baseUrl}/products?keywords=${encodeURIComponent(query)}`,
    selectors: {
      card: '[id^="product_"].box-product-item, .box-product-item',
      title: '.product-component__name',
      price: '.product-component__price',
      priceFallback: '.product-component__price-container',
      promo: '.product-component__price-net, .label-promotions',
      image: '.product-component__image-wrapper img',
      link: 'a.product-component__image-link',
      outOfStockHint: '.out-of-stock, .sin-stock',
    },
    transformTitleAndPromo: (rawTitle, rawPromo) => {
      // Imán suele escribir "YERBA PLAYADITO X 500GRS *10" o "COCA COLA 1.5L *6/*8"
      let bultoTag = '';
      const bultoMatch = rawTitle.match(/\*\s*(\d{1,3})(?:\/\*\s*(\d{1,3}))?\s*$/);
      if (bultoMatch) {
        bultoTag = bultoMatch[2]
          ? `Pack x${bultoMatch[1]} / Bulto x${bultoMatch[2]}`
          : `Bulto x${bultoMatch[1]}`;
      }
      const cleanedTitle = rawTitle.replace(/\*\s*\d{1,3}(?:\/\*\s*\d{1,3})?\s*$/, '').trim();
      const promoParts = [bultoTag, rawPromo].filter(Boolean);
      return {
        title: cleanedTitle,
        promo: promoParts.join(' · '),
      };
    },
  },
  'supermercados dar': {
    method: 'POST',
    buildUrl: (baseUrl) => `${baseUrl}/Productos.asp`,
    buildPayload: (query) => new URLSearchParams({ cpoB: query, TM: 'Bus' }).toString(),
    selectors: {
      card: '.cuadProd',
      title: '.InfoProd .desc',
      price: '.InfoProd .precio .izq',
      priceFallback: '.InfoProd .precio',
      promo: '.InfoProd .OferProd, .Oferta',
      image: '.FotoProd img',
      link: '.FotoProd a',
      outOfStockHint: '.SinStock',
    },
  },
  'supermercados arcoiris': {
    method: 'POST',
    buildUrl: (baseUrl) => `${baseUrl}/Productos.asp`,
    buildPayload: (query) => new URLSearchParams({ cpoB: query, TM: 'Bus' }).toString(),
    selectors: {
      card: '.cuadProd',
      title: '.InfoProd .desc',
      price: '.InfoProd .precio .izq',
      priceFallback: '.InfoProd .precio',
      promo: '.InfoProd .OferProd, .Oferta',
      image: '.FotoProd img',
      link: '.FotoProd a',
      outOfStockHint: '.SinStock',
    },
  },
};

function decodeHtmlBuffer(arrayBuffer, contentType = '') {
  const buf = Buffer.from(arrayBuffer);
  if (/iso-8859-1|latin1|windows-1252/i.test(contentType)) {
    return buf.toString('latin1');
  }
  const utf8 = buf.toString('utf8');
  if (utf8.includes('\uFFFD')) {
    return buf.toString('latin1');
  }
  return utf8;
}

/**
 * Parses Argentine formatted prices such as "$5.208,0", "$3.570,00", "$ 2.666,25", "$890".
 */
function parseArsPrice(rawText) {
  if (!rawText) return 0;
  const cleaned = String(rawText)
    .replace(/\s+/g, '')
    .replace(/\$/g, '')
    .replace(/ARS/gi, '');

  const match = cleaned.match(/(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:,\d{1,2})?)/);
  if (!match) return 0;

  const numericStr = match[1].replace(/\./g, '').replace(',', '.');
  const val = parseFloat(numericStr);
  return Number.isFinite(val) && val > 0 ? val : 0;
}

function resolveUrl(baseUrl, relativeOrAbsolute) {
  if (!relativeOrAbsolute) return '';
  try {
    return new URL(relativeOrAbsolute, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).href;
  } catch (_err) {
    return '';
  }
}

function cleanTitleText(raw) {
  return String(raw || '')
    .replace(/^\s*\d{8,14}\s*-\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function toTitleCase(str) {
  if (!str) return '';
  const isAllLower = str === str.toLowerCase();
  const isAllUpper = str === str.toUpperCase();
  if (!isAllLower && !isAllUpper) return str;

  return str
    .toLowerCase()
    .replace(/(^|\s)([a-záéíóúñ])/g, (_, sep, ch) => `${sep}${ch.toUpperCase()}`);
}

function parseHtmlWithSelectors(html, store, config, limit = 25) {
  const $ = cheerio.load(html);
  const sel = config.selectors;
  const cards = $(sel.card);

  const selectorReport = {
    page_title: $('title').text().trim(),
    card_selector: sel.card,
    card_matches: cards.length,
    title_matches: $(sel.title).length,
    price_matches: $(sel.price).length,
    image_matches: $(sel.image).length,
  };

  const items = [];
  const baseUrl = store.base_url.replace(/\/$/, '');

  cards.slice(0, limit).each((_idx, el) => {
    const $card = $(el);

    let rawTitle = $card.find(sel.title).first().text().trim();
    if (!rawTitle && sel.titleFallbackAttr) {
      rawTitle =
        $card
          .find(sel.titleFallbackAttr.selector)
          .first()
          .attr(sel.titleFallbackAttr.attr) || '';
    }

    const priceText =
      $card.find(sel.price).first().text().trim() ||
      $card.find(sel.priceFallback).first().text().trim();
    const price = parseArsPrice(priceText);

    if (!rawTitle || price <= 0) return;

    let promoText = $card
      .find(sel.promo)
      .map((_, p) => $(p).text().replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim())
      .get()
      .filter(Boolean)
      .join(' · ');

    if (typeof config.transformTitleAndPromo === 'function') {
      const transformed = config.transformTitleAndPromo(rawTitle, promoText);
      rawTitle = transformed.title;
      promoText = transformed.promo;
    }

    rawTitle = toTitleCase(cleanTitleText(rawTitle));

    const imgSrc =
      $card.find(sel.image).first().attr('src') ||
      $card.find(sel.image).first().attr('data-src') ||
      '';
    const linkHref = $card.find(sel.link).first().attr('href') || '';
    const outOfStock = sel.outOfStockHint ? $card.find(sel.outOfStockHint).length > 0 : false;
    const ean = typeof config.extractEan === 'function' ? config.extractEan($, el) : null;

    const isMultipackSku = /\b(?:pack|bulto|caja)\s*(?:x|×)\s*\d+\b/i.test(rawTitle);

    items.push(
      normalizeProductItem({
        ean,
        name: rawTitle,
        brand: '',
        image_url: resolveUrl(baseUrl, imgSrc),
        price,
        promo_text: promoText,
        in_stock: !outOfStock,
        product_url: resolveUrl(baseUrl, linkHref) || store.base_url,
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

  return { items, selectorReport };
}

async function searchRosarioHtmlStore(store, query, options = {}) {
  const startedAt = Date.now();
  const limit = options.limit || 24;
  const allowFallback = options.allowFallback !== false;

  const storeKey = String(store.name || '').trim().toLowerCase();
  const config = STORE_CONFIGS[storeKey];

  const diagnostics = {
    store_id: store.id,
    store_name: store.name,
    store_type: store.type,
    adapter: 'rosarioHtmlAdapter',
    endpoint: '',
    status: 'ok',
    http_status: null,
    item_count: 0,
    is_fallback: false,
    elapsed_ms: 0,
    selector_report: null,
    message: '',
  };

  if (!config) {
    diagnostics.status = 'error';
    diagnostics.message = `No hay selectores configurados para "${store.name}"`;
    return { items: [], status: diagnostics };
  }

  // Classic ASP Rosario sites & Latin-1 catalogs break on UTF-8 accents (e.g. "taragüi", "azúcar", "jamón")
  const safeQuery = stripAccents(query).trim();

  const baseUrl = store.base_url.replace(/\/$/, '');
  const searchUrl = config.buildUrl(baseUrl, safeQuery);
  diagnostics.endpoint = searchUrl;

  const circuit = canAttempt(store.name);
  if (!circuit.allowed) {
    diagnostics.status = 'circuit_open';
    diagnostics.elapsed_ms = 0;
    diagnostics.message = `Circuito abierto (${circuit.last_error || 'requiere login o fallos repetidos'}). Reintento en ${circuit.remaining_sec}s.`;
  } else {
    try {
      const reqConfig = {
        timeout: HTML_TIMEOUT_MS,
        responseType: 'arraybuffer',
        headers: {
          ...BROWSER_HEADERS,
          Referer: `${baseUrl}/`,
          ...(config.method === 'POST' ? { Origin: baseUrl } : {}),
        },
        validateStatus: (status) => status >= 200 && status < 500,
      };

      let response;
      if (config.method === 'GET') {
        response = await withHostRateLimit(
          baseUrl,
          () => requestWithRetry(() => httpClient.get(searchUrl, reqConfig)),
          {
            maxConcurrent: 2,
            minSpacingMs: 200,
          }
        );
      } else {
        reqConfig.headers['Content-Type'] = 'application/x-www-form-urlencoded';
        response = await withHostRateLimit(
          baseUrl,
          () => requestWithRetry(() => httpClient.post(searchUrl, config.buildPayload(safeQuery), reqConfig)),
          { maxConcurrent: 2, minSpacingMs: 200 }
        );
      }

      diagnostics.http_status = response.status;
      diagnostics.elapsed_ms = Date.now() - startedAt;

      if (response.status === 200 && response.data) {
        const html = decodeHtmlBuffer(response.data, response.headers['content-type']);
        const { items, selectorReport } = parseHtmlWithSelectors(html, store, config, limit);
        diagnostics.selector_report = selectorReport;

        if (items.length > 0) {
          recordSuccess(store.name, diagnostics.elapsed_ms, { itemCount: items.length, isHtml: true });
          diagnostics.item_count = items.length;
          diagnostics.message = `Live HTML OK (${items.length} productos con "${selectorReport.card_selector}" en ${diagnostics.elapsed_ms}ms)`;
          console.log(`[ROSARIO-HTML][${store.name}] ${diagnostics.message}`);
          return { items, status: diagnostics };
        }

        const requiresLogin = /location\.href\s*=\s*['"]login\.asp['"]|iniciar\s+sesi[oó]n\s+para\s+ver/i.test(html);
        const isMaintenance = /proceso de actualizaci[oó]n|mantenimiento/i.test(html);
        const isZeroResults =
          /no se encontraron|sin resultados|0 productos|filtered_count:\s*0\b/i.test(html);

        if (requiresLogin) {
          const msg = `El sitio redirige a Login.asp (requiere cuenta de cliente para consultar catálogo).`;
          console.warn(`[ROSARIO-HTML][${store.name}] ${msg}`);
          recordFailure(store.name, msg, { permanentLike: true, elapsedMs: diagnostics.elapsed_ms });
          diagnostics.status = 'warning';
          diagnostics.message = msg;
        } else if (isZeroResults && !isMaintenance) {
          recordSuccess(store.name, diagnostics.elapsed_ms, { itemCount: 0, isHtml: false });
          diagnostics.item_count = 0;
          diagnostics.message = `Live HTML OK · Sin resultados para "${query}" (${diagnostics.elapsed_ms}ms)`;
          console.log(`[ROSARIO-HTML][${store.name}] ${diagnostics.message}`);
          return { items: [], status: diagnostics };
        } else {
          const diagMsg = `0 tarjetas extraídas. Selectores probados: ${JSON.stringify(
            selectorReport
          )}.`;
          console.warn(`[ROSARIO-HTML][${store.name}] ${diagMsg}`);
          recordSuccess(store.name, diagnostics.elapsed_ms, { itemCount: 0, isHtml: true });
          diagnostics.status = 'warning';
          diagnostics.message = diagMsg;
        }
      } else {
        const reason = `HTTP ${response.status} al consultar ${searchUrl}`;
        console.warn(`[ROSARIO-HTML][${store.name}] ${reason}`);
        recordFailure(store.name, reason, {
          permanentLike: response.status === 404 || response.status === 403,
          elapsedMs: diagnostics.elapsed_ms,
        });
        diagnostics.status = 'error';
        diagnostics.message = reason;
      }
    } catch (err) {
      diagnostics.elapsed_ms = Date.now() - startedAt;
      const reason =
        err.code === 'ECONNABORTED'
          ? `Timeout > ${HTML_TIMEOUT_MS}ms en ${searchUrl}`
          : `Error de red (${err.code || 'ERR'}): ${err.message}`;
      console.warn(
        `[ROSARIO-HTML][${store.name}] ${reason} | Selectores configurados: ${JSON.stringify(
          config.selectors
        )}`
      );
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

/**
 * Fetches an entire department (`nl` code) from Rosario classic-ASP supermarkets
 * (La Gallega / La Reina), paginating via `pg=1..maxPages`.
 */
async function fetchRosarioHtmlCategory(store, nlCode, { maxPages = 3, timeoutMs = 10000 } = {}) {
  const storeKey = String(store.name || '').trim().toLowerCase();
  const config = STORE_CONFIGS[storeKey];
  if (!config) return { items: [], error: `Sin config HTML para ${store.name}` };

  const baseUrl = store.base_url.replace(/\/$/, '');
  const allItems = [];
  const seenKeys = new Set();

  for (let pg = 1; pg <= maxPages; pg += 1) {
    const url =
      pg === 1
        ? `${baseUrl}/productosnl.asp?nl=${encodeURIComponent(nlCode)}&TM=cx`
        : `${baseUrl}/productosnl.asp?nl=${encodeURIComponent(nlCode)}&TM=cx&pg=${pg}`;
    try {
      const response = await withHostRateLimit(
        baseUrl,
        () =>
          requestWithRetry(() =>
            httpClient.get(url, {
              timeout: timeoutMs,
              responseType: 'arraybuffer',
              headers: {
                ...BROWSER_HEADERS,
                Referer: `${baseUrl}/`,
              },
              validateStatus: (status) => status >= 200 && status < 500,
            })
          ),
        { maxConcurrent: 2, minSpacingMs: 220 }
      );

      if (response.status !== 200 || !response.data) {
        return { items: allItems, error: `HTTP ${response.status} en nl=${nlCode} pg=${pg}` };
      }

      const html = decodeHtmlBuffer(response.data, response.headers['content-type']);
      const { items } = parseHtmlWithSelectors(html, store, config, 40);
      if (!items.length) break;

      let addedThisPage = 0;
      for (const it of items) {
        const key = `${it.ean || ''}|${it.normalized_name}|${it.price}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          allItems.push(it);
          addedThisPage += 1;
        }
      }
      // Stop if page repeated previous items or had fewer than a full page (20 cards)
      if (addedThisPage === 0 || items.length < 18) break;
    } catch (err) {
      return { items: allItems, error: err.message };
    }
  }

  return { items: allItems, error: null };
}

module.exports = {
  searchRosarioHtmlStore,
  fetchRosarioHtmlCategory,
  parseHtmlWithSelectors,
  STORE_CONFIGS,
  parseArsPrice,
};
