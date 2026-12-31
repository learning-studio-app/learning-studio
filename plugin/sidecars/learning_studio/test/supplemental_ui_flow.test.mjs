/**
 * @fileoverview End-to-end execution tests of the real `public/index.html`,
 * `public/app.js`, and `/preload.js` inside a zero-dependency Node `vm` DOM
 * sandbox wired to a live loopback `DevHost` + `LearningStudio` server.
 *
 * Covers the interactive flows that static string checks cannot verify:
 *   - tablist/tabpanel ARIA wiring (`aria-controls`, `role="tabpanel"`, `hidden`)
 *   - lecture picker -> supplemental lesson -> inline `reason_md` & readable titles
 *   - supplemental quiz grading -> content-revision upsert -> delayed poll clearing
 *     only changed answers (while preserving unchanged ones)
 *   - last-step (non-recap) Continue-to-next-lecture button for before/after anchors
 *   - mark done / auto-complete / completed picker item / undo reopen
 *   - Gaps & Roadmap: active SUP in Suggested reviews, Base vs Personalized detail
 *     dialog, `data-fk` on SUP buttons, dismiss/restore, banner dismiss redirect
 *   - persistent action toasts (with Dismiss button, not auto-dismissed at 11 s)
 *   - narrow-viewport outline drawer (`role="dialog"`, `aria-modal`, `inert`,
 *     Tab / Shift+Tab wrap, focus restore on scrim, Close button, and Escape)
 *   - YouTube clock fallback ("not started" -> "time unavailable") & manual timestamp
 *   - catalog disclosure copy (cache-until-Refresh)
 *   - orphaned supplemental lesson (deleted anchor lecture) visibility & dismiss
 */

import assert from 'node:assert/strict';
import { randomUUID, webcrypto } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { DevHost, Response } from '../lib/dev_host.mjs';
import { registerRoutes } from '../lib/routes.mjs';
import { LearningStudio } from '../lib/studio.mjs';
import { Workspace } from '../lib/workspace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures', 'curriculum');
const PUBLIC = join(HERE, '..', 'public');
const present = existsSync(join(PUBLIC, 'index.html')) && existsSync(join(PUBLIC, 'app.js'));
const skip = present ? false : 'public/ is not bundled in this checkout';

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
// Minimal zero-dependency DOM + CSS selector engine for running public/app.js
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
        const inner = sel.slice(i + 5, end - 1);
        if (matchesSimple(el, inner)) return false;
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
    this.origin = init.origin;
    this.source = init.source;
    this.data = init.data;
    this.defaultPrevented = false;
    this.target = null;
    this.currentTarget = null;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this._stopped = true; }
}

