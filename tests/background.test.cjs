"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT_ROOT = path.resolve(__dirname, "../extension");
const MATCHER_SRC = fs.readFileSync(path.join(EXT_ROOT, "src/lib/matcher.js"), "utf8");
const BG_SRC = fs.readFileSync(path.join(EXT_ROOT, "src/background.js"), "utf8");
const EXT_ID = "test-ext-id";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}/`;
const WATCHED_URL = "https://x.com/search?q=https%3A%2F%2Fclaude.ai%2Freferral%2F&src=typed_query&f=live";

function createHarness(initialLocal = {}, initialSession = {}, initialTabs = [], { firefox = false } = {}) {
  const localStore = structuredClone(initialLocal);
  const sessionStore = structuredClone(initialSession);
  const tabs = initialTabs.map((t) => ({ ...t }));
  const createdTabs = [];
  const reloadedTabs = [];
  const notifications = [];
  const messageListeners = [];
  const notifClickListeners = [];
  const notifBtnListeners = [];
  const notifClosedListeners = [];
  const removedListeners = [];
  const installedListeners = [];
  const permissionListeners = [];
  let alarmListener = null;
  let clock = Date.parse("2026-12-24T18:00:00Z");

  function makeStorage(backing) {
    return {
      async get(defaults) {
        if (typeof defaults === "string") {
          return { [defaults]: backing[defaults] };
        }
        const out = {};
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
      async remove(key) {
        delete backing[key];
      },
    };
  }

  const toolbar = { badge: null, icon: null, title: null };
  const chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p) => (firefox ? `moz-extension://${EXT_ID}/` : EXT_ORIGIN) + (p || ""),
      getContexts: async () => [{ contextType: "OFFSCREEN_DOCUMENT" }],
      sendMessage: async () => ({ ok: true }),
      onInstalled: { addListener: (fn) => installedListeners.push(fn) },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
    },
    storage: {
      local: { ...makeStorage(localStore), async setAccessLevel() {} },
      session: makeStorage(sessionStore),
    },
    tabs: {
      async query() {
        return tabs.map((t) => ({ ...t }));
      },
      async get(id) {
        const found = tabs.find((t) => t.id === id);
        if (!found) throw new Error("No tab");
        return { ...found };
      },
      async create(opts) {
        const t = { id: 100 + createdTabs.length, windowId: 1, url: opts.url };
        createdTabs.push(opts);
        tabs.push(t);
        return t;
      },
      async update(id, props) {
        const found = tabs.find((t) => t.id === id);
        if (!found) throw new Error("No tab");
        Object.assign(found, props);
        return { ...found };
      },
      async reload(id) {
        reloadedTabs.push(id);
      },
      async sendMessage() {},
      onRemoved: { addListener: (fn) => removedListeners.push(fn) },
      onUpdated: { addListener: () => {} },
    },
    permissions: {
      onAdded: { addListener: (fn) => permissionListeners.push(fn) },
    },
    windows: {
      async update() {},
    },
    notifications: {
      async create(id, opts) {
        if (firefox && ("buttons" in opts || "requireInteraction" in opts)) {
          throw new Error("Unsupported by Firefox");
        }
        notifications.push({ id, opts });
        return id;
      },
      async clear() {},
      onClicked: { addListener: (fn) => notifClickListeners.push(fn) },
      onButtonClicked: { addListener: (fn) => notifBtnListeners.push(fn) },
      onClosed: { addListener: (fn) => notifClosedListeners.push(fn) },
    },
    alarms: {
      async create() {},
      async clear() {},
      onAlarm: { addListener: (fn) => { alarmListener = fn; } },
    },
    action: {
      async setBadgeBackgroundColor() {},
      async setBadgeText({ text }) { toolbar.badge = text; },
      async setBadgeTextColor() {},
      async setIcon({ path }) { toolbar.icon = path[16]; },
      async setTitle({ title }) { toolbar.title = title; },
    },
    offscreen: {
      async createDocument() {},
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

  const context = {
    chrome,
    Date: FakeDate,
    URL,
    console,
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
    importScripts: () => vm.runInContext(MATCHER_SRC, context),
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(BG_SRC, context);

  function sendMessage(msg, sender) {
    return new Promise((resolve) => {
      messageListeners[0](msg, sender, resolve);
    });
  }

  return {
    localStore,
    sessionStore,
    tabs,
    createdTabs,
    reloadedTabs,
    notifications,
    toolbar,
    sendMessage,
    advanceMs: (ms) => { clock += ms; },
    now: () => clock,
    triggerAlarm: () => alarmListener && alarmListener({ name: "watchdog" }),
    clickNotif: (id) => Promise.all(notifClickListeners.map((fn) => fn(id))),
    clickNotifButton: (id, idx) => Promise.all(notifBtnListeners.map((fn) => fn(id, idx))),
    install: async (reason = "install") => {
      installedListeners.forEach((fn) => fn({ reason }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    allowX: async () => {
      permissionListeners.forEach((fn) => fn({ origins: ["https://x.com/*"] }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    closeTab: async (id) => {
      tabs.splice(tabs.findIndex((t) => t.id === id), 1);
      removedListeners.forEach((fn) => fn(id));
      await sendMessage({ type: "GET_STATE" }, { id: EXT_ID, url: `${EXT_ORIGIN}src/popup.html` });
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    popupSender: { id: EXT_ID, url: `${EXT_ORIGIN}src/popup.html` },
    watchedSender: { id: EXT_ID, tab: { id: 1, url: WATCHED_URL } },
    otherTabSender: { id: EXT_ID, tab: { id: 2, url: WATCHED_URL } },
  };
}

describe("background security and lifecycle hardening", () => {
  it("rejects unverified tcoFallback, malicious tweetUrl, and unauthorized senders", async () => {
    const h = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", maxAgeSec: 120 } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }, { id: 2, url: WATCHED_URL }]
    );

    // Unverified t.co fallback is rejected completely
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

    // Malicious tweetUrl is stripped cleanly while valid referral is preserved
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
    assert.equal(malRes.item.author, "");

    // Content script cannot invoke privileged controls
    assert.equal(
      (await h.sendMessage({ type: "UPDATE_SETTINGS", settings: { targetPrefix: "evil.example/x/" } }, h.watchedSender)).reason,
      "unauthorized"
    );
    assert.equal(
      (await h.sendMessage({ type: "RETRY_NOW" }, h.watchedSender)).reason,
      "unauthorized"
    );
    assert.equal(
      (await h.sendMessage({ type: "CLEAR_SEEN" }, h.watchedSender)).reason,
      "unauthorized"
    );

    // Non-watched tab cannot inject candidates or rate limits
    assert.equal(
      (await h.sendMessage({ type: "CANDIDATE_FOUND", url: "https://claude.ai/referral/OtherCode1", publishedAt: h.now() }, h.otherTabSender)).reason,
      "unauthorized"
    );
    assert.equal(
      (await h.sendMessage({ type: "REPORT_RATE_LIMIT", source: "http_429" }, h.otherTabSender)).reason,
      "unauthorized"
    );
  });

  it("caps tab and notification floods and persists per-notification targets cleanly", async () => {
    const h = createHarness(
      { settings: { enabled: true, targetPrefix: "claude.ai/referral/", autoOpen: true, notificationsEnabled: true, soundEnabled: true, maxAgeSec: 120 } },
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
    assert.equal(h.createdTabs.length, 2); // max 2/min enforced
    assert.equal(h.notifications.length, 3); // max 3/min enforced

    // Every created notification keeps its own clickable target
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

    // RETRY_NOW refuses to reload bank.example
    await h.sendMessage({ type: "RETRY_NOW" }, h.popupSender);
    assert.equal(h.reloadedTabs.length, 0);
    assert.equal(h.sessionStore.watchedTabId, null);

    // Rebind to valid search tab
    h.tabs.push({ id: 5, url: WATCHED_URL });
    h.sessionStore.watchedTabId = 5;
    const sender5 = { id: EXT_ID, tab: { id: 5, url: WATCHED_URL } };

    // Quoted token is skipped WITHOUT marking seen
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

    // Later direct post with same token succeeds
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

    // Unknown age with maxAgeSec > 0 alerts without auto-opening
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

    // Pausing does NOT clear unexpired cooldown
    await h.sendMessage({ type: "TOGGLE_ENABLED", enabled: false }, h.popupSender);
    assert.equal(h.localStore.rateLimitedUntil, start + 90000);

    // Resuming and reporting another error escalates to 180s
    await h.sendMessage({ type: "TOGGLE_ENABLED", enabled: true }, h.popupSender);
    h.advanceMs(91000);
    await h.sendMessage({ type: "REPORT_RATE_LIMIT", source: "dom_error" }, h.watchedSender);
    assert.equal(h.sessionStore.consecutiveErrors, 2);
    assert.equal(h.localStore.rateLimitedUntil, h.now() + 180000);

    // Alarm does not reload during active cooldown
    await h.triggerAlarm();
    assert.equal(h.reloadedTabs.length, 0);
  });

  const ON = { enabled: true, targetPrefix: "claude.ai/referral/", maxAgeSec: 120 };
  const watching = (settings = ON) =>
    createHarness({ settings }, { watchedTabId: 1 }, [{ id: 1, url: WATCHED_URL }]);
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

  it("does not let one spammer block or impersonate a genuine link", async () => {
    const h = watching();
    await post(h, "FakeLink01", "spammer");
    await post(h, "FakeLink02", "spammer");
    // The spammer also reposts the genuine token inside a link-stuffed post.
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

  it("sends Firefox a notification it accepts, and opens the link when clicked", async () => {
    const h = createHarness(
      { settings: { ...ON, autoOpen: false, notificationsEnabled: true } },
      { watchedTabId: 1 },
      [{ id: 1, url: WATCHED_URL }],
      { firefox: true }
    );
    await post(h, "Firefox01", "friend");
    assert.equal(h.notifications.length, 1);
    await h.clickNotif(h.notifications[0].id);
    assert.equal(h.createdTabs.at(-1).url, "https://claude.ai/referral/Firefox01");
  });

  it("keeps the Firefox manifest in step with the Chrome one", () => {
    const read = (name) => JSON.parse(fs.readFileSync(path.join(EXT_ROOT, name), "utf8"));
    const chromium = read("manifest.json");
    const firefox = read("manifest.firefox.json");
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

  it("never adopts a rigged search tab planted by a website", async () => {
    const rigged =
      "https://x.com/search?q=claude.ai%2Freferral%2F%20from%3Aattacker&f=live";
    const h = createHarness({ settings: ON }, {}, [{ id: 9, url: rigged }]);
    await h.sendMessage(
      { type: "CLAIM_WATCHER" },
      { id: EXT_ID, tab: { id: 9, url: rigged } }
    );
    assert.notEqual(h.sessionStore.watchedTabId, 9);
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
    await h.sendMessage(
      { type: "HEARTBEAT", nextReloadAt: h.now() + 110000 },
      h.watchedSender
    );
    h.advanceMs(60000);
    await h.triggerAlarm();
    assert.deepEqual(h.reloadedTabs, []);
    h.advanceMs(70000);
    await h.triggerAlarm();
    assert.deepEqual(h.reloadedTabs, [1]);
  });

  it("pauses when the watched tab is closed", async () => {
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

  it("marks a link as opened from the popup or the watched tab, nowhere else", async () => {
    for (const from of ["popupSender", "watchedSender"]) {
      const item = { key: "k1", token: "Pass0001", url: "https://claude.ai/referral/Pass0001", opened: false };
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
  });

  it("picks the X tab up again once access to X is allowed", async () => {
    const ON = { enabled: true, targetPrefix: "claude.ai/referral/" };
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
