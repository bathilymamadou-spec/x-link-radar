"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { makeI18n } = require("./i18n-mock.cjs");

const EXT_ROOT = path.resolve(__dirname, "../extension");
const MATCHER_SRC = fs.readFileSync(path.join(EXT_ROOT, "src/lib/matcher.js"), "utf8");
const GRAPHQL_SRC = fs.readFileSync(path.join(EXT_ROOT, "src/lib/graphql-parser.js"), "utf8");
const CONTENT_SRC = fs.readFileSync(path.join(EXT_ROOT, "src/content.js"), "utf8");
const MAIN_HOOK_SRC = fs.readFileSync(path.join(EXT_ROOT, "src/main-hook.js"), "utf8");

const SEARCH_URL =
  "https://x.com/search?q=https%3A%2F%2Ftestflight.apple.com%2Fjoin%2F&src=typed_query&f=live";

function matchesSimpleSelector(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  const s = sel.trim();
  if (!s) return false;
  if (s === "*") return true;

  let rest = s;
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (String(el.tagName || "").toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest[0] === "#") {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.getAttribute("id") !== m[1]) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest[0] === ".") {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest[0] === "[") {
      const end = rest.indexOf("]");
      if (end === -1) return false;
      const inside = rest.slice(1, end).trim();
      rest = rest.slice(end + 1);
      const eqMatch = inside.match(/^([a-zA-Z0-9_-]+)\s*(\^=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))$/);
      if (eqMatch) {
        const attrName = eqMatch[1];
        const op = eqMatch[2];
        const expected = eqMatch[3] ?? eqMatch[4] ?? eqMatch[5] ?? "";
        const actual = el.getAttribute(attrName);
        if (actual === null) return false;
        if (op === "=" && actual !== expected) return false;
        if (op === "^=" && !actual.startsWith(expected)) return false;
      } else {
        const actual = el.getAttribute(inside);
        if (actual === null) return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

function matchesComplexSelector(el, sel) {
  const parts = sel.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && cur.nodeType === 1 && !matchesSimpleSelector(cur, parts[i])) {
      cur = cur.parentElement;
    }
    if (!cur || cur.nodeType !== 1) return false;
    cur = cur.parentElement;
  }
  return true;
}

function matchesSelectorList(el, selectorList) {
  return selectorList
    .split(",")
    .map((part) => part.trim())
    .some((part) => matchesComplexSelector(el, part));
}

