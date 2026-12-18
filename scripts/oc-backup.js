/** Consistent online backup of the gateway database, safe while services are running. */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const source = path.resolve(root, process.env.SQLITE_DB_PATH || 'data/youpi_pg.sqlite');
const directory = path.resolve(root, process.env.OC_BACKUP_DIR || 'data/backups');
const keep = Number(process.env.OC_BACKUP_KEEP || 30);
if (!fs.existsSync(source)) throw new Error(`Database not found: ${source}`);
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

const target = path.join(directory, `oc-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
const db = new DatabaseSync(source);
db.exec('PRAGMA busy_timeout = 5000;');
db.prepare('VACUUM INTO ?').run(target);
db.close();
fs.chmodSync(target, 0o600);

const check = new DatabaseSync(target, { readOnly: true });
const result = check.prepare('PRAGMA integrity_check').get().integrity_check;
check.close();
if (result !== 'ok') throw new Error(`Backup failed integrity check: ${result}`);

const old = fs.readdirSync(directory).filter(f => /^oc-.*\.sqlite$/.test(f)).sort().slice(0, -keep);
for (const file of old) fs.unlinkSync(path.join(directory, file));
console.log(`Backup written and verified: ${target}`);
