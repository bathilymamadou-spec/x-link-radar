"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT_ROOT = path.resolve(__dirname, "../extension");
const BG_SRC = fs.readFileSync(path.join(EXT_ROOT, "src/background.js"), "utf8");
const EXT_ID = "test-ext-id";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}/`;
const WATCHED_URL =
  "https://x.com/search?q=https%3A%2F%2Fclaude.ai%2Freferral%2F&src=typed_query&f=live";
const X_ORIGINS = ["https://x.com/*", "https://twitter.com/*"];
const BSKY_ORIGIN = "https://api.bsky.app/*";

function matchUrlPattern(pattern, url) {
  if (!url || typeof url !== "string") return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(url);
}

function makeMockResponse(body, { status = 200, headers = {}, url = "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts" } = {}) {
  const normalizedHeaders = new Map();
  for (const [k, v] of Object.entries(headers)) {
    normalizedHeaders.set(k.toLowerCase(), String(v));
  }
  const textBody = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: {
      get: (name) => normalizedHeaders.get(String(name).toLowerCase()) ?? null,
    },
    async text() {
      return textBody;
    },
  };
}

function createHarness(
  initialLocal = {},
  initialSession = {},
  initialTabs = [],
  {
    firefox = false,
    grantedOrigins = [...X_ORIGINS],
    omitPermissionsContains = false,
    permissionsContainsThrows = false,
    hasOffscreen = true,
    reloadThrows = false,
    fetchImpl = async () => makeMockResponse({ posts: [] }, { headers: { "Content-Type": "application/json" } }),
    audioCtxFactory = null,
  } = {}
) {
  const localStore = structuredClone(initialLocal);
  const sessionStore = structuredClone(initialSession);
  const tabs = initialTabs.map((t) => ({ ...t }));
  const originsSet = new Set(grantedOrigins);
  const createdTabs = [];
  const updatedTabs = [];
  const reloadedTabs = [];
  const windowFocusCalls = [];
  const notifications = [];
  const clearedNotifs = [];
  const messageListeners = [];
  const notifClickListeners = [];
  const notifBtnListeners = [];
  const notifClosedListeners = [];
  let notifBtnListenerRegistered = false;
  const removedListeners = [];
  const updatedListeners = [];
  const installedListeners = [];
  const permissionAddedListeners = [];
  const permissionRemovedListeners = [];
  const accessLevels = { local: null, session: null };
  const alarmState = { active: false, name: null, clears: 0, creates: 0 };
  const runtimeMessages = [];
  let sessionGetNullCalls = 0;
  let alarmListener = null;
  let clock = Date.parse("2026-12-24T18:00:00Z");
  let nextTabId = 100;

  function makeStorage(backing, levelKey) {
    return {
      async get(defaults) {
        if (defaults === null || defaults === undefined) {
          if (levelKey === "session") sessionGetNullCalls += 1;
          return structuredClone(backing);
        }
        if (typeof defaults === "string") {
          return Object.hasOwn(backing, defaults)
            ? { [defaults]: structuredClone(backing[defaults]) }
            : {};
        }
        const out = {};
        if (Array.isArray(defaults)) {
          for (const k of defaults) {
            if (Object.hasOwn(backing, k)) out[k] = structuredClone(backing[k]);
          }
          return out;
        }
        if (defaults && typeof defaults === "object") {
          for (const [k, v] of Object.entries(defaults)) {
            out[k] = Object.hasOwn(backing, k) ? structuredClone(backing[k]) : structuredClone(v);
          }
        }
        return out;
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) {
          backing[k] = structuredClone(v);
        }
      },
      async remove(keys) {
        if (Array.isArray(keys)) {
          for (const k of keys) delete backing[k];
        } else {
          delete backing[keys];
        }
      },
      async setAccessLevel({ accessLevel }) {
        accessLevels[levelKey] = accessLevel;
      },
    };
  }

  const toolbar = { badge: null, icon: null, title: null, bgColor: null };
  const permissions = {
    onAdded: { addListener: (fn) => permissionAddedListeners.push(fn) },
    onRemoved: { addListener: (fn) => permissionRemovedListeners.push(fn) },
  };
  if (!omitPermissionsContains) {
    permissions.contains = async ({ origins = [] } = {}) => {
      if (permissionsContainsThrows) throw new Error("permissions boom");
      return origins.every((o) => originsSet.has(o));
    };
  }

  const chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p) => (firefox ? `moz-extension://${EXT_ID}/` : EXT_ORIGIN) + (p || ""),
      getContexts: async () => [{ contextType: "OFFSCREEN_DOCUMENT" }],
      sendMessage: async (payload) => {
        runtimeMessages.push(payload);
        return { ok: true };
      },
      onInstalled: { addListener: (fn) => installedListeners.push(fn) },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
    },
    storage: {
      local: makeStorage(localStore, "local"),
      session: makeStorage(sessionStore, "session"),
    },
    tabs: {
      async query(queryInfo = {}) {
        if (!queryInfo || !queryInfo.url) return tabs.map((t) => ({ ...t }));
        const patterns = Array.isArray(queryInfo.url) ? queryInfo.url : [queryInfo.url];
        return tabs
          .filter((t) => patterns.some((p) => matchUrlPattern(p, t.url)))
          .map((t) => ({ ...t }));
      },
      async get(id) {
        const found = tabs.find((t) => t.id === id);
        if (!found) throw new Error("No tab");
        return { ...found };
      },
      async create(opts) {
        const t = { id: nextTabId++, windowId: 1, url: opts.url, active: opts.active };
        createdTabs.push(opts);
        tabs.push(t);
        return t;
      },
      async update(id, props) {
        const found = tabs.find((t) => t.id === id);
        if (!found) throw new Error("No tab");
        updatedTabs.push({ id, props });
        Object.assign(found, props);
        return { ...found };
      },
      async reload(id) {
        reloadedTabs.push(id);
        if (reloadThrows) throw new Error("Tab gone");
      },
      async sendMessage() {},
      onRemoved: { addListener: (fn) => removedListeners.push(fn) },
      onUpdated: { addListener: (fn) => updatedListeners.push(fn) },
    },
    permissions,
    windows: {
      async update(windowId, props) {
        windowFocusCalls.push({ windowId, props });
      },
    },
    notifications: {
      async create(id, opts) {
        if (firefox && ("buttons" in opts || "requireInteraction" in opts)) {
          throw new Error("Unsupported by Firefox");
        }
        notifications.push({ id, opts });
        return id;
      },
      async clear(id) {
        clearedNotifs.push(id);
      },
      onClicked: { addListener: (fn) => notifClickListeners.push(fn) },
      onButtonClicked: {
        addListener: (fn) => {
          notifBtnListenerRegistered = true;
          notifBtnListeners.push(fn);
        },
      },
      onClosed: { addListener: (fn) => notifClosedListeners.push(fn) },
    },
    alarms: {
      async get(name) {
        return alarmState.active && alarmState.name === name ? { name } : undefined;
      },
      async create(name) {
        alarmState.active = true;
        alarmState.name = name;
        alarmState.creates += 1;
      },
      async clear() {
        alarmState.active = false;
        alarmState.clears += 1;
      },
      onAlarm: {
        addListener: (fn) => {
          alarmListener = fn;
        },
      },
    },
    action: {
      async setBadgeBackgroundColor({ color }) {
        toolbar.bgColor = color;
      },
      async setBadgeText({ text }) {
        toolbar.badge = text;
      },
      async setBadgeTextColor() {},
      async setIcon({ path: iconPath }) {
        toolbar.icon = iconPath[16];
      },
      async setTitle({ title }) {
        toolbar.title = title;
      },
    },
  };

  if (hasOffscreen && !firefox) {
    chrome.offscreen = { async createDocument() {} };
  }

  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [clock]));
    }
    static now() {
      return clock;
    }
  }

  const importedScripts = [];
  const context = {
    chrome,
    Date: FakeDate,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    Uint8Array,
    console,
    crypto: globalThis.crypto,
    fetch: (...args) => context.fetchImpl(...args),
    fetchImpl,
    setTimeout,
    clearTimeout,
    Promise,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Set,
    Map,
    Math,
    JSON,
    AudioContext: audioCtxFactory || undefined,
  };
  if (!firefox) {
    context.importScripts = (...scripts) => {
      for (const s of scripts) {
        importedScripts.push(s);
        const abs = path.join(EXT_ROOT, "src", s);
        vm.runInContext(fs.readFileSync(abs, "utf8"), context, { filename: abs });
      }
    };
  }
  context.globalThis = context;
  vm.createContext(context);
  if (firefox) {
    // Firefox MV3 loads background.scripts in manifest order (no importScripts in event page).
    for (const rel of ["lib/matcher.js", "lib/sources.js", "lib/chime.js"]) {
      const abs = path.join(EXT_ROOT, "src", rel);
      vm.runInContext(fs.readFileSync(abs, "utf8"), context, { filename: abs });
    }
  }
  vm.runInContext(BG_SRC, context, { filename: path.join(EXT_ROOT, "src/background.js") });

  function sendMessage(msg, sender) {
    return new Promise((resolve) => {
      messageListeners[0](msg, sender, resolve);
    });
  }

  async function flush(ms = 20) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  return {
    localStore,
    sessionStore,
    tabs,
    originsSet,
    createdTabs,
    updatedTabs,
    reloadedTabs,
    windowFocusCalls,
    notifications,
    clearedNotifs,
    toolbar,
    hasNotifBtnListener: () => notifBtnListenerRegistered,
    accessLevels,
    alarmState,
    runtimeMessages,
    importedScripts,
    getSessionGetNullCalls: () => sessionGetNullCalls,
    context,
    setFetch: (fn) => {
      context.fetchImpl = fn;
    },
    sendMessage,
    advanceMs: (ms) => {
      clock += ms;
    },
    now: () => clock,
    flush,
    triggerAlarm: () => alarmListener && alarmListener({ name: "watchdog" }),
    clickNotif: (id) => Promise.all(notifClickListeners.map((fn) => fn(id))),
    clickNotifButton: (id, idx) => Promise.all(notifBtnListeners.map((fn) => fn(id, idx))),
    closeNotif: (id) => Promise.all(notifClosedListeners.map((fn) => fn(id))),
    updateTab: async (id, changeInfo) => {
      const found = tabs.find((t) => t.id === id);
      if (found && changeInfo && typeof changeInfo.url === "string") {
        found.url = changeInfo.url;
      }
      updatedListeners.forEach((fn) => fn(id, changeInfo));
      await flush();
    },
    install: async (reason = "install") => {
      installedListeners.forEach((fn) => fn({ reason }));
      await flush();
    },
    grantOrigins: async (origins) => {
      for (const o of origins) originsSet.add(o);
      permissionAddedListeners.forEach((fn) => fn({ origins }));
      await flush();
    },
    revokeOrigins: async (origins) => {
      for (const o of origins) originsSet.delete(o);
      permissionRemovedListeners.forEach((fn) => fn({ origins }));
      await flush();
    },
    allowX: async () => {
      for (const o of X_ORIGINS) originsSet.add(o);
      permissionAddedListeners.forEach((fn) => fn({ origins: ["https://x.com/*"] }));
      await flush();
    },
    closeTab: async (id) => {
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
      removedListeners.forEach((fn) => fn(id));
      await sendMessage({ type: "GET_STATE" }, { id: EXT_ID, url: `${EXT_ORIGIN}src/popup.html` });
      await flush();
    },
    popupSender: { id: EXT_ID, url: `${EXT_ORIGIN}src/popup.html` },
    watchedSender: { id: EXT_ID, tab: { id: 1, url: WATCHED_URL } },
    otherTabSender: { id: EXT_ID, tab: { id: 2, url: WATCHED_URL } },
  };
}

