"use strict";

if (typeof importScripts === "function" && !globalThis.XLinkRadarLib) {
  importScripts("lib/matcher.js");
}

const Lib = globalThis.XLinkRadarLib;
const IS_FIREFOX = chrome.runtime.getURL("").startsWith("moz-extension:");
const WATCHDOG_ALARM = "watchdog";
const OFFSCREEN_URL = chrome.runtime.getURL("src/offscreen.html");
const MAX_HISTORY = 50;
const MAX_OPENS_PER_MIN = 2;
const MAX_OPENS_PER_HOUR = 20;
const AUTHOR_OPEN_GAP_MS = 600000;
const MAX_NOTIFS_PER_MIN = 3;
const MIN_CHIME_GAP_MS = 3000;
const MAX_COOLDOWN_MS = 900000;
const MIN_COOLDOWN_MS = 60000;
const DOM_BACKOFF_SEC = [90, 180, 360, 600];
const HTTP_BACKOFF_SEC = [120, 240, 480, 900];

const processingKeys = new Set();
const enqueueMutation = Lib.createSerialQueue();
let creatingOffscreenPromise = null;

// Content scripts go through messages; they never need direct storage access.
if (typeof chrome.storage.local.setAccessLevel === "function") {
  chrome.storage.local
    .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
}