function createDomStub() {
  const shadowRoots = new WeakMap();

  class FakeClassList {
    constructor(el) {
      this._el = el;
    }
    _set() {
      const raw = this._el.getAttribute("class") || "";
      return new Set(raw.split(/\s+/).filter(Boolean));
    }
    _save(set) {
      this._el.setAttribute("class", Array.from(set).join(" "));
    }
    add(...names) {
      const s = this._set();
      for (const n of names) if (n) s.add(n);
      this._save(s);
    }
    remove(...names) {
      const s = this._set();
      for (const n of names) s.delete(n);
      this._save(s);
    }
    toggle(name, force) {
      const s = this._set();
      const shouldHave = force === undefined ? !s.has(name) : Boolean(force);
      if (shouldHave) s.add(name);
      else s.delete(name);
      this._save(s);
      return shouldHave;
    }
    contains(name) {
      return this._set().has(name);
    }
  }

  class FakeNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentElement = null;
      this.childNodes = [];
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement || cur === doc) return true;
        if (cur._isShadowRoot) return Boolean(cur._host && cur._host.isConnected);
        cur = cur.parentElement;
      }
      return false;
    }
  }

  class FakeText extends FakeNode {
    constructor(text) {
      super(3);
      this.nodeValue = String(text);
    }
    get textContent() {
      return this.nodeValue;
    }
    set textContent(v) {
      this.nodeValue = String(v);
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName) {
      super(1);
      this.tagName = String(tagName || "DIV").toUpperCase();
      this._attrs = new Map();
      this._listeners = new Map();
      this.style = { display: "", backgroundColor: "rgb(255, 255, 255)" };
      this.classList = new FakeClassList(this);
      this.clickedCount = 0;
    }
    get id() {
      return this.getAttribute("id") || "";
    }
    set id(v) {
      this.setAttribute("id", String(v));
    }
    get className() {
      return this.getAttribute("class") || "";
    }
    set className(v) {
      this.setAttribute("class", String(v));
    }
    get textContent() {
      return this.childNodes.map((n) => n.textContent || "").join("");
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== null && v !== undefined && String(v) !== "") {
        this.appendChild(new FakeText(String(v)));
      }
    }
    getAttribute(name) {
      const k = String(name).toLowerCase();
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    setAttribute(name, value) {
      this._attrs.set(String(name).toLowerCase(), String(value));
    }
    appendChild(child) {
      if (child === null || child === undefined) return child;
      const node = typeof child === "string" ? new FakeText(child) : child;
      if (node.parentElement && node.parentElement.childNodes) {
        const idx = node.parentElement.childNodes.indexOf(node);
        if (idx >= 0) node.parentElement.childNodes.splice(idx, 1);
      }
      node.parentElement = this;
      this.childNodes.push(node);
      return node;
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }
    replaceChildren(...nodes) {
      for (const child of this.childNodes) child.parentElement = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(selectorList) {
      return matchesSelectorList(this, selectorList);
    }
    closest(selectorList) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelectorList(cur, selectorList)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selectorList) {
      const out = [];
      const visit = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (matchesSelectorList(child, selectorList)) out.push(child);
            visit(child);
          }
        }
      };
      visit(this);
      return out;
    }
    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(event) {
      const ev = {
        type: event.type,
        isTrusted: event.isTrusted !== undefined ? Boolean(event.isTrusted) : true,
        button: event.button !== undefined ? event.button : 0,
        target: this,
      };
      const list = this._listeners.get(ev.type) || [];
      for (const fn of list) fn.call(this, ev);
      return true;
    }
    click() {
      this.clickedCount++;
      this.dispatchEvent({ type: "click", isTrusted: true });
    }
    attachShadow() {
      const sr = new FakeElement("#shadow-root");
      sr._isShadowRoot = true;
      sr._host = this;
      shadowRoots.set(this, sr);
      return sr;
    }
  }

  const docEl = new FakeElement("html");
  const head = new FakeElement("head");
  const body = new FakeElement("body");
  docEl.append(head, body);

  const docListeners = new Map();
  const doc = {
    nodeType: 9,
    readyState: "complete",
    documentElement: docEl,
    body,
    head,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
    querySelector: (sel) => docEl.querySelector(sel),
    querySelectorAll: (sel) => docEl.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent: (ev) => {
      const list = docListeners.get(ev.type) || [];
      for (const fn of list) fn(ev);
    },
  };

  function h(tag, attrs = {}, ...children) {
    const el = new FakeElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v !== null && v !== undefined && v !== false) {
        el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const c of children) {
      if (c !== null && c !== undefined && c !== false) {
        el.appendChild(typeof c === "string" ? new FakeText(c) : c);
      }
    }
    return el;
  }

  return { doc, body, h, FakeText, FakeElement, shadowRoots };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function createContentHarness({
  url = SEARCH_URL,
  readyState = "complete",
  initialState = null,
  onMessage = null,
} = {}) {
  const dom = createDomStub();
  dom.doc.readyState = readyState;

  let clock = Date.parse("2026-12-25T00:00:00Z");
  let nextTimerId = 1;
  const timers = new Map();
  const sentMessages = [];
  const postedMessages = [];
  const runtimeListeners = [];
  const windowListeners = new Map();
  const reloadCalls = [];
  let mutationCallback = null;
  const observerLog = { observeCalls: [], disconnectCount: 0, connected: false, target: null };

  const parsedLocation = new URL(url);
  const location = {
    get href() {
      return parsedLocation.href;
    },
    set href(v) {
      const next = new URL(v, parsedLocation.href);
      parsedLocation.href = next.href;
    },
    get origin() {
      return parsedLocation.origin;
    },
    get pathname() {
      return parsedLocation.pathname;
    },
    get search() {
      return parsedLocation.search;
    },
    reload() {
      reloadCalls.push(parsedLocation.href);
    },
  };

  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [clock]));
    }
    static now() {
      return clock;
    }
  }

  class FakeMutationObserver {
    constructor(cb) {
      mutationCallback = cb;
    }
    observe(target) {
      observerLog.observeCalls.push(target);
      observerLog.connected = true;
      observerLog.target = target;
    }
    disconnect() {
      observerLog.disconnectCount++;
      observerLog.connected = false;
      observerLog.target = null;
    }
  }

  function scheduleTimer(fn, delay, interval) {
    const id = nextTimerId++;
    const ms = Math.max(0, Number(delay) || 0);
    timers.set(id, { id, fn, delay: ms, at: clock + ms, interval });
    return id;
  }

  function clearTimer(id) {
    timers.delete(id);
  }

  async function advance(ms) {
    const target = clock + ms;
    let safety = 0;
    while (safety++ < 500) {
      let due = null;
      for (const t of timers.values()) {
        if (t.at <= target && (!due || t.at < due.at || (t.at === due.at && t.id < due.id))) {
          due = t;
        }
      }
      if (!due) break;
      clock = due.at;
      if (due.interval) {
        due.at = clock + Math.max(1, due.delay);
      } else {
        timers.delete(due.id);
      }
      due.fn();
      await flushMicrotasks(4);
    }
    clock = target;
    await flushMicrotasks(4);
  }

  const defaultState = {
    settings: {
      enabled: true,
      targetPrefix: "testflight.apple.com/join/",
      aliasPrefixes: [],
      queryFilter: "",
      intervalSec: 25,
      maxAgeSec: 120,
      autoOpen: true,
      ignoreQuoted: false,
    },
    isWatchedTab: true,
    sessionHits: 0,
    rateLimitedUntil: 0,
    authRequired: false,
  };

  let stateResponse = initialState || defaultState;

  const chrome = {
    i18n: makeI18n(),
    runtime: {
      id: "test-ext-id",
      lastError: null,
      sendMessage(payload, cb) {
        sentMessages.push(payload);
        let resp = { ok: true };
        if (typeof onMessage === "function") {
          const custom = onMessage(payload, sentMessages);
          if (custom !== undefined) resp = custom;
          else if (payload.type === "GET_STATE") resp = stateResponse;
        } else if (payload.type === "GET_STATE") {
          resp = stateResponse;
        } else if (payload.type === "REPORT_AUTH_REQUIRED") {
          stateResponse = { ...stateResponse, authRequired: true };
          resp = stateResponse;
        }
        queueMicrotask(() => {
          if (typeof cb === "function") cb(resp);
        });
      },
      onMessage: {
        addListener(fn) {
          runtimeListeners.push(fn);
        },
      },
    },
  };

  const windowObj = {
    location,
    postMessage(data, origin) {
      postedMessages.push({ data, origin });
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
  };

  const context = {
    window: windowObj,
    document: dom.doc,
    location,
    chrome,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({ backgroundColor: "rgb(255, 255, 255)" }),
    setTimeout: (fn, delay) => scheduleTimer(fn, delay, false),
    clearTimeout: clearTimer,
    setInterval: (fn, delay) => scheduleTimer(fn, delay, true),
    clearInterval: clearTimer,
    Date: FakeDate,
    Math: Object.assign(Object.create(Math), { random: () => 0.3333333333333333 }), // multiplier = 1.0
    URL,
    URLSearchParams,
    console,
    queueMicrotask,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(MATCHER_SRC, context, { filename: "matcher.js" });
  vm.runInContext(CONTENT_SRC, context, { filename: "content.js" });

  function getHudShadow() {
    const host = dom.body.querySelector("#x-link-radar-hud");
    return host ? dom.shadowRoots.get(host) || null : null;
  }

  function getHudHost() {
    return dom.body.querySelector("#x-link-radar-hud");
  }

  async function emitRuntime(msg, sender = {}) {
    let response;
    let responded = false;
    const sendResponse = (res) => {
      responded = true;
      response = res;
    };
    for (const fn of runtimeListeners) fn(msg, sender, sendResponse);
    await flushMicrotasks();
    return { responded, response };
  }

  async function emitWindowMessage(data) {
    const list = windowListeners.get("message") || [];
    for (const fn of list) {
      fn({ source: windowObj, origin: location.origin, data });
    }
    await flushMicrotasks();
  }

  async function notifyDomAdded(nodes) {
    if (mutationCallback) {
      mutationCallback([{ addedNodes: nodes }]);
      await flushMicrotasks();
    }
  }

  return {
    dom,
    location,
    context,
    sentMessages,
    postedMessages,
    reloadCalls,
    advance,
    flushMicrotasks,
    getHudShadow,
    getHudHost,
    emitRuntime,
    emitWindowMessage,
    notifyDomAdded,
    observerLog,
    now: () => clock,
    setStateResponse: (s) => {
      stateResponse = s;
    },
    messagesOfType: (t) => sentMessages.filter((m) => m.type === t),
  };
}

function createMainHookHarness() {
  const posted = [];
  const windowListeners = new Map();
  let fetchHandler = async () => ({ status: 200, ok: true, headers: { get: () => null }, clone: () => ({ json: async () => ({}) }) });
  const xhrInstances = [];

  class FakeXHR {
    constructor() {
      this._listeners = new Map();
      this.listenerOptions = [];
      this.status = 200;
      this.responseType = "";
      this.response = null;
      this.responseText = "";
      xhrInstances.push(this);
    }
    addEventListener(type, fn, options) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      const once = Boolean(options && typeof options === "object" && options.once);
      this.listenerOptions.push({ type, once });
      this._listeners.get(type).push({ fn, once });
    }
    getResponseHeader() {
      return null;
    }
    open(method, url) {
      this._method = method;
      this._url = url;
    }
    send() {}
    emitLoad() {
      const list = this._listeners.get("load") || [];
      const remaining = [];
      for (const entry of list) {
        entry.fn.call(this);
        if (!entry.once) remaining.push(entry);
      }
      this._listeners.set("load", remaining);
    }
  }

  const location = { origin: "https://x.com", href: SEARCH_URL };
  const windowObj = {
    location,
    fetch: (...args) => fetchHandler(...args),
    XMLHttpRequest: FakeXHR,
    postMessage(data, origin) {
      posted.push({ data, origin });
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
  };

  const context = {
    window: windowObj,
    URL,
    URLSearchParams,
    console,
    BigInt,
    Number,
    Object,
    Array,
    Set,
    Map,
    WeakMap,
    WeakSet,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(GRAPHQL_SRC, context, { filename: "graphql-parser.js" });
  vm.runInContext(MAIN_HOOK_SRC, context, { filename: "main-hook.js" });

  const emitWindowMessage = (data) => {
    for (const fn of windowListeners.get("message") || []) {
      fn({ source: windowObj, origin: location.origin, data });
    }
  };

  return {
    window: windowObj,
    location,
    posted,
    xhrInstances,
    emitWindowMessage,
    setFetchHandler(fn) {
      fetchHandler = fn;
    },
  };
}

function makeTweetArticle(dom, {
  outerTime = "2026-12-24T17:59:30Z",
  outerAuthor = "alice",
  outerId = "1001",
  outerLinks = [],
  outerTextNodes = null,
  quote = null,
  isAd = false,
} = {}) {
  const { h } = dom;
  const article = h("article", { "data-testid": "tweet" });

  if (outerTime !== null) {
    const timeEl = h("time", { datetime: outerTime }, "30s");
    const statusLink = h("a", { href: `/${outerAuthor}/status/${outerId}` }, timeEl);
    article.appendChild(statusLink);
  }

  if (outerTextNodes) {
    const block = h("div", { "data-testid": "tweetText" }, ...outerTextNodes);
    article.appendChild(block);
  }

  for (const href of outerLinks) {
    article.appendChild(h("a", { href }, href));
  }

  if (quote) {
    const quoteBox = h("div", {
      role: "link",
      tabindex: "0",
      "data-testid": quote.testId || "quoteTweet",
    });
    if (quote.time !== null) {
      const qTime = h("time", { datetime: quote.time }, "2h");
      const qStatus = h("a", { href: `/${quote.author}/status/${quote.id}` }, qTime);
      quoteBox.appendChild(qStatus);
    }
    if (quote.textNodes) {
      quoteBox.appendChild(h("div", { "data-testid": "tweetText" }, ...quote.textNodes));
    }
    for (const href of quote.links || []) {
      quoteBox.appendChild(h("a", { href }, href));
    }
    article.appendChild(quoteBox);
  }

  if (isAd) {
    const adWrap = h("div", { "data-testid": "placementTracking" }, article);
    return adWrap;
  }
  return article;
}

describe("content.js — clickShowNewPostsPill", () => {
  it("resets nextReloadAt, sends HEARTBEAT, enforces 3s debounce, ignores article/UserCell and >64 char labels", async () => {
    const harness = createContentHarness();
    const { h } = harness.dom;
    await harness.flushMicrotasks();

    const column = h("div", { "data-testid": "primaryColumn" });
    const inArticleBtn = h("article", { "data-testid": "tweet" }, h("button", {}, "Show 2 posts"));
    const inUserBtn = h("div", { "data-testid": "UserCell" }, h("button", {}, "Show 3 posts"));
    const longLabelBtn = h("button", {}, "Show 1 post" + "a".repeat(60));
    const pillBtn = h("button", {}, "Show 4 posts");

    harness.dom.body.appendChild(column);

    // Advance 15s into a 25s interval so nextReloadAt is only ~10s away, then show the pill.
    await harness.advance(15000);
    column.append(inArticleBtn, inUserBtn, longLabelBtn, pillBtn);
    const heartbeatsBefore = harness.messagesOfType("HEARTBEAT").length;

    // Next 2s pill tick (at 16s) clicks pill once and resets nextReloadAt to ~41s.
    await harness.advance(2000);
    assert.equal(pillBtn.clickedCount, 1);
    assert.equal(inArticleBtn.querySelector("button").clickedCount, 0);
    assert.equal(inUserBtn.querySelector("button").clickedCount, 0);
    assert.equal(longLabelBtn.clickedCount, 0);

    const heartbeatsAfter = harness.messagesOfType("HEARTBEAT");
    assert.ok(heartbeatsAfter.length > heartbeatsBefore);
    const lastHb = heartbeatsAfter[heartbeatsAfter.length - 1];
    assert.ok(
      lastHb.nextReloadAt >= harness.now() + 20000,
      `expected reset nextReloadAt >= now+20s, got delta ${lastHb.nextReloadAt - harness.now()}`
    );

    // Debounce: 2s later (at 18s, only 2s since click) should NOT click again.
    await harness.advance(2000);
    assert.equal(pillBtn.clickedCount, 1);

    // After >3s from first click (at 20s), clicking is allowed again.
    await harness.advance(2000);
    assert.equal(pillBtn.clickedCount, 2);

    // Remove pill and pass original 25s mark — reload must NOT have fired!
    column.replaceChildren();
    await harness.advance(7000);
    assert.equal(harness.reloadCalls.length, 0);
  });
});

describe("content.js — detectLoginWall & AUTH_REQUIRED", () => {
  it("detects blocking login modal after 3s boot delay, reports once, stops reloads, shows 'Sign in to X'", async () => {
    const harness = createContentHarness({ readyState: "complete" });
    const { h } = harness.dom;
    await harness.flushMicrotasks();

    const col = h("div", { "data-testid": "primaryColumn" });
    // Even with a tweet underneath, a blocking login modal must trigger authRequired.
    col.appendChild(makeTweetArticle(harness.dom, { outerLinks: [] }));
    const modal = h(
      "div",
      { role: "dialog" },
      h("a", { href: "/i/flow/login" }, "Sign in")
    );
    harness.dom.body.append(col, modal);

    // At 3000ms exactly, scriptBootAt check (<= 3000) holds off.
    await harness.advance(3000);
    assert.equal(harness.messagesOfType("REPORT_AUTH_REQUIRED").length, 0);

    // At 6000ms, 3s interval runs detectLoginWall().
    await harness.advance(3000);
    assert.equal(harness.messagesOfType("REPORT_AUTH_REQUIRED").length, 1);

    const shadow = harness.getHudShadow();
    assert.equal(shadow.querySelector(".status").textContent, "Sign in to X");
    assert.equal(shadow.querySelector(".gecko").classList.contains("on"), false);

    // Subsequent intervals must NOT spam REPORT_AUTH_REQUIRED or auto-reload.
    await harness.advance(35000);
    assert.equal(harness.messagesOfType("REPORT_AUTH_REQUIRED").length, 1);
    assert.equal(harness.reloadCalls.length, 0);
  });

  it("detects login pathname (including SPA redirect after grace period) and shows 'Pause' button", async () => {
    const harness = createContentHarness({ url: SEARCH_URL, readyState: "complete" });
    await harness.flushMicrotasks();

    // Advance past 3s boot delay, then SPA-navigate to /i/flow/login.
    await harness.advance(3500);
    harness.location.href = "https://x.com/i/flow/login";
    // During the 3s SPA grace period, detectLoginWall must hold off.
    await harness.advance(2000);
    assert.equal(harness.messagesOfType("REPORT_AUTH_REQUIRED").length, 0);

    // After >3s post-navigation (next 3s tick at t=9s), login wall triggers and HUD button reads "Pause".
    await harness.advance(3500);
    assert.equal(harness.messagesOfType("REPORT_AUTH_REQUIRED").length, 1);
    const host = harness.getHudHost();
    assert.equal(host.style.display, "block");
    const shadow = harness.getHudShadow();
    assert.equal(shadow.querySelector(".status").textContent, "Sign in to X");
    const toggleBtn = shadow.querySelector(".toggle");
    assert.equal(toggleBtn.textContent, "Pause");
    assert.equal(toggleBtn.classList.contains("go"), false);
    toggleBtn.dispatchEvent({ type: "click", isTrusted: true });
    await harness.flushMicrotasks();
    const toggles = harness.messagesOfType("TOGGLE_ENABLED");
    assert.equal(toggles.length, 1);
    assert.equal(toggles[0].enabled, false);
    assert.equal(harness.reloadCalls.length, 0);
  });

  it("does NOT trigger login wall when primaryColumn has tweets without modal or echoed query in emptyState", async () => {
    const queryUrl =
      "https://x.com/search?q=sign+in+to+x+testflight.apple.com%2Fjoin%2F&src=typed_query&f=live";
    const harness = createContentHarness({ url: queryUrl, readyState: "complete" });
    const { h } = harness.dom;
    await harness.flushMicrotasks();

    const col = h(
      "div",
      { "data-testid": "primaryColumn" },
      makeTweetArticle(harness.dom, { outerTime: new Date(harness.now() - 2000).toISOString() }),
      h("a", { href: "/login" }, "Log in")
    );
    harness.dom.body.appendChild(col);
    await harness.advance(6000);
    assert.equal(harness.messagesOfType("REPORT_AUTH_REQUIRED").length, 0);

    // Now 0 tweets, only echoed query text in emptyState.
    col.replaceChildren(
      h("div", { "data-testid": "emptyState" }, "sign in to x testflight.apple.com/join/")
    );
    await harness.advance(6000);
    assert.equal(harness.messagesOfType("REPORT_AUTH_REQUIRED").length, 0);
  });

  it("detects 0-tweet primaryColumn emptyState login wall and ignores >0 tweets without modal", async () => {
    const harness = createContentHarness({ readyState: "complete" });
    const { h } = harness.dom;
    await harness.flushMicrotasks();

    const col = h("div", { "data-testid": "primaryColumn" });
    const empty = h("div", { "data-testid": "emptyState" }, "Connectez-vous à X pour continuer");
    col.appendChild(empty);
    harness.dom.body.appendChild(col);

    await harness.advance(6000);
    assert.equal(harness.messagesOfType("REPORT_AUTH_REQUIRED").length, 1);

    // Clear authRequired via SEARCH_OK and confirm state clears.
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "SEARCH_OK",
      endpoint: "SearchTimeline",
    });
    assert.equal(harness.getHudShadow().querySelector(".status").textContent, "Watching");
  });

  it("handles immediate AUTH_REQUIRED from main-hook even during loading before 3s", async () => {
    const harness = createContentHarness({ readyState: "loading" });
    await harness.flushMicrotasks();

    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "AUTH_REQUIRED",
      endpoint: "SearchTimeline",
      status: 401,
    });

    assert.equal(harness.messagesOfType("REPORT_AUTH_REQUIRED").length, 1);
    assert.equal(harness.getHudShadow().querySelector(".status").textContent, "Sign in to X");

    // Duplicate AUTH_REQUIRED must NOT send a second REPORT_AUTH_REQUIRED.
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "AUTH_REQUIRED",
      endpoint: "SearchTimeline",
      status: 401,
    });
    assert.equal(harness.messagesOfType("REPORT_AUTH_REQUIRED").length, 1);

    // Clearing via applyState restores watching & allows reloads again.
    await harness.emitRuntime({
      type: "STATE_UPDATED",
      state: { authRequired: false, isWatchedTab: true },
    });
    assert.equal(harness.getHudShadow().querySelector(".status").textContent, "Watching");
  });
});

