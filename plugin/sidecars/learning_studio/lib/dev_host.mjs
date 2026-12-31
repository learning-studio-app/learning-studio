/**
 * @fileoverview Local HTTP host: a tiny stand-in for the Sidecar SDK's
 * `SidecarApp`, used by `main.mjs --standalone`, the MCP-hosted local UI
 * (`launch_studio_ui`), and the Node tests.
 *
 * It mirrors the SDK's routing contract (exact-path `page`/`api` routes, a
 * merged parameter object, token-checked non-GET requests, loopback binding)
 * so the same `registerRoutes()` runs unchanged. Unlike the SDK it always
 * requires a token, and it serves a small `/preload.js` shim that provides
 * `window.sidecar` with a simulated agent bridge. It is not a sandbox and is
 * never used when a real host is present.
 */

import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

export class Response {
  constructor(body, { contentType = 'text/plain', status = 200, headers } = {}) {
    this.body = body;
    this.contentType = contentType;
    this.status = status;
    this.headers = headers;
  }
}

const PREVIEW_PRELOAD = `/* Learning Studio preview bridge (not the host SDK). */
(() => {
  const params = new URLSearchParams(window.location.search || '');
  const token = params.get('token');
  const conversationId = params.get('conversationId');
  const root = document.documentElement;
  root.dataset.previewHost = 'true';
  const DARK = {
    '--background': '#15171a', '--content': '#191c20', '--card': '#1e2126', '--secondary': '#24282e',
    '--muted': '#22262b', '--sidebar': '#121416', '--sidebar-secondary': '#1a1d21', '--sidebar-muted': '#20242a',
    '--foreground': '#e8e6e1', '--secondary-foreground': '#cfccc5', '--muted-foreground': '#9a978f',
    '--primary-foreground': '#10221f', '--placeholder': '#6f6c66', '--primary': '#5fb3a1', '--accent': '#e0b15a',
    '--border': '#2e333a', '--card-border': '#333941',
  };
  // ?theme=dark simulates a host pushing its tokens as inline properties.
  if (params.get('theme') === 'dark') {
    for (const [k, v] of Object.entries(DARK)) root.style.setProperty(k, v);
    root.style.colorScheme = 'dark';
  }
  function secureFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set('Content-Type', 'application/json');
    if (token) headers.set('X-Sidecar-Token', token);
    return fetch(url, { credentials: 'same-origin', ...options, headers });
  }
  async function call(path, body) {
    const res = await secureFetch(path, { method: 'POST', body: JSON.stringify(body) });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  }
  window.sidecar = {
    conversationId,
    fetch: secureFetch,
    getWorkspaceUris: async () => [],
    onWorkspaceChange: () => () => {},
    agent: {
      sendMessage: (message, convId) => call('/_sidecar/send-message', { conversationId: convId || conversationId, message }),
      startConversation: (message, title, model) => call('/_sidecar/new-conversation', model ? { message, title, model } : { message, title }),
      getConversationMetadata: (id) => call('/_sidecar/get-conversation-metadata', { conversationId: id }),
    },
    ui: {
      toggleAuxPane() {},
      toggleConversation(id, options) {
        window.dispatchEvent(new CustomEvent('ls-preview-toggle-conversation', { detail: { id, ...(options || {}) } }));
      },
      closeConversation() {
        window.dispatchEvent(new CustomEvent('ls-preview-close-conversation'));
      },
      setTabTitle() {},
      openExternal(url) { window.open(url, '_blank', 'noopener,noreferrer'); },
      openHostRoute: async () => false,
    },
  };
})();
`;

/**
 * The preload shim. The pane labels a simulated tutor only when one is really
 * running (`--simulate-tutor`), and replaces the misleading "Preview" badge
 * when serving a real MCP-hosted local session (`mcpHosted: true`).
 */
