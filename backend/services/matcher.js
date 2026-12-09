const crypto = require('crypto');
const Fuse = require('fuse.js');
const { stripAccents } = require('./normalizer');

/**
 * Converts a product's measure into a comparable base scalar (grams for weight, ml for volume, count for units).
 */
function toBaseQuantity(unitValue, unitType) {
  const v = Number(unitValue) || 1;
  if (unitType === 'kg') return { family: 'mass', amount: v * 1000 };
  if (unitType === 'g') return { family: 'mass', amount: v };
  if (unitType === 'l') return { family: 'volume', amount: v * 1000 };
  if (unitType === 'ml') return { family: 'volume', amount: v };
  return { family: 'unit', amount: v };
}

/**
 * Checks whether two products have compatible weights/volumes (within 5% tolerance,
 * e.g., 500g == 0.5kg, 2.25L == 2250ml, and 500g != 1kg).
 */
function measuresMatch(a, b) {
  const qa = toBaseQuantity(a.unit_value, a.unit_type);
  const qb = toBaseQuantity(b.unit_value, b.unit_type);

  if (qa.family !== qb.family) return false;
  if (qa.amount === 0 || qb.amount === 0) return true;

  const ratio = Math.min(qa.amount, qb.amount) / Math.max(qa.amount, qb.amount);
  return ratio >= 0.94;
}

/**
 * Checks brand compatibility: if both specify a brand, they must match.
 */
function brandsCompatible(a, b) {
  const ba = stripAccents(a.brand || '').toLowerCase().trim();
  const bb = stripAccents(b.brand || '').toLowerCase().trim();
  if (!ba || !bb) return true;
  return ba === bb || ba.includes(bb) || bb.includes(ba);
}

/**
 * Builds a clean comparable search key combining normalized name + brand + measure.
 */
function buildMatchKey(item) {
  const base = toBaseQuantity(item.unit_value, item.unit_type);
  return `${item.brand || ''} ${item.normalized_name} ${base.amount}${base.family}`.trim().toLowerCase();
}

/**
 * Groups normalized offers across stores into unified comparison cards.
 * Step 1: Exact EAN grouping.
 * Step 2: Fuse.js fuzzy matching on name + brand + compatible weight/volume for items without EAN (or unlinked EANs).
 */
function matchAndGroupProducts(normalizedItems) {
  const groups = [];
  const eanGroupMap = new Map();

  // Pass 1: Seed groups with items that have an EAN
  const withEan = [];
  const withoutEan = [];

  for (const item of normalizedItems) {
    if (!item || !item.price || item.price <= 0) continue;
    if (item.ean) {
      withEan.push(item);
    } else {
      withoutEan.push(item);
    }
  }

  for (const item of withEan) {
    let group = eanGroupMap.get(item.ean);
    if (!group) {
      group = createGroupFromItem(item, 'ean');
      groups.push(group);
      eanGroupMap.set(item.ean, group);
    } else {
      addOfferToGroup(group, item, 'ean');
    }
  }

  // Pass 2: Match items without EAN (e.g., La Gallega, La Reina, or distributor rows without barcode)
  // using Fuse.js against existing groups first, then creating new groups as needed.
  for (const item of withoutEan) {
    const matchedGroup = findBestFuseMatch(item, groups);
    if (matchedGroup) {
      addOfferToGroup(matchedGroup, item, 'fuzzy');
    } else {
      groups.push(createGroupFromItem(item, 'fuzzy'));
    }
  }

  // Pass 3: Also merge any EAN-distinct groups that represent the exact same product
  // (e.g., pack EAN vs single EAN for same brand + measure + very high name similarity)
  const mergedGroups = mergeDuplicateGroups(groups);

  // Finalize each group: deduplicate per store (keep lowest price per store), compute best price & savings
  const finalized = mergedGroups.map((group) => finalizeGroup(group));

  // Sort: multi-store comparable products first, then by offer count & lowest price
  finalized.sort((a, b) => {
    if (b.offers.length !== a.offers.length) {
      return b.offers.length - a.offers.length;
    }
    return a.best_price - b.best_price;
  });

  return finalized;
}

const VARIANT_MODIFIERS = [
  'hierbas',
  'despalada',
  'sin palo',
  'organica',
  'barbacua',
  'saquitos',
  'cocido',
  'lata',
  'zero',
  'light',
  'sin azucar',
  'sin alcohol',
  'stout',
  'negra',
  'roja',
  'ipa',
  'menta',
  'cafe',
  'limon',
  'naranja',
  'pomelo',
  'descafeinado',
  'descremada',
  'parcialmente descremada',
  'integral',
  'sin tacc',
  // Meat species & cut isolation (prevents merging e.g. Nalga de Cerdo with Nalga Novillito or Bondiola Feteada)
  'cerdo',
  'pollo',
  'pavo',
  'cordero',
  'pescado',
  'vegano',
  'vegetal',
  'soja',
  'feteada',
  'feteado',
  'congelado',
  'congelada',
  'ahumado',
  'ahumada',
  'sin hueso',
  'deshuesado',
  'relleno',
  'rebozado',
  'rebozada',
  'milanesa',
  'hamburguesa',
  'medallon',
];

