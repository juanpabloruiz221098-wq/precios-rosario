const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const axios = require('axios');
const { requestWithRetry } = require('./httpClient');
// Dedicated Axios client for bulk SEPA Open Data downloads so long streams NEVER contend with live store searches
const sepaHttpClient = axios.create({ maxRedirects: 5 });
const {
  db,
  upsertStore,
  upsertProductAndPrice,
} = require('../db/database');
const { normalizeProductItem, stripAccents } = require('./normalizer');
const { clearSearchCache } = require('./cacheService');

const SEPA_CKAN_URL =
  'https://datos.produccion.gob.ar/api/3/action/package_show?id=sepa-precios';
const SEPA_PORTAL_URL = 'https://datos.produccion.gob.ar/dataset/sepa-precios';

const ROSARIO_LOCALITY_REGEX =
  /\b(?:rosario|funes|granadero\s+baigorria|baigorria|villa\s+gobernador\s+galvez|v\.?\s*g\.?\s*galvez|perez|roldan|soldini|capitan\s+bermudez|san\s+lorenzo|ibarlucea)\b/i;

// Map official SEPA chain / bandera names onto canonical Rosario store names
const CHAIN_NAME_MAP = [
  { re: /la\s+gallega/i, name: 'La Gallega', type: 'supermercado', url: 'https://www.lagallega.com.ar' },
  { re: /la\s+reina/i, name: 'La Reina', type: 'supermercado', url: 'https://www.lareinaonline.com.ar' },
  { re: /\bdar\b|dar\s+en\s+tu\s+casa/i, name: 'Supermercados DAR', type: 'supermercado', url: 'https://www.darentucasa.com.ar' },
  { re: /arco\s*iris/i, name: 'Supermercados Arcoiris', type: 'supermercado', url: 'https://www.arcoirisencasa.com.ar' },
  { re: /carrefour|inc\s+s\.?a\.?/i, name: 'Carrefour Rosario', type: 'supermercado', url: 'https://www.carrefour.com.ar' },
  { re: /\bdisco\b/i, name: 'Disco Rosario', type: 'supermercado', url: 'https://www.disco.com.ar' },
  { re: /\bjumbo\b/i, name: 'Jumbo Rosario', type: 'supermercado', url: 'https://www.jumbo.com.ar' },
  { re: /\bvea\b/i, name: 'Vea Rosario', type: 'supermercado', url: 'https://www.vea.com.ar' },
  { re: /changom[aâ]s|wal[\s-]*mart|dorinka/i, name: 'ChangoMâs Rosario', type: 'supermercado', url: 'https://www.masonline.com.ar' },
  { re: /\bd[ií]a\b|dia\s+argentina/i, name: 'Supermercados Día Rosario', type: 'supermercado', url: 'https://diaonline.supermercadosdia.com.ar' },
  { re: /libertad|hiper\s*libertad/i, name: 'Hiper Libertad Rosario', type: 'supermercado', url: 'https://www.hiperlibertad.com.ar' },
  { re: /la\s+an[oó]nima|importadora\s+y\s+exportadora\s+de\s+la\s+patagonia/i, name: 'La Anónima Rosario', type: 'supermercado', url: 'https://www.laanonima.com.ar' },
  { re: /\bcoto\b/i, name: 'Coto Rosario', type: 'supermercado', url: 'https://www.cotodigital.com.ar' },
  { re: /\bmakro\b/i, name: 'Makro Rosario', type: 'mayorista', url: 'https://www.makro.com.ar' },
  { re: /micropack|micro\s*go/i, name: 'Micro GO (Micropack)', type: 'mayorista', url: 'https://www.microgo.com.ar' },
  { re: /im[aá]n/i, name: 'Imán Mayorista', type: 'mayorista', url: 'https://www.mayoristaiman.com.ar' },
  { re: /\btyna\b/i, name: 'Tyna Mayorista', type: 'mayorista', url: 'https://www.tyna.com.ar' },
  { re: /\bvital\b/i, name: 'Vital Rosario', type: 'mayorista', url: 'https://www.vital.com.ar' },
  { re: /\bdiarco\b/i, name: 'Diarco Rosario', type: 'mayorista', url: 'https://www.diarco.com.ar' },
  { re: /\byaguar\b/i, name: 'Yaguar Rosario', type: 'mayorista', url: 'https://www.yaguar.com.ar' },
];

let cachedDatasets = { fetchedAt: 0, resources: [] };

const syncState = {
  running: false,
  phase: 'idle',
  dataset_name: '',
  dataset_url: '',
  current_chain: '',
  downloaded_mb: 0,
  total_mb: 0,
  chains_scanned: 0,
  rosario_chains_found: 0,
  products_imported: 0,
  started_at: null,
  finished_at: null,
  last_error: null,
  abortController: null,
};

// ==================== PURE-NODE DISK-BACKED ZIP READER ====================
function findEocdOffset(fd, fileSize) {
  const maxSearch = Math.min(fileSize, 65557);
  const buf = Buffer.alloc(maxSearch);
  fs.readSync(fd, buf, 0, maxSearch, fileSize - maxSearch);
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      return {
        eocdPos: fileSize - maxSearch + i,
        cdSize: buf.readUInt32LE(i + 12),
        cdOffset: buf.readUInt32LE(i + 16),
      };
    }
  }
  throw new Error('Archivo ZIP inválido o incompleto (no se encontró cabecera EOCD).');
}

