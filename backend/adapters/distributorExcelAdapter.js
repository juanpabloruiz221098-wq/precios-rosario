const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const {
  getStoreByName,
  upsertStore,
  upsertProductAndPrice,
  getDistributorPricesFromDb,
  getDistributorStats,
} = require('../db/database');
const { normalizeProductItem, stripAccents } = require('../services/normalizer');

const DEMO_CSV_PATH = path.resolve(__dirname, '..', '..', 'lista_distribuidora_rosario_demo.csv');

function findColumnKey(headers, candidates) {
  const normalizedMap = headers.map((h) => ({
    original: h,
    clean: stripAccents(String(h || ''))
      .toLowerCase()
      .replace(/[^a-z0-9]/g, ''),
  }));

  for (const cand of candidates) {
    const cleanCand = cand.toLowerCase().replace(/[^a-z0-9]/g, '');
    const exact = normalizedMap.find((m) => m.clean === cleanCand);
    if (exact) return exact.original;
  }
  for (const cand of candidates) {
    const cleanCand = cand.toLowerCase().replace(/[^a-z0-9]/g, '');
    const partial = normalizedMap.find((m) => m.clean.includes(cleanCand));
    if (partial) return partial.original;
  }
  return null;
}

function parseNumericPrice(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const str = String(val || '')
    .replace(/\$/g, '')
    .replace(/\s+/g, '')
    .trim();
  if (!str) return 0;

  // Distinguish "14.700,50" (AR) vs "14700.50" (US/CSV)
  if (str.includes(',') && str.includes('.')) {
    return parseFloat(str.replace(/\./g, '').replace(',', '.')) || 0;
  }
  if (str.includes(',')) {
    return parseFloat(str.replace(',', '.')) || 0;
  }
  // e.g. "14.700" -> 14700 if 3 digits after dot
  if (/^\d{1,3}(\.\d{3})+$/.test(str)) {
    return parseFloat(str.replace(/\./g, '')) || 0;
  }
  return parseFloat(str) || 0;
}

function parsePackQty(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 1) {
    return Math.round(val);
  }
  const match = String(val || '').match(/(\d+)/);
  if (match) {
    const n = parseInt(match[1], 10);
    if (n >= 1 && n <= 200) return n;
  }
  return 1;
}

function parseDistributorBuffer(buffer, filename = 'lista.csv') {
  const ext = path.extname(filename).toLowerCase();
  let workbook;

  if (ext === '.csv') {
    let csvText;
    if (Buffer.isBuffer(buffer)) {
      const utf8 = buffer.toString('utf8');
      // Argentine Excel often exports CSV as Windows-1252 / Latin-1
      csvText = utf8.includes('\uFFFD') ? buffer.toString('latin1') : utf8;
    } else {
      csvText = String(buffer);
    }
    csvText = csvText.replace(/^\uFEFF/, ''); // Strip UTF-8 BOM
    const firstLine = csvText.split(/\r?\n/, 1)[0] || '';
    const semiCount = (firstLine.match(/;/g) || []).length;
    const commaCount = (firstLine.match(/,/g) || []).length;
    const fsDelim = semiCount > commaCount ? ';' : ',';
    // raw: true keeps strings intact so SheetJS (US locale) doesn't turn Argentine "1350,50" into 135050!
    workbook = XLSX.read(csvText, { type: 'string', raw: true, FS: fsDelim });
  } else {
    workbook = XLSX.read(buffer, { type: 'buffer' });
  }

  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new Error('El archivo no contiene hojas válidas.');
  }

  const sheet = workbook.Sheets[firstSheetName];
  const rawRows = XLSX.utils.sheet_to_json(sheet, { defval: '' });

  if (!rawRows.length) {
    throw new Error('La planilla está vacía o no tiene filas con datos.');
  }

  const headers = Object.keys(rawRows[0]);
  const nameCol = findColumnKey(headers, ['nombre', 'producto', 'descripcion', 'articulo', 'detalle', 'item']);
  const priceCol = findColumnKey(headers, ['precio', 'preciobulto', 'preciolista', 'importe', 'valor', 'costo']);
  const qtyCol = findColumnKey(headers, ['cantidadbulto', 'bulto', 'cantidad', 'pack', 'uxb', 'unidades', 'cant']);
  const eanCol = findColumnKey(headers, ['ean', 'codigodebarras', 'codigobarras', 'barcode', 'gtin', 'codigo']);
  const brandCol = findColumnKey(headers, ['marca', 'brand', 'fabricante']);

  if (!nameCol || !priceCol) {
    throw new Error(
      `Columnas obligatorias faltantes. Se detectaron [${headers.join(
        ', '
      )}], se requiere al menos "Nombre" y "Precio".`
    );
  }

  const parsedRows = [];
  const skippedRows = [];

  rawRows.forEach((row, idx) => {
    // Strip leading Excel formula injection characters (=, +, -, @) safely
    const rawName = String(row[nameCol] || '')
      .replace(/^[=+\-@\t\r]+/, '')
      .trim();
    const rawPrice = parseNumericPrice(row[priceCol]);
    const packQty = qtyCol ? parsePackQty(row[qtyCol]) : 1;
    const rawEan = eanCol ? String(row[eanCol] || '').trim() : '';
    const rawBrand = brandCol ? String(row[brandCol] || '').trim() : '';

    if (!rawName || rawPrice <= 0) {
      skippedRows.push({ row: idx + 2, reason: 'Nombre vacío o precio inválido' });
      return;
    }

    parsedRows.push({ rawName, rawPrice, packQty, rawEan, rawBrand });
  });

  return {
    parsedRows,
    skippedRows,
    detectedColumns: {
      name: nameCol,
      price: priceCol,
      pack_qty: qtyCol,
      ean: eanCol,
      brand: brandCol,
    },
  };
}