export function previewPreload(simulated, { mcpHosted = false } = {}) {
  let out = simulated ? `${PREVIEW_PRELOAD}document.documentElement.dataset.simulateTutor = 'true';\n` : PREVIEW_PRELOAD;
  if (mcpHosted) {
    out += [
      `document.documentElement.dataset.mcpHosted = 'true';`,
      `(() => {`,
      `  const relabel = () => {`,
      `    const chip = document.getElementById('preview-chip');`,
      `    if (!chip) return;`,
      `    if (chip.textContent === 'Preview') chip.textContent = 'Local (MCP)';`,
      `    else if (chip.textContent === 'Preview \\u00b7 simulated tutor') chip.textContent = 'Local (MCP) \\u00b7 simulated tutor';`,
      `    chip.title = 'Local MCP-hosted UI backed by your Learning Studio data directory.';`,
      `  };`,
      `  const start = () => {`,
      `    relabel();`,
      `    const chip = document.getElementById('preview-chip');`,
      `    if (chip && typeof MutationObserver === 'function') {`,
      `      new MutationObserver(relabel).observe(chip, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });`,
      `    }`,
      `  };`,
      `  if (typeof document !== 'undefined') {`,
      `    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });`,
      `    else start();`,
      `  }`,
      `})();`,
      '',
    ].join('\n');
  }
  return out;
}

const SESSION_COOKIE_NAME = 'ls_session';
const BOOTSTRAP_TTL_MS = 5 * 60_000;
const MAX_BOOTSTRAP_NONCES = 64;

function parseCookies(header) {
  const out = Object.create(null);
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') out[k] = v;
  }
  return out;
}

export class DevHost {
  #token;
  #sessionToken;
  #bootstrapNonces = new Map();
  #port;
  #host;
  #server = null;
  #pages = new Map();
  #apis = new Map();
  #onAgentMessage;
  #mcpHosted;

  /**
   * @param {{token: string, port?: number, host?: string, mcpHosted?: boolean,
   *          onAgentMessage?: function({kind: string, message: string, conversationId: ?string, model?: string, title?: string}): void}} options
   */
  constructor({ token, port = 0, host = '127.0.0.1', mcpHosted = false, onAgentMessage = null }) {
    if (typeof token !== 'string' || token.length < 16) throw new Error('preview host requires a token');
    this.#token = Buffer.from(token);
    this.#sessionToken = Buffer.from(randomBytes(24).toString('hex'));
    this.#port = port;
    this.#host = host;
    this.#mcpHosted = Boolean(mcpHosted);
    this.#onAgentMessage = onAgentMessage;
    this.messages = [];
    this.conversations = new Map();
  }

