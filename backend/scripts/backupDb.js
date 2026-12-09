const fs = require('fs');
const path = require('path');
const { db, DB_PATH } = require('../db/database');

const BACKUPS_DIR = path.resolve(__dirname, '../db/backups');
const MAX_BACKUPS_TO_KEEP = 14;

async function runBackup() {
  if (!fs.existsSync(BACKUPS_DIR)) {
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  }

  const stamp = new Date()
    .toISOString()
    .replace(/[:.]/g, '-')
    .replace('T', '_')
    .slice(0, 19);
  const destPath = path.join(BACKUPS_DIR, `precios_rosario_${stamp}.sqlite`);

  console.log(`[BACKUP] Iniciando respaldo en caliente de ${DB_PATH}...`);
  await db.backup(destPath);
  const stat = fs.statSync(destPath);
  console.log(
    `[BACKUP] OK: ${destPath} (${Math.round(stat.size / 1024)} KB)`
  );

  // Rotate older backups keeping the most recent MAX_BACKUPS_TO_KEEP
  const files = fs
    .readdirSync(BACKUPS_DIR)
    .filter((f) => f.startsWith('precios_rosario_') && f.endsWith('.sqlite'))
    .sort()
    .reverse();

  for (const oldFile of files.slice(MAX_BACKUPS_TO_KEEP)) {
    try {
      fs.unlinkSync(path.join(BACKUPS_DIR, oldFile));
      console.log(`[BACKUP] Rotado backup antiguo: ${oldFile}`);
    } catch (_err) {
      // Ignore cleanup errors
    }
  }
}

runBackup()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[BACKUP] Error al respaldar SQLite:', err.message);
    process.exit(1);
  });
