const {
  db,
  getAllStores,
  upsertProductAndPrice,
} = require('../db/database');
const { fetchVtexCategory } = require('../adapters/vtexAdapter');
const { fetchRosarioHtmlCategory } = require('../adapters/rosarioHtmlAdapter');
const { stripAccents } = require('./normalizer');

/**
 * Real live Carnicería department feeds for all Rosario supermarkets that expose
 * a fresh butchery catalog online.
 */
const BUTCHERY_STORE_FEEDS = [
  {
    storeName: 'La Gallega',
    adapter: 'rosario_html',
    departments: [
      { code: '13030000', hintCategory: 'vacuno_parrilla', label: 'Carnes Rojas', maxPages: 3 },
      { code: '13010000', hintCategory: 'pollo', label: 'Carnes Blancas', maxPages: 2 },
      { code: '13020000', hintCategory: 'cerdo', label: 'Carne de Cerdo', maxPages: 2 },
      { code: '13040000', hintCategory: 'embutidos_achuras', label: 'Embutidos', maxPages: 2 },
      { code: '13060000', hintCategory: 'embutidos_achuras', label: 'Menudencias', maxPages: 2 },
    ],
  },
  {
    storeName: 'La Reina',
    adapter: 'rosario_html',
    departments: [
      { code: '03010100', hintCategory: 'vacuno_parrilla', label: 'Carnes Rojas', maxPages: 3 },
      { code: '03010200', hintCategory: 'pollo', label: 'Carnes Blancas', maxPages: 2 },
      { code: '03010300', hintCategory: 'cerdo', label: 'Carnes Cerdo', maxPages: 2 },
      { code: '03010400', hintCategory: 'embutidos_achuras', label: 'Embutidos', maxPages: 2 },
    ],
  },
  {
    storeName: 'Carrefour Rosario',
    adapter: 'vtex',
    departments: [
      { code: '321/322', hintCategory: 'vacuno_parrilla', label: 'Carne Vacuna', maxItems: 50 },
      { code: '321/323', hintCategory: 'pollo', label: 'Pollo y Granja', maxItems: 40 },
      { code: '321/324', hintCategory: 'cerdo', label: 'Carne de Cerdo', maxItems: 40 },
      { code: '321/326', hintCategory: 'embutidos_achuras', label: 'Achuras y Embutidos', maxItems: 40 },
    ],
  },
  {
    storeName: 'Jumbo Rosario',
    adapter: 'vtex',
    departments: [
      { code: '4/55', hintCategory: 'vacuno_parrilla', label: 'Carne Vacuna', maxItems: 50 },
      { code: '4/60', hintCategory: 'pollo', label: 'Pollos', maxItems: 40 },
      { code: '4/54', hintCategory: 'cerdo', label: 'Carne de Cerdo', maxItems: 40 },
      { code: '4/57', hintCategory: 'embutidos_achuras', label: 'Embutidos', maxItems: 40 },
    ],
  },
  {
    storeName: 'Vea Rosario',
    adapter: 'vtex',
    departments: [
      { code: '4/55', hintCategory: 'vacuno_parrilla', label: 'Carne Vacuna', maxItems: 50 },
      { code: '4/60', hintCategory: 'pollo', label: 'Pollos', maxItems: 40 },
      { code: '4/54', hintCategory: 'cerdo', label: 'Carne de Cerdo', maxItems: 40 },
      { code: '4/57', hintCategory: 'embutidos_achuras', label: 'Embutidos', maxItems: 40 },
    ],
  },
  {
    storeName: 'ChangoMâs Rosario',
    adapter: 'vtex',
    departments: [
      { code: '1000042/2000203/3000580', hintCategory: 'vacuno_parrilla', label: 'Carnes', maxItems: 50 },
      { code: '1000042/2000203/3000581', hintCategory: 'pollo', label: 'Pollo y Pavo', maxItems: 40 },
    ],
  },
  {
    storeName: 'Supermercados Día Rosario',
    adapter: 'vtex',
    departments: [
      { code: '10216/10217', hintCategory: 'vacuno_parrilla', label: 'Carne Vacuna', maxItems: 50 },
      { code: '10216/10221', hintCategory: 'pollo', label: 'Pollo y Aves', maxItems: 40 },
    ],
  },
  {
    storeName: 'Disco Rosario',
    adapter: 'vtex',
    departments: [
      { code: '4/55', hintCategory: 'vacuno_parrilla', label: 'Carne Vacuna', maxItems: 50 },
      { code: '4/60', hintCategory: 'pollo', label: 'Pollos', maxItems: 40 },
      { code: '4/54', hintCategory: 'cerdo', label: 'Carne de Cerdo', maxItems: 40 },
      { code: '4/57', hintCategory: 'embutidos_achuras', label: 'Embutidos', maxItems: 40 },
    ],
  },
  {
    storeName: 'Supermercados Josimar',
    adapter: 'vtex',
    departments: [
      { code: '336/343', hintCategory: 'vacuno_parrilla', label: 'Carne Vacuna', maxItems: 50 },
      { code: '336/342', hintCategory: 'pollo', label: 'Pollos', maxItems: 40 },
      { code: '336/339', hintCategory: 'cerdo', label: 'Cerdo', maxItems: 40 },
      { code: '336/340', hintCategory: 'embutidos_achuras', label: 'Embutidos', maxItems: 40 },
      { code: '336/337', hintCategory: 'embutidos_achuras', label: 'Achuras y Granja', maxItems: 30 },
    ],
  },
  {
    storeName: 'Supermercados Toledo',
    adapter: 'vtex',
    departments: [
      { code: '150/248', hintCategory: 'vacuno_parrilla', label: 'Carne Vacuna', maxItems: 50 },
      { code: '150/249', hintCategory: 'pollo', label: 'Pollo', maxItems: 40 },
      { code: '150/247', hintCategory: 'cerdo', label: 'Carne Cerdo', maxItems: 40 },
      { code: '150/252', hintCategory: 'embutidos_achuras', label: 'Embutidos', maxItems: 40 },
      { code: '150/250', hintCategory: 'embutidos_achuras', label: 'Menudencias', maxItems: 30 },
    ],
  },
];