/**
 * Parses a CSV or XLSX buffer into normalized distributor rows and saves them into SQLite.
 */
function importDistributorFile({ buffer, filename = 'lista.csv', storeName = 'DR Distribuciones', storeType = 'distribuidora', zone = 'Rosario' }) {
  const { parsedRows, skippedRows, detectedColumns } = parseDistributorBuffer(buffer, filename);

  let store = getStoreByName(storeName);
  if (!store) {
    store = upsertStore({
      name: storeName.trim(),
      type: ['supermercado', 'mayorista', 'distribuidora'].includes(storeType)
        ? storeType
        : 'distribuidora',
      zone: zone || 'Rosario',
      base_url: '',
      adapter_type: 'distributor_file',
    });
  }

  const importedItems = [];

  parsedRows.forEach(({ rawName, rawPrice, packQty, rawEan, rawBrand }) => {
    const normalized = normalizeProductItem({
      ean: rawEan || null,
      name: rawName,
      brand: rawBrand,
      price: rawPrice,
      pack_qty: packQty,
      price_is_bulk: packQty > 1,
      promo_text: packQty === 1 ? 'Lista Mayorista' : '',
      in_stock: true,
      product_url: store.base_url || '',
      store_id: store.id,
      store_name: store.name,
      store_type: store.type,
      store_zone: store.zone,
      adapter_type: 'distributor_file',
      is_fallback: false,
    });

    upsertProductAndPrice({
      ean: normalized.ean,
      normalized_name: normalized.normalized_name,
      brand: normalized.brand,
      image_url: normalized.image_url,
      unit_value: normalized.unit_value,
      unit_type: normalized.unit_type,
      store_id: store.id,
      price: normalized.price,
      promo_text: normalized.promo_text,
      unit_price: normalized.unit_price,
      in_stock: 1,
      product_url: normalized.product_url,
      raw_name: normalized.raw_name,
      pack_qty: normalized.pack_qty,
      bulk_price: normalized.bulk_price,
      is_fallback: 0,
      is_uploaded: 1,
    });

    importedItems.push(normalized);
  });

  console.log(
    `[DISTRIBUIDORA][${store.name}] Importados ${importedItems.length} productos desde "${filename}" (omitidos: ${skippedRows.length})`
  );

  return {
    store,
    imported_count: importedItems.length,
    skipped_count: skippedRows.length,
    detected_columns: detectedColumns,
    sample: importedItems.slice(0, 5),
  };
}

function searchDistributors(query) {
  const startedAt = Date.now();
  const rows = getDistributorPricesFromDb(query);

  const items = rows.map((row) =>
    normalizeProductItem({
      ean: row.ean,
      name: row.raw_name || row.normalized_name,
      brand: row.brand,
      image_url: row.image_url,
      price: row.price,
      bulk_price: row.bulk_price,
      pack_qty: row.pack_qty,
      price_is_bulk: false, // Already stored as normalized single-unit price in DB
      promo_text: row.promo_text,
      in_stock: Boolean(row.in_stock),
      product_url: row.product_url,
      store_id: row.store_id,
      store_name: row.store_name,
      store_type: row.store_type,
      store_zone: row.store_zone,
      adapter_type: row.adapter_type || 'distributor_file',
      is_fallback: false,
      source_type: row.source_type || 'upload',
      updated_at: row.updated_at,
    })
  );

  return {
    items,
    status: {
      store_id: null,
      store_name: 'Distribuidoras Rosario (Listas locales)',
      store_type: 'distribuidora',
      adapter: 'distributorExcelAdapter',
      endpoint: 'SQLite (listas .xlsx / .csv)',
      status: 'ok',
      http_status: 200,
      item_count: items.length,
      is_fallback: false,
      elapsed_ms: Date.now() - startedAt,
      message: `${items.length} productos coincidentes en listas mayoristas cargadas`,
    },
  };
}

function loadDemoDistributorIfEmpty() {
  const stats = getDistributorStats();
  const totalLoaded = stats.reduce((acc, s) => acc + Number(s.product_count || 0), 0);
  if (totalLoaded > 0) return null;

  if (!fs.existsSync(DEMO_CSV_PATH)) {
    console.warn(`[DISTRIBUIDORA] No se encontró el CSV demo en ${DEMO_CSV_PATH}`);
    return null;
  }

  const buffer = fs.readFileSync(DEMO_CSV_PATH);
  return importDistributorFile({
    buffer,
    filename: path.basename(DEMO_CSV_PATH),
    storeName: 'DR Distribuciones',
    storeType: 'distribuidora',
    zone: 'Rosario',
  });
}

function loadDemoDistributorForStore(storeName = 'DR Distribuciones') {
  if (!fs.existsSync(DEMO_CSV_PATH)) {
    throw new Error('Archivo lista_distribuidora_rosario_demo.csv no encontrado.');
  }
  const buffer = fs.readFileSync(DEMO_CSV_PATH);
  return importDistributorFile({
    buffer,
    filename: path.basename(DEMO_CSV_PATH),
    storeName,
    storeType: storeName.toLowerCase().includes('micro') ? 'mayorista' : 'distribuidora',
    zone: 'Rosario',
  });
}

module.exports = {
  parseDistributorBuffer,
  parseNumericPrice,
  parsePackQty,
  importDistributorFile,
  searchDistributors,
  loadDemoDistributorIfEmpty,
  loadDemoDistributorForStore,
  DEMO_CSV_PATH,
};
