const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { runMigrations, getAppliedMigrations } = require('./migrations');

const DB_DIR = path.join(__dirname);
const DB_PATH = path.join(DB_DIR, 'precios_rosario.sqlite');

if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const INITIAL_STORES = [
  // Súper Rosarinos (Locales)
  {
    name: 'La Gallega',
    type: 'supermercado',
    zone: 'Rosario / Funes',
    base_url: 'https://www.lagallega.com.ar',
    adapter_type: 'rosario_html',
  },
  {
    name: 'La Reina',
    type: 'supermercado',
    zone: 'Rosario',
    base_url: 'https://www.lareinaonline.com.ar',
    adapter_type: 'rosario_html',
  },
  {
    name: 'Supermercados DAR',
    type: 'supermercado',
    zone: 'Rosario / Gran Rosario',
    base_url: 'https://www.darentucasa.com.ar',
    adapter_type: 'rosario_html',
  },
  {
    name: 'Supermercados Arcoiris',
    type: 'supermercado',
    zone: 'Rosario',
    base_url: 'https://www.arcoirisencasa.com.ar',
    adapter_type: 'rosario_html',
  },
  // Comercios Exclusivos de Rosario (API Pública WooCommerce en vivo)
  {
    name: 'Almacén Saludable Rosario',
    type: 'supermercado',
    zone: 'Rosario (Salta 2055 · Dietética y Almacén)',
    base_url: 'https://almacensaludablerosario.com',
    adapter_type: 'woocommerce_api',
  },
  {
    name: 'Vinoteca Campos Rosario',
    type: 'supermercado',
    zone: 'Rosario (Sucursales · Bebidas y Vinos)',
    base_url: 'https://vinotecacampos.com.ar',
    adapter_type: 'woocommerce_api',
  },
  {
    name: 'AmproWINE Rosario',
    type: 'supermercado',
    zone: 'Rosario (Proveeduría, Vinos y Delicatessen)',
    base_url: 'https://amprowine.com.ar',
    adapter_type: 'woocommerce_api',
  },
  {
    name: 'Dietética Manantial Rosario',
    type: 'supermercado',
    zone: 'Rosario (Dietética y Almacén Natural)',
    base_url: 'https://dieteticamanantial.com.ar',
    adapter_type: 'woocommerce_api',
  },
  {
    name: 'Pellegrini Pet Shop Rosario',
    type: 'supermercado',
    zone: 'Rosario (Av. Pellegrini · Mascotas y Alimentos)',
    base_url: 'https://pellegrinipetshop.com.ar',
    adapter_type: 'woocommerce_api',
  },
  {
    name: 'Distribuidora Pop',
    type: 'distribuidora',
    zone: 'Rosario (Kiosco, Perfumería y Limpieza)',
    base_url: 'https://distribuidorapop.com.ar',
    adapter_type: 'woocommerce_api',
  },
  {
    name: 'Red Farma Shop',
    type: 'supermercado',
    zone: 'Rosario (Farmacia, Perfumería y Limpieza)',
    base_url: 'https://redfarmashop.com',
    adapter_type: 'woocommerce_api',
  },
  {
    name: 'DECROUS Rosario',
    type: 'supermercado',
    zone: 'Rosario (Limpieza · Fabricación Propia)',
    base_url: 'https://decrous.com.ar',
    adapter_type: 'woocommerce_api',
  },
  // Comercios Exclusivos de Rosario (Catálogo Público Tiendanube SSR en vivo)
  {
    name: 'Dietética Callao Rosario',
    type: 'supermercado',
    zone: 'Rosario (Av. Callao · Dietética y Almacén)',
    base_url: 'https://dieteticacallao.com.ar',
    adapter_type: 'tiendanube_html',
  },
  {
    name: 'Café Magin Rosario',
    type: 'supermercado',
    zone: 'Rosario (Tostadora de Café e Infusiones)',
    base_url: 'https://cafemagin.com.ar',
    adapter_type: 'tiendanube_html',
  },
  {
    name: 'Lácteos El Puente',
    type: 'supermercado',
    zone: 'Rosario / Online (Lácteos y Quesos)',
    base_url: 'https://elpuente9.mitiendanube.com',
    adapter_type: 'tiendanube_html',
  },
  {
    name: 'Vinoteca Grado 14',
    type: 'supermercado',
    zone: 'Rosario (Vinoteca y Bebidas)',
    base_url: 'https://www.grado14.com.ar',
    adapter_type: 'tiendanube_html',
  },
  {
    name: 'Lo de Granado',
    type: 'supermercado',
    zone: 'Rosario (Vinoteca y Delicatessen)',
    base_url: 'https://www.lodegranado.com.ar',
    adapter_type: 'tiendanube_html',
  },
  // Catálogos Públicos SSR de Rosario y Gran Rosario en vivo (con caché 15m)
  {
    name: 'Golosinas Cafferata Rosario',
    type: 'mayorista',
    zone: 'Rosario (Golosinas y Almacén Mayorista)',
    base_url: 'https://cafferata-cart-flow.lovable.app',
    adapter_type: 'cafferata_html',
  },
  {
    name: 'Comercial Padano',
    type: 'mayorista',
    zone: 'Rosario (Mayorista Alimentos y Bebidas)',
    base_url: 'https://www.padano.com.ar',
    adapter_type: 'padano_html',
  },
  {
    name: 'Mayorista Mendoza',
    type: 'mayorista',
    zone: 'Villa Gobernador Gálvez (Mayorista · Pedix)',
    base_url: 'https://tiendas.pedix.app/comercio/mayoristamendoza/',
    adapter_type: 'pedix_html',
  },
  {
    name: 'Vintage Vinoteca',
    type: 'supermercado',
    zone: 'Rosario (Vinoteca Online)',
    base_url: 'https://vintagevinoteca.com.ar',
    adapter_type: 'vintage_html',
  },
  // Cadenas Nacionales en Rosario y Referencia Online (API Pública VTEX)
  {
    name: 'Carrefour Rosario',
    type: 'supermercado',
    zone: 'Rosario',
    base_url: 'https://www.carrefour.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'Disco Rosario',
    type: 'supermercado',
    zone: 'Rosario (Grupo Cencosud)',
    base_url: 'https://www.disco.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'Jumbo Rosario',
    type: 'supermercado',
    zone: 'Rosario',
    base_url: 'https://www.jumbo.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'Vea Rosario',
    type: 'supermercado',
    zone: 'Rosario',
    base_url: 'https://www.vea.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'ChangoMâs Rosario',
    type: 'supermercado',
    zone: 'Rosario / Gran Rosario',
    base_url: 'https://www.masonline.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'Supermercados Día Rosario',
    type: 'supermercado',
    zone: 'Rosario',
    base_url: 'https://diaonline.supermercadosdia.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'Supermercados Josimar',
    type: 'supermercado',
    zone: 'Cadena Nacional (Súper y Carnicería)',
    base_url: 'https://www.josimar.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'Supermercados Toledo',
    type: 'supermercado',
    zone: 'Cadena Nacional (Súper y Carnicería)',
    base_url: 'https://www.toledodigital.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'Farmacity Rosario',
    type: 'supermercado',
    zone: 'Rosario (Farmacia, Higiene y Perfumería)',
    base_url: 'https://www.farmacity.com',
    adapter_type: 'vtex',
  },
  {
    name: 'Simplicity',
    type: 'supermercado',
    zone: 'Rosario / Online (Perfumería y Hogar)',
    base_url: 'https://www.simplicity.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'Perfumerías Pigmento',
    type: 'supermercado',
    zone: 'Cadena Nacional (Perfumería e Higiene)',
    base_url: 'https://www.perfumeriaspigmento.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'FarmaPlus',
    type: 'supermercado',
    zone: 'Cadena Nacional (Farmacia y Cuidado Personal)',
    base_url: 'https://www.farmaplus.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'Perfumerías Las Margaritas',
    type: 'supermercado',
    zone: 'Cadena Nacional (Perfumería e Higiene)',
    base_url: 'https://www.lasmargaritas.com.ar',
    adapter_type: 'vtex',
  },
  {
    name: 'Hiper Libertad Rosario',
    type: 'supermercado',
    zone: 'Rosario',
    base_url: 'https://www.hiperlibertad.com.ar',
    adapter_type: 'vtex',
  },
  // Cadenas en Rosario vía SEPA Oficial / Precios Claros (Res. 12/2016 · sin evasión anti-bot)
  {
    name: 'La Anónima Rosario',
    type: 'supermercado',
    zone: 'Rosario / Gran Rosario (SEPA Oficial)',
    base_url: 'https://www.laanonima.com.ar',
    adapter_type: 'sepa_official',
  },
  {
    name: 'Coto Rosario',
    type: 'supermercado',
    zone: 'Rosario (SEPA Oficial)',
    base_url: 'https://www.cotodigital.com.ar',
    adapter_type: 'sepa_official',
  },
  // Mayoristas y Distribuidoras de Rosario
  {
    name: 'Imán Mayorista',
    type: 'mayorista',
    zone: 'Rosario (Av. Perón 6623)',
    base_url: 'https://www.mayoristaiman.com.ar',
    adapter_type: 'rosario_html',
  },
  {
    name: 'Tyna Mayorista',
    type: 'mayorista',
    zone: 'Rosario (Av. Perón 6970)',
    base_url: 'https://www.tyna.com.ar',
    adapter_type: 'tyna_api',
  },
  {
    name: 'DR Distribuciones',
    type: 'distribuidora',
    zone: 'Rosario / Funes',
    base_url: 'https://www.drautoservicio.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Micro GO (Micropack)',
    type: 'mayorista',
    zone: 'Rosario',
    base_url: 'https://micropack.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Beco Distribuciones',
    type: 'distribuidora',
    zone: 'Rosario (Av. Alberdi y Av. Portugal)',
    base_url: 'https://becodistribuciones.com',
    adapter_type: 'distributor_file',
  },
  {
    name: '1920 Distribuidora',
    type: 'distribuidora',
    zone: 'Rosario (Bebidas · Lista online)',
    base_url: 'https://1920distribuidora.com',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Makro Rosario',
    type: 'mayorista',
    zone: 'Rosario (Circunvalación)',
    base_url: 'https://www.makro.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Parodi Mayorista',
    type: 'mayorista',
    zone: 'Rosario (Bv. 27 de Febrero)',
    base_url: 'https://www.parodimayorista.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'DR Distribuciones Rosario',
    type: 'mayorista',
    zone: 'Rosario (Alimentos y Bebidas)',
    base_url: 'https://www.drrosario.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'SIO Global',
    type: 'distribuidora',
    zone: 'Rosario / VGG / Funes / Roldán',
    base_url: 'https://www.sioglobal.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Rosario Mayorista MC',
    type: 'mayorista',
    zone: 'Rosario (Limpieza y Polirrubro)',
    base_url: 'https://rosariomayorista.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'America Distribuidora',
    type: 'distribuidora',
    zone: 'Rosario (Almacén y Kiosco)',
    base_url: 'https://americadist.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'JS Distribuidora',
    type: 'distribuidora',
    zone: 'Rosario (Mayorista / Distribuidora)',
    base_url: 'https://distribuidorajs.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Canaima Espacio de Sabores',
    type: 'supermercado',
    zone: 'Rosario (Vinoteca y Sabores)',
    base_url: 'https://canaimasabores.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Nankin Distribuciones',
    type: 'distribuidora',
    zone: 'Rosario y Región (Kiosco y Golosinas)',
    base_url: 'https://nankin.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'El Emporio de Las Golosinas',
    type: 'distribuidora',
    zone: 'Rosario (Kiosco y Golosinas)',
    base_url: 'https://emporiogolosinas.com',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Distribuidora Milenium S.A.',
    type: 'mayorista',
    zone: 'Rosario (Golosinas y Kiosco)',
    base_url: 'https://www.distribuidoramilenium.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Bellotti S.R.L.',
    type: 'distribuidora',
    zone: 'Rosario (Artículos de Limpieza)',
    base_url: 'https://bellottisrl.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Brilla Limpio',
    type: 'distribuidora',
    zone: 'Rosario (Artículos de Limpieza)',
    base_url: 'https://brillalimpiosrl.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'COGLI',
    type: 'distribuidora',
    zone: 'Rosario (Artículos de Limpieza)',
    base_url: 'https://cogli.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Único Supermercado',
    type: 'supermercado',
    zone: 'Rosario (Lavalle · Supermercado)',
    base_url: 'https://supermercadounicolavalle.com.ar',
    adapter_type: 'distributor_file',
  },
  {
    name: 'Todo Chen',
    type: 'supermercado',
    zone: 'Rosario (Supermercado · Góndola EAN)',
    base_url: 'https://superlative-selkie-244013.netlify.app',
    adapter_type: 'distributor_file',
  },
];