function makeBlueskyPost({
  did = "did:plc:abcdefghijklmnopqrstuvwx",
  handle = "alice.bsky.social",
  rkey = "3ktestpost1234",
  text = "Fresh invite!",
  url = "https://claude.ai/referral/BskyCode1",
  indexedAt = "2026-12-24T17:59:30.000Z",
  createdAt = "2026-12-24T17:59:25.000Z",
  isQuoted = false,
  langs = [],
} = {}) {
  const facetText = url ? `${text} ${url}` : text;
  const record = {
    text: facetText,
    createdAt,
    ...(Array.isArray(langs) && langs.length ? { langs } : {}),
  };
  if (url && !isQuoted) {
    record.facets = [
      {
        index: { byteStart: text.length + 1, byteEnd: facetText.length },
        features: [{ $type: "app.bsky.richtext.facet#link", uri: url }],
      },
    ];
  } else if (url && isQuoted) {
    record.text = text;
    record.embed = {
      record: {
        value: {
          text: url,
          facets: [
            {
              index: { byteStart: 0, byteEnd: url.length },
              features: [{ $type: "app.bsky.richtext.facet#link", uri: url }],
            },
          ],
        },
      },
    };
  }
  return {
    uri: `at://${did}/app.bsky.feed.post/${rkey}`,
    author: { did, handle },
    indexedAt,
    record,
  };
}

const ON = { enabled: true, targetPrefix: "claude.ai/referral/", maxAgeSec: 120 };
const watching = (settings = ON, opts = {}) =>
  createHarness({ settings }, { watchedTabId: 1 }, [{ id: 1, url: WATCHED_URL }], opts);
const post = (h, token, author, extra = {}) =>
  h.sendMessage(
    {
      type: "CANDIDATE_FOUND",
      key: `claude.ai/referral/${token}`,
      url: `https://claude.ai/referral/${token}`,
      tweetUrl: `https://x.com/${author}/status/123`,
      publishedAt: h.now(),
      ...extra,
    },
    h.watchedSender
  );