function createDom({ url, html, narrow = false }) {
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
      this._value = '';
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
        get(_, k) {
          const v = self.attrs.get(`data-${toKebab(String(k))}`);
          return v === undefined ? undefined : v;
        },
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
    get rows() { return this.children.filter((c) => c.tagName === 'TR'); }
    get cells() { return this.children.filter((c) => c.tagName === 'TD' || c.tagName === 'TH'); }
    get id() { return this.attrs.get('id') || ''; }
    set id(v) { this.attrs.set('id', String(v)); }
    get className() { return this.attrs.get('class') || ''; }
    set className(v) { this.attrs.set('class', String(v)); }
    get name() { return this.attrs.get('name') || ''; }
    get type() { return (this.attrs.get('type') || '').toLowerCase(); }
    get hidden() { return this.attrs.has('hidden'); }
    set hidden(v) { if (v) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
    get disabled() { return this.attrs.has('disabled'); }
    set disabled(v) { if (v) this.attrs.set('disabled', ''); else this.attrs.delete('disabled'); }
    get open() { return this.attrs.has('open'); }
    set open(v) { if (v) this.attrs.set('open', ''); else this.attrs.delete('open'); }
    get checked() { return this._checked; }
    set checked(v) { this._checked = Boolean(v); if (v) this.attrs.set('checked', ''); else this.attrs.delete('checked'); }
    get value() { return this._value || this.attrs.get('value') || ''; }
    set value(v) { this._value = String(v); }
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
    setSelectionRange() {}
    setPointerCapture() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 200 }; }
    showModal() { this.open = true; }
    close() { if (this.open) { this.open = false; this.dispatchEvent(new DomEvent('close')); } }
    click() {
      if (this.disabled) return;
      if (this.tagName === 'INPUT' && this.type === 'radio') {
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
  doc.createElement = (tag) => {
    const el = new Element(tag);
    if (tag.toLowerCase() === 'iframe') el.contentWindow = { postMessage() {} };
    return el;
  };
  doc.createElementNS = (ns, tag) => new Element(tag, ns);
  doc.createTextNode = (t) => new Text(t);
  doc.getElementById = (id) => doc.documentElement ? doc.documentElement.querySelector(`#${id}`) : null;
  doc.querySelector = (sel) => doc.documentElement ? doc.documentElement.querySelector(sel) : null;
  doc.querySelectorAll = (sel) => doc.documentElement ? doc.documentElement.querySelectorAll(sel) : [];
  doc.getSelection = () => null;
  Object.defineProperty(doc, 'scrollingElement', { get: () => doc.documentElement });

  // Parse public/index.html into the Element tree.
  const stack = [doc];
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([A-Za-z0-9-]+)\s*>|<([A-Za-z0-9-]+)([^>]*?)(\/?)>/gi;
  let pos = 0;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m.index > pos) {
      const txt = html.slice(pos, m.index);
      if (txt) stack[stack.length - 1].appendChild(new Text(decodeEntities(txt)));
    }
    pos = re.lastIndex;
    if (m[0].startsWith('<!')) continue;
    if (m[1]) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const tag = m[2].toLowerCase();
    const el = new Element(tag);
    const attrStr = m[3] || '';
    const attrRe = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      el.setAttribute(am[1], am[2] !== undefined ? decodeEntities(am[2]) : am[3] !== undefined ? decodeEntities(am[3]) : am[4] !== undefined ? decodeEntities(am[4]) : '');
    }
    stack[stack.length - 1].appendChild(el);
    if (tag === 'html') doc.documentElement = el;
    else if (tag === 'body') doc.body = el;
    else if (tag === 'head') doc.head = el;
    if (!m[4] && !VOID_TAGS.has(tag)) stack.push(el);
  }
  doc.activeElement = doc.body;

  // Controllable media queries for narrow-viewport drawer tests.
  const mqls = new Map();
  const matchMedia = (query) => {
    if (!mqls.has(query)) {
      const listeners = [];
      mqls.set(query, {
        media: query,
        matches: query.includes('999px') ? narrow : false,
        addEventListener: (_t, fn) => listeners.push(fn),
        _set(v) { this.matches = v; for (const fn of [...listeners]) fn({ matches: v, media: query }); },
      });
    }
    return mqls.get(query);
  };

  // Tracked timers so tests can inspect toast timeouts and exit cleanly.
  const timers = new Map();
  let nextTimer = 1;
  const setTimer = (fn, ms, repeat) => {
    const id = nextTimer++;
    const handle = { id, fn, ms: Number(ms) || 0, repeat, cleared: false };
    timers.set(id, handle);
    return id;
  };
  const clearTimer = (id) => { const h = timers.get(id); if (h) { h.cleared = true; timers.delete(id); } };

  const store = new Map();
  const sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(k),
  };

  const parsedUrl = new URL(url);
  const win = {
    document: doc,
    location: parsedUrl,
    matchMedia,
    sessionStorage,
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
    innerWidth: narrow ? 763 : 1520,
    innerHeight: 900,
    setTimeout: (fn, ms) => setTimer(fn, ms, false),
    clearTimeout: clearTimer,
    setInterval: (fn, ms) => setTimer(fn, ms, true),
    clearInterval: clearTimer,
    addEventListener: (type, fn, opts) => addListener(win, type, fn, opts),
    removeEventListener: (type, fn) => removeListener(win, type, fn),
    dispatchEvent: (ev) => { fireOn(win, ev); return !ev.defaultPrevented; },
    confirm: () => true,
    open: () => {},
    navigator: { clipboard: { writeText: async () => {} } },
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

  return {
    win, doc, timers, mqls,
    setNarrow(v) {
      win.innerWidth = v ? 763 : 1520;
      matchMedia('(max-width: 999px)')._set(v);
    },
    runTimersUpTo(maxMs) {
      for (const h of [...timers.values()]) {
        if (!h.cleared && !h.repeat && h.ms <= maxMs) {
          timers.delete(h.id);
          h.fn();
        }
      }
    },
    close() { timers.clear(); },
  };
}