const BUTCHERY_CATEGORIES = [
  { id: 'all', label: 'Todos los cortes' },
  { id: 'vacuno_parrilla', label: 'Vacuno · Parrilla' },
  { id: 'vacuno_milanesa', label: 'Vacuno · Milanesas y Cocina' },
  { id: 'vacuno_picada', label: 'Carne Picada' },
  { id: 'pollo', label: 'Pollo y Aves' },
  { id: 'cerdo', label: 'Cerdo' },
  { id: 'embutidos_achuras', label: 'Chorizos y Achuras' },
];

// Exclude non-butchery items that occasionally slip into search/department feeds
const EXCLUDE_NOISE_REGEX =
  /\b(?:perros?|gatos?|mascota|sabrositos|purina|dogui|whiskas|pedigree|aderezo|salsa|chimichurri|condimento|caldo|saborizador|rebozador|chorizo\s+de\s+higo|higo|dulce|feteada|feteado|en\s+fetas|fetas|fiambre|salame|salamin|longaniza|jamon\s+cocido|jamon\s+crudo|mortadela|paleta\s+cocida|pate|picadillo|conserva|enlatad|vegano|vegetal|soja|grasa\s+bovina|grasa\s+bobina|grasa\s+refinada|sebo|caldo|sopa|empanada|tarta|sandwich|gallet|snack|carbon|leña|lena)\b/i;

