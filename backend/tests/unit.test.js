const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { normalizeProductItem, extractMeasure } = require('../services/normalizer');
const { matchAndGroupProducts } = require('../services/matcher');
const {
  parseHtmlWithSelectors,
  STORE_CONFIGS,
  parseArsPrice,
} = require('../adapters/rosarioHtmlAdapter');
const { parseTynaProduct, cleanTynaTitle } = require('../adapters/tynaAdapter');
const {
  parseDistributorBuffer,
  parseNumericPrice,
} = require('../adapters/distributorExcelAdapter');
const {
  canAttempt,
  recordSuccess,
  recordFailure,
  recordCacheMetric,
  getMetricsSnapshot,
  resetAllCircuits,
} = require('../services/circuitBreaker');

const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const PROMO_RULES_URL = pathToFileURL(
  path.resolve(__dirname, '../../frontend/src/utils/promoRules.js')
).href;

// ==================== 1. NORMALIZER ====================
test('normalizer: parses Argentine measures without confusing "x 1 kg" as multipack', () => {
  const m1 = extractMeasure('YERBA MATE PLAYADITO SUAVE X 1 KG');
  assert.equal(m1.unit_value, 1);
  assert.equal(m1.unit_type, 'kg');
  assert.equal(m1.pack_qty, 1);

  const m2 = extractMeasure('Coca Cola Pack x6 2.25 L');
  assert.equal(m2.unit_value, 2.25);
  assert.equal(m2.unit_type, 'l');
  assert.equal(m2.pack_qty, 6);

  const m3 = extractMeasure('Pañales Pampers Confort Sec x 52 u');
  assert.equal(m3.unit_value, 52);
  assert.equal(m3.unit_type, 'u');

  const m4 = extractMeasure('Té Taragüi 25 saquitos 1 un');
  assert.equal(m4.unit_value, 25);
  assert.equal(m4.unit_type, 'u');
});

test('normalizer: computes $/kg and $/L unit prices accurately', () => {
  const item = normalizeProductItem({
    name: 'Yerba Playadito 500g',
    price: 2500,
    store_id: 1,
    store_name: 'La Gallega',
    store_type: 'supermercado',
    adapter_type: 'rosario_html',
  });
  assert.equal(item.unit_value, 500);
  assert.equal(item.unit_type, 'g');
  assert.equal(item.unit_price, 5000);
  assert.equal(item.unit_price_label, '$/kg');
});

// ==================== 2. MATCHER ====================
test('matcher: groups exact EANs, flags extreme outliers, and isolates variants', () => {
  const items = [
    normalizeProductItem({
      ean: '7793704000928',
      name: 'Yerba Playadito Suave 1kg',
      price: 4800,
      store_id: 1,
      store_name: 'La Gallega',
      store_type: 'supermercado',
      adapter_type: 'rosario_html',
    }),
    normalizeProductItem({
      ean: '7793704000928',
      name: 'Yerba Mate Playadito 1 kg',
      price: 4650,
      store_id: 2,
      store_name: 'La Reina',
      store_type: 'supermercado',
      adapter_type: 'rosario_html',
    }),
    normalizeProductItem({
      ean: '7793704000928',
      name: 'Yerba Playadito 1kg',
      price: 4700,
      store_id: 3,
      store_name: 'Carrefour Rosario',
      store_type: 'supermercado',
      adapter_type: 'vtex',
    }),
    // Intentional extreme typo outlier (10x real price)
    normalizeProductItem({
      ean: '7793704000928',
      name: 'Yerba Playadito 1kg',
      price: 48000,
      store_id: 4,
      store_name: 'Jumbo Rosario',
      store_type: 'supermercado',
      adapter_type: 'vtex',
    }),
    // Different variant (Sin Azúcar vs Original) without EAN must NOT merge
    normalizeProductItem({
      ean: null,
      name: 'Coca Cola Original 2.25L',
      price: 3200,
      store_id: 1,
      store_name: 'La Gallega',
      store_type: 'supermercado',
      adapter_type: 'rosario_html',
    }),
    normalizeProductItem({
      ean: null,
      name: 'Coca Cola Sin Azucar 2.25L',
      price: 3150,
      store_id: 2,
      store_name: 'La Reina',
      store_type: 'supermercado',
      adapter_type: 'rosario_html',
    }),
  ];

  const groups = matchAndGroupProducts(items);
  const playadito = groups.find((g) => g.ean === '7793704000928');
  assert.ok(playadito, 'Playadito EAN group must exist');
  assert.equal(playadito.offers.length, 4);
  assert.equal(playadito.best_price, 4650);
  const outlierOffer = playadito.offers.find((o) => o.store_name === 'Jumbo Rosario');
  assert.equal(outlierOffer.is_outlier, true, '10x price must be flagged as outlier');

  const cocaGroups = groups.filter((g) => g.normalized_name.includes('coca'));
  assert.equal(cocaGroups.length, 2, 'Original and Sin Azucar variants must stay separate');
  assert.notEqual(cocaGroups[0].id, cocaGroups[1].id, 'SHA-1 group IDs must not collide');
});

// ==================== 3. FROZEN ROSARIO HTML FIXTURES ====================
test('rosarioHtmlAdapter: parses frozen La Gallega HTML with EAN from img alt', () => {
  const html = fs.readFileSync(path.join(FIXTURES_DIR, 'lagallega_sample.html'), 'utf8');
  const store = {
    id: 1,
    name: 'La Gallega',
    type: 'supermercado',
    zone: 'Rosario / Funes',
    base_url: 'https://www.lagallega.com.ar',
    adapter_type: 'rosario_html',
  };
  const { items } = parseHtmlWithSelectors(html, store, STORE_CONFIGS['la gallega']);
  assert.equal(items.length, 2);
  assert.equal(items[0].ean, '7793704000928');
  assert.equal(items[0].price, 4850);
  assert.equal(items[0].promo_text, '2da al 50%');
  assert.equal(items[1].price, 3290.5);
  assert.equal(items[1].unit_value, 2.25);
  assert.equal(items[1].unit_type, 'l');
});