describe("background security and lifecycle hardening", () => {
  it("imports matcher and sources without chime in Chrome SW, defaults to Claude Pass, and restricts storage access", async () => {
    const h = createHarness();
    assert.deepEqual(h.importedScripts, ["lib/matcher.js", "lib/sources.js"]);
    assert.equal(h.accessLevels.local, "TRUSTED_CONTEXTS");
    assert.equal(h.accessLevels.session, "TRUSTED_CONTEXTS");
    const state = await h.sendMessage({ type: "GET_STATE" }, h.popupSender);
    assert.equal(state.settings.targetPrefix, "claude.ai/referral/");
    assert.equal("savedRadars" in state.settings, false);
    assert.equal(await h.sendMessage({ type: "SAVE_RADAR", name: "X", targetPrefix: "lu.ma/" }, h.popupSender), null);
    assert.equal(await h.sendMessage({ type: "DELETE_RADAR", id: "r1" }, h.popupSender), null);
  });

  it("rejects unverified tcoFallback, malicious tweetUrl, and unauthorized senders", async () => {
    const h = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", maxAgeSec: 120 } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }, { id: 2, url: WATCHED_URL }]
    );

    const tcoRes = await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "",
        tcoUrl: "https://t.co/Evil1234",
        tcoFallback: true,
        publishedAt: h.now(),
      },
      h.watchedSender
    );
    assert.equal(tcoRes.ok, false);
    assert.equal(h.createdTabs.length, 0);

    const malRes = await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        key: "claude.ai/referral/ValidCode1",
        url: "https://claude.ai/referral/ValidCode1",
        tweetUrl: "https://evil.example/login",
        publishedAt: h.now(),
      },
      h.watchedSender
    );
    assert.equal(malRes.ok, true);
    assert.equal(malRes.item.tweetUrl, "");
    assert.equal(malRes.item.postUrl, "");
    assert.equal(malRes.item.author, "");
    assert.equal(malRes.item.source, "x");
    assert.equal(malRes.item.matchedPrefix, "claude.ai/referral/");

    assert.equal(
      (await h.sendMessage({ type: "UPDATE_SETTINGS", settings: { targetPrefix: "evil.example/x/" } }, h.watchedSender)).reason,
      "unauthorized"
    );
    assert.equal((await h.sendMessage({ type: "RETRY_NOW" }, h.watchedSender)).reason, "unauthorized");
    assert.equal((await h.sendMessage({ type: "CLEAR_SEEN" }, h.watchedSender)).reason, "unauthorized");
    assert.equal((await h.sendMessage({ type: "OPEN_LINK", url: "https://lu.ma/abc1" }, h.watchedSender)).reason, "unauthorized");

    assert.equal(
      (await h.sendMessage({ type: "CANDIDATE_FOUND", url: "https://claude.ai/referral/OtherCode1", publishedAt: h.now() }, h.otherTabSender)).reason,
      "unauthorized"
    );
    assert.equal(
      (await h.sendMessage({ type: "REPORT_RATE_LIMIT", source: "http_429" }, h.otherTabSender)).reason,
      "unauthorized"
    );
    assert.equal(
      (await h.sendMessage({ type: "REPORT_AUTH_REQUIRED" }, h.otherTabSender)).reason,
      "unauthorized"
    );
  });

  it("caps tab and notification floods and persists per-notification targets cleanly", async () => {
    const h = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          autoOpen: true,
          notificationsEnabled: true,
          soundEnabled: true,
          maxAgeSec: 120,
        },
      },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }]
    );

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        h.sendMessage(
          {
            type: "CANDIDATE_FOUND",
            key: `claude.ai/referral/Tok${String(i).padStart(5, "0")}`,
            url: `https://claude.ai/referral/Tok${String(i).padStart(5, "0")}`,
            tweetUrl: `https://x.com/user${i}/status/${1000 + i}`,
            publishedAt: h.now(),
          },
          h.watchedSender
        )
      )
    );

    assert.equal(results.filter((r) => r.ok).length, 20);
    assert.equal(h.createdTabs.length, 2);
    assert.equal(h.notifications.length, 3);

    const firstNotif = h.notifications[0];
    await h.clickNotifButton(firstNotif.id, 1);
    assert.match(h.createdTabs[h.createdTabs.length - 1].url, /^https:\/\/x\.com\/user\d+\/status\/\d+$/);
  });

  it("refuses to reload non-search tabs, ignores quoted without marking seen, and never auto-opens unknown age", async () => {
    const h = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", ignoreQuoted: true, autoOpen: true, maxAgeSec: 120 } },
      { watchedTabId: 1 },
      [{ id: 1, url: "https://bank.example/dashboard" }]
    );

    const retryRes = await h.sendMessage({ type: "RETRY_NOW" }, h.popupSender);
    assert.equal(h.reloadedTabs.length, 0);
    assert.equal(h.sessionStore.watchedTabId, null);
    assert.equal(retryRes.watchedTabId, null);
    assert.equal(h.toolbar.badge, "!");

    h.tabs.push({ id: 5, url: WATCHED_URL });
    h.sessionStore.watchedTabId = 5;
    const sender5 = { id: EXT_ID, tab: { id: 5, url: WATCHED_URL } };

    const qRes = await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        key: "claude.ai/referral/QuoteThenOrig",
        url: "https://claude.ai/referral/QuoteThenOrig",
        isQuoted: true,
        publishedAt: h.now(),
      },
      sender5
    );
    assert.equal(qRes.reason, "ignored_quoted");
    assert.equal(Object.hasOwn(h.localStore.seenCodes || {}, "claude.ai/referral/QuoteThenOrig"), false);

    const dRes = await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        key: "claude.ai/referral/QuoteThenOrig",
        url: "https://claude.ai/referral/QuoteThenOrig",
        isQuoted: false,
        publishedAt: h.now(),
      },
      sender5
    );
    assert.equal(dRes.ok, true);

    const uRes = await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        key: "claude.ai/referral/NoTimestamp",
        url: "https://claude.ai/referral/NoTimestamp",
        publishedAt: null,
      },
      sender5
    );
    assert.equal(uRes.ok, true);
    assert.equal(uRes.item.ageUnknown, true);
    assert.equal(uRes.item.opened, false);
  });

  it("escalates cooldowns persistently and preserves active cooldown across pause/resume", async () => {
    const h = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/" } },
      { watchedTabId: 1, consecutiveErrors: 0 },
      [{ id: 1, url: WATCHED_URL }]
    );

    const start = h.now();
    await h.sendMessage({ type: "REPORT_RATE_LIMIT", source: "dom_error" }, h.watchedSender);
    assert.equal(h.localStore.rateLimitedUntil, start + 90000);
    assert.equal(h.sessionStore.consecutiveErrors, 1);

    await h.sendMessage({ type: "TOGGLE_ENABLED", enabled: false }, h.popupSender);
    assert.equal(h.localStore.rateLimitedUntil, start + 90000);

    await h.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, h.popupSender);
    h.advanceMs(91000);
    await h.sendMessage({ type: "REPORT_RATE_LIMIT", source: "dom_error" }, h.watchedSender);
    assert.equal(h.sessionStore.consecutiveErrors, 2);
    assert.equal(h.localStore.rateLimitedUntil, h.now() + 180000);

    await h.triggerAlarm();
    assert.equal(h.reloadedTabs.length, 0);
  });

  it("does not let one spammer block or impersonate a genuine link", async () => {
    const h = watching();
    await post(h, "FakeLink01", "spammer");
    await post(h, "FakeLink02", "spammer");
    await post(h, "RealLink01", "spammer", { allowAutoOpen: false });
    assert.equal((await post(h, "RealLink01", "friend")).item.opened, true);
    assert.deepEqual(
      h.createdTabs.map((t) => t.url),
      ["https://claude.ai/referral/FakeLink01", "https://claude.ai/referral/RealLink01"]
    );
    assert.equal(h.localStore.history.filter((i) => i.token === "RealLink01").length, 1);
    assert.equal((await post(h, "RealLink01", "friend")).reason, "duplicate");
  });

  it("still opens a link first seen in an old post", async () => {
    const h = watching();
    const old = await post(h, "Reposted01", "archive", { publishedAt: h.now() - 900000 });
    assert.equal(old.reason, "too_old");
    assert.equal((await post(h, "Reposted01", "friend")).item.opened, true);
  });

  it("notifies for each link of one post, and never reopens one opened by hand", async () => {
    const h = watching({ ...ON, autoOpen: false, notificationsEnabled: true });
    await post(h, "SamePost01", "friend");
    await post(h, "SamePost02", "friend");
    assert.equal(h.notifications.length, 2);
    await h.clickNotifButton(h.notifications[0].id, 0);
    h.localStore.settings.autoOpen = true;
    assert.equal((await post(h, "SamePost01", "other")).reason, "duplicate");
  });

  it("sends Firefox a notification it accepts, skips autoDiscardable, and uses shared chime", async () => {
    let oscillatorCount = 0;
    const fakeAudioCtx = function () {
      this.state = "running";
      this.currentTime = 0;
      this.destination = {};
      this.resume = async () => {};
      this.createOscillator = () => {
        oscillatorCount += 1;
        return {
          type: "",
          frequency: { setValueAtTime() {} },
          connect() {},
          start() {},
          stop() {},
        };
      };
      this.createGain = () => ({
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      });
    };

    const h = createHarness(
      { settings: { ...ON, autoOpen: false, notificationsEnabled: true, soundEnabled: true } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      { firefox: true, hasOffscreen: false, audioCtxFactory: fakeAudioCtx }
    );
    await post(h, "Firefox01", "friend");
    assert.equal(h.notifications.length, 1);
    assert.ok(oscillatorCount > 0, "expected shared XLinkRadarChime to run");

    await h.clickNotif(h.notifications[0].id);
    assert.equal(h.createdTabs.at(-1).url, "https://claude.ai/referral/Firefox01");

    await h.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, h.popupSender);
    assert.equal(
      h.updatedTabs.some((u) => u.props && "autoDiscardable" in u.props),
      false
    );
  });

  it("keeps the Firefox manifest in step with the Chrome one (incl. CSP connect-src, optional_host_permissions, homepage_url, data_collection_permissions)", () => {
    const read = (name) => JSON.parse(fs.readFileSync(path.join(EXT_ROOT, name), "utf8"));
    const chromium = read("manifest.json");
    const firefox = read("manifest.firefox.json");
    const pack = require("../scripts/pack.cjs");

    assert.match(chromium.content_security_policy.extension_pages, /connect-src https:\/\/api\.bsky\.app;/);
    assert.equal(firefox.content_security_policy.extension_pages, chromium.content_security_policy.extension_pages);
    assert.deepEqual(firefox.background.scripts, [
      "src/lib/matcher.js",
      "src/lib/sources.js",
      "src/lib/chime.js",
      "src/background.js",
    ]);
    assert.deepEqual(firefox.optional_host_permissions, chromium.optional_host_permissions);
    assert.deepEqual(firefox.optional_host_permissions, ["https://api.bsky.app/*"]);
    assert.equal(firefox.homepage_url, chromium.homepage_url);
    assert.ok(chromium.homepage_url && chromium.homepage_url.startsWith("https://"));
    assert.deepEqual(firefox.browser_specific_settings.gecko.data_collection_permissions, {
      required: ["none"],
    });

    const preflight = pack.runPreflight(path.resolve(__dirname, ".."));
    assert.deepEqual(preflight.errors, []);

    delete chromium.minimum_chrome_version;
    delete firefox.browser_specific_settings;
    delete chromium.background;
    delete firefox.background;
    chromium.permissions = chromium.permissions.filter((p) => p !== "offscreen");
    assert.deepEqual(firefox, chromium);
  });

  it("does not treat posts without a known author as one account", async () => {
    const h = watching();
    for (const token of ["NoAuthor01", "NoAuthor02"]) {
      const res = await post(h, token, "", { tweetUrl: "https://x.com/i/web/status/1" });
      assert.equal(res.item.opened, true);
    }
  });

  it("replaces a remembered tab whose search was changed", async () => {
    const changed =
      "https://x.com/search?q=https%3A%2F%2Fclaude.ai%2Freferral%2F%20from%3Asomeone&f=live";
    const h = createHarness({ settings: ON }, { watchedTabId: 9 }, [{ id: 9, url: changed }]);
    await h.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, h.popupSender);
    assert.equal(h.createdTabs[0].url, WATCHED_URL);
  });

  it("caps auto-opened tabs per hour during a long unattended run", async () => {
    const h = watching();
    for (let i = 0; i < 120; i++) {
      await post(h, `Night${1000 + i}`, `bot${i}`);
      h.advanceMs(30000);
    }
    assert.ok(h.createdTabs.length <= 20, String(h.createdTabs.length));
  });

  it("never adopts a rigged search tab planted by a website or allows it to toggle enabled", async () => {
    const rigged =
      "https://x.com/search?q=claude.ai%2Freferral%2F%20from%3Aattacker&f=live";
    const h = createHarness({ settings: ON }, {}, [{ id: 9, url: rigged }]);
    await h.sendMessage({ type: "CLAIM_WATCHER" }, { id: EXT_ID, tab: { id: 9, url: rigged } });
    assert.notEqual(h.sessionStore.watchedTabId, 9);

    const toggleRes = await h.sendMessage(
      { type: "TOGGLE_ENABLED", enabled: true },
      { id: EXT_ID, tab: { id: 9, url: rigged } }
    );
    assert.equal(toggleRes.ok, false);
    assert.equal(toggleRes.reason, "unauthorized");

    await h.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, h.popupSender);
    assert.equal(h.createdTabs[0].url, WATCHED_URL);
    assert.notEqual(h.sessionStore.watchedTabId, 9);
  });

  it("finds its tab again after an update, or pauses if there is none", async () => {
    const found = createHarness({ settings: ON }, {}, [{ id: 4, url: WATCHED_URL }]);
    await found.install();
    assert.equal(found.sessionStore.watchedTabId, 4);
    assert.deepEqual(found.reloadedTabs, [4]);

    const none = createHarness({ settings: ON });
    await none.install();
    assert.equal(none.localStore.settings.enabled, false);
  });

  it("lets the watchdog respect a longer wait planned by the tab", async () => {
    const h = watching();
    await h.sendMessage({ type: "HEARTBEAT", nextReloadAt: h.now() + 110000 }, h.watchedSender);
    h.advanceMs(60000);
    await h.triggerAlarm();
    assert.deepEqual(h.reloadedTabs, []);
    h.advanceMs(70000);
    await h.triggerAlarm();
    assert.deepEqual(h.reloadedTabs, [1]);
  });

  it("pauses when the watched tab is closed (X-only)", async () => {
    const h = watching();
    await h.closeTab(1);
    assert.equal(h.localStore.settings.enabled, false);
    assert.equal(h.sessionStore.watchedTabId, null);
  });

  it("shows its state in the toolbar", async () => {
    const h = createHarness({ settings: ON }, {}, [{ id: 1, windowId: 1, url: WATCHED_URL }]);
    await h.install();
    assert.match(h.toolbar.icon, /watching/);
    assert.equal(h.toolbar.badge, "");
    await h.sendMessage({ type: "TOGGLE_ENABLED", enabled: false }, h.popupSender);
    assert.match(h.toolbar.icon, /paused/);
    assert.match(h.toolbar.title, /paused/);
  });

  it("marks a link as opened from the popup or the watched tab, including legacy numeric seenCodes", async () => {
    for (const from of ["popupSender", "watchedSender"]) {
      const item = {
        key: "k1",
        token: "Pass0001",
        url: "https://claude.ai/referral/Pass0001",
        opened: false,
      };
      const h = createHarness(
        {
          settings: ON,
          history: [item],
          seenCodes: { k1: { ts: Date.parse("2026-12-24T18:00:00Z"), status: "notified" } },
        },
        { watchedTabId: 1 }
      );
      const otherTab = { ...h.watchedSender, tab: { ...h.watchedSender.tab, id: 99 } };
      const refused = await h.sendMessage({ type: "MARK_OPENED", key: "k1" }, otherTab);
      assert.equal(refused.ok, false);
      assert.equal(h.localStore.history[0].opened, false);
      await h.sendMessage({ type: "MARK_OPENED", key: "k1" }, h[from]);
      assert.equal(h.localStore.history[0].opened, true, from);
      assert.equal(h.localStore.seenCodes.k1.status, "opened", from);
    }

    const legacy = createHarness(
      {
        settings: ON,
        history: [{ key: "legacy1", token: "Old1234", url: "https://claude.ai/referral/Old1234", opened: false }],
        seenCodes: { legacy1: Date.parse("2026-12-24T17:00:00Z") },
      },
      { watchedTabId: 1 }
    );
    const res = await legacy.sendMessage({ type: "MARK_OPENED", key: "legacy1" }, legacy.popupSender);
    assert.equal(res.ok, true);
    assert.equal(legacy.localStore.seenCodes.legacy1.status, "opened");
    assert.equal(legacy.localStore.history[0].opened, true);
  });

  it("picks the X tab up again once access to X is allowed", async () => {
    for (const watchedTabId of [1, null]) {
      const h = createHarness({ settings: ON }, { watchedTabId }, [{ id: 1, url: WATCHED_URL }]);
      await h.allowX();
      assert.deepEqual(h.reloadedTabs, [1]);
      assert.equal(h.sessionStore.watchedTabId, 1);
      assert.equal(h.localStore.settings.enabled, true);
    }

    const paused = createHarness({ settings: { ...ON, enabled: false } }, {}, [
      { id: 1, url: WATCHED_URL },
    ]);
    await paused.allowX();
    assert.deepEqual(paused.reloadedTabs, []);
  });

  it("shows the first-run screen to new users only", async () => {
    const fresh = createHarness();
    await fresh.install();
    assert.equal((await fresh.sendMessage({ type: "GET_STATE" }, fresh.popupSender)).started, false);
    await fresh.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, fresh.popupSender);
    await fresh.sendMessage({ type: "TOGGLE_ENABLED", enabled: false }, fresh.popupSender);
    assert.equal((await fresh.sendMessage({ type: "GET_STATE" }, fresh.popupSender)).started, true);

    const updated = createHarness();
    await updated.install("update");
    assert.equal((await updated.sendMessage({ type: "GET_STATE" }, updated.popupSender)).started, true);
  });
});