const CUT_RULES = [
  // ---- CARNE PICADA Y HAMBURGUESAS ----
  { key: 'vacuno_hamburguesa', category: 'vacuno_picada', label: 'Hamburguesas de Carne Fresca', re: /\bhamburguesas?\b|\bmedallones?\b/i },
  { key: 'picada_especial', category: 'vacuno_picada', label: 'Carne Picada Especial / Magra', re: /\bpicada\b.*\b(?:especial|magra|desgrasada|novillito|premium|roast)\b|\b(?:especial|magra)\b.*\bpicada\b/i },
  { key: 'picada_comun', category: 'vacuno_picada', label: 'Carne Picada Común', re: /\bcarne\s+picada\b|\bpicada\s+(?:comun|vacuna|novillo|ternera|x|1\s*kg)\b|^picada\b/i },

  // ---- CERDO (check before generic cuts like matambre / vacío / nalga / bife / costilla) ----
  { key: 'cerdo_bondiola', category: 'cerdo', label: 'Bondiola de Cerdo', re: /\bbondiola\b/i },
  { key: 'cerdo_matambrito', category: 'cerdo', label: 'Matambrito de Cerdo', re: /\bmatambrito\b|\bmatambre\b.*\bcerdo\b|\bcerdo\b.*\bmatambre\b/i },
  { key: 'cerdo_pechito', category: 'cerdo', label: 'Pechito / Costillita de Cerdo', re: /\b(?:pechito|costillita|costilla|asado|manta)\b.*\bcerdo\b|\bcerdo\b.*\b(?:pechito|costillita|costilla|asado)\b|\bpechito\s+de\s+cerdo\b/i },
  { key: 'cerdo_carre', category: 'cerdo', label: 'Carré de Cerdo', re: /\bcarre\b/i },
  { key: 'cerdo_solomillo', category: 'cerdo', label: 'Solomillo de Cerdo', re: /\bsolomillo\b/i },
  { key: 'cerdo_vacio', category: 'cerdo', label: 'Vacío / Falda de Cerdo', re: /\b(?:vacio|falda)\b.*\bcerdo\b|\bcerdo\b.*\b(?:vacio|falda)\b/i },
  { key: 'cerdo_nalga_jamon', category: 'cerdo', label: 'Nalga / Jamón / Paleta de Cerdo', re: /\b(?:nalga|jamon|paleta|cuadrada|bola\s+de\s+lomo|bife|churrasco|chuleta|pata|codillo)\b.*\bcerdo\b|\bcerdo\b.*\b(?:nalga|jamon|paleta|cuadrada|bife|churrasco|chuleta)\b/i },

  // ---- POLLO Y AVES ----
  { key: 'pollo_pechuga_suprema', category: 'pollo', label: 'Pechuga / Suprema de Pollo', re: /\b(?:pechuga|suprema|filet\s+de\s+pollo)\b/i },
  { key: 'pollo_pata_muslo', category: 'pollo', label: 'Pata y Muslo / Cuarto Trasero', re: /\b(?:pata\s*(?:y\s*)?muslo|cuarto\s+trasero|muslo|pata\s+de\s+pollo)\b/i },
  { key: 'pollo_entero', category: 'pollo', label: 'Pollo Entero Fresco', re: /\bpollo\s+(?:entero|fresco|congelado|granja|cresta|tres\s+arroyos|calisa|x\s*kg|1\s*kg)\b|^pollo\b(?!.*\b(?:milanesa|nugget|medallon|hamburguesa|alita|pechuga|suprema|pata|muslo|cuarto|menudo|higado)\b)/i },
  { key: 'pollo_alitas', category: 'pollo', label: 'Alitas de Pollo', re: /\b(?:alitas?|alas?)\b.*\bpollo\b|\balitas?\s+de\s+pollo\b|^alitas?\b/i },
  { key: 'pollo_milanesa', category: 'pollo', label: 'Milanesas / Rebozados de Pollo', re: /\b(?:milanesa|suprema\s+rebozada|patitas|nuggets|medallon)\b.*\bpollo\b|\bmilanesa\s+de\s+(?:pollo|suprema|pechuga)\b/i },

  // ---- EMBUTIDOS Y ACHURAS (check Bife de Chorizo BEFORE Chorizo Fresco!) ----
  { key: 'vacuno_bife_chorizo', category: 'vacuno_parrilla', label: 'Bife de Chorizo', re: /\bbife\s+de\s+chorizo\b/i },
  { key: 'chorizo_fresco', category: 'embutidos_achuras', label: 'Chorizo Fresco / Parrillero', re: /(?<!bife\s+de\s+)\bchorizo\b(?!.*\bcolorado\b)(?!.*\bhigo\b)/i },
  { key: 'morcilla', category: 'embutidos_achuras', label: 'Morcilla', re: /\bmorcilla\b/i },
  { key: 'salchicha_parrillera', category: 'embutidos_achuras', label: 'Salchicha Parrillera', re: /\bsalchicha\s+parrillera\b|\bparrillera\b/i },
  { key: 'chinchulin', category: 'embutidos_achuras', label: 'Chinchulín', re: /\bchinchulin/i },
  { key: 'molleja', category: 'embutidos_achuras', label: 'Molleja', re: /\bmolleja/i },
  { key: 'achuras_menudencias', category: 'embutidos_achuras', label: 'Achuras y Menudencias (Hígado / Riñón / Mondongo)', re: /\b(?:higado|rinon|riñon|mondongo|lengua|corazon|tripa|bofe|seso|rabo|choto|menudo|caracu)\b/i },

  // ---- VACUNO · PARRILLA ----
  { key: 'vacuno_tapa_asado', category: 'vacuno_parrilla', label: 'Tapa de Asado', re: /\btapa\s+de\s+asado\b/i },
  { key: 'vacuno_asado', category: 'vacuno_parrilla', label: 'Asado / Costilla Vacuna', re: /\b(?:asado|costilla|tira\s+de\s+asado|asado\s+de\s+tira|asado\s+americano|asado\s+criollo|asado\s+banderita)\b/i },
  { key: 'vacuno_vacio', category: 'vacuno_parrilla', label: 'Vacío Vacuno', re: /\bvacio\b/i },
  { key: 'vacuno_matambre', category: 'vacuno_parrilla', label: 'Matambre Vacuno', re: /\bmatambre\b/i },
  { key: 'vacuno_entrana', category: 'vacuno_parrilla', label: 'Entraña', re: /\bentrana\b/i },
  { key: 'vacuno_colita_cuadril', category: 'vacuno_parrilla', label: 'Colita de Cuadril', re: /\bcolita\s+de\s+cuadril\b/i },
  { key: 'vacuno_ojo_bife', category: 'vacuno_parrilla', label: 'Ojo de Bife', re: /\bojo\s+de\s+bife\b/i },
  { key: 'vacuno_falda', category: 'vacuno_parrilla', label: 'Falda Parrillera / Con Hueso', re: /\bfalda\b/i },
  { key: 'vacuno_marucha', category: 'vacuno_parrilla', label: 'Marucha', re: /\bmarucha\b/i },

  // ---- VACUNO · MILANESAS Y COCINA ----
  { key: 'vacuno_tapa_nalga', category: 'vacuno_milanesa', label: 'Tapa de Nalga', re: /\btapa\s+de\s+nalga\b/i },
  { key: 'vacuno_nalga', category: 'vacuno_milanesa', label: 'Nalga', re: /\bnalga\b/i },
  { key: 'vacuno_bola_lomo', category: 'vacuno_milanesa', label: 'Bola de Lomo', re: /\bbola\s+de\s+lomo\b/i },
  { key: 'vacuno_cuadrada', category: 'vacuno_milanesa', label: 'Cuadrada', re: /\bcuadrada\b/i },
  { key: 'vacuno_peceto', category: 'vacuno_milanesa', label: 'Peceto', re: /\bpeceto\b/i },
  { key: 'vacuno_lomo', category: 'vacuno_milanesa', label: 'Lomo Vacuno', re: /\blomo\b(?!.*\bbola\b)/i },
  { key: 'vacuno_cuadril', category: 'vacuno_milanesa', label: 'Cuadril / Corazón de Cuadril', re: /\bcuadril\b/i },
  { key: 'vacuno_bife', category: 'vacuno_milanesa', label: 'Bife Angosto / Ancho / Costeleta', re: /\b(?:bife\s+angosto|bife\s+ancho|bife\s+de\s+costilla|costeleta|churrasco|entrecot)\b/i },
  { key: 'vacuno_roast_beef_paleta', category: 'vacuno_milanesa', label: 'Paleta / Roast Beef / Aguja', re: /\b(?:roast\s*beef|paleta|aguja|cogote|brazuelo)\b/i },
  { key: 'vacuno_palomita_tortuguita', category: 'vacuno_milanesa', label: 'Palomita / Tortuguita / Carnaza', re: /\b(?:palomita|tortuguita|carnaza|arañita|aranita|chingolo|azotillo)\b/i },
  { key: 'vacuno_ossobuco_espinazo', category: 'vacuno_milanesa', label: 'Ossobuco / Espinazo / Puchero', re: /\b(?:ossobuco|osobuco|espinazo|puchero)\b/i },
  { key: 'vacuno_milanesa', category: 'vacuno_milanesa', label: 'Milanesas de Carne Preparadas', re: /\bmilanesa\b/i },
];