function extractModifiers(text) {
  const clean = stripAccents(text || '').toLowerCase();
  const found = new Set();
  for (const mod of VARIANT_MODIFIERS) {
    const re = new RegExp(`\\b${mod}\\b`, 'i');
    if (re.test(clean)) found.add(mod);
  }
  return found;
}

/**
 * Ensures two products don't conflict on major variant modifiers (e.g., plain Playadito vs Hierbas/Despalada,
 * or regular Coca Cola vs Zero/Light).
 */
function variantsCompatible(a, b) {
  const ma = extractModifiers(a.normalized_name || a.display_name);
  const mb = extractModifiers(b.normalized_name || b.display_name);
  if (ma.size !== mb.size) return false;
  for (const mod of ma) {
    if (!mb.has(mod)) return false;
  }
  return true;
}

function createGroupFromItem(item, matchMethod) {
  const tokens = item.canonical_tokens || item.normalized_name;
  const stableHash = crypto
    .createHash('sha1')
    .update(`${item.normalized_name}|${item.brand || ''}|${item.measure_label}`)
    .digest('hex')
    .slice(0, 12);
  return {
    id: item.ean ? `ean-${item.ean}` : `grp-${stableHash}`,
    ean: item.ean || null,
    display_name: item.raw_name,
    normalized_name: item.normalized_name,
    canonical_tokens: tokens,
    alias_tokens: [tokens],
    brand: item.brand || '',
    image_url: item.image_url || '',
    unit_value: item.unit_value,
    unit_type: item.unit_type,
    measure_label: item.measure_label,
    unit_price_label: item.unit_price_label,
    match_key: buildMatchKey(item),
    match_methods: new Set([matchMethod]),
    offers: [toOffer(item, matchMethod)],
  };
}

function addOfferToGroup(group, item, matchMethod) {
  // Prefer cleaner/longer display name with real image
  if (!group.image_url && item.image_url) {
    group.image_url = item.image_url;
  }
  if (!group.brand && item.brand) {
    group.brand = item.brand;
  }
  if (!group.ean && item.ean) {
    group.ean = item.ean;
  }
  if (item.raw_name.length > group.display_name.length && item.raw_name.length < 95) {
    group.display_name = item.raw_name;
  }
  const tokens = item.canonical_tokens || item.normalized_name;
  if (tokens && !group.alias_tokens.includes(tokens)) {
    group.alias_tokens.push(tokens);
  }
  group.match_methods.add(matchMethod);
  group.offers.push(toOffer(item, matchMethod));
}

function toOffer(item, matchMethod) {
  return {
    store_id: item.store_id,
    store_name: item.store_name,
    store_type: item.store_type,
    store_zone: item.store_zone,
    adapter_type: item.adapter_type,
    price: item.price,
    bulk_price: item.bulk_price,
    pack_qty: item.pack_qty,
    unit_price: item.unit_price,
    unit_price_label: item.unit_price_label,
    promo_text: item.promo_text,
    in_stock: item.in_stock,
    product_url: item.product_url,
    raw_name: item.raw_name,
    is_fallback: item.is_fallback,
    source_type: item.source_type || (item.is_fallback ? 'fallback' : 'live'),
    match_method: matchMethod,
    updated_at: item.updated_at,
  };
}

function findBestFuseMatch(item, groups) {
  if (!groups.length) return null;

  // Filter strictly by compatible measure, brand, and variant modifiers first
  const candidates = groups.filter(
    (g) => measuresMatch(item, g) && brandsCompatible(item, g) && variantsCompatible(item, g)
  );
  if (!candidates.length) return null;

  // Search across every store's canonical alias inside each group (e.g., Jumbo's "Suave" + Carrefour's "con palo")
  const fuse = new Fuse(candidates, {
    keys: ['alias_tokens', 'canonical_tokens', 'normalized_name'],
    includeScore: true,
    threshold: 0.42,
    ignoreLocation: true,
    minMatchCharLength: 3,
  });

  const queryStr = item.canonical_tokens || item.normalized_name;
  const results = fuse.search(queryStr);
  if (results.length && results[0].score !== undefined && results[0].score <= 0.40) {
    return results[0].item;
  }

  // Fallback subset token match: e.g., Imán "yerba playadito 500 g" inside "yerba mate playadito suave 500 g"
  const itemTokens = new Set(queryStr.split(' ').filter((t) => t.length >= 2));
  if (itemTokens.size >= 3) {
    let bestCand = null;
    let bestCoverage = 0;
    for (const cand of candidates) {
      const candWords = new Set(cand.alias_tokens.join(' ').split(' '));
      let hits = 0;
      for (const tok of itemTokens) {
        if (candWords.has(tok)) hits += 1;
      }
      const coverage = hits / itemTokens.size;
      if (coverage >= 0.8 && coverage > bestCoverage) {
        bestCoverage = coverage;
        bestCand = cand;
      }
    }
    if (bestCand) return bestCand;
  }

  return null;
}

