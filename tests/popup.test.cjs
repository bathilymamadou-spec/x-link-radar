"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { makeI18n } = require("./i18n-mock.cjs");

globalThis.chrome = { i18n: makeI18n() };
const Lib = require("../extension/src/lib/matcher.js");

const POPUP_HTML = fs.readFileSync(path.join(__dirname, "../extension/src/popup.html"), "utf8");
const POPUP_CSS = fs.readFileSync(path.join(__dirname, "../extension/src/popup.css"), "utf8");
const POPUP_JS = fs.readFileSync(path.join(__dirname, "../extension/src/popup.js"), "utf8");

function makeClassList(el) {
  const set = new Set();
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    contains: (n) => set.has(n),
    toggle(n, force) {
      const on = force === undefined ? !set.has(n) : Boolean(force);
      if (on) set.add(n);
      else set.delete(n);
      return on;
    },
  };
}

function makeEl(tag = "div", id = "") {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    value: "",
    textContent: "",
    title: "",
    type: "",
    name: "",
    checked: false,
    disabled: false,
    hidden: false,
    tabIndex: 0,
    ariaBusy: null,
    dataset: {},
    style: {},
    parentElement: null,
    children: [],
    content: null,
    classList: null,
    get firstElementChild() { return this.children[0] || null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, extra = {}) {
      const event = { target: this, button: 0, preventDefault() {}, ...extra };
      for (const fn of listeners.get(type) || []) fn(event);
      return event;
    },
    click() { this.dispatch("click"); },
    focus() { this._doc.activeElement = this; },
    select() {},
    blur() {},
    checkVisibility() { return !this.hidden; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    toggleAttribute(k, force) {
      const on = force === undefined ? !attrs.has(k) : Boolean(force);
      if (on) attrs.set(k, "");
      else attrs.delete(k);
      return on;
    },
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = this;
        n._doc = this._doc;
        this.children.push(n);
      }
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    },
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some((c) => c.contains(target));
    },
    closest() { return null; },
    matches(sel) {
      if (sel.startsWith(".")) return this.classList.contains(sel.slice(1));
      return this.tagName.toLowerCase() === sel.toLowerCase();
    },
    querySelector(sel) {
      for (const c of this.children) {
        if (c.matches(sel)) return c;
        const hit = c.querySelector(sel);
        if (hit) return hit;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      for (const c of this.children) {
        if (c.matches(sel)) out.push(c);
        out.push(...c.querySelectorAll(sel));
      }
      return out;
    },
    cloneNode() {
      const copy = makeEl(this.tagName, this.id);
      copy._doc = this._doc;
      copy.className = this.className;
      for (const [k, v] of attrs) copy.setAttribute(k, v);
      for (const c of this.children) copy.append(c.cloneNode(true));
      return copy;
    },
    set className(val) {
      this._className = val;
      for (const n of String(val || "").split(/\s+/).filter(Boolean)) this.classList.add(n);
    },
    get className() { return this._className || ""; },
  };
  el.classList = makeClassList(el);
  return el;
}

const flush = () => new Promise((r) => setImmediate(r));