function listZipEntriesFromFile(filePath) {
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, 'r');
  try {
    const { cdSize, cdOffset } = findEocdOffset(fd, stat.size);
    const cdBuf = Buffer.alloc(cdSize);
    fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

    const entries = [];
    let pos = 0;
    while (pos + 46 <= cdBuf.length) {
      if (
        cdBuf[pos] !== 0x50 ||
        cdBuf[pos + 1] !== 0x4b ||
        cdBuf[pos + 2] !== 0x01 ||
        cdBuf[pos + 3] !== 0x02
      ) {
        break;
      }
      const method = cdBuf.readUInt16LE(pos + 10);
      const compSize = cdBuf.readUInt32LE(pos + 20);
      const uncompSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);
      const name = cdBuf.slice(pos + 46, pos + 46 + nameLen).toString('utf8');

      if (!name.endsWith('/')) {
        entries.push({ name, method, compSize, uncompSize, localHeaderOffset });
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

function extractZipEntryToBuffer(filePath, entry) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const lh = Buffer.alloc(30);
    fs.readSync(fd, lh, 0, 30, entry.localHeaderOffset);
    if (lh[0] !== 0x50 || lh[1] !== 0x4b || lh[2] !== 0x03 || lh[3] !== 0x04) {
      throw new Error(`Cabecera local ZIP inválida para ${entry.name}`);
    }
    const nameLen = lh.readUInt16LE(26);
    const extraLen = lh.readUInt16LE(28);
    const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen;
    const compBuf = Buffer.alloc(entry.compSize);
    fs.readSync(fd, compBuf, 0, entry.compSize, dataOffset);

    if (entry.method === 0) return compBuf;
    if (entry.method === 8) return zlib.inflateRawSync(compBuf);
    throw new Error(`Método de compresión ZIP no soportado (${entry.method}) en ${entry.name}`);
  } finally {
    fs.closeSync(fd);
  }
}

// ==================== SEPA CSV PARSING HELPERS ====================
function decodeSepaText(buf) {
  if (!Buffer.isBuffer(buf)) return String(buf || '');
  const utf8 = buf.toString('utf8').replace(/^\uFEFF/, '');
  if (utf8.includes('\uFFFD')) return buf.toString('latin1').replace(/^\uFEFF/, '');
  return utf8;
}

function detectDelimiter(headerLine) {
  const pipes = (headerLine.match(/\|/g) || []).length;
  const semis = (headerLine.match(/;/g) || []).length;
  const commas = (headerLine.match(/,/g) || []).length;
  if (pipes >= semis && pipes >= commas && pipes > 0) return '|';
  if (semis > commas) return ';';
  return ',';
}

function splitDelimitedLine(line, delim) {
  if (!line.includes('"')) {
    return line.split(delim).map((s) => s.trim());
  }
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQ = !inQ;
      }
    } else if (ch === delim && !inQ) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseSepaTable(text) {
  const lines = text.split(/\r?\n/);
  let headerIdx = -1;
  for (let i = 0; i < Math.min(lines.length, 5); i += 1) {
    if (lines[i] && lines[i].trim().length > 3) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return { headers: [], rows: [], delim: '|' };
  const delim = detectDelimiter(lines[headerIdx]);
  const headers = splitDelimitedLine(lines[headerIdx], delim).map((h) =>
    stripAccents(h).toLowerCase().replace(/[^a-z0-9_]/g, '')
  );
  const rows = [];
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw || !raw.trim()) continue;
    // Skip official SEPA footer line ("Ultima actualizacion: ...")
    if (/^ultima\s+actualizacion/i.test(raw.trim())) continue;
    const cols = splitDelimitedLine(raw, delim);
    if (cols.length < 2) continue;
    rows.push(cols);
  }
  return { headers, rows, delim };
}

function colIndex(headers, candidates) {
  for (const c of candidates) {
    const idx = headers.indexOf(c);
    if (idx >= 0) return idx;
  }
  for (const c of candidates) {
    const idx = headers.findIndex((h) => h.includes(c));
    if (idx >= 0) return idx;
  }
  return -1;
}

function parseSepaNumber(raw) {
  const s = String(raw || '').replace(/[$\s]/g, '');
  if (!s) return 0;
  if (s.includes(',') && s.includes('.')) {
    return s.lastIndexOf(',') > s.lastIndexOf('.')
      ? parseFloat(s.replace(/\./g, '').replace(',', '.')) || 0
      : parseFloat(s.replace(/,/g, '')) || 0;
  }
  if (s.includes(',')) return parseFloat(s.replace(',', '.')) || 0;
  return parseFloat(s) || 0;
}

function isRosarioBranch(provincia, localidad, barrio) {
  const prov = stripAccents(String(provincia || '')).toUpperCase().trim();
  const isSantaFe =
    prov === 'AR-S' ||
    prov === 'S' ||
    prov.includes('SANTA FE') ||
    prov === '82';
  if (!isSantaFe) return false;
  const loc = stripAccents(`${localidad || ''} ${barrio || ''}`);
  return ROSARIO_LOCALITY_REGEX.test(loc);
}

function resolveCanonicalRosarioStore(banderaName, razonSocial, banderaUrl) {
  const combined = `${banderaName || ''} ${razonSocial || ''}`.trim();
  for (const rule of CHAIN_NAME_MAP) {
    if (rule.re.test(combined)) {
      return upsertStore({
        name: rule.name,
        type: rule.type,
        zone: 'Rosario (SEPA Oficial)',
        base_url: rule.url,
        adapter_type: 'sepa_official',
      });
    }
  }
  const cleanLabel = (banderaName || razonSocial || 'Supermercado Rosario')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  const storeName = /rosario/i.test(cleanLabel) ? cleanLabel : `${cleanLabel} Rosario`;
  const url =
    banderaUrl && /^https?:\/\//i.test(banderaUrl)
      ? banderaUrl.trim()
      : SEPA_PORTAL_URL;
  return upsertStore({
    name: storeName,
    type: /mayorista/i.test(combined) ? 'mayorista' : 'supermercado',
    zone: 'Rosario (SEPA Oficial)',
    base_url: url,
    adapter_type: 'sepa_official',
  });
}