test('rosarioHtmlAdapter: parses frozen La Reina HTML with EAN from href Pr=', () => {
  const html = fs.readFileSync(path.join(FIXTURES_DIR, 'lareina_sample.html'), 'utf8');
  const store = {
    id: 2,
    name: 'La Reina',
    type: 'supermercado',
    zone: 'Rosario',
    base_url: 'https://www.lareinaonline.com.ar',
    adapter_type: 'rosario_html',
  };
  const { items } = parseHtmlWithSelectors(html, store, STORE_CONFIGS['la reina']);
  assert.equal(items.length, 1);
  assert.equal(items[0].ean, '7793704000928');
  assert.equal(items[0].price, 4690);
  assert.equal(items[0].promo_text, '3x2');
});

test('rosarioHtmlAdapter: parses frozen Imán Mayorista HTML & transforms *10 / *6/*8 bulk suffixes', () => {
  const html = fs.readFileSync(path.join(FIXTURES_DIR, 'iman_sample.html'), 'utf8');
  const store = {
    id: 11,
    name: 'Imán Mayorista',
    type: 'mayorista',
    zone: 'Rosario (Av. Perón 6623)',
    base_url: 'https://www.mayoristaiman.com.ar',
    adapter_type: 'rosario_html',
  };
  const { items } = parseHtmlWithSelectors(html, store, STORE_CONFIGS['imán mayorista']);
  assert.equal(items.length, 2);
  assert.equal(items[0].price, 4120);
  assert.match(items[0].promo_text, /Bulto x10/);
  assert.equal(items[1].price, 2350);
  assert.match(items[1].promo_text, /Pack x6 \/ Bulto x8/);
  assert.equal(parseArsPrice('$14.750,25'), 14750.25);
});

// ==================== 4. FROZEN TYNA JSON FIXTURE ====================
test('tynaAdapter: parses frozen Tyna JSON including 6*2250 cc. BULTO price normalization', () => {
  const payload = JSON.parse(
    fs.readFileSync(path.join(FIXTURES_DIR, 'tyna_sample.json'), 'utf8')
  );
  const store = {
    id: 12,
    name: 'Tyna Mayorista',
    type: 'mayorista',
    zone: 'Rosario (Av. Perón 6970)',
    base_url: 'https://www.tyna.com.ar',
    adapter_type: 'tyna_api',
  };

  assert.equal(cleanTynaTitle('COCA COLA 6*2250 cc. (BUL)'), 'COCA COLA 6 x 2250 cc.');

  const uni = parseTynaProduct(payload.data[0], store);
  assert.equal(uni.ean, '7793704000928');
  assert.equal(uni.price, 4250);
  // normalizer canonicalizes 1000 g -> 1 kg and 2250 cc -> 2.25 l
  assert.equal(uni.unit_value, 1);
  assert.equal(uni.unit_type, 'kg');

  const bulk = parseTynaProduct(payload.data[1], store);
  assert.equal(bulk.ean, '7790895000997');
  assert.equal(bulk.pack_qty, 6);
  assert.equal(bulk.bulk_price, 17400);
  assert.equal(bulk.price, 2900, 'Bulk price 17400 / 6 units must normalize to 2900 per bottle');
  assert.equal(bulk.unit_value, 2.25);
  assert.equal(bulk.unit_type, 'l');
});

// ==================== 5. DISTRIBUTOR CSV PARSER & SECURITY ====================
test('distributorExcelAdapter: handles Argentine semicolon CSV, decimal comma, Latin-1, and strips Excel formula injection', () => {
  const csvContent =
    '\uFEFFNombre;Precio;Bulto;EAN\r\n' +
    '=CMD("calc") Yerba Playadito 1kg;4500,50;1;7793704000928\r\n' +
    '+Aceite Girasol Cañuelas 1.5L;14.700,00;6;7790070412345\r\n';
  const latin1Buf = Buffer.from(csvContent, 'latin1');

  const { parsedRows, skippedRows } = parseDistributorBuffer(latin1Buf, 'lista_ar.csv');
  assert.equal(skippedRows.length, 0);
  assert.equal(parsedRows.length, 2);
  assert.equal(parsedRows[0].rawName.startsWith('='), false, 'Must strip leading "=" formula char');
  assert.equal(parsedRows[0].rawPrice, 4500.5, 'Must keep Argentine comma decimal 4500,50');
  assert.equal(parsedRows[1].rawName.startsWith('+'), false, 'Must strip leading "+" formula char');
  assert.equal(parsedRows[1].rawPrice, 14700, 'Must parse 14.700,00 as 14700');
  assert.equal(parsedRows[1].packQty, 6);
  assert.equal(parseNumericPrice('$ 2.350,75'), 2350.75);
});

// ==================== 6. CIRCUIT BREAKER & TELEMETRY ====================
test('circuitBreaker: opens after consecutive failures, short-circuits, detects selector alert, and resets', () => {
  resetAllCircuits();
  const storeName = 'Test Store Rosario';

  assert.equal(canAttempt(storeName).allowed, true);
  recordFailure(storeName, 'Timeout 5000ms', { permanentLike: false, elapsedMs: 5000 });
  recordFailure(storeName, 'Timeout 5000ms', { permanentLike: false, elapsedMs: 5000 });
  recordFailure(storeName, 'Timeout 5000ms', { permanentLike: false, elapsedMs: 5000 });
  recordFailure(storeName, 'Timeout 5000ms', { permanentLike: false, elapsedMs: 5000 });

  const blocked = canAttempt(storeName);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.state, 'OPEN');

  const htmlStore = 'HTML Selector Store';
  for (let i = 0; i < 5; i += 1) {
    recordSuccess(htmlStore, 120, { itemCount: 0, isHtml: true });
  }
  recordCacheMetric('fresh');
  recordCacheMetric('stale');
  recordCacheMetric('miss');

  const snap = getMetricsSnapshot();
  const htmlMetrics = snap.adapters.find((a) => a.store_name === htmlStore);
  assert.equal(htmlMetrics.selector_alert, true, '5 empty HTML scrapes must trigger selector_alert');
  assert.equal(snap.cache.hit_rate_pct, 67);
  assert.ok(snap.alerts.length >= 2);

  resetAllCircuits();
  assert.equal(canAttempt(storeName).allowed, true);
});