describe("content.js — detectXErrorScreen", () => {
  it("reports rate limit on structural [data-testid='error-detail'] even with empty text", async () => {
    const harness = createContentHarness({ readyState: "complete" });
    const { h } = harness.dom;
    await harness.flushMicrotasks();

    const col = h("div", { "data-testid": "primaryColumn" }, h("div", { "data-testid": "error-detail" }));
    harness.dom.body.appendChild(col);

    await harness.advance(6000);
    const reports = harness.messagesOfType("REPORT_RATE_LIMIT");
    assert.equal(reports.length, 1);
    assert.equal(reports[0].source, "dom_error");
  });

  it("does NOT false-positive on UserCell bio, genuine empty results, or echoed query text", async () => {
    const queryUrl =
      "https://x.com/search?q=something+went+wrong+testflight.apple.com%2Fjoin%2F&src=typed_query&f=live";
    const harness = createContentHarness({ url: queryUrl, readyState: "complete" });
    const { h } = harness.dom;
    await harness.flushMicrotasks();

    const col = h(
      "div",
      { "data-testid": "primaryColumn" },
      h("div", { "data-testid": "UserCell" }, "Bio: Rate limit exceeded every day"),
      h("div", { "data-testid": "emptyState" }, 'No results for "something went wrong testflight.apple.com/join/"')
    );
    harness.dom.body.appendChild(col);

    await harness.advance(9000);
    assert.equal(harness.messagesOfType("REPORT_RATE_LIMIT").length, 0);
  });

  it("triggers on genuine localized error text in empty primaryColumn", async () => {
    const harness = createContentHarness({ readyState: "complete" });
    const { h } = harness.dom;
    await harness.flushMicrotasks();

    const col = h("div", { "data-testid": "primaryColumn" }, "Something went wrong. Try reloading.");
    harness.dom.body.appendChild(col);

    await harness.advance(6000);
    assert.equal(harness.messagesOfType("REPORT_RATE_LIMIT").length, 1);
  });
});

