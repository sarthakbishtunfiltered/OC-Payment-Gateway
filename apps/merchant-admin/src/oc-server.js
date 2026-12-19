/** OC-mode admin console. Authentication happens in the payment API on every call. */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const shared = path.resolve(here, '../../checkout-portal/public/oc');
const own = path.resolve(here, '../public/oc');
const FILES = {
  '/': [own, 'admin.html', 'text/html; charset=utf-8'],
  '/oc/admin.js': [own, 'admin.js', 'text/javascript; charset=utf-8'],
  '/oc/admin.css': [own, 'admin.css', 'text/css; charset=utf-8'],
  '/oc/base.css': [shared, 'base.css', 'text/css; charset=utf-8'],
  '/oc/outfit.woff2': [shared, 'outfit.woff2', 'font/woff2'],
  '/oc/outfit-ext.woff2': [shared, 'outfit-ext.woff2', 'font/woff2'],
  '/oc/oc-logo.png': [shared, 'oc-logo.png', 'image/png']
};
const HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store'
});
const PROXIED = /^\/api\/v1\/admin\/(oc\/|statements\/import$|upi-accounts(\/[^/]+\/activate)?$)/;

export class OcAdminServer {
  constructor(options = {}) {
    this.apiBaseUrl = options.apiBaseUrl || process.env.BASE_PAYMENT_API_URL || 'http://127.0.0.1:6100';
  }

  createServer() {
    return http.createServer((req, res) => {
      let url;
      try {
        url = new URL(req.url, 'http://localhost');
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"status":"UP","service":"oc-admin"}');
      }
      if (req.method === 'GET' && Object.hasOwn(FILES, url.pathname)) {
        const [dir, name, type] = FILES[url.pathname];
        res.writeHead(200, { ...HEADERS, 'Content-Type': type });
        return res.end(fs.readFileSync(path.join(dir, name)));
      }
      if (PROXIED.test(url.pathname)) {
        const headers = {};
        for (const name of ['authorization', 'content-type', 'content-length', 'cf-connecting-ip']) {
          if (req.headers[name] !== undefined) headers[name] = req.headers[name];
        }
        const upstream = http.request(new URL(`${url.pathname}${url.search}`, this.apiBaseUrl), { method: req.method, headers }, reply => {
          res.writeHead(reply.statusCode, { ...reply.headers, ...HEADERS });
          reply.pipe(res);
        });
        upstream.on('error', () => {
          if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end('{"error":"Payment service unavailable."}');
        });
        return req.pipe(upstream);
      }
      res.writeHead(404, { ...HEADERS, 'Content-Type': 'text/plain' });
      res.end('Page not found');
    });
  }
}