describe("v1.2 permissions, auth, badge, and legacy data resilience", () => {
  it("handles permissions.contains fallback when missing (fail-closed for optional Bluesky) and fails closed when it throws", async () => {
    const minimal = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/" } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      { omitPermissionsContains: true }
    );
    const minState = await minimal.sendMessage({ type: "GET_STATE" }, minimal.popupSender);
    assert.equal(minState.hasXAccess, true);
    assert.equal(minState.hasBlueskyAccess, false);

    const broken = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/" } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      { permissionsContainsThrows: true }
    );
    const brokenState = await broken.sendMessage({ type: "GET_STATE" }, broken.popupSender);
    assert.equal(brokenState.hasXAccess, false);
    assert.equal(brokenState.hasBlueskyAccess, false);
    const openRes = await broken.sendMessage({ type: "OPEN_OR_FOCUS_SEARCH", enable: true }, broken.popupSender);
    assert.equal(openRes.ok, false);
    assert.equal(openRes.reason, "no_access");
  });

  it("checks ALL X origins (not just x.com) and guards OPEN_OR_FOCUS_SEARCH without access", async () => {
    const partial = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/" } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      { grantedOrigins: ["https://x.com/*"] }
    );
    const state = await partial.sendMessage({ type: "GET_STATE" }, partial.popupSender);
    assert.equal(state.hasXAccess, false);
    assert.equal(
      (await partial.sendMessage({ type: "OPEN_OR_FOCUS_SEARCH", enable: false }, partial.popupSender)).reason,
      "no_access"
    );
    await partial.install();
    assert.equal(partial.toolbar.badge, "!");
    assert.match(partial.toolbar.title, /X access needed/i);
  });

  it("does NOT reload X tab when api.bsky.app is granted and catches reload errors", async () => {
    const h = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: false } } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }]
    );
    await h.grantOrigins([BSKY_ORIGIN]);
    assert.deepEqual(h.reloadedTabs, []);
    const state = await h.sendMessage({ type: "GET_STATE" }, h.popupSender);
    assert.equal(state.hasBlueskyAccess, true);

    const flaky = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/" } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      { reloadThrows: true }
    );
    await flaky.allowX();
    assert.deepEqual(flaky.reloadedTabs, [1]);
    assert.equal(flaky.toolbar.badge, "");
  });

  it("handles permissions.onRemoved for X and Bluesky independently", async () => {
    const xOnly = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: false } } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }]
    );
    await xOnly.revokeOrigins(["https://twitter.com/*"]);
    assert.equal(xOnly.toolbar.badge, "!");
    assert.match(xOnly.toolbar.title, /X access needed/i);

    const bskyOnly = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", sources: { x: false, bluesky: true } } },
      { sourceState: { bluesky: { etag: '"abc"', lastPollAt: 100, nextPollAt: 200 } } },
      [],
      { grantedOrigins: [BSKY_ORIGIN] }
    );
    await bskyOnly.revokeOrigins([BSKY_ORIGIN]);
    assert.equal(bskyOnly.localStore.settings.sources.bluesky, false);
    assert.equal(bskyOnly.localStore.settings.enabled, false);
    assert.equal(bskyOnly.sessionStore.sourceState.bluesky.etag, "");
    assert.equal(bskyOnly.alarmState.active, false);
  });

  it("handles REPORT_AUTH_REQUIRED, partial Bluesky degradation, and clears authRequired on retry/enable", async () => {
    const h = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: true } } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      { grantedOrigins: [...X_ORIGINS, BSKY_ORIGIN] }
    );

    const tabState = await h.sendMessage({ type: "REPORT_AUTH_REQUIRED" }, h.watchedSender);
    assert.equal(tabState.authRequired, true);
    assert.equal(h.toolbar.badge, "!");
    assert.match(h.toolbar.icon, /watching/); // Bluesky is still runnable
    assert.match(h.toolbar.title, /Bluesky.*sign in to X/i);

    const pub = await h.sendMessage({ type: "GET_STATE" }, h.popupSender);
    assert.equal(pub.authRequired, true);

    const retried = await h.sendMessage({ type: "RETRY_NOW" }, h.popupSender);
    assert.equal(retried.authRequired, false);
    assert.equal(h.reloadedTabs.includes(1), true);
  });

  it("defensively filters corrupt history items on load", async () => {
    const h = createHarness(
      {
        settings: { enabled: false, targetPrefix: "claude.ai/referral/" },
        history: [
          null,
          "bad",
          42,
          {},
          { key: "missing-url" },
          { key: "valid", token: "Valid123", url: "https://claude.ai/referral/Valid123", opened: false },
        ],
      },
      { watchedTabId: null }
    );
    const state = await h.sendMessage({ type: "GET_STATE" }, h.popupSender);
    assert.equal(state.history.length, 1);
    assert.equal(state.history[0].token, "Valid123");
  });
});

describe("v1.2 settings validation, links, and prefix/alias switching", () => {
  it("validates UPDATE_SETTINGS explicitly instead of silently falling back", async () => {
    const h = createHarness({ settings: { enabled: false, targetPrefix: "testflight.apple.com/join/" } });
    const badPrefix = await h.sendMessage(
      { type: "UPDATE_SETTINGS", settings: { targetPrefix: "not a url" } },
      h.popupSender
    );
    assert.equal(badPrefix.ok, false);
    assert.ok(badPrefix.error);

    const badFilter = await h.sendMessage(
      { type: "UPDATE_SETTINGS", settings: { queryFilter: "since:2025-01-01" } },
      h.popupSender
    );
    assert.equal(badFilter.ok, false);
    assert.ok(badFilter.error);

    const good = await h.sendMessage(
      {
        type: "UPDATE_SETTINGS",
        settings: {
          targetPrefix: "lu.ma/",
          aliasPrefixes: ["luma.com/"],
          queryFilter: "Paris",
          openInBackground: true,
        },
      },
      h.popupSender
    );
    assert.equal(good.settings.targetPrefix, "lu.ma/");
    assert.deepEqual(Array.from(good.settings.aliasPrefixes), ["luma.com/"]);
    assert.equal(good.settings.queryFilter, "Paris");
    assert.equal(good.settings.openInBackground, true);
    assert.match(good.defaultSearchUrl, /luma\.com/);
    assert.match(good.defaultSearchUrl, /Paris/);
  });

  it("resets X/Bluesky state on active query change and refuses to hijack unrelated search tab", async () => {
    const h = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          queryFilter: "",
          sources: { x: true, bluesky: true },
        },
      },
      {
        watchedTabId: 1,
        nextReloadAt: Date.parse("2026-12-24T18:05:00Z"),
        sourceState: { bluesky: { etag: '"old-etag"', lastPollAt: 1000, nextPollAt: 2000 } },
      },
      [{ id: 1, url: WATCHED_URL }],
      { grantedOrigins: [...X_ORIGINS, BSKY_ORIGIN] }
    );

    const updated = await h.sendMessage(
      { type: "UPDATE_SETTINGS", settings: { targetPrefix: "lu.ma/", aliasPrefixes: ["luma.com/"], queryFilter: "SF" } },
      h.popupSender
    );
    assert.equal(updated.nextReloadAt, 0);
    assert.equal(h.sessionStore.sourceState.bluesky.etag, "");
    assert.equal(h.tabs[0].url.includes("lu.ma"), true);
    assert.equal(h.tabs[0].url.includes("luma.com"), true);

    // Unrelated search tab must not be hijacked when targetPrefix changes.
    const hijack = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/" } },
      { watchedTabId: 1 },
      [{ id: 1, url: "https://x.com/search?q=cats&f=live" }]
    );
    await hijack.sendMessage(
      { type: "UPDATE_SETTINGS", settings: { targetPrefix: "testflight.apple.com/join/" } },
      hijack.popupSender
    );
    assert.equal(hijack.tabs[0].url, "https://x.com/search?q=cats&f=live");
    assert.equal(hijack.sessionStore.watchedTabId, null);

    // Paused switch clears stale watchedTabId.
    const paused = createHarness(
      { settings: { enabled: false, targetPrefix: "claude.ai/referral/" } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }]
    );
    await paused.sendMessage(
      { type: "UPDATE_SETTINGS", settings: { targetPrefix: "partiful.com/e/" } },
      paused.popupSender
    );
    assert.equal(paused.sessionStore.watchedTabId, null);
  });

  it("supports aliasPrefixes across candidate matching, updates, and tab authorization", async () => {
    const lumaSearch =
      "https://x.com/search?q=(https%3A%2F%2Flu.ma%2F%20OR%20https%3A%2F%2Fluma.com%2F)&src=typed_query&f=live";
    const h = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "lu.ma/",
          aliasPrefixes: ["luma.com/"],
          autoOpen: true,
          maxAgeSec: 120,
        },
      },
      { watchedTabId: 1 },
      [{ id: 1, url: lumaSearch }]
    );
    const sender = { id: EXT_ID, tab: { id: 1, url: lumaSearch } };
    const r1 = await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "https://luma.com/myevent123",
        tweetUrl: "https://x.com/host/status/99",
        snippet: "Join us\u202E\n\ttomorrow! https://t.co/xyz",
        publishedAt: h.now(),
      },
      sender
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.item.matchedPrefix, "luma.com/");
    assert.equal(r1.item.key, "lu.ma/myevent123");
    assert.equal(r1.item.snippet, "Join us tomorrow!");

    // Same event under primary prefix deduplicates cleanly.
    const r2 = await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "https://lu.ma/myevent123",
        tweetUrl: "https://x.com/other/status/100",
        publishedAt: h.now(),
      },
      sender
    );
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, "duplicate");
  });

  it("handles OPEN_LINK validation, background open without window focus, and markOpened", async () => {
    const h = createHarness({
      settings: ON,
      history: [{ key: "claude.ai/referral/BgCode1", token: "BgCode1", url: "https://claude.ai/referral/BgCode1", opened: false }],
      seenCodes: { "claude.ai/referral/BgCode1": { ts: Date.parse("2026-12-24T18:00:00Z"), status: "notified" } },
    });

    assert.equal(
      (await h.sendMessage({ type: "OPEN_LINK", url: "javascript:alert(1)" }, h.popupSender)).ok,
      false
    );
    assert.equal(
      (await h.sendMessage({ type: "OPEN_LINK", url: "http://claude.ai/referral/BgCode1" }, h.popupSender)).ok,
      false
    );

    const bgRes = await h.sendMessage(
      { type: "OPEN_LINK", url: "https://claude.ai/referral/BgCode1", background: true, key: "claude.ai/referral/BgCode1" },
      h.popupSender
    );
    assert.equal(bgRes.ok, true);
    assert.equal(h.createdTabs[0].active, false);
    assert.equal(h.windowFocusCalls.length, 0);
    assert.equal(h.localStore.history[0].opened, true);
    assert.equal(h.localStore.seenCodes["claude.ai/referral/BgCode1"].status, "opened");

    // Auto-open with openInBackground: true creates inactive tab.
    const hAuto = watching({ ...ON, openInBackground: true, pauseAfterAutoOpen: true });
    await post(hAuto, "AutoBg01", "alice");
    assert.equal(hAuto.createdTabs[0].active, false);
    assert.equal(hAuto.windowFocusCalls.length, 0);
    assert.equal(hAuto.localStore.settings.enabled, false);
    assert.equal(hAuto.sessionStore.lastAutoPausedToken, "AutoBg01");
  });
});