describe("content.js — prefix/queryFilter/aliasPrefixes switch in applyState", () => {
  it("resets sentKeys, scannedArticles, earlyStatus, rateLimitRemaining, adaptiveIntervalSec, authRequired, and nextReloadAt", async () => {
    const harness = createContentHarness({
      url: "https://x.com/search?q=(https%3A%2F%2Flu.ma%2F+OR+https%3A%2F%2Fluma.com%2F)&src=typed_query&f=live",
      initialState: {
        settings: {
          enabled: true,
          targetPrefix: "lu.ma/",
          aliasPrefixes: ["luma.com/"],
          queryFilter: "",
          intervalSec: 25,
          maxAgeSec: 120,
          autoOpen: true,
          ignoreQuoted: false,
        },
        isWatchedTab: true,
        sessionHits: 0,
        rateLimitedUntil: 0,
        authRequired: false,
      },
    });
    await harness.flushMicrotasks();

    // Set rateLimitRemaining & adaptiveIntervalSec via RATE_LIMIT_INFO.
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "RATE_LIMIT_INFO",
      endpoint: "SearchTimeline",
      remaining: 10,
      resetEpochSec: Math.floor((harness.now() + 600000) / 1000),
    });
    assert.ok(harness.getHudShadow().querySelector(".detail").textContent.includes("10 checks left"));

    // Send a candidate so sentKeys records it.
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "TIMELINE_DATA",
      tweets: [
        {
          tweetUrl: "https://x.com/alice/status/2001",
          publishedAt: harness.now() - 1000,
          text: "Join the demo event https://luma.com/demo1234",
          urls: [{ expandedUrl: "https://luma.com/demo1234" }],
        },
      ],
    });
    assert.equal(harness.messagesOfType("CANDIDATE_FOUND").length, 1);

    // Put authRequired true locally.
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "AUTH_REQUIRED",
      endpoint: "SearchTimeline",
    });
    assert.equal(harness.getHudShadow().querySelector(".status").textContent, "Sign in to X");

    // Identical target (new alias array instance) does NOT clear sentKeys.
    await harness.emitRuntime({
      type: "STATE_UPDATED",
      state: {
        settings: {
          enabled: true,
          targetPrefix: "lu.ma/",
          aliasPrefixes: ["luma.com/"],
          queryFilter: "",
          intervalSec: 25,
          maxAgeSec: 120,
          autoOpen: true,
          ignoreQuoted: false,
        },
        isWatchedTab: true,
      },
    });
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "TIMELINE_DATA",
      tweets: [
        {
          tweetUrl: "https://x.com/alice/status/2001",
          publishedAt: harness.now() - 1000,
          text: "Join the demo event https://luma.com/demo1234",
          urls: [{ expandedUrl: "https://luma.com/demo1234" }],
        },
      ],
    });
    assert.equal(harness.messagesOfType("CANDIDATE_FOUND").length, 1);

    // Also add an already-scanned DOM article to verify scannedArticles resets on switch.
    const domArt = makeTweetArticle(harness.dom, {
      outerTime: new Date(harness.now() - 2000).toISOString(),
      outerAuthor: "zoe",
      outerId: "2002",
      outerTextNodes: ["Demo meetup"],
      outerLinks: ["https://lu.ma/domart12"],
    });
    harness.dom.body.appendChild(domArt);
    await harness.notifyDomAdded([domArt]);
    await harness.advance(300);
    assert.equal(harness.messagesOfType("CANDIDATE_FOUND").length, 2);

    // Advance 12s, then change queryFilter (omitting authRequired so it resets).
    await harness.advance(12000);
    const hbBefore = harness.messagesOfType("HEARTBEAT").length;

    await harness.emitRuntime({
      type: "STATE_UPDATED",
      state: {
        settings: {
          enabled: true,
          targetPrefix: "lu.ma/",
          aliasPrefixes: ["luma.com/"],
          queryFilter: "demo",
          intervalSec: 25,
          maxAgeSec: 120,
          autoOpen: true,
          ignoreQuoted: false,
        },
        isWatchedTab: true,
        sessionHits: 0,
        rateLimitedUntil: 0,
      },
    });
    await harness.advance(200);

    // rateLimitRemaining & authRequired cleared; heartbeat sent with reset nextReloadAt (~25s).
    const detail = harness.getHudShadow().querySelector(".detail").textContent;
    assert.equal(detail.includes("checks left"), false);
    assert.equal(harness.getHudShadow().querySelector(".status").textContent, "Watching");

    const hbAfter = harness.messagesOfType("HEARTBEAT");
    assert.ok(hbAfter.length > hbBefore);
    const latestHb = hbAfter[hbAfter.length - 1];
    assert.ok(latestHb.nextReloadAt >= harness.now() + 22000);
    assert.ok(latestHb.nextReloadAt <= harness.now() + 28000);

    // DOM article was re-scanned because scannedArticles was reset!
    assert.equal(harness.messagesOfType("CANDIDATE_FOUND").length, 3);

    // Same GraphQL candidate re-emits because sentKeys was cleared!
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "TIMELINE_DATA",
      tweets: [
        {
          tweetUrl: "https://x.com/alice/status/2001",
          publishedAt: harness.now() - 1000,
          text: "Join the demo event https://luma.com/demo1234",
          urls: [{ expandedUrl: "https://luma.com/demo1234" }],
        },
      ],
    });
    assert.equal(harness.messagesOfType("CANDIDATE_FOUND").length, 4);

    // Changing aliasPrefixes triggers reset even when targetPrefix & queryFilter stay the same.
    await harness.emitRuntime({
      type: "STATE_UPDATED",
      state: {
        settings: {
          enabled: true,
          targetPrefix: "lu.ma/",
          aliasPrefixes: [],
          queryFilter: "demo",
          intervalSec: 25,
          maxAgeSec: 120,
          autoOpen: true,
          ignoreQuoted: false,
        },
        isWatchedTab: true,
      },
    });
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "TIMELINE_DATA",
      tweets: [
        {
          tweetUrl: "https://x.com/alice/status/2001",
          publishedAt: harness.now() - 1000,
          text: "Join the demo event https://lu.ma/demo1234",
          urls: [{ expandedUrl: "https://lu.ma/demo1234" }],
        },
      ],
    });
    assert.ok(harness.messagesOfType("CANDIDATE_FOUND").length >= 5);
  });

  it("clears buffered earlyStatus on prefix switch so stale errors never fire on the new target", async () => {
    const harness = createContentHarness({
      initialState: {
        settings: {
          enabled: false,
          targetPrefix: "testflight.apple.com/join/",
          aliasPrefixes: [],
          queryFilter: "",
          intervalSec: 25,
          maxAgeSec: 120,
        },
        isWatchedTab: false,
        sessionHits: 0,
        rateLimitedUntil: 0,
        authRequired: false,
      },
    });
    await harness.flushMicrotasks();

    // Buffer an early RATE_LIMITED before becoming active.
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "RATE_LIMITED",
      endpoint: "SearchTimeline",
      resetEpochSec: null,
    });

    // Activate while switching prefix — earlyStatus must be discarded.
    harness.location.href =
      "https://x.com/search?q=https%3A%2F%2Fpartiful.com%2Fe%2F&src=typed_query&f=live";
    await harness.emitRuntime({
      type: "STATE_UPDATED",
      state: {
        settings: {
          enabled: true,
          targetPrefix: "partiful.com/e/",
          aliasPrefixes: [],
          queryFilter: "",
          intervalSec: 25,
          maxAgeSec: 120,
        },
        isWatchedTab: true,
        sessionHits: 0,
        rateLimitedUntil: 0,
        authRequired: false,
      },
    });
    assert.equal(harness.messagesOfType("REPORT_RATE_LIMIT").length, 0);
  });
});

