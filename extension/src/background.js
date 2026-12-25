"use strict";

if (
  typeof importScripts === "function" &&
  (!globalThis.XLinkRadarLib || !globalThis.XLinkRadarSources || !globalThis.XLinkRadarChime)
) {
  importScripts("lib/matcher.js", "lib/sources.js", "lib/chime.js");
}

const Lib = globalThis.XLinkRadarLib;
const Sources = globalThis.XLinkRadarSources;
const Chime = globalThis.XLinkRadarChime;
const IS_FIREFOX = chrome.runtime.getURL("").startsWith("moz-extension:");
const WATCHDOG_ALARM = "watchdog";
const OFFSCREEN_URL = chrome.runtime.getURL("src/offscreen.html");
const X_ORIGINS = ["https://x.com/*", "https://twitter.com/*"];
const BLUESKY_ORIGINS = [Sources.BLUESKY_ORIGIN];
const MAX_HISTORY = 50;
const MAX_SAVED_RADARS = 10;
const MAX_RADAR_NAME_LEN = 40;
const MAX_OPENS_PER_MIN = 2;
const MAX_OPENS_PER_HOUR = 20;
const AUTHOR_OPEN_GAP_MS = 600000;
const MAX_NOTIFS_PER_MIN = 3;
const MIN_CHIME_GAP_MS = 3000;
const MAX_COOLDOWN_MS = 900000;
const MIN_COOLDOWN_MS = 60000;
const SINGLE_POLL_BURST_CAP = 5;
const NOTIF_TTL_MS = 600000;
const DOM_BACKOFF_SEC = [90, 180, 360, 600];
const HTTP_BACKOFF_SEC = [120, 240, 480, 900];
const BSKY_403_BACKOFF_SEC = [300, 600, 900];
const BSKY_MIN_INTERVAL_SEC =
  (Sources.PROVIDERS && Sources.PROVIDERS.bluesky && Sources.PROVIDERS.bluesky.minIntervalSec) ||
  30;

const CONTROL_OR_INVISIBLE_RE =
  /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD\u034F]/;
const STRIP_CONTROL_OR_INVISIBLE_RE =
  /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD\u034F]/g;
const RADAR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const processingKeys = new Set();
const enqueueMutation = Lib.createSerialQueue();
let creatingOffscreenPromise = null;
let blueskyPollInFlight = false;

// Content scripts go through messages; they never need direct storage access.
if (chrome.storage?.local && typeof chrome.storage.local.setAccessLevel === "function") {
  chrome.storage.local
    .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
}
if (chrome.storage?.session && typeof chrome.storage.session.setAccessLevel === "function") {
  chrome.storage.session
    .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
    .catch(() => {});
}

function stripUnsafe(val) {
  if (typeof val !== "string") return "";
  return val.replace(STRIP_CONTROL_OR_INVISIBLE_RE, "");
}

function clampNumber(val, min, max, fallback) {
  if (val === "" || val === null || val === undefined) return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function getTargetOpts(settings) {
  return {
    aliasPrefixes: Array.isArray(settings && settings.aliasPrefixes)
      ? settings.aliasPrefixes
      : [],
  };
}

function normalizeSources(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    x: src.x === undefined ? true : Boolean(src.x),
    bluesky: Boolean(src.bluesky),
  };
}

function validateAliasPrefixes(rawAliases, targetPrefix) {
  if (rawAliases === undefined) return { ok: true, value: [] };
  if (!Array.isArray(rawAliases)) {
    return { ok: false, error: "Alias prefixes must be a list." };
  }
  const primary = Lib.parseTargetPrefix(targetPrefix);
  if (!primary) return { ok: false, error: "Invalid link prefix." };

  const out = [];
  const seen = new Set([primary.prefix]);
  for (const raw of rawAliases) {
    if (typeof raw !== "string") {
      return { ok: false, error: "Each alias prefix must be text." };
    }
    const parsed = Lib.parseTargetPrefix(raw);
    if (!parsed) {
      return { ok: false, error: `Invalid alias prefix: ${stripUnsafe(raw).slice(0, 40)}` };
    }
    if (Boolean(parsed.queryParam) !== Boolean(primary.queryParam)) {
      return { ok: false, error: "Alias prefix format must match the main link prefix." };
    }
    if (seen.has(parsed.prefix)) continue;
    if (out.length >= 4) {
      return { ok: false, error: "Up to 4 alias prefixes are supported." };
    }
    seen.add(parsed.prefix);
    out.push(parsed.prefix);
  }
  return { ok: true, value: out };
}

function normalizeSavedRadars(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  for (const entry of raw) {
    if (out.length >= MAX_SAVED_RADARS) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const id = typeof entry.id === "string" && RADAR_ID_RE.test(entry.id) ? entry.id : "";
    if (!id || seenIds.has(id)) continue;
    const name = typeof entry.name === "string" ? stripUnsafe(entry.name).trim() : "";
    if (!name || Array.from(name).length > MAX_RADAR_NAME_LEN) continue;
    const targetPrefix = Lib.normalizeTargetPrefix(entry.targetPrefix);
    if (!targetPrefix) continue;
    const aliasPrefixes = Lib.normalizeAliases(entry.aliasPrefixes, targetPrefix);
    const qRes = Lib.validateQueryFilter(entry.queryFilter || "");
    const queryFilter = qRes.ok ? qRes.value : "";
    seenIds.add(id);
    out.push({ id, name, targetPrefix, aliasPrefixes, queryFilter });
  }
  return out;
}

function canonicalRadarSignature(radar) {
  const aliases = Array.isArray(radar.aliasPrefixes) ? [...radar.aliasPrefixes].sort() : [];
  return JSON.stringify([radar.targetPrefix, aliases, radar.queryFilter || ""]);
}

function makeRadarId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `r_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }
  return `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeSettings(raw, fallbackPrefix = Lib.DEFAULT_TARGET_PREFIX) {
  const merged = { ...Lib.DEFAULT_SETTINGS, ...(raw || {}) };
  const targetPrefix =
    Lib.normalizeTargetPrefix(merged.targetPrefix) ||
    fallbackPrefix ||
    Lib.DEFAULT_TARGET_PREFIX;
  return {
    enabled: Boolean(merged.enabled),
    targetPrefix,
    aliasPrefixes: Lib.normalizeAliases(merged.aliasPrefixes, targetPrefix),
    queryFilter: Lib.normalizeQueryFilter(merged.queryFilter),
    intervalSec: clampNumber(
      merged.intervalSec,
      Lib.MIN_INTERVAL_SEC,
      120,
      Lib.DEFAULT_SETTINGS.intervalSec
    ),
    maxAgeSec: clampNumber(merged.maxAgeSec, 0, 3600, Lib.DEFAULT_SETTINGS.maxAgeSec),
    autoOpen: Boolean(merged.autoOpen),
    openInBackground: Boolean(merged.openInBackground),
    pauseAfterAutoOpen: Boolean(merged.pauseAfterAutoOpen),
    soundEnabled: Boolean(merged.soundEnabled),
    notificationsEnabled: Boolean(merged.notificationsEnabled),
    ignoreQuoted: Boolean(merged.ignoreQuoted),
    sources: normalizeSources(merged.sources),
    savedRadars: normalizeSavedRadars(merged.savedRadars),
  };
}

function normalizeBlueskyState(raw) {
  const s = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    etag: typeof s.etag === "string" ? stripUnsafe(s.etag).trim() : "",
    lastPollAt: Number(s.lastPollAt) || 0,
    nextPollAt: Number(s.nextPollAt) || 0,
    rateLimitedUntil: Number(s.rateLimitedUntil) || 0,
    consecutiveErrors: Math.max(0, Math.floor(Number(s.consecutiveErrors) || 0)),
    lastError: typeof s.lastError === "string" ? stripUnsafe(s.lastError).slice(0, 120) : "",
  };
}

function normalizeSourceState(raw) {
  const s = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    bluesky: normalizeBlueskyState(s.bluesky),
  };
}

function isValidHistoryItem(item) {
  return Boolean(
    item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      typeof item.url === "string" &&
      item.url.length > 0
  );
}

function isXOrigin(origin) {
  if (typeof origin !== "string") return false;
  return /^https:\/\/(?:\*\.)?(?:x|twitter)\.com\//i.test(origin);
}