// ==================== 7. PROMO ENGINE (FRONTEND ESM) ====================
test('promoRules: gondola promos, shared monthly caps, weekly caps, min purchase gap, split-pay tip, and stop threshold', async () => {
  const promoRules = await import(PROMO_RULES_URL);

  // Gondola 2da al 50% & 3x2
  const g1 = promoRules.parseGondolaPromo({ price: 4000, promo_text: '2da al 50%', store_name: 'La Gallega' }, 2);
  assert.equal(g1.discount, 2000);
  assert.equal(g1.applied, true);

  const g2 = promoRules.parseGondolaPromo({ price: 3000, promo_text: '3x2', store_name: 'La Reina' }, 3);
  assert.equal(g2.discount, 3000);

  const g3 = promoRules.parseGondolaPromo(
    { price: 2000, promo_text: 'Llevando 3 $1.600 c/u', store_name: 'Carrefour Rosario' },
    3
  );
  assert.equal(g3.discount, 1200);

  // Shared cap group: Banco Santa Fe La Gallega NFC & Viernes share `bsf_gallega_mensual`
  const nfcPromo = promoRules.DEFAULT_BANK_PROMOS.find((p) => p.id === 'bsf_gallega_nfc');
  const viePromo = promoRules.DEFAULT_BANK_PROMOS.find((p) => p.id === 'bsf_gallega_vie');
  const sharedKey = promoRules.getCapTrackingKey(nfcPromo);
  assert.equal(sharedKey, promoRules.getCapTrackingKey(viePromo), 'NFC & Viernes must share one cap tracking key');
  const remVie = promoRules.getRemainingCap(viePromo, { [sharedKey]: 20000 });
  assert.equal(remVie, 5000, 'Using $20k on NFC leaves $5k on Viernes');

  // Weekly cap key format (`weekly:YYYY-Www:...`)
  const bnaPromo = promoRules.DEFAULT_BANK_PROMOS.find((p) => p.id === 'bna_modo_mie');
  assert.match(promoRules.getCapTrackingKey(bnaPromo), /^weekly:\d{4}-W\d{2}:bna_modo_mie$/);

  // Split-payment tip + minimum purchase gap
  const customCatalog = [
    {
      id: 'promo_a',
      bank_name: 'Banco A',
      title: '50% tope 10k',
      percent: 50,
      cap: 10000,
      cap_period: 'monthly',
      cap_group_id: '',
      min_purchase: 0,
      days: [6],
      store_scope: 'all_super',
      store_matches: [],
    },
    {
      id: 'promo_b',
      bank_name: 'Billetera B',
      title: '20% tope 10k',
      percent: 20,
      cap: 10000,
      cap_period: 'monthly',
      cap_group_id: '',
      min_purchase: 0,
      days: [6],
      store_scope: 'all_super',
      store_matches: [],
    },
    {
      id: 'promo_min',
      bank_name: 'Banco Mínimo',
      title: '40% desde $50k',
      percent: 40,
      cap: 30000,
      cap_period: 'monthly',
      cap_group_id: '',
      min_purchase: 50000,
      days: [6],
      store_scope: 'all_super',
      store_matches: [],
    },
  ];

  const store = { store_name: 'La Gallega', store_type: 'supermercado', adapter_type: 'rosario_html' };
  const bankRes = promoRules.applyBestBankPromo(
    store,
    40000,
    ['promo_a', 'promo_b', 'promo_min'],
    customCatalog,
    6,
    {}
  );
  assert.equal(bankRes.appliedPromo.id, 'promo_a');
  assert.equal(bankRes.discount, 10000);
  assert.ok(bankRes.minPurchaseGap, 'Should warn that $10k more unlocks promo_min');
  assert.equal(bankRes.minPurchaseGap.missingAmount, 10000);
  assert.ok(bankRes.splitPaymentTip, 'Should suggest splitting checkout between Banco A ($20k) and Billetera B ($20k)');
  assert.equal(bankRes.splitPaymentTip.firstSpend, 20000);
  assert.equal(bankRes.splitPaymentTip.secondSpend, 20000);
  assert.equal(bankRes.splitPaymentTip.extraSavings, 4000);

  // Stop threshold consolidation (`minStopSavings`)
  const cartItems = [
    {
      qty: 1,
      product: {
        id: 'p1',
        display_name: 'Yerba 1kg',
        measure_label: '1 kg',
        best_price: 4500,
        offers: [
          { store_name: 'La Gallega', store_type: 'supermercado', adapter_type: 'rosario_html', price: 4500, in_stock: true },
          { store_name: 'La Reina', store_type: 'supermercado', adapter_type: 'rosario_html', price: 4700, in_stock: true },
        ],
      },
    },
    {
      qty: 1,
      product: {
        id: 'p2',
        display_name: 'Aceite 1.5L',
        measure_label: '1.5 L',
        best_price: 3800,
        offers: [
          { store_name: 'La Gallega', store_type: 'supermercado', adapter_type: 'rosario_html', price: 4100, in_stock: true },
          { store_name: 'La Reina', store_type: 'supermercado', adapter_type: 'rosario_html', price: 3800, in_stock: true },
        ],
      },
    },
  ];

  // Splitting saves only $200 (8300 vs 8500). With minStopSavings=2500 -> consolidate to 1 store!
  const consolidated = promoRules.computeDetailedCartAnalytics(cartItems, [], customCatalog, 'all', {}, { minStopSavings: 2500 });
  assert.equal(consolidated.smartSplit.stopsCount, 1);
  assert.ok(consolidated.smartSplit.consolidatedReason);
  assert.equal(consolidated.smartSplit.consolidatedReason.extraSavingsSkipped, 200);

  // With minStopSavings=0 -> allows 2 stops for pure lowest price (8300)
  const splitAllowed = promoRules.computeDetailedCartAnalytics(cartItems, [], customCatalog, 'all', {}, { minStopSavings: 0 });
  assert.equal(splitAllowed.smartSplit.stopsCount, 2);
  assert.equal(splitAllowed.smartSplit.total, 8300);

  // Best Day 7-day planner
  const weekPlan = promoRules.computeBestDayPlan(cartItems, ['promo_a'], customCatalog, {}, { minStopSavings: 0 });
  assert.equal(weekPlan.days.length, 7);
  assert.equal(weekPlan.bestDay.dayId, 6, 'Saturday must win with 50% promo');
});

// ==================== 8. SQLITE MIGRATIONS & FTS5 AUTOCOMPLETE ====================
test('database: applied migrations exist and FTS5 autocomplete expands Argentine synonyms', () => {
  const { getAppliedMigrations, autocompleteProducts } = require('../db/database');
  const migs = getAppliedMigrations();
  assert.ok(migs.length >= 4, 'At least 4 versioned migrations must be applied');

  const playSugs = autocompleteProducts('play', 5);
  assert.ok(playSugs.length >= 1, 'Prefix "play" should return Playadito suggestions from FTS5');

  const birraSugs = autocompleteProducts('birra', 5);
  assert.ok(
    birraSugs.some((s) => /cerveza|quilmes|brahma|stella|heineken/i.test(s.label)),
    'Argentine synonym "birra" should match beer products via FTS5'
  );
});

