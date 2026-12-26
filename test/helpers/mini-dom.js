// Just enough DOM to run the page plugins under node: an HTML-subset parser,
// class/attribute/descendant selectors, bubbling events. Not a general DOM.
const vm = require('vm');
const fs = require('fs');
const path = require('path');

const VOID = new Set(['img', 'input', 'br']);
class Ev { constructor(type, init) { Object.assign(this, init); this.type = type; } preventDefault() {} stopPropagation() { this.stopped = true; } }

function parseCompound(s) {
  const m = { tag: (s.match(/^[a-z0-9]+/i) || [''])[0].toLowerCase(), cls: [], attrs: [] };
  for (const [, c] of s.replace(/\[[^\]]*\]/g, '').matchAll(/\.([\w-]+)/g)) m.cls.push(c);
  for (const [, k, op, v] of s.matchAll(/\[([\w-]+)(\*?=)?"?([^\]"]*)"?\]/g)) m.attrs.push([k, op, v]);
  return m;
}
const matchOne = (el, m) => (!m.tag || el.tag === m.tag) && m.cls.every((c) => el.classList.contains(c))
  && m.attrs.every(([k, op, v]) => { const a = el.getAttribute(k); return a !== null && (!op || (op === '=' ? a === v : a.includes(v))); });
function matches(el, sel) {
  return sel.split(',').some((part) => {
    const chain = part.trim().split(/\s+(?![^[]*\])/).map(parseCompound);
    if (!matchOne(el, chain.pop())) return false;
    for (let p = el.parentElement; chain.length && p; p = p.parentElement) if (matchOne(p, chain.at(-1))) chain.pop();
    return !chain.length;
  });
}

class El {
  constructor(tag) {
    this.tag = tag; this.childNodes = []; this.parentElement = null; this.attrs = {}; this.on = {}; this.style = {}; this.scrollHeight = 0; this.value = '';
    const el = this;
    this.classList = {
      list: () => el.className.split(/\s+/).filter(Boolean),
      contains: (c) => el.classList.list().includes(c),
      add: (...c) => { el.className = [...new Set([...el.classList.list(), ...c])].join(' '); },
      remove: (...c) => { el.className = el.classList.list().filter((x) => !c.includes(x)).join(' '); },
      toggle: (c, on) => { el.classList[(on === undefined ? !el.classList.contains(c) : on) ? 'add' : 'remove'](c); },
    };
  }
  get className() { return this.attrs.class || ''; } set className(v) { this.attrs.class = v; }
  get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = v; }
  get dataset() { return new Proxy(this, { get: (t, k) => t.attrs['data-' + k] }); }
  get children() { return this.childNodes.filter((n) => n instanceof El); }
  get isConnected() { let e = this; while (e.parentElement) e = e.parentElement; return !!e.isRoot; }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  appendChild(n) { if (n.remove) n.remove(); n.parentElement = this; this.childNodes.push(n); return n; }
  remove() { const p = this.parentElement; if (p) { p.childNodes = p.childNodes.filter((n) => n !== this); this.parentElement = null; } }
  contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
  get textContent() { return this.childNodes.map((n) => (n instanceof El ? n.textContent : n.text)).join(''); }
  set textContent(v) { this.innerHTML = ''; this.childNodes = [{ text: String(v) }]; }
  set innerHTML(html) {
    this.children.forEach((c) => { c.parentElement = null; }); this.childNodes = [];
    let cur = this;
    for (const [, style, close, tag, attrs, text] of String(html).matchAll(/(<style>[\s\S]*?<\/style>)|<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/gi)) {
      if (style) continue;
      if (text) { cur.childNodes.push({ text: text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&') }); continue; }
      if (close) { cur = cur.parentElement; continue; }
      const el = new El(tag.toLowerCase());
      for (const [, k, v] of attrs.matchAll(/([\w-]+)="([^"]*)"/g)) el.attrs[k] = v;
      cur.appendChild(el);
      if (!VOID.has(el.tag)) cur = el;
    }
  }
  querySelectorAll(sel) { return this.children.flatMap((c) => [...(matches(c, sel) ? [c] : []), ...c.querySelectorAll(sel)]); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(t, f) { (this.on[t] = this.on[t] || []).push(f); }
  dispatchEvent(ev) { for (let e = this; e && !ev.stopped; e = e.parentElement) (e.on[ev.type] || []).forEach((f) => f.call(e, ev)); return true; }
  click() { this.dispatchEvent(new Ev('click')); }
  focus() {}
  attachShadow() { this.shadowRoot = new El('#shadow'); return this.shadowRoot; }
}

// Loads a plugin into a fresh page. Returns { window, document, root } where
// root is the plugin's shadow root.
function loadPlugin(name, hostId, { globals = {}, storage = {}, body = '' } = {}) {
  const documentElement = new El('html'); documentElement.isRoot = true;
  const bodyEl = documentElement.appendChild(new El('body')); bodyEl.innerHTML = body;
  const store = { ...storage };
  const window = {
    ...globals, console, Promise, Event: Ev, CustomEvent: Ev, MouseEvent: Ev,
    setTimeout: () => 0, setInterval: () => 0,
    crypto: { randomUUID: () => require('crypto').randomUUID() },
    MutationObserver: class { observe() {} },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    document: {
      documentElement, body: bodyEl, createElement: (t) => new El(t), createTextNode: (text) => ({ text }),
      querySelector: (s) => documentElement.querySelector(s), querySelectorAll: (s) => documentElement.querySelectorAll(s),
    },
    addEventListener() {}, dispatchEvent() {},
  };
  window.window = window;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', '..', 'plugins', name), 'utf8'), window, { filename: name });
  const root = documentElement.children.find((c) => c.id === hostId).shadowRoot;
  return { window, document: window.document, root, store };
}

module.exports = { loadPlugin, Ev };