function isBlueskyOrigin(origin) {
  if (typeof origin !== "string") return false;
  return /^https:\/\/api\.bsky\.app\//i.test(origin);
}

async function hasOriginAccess(origins) {
  if (!chrome.permissions || typeof chrome.permissions.contains !== "function") {
    return true;
  }
  try {
    return Boolean(await chrome.permissions.contains({ origins }));
  } catch {
    return false;
  }
}

async function getAccessFlags() {
  const [hasXAccess, hasBlueskyAccess] = await Promise.all([
    hasOriginAccess(X_ORIGINS),
    hasOriginAccess(BLUESKY_ORIGINS),
  ]);
  return { hasXAccess, hasBlueskyAccess };
}

function isExtensionPage(sender) {
  if (!sender || sender.tab) return false;
  return (
    typeof sender.url === "string" &&
    sender.url.startsWith(chrome.runtime.getURL(""))
  );
}

function isAllowedXTab(sender, settings) {
  return Boolean(
    sender &&
      sender.tab &&
      typeof sender.tab.id === "number" &&
      Lib.isTargetSearchUrl(sender.tab.url || "", settings.targetPrefix, getTargetOpts(settings))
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
      authRequired: false,
      lastAutoPausedToken: "",
      sourceState: { bluesky: {} },
    }),
  ]);

  return {
    settings: normalizeSettings(localData.settings),
    seenCodes:
      localData.seenCodes &&
      typeof localData.seenCodes === "object" &&
      !Array.isArray(localData.seenCodes)
        ? localData.seenCodes
        : {},
    history: Array.isArray(localData.history)
      ? localData.history.filter(isValidHistoryItem)
      : [],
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
    authRequired: Boolean(sessionData.authRequired),
    lastAutoPausedToken:
      typeof sessionData.lastAutoPausedToken === "string"
        ? stripUnsafe(sessionData.lastAutoPausedToken)
        : "",
    sourceState: normalizeSourceState(sessionData.sourceState),
  };
}

// The gecko's eye is open while it watches and shut when it doesn't. The badge
// stays one or two characters long: anything wider hides the icon.
async function updateBadge(store, preloadedAccess) {
  const access = preloadedAccess || (await getAccessFlags());
  const { settings, sessionHits, rateLimitedUntil, watchedTabId, authRequired, sourceState } =
    store;
  const now = Date.now();

  const xActive = settings.sources.x;
  const bskyActive = settings.sources.bluesky;
  const xMissingAccess = xActive && !access.hasXAccess;
  const xRunnable = xActive && access.hasXAccess && watchedTabId != null && !authRequired;
  const bskyRunnable = bskyActive && access.hasBlueskyAccess;
  const anyRunnable = xRunnable || bskyRunnable;

  const xWaiting = xRunnable && Number(rateLimitedUntil) > now;
  const bskyWaiting = bskyRunnable && Number(sourceState.bluesky.rateLimitedUntil) > now;
  const allRunnableWaiting =
    anyRunnable && (!xRunnable || xWaiting) && (!bskyRunnable || bskyWaiting);

  const watching = settings.enabled && anyRunnable;
  const face = watching ? "watching" : "paused";

  let status = "paused";
  let text = "";

  if (!settings.enabled) {
    if (xMissingAccess) {
      status = "X access needed";
      text = "!";
    } else {
      status = "paused";
      if (sessionHits > 0) text = sessionHits > 9 ? "9+" : String(sessionHits);
    }
  } else if (!anyRunnable) {
    text = "!";
    if (xMissingAccess && !bskyActive) {
      status = "X access needed";
    } else if (xActive && authRequired && !bskyActive) {
      status = "sign in to X to continue";
    } else if (bskyActive && !access.hasBlueskyAccess && !xActive) {
      status = "Bluesky access needed";
    } else if (xActive && watchedTabId == null) {
      status = "not watching, the X tab is gone";
    } else {
      status = "not watching, no active sources";
    }
  } else if (allRunnableWaiting) {
    text = "!";
    if (xWaiting && bskyWaiting) {
      status = "waiting for rate limits";
    } else if (bskyWaiting) {
      status = "waiting for Bluesky's limit";
    } else {
      status = "waiting for X's limit";
    }
  } else if (authRequired || xMissingAccess) {
    text = "!";
    status = authRequired
      ? "watching Bluesky (sign in to X)"
      : "watching Bluesky (X access needed)";
  } else {
    status = "watching";
    if (sessionHits > 0) text = sessionHits > 9 ? "9+" : String(sessionHits);
  }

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
      chrome.action.setBadgeBackgroundColor({
        color: text === "!" ? "#ffc400" : "#1f7a1c",
      }),
      chrome.action.setBadgeTextColor({
        color: text === "!" ? "#1b1f1b" : "#ffffff",
      }),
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

function buildPublicState(store, tabId, preloadedAccess) {
  const access = preloadedAccess || { hasXAccess: true, hasBlueskyAccess: true };
  const bsky = store.sourceState.bluesky;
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
    defaultSearchUrl: Lib.buildSearchUrl(
      store.settings.targetPrefix,
      store.settings.queryFilter,
      getTargetOpts(store.settings)
    ),
    hasXAccess: Boolean(access.hasXAccess),
    hasBlueskyAccess: Boolean(access.hasBlueskyAccess),
    authRequired: Boolean(store.authRequired),
    lastAutoPausedToken: store.lastAutoPausedToken || "",
    sourceState: {
      bluesky: {
        lastPollAt: bsky.lastPollAt || 0,
        nextPollAt: bsky.nextPollAt || 0,
        rateLimitedUntil: bsky.rateLimitedUntil || 0,
        consecutiveErrors: bsky.consecutiveErrors || 0,
        lastError: bsky.lastError || "",
      },
    },
  };
}

function buildTabState(store, tabId) {
  return {
    settings: store.settings,
    isWatchedTab: typeof tabId === "number" && store.watchedTabId === tabId,
    sessionHits: store.sessionHits,
    rateLimitedUntil: store.rateLimitedUntil || 0,
    authRequired: Boolean(store.authRequired),
  };
}

