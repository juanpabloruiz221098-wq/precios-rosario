const { searchLiveAndCache } = require('./cacheService');
const { saveBasketSnapshot, getLatestBasketSnapshots } = require('../db/database');

const BASKET_ITEMS = [
  { key: 'yerba_playadito_1kg', label: 'Yerba Mate Playadito 1kg', query: 'playadito 1kg', preferredEan: '7793704000928' },
  { key: 'aceite_natura_900', label: 'Aceite Girasol Natura 900ml', query: 'aceite natura 900', preferredEan: '7790272001005' },
  { key: 'fideos_matarazzo_500', label: 'Fideos Matarazzo 500g', query: 'fideos matarazzo 500', preferredEan: '7790070336316' },
  { key: 'coca_cola_225', label: 'Coca Cola Original 2.25L', query: 'coca cola 2.25', preferredEan: '7790895000997' },
  { key: 'leche_serenisima_1l', label: 'Leche La Serenísima 1L', query: 'leche serenisima 1l', preferredEan: null },
  { key: 'arroz_gallo_1kg', label: 'Arroz Gallo Oro 1kg', query: 'arroz gallo oro 1kg', preferredEan: null },
  { key: 'azucar_ledesma_1kg', label: 'Azúcar Ledesma 1kg', query: 'azucar ledesma 1kg', preferredEan: null },
  { key: 'harina_pureza_1kg', label: 'Harina Pureza 0000 1kg', query: 'harina pureza 0000', preferredEan: null },
  { key: 'pure_tomate_arcor', label: 'Puré de Tomate Arcor 520g', query: 'pure de tomate arcor', preferredEan: null },
  { key: 'cerveza_quilmes_473', label: 'Cerveza Quilmes Lata 473ml', query: 'cerveza quilmes 473', preferredEan: '7792798012923' },
  { key: 'cafe_nescafe_dolca', label: 'Café Nescafé Dolca 170g', query: 'nescafe dolca 170', preferredEan: null },
  { key: 'papel_higienol', label: 'Papel Higiénico Higienol', query: 'papel higienico higienol', preferredEan: null },
];

const DAILY_INTERVAL_MS = 24 * 60 * 60 * 1000;

let isRunning = false;
let lastRunError = null;
let scheduledTimer = null;

async function runRosarioBasketSnapshot({ forceRefresh = false } = {}) {
  if (isRunning) {
    return { running: true, message: 'Actualización de Canasta Básica Rosarina ya en curso.' };
  }

  isRunning = true;
  lastRunError = null;
  const startedAt = Date.now();
  console.log('[BASKET-JOB] Iniciando relevamiento diario de Canasta Básica Rosarina...');

  try {
    const basketResults = [];

    // Run sequentially (1 item at a time with gentle spacing) so background cron never floods proxies or trips circuits
    for (let i = 0; i < BASKET_ITEMS.length; i += 1) {
      const meta = BASKET_ITEMS[i];
      if (i > 0) {
        await new Promise((r) => setTimeout(r, 600));
      }
      const settled = await Promise.allSettled([
        searchLiveAndCache(meta.query, { forceRefresh }),
      ]);
      const res = settled[0];
      if (res.status !== 'fulfilled' || !res.value?.results?.length) continue;

      const candidates = res.value.results;
      const picked =
        (meta.preferredEan && candidates.find((c) => c.ean === meta.preferredEan)) ||
        candidates[0];

      if (!picked || !picked.best_price) continue;

      const realisticOffers = (picked.offers || []).filter(
        (o) => o.in_stock && !o.is_outlier && o.price > 0
      );
      const avgPrice = realisticOffers.length
        ? Number(
            (
              realisticOffers.reduce((acc, o) => acc + o.price, 0) /
              realisticOffers.length
            ).toFixed(2)
          )
        : picked.best_price;

      basketResults.push({
        key: meta.key,
        label: meta.label,
        query: meta.query,
        product_id: picked.id,
        ean: picked.ean,
        display_name: picked.display_name,
        measure_label: picked.measure_label,
        image_url: picked.image_url,
        best_price: picked.best_price,
        best_store_name: picked.best_store_name,
        avg_price: avgPrice,
        max_price: picked.max_price,
        savings_pct: picked.savings_pct,
        stores_count: realisticOffers.length || (picked.offers || []).length,
        product_snapshot: picked,
      });
    }

    const totalBest = Number(
      basketResults.reduce((acc, it) => acc + it.best_price, 0).toFixed(2)
    );
    const totalAvg = Number(
      basketResults.reduce((acc, it) => acc + it.avg_price, 0).toFixed(2)
    );

    const snapshot = saveBasketSnapshot({
      total_best: totalBest,
      total_avg: totalAvg,
      items: basketResults,
    });

    console.log(
      `[BASKET-JOB] Canasta Básica Rosarina guardada (${basketResults.length}/${BASKET_ITEMS.length} productos, Mejor: $${Math.round(
        totalBest
      )}, Promedio: $${Math.round(totalAvg)}) en ${Date.now() - startedAt}ms.`
    );

    return { running: false, snapshot };
  } catch (err) {
    lastRunError = err.message;
    console.error('[BASKET-JOB] Error:', err.message);
    throw err;
  } finally {
    isRunning = false;
  }
}

function getRosarioBasketReport() {
  const snapshots = getLatestBasketSnapshots(14);
  const latest = snapshots[0] || null;
  const previous = snapshots[1] || null;

  let inflationPct = null;
  let inflationDelta = null;
  if (latest && previous && previous.total_avg > 0) {
    inflationDelta = Number((latest.total_avg - previous.total_avg).toFixed(2));
    inflationPct = Number(((inflationDelta / previous.total_avg) * 100).toFixed(2));
  }

  return {
    running: isRunning,
    last_error: lastRunError,
    catalog_size: BASKET_ITEMS.length,
    latest,
    previous_recorded_at: previous ? previous.recorded_at : null,
    inflation_delta: inflationDelta,
    inflation_pct: inflationPct,
    history: snapshots
      .slice()
      .reverse()
      .map((s) => ({
        recorded_at: s.recorded_at,
        total_best: s.total_best,
        total_avg: s.total_avg,
        items_count: s.items_count,
      })),
  };
}

function startDailyBasketScheduler() {
  if (scheduledTimer) return;

  // Schedule daily snapshot (every 24h) while server runs
  scheduledTimer = setInterval(() => {
    runRosarioBasketSnapshot({ forceRefresh: true }).catch(() => {});
  }, DAILY_INTERVAL_MS);

  if (typeof scheduledTimer.unref === 'function') {
    scheduledTimer.unref();
  }

  // If no snapshot exists yet (or latest is >24h old), warm it gently 8s after boot
  const snapshots = getLatestBasketSnapshots(1);
  const needsInitialWarm =
    !snapshots.length ||
    Date.now() - new Date(snapshots[0].recorded_at).getTime() >= DAILY_INTERVAL_MS;

  if (needsInitialWarm) {
    const initialTimer = setTimeout(() => {
      runRosarioBasketSnapshot({ forceRefresh: false }).catch(() => {});
    }, 45000);
    if (typeof initialTimer.unref === 'function') initialTimer.unref();
  }
}

module.exports = {
  BASKET_ITEMS,
  runRosarioBasketSnapshot,
  getRosarioBasketReport,
  startDailyBasketScheduler,
};