function clampNumber(val, min, max, fallback) {
  if (val === "" || val === null || val === undefined) return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function normalizeSettings(raw, fallbackPrefix = Lib.DEFAULT_TARGET_PREFIX) {
  const merged = { ...Lib.DEFAULT_SETTINGS, ...(raw || {}) };
  const normalizedPrefix = Lib.normalizeTargetPrefix(merged.targetPrefix);
  return {
    enabled: Boolean(merged.enabled),
    targetPrefix: normalizedPrefix || fallbackPrefix || Lib.DEFAULT_TARGET_PREFIX,
    intervalSec: clampNumber(
      merged.intervalSec,
      Lib.MIN_INTERVAL_SEC,
      120,
      Lib.DEFAULT_SETTINGS.intervalSec
    ),
    maxAgeSec: clampNumber(merged.maxAgeSec, 0, 3600, Lib.DEFAULT_SETTINGS.maxAgeSec),
    autoOpen: Boolean(merged.autoOpen),
    pauseAfterAutoOpen: Boolean(merged.pauseAfterAutoOpen),
    soundEnabled: Boolean(merged.soundEnabled),
    notificationsEnabled: Boolean(merged.notificationsEnabled),
    ignoreQuoted: Boolean(merged.ignoreQuoted),
  };
}

function isExtensionPage(sender) {
  if (!sender || sender.tab) return false;
  return (
    typeof sender.url === "string" &&
    sender.url.startsWith(chrome.runtime.getURL(""))
  );
}

function isAllowedXTab(sender, targetPrefix) {
  return Boolean(
    sender &&
      sender.tab &&
      typeof sender.tab.id === "number" &&
      Lib.isTargetSearchUrl(sender.tab.url || "", targetPrefix)
  );
}

async function loadStore() {
  const [localData, sessionData] = await Promise.all([
    chrome.storage.local.get({
      settings: Lib.DEFAULT_SETTINGS,
      seenCodes: {},
      history: [],
      rateLimitedUntil: 0,
      started: false,
    }),
    chrome.storage.session.get({
      watchedTabId: null,
      lastHeartbeatAt: 0,
      nextReloadAt: 0,
      sessionHits: 0,
      consecutiveErrors: 0,
      openTimes: [],
      notifTimes: [],
      lastChimeAt: 0,
    }),
  ]);

  return {
    settings: normalizeSettings(localData.settings),
    seenCodes:
      localData.seenCodes && typeof localData.seenCodes === "object"
        ? localData.seenCodes
        : {},
    history: Array.isArray(localData.history) ? localData.history : [],
    rateLimitedUntil: Number(localData.rateLimitedUntil) || 0,
    started: Boolean(localData.started),
    watchedTabId:
      typeof sessionData.watchedTabId === "number" ? sessionData.watchedTabId : null,
    lastHeartbeatAt: Number(sessionData.lastHeartbeatAt) || 0,
    nextReloadAt: Number(sessionData.nextReloadAt) || 0,
    sessionHits: Number(sessionData.sessionHits) || 0,
    consecutiveErrors: Number(sessionData.consecutiveErrors) || 0,
    openTimes: Array.isArray(sessionData.openTimes) ? sessionData.openTimes : [],
    notifTimes: Array.isArray(sessionData.notifTimes) ? sessionData.notifTimes : [],
    lastChimeAt: Number(sessionData.lastChimeAt) || 0,
  };
}

// The gecko's eye is open while it watches and shut when it doesn't. The badge
// stays one or two characters long: anything wider hides the icon.
async function updateBadge(store) {
  const { settings, sessionHits, rateLimitedUntil, watchedTabId } = store;
  const waiting = settings.enabled && Number(rateLimitedUntil) > Date.now();
  const lost = settings.enabled && watchedTabId == null;
  const watching = settings.enabled && !lost;
  const face = watching ? "watching" : "paused";
  const status = lost
    ? "not watching, the X tab is gone"
    : waiting
      ? "waiting for X's limit"
      : watching
        ? "watching"
        : "paused";

  let text = "";
  if (lost || waiting) text = "!";
  else if (sessionHits > 0) text = sessionHits > 9 ? "9+" : String(sessionHits);

  try {
    await Promise.all([
      chrome.action.setIcon({
        path: {
          16: `/icons/${face}-16.png`,
          32: `/icons/${face}-32.png`,
        },
      }),
      chrome.action.setTitle({ title: `X Link Radar: ${status}` }),
      chrome.action.setBadgeText({ text }),
      chrome.action.setBadgeBackgroundColor({ color: text === "!" ? "#ffc400" : "#1f7a1c" }),
      chrome.action.setBadgeTextColor({ color: text === "!" ? "#1b1f1b" : "#ffffff" }),
    ]);
  } catch {
    // Ignore badge errors.
  }
}

async function syncWatchdogAlarm(enabled) {
  try {
    if (enabled) {
      await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
    } else {
      await chrome.alarms.clear(WATCHDOG_ALARM);
    }
  } catch {
    // Ignore alarm errors.
  }
}

function buildPublicState(store, tabId) {
  return {
    settings: store.settings,
    history: store.history,
    watchedTabId: store.watchedTabId,
    isWatchedTab: typeof tabId === "number" && store.watchedTabId === tabId,
    sessionHits: store.sessionHits,
    seenCount: Object.keys(store.seenCodes).length,
    rateLimitedUntil: store.rateLimitedUntil || 0,
    nextReloadAt: store.nextReloadAt || 0,
    started: store.started,
    defaultSearchUrl: Lib.buildSearchUrl(store.settings.targetPrefix),
  };
}

function buildTabState(store, tabId) {
  return {
    settings: store.settings,
    isWatchedTab: typeof tabId === "number" && store.watchedTabId === tabId,
    sessionHits: store.sessionHits,
    rateLimitedUntil: store.rateLimitedUntil || 0,
  };
}

async function broadcastState(store) {
  try {
    await chrome.runtime.sendMessage({
      type: "STATE_UPDATED",
      state: buildPublicState(store, null),
    });
  } catch {
    // Popup may be closed.
  }

  try {
    const tabs = await chrome.tabs.query({
      url: ["https://x.com/*", "https://twitter.com/*"],
    });
    for (const tab of tabs) {
      if (typeof tab.id !== "number") continue;
      chrome.tabs
        .sendMessage(tab.id, {
          type: "STATE_UPDATED",
          state: buildTabState(store, tab.id),
        })
        .catch(() => {});
    }
  } catch {
    // Ignore tab broadcast errors.
  }
}

async function broadcastMessage(payload) {
  try {
    await chrome.runtime.sendMessage(payload);
  } catch {
    // Popup may be closed.
  }
  try {
    const tabs = await chrome.tabs.query({
      url: ["https://x.com/*", "https://twitter.com/*"],
    });
    for (const tab of tabs) {
      if (typeof tab.id !== "number") continue;
      chrome.tabs.sendMessage(tab.id, payload).catch(() => {});
    }
  } catch {
    // Ignore tab errors.
  }
}

async function ensureOffscreenDocument() {
  if (!chrome.offscreen) return false;
  if (typeof chrome.runtime.getContexts === "function") {
    try {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
      });
      if (contexts.length > 0) return true;
    } catch {
      // Fall through to creation attempt.
    }
  }

  if (creatingOffscreenPromise) {
    return creatingOffscreenPromise;
  }

  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: ["AUDIO_PLAYBACK"],
      justification: "Play an alert chime when a matching link is detected on X.",
    })
    .then(() => true)
    .catch((err) => {
      const msg = String(err && err.message ? err.message : err);
      return msg.includes("Only a single offscreen") || msg.includes("already");
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });

  return creatingOffscreenPromise;
}

