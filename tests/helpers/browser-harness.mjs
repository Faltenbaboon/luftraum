import vm from 'node:vm';

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
  'line', 'circle', 'ellipse', 'path', 'rect', 'polygon', 'polyline'
]);

function decodeEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseAttributes(rawAttrs) {
  const attrs = new Map();
  const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attrRe.exec(rawAttrs)) !== null) {
    const name = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    attrs.set(name, decodeEntities(val));
  }
  return attrs;
}

class MockClassList {
  constructor(el) {
    this.el = el;
  }

  _tokens() {
    return String(this.el.className || '').trim().split(/\s+/).filter(Boolean);
  }

  _save(tokens) {
    this.el.className = tokens.join(' ');
  }

  add(...names) {
    const tokens = new Set(this._tokens());
    for (const n of names) {
      if (n) tokens.add(n);
    }
    this._save([...tokens]);
  }

  remove(...names) {
    const removeSet = new Set(names);
    this._save(this._tokens().filter((t) => !removeSet.has(t)));
  }

  contains(name) {
    return this._tokens().includes(name);
  }

  toggle(name, force) {
    if (force === true) {
      this.add(name);
      return true;
    }
    if (force === false) {
      this.remove(name);
      return false;
    }
    if (this.contains(name)) {
      this.remove(name);
      return false;
    }
    this.add(name);
    return true;
  }
}

function matchesSimpleSelector(el, selector) {
  const trimmed = selector.trim();
  if (!trimmed) return false;

  if (trimmed.startsWith('#')) {
    return el.id === trimmed.slice(1);
  }
  if (trimmed.startsWith('.')) {
    return el.classList.contains(trimmed.slice(1));
  }

  let rest = trimmed;
  let wantChecked = false;
  if (rest.endsWith(':checked')) {
    wantChecked = true;
    rest = rest.slice(0, -':checked'.length);
  }

  const attrChecks = [];
  const attrPartRe = /\[([^\]=]+)(?:="([^"]*)"|='([^']*)'|=([^\]]+))?\]/g;
  let tagPart = rest.replace(attrPartRe, (_m, k, v1, v2, v3) => {
    attrChecks.push({ key: k.toLowerCase(), val: v1 ?? v2 ?? v3 ?? null });
    return '';
  }).trim().toLowerCase();

  if (tagPart && el.tagName.toLowerCase() !== tagPart) {
    return false;
  }

  for (const { key, val } of attrChecks) {
    if (!el.hasAttribute(key)) return false;
    if (val !== null && el.getAttribute(key) !== val) return false;
  }

  if (wantChecked && !el.checked) {
    return false;
  }

  return true;
}

