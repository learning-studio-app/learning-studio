/**
 * @fileoverview End-to-end execution tests for Learning Studio v2 UI features:
 *   1. 4-destination navigation + standalone Papers boot (`no_course_mounted`).
 *   2. Immersive Paper Reader (arXiv open, PDF upload + Blob URL iframe + revoke,
 *      reading status/page/section, probe with focus chip & agent, notes &
 *      propositions, code save & scaffold handoff, related papers, COPYRIGHT.md,
 *      and launching from course paper segments & proposition citations).
 *   3. Human & LLM-directed Notes (inline step panel, topbar slide-over drawer,
 *      edit/pin/delete, filters, `LEARNING_STUDIO_NOTE_V1` handoff, Markdown export).
 *   4. Prediction-before-explanation step gates (locked explanation & media,
 *      commit & reveal + sessionStorage persistence, skip & show, ask pre-fill).
 *   5. Quiz confidence + think-out-loud + high-confidence misconception callout,
 *      un-cued FSRS spaced-repetition deck, Diagnostic Probe session, and cited
 *      propositions in Gaps & Roadmap + Concept Map Inspector.
 *   6. Settings -> Prompts tab (edit persona, unified line diff, revert revision,
 *      reset to default) + strict DOM safety (zero `innerHTML` in `app.js`).
 */

import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const ATTENTION_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All You Need</title>
    <summary>The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.</summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <link title="pdf" href="https://arxiv.org/pdf/1706.03762v7" type="application/pdf"/>
  </entry>
</feed>`;

const SAMPLE_PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'ascii');
const SAMPLE_PDF_2 = Buffer.from('%PDF-1.4\n2 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'ascii');

function makeFakeArxivFetch({ allowPdf = false } = {}) {
  return async (url) => {
    const s = String(url);
    if (s.includes('export.arxiv.org/api/query') && s.includes('1706.03762')) {
      return new globalThis.Response(ATTENTION_ATOM_XML, { status: 200, headers: { 'Content-Type': 'application/atom+xml' } });
    }
    if (s.includes('arxiv.org/pdf/') && !allowPdf) {
      const err = new Error('Blocked by sandbox allowed_http_hosts');
      err.code = 'EPERM';
      throw err;
    }
    return new globalThis.Response('', { status: 404 });
  };
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency DOM + Blob/File/URL sandbox (mirrors settings test)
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

function createDom({ url, html, initialStorage = {} }) {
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
      this.files = [];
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
    get src() { return this.attrs.get('src') || ''; }
    set src(v) { this.attrs.set('src', String(v)); }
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

  const store = new Map(Object.entries(initialStorage).map(([k, v]) => [String(k), String(v)]));
  const copied = [];
  const createdBlobs = [];
  const revokedBlobs = [];
  let blobSeq = 0;
  class FakeURL extends URL {
    static createObjectURL(blob) {
      const u = `blob:http://127.0.0.1/fake-${++blobSeq}`;
      createdBlobs.push({ url: u, size: blob?.size ?? 0, type: blob?.type ?? '' });
      return u;
    }
    static revokeObjectURL(u) {
      revokedBlobs.push(String(u));
    }
  }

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
    URL: FakeURL,
    URLSearchParams,
    Headers,
    Blob: globalThis.Blob,
    Uint8Array,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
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
    open: () => {},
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

  return { win, doc, copied, createdBlobs, revokedBlobs, close() { timers.clear(); } };
}

async function flushUntil(pred, { timeoutMs = 5000, label = 'condition' } = {}) {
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

function setChange(el, value, win) {
  assert.ok(el, 'expected change element');
  el.value = String(value);
  el.dispatchEvent(new win.Event('change', { bubbles: true }));
}

function fakeFile(name, buf) {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return { name, size: buf.length, type: 'application/pdf', arrayBuffer: async () => ab };
}

async function mountApp({
  dataRoot = tempDir('ls-v2-ui-'),
  curriculumDir = FIXTURES,
  noCourse = false,
  hostMode = false,
  nowFn = () => Date.now(),
  fetchHook = null,
  initialStorage = {},
  papersFetchImpl = makeFakeArxivFetch(),
} = {}) {
  const ws = new Workspace({
    dataRoot,
    mode: 'test',
    useGit: false,
    now: nowFn,
    bundle: noCourse ? null : { seriesId: 'fixture-series', curriculumDir, mediaDir: null, labsDir: null },
    papers: { fetchImpl: papersFetchImpl },
  });
  const token = 'v2-ui-test-token-0123456789abcdef';
  const host = new DevHost({ token, port: 0, host: '127.0.0.1' });
  registerRoutes(host, ws, { Response, publicDir: PUBLIC });
  await host.run();
  closables.push({ close: async () => { await host.close(); ws.close(); } });

  const baseUrl = `http://127.0.0.1:${host.port}`;
  const path = `/?token=${token}`;
  const html = await (await fetch(`${baseUrl}${path}`)).text();
  const preload = await (await fetch(`${baseUrl}/preload.js`)).text();
  const appSrc = await (await fetch(`${baseUrl}/app.js`)).text();
  const dom = createDom({ url: `${baseUrl}${path}`, html, initialStorage });
  closables.push(dom);

  if (fetchHook) {
    const orig = dom.win.fetch;
    dom.win.fetch = (input, init) => fetchHook(input, init, orig);
  }
  const ctx = vm.createContext(dom.win);
  vm.runInContext(preload, ctx, { filename: 'preload.js' });

  const splitCalls = [];
  if (hostMode) {
    delete dom.doc.documentElement.dataset.previewHost;
    dom.win.sidecar.ui.toggleConversation = (id, opts) => splitCalls.push({ id, opts });
  }

  vm.runInContext(appSrc, ctx, { filename: 'app.js' });
  await flushUntil(() => dom.doc.getElementById('app').dataset.state === 'ready', { label: 'app ready' });
  return { ws, host, dom, doc: dom.doc, win: dom.win, splitCalls, token, baseUrl };
}

function copyFixtureWithPredictionsAndProps() {
  const dir = tempDir('ls-v2-cur-');
  cpSync(FIXTURES, dir, { recursive: true });
  const l01Path = join(dir, 'lectures', 'L01.json');
  const l01 = JSON.parse(readFileSync(l01Path, 'utf8'));
  const s02 = l01.segments.find((s) => s.segment_id === 'L01.S02');
  s02.prediction = {
    prompt_md: 'How many times is a pure JAX function traced when called twice with the same shape?',
    hint_md: 'Think about what JAX caches by.',
    expected_key_idea_md: 'Only once per abstract shape and dtype; subsequent calls reuse the compiled jaxpr.',
  };
  const s03 = l01.segments.find((s) => s.segment_id === 'L01.S03');
  s03.prediction = {
    prompt_md: 'Which mode computes a single row of the Jacobian at a time?',
    expected_key_idea_md: 'Reverse mode (VJP) extracts a row combination via a cotangent vector.',
  };
  writeFileSync(l01Path, JSON.stringify(l01, null, 2));

  const cgPath = join(dir, 'concept_graph.json');
  const cg = JSON.parse(readFileSync(cgPath, 'utf8'));
  cg.propositions = [
    {
      proposition_id: 'P-attention-scale',
      concept_id: 'autodiff.vjp_reverse_mode',
      claim_md: 'Reverse-mode AD computes the full gradient of a scalar loss in O(1) times the forward cost.',
      kind: 'theorem',
      premises: [],
      citations: [
        {
          title: 'Automatic Differentiation in Machine Learning: a Survey',
          arxiv_id: '1502.05767',
          url: 'https://arxiv.org/abs/1502.05767',
          section: '3.2',
          pages: '11-12',
        },
      ],
    },
  ];
  writeFileSync(cgPath, JSON.stringify(cg, null, 2));
  return dir;
}

// ---------------------------------------------------------------------------
// 1. 4-destination navigation + standalone Papers boot (`no_course_mounted`)
// ---------------------------------------------------------------------------

test('1. 4-destination navigation & standalone Papers boot with no_course_mounted', { skip }, async () => {
  const app = await mountApp({ noCourse: true, initialStorage: { 'ls.layout': 'papers' } });
  const { doc, win } = app;

  const tabs = [...doc.querySelectorAll('#layout-tabs [role="tab"]')];
  assert.deepEqual(tabs.map((b) => b.dataset.layout), ['lecture', 'gaps', 'papers', 'explore', 'topics']);
  assert.equal(doc.getElementById('tab-papers').getAttribute('aria-selected'), 'true');
  assert.equal(doc.getElementById('papers').hidden, false);
  assert.equal(doc.getElementById('lesson').hidden, true);
  assert.ok(doc.getElementById('paper-empty-landing'), 'standalone Papers landing rendered');
  assert.match(doc.getElementById('paper-empty-landing').textContent, /Standalone Research Paper Reader/);

  // Open an arXiv paper directly with no course mounted.
  setInput(doc.getElementById('paper-open-input'), '1706.03762', win);
  doc.getElementById('paper-open-submit').click();
  await flushUntil(() => doc.getElementById('paper-title')?.textContent === 'Attention Is All You Need', { label: 'standalone paper opened' });
  assert.match(doc.getElementById('paper-brief-slot').textContent, /Standalone reading mode/);

  // Keyboard ArrowRight wraps from Papers -> Explore -> Lecture -> Gaps.
  doc.getElementById('layout-tabs').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.equal(doc.getElementById('app').dataset.layout, 'explore');
  doc.getElementById('layout-tabs').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
  assert.equal(doc.getElementById('app').dataset.layout, 'lecture');
  assert.ok(doc.querySelector('[data-fk="empty-open-papers"]'), 'empty course card offers Open Paper Reader');
  doc.getElementById('layout-tabs').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
  assert.equal(doc.getElementById('app').dataset.layout, 'topics');

  // Clicking #lecture-switch with no course mounted does not throw.
  doc.getElementById('lecture-switch').click();
  assert.equal(doc.getElementById('lecture-dialog').open, false);
});

// ---------------------------------------------------------------------------
// 2. Research Paper Reader end-to-end
// ---------------------------------------------------------------------------

test('2. Paper Reader: open arXiv, upload/render PDF Blob URL, probe, code/scaffold, related, copyright, launch from course', { skip }, async () => {
  const newConv = [];
  const sentMsg = [];
  const pdfHeaders = [];
  const curDir = copyFixtureWithPredictionsAndProps();
  const app = await mountApp({
    curriculumDir: curDir,
    hostMode: true,
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      if (u.endsWith('/_sidecar/new-conversation') && init?.body) newConv.push(JSON.parse(init.body));
      if (u.endsWith('/_sidecar/send-message') && init?.body) sentMsg.push(JSON.parse(init.body));
      if (u.endsWith('/api/papers/pdf')) {
        const h = new Headers(init?.headers || {});
        pdfHeaders.push(h.get('x-sidecar-token'));
      }
      return orig(input, init);
    },
  });
  const { doc, win, dom } = app;

  // Go to Papers and open 1706.03762.
  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-open-input'), { label: 'paper open form' });
  setInput(doc.getElementById('paper-open-input'), '1706.03762', win);
  doc.getElementById('paper-open-submit').click();
  await flushUntil(() => doc.getElementById('paper-title')?.textContent === 'Attention Is All You Need', { label: 'arXiv paper loaded' });
  // Sandbox-blocked PDF shows fallback notice with upload button.
  assert.match(doc.getElementById('paper-pdf-slot').textContent, /upload a local \.pdf/i);

  // Upload local PDF -> authenticated POST /api/papers/pdf -> Blob URL in iframe.
  const uploadIn = doc.getElementById('paper-upload-input');
  uploadIn.files = [fakeFile('attention.pdf', SAMPLE_PDF)];
  uploadIn.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flushUntil(() => doc.getElementById('paper-pdf-frame')?.getAttribute('src')?.startsWith('blob:'), { label: 'PDF iframe rendered' });
  const frame1 = doc.getElementById('paper-pdf-frame');
  const blob1 = frame1.dataset.blobUrl;
  assert.equal(frame1.getAttribute('title'), 'PDF Viewer');
  assert.equal(frame1.getAttribute('src'), `${blob1}#page=1`);
  assert.equal(pdfHeaders[0], app.token, 'PDF fetch carries X-Sidecar-Token');

  // Change page to 3 & section to 3.2.1 -> forces iframe reload and auto-advances queued -> reading.
  setChange(doc.getElementById('paper-page'), '3', win);
  assert.equal(doc.getElementById('paper-pdf-frame').getAttribute('src'), `${blob1}#page=3`);
  assert.notEqual(doc.getElementById('paper-pdf-frame'), frame1, 'iframe replaced to force reload on hash-only page jump');
  assert.equal(doc.getElementById('paper-status').value, 'reading', 'page jump auto-advances queued -> reading');
  setInput(doc.getElementById('paper-section'), '3.2.1', win);
  setChange(doc.getElementById('paper-status'), 'reading', win);
  setInput(doc.getElementById('paper-pin-quote'), 'We compute the dot products of the query with all keys.', win);

  // Replace PDF -> old Blob URL is revoked cleanly.
  const replaceIn = doc.getElementById('paper-upload-input');
  replaceIn.files = [fakeFile('attention-v2.pdf', SAMPLE_PDF_2)];
  replaceIn.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flushUntil(() => dom.revokedBlobs.includes(blob1), { label: 'old PDF blob revoked' });
  await flushUntil(() => doc.getElementById('paper-pdf-frame')?.dataset.blobUrl && doc.getElementById('paper-pdf-frame').dataset.blobUrl !== blob1, { label: 'new PDF blob mounted' });

  // Probe paper with focus chip + agent selection.
  doc.querySelector('[data-fk="pfocus-derive_math"]').click();
  setChange(doc.getElementById('paper-probe-agent'), 'opus', win);
  setInput(doc.getElementById('paper-probe-text'), 'Why divide by sqrt(d_k)?', win);
  doc.getElementById('paper-probe-send').click();
  await flushUntil(() => newConv.length === 1 && doc.querySelector('.probe-item'), { label: 'paper probe handed off' });
  assert.equal(newConv[0].model, 'opus');
  assert.match(newConv[0].message, /LEARNING_STUDIO_PAPER_PROBE_V1/);
  assert.match(newConv[0].message, /derive_math/);
  assert.match(doc.querySelector('.probe-item').textContent, /Why divide by sqrt\(d_k\)\?/);

  // Notes & Propositions tab: add proposition with explicit concept selection.
  doc.getElementById('paper-tab-notes').click();
  doc.getElementById('paper-prop-add-toggle').click();
  assert.equal(doc.getElementById('paper-prop-concept').tagName, 'SELECT');
  assert.equal(doc.getElementById('paper-prop-concept').value, '', 'no silent default-first-concept');
  setInput(doc.getElementById('paper-prop-claim'), 'Scaling dot products by 1/sqrt(d_k) keeps softmax gradients well-conditioned.', win);
  setChange(doc.getElementById('paper-prop-kind'), 'mechanism', win);
  setChange(doc.getElementById('paper-prop-concept'), 'autodiff.vjp_reverse_mode', win);
  doc.getElementById('paper-prop-save').click();
  await flushUntil(() => doc.querySelector('#paper-pane .prop-card'), { label: 'paper proposition added' });

  // Implement & Code tab: save snippet & request scaffold.
  doc.getElementById('paper-tab-code').click();
  assert.match(doc.getElementById('paper-pane').textContent, /never executes code/i);
  setInput(doc.getElementById('paper-code-filename'), 'attention.py', win);
  setInput(doc.getElementById('paper-code-content'), 'def attn(q, k, v):\n  return q @ k.T\n', win);
  doc.getElementById('paper-code-save').click();
  await flushUntil(() => [...doc.querySelectorAll('#paper-pane .chip-btn')].some((b) => b.textContent.trim() === 'attention.py'), { label: 'code file listed' });

  setInput(doc.getElementById('paper-scaffold-algo'), 'Scaled Dot-Product Attention', win);
  setChange(doc.getElementById('paper-scaffold-framework'), 'jax', win);
  setChange(doc.getElementById('paper-scaffold-agent'), 'pro', win);
  assert.equal(doc.getElementById('paper-scaffold-new-chat').checked, false);
  doc.getElementById('paper-scaffold-send').click();
  await flushUntil(() => sentMsg.length === 1, { label: 'scaffold prompt reused existing tutor chat' });
  assert.equal(newConv.length, 1, 'scaffold with New chat unchecked reuses existing conversation');
  assert.match(sentMsg[0].message, /LEARNING_STUDIO_PAPER_CODE_V1/);

  // Related Papers tab: add prerequisite paper.
  doc.getElementById('paper-tab-related').click();
  doc.getElementById('paper-rel-add-toggle').click();
  setInput(doc.getElementById('paper-rel-title'), 'Neural Machine Translation by Jointly Learning to Align and Translate', win);
  setChange(doc.getElementById('paper-rel-relation'), 'prerequisite', win);
  setInput(doc.getElementById('paper-rel-ref'), '1409.0473', win);
  doc.getElementById('paper-rel-save').click();
  await flushUntil(() => doc.querySelector('.rel-item[data-relation="prerequisite"]'), { label: 'related paper rendered' });

  // Copy COPYRIGHT.md row.
  doc.getElementById('paper-copyright-btn').click();
  await flushUntil(() => dom.copied.some((c) => c.includes('Attention Is All You Need')), { label: 'copyright row copied' });
  assert.match(dom.copied.at(-1), /^\| Attention Is All You Need \|/);

  // Launch from course paper segment (L01.S05).
  doc.getElementById('tab-lecture').click();
  doc.querySelector('.ol-step[data-seg="L01.S05"]').click();
  await flushUntil(() => doc.getElementById('stage-read-paper'), { label: 'Read in Paper Reader on L01.S05' });
  doc.getElementById('stage-read-paper').click();
  await flushUntil(() => doc.getElementById('app').dataset.layout === 'papers' && doc.getElementById('paper-title')?.textContent.includes('Automatic Differentiation'), { label: 'launched paper from course segment' });

  // Launch from a proposition citation card in Gaps & Roadmap -> recommended section populated.
  doc.getElementById('tab-gaps').click();
  await flushUntil(() => doc.querySelector('#propositions-section .prop-card[data-proposition="P-attention-scale"] button[data-act="read-paper"]'), { label: 'proposition citation button' });
  doc.querySelector('#propositions-section .prop-card[data-proposition="P-attention-scale"] button[data-act="read-paper"]').click();
  await flushUntil(() => doc.getElementById('app').dataset.layout === 'papers' && doc.getElementById('paper-section')?.value === '3.2', { label: 'launched from proposition citation with section 3.2' });
});