// Firefox/Zen have no offscreen API, but their background page can play
// audio directly. Same three-note chime as src/offscreen.js.
let localAudioCtx = null;
async function playChimeLocal() {
  const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Ctx) return false;
  if (!localAudioCtx) localAudioCtx = new Ctx();
  const ctx = localAudioCtx;
  if (ctx.state === "suspended") {
    try {
      await ctx.resume();
    } catch {
      return false;
    }
  }
  const now = ctx.currentTime;
  const notes = [
    { freq: 1046.5, start: 0.0, dur: 0.16, gain: 0.18 },
    { freq: 1318.51, start: 0.11, dur: 0.18, gain: 0.18 },
    { freq: 1567.98, start: 0.23, dur: 0.28, gain: 0.22 },
  ];
  for (const n of notes) {
    const osc = ctx.createOscillator();
    const harm = ctx.createOscillator();
    const env = ctx.createGain();
    const harmGain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(n.freq, now + n.start);
    harm.type = "sine";
    harm.frequency.setValueAtTime(n.freq * 2, now + n.start);
    harmGain.gain.setValueAtTime(0.18, now + n.start);
    env.gain.setValueAtTime(0.0001, now + n.start);
    env.gain.exponentialRampToValueAtTime(n.gain, now + n.start + 0.014);
    env.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
    osc.connect(env);
    harm.connect(harmGain);
    harmGain.connect(env);
    env.connect(ctx.destination);
    osc.start(now + n.start);
    harm.start(now + n.start);
    osc.stop(now + n.start + n.dur + 0.02);
    harm.stop(now + n.start + n.dur + 0.02);
  }
  return true;
}

