/**
 * @fileoverview End-to-end UI tests for the Companion topbar button, 3-tab
 * Settings drawer (Repositories & Sync, Agents & Swarm, Course Drafts &
 * Contributions, Prompts), Ask agent/model selector + New chat toggle, Create Course /
 * Book-to-Course modal, interactive Concept-Graph Review & Approval bar, and
 * Evolve Course modal with contribution branch + Push to Fork + PR hint.
 *
 * Runs the real `public/index.html`, `public/app.js`, and `/preload.js` in a
 * zero-dependency Node `vm` DOM sandbox against a live loopback `DevHost` +
 * `Workspace` (real `SettingsStore`, real `CourseAuthor`, real Git repos).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { DevHost, Response } from '../lib/dev_host.mjs';
import { registerRoutes } from '../lib/routes.mjs';
import { Workspace } from '../lib/workspace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures', 'curriculum');
const PUBLIC = join(HERE, '..', 'public');
const present = existsSync(join(PUBLIC, 'index.html')) && existsSync(join(PUBLIC, 'app.js'));
const hasGit = (() => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();
const skip = !present ? 'public/ is not bundled in this checkout' : false;
const skipGit = skip || (!hasGit ? 'git is not installed' : false);

const temps = [];
const closables = [];
after(async () => {
  for (const c of closables.reverse()) await c.close();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency DOM + selector engine (supports select/optgroup,
// checkboxes, empty-string values, dialogs, canvas stub, and SVG nodes).
// ---------------------------------------------------------------------------

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const decodeEntities = (s) => s
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const toKebab = (s) => s.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
const toCamel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function splitTopLevel(str, sep) {
  const out = [];
  let buf = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && i + 1 < str.length) { buf += str[++i]; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch; buf += ch;
    } else if (ch === '(' || ch === '[') {
      depth++; buf += ch;
    } else if (ch === ')' || ch === ']') {
      depth--; buf += ch;
    } else if (depth === 0 && ch === sep) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function matchesSimple(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  let i = 0;
  const n = sel.length;
  while (i < n) {
    const ch = sel[i];
    if (ch === '*') { i++; continue; }
    if (ch === '#') {
      const m = sel.slice(i + 1).match(/^[A-Za-z0-9_-]+/);
      if (!m || el.getAttribute('id') !== m[0]) return false;
      i += 1 + m[0].length;
    } else if (ch === '.') {
      const m = sel.slice(i + 1).match(/^[A-Za-z0-9_-]+/);
      if (!m || !el.classList.contains(m[0])) return false;
      i += 1 + m[0].length;
    } else if (ch === '[') {
      let end = i + 1;
      let q = null;
      while (end < n && (q || sel[end] !== ']')) {
        if (sel[end] === '\\') end += 2;
        else if (q) { if (sel[end] === q) q = null; end++; }
        else if (sel[end] === '"' || sel[end] === "'") { q = sel[end]; end++; }
        else end++;
      }
      const body = sel.slice(i + 1, end).trim();
      const eq = body.indexOf('=');
      if (eq < 0) {
        if (!el.hasAttribute(body)) return false;
      } else {
        const attr = body.slice(0, eq).trim();
        let val = body.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1).replace(/\\(.)/g, '$1');
        }
        if (el.getAttribute(attr) !== val) return false;
      }
      i = end + 1;
    } else if (ch === ':') {
      if (sel.startsWith(':not(', i)) {
        let depth = 1;
        let end = i + 5;
        while (end < n && depth > 0) {
          if (sel[end] === '(') depth++;
          else if (sel[end] === ')') depth--;
          end++;
        }
        if (matchesSimple(el, sel.slice(i + 5, end - 1))) return false;
        i = end;
      } else if (sel.startsWith(':disabled', i)) {
        if (!el.disabled) return false;
        i += 9;
      } else if (sel.startsWith(':checked', i)) {
        if (!el.checked) return false;
        i += 8;
      } else {
        return false;
      }
    } else {
      const m = sel.slice(i).match(/^[A-Za-z][A-Za-z0-9-]*/);
      if (!m || el.tagName.toLowerCase() !== m[0].toLowerCase()) return false;
      i += m[0].length;
    }
  }
  return true;
}

function tokenizeComplex(sel) {
  const parts = [];
  let buf = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && i + 1 < sel.length) buf += sel[++i];
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch; buf += ch;
    } else if (ch === '(' || ch === '[') {
      depth++; buf += ch;
    } else if (ch === ')' || ch === ']') {
      depth--; buf += ch;
    } else if (depth === 0 && (ch === '>' || /\s/.test(ch))) {
      if (buf) { parts.push(buf); buf = ''; }
      if (ch === '>') parts.push('>');
      else if (parts.length && parts[parts.length - 1] !== '>' && parts[parts.length - 1] !== ' ') parts.push(' ');
    } else {
      buf += ch;
    }
  }
  if (buf) parts.push(buf);
  return parts.filter((p, idx) => !(p === ' ' && (idx === parts.length - 1 || parts[idx + 1] === '>')));
}

function matchesSelector(el, selector) {
  return splitTopLevel(selector, ',').some((complex) => {
    const tokens = tokenizeComplex(complex);
    if (!tokens.length) return false;
    const matchAt = (node, idx) => {
      if (!matchesSimple(node, tokens[idx])) return false;
      if (idx === 0) return true;
      const comb = tokens[idx - 1];
      if (comb === '>') return matchAt(node.parentNode, idx - 2);
      for (let p = node.parentNode; p && p.nodeType === 1; p = p.parentNode) {
        if (matchAt(p, idx - 2)) return true;
      }
      return false;
    };
    return matchAt(el, tokens.length - 1);
  });
}

class DomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.detail = init.detail;
    this.key = init.key || '';
    this.shiftKey = Boolean(init.shiftKey);
    this.ctrlKey = Boolean(init.ctrlKey);
    this.metaKey = Boolean(init.metaKey);
    this.defaultPrevented = false;
    this.target = null;
    this.currentTarget = null;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this._stopped = true; }
}

function createDom({ url, html }) {
  const listenersOf = new WeakMap();
  const getMap = (t) => {
    let m = listenersOf.get(t);
    if (!m) { m = new Map(); listenersOf.set(t, m); }
    return m;
  };
  const addListener = (t, type, fn, opts) => {
    const m = getMap(t);
    if (!m.has(type)) m.set(type, []);
    m.get(type).push({ fn, once: Boolean(opts && opts.once) });
  };
  const removeListener = (t, type, fn) => {
    const list = getMap(t).get(type);
    if (!list) return;
    getMap(t).set(type, list.filter((e) => e.fn !== fn));
  };
  const fireOn = (t, ev) => {
    ev.currentTarget = t;
    const list = [...(getMap(t).get(ev.type) || [])];
    for (const entry of list) {
      if (entry.once) removeListener(t, ev.type, entry.fn);
      entry.fn.call(t, ev);
    }
  };

  class Node {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
    }
    get firstChild() { return this.childNodes[0] || null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    get isConnected() {
      let cur = this;
      while (cur) { if (cur === doc) return true; cur = cur.parentNode; }
      return false;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    prepend(...nodes) {
      for (const n of nodes.reverse()) {
        const node = typeof n === 'string' ? new Text(n) : n;
        if (node.parentNode) node.parentNode.removeChild(node);
        node.parentNode = this;
        this.childNodes.unshift(node);
      }
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(typeof n === 'string' ? new Text(n) : n);
    }
    removeChild(child) {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) { this.childNodes.splice(i, 1); child.parentNode = null; }
      return child;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
    addEventListener(type, fn, opts) { addListener(this, type, fn, opts); }
    removeEventListener(type, fn) { removeListener(this, type, fn); }
    dispatchEvent(ev) {
      ev.target = this;
      let cur = this;
      while (cur) {
        fireOn(cur, ev);
        if (!ev.bubbles || ev._stopped) break;
        cur = cur.parentNode;
      }
      if (ev.bubbles && !ev._stopped && cur !== win) fireOn(win, ev);
      return !ev.defaultPrevented;
    }
  }

  class Text extends Node {
    constructor(data) { super(3); this.data = String(data); }
    get textContent() { return this.data; }
    set textContent(v) { this.data = String(v); }
  }

  class Element extends Node {
    constructor(tag, ns = null) {
      super(1);
      this.tagName = ns ? tag : tag.toUpperCase();
      this.namespaceURI = ns;
      this.attrs = new Map();
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.clientWidth = 960;
      this.clientHeight = 600;
      this._value = undefined;
      this._checked = false;
      this._inert = false;
      const styles = new Map();
      this.style = new Proxy(styles, {
        get(t, k) {
          if (k === 'setProperty') return (p, v) => t.set(p, String(v));
          if (k === 'getPropertyValue') return (p) => t.get(p) || '';
          return t.get(toKebab(String(k))) || '';
        },
        set(t, k, v) { t.set(toKebab(String(k)), String(v)); return true; },
      });
      const self = this;
      this.dataset = new Proxy({}, {
        get(_, k) { return self.attrs.get(`data-${toKebab(String(k))}`); },
        set(_, k, v) { self.attrs.set(`data-${toKebab(String(k))}`, String(v)); return true; },
        deleteProperty(_, k) { self.attrs.delete(`data-${toKebab(String(k))}`); return true; },
        ownKeys() { return [...self.attrs.keys()].filter((k) => k.startsWith('data-')).map((k) => toCamel(k.slice(5))); },
        getOwnPropertyDescriptor(_, k) {
          const v = self.attrs.get(`data-${toKebab(String(k))}`);
          return v === undefined ? undefined : { enumerable: true, configurable: true, value: v };
        },
      });
      this.classList = {
        contains: (c) => self.className.split(/\s+/).includes(c),
        add: (...cs) => { const s = new Set(self.className.split(/\s+/).filter(Boolean)); cs.forEach((c) => s.add(c)); self.className = [...s].join(' '); },
        remove: (...cs) => { const s = new Set(self.className.split(/\s+/).filter(Boolean)); cs.forEach((c) => s.delete(c)); self.className = [...s].join(' '); },
      };
    }
    get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
    get options() { return this.querySelectorAll('option'); }
    get rows() { return this.children.filter((c) => c.tagName === 'TR'); }
    get cells() { return this.children.filter((c) => c.tagName === 'TD' || c.tagName === 'TH'); }
    get id() { return this.attrs.get('id') || ''; }
    set id(v) { this.attrs.set('id', String(v)); }
    get className() { return this.attrs.get('class') || ''; }
    set className(v) { this.attrs.set('class', String(v)); }
    get type() { return (this.attrs.get('type') || '').toLowerCase(); }
    get href() { return this.attrs.get('href') || ''; }
    get hidden() { return this.attrs.has('hidden'); }
    set hidden(v) { if (v) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
    get disabled() { return this.attrs.has('disabled'); }
    set disabled(v) { if (v) this.attrs.set('disabled', ''); else this.attrs.delete('disabled'); }
    get open() { return this.attrs.has('open'); }
    set open(v) { if (v) this.attrs.set('open', ''); else this.attrs.delete('open'); }
    get checked() { return this._checked; }
    set checked(v) { this._checked = Boolean(v); if (v) this.attrs.set('checked', ''); else this.attrs.delete('checked'); }
    get value() {
      if (this._value !== undefined) return this._value;
      if (this.tagName === 'SELECT') {
        const opts = this.options;
        const sel = opts.find((o) => o.hasAttribute('selected')) || opts[0];
        return sel ? sel.value : '';
      }
      return this.attrs.has('value') ? this.attrs.get('value') : '';
    }
    set value(v) {
      this._value = String(v);
      if (this.tagName === 'SELECT') {
        for (const o of this.options) {
          if (o.value === this._value) o.attrs.set('selected', '');
          else o.attrs.delete('selected');
        }
      }
    }
    get inert() { return this._inert || this.attrs.has('inert'); }
    set inert(v) { this._inert = Boolean(v); }
    get tabIndex() { return this.attrs.has('tabindex') ? Number(this.attrs.get('tabindex')) : 0; }
    set tabIndex(v) { this.attrs.set('tabindex', String(v)); }
    get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
    set textContent(v) { this.childNodes = []; if (v !== null && v !== undefined && v !== '') this.appendChild(new Text(v)); }
    getAttribute(k) { const v = this.attrs.get(k); return v === undefined ? null : v; }
    hasAttribute(k) { return this.attrs.has(k); }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'value') this._value = String(v);
      if (k === 'checked') this._checked = true;
      if (k === 'inert') this._inert = true;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
      if (k === 'checked') this._checked = false;
      if (k === 'inert') this._inert = false;
    }
    matches(sel) { return matchesSelector(this, sel); }
    closest(sel) {
      for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentNode) if (matchesSelector(cur, sel)) return cur;
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (matchesSelector(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = doc.body; }
    select() {}
    setSelectionRange() {}
    setPointerCapture() {}
    scrollTo() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 200 }; }
    showModal() { this.open = true; }
    close() { if (this.open) { this.open = false; this.dispatchEvent(new DomEvent('close')); } }
    click() {
      if (this.disabled) return;
      if (this.tagName === 'INPUT' && this.type === 'checkbox') {
        this.checked = !this.checked;
        this.dispatchEvent(new DomEvent('change', { bubbles: true }));
      } else if (this.tagName === 'INPUT' && this.type === 'radio') {
        this.checked = true;
        this.dispatchEvent(new DomEvent('change', { bubbles: true }));
      }
      this.dispatchEvent(new DomEvent('click', { bubbles: true, cancelable: true }));
    }
  }

  const doc = new Node(9);
  doc.hidden = false;
  doc.title = '';
  doc.documentElement = null;
  doc.body = null;
  doc.head = null;
  doc.activeElement = null;
  doc.execCommand = () => true;
  doc.createElement = (tag) => {
    const el = new Element(tag);
    if (tag.toLowerCase() === 'iframe') el.contentWindow = { postMessage() {} };
    if (tag.toLowerCase() === 'canvas') el.getContext = () => null;
    return el;
  };
  doc.createElementNS = (ns, tag) => new Element(tag, ns);
  doc.createTextNode = (t) => new Text(t);
  doc.getElementById = (id) => (doc.documentElement ? doc.documentElement.querySelector(`#${id}`) : null);
  doc.querySelector = (sel) => (doc.documentElement ? doc.documentElement.querySelector(sel) : null);
  doc.querySelectorAll = (sel) => (doc.documentElement ? doc.documentElement.querySelectorAll(sel) : []);
  doc.getSelection = () => null;
  Object.defineProperty(doc, 'scrollingElement', { get: () => doc.documentElement });

  const stack = [doc];
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([A-Za-z0-9-]+)\s*>|<([A-Za-z0-9-]+)([^>]*?)(\/?)>/gi;
  let pos = 0;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m.index > pos) stack[stack.length - 1].appendChild(new Text(decodeEntities(html.slice(pos, m.index))));
    pos = re.lastIndex;
    if (m[0].startsWith('<!')) continue;
    if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
    const tag = m[2].toLowerCase();
    const el = new Element(tag);
    const attrRe = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let am;
    while ((am = attrRe.exec(m[3] || '')) !== null) {
      el.setAttribute(am[1], am[2] !== undefined ? decodeEntities(am[2]) : am[3] !== undefined ? decodeEntities(am[3]) : am[4] !== undefined ? decodeEntities(am[4]) : '');
    }
    stack[stack.length - 1].appendChild(el);
    if (tag === 'html') doc.documentElement = el;
    else if (tag === 'body') doc.body = el;
    else if (tag === 'head') doc.head = el;
    if (!m[4] && !VOID_TAGS.has(tag)) stack.push(el);
  }
  doc.activeElement = doc.body;

  const timers = new Map();
  let nextTimer = 1;
  const setTimer = (fn, ms, repeat) => {
    const id = nextTimer++;
    timers.set(id, { id, fn, ms: Number(ms) || 0, repeat, cleared: false });
    return id;
  };
  const clearTimer = (id) => { const h = timers.get(id); if (h) { h.cleared = true; timers.delete(id); } };

  const store = new Map();
  const opened = [];
  const copied = [];
  const parsedUrl = new URL(url);
  const win = {
    document: doc,
    location: parsedUrl,
    matchMedia: (q) => ({ media: q, matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ fontFamily: 'sans-serif' }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    sessionStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(String(k), String(v)),
      removeItem: (k) => store.delete(k),
    },
    crypto: webcrypto,
    URL,
    URLSearchParams,
    Headers,
    Event: DomEvent,
    CustomEvent: DomEvent,
    KeyboardEvent: DomEvent,
    Node,
    Element,
    CSS: { escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') },
    innerWidth: 1520,
    innerHeight: 900,
    setTimeout: (fn, ms) => setTimer(fn, ms, false),
    clearTimeout: clearTimer,
    setInterval: (fn, ms) => setTimer(fn, ms, true),
    clearInterval: clearTimer,
    addEventListener: (type, fn, opts) => addListener(win, type, fn, opts),
    removeEventListener: (type, fn) => removeListener(win, type, fn),
    dispatchEvent: (ev) => { fireOn(win, ev); return !ev.defaultPrevented; },
    confirm: () => true,
    open: (...args) => { opened.push(args); },
    navigator: { clipboard: { writeText: async (t) => { copied.push(t); } } },
    console,
    fetch: (input, init) => {
      const target = typeof input === 'string' && input.startsWith('/') ? `${parsedUrl.origin}${input}` : input;
      return globalThis.fetch(target, init);
    },
  };
  win.window = win;
  win.self = win;
  win.parent = win;
  win.globalThis = win;

  return { win, doc, opened, copied, close() { timers.clear(); } };
}