class MockElement {
  constructor(tagName, attrs = new Map()) {
    this.tagName = tagName.toUpperCase();
    this._attrs = new Map(attrs);
    this._listeners = new Map();
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.className = this._attrs.get('class') || '';
    this.classList = new MockClassList(this);
    this.id = this._attrs.get('id') || '';
    this.hidden = this._attrs.has('hidden');
    this.textContent = '';
    this.value = this._attrs.get('value') || '';
    this.checked = this._attrs.has('checked');
    this.open = false;
    this.returnValue = '';
    this.complete = false;
    this.naturalWidth = 0;
    this.offsetWidth = 0;
    this.dataset = {};

    for (const [k, v] of this._attrs.entries()) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
        this.dataset[camel] = v;
      }
    }
  }

  get src() {
    return this._attrs.get('src') || '';
  }

  set src(v) {
    this.setAttribute('src', String(v));
  }

  get href() {
    return this._attrs.get('href') || '';
  }

  set href(v) {
    this.setAttribute('href', String(v));
  }

  get content() {
    return this._attrs.get('content') || '';
  }

  set content(v) {
    this.setAttribute('content', String(v));
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes) {
    this.children = [];
    for (const n of nodes) {
      if (n instanceof MockElement) {
        this.appendChild(n);
      }
    }
  }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const val = String(value);
    this._attrs.set(key, val);
    if (key === 'id') this.id = val;
    if (key === 'class') this.className = val;
    if (key === 'hidden') this.hidden = true;
    if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
      this.dataset[camel] = val;
    }
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === 'class') return this.className;
    if (key === 'id') return this.id;
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  hasAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === 'hidden') return this.hidden;
    return this._attrs.has(key);
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    this._attrs.delete(key);
    if (key === 'hidden') this.hidden = false;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) {
      this._listeners.set(type, new Set());
    }
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  dispatchEvent(event) {
    const evt = event || { type: 'event' };
    if (!evt.target) evt.target = this;
    if (typeof evt.preventDefault !== 'function') {
      evt.preventDefault = () => { evt.defaultPrevented = true; };
    }
    if (typeof evt.stopPropagation !== 'function') {
      evt.stopPropagation = () => { evt.propagationStopped = true; };
    }
    const listeners = this._listeners.get(evt.type);
    if (listeners) {
      for (const fn of listeners) {
        fn.call(this, evt);
      }
    }
    return !evt.defaultPrevented;
  }

  closest(selectorList) {
    const parts = String(selectorList).split(',').map((s) => s.trim()).filter(Boolean);
    let cur = this;
    while (cur) {
      for (const part of parts) {
        if (matchesSimpleSelector(cur, part)) return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selectorList) {
    const parts = String(selectorList).split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        for (const part of parts) {
          if (matchesSimpleSelector(child, part)) {
            out.push(child);
            break;
          }
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selectorList) {
    return this.querySelectorAll(selectorList)[0] || null;
  }

  showModal() {
    this.open = true;
  }

  close(val = '') {
    this.open = false;
    this.returnValue = val;
    this.dispatchEvent({ type: 'close' });
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 };
  }

  focus() {}
}

function buildDomTreeFromHtml(html) {
  const root = new MockElement('html');
  const stack = [root];
  const byId = new Map();

  const tagRe = /<!--[\s\S]*?-->|<\/?([A-Za-z][A-Za-z0-9-]*)([^>]*?)>/g;
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    if (match[0].startsWith('<!--')) continue;
    const isClosing = match[0].startsWith('</');
    const tagName = match[1].toLowerCase();

    if (isClosing) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tagName.toLowerCase() === tagName) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    if (tagName === 'html') continue;
    const rawAttrs = match[2] || '';
    const selfClosing = rawAttrs.trim().endsWith('/') || VOID_TAGS.has(tagName);
    const attrs = parseAttributes(rawAttrs);
    const el = new MockElement(tagName, attrs);
    if (el.id) {
      byId.set(el.id, el);
    }
    stack[stack.length - 1].appendChild(el);
    if (!selfClosing) {
      stack.push(el);
    }
  }

  return { root, byId };
}

class MemoryStorage {
  constructor(initial = {}) {
    this._map = new Map(Object.entries(initial));
  }

  get length() {
    return this._map.size;
  }

  key(index) {
    return [...this._map.keys()][index] ?? null;
  }

  getItem(key) {
    const k = String(key);
    return this._map.has(k) ? this._map.get(k) : null;
  }

  setItem(key, value) {
    this._map.set(String(key), String(value));
  }

  removeItem(key) {
    this._map.delete(String(key));
  }

  clear() {
    this._map.clear();
  }
}

const CORS_SAFELISTED_HEADERS = new Set([
  'accept',
  'accept-language',
  'content-language',
  'content-type'
]);

function normalizeHeadersObject(headersInit) {
  const h = new Headers(headersInit || undefined);
  const out = {};
  for (const [k, v] of h.entries()) {
    out[k.toLowerCase()] = v;
  }
  return out;
}

