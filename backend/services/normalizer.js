const KNOWN_BRANDS = [
  'playadito',
  'taragui',
  'amanda',
  'cbse',
  'rosamonte',
  'cruz de malta',
  'mañanita',
  'mananita',
  'union',
  'la merced',
  'natura',
  'cocinero',
  'cañuelas',
  'canuelas',
  'lira',
  'matarazzo',
  'lucchetti',
  'knorr',
  'don vicente',
  'favorita',
  'coca cola',
  'coca-cola',
  'sprite',
  'fanta',
  'pepsi',
  '7up',
  'seven up',
  'manaos',
  'villavicencio',
  'villa del sur',
  'eco de los andes',
  'quilmes',
  'brahma',
  'stella artois',
  'heineken',
  'santa fe',
  'schneider',
  'andes',
  'patagonia',
  'imperial',
  'branca',
  'fernet branca',
  'la serenisima',
  'ilolay',
  'tregar',
  'sancor',
  'veronica',
  'milkaut',
  'gallo',
  'dos hermanos',
  'ledesma',
  'chango',
  'pureza',
  'blancaflor',
  'arcor',
  'la campagnola',
  'nescafe',
  'la virginia',
  'cabrales',
  'arlistan',
  'higienol',
  'elite',
  'campanita',
  'ala',
  'skip',
  'ariel',
  'magistral',
  'cif',
  'ayudin',
  'paty',
  'swift',
  'paladini',
  'el cheru',
  'la hacienda',
  'cresta roja',
  'granja tres arroyos',
  'tres arroyos',
  'calisa',
  'friar',
  'campo azul',
  'campo austral',
  'cabana argentina',
  'cabaña argentina',
  'estancias del sur',
  'union ganadera',
  'hellmanns',
  "hellmann's",
  'marolio',
  'molto',
  'noel',
  'bagley',
  'terrabusi',
  'oreo',
  'bimbo',
  'fargo',
  'lactal',
  'carrefour',
  'cuisine & co',
  'ciudad del lago',
];