async function flushUntil(pred, { timeoutMs = 6000, label = 'condition' } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function setInput(el, value, win) {
  assert.ok(el, 'expected input element');
  el.value = String(value);
  el.dispatchEvent(new win.Event('input', { bubbles: true }));
}

function setSelect(el, value, win) {
  assert.ok(el, 'expected select element');
  el.value = String(value);
  el.dispatchEvent(new win.Event('change', { bubbles: true }));
}

async function mountApp({
  dataRoot = tempDir('ls-sa-'),
  useGit = false,
  view = 'studio',
  hostMode = false,
  simulateTutor = false,
  fetchHook = null,
} = {}) {
  const ws = new Workspace({
    dataRoot,
    mode: 'test',
    useGit,
    bundle: { seriesId: 'fixture-series', curriculumDir: FIXTURES, mediaDir: null, labsDir: null },
  });
  const token = 'settings-author-token-0123456789';
  const agentEvents = [];
  const host = new DevHost({
    token,
    port: 0,
    host: '127.0.0.1',
    onAgentMessage: simulateTutor ? (entry) => agentEvents.push(entry) : null,
  });
  registerRoutes(host, ws, { Response, publicDir: PUBLIC });
  await host.run();
  closables.push({ close: async () => { await host.close(); ws.close(); } });

  const baseUrl = `http://127.0.0.1:${host.port}`;
  const path = view === 'companion' ? `/companion?token=${token}` : `/?token=${token}`;
  const html = await (await fetch(`${baseUrl}${path}`)).text();
  const preload = await (await fetch(`${baseUrl}/preload.js`)).text();
  const appSrc = await (await fetch(`${baseUrl}/app.js`)).text();
  const dom = createDom({ url: `${baseUrl}${path}`, html });
  closables.push(dom);

  if (fetchHook) {
    const orig = dom.win.fetch;
    dom.win.fetch = (input, init) => fetchHook(input, init, orig);
  }
  const ctx = vm.createContext(dom.win);
  vm.runInContext(preload, ctx, { filename: 'preload.js' });

  const auxCalls = [];
  const splitCalls = [];
  const startConvCalls = [];
  if (hostMode) {
    delete dom.doc.documentElement.dataset.previewHost;
    dom.win.sidecar.ui.toggleAuxPane = (req) => auxCalls.push(req);
    dom.win.sidecar.ui.toggleConversation = (id, opts) => splitCalls.push({ id, opts });
    const origStart = dom.win.sidecar.agent.startConversation;
    dom.win.sidecar.agent.startConversation = (msg, title) => {
      startConvCalls.push({ msg, title });
      return origStart(msg, title);
    };
  }

  vm.runInContext(appSrc, ctx, { filename: 'app.js' });
  await flushUntil(() => dom.doc.getElementById('app').dataset.state === 'ready', { label: 'app ready' });
  return { ws, host, dom, doc: dom.doc, win: dom.win, dataRoot, agentEvents, auxCalls, splitCalls, startConvCalls };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('Companion button is always visible in Studio view and routes host vs preview cleanly', { skip }, async () => {
  // 1. Preview mode: visible immediately, opens /companion?token=... in new tab.
  const prev = await mountApp({ hostMode: false });
  const btnPrev = prev.doc.getElementById('open-companion');
  assert.ok(btnPrev && !btnPrev.hidden, '#open-companion visible in Studio view');
  assert.equal(btnPrev.textContent.trim(), 'Companion');
  btnPrev.click();
  assert.equal(prev.dom.opened.length, 1);
  assert.match(prev.dom.opened[0][0], /^\/companion\?token=/);
  assert.equal(prev.dom.opened[0][1], '_blank');
  assert.equal(prev.dom.opened[0][2], 'noopener');

  // 2. Host mode: calls window.sidecar.ui.toggleAuxPane with companion URI; offers split focus when tutor chat exists.
  const hosted = await mountApp({ hostMode: true });
  hosted.win.sessionStorage.setItem('ls.tutorId.fixture-series', 'conv-existing-42');
  const btnHost = hosted.doc.getElementById('open-companion');
  assert.ok(btnHost && !btnHost.hidden);
  btnHost.click();
  assert.deepEqual(JSON.parse(JSON.stringify(hosted.auxCalls)), [{
    tabType: 'sidecarView',
    uri: 'sidecar://learning-studio/learning_studio/companion',
  }]);
  const focusBtn = hosted.doc.querySelector('[data-fk="toast-action"]');
  assert.ok(focusBtn && focusBtn.textContent.includes('Focus tutor chat'));
  focusBtn.click();
  assert.deepEqual(JSON.parse(JSON.stringify(hosted.splitCalls)), [{ id: 'conv-existing-42', opts: { split: 'right', replace: true } }]);

  // 3. Companion view hides the Companion launcher.
  const comp = await mountApp({ view: 'companion' });
  assert.equal(comp.doc.getElementById('open-companion').hidden, true);
});

test('Settings panel has 4 tabs, updates Agents & Swarm, and persists across reload', { skip }, async () => {
  const dataRoot = tempDir('ls-sa-settings-');
  const app = await mountApp({ dataRoot });
  const { doc, win } = app;

  const settingsBtn = doc.getElementById('settings-btn');
  assert.ok(settingsBtn);
  assert.equal(settingsBtn.textContent.trim(), 'Settings');
  settingsBtn.click();

  const dlg = doc.getElementById('repo-dialog');
  assert.equal(dlg.open, true);
  const tabs = [...dlg.querySelectorAll('[role="tab"]')].map((b) => b.textContent.trim());
  assert.deepEqual(tabs, ['Repositories & Sync', 'Agents & Swarm', 'Course Drafts & Contributions', 'Prompts']);
  assert.ok(doc.getElementById('settings-catalog-url'), 'Catalog URL input present in Repositories & Sync');

  // Switch to Agents & Swarm tab via keyboard ArrowRight.
  doc.getElementById('settings-tab-repos').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  await flushUntil(() => doc.getElementById('settings-parallel-workers'), { label: 'Agents & Swarm tab rendered' });

  // Change parallel_workers from 3 -> 5 and confirm range + number stay synced.
  const range = doc.getElementById('settings-parallel-range');
  const num = doc.getElementById('settings-parallel-workers');
  assert.equal(num.value, '3');
  setInput(num, '5', win);
  assert.equal(range.value, '5');

  // Add a custom agent and remove one existing row.
  const beforeRows = dlg.querySelectorAll('.agent-row').length;
  doc.getElementById('settings-agent-add').click();
  await flushUntil(() => dlg.querySelectorAll('.agent-row').length === beforeRows + 1, { label: 'agent row added' });
  const newIdx = beforeRows;
  setInput(dlg.querySelector(`[data-fk="settings-agent-label-${newIdx}"]`), 'Claude Sonnet', win);
  setInput(dlg.querySelector(`[data-fk="settings-agent-id-${newIdx}"]`), 'claude-sonnet-4', win);
  // Remove 'opus' row (index 3).
  dlg.querySelector('[data-fk="settings-agent-rm-3"]').click();
  await flushUntil(() => dlg.querySelectorAll('.agent-row').length === beforeRows, { label: 'agent row removed' });

  // Select Claude Sonnet as default Ask agent and save.
  setSelect(doc.getElementById('settings-default-agent'), 'claude-sonnet-4', win);
  doc.getElementById('settings-save').click();
  await flushUntil(() => doc.getElementById('settings-agents-out')?.textContent.includes('Settings saved.'), { label: 'settings saved' });

  // Verify via fresh mounted UI instance (release single-writer lock first).
  await app.host.close();
  app.ws.close();
  app.dom.close();
  const app2 = await mountApp({ dataRoot });
  app2.doc.getElementById('settings-btn').click();
  app2.doc.getElementById('settings-tab-agents').click();
  await flushUntil(() => app2.doc.getElementById('settings-parallel-workers')?.value === '5', { label: 'persisted workers' });
  assert.equal(app2.doc.getElementById('settings-default-agent').value, 'claude-sonnet-4');
  assert.ok(app2.doc.getElementById('settings-default-agent').textContent.includes('Claude Sonnet'));
});

test('Ask selector sends agent & start_new_chat, passes model to /_sidecar/new-conversation, and falls back when empty', { skip }, async () => {
  const askPayloads = [];
  const newConvPayloads = [];
  const sendMsgPayloads = [];
  const app = await mountApp({
    hostMode: true,
    fetchHook: async (input, init, orig) => {
      const url = String(input);
      if (init?.body) {
        if (url.endsWith('/api/ask')) askPayloads.push(JSON.parse(init.body));
        if (url.endsWith('/_sidecar/new-conversation')) newConvPayloads.push(JSON.parse(init.body));
        if (url.endsWith('/_sidecar/send-message')) sendMsgPayloads.push(JSON.parse(init.body));
      }
      return orig(input, init);
    },
  });
  const { doc, win, startConvCalls } = app;

  // 1. First ask with model 'pro' -> POST /_sidecar/new-conversation includes model: 'pro'.
  doc.getElementById('ask-open').click();
  assert.ok(doc.getElementById('ask-form'));
  const sel = doc.getElementById('ask-agent');
  assert.ok(sel && sel.options.length >= 4);
  setSelect(sel, 'pro', win);
  setInput(doc.getElementById('ask-text'), 'Explain attention scaling?', win);
  doc.getElementById('ask-send').click();
  await flushUntil(() => newConvPayloads.length === 1 && !doc.getElementById('ask-form'), { label: 'first ask completed' });
  assert.equal(askPayloads[0].agent, 'pro');
  assert.equal(newConvPayloads[0].model, 'pro');
  assert.equal(startConvCalls.length, 0, 'non-empty model calls /_sidecar/new-conversation directly');

  // 2. Second ask switching agent 'pro' -> 'flash' auto-checks New chat and starts a new conversation.
  doc.getElementById('ask-open').click();
  setSelect(doc.getElementById('ask-agent'), 'flash', win);
  assert.equal(doc.getElementById('ask-new-chat').checked, true, 'New chat auto-checked when switching agents mid-series');
  setInput(doc.getElementById('ask-text'), 'Quick summary of KV cache?', win);
  doc.getElementById('ask-send').click();
  await flushUntil(() => newConvPayloads.length === 2 && !doc.getElementById('ask-form'), { label: 'second ask completed' });
  assert.equal(askPayloads[1].agent, 'flash');
  assert.equal(askPayloads[1].start_new_chat, true);
  assert.equal(newConvPayloads[1].model, 'flash');

  // 3. Third ask keeping 'flash' without New chat reuses existing conversation via sendMessage.
  doc.getElementById('ask-open').click();
  setSelect(doc.getElementById('ask-agent'), 'flash', win);
  const chk = doc.getElementById('ask-new-chat');
  if (chk.checked) chk.click();
  setInput(doc.getElementById('ask-text'), 'Follow-up on memory bandwidth?', win);
  doc.getElementById('ask-send').click();
  await flushUntil(() => sendMsgPayloads.length === 1 && !doc.getElementById('ask-form'), { label: 'third ask reuse completed' });
  assert.equal(askPayloads[2].start_new_chat, undefined);

  // 4. Fourth ask with Host default ('') + New chat falls back to window.sidecar.agent.startConversation.
  doc.getElementById('ask-open').click();
  setSelect(doc.getElementById('ask-agent'), '', win);
  const chk4 = doc.getElementById('ask-new-chat');
  if (!chk4.checked) chk4.click();
  setInput(doc.getElementById('ask-text'), 'Default model check?', win);
  doc.getElementById('ask-send').click();
  await flushUntil(() => startConvCalls.length === 1 && !doc.getElementById('ask-form'), { label: 'fourth ask fallback completed' });
  assert.equal(askPayloads[3].agent, undefined);
  assert.equal(askPayloads[3].start_new_chat, true);
  assert.equal(newConvPayloads[2].model, undefined);
});

test('Create Course (with book), Concept-Graph review/comment/approve, and Settings drafts + remotes + push', { skip: skipGit }, async () => {
  const newConvPayloads = [];
  const pushPayloads = [];
  const app = await mountApp({
    useGit: true,
    hostMode: true,
    fetchHook: async (input, init, orig) => {
      const url = String(input);
      if (url.endsWith('/_sidecar/new-conversation') && init?.body) newConvPayloads.push(JSON.parse(init.body));
      if (url.endsWith('/api/author/push') && init?.body) {
        const body = JSON.parse(init.body);
        pushPayloads.push(body);
        return new globalThis.Response(JSON.stringify({
          ok: true,
          remote: body.remote || 'origin',
          branch: body.branch || 'main',
          pr_hint: `https://github.com/org/${body.series_id}/compare/main...you:${body.branch || 'main'}?expand=1`,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return orig(input, init);
    },
  });
  const { doc, win } = app;

  // First bump parallel_workers to 4 so Create Course pre-fills 4.
  await fetch(`http://127.0.0.1:${app.host.port}/api/settings/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'settings-author-token-0123456789' },
    body: JSON.stringify({ settings: { authoring: { parallel_workers: 4 } } }),
  });
  // Reload settings via opening Settings and waiting for the updated value to render.
  doc.getElementById('settings-btn').click();
  doc.getElementById('settings-tab-agents').click();
  await flushUntil(() => doc.getElementById('settings-parallel-workers')?.value === '4', { label: 'settings refreshed to 4' });
  doc.getElementById('repo-dialog').close();

  // Navigate to Explore and click + Create Course.
  doc.getElementById('tab-explore').click();
  await flushUntil(() => doc.getElementById('explore-create-course'), { label: 'explore create button' });
  doc.getElementById('explore-create-course').click();
  assert.equal(doc.getElementById('create-course-dialog').open, true);

  setInput(doc.getElementById('cc-input-title'), 'Diffusion Models from Scratch', win);
  assert.equal(doc.getElementById('cc-input-slug').value, 'diffusion-models-from-scratch');
  assert.equal(doc.getElementById('cc-input-workers').value, '4');
  setInput(doc.getElementById('cc-input-objective'), 'Implement DDPM and flow matching samplers from first principles.', win);
  setInput(doc.getElementById('cc-input-topics'), 'score matching, DDPM, CFG', win);
  setInput(doc.getElementById('cc-input-seeds'), 'https://arxiv.org/abs/2006.11239', win);
  setInput(doc.querySelector('[data-fk="cc-book-0-title"]'), 'The Principles of Diffusion Models', win);
  setInput(doc.querySelector('[data-fk="cc-book-0-authors"]'), 'Lai et al.', win);
  setInput(doc.querySelector('[data-fk="cc-book-0-source"]'), 'https://example.org/diffusion-book', win);
  setInput(doc.querySelector('[data-fk="cc-book-0-chapters"]'), '1-4', win);
  setSelect(doc.getElementById('cc-input-agent'), 'opus', win);

  doc.getElementById('cc-submit').click();
  await flushUntil(() => !doc.getElementById('create-course-dialog').open, { label: 'create modal closed' });
  await flushUntil(() => doc.getElementById('cg-draft-stage')?.textContent === 'Exploring', { label: 'draft concept map open' });
  assert.equal(doc.getElementById('cg-draft-workers').textContent, 'parallel_workers = 4');
  assert.ok(doc.getElementById('cg-approve-btn').textContent.includes('4 at a time'));
  assert.equal(newConvPayloads[0].model, 'opus');
  assert.match(newConvPayloads[0].message, /LEARNING_STUDIO_AUTHOR_V1/);

  // Submit graph feedback comment (with book + URL).
  setInput(doc.getElementById('cg-comment-text'), 'Add a concept for continuous-time SDEs before flow matching.', win);
  setInput(doc.getElementById('cg-comment-urls'), 'https://arxiv.org/abs/2011.13456', win);
  setInput(doc.getElementById('cg-comment-books'), 'Score-Based Generative Modeling | Song | https://example.org/song | Ch 2', win);
  setSelect(doc.getElementById('cg-comment-agent'), 'pro', win);
  doc.getElementById('cg-comment-submit').click();
  await flushUntil(() => newConvPayloads.length >= 2 && doc.getElementById('cg-draft-stage')?.textContent === 'Graph review', { label: 'stage graph_review & handoff' });
  await flushUntil(() => doc.getElementById('cg-comments-list')?.textContent.includes('continuous-time SDEs'), { label: 'comment history shown' });
  assert.equal(newConvPayloads[1].model, 'pro');
  assert.match(newConvPayloads[1].message, /LEARNING_STUDIO_GRAPH_REVIEW_V1/);

  // Approve graph & build lectures (4 at a time).
  doc.getElementById('cg-approve-btn').click();
  await flushUntil(() => newConvPayloads.length >= 3 && doc.getElementById('cg-draft-stage')?.textContent === 'Approved', { label: 'stage approved & handoff' });
  assert.match(newConvPayloads[2].message, /LEARNING_STUDIO_BUILD_SWARM_V1/);

  // Open Settings -> Course Drafts & Contributions, save remotes, push branch, verify PR link.
  doc.getElementById('settings-btn').click();
  doc.getElementById('settings-tab-drafts').click();
  await flushUntil(() => doc.querySelector('.draft-card[data-series="diffusion-models-from-scratch"]'), { label: 'draft card in settings' });
  const card = doc.querySelector('.draft-card[data-series="diffusion-models-from-scratch"]');
  assert.ok(card.textContent.includes('Approved'));
  setInput(card.querySelector('#dr-origin-diffusion-models-from-scratch'), 'https://github.com/you/diffusion-models-from-scratch.git', win);
  setInput(card.querySelector('#dr-upstream-diffusion-models-from-scratch'), 'https://github.com/org/diffusion-models-from-scratch.git', win);
  card.querySelector('[data-fk="dr-save-rem-diffusion-models-from-scratch"]').click();
  await flushUntil(() => !doc.querySelector('[data-fk="draft-push-diffusion-models-from-scratch"]')?.disabled, { label: 'remotes saved & push enabled' });

  doc.querySelector('[data-fk="draft-push-diffusion-models-from-scratch"]').click();
  await flushUntil(() => doc.querySelector('.draft-card[data-series="diffusion-models-from-scratch"] .pr-link'), { label: 'PR hint rendered' });
  assert.equal(pushPayloads.length, 1);
  assert.match(doc.querySelector('.draft-card[data-series="diffusion-models-from-scratch"] .pr-link').href, /^https:\/\/github\.com\/org\/diffusion-models-from-scratch\/compare\//);
});

test('Evolve Course entry points exist and create a contribution branch with Push to Fork + PR hint', { skip: skipGit }, async () => {
  const newConvPayloads = [];
  const app = await mountApp({
    useGit: true,
    hostMode: true,
    fetchHook: async (input, init, orig) => {
      const url = String(input);
      if (url.endsWith('/_sidecar/new-conversation') && init?.body) newConvPayloads.push(JSON.parse(init.body));
      if (url.endsWith('/api/author/push') && init?.body) {
        const body = JSON.parse(init.body);
        return new globalThis.Response(JSON.stringify({
          ok: true,
          remote: body.remote || 'origin',
          branch: body.branch,
          pr_hint: `https://github.com/org/fixture-series/compare/main...you:${body.branch}?expand=1`,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return orig(input, init);
    },
  });
  const { doc, win } = app;

  // Outline entry point.
  assert.ok(doc.getElementById('outline-evolve-btn'));
  // Gaps & Roadmap entry point.
  doc.getElementById('tab-gaps').click();
  await flushUntil(() => doc.getElementById('roadmap-evolve-btn'), { label: 'roadmap evolve button' });
  // Concept Map entry point.
  doc.getElementById('tab-explore').click();
  await flushUntil(() => doc.getElementById('ex-tab-graph'), { label: 'explore tabs' });
  doc.getElementById('ex-tab-graph').click();
  await flushUntil(() => doc.getElementById('cg-evolve-btn'), { label: 'concept map evolve button' });

  doc.getElementById('cg-evolve-btn').click();
  const dlg = doc.getElementById('evolve-course-dialog');
  assert.equal(dlg.open, true);
  setInput(doc.getElementById('ev-input-request'), 'Add an extra reading on speculative decoding and update L01 exercises.', win);
  setInput(doc.getElementById('ev-input-topics'), 'speculative decoding', win);
  setInput(doc.querySelector('[data-fk="ev-book-0-title"]'), 'Efficient Inference Handbook', win);
  setInput(doc.querySelector('[data-fk="ev-book-0-chapters"]'), 'Ch 5', win);
  setInput(doc.getElementById('ev-input-lectures'), 'l01', win);
  setInput(doc.getElementById('ev-input-fork'), 'https://github.com/you/fixture-series.git', win);
  setSelect(doc.getElementById('ev-input-agent'), 'flash', win);

  doc.getElementById('ev-submit').click();
  await flushUntil(() => doc.getElementById('ev-branch-name'), { label: 'evolve branch created' });
  const branch = doc.getElementById('ev-branch-name').textContent;
  assert.match(branch, /^course-edit\//);
  assert.equal(newConvPayloads[0].model, 'flash');
  assert.match(newConvPayloads[0].message, /LEARNING_STUDIO_EVOLVE_V1/);

  // Push to Fork from the evolve confirmation modal.
  doc.getElementById('ev-push-btn').click();
  await flushUntil(() => dlg.querySelector('.pr-link'), { label: 'evolve PR link rendered' });
  assert.match(dlg.querySelector('.pr-link').href, new RegExp(`compare/main\\.\\.\\.you:${branch.replace(/\//g, '\\/')}`));
});

test('public assets contain zero internal-only names or paths', { skip }, () => {
  const forbidden = new RegExp(`\\b(${[
    'jet' + 'ski',
    'goo' + 'gle3',
    'cloud' + 'top',
    'anuj' + 'jamwal',
    'corp\\.goo' + 'gle\\.com',
    'blaze-for-' + 'agents',
  ].join('|')})\\b`, 'i');
  for (const name of ['index.html', 'app.js', 'styles.css']) {
    const src = readFileSync(join(PUBLIC, name), 'utf8');
    assert.equal(forbidden.exec(src), null, `unexpected internal marker in ${name}`);
  }
});

test('R3 P2: standalone Companion navigation/skip-link/h1/toast, no-course Settings copy, and modal Esc confirm', { skip }, async () => {
  // 1. Standalone Companion: Open full Studio navigates same-origin to /?token=..., skip-link targets #companion, h1 exists, Show toast dropped.
  let versionBump = 0;
  const comp = await mountApp({
    view: 'companion',
    hostMode: false,
    fetchHook: async (input, init, orig) => {
      if (String(input).endsWith('/api/state/version') && versionBump > 0) {
        return new globalThis.Response(JSON.stringify({
          version: versionBump,
          series_id: 'fixture-series',
          changes: [{ kind: 'gap', notify: true, summary: 'Tutor flagged a gap.' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return orig(input, init);
    },
  });
  assert.equal(comp.doc.getElementById('skip-link').getAttribute('href'), '#companion');
  assert.ok(comp.doc.querySelector('#companion h1'), 'Companion has an h1');
  let navigatedTo = null;
  comp.win.location.assign = (dest) => { navigatedTo = dest; };
  comp.doc.getElementById('companion-open-studio').click();
  await flushUntil(() => navigatedTo !== null, { label: 'standalone Companion navigated to Studio' });
  assert.match(navigatedTo, /^http:\/\/127\.0\.0\.1:\d+\/\?token=settings-author-token-0123456789$/);

  // Trigger a gap change notification in Companion -> toast renders WITHOUT no-op "Show" button.
  versionBump = 99;
  comp.doc.dispatchEvent(new comp.win.Event('visibilitychange'));
  await flushUntil(() => comp.doc.getElementById('toasts').textContent.includes('Tutor flagged a gap.'), { label: 'companion change toast shown' });
  assert.equal(comp.doc.querySelector('#toasts [data-fk="toast-action"]'), null, 'Companion drops no-op Show action on change toast');

  // 2. Settings course-source copy when no_course_mounted is true: never claims bundled fallback.
  const noCourseWs = new Workspace({ dataRoot: tempDir('ls-sa-nocourse-'), mode: 'test', useGit: false });
  const token = 'nocourse-token-0123456789';
  const ncHost = new DevHost({ token, port: 0, host: '127.0.0.1' });
  registerRoutes(ncHost, noCourseWs, { Response, publicDir: PUBLIC });
  await ncHost.run();
  closables.push({ close: async () => { await ncHost.close(); noCourseWs.close(); } });
  const ncBase = `http://127.0.0.1:${ncHost.port}`;
  const ncDom = createDom({ url: `${ncBase}/?token=${token}`, html: await (await fetch(`${ncBase}/?token=${token}`)).text() });
  closables.push(ncDom);
  const ncCtx = vm.createContext(ncDom.win);
  vm.runInContext(await (await fetch(`${ncBase}/preload.js`)).text(), ncCtx, { filename: 'preload.js' });
  vm.runInContext(await (await fetch(`${ncBase}/app.js`)).text(), ncCtx, { filename: 'app.js' });
  await flushUntil(() => ncDom.doc.getElementById('app').dataset.state === 'ready', { label: 'no-course ready' });
  ncDom.doc.getElementById('settings-btn').click();
  await flushUntil(() => ncDom.doc.getElementById('repo-dialog').open && ncDom.doc.getElementById('repo-dialog').textContent.includes('No course is mounted'), { label: 'honest no-course settings copy' });
  assert.ok(!ncDom.doc.getElementById('repo-dialog').textContent.includes('bundled course as a read-only fallback'), 'must not falsely claim bundled course when none is mounted');
  ncDom.doc.getElementById('repo-dialog').close();

  // 3. Create Course & Evolve Course modals confirm before Esc cancels non-empty inputs.
  const app = await mountApp();
  const { doc, win } = app;
  let confirmCalls = 0;
  let confirmReply = false;
  win.confirm = () => { confirmCalls += 1; return confirmReply; };

  doc.getElementById('tab-explore').click();
  await flushUntil(() => doc.getElementById('explore-create-course'), { label: 'explore create btn' });
  doc.getElementById('explore-create-course').click();
  const ccDlg = doc.getElementById('create-course-dialog');
  assert.equal(ccDlg.open, true);
  // Empty modal cancels without prompting.
  const emptyEv = new win.Event('cancel', { cancelable: true });
  ccDlg.dispatchEvent(emptyEv);
  assert.equal(emptyEv.defaultPrevented, false);
  assert.equal(confirmCalls, 0);

  // Non-empty input -> Esc (cancel) calls confirm; false prevents close, true allows close.
  setInput(doc.getElementById('cc-input-title'), 'Unsaved Course', win);
  confirmReply = false;
  const dirtyEv1 = new win.Event('cancel', { cancelable: true });
  ccDlg.dispatchEvent(dirtyEv1);
  assert.equal(confirmCalls, 1);
  assert.equal(dirtyEv1.defaultPrevented, true, 'declined confirm prevents Esc discard in Create Course');
  confirmReply = true;
  const dirtyEv2 = new win.Event('cancel', { cancelable: true });
  ccDlg.dispatchEvent(dirtyEv2);
  assert.equal(dirtyEv2.defaultPrevented, false, 'accepted confirm allows Esc in Create Course');
  ccDlg.close();

  // Evolve Course modal confirms before Esc cancels non-empty inputs.
  doc.getElementById('tab-lecture').click();
  doc.getElementById('outline-evolve-btn').click();
  const evDlg = doc.getElementById('evolve-course-dialog');
  assert.equal(evDlg.open, true);
  setInput(doc.getElementById('ev-input-request'), 'Add quantization notes', win);
  confirmReply = false;
  const evCancel1 = new win.Event('cancel', { cancelable: true });
  evDlg.dispatchEvent(evCancel1);
  assert.equal(evCancel1.defaultPrevented, true, 'declined confirm prevents Esc discard in Evolve Course');
  confirmReply = true;
  const evCancel2 = new win.Event('cancel', { cancelable: true });
  evDlg.dispatchEvent(evCancel2);
  assert.equal(evCancel2.defaultPrevented, false, 'accepted confirm allows Esc in Evolve Course');
  evDlg.close();
});