export function createBrowserHarness({
  html,
  appCode,
  pageUrl,
  initialStorage = {},
  externalMocks = null,
  interceptFetch = null,
  navigatorOverrides = null
}) {
  const parsedPageUrl = new URL(pageUrl);
  const pageOrigin = parsedPageUrl.origin;
  const { root, byId } = buildDomTreeFromHtml(html);

  const localStorage = new MemoryStorage(initialStorage);
  const fetchLog = [];
  const runtimeErrors = [];
  const pendingFetches = new Set();

  let nextTimerId = 1;
  const intervals = [];
  const timeouts = [];
  const activeTimeouts = new Set();
  const docListeners = new Map();
  const winListeners = new Map();

  function trackedSetTimeout(fn, delay = 0, ...args) {
    const id = nextTimerId++;
    const delayMs = Math.max(0, Number(delay) || 0);
    const handle = globalThis.setTimeout(() => {
      activeTimeouts.delete(record);
      if (!record.cleared) {
        record.fired = true;
        fn(...args);
      }
    }, delayMs);
    if (typeof handle.unref === 'function') handle.unref();
    const record = { id, fn, delay: delayMs, args, handle, cleared: false, fired: false };
    activeTimeouts.add(record);
    timeouts.push(record);
    return id;
  }

  function trackedClearTimeout(id) {
    for (const rec of activeTimeouts) {
      if (rec.id === id) {
        rec.cleared = true;
        globalThis.clearTimeout(rec.handle);
        activeTimeouts.delete(rec);
        break;
      }
    }
  }

  function trackedSetInterval(fn, delay = 0, ...args) {
    const id = nextTimerId++;
    const entry = { id, fn, delay: Number(delay), args, cleared: false };
    intervals.push(entry);
    return id;
  }

  function trackedClearInterval(id) {
    const entry = intervals.find((i) => i.id === id);
    if (entry) entry.cleared = true;
  }

  const trackedAbortSignal = {
    timeout(ms) {
      const controller = new AbortController();
      trackedSetTimeout(() => {
        controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      }, ms);
      return controller.signal;
    },
    any: AbortSignal.any?.bind(AbortSignal),
    abort: AbortSignal.abort?.bind(AbortSignal)
  };

  async function corsEnforcingFetch(input, init = {}) {
    const reqUrl = new URL(typeof input === 'string' ? input : input.url, pageUrl);
    const method = (init.method || 'GET').toUpperCase();
    const reqHeaders = normalizeHeadersObject(init.headers);

    const logEntry = {
      url: reqUrl.toString(),
      method,
      originHeaderSent: null,
      status: null,
      acao: null,
      corsOk: null,
      stubbed: false,
      error: null
    };
    fetchLog.push(logEntry);

    const exec = async () => {
      // 1. Optional test-level interceptor (e.g., for testing default 127.0.0.1:8787 fallback)
      if (typeof interceptFetch === 'function') {
        const intercepted = await interceptFetch(reqUrl.toString(), init, logEntry);
        if (intercepted) {
          logEntry.status = intercepted.status;
          logEntry.stubbed = true;
          return intercepted;
        }
      }

      // 2. Offline stub for external enrichment hosts (api.adsbdb.com / api.planespotters.net)
      if (
        reqUrl.hostname === 'api.adsbdb.com' ||
        reqUrl.hostname === 'api.planespotters.net'
      ) {
        logEntry.stubbed = true;
        if (typeof externalMocks === 'function') {
          const mockRes = await externalMocks(reqUrl, init);
          if (mockRes instanceof Response) {
            logEntry.status = mockRes.status;
            logEntry.corsOk = true;
            return mockRes;
          }
        }
        logEntry.status = 404;
        logEntry.corsOk = true;
        return new Response(JSON.stringify({ error: 'Not mocked' }), {
          status: 404,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
          }
        });
      }

      const isCrossOrigin = reqUrl.origin !== pageOrigin;

      if (isCrossOrigin) {
        logEntry.originHeaderSent = pageOrigin;

        const nonSafelistedHeaders = Object.keys(reqHeaders).filter(
          (k) => !CORS_SAFELISTED_HEADERS.has(k)
        );
        const needsPreflight =
          (method !== 'GET' && method !== 'HEAD' && method !== 'POST') ||
          nonSafelistedHeaders.length > 0;

        if (needsPreflight) {
          const preflightHeaders = {
            Origin: pageOrigin,
            'Access-Control-Request-Method': method
          };
          if (nonSafelistedHeaders.length > 0) {
            preflightHeaders['Access-Control-Request-Headers'] = nonSafelistedHeaders.join(', ');
          }
          const preflightRes = await globalThis.fetch(reqUrl.toString(), {
            method: 'OPTIONS',
            headers: preflightHeaders
          });
          const preflightAcao = preflightRes.headers.get('access-control-allow-origin');
          if (!preflightRes.ok || preflightAcao !== pageOrigin) {
            logEntry.status = preflightRes.status;
            logEntry.acao = preflightAcao;
            logEntry.corsOk = false;
            logEntry.error = `CORS preflight rejected (${preflightRes.status}, ACAO=${preflightAcao})`;
            throw new TypeError(logEntry.error);
          }
        }
      }

      const forwardHeaders = { ...reqHeaders };
      if (isCrossOrigin) {
        forwardHeaders.origin = pageOrigin;
      }

      const res = await globalThis.fetch(reqUrl.toString(), {
        method,
        headers: forwardHeaders,
        signal: init.signal
      });

      logEntry.status = res.status;

      if (isCrossOrigin) {
        const acao = res.headers.get('access-control-allow-origin');
        logEntry.acao = acao;
        if (acao !== pageOrigin) {
          logEntry.corsOk = false;
          logEntry.error = `CORS blocked response: ACAO=${acao} expected=${pageOrigin}`;
          // Drain body to avoid socket leak
          await res.arrayBuffer().catch(() => {});
          throw new TypeError(logEntry.error);
        }
        logEntry.corsOk = true;
      } else {
        logEntry.corsOk = true;
      }

      return res;
    };

    const p = exec().catch((err) => {
      if (!logEntry.error) logEntry.error = err?.message || String(err);
      throw err;
    });
    const cleanup = () => {
      pendingFetches.delete(p);
    };
    pendingFetches.add(p);
    p.then(cleanup, cleanup);
    return p;
  }

  const documentObj = {
    documentElement: root,
    visibilityState: 'visible',
    getElementById(id) {
      return byId.get(id) || null;
    },
    querySelector(selector) {
      return root.querySelector(selector);
    },
    querySelectorAll(selector) {
      return root.querySelectorAll(selector);
    },
    createElement(tag) {
      return new MockElement(tag);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const evt = event || { type: 'event' };
      const listeners = docListeners.get(evt.type);
      if (listeners) {
        for (const fn of listeners) fn.call(documentObj, evt);
      }
      return true;
    }
  };

  function HTMLButtonElement() {}
  function HTMLDialogElement() {}
  function HTMLInputElement() {}

  const windowObj = {
    location: {
      href: parsedPageUrl.href,
      origin: parsedPageUrl.origin,
      protocol: parsedPageUrl.protocol,
      host: parsedPageUrl.host,
      hostname: parsedPageUrl.hostname,
      port: parsedPageUrl.port,
      pathname: parsedPageUrl.pathname,
      search: parsedPageUrl.search,
      hash: parsedPageUrl.hash,
      reload() {}
    },
    matchMedia(query) {
      return {
        matches: false,
        media: query,
        addEventListener() {},
        removeEventListener() {}
      };
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const evt = event || { type: 'event' };
      const listeners = winListeners.get(evt.type);
      if (listeners) {
        for (const fn of listeners) fn.call(windowObj, evt);
      }
      return true;
    },
    localStorage,
    document: documentObj,
    navigator: { language: 'de-AT', ...(navigatorOverrides || {}) },
    fetch: corsEnforcingFetch,
    URL,
    URLSearchParams,
    Headers,
    Request,
    Response,
    AbortController,
    AbortSignal: trackedAbortSignal,
    DOMException,
    Intl,
    structuredClone,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    HTMLButtonElement,
    HTMLDialogElement,
    HTMLInputElement,
    console
  };

  windowObj.window = windowObj;
  windowObj.self = windowObj;
  windowObj.globalThis = windowObj;

  const context = vm.createContext(windowObj);

  try {
    vm.runInContext(appCode, context, { filename: 'app.js' });
  } catch (err) {
    runtimeErrors.push(err);
    throw err;
  }

  async function flushAsync() {
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      if (pendingFetches.size === 0) break;
      await Promise.allSettled([...pendingFetches]);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }

  async function triggerInterval(delayMs) {
    const matches = intervals.filter((i) => !i.cleared && i.delay === delayMs);
    for (const entry of matches) {
      await entry.fn(...entry.args);
    }
    await flushAsync();
  }

  async function triggerTimeout(delayMs) {
    const matches = timeouts.filter((t) => !t.cleared && !t.fired && t.delay === delayMs);
    for (const entry of matches) {
      entry.fired = true;
      entry.cleared = true;
      globalThis.clearTimeout(entry.handle);
      activeTimeouts.delete(entry);
      await entry.fn(...entry.args);
    }
    await flushAsync();
  }

  async function triggerNextPollTimeout() {
    const candidates = timeouts.filter((t) => !t.cleared && !t.fired && t.delay >= 12000 && t.delay <= 600000);
    const target = candidates[candidates.length - 1];
    if (!target) {
      throw new Error('No pending poll timeout found');
    }
    target.fired = true;
    target.cleared = true;
    globalThis.clearTimeout(target.handle);
    activeTimeouts.delete(target);
    await target.fn(...target.args);
    await flushAsync();
    return target.delay;
  }

  function destroy() {
    for (const entry of intervals) {
      entry.cleared = true;
    }
    for (const rec of [...activeTimeouts]) {
      rec.cleared = true;
      globalThis.clearTimeout(rec.handle);
      activeTimeouts.delete(rec);
    }
  }

  return {
    window: windowObj,
    document: documentObj,
    localStorage,
    intervals,
    timeouts,
    fetchLog,
    runtimeErrors,
    getElementById: (id) => documentObj.getElementById(id),
    flushAsync,
    triggerInterval,
    triggerTimeout,
    triggerNextPollTimeout,
    destroy
  };
}