function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK(type IN ('supermercado', 'mayorista', 'distribuidora')),
      zone TEXT NOT NULL,
      base_url TEXT NOT NULL,
      adapter_type TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ean TEXT UNIQUE,
      normalized_name TEXT NOT NULL,
      brand TEXT DEFAULT '',
      image_url TEXT DEFAULT '',
      unit_value REAL DEFAULT 1,
      unit_type TEXT NOT NULL DEFAULT 'u' CHECK(unit_type IN ('g', 'kg', 'ml', 'l', 'u'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_products_ean
      ON products(ean) WHERE ean IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_products_normalized_name
      ON products(normalized_name);

    CREATE TABLE IF NOT EXISTS prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      store_id INTEGER NOT NULL,
      price REAL NOT NULL,
      promo_text TEXT DEFAULT '',
      unit_price REAL,
      in_stock INTEGER NOT NULL DEFAULT 1,
      product_url TEXT DEFAULT '',
      raw_name TEXT DEFAULT '',
      pack_qty INTEGER NOT NULL DEFAULT 1,
      bulk_price REAL,
      is_fallback INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE,
      UNIQUE(product_id, store_id)
    );

    CREATE INDEX IF NOT EXISTS idx_prices_store_id ON prices(store_id);
    CREATE INDEX IF NOT EXISTS idx_prices_product_id ON prices(product_id);
    CREATE INDEX IF NOT EXISTS idx_prices_updated_at ON prices(updated_at);

    CREATE TABLE IF NOT EXISTS search_cache (
      query_key TEXT PRIMARY KEY,
      results_json TEXT NOT NULL,
      adapter_status_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS price_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      store_id INTEGER NOT NULL,
      price REAL NOT NULL,
      unit_price REAL,
      is_fallback INTEGER NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_price_history_prod_time
      ON price_history(product_id, recorded_at);
    CREATE INDEX IF NOT EXISTS idx_price_history_prod_store
      ON price_history(product_id, store_id, recorded_at);

    CREATE TABLE IF NOT EXISTS bank_promos (
      id TEXT PRIMARY KEY,
      bank_name TEXT NOT NULL,
      title TEXT NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'MODO / Tarjeta',
      percent REAL NOT NULL,
      cap REAL,
      cap_period TEXT NOT NULL DEFAULT 'monthly',
      cap_group_id TEXT NOT NULL DEFAULT '',
      min_purchase REAL DEFAULT 0,
      days_json TEXT NOT NULL,
      store_scope TEXT NOT NULL DEFAULT 'all_super',
      store_matches_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT DEFAULT '',
      is_custom INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS saved_lists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      items_json TEXT NOT NULL,
      last_best_total REAL DEFAULT 0,
      last_quoted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rosario_basket_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      total_best REAL NOT NULL,
      total_avg REAL NOT NULL,
      items_count INTEGER NOT NULL,
      items_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
  `);

  // Run versioned, idempotent schema migrations (adds is_uploaded, cap_period, cap_group_id, FTS5)
  const applied = runMigrations(db);
  if (applied.length > 0) {
    console.log(`[DB] Migraciones aplicadas: ${applied.join(', ')}`);
  }

  const upsertInitialStore = db.prepare(`
    INSERT INTO stores (name, type, zone, base_url, adapter_type)
    VALUES (@name, @type, @zone, @base_url, @adapter_type)
    ON CONFLICT(name) DO UPDATE SET
      type = excluded.type,
      zone = excluded.zone,
      base_url = excluded.base_url,
      adapter_type = excluded.adapter_type
  `);

  const seedTransaction = db.transaction((stores) => {
    for (const store of stores) {
      upsertInitialStore.run(store);
    }
  });

  seedTransaction(INITIAL_STORES);
  seedBankPromos();
}

const INITIAL_BANK_PROMOS = [
  {
    id: 'bsf_gallega_nfc',
    bank_name: 'Banco Santa Fe',
    title: '50% NFC Visa en La Gallega',
    payment_method: 'Visa NFC celular (Paquete)',
    percent: 50,
    cap: 25000,
    cap_period: 'monthly',
    cap_group_id: 'bsf_gallega_mensual',
    min_purchase: 0,
    days: [6, 0], // Sábado, Domingo
    store_scope: 'specific',
    store_matches: ['la gallega'],
    notes: 'Sábados y Domingos pagando sin contacto (NFC) con Visa Crédito Banco Santa Fe. Comparte tope mensual $25.000 con promo viernes.',
  },
  {
    id: 'bsf_gallega_vie',
    bank_name: 'Banco Santa Fe',
    title: '30% Crédito en La Gallega',
    payment_method: 'Crédito Visa / Master',
    percent: 30,
    cap: 25000,
    cap_period: 'monthly',
    cap_group_id: 'bsf_gallega_mensual',
    min_purchase: 0,
    days: [5], // Viernes
    store_scope: 'specific',
    store_matches: ['la gallega'],
    notes: 'Viernes con crédito física Visa/Mastercard Banco Santa Fe (clientes paquete). Comparte tope mensual $25.000 con NFC.',
  },
  {
    id: 'bsf_reina_lun',
    bank_name: 'Banco Santa Fe · MODO',
    title: '20% MODO en La Reina',
    payment_method: 'QR MODO / Banco Santa Fe',
    percent: 20,
    cap: 15000,
    min_purchase: 0,
    days: [1], // Lunes
    store_scope: 'specific',
    store_matches: ['la reina'],
    notes: 'Lunes pagando con MODO / tarjetas Banco Santa Fe en Supermercados La Reina.',
  },
  {
    id: 'billetera_sf_casar',
    bank_name: 'Billetera Santa Fe',
    title: '20% Súper Rosarinos (Plus Pagos)',
    payment_method: 'Saldo Billetera SF / Plus Pagos',
    percent: 20,
    cap: 10000,
    min_purchase: 0,
    days: [0, 1, 2, 3, 4, 5, 6],
    store_scope: 'rosarinos',
    store_matches: ['la gallega', 'la reina', 'dar', 'arcoiris'],
    notes: 'Supermercados rosarinos adheridos (CASAR). Tope mensual $10.000 con saldo en cuenta.',
  },
  {
    id: 'bmr_jueves',
    bank_name: 'Banco Municipal de Rosario',
    title: '20% Jueves en Supermercados',
    payment_method: 'Débito / Crédito BMR',
    percent: 20,
    cap: 12000,
    min_purchase: 0,
    days: [4], // Jueves
    store_scope: 'all_super',
    store_matches: [],
    notes: 'Jueves en supermercados adheridos de Rosario con tarjetas del Banco Municipal.',
  },
  {
    id: 'bna_modo_mie',
    bank_name: 'Banco Nación · BNA+ MODO',
    title: '30% Miércoles en Cadenas',
    payment_method: 'Crédito BNA vía MODO',
    percent: 30,
    cap: 12000,
    cap_period: 'weekly',
    cap_group_id: '',
    min_purchase: 0,
    days: [3], // Miércoles
    store_scope: 'all_super',
    store_matches: [],
    notes: 'Miércoles en supermercados adheridos con crédito Visa/Mastercard BNA desde MODO BNA+. Tope $12.000/semana.',
  },
  {
    id: 'modo_galicia_macro_santander',
    bank_name: 'Galicia / Macro / Santander · MODO',
    title: '25% Mar y Jue en Cadenas',
    payment_method: 'QR MODO (Crédito / Débito)',
    percent: 25,
    cap: 20000,
    min_purchase: 0,
    days: [2, 4], // Martes y Jueves
    store_scope: 'cadenas',
    store_matches: ['carrefour', 'disco', 'jumbo', 'vea', 'changomâs', 'changomas', 'día', 'dia', 'libertad'],
    notes: 'Martes y Jueves en Jumbo, Disco, Vea, Carrefour, ChangoMâs y Día pagando con MODO. Tope $20.000/mes.',
  },
  {
    id: 'credicoop_modo',
    bank_name: 'Banco Credicoop · Cabal MODO',
    title: '25% Mié y Vie en Súper',
    payment_method: 'Cabal / MODO Credicoop',
    percent: 25,
    cap: 15000,
    min_purchase: 0,
    days: [3, 5], // Miércoles y Viernes
    store_scope: 'all_super',
    store_matches: [],
    notes: 'Miércoles y Viernes en La Reina, La Gallega y cadenas adheridas con Cabal / MODO.',
  },
  {
    id: 'mercado_pago_qr',
    bank_name: 'Mercado Pago',
    title: '15% QR en Carrefour / ChangoMâs / Día',
    payment_method: 'QR Mercado Pago',
    percent: 15,
    cap: 10000,
    cap_period: 'weekly',
    cap_group_id: '',
    min_purchase: 0,
    days: [2, 4, 5], // Martes, Jueves, Viernes
    store_scope: 'specific',
    store_matches: ['carrefour', 'changomâs', 'changomas', 'día', 'dia'],
    notes: 'Martes en ChangoMâs, Jueves/Viernes en Carrefour y días seleccionados en Día pagando con QR. Tope semanal $10.000.',
  },
  {
    id: 'naranja_x_super',
    bank_name: 'Naranja X',
    title: '25% Mar y Jue (o Plan Zeta)',
    payment_method: 'Tarjeta Naranja X',
    percent: 25,
    cap: 15000,
    min_purchase: 0,
    days: [2, 4], // Martes y Jueves
    store_scope: 'specific',
    store_matches: ['changomâs', 'changomas', 'día', 'dia', 'jumbo', 'vea'],
    notes: 'Martes y Jueves en ChangoMâs, Día, Jumbo y Vea. También opciones sin interés en Plan Zeta.',
  },
  {
    id: 'personal_pay_finde',
    bank_name: 'Personal Pay',
    title: '20% Finde en Supermercados',
    payment_method: 'Tarjeta Visa Personal Pay',
    percent: 20,
    cap: 10000,
    min_purchase: 0,
    days: [5, 6, 0], // Vie, Sáb, Dom
    store_scope: 'all_super',
    store_matches: [],
    notes: 'Viernes a Domingo en supermercados adheridos según nivel de usuario. Tope $10.000.',
  },
  {
    id: 'mi_carrefour',
    bank_name: 'Tarjeta Mi Carrefour',
    title: '15% Todos los días en Carrefour',
    payment_method: 'Mi Carrefour Crédito / Prepaga',
    percent: 15,
    cap: null,
    min_purchase: 0,
    days: [0, 1, 2, 3, 4, 5, 6],
    store_scope: 'specific',
    store_matches: ['carrefour'],
    notes: '15% en productos seleccionados / compras con Tarjeta Mi Carrefour (sin tope en promo vigente).',
  },
  {
    id: 'cencosud_jumbovea',
    bank_name: 'Tarjeta Cencosud · Jumbo+',
    title: '20% Mar y Jue en Jumbo y Vea',
    payment_method: 'Tarjeta Cencosud',
    percent: 20,
    cap: 18000,
    min_purchase: 0,
    days: [2, 4],
    store_scope: 'specific',
    store_matches: ['jumbo', 'vea'],
    notes: '20% en Jumbo y Vea Rosario con Tarjeta Cencosud. Tope $18.000.',
  },
  {
    id: 'mayorista_efectivo',
    bank_name: 'Mayoristas Rosario',
    title: '5% Efectivo / Transferencia',
    payment_method: 'Efectivo / Transferencia',
    percent: 5,
    cap: null,
    min_purchase: 0,
    days: [0, 1, 2, 3, 4, 5, 6],
    store_scope: 'mayoristas',
    store_matches: [],
    notes: 'Bonificación habitual por pago contado/transferencia en mayoristas y distribuidoras locales.',
  },
];

function seedBankPromos() {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO bank_promos (
      id, bank_name, title, payment_method, percent, cap, cap_period, cap_group_id, min_purchase,
      days_json, store_scope, store_matches_json, notes, is_custom, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `);

  const tx = db.transaction((promos) => {
    for (const p of promos) {
      stmt.run(
        p.id,
        p.bank_name,
        p.title,
        p.payment_method,
        p.percent,
        p.cap,
        p.cap_period || 'monthly',
        p.cap_group_id || '',
        p.min_purchase || 0,
        JSON.stringify(p.days),
        p.store_scope,
        JSON.stringify(p.store_matches || []),
        p.notes || '',
        now
      );
    }
  });
  tx(INITIAL_BANK_PROMOS);
}

function mapPromoRow(row) {
  return {
    id: row.id,
    bank_name: row.bank_name,
    title: row.title,
    payment_method: row.payment_method,
    percent: Number(row.percent),
    cap: row.cap !== null && row.cap !== undefined ? Number(row.cap) : null,
    cap_period: row.cap_period || 'monthly',
    cap_group_id: row.cap_group_id || '',
    min_purchase: Number(row.min_purchase || 0),
    days: JSON.parse(row.days_json || '[]'),
    store_scope: row.store_scope,
    store_matches: JSON.parse(row.store_matches_json || '[]'),
    notes: row.notes || '',
    is_custom: Boolean(row.is_custom),
    updated_at: row.updated_at,
  };
}

function getAllBankPromos() {
  const rows = db
    .prepare('SELECT * FROM bank_promos ORDER BY is_custom DESC, percent DESC, bank_name ASC')
    .all();
  return rows.map(mapPromoRow);
}

function upsertBankPromo(promo) {
  const now = new Date().toISOString();
  const id =
    promo.id ||
    `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const days = Array.isArray(promo.days) && promo.days.length ? promo.days : [0, 1, 2, 3, 4, 5, 6];
  const storeMatches = Array.isArray(promo.store_matches) ? promo.store_matches : [];
  const capVal =
    promo.cap === '' || promo.cap === null || promo.cap === undefined || Number(promo.cap) <= 0
      ? null
      : Number(promo.cap);
  const capPeriod = ['monthly', 'weekly', 'per_tx'].includes(promo.cap_period)
    ? promo.cap_period
    : 'monthly';
  const capGroupId = String(promo.cap_group_id || '').trim();

  db.prepare(
    `INSERT INTO bank_promos (
      id, bank_name, title, payment_method, percent, cap, cap_period, cap_group_id, min_purchase,
      days_json, store_scope, store_matches_json, notes, is_custom, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      bank_name = excluded.bank_name,
      title = excluded.title,
      payment_method = excluded.payment_method,
      percent = excluded.percent,
      cap = excluded.cap,
      cap_period = excluded.cap_period,
      cap_group_id = excluded.cap_group_id,
      min_purchase = excluded.min_purchase,
      days_json = excluded.days_json,
      store_scope = excluded.store_scope,
      store_matches_json = excluded.store_matches_json,
      notes = excluded.notes,
      updated_at = excluded.updated_at`
  ).run(
    id,
    String(promo.bank_name || '').trim(),
    String(promo.title || '').trim(),
    String(promo.payment_method || 'Tarjeta / MODO').trim(),
    Number(promo.percent) || 0,
    capVal,
    capPeriod,
    capGroupId,
    Number(promo.min_purchase || 0),
    JSON.stringify(days),
    promo.store_scope || 'all_super',
    JSON.stringify(storeMatches),
    String(promo.notes || '').trim(),
    promo.is_custom !== undefined ? (promo.is_custom ? 1 : 0) : 1,
    now
  );

  const saved = db.prepare('SELECT * FROM bank_promos WHERE id = ?').get(id);
  return mapPromoRow(saved);
}

function deleteBankPromo(id) {
  const info = db.prepare('DELETE FROM bank_promos WHERE id = ?').run(id);
  return info.changes > 0;
}

function getAllStores() {
  return db.prepare('SELECT * FROM stores ORDER BY id ASC').all();
}

function getStoreByName(name) {
  return db.prepare('SELECT * FROM stores WHERE LOWER(name) = LOWER(?)').get(name);
}

function getStoreById(id) {
  return db.prepare('SELECT * FROM stores WHERE id = ?').get(id);
}

function upsertStore({ name, type = 'distribuidora', zone = 'Rosario', base_url = '', adapter_type = 'distributor_file' }) {
  const existing = getStoreByName(name);
  if (existing) return existing;

  const info = db
    .prepare(
      `INSERT INTO stores (name, type, zone, base_url, adapter_type)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(name, type, zone, base_url, adapter_type);

  return getStoreById(info.lastInsertRowid);
}

function upsertProductAndPrice({
  ean,
  normalized_name,
  brand = '',
  image_url = '',
  unit_value = 1,
  unit_type = 'u',
  store_id,
  price,
  promo_text = '',
  unit_price = null,
  in_stock = 1,
  product_url = '',
  raw_name = '',
  pack_qty = 1,
  bulk_price = null,
  is_fallback = 0,
  is_uploaded = 0,
}) {
  const cleanEan = ean && String(ean).trim().length >= 8 ? String(ean).trim() : null;
  let product = null;

  if (cleanEan) {
    product = db.prepare('SELECT * FROM products WHERE ean = ?').get(cleanEan);
  }

  if (!product) {
    product = db
      .prepare(
        `SELECT * FROM products
         WHERE normalized_name = ? AND unit_value = ? AND unit_type = ?
         LIMIT 1`
      )
      .get(normalized_name, unit_value, unit_type);
  }

  if (!product) {
    const info = db
      .prepare(
        `INSERT INTO products (ean, normalized_name, brand, image_url, unit_value, unit_type)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(cleanEan, normalized_name, brand, image_url, unit_value, unit_type);
    product = db.prepare('SELECT * FROM products WHERE id = ?').get(info.lastInsertRowid);
    syncProductFts(product);
  } else {
    // Enrich missing image/brand/ean on existing product
    const nextEan = product.ean || cleanEan;
    const nextBrand = product.brand || brand;
    const nextImage = product.image_url || image_url;
    if (nextEan !== product.ean || nextBrand !== product.brand || nextImage !== product.image_url) {
      try {
        db.prepare(
          `UPDATE products SET ean = ?, brand = ?, image_url = ? WHERE id = ?`
        ).run(nextEan, nextBrand, nextImage, product.id);
      } catch (_err) {
        // Ignore unique ean collision if another row already owns it
        db.prepare(
          `UPDATE products SET brand = ?, image_url = ? WHERE id = ?`
        ).run(nextBrand, nextImage, product.id);
      }
      product = db.prepare('SELECT * FROM products WHERE id = ?').get(product.id);
      syncProductFts(product);
    }
  }

  // Never overwrite an existing live or user-uploaded price with a static fallback price
  if (is_fallback) {
    const existingPrice = db
      .prepare('SELECT is_fallback, is_uploaded FROM prices WHERE product_id = ? AND store_id = ?')
      .get(product.id, store_id);
    if (existingPrice && (existingPrice.is_fallback === 0 || existingPrice.is_uploaded === 1)) {
      return product;
    }
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO prices (
      product_id, store_id, price, promo_text, unit_price, in_stock,
      product_url, raw_name, pack_qty, bulk_price, is_fallback, is_uploaded, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(product_id, store_id) DO UPDATE SET
      price = excluded.price,
      promo_text = excluded.promo_text,
      unit_price = excluded.unit_price,
      in_stock = excluded.in_stock,
      product_url = excluded.product_url,
      raw_name = excluded.raw_name,
      pack_qty = excluded.pack_qty,
      bulk_price = excluded.bulk_price,
      is_fallback = excluded.is_fallback,
      is_uploaded = CASE WHEN excluded.is_uploaded = 1 THEN 1 ELSE prices.is_uploaded END,
      updated_at = excluded.updated_at`
  ).run(
    product.id,
    store_id,
    price,
    promo_text || '',
    unit_price,
    in_stock ? 1 : 0,
    product_url || '',
    raw_name || normalized_name,
    pack_qty || 1,
    bulk_price,
    is_fallback ? 1 : 0,
    is_uploaded ? 1 : 0,
    now
  );

  // Record real (non-fallback) snapshots into price_history if price changed or >= 1 hour elapsed
  if (!is_fallback && Number(price) > 0) {
    const lastHist = db
      .prepare(
        `SELECT price, recorded_at FROM price_history
         WHERE product_id = ? AND store_id = ?
         ORDER BY recorded_at DESC LIMIT 1`
      )
      .get(product.id, store_id);

    const shouldInsertHistory =
      !lastHist ||
      Math.abs(Number(lastHist.price) - Number(price)) >= 0.01 ||
      Date.now() - new Date(lastHist.recorded_at).getTime() >= 60 * 60 * 1000;

    if (shouldInsertHistory) {
      db.prepare(
        `INSERT INTO price_history (product_id, store_id, price, unit_price, is_fallback, recorded_at)
         VALUES (?, ?, ?, ?, 0, ?)`
      ).run(product.id, store_id, price, unit_price, now);
    }
  }

  return product;
}

function getProductPriceHistory({ ean = null, normalizedName = '' }) {
  const productIds = new Set();

  if (ean && String(ean).trim().length >= 8) {
    const byEan = db
      .prepare('SELECT id FROM products WHERE ean = ?')
      .all(String(ean).trim());
    byEan.forEach((r) => productIds.add(r.id));
  }

  if (normalizedName && String(normalizedName).trim().length >= 3) {
    const clean = String(normalizedName).trim().toLowerCase();
    const byName = db
      .prepare('SELECT id FROM products WHERE LOWER(normalized_name) = ?')
      .all(clean);
    byName.forEach((r) => productIds.add(r.id));
  }

  const ids = Array.from(productIds);
  if (!ids.length) {
    return {
      points: [],
      series_by_store: [],
      stats: null,
    };
  }

  const placeholders = ids.map(() => '?').join(',');
  let rows = db
    .prepare(
      `SELECT
        h.price,
        h.unit_price,
        h.is_fallback,
        h.recorded_at,
        s.id AS store_id,
        s.name AS store_name,
        s.type AS store_type,
        s.zone AS store_zone
      FROM price_history h
      JOIN stores s ON s.id = h.store_id
      WHERE h.product_id IN (${placeholders})
      ORDER BY h.recorded_at ASC`
    )
    .all(...ids);

  // Backfill from current `prices` snapshot if `price_history` has no records yet
  if (!rows.length) {
    rows = db
      .prepare(
        `SELECT
          pr.price,
          pr.unit_price,
          pr.is_fallback,
          pr.updated_at AS recorded_at,
          s.id AS store_id,
          s.name AS store_name,
          s.type AS store_type,
          s.zone AS store_zone
        FROM prices pr
        JOIN stores s ON s.id = pr.store_id
        WHERE pr.product_id IN (${placeholders})
        ORDER BY pr.updated_at ASC`
      )
      .all(...ids);
  }

  // Group into per-store series and compute realistic global stats
  const byStore = new Map();
  for (const r of rows) {
    if (!byStore.has(r.store_name)) {
      byStore.set(r.store_name, {
        store_id: r.store_id,
        store_name: r.store_name,
        store_type: r.store_type,
        points: [],
      });
    }
    byStore.get(r.store_name).points.push({
      price: r.price,
      unit_price: r.unit_price,
      is_fallback: Boolean(r.is_fallback),
      recorded_at: r.recorded_at,
    });
  }

  const seriesByStore = Array.from(byStore.values())
    .map((s) => {
      const prices = s.points.map((p) => p.price);
      const first = prices[0];
      const latest = prices[prices.length - 1];
      const deltaPct = first > 0 ? Number((((latest - first) / first) * 100).toFixed(1)) : 0;
      return {
        ...s,
        min_price: Math.min(...prices),
        max_price: Math.max(...prices),
        latest_price: latest,
        delta_pct: deltaPct,
      };
    })
    .sort((a, b) => a.latest_price - b.latest_price);

  const allPrices = rows.map((r) => r.price).filter((p) => p > 0);
  const globalMin = allPrices.length ? Math.min(...allPrices) : 0;
  // Filter extreme typo outliers (>3.5x min) for chart scale & average stats
  const realisticRows =
    allPrices.length >= 3
      ? rows.filter((r) => r.price <= globalMin * 3.5)
      : rows;
  const realisticPrices = realisticRows.map((r) => r.price);
  const minRow = realisticRows.reduce(
    (best, cur) => (!best || cur.price < best.price ? cur : best),
    null
  );
  const maxPrice = realisticPrices.length ? Math.max(...realisticPrices) : globalMin;
  const avgPrice = realisticPrices.length
    ? Number((realisticPrices.reduce((a, b) => a + b, 0) / realisticPrices.length).toFixed(2))
    : 0;

  return {
    points: realisticRows.map((r) => ({
      store_id: r.store_id,
      store_name: r.store_name,
      store_type: r.store_type,
      price: r.price,
      unit_price: r.unit_price,
      is_fallback: Boolean(r.is_fallback),
      recorded_at: r.recorded_at,
    })),
    series_by_store: seriesByStore,
    stats: minRow
      ? {
          min_price: minRow.price,
          min_store: minRow.store_name,
          min_recorded_at: minRow.recorded_at,
          max_price: maxPrice,
          avg_price: avgPrice,
          total_observations: rows.length,
        }
      : null,
  };
}

function getDistributorPricesFromDb(query, { limit = 240 } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const isEan = /^\d{8,14}$/.test(q);
  const tokens = q
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const maxRows = Math.max(20, Math.min(500, Number(limit) || 240));
  const baseSelect = `SELECT
        p.id AS product_id,
        p.ean,
        p.normalized_name,
        p.brand,
        p.image_url,
        p.unit_value,
        p.unit_type,
        pr.price,
        pr.promo_text,
        pr.unit_price,
        pr.in_stock,
        pr.product_url,
        pr.raw_name,
        pr.pack_qty,
        pr.bulk_price,
        pr.is_fallback,
        pr.source_type,
        pr.updated_at,
        s.id AS store_id,
        s.name AS store_name,
        s.type AS store_type,
        s.zone AS store_zone,
        s.base_url AS store_base_url,
        s.adapter_type
      FROM prices pr
      JOIN products p ON p.id = pr.product_id
      JOIN stores s ON s.id = pr.store_id`;

  const sourceFilter = `(s.adapter_type IN ('distributor_file', 'sepa_official')
         OR pr.is_uploaded = 1
         OR pr.source_type = 'sepa')`;

  const priorityOrder = `CASE
        WHEN s.adapter_type IN ('sepa_official', 'distributor_file')
          OR LOWER(s.name) IN ('supermercados dar', 'supermercados arcoiris', 'hiper libertad rosario')
        THEN 0 ELSE 1
      END ASC, pr.price ASC, pr.updated_at DESC`;

  let rows = [];

  if (isEan) {
    rows = db
      .prepare(
        `${baseSelect}
         WHERE p.ean = ? AND ${sourceFilter}
         ORDER BY ${priorityOrder}
         LIMIT ?`
      )
      .all(q, maxRows);
  } else if (tokens.length > 0) {
    // Fast indexed FTS5 lookup first (sub-5ms even with 100k+ SEPA rows in SQLite)
    const ftsExpr = tokens.map((t) => `"${t}"*`).join(' AND ');
    try {
      rows = db
        .prepare(
          `WITH matched AS (
             SELECT product_id
             FROM products_fts
             WHERE products_fts MATCH ?
             LIMIT 600
           )
           ${baseSelect}
           JOIN matched m ON m.product_id = p.id
           WHERE ${sourceFilter}
           ORDER BY ${priorityOrder}
           LIMIT ?`
        )
        .all(ftsExpr, maxRows);
    } catch (_ftsErr) {
      rows = [];
    }

    // Fallback to bounded LIKE query if FTS5 returned no candidates
    if (!rows.length) {
      const likeTerm = `%${tokens[0]}%`;
      rows = db
        .prepare(
          `${baseSelect}
           WHERE ${sourceFilter}
             AND (LOWER(p.normalized_name) LIKE ? OR LOWER(pr.raw_name) LIKE ? OR LOWER(p.brand) LIKE ?)
           ORDER BY ${priorityOrder}
           LIMIT ?`
        )
        .all(likeTerm, likeTerm, likeTerm, maxRows);
    }
  } else {
    rows = db
      .prepare(
        `${baseSelect}
         WHERE ${sourceFilter}
         ORDER BY ${priorityOrder}
         LIMIT ?`
      )
      .all(maxRows);
  }

  if (!tokens.length || isEan) return rows;

  return rows.filter((row) => {
    const haystack = `${row.raw_name} ${row.normalized_name} ${row.brand} ${row.ean || ''}`
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

function getDistributorStats() {
  return db
    .prepare(
      `SELECT
        s.id,
        s.name,
        s.type,
        s.zone,
        SUM(CASE WHEN pr.id IS NOT NULL AND (s.adapter_type = 'distributor_file' OR pr.is_uploaded = 1) THEN 1 ELSE 0 END) AS product_count,
        MAX(CASE WHEN s.adapter_type = 'distributor_file' OR pr.is_uploaded = 1 THEN pr.updated_at ELSE NULL END) AS last_updated
      FROM stores s
      LEFT JOIN prices pr ON pr.store_id = s.id
      WHERE s.adapter_type = 'distributor_file'
         OR EXISTS (SELECT 1 FROM prices p2 WHERE p2.store_id = s.id AND p2.is_uploaded = 1)
      GROUP BY s.id
      ORDER BY product_count DESC, s.id ASC`
    )
    .all();
}

function resetDefaultBankPromos() {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO bank_promos (
      id, bank_name, title, payment_method, percent, cap, cap_period, cap_group_id, min_purchase,
      days_json, store_scope, store_matches_json, notes, is_custom, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(id) DO UPDATE SET
      bank_name = excluded.bank_name,
      title = excluded.title,
      payment_method = excluded.payment_method,
      percent = excluded.percent,
      cap = excluded.cap,
      cap_period = excluded.cap_period,
      cap_group_id = excluded.cap_group_id,
      min_purchase = excluded.min_purchase,
      days_json = excluded.days_json,
      store_scope = excluded.store_scope,
      store_matches_json = excluded.store_matches_json,
      notes = excluded.notes,
      is_custom = 0,
      updated_at = excluded.updated_at
  `);
  const tx = db.transaction((promos) => {
    for (const p of promos) {
      stmt.run(
        p.id,
        p.bank_name,
        p.title,
        p.payment_method,
        p.percent,
        p.cap,
        p.cap_period || 'monthly',
        p.cap_group_id || '',
        p.min_purchase || 0,
        JSON.stringify(p.days),
        p.store_scope,
        JSON.stringify(p.store_matches || []),
        p.notes || '',
        now
      );
    }
  });
  tx(INITIAL_BANK_PROMOS);
  return getAllBankPromos();
}

function mapSavedListRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    items: JSON.parse(row.items_json || '[]'),
    last_best_total: Number(row.last_best_total || 0),
    last_quoted_at: row.last_quoted_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function getAllSavedLists() {
  return db
    .prepare('SELECT * FROM saved_lists ORDER BY updated_at DESC')
    .all()
    .map(mapSavedListRow);
}

function getSavedListById(id) {
  return mapSavedListRow(db.prepare('SELECT * FROM saved_lists WHERE id = ?').get(id));
}

function upsertSavedList({ id = null, name, items = [], last_best_total = 0 }) {
  const now = new Date().toISOString();
  const listId = id || `list_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const existing = id ? getSavedListById(id) : null;

  db.prepare(
    `INSERT INTO saved_lists (id, name, items_json, last_best_total, last_quoted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       items_json = excluded.items_json,
       last_best_total = excluded.last_best_total,
       last_quoted_at = excluded.last_quoted_at,
       updated_at = excluded.updated_at`
  ).run(
    listId,
    String(name || 'Mi lista Rosario').trim(),
    JSON.stringify(items),
    Number(last_best_total || 0),
    now,
    existing ? existing.created_at : now,
    now
  );

  return getSavedListById(listId);
}

function deleteSavedList(id) {
  const info = db.prepare('DELETE FROM saved_lists WHERE id = ?').run(id);
  return info.changes > 0;
}

function saveBasketSnapshot({ total_best, total_avg, items }) {
  const now = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO rosario_basket_snapshots (total_best, total_avg, items_count, items_json, recorded_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      Number(total_best || 0),
      Number(total_avg || 0),
      Array.isArray(items) ? items.length : 0,
      JSON.stringify(items || []),
      now
    );

  return {
    id: info.lastInsertRowid,
    total_best: Number(total_best || 0),
    total_avg: Number(total_avg || 0),
    items_count: Array.isArray(items) ? items.length : 0,
    items: items || [],
    recorded_at: now,
  };
}

function getLatestBasketSnapshots(limit = 14) {
  return db
    .prepare('SELECT * FROM rosario_basket_snapshots ORDER BY recorded_at DESC LIMIT ?')
    .all(limit)
    .map((row) => ({
      id: row.id,
      total_best: Number(row.total_best || 0),
      total_avg: Number(row.total_avg || 0),
      items_count: Number(row.items_count || 0),
      items: JSON.parse(row.items_json || '[]'),
      recorded_at: row.recorded_at,
    }));
}

// ==================== FTS5 AUTOCOMPLETE WITH ARGENTINE SYNONYMS ====================
const AR_SYNONYMS = {
  birra: ['cerveza', 'quilmes', 'brahma', 'stella', 'heineken'],
  birras: ['cerveza', 'quilmes', 'brahma'],
  asucar: ['azucar'],
  azukar: ['azucar'],
  gaseosa: ['coca', 'sprite', 'fanta', 'pepsi', '7up'],
  gaseosas: ['coca', 'sprite', 'fanta', 'pepsi'],
  lavandina: ['ayudin', 'lavandina'],
  fideo: ['fideos', 'matarazzo', 'lucchetti'],
  fideoss: ['fideos'],
  yerva: ['yerba', 'playadito', 'taragui', 'rosamonte'],
  aceite: ['aceite', 'girasol', 'natura', 'cocinero'],
  papel: ['papel higienico', 'higienol', 'elite'],
  jabon: ['jabon', 'skip', 'ala', 'ariel'],
  cafe: ['cafe', 'dolca', 'nescafe', 'arlistan'],
  leche: ['leche', 'serenisima', 'ilolay', 'tregar'],
  ferne: ['fernet', 'branca'],
  fernet: ['fernet', 'branca'],
  panal: ['panales', 'pampers', 'huggies'],
  panales: ['panales', 'pampers', 'huggies'],
};

function syncProductFts(product) {
  if (!product || !product.id) return;
  try {
    db.prepare('DELETE FROM products_fts WHERE product_id = ?').run(product.id);
    db.prepare(
      `INSERT INTO products_fts (product_id, normalized_name, brand, ean)
       VALUES (?, ?, ?, ?)`
    ).run(
      product.id,
      product.normalized_name || '',
      product.brand || '',
      product.ean || ''
    );
  } catch (_err) {
    // Ignore if FTS5 table isn't initialized yet
  }
}

function buildFtsMatchQuery(rawQuery) {
  const clean = String(rawQuery || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim();

  const tokens = clean.split(/\s+/).filter((t) => t.length >= 2);
  if (!tokens.length) return null;

  const parts = tokens.map((tok) => {
    const syns = AR_SYNONYMS[tok];
    if (syns && syns.length) {
      const expanded = Array.from(new Set([tok, ...syns]))
        .map((w) => `"${w}"*`)
        .join(' OR ');
      return `(${expanded})`;
    }
    return `"${tok}"*`;
  });

  return parts.join(' AND ');
}

function autocompleteProducts(rawQuery, limit = 8) {
  const q = String(rawQuery || '').trim();
  if (q.length < 2) return [];

  const matchExpr = buildFtsMatchQuery(q);
  if (!matchExpr) return [];

  try {
    const rows = db
      .prepare(
        `WITH matched AS (
          SELECT product_id, bm25(products_fts) AS rank
          FROM products_fts
          WHERE products_fts MATCH ?
          ORDER BY rank ASC
          LIMIT 40
        )
        SELECT
          p.id,
          p.ean,
          p.normalized_name,
          p.brand,
          p.unit_value,
          p.unit_type,
          MIN(pr.price) AS best_price,
          COUNT(DISTINCT pr.store_id) AS store_count,
          MIN(m.rank) AS fts_rank
        FROM matched m
        JOIN products p ON p.id = m.product_id
        LEFT JOIN prices pr ON pr.product_id = p.id AND pr.price > 0
        GROUP BY p.id
        ORDER BY store_count DESC, fts_rank ASC, p.normalized_name ASC
        LIMIT ?`
      )
      .all(matchExpr, Math.min(20, Math.max(1, Number(limit) || 8)));

    return rows.map((r) => ({
      id: r.id,
      ean: r.ean || null,
      label: r.normalized_name,
      brand: r.brand || '',
      measure_label: `${r.unit_value} ${r.unit_type === 'l' ? 'L' : r.unit_type}`,
      best_price: r.best_price ? Number(r.best_price) : null,
      store_count: Number(r.store_count || 0),
    }));
  } catch (err) {
    console.warn('[FTS5] Error en autocomplete:', err.message);
    return [];
  }
}

initDatabase();

module.exports = {
  db,
  DB_PATH,
  initDatabase,
  getAppliedMigrations: () => getAppliedMigrations(db),
  getAllStores,
  getStoreByName,
  getStoreById,
  upsertStore,
  upsertProductAndPrice,
  autocompleteProducts,
  getDistributorPricesFromDb,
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
  saveBasketSnapshot,
  getLatestBasketSnapshots,
};
