/** OC-mode checkout portal: static branded page plus a proxy for the OC API only. */
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/oc');
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2', '.html': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png' };
const ASSETS = new Set(['base.css', 'checkout.css', 'checkout.js', 'outfit.woff2', 'outfit-ext.woff2', 'OUTFIT-LICENSE.txt', 'oc-logo.png']);
const FORWARD = ['content-type', 'content-length', 'origin', 'user-agent', 'cf-connecting-ip', 'x-oc-session', 'x-oc-timestamp', 'x-oc-nonce', 'x-oc-signature'];

export const OC_SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()'
});

export class OcCheckoutServer {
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
      const { pathname } = url;

      const send = (status, type, body, cache = 'no-store') => {
        res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cache, ...OC_SECURITY_HEADERS });
        res.end(body);
      };
      const file = (name, cache) => send(200, TYPES[path.extname(name)], fs.readFileSync(path.join(publicDir, name)), cache);

      if (pathname === '/health') return send(200, 'application/json', '{"status":"UP","service":"oc-checkout"}');
      // Gmail alerts are reported to the API on the loopback interface only, never through the public host.
      if (pathname.startsWith('/api/v1/oc/gmail')) return send(404, 'text/plain; charset=utf-8', 'Page not found');
      if (pathname.startsWith('/api/v1/oc/')) return this.proxy(req, res, url);
      if (req.method === 'GET') {
        if (/^\/checkout\/[0-9a-f-]{36}$/.test(pathname)) return file('checkout.html', 'no-store');
        const asset = pathname.startsWith('/oc/') ? pathname.slice(4) : '';
        if (ASSETS.has(asset)) return file(asset, 'public, max-age=3600');
        if (pathname === '/') {
          res.writeHead(302, { Location: 'https://officialcreations.online', ...OC_SECURITY_HEADERS });
          return res.end();
        }
      }
      return send(404, 'text/plain; charset=utf-8', 'Page not found');
    });
  }

  proxy(req, res, url) {
    const target = new URL(`${url.pathname}${url.search}`, this.apiBaseUrl);
    const headers = {};
    for (const name of FORWARD) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    const client = target.protocol === 'https:' ? https : http;
    const upstream = client.request(target, { method: req.method, headers }, reply => {
      res.writeHead(reply.statusCode, { ...reply.headers, 'Cache-Control': 'no-store', ...OC_SECURITY_HEADERS });
      reply.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end('{"error":"Payment service unavailable."}');
    });
    req.pipe(upstream);
  }
}