// ==================== 9. WEIGHABLE MEAT FIXES & BUTCHERY TAXONOMY ====================
test('butchery & weighable fixes: "x kg" titles, VTEX measurementUnit=kg, species isolation, and noise rejection', () => {
  const { parseVtexProduct } = require('../adapters/vtexAdapter');
  const { classifyButcheryItem } = require('../services/butcheryService');

  // 1. "X Kg." and "X Kilo" without leading digit must normalize to 1 kg ($/kg)
  const laGallegaBondiola = normalizeProductItem({
    name: 'Bondiola Cerdo Paladini X Kg.',
    price: 15771,
    store_id: 1,
    store_name: 'La Gallega',
    store_type: 'supermercado',
    adapter_type: 'rosario_html',
  });
  assert.equal(laGallegaBondiola.unit_value, 1);
  assert.equal(laGallegaBondiola.unit_type, 'kg');
  assert.equal(laGallegaBondiola.unit_price, 15771);
  assert.equal(laGallegaBondiola.unit_price_label, '$/kg');

  // 2. VTEX weighable item (`measurementUnit: "kg"`) must NOT divide $/kg price by tray weight (800g)
  const vtexWeighable = parseVtexProduct(
    {
      productName: 'Bife De Vacio Envasado Al Vacío 800 G',
      brand: 'La Hacienda',
      categories: ['/Carnicería y Pescadería/Carnicería/Carnes/'],
      items: [
        {
          ean: '2000123456789',
          measurementUnit: 'kg',
          unitMultiplier: 0.8,
          images: [{ imageUrl: 'https://example.com/vacio.jpg' }],
          sellers: [
            {
              sellerDefault: true,
              commertialOffer: { Price: 28499, ListPrice: 28499, IsAvailable: true, AvailableQuantity: 10 },
            },
          ],
        },
      ],
    },
    { id: 8, name: 'ChangoMâs Rosario', type: 'supermercado', zone: 'Rosario', base_url: 'https://www.masonline.com.ar', adapter_type: 'vtex' }
  );
  assert.equal(vtexWeighable.unit_value, 1);
  assert.equal(vtexWeighable.unit_type, 'kg');
  assert.equal(vtexWeighable.unit_price, 28499, 'Weighable VTEX $/kg must stay 28499, not 35623');

  // 3. Species isolation: Nalga de Cerdo must NOT merge with Nalga Novillito
  const nalgaCerdo = normalizeProductItem({
    name: 'Nalga De Cerdo Campo Azul 1 Kg',
    price: 8060,
    store_id: 2,
    store_name: 'La Reina',
    store_type: 'supermercado',
    adapter_type: 'rosario_html',
  });
  const nalgaVacuna = normalizeProductItem({
    name: 'Nalga Especial Novillito 1 Kg',
    price: 22980,
    store_id: 2,
    store_name: 'La Reina',
    store_type: 'supermercado',
    adapter_type: 'rosario_html',
  });
  const meatGroups = matchAndGroupProducts([nalgaCerdo, nalgaVacuna]);
  assert.equal(meatGroups.length, 2, 'Pork Nalga and Beef Nalga must never merge');

  // 4. Butchery cut classifier & strict noise rejection (including "envasado al vacio" & "bife de chorizo" edge cases)
  assert.equal(classifyButcheryItem(laGallegaBondiola, 'cerdo')?.cut_key, 'cerdo_bondiola');
  assert.equal(classifyButcheryItem(vtexWeighable, 'vacuno_parrilla')?.cut_key, 'vacuno_vacio');
  assert.equal(
    classifyButcheryItem({ raw_name: 'Marucha Estancia Festuca X Kilo Envasada Al Vacio', price: 9700, unit_value: 1, unit_type: 'kg', unit_price: 9700 }, 'vacuno_parrilla')?.cut_key,
    'vacuno_marucha',
    '"Envasada Al Vacio" must NOT misclassify Marucha as Vacío'
  );
  assert.equal(
    classifyButcheryItem({ raw_name: 'Tapa de Nalga Envasado al Vacío x Kg.', price: 18890, unit_value: 1, unit_type: 'kg', unit_price: 18890 }, 'vacuno_parrilla')?.cut_key,
    'vacuno_tapa_nalga',
    '"Envasado al Vacío" must NOT misclassify Tapa de Nalga as Vacío'
  );
  assert.equal(
    classifyButcheryItem({ raw_name: 'Bife de Chorizo x Kg.', price: 25990, unit_value: 1, unit_type: 'kg', unit_price: 25990 }, 'vacuno_parrilla')?.cut_key,
    'vacuno_bife_chorizo',
    '"Bife de Chorizo" must NOT misclassify as Chorizo Fresco'
  );
  assert.equal(
    classifyButcheryItem({ raw_name: 'Morcilla atada Carrefour envasada al vacio 2 uni', price: 3290, unit_value: 2, unit_type: 'u', unit_price: 1645, measurement_unit: 'un' }, 'embutidos_achuras'),
    null,
    'Multi-unit pack without weight ("2 uni") must NOT be treated as $/kg'
  );
  assert.equal(
    classifyButcheryItem({ raw_name: 'Hamburguesa De Nalga Atmósfera Modificada 4 Ud.', price: 8999, unit_value: 1, unit_type: 'u', unit_price: 8999, measurement_unit: 'un' }, 'vacuno_parrilla'),
    null,
    'Pack "4 Ud." without weight must NOT distort Nalga $/kg'
  );
  assert.equal(
    classifyButcheryItem({ raw_name: 'Cuarto Trasero De Pollo X Kg.', price: 4445, unit_value: 1, unit_type: 'kg', unit_price: 4445 }, 'pollo')?.cut_key,
    'pollo_pata_muslo'
  );
  // Noise & corrupt price rejections
  assert.equal(classifyButcheryItem({ raw_name: 'Al. Para Gatos Sabrositos Pollo 3 Kg', price: 12441, unit_value: 3, unit_type: 'kg', unit_price: 4147 }, 'pollo'), null);
  assert.equal(classifyButcheryItem({ raw_name: 'Aderezo Asado Hellmanns 250 Gr', price: 2895, unit_value: 250, unit_type: 'g', unit_price: 11580 }, 'vacuno_parrilla'), null);
  assert.equal(classifyButcheryItem({ raw_name: 'Chorizo De Higo La Egipciana 150 Gr', price: 8816, unit_value: 150, unit_type: 'g', unit_price: 58773 }, 'embutidos_achuras'), null);
  assert.equal(classifyButcheryItem({ raw_name: 'Bondiola Feteada Labratto 100 Gr', price: 7467, unit_value: 100, unit_type: 'g', unit_price: 74670 }, 'cerdo'), null);
  assert.equal(classifyButcheryItem({ raw_name: 'Vacio Novillo x kg.', price: 1200, unit_value: 1, unit_type: 'kg', unit_price: 1200 }, 'vacuno_parrilla'), null);
});

