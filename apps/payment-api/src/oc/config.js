/** Official Creations (OC) gateway configuration. Read once at boot; fails closed. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateOutboundWebhookUrl } from '@youpi/common';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export const DEFAULT_CATALOG_PATH = path.join(rootDir, 'config/oc-catalog.json');

export const isOcMode = (env = process.env) => env.OC_MODE === 'true';

export function loadCatalog(file = DEFAULT_CATALOG_PATH) {
  const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (catalog.currency !== 'INR') throw new Error('[oc] Catalog currency must be INR.');
  const entries = Object.entries(catalog.categories || {});
  if (!entries.length) throw new Error('[oc] Catalog has no categories.');
  for (const [key, item] of entries) {
    if (!Number.isSafeInteger(item.amountPaise) || item.amountPaise <= 0 || !item.label) {
      throw new Error(`[oc] Catalog entry "${key}" needs a label and a positive integer amountPaise.`);
    }
    if (/consult/i.test(`${key} ${item.label}`)) {
      throw new Error('[oc] Consultations are free and must not appear in the payment catalog.');
    }
  }
  return catalog;
}

function secret(env, name) {
  const value = String(env[name] || '').trim();
  if (value.length < 32) throw new Error(`[oc] ${name} must be set to at least 32 characters.`);
  return value;
}

function integer(env, name, fallback, min, max) {
  const raw = String(env[name] ?? '').trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`[oc] ${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

export function loadOcConfig(env = process.env) {
  const environment = String(env.OC_ENVIRONMENT || 'test').trim();
  if (!['test', 'live'].includes(environment)) throw new Error('[oc] OC_ENVIRONMENT must be "test" or "live".');
  const live = environment === 'live';
  if (live && !String(env.OC_LIVE_APPROVAL_REFERENCE || '').trim()) {
    throw new Error('[oc] OC_ENVIRONMENT=live needs OC_LIVE_APPROVAL_REFERENCE (your record of the completed reviews).');
  }
  if (live && env.YOUPI_ALLOW_PRIVATE_WEBHOOKS === 'true') {
    throw new Error('[oc] YOUPI_ALLOW_PRIVATE_WEBHOOKS must not be enabled in live mode.');
  }

  const integrationSecret = secret(env, 'OC_INTEGRATION_SECRET');
  const webhookSecret = secret(env, 'OC_WEBHOOK_SECRET');
  const linkSecret = secret(env, 'OC_LINK_SECRET');
  const adminToken = secret(env, 'ADMIN_API_TOKEN');
  const viewerToken = env.OC_VIEWER_TOKEN ? secret(env, 'OC_VIEWER_TOKEN') : null;
  const all = [integrationSecret, webhookSecret, linkSecret, adminToken, viewerToken].filter(Boolean);
  if (new Set(all).size !== all.length) throw new Error('[oc] Every OC secret and token must be different.');

  const publicUrl = new URL(env.OC_PUBLIC_URL || 'http://localhost:7000');
  if (live && publicUrl.protocol !== 'https:') throw new Error('[oc] OC_PUBLIC_URL must be https in live mode.');

  const returnOrigins = String(env.OC_ALLOWED_RETURN_ORIGINS || 'https://officialcreations.online')
    .split(/[\s,]+/).filter(Boolean).map(value => new URL(value).origin);

  const webhookUrl = String(env.OC_WEBHOOK_URL || '').trim() || null;
  if (webhookUrl) {
    const check = validateOutboundWebhookUrl(webhookUrl);
    if (!check.valid) throw new Error(`[oc] OC_WEBHOOK_URL: ${check.error}`);
    if (live && check.url.protocol !== 'https:') throw new Error('[oc] OC_WEBHOOK_URL must be https in live mode.');
  }

  return Object.freeze({
    environment,
    publicUrl: publicUrl.origin,
    returnOrigins,
    integrationSecret,
    webhookSecret,
    linkSecret,
    viewerToken,
    webhookUrl,
    alertWebhookUrl: String(env.OC_ALERT_WEBHOOK_URL || '').trim() || null,
    supportEmail: String(env.OC_SUPPORT_EMAIL || '').trim(),
    supportPhone: String(env.OC_SUPPORT_PHONE || '').trim(),
    payWindowMinutes: integer(env, 'OC_PAY_WINDOW_MINUTES', 15, 3, 120),
    referenceGraceMinutes: integer(env, 'OC_REFERENCE_GRACE_MINUTES', 45, 0, 1440),
    linkTtlHours: integer(env, 'OC_LINK_TTL_HOURS', 168, 1, 720),
    maxAmountPaise: integer(env, 'OC_MAX_AMOUNT_PAISE', 10_000_000, 100, 1_000_000_000),
    catalog: loadCatalog(env.OC_CATALOG_PATH || DEFAULT_CATALOG_PATH)
  });
}
