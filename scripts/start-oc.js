/** Starts only the three services Official Creations needs, and restarts any that crash. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const api = `http://127.0.0.1:${process.env.PAYMENT_API_PORT || 6100}`;
const env = {
  ...process.env,
  OC_MODE: 'true',
  NODE_ENV: 'production',
  OC_TRUST_PROXY: process.env.OC_TRUST_PROXY || 'true',
  YOUPI_BIND_HOST: '127.0.0.1',
  BASE_PAYMENT_API_URL: api,
  BASE_CHECKOUT_URL: process.env.OC_PUBLIC_URL || 'http://localhost:7000',
  PAYMENT_API_URL: api,
  GMAIL_OBSERVER_URL: `http://127.0.0.1:${process.env.GMAIL_OBSERVER_PORT || 6003}`
};
const services = {
  'payment-api': 'apps/payment-api/src/index.js',
  checkout: 'apps/checkout-portal/src/index.js',
  admin: 'apps/merchant-admin/src/index.js'
};
// Optional: reads "payment received" emails from the connected Gmail mailbox (see docs/oc/GMAIL.md).
if (process.env.OC_GMAIL_RECONCILE === 'auto') services['gmail-observer'] = 'apps/gmail-observer/src/index.js';
const children = new Map();
const failures = new Map();
let stopping = false;

function start(name) {
  const startedAt = Date.now();
  const child = spawn(process.execPath, [services[name]], { cwd: root, env, stdio: 'inherit' });
  children.set(name, child);
  child.on('exit', (code, signal) => {
    if (stopping) return;
    const count = Date.now() - startedAt < 10_000 ? (failures.get(name) || 0) + 1 : 1;
    failures.set(name, count);
    console.error(`[oc] ${name} stopped (${signal || code}).`);
    // A service that cannot boot means a configuration problem: stop loudly, let systemd report it.
    if (count >= 5) return shutdown(1);
    setTimeout(() => start(name), count * 1000);
  });
}

function shutdown(code = 0) {
  stopping = true;
  for (const child of children.values()) child.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
Object.keys(services).forEach(start);