describe("content.js — GraphQL/DOM snippets, queryFilter, toast, and HUD guards", () => {
  it("extracts GraphQL snippet with entity decoding, applies queryFilter, preserves matchedPrefix, sets postUrl & source:'x'", async () => {
    const harness = createContentHarness({
      url: "https://x.com/search?q=(https%3A%2F%2Flu.ma%2F+OR+https%3A%2F%2Fluma.com%2F)&src=typed_query&f=live",
      initialState: {
        settings: {
          enabled: true,
          targetPrefix: "lu.ma/",
          aliasPrefixes: ["luma.com/"],
          queryFilter: "camera -paid",
          intervalSec: 25,
          maxAgeSec: 120,
          autoOpen: true,
          ignoreQuoted: false,
        },
        isWatchedTab: true,
        sessionHits: 0,
        rateLimitedUntil: 0,
        authRequired: false,
      },
    });
    await harness.flushMicrotasks();

    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "TIMELINE_DATA",
      tweets: [
        {
          tweetUrl: "https://x.com/alice/status/3001",
          publishedAt: harness.now() - 1000,
          text: "Paid camera event https://luma.com/skipme12",
          urls: [{ expandedUrl: "https://luma.com/skipme12" }],
        },
        {
          tweetUrl: "https://x.com/bob/status/3002",
          publishedAt: harness.now() - 1000,
          text: "Free camera &amp; AI meetup https://luma.com/keepme12",
          urls: [{ expandedUrl: "https://luma.com/keepme12" }],
        },
      ],
    });

    const found = harness.messagesOfType("CANDIDATE_FOUND");
    assert.equal(found.length, 1);
    assert.equal(found[0].token, "keepme12");
    assert.equal(found[0].key, "lu.ma/keepme12");
    assert.equal(found[0].matchedPrefix, "luma.com/");
    assert.equal(found[0].source, "x");
    assert.equal(found[0].tweetUrl, "https://x.com/bob/status/3002");
    assert.equal(found[0].postUrl, "https://x.com/bob/status/3002");
    assert.equal(found[0].snippet, "Free camera & AI meetup");
  });

  it("extracts DOM tweetText preserving <img alt>, <br> -> space, skipping aria-hidden ellipsis, capping at 500 nodes", async () => {
    const harness = createContentHarness();
    const { h } = harness.dom;
    await harness.flushMicrotasks();

    const manySpans = Array.from({ length: 520 }, (_, i) => h("span", {}, i < 5 ? `w${i} ` : "x"));
    const article = makeTweetArticle(harness.dom, {
      outerTime: new Date(harness.now() - 5000).toISOString(),
      outerAuthor: "carol",
      outerId: "4001",
      outerTextNodes: [
        "Beta ",
        h("img", { alt: "🚀" }),
        h("br"),
        "testflight.apple.com/join/AbCd1234",
        h("span", { "aria-hidden": "true" }, "…"),
        " ",
        ...manySpans,
      ],
    });
    harness.dom.body.appendChild(article);
    await harness.notifyDomAdded([article]);
    await harness.advance(300);

    const found = harness.messagesOfType("CANDIDATE_FOUND");
    assert.equal(found.length, 1);
    assert.equal(found[0].source, "x");
    assert.equal(found[0].postUrl, "https://x.com/carol/status/4001");
    assert.ok(found[0].snippet.includes("Beta 🚀"), `snippet missing emoji: ${found[0].snippet}`);
    assert.ok(found[0].snippet.includes("w0 w1"), `snippet missing post-<br> words: ${found[0].snippet}`);
    // sanitizeSnippet caps by Unicode code points (emoji 🚀 is 2 UTF-16 code units).
    assert.ok(Array.from(found[0].snippet).length <= 160);

    // Verify 500-node cap directly: a match token placed after 510 nodes is ignored.
    const lateHarness = createContentHarness({
      initialState: {
        settings: {
          enabled: true,
          targetPrefix: "testflight.apple.com/join/",
          aliasPrefixes: [],
          queryFilter: "lateword",
          intervalSec: 25,
          maxAgeSec: 120,
          autoOpen: true,
          ignoreQuoted: false,
        },
        isWatchedTab: true,
        sessionHits: 0,
        rateLimitedUntil: 0,
        authRequired: false,
      },
    });
    await lateHarness.flushMicrotasks();
    const spacer = Array.from({ length: 510 }, () => lateHarness.dom.h("span", {}));
    const lateArt = makeTweetArticle(lateHarness.dom, {
      outerTime: new Date(lateHarness.now() - 5000).toISOString(),
      outerAuthor: "carol",
      outerId: "4002",
      outerTextNodes: ["testflight.apple.com/join/Late1234", ...spacer, " lateword"],
    });
    lateHarness.dom.body.appendChild(lateArt);
    await lateHarness.notifyDomAdded([lateArt]);
    await lateHarness.advance(300);
    assert.equal(lateHarness.messagesOfType("CANDIDATE_FOUND").length, 0);
  });

  it("shows matchedPrefix (or parsed URL prefix) in showToast without snippets, ignores untrusted events & { ok: false } toggle", async () => {
    const harness = createContentHarness({
      onMessage(payload) {
        if (payload.type === "TOGGLE_ENABLED") {
          return { ok: false, reason: "unauthorized" };
        }
        return undefined;
      },
    });
    await harness.flushMicrotasks();

    await harness.emitRuntime({
      type: "NEW_MATCH",
      sessionHits: 1,
      item: {
        key: "lu.ma/ev99",
        token: "ev99",
        url: "https://luma.com/ev99",
        matchedPrefix: "luma.com/",
        snippet: "SECRET SNIPPET MUST NOT APPEAR",
        opened: false,
      },
    });

    const shadow = harness.getHudShadow();
    assert.equal(shadow.querySelector(".prefix").textContent, "luma.com/");
    assert.equal(shadow.querySelector(".new").textContent.includes("SECRET SNIPPET"), false);

    // Fallback when matchedPrefix is omitted uses settings.targetPrefix.
    await harness.emitRuntime({
      type: "NEW_MATCH",
      sessionHits: 2,
      item: {
        key: "testflight.apple.com/join/abc999",
        token: "abc999",
        url: "https://testflight.apple.com/join/abc999",
        opened: false,
      },
    });
    assert.equal(shadow.querySelector(".prefix").textContent, "testflight.apple.com/join/");

    // Untrusted click on toast link must NOT send MARK_OPENED.
    const toastLink = shadow.querySelector(".new a");
    toastLink.dispatchEvent({ type: "click", isTrusted: false, button: 0 });
    await harness.flushMicrotasks();
    assert.equal(harness.messagesOfType("MARK_OPENED").length, 0);

    // Untrusted toggle click must NOT send TOGGLE_ENABLED.
    const toggleBtn = shadow.querySelector(".toggle");
    toggleBtn.dispatchEvent({ type: "click", isTrusted: false });
    await harness.flushMicrotasks();
    assert.equal(harness.messagesOfType("TOGGLE_ENABLED").length, 0);

    // Trusted toggle click receiving { ok: false } must keep active "Watching" state untouched.
    toggleBtn.dispatchEvent({ type: "click", isTrusted: true });
    await harness.flushMicrotasks();
    assert.equal(harness.messagesOfType("TOGGLE_ENABLED").length, 1);
    assert.equal(shadow.querySelector(".status").textContent, "Watching");
  });
});