function stripAccents(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function cleanSpaces(str) {
  return String(str || '').replace(/\s+/g, ' ').trim();
}

/**
 * Extracts pack count, unit_value, and unit_type ('g' | 'kg' | 'ml' | 'l' | 'u')
 * from an Argentine supermarket product title.
 */
function extractMeasure(rawTitle, explicitPackQty = null) {
  const title = cleanSpaces(rawTitle);
  const lower = stripAccents(title).toLowerCase();

  let packQty = explicitPackQty && Number(explicitPackQty) > 1 ? Math.round(Number(explicitPackQty)) : 1;
  let unitValue = 1;
  let unitType = 'u';

  // Pattern 1: "6 x 473ml" or "6x473 ml" or "12 x 1L"
  const multiMeasureRegex =
    /(?:pack\s*)?(\d{1,3})\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*(kg|kgs|kilo|kilos|grs|gr|g|gramos|ml|cc|cm3|lts|lt|l|litros|litro)\b/i;
  const multiMatch = lower.match(multiMeasureRegex);

  if (multiMatch) {
    const parsedPack = parseInt(multiMatch[1], 10);
    if (!explicitPackQty && parsedPack > 1 && parsedPack <= 60) {
      packQty = parsedPack;
    }
    unitValue = parseFloat(multiMatch[2].replace(',', '.'));
    unitType = mapUnitToken(multiMatch[3]);
  } else {
    // Pattern 2: Standalone pack indicator: "Pack x6", "Pack x 12", "Bulto x6", "Caja x 24", "(x6)", "x 6 u"
    // Negative lookahead prevents confusing Argentine "x 1 kg" / "x 500 gr" / "x 2.25 l" with a multipack!
    if (packQty === 1) {
      const packRegex =
        /(?:pack|bulto|caja|fardo|display|promo)?\s*(?:x|×)\s*(\d{1,3})(?!\s*[.,]?\d*\s*(?:kg|kgs|kilo|kilos|grs?|g|gramos|ml|cc|cm3|lts?|l|litros?|m|mts|metros)\b)(?:\s*(?:unid(?:ades)?|u\.?|latas?|botellas?))?\b/i;
      const packMatch = lower.match(packRegex);
      if (packMatch) {
        const candidate = parseInt(packMatch[1], 10);
        if (candidate > 1 && candidate <= 60) {
          packQty = candidate;
        }
      }
    }

    // Pattern 3: Weight / volume anywhere in title: "500g", "1 kg", "2.25L", "2,25 lts", "900 ml", "750 cc", "1.5 l"
    const measureRegex =
      /(\d+(?:[.,]\d+)?)\s*(kg|kgs|kilo|kilos|grs|gr|g|gramos|ml|cc|cm3|lts|lt|l|litros|litro)\b/i;
    const mMatch = lower.match(measureRegex);
    if (mMatch) {
      unitValue = parseFloat(mMatch[1].replace(',', '.'));
      unitType = mapUnitToken(mMatch[2]);
    } else if (/(?:(?:\bx|por|\/)\s*(?:kgs?|kilos?)\b|\bkg\.?$|\bkilo\.?$)/i.test(lower)) {
      // Pattern 3B: Argentine weighable titles without a leading "1": "Asado x Kg.", "Bondiola x Kilo", "Vacio por kg"
      unitValue = 1;
      unitType = 'kg';
    } else {
      // Pattern 4: Units count like "25 saquitos", "25u", "12 un", "6 unidades", "4 rollos", "30 panales"
      // Prefer explicit multi-unit counts (>1) before falling back to generic "1 un"
      const multiUnitRegex = /(\d{1,3})\s*(?:saquitos?|rollos?|sobres?|panales?|unidades|unid\.?|u\.?)\b/gi;
      const matches = Array.from(lower.matchAll(multiUnitRegex)).map((m) => parseFloat(m[1]));
      const bestUnitCount = matches.find((n) => n > 1 && n <= 200) || matches[0];
      if (bestUnitCount) {
        unitValue = bestUnitCount;
        unitType = 'u';
      }
    }
  }

  // Canonicalize tiny/weird values: e.g. 1000g -> 1kg, 1000ml -> 1l
  if (unitType === 'g' && unitValue >= 1000 && unitValue % 100 === 0) {
    unitValue = Number((unitValue / 1000).toFixed(3));
    unitType = 'kg';
  } else if (unitType === 'ml' && unitValue >= 1000 && unitValue % 50 === 0) {
    unitValue = Number((unitValue / 1000).toFixed(3));
    unitType = 'l';
  }

  return {
    unit_value: Number.isFinite(unitValue) && unitValue > 0 ? unitValue : 1,
    unit_type: unitType,
    pack_qty: packQty,
  };
}

function mapUnitToken(rawUnit) {
  const u = String(rawUnit || '').toLowerCase();
  if (['kg', 'kgs', 'kilo', 'kilos'].includes(u)) return 'kg';
  if (['g', 'gr', 'grs', 'gramos'].includes(u)) return 'g';
  if (['l', 'lt', 'lts', 'litro', 'litros'].includes(u)) return 'l';
  if (['ml', 'cc', 'cm3'].includes(u)) return 'ml';
  return 'u';
}

/**
 * Calculates standardized unit price per kg (for g/kg), per liter (for ml/l), or per unit (for u).
 * `effectiveUnitPriceInput` is the price of ONE individual unit (e.g., 1 bottle / 1 pack item).
 */
function calculateUnitPrice(singleItemPrice, unitValue, unitType) {
  const price = Number(singleItemPrice);
  const val = Number(unitValue);
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(val) || val <= 0) {
    return { unit_price: null, unit_price_label: '' };
  }

  let baseAmount = val;
  let baseLabel = 'u';

  if (unitType === 'g') {
    baseAmount = val / 1000;
    baseLabel = 'kg';
  } else if (unitType === 'kg') {
    baseAmount = val;
    baseLabel = 'kg';
  } else if (unitType === 'ml') {
    baseAmount = val / 1000;
    baseLabel = 'L';
  } else if (unitType === 'l') {
    baseAmount = val;
    baseLabel = 'L';
  } else {
    baseAmount = val;
    baseLabel = 'u';
  }

  const unitPrice = Number((price / baseAmount).toFixed(2));
  return {
    unit_price: unitPrice,
    unit_price_label: `$/${baseLabel}`,
  };
}