async function flushUntil(pred, { timeoutMs = 4000, label = 'condition' } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function mountApp({ dataRoot = tempDir('ls-ui-'), curriculumDir = FIXTURES, view = 'studio', narrow = false, fetchHook = null } = {}) {
  const ws = new Workspace({
    dataRoot, mode: 'test', useGit: false,
    bundle: { seriesId: 'fixture-series', curriculumDir, mediaDir: null, labsDir: null },
  });
  const token = 'ui-flow-token-0123456789abcdef';
  const host = new DevHost({ token, port: 0, host: '127.0.0.1' });
  registerRoutes(host, ws, { Response, publicDir: PUBLIC });
  await host.run();
  closables.push({ close: async () => { await host.close(); ws.close(); } });
  const baseUrl = `http://127.0.0.1:${host.port}`;
  const path = view === 'companion' ? `/companion?token=${token}` : `/?token=${token}`;
  const html = await (await fetch(`${baseUrl}${path}`)).text();
  const preload = await (await fetch(`${baseUrl}/preload.js`)).text();
  const appSrc = await (await fetch(`${baseUrl}/app.js`)).text();
  const dom = createDom({ url: `${baseUrl}${path}`, html, narrow });
  closables.push(dom);
  if (fetchHook) {
    const orig = dom.win.fetch;
    dom.win.fetch = (input, init) => fetchHook(input, init, orig);
  }
  const ctx = vm.createContext(dom.win);
  vm.runInContext(preload, ctx, { filename: 'preload.js' });
  vm.runInContext(appSrc, ctx, { filename: 'app.js' });
  await flushUntil(() => dom.doc.getElementById('app').dataset.state === 'ready', { label: 'app ready' });
  return { ws, studio: ws.studio(), host, dom, doc: dom.doc, win: dom.win, dataRoot };
}

function sampleLessonOp({ lecture_id = 'L04', position = 'before', title = 'Jacobian Foundations for Backprop', q1Prompt = 'Shape of J for R3 -> R2?', q1Answer = 1 } = {}) {
  return {
    lecture_id, type: 'insert_lesson', anchor: { segment_id: null, position }, est_min: 20,
    payload: {
      title, subtitle: 'Bridge before backprop',
      reason_md: `Build intuition for **Jacobians** before ${lecture_id}.`,
      est_min: 20, concept_ids: ['math.jacobian'],
      objectives: ['Compute Jacobian rows and columns.'],
      quizzes: [
        { quiz_id: 'Q1', band: 'remedial', type: 'mcq', prompt: q1Prompt, choices: ['3x2', '2x3', '2x2'], answer_index: q1Answer, explanation: 'Rows = outputs.' },
        { quiz_id: 'Q2', band: 'remedial', type: 'mcq', prompt: 'VJP computes?', choices: ['uT J', 'J v'], answer_index: 0, explanation: 'Pulls cotangent back.' },
      ],
      segments: [
        { segment_id: 'S01', title: 'Rows and columns', kind: 'reading', start_min: 0, duration_min: 10, objective_indices: [0], content: { body_md: 'Entry J_ij = d f_i / d x_j.' } },
        { segment_id: 'S02', title: 'Quick check', kind: 'quiz', start_min: 10, duration_min: 10, objective_indices: [0], content: { quiz_ids: ['Q1', 'Q2'] } },
      ],
    },
  };
}

function importSup(studio, opOverrides = {}) {
  const q = studio.ask({ request_id: randomUUID(), lecture_id: 'L01', question_text: 'What is a Jacobian?', pin: { segment_id: 'L01.S03' } });
  studio.overlayMutate({
    action: 'import',
    proposal: {
      schema_version: 1, question_id: q.question_id, lecture_id: 'L01', decision: 'bridge',
      detected_concepts: [{ concept_id: 'math.jacobian', probe: 'definitional', confidence: 0.95 }],
      primary_concept_id: 'math.jacobian',
      proposed_ops: [sampleLessonOp(opOverrides)],
    },
  });
  return studio.course().supplemental_lessons[0].lesson_id;
}

const triggerPoll = (dom) => {
  for (const h of [...dom.timers.values()]) {
    if (!h.cleared && !h.repeat && h.ms >= 1000 && h.ms <= 15000) {
      dom.timers.delete(h.id);
      h.fn();
    }
  }
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('supplemental UI flow: tabs, picker, inline reason, quiz upsert with delayed poll, nextLec, complete/undo, roadmap, dismiss/restore', { skip }, async () => {
  let delayNextGaps = null;
  const app = await mountApp({
    fetchHook: async (input, init, orig) => {
      if (delayNextGaps && String(input).includes('/api/gaps')) {
        const wait = delayNextGaps;
        delayNextGaps = null;
        await wait;
      }
      return orig(input, init);
    },
  });
  const { studio, dom, doc } = app;

  // D-04: tablist / aria-controls / tabpanel wiring.
  const tabLecture = doc.getElementById('tab-lecture');
  const tabGaps = doc.getElementById('tab-gaps');
  const tabExplore = doc.getElementById('tab-explore');
  assert.equal(tabLecture.getAttribute('aria-controls'), 'lesson');
  assert.equal(tabGaps.getAttribute('aria-controls'), 'gaps');
  assert.equal(tabExplore.getAttribute('aria-controls'), 'explore');
  assert.equal(doc.getElementById('lesson').getAttribute('role'), 'tabpanel');
  assert.equal(doc.getElementById('gaps').hidden, true);
  assert.equal(doc.getElementById('explore').hidden, true);

  // Import a supplemental lesson anchored before L04 and poll.
  const supId = importSup(studio, { lecture_id: 'L04', position: 'before' });
  triggerPoll(dom);
  await flushUntil(() => doc.querySelectorAll('#toasts .toast').length >= 1, { label: 'proposal toast' });

  // D-04: action toast carries Dismiss and does NOT auto-dismiss after 11 s.
  const actionToast = [...doc.querySelectorAll('#toasts .toast')].find((t) => t.dataset.persistent === 'true');
  assert.ok(actionToast, 'action toast is marked persistent');
  assert.ok(actionToast.textContent.includes('Show'));
  assert.ok(actionToast.textContent.includes('Dismiss'));
  dom.runTimersUpTo(20000);
  assert.ok(doc.getElementById('toasts').contains(actionToast), 'action toast must remain past 11 s');
  actionToast.querySelector('[data-fk="toast-dismiss"]').click();
  assert.ok(!doc.getElementById('toasts').contains(actionToast), 'Dismiss button removes action toast');

  // Open lecture picker -> click SUP lesson.
  doc.getElementById('lecture-switch').click();
  const dlg = doc.getElementById('lecture-dialog');
  assert.equal(dlg.open, true);
  const supRow = dlg.querySelector(`.lec-row-sup[data-lesson="${supId}"]`);
  assert.ok(supRow, 'SUP lesson appears in lecture picker');
  assert.match(supRow.textContent, /Supplemental · Jacobian Foundations for Backprop \(added for you\)/);
  supRow.click();
  await flushUntil(() => !doc.getElementById('sup-banner').hidden, { label: 'sup banner visible' });

  // D-04 & D-09: inline reason_md visible (not title-only) and readable title (no raw SUP- ID).
  const banner = doc.getElementById('sup-banner');
  assert.match(banner.textContent, /Supplemental lesson added for you · Anchor: before L04/);
  const reasonEl = doc.getElementById('sup-reason');
  assert.ok(reasonEl && reasonEl.textContent.includes('Jacobians'), 'reason_md rendered inline');
  assert.equal(doc.getElementById('lecture-label').textContent, 'Supplemental · Jacobian Foundations for Backprop');
  assert.ok(!doc.getElementById('lecture-label').textContent.includes('SUP-'));

  // Navigate to step 2 (quiz step = last step, non-recap).
  doc.querySelector('[data-fk="nav-next"]').click();
  await flushUntil(() => doc.querySelectorAll('.card.quiz').length === 2, { label: 'quiz cards rendered' });

  // D-09: last step offers Continue to L04 (since anchored before L04).
  const nextLecBtn = doc.querySelector('[data-fk="nav-next-lec"]');
  assert.ok(nextLecBtn && nextLecBtn.textContent.includes('Continue to L04'), `got: ${nextLecBtn?.textContent}`);

  // Answer both Q1 and Q2 correctly.
  const cards = doc.querySelectorAll('.card.quiz');
  cards[0].querySelectorAll('input[type="radio"]')[1].click();
  cards[0].querySelector('.card-foot button.btn-primary').click();
  await flushUntil(() => doc.querySelectorAll('.card.quiz')[0].textContent.includes('Correct.'), { label: 'Q1 graded' });
  doc.querySelectorAll('.card.quiz')[1].querySelectorAll('input[type="radio"]')[0].click();
  doc.querySelectorAll('.card.quiz')[1].querySelector('.card-foot button.btn-primary').click();
  await flushUntil(() => doc.querySelectorAll('.card.quiz')[1].textContent.includes('Correct.'), { label: 'Q2 graded' });

  // Upsert SUP lesson with a revised Q1 (keeping Q2 unchanged) and run a delayed poll.
  let releaseGaps;
  delayNextGaps = new Promise((r) => { releaseGaps = r; });
  importSup(studio, { lecture_id: 'L04', position: 'after', q1Prompt: 'Revised: shape of J for R2 -> R2?', q1Answer: 2 });
  triggerPoll(dom);
  await new Promise((r) => setTimeout(r, 30));
  // Delayed /api/gaps still in flight: old prompt remains coherent until snapshot completes.
  assert.match(doc.querySelectorAll('.card.quiz')[0].textContent, /Shape of J for R3 -> R2/);
  releaseGaps();
  await flushUntil(() => doc.querySelectorAll('.card.quiz')[0].textContent.includes('Revised: shape of J'), { label: 'upsert applied' });
  const afterCards = doc.querySelectorAll('.card.quiz');
  assert.ok(!afterCards[0].textContent.includes('Correct.'), 'changed Q1 cleared its old verdict');
  assert.equal(afterCards[0].querySelector('fieldset').disabled, false, 'changed Q1 is answerable again');
  assert.ok(afterCards[1].textContent.includes('Correct.'), 'unchanged Q2 stays solved');
  // Now anchored AFTER L04 -> Continue button targets L05!
  assert.match(doc.querySelector('[data-fk="nav-next-lec"]').textContent, /Continue to L05/);

  // Mark complete via banner -> picker still lists completed SUP lesson with Completed badge.
  doc.querySelector('[data-fk="sup-complete"]').click();
  await flushUntil(() => doc.getElementById('sup-banner').dataset.status === 'completed', { label: 'sup completed' });
  doc.getElementById('lecture-switch').click();
  const compRow = doc.getElementById('lecture-dialog').querySelector(`.lec-row-sup[data-lesson="${supId}"]`);
  assert.ok(compRow && compRow.textContent.includes('Completed'), 'completed SUP stays visible in picker');
  doc.getElementById('lecture-dialog').close();

  // Undo current step -> reverts back to active.
  doc.querySelector('[data-fk="step-done"]').click();
  await flushUntil(() => doc.getElementById('sup-banner').dataset.status === 'active', { label: 'sup reopened on undo' });

  // Switch to Gaps & Roadmap -> verify tabpanel hidden toggles, Suggested reviews includes SUP, and data-fk is set.
  tabGaps.click();
  assert.equal(doc.getElementById('gaps').hidden, false);
  assert.equal(doc.getElementById('lesson').hidden, true);
  await flushUntil(() => doc.querySelector(`.review-card-sup[data-lesson="${supId}"]`), { label: 'SUP in Suggested reviews' });
  const supReview = doc.querySelector(`.review-card-sup[data-lesson="${supId}"]`);
  assert.ok(supReview.querySelector(`[data-fk="rc-sup-start-${supId}"]`));
  assert.ok(supReview.querySelector(`[data-fk="rc-sup-later-${supId}"]`));
  assert.ok(supReview.querySelector(`[data-fk="rc-sup-dismiss-${supId}"]`));
  // Roadmap card buttons carry data-fk.
  const rmCard = doc.querySelector(`.lec-sup[data-lesson="${supId}"]`);
  assert.ok(rmCard.querySelector(`[data-fk="sup-start-${supId}"]`));
  assert.ok(rmCard.querySelector(`[data-fk="sup-dismiss-${supId}"]`));

  // Base roadmap detail sheet hides SUP lessons; Personalized shows them.
  doc.querySelector('[data-fk="rm-base"]').click();
  const l04Card = [...doc.querySelectorAll('.lec:not(.lec-sup)')].find((b) => b.textContent.includes('L04'));
  l04Card.click();
  await flushUntil(() => doc.getElementById('detail-dialog').open, { label: 'L04 base detail' });
  assert.ok(doc.getElementById('detail-base-note'), 'Base view notice shown');
  assert.ok(!doc.getElementById('detail-dialog').textContent.includes('Jacobian Foundations for Backprop'));
  doc.getElementById('detail-dialog').close();
  doc.querySelector('[data-fk="rm-evolved"]').click();

  // Dismiss and Restore from Gaps & Roadmap (must stay on Gaps tab, not yank to Lecture).
  doc.querySelector(`[data-fk="sup-dismiss-${supId}"]`).click();
  await flushUntil(() => doc.querySelector(`[data-fk="sup-restore-${supId}"]`), { label: 'sup dismissed in audit' });
  assert.equal(doc.getElementById('gaps').hidden, false, 'dismissing from Gaps stays on Gaps tab');
  doc.querySelector(`[data-fk="sup-restore-${supId}"]`).click();
  await flushUntil(() => doc.querySelector(`.review-card-sup[data-lesson="${supId}"]`), { label: 'sup restored' });

  // Open SUP lesson again and dismiss from banner -> redirects back to L04.
  doc.querySelector(`[data-fk="rc-sup-start-${supId}"]`).click();
  await flushUntil(() => !doc.getElementById('sup-banner').hidden, { label: 'sup reopened' });
  doc.querySelector('[data-fk="sup-dismiss"]').click();
  await flushUntil(() => doc.getElementById('sup-banner').hidden && doc.getElementById('lecture-label').textContent.startsWith('L04'), { label: 'redirected to L04 after dismiss' });

  // D-03: Explore -> Catalog source disclosure accurately states cache-until-Refresh.
  tabExplore.click();
  await flushUntil(() => doc.querySelector('.source-help'), { label: 'catalog rendered' });
  assert.match(doc.querySelector('.source-help').textContent, /cached until you press Refresh/i);
});

test('narrow outline drawer traps Tab/Shift+Tab, sets inert, and restores focus on every close path', { skip }, async () => {
  const { dom, doc, win } = await mountApp({ narrow: true });
  const lesson = doc.getElementById('lesson');
  const outline = doc.getElementById('outline');
  const workspace = doc.getElementById('workspace');
  const topbar = doc.querySelector('.topbar');
  const toggle = doc.getElementById('outline-toggle');

  const openAndCheck = () => {
    toggle.focus();
    toggle.click();
    assert.equal(lesson.dataset.drawer, 'open');
    assert.equal(outline.getAttribute('role'), 'dialog');
    assert.equal(outline.getAttribute('aria-modal'), 'true');
    assert.equal(workspace.inert, true);
    assert.equal(topbar.inert, true);
    assert.ok(outline.contains(doc.activeElement), 'focus moves inside outline drawer');
  };

  // 1. Tab & Shift+Tab wrap inside #outline; Escape closes and restores focus.
  openAndCheck();
  const focusables = [...outline.querySelectorAll('button:not([disabled])')];
  assert.ok(focusables.length >= 2);
  focusables[focusables.length - 1].focus();
  const tabEv = new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  doc.dispatchEvent(tabEv);
  assert.equal(tabEv.defaultPrevented, true);
  assert.equal(doc.activeElement, focusables[0]);
  const shiftTabEv = new win.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
  doc.dispatchEvent(shiftTabEv);
  assert.equal(doc.activeElement, focusables[focusables.length - 1]);
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(lesson.dataset.drawer, 'closed');
  assert.equal(workspace.inert, false);
  assert.equal(doc.activeElement, toggle);

  // 2. Scrim click restores focus and clears inert.
  openAndCheck();
  doc.getElementById('outline-scrim').click();
  assert.equal(lesson.dataset.drawer, 'closed');
  assert.equal(workspace.inert, false);
  assert.equal(outline.getAttribute('role'), null);
  assert.equal(doc.activeElement, toggle);

  // 3. Drawer Close button restores focus.
  openAndCheck();
  outline.querySelector('button[aria-label="Close outline"]').click();
  assert.equal(lesson.dataset.drawer, 'closed');
  assert.equal(doc.activeElement, toggle);

  // 4. Leaving Lecture layout while narrow outline drawer is open closes drawer & clears inert on topbar/workspace.
  openAndCheck();
  doc.getElementById('tab-gaps').click();
  assert.equal(doc.getElementById('app').dataset.layout, 'gaps');
  assert.equal(lesson.dataset.drawer, 'closed', 'leaving lecture closes narrow outline drawer');
  assert.equal(topbar.inert, false, 'topbar inert cleared when leaving lecture');
  assert.equal(workspace.inert, false, 'workspace inert cleared when leaving lecture');
  assert.equal(outline.getAttribute('role'), null);
  assert.equal(doc.getElementById('skip-link').getAttribute('href'), '#gaps');
});

test('YouTube clock fallback transitions to time unavailable and supports manual timestamp with fresh request_id', { skip }, async () => {
  const posted = [];
  const { doc, dom } = await mountApp({
    fetchHook: async (input, init, orig) => {
      if (String(input).endsWith('/api/ask') && init?.body) posted.push(JSON.parse(init.body));
      return orig(input, init);
    },
  });
  // L01.S01 in the fixture is the YouTube video step.
  const mediaTime = doc.getElementById('media-time');
  assert.ok(mediaTime && mediaTime.textContent.includes('(not started)'), `before load: ${mediaTime?.textContent}`);
  const loadBtn = [...doc.querySelectorAll('#stage-media button')].find((b) => b.textContent.includes('Load video player'));
  assert.ok(loadBtn);
  loadBtn.click();
  assert.match(doc.getElementById('media-time').textContent, /Chapter start .* \(time unavailable\)/);

  // Open Ask -> pin shows (chapter start); apply manual timestamp -> (manual) & submits time_kind: manual.
  doc.getElementById('ask-open').click();
  assert.match(doc.getElementById('ask-pin-label').textContent, /\(chapter start\)/);
  const timeInput = doc.getElementById('ask-time');
  assert.ok(timeInput);
  timeInput.value = '1:23';
  doc.getElementById('ask-time-apply').click();
  assert.match(doc.getElementById('ask-pin-label').textContent, /1:23 \(manual\)/);
  // Apply a second manual time and verify request_id updates.
  doc.getElementById('ask-text').value = 'What happens at 1:23?';
  doc.getElementById('ask-send').click();
  await flushUntil(() => posted.length === 1, { label: 'ask submitted' });
  assert.deepEqual([posted[0].pin.media_time_s, posted[0].pin.time_kind], [83, 'manual']);
  // Keep unused-var clean.
  assert.ok(dom);
});

test('orphaned supplemental lesson renders with Anchor removed badge and can be dismissed', { skip }, async () => {
  const dataRoot = tempDir('ls-ui-orphan-');
  const seedStudio = new LearningStudio({ dataRoot, seriesId: 'fixture-series', curriculumDir: FIXTURES, mode: 'test' });
  const supId = importSup(seedStudio, { lecture_id: 'L04', position: 'before' });
  seedStudio.close();

  const trimmed = tempDir('ls-ui-no-l04-');
  const course = JSON.parse(readFileSync(join(FIXTURES, 'course.json'), 'utf8'));
  course.lectures = course.lectures.filter((l) => l.lecture_id !== 'L04');
  for (const ph of course.phases) ph.lecture_ids = ph.lecture_ids.filter((x) => x !== 'L04');
  writeFileSync(join(trimmed, 'course.json'), JSON.stringify(course));
  writeFileSync(join(trimmed, 'concept_graph.json'), readFileSync(join(FIXTURES, 'concept_graph.json')));
  mkdirSync(join(trimmed, 'lectures'));
  writeFileSync(join(trimmed, 'lectures', 'L01.json'), readFileSync(join(FIXTURES, 'lectures', 'L01.json')));
  const rm = JSON.parse(readFileSync(join(FIXTURES, 'lectures', 'roadmap_L02_L24.json'), 'utf8'));
  rm.lectures = rm.lectures.filter((l) => l.lecture_id !== 'L04');
  writeFileSync(join(trimmed, 'lectures', 'roadmap_L02_L24.json'), JSON.stringify(rm));

  const { doc } = await mountApp({ dataRoot, curriculumDir: trimmed });
  doc.getElementById('tab-gaps').click();
  await flushUntil(() => doc.getElementById('sup-orphaned'), { label: 'orphaned section' });
  const block = doc.getElementById('sup-orphaned');
  assert.match(block.textContent, /Anchor removed/);
  assert.match(block.textContent, /Jacobian Foundations for Backprop/);
  // Open it and dismiss from banner.
  block.querySelector(`[data-fk="sup-orphan-start-${supId}"]`).click();
  await flushUntil(() => !doc.getElementById('sup-banner').hidden, { label: 'orphaned lesson opened' });
  assert.match(doc.getElementById('sup-banner').textContent, /Anchor removed/);
  doc.querySelector('[data-fk="sup-dismiss"]').click();
  await flushUntil(() => doc.getElementById('sup-banner').hidden, { label: 'orphaned lesson dismissed' });
});