/**
 * Classifies a normalized product into a canonical Argentine butchery cut,
 * or returns null if it's non-butchery noise or has an unrealistic price.
 */
function classifyButcheryItem(item, hintCategory = 'vacuno_parrilla') {
  if (!item || !item.raw_name || !item.price || item.price <= 0) return null;

  const clean = stripAccents(item.raw_name).toLowerCase();
  if (EXCLUDE_NOISE_REGEX.test(clean)) return null;

  // Strip vacuum-packaging phrases ("envasado al vacio", "al vacio", "a/v") BEFORE matching cuts,
  // so "Marucha Envasada Al Vacio" or "Tapa de Nalga Envasado al Vacío" never falsely match "Vacío Vacuno"!
  const cleanForRules = clean
    .replace(/\benvasad[oa]s?\s+al\s+vacio\b/g, ' ')
    .replace(/\bal\s+vacio\b/g, ' ')
    .replace(/\ba\/v\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Compute true $/kg:
  // - If unit_type is 'kg' or 'g', use item.unit_price (already standardized to $/kg).
  // - Reject multi-unit count packs with unknown weight (e.g. "Morcilla 2 uni" = $3.290/pack, NOT $/kg!).
  let pricePerKg = item.price;
  if ((item.unit_type === 'kg' || item.unit_type === 'g') && item.unit_price > 0) {
    pricePerKg = item.unit_price;
  } else if (item.unit_type === 'ml' || item.unit_type === 'l') {
    return null;
  } else if (item.unit_type === 'u') {
    // Reject explicit unit-count packs without weight (e.g., "2 uni", "4 ud.", "4 un", "6 u") unless weighable kg
    if (
      item.measurement_unit !== 'kg' &&
      (Number(item.unit_value) > 1 || /\b\d+\s*(?:uni|unid|uds?|un|u)\b/i.test(clean))
    ) {
      return null;
    }
  }

  pricePerKg = Number(Number(pricePerKg).toFixed(2));

  // Reject broken/corrupt prices (e.g. Dia's stale $1.200 Vacío or $100k+ typos)
  let matchedRule = null;
  for (const rule of CUT_RULES) {
    if (rule.re.test(cleanForRules)) {
      matchedRule = rule;
      break;
    }
  }

  // Fallback by department hint if the product came directly from a store's Carnicería category
  if (!matchedRule) {
    if (hintCategory === 'pollo' || /\b(?:pollo|ave|pavo|gallina)\b/i.test(clean)) {
      matchedRule = { key: 'pollo_otros', category: 'pollo', label: 'Otros Cortes de Pollo' };
    } else if (hintCategory === 'cerdo' || /\b(?:cerdo|porcino|lechon)\b/i.test(clean)) {
      matchedRule = { key: 'cerdo_otros', category: 'cerdo', label: 'Otros Cortes de Cerdo' };
    } else if (hintCategory === 'embutidos_achuras') {
      matchedRule = { key: 'embutidos_otros', category: 'embutidos_achuras', label: 'Otros Embutidos y Achuras' };
    } else {
      matchedRule = { key: 'vacuno_otros', category: 'vacuno_milanesa', label: 'Otros Cortes Vacunos' };
    }
  }

  // Guardrails against broken/corrupt prices per category (ARS/kg)
  const minRealisticKg =
    matchedRule.category === 'embutidos_achuras'
      ? 1000
      : matchedRule.category === 'pollo'
      ? 1800
      : 4000;
  if (pricePerKg < minRealisticKg || pricePerKg > 95000) {
    return null;
  }

  // Ensure Cerdo/Pollo hints don't accidentally put pork/chicken into vacuno if title omits species
  if (
    hintCategory === 'cerdo' &&
    matchedRule.category.startsWith('vacuno_') &&
    !/\b(?:novillo|novillito|ternera|vacun)/i.test(clean)
  ) {
    matchedRule = {
      key: `cerdo_${matchedRule.key.replace(/^vacuno_/, '')}`,
      category: 'cerdo',
      label: `${matchedRule.label.replace(/\s+Vacuno/i, '')} de Cerdo`,
    };
  }

  return {
    cut_key: matchedRule.key,
    category: matchedRule.category,
    cut_label: matchedRule.label,
    price_per_kg: pricePerKg,
  };
}

let importInProgress = false;

/**
 * Live importer for the Carnicería section of all enabled Rosario supermarkets.
 * Queries every store's real Carnicería department, normalizes prices to $/kg,
 * persists into `products`, `prices`, `price_history`, `products_fts`, and `butchery_items`.
 */
async function importRosarioButchery({ storeFilter = null } = {}) {
  if (importInProgress) {
    return {
      running: true,
      message: 'Ya hay una importación de Carnicería en curso.',
    };
  }

  importInProgress = true;
  const startedAt = Date.now();
  const stores = getAllStores();
  const storeByLowerName = new Map(stores.map((s) => [s.name.toLowerCase(), s]));

  const targetFeeds = storeFilter
    ? BUTCHERY_STORE_FEEDS.filter((f) =>
        f.storeName.toLowerCase().includes(String(storeFilter).toLowerCase())
      )
    : BUTCHERY_STORE_FEEDS;

  console.log(
    `[CARNICERIA] Iniciando importación en vivo de ${targetFeeds.length} comercios de Rosario...`
  );

  try {
    const storeStats = [];
    const collectedRows = [];

    // Process stores in gentle batches of 3 to avoid saturating outbound proxies/CDNs
    const STORE_BATCH_SIZE = 3;
    for (let i = 0; i < targetFeeds.length; i += STORE_BATCH_SIZE) {
      const batch = targetFeeds.slice(i, i + STORE_BATCH_SIZE);
      await Promise.all(
        batch.map(async (feed) => {
        const store = storeByLowerName.get(feed.storeName.toLowerCase());
        if (!store) {
          storeStats.push({
            store_name: feed.storeName,
            status: 'skipped',
            raw_count: 0,
            imported_count: 0,
            errors: ['Comercio no encontrado en tabla stores'],
          });
          return;
        }

        const stStarted = Date.now();
        let rawCount = 0;
        let acceptedCount = 0;
        const errors = [];
        const seenPerStore = new Set();

        for (const dept of feed.departments) {
          let result;
          if (feed.adapter === 'rosario_html') {
            result = await fetchRosarioHtmlCategory(store, dept.code, {
              maxPages: dept.maxPages || 2,
              timeoutMs: 14000,
            });
          } else if (feed.adapter === 'vtex') {
            result = await fetchVtexCategory(store, dept.code, {
              maxItems: dept.maxItems || 45,
              timeoutMs: 14000,
            });
          } else {
            continue;
          }

          if (result.error) {
            errors.push(`${dept.label}: ${result.error}`);
          }

          for (const item of result.items || []) {
            rawCount += 1;
            const classified = classifyButcheryItem(item, dept.hintCategory);
            if (!classified) continue;

            const dedupKey = `${store.id}|${item.ean || ''}|${item.normalized_name}|${item.unit_value}${item.unit_type}`;
            if (seenPerStore.has(dedupKey)) continue;
            seenPerStore.add(dedupKey);

            collectedRows.push({
              store,
              item,
              classified,
            });
            acceptedCount += 1;
          }
        }

        const elapsedMs = Date.now() - stStarted;
        console.log(
          `[CARNICERIA][${store.name}] ${acceptedCount} cortes importados (de ${rawCount} brutos) en ${elapsedMs}ms${
            errors.length ? ` · avisos: ${errors.join(' | ')}` : ''
          }`
        );

        storeStats.push({
          store_id: store.id,
          store_name: store.name,
          store_type: store.type,
          status: acceptedCount > 0 ? 'ok' : errors.length ? 'error' : 'empty',
          raw_count: rawCount,
          imported_count: acceptedCount,
          elapsed_ms: elapsedMs,
          errors,
        });
      })
      );
    }

    const now = new Date().toISOString();
    const upsertButcheryStmt = db.prepare(`
      INSERT INTO butchery_items (
        product_id, store_id, cut_key, category, cut_label, raw_name,
        price, price_per_kg, unit_value, unit_type, promo_text, in_stock,
        image_url, product_url, imported_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(product_id, store_id) DO UPDATE SET
        cut_key = excluded.cut_key,
        category = excluded.category,
        cut_label = excluded.cut_label,
        raw_name = excluded.raw_name,
        price = excluded.price,
        price_per_kg = excluded.price_per_kg,
        unit_value = excluded.unit_value,
        unit_type = excluded.unit_type,
        promo_text = excluded.promo_text,
        in_stock = excluded.in_stock,
        image_url = excluded.image_url,
        product_url = excluded.product_url,
        imported_at = excluded.imported_at
    `);

    const persistTx = db.transaction((rows, stats) => {
      // Clear stale rows only for stores that actually returned fresh data in this run
      const refreshedStoreIds = stats
        .filter((s) => s.imported_count > 0 && s.store_id)
        .map((s) => s.store_id);

      for (const sid of refreshedStoreIds) {
        db.prepare('DELETE FROM butchery_items WHERE store_id = ?').run(sid);
      }

      for (const { store, item, classified } of rows) {
        const unitVal = item.unit_type === 'u' ? 1 : item.unit_value;
        const unitTyp = item.unit_type === 'u' ? 'kg' : item.unit_type;

        const product = upsertProductAndPrice({
          ean: item.ean,
          normalized_name: item.normalized_name,
          brand: item.brand,
          image_url: item.image_url,
          unit_value: unitVal,
          unit_type: unitTyp,
          store_id: store.id,
          price: item.price,
          promo_text: item.promo_text,
          unit_price: classified.price_per_kg,
          in_stock: item.in_stock ? 1 : 0,
          product_url: item.product_url,
          raw_name: item.raw_name,
          pack_qty: 1,
          bulk_price: null,
          is_fallback: 0,
          is_uploaded: 0,
        });

        upsertButcheryStmt.run(
          product.id,
          store.id,
          classified.cut_key,
          classified.category,
          classified.cut_label,
          item.raw_name,
          item.price,
          classified.price_per_kg,
          unitVal,
          unitTyp,
          item.promo_text || '',
          item.in_stock ? 1 : 0,
          item.image_url || '',
          item.product_url || '',
          now
        );
      }

      const storesOk = stats.filter((s) => s.imported_count > 0).length;
      db.prepare(
        `INSERT INTO butchery_import_runs (total_items, stores_ok, store_stats_json, imported_at)
         VALUES (?, ?, ?, ?)`
      ).run(rows.length, storesOk, JSON.stringify(stats), now);
    });

    persistTx(collectedRows, storeStats);

    const storesOk = storeStats.filter((s) => s.imported_count > 0).length;
    console.log(
      `[CARNICERIA] Importación finalizada: ${collectedRows.length} precios de carnicería en ${storesOk}/${targetFeeds.length} comercios (${Date.now() - startedAt}ms).`
    );

    return {
      ok: true,
      running: false,
      total_items: collectedRows.length,
      stores_ok: storesOk,
      elapsed_ms: Date.now() - startedAt,
      store_stats: storeStats,
      imported_at: now,
    };
  } finally {
    importInProgress = false;
  }
}

/**
 * Reads persisted Rosario Carnicería prices from SQLite, grouped by canonical cut
 * (e.g., Asado, Vacío, Nalga, Pechuga, Bondiola, Chorizo) with per-store lowest $/kg
 * and Cart-compatible structure so users can add any cut directly to their shopping list.
 */
function getButcheryCatalog({ category = 'all', q = '', store = '' } = {}) {
  const rows = db
    .prepare(
      `SELECT
        b.*,
        p.ean,
        p.normalized_name,
        p.brand,
        s.name AS store_name,
        s.type AS store_type,
        s.zone AS store_zone,
        s.adapter_type
      FROM butchery_items b
      JOIN products p ON p.id = b.product_id
      JOIN stores s ON s.id = b.store_id
      ORDER BY b.in_stock DESC, b.price_per_kg ASC`
    )
    .all();

  const lastRunRow = db
    .prepare('SELECT * FROM butchery_import_runs ORDER BY id DESC LIMIT 1')
    .get();

  const cleanQ = stripAccents(String(q || '').trim()).toLowerCase();
  const cleanStore = stripAccents(String(store || '').trim()).toLowerCase();

  const filtered = rows.filter((r) => {
    if (category && category !== 'all' && r.category !== category) return false;
    if (cleanStore && !stripAccents(r.store_name).toLowerCase().includes(cleanStore)) {
      return false;
    }
    if (cleanQ) {
      const hay = stripAccents(`${r.cut_label} ${r.raw_name} ${r.store_name}`).toLowerCase();
      return cleanQ.split(/\s+/).every((tok) => hay.includes(tok));
    }
    return true;
  });

  // Group into canonical cuts so user compares e.g. "Vacío Vacuno" across all 7 stores by $/kg
  const cutMap = new Map();
  for (const r of filtered) {
    if (!cutMap.has(r.cut_key)) {
      cutMap.set(r.cut_key, {
        id: `butchery-${r.cut_key}`,
        cut_key: r.cut_key,
        category: r.category,
        display_name: r.cut_label,
        normalized_name: r.cut_label.toLowerCase(),
        measure_label: '1 kg',
        unit_value: 1,
        unit_type: 'kg',
        unit_price_label: '$/kg',
        image_url: r.image_url || '',
        ean: null,
        raw_offers: [],
      });
    }
    const group = cutMap.get(r.cut_key);
    if (!group.image_url && r.image_url) group.image_url = r.image_url;
    group.raw_offers.push(r);
  }

  const cuts = Array.from(cutMap.values()).map((g) => {
    // Keep best (lowest $/kg, preferring in-stock) offer per store for the main comparison list
    const perStore = new Map();
    for (const r of g.raw_offers) {
      const prev = perStore.get(r.store_id);
      if (
        !prev ||
        (r.in_stock && !prev.in_stock) ||
        (r.in_stock === prev.in_stock && r.price_per_kg < prev.price_per_kg)
      ) {
        perStore.set(r.store_id, r);
      }
    }

    const bestPerStore = Array.from(perStore.values()).sort((a, b) => {
      if (a.in_stock !== b.in_stock) return a.in_stock ? -1 : 1;
      return a.price_per_kg - b.price_per_kg;
    });

    const inStockPool = bestPerStore.filter((o) => o.in_stock);
    const pool = inStockPool.length ? inStockPool : bestPerStore;

    // Median outlier check per cut
    let median = 0;
    if (pool.length >= 3) {
      const prices = pool.map((o) => o.price_per_kg).sort((a, b) => a - b);
      const mid = Math.floor(prices.length / 2);
      median = prices.length % 2 === 0 ? (prices[mid - 1] + prices[mid]) / 2 : prices[mid];
    }
    const isOutlier = (p) => median > 0 && (p > median * 2.5 || p < median * 0.35);
    const realistic = pool.length >= 3 ? pool.filter((o) => !isOutlier(o.price_per_kg)) : pool;
    const effPool = realistic.length ? realistic : pool;

    const best = effPool[0];
    const highest = effPool[effPool.length - 1];
    const bestPrice = best ? best.price_per_kg : 0;
    const maxPrice = highest ? highest.price_per_kg : bestPrice;
    const avgPrice = effPool.length
      ? Math.round(effPool.reduce((acc, o) => acc + o.price_per_kg, 0) / effPool.length)
      : bestPrice;
    const savingsAmount = Math.max(0, Math.round(maxPrice - bestPrice));
    const savingsPct = maxPrice > 0 ? Math.round((savingsAmount / maxPrice) * 100) : 0;

    return {
      id: g.id,
      cut_key: g.cut_key,
      category: g.category,
      display_name: g.display_name,
      normalized_name: g.normalized_name,
      measure_label: '1 kg',
      unit_value: 1,
      unit_type: 'kg',
      unit_price_label: '$/kg',
      image_url: g.image_url,
      ean: null,
      best_price: bestPrice,
      best_unit_price: bestPrice,
      best_store_name: best ? best.store_name : '',
      avg_price: avgPrice,
      max_price: maxPrice,
      savings_amount: savingsAmount,
      savings_pct: savingsPct,
      total_skus: g.raw_offers.length,
      // Cart-compatible `offers` array priced per 1 kg so Calculator applies bank promos seamlessly!
      offers: bestPerStore.map((r) => {
        const out = isOutlier(r.price_per_kg);
        return {
          store_id: r.store_id,
          store_name: r.store_name,
          store_type: r.store_type,
          store_zone: r.store_zone,
          adapter_type: r.adapter_type,
          price: r.price_per_kg,
          unit_price: r.price_per_kg,
          unit_price_label: '$/kg',
          pack_price: r.price,
          raw_name: r.raw_name,
          promo_text: r.promo_text || '',
          in_stock: Boolean(r.in_stock),
          product_url: r.product_url || '',
          is_fallback: false,
          is_outlier: out,
          is_best_price: !out && Boolean(r.in_stock) && r.price_per_kg === bestPrice,
          updated_at: r.imported_at,
        };
      }),
      all_variants: g.raw_offers.slice(0, 24).map((r) => ({
        store_name: r.store_name,
        raw_name: r.raw_name,
        price: r.price,
        price_per_kg: r.price_per_kg,
        promo_text: r.promo_text || '',
        in_stock: Boolean(r.in_stock),
        product_url: r.product_url || '',
      })),
    };
  });

  // Sort cuts: multi-store cuts first, then by cut priority/price
  cuts.sort((a, b) => {
    if (b.offers.length !== a.offers.length) return b.offers.length - a.offers.length;
    return a.best_price - b.best_price;
  });

  // Category counts across ALL rows (unfiltered by category tab so tabs show true counts)
  const categoryCounts = { all: 0 };
  const distinctCutPerCat = new Map();
  for (const r of rows) {
    if (!distinctCutPerCat.has(r.category)) distinctCutPerCat.set(r.category, new Set());
    distinctCutPerCat.get(r.category).add(r.cut_key);
  }
  const allDistinctCuts = new Set(rows.map((r) => r.cut_key));
  categoryCounts.all = allDistinctCuts.size;
  for (const c of BUTCHERY_CATEGORIES) {
    if (c.id !== 'all') {
      categoryCounts[c.id] = distinctCutPerCat.get(c.id)?.size || 0;
    }
  }

  // Per-store summary
  const storeSummaryMap = new Map();
  for (const r of rows) {
    if (!storeSummaryMap.has(r.store_name)) {
      storeSummaryMap.set(r.store_name, {
        store_name: r.store_name,
        store_type: r.store_type,
        items_count: 0,
        cuts_count: new Set(),
        avg_kg_price: 0,
        _sum: 0,
      });
    }
    const s = storeSummaryMap.get(r.store_name);
    s.items_count += 1;
    s.cuts_count.add(r.cut_key);
    s._sum += r.price_per_kg;
  }
  const storesSummary = Array.from(storeSummaryMap.values())
    .map((s) => ({
      store_name: s.store_name,
      store_type: s.store_type,
      items_count: s.items_count,
      cuts_count: s.cuts_count.size,
      avg_kg_price: s.items_count ? Math.round(s._sum / s.items_count) : 0,
    }))
    .sort((a, b) => b.items_count - a.items_count);

  return {
    running: importInProgress,
    categories: BUTCHERY_CATEGORIES,
    category_counts: categoryCounts,
    total_skus: rows.length,
    total_cuts: cuts.length,
    stores_covered: storesSummary,
    configured_stores: BUTCHERY_STORE_FEEDS.map((f) => f.storeName),
    last_import: lastRunRow
      ? {
          imported_at: lastRunRow.imported_at,
          total_items: lastRunRow.total_items,
          stores_ok: lastRunRow.stores_ok,
          store_stats: JSON.parse(lastRunRow.store_stats_json || '[]'),
        }
      : null,
    cuts,
  };
}

module.exports = {
  BUTCHERY_STORE_FEEDS,
  BUTCHERY_CATEGORIES,
  classifyButcheryItem,
  importRosarioButchery,
  getButcheryCatalog,
};