function mergeDuplicateGroups(groups) {
  const result = [];
  for (const group of groups) {
    // Only merge if there's an existing group with compatible measure+brand, NO conflicting EANs, and very tight Fuse score
    const candidates = result.filter(
      (existing) =>
        (!existing.ean || !group.ean || existing.ean === group.ean) &&
        measuresMatch(existing, group) &&
        brandsCompatible(existing, group) &&
        variantsCompatible(existing, group)
    );

    if (candidates.length) {
      const fuse = new Fuse(candidates, {
        keys: ['normalized_name'],
        includeScore: true,
        threshold: 0.22,
        ignoreLocation: true,
      });
      const hits = fuse.search(group.normalized_name);
      if (hits.length && hits[0].score <= 0.2) {
        const target = hits[0].item;
        if (!target.image_url && group.image_url) target.image_url = group.image_url;
        if (!target.ean && group.ean) target.ean = group.ean;
        for (const offer of group.offers) {
          target.offers.push(offer);
        }
        for (const m of group.match_methods) {
          target.match_methods.add(m);
        }
        continue;
      }
    }
    result.push(group);
  }
  return result;
}

function finalizeGroup(group) {
  // Deduplicate offers per store: keep in-stock lowest price
  const perStore = new Map();
  for (const offer of group.offers) {
    const key = offer.store_id || offer.store_name;
    const prev = perStore.get(key);
    if (!prev) {
      perStore.set(key, offer);
    } else if (!offer.is_fallback && prev.is_fallback) {
      // Always prefer live or uploaded prices over reference fallback for the same store
      perStore.set(key, offer);
    } else if (offer.is_fallback && !prev.is_fallback) {
      continue;
    } else if (offer.in_stock && !prev.in_stock) {
      perStore.set(key, offer);
    } else if (offer.in_stock === prev.in_stock && offer.price < prev.price) {
      perStore.set(key, offer);
    }
  }

  const offers = Array.from(perStore.values()).sort((a, b) => {
    if (a.in_stock !== b.in_stock) return a.in_stock ? -1 : 1;
    return a.price - b.price;
  });

  const inStockOffers = offers.filter((o) => o.in_stock);
  const pricedPool = inStockOffers.length ? inStockOffers : offers;

  // Detect extreme store-typo price outliers (e.g. $41.314 when median across Rosario is $4.500)
  let medianPrice = 0;
  if (pricedPool.length >= 3) {
    const sortedPrices = pricedPool.map((o) => o.price).sort((a, b) => a - b);
    const mid = Math.floor(sortedPrices.length / 2);
    medianPrice =
      sortedPrices.length % 2 === 0
        ? (sortedPrices[mid - 1] + sortedPrices[mid]) / 2
        : sortedPrices[mid];
  }

  const isOutlierPrice = (price) =>
    medianPrice > 0 && (price > medianPrice * 2.8 || price < medianPrice * 0.25);

  const realisticPool =
    pricedPool.length >= 3
      ? pricedPool.filter((o) => !isOutlierPrice(o.price))
      : pricedPool;
  const effectivePool = realisticPool.length ? realisticPool : pricedPool;

  const bestOffer = effectivePool[0];
  const bestPrice = bestOffer ? bestOffer.price : 0;
  const highestOffer = effectivePool[effectivePool.length - 1];

  const maxPrice = highestOffer ? highestOffer.price : bestPrice;
  const savingsAmount = Number((maxPrice - bestPrice).toFixed(2));
  const savingsPct = maxPrice > 0 ? Math.round((savingsAmount / maxPrice) * 100) : 0;

  // Mark best price and outlier flags on offers
  const annotatedOffers = offers.map((o) => {
    const outlier = isOutlierPrice(o.price);
    return {
      ...o,
      is_outlier: outlier,
      is_best_price: !outlier && o.in_stock && o.price === bestPrice,
    };
  });

  return {
    id: group.id,
    ean: group.ean,
    display_name: group.display_name,
    normalized_name: group.normalized_name,
    brand: group.brand,
    image_url: group.image_url,
    unit_value: group.unit_value,
    unit_type: group.unit_type,
    measure_label: group.measure_label,
    unit_price_label: group.unit_price_label,
    best_price: bestPrice,
    best_unit_price: bestOffer ? bestOffer.unit_price : null,
    best_store_name: bestOffer ? bestOffer.store_name : '',
    best_store_type: bestOffer ? bestOffer.store_type : '',
    max_price: maxPrice,
    savings_amount: savingsAmount,
    savings_pct: savingsPct,
    match_methods: Array.from(group.match_methods),
    offers: annotatedOffers,
  };
}

module.exports = {
  matchAndGroupProducts,
  measuresMatch,
  toBaseQuantity,
};