describe("content.js — scanArticle", () => {
  it("skips ads, waits for <time datetime>, normalizes t.co http/trailing-slash, distinguishes quoted vs outer timestamps and text", async () => {
    const harness = createContentHarness();
    const { h } = harness.dom;
    await harness.flushMicrotasks();

    const nowMs = harness.now();
    const outerIso = new Date(nowMs - 5000).toISOString();
    const quotedIso = new Date(nowMs - 7200000).toISOString();

    const adWrap = makeTweetArticle(harness.dom, {
      isAd: true,
      outerTime: outerIso,
      outerAuthor: "sponsor",
      outerId: "5000",
      outerLinks: ["https://testflight.apple.com/join/AdCode99"],
    });

    const pendingArt = makeTweetArticle(harness.dom, {
      outerTime: null,
      outerAuthor: "dave",
      outerId: "5001",
      outerLinks: ["http://t.co/AbCd1234/"],
    });

    const quoteArt = makeTweetArticle(harness.dom, {
      outerTime: outerIso,
      outerAuthor: "erin",
      outerId: "5002",
      outerTextNodes: ["Outer camera post"],
      outerLinks: ["https://t.co/Out12345"],
      quote: {
        time: quotedIso,
        author: "frank",
        id: "4999",
        textNodes: ["Old quoted post"],
        links: ["https://testflight.apple.com/join/Quot1234"],
      },
    });

    harness.dom.body.append(adWrap, pendingArt, quoteArt);
    await harness.notifyDomAdded([adWrap, pendingArt, quoteArt]);
    await harness.advance(300);

    // Neither ad nor undated article should emit yet; quoted direct link emits with isQuoted: true.
    let found = harness.messagesOfType("CANDIDATE_FOUND");
    assert.equal(found.length, 1);
    assert.equal(found[0].token, "Quot1234");
    assert.equal(found[0].isQuoted, true);
    assert.equal(found[0].author, "frank");
    assert.equal(found[0].publishedAt, Date.parse(quotedIso));
    assert.equal(found[0].snippet, "Old quoted post");

    // Add <time datetime> to pendingArt and resolve t.co map with variant scheme/trailing slash.
    const lateTime = h("time", { datetime: outerIso }, "5s");
    pendingArt.appendChild(h("a", { href: "/dave/status/5001" }, lateTime));
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "TIMELINE_DATA",
      tweets: [],
      tcoMap: {
        "https://t.co/AbCd1234": "https://testflight.apple.com/join/TcoHttp9",
        "http://t.co/Out12345/": "https://testflight.apple.com/join/OutCode9",
      },
    });
    await harness.advance(300);

    found = harness.messagesOfType("CANDIDATE_FOUND");
    assert.equal(found.length, 3);

    const dave = found.find((c) => c.token === "TcoHttp9");
    assert.ok(dave);
    assert.equal(dave.author, "dave");
    assert.equal(dave.isQuoted, false);
    assert.equal(dave.postUrl, "https://x.com/dave/status/5001");

    const erin = found.find((c) => c.token === "OutCode9");
    assert.ok(erin);
    assert.equal(erin.author, "erin");
    assert.equal(erin.isQuoted, false);
    assert.equal(erin.publishedAt, Date.parse(outerIso));
    assert.equal(erin.snippet, "Outer camera post");

    // Ad still never emitted.
    assert.equal(found.some((c) => c.token === "AdCode99"), false);
  });
});

