const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const os = require('os');

const {
  getAllStores,
  getDistributorStats,
  getProductPriceHistory,
  getAllBankPromos,
  upsertBankPromo,
  deleteBankPromo,
  resetDefaultBankPromos,
  getAllSavedLists,
  getSavedListById,
  upsertSavedList,
  deleteSavedList,
  autocompleteProducts,
  getAppliedMigrations,
} = require('./db/database');
const {
  searchLiveAndCache,
  searchLiveStreaming,
  clearSearchCache,
} = require('./services/cacheService');
const { lookupProductByEan } = require('./services/eanLookupService');
const { getMetricsSnapshot, resetAllCircuits } = require('./services/circuitBreaker');
const {
  securityHeadersMiddleware,
  responseCompressionMiddleware,
  createRateLimiter,
  usingPackages,
} = require('./middleware/security');
const {
  runRosarioBasketSnapshot,
  getRosarioBasketReport,
  startDailyBasketScheduler,
} = require('./services/basketJobService');
const {
  importRosarioButchery,
  getButcheryCatalog,
} = require('./services/butcheryService');
const {
  getSourcesLegalReport,
  getLatestDbPriceTimestamp,
} = require('./services/sourcesLegalService');
const {
  getSepaStatus,
  startOfficialSepaSync,
  cancelSepaSync,
  importSepaFileFromPath,
} = require('./services/sepaService');
const {
  buildStandaloneHtml,
  OUTPUT_HTML_PATH,
  PUBLIC_DIR,
  PUBLIC_INDEX_PATH,
} = require('./scripts/buildStandaloneHtml');
const {
  importDistributorFile,
  loadDemoDistributorIfEmpty,
  loadDemoDistributorForStore,
  DEMO_CSV_PATH,
} = require('./adapters/distributorExcelAdapter');

const app = express();
const PORT = process.env.PORT || 3001;

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(securityHeadersMiddleware());
app.use(responseCompressionMiddleware());
const corsOptions = {
  origin: true,
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Accept', 'Cache-Control'],
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(express.json({ limit: '512kb' }));

const expensiveSearchLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 25,
  message: 'Límite de búsquedas en vivo por minuto alcanzado. Esperá unos segundos.',
});
const heavyWriteLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 10,
  message: 'Demasiadas operaciones pesadas seguidas. Esperá un momento.',
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (['.xlsx', '.xls', '.csv'].includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Formato no soportado. Subí un archivo .xlsx, .xls o .csv'));
    }
  },
});

const sepaUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, os.tmpdir()),
    filename: (_req, file, cb) =>
      cb(null, `sepa_up_${Date.now()}_${path.basename(file.originalname || 'sepa.zip').replace(/[^a-zA-Z0-9._-]/g, '_')}`),
  }),
  limits: { fileSize: 450 * 1024 * 1024 }, // Up to 450 MB official SEPA daily ZIP streamed to disk
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (['.zip', '.csv'].includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Formato no soportado para SEPA. Subí un archivo .zip o .csv oficial.'));
    }
  },
});

// Seed demo Rosario distributor CSV on first boot so users can test immediately
try {
  const seeded = loadDemoDistributorIfEmpty();
  if (seeded) {
    console.log(
      `[BOOT] Lista demo cargada en "${seeded.store.name}" (${seeded.imported_count} productos).`
    );
  }
} catch (err) {
  console.warn('[BOOT] No se pudo precargar la lista demo:', err.message);
}

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.json({
    ok: true,
    city: 'Rosario, Santa Fe',
    stores_count: getAllStores().length,
    migrations_applied: getAppliedMigrations().length,
    security_middleware: usingPackages,
    last_db_price_update: getLatestDbPriceTimestamp(),
    uptime_sec: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/metrics', (_req, res) => {
  res.json({
    ...getMetricsSnapshot(),
    migrations: getAppliedMigrations(),
    uptime_sec: Math.round(process.uptime()),
  });
});

app.post('/api/metrics/reset-circuits', (_req, res) => {
  resetAllCircuits();
  res.json({
    ok: true,
    message: 'Todos los circuitos fueron reseteados a CLOSED.',
    metrics: getMetricsSnapshot(),
  });
});