  page(path, handler) { this.#pages.set(path, handler); }

  api(path, handler, method = 'POST') {
    if (!this.#apis.has(path)) this.#apis.set(path, new Map());
    this.#apis.get(path).set(method.toUpperCase(), handler);
  }

  get port() { return this.#server ? this.#server.address().port : this.#port; }

  /**
   * Issues a single-use browser launch URL (`/auth/bootstrap?once=<nonce>`)
   * that exchanges the nonce for an `HttpOnly; SameSite=Strict` session cookie
   * and redirects to `/` or `/companion`, without exposing the reusable API
   * bearer token.
   */
  createBootstrapUrl({ view = 'studio', theme = '' } = {}) {
    const now = Date.now();
    for (const [k, v] of this.#bootstrapNonces) {
      if (v.expiresAt <= now) this.#bootstrapNonces.delete(k);
    }
    while (this.#bootstrapNonces.size >= MAX_BOOTSTRAP_NONCES) {
      const oldest = this.#bootstrapNonces.keys().next().value;
      if (oldest === undefined) break;
      this.#bootstrapNonces.delete(oldest);
    }
    const nonce = randomBytes(24).toString('hex');
    const path = view === 'companion' ? '/companion' : '/';
    const target = theme === 'dark' ? `${path}?theme=dark` : path;
    this.#bootstrapNonces.set(nonce, { target, expiresAt: now + BOOTSTRAP_TTL_MS });
    const hostLabel = this.#host === 'localhost' ? 'localhost' : '127.0.0.1';
    return `http://${hostLabel}:${this.port}/auth/bootstrap?once=${nonce}`;
  }

  #sameOriginCookieAllowed(req) {
    const sfs = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].toLowerCase().trim() : '';
    if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (origin) {
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
      if (!hostHeader) return false;
      try {
        const parsed = new URL(origin);
        if (parsed.protocol !== 'http:' || parsed.host.toLowerCase() !== hostHeader) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  #authorized(req, url) {
    const provided = req.headers['x-sidecar-token'] || url.searchParams.get('token') || '';
    if (provided) {
      const given = Buffer.from(String(provided));
      if (given.length === this.#token.length && timingSafeEqual(given, this.#token)) return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    const sess = cookies[SESSION_COOKIE_NAME];
    if (typeof sess === 'string' && sess) {
      const given = Buffer.from(sess);
      if (given.length === this.#sessionToken.length && timingSafeEqual(given, this.#sessionToken)) {
        return this.#sameOriginCookieAllowed(req);
      }
    }
    return false;
  }

  #agent(kind, data) {
    const d = data && typeof data === 'object' ? data : {};
    const own = (k) => Object.prototype.hasOwnProperty.call(d, k);
    let model = '';
    if (own('model') && d.model !== undefined && d.model !== null) {
      if (typeof d.model !== 'string') {
        return new Response(JSON.stringify({ error: 'invalid_model' }), { status: 400, contentType: 'application/json' });
      }
      const trimmed = d.model.trim();
      if (trimmed.length > 64 || !/^[a-zA-Z0-9._:@/-]*$/.test(trimmed)) {
        return new Response(JSON.stringify({ error: 'invalid_model' }), { status: 400, contentType: 'application/json' });
      }
      model = trimmed;
    }
    const title = own('title') && typeof d.title === 'string' ? d.title : undefined;
    const conversationId = kind === 'new' ? `preview-${this.messages.length + 1}` : (own('conversationId') ? d.conversationId : null) || null;
    const entry = {
      kind, message: String(own('message') ? d.message || '' : ''), conversationId,
      ...(model ? { model } : {}),
      ...(title !== undefined ? { title } : {}),
    };
    this.messages.push(entry);
    if (kind === 'new') {
      this.conversations.set(conversationId, {
        conversationId,
        ...(title !== undefined ? { title } : {}),
        ...(model ? { model } : {}),
      });
    }
    if (this.#onAgentMessage) {
      try { this.#onAgentMessage(entry); } catch { /* simulation only */ }
    }
    return kind === 'new'
      ? { response: { newConversation: { conversationId, ...(model ? { model } : {}), ...(title !== undefined ? { title } : {}) } } }
      : { response: {} };
  }

  run() {
    this.#pages.set('/preload.js', () => previewPreload(Boolean(this.#onAgentMessage), { mcpHosted: this.#mcpHosted }));
    this.api('/_sidecar/send-message', (data) => this.#agent('send', data));
    this.api('/_sidecar/new-conversation', (data) => this.#agent('new', data));
    this.api('/_sidecar/get-conversation-metadata', (data) => {
      const id = data && typeof data === 'object' && Object.prototype.hasOwnProperty.call(data, 'conversationId') &&
        typeof data.conversationId === 'string' ? data.conversationId : null;
      const rec = id ? this.conversations.get(id) : null;
      return rec ? { response: { metadata: { ...rec } } } : { response: {} };
    });
    this.api('/_sidecar/bootstrap-url', (data) => {
      const d = data && typeof data === 'object' ? data : {};
      const view = d.view === 'companion' ? 'companion' : 'studio';
      const theme = d.theme === 'dark' ? 'dark' : '';
      const studioUrl = this.createBootstrapUrl({ view: 'studio', theme });
      const companionUrl = this.createBootstrapUrl({ view: 'companion', theme });
      return {
        ok: true,
        port: this.port,
        url: view === 'companion' ? companionUrl : studioUrl,
        studio_url: studioUrl,
        companion_url: companionUrl,
      };
    });

    const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      let responded = false;
      const send = (status, headers, body, onDone = null) => {
        if (responded || res.writableEnded) return;
        responded = true;
        res.writeHead(status, headers);
        if (typeof onDone === 'function') res.end(body, onDone);
        else res.end(body);
      };
      req.on('error', () => { /* ignore aborted/destroyed stream errors */ });
      if (req.method === 'GET' && url.pathname === '/auth/bootstrap') {
        const once = url.searchParams.get('once') || '';
        const entry = once ? this.#bootstrapNonces.get(once) : null;
        if (once) this.#bootstrapNonces.delete(once);
        if (!entry || entry.expiresAt <= Date.now()) {
          return send(401, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          }, 'Invalid or expired launch link. Re-run launch_studio_ui for a fresh session.');
        }
        return send(302, {
          Location: entry.target,
          'Set-Cookie': `${SESSION_COOKIE_NAME}=${this.#sessionToken.toString('utf8')}; Path=/; HttpOnly; SameSite=Strict`,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        }, '');
      }
      if (req.method !== 'GET' && !this.#authorized(req, url)) {
        return send(401, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'unauthorized' }));
      }
      if (req.method === 'GET' && this.#pages.has(url.pathname)) {
        const content = await this.#pages.get(url.pathname)();
        if (content instanceof Response) {
          return send(content.status || 200, { 'Content-Type': content.contentType, ...content.headers }, content.body);
        }
        const isJS = url.pathname.endsWith('.js');
        return send(200, { 'Content-Type': isJS ? 'application/javascript' : 'text/html' }, content);
      }
      const methods = this.#apis.get(url.pathname);
      if (!methods) return send(404, {}, 'Not found');
      const handler = methods.get(req.method);
      if (!handler) return send(405, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Method Not Allowed' }));
      // Allow up to 72 MiB JSON only on base64 PDF uploads (50 MiB raw PDF + envelope);
      // keep every other route tightly capped at 1 MiB.
      const maxBodyBytes = url.pathname === '/api/papers/upload' ? 72 * 1024 * 1024 : 1024 * 1024;
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      req.on('data', (chunk) => {
        if (tooLarge) return;
        size += chunk.length;
        if (size <= maxBodyBytes) {
          chunks.push(chunk);
        } else {
          tooLarge = true;
          chunks.length = 0;
          req.pause();
          send(413, { 'Content-Type': 'application/json', Connection: 'close' }, JSON.stringify({ error: 'too_large' }), () => {
            req.destroy();
          });
        }
      });
      req.on('end', async () => {
        if (tooLarge || responded) return;
        try {
          if (size > maxBodyBytes) return send(413, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'too_large' }));
          const data = Object.create(null);
          for (const [key, value] of url.searchParams.entries()) {
            if (key.toLowerCase() !== 'token' && !UNSAFE_KEYS.has(key)) data[key] = value;
          }
          const body = Buffer.concat(chunks).toString('utf8');
          if (body) {
            let parsed;
            try {
              parsed = JSON.parse(body);
            } catch {
              return send(400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'invalid_json' }));
            }
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
              return send(400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'invalid_json' }));
            }
            for (const key of Object.keys(parsed)) {
              if (!UNSAFE_KEYS.has(key)) data[key] = parsed[key];
            }
          }
          const result = await handler(data);
          if (result instanceof Response || (result && typeof result === 'object' && result.contentType && result.body !== undefined)) {
            const out = typeof result.body === 'string' ? result.body : Buffer.from(result.body);
            return send(result.status || 200, { 'Content-Type': result.contentType, ...result.headers }, out);
          }
          return send(200, { 'Content-Type': 'application/json' }, JSON.stringify(result));
        } catch {
          return send(500, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'internal' }));
        }
      });
      return undefined;
    });

    return new Promise((resolve, reject) => {
      server.once('error', reject);
      this.#server = server.listen(this.#port, this.#host, () => resolve(server));
    });
  }

  close() {
    return new Promise((resolve) => {
      if (!this.#server) return resolve();
      this.#server.closeAllConnections?.();
      return this.#server.close(() => resolve());
    });
  }
}