test('sepaService: filters strictly to AR-S Rosario/Funes branches and picks lowest promo price', () => {
  const { db } = require('../db/database');
  const { parseAndImportSepaChain, isRosarioBranch } = require('../services/sepaService');

  assert.equal(isRosarioBranch('AR-S', 'ROSARIO', 'CENTRO'), true);
  assert.equal(isRosarioBranch('AR-S', 'FUNES', ''), true);
  assert.equal(isRosarioBranch('AR-B', 'LA PLATA', ''), false);
  assert.equal(isRosarioBranch('AR-C', 'CABA', 'PALERMO'), false);

  const comercioCsv = [
    'id_comercio|id_bandera|comercio_cuit|comercio_razon_social|comercio_bandera_nombre|comercio_bandera_url',
    '99|1|30000000001|TEST SEPA SA|TestSepaUnit|https://example.com',
  ].join('\n');

  const sucursalesCsv = [
    'id_comercio|id_bandera|id_sucursal|sucursales_nombre|sucursales_localidad|sucursales_provincia',
    '99|1|101|Sucursal Rosario Centro|ROSARIO|AR-S',
    '99|1|102|Sucursal Rosario Sur|ROSARIO|AR-S',
    '99|1|201|Sucursal Buenos Aires|MORON|AR-B',
  ].join('\n');

  const productosCsv = [
    'id_comercio|id_bandera|id_sucursal|id_producto|productos_ean|productos_descripcion|productos_cantidad_presentacion|productos_unidad_medida_presentacion|productos_marca|productos_precio_lista|productos_precio_unitario_promo1|productos_leyenda_promo1',
    '99|1|101|7793704000928|1|Yerba Mate Playadito Suave|1|kg|Playadito|5100|4850|Oferta SEPA',
    '99|1|102|7793704000928|1|Yerba Mate Playadito Suave|1|kg|Playadito|5250||',
    '99|1|201|7790895000997|1|Coca Cola Original|2.25|l|Coca Cola|3900||',
    'Ultima actualizacion: 2026-12-08',
  ].join('\n');

  const res = parseAndImportSepaChain({
    comercioText: comercioCsv,
    sucursalesText: sucursalesCsv,
    productosText: productosCsv,
  });

  try {
    assert.equal(res.rosarioBranches, 2, 'Must count only the 2 Rosario branches (excluding AR-B)');
    assert.equal(res.productsImported, 1, 'Must import only Rosario product and deduplicate 2 branches into 1 best price');
    const storeRow = db.prepare("SELECT id FROM stores WHERE name = 'TestSepaUnit Rosario'").get();
    assert.ok(storeRow, 'Must register canonical store');
    const priceRow = db.prepare('SELECT price, source_type, is_fallback FROM prices WHERE store_id = ?').get(storeRow.id);
    assert.equal(priceRow.price, 4850, 'Must pick promo price $4850 over $5100/$5250');
    assert.equal(priceRow.source_type, 'sepa');
    assert.equal(priceRow.is_fallback, 0);
  } finally {
    // Clean up temporary test store & prices so production SQLite stays pristine
    db.prepare("DELETE FROM stores WHERE name = 'TestSepaUnit Rosario'").run();
  }
});

// ==================== 9. WOOCOMMERCE STORE API ADAPTER ====================
test('woocommerceAdapter: parses minor-unit ARS prices, promos, HTML entities, SKU EANs, and skips zero-price items', () => {
  const {
    parseWooCommerceProduct,
    decodeHtmlEntities,
  } = require('../adapters/woocommerceAdapter');

  assert.equal(decodeHtmlEntities('Yerba &amp; T&#233; &#8211; 500g'), 'Yerba & Té – 500g');

  const store = {
    id: 99,
    name: 'Almacén Saludable Rosario',
    type: 'supermercado',
    zone: 'Rosario (Salta 2055 · Dietética y Almacén)',
    base_url: 'https://almacensaludablerosario.com',
    adapter_type: 'woocommerce_api',
  };

  const parsed = parseWooCommerceProduct(
    {
      name: 'Aceite de Girasol &amp; Oliva 500 ml',
      sku: '7791234567890',
      permalink: 'https://almacensaludablerosario.com/producto/aceite-500ml/',
      is_in_stock: true,
      on_sale: true,
      prices: {
        price: '325200',
        regular_price: '406500',
        currency_minor_unit: 2,
      },
      images: [{ src: 'https://almacensaludablerosario.com/img/aceite.jpg' }],
      brands: [{ name: 'Menoyo' }],
    },
    store
  );

  assert.ok(parsed);
  assert.equal(parsed.price, 3252);
  assert.equal(parsed.unit_value, 500);
  assert.equal(parsed.unit_type, 'ml');
  assert.equal(parsed.unit_price, 6504);
  assert.equal(parsed.ean, '7791234567890');
  assert.equal(parsed.brand, 'Menoyo');
  assert.equal(parsed.promo_text, '20% OFF');
  assert.equal(parsed.in_stock, true);
  assert.equal(parsed.is_fallback, false);
  assert.equal(parsed.adapter_type, 'woocommerce_api');

  // Variable product with minor_unit 0 and price_range fallback
  const variableParsed = parseWooCommerceProduct(
    {
      name: 'Malbec Reserva 750ml',
      sku: 'VIN-001',
      is_in_stock: true,
      prices: {
        price: '0',
        price_range: { min_amount: '17900' },
        currency_minor_unit: 0,
      },
    },
    store
  );
  assert.ok(variableParsed);
  assert.equal(variableParsed.price, 17900);
  assert.equal(variableParsed.ean, null);

  // Zero-price wholesale/quote-only item must be excluded cleanly
  const skipped = parseWooCommerceProduct(
    {
      name: 'Producto sin precio público',
      prices: { price: '0', currency_minor_unit: 2 },
    },
    store
  );
  assert.equal(skipped, null);
});