app.get('/api/autocomplete', (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Number(req.query.limit || 8);
  if (q.length < 2) {
    return res.json({ query: q, suggestions: [] });
  }
  const suggestions = autocompleteProducts(q, limit);
  return res.json({ query: q, suggestions });
});

app.get('/api/stores', (_req, res) => {
  res.json({
    stores: getAllStores(),
    distributors: getDistributorStats(),
  });
});

app.get(
  '/api/search',
  (req, res, next) => {
    const isRefresh = req.query.refresh === 'true' || req.query.refresh === '1';
    return isRefresh ? expensiveSearchLimiter(req, res, next) : next();
  },
  async (req, res) => {
    const q = String(req.query.q || '').trim();
    const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1';

    if (q.length < 2) {
      return res.status(400).json({
        error: 'Ingresá al menos 2 caracteres para buscar productos en Rosario.',
      });
    }

    try {
      const payload = await searchLiveAndCache(q, { forceRefresh });
      return res.json(payload);
    } catch (err) {
      console.error('[API /api/search] Error inesperado:', err);
      return res.status(500).json({
        error: 'Ocurrió un error al consultar los comercios de Rosario.',
        details: err.message,
      });
    }
  }
);

app.get('/api/search/stream', expensiveSearchLimiter, async (req, res) => {
  const q = String(req.query.q || '').trim();
  const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1';

  if (q.length < 2) {
    return res.status(400).json({
      error: 'Ingresá al menos 2 caracteres para buscar productos en Rosario.',
    });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.setTimeout === 'function') res.setTimeout(0);
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  // Immediate SSE comment flush + periodic heartbeat keep Render/Cloudflare HTTPS proxies streaming live
  res.write(': connected\n\n');

  let closed = false;
  const keepAliveTimer = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(': ping\n\n');
    }
  }, 12000);
  if (typeof keepAliveTimer.unref === 'function') keepAliveTimer.unref();

  req.on('close', () => {
    closed = true;
    clearInterval(keepAliveTimer);
  });

  const sendEvent = (eventName, data) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${eventName}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  try {
    await searchLiveStreaming(q, {
      forceRefresh,
      onProgress: (evt) => {
        if (evt.type === 'start') sendEvent('start', evt);
        else if (evt.type === 'chunk') sendEvent('chunk', evt);
        else if (evt.type === 'done') sendEvent('done', evt.payload);
      },
    });
  } catch (err) {
    sendEvent('error', { error: err.message || 'Error en búsqueda progresiva.' });
  } finally {
    clearInterval(keepAliveTimer);
    if (!closed && !res.writableEnded) {
      res.end();
    }
  }
});

// ==================== BARCODE / EAN IN-STORE SCANNER LOOKUP ====================
app.get('/api/ean/:ean', expensiveSearchLimiter, async (req, res) => {
  const rawEan = String(req.params.ean || '').replace(/\D/g, '');
  const storeName = String(req.query.store || '').trim();
  const forceRefresh = req.query.refresh === 'true' || req.query.refresh === '1';

  if (rawEan.length < 8 || rawEan.length > 14) {
    return res.status(400).json({
      error: 'Código de barras inválido. Ingresá un EAN-8 o EAN-13 válido (8 a 14 dígitos).',
    });
  }

  try {
    const result = await lookupProductByEan(rawEan, { storeName, forceRefresh });
    return res.json(result);
  } catch (err) {
    console.error(`[API /api/ean/${rawEan}] Error:`, err.message);
    return res.status(500).json({
      error: 'No se pudo consultar el código de barras en los comercios de Rosario.',
      details: err.message,
    });
  }
});

app.post('/api/distributors/upload', heavyWriteLimiter, upload.single('file'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        error: 'Adjuntá un archivo .xlsx o .csv en el campo "file".',
      });
    }

    const storeName = String(req.body.storeName || 'DR Distribuciones').trim();
    const storeType = String(req.body.storeType || 'distribuidora').trim();
    const zone = String(req.body.zone || 'Rosario').trim();

    const summary = importDistributorFile({
      buffer: req.file.buffer,
      filename: req.file.originalname,
      storeName,
      storeType,
      zone,
    });

    // Clear 4-hour cache so new distributor prices appear immediately in searches
    clearSearchCache();

    return res.json({
      ok: true,
      message: `Se importaron ${summary.imported_count} productos para ${summary.store.name}.`,
      ...summary,
    });
  } catch (err) {
    console.error('[API /api/distributors/upload] Error:', err.message);
    return res.status(400).json({ error: err.message });
  }
});