async function broadcastState(store, preloadedAccess) {
  const access = preloadedAccess || (await getAccessFlags());
  try {
    await chrome.runtime.sendMessage({
      type: "STATE_UPDATED",
      state: buildPublicState(store, null, access),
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

async function playAlertSound() {
  if (!chrome.offscreen) {
    return Chime && typeof Chime.playChime === "function" ? Chime.playChime() : false;
  }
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

async function sweepExpiredNotifications(now = Date.now()) {
  try {
    const all = await chrome.storage.session.get(null);
    if (!all || typeof all !== "object") return;
    const staleKeys = [];
    for (const [k, v] of Object.entries(all)) {
      if (!k.startsWith("notif:")) continue;
      const createdAt = v && typeof v === "object" ? Number(v.createdAt) || 0 : 0;
      if (!createdAt || now - createdAt > NOTIF_TTL_MS) {
        staleKeys.push(k);
      }
    }
    if (staleKeys.length > 0) {
      await chrome.storage.session.remove(staleKeys).catch(() => {});
    }
  } catch {
    // Ignore notification sweep errors.
  }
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
    const rawToken = isTest ? "test" : String(item.token || "link");
    const safeToken = rawToken.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) || "link";
    const notifId = `xlr-${safeToken}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const cleanAuthor = stripUnsafe(item.author || "").trim();
    const cleanUrl = stripUnsafe(item.url || "").trim();
    const source = item.source === "bluesky" ? "bluesky" : "x";
    const authorLabel = cleanAuthor
      ? cleanAuthor.startsWith("did:")
        ? ` from ${cleanAuthor}`
        : ` from @${cleanAuthor.replace(/^@+/, "")}`
      : "";
    const sourceLabel = source === "bluesky" ? " · Bluesky" : "";
    const ageNote = item.ageUnknown ? ", age unknown" : "";
    const title = isTest
      ? "X Link Radar test"
      : `New link${authorLabel}${sourceLabel}${ageNote}`;

    let message = "Desktop notifications are working.";
    if (!isTest) {
      const cleanSnippet = item.snippet
        ? Lib.sanitizeSnippet(item.snippet, { maxLen: 100, stripUrls: false })
        : "";
      message = cleanSnippet ? `${cleanUrl}\n${cleanSnippet}` : cleanUrl;
    }

    const postUrl = item.postUrl || item.tweetUrl || "";
    await sweepExpiredNotifications();
    await saveNotificationTarget(notifId, {
      url: cleanUrl,
      tweetUrl: item.tweetUrl || "",
      postUrl,
      source,
      key: item.key || "",
      createdAt: Date.now(),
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
            buttons: postUrl
              ? [{ title: "Open link" }, { title: "View post" }]
              : [{ title: "Open link" }],
          }),
    });
    return true;
  } catch {
    return false;
  }
}

async function openTab(url, focusWindow, openInBackground = false) {
  if (!Lib.isSafeHttpsUrl(url)) return false;
  const bg = Boolean(openInBackground);
  try {
    const tab = await chrome.tabs.create({ url, active: !bg });
    if (focusWindow && !bg && tab && typeof tab.windowId === "number") {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

async function safeReloadWatchedTab(tabId, settings) {
  if (typeof tabId !== "number") return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (
      !tab ||
      !Lib.isTargetSearchUrl(tab.url || "", settings.targetPrefix, getTargetOpts(settings))
    ) {
      await chrome.storage.session.set({ watchedTabId: null, authRequired: false });
      return false;
    }
    await chrome.tabs.reload(tabId);
    return true;
  } catch {
    await chrome.storage.session.set({ watchedTabId: null, authRequired: false });
    return false;
  }
}

// Memory Saver would otherwise be free to unload the tab we are watching.
async function setTabKeepAlive(tabId, keepAlive) {
  if (IS_FIREFOX) return;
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

async function isWatcherTabLive(tabId, settings) {
  if (typeof tabId !== "number") return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    return Boolean(
      tab &&
        Lib.isTargetSearchUrl(tab.url || "", settings.targetPrefix, getTargetOpts(settings))
    );
  } catch {
    return false;
  }
}

// Preserve "opened" (and legacy numeric) entries over "notified" when evicting past maxEntries.
function pruneSeenMapPreserveOpened(seenMap, maxEntries = 1000) {
  const out = Object.create(null);
  if (!seenMap || typeof seenMap !== "object") return out;
  const limit = Math.max(1, Number(maxEntries) || 1000);
  const entries = Object.entries(seenMap);
  if (entries.length <= limit) {
    return Lib.pruneSeenMap(seenMap, limit);
  }

  entries.sort((a, b) => {
    const sa = typeof a[1] === "number" ? "opened" : a[1] && a[1].status;
    const sb = typeof b[1] === "number" ? "opened" : b[1] && b[1].status;
    const pa = sa === "opened" ? 1 : 0;
    const pb = sb === "opened" ? 1 : 0;
    if (pa !== pb) return pb - pa;
    const ta = typeof a[1] === "number" ? a[1] : Number(a[1] && a[1].ts) || 0;
    const tb = typeof b[1] === "number" ? b[1] : Number(b[1] && b[1].ts) || 0;
    return tb - ta;
  });

  for (let i = 0; i < limit; i++) {
    out[entries[i][0]] = entries[i][1];
  }
  return out;
}

// from:/-from: are X-only (matching sources.js and popup.js); drop them while keeping quoted phrases and keywords/excludes intact.
function stripFromClausesForBluesky(queryFilter) {
  if (typeof queryFilter !== "string" || !queryFilter.trim()) return "";
  const tokens = [];
  let i = 0;
  const len = queryFilter.length;
  while (i < len) {
    while (i < len && /\s/.test(queryFilter[i])) i++;
    if (i >= len) break;
    const negQuote = queryFilter[i] === "-" && queryFilter[i + 1] === '"';
    if (queryFilter[i] === '"' || negQuote) {
      const start = negQuote ? i + 1 : i;
      const close = queryFilter.indexOf('"', start + 1);
      if (close === -1) break;
      tokens.push({ value: queryFilter.slice(i, close + 1), quoted: true });
      i = close + 1;
      continue;
    }
    if (queryFilter[i] === "(" || queryFilter[i] === ")") {
      tokens.push({ value: queryFilter[i], quoted: false });
      i++;
      continue;
    }
    const start = i;
    while (i < len && !/[\s()"]/.test(queryFilter[i])) i++;
    const word = queryFilter.slice(start, i);
    if (!/^-?from:/i.test(word)) {
      tokens.push({ value: word, quoted: false });
    }
  }

  const out = [];
  for (const tok of tokens) {
    if (!tok.quoted && tok.value === "OR") {
      if (out.length === 0) continue;
      const prev = out[out.length - 1];
      if (!prev.quoted && (prev.value === "(" || prev.value === "OR")) continue;
      out.push(tok);
      continue;
    }
    if (!tok.quoted && tok.value === ")") {
      while (out.length > 0 && !out[out.length - 1].quoted && out[out.length - 1].value === "OR") {
        out.pop();
      }
      if (out.length > 0 && !out[out.length - 1].quoted && out[out.length - 1].value === "(") {
        out.pop();
        continue;
      }
    }
    out.push(tok);
  }
  while (out.length > 0 && !out[out.length - 1].quoted && out[out.length - 1].value === "OR") {
    out.pop();
  }

  let result = "";
  for (let idx = 0; idx < out.length; idx++) {
    const tok = out[idx];
    const prev = idx > 0 ? out[idx - 1] : null;
    if (!result) result = tok.value;
    else if ((!tok.quoted && tok.value === ")") || (prev && !prev.quoted && prev.value === "(")) {
      result += tok.value;
    } else {
      result += ` ${tok.value}`;
    }
  }
  return result.trim();
}

function passesCandidateTextFilter(source, queryFilter, meta, snippet) {
  if (!queryFilter) return true;
  if (source === "bluesky") {
    const bskyFilter = stripFromClausesForBluesky(queryFilter);
    return bskyFilter ? Lib.matchesTextFilter(meta, bskyFilter) : true;
  }
  // X content script already ran the full filter on tweet text; re-check from:/-from: and excludes.
  const parsed = Lib.parseTextFilter(queryFilter);
  const parts = [];
  for (const h of parsed.fromHandles) parts.push(`from:${h}`);
  for (const h of parsed.excludeHandles) parts.push(`-from:${h}`);
  for (const term of parsed.excludeTerms) {
    const safeTerm = term.replace(/"/g, "");
    if (!safeTerm) continue;
    parts.push(safeTerm.includes(" ") ? `-"${safeTerm}"` : `-${safeTerm}`);
  }
  if (parts.length === 0) return true;
  const recheckText = meta.text || snippet || "";
  return Lib.matchesTextFilter({ author: meta.author, text: recheckText }, parts.join(" "));
}

async function processCandidate(candidate, { batchSize = 1, xSender = null } = {}) {
  if (!candidate || typeof candidate !== "object" || !candidate.url) {
    return { ok: false, reason: "invalid_url" };
  }

  const outcome = await enqueueMutation(async () => {
    const store = await loadStore();
    if (!store.settings.enabled) {
      return { hit: false, reason: "disabled" };
    }

    const source = candidate.source === "bluesky" ? "bluesky" : "x";
    const targetOpts = getTargetOpts(store.settings);

    if (source === "x") {
      if (!store.settings.sources.x) {
        return { hit: false, reason: "disabled" };
      }
      if (!xSender || !xSender.tab || xSender.tab.id !== store.watchedTabId) {
        return { hit: false, reason: "unauthorized" };
      }
      if (!Lib.isTargetSearchUrl(xSender.tab.url || "", store.settings.targetPrefix, targetOpts)) {
        return { hit: false, reason: "unauthorized" };
      }
    } else if (!store.settings.sources.bluesky) {
      return { hit: false, reason: "disabled" };
    }

    const matchFn =
      typeof Lib.matchTargetUrlDetailed === "function"
        ? Lib.matchTargetUrlDetailed
        : Lib.matchTargetUrl;
    const match = matchFn(candidate.url, store.settings.targetPrefix, targetOpts);
    if (!match) {
      return { hit: false, reason: "invalid_url" };
    }
    const spec = Lib.parseTargetSpec(store.settings.targetPrefix, targetOpts);
    const rawCandidatePrefix =
      typeof candidate.matchedPrefix === "string"
        ? Lib.normalizeTargetPrefix(candidate.matchedPrefix)
        : "";
    const matchedPrefix =
      rawCandidatePrefix && spec && spec.prefixes.includes(rawCandidatePrefix)
        ? rawCandidatePrefix
        : match.matchedPrefix || store.settings.targetPrefix;

    // A link that was only notified (a cap was reached, or a spam post carried it
    // first) may still be opened when a better post shows up.
    const prev = Object.hasOwn(store.seenCodes, match.key)
      ? store.seenCodes[match.key]
      : null;
    const prevStatus =
      prev === null
        ? null
        : typeof prev === "number"
          ? "opened"
          : prev && typeof prev === "object"
            ? prev.status
            : null;
    if (prev && prevStatus !== "notified") {
      return { hit: false, reason: "duplicate" };
    }

    // Do not mark quoted tokens as seen so a later original post can still trigger.
    if (store.settings.ignoreQuoted && candidate.isQuoted) {
      return { hit: false, reason: "ignored_quoted" };
    }

    const sanitizedPost = Sources.sanitizePostUrl(
      candidate.postUrl || candidate.tweetUrl || "",
      source,
      Lib
    );
    const authorDisplay = stripUnsafe(sanitizedPost.author || "").trim();
    const snippet = Lib.sanitizeSnippet(candidate.snippet || candidate.rawText || "", {
      maxLen: 140,
      decodeEntities: false,
      stripUrls: true,
    });

    if (
      !passesCandidateTextFilter(
        source,
        store.settings.queryFilter,
        {
          author: authorDisplay,
          text: candidate.rawText || candidate.snippet || "",
          isQuoted: Boolean(candidate.isQuoted),
        },
        snippet
      )
    ) {
      return { hit: false, reason: "filtered_out" };
    }

    const now = Date.now();
    const hasTimestamp = Number.isFinite(candidate.publishedAt);
    const ageUnknown = !hasTimestamp;

    if (hasTimestamp && !Lib.isFresh(candidate.publishedAt, store.settings.maxAgeSec, now)) {
      // Not remembered: a newer post, or a longer max age, may still bring it back.
      return { hit: false, reason: prev ? "duplicate" : "too_old" };
    }

    const allowAutoOpen =
      store.settings.autoOpen &&
      candidate.allowAutoOpen !== false &&
      batchSize <= SINGLE_POLL_BURST_CAP &&
      !(ageUnknown && store.settings.maxAgeSec > 0);

    // Limits are per namespaced author as well as global, so one account can't use up
    // the whole budget and block somebody else's genuine link.
    const authorLower = authorDisplay.toLowerCase();
    const authorKey = authorLower ? `${source}:${authorLower}` : "";
    const recentOpens = store.openTimes.filter((o) => o && now - o.ts < 3600000);
    const canOpen =
      allowAutoOpen &&
      recentOpens.length < MAX_OPENS_PER_HOUR &&
      recentOpens.filter((o) => now - o.ts < 60000).length < MAX_OPENS_PER_MIN &&
      !recentOpens.some(
        (o) => authorKey && o.author === authorKey && now - o.ts < AUTHOR_OPEN_GAP_MS
      );
    if (prev && !canOpen) return { hit: false, reason: "duplicate" };

    const recentNotifs = store.notifTimes.filter((n) => n && now - n.ts < 60000);
    const canNotify =
      !prev &&
      store.settings.notificationsEnabled &&
      recentNotifs.length < MAX_NOTIFS_PER_MIN &&
      !recentNotifs.some(
        (n) => authorKey && n.author === authorKey && n.post !== sanitizedPost.postUrl
      );

    const canChime =
      store.settings.soundEnabled && now - store.lastChimeAt >= MIN_CHIME_GAP_MS;

    const item = {
      token: match.token,
      key: match.key,
      url: match.url,
      matchedPrefix,
      author: authorDisplay,
      tweetUrl: source === "x" ? sanitizedPost.postUrl : "",
      postUrl: sanitizedPost.postUrl,
      source,
      snippet,
      publishedAt: hasTimestamp ? candidate.publishedAt : null,
      detectedAt: now,
      ageUnknown,
      opened: canOpen,
    };

    store.seenCodes[match.key] = {
      ts: now,
      status: canOpen ? "opened" : "notified",
    };
    store.seenCodes = pruneSeenMapPreserveOpened(store.seenCodes, 1000);
    store.history = [item, ...store.history.filter((h) => h && h.key !== item.key)].slice(
      0,
      MAX_HISTORY
    );
    if (!prev) store.sessionHits += 1;

    const autoPaused = Boolean(canOpen && store.settings.pauseAfterAutoOpen);
    const localUpdates = {
      seenCodes: store.seenCodes,
      history: store.history,
    };
    const sessionUpdates = { sessionHits: store.sessionHits };

    if (autoPaused) {
      store.settings.enabled = false;
      localUpdates.settings = store.settings;
      store.lastAutoPausedToken = item.token;
      sessionUpdates.lastAutoPausedToken = store.lastAutoPausedToken;
    }
    if (canOpen) {
      store.openTimes = [...recentOpens, { ts: now, author: authorKey }];
      sessionUpdates.openTimes = store.openTimes;
    }
    if (canNotify) {
      store.notifTimes = [
        ...recentNotifs,
        { ts: now, author: authorKey, post: sanitizedPost.postUrl },
      ];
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
  const access = await getAccessFlags();
  const tasks = [
    updateBadge(store, access),
    broadcastMessage({
      type: "NEW_MATCH",
      item,
      sessionHits: store.sessionHits,
    }),
  ];

  if (item.opened) tasks.push(openTab(item.url, false, store.settings.openInBackground));
  if (autoPaused) {
    tasks.push(syncWatchdogAlarm(false));
    tasks.push(broadcastState(store, access));
  }
  if (canChime) tasks.push(playAlertSound());
  if (canNotify) tasks.push(showMatchNotification(item, false));

  await Promise.allSettled(tasks);
  return { ok: true, item };
}

async function handleCandidate(msg, sender) {
  if (!msg || !msg.url) return { ok: false, reason: "invalid_url" };
  const lockKey = `x:${msg.allowAutoOpen !== false}:${Boolean(msg.isQuoted)}:${msg.postUrl || msg.tweetUrl || ""}:${msg.url}`;
  if (processingKeys.has(lockKey)) return { ok: false, reason: "in_flight" };
  processingKeys.add(lockKey);

  try {
    return await processCandidate(
      {
        source: "x",
        url: msg.url,
        tweetUrl: msg.tweetUrl || "",
        postUrl: msg.postUrl || msg.tweetUrl || "",
        publishedAt: msg.publishedAt,
        isQuoted: Boolean(msg.isQuoted),
        allowAutoOpen: msg.allowAutoOpen !== false,
        matchedPrefix: typeof msg.matchedPrefix === "string" ? msg.matchedPrefix : "",
        snippet: msg.snippet || "",
        rawText: msg.rawText || "",
      },
      { batchSize: 1, xSender: sender }
    );
  } finally {
    processingKeys.delete(lockKey);
  }
}

async function pollBluesky(force = false) {
  if (blueskyPollInFlight) return { ok: false, reason: "in_flight" };
  blueskyPollInFlight = true;

  try {
    const snapshot = await loadStore();
    if (!snapshot.settings.enabled || !snapshot.settings.sources.bluesky) {
      return { ok: false, reason: "disabled" };
    }
    const hasBskyAccess = await hasOriginAccess(BLUESKY_ORIGINS);
    if (!hasBskyAccess) {
      return { ok: false, reason: "permission_required" };
    }

    const now = Date.now();
    const bsky = snapshot.sourceState.bluesky;
    const cadenceMs = Math.max(snapshot.settings.intervalSec, BSKY_MIN_INTERVAL_SEC) * 1000;

    if (!force) {
      if (bsky.rateLimitedUntil > now) {
        return { ok: false, reason: "rate_limited" };
      }
      if (bsky.nextPollAt > now) {
        return { ok: false, reason: "not_due" };
      }
      if (bsky.lastPollAt > 0 && now - bsky.lastPollAt < cadenceMs) {
        return { ok: false, reason: "not_due" };
      }
    }

    const querySignature = JSON.stringify([
      snapshot.settings.targetPrefix,
      snapshot.settings.aliasPrefixes,
      snapshot.settings.queryFilter,
    ]);

    // Network fetch runs strictly OUTSIDE enqueueMutation.
    const result = await Sources.fetchBlueskyFeed({
      targetPrefix: snapshot.settings.targetPrefix,
      queryFilter: snapshot.settings.queryFilter,
      opts: getTargetOpts(snapshot.settings),
      etag: force ? "" : bsky.etag,
      fetchImpl: globalThis.fetch,
      lib: Lib,
    });

    const afterNow = Date.now();
    let candidates = [];
    await enqueueMutation(async () => {
      const latest = await loadStore();
      const latestSig = JSON.stringify([
        latest.settings.targetPrefix,
        latest.settings.aliasPrefixes,
        latest.settings.queryFilter,
      ]);
      if (
        !latest.settings.enabled ||
        !latest.settings.sources.bluesky ||
        latestSig !== querySignature
      ) {
        return;
      }

      const st = latest.sourceState.bluesky;
      const latestCadenceMs =
        Math.max(latest.settings.intervalSec, BSKY_MIN_INTERVAL_SEC) * 1000;
      st.lastPollAt = afterNow;

      if (result.ok) {
        st.etag = result.etag || "";
        st.consecutiveErrors = 0;
        st.rateLimitedUntil = 0;
        st.lastError = "";
        st.nextPollAt = afterNow + latestCadenceMs;
        if (!result.notModified && Array.isArray(result.candidates)) {
          candidates = result.candidates;
        }
      } else if (result.rateLimited) {
        const nextErrors = st.consecutiveErrors + 1;
        st.consecutiveErrors = nextErrors;
        const schedule = result.status === 403 ? BSKY_403_BACKOFF_SEC : HTTP_BACKOFF_SEC;
        const delayMs = Number.isFinite(result.retryAfterMs)
          ? Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, result.retryAfterMs))
          : schedule[Math.min(nextErrors - 1, schedule.length - 1)] * 1000;
        st.rateLimitedUntil = afterNow + delayMs;
        st.nextPollAt = st.rateLimitedUntil;
        st.lastError = `http_${result.status || 429}`;
      } else {
        const nextErrors = st.consecutiveErrors + 1;
        st.consecutiveErrors = nextErrors;
        const delayMs =
          HTTP_BACKOFF_SEC[Math.min(nextErrors - 1, HTTP_BACKOFF_SEC.length - 1)] * 1000;
        st.nextPollAt = afterNow + Math.max(latestCadenceMs, Math.min(delayMs, 300000));
        st.lastError = stripUnsafe(String(result.error || "poll_failed")).slice(0, 64);
      }

      latest.sourceState.bluesky = st;
      await chrome.storage.session.set({ sourceState: latest.sourceState });
      const access = await getAccessFlags();
      await updateBadge(latest, access);
      await broadcastState(latest, access);
    });

    if (candidates.length > 0) {
      for (const candidate of candidates) {
        await processCandidate(candidate, { batchSize: candidates.length });
      }
    }

    return result.ok
      ? { ok: true, count: candidates.length, notModified: Boolean(result.notModified) }
      : { ok: false, error: result.error || "poll_failed" };
  } finally {
    blueskyPollInFlight = false;
  }
}

async function openOrFocusSearchUnlocked(enableMonitoring, preloadedStore) {
  const access = await getAccessFlags();
  if (!access.hasXAccess) {
    return { ok: false, reason: "no_access" };
  }

  const store = preloadedStore || (await loadStore());
  const { targetPrefix, queryFilter } = store.settings;
  const targetOpts = getTargetOpts(store.settings);
  const searchUrl = Lib.buildSearchUrl(targetPrefix, queryFilter, targetOpts);

  const tabs = await chrome.tabs.query({
    url: ["https://x.com/search*", "https://twitter.com/search*"],
  });

  let targetTab =
    tabs.find(
      (t) =>
        t.id === store.watchedTabId &&
        Lib.isOwnSearchUrl(t.url || "", targetPrefix, queryFilter, targetOpts)
    ) ||
    tabs.find((t) => Lib.isOwnSearchUrl(t.url || "", targetPrefix, queryFilter, targetOpts)) ||
    null;

  if (targetTab && typeof targetTab.id === "number") {
    const updateProps = { active: true };
    if (!Lib.isLatestSearchUrl(targetTab.url || "", targetPrefix, targetOpts)) {
      updateProps.url = Lib.ensureLatestSearchUrl(
        targetTab.url || "",
        targetPrefix,
        queryFilter,
        targetOpts
      );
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
    store.authRequired = false;
    store.lastAutoPausedToken = "";
  }
  if (store.settings.enabled) await setTabKeepAlive(store.watchedTabId, true);

  await Promise.all([
    chrome.storage.local.set({ settings: store.settings, started: store.started }),
    chrome.storage.session.set({
      watchedTabId: store.watchedTabId,
      lastHeartbeatAt: store.lastHeartbeatAt,
      authRequired: store.authRequired,
      lastAutoPausedToken: store.lastAutoPausedToken,
    }),
  ]);

  await syncWatchdogAlarm(store.settings.enabled);
  await updateBadge(store, access);
  await broadcastState(store, access);
  return buildPublicState(store, store.watchedTabId, access);
}

function openOrFocusSearch(enableMonitoring) {
  return enqueueMutation(() => openOrFocusSearchUnlocked(enableMonitoring));
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm || alarm.name !== WATCHDOG_ALARM) return;
  const store = await loadStore();
  if (!store.settings.enabled) return;

  const now = Date.now();
  const access = await getAccessFlags();
  const xActive =
    store.settings.sources.x &&
    access.hasXAccess &&
    store.watchedTabId != null &&
    !store.authRequired;
  const bskyActive = store.settings.sources.bluesky;

  if (xActive) {
    if (store.rateLimitedUntil > 0 && now >= store.rateLimitedUntil) {
      const targetInfo = await enqueueMutation(async () => {
        const latest = await loadStore();
        if (
          !latest.settings.enabled ||
          !latest.settings.sources.x ||
          latest.watchedTabId == null
        ) {
          return null;
        }
        if (latest.rateLimitedUntil === 0 || latest.rateLimitedUntil > Date.now()) {
          return null;
        }
        latest.rateLimitedUntil = 0;
        latest.authRequired = false;
        latest.lastHeartbeatAt = Date.now();
        await Promise.all([
          chrome.storage.local.set({ rateLimitedUntil: 0 }),
          chrome.storage.session.set({
            lastHeartbeatAt: latest.lastHeartbeatAt,
            authRequired: false,
          }),
        ]);
        const access = await getAccessFlags();
        await updateBadge(latest, access);
        await broadcastState(latest, access);
        return { tabId: latest.watchedTabId, settings: latest.settings };
      });

      if (targetInfo) {
        const reloaded = await safeReloadWatchedTab(targetInfo.tabId, targetInfo.settings);
        if (!reloaded) {
          const latest = await loadStore();
          const access = await getAccessFlags();
          await updateBadge(latest, access);
          await broadcastState(latest, access);
        }
      }
    } else if (store.rateLimitedUntil <= now) {
      const staleMs =
        Math.max(store.settings.intervalSec, Lib.MIN_INTERVAL_SEC) * 1000 + 12000;
      // The tab may have planned a longer wait to spare X's quota: respect it.
      const overdue = now > store.nextReloadAt + 12000;
      if (overdue && now - store.lastHeartbeatAt > staleMs) {
        await chrome.storage.session.set({ lastHeartbeatAt: now });
        const reloaded = await safeReloadWatchedTab(store.watchedTabId, store.settings);
        if (!reloaded) {
          const latest = await loadStore();
          const access = await getAccessFlags();
          await updateBadge(latest, access);
          await broadcastState(latest, access);
        }
      }
    }
  }

  if (bskyActive) {
    await pollBluesky(false).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueMutation(async () => {
    const store = await loadStore();
    if (store.watchedTabId !== tabId) return;

    store.watchedTabId = null;
    store.authRequired = false;
    const access = await getAccessFlags();
    const keepWatchingBsky = store.settings.sources.bluesky && access.hasBlueskyAccess;
    if (!keepWatchingBsky) {
      // Closing the watched tab is a clear "stop", so don't keep claiming to watch.
      store.settings.enabled = false;
    }

    await Promise.all([
      chrome.storage.local.set({ settings: store.settings }),
      chrome.storage.session.set({ watchedTabId: null, authRequired: false }),
    ]);
    await syncWatchdogAlarm(store.settings.enabled);
    await updateBadge(store, access);
    await broadcastState(store, access);
  }).catch(() => {});
});

const LOGIN_PATH_RE = /^\/(?:i\/flow\/login|login|account\/access)(?:\/|$)/;

function isXLoginRedirectUrl(urlStr) {
  if (typeof urlStr !== "string" || !urlStr) return false;
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== "x.com" && host !== "twitter.com") return false;
    return LOGIN_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo || typeof changeInfo.url !== "string") return;
  enqueueMutation(async () => {
    const store = await loadStore();
    if (
      store.watchedTabId === tabId &&
      !Lib.isTargetSearchUrl(
        changeInfo.url,
        store.settings.targetPrefix,
        getTargetOpts(store.settings)
      )
    ) {
      if (isXLoginRedirectUrl(changeInfo.url)) {
        store.authRequired = true;
        await chrome.storage.session.set({ authRequired: true });
      } else {
        store.watchedTabId = null;
        store.authRequired = false;
        await chrome.storage.session.set({ watchedTabId: null, authRequired: false });
      }
      const access = await getAccessFlags();
      await updateBadge(store, access);
      await broadcastState(store, access);
    }
  }).catch(() => {});
});

// Opened by hand from a notification or popup: don't open it a second time later.
function markOpened(key) {
  if (!key) return Promise.resolve();
  return enqueueMutation(async () => {
    const store = await loadStore();
    if (Object.hasOwn(store.seenCodes, key)) {
      const prev = store.seenCodes[key];
      if (typeof prev === "number") {
        store.seenCodes[key] = { ts: prev, status: "opened" };
      } else if (prev && typeof prev === "object") {
        store.seenCodes[key].status = "opened";
      } else {
        store.seenCodes[key] = { ts: Date.now(), status: "opened" };
      }
    }
    const item = store.history.find((h) => h && h.key === key);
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
      await openTab(entry.url, true, false);
    }
    await chrome.notifications.clear(notifId);
  } catch {
    // Ignore notification click errors.
  }
});

if (
  !IS_FIREFOX &&
  chrome.notifications?.onButtonClicked &&
  typeof chrome.notifications.onButtonClicked.addListener === "function"
) {
  chrome.notifications.onButtonClicked.addListener(async (notifId, buttonIndex) => {
    try {
      const entry = await popNotificationTarget(notifId, true);
      if (entry) {
        let targetUrl = entry.url;
        if (buttonIndex === 1) {
          const safePost = Sources.sanitizePostUrl(
            entry.postUrl || entry.tweetUrl || "",
            entry.source || "x",
            Lib
          );
          targetUrl = safePost.postUrl || entry.url;
        }
        if (targetUrl === entry.url) await markOpened(entry.key);
        if (targetUrl) await openTab(targetUrl, true, false);
      }
      await chrome.notifications.clear(notifId);
    } catch {
      // Ignore notification button errors.
    }
  });
}

chrome.notifications.onClosed.addListener(() => {
  // Do not delete immediately — onClosed can race ahead of onClicked on Linux/Firefox.
  sweepExpiredNotifications().catch(() => {});
});

// Browser start, install or update: find our search tab again, or pause if no source is runnable.
async function resumeOrPause(reloadTab) {
  const store = await loadStore();
  const access = await getAccessFlags();
  if (store.settings.enabled) {
    let xOk = false;
    if (store.settings.sources.x && access.hasXAccess) {
      const tabs = await chrome.tabs.query({
        url: ["https://x.com/search*", "https://twitter.com/search*"],
      });
      const match = tabs.find((t) =>
        Lib.isOwnSearchUrl(
          t.url || "",
          store.settings.targetPrefix,
          store.settings.queryFilter,
          getTargetOpts(store.settings)
        )
      );
      if (match && typeof match.id === "number") {
        store.watchedTabId = match.id;
        store.lastHeartbeatAt = Date.now();
        store.authRequired = false;
        await setTabKeepAlive(match.id, true);
        if (reloadTab) await chrome.tabs.reload(match.id).catch(() => {});
        xOk = true;
      } else {
        store.watchedTabId = null;
      }
    } else if (!store.settings.sources.x) {
      store.watchedTabId = null;
    }

    const bskyOk = store.settings.sources.bluesky && access.hasBlueskyAccess;
    if (!xOk && !bskyOk) {
      store.settings.enabled = false;
    }
  }
  await Promise.all([
    chrome.storage.local.set({ settings: store.settings }),
    chrome.storage.session.set({
      watchedTabId: store.watchedTabId,
      lastHeartbeatAt: store.lastHeartbeatAt,
      authRequired: store.authRequired,
    }),
  ]);
  await updateBadge(store, access);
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

// Access to an origin was just allowed: only reload the X tab when an X origin was granted.
if (chrome.permissions?.onAdded && typeof chrome.permissions.onAdded.addListener === "function") {
  chrome.permissions.onAdded.addListener((added) => {
    if (!added || !Array.isArray(added.origins) || added.origins.length === 0) return;
    const xAdded = added.origins.some(isXOrigin);
    const bskyAdded = added.origins.some(isBlueskyOrigin);
    if (!xAdded && !bskyAdded) return;

    enqueueMutation(async () => {
      const store = await loadStore();
      if (xAdded && store.settings.enabled && store.settings.sources.x) {
        if (await isWatcherTabLive(store.watchedTabId, store.settings)) {
          await chrome.tabs.reload(store.watchedTabId).catch(() => {});
        } else {
          await resumeOrPause(true);
        }
      }
      const latest = await loadStore();
      const access = await getAccessFlags();
      await updateBadge(latest, access);
      await broadcastState(latest, access);
    }).catch(() => {});
  });
}

if (
  chrome.permissions?.onRemoved &&
  typeof chrome.permissions.onRemoved.addListener === "function"
) {
  chrome.permissions.onRemoved.addListener((removed) => {
    if (!removed || !Array.isArray(removed.origins) || removed.origins.length === 0) return;
    const xRemoved = removed.origins.some(isXOrigin);
    const bskyRemoved = removed.origins.some(isBlueskyOrigin);
    if (!xRemoved && !bskyRemoved) return;

    enqueueMutation(async () => {
      const store = await loadStore();
      const access = await getAccessFlags();
      if (bskyRemoved) {
        store.settings.sources.bluesky = false;
        store.sourceState.bluesky.etag = "";
        store.sourceState.bluesky.lastPollAt = 0;
        store.sourceState.bluesky.nextPollAt = 0;
        const xRunnable =
          store.settings.sources.x &&
          access.hasXAccess &&
          store.watchedTabId != null &&
          !store.authRequired;
        if (store.settings.enabled && !xRunnable) {
          store.settings.enabled = false;
        }
        await Promise.all([
          chrome.storage.local.set({ settings: store.settings }),
          chrome.storage.session.set({ sourceState: store.sourceState }),
        ]);
        await syncWatchdogAlarm(store.settings.enabled);
      } else if (xRemoved && !access.hasXAccess) {
        const bskyRunnable = store.settings.sources.bluesky && access.hasBlueskyAccess;
        if (!bskyRunnable) {
          await syncWatchdogAlarm(false);
        }
      }
      await updateBadge(store, access);
      await broadcastState(store, access);
    }).catch(() => {});
  });
}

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
        const [store, access] = await Promise.all([loadStore(), getAccessFlags()]);
        return fromExtPage
          ? buildPublicState(store, null, access)
          : buildTabState(store, senderTabId);
      }

      case "UPDATE_SETTINGS": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        const result = await enqueueMutation(async () => {
          const store = await loadStore();
          const incoming =
            msg.settings && typeof msg.settings === "object" && !Array.isArray(msg.settings)
              ? msg.settings
              : {};
          const prevPrefix = store.settings.targetPrefix;
          const prevOpts = getTargetOpts(store.settings);
          const prevFilter = store.settings.queryFilter;

          let nextPrefix = prevPrefix;
          if (Object.hasOwn(incoming, "targetPrefix")) {
            const normalized =
              typeof incoming.targetPrefix === "string"
                ? Lib.normalizeTargetPrefix(incoming.targetPrefix)
                : "";
            if (!normalized) {
              return { _triggerBskyPoll: false, payload: { ok: false, error: "Invalid link prefix." } };
            }
            nextPrefix = normalized;
          }

          let nextFilter = prevFilter;
          if (Object.hasOwn(incoming, "queryFilter")) {
            const fRes = Lib.validateQueryFilter(incoming.queryFilter);
            if (!fRes.ok) {
              return {
                _triggerBskyPoll: false,
                payload: { ok: false, error: fRes.error || "Invalid filter." },
              };
            }
            nextFilter = fRes.value;
          }

          let nextAliases = store.settings.aliasPrefixes;
          if (Object.hasOwn(incoming, "aliasPrefixes")) {
            const aRes = validateAliasPrefixes(incoming.aliasPrefixes, nextPrefix);
            if (!aRes.ok) {
              return { _triggerBskyPoll: false, payload: { ok: false, error: aRes.error } };
            }
            nextAliases = aRes.value;
          } else if (nextPrefix !== prevPrefix) {
            nextAliases = [];
          }

          const nextSources = Object.hasOwn(incoming, "sources")
            ? normalizeSources({
                ...store.settings.sources,
                ...(incoming.sources &&
                typeof incoming.sources === "object" &&
                !Array.isArray(incoming.sources)
                  ? incoming.sources
                  : {}),
              })
            : store.settings.sources;

          store.settings = normalizeSettings(
            {
              ...store.settings,
              ...incoming,
              targetPrefix: nextPrefix,
              aliasPrefixes: nextAliases,
              queryFilter: nextFilter,
              sources: nextSources,
            },
            prevPrefix
          );

          if (!store.settings.sources.x && !store.settings.sources.bluesky) {
            store.settings.enabled = false;
          }

          const prefixChanged = store.settings.targetPrefix !== prevPrefix;
          const filterChanged = store.settings.queryFilter !== prevFilter;
          const aliasesChanged =
            JSON.stringify(store.settings.aliasPrefixes) !==
            JSON.stringify(prevOpts.aliasPrefixes);
          const queryChanged = prefixChanged || filterChanged || aliasesChanged;

          const sessionUpdates = {};
          if (queryChanged) {
            store.sourceState.bluesky.etag = "";
            store.sourceState.bluesky.lastPollAt = 0;
            store.sourceState.bluesky.nextPollAt = 0;
            store.nextReloadAt = 0;
            store.lastHeartbeatAt = Date.now();
            sessionUpdates.sourceState = store.sourceState;
            sessionUpdates.nextReloadAt = 0;
            sessionUpdates.lastHeartbeatAt = store.lastHeartbeatAt;
          }

          if (!store.settings.enabled && store.watchedTabId != null) {
            store.watchedTabId = null;
            store.authRequired = false;
            sessionUpdates.watchedTabId = null;
            sessionUpdates.authRequired = false;
          }

          await chrome.storage.local.set({ settings: store.settings });

          if (
            queryChanged &&
            store.settings.enabled &&
            store.settings.sources.x &&
            store.watchedTabId != null
          ) {
            try {
              const tab = await chrome.tabs.get(store.watchedTabId);
              if (tab && Lib.isTargetSearchUrl(tab.url || "", prevPrefix, prevOpts)) {
                await chrome.tabs
                  .update(store.watchedTabId, {
                    url: Lib.buildSearchUrl(
                      store.settings.targetPrefix,
                      store.settings.queryFilter,
                      getTargetOpts(store.settings)
                    ),
                  })
                  .catch(() => {});
              } else {
                store.watchedTabId = null;
                store.authRequired = false;
                sessionUpdates.watchedTabId = null;
                sessionUpdates.authRequired = false;
              }
            } catch {
              store.watchedTabId = null;
              store.authRequired = false;
              sessionUpdates.watchedTabId = null;
              sessionUpdates.authRequired = false;
            }
          }

          if (Object.keys(sessionUpdates).length > 0) {
            await chrome.storage.session.set(sessionUpdates);
          }

          const access = await getAccessFlags();
          await syncWatchdogAlarm(store.settings.enabled);
          await updateBadge(store, access);
          await broadcastState(store, access);
          return {
            _triggerBskyPoll:
              queryChanged && store.settings.enabled && store.settings.sources.bluesky,
            payload: buildPublicState(store, null, access),
          };
        });

        if (result._triggerBskyPoll) {
          pollBluesky(true).catch(() => {});
        }
        return result.payload;
      }

      case "SAVE_RADAR": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        if (typeof msg.name !== "string" || CONTROL_OR_INVISIBLE_RE.test(msg.name)) {
          return { ok: false, error: "Enter a name for this radar." };
        }
        const trimmedName = msg.name.trim();
        if (!trimmedName || Array.from(trimmedName).length > MAX_RADAR_NAME_LEN) {
          return {
            ok: false,
            error: `Radar name must be 1–${MAX_RADAR_NAME_LEN} characters.`,
          };
        }
        const targetPrefix =
          typeof msg.targetPrefix === "string"
            ? Lib.normalizeTargetPrefix(msg.targetPrefix)
            : "";
        if (!targetPrefix) {
          return { ok: false, error: "Invalid link prefix." };
        }
        const aRes = validateAliasPrefixes(msg.aliasPrefixes, targetPrefix);
        if (!aRes.ok) {
          return { ok: false, error: aRes.error };
        }
        const fRes = Lib.validateQueryFilter(
          msg.queryFilter === undefined ? "" : msg.queryFilter
        );
        if (!fRes.ok) {
          return { ok: false, error: fRes.error || "Invalid filter." };
        }
        let requestedId = "";
        if (msg.id !== undefined && msg.id !== "") {
          if (typeof msg.id !== "string" || !RADAR_ID_RE.test(msg.id)) {
            return { ok: false, error: "Invalid radar id." };
          }
          requestedId = msg.id;
        }

        return enqueueMutation(async () => {
          const store = await loadStore();
          const candidate = {
            name: trimmedName,
            targetPrefix,
            aliasPrefixes: aRes.value,
            queryFilter: fRes.value,
          };
          const sig = canonicalRadarSignature(candidate);
          const radars = [...store.settings.savedRadars];
          const existingIdx = radars.findIndex(
            (r) => (requestedId && r.id === requestedId) || canonicalRadarSignature(r) === sig
          );

          if (existingIdx >= 0) {
            radars[existingIdx] = { id: radars[existingIdx].id, ...candidate };
          } else {
            if (radars.length >= MAX_SAVED_RADARS) {
              return { ok: false, error: `You can save up to ${MAX_SAVED_RADARS} radars.` };
            }
            radars.push({ id: requestedId || makeRadarId(), ...candidate });
          }

          store.settings.savedRadars = radars;
          await chrome.storage.local.set({ settings: store.settings });
          const access = await getAccessFlags();
          await broadcastState(store, access);
          return buildPublicState(store, null, access);
        });
      }

      case "DELETE_RADAR": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        const id = typeof msg.id === "string" ? msg.id : "";
        if (!id) return { ok: false, error: "Missing radar id." };
        return enqueueMutation(async () => {
          const store = await loadStore();
          const next = store.settings.savedRadars.filter((r) => r.id !== id);
          if (next.length !== store.settings.savedRadars.length) {
            store.settings.savedRadars = next;
            await chrome.storage.local.set({ settings: store.settings });
          }
          const access = await getAccessFlags();
          await broadcastState(store, access);
          return buildPublicState(store, null, access);
        });
      }

      case "OPEN_LINK": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        if (!Lib.isSafeHttpsUrl(msg.url)) {
          return { ok: false, reason: "invalid_url" };
        }
        const background = Boolean(msg.background);
        const opened = await openTab(msg.url, !background, background);
        if (!opened) {
          return { ok: false, reason: "open_failed" };
        }
        if (typeof msg.key === "string" && msg.key) {
          await markOpened(msg.key);
        }
        return { ok: true };
      }

      case "TOGGLE_ENABLED": {
        const result = await enqueueMutation(async () => {
          const store = await loadStore();
          const targetOpts = getTargetOpts(store.settings);
          if (!fromExtPage) {
            const matchesTarget = isAllowedXTab(sender, store.settings);
            const ownsOrWatched =
              senderTabId === store.watchedTabId ||
              Lib.isOwnSearchUrl(
                sender.tab && sender.tab.url ? sender.tab.url : "",
                store.settings.targetPrefix,
                store.settings.queryFilter,
                targetOpts
              );
            if (!matchesTarget || !ownsOrWatched) {
              return { _triggerBskyPoll: false, payload: { ok: false, reason: "unauthorized" } };
            }
          }

          const nextEnabled =
            typeof msg.enabled === "boolean" ? msg.enabled : !store.settings.enabled;

          // Never clear an unexpired cooldown when pausing or resuming.
          if (store.rateLimitedUntil <= Date.now()) {
            store.rateLimitedUntil = 0;
          }

          if (nextEnabled) {
            if (!fromExtPage && !store.settings.sources.x) {
              return { _triggerBskyPoll: false, payload: { ok: false, reason: "unauthorized" } };
            }
            store.lastAutoPausedToken = "";
            store.authRequired = false;

            if (!store.settings.sources.x && !store.settings.sources.bluesky) {
              return { _triggerBskyPoll: false, payload: { ok: false, reason: "no_sources" } };
            }

            if (fromExtPage) {
              const access = await getAccessFlags();
              const canStartBlueskyWithoutX =
                store.settings.sources.bluesky &&
                access.hasBlueskyAccess &&
                (!store.settings.sources.x || !access.hasXAccess);
              if (canStartBlueskyWithoutX) {
                store.settings.enabled = true;
                store.started = true;
                store.watchedTabId = null;
                await Promise.all([
                  chrome.storage.local.set({
                    settings: store.settings,
                    rateLimitedUntil: store.rateLimitedUntil,
                    started: true,
                  }),
                  chrome.storage.session.set({
                    watchedTabId: null,
                    authRequired: false,
                    lastAutoPausedToken: "",
                  }),
                ]);
                await syncWatchdogAlarm(true);
                await updateBadge(store, access);
                await broadcastState(store, access);
                return {
                  _triggerBskyPoll: true,
                  payload: buildPublicState(store, null, access),
                };
              }
              if (!store.settings.sources.x && store.settings.sources.bluesky) {
                return {
                  _triggerBskyPoll: false,
                  payload: { ok: false, reason: "permission_required" },
                };
              }

              const openedState = await openOrFocusSearchUnlocked(true, store);
              if (openedState && openedState.ok === false) {
                return { _triggerBskyPoll: false, payload: openedState };
              }
              return {
                _triggerBskyPoll: store.settings.sources.bluesky,
                payload: openedState,
              };
            }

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
              authRequired: store.authRequired,
              lastAutoPausedToken: store.lastAutoPausedToken,
            }),
          ]);

          const access = await getAccessFlags();
          await syncWatchdogAlarm(store.settings.enabled);
          await updateBadge(store, access);
          await broadcastState(store, access);
          return {
            _triggerBskyPoll: false,
            payload: fromExtPage
              ? buildPublicState(store, null, access)
              : buildTabState(store, senderTabId),
          };
        });

        if (result._triggerBskyPoll) {
          pollBluesky(true).catch(() => {});
        }
        return result.payload;
      }

      case "CLAIM_WATCHER": {
        return enqueueMutation(async () => {
          const store = await loadStore();
          if (!isAllowedXTab(sender, store.settings)) {
            return buildTabState(store, senderTabId);
          }
          if (
            !store.settings.enabled ||
            !store.settings.sources.x ||
            !Lib.isOwnSearchUrl(
              sender.tab.url || "",
              store.settings.targetPrefix,
              store.settings.queryFilter,
              getTargetOpts(store.settings)
            )
          ) {
            return buildTabState(store, senderTabId);
          }
          const alreadyLive = await isWatcherTabLive(store.watchedTabId, store.settings);
          if (!alreadyLive || store.watchedTabId === senderTabId) {
            store.watchedTabId = senderTabId;
            store.lastHeartbeatAt = Date.now();
            await chrome.storage.session.set({
              watchedTabId: store.watchedTabId,
              lastHeartbeatAt: store.lastHeartbeatAt,
            });
            await syncWatchdogAlarm(true);
            await setTabKeepAlive(store.watchedTabId, true);
            const access = await getAccessFlags();
            await updateBadge(store, access);
            await broadcastState(store, access);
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
            !isAllowedXTab(sender, store.settings)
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
            !isAllowedXTab(sender, store.settings)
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

      case "REPORT_AUTH_REQUIRED": {
        return enqueueMutation(async () => {
          const store = await loadStore();
          const tabUrl = sender.tab && typeof sender.tab.url === "string" ? sender.tab.url : "";
          const allowedUrl =
            isAllowedXTab(sender, store.settings) || isXLoginRedirectUrl(tabUrl);
          if (!senderTabId || senderTabId !== store.watchedTabId || !allowedUrl) {
            return { ok: false, reason: "unauthorized" };
          }
          store.authRequired = true;
          await chrome.storage.session.set({ authRequired: true });
          const access = await getAccessFlags();
          await updateBadge(store, access);
          await broadcastState(store, access);
          return buildTabState(store, senderTabId);
        });
      }

      case "REPORT_RATE_LIMIT": {
        return enqueueMutation(async () => {
          const store = await loadStore();
          if (
            !senderTabId ||
            senderTabId !== store.watchedTabId ||
            !isAllowedXTab(sender, store.settings)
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
          const access = await getAccessFlags();
          await updateBadge(store, access);
          await broadcastState(store, access);
          return buildTabState(store, senderTabId);
        });
      }

      case "SEARCH_HEALTHY": {
        return enqueueMutation(async () => {
          const store = await loadStore();
          if (
            !senderTabId ||
            senderTabId !== store.watchedTabId ||
            !isAllowedXTab(sender, store.settings)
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
              !isAllowedXTab(sender, store.settings))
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
            const access = await getAccessFlags();
            await updateBadge(store, access);
            await broadcastState(store, access);
          }
          const access = await getAccessFlags();
          return fromExtPage
            ? buildPublicState(store, null, access)
            : buildTabState(store, senderTabId);
        });
      }

      case "RETRY_NOW": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        const result = await enqueueMutation(async () => {
          const store = await loadStore();
          store.rateLimitedUntil = 0;
          store.authRequired = false;
          store.consecutiveErrors = 0;
          store.lastHeartbeatAt = Date.now();
          store.sourceState.bluesky.rateLimitedUntil = 0;
          store.sourceState.bluesky.consecutiveErrors = 0;
          store.sourceState.bluesky.lastError = "";
          store.sourceState.bluesky.nextPollAt = 0;

          await Promise.all([
            chrome.storage.local.set({ rateLimitedUntil: 0 }),
            chrome.storage.session.set({
              lastHeartbeatAt: store.lastHeartbeatAt,
              authRequired: false,
              consecutiveErrors: 0,
              sourceState: store.sourceState,
            }),
          ]);

          let latest = store;
          if (store.watchedTabId != null && store.settings.sources.x) {
            const reloaded = await safeReloadWatchedTab(store.watchedTabId, store.settings);
            if (!reloaded) {
              latest = await loadStore();
            }
          }

          const access = await getAccessFlags();
          await updateBadge(latest, access);
          await broadcastState(latest, access);
          return {
            _triggerBskyPoll: latest.settings.enabled && latest.settings.sources.bluesky,
            payload: buildPublicState(latest, null, access),
          };
        });

        if (result._triggerBskyPoll) {
          pollBluesky(true).catch(() => {});
        }
        return result.payload;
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
          const access = await getAccessFlags();
          await updateBadge(store, access);
          await broadcastState(store, access);
          return buildPublicState(store, null, access);
        });
      }

      case "CLEAR_SEEN": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        return enqueueMutation(async () => {
          const store = await loadStore();
          store.seenCodes = {};
          await chrome.storage.local.set({ seenCodes: {} });
          const access = await getAccessFlags();
          await broadcastMessage({ type: "SEEN_CLEARED" });
          await broadcastState(store, access);
          return buildPublicState(store, null, access);
        });
      }

      case "TEST_ALERT": {
        if (!fromExtPage) return { ok: false, reason: "unauthorized" };
        const store = await loadStore();
        const searchUrl = Lib.buildSearchUrl(
          store.settings.targetPrefix,
          store.settings.queryFilter,
          getTargetOpts(store.settings)
        );
        const [soundOk, notificationOk] = await Promise.all([
          playAlertSound(),
          showMatchNotification(
            { token: "TEST", url: searchUrl, tweetUrl: "", postUrl: "", source: "x" },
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