// ==================== 10. IN-STORE EAN BARCODE LOOKUP SERVICE ====================
test('eanLookupService: builds clean Rosario search keywords, guards variants, and computes in-store verdict', () => {
  const {
    buildSearchKeywordFromProduct,
    buildCurrentStoreSummary,
    isCompatiblePhase2Candidate,
  } = require('../services/eanLookupService');

  const kw = buildSearchKeywordFromProduct('Yerba Mate Playadito Suave con Palo 1 Kg', 'Playadito', 1, 'kg');
  assert.ok(kw.includes('playadito'), `Expected brand in keyword, got: ${kw}`);
  assert.ok(kw.includes('1 kg'), `Expected measure in keyword, got: ${kw}`);

  const product = {
    ean: '7793704000928',
    display_name: 'Yerba Mate Playadito Suave 1 kg',
    offers: [
      { store_name: 'Carrefour Rosario', price: 4500, is_best_price: true, is_outlier: false },
      { store_name: 'La Gallega', price: 4950, is_best_price: false, is_outlier: false },
      { store_name: 'Disco Rosario', price: 5200, is_best_price: false, is_outlier: false },
    ],
  };

  const atGallega = buildCurrentStoreSummary(product, 'La Gallega');
  assert.equal(atGallega.verdict, 'cheaper_elsewhere');
  assert.equal(atGallega.offer.price, 4950);
  assert.equal(atGallega.cheaper_stores.length, 1);
  assert.equal(atGallega.cheaper_stores[0].store_name, 'Carrefour Rosario');
  assert.equal(atGallega.cheaper_stores[0].diff_amount, 450);

  const atCarrefour = buildCurrentStoreSummary(product, 'Carrefour Rosario');
  assert.equal(atCarrefour.verdict, 'best');
  assert.equal(atCarrefour.cheaper_stores.length, 0);

  const atUnlisted = buildCurrentStoreSummary(product, 'La Reina');
  assert.equal(atUnlisted.verdict, 'not_listed');
  assert.equal(atUnlisted.offer, null);

  // Phase 2 candidate guardrails
  const anchor = {
    raw_name: 'Gaseosa Coca Cola Original 2.25 L',
    normalized_name: 'gaseosa coca cola original 2.25 l',
    brand: 'Coca Cola',
    unit_value: 2.25,
    unit_type: 'l',
  };
  assert.equal(
    isCompatiblePhase2Candidate(
      { ean: null, raw_name: 'Coca Cola Original 2.25L', normalized_name: 'coca cola original 2.25l', brand: 'Coca Cola', unit_value: 2250, unit_type: 'ml' },
      anchor,
      '7790895000997'
    ),
    true,
    'Same brand, 2250ml == 2.25L, same variant must match'
  );
  assert.equal(
    isCompatiblePhase2Candidate(
      { ean: null, raw_name: 'Coca Cola Sin Azucar 2.25L', normalized_name: 'coca cola sin azucar 2.25l', brand: 'Coca Cola', unit_value: 2.25, unit_type: 'l' },
      anchor,
      '7790895000997'
    ),
    false,
    'Sin Azúcar must NOT merge with Original'
  );
  assert.equal(
    isCompatiblePhase2Candidate(
      { ean: '7790895009999', raw_name: 'Coca Cola Original 2.25L', normalized_name: 'coca cola original 2.25l', brand: 'Coca Cola', unit_value: 2.25, unit_type: 'l' },
      anchor,
      '7790895000997'
    ),
    false,
    'Different EAN must NEVER merge'
  );
});

// ==================== 11. TIENDANUBE SSR ADAPTER ====================
test('tiendanubeAdapter: parses ARS prices skipping hidden $0 siblings, computes compare % OFF, resolves lazy images and stock', () => {
  const { parseTiendanubeHtml } = require('../adapters/tiendanubeAdapter');

  const store = {
    id: 120,
    name: 'Dietética Callao Rosario',
    type: 'supermercado',
    zone: 'Rosario (Av. Callao · Dietética y Almacén)',
    base_url: 'https://dieteticacallao.com.ar',
    adapter_type: 'tiendanube_html',
  };

  const sampleHtml = `
    <div class="js-item-product" data-product-id="1">
      <a class="item-link" href="/productos/yerba-kalena-500g/">
        <img data-src="//dcdn.mitiendanube.com/stores/1/yerba.jpg" alt="Yerba" />
      </a>
      <div class="js-item-name">Yerba Mate Kalena 500g</div>
      <div class="js-compare-price-display">$8.000,00</div>
      <div class="js-price-display">$0\n $6.400,00</div>
    </div>
    <div class="js-item-product" data-product-id="2">
      <a class="item-link" href="/productos/cafe-torrado-1kg/">
        <img src="https://cafemagin.com.ar/img/cafe.png" />
      </a>
      <div class="js-item-name">Café Torrado Molido 1 kg</div>
      <div class="js-price-display" data-product-price="3435000">$34.350,00</div>
      <span class="js-stock-label-empty">Sin stock</span>
    </div>
    <div class="js-item-product" data-product-id="3">
      <div class="js-item-name">Producto sin precio</div>
      <div class="js-price-display">$0</div>
    </div>
  `;

  const items = parseTiendanubeHtml(sampleHtml, store, 10);
  assert.equal(items.length, 2, 'Must parse 2 valid priced items and skip $0-only item');

  assert.equal(items[0].price, 6400);
  assert.equal(items[0].unit_value, 500);
  assert.equal(items[0].unit_type, 'g');
  assert.equal(items[0].unit_price, 12800);
  assert.equal(items[0].promo_text, '20% OFF');
  assert.equal(items[0].image_url, 'https://dcdn.mitiendanube.com/stores/1/yerba.jpg');
  assert.equal(items[0].product_url, 'https://dieteticacallao.com.ar/productos/yerba-kalena-500g/');
  assert.equal(items[0].in_stock, true);
  assert.equal(items[0].adapter_type, 'tiendanube_html');

  assert.equal(items[1].price, 34350);
  assert.equal(items[1].in_stock, false);
});