function detectBrand(rawTitle, providedBrand = '') {
  if (providedBrand && cleanSpaces(providedBrand).length > 1) {
    return cleanSpaces(providedBrand);
  }
  const lower = stripAccents(rawTitle).toLowerCase();
  for (const brand of KNOWN_BRANDS) {
    const cleanBrand = stripAccents(brand).toLowerCase();
    const regex = new RegExp(`\\b${cleanBrand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (regex.test(lower)) {
      return brand
        .split(' ')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
    }
  }
  return '';
}

function normalizeName(rawTitle) {
  let text = stripAccents(rawTitle).toLowerCase();
  // Normalize common synonyms in Argentine grocery stores
  text = text
    .replace(/coca[-\s]*cola/g, 'coca cola')
    .replace(/\bc\/\s*palo\b/g, 'con palo')
    .replace(/\bs\/\s*palo\b/g, 'sin palo')
    .replace(/\bs\/\s*azucar\b/g, 'sin azucar')
    .replace(/\bs\/\s*gas\b/g, 'sin gas')
    .replace(/\bc\/\s*gas\b/g, 'con gas')
    .replace(/\b(?:pack|bulto|caja|fardo)\s*(?:x|×)?\s*\d+\b/g, ' ')
    .replace(/\((?:pack|bulto|caja)?\s*(?:x|×)?\s*\d+\)/g, ' ')
    .replace(/\b[x×]\s*(\d+(?:[.,]\d+)?\s*(?:kg|kgs|kilo|kilos|grs?|g|ml|cc|lts?|l))\b/g, '$1')
    .replace(/\b\d+\s*[x×]\s*(\d+(?:[.,]\d+)?\s*(?:kg|grs?|g|ml|cc|lts?|l))\b/g, '$1')
    .replace(/(?:\b(?:x|por)\s*|\/\s*)(?:kgs?|kilos?)\b/g, '1 kg')
    .replace(/(\d+),(\d+)/g, '$1.$2')
    .replace(/(?<!\d)\.(?!\d)/g, ' ')
    .replace(/(\d+(?:\.\d+)?)\s*(grs|gr|g|gramos)\b/g, '$1 g')
    .replace(/(\d+(?:\.\d+)?)\s*(kgs|kilos|kilo|kg)\b/g, '$1 kg')
    .replace(/(\d+(?:\.\d+)?)\s*(cc|cm3|ml)\b/g, '$1 ml')
    .replace(/(\d+(?:\.\d+)?)\s*(lts|lt|litros|litro|l)\b/g, '$1 l')
    .replace(/[^a-z0-9.\s]/g, ' ');

  return cleanSpaces(text);
}

function buildCanonicalTokens(normalizedName) {
  const stopWords = new Set(['de', 'la', 'el', 'en', 'con', 'por', 'para', 'del', 'al', 'y', 'a', 'x']);
  const tokens = cleanSpaces(normalizedName)
    .split(' ')
    .filter((t) => t.length > 0 && !stopWords.has(t));
  return Array.from(new Set(tokens)).sort().join(' ');
}

function formatMeasureLabel(unitValue, unitType) {
  if (!unitValue || unitType === 'u') {
    return unitValue > 1 ? `${unitValue} u` : '1 u';
  }
  const formattedVal = Number.isInteger(unitValue) ? String(unitValue) : String(unitValue);
  const displayUnit = unitType === 'l' ? 'L' : unitType;
  return `${formattedVal} ${displayUnit}`;
}

/**
 * Full normalization pipeline for any raw product coming from VTEX, HTML, or Distributor CSV/XLSX.
 */
function normalizeProductItem(raw) {
  const rawName = cleanSpaces(raw.name || raw.raw_name || '');
  const explicitPack = raw.pack_qty && Number(raw.pack_qty) > 1 ? Number(raw.pack_qty) : null;
  let measure = extractMeasure(rawName, explicitPack);

  // Authoritative upstream weighable measure (e.g. VTEX measurementUnit === 'kg' where Price is $/kg)
  if (
    raw.explicit_measure &&
    Number(raw.explicit_measure.unit_value) > 0 &&
    ['g', 'kg', 'ml', 'l', 'u'].includes(raw.explicit_measure.unit_type)
  ) {
    measure = {
      unit_value: Number(raw.explicit_measure.unit_value),
      unit_type: raw.explicit_measure.unit_type,
      pack_qty: measure.pack_qty,
    };
  }

  // Determine effective single-item price vs bulk price
  const rawPrice = Number(raw.price);
  let price = Number.isFinite(rawPrice) ? Number(rawPrice.toFixed(2)) : 0;
  let bulkPrice = raw.bulk_price ? Number(raw.bulk_price) : null;
  let promoText = cleanSpaces(raw.promo_text || '');

  // If the item comes from a distributor bulto (or explicitly flagged as bulk price), convert to single-unit price for apples-to-apples comparison
  if (raw.price_is_bulk && measure.pack_qty > 1 && price > 0) {
    bulkPrice = price;
    price = Number((price / measure.pack_qty).toFixed(2));
    const bulkLabel = `Bulto x${measure.pack_qty} ($${Math.round(bulkPrice).toLocaleString('es-AR')})`;
    promoText = promoText ? `${promoText} · ${bulkLabel}` : bulkLabel;
  } else if (!raw.price_is_bulk && measure.pack_qty > 1 && raw.is_multipack_sku && price > 0) {
    // Retail multipack SKU (e.g., "Pack x6 Latas 473ml"): divide so per-unit and per-L are both accurate
    bulkPrice = price;
    price = Number((price / measure.pack_qty).toFixed(2));
    const packLabel = `Pack x${measure.pack_qty} ($${Math.round(bulkPrice).toLocaleString('es-AR')})`;
    promoText = promoText ? `${promoText} · ${packLabel}` : packLabel;
  }

  const { unit_price, unit_price_label } = calculateUnitPrice(
    price,
    measure.unit_value,
    measure.unit_type
  );

  const brand = detectBrand(rawName, raw.brand);
  const normalized_name = normalizeName(rawName);
  const canonical_tokens = buildCanonicalTokens(normalized_name);
  const cleanEan =
    raw.ean && /^\d{8,14}$/.test(String(raw.ean).replace(/\D/g, ''))
      ? String(raw.ean).replace(/\D/g, '')
      : null;

  return {
    ean: cleanEan,
    raw_name: rawName,
    normalized_name,
    canonical_tokens,
    brand,
    image_url: raw.image_url || '',
    unit_value: measure.unit_value,
    unit_type: measure.unit_type,
    measure_label: formatMeasureLabel(measure.unit_value, measure.unit_type),
    pack_qty: measure.pack_qty,
    price,
    bulk_price: bulkPrice,
    unit_price,
    unit_price_label,
    promo_text: promoText,
    in_stock: raw.in_stock !== undefined ? Boolean(raw.in_stock) : true,
    product_url: raw.product_url || '',
    store_id: raw.store_id,
    store_name: raw.store_name,
    store_type: raw.store_type,
    store_zone: raw.store_zone || 'Rosario',
    adapter_type: raw.adapter_type,
    is_fallback: Boolean(raw.is_fallback),
    source_type: raw.source_type || (raw.is_fallback ? 'fallback' : 'live'),
    updated_at: raw.updated_at || new Date().toISOString(),
  };
}

module.exports = {
  extractMeasure,
  calculateUnitPrice,
  detectBrand,
  normalizeName,
  buildCanonicalTokens,
  formatMeasureLabel,
  normalizeProductItem,
  stripAccents,
};
