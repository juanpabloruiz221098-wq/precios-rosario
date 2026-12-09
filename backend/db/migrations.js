/**
 * Versioned, idempotent SQLite migrations for Precios Rosario.
 * Tracks applied versions in `schema_migrations` so schema upgrades
 * are deterministic across local dev, production, and Docker volumes.
 */

const MIGRATIONS = [
  {
    version: 1,
    name: '001_baseline_schema_and_uploaded_flag',
    up(db) {
      const priceCols = db.prepare('PRAGMA table_info(prices)').all().map((c) => c.name);
      if (!priceCols.includes('is_uploaded')) {
        db.exec('ALTER TABLE prices ADD COLUMN is_uploaded INTEGER NOT NULL DEFAULT 0;');
      }
    },
  },
  {
    version: 2,
    name: '002_promo_cap_periods_and_groups',
    up(db) {
      const cols = db.prepare('PRAGMA table_info(bank_promos)').all().map((c) => c.name);
      if (!cols.includes('cap_period')) {
        db.exec("ALTER TABLE bank_promos ADD COLUMN cap_period TEXT NOT NULL DEFAULT 'monthly';");
      }
      if (!cols.includes('cap_group_id')) {
        db.exec("ALTER TABLE bank_promos ADD COLUMN cap_group_id TEXT NOT NULL DEFAULT '';");
      }

      // Backfill realistic periods and shared cap groups on seeded Rosario promos
      const updateMeta = db.prepare(
        `UPDATE bank_promos SET cap_period = ?, cap_group_id = ? WHERE id = ?`
      );
      updateMeta.run('monthly', 'bsf_gallega_mensual', 'bsf_gallega_nfc');
      updateMeta.run('monthly', 'bsf_gallega_mensual', 'bsf_gallega_vie');
      updateMeta.run('weekly', '', 'bna_modo_mie');
      updateMeta.run('weekly', '', 'mercado_pago_qr');
      updateMeta.run('monthly', '', 'bsf_reina_lun');
      updateMeta.run('monthly', '', 'billetera_sf_casar');
      updateMeta.run('monthly', '', 'bmr_jueves');
      updateMeta.run('monthly', '', 'modo_galicia_macro_santander');
      updateMeta.run('monthly', '', 'credicoop_modo');
      updateMeta.run('monthly', '', 'naranja_x_super');
      updateMeta.run('monthly', '', 'personal_pay_finde');
      updateMeta.run('monthly', '', 'cencosud_jumbovea');
    },
  },
  {
    version: 3,
    name: '003_products_fts5_autocomplete',
    up(db) {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(
          product_id UNINDEXED,
          normalized_name,
          brand,
          ean,
          tokenize = 'unicode61 remove_diacritics 2'
        );
      `);

      // Rebuild FTS5 index from existing products
      db.exec('DELETE FROM products_fts;');
      db.exec(`
        INSERT INTO products_fts (product_id, normalized_name, brand, ean)
        SELECT id, COALESCE(normalized_name, ''), COALESCE(brand, ''), COALESCE(ean, '')
        FROM products;
      `);
    },
  },
  {
    version: 4,
    name: '004_butchery_catalog_tables',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS butchery_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          product_id INTEGER NOT NULL,
          store_id INTEGER NOT NULL,
          cut_key TEXT NOT NULL,
          category TEXT NOT NULL,
          cut_label TEXT NOT NULL,
          raw_name TEXT NOT NULL,
          price REAL NOT NULL,
          price_per_kg REAL NOT NULL,
          unit_value REAL NOT NULL DEFAULT 1,
          unit_type TEXT NOT NULL DEFAULT 'kg',
          promo_text TEXT DEFAULT '',
          in_stock INTEGER NOT NULL DEFAULT 1,
          image_url TEXT DEFAULT '',
          product_url TEXT DEFAULT '',
          imported_at TEXT NOT NULL,
          FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
          FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE,
          UNIQUE(product_id, store_id)
        );

        CREATE INDEX IF NOT EXISTS idx_butchery_category ON butchery_items(category);
        CREATE INDEX IF NOT EXISTS idx_butchery_cut_key ON butchery_items(cut_key);
        CREATE INDEX IF NOT EXISTS idx_butchery_store_id ON butchery_items(store_id);

        CREATE TABLE IF NOT EXISTS butchery_import_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          total_items INTEGER NOT NULL,
          stores_ok INTEGER NOT NULL,
          store_stats_json TEXT NOT NULL,
          imported_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 5,
    name: '005_sepa_official_sync',
    up(db) {
      const priceCols = db.prepare('PRAGMA table_info(prices)').all().map((c) => c.name);
      if (!priceCols.includes('source_type')) {
        db.exec("ALTER TABLE prices ADD COLUMN source_type TEXT NOT NULL DEFAULT 'live';");
        db.exec("UPDATE prices SET source_type = 'fallback' WHERE is_fallback = 1;");
        db.exec("UPDATE prices SET source_type = 'upload' WHERE is_uploaded = 1 AND is_fallback = 0;");
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS sepa_imports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_name TEXT NOT NULL,
          dataset_date TEXT DEFAULT '',
          rosario_branches_count INTEGER NOT NULL DEFAULT 0,
          rosario_chains_count INTEGER NOT NULL DEFAULT 0,
          products_imported INTEGER NOT NULL DEFAULT 0,
          chains_json TEXT NOT NULL DEFAULT '[]',
          imported_at TEXT NOT NULL
        );
      `);
    },
  },
];

function runMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedVersions = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((r) => Number(r.version))
  );

  const appliedNow = [];

  for (const migration of MIGRATIONS) {
    if (appliedVersions.has(migration.version)) continue;

    const runTx = db.transaction(() => {
      migration.up(db);
      db.prepare(
        `INSERT INTO schema_migrations (version, name, applied_at)
         VALUES (?, ?, ?)`
      ).run(migration.version, migration.name, new Date().toISOString());
    });

    runTx();
    appliedNow.push(migration.name);
  }

  return appliedNow;
}

function getAppliedMigrations(db) {
  try {
    return db
      .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC')
      .all();
  } catch (_err) {
    return [];
  }
}

module.exports = {
  MIGRATIONS,
  runMigrations,
  getAppliedMigrations,
};