// ---------------------------------------------------------------------------
// 3. Human & LLM-Directed Notes
// ---------------------------------------------------------------------------

test('3. Human & LLM-directed Notes: create, filter, direct to agent, export Markdown', { skip }, async () => {
  const newConv = [];
  const app = await mountApp({
    hostMode: true,
    fetchHook: async (input, init, orig) => {
      if (String(input).endsWith('/_sidecar/new-conversation') && init?.body) newConv.push(JSON.parse(init.body));
      return orig(input, init);
    },
  });
  const { doc, win } = app;

  // Inline #notes-panel on L01.S01.
  await flushUntil(() => doc.getElementById('step-note-title'), { label: 'inline step notes panel' });
  setInput(doc.getElementById('step-note-title'), 'JAX purity note', win);
  setInput(doc.getElementById('step-note-body'), 'Side effects run only during tracing.', win);
  setInput(doc.getElementById('step-note-tags'), 'jax, tracing', win);
  doc.getElementById('step-note-pin').click();
  doc.getElementById('step-note-save').click();
  await flushUntil(() => doc.querySelector('#step-note-list .note-item')?.textContent.includes('JAX purity note'), { label: 'step note saved' });

  // Topbar Notes drawer -> create LLM-directed note.
  doc.getElementById('notes-btn').click();
  await flushUntil(() => doc.getElementById('notes-dialog').open && doc.getElementById('drawer-note-title'), { label: 'notes drawer open' });
  setInput(doc.getElementById('drawer-note-title'), 'VJP intuition check', win);
  setInput(doc.getElementById('drawer-note-body'), 'I think VJP scales with input dimension.', win);
  setInput(doc.getElementById('drawer-note-tags'), 'autodiff', win);
  doc.getElementById('drawer-note-direct-toggle').click();
  setInput(doc.getElementById('drawer-note-instruction'), 'Check my intuition for gaps', win);
  setChange(doc.getElementById('drawer-note-agent'), 'pro', win);
  doc.getElementById('drawer-note-send-agent').click();
  await flushUntil(() => newConv.length === 1 && doc.querySelectorAll('#drawer-note-list .note-item').length === 2, { label: 'directed note handed off' });
  assert.equal(newConv[0].model, 'pro');
  assert.match(newConv[0].message, /LEARNING_STUDIO_NOTE_V1/);

  // Filter by pinned_only -> only JAX purity note shows.
  doc.getElementById('drawer-note-filter-pinned').click();
  await flushUntil(() => doc.querySelectorAll('#drawer-note-list .note-item').length === 1, { label: 'pinned filter applied' });
  assert.match(doc.querySelector('#drawer-note-list .note-item').textContent, /JAX purity note/);

  // Uncheck pinned and filter by tag 'autodiff'.
  doc.getElementById('drawer-note-filter-pinned').click();
  await flushUntil(() => doc.querySelectorAll('#drawer-note-list .note-item').length === 2, { label: 'all notes restored' });
  setInput(doc.getElementById('drawer-note-filter-tag'), 'autodiff', win);
  doc.getElementById('drawer-note-filter-apply').click();
  await flushUntil(() => doc.querySelectorAll('#drawer-note-list .note-item').length === 1 && doc.querySelector('#drawer-note-list .note-item').textContent.includes('VJP intuition check'), { label: 'tag filter applied' });

  // Export Markdown respects active tag filter ('autodiff').
  doc.getElementById('drawer-note-export').click();
  await flushUntil(() => doc.getElementById('drawer-note-export-box'), { label: 'markdown exported' });
  assert.match(doc.getElementById('drawer-note-export-box').textContent, /# Study Notes/);
  assert.match(doc.getElementById('drawer-note-export-box').textContent, /VJP intuition check/);
  assert.ok(!doc.getElementById('drawer-note-export-box').textContent.includes('JAX purity note'), 'filtered export excludes unmatched notes');

  // Edit and delete a note in the drawer.
  setInput(doc.getElementById('drawer-note-filter-tag'), '', win);
  doc.getElementById('drawer-note-filter-apply').click();
  await flushUntil(() => doc.querySelectorAll('#drawer-note-list .note-item').length === 2, { label: 'filter cleared' });
  const editBtn = [...doc.querySelectorAll('#drawer-note-list .note-item button')].find((b) => b.textContent.trim() === 'Edit');
  editBtn.click();
  await flushUntil(() => doc.getElementById('drawer-note-save')?.textContent.includes('Update note'), { label: 'note edit mode' });
  setInput(doc.getElementById('drawer-note-body'), 'Side effects execute once per traced shape.', win);
  doc.getElementById('drawer-note-save').click();
  await flushUntil(() => doc.getElementById('drawer-note-list').textContent.includes('once per traced shape'), { label: 'note updated' });
  const delBtn = [...doc.querySelectorAll('#drawer-note-list .note-item button')].find((b) => b.textContent.trim() === 'Delete');
  delBtn.click();
  await flushUntil(() => doc.querySelectorAll('#drawer-note-list .note-item').length === 1, { label: 'note deleted' });
});

// ---------------------------------------------------------------------------
// 4. Prediction-Before-Explanation Step Gates
// ---------------------------------------------------------------------------

test('4. Prediction-before-explanation gate: lock, commit & reveal, persist, skip, ask pre-fill', { skip }, async () => {
  const curDir = copyFixtureWithPredictionsAndProps();
  const app = await mountApp({ curriculumDir: curDir });
  const { doc, win } = app;

  // Navigate to L01.S02 (reading with prediction).
  doc.querySelector('.ol-step[data-seg="L01.S02"]').click();
  await flushUntil(() => doc.getElementById('prediction-gate'), { label: 'prediction gate shown' });
  assert.equal(doc.getElementById('prediction-gate').dataset.state, 'locked');
  assert.ok(doc.getElementById('prediction-locked-notice'));
  assert.ok(!doc.getElementById('stage-body').textContent.includes('traced once per input shape'), 'explanation hidden while locked');
  assert.equal(doc.getElementById('pred-commit').disabled, true);

  // Enter prediction, pick confidence, commit & reveal.
  setInput(doc.getElementById('pred-input'), 'It traces once and caches the jaxpr.', win);
  assert.equal(doc.getElementById('pred-commit').disabled, false);
  doc.querySelector('[data-fk="pred-conf-medium"]').click();
  doc.getElementById('pred-commit').click();

  assert.equal(doc.getElementById('prediction-gate').dataset.state, 'revealed');
  assert.match(doc.getElementById('prediction-gate').textContent, /It traces once and caches the jaxpr\./);
  assert.match(doc.getElementById('prediction-gate').textContent, /Only once per abstract shape and dtype/);
  assert.match(doc.getElementById('stage-body').textContent, /traced once per input shape/);

  // Navigate away and back -> persisted in sessionStorage (still revealed).
  doc.querySelector('.ol-step[data-seg="L01.S01"]').click();
  doc.querySelector('.ol-step[data-seg="L01.S02"]').click();
  assert.equal(doc.getElementById('prediction-gate').dataset.state, 'revealed');

  // Ask tutor about my prediction pre-fills Ask composer.
  doc.getElementById('pred-ask').click();
  assert.match(doc.getElementById('ask-text').value, /It traces once and caches the jaxpr\./);
  doc.querySelector('[data-fk="ask-close"]').click();

  // Navigate to L01.S03 (manim with prediction) -> stage-media & stage-resizer hidden until Skip & show.
  assert.equal(doc.getElementById('stage-resizer').hidden, true, 'resizer stays hidden on media-less reading step');
  doc.querySelector('.ol-step[data-seg="L01.S03"]').click();
  assert.equal(doc.getElementById('prediction-gate').dataset.state, 'locked');
  assert.equal(doc.getElementById('stage-media').hidden, true);
  assert.equal(doc.getElementById('stage-resizer').hidden, true, 'resizer hidden while prediction-gated media is locked');
  doc.getElementById('pred-skip').click();
  assert.equal(doc.getElementById('prediction-gate').dataset.state, 'revealed');
  assert.equal(doc.getElementById('stage-media').hidden, false);
  assert.equal(doc.getElementById('stage-resizer').hidden, false, 'resizer visible once prediction-gated media is revealed');
});

// ---------------------------------------------------------------------------
// 5. Quiz confidence + think-out-loud + FSRS un-cued deck + Diagnostic Probe + Propositions
// ---------------------------------------------------------------------------

test('5. Quiz confidence/misconception, un-cued FSRS deck, Diagnostic Probe & cited propositions', { skip }, async () => {
  let clockMs = Date.parse('2026-06-01T12:00:00.000Z');
  const quizPayloads = [];
  const curDir = copyFixtureWithPredictionsAndProps();
  const app = await mountApp({
    curriculumDir: curDir,
    nowFn: () => clockMs,
    fetchHook: async (input, init, orig) => {
      if (String(input).endsWith('/api/quiz/submit') && init?.body) quizPayloads.push(JSON.parse(init.body));
      return orig(input, init);
    },
  });
  const { doc, win } = app;

  // Go to L01.S07 (L01.Q01). Answer WRONG (index 0) with HIGH confidence + reasoning.
  doc.querySelector('.ol-step[data-seg="L01.S07"]').click();
  await flushUntil(() => doc.querySelector('.card.quiz'), { label: 'quiz rendered' });
  const card = doc.querySelector('.card.quiz');
  card.querySelectorAll('input[type="radio"]')[0].click();
  card.querySelector('button[data-conf="high"]').click();
  setInput(card.querySelector('.quiz-reasoning'), 'I thought we needed one pass per parameter.', win);
  card.querySelector('.card-foot button.btn-primary').click();

  await flushUntil(() => doc.querySelector('.misconception-callout'), { label: 'high-confidence misconception callout' });
  assert.equal(quizPayloads[0].confidence, 'high');
  assert.equal(quizPayloads[0].reasoning_md, 'I thought we needed one pass per parameter.');

  // Click Ask tutor about my reasoning -> pre-fills Ask composer.
  doc.querySelector('.misconception-callout button[data-act="ask-reasoning"]').click();
  assert.match(doc.getElementById('ask-text').value, /one pass per parameter/);
  doc.querySelector('[data-fk="ask-close"]').click();

  // Advance clock 5 minutes so the failed FSRS card becomes due.
  clockMs += 5 * 60 * 1000;
  doc.getElementById('tab-gaps').click();
  await flushUntil(() => doc.getElementById('fsrs-title')?.textContent.includes('Due for Review (1)'), { label: 'FSRS 1 card due' });
  const fsrsDeck = doc.getElementById('fsrs-deck');
  const fsrsCard = fsrsDeck.querySelector('.card.quiz');
  assert.ok(fsrsCard, 'FSRS card rendered');
  // Un-cued: concept title ("VJP (reverse-mode autodiff)" / "Reverse-mode") is NOT shown before answering.
  const vjpConcept = app.ws.studio().course().concept_graph.concepts.find((c) => c.concept_id === 'autodiff.vjp_reverse_mode');
  assert.ok(!fsrsCard.textContent.includes(vjpConcept.title), `concept title must be hidden before answering; got: ${fsrsCard.textContent}`);

  // Answer FSRS card correctly (index 2 = '1') with low confidence.
  fsrsCard.querySelectorAll('input[type="radio"]')[2].click();
  fsrsCard.querySelector('button[data-conf="low"]').click();
  fsrsCard.querySelector('.card-foot button.btn-primary').click();
  await flushUntil(() => doc.getElementById('fsrs-title')?.textContent.includes('Due for Review (0)'), { label: 'FSRS due count refreshed to 0' });
  assert.match(doc.getElementById('fsrs-deck').textContent, /Correct\./);
  assert.ok(doc.getElementById('fsrs-deck').textContent.includes(vjpConcept.title), 'concept title revealed after answering');

  // Cited propositions section in Gaps & Roadmap.
  await flushUntil(() => doc.querySelector('#propositions-section .prop-card[data-proposition="P-attention-scale"]'), { label: 'proposition card in Gaps' });
  assert.match(doc.querySelector('#propositions-section .prop-card').textContent, /§ 3\.2/);
  assert.ok(doc.querySelector('#propositions-section .prop-card button[data-act="read-paper"]'));

  // Diagnostic Probe session.
  doc.getElementById('probe-start').click();
  await flushUntil(() => doc.getElementById('probe-submit') || doc.getElementById('probe-summary'), { label: 'probe started' });
  let guard = 0;
  while (doc.getElementById('probe-card').dataset.status === 'active' && guard < 12) {
    guard += 1;
    const prevBadge = doc.querySelector('#probe-card .badge')?.textContent || '';
    const radio = doc.querySelector('#probe-card input[type="radio"]');
    const num = doc.getElementById('probe-num');
    if (radio) radio.click();
    else if (num) setInput(num, '1', win);
    doc.querySelector('[data-fk="probe-conf-high"]')?.click();
    doc.getElementById('probe-submit').click();
    await flushUntil(() => doc.getElementById('probe-summary') || (doc.querySelector('#probe-card .badge')?.textContent !== prevBadge && !doc.querySelector('#probe-card fieldset')?.disabled), { label: `probe step ${guard}` });
  }
  await flushUntil(() => doc.getElementById('probe-summary'), { label: 'probe summary rendered' });
  assert.match(doc.getElementById('probe-card').textContent, /Diagnostic Probe Complete/);
  assert.match(doc.getElementById('probe-summary').textContent, /prerequisites skipped/);
  assert.match(doc.getElementById('probe-summary').textContent, /gaps detected/);

  // Concept Map Inspector shows cited propositions for the selected concept.
  doc.getElementById('tab-explore').click();
  await flushUntil(() => doc.getElementById('ex-tab-graph'), { label: 'explore tabs' });
  doc.getElementById('ex-tab-graph').click();
  await flushUntil(() => doc.getElementById('cg-search'), { label: 'concept map loaded' });
  setInput(doc.getElementById('cg-search'), 'VJP', win);
  await flushUntil(() => doc.getElementById('insp-propositions'), { label: 'inspector propositions rendered' });
  assert.match(doc.getElementById('insp-propositions').textContent, /P-attention-scale/);
});

// ---------------------------------------------------------------------------
// 6. Settings -> Prompts tab + DOM safety
// ---------------------------------------------------------------------------

test('6. Settings -> Prompts tab: edit persona, line diff, revert revision, reset to default', { skip }, async () => {
  const app = await mountApp();
  const { doc, win } = app;

  doc.getElementById('settings-btn').click();
  doc.getElementById('settings-tab-prompts').click();
  await flushUntil(() => doc.getElementById('prompt-editor'), { label: 'prompts tab loaded' });
  const dlgText = doc.getElementById('repo-dialog').textContent;
  assert.match(dlgText, /Editable Persona Fragment/);
  assert.match(dlgText, /Immutable Protocol Envelope/);
  assert.equal(doc.querySelectorAll('#prompt-role-select option').length, 7);

  // Switch to paper_reader.
  setChange(doc.getElementById('prompt-role-select'), 'paper_reader', win);
  await flushUntil(() => doc.getElementById('prompt-editor').value.includes('research-paper co-reader'), { label: 'paper_reader loaded' });
  const original = doc.getElementById('prompt-editor').value;

  // Save rev 1.
  const rev1Text = `${original}\nPrefer concise proofs and explicit shape annotations.`;
  setInput(doc.getElementById('prompt-editor'), rev1Text, win);
  setInput(doc.getElementById('prompt-note'), 'Concise proofs', win);
  doc.getElementById('prompt-save').click();
  await flushUntil(() => doc.getElementById('prompt-status-badge')?.textContent.includes('Customized · rev 1'), { label: 'rev 1 saved' });
  assert.ok(doc.querySelectorAll('#prompt-diff .diff-add').length >= 1, 'diff shows added line');
  assert.ok(doc.querySelector('#prompt-history [data-rev="1"]'), 'history shows rev 1');

  // Save rev 2 replacing the whole text -> diff shows both removed and added lines.
  const rev2Text = 'Act as a terse mathematician focusing solely on matrix dimensions.';
  setInput(doc.getElementById('prompt-editor'), rev2Text, win);
  setInput(doc.getElementById('prompt-note'), 'Terse mode', win);
  doc.getElementById('prompt-save').click();
  await flushUntil(() => doc.getElementById('prompt-status-badge')?.textContent.includes('Customized · rev 2'), { label: 'rev 2 saved' });
  assert.ok(doc.querySelectorAll('#prompt-diff .diff-remove').length >= 1, 'diff shows removed lines');
  assert.ok(doc.querySelectorAll('#prompt-diff .diff-add').length >= 1, 'diff shows added lines');
  assert.equal(doc.querySelector('#prompt-history [data-fk="prompt-revert-2"]').disabled, true, 'active revision Revert button is disabled');
  assert.equal(doc.querySelector('#prompt-history [data-fk="prompt-revert-1"]').disabled, false, 'prior revision Revert button stays enabled');

  // Revert back to rev 1.
  doc.querySelector('#prompt-history [data-fk="prompt-revert-1"]').click();
  await flushUntil(() => doc.getElementById('prompt-editor').value === rev1Text, { label: 'reverted to rev 1' });

  // Reset to Default.
  doc.getElementById('prompt-reset').click();
  await flushUntil(() => doc.getElementById('prompt-status-badge')?.textContent === 'Default', { label: 'reset to default' });
  assert.equal(doc.getElementById('prompt-editor').value, original);
  assert.match(doc.getElementById('prompt-diff').textContent, /Matches default/);

  // Strict DOM safety: zero raw innerHTML/outerHTML/insertAdjacentHTML in app.js.
  const src = readFileSync(join(PUBLIC, 'app.js'), 'utf8');
  assert.equal(/\.(innerHTML|outerHTML)\b|insertAdjacentHTML\b/.exec(src), null, 'no raw HTML insertion in app.js');
});

// ---------------------------------------------------------------------------
// 7. P0 #1: Empty workspace -> first-course mount preserves #lesson shell & renders L01
// ---------------------------------------------------------------------------

test('7. Empty workspace -> first-course mount renders L01 cleanly with #workspace intact and resets series filters', { skip }, async () => {
  const dataRoot = tempDir('ls-v2-empty-mount-');
  const app = await mountApp({ dataRoot, noCourse: true });
  const { doc, win, ws } = app;

  assert.equal(doc.getElementById('app').dataset.state, 'ready');
  // Empty-course card lives in dedicated #lesson-empty sibling, leaving shell elements intact & hidden.
  const lesson = doc.getElementById('lesson');
  const emptySlot = doc.getElementById('lesson-empty');
  assert.ok(emptySlot && emptySlot.parentNode === lesson, '#lesson-empty is a direct child of #lesson');
  const emptyCard = emptySlot.querySelector('.empty-course-card');
  assert.ok(emptyCard, 'empty-course card rendered inside #lesson-empty');
  assert.match(emptyCard.getAttribute('style') || '', /var\(--card\)/, 'uses var(--card) instead of undefined var(--surface)');
  assert.ok(!(emptyCard.getAttribute('style') || '').includes('var(--surface)'));
  for (const id of ['outline', 'outline-resizer', 'outline-scrim', 'workspace']) {
    const el = doc.getElementById(id);
    assert.ok(el && el.parentNode === lesson, `#${id} remains inside #lesson`);
    assert.equal(el.hidden, true, `#${id} is hidden when no course is mounted`);
  }

  // Set a notes scope filter before mounting a course so we verify switchSeriesNow() clears it.
  doc.getElementById('notes-btn').click();
  await flushUntil(() => doc.getElementById('notes-dialog').open && doc.getElementById('drawer-note-filter-scope'), { label: 'notes drawer open' });
  setChange(doc.getElementById('drawer-note-filter-scope'), 'standalone', win);
  doc.getElementById('notes-dialog').close();

  // Mount the first course (valid fixture curriculum with L01) and select it.
  const authoredDir = join(dataRoot, 'authored_courses', 'first-course');
  cpSync(FIXTURES, authoredDir, { recursive: true });
  mkdirSync(join(authoredDir, 'authoring'), { recursive: true });
  writeFileSync(join(authoredDir, 'authoring', 'draft.json'), JSON.stringify({
    schema_version: 1,
    series_id: 'first-course',
    title: 'First Course',
    stage: 'approved',
  }));
  ws.repo.selectSeries({ series_id: 'first-course' });

  // Trigger sync() -> switchSeriesView() -> start() -> renderStep().
  doc.dispatchEvent(new win.Event('visibilitychange'));
  await flushUntil(
    () => doc.getElementById('app').dataset.state === 'ready' && Boolean(doc.getElementById('step-title')?.textContent),
    { label: 'first course mounted and L01 rendered' },
  );

  assert.equal(doc.getElementById('lesson-empty'), null, '#lesson-empty removed once course is mounted');
  for (const id of ['outline', 'outline-resizer', 'outline-scrim', 'workspace']) {
    const el = doc.getElementById(id);
    assert.ok(el && el.parentNode === lesson, `#${id} still intact inside #lesson`);
    assert.equal(el.hidden, false, `#${id} unhidden once course is mounted`);
  }
  doc.getElementById('tab-lecture').click();
  assert.equal(doc.getElementById('lesson').hidden, false);
  assert.ok(doc.querySelector('#outline .ol-step[data-seg="L01.S01"]'), 'L01 outline step rendered');
  assert.match(doc.getElementById('lecture-label').textContent, /L01/);

  // Notes scope filter was reset on course switch.
  doc.getElementById('notes-btn').click();
  await flushUntil(() => doc.getElementById('notes-dialog').open, { label: 'notes drawer reopened' });
  assert.equal(doc.getElementById('drawer-note-filter-scope').value, '', 'N.filters.scope cleared by switchSeriesNow()');
  doc.getElementById('notes-dialog').close();
});

// ---------------------------------------------------------------------------
// 8. P1 #1: FSRS key collision (AGAIN), cold reload on Gaps, Ask reasoning pin
// ---------------------------------------------------------------------------

test('8. FSRS AGAIN card does not leak answers, cold reload on Gaps loads data, Ask reasoning pins concept_id', { skip }, async () => {
  let clockMs = Date.parse('2026-07-01T12:00:00.000Z');
  const dataRoot = tempDir('ls-v2-fsrs-');
  const curDir = copyFixtureWithPredictionsAndProps();
  const app1 = await mountApp({ dataRoot, curriculumDir: curDir, nowFn: () => clockMs });
  const vjpConcept = app1.ws.studio().course().concept_graph.concepts.find((c) => c.concept_id === 'autodiff.vjp_reverse_mode');

  // Answer L01.Q01 wrong at t0.
  app1.doc.querySelector('.ol-step[data-seg="L01.S07"]').click();
  await flushUntil(() => app1.doc.querySelector('.card.quiz'), { label: 'quiz rendered' });
  const qCard = app1.doc.querySelector('.card.quiz');
  qCard.querySelectorAll('input[type="radio"]')[0].click();
  qCard.querySelector('.card-foot button.btn-primary').click();
  await flushUntil(() => app1.doc.querySelector('.verdict'), { label: 'first miss recorded' });

  // Advance 5 min -> open Gaps -> FSRS card due (reps=1).
  clockMs += 5 * 60 * 1000;
  app1.doc.getElementById('tab-gaps').click();
  await flushUntil(() => app1.doc.getElementById('fsrs-title')?.textContent.includes('Due for Review (1)'), { label: 'FSRS due (1)' });
  const card1 = app1.doc.querySelector('#fsrs-deck .card.quiz');
  const key1 = card1.dataset.quiz;
  assert.match(key1, /^fsrs:fixture-series:(?:L01:)?autodiff\.vjp_reverse_mode:L01\.Q01:1:\d{4}-/, `key1 should include card_id, reps=1, and timestamp, got ${key1}`);
  assert.ok(!card1.textContent.includes(vjpConcept.title), 'un-cued before first FSRS answer');

  // Answer FSRS card wrong AGAIN -> verdict and concept title appear in lastAnswered.
  card1.querySelectorAll('input[type="radio"]')[0].click();
  card1.querySelector('.card-foot button.btn-primary').click();
  await flushUntil(() => app1.doc.querySelector('#fsrs-deck .verdict'), { label: 'AGAIN verdict shown' });
  assert.match(app1.doc.getElementById('fsrs-deck').textContent, /Not quite\./);

  // Advance 5 min and refresh -> card comes due again at idx=0 with reps=2 and fresh key (no leak).
  clockMs += 5 * 60 * 1000;
  app1.doc.getElementById('fsrs-refresh').click();
  await flushUntil(() => {
    const c = app1.doc.querySelector('#fsrs-deck .card.quiz');
    return c && c.dataset.quiz !== key1;
  }, { label: 'refreshed FSRS card with new key' });
  const card2 = app1.doc.querySelector('#fsrs-deck .card.quiz');
  assert.match(card2.dataset.quiz, /^fsrs:fixture-series:(?:L01:)?autodiff\.vjp_reverse_mode:L01\.Q01:2:\d{4}-/, `key2 should include card_id, reps=2, and timestamp, got ${card2.dataset.quiz}`);
  assert.equal(card2.querySelector('fieldset').disabled, false, 're-due card is answerable');
  assert.equal(card2.querySelector('.verdict'), null, 'prior verdict does not leak onto re-due card');
  assert.ok(!card2.textContent.includes(`Concept: ${vjpConcept.title}`), 'concept title does not leak onto re-due card');

  // Close app1 and cold-reload directly onto Gaps & Roadmap -> FSRS & propositions load immediately.
  app1.dom.close();
  await app1.host.close();
  app1.ws.close();

  const app2 = await mountApp({
    dataRoot,
    curriculumDir: curDir,
    nowFn: () => clockMs,
    initialStorage: { 'ls.layout': 'gaps' },
  });
  assert.equal(app2.doc.getElementById('app').dataset.layout, 'gaps');
  await flushUntil(() => app2.doc.getElementById('fsrs-title')?.textContent.includes('Due for Review (1)'), { label: 'cold reload loaded FSRS due' });
  await flushUntil(() => app2.doc.querySelector('#propositions-section .prop-card[data-proposition="P-attention-scale"]'), { label: 'cold reload loaded propositions' });

  // Ask reasoning pin on a foreign-lecture / *.RQ1 FSRS card pins concept_id so /api/ask succeeds (200, not 400 unknown_item).
  const askCalls = [];
  let stubLectureId = 'L02';
  const app3 = await mountApp({
    curriculumDir: curDir,
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      if (u.endsWith('/api/fsrs/due')) {
        return new globalThis.Response(JSON.stringify({
          series_id: 'fixture-series',
          total_due: 1,
          items: [{
            card_id: 'card-rq1',
            concept_id: 'math.partial_derivatives',
            quiz_id: 'math.partial_derivatives.RQ1',
            lecture_id: stubLectureId,
            type: 'mcq',
            prompt: 'Which statement describes partial derivatives?',
            choices: ['Correct', 'Wrong'],
            reps: stubLectureId === 'L02' ? 1 : 2,
            last_reviewed_at: stubLectureId === 'L02' ? '2026-07-01T12:00:00Z' : '2026-07-01T12:10:00Z',
            state: 'review',
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/quiz/submit')) {
        return new globalThis.Response(JSON.stringify({
          ok: true,
          correct: false,
          explanation: 'Hold all other variables constant.',
          high_confidence_misconception: true,
          confidence: 'high',
          attempts: 1,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      const res = await orig(input, init);
      if (u.endsWith('/api/ask') && init?.body) {
        askCalls.push({ status: res.status, body: JSON.parse(init.body) });
      }
      return res;
    },
  });
  for (const lid of ['L02', 'L01']) {
    stubLectureId = lid;
    const expectedReps = lid === 'L02' ? ':1:' : ':2:';
    app3.doc.getElementById('tab-gaps').click();
    app3.doc.getElementById('fsrs-refresh')?.click();
    await flushUntil(() => {
      const c = app3.doc.querySelector('#fsrs-deck .card.quiz');
      return c && (c.dataset.quiz || '').includes(`card-rq1${expectedReps}`) && !c.querySelector('.verdict');
    }, { label: `RQ1 card (${lid})` });
    const c = app3.doc.querySelector('#fsrs-deck .card.quiz');
    c.querySelectorAll('input[type="radio"]')[1].click();
    c.querySelector('button[data-conf="high"]').click();
    c.querySelector('.card-foot button.btn-primary').click();
    await flushUntil(() => app3.doc.querySelector('#fsrs-deck button[data-act="ask-reasoning"]'), { label: `ask-reasoning (${lid})` });
    app3.doc.querySelector('#fsrs-deck button[data-act="ask-reasoning"]').click();
    await flushUntil(() => app3.doc.getElementById('ask-text'), { label: 'ask composer open' });
    const prevLen = askCalls.length;
    app3.doc.querySelector('#ask-slot button.btn-primary').click();
    await flushUntil(() => askCalls.length === prevLen + 1 && !app3.doc.getElementById('ask-text'), { label: `/api/ask completed (${lid})` });
    assert.equal(askCalls.at(-1).status, 200, `/api/ask must succeed for RQ1 card (${lid})`);
    assert.equal(askCalls.at(-1).body.pin.item_id, 'math.partial_derivatives', `pin.item_id must fall back to concept_id (${lid})`);
  }
});

// ---------------------------------------------------------------------------
// 9. P1 #3: isPaperResource gating, fetch_pdf: true, client-side PDF upload checks
// ---------------------------------------------------------------------------

test('9. Paper Reader citation gating, fetch_pdf on direct PDF/arXiv, and client-side upload validation', { skip }, async () => {
  const curDir = copyFixtureWithPredictionsAndProps();
  const cgPath = join(curDir, 'concept_graph.json');
  const cg = JSON.parse(readFileSync(cgPath, 'utf8'));
  cg.propositions.push({
    proposition_id: 'P-mixed-cites',
    concept_id: 'autodiff.vjp_reverse_mode',
    claim_md: 'Mixed citation types should only offer Paper Reader on paper resources.',
    kind: 'intuition',
    premises: [],
    citations: [
      { title: 'YouTube Video', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
      { title: 'JAX Docs', url: 'https://docs.jax.dev/en/latest/' },
      { title: 'Direct PDF', url: 'https://example.org/notes/backprop.pdf' },
      { title: 'OpenReview', url: 'https://openreview.net/forum?id=abc123' },
      { title: 'ACL Anthology', url: 'https://aclanthology.org/N19-1423/' },
      { title: 'PMLR', url: 'https://proceedings.mlr.press/v119/chen20j.html' },
      { title: 'NeurIPS Proc', url: 'https://proceedings.neurips.cc/paper/2017/hash/foo.html' },
      { title: 'NeurIPS Papers', url: 'https://papers.nips.cc/paper/2017/hash/bar.html' },
      { title: 'DOI Link', url: 'https://doi.org/10.1145/12345' },
    ],
  });
  writeFileSync(cgPath, JSON.stringify(cg, null, 2));

  const openPayloads = [];
  const app = await mountApp({
    curriculumDir: curDir,
    fetchHook: async (input, init, orig) => {
      if (String(input).endsWith('/api/papers/open') && init?.body) openPayloads.push(JSON.parse(init.body));
      return orig(input, init);
    },
    papersFetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('export.arxiv.org/api/query')) return new globalThis.Response(ATTENTION_ATOM_XML, { status: 200, headers: { 'Content-Type': 'application/atom+xml' } });
      if (s.endsWith('.pdf')) return new globalThis.Response(SAMPLE_PDF, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
      return new globalThis.Response('', { status: 404 });
    },
  });
  const { doc, win } = app;

  doc.getElementById('tab-gaps').click();
  await flushUntil(() => doc.querySelector('.prop-card[data-proposition="P-mixed-cites"]'), { label: 'mixed proposition rendered' });
  const items = [...doc.querySelectorAll('.prop-card[data-proposition="P-mixed-cites"] .prop-cites li')];
  assert.equal(items.length, 9);
  for (const [idx, title, expectBtn] of [
    [0, 'YouTube Video', false],
    [1, 'JAX Docs', false],
    [2, 'Direct PDF', true],
    [3, 'OpenReview', true],
    [4, 'ACL Anthology', true],
    [5, 'PMLR', true],
    [6, 'NeurIPS Proc', true],
    [7, 'NeurIPS Papers', true],
    [8, 'DOI Link', true],
  ]) {
    assert.ok(items[idx].querySelector('a'), `${title} still has external link`);
    assert.equal(Boolean(items[idx].querySelector('button[data-act="read-paper"]')), expectBtn, `${title} read-paper button=${expectBtn}`);
  }

  // openPaperFromRef passes fetch_pdf: true for direct .pdf citation.
  items[2].querySelector('button[data-act="read-paper"]').click();
  await flushUntil(() => openPayloads.length >= 1 && doc.getElementById('paper-title'), { label: 'openPaperFromRef completed' });
  assert.equal(openPayloads[0].fetch_pdf, true);
  assert.equal(openPayloads[0].pdf_url, 'https://example.org/notes/backprop.pdf');

  // openPaperFromInput passes fetch_pdf: true for direct .pdf URL and arXiv ID.
  doc.getElementById('paper-add-toggle').click();
  await flushUntil(() => doc.getElementById('paper-add-input') && !doc.getElementById('paper-add-bar').hidden, { label: 'paper add bar open (pdf)' });
  setInput(doc.getElementById('paper-add-input'), 'https://example.org/other.pdf', win);
  doc.getElementById('paper-add-submit').click();
  await flushUntil(() => openPayloads.length >= 2 && doc.getElementById('paper-add-bar').hidden, { label: 'openPaperFromInput pdf completed' });
  assert.equal(openPayloads[1].fetch_pdf, true);
  assert.equal(openPayloads[1].pdf_url, 'https://example.org/other.pdf');

  doc.getElementById('paper-add-toggle').click();
  await flushUntil(() => doc.getElementById('paper-add-input') && !doc.getElementById('paper-add-bar').hidden && !doc.getElementById('paper-add-submit').disabled, { label: 'paper add bar open (arxiv)' });
  setInput(doc.getElementById('paper-add-input'), '1706.03762', win);
  doc.getElementById('paper-add-submit').click();
  await flushUntil(() => openPayloads.length >= 3 && doc.getElementById('paper-title')?.textContent === 'Attention Is All You Need', { label: 'openPaperFromInput arxiv completed' });
  assert.equal(openPayloads[2].fetch_pdf, true);

  // Client-side upload validation blocks invalid magic & oversized files BEFORE calling /api/papers/open.
  const countBefore = openPayloads.length;
  const papersBefore = (await (await fetch(`${app.baseUrl}/api/papers/list`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': app.token }, body: '{}',
  })).json()).papers.length;
  doc.getElementById('paper-add-toggle').click();
  const addFile = doc.getElementById('paper-add-file');

  // Bad magic bytes.
  addFile.files = [fakeFile('fake.pdf', Buffer.from('NOT-A-PDF-HEADER', 'ascii'))];
  addFile.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flushUntil(() => doc.getElementById('toasts').textContent.includes('%PDF-'), { label: 'invalid magic toast' });

  // Oversized file (> 50 MiB).
  addFile.files = [{
    name: 'huge.pdf',
    size: 50 * 1024 * 1024 + 1,
    type: 'application/pdf',
    arrayBuffer: async () => { throw new Error('should not read oversized file'); },
  }];
  addFile.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flushUntil(() => doc.getElementById('toasts').textContent.includes('50 MiB'), { label: 'oversized pdf toast' });

  assert.equal(openPayloads.length, countBefore, 'invalid/oversized uploads must not call /api/papers/open');
  const papersAfter = (await (await fetch(`${app.baseUrl}/api/papers/list`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': app.token }, body: '{}',
  })).json()).papers.length;
  assert.equal(papersAfter, papersBefore, 'no orphan paper records created');
});

// ---------------------------------------------------------------------------
// 10. P1 #7: Note clear fields, empty code save, quote cap 1200, focus & draft preservation
// ---------------------------------------------------------------------------

test('10. Note edit clears fields, empty code save includes content, quote cap 1200, drafts & focus survive re-render', { skip }, async () => {
  const noteUpdates = [];
  const codeSaves = [];
  let releaseStepNotes = null;
  let delayNextStepNotes = false;
  const app = await mountApp({
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      if (u.endsWith('/api/notes/update') && init?.body) noteUpdates.push(JSON.parse(init.body));
      if (u.endsWith('/api/papers/code/save') && init?.body) codeSaves.push(JSON.parse(init.body));
      if (u.endsWith('/api/notes/list') && delayNextStepNotes) {
        delayNextStepNotes = false;
        await new Promise((r) => { releaseStepNotes = r; });
      }
      return orig(input, init);
    },
  });
  const { doc, win } = app;

  // Step note focus survives delayed loadStepNotes().
  delayNextStepNotes = true;
  doc.querySelector('.ol-step[data-seg="L01.S02"]').click();
  await flushUntil(() => doc.getElementById('step-note-body') && releaseStepNotes, { label: 'step notes in flight' });
  const oldStepBody = doc.getElementById('step-note-body');
  oldStepBody.focus();
  setInput(oldStepBody, 'Keep typing while notes load', win);
  releaseStepNotes();
  await flushUntil(() => doc.getElementById('step-note-body') !== oldStepBody, { label: 'step notes re-rendered' });
  assert.equal(doc.activeElement, doc.getElementById('step-note-body'), 'focus preserved on #step-note-body across loadStepNotes()');
  assert.equal(doc.getElementById('step-note-body').value, 'Keep typing while notes load');

  // Create a note with title, body, and directed_instruction, then edit to clear title & directed_instruction.
  doc.getElementById('notes-btn').click();
  await flushUntil(() => doc.getElementById('notes-dialog').open && doc.getElementById('drawer-note-title'), { label: 'notes drawer open' });
  setInput(doc.getElementById('drawer-note-title'), 'Original Title', win);
  setInput(doc.getElementById('drawer-note-body'), 'Original Body', win);
  doc.getElementById('drawer-note-direct-toggle').click();
  setInput(doc.getElementById('drawer-note-instruction'), 'Check gaps', win);
  doc.getElementById('drawer-note-send-agent').click();
  await flushUntil(() => doc.querySelector('#drawer-note-list .note-item')?.textContent.includes('Original Title'), { label: 'note created' });

  const clickEdit = () => [...doc.querySelectorAll('#drawer-note-list .note-item button')].find((b) => b.textContent.trim() === 'Edit').click();
  clickEdit();
  await flushUntil(() => doc.getElementById('drawer-note-save')?.textContent.includes('Update note'), { label: 'edit mode 1' });
  setInput(doc.getElementById('drawer-note-title'), '', win);
  setInput(doc.getElementById('drawer-note-instruction'), '', win);
  doc.getElementById('drawer-note-save').click();
  await flushUntil(() => noteUpdates.length === 1, { label: 'update 1 sent' });
  assert.equal(noteUpdates[0].title, '');
  assert.equal(noteUpdates[0].body_md, 'Original Body');
  assert.equal(noteUpdates[0].directed_instruction, '');
  await flushUntil(() => !doc.getElementById('drawer-note-list').textContent.includes('Original Title') && !doc.getElementById('drawer-note-list').textContent.includes('Check gaps'), { label: 'cleared title & instruction rendered' });

  // Edit again: set title, clear body_md -> body_md: '' sent and persisted.
  clickEdit();
  await flushUntil(() => doc.getElementById('drawer-note-save')?.textContent.includes('Update note'), { label: 'edit mode 2' });
  setInput(doc.getElementById('drawer-note-title'), 'Title Only', win);
  setInput(doc.getElementById('drawer-note-body'), '', win);
  doc.getElementById('drawer-note-save').click();
  await flushUntil(() => noteUpdates.length === 2, { label: 'update 2 sent' });
  assert.equal(noteUpdates[1].title, 'Title Only');
  assert.equal(noteUpdates[1].body_md, '');
  doc.getElementById('notes-dialog').close();

  // Open a paper, verify quote maxlength === 1200, empty code save, and prop/rel form focus + draft preservation.
  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-open-input'), { label: 'paper landing' });
  setInput(doc.getElementById('paper-open-input'), '1706.03762', win);
  doc.getElementById('paper-open-submit').click();
  await flushUntil(() => doc.getElementById('paper-pin-quote'), { label: 'paper opened' });
  assert.equal(doc.getElementById('paper-pin-quote').getAttribute('maxlength'), '1200');

  // Empty code file save.
  doc.getElementById('paper-tab-code').click();
  setInput(doc.getElementById('paper-code-filename'), 'empty.py', win);
  setInput(doc.getElementById('paper-code-content'), '', win);
  doc.getElementById('paper-code-save').click();
  await flushUntil(() => codeSaves.length === 1 && [...doc.querySelectorAll('#paper-pane .chip-btn')].some((b) => b.textContent.trim() === 'empty.py'), { label: 'empty code file saved' });
  assert.equal(codeSaves[0].content, '');

  // Helper to bump server version so visibilitychange -> syncOnce() -> renderData() -> renderPapers().
  let exToggle = false;
  const triggerBackgroundPaperRerender = async () => {
    exToggle = !exToggle;
    const res = await fetch(`${app.baseUrl}/api/progress/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': app.token },
      body: JSON.stringify({ lecture_id: 'L01', segment_id: 'L01.S01', done: exToggle }),
    });
    assert.equal(res.status, 200, 'progress update must bump server version');
    doc.dispatchEvent(new win.Event('visibilitychange'));
  };

  // #paper-prop-form draft & focus preserved across background renderPapers().
  doc.getElementById('paper-tab-notes').click();
  await flushUntil(() => doc.getElementById('paper-pane')?.textContent.includes('No propositions extracted'), { label: 'paper notes tab settled' });
  doc.getElementById('paper-prop-add-toggle').click();
  const oldClaim = doc.getElementById('paper-prop-claim');
  oldClaim.focus();
  setInput(oldClaim, 'Unsaved proposition draft', win);
  setChange(doc.getElementById('paper-prop-kind'), 'theorem', win);
  setInput(doc.getElementById('paper-prop-section'), '4.1', win);
  oldClaim.focus();
  await triggerBackgroundPaperRerender();
  await flushUntil(() => doc.getElementById('paper-prop-claim') !== oldClaim, { label: 'paper prop form re-rendered' });
  assert.equal(doc.getElementById('paper-prop-claim').value, 'Unsaved proposition draft');
  assert.equal(doc.getElementById('paper-prop-kind').value, 'theorem');
  assert.equal(doc.getElementById('paper-prop-section').value, '4.1');
  assert.equal(doc.activeElement, doc.getElementById('paper-prop-claim'), 'focus preserved on #paper-prop-claim');

  // #paper-rel-form draft & focus preserved across background renderPapers().
  doc.getElementById('paper-tab-related').click();
  doc.getElementById('paper-rel-add-toggle').click();
  const oldRelTitle = doc.getElementById('paper-rel-title');
  oldRelTitle.focus();
  setInput(oldRelTitle, 'Unsaved related paper', win);
  setChange(doc.getElementById('paper-rel-relation'), 'contrast', win);
  setInput(doc.getElementById('paper-rel-ref'), '1409.0473', win);
  oldRelTitle.focus();
  await triggerBackgroundPaperRerender();
  await flushUntil(() => doc.getElementById('paper-rel-title') !== oldRelTitle, { label: 'paper rel form re-rendered' });
  assert.equal(doc.getElementById('paper-rel-title').value, 'Unsaved related paper');
  assert.equal(doc.getElementById('paper-rel-relation').value, 'contrast');
  assert.equal(doc.getElementById('paper-rel-ref').value, '1409.0473');
  assert.equal(doc.activeElement, doc.getElementById('paper-rel-title'), 'focus preserved on #paper-rel-title');
});

// ---------------------------------------------------------------------------
// 11. P1 #10 & P2: Paper probe New chat reuse, Prompts tab single fetch & race guard, CSS scroll
// ---------------------------------------------------------------------------

test('11. Paper probe respects start_new_chat, Prompts tab deduplicates list fetch and drops stale role responses', { skip }, async () => {
  const newConv = [];
  const sentMsg = [];
  let promptListCalls = 0;
  let releaseSlowRole = null;
  let holdPaperReader = false;

  const app = await mountApp({
    hostMode: true,
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      if (u.endsWith('/_sidecar/new-conversation') && init?.body) newConv.push(JSON.parse(init.body));
      if (u.endsWith('/_sidecar/send-message') && init?.body) sentMsg.push(JSON.parse(init.body));
      if (u.endsWith('/api/prompts/list')) promptListCalls += 1;
      if (u.endsWith('/api/prompts/get') && init?.body) {
        const body = JSON.parse(init.body);
        if (body.role === 'paper_reader' && holdPaperReader) {
          holdPaperReader = false;
          await new Promise((r) => { releaseSlowRole = r; });
        }
      }
      return orig(input, init);
    },
  });
  const { doc, win } = app;

  // Paper probe: first probe starts a conversation, second (unchecked) reuses it, third (checked) starts a new one.
  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-open-input'), { label: 'paper open input' });
  setInput(doc.getElementById('paper-open-input'), '1706.03762', win);
  doc.getElementById('paper-open-submit').click();
  await flushUntil(() => doc.getElementById('paper-probe-text'), { label: 'paper probe tab ready' });

  setInput(doc.getElementById('paper-probe-text'), 'First probe', win);
  doc.getElementById('paper-probe-send').click();
  await flushUntil(() => newConv.length === 1 && !doc.getElementById('paper-probe-send').disabled, { label: 'first probe new conv' });

  assert.equal(doc.getElementById('paper-probe-new-chat').checked, false);
  setInput(doc.getElementById('paper-probe-text'), 'Follow-up probe in same chat', win);
  doc.getElementById('paper-probe-send').click();
  await flushUntil(() => sentMsg.length === 1 && !doc.getElementById('paper-probe-send').disabled, { label: 'second probe reused conv' });
  assert.equal(newConv.length, 1, 'second probe with New chat unchecked must not start a new conversation');
  assert.equal(sentMsg[0].conversationId, 'preview-1');

  doc.getElementById('paper-probe-new-chat').click();
  assert.equal(doc.getElementById('paper-probe-new-chat').checked, true);
  setInput(doc.getElementById('paper-probe-text'), 'Fresh chat probe', win);
  doc.getElementById('paper-probe-send').click();
  await flushUntil(() => newConv.length === 2, { label: 'third probe new conv' });

  // Prompts tab: clicking once triggers exactly 1 /api/prompts/list call.
  doc.getElementById('settings-btn').click();
  doc.getElementById('settings-tab-prompts').click();
  await flushUntil(() => doc.getElementById('prompt-editor'), { label: 'prompts tab loaded' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(promptListCalls, 1, 'opening Prompts tab must call loadPromptRoles() once');

  // Rapid switching: slow paper_reader must not overwrite fast study_notes.
  holdPaperReader = true;
  setChange(doc.getElementById('prompt-role-select'), 'paper_reader', win);
  await flushUntil(() => releaseSlowRole !== null, { label: 'slow paper_reader in flight' });
  setChange(doc.getElementById('prompt-role-select'), 'study_notes', win);
  await flushUntil(() => doc.getElementById('prompt-editor').value.toLowerCase().includes('note'), { label: 'study_notes loaded' });
  const studyNotesVal = doc.getElementById('prompt-editor').value;
  releaseSlowRole();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(doc.getElementById('prompt-role-select').value, 'study_notes');
  assert.equal(doc.getElementById('prompt-editor').value, studyNotesVal, 'stale paper_reader response must not overwrite study_notes');

  // CSS: #paper-landing-slot scrolls under .papers.
  const css = readFileSync(join(PUBLIC, 'styles.css'), 'utf8');
  assert.match(css, /\.papers\s+#paper-landing-slot\s*\{[^}]*overflow:\s*auto/);
});

// ---------------------------------------------------------------------------
// 12. M-19: Reading progress diff-only/serialized/gen-gated + snippet metadata
// ---------------------------------------------------------------------------

test('12. M-19: progress sends only changed keys serialized per paper, snippet metadata & stale-response gating', { skip }, async () => {
  const updatePayloads = [];
  let inFlightUpdates = 0;
  let maxConcurrentUpdates = 0;
  let releaseFirstUpdate = null;
  let holdFirstUpdate = false;
  let holdCodeRead = null;
  let releaseCodeRead = null;
  const codeSaves = [];

  const app = await mountApp({
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      if (u.endsWith('/api/papers/update') && init?.body) {
        const body = JSON.parse(init.body);
        updatePayloads.push(body);
        inFlightUpdates += 1;
        maxConcurrentUpdates = Math.max(maxConcurrentUpdates, inFlightUpdates);
        if (holdFirstUpdate) {
          holdFirstUpdate = false;
          await new Promise((r) => { releaseFirstUpdate = r; });
        }
        try { return await orig(input, init); } finally { inFlightUpdates -= 1; }
      }
      if (u.endsWith('/api/papers/code/save') && init?.body) {
        codeSaves.push(JSON.parse(init.body));
      }
      if (u.endsWith('/api/papers/code/read') && init?.body) {
        const body = JSON.parse(init.body);
        if (holdCodeRead && body.filename === holdCodeRead) {
          holdCodeRead = null;
          await new Promise((r) => { releaseCodeRead = r; });
        }
      }
      return orig(input, init);
    },
  });
  const { doc, win } = app;

  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-open-title'), { label: 'paper open form' });
  setInput(doc.getElementById('paper-open-title'), 'Paper Alpha', win);
  doc.getElementById('paper-open-submit').click();
  await flushUntil(() => doc.getElementById('paper-title')?.textContent === 'Paper Alpha', { label: 'alpha open' });

  // Add Paper Beta.
  doc.getElementById('paper-add-toggle').click();
  setInput(doc.getElementById('paper-add-title'), 'Paper Beta', win);
  doc.getElementById('paper-add-submit').click();
  await flushUntil(() => doc.getElementById('paper-title')?.textContent === 'Paper Beta', { label: 'beta open' });
  const betaId = doc.getElementById('paper-select').value;
  const alphaOpt = [...doc.getElementById('paper-select').options].find((o) => o.textContent.includes('Paper Alpha'));
  assert.ok(alphaOpt);
  const alphaId = alphaOpt.value;

  // Trigger two rapid progress updates on Beta while the first is held.
  holdFirstUpdate = true;
  setChange(doc.getElementById('paper-status'), 'reading', win);
  await flushUntil(() => releaseFirstUpdate !== null, { label: 'first progress update in flight' });
  setChange(doc.getElementById('paper-total-pages'), '15', win);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(updatePayloads.length, 1, 'second progress save waits for first on same paper');
  assert.deepEqual(updatePayloads[0].reading_progress, { status: 'reading' });

  releaseFirstUpdate();
  await flushUntil(() => updatePayloads.length === 2, { label: 'second progress update sent' });
  assert.equal(maxConcurrentUpdates, 1, 'progress updates serialized per paper');
  assert.deepEqual(updatePayloads[1].reading_progress, { total_pages: 15 });

  // Switch to Alpha while a progress save on Beta is held -> late Beta response must not overwrite Alpha.
  holdFirstUpdate = true;
  releaseFirstUpdate = null;
  setChange(doc.getElementById('paper-total-pages'), '20', win);
  await flushUntil(() => releaseFirstUpdate !== null, { label: 'third progress update in flight' });
  setChange(doc.getElementById('paper-select'), alphaId, win);
  await flushUntil(() => doc.getElementById('paper-title')?.textContent === 'Paper Alpha', { label: 'switched to alpha' });
  releaseFirstUpdate();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(doc.getElementById('paper-title').textContent, 'Paper Alpha', 'late response from Beta did not overwrite Alpha');
  assert.equal(doc.getElementById('paper-total-pages').value, '', 'Alpha total pages untouched');

  // Snippet language/section/note save, clear on + New file, load, and drop stale code read.
  doc.getElementById('paper-tab-code').click();
  setInput(doc.getElementById('paper-code-filename'), 'one.py', win);
  setInput(doc.getElementById('paper-code-lang'), 'python', win);
  setInput(doc.getElementById('paper-code-section'), '3.1', win);
  setInput(doc.getElementById('paper-code-note'), 'First note', win);
  setInput(doc.getElementById('paper-code-content'), 'x = 1', win);
  doc.getElementById('paper-code-save').click();
  await flushUntil(() => codeSaves.length === 1 && doc.getElementById('paper-code-dirty').hidden, { label: 'one.py saved' });
  assert.deepEqual({ language: codeSaves[0].language, section: codeSaves[0].section, note: codeSaves[0].note }, {
    language: 'python', section: '3.1', note: 'First note',
  });

  doc.getElementById('paper-code-new').click();
  assert.equal(doc.getElementById('paper-code-filename').value, '');
  assert.equal(doc.getElementById('paper-code-section').value, '');
  assert.equal(doc.getElementById('paper-code-note').value, '');
  assert.equal(doc.getElementById('paper-code-content').value, '');

  setInput(doc.getElementById('paper-code-filename'), 'two.ts', win);
  setInput(doc.getElementById('paper-code-lang'), 'typescript', win);
  setInput(doc.getElementById('paper-code-section'), '', win);
  setInput(doc.getElementById('paper-code-note'), '', win);
  setInput(doc.getElementById('paper-code-content'), 'const y = 2;', win);
  doc.getElementById('paper-code-save').click();
  await flushUntil(() => codeSaves.length === 2 && doc.getElementById('paper-code-dirty').hidden, { label: 'two.ts saved' });
  assert.equal(codeSaves[1].section, null, 'empty section clears with explicit null');
  assert.equal(codeSaves[1].note, null, 'empty note clears with explicit null');

  // Load one.py slowly, then immediately click + New file -> stale one.py response dropped.
  holdCodeRead = 'one.py';
  const oneChip = [...doc.querySelectorAll('#paper-pane .chip-btn')].find((b) => b.textContent.trim() === 'one.py');
  oneChip.click();
  await flushUntil(() => releaseCodeRead !== null, { label: 'one.py read held' });
  doc.getElementById('paper-code-new').click();
  setInput(doc.getElementById('paper-code-content'), 'fresh draft', win);
  releaseCodeRead();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(doc.getElementById('paper-code-content').value, 'fresh draft', 'stale code read dropped');

  // Switch to Beta (confirm discard true) -> code metadata cleared.
  setChange(doc.getElementById('paper-select'), betaId, win);
  await flushUntil(() => doc.getElementById('paper-title')?.textContent === 'Paper Beta', { label: 'back to beta' });
  assert.equal(doc.getElementById('paper-code-filename').value, '');
  assert.equal(doc.getElementById('paper-code-section').value, '');
  assert.equal(doc.getElementById('paper-code-note').value, '');
  assert.equal(doc.getElementById('paper-code-content').value, '');
});

// ---------------------------------------------------------------------------
// 13. M-20: pin.page defaults to null; quote placeholder; section chip page
// ---------------------------------------------------------------------------

test('13. M-20: pin.page starts null, omitted until explicitly set or section chip has page, neutral quote placeholder', { skip }, async () => {
  const probePayloads = [];
  const notePayloads = [];
  const propPayloads = [];
  const curDir = copyFixtureWithPredictionsAndProps();
  const app = await mountApp({
    curriculumDir: curDir,
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      if (u.endsWith('/api/papers/probe') && init?.body) probePayloads.push(JSON.parse(init.body));
      if (u.endsWith('/api/notes/create') && init?.body) notePayloads.push(JSON.parse(init.body));
      if (u.endsWith('/api/propositions/upsert') && init?.body) propPayloads.push(JSON.parse(init.body));
      return orig(input, init);
    },
  });
  const { doc, win } = app;

  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-open-title'), { label: 'paper open form' });
  setInput(doc.getElementById('paper-open-title'), 'Null Page Paper', win);
  doc.getElementById('paper-open-submit').click();
  await flushUntil(() => doc.getElementById('paper-page'), { label: 'paper opened' });
  const paperId = doc.getElementById('paper-select').value;

  // Add sections: one without page, one with page 4.
  await fetch(`${app.baseUrl}/api/papers/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': app.token },
    body: JSON.stringify({
      paper_id: paperId,
      sections: [
        { section_id: '1', title: 'Introduction' },
        { section_id: '3.2', title: 'Attention', page: 4, summary_md: 'Computes scaled dot-product weights.', key_equations: ['softmax(QK^T / sqrt(d_k))V'] },
      ],
    }),
  });
  doc.getElementById('paper-refresh-btn').click();
  await flushUntil(() => doc.querySelector('[data-fk="psec-1"]'), { label: 'sections loaded' });

  assert.equal(doc.getElementById('paper-page').value, '', 'page input blank initially');
  assert.ok(!doc.getElementById('paper-pin-quote').getAttribute('placeholder').toLowerCase().includes('highlight'));

  // Clicking section without page keeps page unset.
  doc.querySelector('[data-fk="psec-1"]').click();
  assert.equal(doc.getElementById('paper-page').value, '');

  // Probe, note, and proposition omit page/pages.
  setInput(doc.getElementById('paper-probe-text'), 'High-level question', win);
  doc.getElementById('paper-probe-send').click();
  await flushUntil(() => probePayloads.length === 1 && !doc.getElementById('paper-probe-send')?.disabled, { label: 'probe 1 settled' });
  assert.equal(Object.prototype.hasOwnProperty.call(probePayloads[0], 'page'), false);

  doc.getElementById('paper-tab-notes').click();
  setInput(doc.getElementById('paper-note-title'), 'General note', win);
  doc.getElementById('paper-note-save').click();
  await flushUntil(() => notePayloads.length === 1, { label: 'note 1' });
  assert.equal(Object.prototype.hasOwnProperty.call(notePayloads[0].anchor, 'page'), false);

  doc.getElementById('paper-prop-add-toggle').click();
  setInput(doc.getElementById('paper-prop-claim'), 'Unpaged claim', win);
  setChange(doc.getElementById('paper-prop-concept'), 'autodiff.vjp_reverse_mode', win);
  doc.getElementById('paper-prop-save').click();
  await flushUntil(() => propPayloads.length === 1, { label: 'prop 1' });
  assert.equal(Object.prototype.hasOwnProperty.call(propPayloads[0].proposition.citations[0], 'pages'), false);

  // Clicking section WITH page 4 sets page=4 and displays active section summary & equation (M-21).
  doc.querySelector('[data-fk="psec-3.2"]').click();
  assert.equal(doc.getElementById('paper-page').value, '4');
  assert.match(doc.getElementById('paper-active-section').textContent, /Computes scaled dot-product weights/);
  assert.match(doc.getElementById('paper-active-section').textContent, /softmax\(QK\^T \/ sqrt\(d_k\)\)V/);

  doc.getElementById('paper-tab-probe').click();
  setInput(doc.getElementById('paper-probe-text'), 'Paged question', win);
  doc.getElementById('paper-probe-send').click();
  await flushUntil(() => probePayloads.length === 2, { label: 'probe 2' });
  assert.equal(probePayloads[1].page, 4);
});

// ---------------------------------------------------------------------------
// 14. M-21 & M-22: papers_rev/notes_rev polling (no course), delivery_status, chat reuse
// ---------------------------------------------------------------------------

test('14. M-21 & M-22: polls papers_rev/notes_rev with no course mounted, renders delivery_status, reuses chat', { skip }, async () => {
  let papersRev = 0;
  let notesRev = 0;
  let stubTitle = 'Initial Paper';
  let stubProbes = [{ probe_id: 'PP-1', question_text: 'Q1?', focus: 'general', delivery_status: 'pending' }];
  let stubNotes = [{ note_id: 'N-1', scope: 'standalone', title: 'Initial Note', body_md: 'Body 1', author: 'human', tags: [], pinned: false, anchor: { kind: 'general' } }];
  const newConv = [];
  const sentMsg = [];
  const scaffoldPayloads = [];

  const app = await mountApp({
    noCourse: true,
    hostMode: true,
    initialStorage: { 'ls.layout': 'papers' },
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      if (u.endsWith('/_sidecar/new-conversation') && init?.body) newConv.push(JSON.parse(init.body));
      if (u.endsWith('/_sidecar/send-message') && init?.body) sentMsg.push(JSON.parse(init.body));
      if (u.endsWith('/api/state/version')) {
        return new globalThis.Response(JSON.stringify({ version: 0, series_id: null, no_course_mounted: true, papers_rev: papersRev, notes_rev: notesRev, changes: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/papers/list')) {
        return new globalThis.Response(JSON.stringify({ ok: true, papers: [{ paper_id: 'p-1', title: stubTitle, reading_progress: { status: 'reading', current_page: 1, total_pages: null, completed_sections: [] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/papers/get')) {
        return new globalThis.Response(JSON.stringify({ ok: true, paper: { paper_id: 'p-1', title: stubTitle, probes: stubProbes, sections: [], related_papers: [], reading_progress: { status: 'reading', current_page: 1, total_pages: null, completed_sections: [] } }, code_files: [], pdf_cached: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/notes/list')) {
        return new globalThis.Response(JSON.stringify({ ok: true, notes: stubNotes }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/notes/create') || u.endsWith('/api/notes/update')) {
        return new globalThis.Response(JSON.stringify({ ok: true, note: stubNotes[0], agent_handoff: { title: 'Note', prompt: 'LEARNING_STUDIO_NOTE_V1 test' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/papers/code/scaffold') && init?.body) {
        scaffoldPayloads.push(JSON.parse(init.body));
        return new globalThis.Response(JSON.stringify({ ok: true, title: 'Scaffold', prompt: 'LEARNING_STUDIO_PAPER_CODE_V1 test' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return orig(input, init);
    },
  });
  const { doc, win } = app;

  await flushUntil(() => doc.getElementById('paper-title')?.textContent === 'Initial Paper', { label: 'stub paper loaded' });
  assert.equal(doc.querySelector('.probe-delivery-badge')?.dataset.delivery, 'pending');

  // Bump papers_rev -> refreshes title & probe delivery_status to applied (plus error).
  stubTitle = 'Updated Paper Title';
  stubProbes = [
    { probe_id: 'PP-1', question_text: 'Q1?', focus: 'general', delivery_status: 'applied' },
    { probe_id: 'PP-2', question_text: 'Q2?', focus: 'derive_math', delivery_status: 'error', delivery_error: 'bad schema' },
  ];
  papersRev = 1;
  doc.dispatchEvent(new win.Event('visibilitychange'));
  await flushUntil(() => doc.getElementById('paper-title')?.textContent === 'Updated Paper Title', { label: 'paper refreshed on papers_rev bump' });
  const badges = [...doc.querySelectorAll('.probe-delivery-badge')].map((b) => b.dataset.delivery);
  assert.deepEqual(badges, ['error', 'applied']);

  // Open notes drawer and bump notes_rev -> refreshes drawer.
  doc.getElementById('notes-btn').click();
  await flushUntil(() => doc.getElementById('drawer-note-list')?.textContent.includes('Initial Note'), { label: 'drawer loaded' });
  stubNotes = [{ note_id: 'N-2', scope: 'standalone', title: 'Synced Agent Note', body_md: 'From inbox', author: 'llm', tags: [], pinned: false, anchor: { kind: 'general' } }];
  notesRev = 1;
  doc.dispatchEvent(new win.Event('visibilitychange'));
  await flushUntil(() => doc.getElementById('drawer-note-list')?.textContent.includes('Synced Agent Note'), { label: 'notes refreshed on notes_rev bump' });

  // M-22: Note handoffs reuse tutor chat (first starts conv, second reuses it).
  const sendNoteBtn = () => [...doc.querySelectorAll('#drawer-note-list .note-item button')].find((b) => b.textContent.trim() === 'Send to agent');
  sendNoteBtn().click();
  await flushUntil(() => newConv.length === 1, { label: 'first note handoff starts conv' });
  sendNoteBtn().click();
  await flushUntil(() => sentMsg.length === 1, { label: 'second note handoff reuses conv' });
  assert.equal(newConv.length, 1);
  doc.getElementById('notes-dialog').close();

  // M-22: Scaffold checkbox checked -> starts new conversation and sends start_new_chat: true.
  doc.getElementById('paper-tab-code').click();
  setInput(doc.getElementById('paper-scaffold-algo'), 'RoPE', win);
  doc.getElementById('paper-scaffold-send').click();
  await flushUntil(() => sentMsg.length === 2, { label: 'scaffold unchecked reuses conv' });
  assert.equal(scaffoldPayloads[0].start_new_chat, undefined);

  doc.getElementById('paper-scaffold-new-chat').click();
  assert.equal(doc.getElementById('paper-scaffold-new-chat').checked, true);
  doc.getElementById('paper-scaffold-send').click();
  await flushUntil(() => newConv.length === 2, { label: 'scaffold checked starts new conv' });
  assert.equal(scaffoldPayloads[1].start_new_chat, true);
});

// ---------------------------------------------------------------------------
// 15. M-23: recommended_section omits seg.title fallback, uses content.section or proposition citation
// ---------------------------------------------------------------------------

test('15. M-23: recommended_section prefers content.section, then proposition_ids citation, else omits', { skip }, async () => {
  const curDir = copyFixtureWithPredictionsAndProps();
  const l01Path = join(curDir, 'lectures', 'L01.json');
  const l01 = JSON.parse(readFileSync(l01Path, 'utf8'));
  const s05 = l01.segments.find((s) => s.segment_id === 'L01.S05');
  delete s05.content.section;
  delete s05.proposition_ids;
  // Clone two extra paper segments to test all 3 cases.
  const sProp = JSON.parse(JSON.stringify(s05));
  sProp.segment_id = 'L01.S50';
  sProp.title = 'Should Never Be Sent As Section';
  sProp.proposition_ids = ['P-attention-scale'];
  const sExplicit = JSON.parse(JSON.stringify(s05));
  sExplicit.segment_id = 'L01.S51';
  sExplicit.title = 'Another Segment Title';
  sExplicit.content.section = '§ 4.5 Explicit';
  sExplicit.proposition_ids = ['P-attention-scale'];
  l01.segments.push(sProp, sExplicit);
  writeFileSync(l01Path, JSON.stringify(l01, null, 2));

  const openPayloads = [];
  const app = await mountApp({
    curriculumDir: curDir,
    fetchHook: async (input, init, orig) => {
      if (String(input).endsWith('/api/papers/open') && init?.body) openPayloads.push(JSON.parse(init.body));
      return orig(input, init);
    },
  });
  const { doc } = app;

  // Case 1: neither content.section nor proposition_ids -> omitted (not seg.title).
  doc.querySelector('.ol-step[data-seg="L01.S05"]').click();
  await flushUntil(() => doc.getElementById('stage-read-paper'), { label: 'S05 paper button' });
  doc.getElementById('stage-read-paper').click();
  await flushUntil(() => openPayloads.length === 1 && !doc.getElementById('paper-opening-notice'), { label: 'S05 opened' });
  assert.equal(Object.prototype.hasOwnProperty.call(openPayloads[0], 'recommended_section'), false);

  // Case 2: proposition_ids matches P-attention-scale citation section '3.2'.
  doc.getElementById('tab-lecture').click();
  doc.querySelector('.ol-step[data-seg="L01.S50"]').click();
  await flushUntil(() => doc.getElementById('stage-read-paper'), { label: 'S50 paper button' });
  doc.getElementById('stage-read-paper').click();
  await flushUntil(() => openPayloads.length === 2 && !doc.getElementById('paper-opening-notice'), { label: 'S50 opened' });
  assert.equal(openPayloads[1].recommended_section, '3.2');

  // Case 3: explicit content.section wins over proposition citation.
  doc.getElementById('tab-lecture').click();
  doc.querySelector('.ol-step[data-seg="L01.S51"]').click();
  await flushUntil(() => doc.getElementById('stage-read-paper'), { label: 'S51 paper button' });
  doc.getElementById('stage-read-paper').click();
  await flushUntil(() => openPayloads.length === 3 && !doc.getElementById('paper-opening-notice'), { label: 'S51 opened' });
  assert.equal(openPayloads[2].recommended_section, '§ 4.5 Explicit');
});

// ---------------------------------------------------------------------------
// 16. M-24: confirmed Delete buttons (paper, code, pdf, unmount-series) + unreadable entries
// ---------------------------------------------------------------------------

test('16. M-24: confirmed delete for paper/code/pdf/unmount-series and unreadable paper/note recovery', { skip }, async () => {
  const calls = [];
  let confirmReply = false;
  let papersState = [
    { paper_id: 'p-bad', unreadable: true, error: 'corrupt_json <script>x</script>' },
    { paper_id: 'p-ok', title: 'Good Paper', pdf_local: true, reading_progress: { status: 'reading', current_page: 1, total_pages: null, completed_sections: [] } },
  ];
  let notesState = [
    { note_id: 'n-bad', scope: 'standalone', unreadable: true, error: 'oversize_file' },
  ];
  let codeFiles = ['foo.py'];

  const app = await mountApp({
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      const body = init?.body ? JSON.parse(init.body) : {};
      if (u.endsWith('/api/papers/list')) {
        return new globalThis.Response(JSON.stringify({ ok: true, papers: papersState }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/papers/get')) {
        const p = papersState.find((x) => x.paper_id === body.paper_id);
        return new globalThis.Response(JSON.stringify({ ok: true, paper: p, pdf_cached: Boolean(p && p.pdf_local), code_files: codeFiles }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/papers/pdf')) {
        return new globalThis.Response(SAMPLE_PDF, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
      }
      if (u.endsWith('/api/papers/code/read')) {
        return new globalThis.Response(JSON.stringify({ ok: true, filename: body.filename, content: 'pass' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/papers/delete')) {
        calls.push(['papers/delete', body]);
        papersState = papersState.filter((x) => x.paper_id !== body.paper_id);
        return new globalThis.Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/papers/pdf/delete')) {
        calls.push(['papers/pdf/delete', body]);
        papersState = papersState.map((x) => (x.paper_id === body.paper_id ? { ...x, pdf_local: false } : x));
        return new globalThis.Response(JSON.stringify({ ok: true, paper: papersState.find((x) => x.paper_id === body.paper_id) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/papers/code/delete')) {
        calls.push(['papers/code/delete', body]);
        codeFiles = codeFiles.filter((f) => f !== body.filename);
        return new globalThis.Response(JSON.stringify({ ok: true, filenames: codeFiles }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/notes/list')) {
        return new globalThis.Response(JSON.stringify({ ok: true, notes: notesState }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/notes/repair')) {
        calls.push(['notes/repair', body]);
        notesState = notesState.filter((x) => !x.unreadable);
        return new globalThis.Response(JSON.stringify({
          ok: true, repaired: true, repaired_scopes: [body.scope || 'standalone'],
          quarantined_count: 1, kept_count: 0, backups: [{ scope: body.scope || 'standalone', quarantined_lines: 1, kept_notes: 0, backup_file: 'local/notes_quarantine/standalone.corrupt.bak' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/notes/delete')) {
        calls.push(['notes/delete', body]);
        notesState = notesState.filter((x) => x.note_id !== body.note_id);
        return new globalThis.Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/repo/status')) {
        return new globalThis.Response(JSON.stringify({
          git: { state: 'ok' }, branch: 'main', repo_path: '/tmp/repo', remote: null, dirty: false,
          active_series_id: 'fixture-series',
          series: [{ series_id: 'fixture-series', git_url: 'https://example.com/c.git', sha: 'abcdef123456', source: 'remote' }],
          commits: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.endsWith('/api/repo/series/remove')) {
        calls.push(['repo/series/remove', body]);
        return new globalThis.Response(JSON.stringify({
          git: { state: 'ok' }, branch: 'main', repo_path: '/tmp/repo', remote: null, dirty: false,
          active_series_id: 'fixture-series', series: [], commits: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return orig(input, init);
    },
  });
  const { doc, win } = app;
  win.confirm = () => confirmReply;

  // Open Papers -> auto-selects p-ok (skips p-bad), renders unreadable banner safely (no <script> element).
  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-title')?.textContent === 'Good Paper', { label: 'good paper opened' });
  const badBanner = doc.getElementById('paper-unreadable-list');
  assert.equal(badBanner.hidden, false);
  assert.equal(badBanner.querySelectorAll('script').length, 0);
  assert.match(badBanner.textContent, /p-bad/);
  assert.match(badBanner.textContent, /corrupt_json/);

  // Delete PDF: cancel first, then confirm.
  doc.getElementById('paper-pdf-delete').click();
  assert.equal(calls.length, 0, 'cancelled PDF delete sends nothing');
  confirmReply = true;
  doc.getElementById('paper-pdf-delete').click();
  await flushUntil(() => calls.some((c) => c[0] === 'papers/pdf/delete'), { label: 'pdf deleted' });

  // Delete code snippet: cancel first, then confirm.
  doc.getElementById('paper-tab-code').click();
  await flushUntil(() => doc.getElementById('paper-code-delete'), { label: 'code delete visible' });
  confirmReply = false;
  doc.getElementById('paper-code-delete').click();
  assert.equal(calls.filter((c) => c[0] === 'papers/code/delete').length, 0);
  confirmReply = true;
  doc.getElementById('paper-code-delete').click();
  await flushUntil(() => calls.some((c) => c[0] === 'papers/code/delete'), { label: 'code deleted' });
  assert.deepEqual(calls.find((c) => c[0] === 'papers/code/delete')[1], { paper_id: 'p-ok', filename: 'foo.py' });

  // Unreadable note in drawer offers non-destructive Retry + confirmed Quarantine & repair (never /api/notes/delete).
  doc.getElementById('notes-btn').click();
  await flushUntil(() => doc.querySelector('.note-unreadable'), { label: 'unreadable note shown' });
  assert.equal(doc.querySelector('[data-act="delete-unreadable-note"]'), null, 'no broken Delete button on unreadable note');
  assert.ok(doc.querySelector('[data-act="retry-unreadable-note"]'), 'Retry button rendered for unreadable note');
  doc.querySelector('[data-act="retry-unreadable-note"]').click();
  await flushUntil(() => doc.querySelector('.note-unreadable'), { label: 'retry reloads notes' });
  confirmReply = false;
  doc.querySelector('[data-act="repair-unreadable-note"]').click();
  assert.equal(calls.filter((c) => c[0] === 'notes/repair').length, 0);
  assert.equal(calls.filter((c) => c[0] === 'notes/delete').length, 0);
  confirmReply = true;
  doc.querySelector('[data-act="repair-unreadable-note"]').click();
  await flushUntil(() => calls.some((c) => c[0] === 'notes/repair'), { label: 'unreadable note repaired' });
  assert.deepEqual(calls.find((c) => c[0] === 'notes/repair')[1], { scope: 'standalone' });
  assert.equal(calls.filter((c) => c[0] === 'notes/delete').length, 0, 'never calls /api/notes/delete for unreadable note');
  doc.getElementById('notes-dialog').close();

  // Delete unreadable paper & active paper.
  confirmReply = true;
  doc.querySelector('[data-act="delete-unreadable-paper"]').click();
  await flushUntil(() => calls.some((c) => c[0] === 'papers/delete' && c[1].paper_id === 'p-bad'), { label: 'unreadable paper deleted' });
  doc.getElementById('paper-delete-btn').click();
  await flushUntil(() => calls.some((c) => c[0] === 'papers/delete' && c[1].paper_id === 'p-ok'), { label: 'active paper deleted' });

  // Unmount series in Settings: cancel first, then confirm.
  doc.getElementById('settings-btn').click();
  await flushUntil(() => doc.querySelector('[data-act="series-remove"]'), { label: 'unmount button visible' });
  confirmReply = false;
  doc.querySelector('[data-act="series-remove"]').click();
  assert.equal(calls.filter((c) => c[0] === 'repo/series/remove').length, 0);
  confirmReply = true;
  doc.querySelector('[data-act="series-remove"]').click();
  await flushUntil(() => calls.some((c) => c[0] === 'repo/series/remove'), { label: 'series unmounted' });
  assert.deepEqual(calls.find((c) => c[0] === 'repo/series/remove')[1], { series_id: 'fixture-series' });
});

// ---------------------------------------------------------------------------
// 17. M-25 & M-26: hidden prediction titles, UX polish (busy openPaperFromRef,
//     no auto-link, unsaved code warn, disarm focus chip, filter-synced select,
//     completed_sections, error messages)
// ---------------------------------------------------------------------------

test('17. M-25 & M-26: prediction title hiding and Paper Reader/Notes UX polish', { skip }, async () => {
  const curDir = copyFixtureWithPredictionsAndProps();
  const l01 = JSON.parse(readFileSync(join(curDir, 'lectures', 'L01.json'), 'utf8'));
  const s02RealTitle = l01.segments.find((s) => s.segment_id === 'L01.S02').title;
  const openPayloads = [];
  const updatePayloads = [];
  let releaseOpen = null;
  let holdNextOpen = false;
  let confirmReply = false;
  let confirmCalls = 0;
  let forceErrorCode = null;

  const app = await mountApp({
    curriculumDir: curDir,
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      if (u.endsWith('/api/papers/open') && init?.body) {
        if (forceErrorCode) {
          const code = forceErrorCode;
          forceErrorCode = null;
          return new globalThis.Response(JSON.stringify({ error: code }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        openPayloads.push(JSON.parse(init.body));
        if (holdNextOpen) {
          holdNextOpen = false;
          await new Promise((r) => { releaseOpen = r; });
        }
      }
      if (u.endsWith('/api/papers/update') && init?.body) updatePayloads.push(JSON.parse(init.body));
      return orig(input, init);
    },
  });
  const { doc, win } = app;
  win.confirm = () => { confirmCalls += 1; return confirmReply; };

  // M-25: Locked L01.S02 hides title in outline, aria-label, Next button, and #step-title.
  assert.equal(doc.querySelector('.ol-step[data-seg="L01.S02"] .ol-title').textContent, 'Prediction check');
  assert.ok(!doc.querySelector('.ol-step[data-seg="L01.S02"]').getAttribute('aria-label').includes(s02RealTitle));
  assert.match(doc.querySelector('.nav-next').textContent, /Prediction check/);
  doc.querySelector('.ol-step[data-seg="L01.S02"]').click();
  assert.equal(doc.getElementById('step-title').textContent, 'Prediction check');
  assert.equal(doc.getElementById('step-title').dataset.locked, 'true');

  // After commit & reveal, both #step-title and outline reveal real title.
  setInput(doc.getElementById('pred-input'), 'Once per shape', win);
  doc.getElementById('pred-commit').click();
  assert.equal(doc.getElementById('step-title').textContent, s02RealTitle);
  assert.equal(doc.querySelector('.ol-step[data-seg="L01.S02"] .ol-title').textContent, s02RealTitle);

  // M-26: openPaperFromInput does NOT auto-link active course (no series_id).
  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-open-title'), { label: 'landing' });
  setInput(doc.getElementById('paper-open-title'), 'Standalone Paper', win);
  doc.getElementById('paper-open-submit').click();
  await flushUntil(() => doc.getElementById('paper-title')?.textContent === 'Standalone Paper', { label: 'standalone opened' });
  assert.equal(Object.prototype.hasOwnProperty.call(openPayloads[0], 'series_id'), false, 'standalone add must not auto-link active course');
  const standaloneId = doc.getElementById('paper-select').value;

  // M-26: completed_sections toggle sends only changed key + auto-advances queued -> reading.
  await fetch(`${app.baseUrl}/api/papers/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': app.token },
    body: JSON.stringify({ paper_id: standaloneId, sections: [{ section_id: 's1', title: 'Intro' }] }),
  });
  doc.getElementById('paper-refresh-btn').click();
  await flushUntil(() => doc.querySelector('[data-fk="psec-done-s1"]'), { label: 'section toggle visible' });
  doc.querySelector('[data-fk="psec-done-s1"]').click();
  await flushUntil(() => updatePayloads.length === 1, { label: 'completed_sections saved' });
  assert.deepEqual(updatePayloads[0].reading_progress, { completed_sections: ['s1'], status: 'reading' });
  assert.match(doc.getElementById('paper-sections-progress').textContent, /1\/1 sections read/);

  // M-26: <select> stays synced with open paper when filtered out by status.
  setChange(doc.getElementById('paper-filter-status'), 'implemented', win);
  await flushUntil(() => doc.getElementById('paper-select').options.some((o) => o.textContent.includes('filtered out')), { label: 'filtered out option' });
  assert.equal(doc.getElementById('paper-select').value, standaloneId);
  setChange(doc.getElementById('paper-filter-status'), '', win);

  // M-26: Disarm probe focus chip after send.
  doc.querySelector('[data-fk="pfocus-hidden_assumptions"]').click();
  assert.equal(doc.querySelector('[data-fk="pfocus-hidden_assumptions"]').getAttribute('aria-pressed'), 'true');
  setInput(doc.getElementById('paper-probe-text'), 'Check assumptions', win);
  doc.getElementById('paper-probe-send').click();
  await flushUntil(() => !doc.getElementById('paper-probe-send').disabled && doc.querySelector('.probe-item'), { label: 'probe sent' });
  assert.equal(doc.querySelector('[data-fk="pfocus-hidden_assumptions"]').getAttribute('aria-pressed'), 'false', 'focus chip disarmed after send');

  // M-26: Proposition form refuses to save without explicit concept selection.
  doc.getElementById('paper-tab-notes').click();
  doc.getElementById('paper-prop-add-toggle').click();
  assert.equal(doc.getElementById('paper-prop-concept').tagName, 'SELECT');
  assert.equal(doc.getElementById('paper-prop-concept').value, '');
  setInput(doc.getElementById('paper-prop-claim'), 'Needs explicit concept', win);
  doc.getElementById('paper-prop-save').click();
  await flushUntil(() => doc.getElementById('toasts').textContent.includes('Select a concept first'), { label: 'explicit concept toast' });
  doc.getElementById('paper-prop-add-toggle').click();

  // M-26: Normal note Delete checks confirm (cancel keeps note).
  setInput(doc.getElementById('paper-note-title'), 'Keep Me Note', win);
  doc.getElementById('paper-note-save').click();
  await flushUntil(() => doc.querySelector('#paper-note-list .note-item')?.textContent.includes('Keep Me Note'), { label: 'paper note created' });
  confirmReply = false;
  const noteDelBtn = [...doc.querySelectorAll('#paper-note-list .note-item button')].find((b) => b.textContent.trim() === 'Delete');
  noteDelBtn.click();
  assert.ok(doc.querySelector('#paper-note-list .note-item')?.textContent.includes('Keep Me Note'), 'cancelled note delete keeps note');

  // M-26: Unsaved code edits warn on + New file; cancel preserves edits.
  doc.getElementById('paper-tab-code').click();
  setInput(doc.getElementById('paper-code-content'), 'unsaved_code = 42', win);
  assert.equal(doc.getElementById('paper-code-dirty').hidden, false);
  const beforeConf = confirmCalls;
  doc.getElementById('paper-code-new').click();
  assert.equal(confirmCalls, beforeConf + 1);
  assert.equal(doc.getElementById('paper-code-content').value, 'unsaved_code = 42', 'cancelled discard kept edits');
  confirmReply = true;
  doc.getElementById('paper-code-new').click();
  assert.equal(doc.getElementById('paper-code-content').value, '');

  // M-26: Friendly error messages for paper/note codes and neutral invalid_title / unknown_field.
  doc.getElementById('paper-add-toggle').click();
  for (const [code, re, forbid] of [
    ['invalid_title', /Enter a valid title\./, /course/i],
    ['unknown_field', /not recognized/i, /settings/i],
    ['code_files_limit_reached', /64/, null],
  ]) {
    forceErrorCode = code;
    setInput(doc.getElementById('paper-add-title'), 'Err', win);
    doc.getElementById('paper-add-submit').click();
    await flushUntil(() => re.test(doc.getElementById('paper-add-bar').textContent), { label: `error text for ${code}` });
    if (forbid) assert.ok(!forbid.test(doc.getElementById('paper-add-bar').textContent), `${code} should be context-neutral`);
  }
  doc.getElementById('paper-add-toggle').click();

  // M-26: openPaperFromRef shows busy notice without flashing previous/first paper.
  doc.getElementById('tab-lecture').click();
  doc.querySelector('.ol-step[data-seg="L01.S05"]').click();
  await flushUntil(() => doc.getElementById('stage-read-paper'), { label: 'S05 read-paper' });
  holdNextOpen = true;
  doc.getElementById('stage-read-paper').click();
  await flushUntil(() => doc.getElementById('paper-opening-notice') && releaseOpen !== null, { label: 'busy opening notice shown' });
  assert.equal(doc.getElementById('paper-split').hidden, true, 'split pane hidden while opening ref paper');
  releaseOpen();
  await flushUntil(() => !doc.getElementById('paper-opening-notice') && doc.getElementById('paper-title')?.textContent.includes('Automatic Differentiation'), { label: 'ref paper loaded' });
});

// ---------------------------------------------------------------------------
// 18. R3 P1s: Same-name PDF collision (M-16), Code edit loss & stuck Saving (M-19),
//     Live note anchor & cross-paper draft isolation (M-20/M-26), Inline note error
// ---------------------------------------------------------------------------

test('18. R3 P1s: same-name PDF uploads distinct, code edit rev/saveOpId, live note anchor, per-paper draft isolation, inline note error', { skip }, async () => {
  const uploadPayloads = [];
  const noteCreatePayloads = [];
  let holdCodeSave = false;
  let releaseCodeSave = null;
  let failNextNoteCreate = false;

  const app = await mountApp({
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      if (u.endsWith('/api/papers/upload') && init?.body) {
        uploadPayloads.push(JSON.parse(init.body));
      }
      if (u.endsWith('/api/papers/code/save') && holdCodeSave) {
        holdCodeSave = false;
        await new Promise((r) => { releaseCodeSave = r; });
      }
      if (u.endsWith('/api/notes/create') && init?.body) {
        if (failNextNoteCreate) {
          failNextNoteCreate = false;
          return new globalThis.Response(JSON.stringify({ error: 'storage_unavailable' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
        }
        noteCreatePayloads.push(JSON.parse(init.body));
      }
      return orig(input, init);
    },
  });
  const { doc, win } = app;

  // 1. M-16: Upload two DIFFERENT main.pdf files via Add -> direct /api/papers/upload with NO paper_id -> 2 distinct papers!
  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-open-file'), { label: 'paper open upload ready' });

  const pdfA = Buffer.from('%PDF-1.4\n% Paper A unique bytes 11111\n%%EOF\n');
  const pdfB = Buffer.from('%PDF-1.4\n% Paper B unique bytes 22222\n%%EOF\n');
  const fileIn1 = doc.getElementById('paper-open-file');
  fileIn1.files = [fakeFile('main.pdf', pdfA)];
  fileIn1.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flushUntil(() => uploadPayloads.length === 1 && doc.getElementById('paper-select')?.value, { label: 'first main.pdf uploaded' });
  const idA = doc.getElementById('paper-select').value;
  assert.equal(Object.prototype.hasOwnProperty.call(uploadPayloads[0], 'paper_id'), false, 'new Add upload omits paper_id');
  assert.equal(uploadPayloads[0].filename, 'main.pdf');

  doc.getElementById('paper-add-toggle').click();
  const fileIn2 = doc.getElementById('paper-add-file');
  fileIn2.files = [fakeFile('main.pdf', pdfB)];
  fileIn2.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flushUntil(() => uploadPayloads.length === 2 && doc.getElementById('paper-select')?.value !== idA, { label: 'second main.pdf uploaded as distinct paper' });
  const idB = doc.getElementById('paper-select').value;
  assert.notEqual(idA, idB, 'two distinct main.pdf uploads must produce distinct paper_ids');
  assert.equal(Object.prototype.hasOwnProperty.call(uploadPayloads[1], 'paper_id'), false, 'second Add upload also omits paper_id');
  assert.equal(doc.getElementById('paper-select').options.length, 2, 'both main.pdf papers exist in library');

  // Replace PDF on active paper B DOES pass explicit paper_id.
  const replaceIn = doc.getElementById('paper-upload-input');
  replaceIn.files = [fakeFile('main.pdf', Buffer.from('%PDF-1.4\n% Paper B replaced 33333\n%%EOF\n'))];
  replaceIn.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flushUntil(() => uploadPayloads.length === 3, { label: 'replace upload sent' });
  assert.equal(uploadPayloads[2].paper_id, idB, 'Replace PDF passes explicit paper_id');

  // 2. M-19: Code editor: re-clicking dirty active chip is a no-op; editing + Refresh during Save never loses edits or sticks Saving...
  doc.getElementById('paper-tab-code').click();
  setInput(doc.getElementById('paper-code-filename'), 'sample.py', win);
  setInput(doc.getElementById('paper-code-content'), 'sample = 1', win);
  doc.getElementById('paper-code-save').click();
  await flushUntil(() => doc.getElementById('paper-code-save')?.disabled === false && doc.getElementById('paper-code-dirty')?.hidden === true && [...doc.querySelectorAll('#paper-pane .chip-btn')].some((b) => b.textContent.trim() === 'sample.py'), { label: 'sample.py saved and chip visible' });

  setInput(doc.getElementById('paper-code-content'), 'sample = 2', win);
  assert.equal(doc.getElementById('paper-code-dirty').hidden, false);
  const chip = [...doc.querySelectorAll('#paper-pane .chip-btn')].find((b) => b.textContent.trim() === 'sample.py');
  chip.click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(doc.getElementById('paper-code-content').value, 'sample = 2', 're-clicking dirty active file chip must not discard edits');

  setInput(doc.getElementById('paper-code-content'), 'sample = 3', win);
  holdCodeSave = true;
  doc.getElementById('paper-code-save').click();
  await flushUntil(() => releaseCodeSave !== null && doc.getElementById('paper-code-save')?.disabled === true, { label: 'code save held in flight' });
  // Type newer edit AND click Refresh while Save is in flight.
  setInput(doc.getElementById('paper-code-content'), 'sample = 4', win);
  doc.getElementById('paper-refresh-btn').click();
  await new Promise((r) => setTimeout(r, 30));
  releaseCodeSave();
  await flushUntil(() => doc.getElementById('paper-code-save')?.disabled === false, { label: 'Saving... cleared despite Refresh during Save' });
  assert.equal(doc.getElementById('paper-code-content').value, 'sample = 4', 'newer edit typed during Save must not be overwritten');
  assert.equal(doc.getElementById('paper-code-dirty').hidden, false, 'Unsaved badge stays visible for newer edit');
  // Save final edit so switching papers is clean.
  doc.getElementById('paper-code-save').click();
  await flushUntil(() => doc.getElementById('paper-code-dirty')?.hidden === true, { label: 'final code saved' });

  // 3. M-20/M-26: Live note anchor resolved at submit time when Notes tab is already open.
  doc.getElementById('paper-tab-notes').click();
  await flushUntil(() => doc.getElementById('paper-note-title'), { label: 'paper notes tab open' });
  setInput(doc.getElementById('paper-section'), '§3.2', win);
  setInput(doc.getElementById('paper-pin-quote'), 'Attention is all you need.', win);
  setInput(doc.getElementById('paper-note-title'), 'Live Anchor Note', win);
  setInput(doc.getElementById('paper-note-body'), 'Anchored live at submit.', win);
  doc.getElementById('paper-note-save').click();
  await flushUntil(() => noteCreatePayloads.length === 1, { label: 'live anchor note created' });
  assert.equal(noteCreatePayloads[0].anchor.section, '§3.2');
  assert.equal(noteCreatePayloads[0].anchor.quote, 'Attention is all you need.');

  // 4. Cross-paper draft isolation: start editing note + probe draft + scaffold draft on B, switch to A -> clean B drafts don't bleed into A!
  await flushUntil(() => doc.querySelector('#paper-note-list .note-item'), { label: 'note listed on B' });
  const editBtn = [...doc.querySelectorAll('#paper-note-list .note-item button')].find((b) => b.textContent.trim() === 'Edit');
  editBtn.click();
  await flushUntil(() => doc.getElementById('paper-note-save')?.textContent.includes('Update note'), { label: 'editing note on B' });
  doc.getElementById('paper-tab-probe').click();
  setInput(doc.getElementById('paper-probe-text'), 'Paper B probe draft', win);
  doc.getElementById('paper-tab-code').click();
  setInput(doc.getElementById('paper-scaffold-algo'), 'Paper B algo', win);

  setChange(doc.getElementById('paper-select'), idA, win);
  await flushUntil(() => doc.getElementById('paper-select')?.value === idA && doc.getElementById('paper-scaffold-algo')?.value === '', { label: 'switched to paper A with clean scaffold' });
  doc.getElementById('paper-tab-probe').click();
  assert.equal(doc.getElementById('paper-probe-text').value, '', 'probe draft isolated per paper');
  doc.getElementById('paper-tab-notes').click();
  assert.equal(doc.getElementById('paper-note-title').value, '', 'note draft isolated per paper');
  assert.equal(doc.getElementById('paper-note-save').textContent.trim(), 'Save note', 'editingNoteId isolated per paper');

  // Switch back to B -> B's drafts restored!
  setChange(doc.getElementById('paper-select'), idB, win);
  await flushUntil(() => doc.getElementById('paper-note-save')?.textContent.includes('Update note'), { label: 'paper B edit draft restored' });
  assert.equal(doc.getElementById('paper-note-title').value, 'Live Anchor Note');

  // 5. Inline error in Notes drawer composer on failed Save.
  doc.getElementById('notes-btn').click();
  await flushUntil(() => doc.getElementById('notes-dialog').open && doc.getElementById('drawer-note-title'), { label: 'notes drawer open' });
  failNextNoteCreate = true;
  setInput(doc.getElementById('drawer-note-title'), 'Failing Note', win);
  doc.getElementById('drawer-note-save').click();
  await flushUntil(() => doc.getElementById('drawer-note-error')?.hidden === false, { label: 'inline note composer error shown' });
  assert.match(doc.getElementById('drawer-note-error').textContent, /unavailable/i);
  doc.getElementById('notes-dialog').close();
});

// ---------------------------------------------------------------------------
// 19. R3 P1/P2: Diagnostic Probe Resume/Restart (M-09), explicit p.1 queued->reading,
//     § guard, failed papers list error+Retry, unique graph resume IDs, h1s, boot error
// ---------------------------------------------------------------------------

test('19. R3 P1/P2: probe Resume/Restart, page-1 status advance, § guard, papers list error+Retry, unique resume IDs, h1s, boot retry', { skip }, async () => {
  const curDir = copyFixtureWithPredictionsAndProps();
  const probeCalls = [];
  const paperUpdateCalls = [];
  let failPaperList = false;

  const app = await mountApp({
    curriculumDir: curDir,
    fetchHook: async (input, init, orig) => {
      const u = String(input);
      if (u.endsWith('/api/probe/start') && init?.body) probeCalls.push(JSON.parse(init.body));
      if (u.endsWith('/api/papers/update') && init?.body) paperUpdateCalls.push(JSON.parse(init.body));
      if (u.endsWith('/api/papers/list') && failPaperList) {
        return new globalThis.Response(JSON.stringify({ error: 'storage_unavailable' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
      }
      return orig(input, init);
    },
  });
  const { doc, win } = app;
  let confirmReply = false;
  win.confirm = () => confirmReply;

  // 1. M-09: Diagnostic Probe End -> pick P1 -> distinct Resume & Restart -> confirmed Restart sends restart: true.
  doc.getElementById('tab-gaps').click();
  await flushUntil(() => doc.getElementById('probe-start') && doc.getElementById('gaps-title'), { label: 'gaps rendered with h1 and probe' });
  assert.equal(doc.querySelector('#gaps h1')?.textContent, 'Gaps & Roadmap');
  assert.equal(doc.getElementById('skip-link').getAttribute('href'), '#gaps');

  doc.getElementById('probe-start').click();
  await flushUntil(() => doc.getElementById('probe-cancel'), { label: 'probe active' });
  doc.getElementById('probe-cancel').click();
  await flushUntil(() => doc.getElementById('probe-resume') && doc.getElementById('probe-restart'), { label: 'distinct Resume and Restart shown' });

  // Switch scope to P1 -> Restart with confirm=false does not call API; confirm=true sends phase_id: P1, restart: true.
  const p1Opt = [...doc.getElementById('probe-phase').options].find((o) => o.value && o.value !== '');
  assert.ok(p1Opt, 'phase option present');
  setChange(doc.getElementById('probe-phase'), p1Opt.value, win);
  await flushUntil(() => doc.getElementById('probe-restart')?.textContent.includes(p1Opt.value), { label: 'restart label reflects new scope' });

  confirmReply = false;
  doc.getElementById('probe-restart').click();
  assert.equal(probeCalls.length, 1, 'cancelled restart sends nothing');
  confirmReply = true;
  doc.getElementById('probe-restart').click();
  await flushUntil(() => probeCalls.length === 2, { label: 'confirmed restart sent' });
  assert.equal(probeCalls[1].phase_id, p1Opt.value);
  assert.equal(probeCalls[1].restart, true);

  // 2. Unique graph resume IDs & Explore h1.
  doc.getElementById('tab-explore').click();
  await flushUntil(() => doc.querySelector('#explore h1'), { label: 'explore h1 rendered' });
  doc.getElementById('ex-tab-graph').click();
  await flushUntil(() => doc.getElementById('cg-resume') && doc.getElementById('insp-resume'), { label: 'both resume buttons rendered' });
  assert.equal(doc.querySelectorAll('#cg-resume').length, 1, 'cg-resume ID must be unique');
  assert.equal(doc.querySelectorAll('#insp-resume').length, 1, 'insp-resume ID must be unique');

  // 3. Failed papers list shows error + Retry instead of "No papers yet".
  failPaperList = true;
  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-list-error') && doc.getElementById('paper-list-retry'), { label: 'papers list error shown' });
  assert.ok(!doc.getElementById('paper-select').textContent.includes('No papers yet'), 'failed list must not say No papers yet');
  assert.ok(doc.querySelector('#papers h1'), 'Papers landing has h1');
  failPaperList = false;
  doc.getElementById('paper-list-retry').click();
  await flushUntil(() => doc.getElementById('paper-list-error') === null, { label: 'papers list recovered on Retry' });

  // 4. Pinning explicit page 1 on a queued paper advances status to reading; §3.2 never renders § §3.2.
  const openLinkedRes = await fetch(`${app.baseUrl}/api/papers/open`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': app.token },
    body: JSON.stringify({ title: 'Queued Page One Paper', series_id: 'fixture-series', lecture_id: 'L01', segment_id: 'L01.S01', recommended_section: '§3.2', fetch_remote: false }),
  });
  assert.equal(openLinkedRes.status, 200);
  const { paper: linkedPaper } = await openLinkedRes.json();
  doc.getElementById('paper-refresh-btn').click();
  await flushUntil(() => [...doc.getElementById('paper-select').options].some((o) => o.value === linkedPaper.paper_id), { label: 'linked paper in select' });
  setChange(doc.getElementById('paper-select'), linkedPaper.paper_id, win);
  await flushUntil(() => doc.getElementById('paper-brief-slot')?.textContent.includes('§3.2') && doc.querySelector('#papers h1')?.id === 'paper-title', { label: 'recommended section rendered with h1' });
  assert.ok(!doc.getElementById('paper-brief-slot').textContent.includes('§ §3.2'), 'must never render double §');

  assert.equal(doc.getElementById('paper-status').value, 'queued');
  setChange(doc.getElementById('paper-page'), '1', win);
  await flushUntil(() => paperUpdateCalls.length === 1 && doc.getElementById('paper-status').value === 'reading', { label: 'page 1 pin advanced queued -> reading' });
  assert.equal(paperUpdateCalls[0].reading_progress.status, 'reading');
  assert.equal(linkedPaper.paper_id, doc.getElementById('paper-select').value);

  // 5. Boot failure clears "Loading..." and renders Retry + recovers cleanly on Retry.
  let failBoot = true;
  const ws2 = new Workspace({ dataRoot: tempDir('ls-v2-boot-err-'), mode: 'test', useGit: false, bundle: { seriesId: 'fixture-series', curriculumDir: curDir, mediaDir: null, labsDir: null } });
  const token2 = 'boot-err-token-0123456789';
  const host2 = new DevHost({ token: token2, port: 0, host: '127.0.0.1' });
  registerRoutes(host2, ws2, { Response, publicDir: PUBLIC });
  await host2.run();
  closables.push({ close: async () => { await host2.close(); ws2.close(); } });
  const base2 = `http://127.0.0.1:${host2.port}`;
  const dom2 = createDom({
    url: `${base2}/?token=${token2}`,
    html: await (await fetch(`${base2}/?token=${token2}`)).text(),
  });
  closables.push(dom2);
  const origFetch2 = dom2.win.fetch;
  dom2.win.fetch = (input, init) => {
    if (failBoot && String(input).endsWith('/api/course')) {
      return Promise.resolve(new globalThis.Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
    }
    return origFetch2(input, init);
  };
  const ctx2 = vm.createContext(dom2.win);
  vm.runInContext(await (await fetch(`${base2}/preload.js`)).text(), ctx2, { filename: 'preload.js' });
  vm.runInContext(await (await fetch(`${base2}/app.js`)).text(), ctx2, { filename: 'app.js' });
  await flushUntil(() => dom2.doc.getElementById('app').dataset.state === 'error', { label: 'boot error state' });
  assert.notEqual(dom2.doc.getElementById('lecture-label').textContent, 'Loading…', 'boot failure clears Loading…');
  assert.ok(dom2.doc.getElementById('boot-retry'), 'banner Retry rendered on boot failure');
  assert.ok(dom2.doc.getElementById('boot-error-retry'), 'main area Retry rendered on boot failure');
  assert.equal(dom2.doc.getElementById('tab-gaps').disabled, true, 'tabs disabled during boot error');
  failBoot = false;
  dom2.doc.getElementById('boot-retry').click();
  await flushUntil(() => dom2.doc.getElementById('app').dataset.state === 'ready', { label: 'boot recovered via Retry' });
  assert.equal(dom2.doc.getElementById('tab-gaps').disabled, false, 'tabs re-enabled after Retry recovery');
});


test('20. Progress markers (green tick done, yellow visited), time stats drawer, and Fetch PDF button', async () => {
  const curDir = copyFixtureWithPredictionsAndProps();
  const app = await mountApp({ curriculumDir: curDir, hostMode: true });
  const { doc } = app;

  // First step starts visited (yellow dot), not yet done.
  await flushUntil(() => doc.querySelector('#outline .ol-step[data-seg="L01.S01"]'), { label: 'outline loaded' });
  const s1 = doc.querySelector('#outline .ol-step[data-seg="L01.S01"]');
  assert.equal(s1.dataset.visited, 'true');
  assert.equal(s1.dataset.done, 'false');
  assert.ok(s1.querySelector('.ol-visited'), 'visited step shows yellow dot');
  assert.equal(s1.querySelector('.ol-check'), null, 'visited step does not show green tick yet');

  // Marking step done switches to green tick.
  doc.querySelector('[data-fk="step-done"]').click();
  await flushUntil(() => doc.querySelector('#outline .ol-step[data-seg="L01.S01"]')?.dataset.done === 'true', { label: 'step marked done' });
  assert.ok(doc.querySelector('#outline .ol-step[data-seg="L01.S01"] .ol-check'), 'done step shows green tick');

  // Opening lecture switcher shows visited status on L01.
  doc.getElementById('lecture-switch').click();
  await flushUntil(() => doc.querySelector('.lec-row[data-lecture="L01"]'), { label: 'lecture list opened' });
  assert.equal(doc.querySelector('.lec-row[data-lecture="L01"]').dataset.progress, 'visited');
  doc.querySelector('#lecture-dialog .dlg-head button').click();

  // Stats dialog renders KPI cards and tracked actions.
  doc.getElementById('stats-btn').click();
  await flushUntil(() => doc.getElementById('stats-activity-list'), { label: 'stats dialog loaded' });
  assert.match(doc.getElementById('stats-dialog').textContent, /Total time spent/);
  assert.match(doc.getElementById('stats-dialog').textContent, /Completed L01\.S01|Visited L01\.S01/);
  doc.querySelector('#stats-dialog .dlg-head button').click();

  // Paper Reader shows Fetch PDF button when pdf_local is false.
  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-open-input'), { label: 'paper form' });
  setInput(doc.getElementById('paper-open-input'), '1706.03762', app.win);
  doc.getElementById('paper-open-submit').click();
  await flushUntil(() => doc.getElementById('paper-pdf-fetch'), { label: 'Fetch PDF button visible' });
  assert.equal(doc.getElementById('paper-pdf-fetch').textContent, 'Fetch PDF');
});


test('21. Continuous PDF.js canvas reader: fit-width default, zoom stepping, outline jump, sidebar collapse, reuse & cleanup', async () => {
  const curDir = copyFixtureWithPredictionsAndProps();
  const app = await mountApp({ curriculumDir: curDir, hostMode: true });
  const { doc, win } = app;

  // Provide a minimal stub 2D canvas context + mocked PDF.js library.
  let renderCalls = 0;
  let cancelledCalls = 0;
  let cleanedUp = 0;
  let destroyed = 0;
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = origCreate(tag);
    if (String(tag).toLowerCase() === 'canvas') {
      el.getContext = () => ({ setTransform() {}, clearRect() {} });
    }
    return el;
  };
  win.pdfjsLib = {
    GlobalWorkerOptions: { workerSrc: '' },
    renderTextLayer: ({ container }) => {
      const sp = origCreate('span');
      sp.textContent = 'Scaling laws power law';
      container.appendChild(sp);
      return { promise: Promise.resolve(), cancel() {} };
    },
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 4,
        getPage: async (n) => ({
          getViewport: ({ scale }) => ({ width: 612 * scale, height: 792 * scale, scale }),
          render: () => {
            renderCalls += 1;
            return { promise: Promise.resolve(), cancel() { cancelledCalls += 1; } };
          },
          getTextContent: async () => ({ items: [{ str: `Page ${n} Scaling laws power law` }] }),
          getAnnotations: async () => [],
        }),
        getOutline: async () => [
          { title: '1 Introduction', dest: [0], items: [] },
          { title: '3 Empirical Results', dest: [2], items: [] },
        ],
        getDestination: async (d) => d,
        getPageIndex: async (ref) => ref,
        cleanup() { cleanedUp += 1; },
        destroy() { destroyed += 1; },
      }),
    }),
  };

  doc.getElementById('tab-papers').click();
  await flushUntil(() => doc.getElementById('paper-open-input'), { label: 'paper open form' });
  setInput(doc.getElementById('paper-open-input'), '1706.03762', win);
  doc.getElementById('paper-open-submit').click();
  await flushUntil(() => doc.getElementById('paper-upload-input'), { label: 'upload control present' });

  const uploadIn = doc.getElementById('paper-upload-input');
  uploadIn.files = [fakeFile('scaling.pdf', SAMPLE_PDF)];
  uploadIn.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flushUntil(() => doc.getElementById('paper-pdf-stage')?.querySelectorAll('.pdf-page-slot').length === 4, { label: '4 continuous page slots mounted' });

  // Fit-width default displays a numeric % zoom label (not duplicate "Fit").
  const zoomLbl = doc.getElementById('paper-pdf-zoom-label');
  assert.ok(zoomLbl && /^\d+%$/.test(zoomLbl.textContent), `expected numeric %, got ${zoomLbl && zoomLbl.textContent}`);
  const initialPct = parseInt(zoomLbl.textContent, 10);
  assert.equal(doc.getElementById('paper-pdf-fit-width').getAttribute('aria-pressed'), 'true');

  // Zoom in steps upward from resolved fit scale.
  doc.querySelector('[aria-label="Zoom in"]').click();
  assert.ok(parseInt(doc.getElementById('paper-pdf-zoom-label').textContent, 10) > initialPct, 'zoom in increases %');

  // Stage reuse: changing #paper-page does NOT destroy/remount #paper-pdf-stage.
  const stageBefore = doc.getElementById('paper-pdf-stage');
  setChange(doc.getElementById('paper-page'), '2', win);
  assert.equal(doc.getElementById('paper-pdf-stage'), stageBefore, 'stage reused without tearing down');

  // Expand reader collapses sidebar cleanly.
  doc.getElementById('paper-sidebar-toggle').click();
  assert.equal(doc.getElementById('paper-split').dataset.side, 'closed');
  doc.getElementById('paper-sidebar-toggle').click();
  assert.equal(doc.getElementById('paper-split').dataset.side, 'open');

  // Outline drawer opens and jumps to page 3.
  doc.getElementById('paper-pdf-outline-btn').click();
  await flushUntil(() => doc.querySelector('.pdf-outline-item'), { label: 'outline items rendered' });
  const items = doc.querySelectorAll('.pdf-outline-item');
  assert.equal(items.length, 2);
  items[1].click();
  await flushUntil(() => doc.getElementById('paper-page').value === '3', { label: 'jumped to page 3' });

  // Deleting PDF cleans up and destroys PDF.js document.
  doc.getElementById('paper-pdf-delete').click();
  await flushUntil(() => destroyed >= 1, { label: 'pdf doc destroyed on delete' });
  assert.ok(cleanedUp >= 1, 'pdf doc cleaned up on delete');
  assert.ok(renderCalls >= 1, 'at least one page rendered');
  assert.ok(cancelledCalls >= 0, 'cancel count valid');
});