async function playAlertSound() {
  if (!chrome.offscreen) return playChimeLocal();
  // Chrome closes the audio page when idle, so it may vanish or still be loading.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!(await ensureOffscreenDocument())) return false;
      const res = await chrome.runtime.sendMessage({ type: "PLAY_CHIME" });
      if (res) return Boolean(res.ok);
    } catch {
      // Try again below.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

async function saveNotificationTarget(notifId, target) {
  try {
    await chrome.storage.session.set({ [`notif:${notifId}`]: target });
  } catch {
    // Ignore session storage errors.
  }
}

async function popNotificationTarget(notifId, removeAfter = true) {
  const key = `notif:${notifId}`;
  try {
    const data = await chrome.storage.session.get(key);
    if (removeAfter) {
      await chrome.storage.session.remove(key).catch(() => {});
    }
    return data && data[key] ? data[key] : null;
  } catch {
    return null;
  }
}

async function showMatchNotification(item, isTest = false) {
  try {
    const notifId = `xlr-${isTest ? "test" : item.token}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const authorLabel = item.author ? ` from @${item.author}` : "";
    const ageNote = item.ageUnknown ? ", age unknown" : "";
    const title = isTest
      ? "X Link Radar test"
      : `New link${authorLabel}${ageNote}`;
    const message = isTest
      ? "Desktop notifications are working."
      : item.url;

    await saveNotificationTarget(notifId, {
      url: item.url,
      tweetUrl: item.tweetUrl || "",
      key: item.key || "",
    });

    await chrome.notifications.create(notifId, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title,
      message,
      priority: 2,
      // Firefox refuses the whole notification if it has buttons.
      ...(IS_FIREFOX
        ? {}
        : {
            buttons: item.tweetUrl
              ? [{ title: "Open link" }, { title: "View post" }]
              : [{ title: "Open link" }],
          }),
    });
    return true;
  } catch {
    return false;
  }
}

async function openTab(url, focusWindow) {
  if (typeof url !== "string" || !/^https:\/\//i.test(url)) return false;
  try {
    const tab = await chrome.tabs.create({ url, active: true });
    if (focusWindow && tab && typeof tab.windowId === "number") {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

async function safeReloadWatchedTab(tabId, targetPrefix) {
  if (typeof tabId !== "number") return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !Lib.isTargetSearchUrl(tab.url || "", targetPrefix)) {
      await chrome.storage.session.set({ watchedTabId: null });
      return false;
    }
    await chrome.tabs.reload(tabId);
    return true;
  } catch {
    await chrome.storage.session.set({ watchedTabId: null });
    return false;
  }
}

// Memory Saver would otherwise be free to unload the tab we are watching.
async function setTabKeepAlive(tabId, keepAlive) {
  if (typeof tabId !== "number") return;
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: !keepAlive });
  } catch {
    // Tab may no longer exist.
  }
}

// Tabs opened before the extension was installed or reloaded have no content script.
async function reloadIfNotInjected(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "PING" });
  } catch {
    await chrome.tabs.reload(tabId).catch(() => {});
  }
}

async function isWatcherTabLive(tabId, targetPrefix) {
  if (typeof tabId !== "number") return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    return Boolean(tab && Lib.isTargetSearchUrl(tab.url || "", targetPrefix));
  } catch {
    return false;
  }
}

async function handleCandidate(msg, sender) {
  if (!msg.url) return { ok: false, reason: "invalid_url" };
  const lockKey = `${msg.allowAutoOpen !== false}:${Boolean(msg.isQuoted)}:${msg.tweetUrl}:${msg.url}`;
  if (processingKeys.has(lockKey)) return { ok: false, reason: "in_flight" };
  processingKeys.add(lockKey);

  try {
    const outcome = await enqueueMutation(async () => {
      const store = await loadStore();
      if (!store.settings.enabled) {
        return { hit: false, reason: "disabled" };
      }
      if (!sender || !sender.tab || sender.tab.id !== store.watchedTabId) {
        return { hit: false, reason: "unauthorized" };
      }
      if (!Lib.isTargetSearchUrl(sender.tab.url || "", store.settings.targetPrefix)) {
        return { hit: false, reason: "unauthorized" };
      }

      const match = Lib.matchTargetUrl(msg.url, store.settings.targetPrefix);
      if (!match) {
        return { hit: false, reason: "invalid_url" };
      }
      // A link that was only notified (a cap was reached, or a spam post carried it
      // first) may still be opened when a better post shows up.
      const prev = Object.hasOwn(store.seenCodes, match.key)
        ? store.seenCodes[match.key]
        : null;
      if (prev && prev.status !== "notified") {
        return { hit: false, reason: "duplicate" };
      }

      // Do not mark quoted tokens as seen so a later original post can still trigger.
      if (store.settings.ignoreQuoted && msg.isQuoted) {
        return { hit: false, reason: "ignored_quoted" };
      }

      const now = Date.now();
      const hasTimestamp = Number.isFinite(msg.publishedAt);
      const ageUnknown = !hasTimestamp;

      if (hasTimestamp && !Lib.isFresh(msg.publishedAt, store.settings.maxAgeSec, now)) {
        // Not remembered: a newer post, or a longer max age, may still bring it back.
        return { hit: false, reason: prev ? "duplicate" : "too_old" };
      }

      const allowAutoOpen =
        store.settings.autoOpen &&
        msg.allowAutoOpen !== false &&
        !(ageUnknown && store.settings.maxAgeSec > 0);

      // Limits are per author as well as global, so one account can't use up the
      // whole budget and block somebody else's genuine link.
      const sanitized = Lib.sanitizeTweetUrl(msg.tweetUrl);
      const author = sanitized.author.toLowerCase();
      const recentOpens = store.openTimes.filter((o) => o && now - o.ts < 3600000);
      const canOpen =
        allowAutoOpen &&
        recentOpens.length < MAX_OPENS_PER_HOUR &&
        recentOpens.filter((o) => now - o.ts < 60000).length < MAX_OPENS_PER_MIN &&
        !recentOpens.some(
          (o) => author && o.author === author && now - o.ts < AUTHOR_OPEN_GAP_MS
        );
      if (prev && !canOpen) return { hit: false, reason: "duplicate" };

      const recentNotifs = store.notifTimes.filter((n) => n && now - n.ts < 60000);
      const canNotify =
        !prev &&
        store.settings.notificationsEnabled &&
        recentNotifs.length < MAX_NOTIFS_PER_MIN &&
        !recentNotifs.some(
          (n) => author && n.author === author && n.post !== sanitized.tweetUrl
        );

      const canChime =
        store.settings.soundEnabled && now - store.lastChimeAt >= MIN_CHIME_GAP_MS;

      const item = {
        token: match.token,
        key: match.key,
        url: match.url,
        author: sanitized.author,
        tweetUrl: sanitized.tweetUrl,
        publishedAt: hasTimestamp ? msg.publishedAt : null,
        detectedAt: now,
        ageUnknown,
        opened: canOpen,
      };

      store.seenCodes[match.key] = {
        ts: now,
        status: canOpen ? "opened" : "notified",
      };
      store.seenCodes = Lib.pruneSeenMap(store.seenCodes, 1000);
      store.history = [item, ...store.history.filter((h) => h.key !== item.key)].slice(
        0,
        MAX_HISTORY
      );
      if (!prev) store.sessionHits += 1;

      const autoPaused = Boolean(canOpen && store.settings.pauseAfterAutoOpen);
      const localUpdates = {
        seenCodes: store.seenCodes,
        history: store.history,
      };
      if (autoPaused) {
        store.settings.enabled = false;
        localUpdates.settings = store.settings;
      }

      const sessionUpdates = { sessionHits: store.sessionHits };
      if (canOpen) {
        store.openTimes = [...recentOpens, { ts: now, author }];
        sessionUpdates.openTimes = store.openTimes;
      }
      if (canNotify) {
        store.notifTimes = [...recentNotifs, { ts: now, author, post: sanitized.tweetUrl }];
        sessionUpdates.notifTimes = store.notifTimes;
      }
      if (canChime) {
        store.lastChimeAt = now;
        sessionUpdates.lastChimeAt = now;
      }

      await Promise.all([
        chrome.storage.local.set(localUpdates),
        chrome.storage.session.set(sessionUpdates),
      ]);

      return { hit: true, item, autoPaused, canNotify, canChime, store };
    });

    if (!outcome.hit) {
      return { ok: false, reason: outcome.reason };
    }

    const { item, autoPaused, canNotify, canChime, store } = outcome;
    const tasks = [
      updateBadge(store),
      broadcastMessage({
        type: "NEW_MATCH",
        item,
        sessionHits: store.sessionHits,
      }),
    ];

    if (item.opened) tasks.push(openTab(item.url, false));
    if (autoPaused) {
      tasks.push(syncWatchdogAlarm(false));
      tasks.push(broadcastState(store));
    }
    if (canChime) tasks.push(playAlertSound());
    if (canNotify) tasks.push(showMatchNotification(item, false));

    await Promise.allSettled(tasks);
    return { ok: true, item };
  } finally {
    processingKeys.delete(lockKey);
  }
}

async function openOrFocusSearchUnlocked(enableMonitoring, preloadedStore) {
  const store = preloadedStore || (await loadStore());
  const targetPrefix = store.settings.targetPrefix;
  const searchUrl = Lib.buildSearchUrl(targetPrefix);

  const tabs = await chrome.tabs.query({
    url: ["https://x.com/search*", "https://twitter.com/search*"],
  });

  let targetTab =
    tabs.find(
      (t) => t.id === store.watchedTabId && Lib.isOwnSearchUrl(t.url || "", targetPrefix)
    ) ||
    tabs.find((t) => Lib.isOwnSearchUrl(t.url || "", targetPrefix)) ||
    null;
  if (targetTab && typeof targetTab.id === "number") {
    const updateProps = { active: true };
    if (!Lib.isLatestSearchUrl(targetTab.url || "", targetPrefix)) {
      updateProps.url = Lib.ensureLatestSearchUrl(targetTab.url || "", targetPrefix);
    }
    targetTab = await chrome.tabs.update(targetTab.id, updateProps);
    if (!updateProps.url) await reloadIfNotInjected(targetTab.id);
    if (targetTab && typeof targetTab.windowId === "number") {
      await chrome.windows.update(targetTab.windowId, { focused: true }).catch(() => {});
    }
  } else {
    targetTab = await chrome.tabs.create({ url: searchUrl, active: true });
  }

  store.watchedTabId = targetTab && typeof targetTab.id === "number" ? targetTab.id : null;
  store.lastHeartbeatAt = Date.now();
  if (enableMonitoring) {
    store.settings.enabled = true;
    store.started = true;
  }
  if (store.settings.enabled) await setTabKeepAlive(store.watchedTabId, true);

  await Promise.all([
    chrome.storage.local.set({ settings: store.settings, started: store.started }),
    chrome.storage.session.set({
      watchedTabId: store.watchedTabId,
      lastHeartbeatAt: store.lastHeartbeatAt,
    }),
  ]);

  await syncWatchdogAlarm(store.settings.enabled);
  await updateBadge(store);
  await broadcastState(store);
  return buildPublicState(store, store.watchedTabId);
}

function openOrFocusSearch(enableMonitoring) {
  return enqueueMutation(() => openOrFocusSearchUnlocked(enableMonitoring));
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm || alarm.name !== WATCHDOG_ALARM) return;
  const store = await loadStore();
  if (!store.settings.enabled || store.watchedTabId == null) return;

  const now = Date.now();
  if (store.rateLimitedUntil > now) return;

  if (store.rateLimitedUntil > 0 && now >= store.rateLimitedUntil) {
    const targetInfo = await enqueueMutation(async () => {
      const latest = await loadStore();
      if (!latest.settings.enabled || latest.watchedTabId == null) return null;
      if (latest.rateLimitedUntil === 0 || latest.rateLimitedUntil > Date.now()) return null;
      latest.rateLimitedUntil = 0;
      latest.lastHeartbeatAt = Date.now();
      await Promise.all([
        chrome.storage.local.set({ rateLimitedUntil: 0 }),
        chrome.storage.session.set({ lastHeartbeatAt: latest.lastHeartbeatAt }),
      ]);
      await updateBadge(latest);
      await broadcastState(latest);
      return { tabId: latest.watchedTabId, targetPrefix: latest.settings.targetPrefix };
    });

    if (targetInfo) {
      await safeReloadWatchedTab(targetInfo.tabId, targetInfo.targetPrefix);
    }
    return;
  }

  const staleMs = Math.max(store.settings.intervalSec, Lib.MIN_INTERVAL_SEC) * 1000 + 12000;
  // The tab may have planned a longer wait to spare X's quota: respect it.
  const overdue = now > store.nextReloadAt + 12000;
  if (overdue && now - store.lastHeartbeatAt > staleMs) {
    await chrome.storage.session.set({ lastHeartbeatAt: now });
    const reloaded = await safeReloadWatchedTab(
      store.watchedTabId,
      store.settings.targetPrefix
    );
    if (!reloaded) {
      const latest = await loadStore();
      await updateBadge(latest);
      await broadcastState(latest);
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueMutation(async () => {
    const store = await loadStore();
    if (store.watchedTabId === tabId) {
      // Closing the watched tab is a clear "stop", so don't keep claiming to watch.
      store.watchedTabId = null;
      store.settings.enabled = false;
      await Promise.all([
        chrome.storage.local.set({ settings: store.settings }),
        chrome.storage.session.set({ watchedTabId: null }),
      ]);
      await syncWatchdogAlarm(false);
      await updateBadge(store);
      await broadcastState(store);
    }
  }).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo || typeof changeInfo.url !== "string") return;
  enqueueMutation(async () => {
    const store = await loadStore();
    if (
      store.watchedTabId === tabId &&
      !Lib.isTargetSearchUrl(changeInfo.url, store.settings.targetPrefix)
    ) {
      store.watchedTabId = null;
      await chrome.storage.session.set({ watchedTabId: null });
      await updateBadge(store);
      await broadcastState(store);
    }
  }).catch(() => {});
});

// Opened by hand from a notification: don't open it a second time later.
function markOpened(key) {
  if (!key) return Promise.resolve();
  return enqueueMutation(async () => {
    const store = await loadStore();
    if (Object.hasOwn(store.seenCodes, key)) store.seenCodes[key].status = "opened";
    const item = store.history.find((h) => h.key === key);
    if (item) item.opened = true;
    await chrome.storage.local.set({ seenCodes: store.seenCodes, history: store.history });
    await broadcastState(store);
  });
}

chrome.notifications.onClicked.addListener(async (notifId) => {
  try {
    const entry = await popNotificationTarget(notifId, true);
    if (entry && entry.url) {
      await markOpened(entry.key);
      await openTab(entry.url, true);
    }
    await chrome.notifications.clear(notifId);
  } catch {
    // Ignore notification click errors.
  }
});

chrome.notifications.onButtonClicked.addListener(async (notifId, buttonIndex) => {
  try {
    const entry = await popNotificationTarget(notifId, true);
    if (entry) {
      let targetUrl = entry.url;
      if (buttonIndex === 1) {
        const safePost = Lib.sanitizeTweetUrl(entry.tweetUrl);
        targetUrl = safePost.tweetUrl || entry.url;
      }
      if (targetUrl === entry.url) await markOpened(entry.key);
      if (targetUrl) await openTab(targetUrl, true);
    }
    await chrome.notifications.clear(notifId);
  } catch {
    // Ignore notification button errors.
  }
});

chrome.notifications.onClosed.addListener((notifId) => {
  chrome.storage.session.remove(`notif:${notifId}`).catch(() => {});
});

// Browser start, install or update: find our search tab again, or say we stopped.
async function resumeOrPause(reloadTab) {
  const store = await loadStore();
  if (store.settings.enabled) {
    const tabs = await chrome.tabs.query({
      url: ["https://x.com/search*", "https://twitter.com/search*"],
    });
    const match = tabs.find((t) =>
      Lib.isOwnSearchUrl(t.url || "", store.settings.targetPrefix)
    );
    if (match && typeof match.id === "number") {
      store.watchedTabId = match.id;
      store.lastHeartbeatAt = Date.now();
      await setTabKeepAlive(match.id, true);
      if (reloadTab) await chrome.tabs.reload(match.id).catch(() => {});
    } else {
      store.settings.enabled = false;
      store.watchedTabId = null;
    }
  }
  await Promise.all([
    chrome.storage.local.set({ settings: store.settings }),
    chrome.storage.session.set({
      watchedTabId: store.watchedTabId,
      lastHeartbeatAt: store.lastHeartbeatAt,
    }),
  ]);
  await updateBadge(store);
  await syncWatchdogAlarm(store.settings.enabled);
}

chrome.runtime.onInstalled.addListener((details) => {
  // Browser updates fire this too, but only our own update kills the content script.
  const reloadTab = details.reason === "install" || details.reason === "update";
  enqueueMutation(async () => {
    // Someone updating already knows how it works: skip the first-run screen.
    if (details.reason === "update") await chrome.storage.local.set({ started: true });
    await resumeOrPause(reloadTab);
  }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  enqueueMutation(() => resumeOrPause(false)).catch(() => {});
});

// Access to X was just allowed: the open X tab has to reload to get the content
// script for good. The popup may have closed when the browser asked.
chrome.permissions.onAdded.addListener(() => {
  enqueueMutation(async () => {
    const { settings, watchedTabId } = await loadStore();
    if (!settings.enabled) return;
    if (await isWatcherTabLive(watchedTabId, settings.targetPrefix)) {
      await chrome.tabs.reload(watchedTabId);
    } else {
      await resumeOrPause(true);
    }
    await broadcastState(await loadStore());
  }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  if (!sender || sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, reason: "unauthorized" });
    return false;
  }

  const fromExtPage = isExtensionPage(sender);
  const senderTabId = sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null;

  (async () => {
    switch (msg.type) {
      case "GET_STATE": {
        const store = await loadStore();
        return fromExtPage
          ? buildPublicState(store, null)
          : buildTabState(store, senderTabId);
      }

      case "UPDATE_SETTINGS": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        return enqueueMutation(async () => {
          const store = await loadStore();
          const prevPrefix = store.settings.targetPrefix;
          store.settings = normalizeSettings(
            { ...store.settings, ...(msg.settings || {}) },
            prevPrefix
          );
          const prefixChanged = store.settings.targetPrefix !== prevPrefix;

          await chrome.storage.local.set({ settings: store.settings });
          if (prefixChanged && store.settings.enabled && store.watchedTabId != null) {
            try {
              const tab = await chrome.tabs.get(store.watchedTabId);
              if (tab && /^https:\/\/(?:x|twitter)\.com\/search\/?/i.test(tab.url || "")) {
                await chrome.tabs.update(store.watchedTabId, {
                  url: Lib.buildSearchUrl(store.settings.targetPrefix),
                });
              }
            } catch {
              // Tab may no longer exist.
            }
          }

          await syncWatchdogAlarm(store.settings.enabled);
          await updateBadge(store);
          await broadcastState(store);
          return buildPublicState(store, null);
        });
      }

      case "TOGGLE_ENABLED": {
        return enqueueMutation(async () => {
          const store = await loadStore();
          if (!fromExtPage && !isAllowedXTab(sender, store.settings.targetPrefix)) {
            return { ok: false, reason: "unauthorized" };
          }

          const nextEnabled =
            typeof msg.enabled === "boolean" ? msg.enabled : !store.settings.enabled;

          // Never clear an unexpired cooldown when pausing or resuming.
          if (store.rateLimitedUntil <= Date.now()) {
            store.rateLimitedUntil = 0;
          }

          if (nextEnabled) {
            if (fromExtPage) return openOrFocusSearchUnlocked(true, store);
            store.watchedTabId = senderTabId;
            store.lastHeartbeatAt = Date.now();
          }

          store.settings.enabled = nextEnabled;
          store.started = true;
          await setTabKeepAlive(store.watchedTabId, nextEnabled);
          await Promise.all([
            chrome.storage.local.set({
              settings: store.settings,
              rateLimitedUntil: store.rateLimitedUntil,
              started: true,
            }),
            chrome.storage.session.set({
              watchedTabId: store.watchedTabId,
              lastHeartbeatAt: store.lastHeartbeatAt,
            }),
          ]);

          await syncWatchdogAlarm(store.settings.enabled);
          await updateBadge(store);
          await broadcastState(store);
          return fromExtPage
            ? buildPublicState(store, null)
            : buildTabState(store, senderTabId);
        });
      }

      case "CLAIM_WATCHER": {
        return enqueueMutation(async () => {
          const store = await loadStore();
          if (!isAllowedXTab(sender, store.settings.targetPrefix)) {
            return buildTabState(store, senderTabId);
          }
          if (
            !store.settings.enabled ||
            !Lib.isOwnSearchUrl(sender.tab.url || "", store.settings.targetPrefix)
          ) {
            return buildTabState(store, senderTabId);
          }
          const alreadyLive = await isWatcherTabLive(
            store.watchedTabId,
            store.settings.targetPrefix
          );
          if (!alreadyLive || store.watchedTabId === senderTabId) {
            store.watchedTabId = senderTabId;
            store.lastHeartbeatAt = Date.now();
            await chrome.storage.session.set({
              watchedTabId: store.watchedTabId,
              lastHeartbeatAt: store.lastHeartbeatAt,
            });
            await syncWatchdogAlarm(true);
            await setTabKeepAlive(store.watchedTabId, true);
            await updateBadge(store);
            await broadcastState(store);
          }
          return buildTabState(store, senderTabId);
        });
      }

      case "OPEN_OR_FOCUS_SEARCH": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        return openOrFocusSearch(Boolean(msg.enable));
      }

      case "MARK_OPENED": {
        if (!fromExtPage) {
          const store = await loadStore();
          if (
            senderTabId == null ||
            senderTabId !== store.watchedTabId ||
            !isAllowedXTab(sender, store.settings.targetPrefix)
          ) {
            return { ok: false, reason: "unauthorized" };
          }
        }
        await markOpened(typeof msg.key === "string" ? msg.key : "");
        return { ok: true };
      }

      case "HEARTBEAT": {
        return enqueueMutation(async () => {
          const store = await loadStore();
          if (
            !senderTabId ||
            senderTabId !== store.watchedTabId ||
            !isAllowedXTab(sender, store.settings.targetPrefix)
          ) {
            return { ok: false, reason: "unauthorized" };
          }
          const now = Date.now();
          const planned = Number(msg.nextReloadAt) || 0;
          await chrome.storage.session.set({
            lastHeartbeatAt: now,
            nextReloadAt: Math.min(planned, now + 150000),
          });
          return { ok: true };
        });
      }

      case "CANDIDATE_FOUND":
        return handleCandidate(msg, sender);

      case "REPORT_RATE_LIMIT": {
        return enqueueMutation(async () => {
          const store = await loadStore();
          if (
            !senderTabId ||
            senderTabId !== store.watchedTabId ||
            !isAllowedXTab(sender, store.settings.targetPrefix)
          ) {
            return { ok: false, reason: "unauthorized" };
          }

          const now = Date.now();
          const nextErrors = store.consecutiveErrors + 1;
          let untilMs;
          if (Number.isFinite(msg.resetEpochSec) && msg.resetEpochSec * 1000 > now) {
            untilMs = msg.resetEpochSec * 1000 + 5000;
          } else {
            const schedule =
              msg.source === "dom_error" ? DOM_BACKOFF_SEC : HTTP_BACKOFF_SEC;
            untilMs =
              now + schedule[Math.min(nextErrors - 1, schedule.length - 1)] * 1000;
          }

          const clamped = Math.min(
            now + MAX_COOLDOWN_MS,
            Math.max(now + MIN_COOLDOWN_MS, untilMs)
          );
          store.rateLimitedUntil = Math.max(store.rateLimitedUntil, clamped);
          store.consecutiveErrors = nextErrors;

          await Promise.all([
            chrome.storage.local.set({ rateLimitedUntil: store.rateLimitedUntil }),
            chrome.storage.session.set({ consecutiveErrors: store.consecutiveErrors }),
          ]);
          await updateBadge(store);
          await broadcastState(store);
          return buildTabState(store, senderTabId);
        });
      }

      case "SEARCH_HEALTHY": {
        return enqueueMutation(async () => {
          const store = await loadStore();
          if (
            !senderTabId ||
            senderTabId !== store.watchedTabId ||
            !isAllowedXTab(sender, store.settings.targetPrefix)
          ) {
            return { ok: false, reason: "unauthorized" };
          }
          if (store.rateLimitedUntil > Date.now()) {
            return { ok: false, reason: "in_cooldown" };
          }
          if (store.consecutiveErrors !== 0) {
            await chrome.storage.session.set({ consecutiveErrors: 0 });
          }
          return { ok: true };
        });
      }

      case "CLEAR_RATE_LIMIT": {
        return enqueueMutation(async () => {
          const store = await loadStore();
          if (
            !fromExtPage &&
            (!senderTabId ||
              senderTabId !== store.watchedTabId ||
              !isAllowedXTab(sender, store.settings.targetPrefix))
          ) {
            return { ok: false, reason: "unauthorized" };
          }
          if (store.rateLimitedUntil > Date.now() && !fromExtPage) {
            return { ok: false, reason: "unexpired" };
          }
          if (store.rateLimitedUntil !== 0) {
            store.rateLimitedUntil = 0;
            await Promise.all([
              chrome.storage.local.set({ rateLimitedUntil: 0 }),
              chrome.storage.session.set({ lastHeartbeatAt: Date.now() }),
            ]);
            await updateBadge(store);
            await broadcastState(store);
          }
          return fromExtPage
            ? buildPublicState(store, null)
            : buildTabState(store, senderTabId);
        });
      }

      case "RETRY_NOW": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        return enqueueMutation(async () => {
          const store = await loadStore();
          store.rateLimitedUntil = 0;
          store.lastHeartbeatAt = Date.now();
          await Promise.all([
            chrome.storage.local.set({ rateLimitedUntil: 0 }),
            chrome.storage.session.set({ lastHeartbeatAt: store.lastHeartbeatAt }),
          ]);
          await updateBadge(store);
          await broadcastState(store);
          if (store.watchedTabId != null) {
            await safeReloadWatchedTab(store.watchedTabId, store.settings.targetPrefix);
          }
          return buildPublicState(store, null);
        });
      }

      case "CLEAR_HISTORY": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        return enqueueMutation(async () => {
          const store = await loadStore();
          store.history = [];
          store.sessionHits = 0;
          await Promise.all([
            chrome.storage.local.set({ history: [] }),
            chrome.storage.session.set({ sessionHits: 0 }),
          ]);
          await updateBadge(store);
          await broadcastState(store);
          return buildPublicState(store, null);
        });
      }

      case "CLEAR_SEEN": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        return enqueueMutation(async () => {
          const store = await loadStore();
          store.seenCodes = {};
          await chrome.storage.local.set({ seenCodes: {} });
          await broadcastMessage({ type: "SEEN_CLEARED" });
          await broadcastState(store);
          return buildPublicState(store, null);
        });
      }

      case "TEST_ALERT": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        const store = await loadStore();
        const searchUrl = Lib.buildSearchUrl(store.settings.targetPrefix);
        const [soundOk, notificationOk] = await Promise.all([
          playAlertSound(),
          showMatchNotification(
            { token: "TEST", url: searchUrl, tweetUrl: "" },
            true
          ),
        ]);
        return { ok: soundOk || notificationOk, soundOk, notificationOk };
      }

      default:
        return null;
    }
  })()
    .then(sendResponse)
    .catch((err) => {
      sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
    });

  return true;
});