describe("v1.2 Bluesky polling, notifications race, and seenCodes eviction", () => {
  it("supports tabless-only Bluesky lifecycle (permission gate, no X tab, alarm polling, closed X tab safe)", async () => {
    const noPerm = createHarness(
      { settings: { enabled: false, targetPrefix: "claude.ai/referral/", sources: { x: false, bluesky: true } } },
      {},
      [],
      { grantedOrigins: [] }
    );
    const denied = await noPerm.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, noPerm.popupSender);
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, "permission_required");
    assert.equal(noPerm.createdTabs.length, 0);

    let fetchCalls = 0;
    const h = createHarness(
      {
        settings: {
          enabled: false,
          targetPrefix: "claude.ai/referral/",
          queryFilter: "invite -spam",
          intervalSec: 20,
          autoOpen: true,
          notificationsEnabled: true,
          sources: { x: false, bluesky: true },
        },
      },
      {},
      [],
      {
        grantedOrigins: [BSKY_ORIGIN],
        fetchImpl: async (url, opts) => {
          fetchCalls += 1;
          assert.equal(opts.credentials, "omit");
          assert.equal(opts.redirect, "error");
          assert.match(url, /^https:\/\/api\.bsky\.app\/xrpc\/app\.bsky\.feed\.searchPosts\?/);
          return makeMockResponse(
            {
              posts: [
                makeBlueskyPost({ rkey: "3kone", text: "Fresh invite", url: "https://claude.ai/referral/BskyWin1" }),
                makeBlueskyPost({ rkey: "3ktwo", text: "Fresh invite spam", url: "https://claude.ai/referral/BskySpam1" }),
              ],
            },
            { headers: { "Content-Type": "application/json", ETag: '"v1"' } }
          );
        },
      }
    );

    const enabled = await h.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, h.popupSender);
    assert.equal(enabled.settings.enabled, true);
    assert.equal(enabled.started, true);
    assert.equal(h.createdTabs.length, 0); // No X tab opened!
    assert.equal(h.alarmState.active, true);
    await h.flush(40);

    assert.equal(fetchCalls, 1);
    assert.equal(h.localStore.history.length, 1);
    assert.equal(h.localStore.history[0].source, "bluesky");
    assert.equal(h.localStore.history[0].token, "BskyWin1");
    assert.equal(h.localStore.history[0].tweetUrl, "");
    assert.match(h.localStore.history[0].postUrl, /^https:\/\/bsky\.app\/profile\/alice\.bsky\.social\/post\/3kone$/);
    assert.equal(h.createdTabs.length, 1);
    assert.equal(h.createdTabs[0].url, "https://claude.ai/referral/BskyWin1");
    assert.match(h.notifications[0].opts.title, /· Bluesky$/);
    assert.match(h.notifications[0].opts.message, /^https:\/\/claude\.ai\/referral\/BskyWin1\nFresh invite/);

    // Clicking "View post" opens bsky.app post URL (not X fallback).
    await h.clickNotifButton(h.notifications[0].id, 1);
    assert.equal(
      h.createdTabs.at(-1).url,
      "https://bsky.app/profile/alice.bsky.social/post/3kone"
    );

    // Cadence enforced: alarm 10s later does not re-fetch; alarm 31s later sends If-None-Match.
    h.advanceMs(10000);
    await h.triggerAlarm();
    assert.equal(fetchCalls, 1);

    let sawEtag = "";
    h.setFetch(async (_url, opts) => {
      fetchCalls += 1;
      sawEtag = opts.headers["If-None-Match"] || "";
      return makeMockResponse("", { status: 304, headers: { ETag: '"v1"' } });
    });
    h.advanceMs(25000);
    await h.triggerAlarm();
    assert.equal(fetchCalls, 2);
    assert.equal(sawEtag, '"v1"');

    // Public state omits internal etag.
    const pub = await h.sendMessage({ type: "GET_STATE" }, h.popupSender);
    assert.equal("etag" in pub.sourceState.bluesky, false);
    assert.equal(pub.sourceState.bluesky.consecutiveErrors, 0);
  });

  it("handles Bluesky 429/403 backoff, per-min autoOpen cap even with >5 hits, and author namespacing", async () => {
    const h = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          autoOpen: true,
          sources: { x: false, bluesky: true },
        },
      },
      {},
      [],
      {
        grantedOrigins: [BSKY_ORIGIN],
        fetchImpl: async () =>
          makeMockResponse(
            {
              posts: Array.from({ length: 6 }, (_, i) =>
                makeBlueskyPost({
                  did: `did:plc:${String(i + 2).padStart(24, "a")}`,
                  handle: `user${i}.bsky.social`,
                  rkey: `3krkey${i}`,
                  url: `https://claude.ai/referral/Burst${String(i).padStart(3, "0")}`,
                })
              ),
            },
            { headers: { "Content-Type": "application/json" } }
          ),
      }
    );

    await h.triggerAlarm();
    assert.equal(h.localStore.history.length, 6);
    // Global MAX_OPENS_PER_MIN (2) bounds opens instead of disabling autoOpen globally on >5 hits.
    assert.equal(h.createdTabs.length, 2);

    // Historical (>maxAgeSec) hits alongside a fresh hit do NOT disable autoOpen for the fresh hit.
    const histH = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          autoOpen: true,
          maxAgeSec: 120,
          sources: { x: false, bluesky: true },
        },
      },
      {},
      [],
      {
        grantedOrigins: [BSKY_ORIGIN],
        fetchImpl: async () =>
          makeMockResponse(
            {
              posts: [
                ...Array.from({ length: 8 }, (_, i) =>
                  makeBlueskyPost({
                    did: `did:plc:${String(i + 2).padStart(24, "b")}`,
                    handle: `old${i}.bsky.social`,
                    rkey: `3kold${i}`,
                    url: `https://claude.ai/referral/OldHit${String(i).padStart(3, "0")}`,
                    indexedAt: "2026-12-24T17:00:00.000Z",
                    createdAt: "2026-12-24T17:00:00.000Z",
                  })
                ),
                makeBlueskyPost({
                  did: "did:plc:cccccccccccccccccccccccc",
                  handle: "fresh.bsky.social",
                  rkey: "3kfresh1",
                  url: "https://claude.ai/referral/FreshWin01",
                }),
              ],
            },
            { headers: { "Content-Type": "application/json" } }
          ),
      }
    );
    await histH.triggerAlarm();
    assert.equal(histH.localStore.history.length, 1);
    assert.equal(histH.localStore.history[0].token, "FreshWin01");
    assert.equal(histH.createdTabs.length, 1);
    assert.equal(histH.createdTabs[0].url, "https://claude.ai/referral/FreshWin01");

    // 403 triggers 300s backoff when no Retry-After header is supplied.
    h.setFetch(async () => makeMockResponse("", { status: 403 }));
    h.advanceMs(35000);
    await h.triggerAlarm();
    assert.equal(h.sessionStore.sourceState.bluesky.consecutiveErrors, 1);
    assert.equal(h.sessionStore.sourceState.bluesky.rateLimitedUntil, h.now() + 300000);
    assert.equal(h.toolbar.badge, "!");

    // 429 with Retry-After respects server header.
    h.setFetch(async () =>
      makeMockResponse("", { status: 429, headers: { "Retry-After": "150" } })
    );
    h.advanceMs(301000);
    await h.triggerAlarm();
    assert.equal(h.sessionStore.sourceState.bluesky.rateLimitedUntil, h.now() + 150000);

    // X and Bluesky authors are namespaced separately (and empty author stays "").
    const dual = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          autoOpen: true,
          sources: { x: true, bluesky: true },
        },
      },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      {
        grantedOrigins: [...X_ORIGINS, BSKY_ORIGIN],
        fetchImpl: async () =>
          makeMockResponse(
            {
              posts: [
                makeBlueskyPost({
                  handle: "alice.bsky.social",
                  rkey: "3ksame",
                  url: "https://claude.ai/referral/BskyAlice1",
                }),
              ],
            },
            { headers: { "Content-Type": "application/json" } }
          ),
      }
    );
    await dual.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "https://claude.ai/referral/XAlice1",
        tweetUrl: "https://x.com/alice/status/1",
        publishedAt: dual.now(),
      },
      dual.watchedSender
    );
    await dual.triggerAlarm();
    assert.equal(dual.sessionStore.openTimes.some((o) => o.author === "x:alice"), true);
    assert.equal(dual.sessionStore.openTimes.some((o) => o.author === "bluesky:alice.bsky.social"), true);
  });

  it("keeps notification target alive across onClosed -> onClicked race and uses bounded notifTargets TTL map (no get(null))", async () => {
    const h = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", autoOpen: false, notificationsEnabled: true } },
      {
        watchedTabId: 1,
        notifTargets: {
          "xlr-stale-1": { url: "https://claude.ai/referral/Stale1", createdAt: Date.parse("2026-12-24T17:40:00Z") },
        },
      },
      [{ id: 1, url: WATCHED_URL }]
    );

    await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "https://claude.ai/referral/LongToken_1234567890123456789012345678901234567890",
        tweetUrl: "https://x.com/alice/status/1",
        snippet: "Hello\u202E world",
        publishedAt: h.now(),
      },
      h.watchedSender
    );
    assert.equal(h.notifications.length, 1);
    const notif = h.notifications[0];
    assert.ok(notif.id.startsWith("xlr-LongToken_1234567890123456789012-"), notif.id);
    assert.equal("xlr-stale-1" in h.sessionStore.notifTargets, false); // stale entry swept
    assert.equal(h.getSessionGetNullCalls(), 0);

    // Direct check for slash/punctuation sanitization in notifId.
    await h.context.showMatchNotification({
      token: "bad/tok!with$chars",
      key: "k-bad",
      url: "https://claude.ai/referral/SafeCode1",
      tweetUrl: "https://x.com/alice/status/1",
      source: "x",
    });
    assert.match(h.notifications[1].id, /^xlr-bad_tok_with_chars-\d+-\d+$/);

    // onClosed fires BEFORE onClicked (Linux/Firefox libnotify race).
    await h.closeNotif(notif.id);
    assert.ok(notif.id in h.sessionStore.notifTargets);
    await h.clickNotif(notif.id);
    assert.equal(h.createdTabs.length, 1);

    // Bounded to MAX_NOTIF_TARGETS = 30 newest entries.
    for (let i = 0; i < 35; i++) {
      h.advanceMs(100);
      await h.context.showMatchNotification({
        token: `Cap${i}`,
        key: `k-cap-${i}`,
        url: `https://claude.ai/referral/CapTok${i}`,
        tweetUrl: "https://x.com/alice/status/1",
        source: "x",
      });
    }
    assert.equal(Object.keys(h.sessionStore.notifTargets).length, 30);
    assert.equal(h.getSessionGetNullCalls(), 0);
  });

  it("preserves opened seenCodes over notified entries when evicting past 1000", async () => {
    const baseTs = Date.parse("2026-12-24T17:00:00Z");
    const seenCodes = {};
    for (let i = 0; i < 600; i++) {
      seenCodes[`k-open-${i}`] = { ts: baseTs + i, status: "opened" };
    }
    for (let i = 0; i < 405; i++) {
      seenCodes[`k-notif-${i}`] = { ts: baseTs + 10000 + i, status: "notified" };
    }

    const h = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", autoOpen: false }, seenCodes },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }]
    );
    await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "https://claude.ai/referral/FreshEvict1",
        tweetUrl: "https://x.com/alice/status/1",
        publishedAt: h.now(),
      },
      h.watchedSender
    );

    const keys = Object.keys(h.localStore.seenCodes);
    assert.equal(keys.length, 1000);
    // All 600 older "opened" entries survive; oldest "notified" entries were evicted.
    assert.equal(keys.filter((k) => k.startsWith("k-open-")).length, 600);
    assert.equal("k-notif-0" in h.localStore.seenCodes, false);
    assert.equal("claude.ai/referral/FreshEvict1" in h.localStore.seenCodes, true);
  });

  it("keeps watching Bluesky when X tab closes and runs expired-cooldown recovery safely", async () => {
    const h = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          sources: { x: true, bluesky: true },
        },
        rateLimitedUntil: Date.parse("2026-12-24T17:59:00Z"),
      },
      { watchedTabId: 1, authRequired: true },
      [{ id: 1, url: WATCHED_URL }],
      { grantedOrigins: [...X_ORIGINS, BSKY_ORIGIN] }
    );

    await h.closeTab(1);
    assert.equal(h.localStore.settings.enabled, true);
    assert.equal(h.sessionStore.watchedTabId, null);
    assert.equal(h.alarmState.active, true);

    // Expired cooldown alarm when watched tab vanished updates badge + state without throwing.
    const expired = createHarness(
      {
        settings: { enabled: true, targetPrefix: "claude.ai/referral/" },
        rateLimitedUntil: Date.parse("2026-12-24T17:59:00Z"),
      },
      { watchedTabId: 1 },
      [{ id: 1, url: "https://x.com/home" }]
    );
    await expired.triggerAlarm();
    await expired.flush();
    assert.equal(expired.localStore.rateLimitedUntil, 0);
    assert.equal(expired.sessionStore.watchedTabId, null);
    assert.equal(expired.toolbar.badge, "!");
  });

  it("re-checks from:/-from: and excludes on X candidates", async () => {
    const h = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          queryFilter: "from:@alice -spam",
          autoOpen: false,
        },
      },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }]
    );
    const wrongAuthor = await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "https://claude.ai/referral/WrongAuth1",
        tweetUrl: "https://x.com/bob/status/1",
        snippet: "great drop",
        publishedAt: h.now(),
      },
      h.watchedSender
    );
    assert.equal(wrongAuthor.reason, "filtered_out");

    const excluded = await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "https://claude.ai/referral/HasSpam1",
        tweetUrl: "https://x.com/alice/status/2",
        snippet: "this is spam link",
        publishedAt: h.now(),
      },
      h.watchedSender
    );
    assert.equal(excluded.reason, "filtered_out");

    const good = await h.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "https://claude.ai/referral/GoodDrop1",
        tweetUrl: "https://x.com/alice/status/3",
        snippet: "here is a real drop",
        publishedAt: h.now(),
      },
      h.watchedSender
    );
    assert.equal(good.ok, true);
  });

  it("handles Wave 2C verifier fixes: alias matchedPrefix, login redirect auth, X-off/no-X-access toggle, and revoked-X alarm stop", async () => {
    // 1. Preserves validated alias matchedPrefix even when candidate url is already canonicalized, rejects spoofed prefix.
    const lumaSearch =
      "https://x.com/search?q=(https%3A%2F%2Flu.ma%2F%20OR%20https%3A%2F%2Fluma.com%2F)&src=typed_query&f=live";
    const aliasH = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "lu.ma/",
          aliasPrefixes: ["luma.com/"],
          autoOpen: false,
          maxAgeSec: 120,
        },
      },
      { watchedTabId: 1 },
      [{ id: 1, url: lumaSearch }]
    );
    const lumaSender = { id: EXT_ID, tab: { id: 1, url: lumaSearch } };
    const keptAlias = await aliasH.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "https://lu.ma/ev9999",
        matchedPrefix: "luma.com/",
        tweetUrl: "https://x.com/host/status/1",
        publishedAt: aliasH.now(),
      },
      lumaSender
    );
    assert.equal(keptAlias.ok, true);
    assert.equal(keptAlias.item.matchedPrefix, "luma.com/");

    const spoofAlias = await aliasH.sendMessage(
      {
        type: "CANDIDATE_FOUND",
        url: "https://lu.ma/ev8888",
        matchedPrefix: "evil.example/",
        tweetUrl: "https://x.com/host/status/2",
        publishedAt: aliasH.now(),
      },
      lumaSender
    );
    assert.equal(spoofAlias.ok, true);
    assert.equal(spoofAlias.item.matchedPrefix, "lu.ma/");

    // 2. REPORT_AUTH_REQUIRED accepts login-path redirects for watchedTabId; tabs.onUpdated preserves watchedTabId on login redirect.
    const authH = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/" } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }]
    );
    await authH.updateTab(1, { url: "https://x.com/i/flow/login" });
    assert.equal(authH.sessionStore.watchedTabId, 1);
    assert.equal(authH.sessionStore.authRequired, true);
    const loginRes = await authH.sendMessage(
      { type: "REPORT_AUTH_REQUIRED" },
      { id: EXT_ID, tab: { id: 1, url: "https://x.com/i/flow/login?next=/search" } }
    );
    assert.equal(loginRes.authRequired, true);
    assert.equal(
      (
        await authH.sendMessage(
          { type: "REPORT_AUTH_REQUIRED" },
          { id: EXT_ID, tab: { id: 1, url: "https://x.com/home" } }
        )
      ).reason,
      "unauthorized"
    );
    assert.equal(
      (
        await authH.sendMessage(
          { type: "REPORT_AUTH_REQUIRED" },
          { id: EXT_ID, tab: { id: 99, url: "https://x.com/login" } }
        )
      ).reason,
      "unauthorized"
    );

    // 3. TOGGLE_ENABLED(true) with x:true, bluesky:true, hasXAccess:false, hasBlueskyAccess:true starts Bluesky cleanly.
    const dualDegraded = createHarness(
      {
        settings: {
          enabled: false,
          targetPrefix: "claude.ai/referral/",
          sources: { x: true, bluesky: true },
        },
      },
      {},
      [],
      { grantedOrigins: [BSKY_ORIGIN] }
    );
    const started = await dualDegraded.sendMessage(
      { type: "TOGGLE_ENABLED", enabled: true },
      dualDegraded.popupSender
    );
    assert.equal(started.settings.enabled, true);
    assert.equal(dualDegraded.createdTabs.length, 0);
    assert.equal(dualDegraded.toolbar.badge, "!");
    assert.match(dualDegraded.toolbar.title, /watching Bluesky \(X access needed\)/i);

    // 4. X tab cannot toggle enabled ON when sources.x is false.
    const bskyOnlyXTab = createHarness(
      {
        settings: {
          enabled: false,
          targetPrefix: "claude.ai/referral/",
          sources: { x: false, bluesky: true },
        },
      },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      { grantedOrigins: [...X_ORIGINS, BSKY_ORIGIN] }
    );
    assert.equal(
      (await bskyOnlyXTab.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, bskyOnlyXTab.watchedSender)).reason,
      "unauthorized"
    );

    // 5. Revoking X (without Bluesky runnable) stops alarm, and alarms.onAlarm never reloads/clears watchedTabId without X access.
    const revokedX = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          sources: { x: true, bluesky: false },
        },
      },
      { watchedTabId: 1, lastHeartbeatAt: 0, nextReloadAt: 0 },
      [{ id: 1, url: WATCHED_URL }]
    );
    revokedX.alarmState.active = true;
    await revokedX.revokeOrigins(["https://twitter.com/*"]);
    assert.equal(revokedX.alarmState.active, false);
    assert.equal(revokedX.localStore.settings.enabled, true);
    await revokedX.triggerAlarm();
    assert.deepEqual(revokedX.reloadedTabs, []);
    assert.equal(revokedX.sessionStore.watchedTabId, 1);

    // 6. Firefox skips notifications.onButtonClicked registration; isExtensionPage keeps strict !sender.tab.
    const ffCheck = createHarness(
      {
        settings: { enabled: true, targetPrefix: "claude.ai/referral/" },
        history: [{ key: "k1", token: "FfTab1", url: "https://claude.ai/referral/FfTab1", opened: false }],
      },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      { firefox: true }
    );
    assert.equal(ffCheck.hasNotifBtnListener(), false);
    const ffTabState = await ffCheck.sendMessage(
      { type: "GET_STATE" },
      { id: EXT_ID, url: `moz-extension://${EXT_ID}/src/popup.html`, tab: { id: 50, url: `moz-extension://${EXT_ID}/src/popup.html` } }
    );
    assert.equal("history" in ffTabState, false);
    const chCheck = createHarness();
    assert.equal(chCheck.hasNotifBtnListener(), true);
  });

  it("ignores X-only from:/-from: clauses on Bluesky while still enforcing keywords and excludes", async () => {
    const h = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          queryFilter: "(from:@alice OR invite) -spam -from:@bob",
          autoOpen: false,
          sources: { x: false, bluesky: true },
        },
      },
      {},
      [],
      {
        grantedOrigins: [BSKY_ORIGIN],
        fetchImpl: async () =>
          makeMockResponse(
            {
              posts: [
                makeBlueskyPost({
                  handle: "bob.bsky.social",
                  rkey: "3kkeep",
                  text: "Fresh invite here",
                  url: "https://claude.ai/referral/KeepBsky1",
                }),
                makeBlueskyPost({
                  handle: "carol.bsky.social",
                  rkey: "3kdrop1",
                  text: "Fresh invite spam",
                  url: "https://claude.ai/referral/DropSpam1",
                }),
                makeBlueskyPost({
                  handle: "dave.bsky.social",
                  rkey: "3kdrop2",
                  text: "No keyword here",
                  url: "https://claude.ai/referral/DropMiss1",
                }),
              ],
            },
            { headers: { "Content-Type": "application/json" } }
          ),
      }
    );

    await h.triggerAlarm();
    assert.deepEqual(
      h.localStore.history.map((item) => item.token),
      ["KeepBsky1"]
    );
  });
});