// ==================== 12. CAFFERATA PRERENDERED CATALOG ADAPTER ====================
test('cafferataAdapter: parses unit prices, volume discount tiers, and filters queries accurately', () => {
  const { parseCafferataHtml, filterCatalogItems } = require('../adapters/cafferataAdapter');

  const store = {
    id: 140,
    name: 'Golosinas Cafferata Rosario',
    type: 'mayorista',
    zone: 'Rosario (Golosinas y Almacén Mayorista)',
    base_url: 'https://cafferata-cart-flow.lovable.app',
    adapter_type: 'cafferata_html',
  };

  const sampleHtml = `
    <article class="group flex flex-col overflow-hidden rounded-2xl border">
      <div class="relative"><span class="bg-gold">Oferta</span></div>
      <div class="flex flex-1 flex-col gap-2 p-3">
        <p class="text-[11px] uppercase">Galletitas</p>
        <h3>Saboreoh! Chocolate x160g</h3>
        <div class="mt-auto">
          <p class="font-display text-2xl font-bold text-primary">$1.500<span>por unidad</span></p>
          <p class="text-success">Desde 3u: $1.000 c/u</p>
        </div>
      </div>
    </article>
    <article class="group flex flex-col overflow-hidden rounded-2xl border">
      <div class="flex flex-1 flex-col gap-2 p-3">
        <p class="text-[11px] uppercase">Café, Té y Mate</p>
        <h3>Té Virgin Island (x25)</h3>
        <div class="mt-auto">
          <p class="font-display text-2xl font-bold text-primary">$3.000<span>por unidad</span></p>
          <p class="text-success">Desde 2u: $2.100 c/u</p>
        </div>
      </div>
    </article>
  `;

  const parsed = parseCafferataHtml(sampleHtml, store);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].price, 1500);
  assert.equal(parsed[0].unit_value, 160);
  assert.equal(parsed[0].unit_type, 'g');
  assert.ok(parsed[0].promo_text.includes('Desde 3u: $1.000 c/u'));
  assert.equal(parsed[0].adapter_type, 'cafferata_html');

  const filtered = filterCatalogItems(parsed, 'galletitas chocolate', 10);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].raw_name, 'Saboreoh! Chocolate x160g');
});

// ==================== 13. SEPA OFFICIAL PRE-REGISTERED CHAINS ====================
test('sepaOfficial: pre-registers La Anónima Rosario & Coto Rosario with legal SEPA metadata and fixed chain URLs', () => {
  const { getStoreByName } = require('../db/database');
  const { CHAIN_NAME_MAP } = require('../services/sepaService');
  const { getSourcesLegalReport } = require('../services/sourcesLegalService');

  const anonima = getStoreByName('La Anónima Rosario');
  const coto = getStoreByName('Coto Rosario');
  assert.ok(anonima, 'La Anónima Rosario must be pre-registered');
  assert.ok(coto, 'Coto Rosario must be pre-registered');
  assert.equal(anonima.adapter_type, 'sepa_official');
  assert.equal(coto.adapter_type, 'sepa_official');

  const libertadRule = CHAIN_NAME_MAP.find((r) => r.name === 'Hiper Libertad Rosario');
  const discoRule = CHAIN_NAME_MAP.find((r) => r.name === 'Disco Rosario');
  const cotoRule = CHAIN_NAME_MAP.find((r) => r.name === 'Coto Rosario');
  assert.equal(libertadRule.url, 'https://www.hiperlibertad.com.ar');
  assert.equal(discoRule.url, 'https://www.disco.com.ar');
  assert.equal(cotoRule.url, 'https://www.cotodigital.com.ar');

  const report = getSourcesLegalReport();
  const anonimaSrc = report.sources.find((s) => s.name === 'La Anónima Rosario');
  const cotoSrc = report.sources.find((s) => s.name === 'Coto Rosario');
  assert.equal(anonimaSrc.access_status, 'sepa_official');
  assert.equal(cotoSrc.access_status, 'sepa_official');
  assert.equal(anonimaSrc.risk_level, 'bajo');
  assert.equal(cotoSrc.risk_level, 'bajo');
});

// ==================== 14. STREAMING MASTER SEPA ZIP PARSER ====================
test('sepaService: streamProcessSepaMasterZip parses nested inner zips incrementally across arbitrary chunk splits', async () => {
  const { Readable } = require('node:stream');
  const { streamProcessSepaMasterZip } = require('../services/sepaService');

  // Helper to construct a valid stored (method=0) ZIP buffer from { name, data } entries
  function makeStoredZip(files) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const f of files) {
      const nameBuf = Buffer.from(f.name, 'utf8');
      const dataBuf = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(0, 6);
      lh.writeUInt16LE(0, 8);
      lh.writeUInt32LE(dataBuf.length, 18);
      lh.writeUInt32LE(dataBuf.length, 22);
      lh.writeUInt16LE(nameBuf.length, 26);
      lh.writeUInt16LE(0, 28);
      locals.push(lh, nameBuf, dataBuf);

      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0);
      ch.writeUInt16LE(20, 4);
      ch.writeUInt16LE(20, 6);
      ch.writeUInt16LE(0, 8);
      ch.writeUInt16LE(0, 10);
      ch.writeUInt32LE(dataBuf.length, 20);
      ch.writeUInt32LE(dataBuf.length, 24);
      ch.writeUInt16LE(nameBuf.length, 28);
      ch.writeUInt32LE(offset, 42);
      centrals.push(ch, nameBuf);
      offset += 30 + nameBuf.length + dataBuf.length;
    }
    const cdBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cdBuf, eocd]);
  }

  const innerBsAs = makeStoredZip([
    { name: 'comercio.csv', data: 'id_comercio|id_bandera|comercio_bandera_nombre|comercio_razon_social|comercio_bandera_url\n99|1|Cadena Sur|Cadena Sur SA|https://example.com\n' },
    { name: 'sucursales.csv', data: 'id_comercio|id_bandera|id_sucursal|sucursales_provincia|sucursales_localidad|sucursales_barrio\n99|1|1|AR-B|La Plata|Centro\n' },
    { name: 'productos.csv', data: 'id_comercio|id_bandera|id_sucursal|id_producto|productos_ean|productos_descripcion|productos_precio_lista\n99|1|1|7799999000001|1|Producto Solo BsAs 1kg|999\n' },
  ]);

  const { db } = require('../db/database');
  const innerRosario = makeStoredZip([
    { name: 'comercio.csv', data: 'id_comercio|id_bandera|comercio_bandera_nombre|comercio_razon_social|comercio_bandera_url\n88|1|TestStreamSepa|Test Stream SA|https://example.com\n' },
    { name: 'sucursales.csv', data: 'id_comercio|id_bandera|id_sucursal|sucursales_provincia|sucursales_localidad|sucursales_barrio\n88|1|101|AR-S|Rosario|Centro\n' },
    { name: 'productos.csv', data: 'id_comercio|id_bandera|id_sucursal|id_producto|productos_ean|productos_descripcion|productos_marca|productos_precio_lista\n88|1|101|7793704000928|1|Yerba Mate Playadito Suave 1kg|Playadito|4590\n' },
  ]);

  const masterZip = makeStoredZip([
    { name: '2026-12-13/', data: Buffer.alloc(0) },
    { name: '2026-12-13/chain_bsas.zip', data: innerBsAs },
    { name: '2026-12-13/chain_rosario.zip', data: innerRosario },
  ]);

  // Slice into tiny 23-byte chunks to stress header/meta/body splits
  const chunks = [];
  for (let i = 0; i < masterZip.length; i += 23) {
    chunks.push(masterZip.subarray(i, i + 23));
  }

  let scanned = 0;
  let rosarioChains = 0;
  try {
    const res = await streamProcessSepaMasterZip(Readable.from(chunks), {
      onChainProgress: ({ scannedDelta, rosarioFoundDelta }) => {
        scanned += scannedDelta;
        rosarioChains += rosarioFoundDelta;
      },
    });

    assert.equal(scanned, 2, 'Must scan both inner chain zips');
    assert.equal(rosarioChains, 1, 'Must skip BsAs and import only Rosario chain');
    assert.equal(res.productsImported, 1);
    assert.equal(res.chainsImported[0].store_name, 'TestStreamSepa Rosario');
  } finally {
    db.prepare("DELETE FROM stores WHERE name = 'TestStreamSepa Rosario'").run();
  }
});

