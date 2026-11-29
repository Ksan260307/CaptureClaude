'use strict';
// ローカル HTTP API サーバー（127.0.0.1 のみで待ち受け、トークン認証）
//  - JSON の REST API（ルートは routes.js）
//  - GET /api/events で Server-Sent Events によるリアルタイム通知
const http = require('http');
const crypto = require('crypto');

const MAX_BODY = 64 * 1024 * 1024; // 画像を base64 で送れるよう大きめ

class ApiError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

function compile(path) {
  const keys = [];
  const re = new RegExp('^' + path.replace(/\/:([a-zA-Z]+)/g, (_m, k) => { keys.push(k); return '/([^/]+)'; }) + '/?$');
  return { re, keys };
}

class ApiServer {
  /**
   * @param {object} o
   * @param {() => {apiEnabled:boolean, apiPort:number, apiToken:string}} o.getConfig
   * @param {Array} o.routes [{ method, path, desc, auth?, handler({params, query, body, req, res}) }]
   * @param {(info:object|null) => void} [o.onStateChange]
   */
  constructor({ getConfig, routes, onStateChange }) {
    this.getConfig = getConfig;
    this.routes = routes.map(r => ({ ...r, ...compile(r.path) }));
    this.onStateChange = onStateChange || (() => {});
    this.server = null;
    this.port = null;
    this.error = null;
    this.clients = new Set();
  }

  info() {
    const c = this.getConfig();
    return {
      enabled: !!c.apiEnabled, running: !!this.server, port: this.port || c.apiPort,
      url: `http://127.0.0.1:${this.port || c.apiPort}/api`, error: this.error, clients: this.clients.size,
    };
  }

  async start() {
    await this.stop();
    const c = this.getConfig();
    if (!c.apiEnabled) { this.onStateChange(null); return this.info(); }
    const server = http.createServer((req, res) => this.handle(req, res).catch(e => this.sendError(res, e)));
    server.keepAliveTimeout = 5000;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(c.apiPort, '127.0.0.1', resolve);
      });
      this.server = server;
      this.port = c.apiPort;
      this.error = null;
      server.on('error', (e) => { this.error = e.message; });
    } catch (e) {
      this.error = e.code === 'EADDRINUSE' ? `ポート ${c.apiPort} は使用中です` : e.message;
      try { server.close(); } catch { /* ignore */ }
    }
    this.onStateChange(this.server ? { url: `http://127.0.0.1:${this.port}/api`, port: this.port, token: c.apiToken } : null);
    return this.info();
  }

  async stop() {
    for (const res of this.clients) { try { res.end(); } catch { /* ignore */ } }
    this.clients.clear();
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    this.port = null;
    await new Promise(r => { s.close(() => r()); if (s.closeAllConnections) s.closeAllConnections(); setTimeout(r, 1000); });
  }

  /** SSE でイベントを配信 */
  broadcast(type, data) {
    if (!this.clients.size) return;
    let payload;
    try { payload = `event: ${type}\ndata: ${JSON.stringify(data === undefined ? null : data)}\n\n`; } catch { return; }
    for (const res of this.clients) { try { res.write(payload); } catch { /* ignore */ } }
  }

  checkAuth(req, url) {
    const token = this.getConfig().apiToken || '';
    const h = req.headers.authorization || '';
    const given = (h.startsWith('Bearer ') ? h.slice(7) : '') || req.headers['x-api-key'] || url.searchParams.get('token') || '';
    const a = Buffer.from(String(given)), b = Buffer.from(token);
    return token && a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async handle(req, res) {
    // DNS リバインディング対策: Host はループバックのみ許可
    const host = String(req.headers.host || '');
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) throw new ApiError(403, '許可されていない Host です');
    // ブラウザ上の Web ページからの呼び出しは拒否（CSRF 対策）
    if (req.headers.origin && req.headers.origin !== 'null') throw new ApiError(403, 'ブラウザからの呼び出しは許可されていません');

    const url = new URL(req.url, 'http://127.0.0.1');
    const method = req.method.toUpperCase();
    let route = null, params = {};
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      route = r;
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      break;
    }
    if (!route) throw new ApiError(pathMatched ? 405 : 404, pathMatched ? `${method} は使えません` : `エンドポイントが見つかりません: ${url.pathname}（GET /api で一覧）`);
    if (route.auth !== false && !this.checkAuth(req, url)) throw new ApiError(401, 'トークンが必要です（Authorization: Bearer <token>）');

    if (route.sse) { this.openSse(req, res); return; }

    const body = method === 'GET' || method === 'HEAD' ? {} : await this.readBody(req);
    const query = Object.fromEntries(url.searchParams.entries());
    delete query.token;
    const result = await route.handler({ params, query, body, req, res });
    if (res.writableEnded) return;
    if (result && result.__raw) {
      res.writeHead(result.status || 200, { 'Content-Type': result.type, 'Cache-Control': 'no-store', ...(result.headers || {}) });
      res.end(result.body);
      return;
    }
    this.sendJson(res, 200, { ok: true, ...(result && typeof result === 'object' && !Array.isArray(result) ? result : { result }) });
  }

  openSse(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify({ time: Date.now() })}\n\n`);
    this.clients.add(res);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 20000);
    req.on('close', () => { clearInterval(ping); this.clients.delete(res); });
  }

  readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { reject(new ApiError(413, 'リクエストが大きすぎます')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) { resolve({}); return; }
        try { resolve(JSON.parse(raw)); } catch { reject(new ApiError(400, 'JSON を解析できません')); }
      });
      req.on('error', reject);
    });
  }

  sendJson(res, status, obj) {
    if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }

  sendError(res, e) {
    const status = (e && e.status && Number.isInteger(e.status)) ? e.status : 500;
    this.sendJson(res, status, { ok: false, error: (e && e.message) || String(e), ...((e && e.extra) || {}) });
  }

  endpoints() {
    return this.routes.map(r => ({ method: r.method, path: r.path, description: r.desc, ...(r.body ? { body: r.body } : {}) }));
  }
}

module.exports = { ApiServer, ApiError };
