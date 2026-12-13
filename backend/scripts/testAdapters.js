const { getAllStores } = require('../db/database');
const { searchVtexStore } = require('../adapters/vtexAdapter');
const { searchRosarioHtmlStore } = require('../adapters/rosarioHtmlAdapter');
const { searchTynaStore } = require('../adapters/tynaAdapter');
const { searchWooCommerceStore } = require('../adapters/woocommerceAdapter');
const { searchTiendanubeStore } = require('../adapters/tiendanubeAdapter');
const { searchCafferataStore } = require('../adapters/cafferataAdapter');
const {
  loadDemoDistributorIfEmpty,
  searchDistributors,
} = require('../adapters/distributorExcelAdapter');
const { matchAndGroupProducts } = require('../services/matcher');

async function runDiagnostics() {
  const query = process.argv[2] || 'playadito';
  console.log(`\n=============================================================`);
  console.log(`  TEST DE ADAPTADORES EN VIVO - PRECIOS ROSARIO`);
  console.log(`  Query: "${query}"`);
  console.log(`=============================================================\n`);

  loadDemoDistributorIfEmpty();

  const stores = getAllStores();
  const vtexStores = stores.filter((s) => s.adapter_type === 'vtex');
  const htmlStores = stores.filter((s) => s.adapter_type === 'rosario_html');
  const tynaStores = stores.filter((s) => s.adapter_type === 'tyna_api');
  const wcStores = stores.filter((s) => s.adapter_type === 'woocommerce_api');
  const tnStores = stores.filter((s) => s.adapter_type === 'tiendanube_html');
  const cafStores = stores.filter((s) => s.adapter_type === 'cafferata_html');

  const tasks = [
    ...vtexStores.map((s) => searchVtexStore(s, query, { limit: 15, allowFallback: true })),
    ...htmlStores.map((s) => searchRosarioHtmlStore(s, query, { limit: 15, allowFallback: true })),
    ...tynaStores.map((s) => searchTynaStore(s, query, { limit: 15, allowFallback: true })),
    ...wcStores.map((s) => searchWooCommerceStore(s, query, { limit: 15 })),
    ...tnStores.map((s) => searchTiendanubeStore(s, query, { limit: 15 })),
    ...cafStores.map((s) => searchCafferataStore(s, query, { limit: 15 })),
    Promise.resolve(searchDistributors(query)),
  ];

  const settled = await Promise.allSettled(tasks);
  const allItems = [];

  for (const res of settled) {
    if (res.status === 'fulfilled') {
      const { items, status } = res.value;
      allItems.push(...items);
      const badge = status.is_fallback ? 'FALLBACK' : status.status.toUpperCase();
      console.log(
        `[${badge.padEnd(8)}] ${status.store_name.padEnd(26)} | ${String(items.length).padStart(
          2
        )} items | ${String(status.elapsed_ms || 0).padStart(4)}ms | ${status.message}`
      );
      if (items[0]) {
        const s = items[0];
        console.log(
          `           ↳ Ej: "${s.raw_name}" | $${s.price} (${s.unit_price} ${s.unit_price_label}) | EAN: ${
            s.ean || 'SIN EAN (Fuse.js)'
          } | Promo: ${s.promo_text || '-'}`
        );
      }
    } else {
      console.log(`[ERROR   ] Fallo inesperado:`, res.reason);
    }
  }

  const grouped = matchAndGroupProducts(allItems);
  const multiStore = grouped.filter((g) => g.offers.length > 1);

  console.log(`\n-------------------------------------------------------------`);
  console.log(
    `RESUMEN DE CRUCE: ${allItems.length} ofertas -> ${grouped.length} productos únicos (${multiStore.length} comparables en 2+ comercios)`
  );
  console.log(`-------------------------------------------------------------\n`);

  multiStore.slice(0, 5).forEach((g, idx) => {
    console.log(
      `${idx + 1}. ${g.display_name} [${g.measure_label}] (EAN: ${g.ean || 'fuzzy'} | Match: ${g.match_methods.join(
        '+'
      )})`
    );
    console.log(
      `   Mejor precio: $${g.best_price} en ${g.best_store_name} | Ahorro hasta $${g.savings_amount} (${g.savings_pct}%)`
    );
    g.offers.forEach((o) => {
      const tag = o.is_best_price ? '★ MEJOR' : '       ';
      const fb = o.is_fallback ? ' [respaldo]' : ' [en vivo]';
      console.log(
        `   ${tag} | ${o.store_name.padEnd(24)} (${o.store_type.padEnd(13)}) | $${String(
          o.price
        ).padStart(7)} | ${o.unit_price ? `$${o.unit_price} ${o.unit_price_label}` : '-'}${fb} ${
          o.promo_text ? `| ${o.promo_text}` : ''
        }`
      );
    });
    console.log('');
  });
}

runDiagnostics().catch((err) => {
  console.error(err);
  process.exit(1);
});