describe("v2 runtime, security, and reliability fixes", () => {
  it("guards syncWatchdogAlarm(true) with chrome.alarms.get so active alarms are never reset", async () => {
    const h = watching();
    await h.sendMessage({ type: "CLAIM_WATCHER" }, h.watchedSender);
    assert.equal(h.alarmState.active, true);
    assert.equal(h.alarmState.creates, 1);

    await h.sendMessage({ type: "UPDATE_SETTINGS", settings: { intervalSec: 30 } }, h.popupSender);
    await h.sendMessage({ type: "CLAIM_WATCHER" }, h.watchedSender);
    await h.sendMessage({ type: "OPEN_OR_FOCUS_SEARCH", enable: true }, h.popupSender);
    assert.equal(h.alarmState.creates, 1);
  });

  it("polls Bluesky every 30s with jitter slack, queues forced repolls while in-flight, and triggers on enable/HUD start", async () => {
    let fetchCalls = 0;
    const h = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          intervalSec: 25,
          sources: { x: false, bluesky: true },
        },
      },
      {},
      [],
      {
        grantedOrigins: [BSKY_ORIGIN],
        fetchImpl: async () => {
          fetchCalls += 1;
          // Simulate 1.5s network latency during fetch.
          h.advanceMs(1500);
          return makeMockResponse({ posts: [] }, { headers: { "Content-Type": "application/json" } });
        },
      }
    );

    await h.triggerAlarm();
    assert.equal(fetchCalls, 1);

    // 10s later -> still not due.
    h.advanceMs(10000);
    await h.triggerAlarm();
    assert.equal(fetchCalls, 1);

    // 28.5s after pollStartedAt (27s after fetch completion, within 3s jitter slack) -> polls!
    h.advanceMs(17000);
    await h.triggerAlarm();
    assert.equal(fetchCalls, 2);

    // Forced repoll queued while an earlier fetch is in-flight runs immediately in finally with updated query.
    let releaseFirst;
    const seenUrls = [];
    const raceH = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          sources: { x: false, bluesky: true },
        },
      },
      {},
      [],
      {
        grantedOrigins: [BSKY_ORIGIN],
        fetchImpl: (url) => {
          seenUrls.push(url);
          if (seenUrls.length === 1) {
            return new Promise((resolve) => {
              releaseFirst = () =>
                resolve(
                  makeMockResponse(
                    { posts: [makeBlueskyPost({ url: "https://claude.ai/referral/StaleOne1" })] },
                    { headers: { "Content-Type": "application/json" } }
                  )
                );
            });
          }
          return Promise.resolve(
            makeMockResponse(
              { posts: [makeBlueskyPost({ rkey: "3kluma1", url: "https://lu.ma/fresh99" })] },
              { headers: { "Content-Type": "application/json" } }
            )
          );
        },
      }
    );

    const firstPoll = raceH.triggerAlarm();
    await raceH.flush(10);
    assert.equal(seenUrls.length, 1);
    assert.match(seenUrls[0], /claude\.ai/);

    // Switch targetPrefix while first fetch is still in-flight -> queues forced repoll.
    await raceH.sendMessage({ type: "UPDATE_SETTINGS", settings: { targetPrefix: "lu.ma/" } }, raceH.popupSender);
    releaseFirst();
    await firstPoll;
    await raceH.flush(30);

    assert.equal(seenUrls.length, 2);
    assert.match(seenUrls[1], /lu\.ma/);
    assert.deepEqual(
      raceH.localStore.history.map((it) => it.token),
      ["fresh99"]
    );

    // Enabling Bluesky via UPDATE_SETTINGS while watching triggers immediate poll.
    let enablePolls = 0;
    const enableH = createHarness(
      {
        settings: { enabled: true, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: false } },
      },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      {
        grantedOrigins: [...X_ORIGINS, BSKY_ORIGIN],
        fetchImpl: async () => {
          enablePolls += 1;
          return makeMockResponse({ posts: [] }, { headers: { "Content-Type": "application/json" } });
        },
      }
    );
    await enableH.sendMessage({ type: "UPDATE_SETTINGS", settings: { sources: { bluesky: true } } }, enableH.popupSender);
    await enableH.flush(30);
    assert.equal(enablePolls, 1);

    // Starting from X HUD (TOGGLE_ENABLED from watchedSender) also polls Bluesky immediately.
    let hudPolls = 0;
    const hudH = createHarness(
      {
        settings: { enabled: false, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: true } },
      },
      {},
      [{ id: 1, url: WATCHED_URL }],
      {
        grantedOrigins: [...X_ORIGINS, BSKY_ORIGIN],
        fetchImpl: async () => {
          hudPolls += 1;
          return makeMockResponse({ posts: [] }, { headers: { "Content-Type": "application/json" } });
        },
      }
    );
    await hudH.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, hudH.watchedSender);
    await hudH.flush(30);
    assert.equal(hudPolls, 1);
  });

  it("clears watchedTabId, authRequired, and autoDiscardable when sources.x turns off, on autoPause, and on nav-away", async () => {
    const h = createHarness(
      {
        settings: { enabled: true, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: true } },
      },
      { watchedTabId: 1, authRequired: true },
      [{ id: 1, url: WATCHED_URL }],
      { grantedOrigins: [...X_ORIGINS, BSKY_ORIGIN] }
    );

    const updated = await h.sendMessage(
      { type: "UPDATE_SETTINGS", settings: { sources: { x: false } } },
      h.popupSender
    );
    assert.equal(updated.watchedTabId, null);
    assert.equal(updated.authRequired, false);
    assert.equal(h.sessionStore.watchedTabId, null);
    assert.equal(h.sessionStore.authRequired, false);
    assert.equal(
      h.updatedTabs.some((u) => u.id === 1 && u.props && u.props.autoDiscardable === true),
      true
    );
    assert.equal(h.toolbar.badge, ""); // Bluesky still watching cleanly (no false "!")
    assert.equal((await post(h, "XOffDrop1", "alice")).reason, "disabled");

    // autoPause releases autoDiscardable and clears watchedTabId.
    const autoH = watching({ ...ON, pauseAfterAutoOpen: true });
    await post(autoH, "AutoRel01", "alice");
    assert.equal(autoH.sessionStore.watchedTabId, null);
    assert.equal(
      autoH.updatedTabs.some((u) => u.id === 1 && u.props && u.props.autoDiscardable === true),
      true
    );

    // Nav away releases autoDiscardable and clears watchedTabId.
    const navH = watching();
    await navH.updateTab(1, { url: "https://x.com/home" });
    assert.equal(navH.sessionStore.watchedTabId, null);
    assert.equal(
      navH.updatedTabs.some((u) => u.id === 1 && u.props && u.props.autoDiscardable === true),
      true
    );
  });

  it("recovers from authRequired on BOTH SEARCH_HEALTHY and tabs.onUpdated back to search URL", async () => {
    const h1 = createHarness(
      { settings: ON },
      { watchedTabId: 1, authRequired: true, consecutiveErrors: 2 },
      [{ id: 1, url: WATCHED_URL }]
    );
    const healthy = await h1.sendMessage({ type: "SEARCH_HEALTHY" }, h1.watchedSender);
    assert.equal(healthy.ok, true);
    assert.equal(h1.sessionStore.authRequired, false);
    assert.equal(h1.sessionStore.consecutiveErrors, 0);
    assert.equal(h1.toolbar.badge, "");
    assert.equal(
      h1.runtimeMessages.some((m) => m.type === "STATE_UPDATED" && m.state && m.state.authRequired === false),
      true
    );

    const h2 = createHarness(
      { settings: ON },
      { watchedTabId: 1, authRequired: false },
      [{ id: 1, url: WATCHED_URL }]
    );
    await h2.updateTab(1, { url: "https://x.com/i/flow/login" });
    assert.equal(h2.sessionStore.authRequired, true);
    assert.equal(h2.toolbar.badge, "!");

    await h2.updateTab(1, { url: WATCHED_URL });
    assert.equal(h2.sessionStore.authRequired, false);
    assert.equal(h2.toolbar.badge, "");
    assert.equal(
      h2.runtimeMessages.some((m) => m.type === "STATE_UPDATED" && m.state && m.state.authRequired === false),
      true
    );
  });

  it("auto-enables Bluesky on permissions.onAdded, revives alarm on xAdded, and handles simultaneous permissions.onRemoved + stale Bluesky clear", async () => {
    // Firefox popup auto-close fix: paused user grants Bluesky -> sources.bluesky flips ON without polling yet.
    let pausedPolls = 0;
    const ffPaused = createHarness(
      { settings: { enabled: false, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: false } } },
      {},
      [],
      {
        firefox: true,
        fetchImpl: async () => {
          pausedPolls += 1;
          return makeMockResponse({ posts: [] }, { headers: { "Content-Type": "application/json" } });
        },
      }
    );
    await ffPaused.grantOrigins([BSKY_ORIGIN]);
    assert.equal(ffPaused.localStore.settings.sources.bluesky, true);
    assert.equal(pausedPolls, 0);

    // Active watcher grants Bluesky -> enables sources.bluesky, syncs alarm, polls immediately, no X reload.
    let livePolls = 0;
    const ffLive = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: false } } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      {
        firefox: true,
        fetchImpl: async () => {
          livePolls += 1;
          return makeMockResponse({ posts: [] }, { headers: { "Content-Type": "application/json" } });
        },
      }
    );
    await ffLive.grantOrigins([BSKY_ORIGIN]);
    await ffLive.flush(30);
    assert.equal(ffLive.localStore.settings.sources.bluesky, true);
    assert.equal(ffLive.alarmState.active, true);
    assert.equal(livePolls, 1);
    assert.deepEqual(ffLive.reloadedTabs, []);

    // xAdded while enabled revives watchdog alarm after X was revoked.
    const reviveH = watching();
    reviveH.alarmState.active = true;
    await reviveH.revokeOrigins(["https://twitter.com/*"]);
    assert.equal(reviveH.alarmState.active, false);
    await reviveH.grantOrigins(["https://twitter.com/*"]);
    assert.equal(reviveH.alarmState.active, true);

    // Independent if blocks in permissions.onRemoved: revoking BOTH X and Bluesky clears ALL Bluesky error/cooldown state and stops alarm.
    const bothRevoked = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: true } } },
      {
        watchedTabId: 1,
        sourceState: {
          bluesky: {
            etag: '"e1"',
            lastPollAt: 1000,
            nextPollAt: 5000,
            rateLimitedUntil: Date.parse("2026-12-24T19:00:00Z"),
            consecutiveErrors: 3,
            lastError: "http_429",
          },
        },
      },
      [{ id: 1, url: WATCHED_URL }],
      { grantedOrigins: [...X_ORIGINS, BSKY_ORIGIN] }
    );
    bothRevoked.alarmState.active = true;
    await bothRevoked.revokeOrigins([...X_ORIGINS, BSKY_ORIGIN]);
    assert.equal(bothRevoked.localStore.settings.sources.bluesky, false);
    assert.equal(bothRevoked.localStore.settings.enabled, false);
    assert.equal(bothRevoked.alarmState.active, false);
    assert.deepEqual(bothRevoked.sessionStore.sourceState.bluesky, {
      etag: "",
      lastPollAt: 0,
      nextPollAt: 0,
      rateLimitedUntil: 0,
      consecutiveErrors: 0,
      lastError: "",
    });
  });

  it("evaluates AST filters fail-closed for -\"url:scam\", preserves (AI -crypto) OR macOS, and enforces Bluesky -lang:xx", async () => {
    // 1. Fail-closed: -"url:scam" must NOT fail open on X re-check!
    const scamH = watching({ ...ON, queryFilter: 'from:official -"url:scam"', autoOpen: false });
    const bypassAttempt = await post(scamH, "Bypass01", "attacker", { snippet: "url:scam" });
    assert.equal(bypassAttempt.reason, "filtered_out");
    const officialScam = await post(scamH, "Bypass02", "official", { snippet: "visit url:scam now" });
    assert.equal(officialScam.reason, "filtered_out");
    const officialOk = await post(scamH, "Valid001", "official", { snippet: "legit invite" });
    assert.equal(officialOk.ok, true);

    // 2. OR-branch negation must NOT falsely reject the other branch on X!
    const orH = watching({ ...ON, queryFilter: "(AI -crypto) OR macOS", autoOpen: false });
    const macPost = await post(orH, "MacDrop1", "alice", { snippet: "macOS crypto beta" });
    assert.equal(macPost.ok, true);

    // 3. Bluesky -lang:xx filters posts using record.langs.
    const langH = createHarness(
      {
        settings: {
          enabled: true,
          targetPrefix: "claude.ai/referral/",
          queryFilter: "invite -lang:ja",
          autoOpen: false,
          sources: { x: false, bluesky: true },
        },
      },
      {},
      [],
      {
        grantedOrigins: [BSKY_ORIGIN],
        fetchImpl: async () =>
          makeMockResponse(
            {
              posts: [
                makeBlueskyPost({
                  rkey: "3kja1",
                  text: "Fresh invite",
                  url: "https://claude.ai/referral/LangJa01",
                  langs: ["ja"],
                }),
                makeBlueskyPost({
                  rkey: "3ken1",
                  text: "Fresh invite",
                  url: "https://claude.ai/referral/LangEn01",
                  langs: ["en"],
                }),
              ],
            },
            { headers: { "Content-Type": "application/json" } }
          ),
      }
    );
    await langH.triggerAlarm();
    assert.deepEqual(
      langH.localStore.history.map((i) => i.token),
      ["LangEn01"]
    );
  });

  it("allows login-redirect HUD Pause from watchedTabId only, fixes dual-source badge, and starts cleanly right after X grant", async () => {
    // 1. Login-redirect HUD Pause.
    const loginH = createHarness(
      { settings: ON },
      { watchedTabId: 1, authRequired: true },
      [{ id: 1, url: "https://x.com/i/flow/login" }]
    );
    const loginSender = { id: EXT_ID, tab: { id: 1, url: "https://x.com/i/flow/login" } };
    const otherLoginSender = { id: EXT_ID, tab: { id: 2, url: "https://x.com/i/flow/login" } };

    // Cannot enable from login path or pause from another tab.
    assert.equal((await loginH.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, loginSender)).reason, "unauthorized");
    assert.equal((await loginH.sendMessage({ type: "TOGGLE_ENABLED", enabled: false }, otherLoginSender)).reason, "unauthorized");

    // Pausing from watchedTabId on login redirect succeeds and cleans up state + autoDiscardable.
    const paused = await loginH.sendMessage({ type: "TOGGLE_ENABLED", enabled: false }, loginSender);
    assert.equal(paused.settings.enabled, false);
    assert.equal(paused.authRequired, false);
    assert.equal(loginH.sessionStore.watchedTabId, null);
    assert.equal(loginH.alarmState.active, false);
    assert.equal(
      loginH.updatedTabs.some((u) => u.id === 1 && u.props && u.props.autoDiscardable === true),
      true
    );

    // 2. Badge shows "!" when X+Bluesky are both on and X tab is gone; guards authRequired with xActive.
    const dualGone = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: true } } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      { grantedOrigins: [...X_ORIGINS, BSKY_ORIGIN] }
    );
    await dualGone.closeTab(1);
    assert.equal(dualGone.toolbar.badge, "!");
    assert.match(dualGone.toolbar.icon, /watching/);
    assert.match(dualGone.toolbar.title, /watching Bluesky \(X tab is gone\)/i);

    const bskyStaleAuth = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", sources: { x: false, bluesky: true } } },
      { watchedTabId: null, authRequired: true },
      [],
      { grantedOrigins: [BSKY_ORIGIN] }
    );
    await bskyStaleAuth.sendMessage({ type: "UPDATE_SETTINGS", settings: { intervalSec: 30 } }, bskyStaleAuth.popupSender);
    assert.equal(bskyStaleAuth.toolbar.badge, "");
    assert.match(bskyStaleAuth.toolbar.title, /watching$/i);

    // 3. Granting X permission then immediately calling OPEN_OR_FOCUS_SEARCH / TOGGLE_ENABLED starts cleanly.
    const afterGrant = createHarness(
      { settings: { enabled: false, targetPrefix: "claude.ai/referral/", sources: { x: true, bluesky: false } } },
      {},
      [],
      { grantedOrigins: [] }
    );
    assert.equal(
      (await afterGrant.sendMessage({ type: "OPEN_OR_FOCUS_SEARCH", enable: true }, afterGrant.popupSender)).reason,
      "no_access"
    );
    await afterGrant.grantOrigins(X_ORIGINS);
    const started = await afterGrant.sendMessage(
      { type: "OPEN_OR_FOCUS_SEARCH", enable: true },
      afterGrant.popupSender
    );
    assert.equal(started.settings.enabled, true);
    assert.equal(started.hasXAccess, true);
    assert.equal(typeof started.watchedTabId, "number");
    assert.equal(afterGrant.alarmState.active, true);
    assert.equal(afterGrant.createdTabs[0].url, WATCHED_URL);
  });
});