function loadPopup(initialState, { hasAccess = true } = {}) {
  const byId = new Map();
  const doc = {
    body: makeEl("body"),
    activeElement: null,
    addEventListener() {},
    documentElement: makeEl("html"),
    querySelectorAll: () => [],
    createElement(tag) { const el = makeEl(tag); el._doc = doc; return el; },
    getElementById(id) {
      if (!byId.has(id)) {
        const el = makeEl("div", id);
        el._doc = doc;
        el.parentElement = makeEl("span");
        el.parentElement._doc = doc;
        byId.set(id, el);
      }
      return byId.get(id);
    },
  };
  doc.body._doc = doc;
  doc.activeElement = doc.body;

  // Populate ids from real popup.html and wire #presetTemplate content.
  for (const m of POPUP_HTML.matchAll(/\bid="([^"]+)"/g)) doc.getElementById(m[1]);
  const presetTpl = doc.getElementById("presetTemplate");
  const tplBtn = makeEl("button");
  tplBtn._doc = doc;
  tplBtn.append(Object.assign(makeEl("span"), { _doc: doc, className: "name" }));
  tplBtn.append(Object.assign(makeEl("span"), { _doc: doc, className: "hint" }));
  presetTpl.content = { firstElementChild: tplBtn, querySelectorAll: () => [] };
  doc.getElementById("rowTemplate").content = { querySelectorAll: () => [] };

  const state = structuredClone(initialState);
  const messages = [];
  const sandbox = {
    console, URL, Set, Map, JSON, Math, Date, Number, String, Boolean, Array, Object, Promise,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    document: doc,
    navigator: { clipboard: { writeText: async () => {} } },
    XLinkRadarLib: Lib,
    chrome: {
      runtime: {
        id: "test-ext",
        lastError: null,
        onMessage: { addListener() {} },
        sendMessage(msg, cb) {
          messages.push(structuredClone(msg));
          if (msg.type === "GET_STATE") return cb(structuredClone(state));
          if (msg.type === "UPDATE_SETTINGS") {
            const incoming = msg.settings || {};
            state.settings = { ...state.settings, ...incoming };
            if (Object.hasOwn(incoming, "queryFilter")) {
              state.filtersByPrefix = { ...(state.filtersByPrefix || {}) };
              if (incoming.queryFilter) state.filtersByPrefix[state.settings.targetPrefix] = incoming.queryFilter;
              else delete state.filtersByPrefix[state.settings.targetPrefix];
            }
            return cb(structuredClone(state));
          }
          if (msg.type === "TOGGLE_ENABLED") {
            state.settings.enabled = msg.enabled;
            state.started = true;
            state.watchedTabId = msg.enabled ? 1 : null;
            return cb(structuredClone(state));
          }
          return cb(structuredClone(state));
        },
      },
      permissions: {
        contains: async () => hasAccess,
        request: async () => hasAccess,
        onAdded: { addListener() {} },
        onRemoved: { addListener() {} },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(POPUP_JS, sandbox, { filename: "popup.js" });
  return { els: Object.fromEntries([...byId]), messages, state, flush };
}

const baseState = (overrides = {}) => ({
  settings: { ...Lib.DEFAULT_SETTINGS, aliasPrefixes: [], ...(overrides.settings || {}) },
  filtersByPrefix: overrides.filtersByPrefix || {},
  history: [],
  watchedTabId: null,
  sessionHits: 0,
  seenCount: 0,
  rateLimitedUntil: 0,
  nextReloadAt: 0,
  started: Boolean(overrides.started),
  authRequired: false,
  lastAutoPausedToken: "",
});

describe("popup.js final review regressions", () => {
  it("builds full 4-item preset menu on initial render with a custom prefix", async () => {
    const p = loadPopup(baseState({ started: true, settings: { targetPrefix: "example.com/Invite/" } }));
    await p.flush();
    p.els.presetBtn.click();
    const labels = p.els.presetMenu.querySelectorAll("button").map((b) => b.querySelector(".name").textContent);
    assert.deepEqual(labels, ["Claude Pass", "TestFlight", "Luma Events", "Another link\u2026"]);
  });

  it("keeps unsaved inline filter draft across preset switch and commits it on Start watching", async () => {
    const p = loadPopup(baseState({ started: false }));
    await p.flush();
    p.els.addFilterBtn.click();
    assert.equal(p.els.filterEditor.hidden, false);
    p.els.filterInput.value = "San Francisco, New York";

    const lumaRadio = p.els.picker.querySelectorAll("input").find((r) => r.value === "luma");
    lumaRadio.dispatch("change");
    await p.flush();

    assert.equal(p.els.filterEditor.hidden, false);
    assert.equal(p.els.filterInput.value, "San Francisco, New York");
    assert.equal(p.state.settings.targetPrefix, "lu.ma/");
    assert.equal(p.state.settings.autoOpen, false);

    p.els.startBtn.click();
    await p.flush();
    assert.equal(p.state.settings.targetPrefix, "lu.ma/");
    assert.equal(p.state.settings.queryFilter, "San Francisco OR New York");
    assert.equal(p.state.settings.enabled, true);
    assert.equal(p.state.filtersByPrefix["lu.ma/"], "San Francisco OR New York");
  });

  it("closes unmodified filter editor on preset switch and restores target remembered filter", async () => {
    const p = loadPopup(
      baseState({
        started: true,
        settings: { targetPrefix: "claude.ai/referral/", queryFilter: "AI" },
        filtersByPrefix: { "claude.ai/referral/": "AI", "lu.ma/": "Montreal" },
      })
    );
    await p.flush();
    p.els.editFilterBtn.click();
    assert.equal(p.els.filterEditor.hidden, false);
    assert.equal(p.els.filterInput.value, "AI");

    const lumaRadio = p.els.picker.querySelectorAll("input").find((r) => r.value === "luma");
    lumaRadio.dispatch("change");
    await p.flush();

    assert.equal(p.els.filterEditor.hidden, true);
    assert.equal(p.state.settings.queryFilter, "Montreal");
    assert.equal(p.els.filterChipText.textContent, "Filter: Montreal");
  });

  it("normalizes mixed-case pasted preset prefix and preserves custom overrides on re-select", async () => {
    const p = loadPopup(baseState({ started: true, settings: { targetPrefix: "claude.ai/referral/", autoOpen: false, maxAgeSec: 45 } }));
    await p.flush();

    // Re-selecting already-active preset preserves customized autoOpen/maxAgeSec.
    const claudeRadio = p.els.picker.querySelectorAll("input").find((r) => r.value === "claude");
    claudeRadio.dispatch("change");
    await p.flush();
    assert.equal(p.state.settings.autoOpen, false);
    assert.equal(p.state.settings.maxAgeSec, 45);

    // Pasting mixed-case preset resolves to canonical Claude preset.
    p.els.targetPrefix.value = "Claude.ai/Referral/";
    p.els.targetPrefix.dispatch("change");
    await p.flush();
    assert.equal(p.state.settings.targetPrefix, "claude.ai/referral/");
  });

  it("uses overflow-x: clip on html, body in popup.css so preset menu is not clipped", () => {
    const rule = POPUP_CSS.match(/html,\s*body\s*\{[^}]*\}/);
    assert.ok(rule, "html, body rule exists");
    assert.match(rule[0], /overflow-x:\s*clip\s*;/);
    assert.doesNotMatch(rule[0], /overflow-x:\s*hidden/);
  });
});