export function createServiceWorkerHarness({
  swCode,
  origin = 'http://localhost:8080',
  fetchImpl = null
}) {
  const listeners = new Map();
  const cacheStore = new Map();

  const cachesApi = {
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name);
      return {
        async put(req, res) {
          const key = typeof req === 'string' ? req : req.url;
          bucket.set(key, res);
        },
        async addAll(urls) {
          for (const u of urls) {
            bucket.set(new URL(u, origin).href, new Response('cached', { status: 200 }));
          }
        },
        async match(req) {
          const key = typeof req === 'string' ? req : req.url;
          return bucket.get(key) || undefined;
        }
      };
    },
    async keys() {
      return [...cacheStore.keys()];
    },
    async delete(name) {
      return cacheStore.delete(name);
    },
    async match(req) {
      const key = typeof req === 'string' ? req : req.url;
      for (const bucket of cacheStore.values()) {
        if (bucket.has(key)) return bucket.get(key);
      }
      return undefined;
    }
  };

  const selfObj = {
    location: new URL(origin),
    clients: {
      claim: async () => {}
    },
    skipWaiting: async () => {},
    addEventListener(type, fn) {
      listeners.set(type, fn);
    }
  };

  const swFetch = fetchImpl || (async (req) => {
    const u = typeof req === 'string' ? req : req.url;
    return new Response(`live:${u}`, { status: 200 });
  });

  const swContext = vm.createContext({
    self: selfObj,
    caches: cachesApi,
    fetch: swFetch,
    URL,
    Response,
    Request,
    Headers,
    Promise,
    Set,
    console
  });

  vm.runInContext(swCode, swContext, { filename: 'sw.js' });

  async function dispatchFetch(url, method = 'GET') {
    const handler = listeners.get('fetch');
    if (!handler) throw new Error('ServiceWorker did not register a fetch listener');
    let respondPromise = null;
    const event = {
      request: { url, method },
      respondWith(p) {
        respondPromise = Promise.resolve(p);
      }
    };
    handler(event);
    return {
      intercepted: respondPromise !== null,
      response: respondPromise ? await respondPromise : null
    };
  }

  return {
    cacheStore,
    dispatchFetch
  };
}