// ==================== 15. PADANO / PEDIX / VINTAGE PUBLIC CATALOG ADAPTERS & 59 STORES ====================
test('publicCatalogAdapter: parses Padano, Pedix (skipping shipping) and Vintage JSON-LD/HTML + registers all 59 Rosario stores', () => {
  const {
    parsePadanoHtml,
    parsePedixHtml,
    parseVintageHtml,
    filterCatalogItems,
  } = require('../adapters/publicCatalogAdapter');
  const { getAllStores, getStoreByName } = require('../db/database');
  const { getSourcesLegalReport } = require('../services/sourcesLegalService');

  const padanoStore = {
    id: 201,
    name: 'Comercial Padano',
    type: 'mayorista',
    zone: 'Rosario',
    base_url: 'https://www.padano.com.ar',
    adapter_type: 'padano_html',
  };
  const padHtml = `
    <div class="break-inside-avoid mb-1.5">
      <a href="/catalogo/cordero-con-piel-de-lobo-syrah-750ml-08866">Cordero con Piel de Lobo Syrah 750ML · $ 5.180</a>
    </div>
    <div class="break-inside-avoid mb-1.5">
      <a href="/catalogo/huarpe-espumante-750ml-08869">Huarpe Espumante Extra Brut 750ML · $ 8.484,85</a>
    </div>
  `;
  const padItems = parsePadanoHtml(padHtml, padanoStore);
  assert.equal(padItems.length, 2);
  assert.equal(padItems[0].price, 5180);
  assert.equal(padItems[0].product_url, 'https://www.padano.com.ar/catalogo/cordero-con-piel-de-lobo-syrah-750ml-08866');
  assert.equal(padItems[1].price, 8484.85);

  const pedixStore = {
    id: 202,
    name: 'Mayorista Mendoza',
    type: 'mayorista',
    zone: 'Villa Gobernador Gálvez',
    base_url: 'https://tiendas.pedix.app/comercio/mayoristamendoza/',
    adapter_type: 'pedix_html',
  };
  const pedHtml = `
    <div class="comercio__envio"><span class="comercio__envio-dato">Envío $7.000</span></div>
    <div class="comercio__producto">
      <a href="/comercio/mayoristamendoza/producto/aceite-natura-15">
        <h3 class="comercio__producto-nombre">Aceite Girasol Natura 1.5L</h3>
        <span class="comercio__producto-precio">$3.500</span>
      </a>
    </div>
  `;
  const pedItems = parsePedixHtml(pedHtml, pedixStore);
  assert.equal(pedItems.length, 1);
  assert.equal(pedItems[0].price, 3500);
  assert.equal(pedItems[0].unit_value, 1.5);
  assert.equal(pedItems[0].unit_type, 'l');

  const vintageStore = {
    id: 203,
    name: 'Vintage Vinoteca',
    type: 'supermercado',
    zone: 'Rosario',
    base_url: 'https://vintagevinoteca.com.ar',
    adapter_type: 'vintage_html',
  };
  const vinHtml = `
    <script type="application/ld+json">
      {"@type":"Product","name":"Catena Zapata Malbec 750ml","offers":{"price":"195000","availability":"InStock"},"url":"/catena-malbec"}
    </script>
  `;
  const vinItems = parseVintageHtml(vinHtml, vintageStore);
  assert.equal(vinItems.length, 1);
  assert.equal(vinItems[0].price, 195000);
  assert.equal(filterCatalogItems(padItems, 'syrah', 5).length, 1);

  const allStores = getAllStores();
  assert.ok(allStores.length >= 59, `Expected >= 59 stores, got ${allStores.length}`);
  assert.equal(getStoreByName('Distribuidora Pop').adapter_type, 'woocommerce_api');
  assert.equal(getStoreByName('Vinoteca Grado 14').adapter_type, 'tiendanube_html');
  assert.equal(getStoreByName('Lo de Granado').adapter_type, 'tiendanube_html');
  assert.equal(getStoreByName('Comercial Padano').adapter_type, 'padano_html');
  assert.equal(getStoreByName('Mayorista Mendoza').adapter_type, 'pedix_html');
  assert.equal(getStoreByName('Vintage Vinoteca').adapter_type, 'vintage_html');
  assert.equal(getStoreByName('DR Distribuciones Rosario').adapter_type, 'distributor_file');

  const legal = getSourcesLegalReport();
  const padSrc = legal.sources.find((s) => s.name === 'Comercial Padano');
  const pedSrc = legal.sources.find((s) => s.name === 'Mayorista Mendoza');
  assert.equal(padSrc.access_status, 'live_public');
  assert.equal(pedSrc.access_status, 'live_public');
});