app.post('/api/distributors/load-demo', (req, res) => {
  try {
    const storeName = String((req.body && req.body.storeName) || 'DR Distribuciones').trim();
    const summary = loadDemoDistributorForStore(storeName);
    clearSearchCache();
    return res.json({
      ok: true,
      message: `Lista demo de Rosario cargada en ${summary.store.name} (${summary.imported_count} productos).`,
      ...summary,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/distributors/demo-csv', (_req, res) => {
  if (!fs.existsSync(DEMO_CSV_PATH)) {
    return res.status(404).json({ error: 'Archivo demo CSV no encontrado.' });
  }
  return res.download(DEMO_CSV_PATH, 'lista_distribuidora_rosario_demo.csv');
});

app.get('/api/distributors/stats', (_req, res) => {
  res.json({ distributors: getDistributorStats() });
});

app.get('/api/history', (req, res) => {
  const ean = String(req.query.ean || '').trim() || null;
  const normalizedName = String(req.query.name || '').trim();
  if (!ean && normalizedName.length < 3) {
    return res.status(400).json({ error: 'Indicá un EAN o nombre normalizado para consultar el historial.' });
  }
  const history = getProductPriceHistory({ ean, normalizedName });
  return res.json(history);
});

app.get('/api/promos', (_req, res) => {
  res.json({
    promos: getAllBankPromos(),
    updated_at: new Date().toISOString(),
  });
});

app.post('/api/promos', (req, res) => {
  try {
    const body = req.body || {};
    if (!body.bank_name || !body.title || Number(body.percent) <= 0 || Number(body.percent) > 90) {
      return res.status(400).json({
        error: 'Completá banco, título y un porcentaje válido (1 a 90%).',
      });
    }
    const saved = upsertBankPromo({ ...body, is_custom: true });
    return res.status(201).json({ ok: true, promo: saved });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.patch('/api/promos/:id', (req, res) => {
  try {
    const existing = getAllBankPromos().find((p) => p.id === req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Promoción no encontrada.' });
    }
    const merged = {
      ...existing,
      ...(req.body || {}),
      id: existing.id,
      is_custom: existing.is_custom,
    };
    const pct = Number(merged.percent);
    if (
      !String(merged.bank_name || '').trim() ||
      !String(merged.title || '').trim() ||
      !Number.isFinite(pct) ||
      pct <= 0 ||
      pct > 90
    ) {
      return res.status(400).json({
        error: 'Completá banco, título y un porcentaje válido (1 a 90%).',
      });
    }
    const saved = upsertBankPromo(merged);
    return res.json({ ok: true, promo: saved });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.post('/api/promos/reset', (_req, res) => {
  const promos = resetDefaultBankPromos();
  return res.json({ ok: true, promos });
});

app.delete('/api/promos/:id', (req, res) => {
  const existing = getAllBankPromos().find((p) => p.id === req.params.id);
  if (!existing) {
    return res.status(404).json({ error: 'Promoción no encontrada.' });
  }
  if (!existing.is_custom) {
    return res.status(400).json({
      error: 'Solo se pueden eliminar promos personalizadas. Podés editar o desactivar las precargadas.',
    });
  }
  deleteBankPromo(req.params.id);
  return res.json({ ok: true });
});

app.delete('/api/cache', (_req, res) => {
  clearSearchCache();
  res.json({ ok: true, message: 'Caché de búsquedas limpiado.' });
});

// ==================== SAVED SHOPPING LISTS ("Mis Compras Habituales") ====================
app.get('/api/lists', (_req, res) => {
  res.json({ lists: getAllSavedLists() });
});

app.get('/api/lists/:id', (req, res) => {
  const list = getSavedListById(req.params.id);
  if (!list) {
    return res.status(404).json({ error: 'Lista compartida no encontrada.' });
  }
  return res.json({ ok: true, list });
});

app.post('/api/lists', (req, res) => {
  try {
    const { id, name, items, last_best_total } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Ingresá un nombre para tu lista.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'La lista debe tener al menos 1 producto.' });
    }
    const saved = upsertSavedList({
      id: id || null,
      name: String(name).trim(),
      items,
      last_best_total: Number(last_best_total || 0),
    });
    return res.status(201).json({ ok: true, list: saved });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.delete('/api/lists/:id', (req, res) => {
  const deleted = deleteSavedList(req.params.id);
  if (!deleted) {
    return res.status(404).json({ error: 'Lista no encontrada.' });
  }
  return res.json({ ok: true });
});

app.post('/api/lists/:id/requote', heavyWriteLimiter, async (req, res) => {
  try {
    const existing = getSavedListById(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Lista no encontrada.' });
    }

    const previousTotal = Number(existing.last_best_total || 0);
    const updatedItems = [];

    for (const entry of existing.items) {
      const prod = entry.product;
      const qty = Math.max(1, Number(entry.qty) || 1);

      // Keep manual items as-is
      if (!prod || String(prod.id || '').startsWith('manual-')) {
        updatedItems.push(entry);
        continue;
      }

      const query = prod.ean || prod.display_name || prod.normalized_name;
      try {
        const searchRes = await searchLiveAndCache(query, { forceRefresh: true });
        const candidates = searchRes.results || [];
        const matched =
          (prod.ean && candidates.find((c) => c.ean === prod.ean)) ||
          candidates.find((c) => c.id === prod.id) ||
          candidates[0];

        if (matched) {
          updatedItems.push({ product: matched, qty });
        } else {
          updatedItems.push(entry);
        }
      } catch (_err) {
        updatedItems.push(entry);
      }
    }

    const newBestTotal = Math.round(
      updatedItems.reduce(
        (acc, it) => acc + Number(it.product?.best_price || 0) * Math.max(1, Number(it.qty) || 1),
        0
      )
    );

    const saved = upsertSavedList({
      id: existing.id,
      name: existing.name,
      items: updatedItems,
      last_best_total: newBestTotal,
    });

    const deltaAmount = previousTotal > 0 ? newBestTotal - previousTotal : 0;
    const deltaPct =
      previousTotal > 0 ? Number(((deltaAmount / previousTotal) * 100).toFixed(1)) : 0;

    return res.json({
      ok: true,
      list: saved,
      previous_total: previousTotal,
      new_total: newBestTotal,
      delta_amount: deltaAmount,
      delta_pct: deltaPct,
    });
  } catch (err) {
    console.error('[API /api/lists/:id/requote] Error:', err);
    return res.status(500).json({ error: 'No se pudo re-cotizar la lista en vivo.' });
  }
});

// ==================== CANASTA BÁSICA ROSARINA (DAILY CRON JOB) ====================
app.get('/api/basket/rosario', (_req, res) => {
  res.json(getRosarioBasketReport());
});

app.post('/api/basket/run', heavyWriteLimiter, async (_req, res) => {
  try {
    const result = await runRosarioBasketSnapshot({ forceRefresh: true });
    return res.json({
      ok: true,
      ...result,
      report: getRosarioBasketReport(),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ==================== CARNICERÍA ROSARIO (LIVE IMPORT & COMPARISON) ====================
app.get('/api/butchery', (req, res) => {
  const category = String(req.query.category || 'all').trim();
  const q = String(req.query.q || '').trim();
  const store = String(req.query.store || '').trim();
  return res.json(getButcheryCatalog({ category, q, store }));
});

app.post('/api/butchery/import', heavyWriteLimiter, async (req, res) => {
  try {
    const storeFilter = req.body && req.body.store ? String(req.body.store).trim() : null;
    const summary = await importRosarioButchery({ storeFilter });
    if (summary.ok) {
      clearSearchCache();
    }
    return res.json({
      ...summary,
      catalog: getButcheryCatalog(),
    });
  } catch (err) {
    console.error('[API /api/butchery/import] Error:', err.message);
    return res.status(500).json({ error: err.message || 'No se pudo importar Carnicería.' });
  }
});

// ==================== SEPA / PRECIOS CLAROS OFICIAL (DATOS ABIERTOS ROSARIO) ====================
app.get('/api/sepa/status', async (req, res) => {
  try {
    const refreshDatasets = req.query.refresh === '1' || req.query.refresh === 'true';
    const report = await getSepaStatus({ refreshDatasets });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(report);
  } catch (err) {
    return res.status(500).json({ error: err.message || 'No se pudo consultar el estado de SEPA.' });
  }
});

app.post('/api/sepa/sync', heavyWriteLimiter, async (req, res) => {
  try {
    const resourceUrl = req.body?.resourceUrl ? String(req.body.resourceUrl).trim() : '';
    const datasetName = req.body?.datasetName ? String(req.body.datasetName).trim() : '';
    const result = await startOfficialSepaSync({ resourceUrl, datasetName });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'No se pudo iniciar la sincronización oficial SEPA.' });
  }
});

app.post('/api/sepa/cancel', (_req, res) => {
  return res.json({ ok: true, ...cancelSepaSync() });
});

app.post('/api/sepa/upload', heavyWriteLimiter, sepaUpload.single('file'), (req, res) => {
  const uploadedPath = req.file?.path;
  try {
    if (!req.file || !uploadedPath) {
      return res.status(400).json({
        error: 'Adjuntá un archivo oficial SEPA (.zip o productos.csv) en el campo "file".',
      });
    }
    const storeNameOverride = req.body?.storeName ? String(req.body.storeName).trim() : '';
    const summary = importSepaFileFromPath({
      filePath: uploadedPath,
      filename: req.file.originalname,
      storeNameOverride,
    });
    return res.json({
      ok: true,
      message: `SEPA Rosario importado: ${summary.productsImported} precios oficiales en ${summary.chainsImported.length} cadena(s) (${summary.rosarioBranches} sucursales).`,
      ...summary,
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Error al procesar el archivo SEPA.' });
  } finally {
    if (uploadedPath) {
      try {
        if (fs.existsSync(uploadedPath)) fs.unlinkSync(uploadedPath);
      } catch (_e) {}
    }
  }
});

// ==================== TRANSPARENCIA DE URLs Y MARCO LEGAL ====================
app.get('/api/sources/legal', (_req, res) => {
  res.json(getSourcesLegalReport());
});

// ==================== RE-COTIZACIÓN EN VIVO DEL CHANGUITO ====================
app.post('/api/cart/requote', expensiveSearchLimiter, async (req, res) => {
  try {
    const rawItems = Array.isArray(req.body?.items) ? req.body.items.slice(0, 25) : [];
    const forceRefresh = req.body?.forceRefresh !== false;
    if (!rawItems.length) {
      return res.json({
        ok: true,
        updated_at: new Date().toISOString(),
        items: [],
        previous_total: 0,
        new_total: 0,
        delta_amount: 0,
        delta_pct: 0,
        refreshed_count: 0,
      });
    }

    const butcheryCatalog = getButcheryCatalog();
    const butcheryMap = new Map(
      (butcheryCatalog.cuts || []).map((c) => [c.cut_key || c.id, c])
    );

    let previousTotal = 0;
    let newTotal = 0;
    let refreshedCount = 0;
    const updatedItems = [];

    for (const entry of rawItems) {
      const prod = entry?.product || entry;
      const qty = Math.max(1, Number(entry?.qty) || 1);
      if (!prod || !prod.display_name) continue;

      const prevBest = Number(prod.best_price || 0);
      previousTotal += prevBest * qty;

      // Preserve user-added manual or local CSV items untouched
      if (String(prod.id || '').startsWith('manual-') || String(prod.id || '').startsWith('csv-')) {
        newTotal += prevBest * qty;
        updatedItems.push({ product: prod, qty, refreshed: false, delta: 0 });
        continue;
      }

      // Refresh butchery cuts directly from fresh catalog
      if (prod.cut_key || String(prod.id || '').startsWith('cut:')) {
        const freshCut = butcheryMap.get(prod.cut_key || prod.id) || (butcheryCatalog.cuts || []).find((c) => c.id === prod.id);
        if (freshCut) {
          refreshedCount += 1;
          newTotal += Number(freshCut.best_price || 0) * qty;
          updatedItems.push({
            product: freshCut,
            qty,
            refreshed: true,
            delta: Math.round((Number(freshCut.best_price || 0) - prevBest) * qty),
          });
          continue;
        }
      }

      // Live search re-quote for grocery items (by EAN first, else normalized name)
      const q = (prod.ean && /^\d{8,14}$/.test(String(prod.ean)))
        ? String(prod.ean)
        : String(prod.display_name || '').split(/\s+/).slice(0, 4).join(' ');

      let freshProd = null;
      if (q.length >= 2) {
        try {
          const payload = await searchLiveAndCache(q, { forceRefresh });
          const results = payload?.results || [];
          freshProd =
            (prod.ean && results.find((r) => r.ean === prod.ean)) ||
            results.find((r) => r.id === prod.id) ||
            results[0] ||
            null;
        } catch (_err) {
          freshProd = null;
        }
      }

      if (freshProd) {
        refreshedCount += 1;
        newTotal += Number(freshProd.best_price || 0) * qty;
        updatedItems.push({
          product: freshProd,
          qty,
          refreshed: true,
          delta: Math.round((Number(freshProd.best_price || 0) - prevBest) * qty),
        });
      } else {
        newTotal += prevBest * qty;
        updatedItems.push({ product: prod, qty, refreshed: false, delta: 0 });
      }
    }

    const deltaAmount = Math.round(newTotal - previousTotal);
    const deltaPct = previousTotal > 0 ? Number(((deltaAmount / previousTotal) * 100).toFixed(1)) : 0;

    return res.json({
      ok: true,
      updated_at: new Date().toISOString(),
      items: updatedItems,
      previous_total: Math.round(previousTotal),
      new_total: Math.round(newTotal),
      delta_amount: deltaAmount,
      delta_pct: deltaPct,
      refreshed_count: refreshedCount,
    });
  } catch (err) {
    console.error('[API /api/cart/requote] Error:', err.message);
    return res.status(500).json({ error: 'No se pudo re-cotizar el changuito en vivo.' });
  }
});

// ==================== STANDALONE HTML5 RESPONSIVE APP (ALWAYS ONLINE + GZIP) ====================
let lastHtmlAutoRebuildMs = 0;
let isRebuildingHtml = false;
let cachedHtmlGzip = { mtimeMs: 0, buf: null };

function triggerAsyncHtmlRebuild() {
  if (isRebuildingHtml) return;
  isRebuildingHtml = true;
  setImmediate(() => {
    try {
      buildStandaloneHtml();
      lastHtmlAutoRebuildMs = Date.now();
      cachedHtmlGzip = { mtimeMs: 0, buf: null };
    } catch (err) {
      console.warn('[APP-HTML] Error en reconstrucción en segundo plano:', err.message);
    } finally {
      isRebuildingHtml = false;
    }
  });
}

function serveStandaloneHtml(req, res) {
  try {
    const forceRebuild = req.query.rebuild === '1' || req.query.rebuild === 'true';
    const targetPath = fs.existsSync(PUBLIC_INDEX_PATH)
      ? PUBLIC_INDEX_PATH
      : OUTPUT_HTML_PATH;
    const fileMissing = !fs.existsSync(targetPath);

    if (forceRebuild || fileMissing) {
      buildStandaloneHtml();
      lastHtmlAutoRebuildMs = Date.now();
      cachedHtmlGzip = { mtimeMs: 0, buf: null };
    } else if (Date.now() - lastHtmlAutoRebuildMs > 60 * 1000) {
      // Non-blocking freshness check: serve immediately and refresh snapshot in background if SQLite is newer
      const latestDbIso = getLatestDbPriceTimestamp();
      if (latestDbIso) {
        const dbTime = new Date(latestDbIso).getTime();
        const fileTime = fs.statSync(targetPath).mtimeMs;
        if (Number.isFinite(dbTime) && dbTime > fileTime + 1500) {
          triggerAsyncHtmlRebuild();
        }
      }
    }

    const activeFile = fs.existsSync(PUBLIC_INDEX_PATH)
      ? PUBLIC_INDEX_PATH
      : OUTPUT_HTML_PATH;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Vary', 'Accept-Encoding');

    const isDownload = req.query.download === '1' || req.query.download === 'true';
    if (isDownload) {
      res.setHeader('Content-Disposition', 'attachment; filename="precios-rosario.html"');
      return res.sendFile(activeFile);
    }

    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (acceptEnc.includes('gzip')) {
      const stat = fs.statSync(activeFile);
      if (!cachedHtmlGzip.buf || cachedHtmlGzip.mtimeMs !== stat.mtimeMs) {
        const raw = fs.readFileSync(activeFile);
        cachedHtmlGzip = { mtimeMs: stat.mtimeMs, buf: zlib.gzipSync(raw, { level: 6 }) };
      }
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', cachedHtmlGzip.buf.length);
      return res.end(cachedHtmlGzip.buf);
    }

    return res.sendFile(activeFile);
  } catch (err) {
    console.error('[API /app.html] Error:', err.message);
    return res.status(500).send('No se pudo generar la app HTML5.');
  }
}

app.get('/app.html', serveStandaloneHtml);

// Serve static assets from backend/public/ (excluding index.html so `/` goes through our gzip + no-store handler)
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR, { index: false, maxAge: '1h' }));
}

// ==================== UNIFIED SAME-ORIGIN FRONTEND SERVING ====================
const FRONTEND_DIST_DIR = path.resolve(__dirname, '../frontend/dist');
const FRONTEND_INDEX_FILE = path.join(FRONTEND_DIST_DIR, 'index.html');
const shouldServeReactFrontend =
  process.env.SERVE_REACT_APP === 'true' && fs.existsSync(FRONTEND_INDEX_FILE);

if (shouldServeReactFrontend) {
  app.use(
    '/assets',
    express.static(path.join(FRONTEND_DIST_DIR, 'assets'), {
      maxAge: '30d',
      immutable: true,
    })
  );
  app.use(express.static(FRONTEND_DIST_DIR, { maxAge: '1h' }));

  app.get(/^\/(?!api\/).*/, (_req, res) => {
    res.sendFile(FRONTEND_INDEX_FILE);
  });
} else {
  // Unified default for Render / production / local: serve public/index.html (precios-rosario.html) on `/`
  app.get(['/', '/index.html'], serveStandaloneHtml);
}

// Multer & global error handler
app.use((err, _req, res, _next) => {
  if (err) {
    return res.status(400).json({ error: err.message || 'Error en la solicitud.' });
  }
  return res.status(500).json({ error: 'Error interno del servidor.' });
});

const HOST = process.env.HOST || '0.0.0.0';
app.listen(PORT, HOST, () => {
  const lanIps = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) {
        lanIps.push(addr.address);
      }
    }
  }
  console.log(`\n🛒 Precios Rosario API corriendo en http://localhost:${PORT} (HTML5 en vivo: http://localhost:${PORT}/app.html)`);
  if (lanIps.length) {
    console.log(`📱 Acceso Wi-Fi (celular/tablet): ${lanIps.map((ip) => `http://${ip}:${PORT}/app.html`).join(' · ')}`);
  }
  console.log(`📍 Comercios precargados: ${getAllStores().map((s) => s.name).join(', ')}`);
  if (shouldServeReactFrontend) {
    console.log(`🌐 Modo React unificado activo: sirviendo desde ${FRONTEND_DIST_DIR}`);
  } else {
    console.log(`🌐 Modo HTML5 unificado activo: sirviendo ${PUBLIC_INDEX_PATH} en / y /app.html`);
  }
  console.log('');
  startDailyBasketScheduler();

  // On fresh ephemeral deployments (e.g. Render Free), gently populate Carnicería once 20s after boot if empty
  const bootButcheryTimer = setTimeout(() => {
    try {
      const cat = getButcheryCatalog();
      if (!cat || Number(cat.total_skus || 0) === 0) {
        console.log('[BOOT] Catálogo de Carnicería vacío (instancia nueva): importando en vivo en segundo plano...');
        importRosarioButchery()
          .then(() => triggerAsyncHtmlRebuild())
          .catch((err) => console.warn('[BOOT][BUTCHERY] Error inicial:', err.message));
      }
    } catch (_e) {}
  }, 20 * 1000);
  if (typeof bootButcheryTimer.unref === 'function') bootButcheryTimer.unref();

  // Gentle periodic Carnicería refresh every 12h so live meat prices stay fresh automatically
  const butcheryInterval = setInterval(() => {
    importRosarioButchery()
      .then(() => triggerAsyncHtmlRebuild())
      .catch((err) => {
        console.warn('[BUTCHERY-CRON] Error en actualización periódica:', err.message);
      });
  }, 12 * 60 * 60 * 1000);
  if (typeof butcheryInterval.unref === 'function') butcheryInterval.unref();
});