// ==================== CORE SEPA CHAIN IMPORTER ====================
function parseAndImportSepaChain({
  comercioText = '',
  sucursalesText = '',
  productosText = '',
  storeNameOverride = '',
  maxProductsPerChain = 12000,
}) {
  // 1. Parse comercio.csv -> map (id_comercio|id_bandera) -> { bandera, razon, url }
  const chainMap = new Map();
  if (comercioText) {
    const t = parseSepaTable(comercioText);
    const iCom = colIndex(t.headers, ['id_comercio']);
    const iBan = colIndex(t.headers, ['id_bandera']);
    const iNom = colIndex(t.headers, ['comercio_bandera_nombre', 'bandera_nombre', 'nombre']);
    const iRaz = colIndex(t.headers, ['comercio_razon_social', 'razon_social']);
    const iUrl = colIndex(t.headers, ['comercio_bandera_url', 'bandera_url', 'url']);
    for (const r of t.rows) {
      const key = `${r[iCom] || ''}|${r[iBan] || ''}`;
      chainMap.set(key, {
        bandera: iNom >= 0 ? r[iNom] : '',
        razon: iRaz >= 0 ? r[iRaz] : '',
        url: iUrl >= 0 ? r[iUrl] : '',
      });
    }
  }

  // 2. Parse sucursales.csv -> identify ONLY Rosario / Gran Rosario branches
  const rosarioBranchKeys = new Set();
  const branchToChainKey = new Map();
  let hasSucursales = false;

  if (sucursalesText) {
    hasSucursales = true;
    const t = parseSepaTable(sucursalesText);
    const iCom = colIndex(t.headers, ['id_comercio']);
    const iBan = colIndex(t.headers, ['id_bandera']);
    const iSuc = colIndex(t.headers, ['id_sucursal']);
    const iProv = colIndex(t.headers, ['sucursales_provincia', 'provincia']);
    const iLoc = colIndex(t.headers, ['sucursales_localidad', 'localidad']);
    const iBar = colIndex(t.headers, ['sucursales_barrio', 'barrio']);
    const iNom = colIndex(t.headers, ['sucursales_nombre', 'nombre']);

    for (const r of t.rows) {
      const prov = iProv >= 0 ? r[iProv] : '';
      const loc = iLoc >= 0 ? r[iLoc] : '';
      const bar = iBar >= 0 ? r[iBar] : '';
      if (!isRosarioBranch(prov, loc, bar)) continue;
      const cKey = `${r[iCom] || ''}|${r[iBan] || ''}`;
      const bKey = `${cKey}|${r[iSuc] || ''}`;
      rosarioBranchKeys.add(bKey);
      branchToChainKey.set(bKey, cKey);
      if (!chainMap.has(cKey) && iNom >= 0 && r[iNom]) {
        chainMap.set(cKey, { bandera: r[iNom], razon: '', url: '' });
      }
    }

    if (rosarioBranchKeys.size === 0) {
      return { rosarioBranches: 0, chainsImported: [], productsImported: 0 };
    }
  }

  // 3. Parse productos.csv filtering strictly to Rosario branches and picking best Rosario price per product+chain
  if (!productosText) {
    return { rosarioBranches: rosarioBranchKeys.size, chainsImported: [], productsImported: 0 };
  }

  const pt = parseSepaTable(productosText);
  const iCom = colIndex(pt.headers, ['id_comercio']);
  const iBan = colIndex(pt.headers, ['id_bandera']);
  const iSuc = colIndex(pt.headers, ['id_sucursal']);
  const iProdId = colIndex(pt.headers, ['id_producto']);
  const iIsEan = colIndex(pt.headers, ['productos_ean']);
  const iDesc = colIndex(pt.headers, ['productos_descripcion', 'descripcion', 'nombre']);
  const iCant = colIndex(pt.headers, ['productos_cantidad_presentacion', 'cantidad_presentacion']);
  const iUni = colIndex(pt.headers, ['productos_unidad_medida_presentacion', 'unidad_medida']);
  const iBrand = colIndex(pt.headers, ['productos_marca', 'marca']);
  const iPrice = colIndex(pt.headers, ['productos_precio_lista', 'precio_lista', 'precio']);
  const iPromoP1 = colIndex(pt.headers, ['productos_precio_unitario_promo1', 'precio_promo1']);
  const iPromoL1 = colIndex(pt.headers, ['productos_leyenda_promo1', 'leyenda_promo1']);

  if (iDesc < 0 || iPrice < 0) {
    throw new Error(
      `El archivo productos.csv de SEPA no contiene las columnas esperadas (detectadas: ${pt.headers.slice(0, 8).join(', ')}).`
    );
  }

  // Deduplicate by (chainKey + productKey) keeping the lowest valid Rosario price
  const bestByChainAndProduct = new Map();

  for (const r of pt.rows) {
    const cKey = `${iCom >= 0 ? r[iCom] : ''}|${iBan >= 0 ? r[iBan] : ''}`;
    if (hasSucursales) {
      const bKey = `${cKey}|${iSuc >= 0 ? r[iSuc] : ''}`;
      if (!rosarioBranchKeys.has(bKey)) continue;
    }

    const listPrice = parseSepaNumber(r[iPrice]);
    const promoPrice = iPromoP1 >= 0 ? parseSepaNumber(r[iPromoP1]) : 0;
    const effectivePrice =
      promoPrice > 0 && promoPrice < listPrice ? promoPrice : listPrice;
    if (!Number.isFinite(effectivePrice) || effectivePrice <= 0) continue;

    const rawDesc = String(r[iDesc] || '').trim();
    if (!rawDesc) continue;

    const rawProdId = iProdId >= 0 ? String(r[iProdId] || '').replace(/[^0-9]/g, '') : '';
    const isEanFlag = iIsEan >= 0 ? String(r[iIsEan] || '').trim() : '';
    const ean =
      (isEanFlag === '1' || isEanFlag.toLowerCase() === 'true' || !isEanFlag) &&
      /^\d{8,14}$/.test(rawProdId)
        ? rawProdId
        : null;

    const cant = iCant >= 0 ? String(r[iCant] || '').trim() : '';
    const uni = iUni >= 0 ? String(r[iUni] || '').trim() : '';
    const hasMeasureInName = /\d+\s*(?:kg|g|gr|ml|cc|l|lt|un)\b/i.test(rawDesc);
    const fullName =
      !hasMeasureInName && cant && uni ? `${rawDesc} ${cant} ${uni}` : rawDesc;

    const promoLabel = iPromoL1 >= 0 && r[iPromoL1] ? String(r[iPromoL1]).trim() : '';
    const promoText = promoLabel
      ? `SEPA Oficial · ${promoLabel}`
      : 'SEPA Oficial (Precios Claros)';

    const prodKey = `${cKey}::${ean || stripAccents(fullName).toLowerCase()}`;
    const existing = bestByChainAndProduct.get(prodKey);
    if (!existing || effectivePrice < existing.price) {
      bestByChainAndProduct.set(prodKey, {
        cKey,
        ean,
        name: fullName,
        brand: iBrand >= 0 ? String(r[iBrand] || '').trim() : '',
        price: effectivePrice,
        promo_text: promoText,
      });
    }
  }

  // Group by chainKey and persist cleanly inside SQLite transaction
  const byChain = new Map();
  for (const item of bestByChainAndProduct.values()) {
    if (!byChain.has(item.cKey)) byChain.set(item.cKey, []);
    const arr = byChain.get(item.cKey);
    if (arr.length < maxProductsPerChain) arr.push(item);
  }

  const updateSourceStmt = db.prepare(
    `UPDATE prices SET source_type = 'sepa', is_fallback = 0, is_uploaded = 1
     WHERE product_id = ? AND store_id = ?`
  );

  const chainsImported = [];
  let totalImported = 0;

  for (const [cKey, items] of byChain.entries()) {
    const info = chainMap.get(cKey) || { bandera: storeNameOverride || 'Supermercado Rosario', razon: '', url: '' };
    const store = storeNameOverride
      ? resolveCanonicalRosarioStore(storeNameOverride, '', info.url)
      : resolveCanonicalRosarioStore(info.bandera, info.razon, info.url);

    let chainCount = 0;
    const tx = db.transaction((list) => {
      for (const it of list) {
        const normalized = normalizeProductItem({
          ean: it.ean,
          name: it.name,
          brand: it.brand,
          image_url: '',
          price: it.price,
          promo_text: it.promo_text,
          in_stock: true,
          product_url: store.base_url || SEPA_PORTAL_URL,
          store_id: store.id,
          store_name: store.name,
          store_type: store.type,
          store_zone: store.zone,
          adapter_type: store.adapter_type,
          is_fallback: false,
        });
        const productRow = upsertProductAndPrice({
          ean: normalized.ean,
          normalized_name: normalized.normalized_name,
          brand: normalized.brand,
          image_url: '',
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
        const productId = typeof productRow === 'object' ? productRow.id : productRow;
        if (productId) updateSourceStmt.run(productId, store.id);
        chainCount += 1;
      }
    });
    tx(items);

    totalImported += chainCount;
    chainsImported.push({
      store_id: store.id,
      store_name: store.name,
      products_imported: chainCount,
    });
  }

  return {
    rosarioBranches: rosarioBranchKeys.size,
    chainsImported,
    productsImported: totalImported,
  };
}

function processSingleZipFile(zipPath, { storeNameOverride = '', onChainProgress } = {}) {
  const entries = listZipEntriesFromFile(zipPath);
  const nestedZips = entries.filter((e) => /\.zip$/i.test(e.name));
  const csvEntries = entries.filter((e) => /\.csv$/i.test(e.name));

  let totalBranches = 0;
  let totalProducts = 0;
  const chainSummaryMap = new Map();

  // Case A: Chain-level ZIP containing comercio.csv, sucursales.csv, productos.csv directly
  if (csvEntries.length > 0) {
    const findCsv = (kw) =>
      csvEntries.find((e) => path.basename(e.name).toLowerCase().includes(kw));
    const comercioEntry = findCsv('comercio');
    const sucursalesEntry = findCsv('sucursal');
    const productosEntry = findCsv('producto');

    const comercioText = comercioEntry
      ? decodeSepaText(extractZipEntryToBuffer(zipPath, comercioEntry))
      : '';
    const sucursalesText = sucursalesEntry
      ? decodeSepaText(extractZipEntryToBuffer(zipPath, sucursalesEntry))
      : '';

    // Check Rosario presence BEFORE inflating potentially huge productos.csv
    let hasRosario = !sucursalesText;
    if (sucursalesText) {
      const st = parseSepaTable(sucursalesText);
      const iProv = colIndex(st.headers, ['sucursales_provincia', 'provincia']);
      const iLoc = colIndex(st.headers, ['sucursales_localidad', 'localidad']);
      const iBar = colIndex(st.headers, ['sucursales_barrio', 'barrio']);
      hasRosario = st.rows.some((r) =>
        isRosarioBranch(
          iProv >= 0 ? r[iProv] : '',
          iLoc >= 0 ? r[iLoc] : '',
          iBar >= 0 ? r[iBar] : ''
        )
      );
    }

    if (hasRosario && productosEntry) {
      const productosText = decodeSepaText(
        extractZipEntryToBuffer(zipPath, productosEntry)
      );
      const res = parseAndImportSepaChain({
        comercioText,
        sucursalesText,
        productosText,
        storeNameOverride,
      });
      totalBranches += res.rosarioBranches;
      totalProducts += res.productsImported;
      for (const c of res.chainsImported) {
        chainSummaryMap.set(c.store_name, (chainSummaryMap.get(c.store_name) || 0) + c.products_imported);
      }
    }
  }

  // Case B: Daily master SEPA ZIP containing inner chain ZIPs (extract 1 at a time to keep RAM tiny!)
  for (const nested of nestedZips) {
    if (syncState.abortController && syncState.abortController.signal.aborted) {
      throw new Error('Sincronización SEPA cancelada por el usuario.');
    }
    const tmpInner = path.join(
      os.tmpdir(),
      `sepa_inner_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.zip`
    );
    try {
      const innerBuf = extractZipEntryToBuffer(zipPath, nested);
      fs.writeFileSync(tmpInner, innerBuf);
      const res = processSingleZipFile(tmpInner, { storeNameOverride });
      totalBranches += res.rosarioBranches;
      totalProducts += res.productsImported;
      for (const c of res.chainsImported) {
        chainSummaryMap.set(c.store_name, (chainSummaryMap.get(c.store_name) || 0) + c.products_imported);
      }
      if (typeof onChainProgress === 'function') {
        onChainProgress({
          scannedDelta: 1,
          rosarioFoundDelta: res.productsImported > 0 ? 1 : 0,
          productsDelta: res.productsImported,
        });
      }
    } finally {
      try {
        if (fs.existsSync(tmpInner)) fs.unlinkSync(tmpInner);
      } catch (_e) {}
    }
  }

  const chainsImported = Array.from(chainSummaryMap.entries()).map(
    ([store_name, products_imported]) => ({ store_name, products_imported })
  );

  return {
    rosarioBranches: totalBranches,
    chainsImported,
    productsImported: totalProducts,
  };
}

/**
 * True streaming ZIP processor for the daily master SEPA archive (~319 MB).
 * Reads Local File Headers (PK\x03\x04) on the fly as bytes arrive over HTTP,
 * writes ONLY one inner chain .zip at a time to a small temp file, imports
 * Rosario/Gran Rosario (AR-S) prices into SQLite immediately, deletes the temp
 * file, and keeps RAM/disk usage tiny (even on Render's free 512 MB tier).
 */
async function streamProcessSepaMasterZip(
  readableStream,
  { storeNameOverride = '', signal = null, onBytes = null, onChainProgress = null } = {}
) {
  let state = 'NEED_HEADER';
  let acc = Buffer.alloc(0);
  let headerMeta = null;
  let remainingBody = 0;
  let tmpInnerPath = null;
  let tmpInnerFd = null;
  let downloadedBytes = 0;

  let totalBranches = 0;
  let totalProducts = 0;
  const chainSummaryMap = new Map();

  const cleanupTmpInner = () => {
    if (tmpInnerFd !== null) {
      try {
        fs.closeSync(tmpInnerFd);
      } catch (_e) {}
      tmpInnerFd = null;
    }
    if (tmpInnerPath) {
      try {
        if (fs.existsSync(tmpInnerPath)) fs.unlinkSync(tmpInnerPath);
      } catch (_e) {}
      tmpInnerPath = null;
    }
  };

  const finalizeInnerZip = () => {
    const entryName = headerMeta ? headerMeta.entryName : '';
    const method = headerMeta ? headerMeta.method : 0;
    const savedPath = tmpInnerPath;
    if (tmpInnerFd !== null) {
      try {
        fs.closeSync(tmpInnerFd);
      } catch (_e) {}
      tmpInnerFd = null;
    }
    tmpInnerPath = null;

    if (!savedPath) return;

    let parseTarget = savedPath;
    let inflatedPath = null;
    try {
      if (method === 8) {
        const inflated = zlib.inflateRawSync(fs.readFileSync(savedPath));
        inflatedPath = `${savedPath}.inflated.zip`;
        fs.writeFileSync(inflatedPath, inflated);
        parseTarget = inflatedPath;
      }

      const res = processSingleZipFile(parseTarget, { storeNameOverride });
      totalBranches += res.rosarioBranches;
      totalProducts += res.productsImported;
      for (const c of res.chainsImported) {
        chainSummaryMap.set(
          c.store_name,
          (chainSummaryMap.get(c.store_name) || 0) + c.products_imported
        );
      }

      if (res.productsImported > 0) {
        clearSearchCache();
      }

      if (typeof onChainProgress === 'function') {
        onChainProgress({
          entryName,
          scannedDelta: 1,
          rosarioFoundDelta: res.productsImported > 0 ? 1 : 0,
          productsDelta: res.productsImported,
          chainsImported: res.chainsImported,
          rosarioBranches: res.rosarioBranches,
        });
      }
    } catch (innerErr) {
      // Never abort the entire countrywide SEPA stream because of one malformed inner chain zip
      console.warn(`[SEPA-STREAM] Omitiendo ZIP interno "${entryName}": ${innerErr.message}`);
      if (typeof onChainProgress === 'function') {
        onChainProgress({
          entryName,
          scannedDelta: 1,
          rosarioFoundDelta: 0,
          productsDelta: 0,
          chainsImported: [],
          rosarioBranches: 0,
        });
      }
    } finally {
      try {
        if (fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
      } catch (_e) {}
      if (inflatedPath) {
        try {
          if (fs.existsSync(inflatedPath)) fs.unlinkSync(inflatedPath);
        } catch (_e) {}
      }
    }
  };

  try {
    let finishedArchive = false;

    for await (const rawChunk of readableStream) {
      if (signal && signal.aborted) {
        throw new Error('Sincronización SEPA cancelada por el usuario.');
      }

      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      downloadedBytes += chunk.length;
      if (typeof onBytes === 'function') onBytes(downloadedBytes);

      let offset = 0;

      while (offset < chunk.length && !finishedArchive) {
        if (state === 'READING_BODY') {
          const take = Math.min(chunk.length - offset, remainingBody);
          if (tmpInnerFd !== null && take > 0) {
            fs.writeSync(tmpInnerFd, chunk, offset, take);
          }
          offset += take;
          remainingBody -= take;
          if (remainingBody === 0) {
            finalizeInnerZip();
            headerMeta = null;
            state = 'NEED_HEADER';
          }
          continue;
        }

        const needed =
          state === 'NEED_HEADER'
            ? 30
            : headerMeta.nameLen + headerMeta.extraLen;
        const missing = needed - acc.length;
        const take = Math.min(chunk.length - offset, missing);
        acc = acc.length === 0 ? chunk.subarray(offset, offset + take) : Buffer.concat([acc, chunk.subarray(offset, offset + take)]);
        offset += take;

        if (acc.length < needed) break;

        if (state === 'NEED_HEADER') {
          const sig = acc.readUInt32LE(0);
          if (sig === 0x02014b50 || sig === 0x06054b50) {
            // Reached Central Directory / EOCD: all file entries have been processed
            finishedArchive = true;
            break;
          }
          if (sig !== 0x04034b50) {
            throw new Error(`Cabecera ZIP inesperada (0x${sig.toString(16)}) en el stream SEPA.`);
          }
          const flags = acc.readUInt16LE(6);
          const method = acc.readUInt16LE(8);
          const compSize = acc.readUInt32LE(18);
          const nameLen = acc.readUInt16LE(26);
          const extraLen = acc.readUInt16LE(28);
          if ((flags & 0x08) !== 0) {
            const err = new Error('SEPA ZIP utiliza data descriptor (fallback a descarga completa).');
            err.code = 'SEPA_STREAM_NEEDS_DISK';
            throw err;
          }
          headerMeta = { flags, method, compSize, nameLen, extraLen, entryName: '' };
          acc = Buffer.alloc(0);
          state = nameLen + extraLen > 0 ? 'NEED_META' : 'READING_BODY';
          if (state === 'READING_BODY') {
            remainingBody = compSize;
            if (remainingBody === 0) {
              headerMeta = null;
              state = 'NEED_HEADER';
            }
          }
        } else if (state === 'NEED_META') {
          const entryName = acc.subarray(0, headerMeta.nameLen).toString('utf8');
          headerMeta.entryName = entryName;
          acc = Buffer.alloc(0);

          const isInnerZip =
            !entryName.endsWith('/') &&
            /\.zip$/i.test(entryName) &&
            headerMeta.compSize > 0 &&
            (headerMeta.method === 0 || headerMeta.method === 8);

          if (isInnerZip) {
            tmpInnerPath = path.join(
              os.tmpdir(),
              `sepa_stream_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.zip`
            );
            tmpInnerFd = fs.openSync(tmpInnerPath, 'w');
          }

          if (headerMeta.compSize === 0) {
            headerMeta = null;
            state = 'NEED_HEADER';
          } else {
            remainingBody = headerMeta.compSize;
            state = 'READING_BODY';
          }
        }
      }

      if (finishedArchive) {
        try {
          if (typeof readableStream.destroy === 'function') readableStream.destroy();
        } catch (_e) {}
        break;
      }
    }
  } finally {
    cleanupTmpInner();
  }

  const chainsImported = Array.from(chainSummaryMap.entries()).map(
    ([store_name, products_imported]) => ({ store_name, products_imported })
  );

  return {
    rosarioBranches: totalBranches,
    chainsImported,
    productsImported: totalProducts,
  };
}

function recordSepaImportRun({ sourceName, datasetDate, rosarioBranches, chainsImported, productsImported }) {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO sepa_imports (
      source_name, dataset_date, rosario_branches_count, rosario_chains_count,
      products_imported, chains_json, imported_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sourceName,
    datasetDate || '',
    rosarioBranches,
    chainsImported.length,
    productsImported,
    JSON.stringify(chainsImported),
    now
  );
  clearSearchCache();
}

const OFFICIAL_SEPA_FALLBACK_DATASETS = [
  { id: 'sepa_lunes', name: 'Lunes (SEPA Oficial)', url: 'https://datos.produccion.gob.ar/dataset/6f47ec76-d1ce-4e34-a7e1-621fe9b1d0b5/resource/0a9069a9-06e8-4f98-874d-da5578693290/download/sepa_lunes.zip', size_mb: null, last_modified: null },
  { id: 'sepa_martes', name: 'Martes (SEPA Oficial)', url: 'https://datos.produccion.gob.ar/dataset/6f47ec76-d1ce-4e34-a7e1-621fe9b1d0b5/resource/9dc06241-cc83-44f4-8e25-c9b1636b8bc8/download/sepa_martes.zip', size_mb: null, last_modified: null },
  { id: 'sepa_miercoles', name: 'Miércoles (SEPA Oficial)', url: 'https://datos.produccion.gob.ar/dataset/6f47ec76-d1ce-4e34-a7e1-621fe9b1d0b5/resource/1e92cd42-4f94-4071-a165-62c4cb2ce23c/download/sepa_miercoles.zip', size_mb: null, last_modified: null },
  { id: 'sepa_jueves', name: 'Jueves (SEPA Oficial)', url: 'https://datos.produccion.gob.ar/dataset/6f47ec76-d1ce-4e34-a7e1-621fe9b1d0b5/resource/d076720f-a7f0-4af8-b1d6-1b99d5a90c14/download/sepa_jueves.zip', size_mb: null, last_modified: null },
  { id: 'sepa_viernes', name: 'Viernes (SEPA Oficial)', url: 'https://datos.produccion.gob.ar/dataset/6f47ec76-d1ce-4e34-a7e1-621fe9b1d0b5/resource/91bc072a-4726-44a1-85ec-4a8467aad27e/download/sepa_viernes.zip', size_mb: null, last_modified: null },
  { id: 'sepa_sabado', name: 'Sábado (SEPA Oficial)', url: 'https://datos.produccion.gob.ar/dataset/6f47ec76-d1ce-4e34-a7e1-621fe9b1d0b5/resource/b3c3da5d-213d-41e7-8d74-f23fda0a3c30/download/sepa_sabado.zip', size_mb: null, last_modified: null },
  { id: 'sepa_domingo', name: 'Domingo (SEPA Oficial)', url: 'https://datos.produccion.gob.ar/dataset/6f47ec76-d1ce-4e34-a7e1-621fe9b1d0b5/resource/f8e75128-515a-436e-bf8d-5c63a62f2005/download/sepa_domingo.zip', size_mb: null, last_modified: null },
];

// ==================== PUBLIC API FUNCTIONS ====================
async function fetchSepaAvailableDatasets(force = false) {
  if (!force && cachedDatasets.resources.length > 0 && Date.now() - cachedDatasets.fetchedAt < 15 * 60 * 1000) {
    return cachedDatasets.resources;
  }
  try {
    const res = await requestWithRetry(
      () =>
        sepaHttpClient.get(SEPA_CKAN_URL, {
          timeout: 22000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
            Accept: 'application/json',
          },
          validateStatus: (s) => s >= 200 && s < 500,
        }),
      { retries: 2, delayMs: 600 }
    );
    if (res.status === 200 && res.data?.success && Array.isArray(res.data?.result?.resources)) {
      const zips = res.data.result.resources
        .filter((r) => String(r.format || '').toUpperCase() === 'ZIP' && r.url)
        .sort((a, b) => new Date(b.last_modified || 0) - new Date(a.last_modified || 0))
        .map((r) => ({
          id: r.id,
          name: r.name,
          url: r.url,
          size_mb: r.size ? Number((Number(r.size) / 1048576).toFixed(1)) : null,
          last_modified: r.last_modified || null,
        }));
      if (zips.length) {
        cachedDatasets = { fetchedAt: Date.now(), resources: zips };
        return zips;
      }
    }
  } catch (_err) {
    // Fallback cleanly to official known daily resource URLs if CKAN API is momentarily slow
  }
  return cachedDatasets.resources.length ? cachedDatasets.resources : OFFICIAL_SEPA_FALLBACK_DATASETS;
}

function importSepaFileFromPath({ filePath, filename, storeNameOverride = '' }) {
  const ext = path.extname(filename || filePath || '').toLowerCase();
  let result;

  if (ext === '.zip') {
    result = processSingleZipFile(filePath, { storeNameOverride });
  } else if (ext === '.csv') {
    const text = decodeSepaText(fs.readFileSync(filePath));
    result = parseAndImportSepaChain({
      productosText: text,
      storeNameOverride: storeNameOverride || 'SEPA Rosario',
    });
  } else {
    throw new Error('Formato no soportado para SEPA. Subí un archivo oficial .zip o productos.csv.');
  }

  recordSepaImportRun({
    sourceName: `Carga manual (${filename || path.basename(filePath)})`,
    datasetDate: new Date().toISOString().slice(0, 10),
    rosarioBranches: result.rosarioBranches,
    chainsImported: result.chainsImported,
    productsImported: result.productsImported,
  });

  return {
    ok: true,
    ...result,
  };
}

function importSepaUploadedFile({ buffer, filename, storeNameOverride = '' }) {
  const ext = path.extname(filename || '').toLowerCase();
  let result;

  if (ext === '.zip') {
    const tmpZip = path.join(
      os.tmpdir(),
      `sepa_upload_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.zip`
    );
    try {
      fs.writeFileSync(tmpZip, buffer);
      result = processSingleZipFile(tmpZip, { storeNameOverride });
    } finally {
      try {
        if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
      } catch (_e) {}
    }
  } else if (ext === '.csv') {
    const text = decodeSepaText(buffer);
    result = parseAndImportSepaChain({
      productosText: text,
      storeNameOverride: storeNameOverride || 'SEPA Rosario',
    });
  } else {
    throw new Error('Formato no soportado para SEPA. Subí un archivo oficial .zip o productos.csv.');
  }

  recordSepaImportRun({
    sourceName: `Carga manual (${filename})`,
    datasetDate: new Date().toISOString().slice(0, 10),
    rosarioBranches: result.rosarioBranches,
    chainsImported: result.chainsImported,
    productsImported: result.productsImported,
  });

  return {
    ok: true,
    ...result,
  };
}

async function startOfficialSepaSync({ resourceUrl = '', datasetName = '' } = {}) {
  if (syncState.running) {
    return { started: false, already_running: true, sync: getPublicSyncState() };
  }

  let targetUrl = resourceUrl;
  let targetName = datasetName;
  let targetDate = '';

  if (!targetUrl) {
    const datasets = await fetchSepaAvailableDatasets(true);
    if (!datasets.length) {
      throw new Error(
        'No se pudo obtener la lista de datasets desde datos.produccion.gob.ar. También podés descargar el ZIP oficial desde el navegador y subirlo manualmente.'
      );
    }
    targetUrl = datasets[0].url;
    targetName = datasets[0].name;
    targetDate = datasets[0].last_modified || '';
    syncState.total_mb = datasets[0].size_mb || 0;
  }

  const ctrl = new AbortController();
  syncState.running = true;
  syncState.phase = 'streaming_rosario';
  syncState.dataset_name = targetName || 'SEPA Diario Oficial';
  syncState.dataset_url = targetUrl;
  syncState.current_chain = '';
  syncState.downloaded_mb = 0;
  syncState.chains_scanned = 0;
  syncState.rosario_chains_found = 0;
  syncState.products_imported = 0;
  syncState.started_at = new Date().toISOString();
  syncState.finished_at = null;
  syncState.last_error = null;
  syncState.abortController = ctrl;

  // Run true incremental streaming parse asynchronously so HTTP response returns immediately
  // and Rosario chains become searchable LIVE as each inner chain ZIP finishes arriving!
  setImmediate(async () => {
    let partialBranches = 0;
    let partialProducts = 0;
    const partialChainMap = new Map();

    try {
      const response = await sepaHttpClient.get(targetUrl, {
        responseType: 'stream',
        signal: ctrl.signal,
        timeout: 0,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          Accept: 'application/zip, application/octet-stream, */*',
        },
      });

      const contentLen = Number(response.headers['content-length'] || 0);
      const contentRange = String(response.headers['content-range'] || '');
      const rangeTotal = contentRange.includes('/') ? Number(contentRange.split('/')[1]) : 0;
      const totalBytes = contentLen || rangeTotal;
      if (totalBytes > 0) {
        syncState.total_mb = Number((totalBytes / 1048576).toFixed(1));
      }

      const result = await streamProcessSepaMasterZip(response.data, {
        signal: ctrl.signal,
        onBytes: (bytes) => {
          syncState.downloaded_mb = Number((bytes / 1048576).toFixed(1));
        },
        onChainProgress: ({
          entryName,
          scannedDelta,
          rosarioFoundDelta,
          productsDelta,
          chainsImported = [],
          rosarioBranches = 0,
        }) => {
          syncState.chains_scanned += scannedDelta;
          syncState.rosario_chains_found += rosarioFoundDelta;
          syncState.products_imported += productsDelta;
          partialBranches += rosarioBranches;
          partialProducts += productsDelta;
          for (const c of chainsImported) {
            syncState.current_chain = c.store_name;
            partialChainMap.set(
              c.store_name,
              (partialChainMap.get(c.store_name) || 0) + c.products_imported
            );
          }
          if (productsDelta > 0) {
            console.log(
              `[SEPA-STREAM] +${productsDelta} precios Rosario importados (${chainsImported
                .map((c) => c.store_name)
                .join(', ')}) [${syncState.downloaded_mb}/${syncState.total_mb} MB]`
            );
          } else if (entryName) {
            syncState.current_chain = path.basename(entryName);
          }
        },
      });

      syncState.products_imported = result.productsImported;
      recordSepaImportRun({
        sourceName: `SEPA Oficial (${syncState.dataset_name})`,
        datasetDate: targetDate,
        rosarioBranches: result.rosarioBranches,
        chainsImported: result.chainsImported,
        productsImported: result.productsImported,
      });

      syncState.phase = 'done';
      syncState.finished_at = new Date().toISOString();
      console.log(
        `[SEPA-SYNC] Importación oficial Rosario finalizada: ${result.productsImported} precios en ${result.chainsImported.length} cadenas (${result.rosarioBranches} sucursales).`
      );
    } catch (err) {
      // Preserve any Rosario chains already streamed & imported into SQLite before cancel/error
      if (partialProducts > 0) {
        const partialChains = Array.from(partialChainMap.entries()).map(
          ([store_name, products_imported]) => ({ store_name, products_imported })
        );
        recordSepaImportRun({
          sourceName: `SEPA Oficial parcial (${syncState.dataset_name})`,
          datasetDate: targetDate,
          rosarioBranches: partialBranches,
          chainsImported: partialChains,
          productsImported: partialProducts,
        });
      }
      syncState.phase = ctrl.signal.aborted ? 'cancelled' : 'error';
      syncState.last_error = ctrl.signal.aborted
        ? partialProducts > 0
          ? `Sincronización detenida tras importar ${partialProducts} precios oficiales de Rosario.`
          : 'Sincronización SEPA cancelada por el usuario.'
        : err.message || 'Error descargando o procesando SEPA.';
      syncState.finished_at = new Date().toISOString();
      console.warn('[SEPA-SYNC] Finalizó con estado:', syncState.phase, syncState.last_error);
    } finally {
      syncState.running = false;
      syncState.abortController = null;
    }
  });

  return { started: true, sync: getPublicSyncState() };
}

function cancelSepaSync() {
  if (syncState.running && syncState.abortController) {
    syncState.abortController.abort();
    return { cancelled: true };
  }
  return { cancelled: false };
}

function getPublicSyncState() {
  return {
    running: syncState.running,
    phase: syncState.phase,
    dataset_name: syncState.dataset_name,
    dataset_url: syncState.dataset_url,
    current_chain: syncState.current_chain,
    downloaded_mb: syncState.downloaded_mb,
    total_mb: syncState.total_mb,
    chains_scanned: syncState.chains_scanned,
    rosario_chains_found: syncState.rosario_chains_found,
    products_imported: syncState.products_imported,
    started_at: syncState.started_at,
    finished_at: syncState.finished_at,
    last_error: syncState.last_error,
  };
}

function getSepaStoreStats() {
  try {
    return db
      .prepare(
        `SELECT
           s.id,
           s.name,
           s.type,
           COUNT(pr.id) AS products_count,
           MAX(pr.updated_at) AS last_updated_at
         FROM prices pr
         JOIN stores s ON s.id = pr.store_id
         WHERE pr.source_type = 'sepa'
         GROUP BY s.id
         ORDER BY products_count DESC`
      )
      .all();
  } catch (_e) {
    return [];
  }
}

async function getSepaStatus({ refreshDatasets = false } = {}) {
  const datasets = await fetchSepaAvailableDatasets(refreshDatasets);
  let latestImport = null;
  try {
    const row = db
      .prepare('SELECT * FROM sepa_imports ORDER BY id DESC LIMIT 1')
      .get();
    if (row) {
      latestImport = {
        ...row,
        chains: JSON.parse(row.chains_json || '[]'),
      };
    }
  } catch (_e) {}

  return {
    portal_url: SEPA_PORTAL_URL,
    sync: getPublicSyncState(),
    available_datasets: datasets.slice(0, 7),
    latest_import: latestImport,
    sepa_stores: getSepaStoreStats(),
  };
}

module.exports = {
  SEPA_PORTAL_URL,
  CHAIN_NAME_MAP,
  fetchSepaAvailableDatasets,
  startOfficialSepaSync,
  cancelSepaSync,
  importSepaUploadedFile,
  importSepaFileFromPath,
  getSepaStatus,
  getSepaStoreStats,
  parseAndImportSepaChain,
  processSingleZipFile,
  streamProcessSepaMasterZip,
  isRosarioBranch,
};