describe("main-hook.js — error handling and AUTH_REQUIRED", () => {
  it("wraps extractRequestUrl in try/catch without disrupting fetch", async () => {
    const harness = createMainHookHarness();
    const throwingReq = {};
    Object.defineProperty(throwingReq, "url", {
      get() {
        throw new Error("boom");
      },
    });
    harness.setFetchHandler(async () => ({ status: 200, ok: true }));
    const res = await harness.window.fetch(throwingReq);
    assert.equal(res.status, 200);
    assert.equal(harness.posted.length, 0);
  });

  it("emits AUTH_REQUIRED on 401 and auth-error 403, and SEARCH_FAILED with status on generic 403/500 (fetch)", async () => {
    const harness = createMainHookHarness();
    const apiUrl = "https://x.com/i/api/graphql/abc/SearchTimeline?variables=%7B%7D";

    // 401 -> AUTH_REQUIRED
    harness.setFetchHandler(async () => ({
      status: 401,
      ok: false,
      headers: { get: () => null },
    }));
    await harness.window.fetch(apiUrl);
    await flushMicrotasks();
    assert.equal(harness.posted[0].data.type, "AUTH_REQUIRED");
    assert.equal(harness.posted[0].data.status, 401);

    // 403 with code 32 -> AUTH_REQUIRED
    harness.setFetchHandler(async () => ({
      status: 403,
      ok: false,
      headers: { get: () => null },
      clone: () => ({ json: async () => ({ errors: [{ code: 32, message: "Could not authenticate you" }] }) }),
    }));
    await harness.window.fetch(apiUrl);
    await flushMicrotasks();
    assert.equal(harness.posted[1].data.type, "AUTH_REQUIRED");
    assert.equal(harness.posted[1].data.status, 403);

    // 403 non-auth JSON -> SEARCH_FAILED with status 403
    harness.setFetchHandler(async () => ({
      status: 403,
      ok: false,
      headers: { get: () => null },
      clone: () => ({ json: async () => ({ errors: [{ code: 999, message: "Forbidden" }] }) }),
    }));
    await harness.window.fetch(apiUrl);
    await flushMicrotasks();
    assert.equal(harness.posted[2].data.type, "SEARCH_FAILED");
    assert.equal(harness.posted[2].data.status, 403);

    // 500 -> SEARCH_FAILED with status 500
    harness.setFetchHandler(async () => ({
      status: 500,
      ok: false,
      headers: { get: () => null },
    }));
    await harness.window.fetch(apiUrl);
    await flushMicrotasks();
    assert.equal(harness.posted[3].data.type, "SEARCH_FAILED");
    assert.equal(harness.posted[3].data.status, 500);
  });

  it("emits AUTH_REQUIRED on XHR 401 and auth-error 403, and SEARCH_FAILED with status on non-auth 403", () => {
    const harness = createMainHookHarness();
    const apiUrl = "https://x.com/i/api/graphql/abc/SearchTimeline?variables=%7B%7D";

    const xhr401 = new harness.window.XMLHttpRequest();
    xhr401.open("GET", apiUrl);
    xhr401.send();
    xhr401.status = 401;
    xhr401.emitLoad();
    assert.equal(harness.posted[0].data.type, "AUTH_REQUIRED");

    const xhr403Auth = new harness.window.XMLHttpRequest();
    xhr403Auth.open("GET", apiUrl);
    xhr403Auth.send();
    xhr403Auth.status = 403;
    xhr403Auth.responseType = "text";
    xhr403Auth.responseText = JSON.stringify({ errors: [{ code: 89, message: "Invalid or expired token." }] });
    xhr403Auth.emitLoad();
    assert.equal(harness.posted[1].data.type, "AUTH_REQUIRED");
    assert.equal(harness.posted[1].data.status, 403);

    const xhr403Other = new harness.window.XMLHttpRequest();
    xhr403Other.open("GET", apiUrl);
    xhr403Other.send();
    xhr403Other.status = 403;
    xhr403Other.responseType = "text";
    xhr403Other.responseText = "{not-json";
    xhr403Other.emitLoad();
    assert.equal(harness.posted[2].data.type, "SEARCH_FAILED");
    assert.equal(harness.posted[2].data.status, 403);
  });

  it("reports SEARCH_FAILED 403 when response.clone() throws synchronously", async () => {
    const harness = createMainHookHarness();
    const apiUrl = "https://x.com/i/api/graphql/abc/SearchTimeline?variables=%7B%7D";
    harness.setFetchHandler(async () => ({
      status: 403,
      ok: false,
      headers: { get: () => null },
      clone() {
        throw new Error("body already used");
      },
    }));
    await harness.window.fetch(apiUrl);
    await flushMicrotasks();
    assert.equal(harness.posted.length, 1);
    assert.equal(harness.posted[0].data.type, "SEARCH_FAILED");
    assert.equal(harness.posted[0].data.status, 403);
  });

  it("emits AUTH_REQUIRED on HTTP 200 GraphQL auth error payload (fetch & XHR)", async () => {
    const harness = createMainHookHarness();
    const apiUrl = "https://x.com/i/api/graphql/abc/SearchTimeline?variables=%7B%7D";
    harness.setFetchHandler(async () => ({
      status: 200,
      ok: true,
      headers: { get: () => null },
      clone: () => ({ json: async () => ({ errors: [{ code: 32, message: "Could not authenticate you" }] }) }),
    }));
    await harness.window.fetch(apiUrl);
    await flushMicrotasks();
    assert.equal(harness.posted.length, 1);
    assert.equal(harness.posted[0].data.type, "AUTH_REQUIRED");
    assert.equal(harness.posted[0].data.status, 200);

    const xhr = new harness.window.XMLHttpRequest();
    xhr.open("GET", apiUrl);
    xhr.send();
    xhr.status = 200;
    xhr.responseType = "json";
    xhr.response = { errors: [{ code: 89, message: "Invalid or expired token" }] };
    xhr.emitLoad();
    assert.equal(harness.posted.length, 2);
    assert.equal(harness.posted[1].data.type, "AUTH_REQUIRED");
    assert.equal(harness.posted[1].data.status, 200);
  });

  it("registers XHR load listener with { once: true }", () => {
    const harness = createMainHookHarness();
    const apiUrl = "https://x.com/i/api/graphql/abc/SearchTimeline?variables=%7B%7D";
    const xhr = new harness.window.XMLHttpRequest();
    xhr.open("GET", apiUrl);
    xhr.send();
    const loadOpt = xhr.listenerOptions.find((e) => e.type === "load");
    assert.deepEqual(loadOpt, { type: "load", once: true });

    xhr.status = 500;
    xhr.emitLoad();
    xhr.emitLoad();
    assert.equal(harness.posted.length, 1);
    assert.equal(harness.posted[0].data.type, "SEARCH_FAILED");
  });

  it("tags recentBatches with location.href and only replays batches matching current URL on READY", async () => {
    const harness = createMainHookHarness();
    const apiUrl = "https://x.com/i/api/graphql/abc/SearchTimeline?variables=%7B%7D";
    const pageA = "https://x.com/search?q=testflight.apple.com%2Fjoin%2F&f=live";
    const pageB = "https://x.com/search?q=claude.ai%2Freferral%2F&f=live";
    harness.location.href = pageA;

    const payloadA = {
      data: {
        search_by_raw_query: {
          search_timeline: {
            timeline: {
              instructions: [
                {
                  type: "TimelineAddEntries",
                  entries: [
                    {
                      entryId: "tweet-1",
                      content: {
                        itemContent: {
                          tweet_results: {
                            result: {
                              rest_id: "123456",
                              legacy: {
                                full_text: "https://testflight.apple.com/join/UrlTag12",
                                created_at: "Thu Dec 24 23:59:00 +0000 2026",
                                entities: { urls: [] },
                              },
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    };
    harness.setFetchHandler(async () => ({
      status: 200,
      ok: true,
      headers: { get: () => null },
      clone: () => ({ json: async () => payloadA }),
    }));
    await harness.window.fetch(apiUrl);
    await flushMicrotasks();
    assert.equal(harness.posted.some((p) => p.data.type === "TIMELINE_DATA" && !p.data.replay), true);

    // Navigate to pageB and send READY: pageA batch must NOT replay.
    harness.posted.length = 0;
    harness.location.href = pageB;
    harness.emitWindowMessage({ source: "XLR_CONTENT", type: "READY" });
    assert.equal(
      harness.posted.some((p) => p.data.type === "TIMELINE_DATA" && p.data.replay && p.data.tweets.length > 0),
      false
    );

    // Navigate back to pageA and send READY: pageA batch DOES replay.
    harness.posted.length = 0;
    harness.location.href = pageA;
    harness.emitWindowMessage({ source: "XLR_CONTENT", type: "READY" });
    assert.equal(
      harness.posted.some((p) => p.data.type === "TIMELINE_DATA" && p.data.replay && p.data.tweets.length > 0),
      true
    );
  });
});

describe("content.js — Wave A2 / hardening (PING, CLEAR_RATE_LIMIT, entities, observer)", () => {
  it("responds { ok: true } to PING messages", async () => {
    const harness = createContentHarness();
    await harness.flushMicrotasks();
    const res = await harness.emitRuntime({ type: "PING" });
    assert.equal(res.responded, true);
    assert.deepEqual({ ...res.response }, { ok: true });
  });

  it("awaits CLEAR_RATE_LIMIT before window.location.reload() and prevents double reloads", async () => {
    let clearCalled = 0;
    const order = [];
    const customHarness = createContentHarness({
      initialState: {
        settings: {
          enabled: true,
          targetPrefix: "testflight.apple.com/join/",
          aliasPrefixes: [],
          queryFilter: "",
          intervalSec: 25,
          maxAgeSec: 120,
        },
        isWatchedTab: true,
        sessionHits: 0,
        rateLimitedUntil: Date.parse("2026-12-25T00:00:02Z"),
        authRequired: false,
      },
    });
    const origSend = customHarness.context.chrome.runtime.sendMessage;
    let pendingCb = null;
    customHarness.context.chrome.runtime.sendMessage = (payload, cb) => {
      if (payload.type === "CLEAR_RATE_LIMIT") {
        clearCalled++;
        order.push("clear_sent");
        pendingCb = () => {
          order.push("clear_resolved");
          cb({ ok: true });
        };
        return;
      }
      origSend(payload, cb);
    };
    const origReload2 = customHarness.location.reload;
    customHarness.location.reload = () => {
      order.push("reload");
      origReload2();
    };

    await customHarness.flushMicrotasks();
    // Advance past rateLimitedUntil (2s) and another tick while CLEAR_RATE_LIMIT is still pending.
    await customHarness.advance(4000);
    assert.equal(clearCalled, 1);
    assert.equal(customHarness.reloadCalls.length, 0);
    assert.deepEqual(order, ["clear_sent"]);

    // Now resolve CLEAR_RATE_LIMIT -> reload runs exactly once after it.
    pendingCb();
    await customHarness.flushMicrotasks();
    assert.deepEqual(order, ["clear_sent", "clear_resolved", "reload"]);
    assert.equal(customHarness.reloadCalls.length, 1);
  });

  it("decodes HTML entities on GraphQL tweet.text before Lib.matchesTextFilter", async () => {
    const harness = createContentHarness({
      initialState: {
        settings: {
          enabled: true,
          targetPrefix: "testflight.apple.com/join/",
          aliasPrefixes: [],
          queryFilter: "Q&A",
          intervalSec: 25,
          maxAgeSec: 120,
        },
        isWatchedTab: true,
        sessionHits: 0,
        rateLimitedUntil: 0,
        authRequired: false,
      },
    });
    await harness.flushMicrotasks();
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "TIMELINE_DATA",
      tweets: [
        {
          tweetUrl: "https://x.com/alice/status/7777",
          publishedAt: harness.now() - 1000,
          text: "Live Q&amp;A beta https://testflight.apple.com/join/QaBeta12",
          urls: [{ expandedUrl: "https://testflight.apple.com/join/QaBeta12" }],
        },
      ],
    });
    const found = harness.messagesOfType("CANDIDATE_FOUND");
    assert.equal(found.length, 1);
    assert.equal(found[0].token, "QaBeta12");
    assert.equal(found[0].snippet, "Live Q&A beta");
  });

  it("attaches MutationObserver only when active, prefers primaryColumn, and ignores trivial nested mutations", async () => {
    const harness = createContentHarness({
      initialState: {
        settings: {
          enabled: false,
          targetPrefix: "testflight.apple.com/join/",
          aliasPrefixes: [],
          queryFilter: "",
          intervalSec: 25,
          maxAgeSec: 120,
        },
        isWatchedTab: false,
        sessionHits: 0,
        rateLimitedUntil: 0,
        authRequired: false,
      },
    });
    const { h } = harness.dom;
    await harness.flushMicrotasks();
    assert.equal(harness.observerLog.connected, false);

    const col = h("div", { "data-testid": "primaryColumn" });
    harness.dom.body.appendChild(col);

    // Activate: observer attaches to primaryColumn.
    await harness.emitRuntime({
      type: "STATE_UPDATED",
      state: {
        settings: {
          enabled: true,
          targetPrefix: "testflight.apple.com/join/",
          aliasPrefixes: [],
          queryFilter: "",
          intervalSec: 25,
          maxAgeSec: 120,
        },
        isWatchedTab: true,
      },
    });
    assert.equal(harness.observerLog.connected, true);
    assert.equal(harness.observerLog.target, col);

    // Add and scan an article, then clear sentKeys via new article check? Track CANDIDATE_FOUND via SEEN_CLEARED?
    // Even simpler: add a tweet whose link is found, pause/unpause? No — check that adding a trivial <span> counter
    // does NOT re-scan/re-queue the already-scanned article even after swapping tcoMap? Actually check by seeing
    // domScanTimer doesn't emit duplicate work when we simulate a late span vs a real tweetText block.
    const art = makeTweetArticle(harness.dom, {
      outerTime: new Date(harness.now() - 2000).toISOString(),
      outerAuthor: "mona",
      outerId: "8888",
      outerTextNodes: ["Hello beta"],
      outerLinks: ["https://testflight.apple.com/join/Triv1234"],
    });
    col.appendChild(art);
    await harness.notifyDomAdded([art]);
    await harness.advance(300);
    assert.equal(harness.messagesOfType("CANDIDATE_FOUND").length, 1);

    // Append an un-notified link inside the already-scanned article, then fire a trivial <span> mutation.
    // Because scannedArticles is NOT cleared on trivial mutations, the un-notified link must NOT be discovered yet.
    const silentAnchor = h("a", { href: "https://testflight.apple.com/join/Wait5678" }, "link");
    art.appendChild(silentAnchor);
    const likeSpan = h("span", {}, "42");
    art.appendChild(likeSpan);
    await harness.notifyDomAdded([likeSpan]);
    await harness.advance(300);
    assert.equal(harness.messagesOfType("CANDIDATE_FOUND").length, 1);

    // Now notify with a real [data-testid="tweetText"] block -> MUST re-queue & scan!
    const newText = h("div", { "data-testid": "tweetText" }, "testflight.apple.com/join/Real5678");
    art.appendChild(newText);
    await harness.notifyDomAdded([newText]);
    await harness.advance(300);
    assert.equal(harness.messagesOfType("CANDIDATE_FOUND").length, 3);

    // Deactivate: observer disconnects immediately.
    await harness.emitRuntime({
      type: "STATE_UPDATED",
      state: {
        settings: {
          enabled: false,
          targetPrefix: "testflight.apple.com/join/",
          aliasPrefixes: [],
          queryFilter: "",
          intervalSec: 25,
          maxAgeSec: 120,
        },
        isWatchedTab: false,
      },
    });
    assert.equal(harness.observerLog.connected, false);
    assert.ok(harness.observerLog.disconnectCount >= 1);
  });
});

describe("content.js — Wave A1 matcher integration ({ aliasPrefixes: [] })", () => {
  it("extracts and emits Google Forms /viewform link with canonical url and dedup key", async () => {
    const tok120 = "1FAIpQLSe" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789".repeat(3) + "abc";
    assert.equal(tok120.length, 120);
    const rawFormUrl = `https://docs.google.com/forms/d/e/${tok120}/viewform?usp=sf_link`;
    const formPrefix = "docs.google.com/forms/d/e/";
    const searchUrl =
      "https://x.com/search?q=https%3A%2F%2Fdocs.google.com%2Fforms%2Fd%2Fe%2F&src=typed_query&f=live";

    const harness = createContentHarness({
      url: searchUrl,
      initialState: {
        settings: {
          enabled: true,
          targetPrefix: formPrefix,
          aliasPrefixes: [],
          queryFilter: "",
          intervalSec: 25,
          maxAgeSec: 120,
        },
        isWatchedTab: true,
        sessionHits: 0,
        rateLimitedUntil: 0,
        authRequired: false,
      },
    });
    await harness.flushMicrotasks();

    // GraphQL path
    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "TIMELINE_DATA",
      tweets: [
        {
          tweetUrl: "https://x.com/formsorg/status/10101",
          publishedAt: harness.now() - 1000,
          text: `Apply here ${rawFormUrl}`,
          urls: [{ expandedUrl: rawFormUrl }],
        },
      ],
    });

    const found = harness.messagesOfType("CANDIDATE_FOUND");
    assert.equal(found.length, 1);
    assert.equal(found[0].token, tok120);
    assert.equal(found[0].key, `${formPrefix}${tok120}`);
    assert.equal(found[0].url, `https://${formPrefix}${tok120}/viewform`);
    assert.equal(found[0].matchedPrefix, formPrefix);

    // DOM path deduplicates the exact same author/key and accepts /viewform from DOM anchor too
    const col = harness.dom.h("div", { "data-testid": "primaryColumn" });
    const art = makeTweetArticle(harness.dom, {
      outerTime: new Date(harness.now() - 2000).toISOString(),
      outerAuthor: "formsdom",
      outerId: "10102",
      outerTextNodes: ["DOM form post"],
      outerLinks: [rawFormUrl],
    });
    col.appendChild(art);
    harness.dom.body.appendChild(col);
    await harness.notifyDomAdded([art]);
    await harness.advance(300);

    const allFound = harness.messagesOfType("CANDIDATE_FOUND");
    assert.equal(allFound.length, 2);
    assert.equal(allFound[1].author, "formsdom");
    assert.equal(allFound[1].key, `${formPrefix}${tok120}`);
    assert.equal(allFound[1].url, `https://${formPrefix}${tok120}/viewform`);
  });

  it("enforces mixed-case custom path (example.com/Invite/ matches /Invite/ and ignores /invite/)", async () => {
    const customPrefix = "example.com/Invite/";
    const searchUrl =
      "https://x.com/search?q=https%3A%2F%2Fexample.com%2FInvite%2F&src=typed_query&f=live";

    const harness = createContentHarness({
      url: searchUrl,
      initialState: {
        settings: {
          enabled: true,
          targetPrefix: customPrefix,
          aliasPrefixes: [],
          queryFilter: "",
          intervalSec: 25,
          maxAgeSec: 120,
        },
        isWatchedTab: true,
        sessionHits: 0,
        rateLimitedUntil: 0,
        authRequired: false,
      },
    });
    await harness.flushMicrotasks();

    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "TIMELINE_DATA",
      tweets: [
        {
          tweetUrl: "https://x.com/alice/status/20201",
          publishedAt: harness.now() - 1000,
          text: "Wrong case https://example.com/invite/AbC123",
          urls: [{ expandedUrl: "https://example.com/invite/AbC123" }],
        },
        {
          tweetUrl: "https://x.com/bob/status/20202",
          publishedAt: harness.now() - 1000,
          text: "Right case https://example.com/Invite/AbC123",
          urls: [{ expandedUrl: "https://example.com/Invite/AbC123" }],
        },
      ],
    });

    const found = harness.messagesOfType("CANDIDATE_FOUND");
    assert.equal(found.length, 1);
    assert.equal(found[0].author, "bob");
    assert.equal(found[0].token, "AbC123");
    assert.equal(found[0].key, "example.com/Invite/AbC123");
    assert.equal(found[0].url, "https://example.com/Invite/AbC123");

    // Verify DOM scan path enforces the same case sensitivity
    const col = harness.dom.h("div", { "data-testid": "primaryColumn" });
    const lowerArt = makeTweetArticle(harness.dom, {
      outerTime: new Date(harness.now() - 2000).toISOString(),
      outerAuthor: "carol",
      outerId: "20203",
      outerTextNodes: ["https://example.com/invite/AbC123"],
      outerLinks: ["https://example.com/invite/AbC123"],
    });
    const upperArt = makeTweetArticle(harness.dom, {
      outerTime: new Date(harness.now() - 2000).toISOString(),
      outerAuthor: "dave",
      outerId: "20204",
      outerTextNodes: ["https://example.com/Invite/AbC123"],
      outerLinks: ["https://example.com/Invite/AbC123"],
    });
    col.append(lowerArt, upperArt);
    harness.dom.body.appendChild(col);
    await harness.notifyDomAdded([lowerArt, upperArt]);
    await harness.advance(300);

    const allFound = harness.messagesOfType("CANDIDATE_FOUND");
    assert.equal(allFound.length, 2);
    assert.equal(allFound[1].author, "dave");
    assert.equal(allFound[1].url, "https://example.com/Invite/AbC123");
  });

  it("matches accent-insensitive queryFilter ('Montreal' matches 'Meetup à Montréal ce soir')", async () => {
    const lumaSearchUrl =
      "https://x.com/search?q=https%3A%2F%2Flu.ma%2F&src=typed_query&f=live";

    const harness = createContentHarness({
      url: lumaSearchUrl,
      initialState: {
        settings: {
          enabled: true,
          targetPrefix: "lu.ma/",
          aliasPrefixes: [],
          queryFilter: "Montreal",
          intervalSec: 25,
          maxAgeSec: 3600,
        },
        isWatchedTab: true,
        sessionHits: 0,
        rateLimitedUntil: 0,
        authRequired: false,
      },
    });
    await harness.flushMicrotasks();

    await harness.emitWindowMessage({
      source: "XLR_MAIN_HOOK",
      type: "TIMELINE_DATA",
      tweets: [
        {
          tweetUrl: "https://x.com/mtlhost/status/30301",
          publishedAt: harness.now() - 1000,
          text: "Meetup à Montréal ce soir https://lu.ma/mtl-demo-26",
          urls: [{ expandedUrl: "https://lu.ma/mtl-demo-26" }],
        },
        {
          tweetUrl: "https://x.com/parishost/status/30302",
          publishedAt: harness.now() - 1000,
          text: "Meetup à Paris ce soir https://lu.ma/par-demo-26",
          urls: [{ expandedUrl: "https://lu.ma/par-demo-26" }],
        },
      ],
    });

    const found = harness.messagesOfType("CANDIDATE_FOUND");
    assert.equal(found.length, 1);
    assert.equal(found[0].author, "mtlhost");
    assert.equal(found[0].token, "mtl-demo-26");
    assert.equal(found[0].url, "https://lu.ma/mtl-demo-26");
    assert.equal(found[0].snippet, "Meetup à Montréal ce soir");
  });
});
