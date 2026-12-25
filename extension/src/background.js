"use strict";

if (
  typeof importScripts === "function" &&
  (!globalThis.XLinkRadarLib || !globalThis.XLinkRadarSources)
) {
  importScripts("lib/matcher.js", "lib/sources.js");
}

const Lib = globalThis.XLinkRadarLib;
const Sources = globalThis.XLinkRadarSources;
const IS_FIREFOX = chrome.runtime.getURL("").startsWith("moz-extension:");
const WATCHDOG_ALARM = "watchdog";
const OFFSCREEN_URL = chrome.runtime.getURL("src/offscreen.html");
const X_ORIGINS = ["https://x.com/*", "https://twitter.com/*"];
const X_SEARCH_PATTERNS = ["https://x.com/search*", "https://twitter.com/search*"];
const BLUESKY_ORIGINS = [Sources.BLUESKY_ORIGIN];

const MAX_HISTORY = 50, MAX_OPENS_PER_MIN = 2, MAX_OPENS_PER_HOUR = 20, AUTHOR_OPEN_GAP_MS = 600000;
const MAX_NOTIFS_PER_MIN = 3, MIN_CHIME_GAP_MS = 3000, MAX_COOLDOWN_MS = 900000, MIN_COOLDOWN_MS = 60000;
const NOTIF_TTL_MS = 600000, MAX_NOTIF_TARGETS = 30, MAX_ETAG_LEN = 256, BSKY_JITTER_SLACK_MS = 3000;
const DOM_BACKOFF_SEC = [90, 180, 360, 600], HTTP_BACKOFF_SEC = [120, 240, 480, 900], BSKY_403_BACKOFF_SEC = [300, 600, 900];
const BSKY_MIN_INTERVAL_SEC = Sources.PROVIDERS?.bluesky?.minIntervalSec || 30;
const STRIP_UNSAFE_RE = new RegExp(Lib.CONTROL_OR_INVISIBLE_RE.source, "g");
const UNAUTH = Object.freeze({ ok: false, reason: "unauthorized" });

const LOCAL_DEFAULTS = {
  settings: Lib.DEFAULT_SETTINGS, seenCodes: {}, history: [], rateLimitedUntil: 0, started: false,
};
const SESSION_DEFAULTS = {
  watchedTabId: null, lastHeartbeatAt: 0, nextReloadAt: 0, sessionHits: 0, consecutiveErrors: 0,
  openTimes: [], notifTimes: [], lastChimeAt: 0, authRequired: false, lastAutoPausedToken: "",
  sourceState: { bluesky: {} },
};

const enqueueMutation = Lib.createSerialQueue();
const enqueueNotifOp = Lib.createSerialQueue();
let creatingOffscreenPromise = null;
let blueskyPollInFlight = false;
let blueskyRepollQueued = false;

// Content scripts go through messages; they never need direct storage access.
for (const area of [chrome.storage?.local, chrome.storage?.session]) {
  if (typeof area?.setAccessLevel === "function") {
    area.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});
  }
}

const stripUnsafe = (val) => (typeof val === "string" ? val.replace(STRIP_UNSAFE_RE, "") : "");
const isPlainObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const getTargetOpts = (s) => ({ aliasPrefixes: Array.isArray(s?.aliasPrefixes) ? s.aliasPrefixes : [] });
const querySig = (s) => JSON.stringify([s.targetPrefix, s.aliasPrefixes, s.queryFilter]);
const pickBackoffMs = (schedule, errors) => schedule[Math.min(errors - 1, schedule.length - 1)] * 1000;
const isXOrigin = (o) => typeof o === "string" && /^https:\/\/(?:\*\.)?(?:x|twitter)\.com\//i.test(o);
const isBlueskyOrigin = (o) => typeof o === "string" && /^https:\/\/api\.bsky\.app\//i.test(o);
const isValidHistoryItem = (it) => isPlainObj(it) && typeof it.url === "string" && it.url.length > 0;
const isExtensionPage = (sender) =>
  Boolean(sender && !sender.tab && typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL("")));
const mutate = (fn) => enqueueMutation(async () => fn(await loadStore()));
const clampNumber = (val, min, max, fallback) => {
  if (val === "" || val === null || val === undefined) return fallback;
  const num = Number(val);
  return Number.isFinite(num) ? Math.max(min, Math.min(max, Math.round(num))) : fallback;
};
const normalizeSources = (raw) => {
  const src = isPlainObj(raw) ? raw : {};
  return { x: src.x === undefined ? true : Boolean(src.x), bluesky: Boolean(src.bluesky) };
};
const emptyBlueskyState = () => ({
  etag: "", lastPollAt: 0, nextPollAt: 0, rateLimitedUntil: 0, consecutiveErrors: 0, lastError: "",
});

function normalizeSettings(raw, fallbackPrefix = Lib.DEFAULT_TARGET_PREFIX) {
  const m = { ...Lib.DEFAULT_SETTINGS, ...(raw || {}) };
  const targetPrefix = Lib.normalizeTargetPrefix(m.targetPrefix) || fallbackPrefix || Lib.DEFAULT_TARGET_PREFIX;
  return {
    enabled: Boolean(m.enabled), targetPrefix,
    aliasPrefixes: Lib.normalizeAliases(m.aliasPrefixes, targetPrefix),
    queryFilter: Lib.normalizeQueryFilter(m.queryFilter),
    intervalSec: clampNumber(m.intervalSec, Lib.MIN_INTERVAL_SEC, 120, Lib.DEFAULT_SETTINGS.intervalSec),
    maxAgeSec: clampNumber(m.maxAgeSec, 0, 3600, Lib.DEFAULT_SETTINGS.maxAgeSec),
    autoOpen: Boolean(m.autoOpen), openInBackground: Boolean(m.openInBackground),
    pauseAfterAutoOpen: Boolean(m.pauseAfterAutoOpen), soundEnabled: Boolean(m.soundEnabled),
    notificationsEnabled: Boolean(m.notificationsEnabled), ignoreQuoted: Boolean(m.ignoreQuoted),
    sources: normalizeSources(m.sources),
  };
}

function normalizeBlueskyState(raw) {
  const s = isPlainObj(raw) ? raw : {};
  const etag = typeof s.etag === "string" ? stripUnsafe(s.etag).trim() : "";
  return {
    etag: etag.length <= MAX_ETAG_LEN ? etag : "",
    lastPollAt: Number(s.lastPollAt) || 0, nextPollAt: Number(s.nextPollAt) || 0,
    rateLimitedUntil: Number(s.rateLimitedUntil) || 0,
    consecutiveErrors: Math.max(0, Math.floor(Number(s.consecutiveErrors) || 0)),
    lastError: typeof s.lastError === "string" ? stripUnsafe(s.lastError).slice(0, 120) : "",
  };
}

async function hasOriginAccess(origins, { optional = false } = {}) {
  if (!chrome.permissions || typeof chrome.permissions.contains !== "function") return !optional;
  try { return Boolean(await chrome.permissions.contains({ origins })); } catch { return false; }
}

async function getAccessFlags() {
  const [hasXAccess, hasBlueskyAccess] = await Promise.all([
    hasOriginAccess(X_ORIGINS),
    hasOriginAccess(BLUESKY_ORIGINS, { optional: true }),
  ]);
  return { hasXAccess, hasBlueskyAccess };
}

const isAllowedXTab = (sender, s) =>
  Boolean(typeof sender?.tab?.id === "number" && Lib.isTargetSearchUrl(sender.tab.url || "", s.targetPrefix, getTargetOpts(s)));

function isXLoginRedirectUrl(urlStr) {
  if (typeof urlStr !== "string" || !urlStr) return false;
  try {
    const p = new URL(urlStr);
    const host = p.hostname.toLowerCase();
    return p.protocol === "https:" && !p.username && !p.password && !p.port &&
      (host === "x.com" || host === "twitter.com") && /^\/(?:i\/flow\/login|login|account\/access)(?:\/|$)/.test(p.pathname);
  } catch { return false; }
}

function requireWatchedXTab(sender, store, { allowLoginPath = false } = {}) {
  const tabId = typeof sender?.tab?.id === "number" ? sender.tab.id : null;
  if (tabId == null || tabId !== store.watchedTabId) return false;
  const tabUrl = typeof sender.tab.url === "string" ? sender.tab.url : "";
  if (Lib.isTargetSearchUrl(tabUrl, store.settings.targetPrefix, getTargetOpts(store.settings))) return true;
  return Boolean(allowLoginPath && isXLoginRedirectUrl(tabUrl));
}

const mutateWatchedX = (sender, opts, fn) =>
  mutate((store) => (requireWatchedXTab(sender, store, opts) ? fn(store) : UNAUTH));

async function loadStore() {
  const [l, s] = await Promise.all([chrome.storage.local.get(LOCAL_DEFAULTS), chrome.storage.session.get(SESSION_DEFAULTS)]);
  return {
    settings: normalizeSettings(l.settings),
    seenCodes: isPlainObj(l.seenCodes) ? l.seenCodes : {},
    history: Array.isArray(l.history) ? l.history.filter(isValidHistoryItem) : [],
    rateLimitedUntil: Number(l.rateLimitedUntil) || 0, started: Boolean(l.started),
    watchedTabId: typeof s.watchedTabId === "number" ? s.watchedTabId : null,
    lastHeartbeatAt: Number(s.lastHeartbeatAt) || 0, nextReloadAt: Number(s.nextReloadAt) || 0,
    sessionHits: Number(s.sessionHits) || 0, consecutiveErrors: Number(s.consecutiveErrors) || 0,
    openTimes: Array.isArray(s.openTimes) ? s.openTimes : [],
    notifTimes: Array.isArray(s.notifTimes) ? s.notifTimes : [],
    lastChimeAt: Number(s.lastChimeAt) || 0, authRequired: Boolean(s.authRequired),
    lastAutoPausedToken: typeof s.lastAutoPausedToken === "string" ? stripUnsafe(s.lastAutoPausedToken) : "",
    sourceState: { bluesky: normalizeBlueskyState(isPlainObj(s.sourceState) ? s.sourceState.bluesky : null) },
  };
}

// The gecko's eye is open while it watches and shut when it doesn't. The badge
// stays one or two characters long: anything wider hides the icon.
async function updateBadge(store, preloadedAccess) {
  const access = preloadedAccess || (await getAccessFlags());
  const { settings, sessionHits, rateLimitedUntil, watchedTabId, authRequired, sourceState } = store;
  const now = Date.now();
  const xActive = settings.sources.x, bskyActive = settings.sources.bluesky;
  const xMissingAccess = xActive && !access.hasXAccess;
  const xAuthNeeded = xActive && access.hasXAccess && authRequired;
  const xTabGone = xActive && access.hasXAccess && watchedTabId == null;
  const xRunnable = xActive && access.hasXAccess && watchedTabId != null && !authRequired;
  const bskyRunnable = bskyActive && access.hasBlueskyAccess;
  const anyRunnable = xRunnable || bskyRunnable;
  const xWaiting = xRunnable && Number(rateLimitedUntil) > now;
  const bskyWaiting = bskyRunnable && Number(sourceState.bluesky.rateLimitedUntil) > now;
  const allWaiting = anyRunnable && (!xRunnable || xWaiting) && (!bskyRunnable || bskyWaiting);
  const face = settings.enabled && anyRunnable ? "watching" : "paused";
  const hitsText = sessionHits > 0 ? (sessionHits > 9 ? "9+" : String(sessionHits)) : "";
  let status = "paused", text = "";

  if (!settings.enabled) {
    if (xMissingAccess) { status = "X access needed"; text = "!"; } else text = hitsText;
  } else if (!anyRunnable) {
    text = "!";
    status = xMissingAccess && !bskyActive ? "X access needed"
      : xAuthNeeded && !bskyActive ? "sign in to X to continue"
      : bskyActive && !access.hasBlueskyAccess && !xActive ? "Bluesky access needed"
      : xTabGone ? "not watching, the X tab is gone" : "not watching, no active sources";
  } else if (allWaiting) {
    text = "!";
    status = xWaiting && bskyWaiting ? "waiting for rate limits"
      : bskyWaiting ? "waiting for Bluesky's limit" : "waiting for X's limit";
  } else if (xAuthNeeded || xMissingAccess || xTabGone) {
    text = "!";
    status = xAuthNeeded ? "watching Bluesky (sign in to X)"
      : xMissingAccess ? "watching Bluesky (X access needed)" : "watching Bluesky (X tab is gone)";
  } else {
    status = "watching";
    text = hitsText;
  }

  try {
    await Promise.all([
      chrome.action.setIcon({ path: { 16: `/icons/${face}-16.png`, 32: `/icons/${face}-32.png` } }),
      chrome.action.setTitle({ title: `X Link Radar: ${status}` }),
      chrome.action.setBadgeText({ text }),
      chrome.action.setBadgeBackgroundColor({ color: text === "!" ? "#ffc400" : "#1f7a1c" }),
      chrome.action.setBadgeTextColor({ color: text === "!" ? "#1b1f1b" : "#ffffff" }),
    ]);
  } catch {}
}

async function syncWatchdogAlarm(enabled) {
  try {
    if (!enabled) { await chrome.alarms.clear(WATCHDOG_ALARM); return; }
    if (typeof chrome.alarms.get === "function" && (await chrome.alarms.get(WATCHDOG_ALARM))) return;
    await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
  } catch {}
}

function buildPublicState(store, tabId, preloadedAccess) {
  const access = preloadedAccess || { hasXAccess: true, hasBlueskyAccess: false };
  const b = store.sourceState.bluesky;
  return {
    settings: store.settings, history: store.history, watchedTabId: store.watchedTabId,
    isWatchedTab: typeof tabId === "number" && store.watchedTabId === tabId,
    sessionHits: store.sessionHits, seenCount: Object.keys(store.seenCodes).length,
    rateLimitedUntil: store.rateLimitedUntil || 0, nextReloadAt: store.nextReloadAt || 0, started: store.started,
    defaultSearchUrl: Lib.buildSearchUrl(store.settings.targetPrefix, store.settings.queryFilter, getTargetOpts(store.settings)),
    hasXAccess: Boolean(access.hasXAccess), hasBlueskyAccess: Boolean(access.hasBlueskyAccess),
    authRequired: Boolean(store.authRequired), lastAutoPausedToken: store.lastAutoPausedToken || "",
    sourceState: {
      bluesky: {
        lastPollAt: b.lastPollAt || 0, nextPollAt: b.nextPollAt || 0,
        rateLimitedUntil: b.rateLimitedUntil || 0, consecutiveErrors: b.consecutiveErrors || 0, lastError: b.lastError || "",
      },
    },
  };
}

const buildTabState = (store, tabId) => ({
  settings: store.settings, isWatchedTab: typeof tabId === "number" && store.watchedTabId === tabId,
  sessionHits: store.sessionHits, rateLimitedUntil: store.rateLimitedUntil || 0, authRequired: Boolean(store.authRequired),
});

async function broadcastToXTabs(buildPayload) {
  try {
    for (const tab of await chrome.tabs.query({ url: X_ORIGINS })) {
      if (typeof tab.id === "number") chrome.tabs.sendMessage(tab.id, buildPayload(tab.id)).catch(() => {});
    }
  } catch {}
}

async function broadcastState(store, preloadedAccess) {
  const access = preloadedAccess || (await getAccessFlags());
  await chrome.runtime.sendMessage({ type: "STATE_UPDATED", state: buildPublicState(store, null, access) }).catch(() => {});
  await broadcastToXTabs((tabId) => ({ type: "STATE_UPDATED", state: buildTabState(store, tabId) }));
}

async function broadcastMessage(payload) {
  await chrome.runtime.sendMessage(payload).catch(() => {});
  await broadcastToXTabs(() => payload);
}

// Memory Saver would otherwise be free to unload the tab we are watching.
async function setTabKeepAlive(tabId, keepAlive) {
  if (IS_FIREFOX || typeof tabId !== "number") return;
  try { await chrome.tabs.update(tabId, { autoDiscardable: !keepAlive }); } catch {}
}

// Single exit point for state-mutating paths: enforces consistent unwatch/keepAlive
// cleanup, writes storage, syncs the alarm, updates the badge, and broadcasts once.
async function finalizeMutation(store, opts = {}) {
  const {
    local = {}, session = {}, syncAlarm = false, prevWatchedTabId = store.watchedTabId,
    broadcast = true, updateToolbar = true, access: preloadedAccess = null, fromExtPage = true, tabId = null,
  } = opts;
  const sessionUpdates = { ...session };

  if (!store.settings.enabled || !store.settings.sources.x) {
    const tabToRelease = store.watchedTabId ?? prevWatchedTabId;
    if (store.watchedTabId != null) { store.watchedTabId = null; sessionUpdates.watchedTabId = null; }
    if (store.authRequired) { store.authRequired = false; sessionUpdates.authRequired = false; }
    if (tabToRelease != null) await setTabKeepAlive(tabToRelease, false);
  } else if (prevWatchedTabId != null && prevWatchedTabId !== store.watchedTabId) {
    await setTabKeepAlive(prevWatchedTabId, false);
  }

  const writes = [];
  if (Object.keys(local).length > 0) writes.push(chrome.storage.local.set(local));
  if (Object.keys(sessionUpdates).length > 0) writes.push(chrome.storage.session.set(sessionUpdates));
  if (writes.length > 0) await Promise.all(writes);

  const access = preloadedAccess || (await getAccessFlags());
  if (syncAlarm) {
    await syncWatchdogAlarm(
      Boolean(store.settings.enabled && ((store.settings.sources.x && access.hasXAccess) || (store.settings.sources.bluesky && access.hasBlueskyAccess)))
    );
  }
  if (updateToolbar) await updateBadge(store, access);
  if (broadcast) await broadcastState(store, access);
  return fromExtPage ? buildPublicState(store, tabId, access) : buildTabState(store, tabId);
}

async function ensureOffscreenDocument() {
  if (!chrome.offscreen) return false;
  if (typeof chrome.runtime.getContexts === "function") {
    try { if ((await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length > 0) return true; } catch {}
  }
  if (creatingOffscreenPromise) return creatingOffscreenPromise;
  creatingOffscreenPromise = chrome.offscreen
    .createDocument({ url: OFFSCREEN_URL, reasons: ["AUDIO_PLAYBACK"], justification: "Play an alert chime when a matching link is detected on X." })
    .then(() => true)
    .catch((err) => /Only a single offscreen|already/.test(String(err?.message || err)))
    .finally(() => { creatingOffscreenPromise = null; });
  return creatingOffscreenPromise;
}

async function playAlertSound() {
  if (!chrome.offscreen) {
    const chime = globalThis.XLinkRadarChime;
    return chime && typeof chime.playChime === "function" ? chime.playChime() : false;
  }
  // Chrome closes the audio page when idle, so it may vanish or still be loading.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!(await ensureOffscreenDocument())) return false;
      const res = await chrome.runtime.sendMessage({ type: "PLAY_CHIME" });
      if (res) return Boolean(res.ok);
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function pruneNotifTargets(rawMap, now = Date.now()) {
  const entries = [];
  if (isPlainObj(rawMap)) {
    for (const [id, entry] of Object.entries(rawMap)) {
      const createdAt = isPlainObj(entry) ? Number(entry.createdAt) || 0 : 0;
      if (createdAt > 0 && now - createdAt <= NOTIF_TTL_MS) entries.push([id, entry, createdAt]);
    }
  }
  if (entries.length > MAX_NOTIF_TARGETS) {
    entries.sort((a, b) => b[2] - a[2]);
    entries.length = MAX_NOTIF_TARGETS;
  }
  return Object.fromEntries(entries.map(([id, entry]) => [id, entry]));
}

const withNotifTargets = (fn, fallback) =>
  enqueueNotifOp(async () => {
    try {
      const data = await chrome.storage.session.get({ notifTargets: {} });
      return await fn(isPlainObj(data?.notifTargets) ? data.notifTargets : {});
    } catch { return fallback; }
  });

const saveNotificationTarget = (notifId, target) =>
  withNotifTargets(async (raw) => {
    const now = target.createdAt || Date.now();
    await chrome.storage.session.set({ notifTargets: pruneNotifTargets({ ...raw, [notifId]: target }, now) });
  });

const popNotificationTarget = (notifId) =>
  withNotifTargets(async (raw) => {
    const entry = Object.hasOwn(raw, notifId) ? raw[notifId] : null;
    if (entry) {
      const next = { ...raw };
      delete next[notifId];
      await chrome.storage.session.set({ notifTargets: pruneNotifTargets(next) });
    }
    return entry;
  }, null);

const sweepExpiredNotifications = (now = Date.now()) =>
  withNotifTargets(async (raw) => {
    const pruned = pruneNotifTargets(raw, now);
    if (Object.keys(pruned).length !== Object.keys(raw).length) {
      await chrome.storage.session.set({ notifTargets: pruned });
    }
  });

async function showMatchNotification(item, isTest = false) {
  try {
    const safeToken = (isTest ? "test" : String(item.token || "link")).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) || "link";
    const notifId = `xlr-${safeToken}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const cleanAuthor = stripUnsafe(item.author || "").trim();
    const cleanUrl = stripUnsafe(item.url || "").trim();
    const source = item.source === "bluesky" ? "bluesky" : "x";
    const authorLabel = cleanAuthor
      ? cleanAuthor.startsWith("did:") ? ` from ${cleanAuthor}` : ` from @${cleanAuthor.replace(/^@+/, "")}`
      : "";
    const title = isTest
      ? "X Link Radar test"
      : `New link${authorLabel}${source === "bluesky" ? " · Bluesky" : ""}${item.ageUnknown ? ", age unknown" : ""}`;
    const cleanSnippet = !isTest && item.snippet ? Lib.sanitizeSnippet(item.snippet, { maxLen: 100, stripUrls: false }) : "";
    const message = isTest ? "Desktop notifications are working." : cleanSnippet ? `${cleanUrl}\n${cleanSnippet}` : cleanUrl;
    const postUrl = item.postUrl || item.tweetUrl || "";

    await saveNotificationTarget(notifId, {
      url: cleanUrl, tweetUrl: item.tweetUrl || "", postUrl, source, key: item.key || "", createdAt: Date.now(),
    });
    await chrome.notifications.create(notifId, {
      type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"), title, message, priority: 2,
      // Firefox refuses the whole notification if it has buttons.
      ...(IS_FIREFOX ? {} : { buttons: postUrl ? [{ title: "Open link" }, { title: "View post" }] : [{ title: "Open link" }] }),
    });
    return true;
  } catch { return false; }
}

async function openTab(url, focusWindow, openInBackground = false) {
  if (!Lib.isSafeHttpsUrl(url)) return false;
  const bg = Boolean(openInBackground);
  try {
    const tab = await chrome.tabs.create({ url, active: !bg });
    if (focusWindow && !bg && typeof tab?.windowId === "number") {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    return true;
  } catch { return false; }
}

async function findOwnSearchTab(store) {
  const { targetPrefix, queryFilter } = store.settings;
  const opts = getTargetOpts(store.settings);
  const tabs = await chrome.tabs.query({ url: X_SEARCH_PATTERNS });
  return (
    tabs.find((t) => t.id === store.watchedTabId && Lib.isOwnSearchUrl(t.url || "", targetPrefix, queryFilter, opts)) ||
    tabs.find((t) => Lib.isOwnSearchUrl(t.url || "", targetPrefix, queryFilter, opts)) || null
  );
}

// Always called inside enqueueMutation so watchedTabId/authRequired never race.
async function safeReloadWatchedTab(store) {
  const tabId = store.watchedTabId;
  if (typeof tabId !== "number") return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && Lib.isTargetSearchUrl(tab.url || "", store.settings.targetPrefix, getTargetOpts(store.settings))) {
      await chrome.tabs.reload(tabId);
      return true;
    }
    await setTabKeepAlive(tabId, false);
  } catch {}
  store.watchedTabId = null;
  store.authRequired = false;
  await chrome.storage.session.set({ watchedTabId: null, authRequired: false });
  return false;
}

async function reloadIfNotInjected(tabId) {
  try { await chrome.tabs.sendMessage(tabId, { type: "PING" }); }
  catch { await chrome.tabs.reload(tabId).catch(() => {}); }
}

async function isWatcherTabLive(tabId, settings) {
  if (typeof tabId !== "number") return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    return Boolean(tab && Lib.isTargetSearchUrl(tab.url || "", settings.targetPrefix, getTargetOpts(settings)));
  } catch { return false; }
}

function passesCandidateTextFilter(source, queryFilter, meta, snippet) {
  if (!queryFilter) return true;
  if (source === "bluesky") {
    // Full AST enforces -lang:xx, filter:quote, excludes (fail-closed); stripped query
    // ensures OR clauses like "(from:@alice OR invite)" still require "invite".
    if (!Lib.matchesTextFilter(meta, queryFilter, { ignoreFrom: true })) return false;
    const bsky = Lib.formatFilterForBluesky(queryFilter);
    return bsky.q ? Lib.matchesTextFilter(meta, bsky.q, { ignoreFrom: true }) : true;
  }
  return Lib.matchesTextFilter({ ...meta, text: meta.text || snippet || "" }, queryFilter, { recheckOnly: true });
}

async function processCandidate(candidate, { xSender = null } = {}) {
  if (!isPlainObj(candidate) || !candidate.url) return { ok: false, reason: "invalid_url" };

  const outcome = await mutate(async (store) => {
    if (!store.settings.enabled) return { hit: false, reason: "disabled" };
    const source = candidate.source === "bluesky" ? "bluesky" : "x";
    const targetOpts = getTargetOpts(store.settings);
    if (source === "x") {
      if (!store.settings.sources.x) return { hit: false, reason: "disabled" };
      if (!requireWatchedXTab(xSender, store)) return { hit: false, reason: "unauthorized" };
    } else if (!store.settings.sources.bluesky) {
      return { hit: false, reason: "disabled" };
    }

    const match = Lib.matchTargetUrlDetailed(candidate.url, store.settings.targetPrefix, targetOpts);
    if (!match) return { hit: false, reason: "invalid_url" };

    const spec = Lib.parseTargetSpec(store.settings.targetPrefix, targetOpts);
    const rawPrefix = typeof candidate.matchedPrefix === "string" ? Lib.normalizeTargetPrefix(candidate.matchedPrefix) : "";
    const matchedPrefix =
      rawPrefix && spec?.prefixes.includes(rawPrefix) ? rawPrefix : match.matchedPrefix || store.settings.targetPrefix;

    // A link only notified earlier (cap hit or spam post) may still open from a better post.
    const prev = Object.hasOwn(store.seenCodes, match.key) ? store.seenCodes[match.key] : null;
    const prevStatus = prev === null ? null : typeof prev === "number" ? "opened" : isPlainObj(prev) ? prev.status : null;
    if (prev && prevStatus !== "notified") return { hit: false, reason: "duplicate" };

    // Do not mark quoted tokens as seen so a later original post can still trigger.
    if (store.settings.ignoreQuoted && candidate.isQuoted) return { hit: false, reason: "ignored_quoted" };

    const sanitizedPost = Sources.sanitizePostUrl(candidate.postUrl || candidate.tweetUrl || "", source, Lib);
    const authorDisplay = stripUnsafe(sanitizedPost.author || "").trim();
    const snippet = Lib.sanitizeSnippet(candidate.snippet || candidate.rawText || "", {
      maxLen: 140, decodeEntities: false, stripUrls: true,
    });
    const filterMeta = {
      author: authorDisplay, text: candidate.rawText || candidate.snippet || "",
      isQuoted: Boolean(candidate.isQuoted), langs: Array.isArray(candidate.langs) ? candidate.langs : [],
    };
    if (!passesCandidateTextFilter(source, store.settings.queryFilter, filterMeta, snippet)) {
      return { hit: false, reason: "filtered_out" };
    }

    const now = Date.now();
    const hasTimestamp = Number.isFinite(candidate.publishedAt);
    const ageUnknown = !hasTimestamp;
    if (hasTimestamp && !Lib.isFresh(candidate.publishedAt, store.settings.maxAgeSec, now)) {
      return { hit: false, reason: prev ? "duplicate" : "too_old" };
    }

    const allowAutoOpen =
      store.settings.autoOpen && candidate.allowAutoOpen !== false && !(ageUnknown && store.settings.maxAgeSec > 0);
    // Namespaced per-author cap alongside global limits (empty author stays "" so unknown authors don't collide).
    const authorLower = authorDisplay.toLowerCase();
    const authorKey = authorLower ? `${source}:${authorLower}` : "";
    const recentOpens = store.openTimes.filter((o) => o && now - o.ts < 3600000);
    const canOpen =
      allowAutoOpen && recentOpens.length < MAX_OPENS_PER_HOUR &&
      recentOpens.filter((o) => now - o.ts < 60000).length < MAX_OPENS_PER_MIN &&
      !recentOpens.some((o) => authorKey && o.author === authorKey && now - o.ts < AUTHOR_OPEN_GAP_MS);
    if (prev && !canOpen) return { hit: false, reason: "duplicate" };

    const recentNotifs = store.notifTimes.filter((n) => n && now - n.ts < 60000);
    const canNotify =
      !prev && store.settings.notificationsEnabled && recentNotifs.length < MAX_NOTIFS_PER_MIN &&
      !recentNotifs.some((n) => authorKey && n.author === authorKey && n.post !== sanitizedPost.postUrl);
    const canChime = store.settings.soundEnabled && now - store.lastChimeAt >= MIN_CHIME_GAP_MS;

    const item = {
      token: match.token, key: match.key, url: match.url, matchedPrefix, author: authorDisplay,
      tweetUrl: source === "x" ? sanitizedPost.postUrl : "", postUrl: sanitizedPost.postUrl, source,
      snippet, publishedAt: hasTimestamp ? candidate.publishedAt : null, detectedAt: now, ageUnknown, opened: canOpen,
    };

    store.seenCodes[match.key] = { ts: now, status: canOpen ? "opened" : "notified" };
    store.seenCodes = Lib.pruneSeenMap(store.seenCodes, 1000);
    store.history = [item, ...store.history.filter((h) => h && h.key !== item.key)].slice(0, MAX_HISTORY);
    if (!prev) store.sessionHits += 1;

    const autoPaused = Boolean(canOpen && store.settings.pauseAfterAutoOpen);
    const prevWatchedTabId = store.watchedTabId;
    const localUpdates = { seenCodes: store.seenCodes, history: store.history };
    const sessionUpdates = { sessionHits: store.sessionHits };
    if (autoPaused) {
      store.settings.enabled = false;
      localUpdates.settings = store.settings;
      sessionUpdates.lastAutoPausedToken = store.lastAutoPausedToken = item.token;
      if (store.watchedTabId != null) sessionUpdates.watchedTabId = store.watchedTabId = null;
      if (store.authRequired) sessionUpdates.authRequired = store.authRequired = false;
    }
    if (canOpen) sessionUpdates.openTimes = store.openTimes = [...recentOpens, { ts: now, author: authorKey }];
    if (canNotify) sessionUpdates.notifTimes = store.notifTimes = [...recentNotifs, { ts: now, author: authorKey, post: sanitizedPost.postUrl }];
    if (canChime) sessionUpdates.lastChimeAt = store.lastChimeAt = now;

    await Promise.all([chrome.storage.local.set(localUpdates), chrome.storage.session.set(sessionUpdates)]);
    return { hit: true, item, autoPaused, prevWatchedTabId, canNotify, canChime, store };
  });

  if (!outcome.hit) return { ok: false, reason: outcome.reason };
  const { item, autoPaused, prevWatchedTabId, canNotify, canChime, store } = outcome;
  const access = await getAccessFlags();
  const tasks = [updateBadge(store, access), broadcastMessage({ type: "NEW_MATCH", item, sessionHits: store.sessionHits })];
  if (item.opened) tasks.push(openTab(item.url, false, store.settings.openInBackground));
  if (autoPaused) {
    if (prevWatchedTabId != null) tasks.push(setTabKeepAlive(prevWatchedTabId, false));
    tasks.push(syncWatchdogAlarm(false), broadcastState(store, access));
  }
  if (canChime) tasks.push(playAlertSound());
  if (canNotify) tasks.push(showMatchNotification(item, false));
  await Promise.allSettled(tasks);
  return { ok: true, item };
}

async function pollBluesky(force = false) {
  if (blueskyPollInFlight) {
    if (force) blueskyRepollQueued = true;
    return { ok: false, reason: "in_flight" };
  }
  blueskyPollInFlight = true;

  try {
    const snapshot = await loadStore();
    if (!snapshot.settings.enabled || !snapshot.settings.sources.bluesky) return { ok: false, reason: "disabled" };
    if (!(await hasOriginAccess(BLUESKY_ORIGINS, { optional: true }))) return { ok: false, reason: "permission_required" };

    const pollStartedAt = Date.now();
    const bsky = snapshot.sourceState.bluesky;
    const cadenceMs = Math.max(snapshot.settings.intervalSec, BSKY_MIN_INTERVAL_SEC) * 1000;
    if (!force) {
      if (bsky.rateLimitedUntil > pollStartedAt) return { ok: false, reason: "rate_limited" };
      if (
        (bsky.nextPollAt > 0 && pollStartedAt + BSKY_JITTER_SLACK_MS < bsky.nextPollAt) ||
        (bsky.lastPollAt > 0 && pollStartedAt + BSKY_JITTER_SLACK_MS - bsky.lastPollAt < cadenceMs)
      ) return { ok: false, reason: "not_due" };
    }

    const sig = querySig(snapshot.settings);
    // Network fetch runs strictly OUTSIDE enqueueMutation.
    const result = await Sources.fetchBlueskyFeed({
      targetPrefix: snapshot.settings.targetPrefix, queryFilter: snapshot.settings.queryFilter,
      opts: getTargetOpts(snapshot.settings), etag: force ? "" : bsky.etag, fetchImpl: globalThis.fetch, lib: Lib,
    });

    const afterNow = Date.now();
    let candidates = [];
    await mutate(async (latest) => {
      if (!latest.settings.enabled || !latest.settings.sources.bluesky || querySig(latest.settings) !== sig) return;
      const st = latest.sourceState.bluesky;
      const latestCadenceMs = Math.max(latest.settings.intervalSec, BSKY_MIN_INTERVAL_SEC) * 1000;
      st.lastPollAt = pollStartedAt;

      if (result.ok) {
        const rawEtag = typeof result.etag === "string" ? stripUnsafe(result.etag).trim() : "";
        Object.assign(st, {
          etag: rawEtag.length <= MAX_ETAG_LEN ? rawEtag : "",
          consecutiveErrors: 0, rateLimitedUntil: 0, lastError: "", nextPollAt: pollStartedAt + latestCadenceMs,
        });
        if (!result.notModified && Array.isArray(result.candidates)) candidates = result.candidates;
      } else if (result.rateLimited) {
        st.consecutiveErrors += 1;
        const schedule = result.status === 403 ? BSKY_403_BACKOFF_SEC : HTTP_BACKOFF_SEC;
        const delayMs = Number.isFinite(result.retryAfterMs)
          ? Math.min(MAX_COOLDOWN_MS, Math.max(BSKY_MIN_INTERVAL_SEC * 1000, result.retryAfterMs))
          : pickBackoffMs(schedule, st.consecutiveErrors);
        st.rateLimitedUntil = st.nextPollAt = afterNow + delayMs;
        st.lastError = `http_${result.status || 429}`;
      } else {
        st.consecutiveErrors += 1;
        const delayMs = pickBackoffMs(HTTP_BACKOFF_SEC, st.consecutiveErrors);
        st.nextPollAt = afterNow + Math.max(latestCadenceMs, Math.min(delayMs, 300000));
        st.lastError = stripUnsafe(String(result.error || "poll_failed")).slice(0, 64);
      }
      await finalizeMutation(latest, { session: { sourceState: latest.sourceState } });
    });

    for (const candidate of candidates) await processCandidate(candidate);
    return result.ok
      ? { ok: true, count: candidates.length, notModified: Boolean(result.notModified) }
      : { ok: false, error: result.error || "poll_failed" };
  } finally {
    blueskyPollInFlight = false;
    if (blueskyRepollQueued) {
      blueskyRepollQueued = false;
      pollBluesky(true).catch(() => {});
    }
  }
}

async function openOrFocusSearchUnlocked(enableMonitoring, preloadedStore) {
  const access = await getAccessFlags();
  if (!access.hasXAccess) return { ok: false, reason: "no_access" };

  const store = preloadedStore || (await loadStore());
  const prevWatchedTabId = store.watchedTabId;
  const { targetPrefix, queryFilter } = store.settings;
  const targetOpts = getTargetOpts(store.settings);
  let targetTab = await findOwnSearchTab(store);

  if (typeof targetTab?.id === "number") {
    const updateProps = { active: true };
    if (!Lib.isLatestSearchUrl(targetTab.url || "", targetPrefix, targetOpts)) {
      updateProps.url = Lib.ensureLatestSearchUrl(targetTab.url || "", targetPrefix, queryFilter, targetOpts);
    }
    targetTab = await chrome.tabs.update(targetTab.id, updateProps);
    if (!updateProps.url) await reloadIfNotInjected(targetTab.id);
    if (typeof targetTab?.windowId === "number") {
      await chrome.windows.update(targetTab.windowId, { focused: true }).catch(() => {});
    }
  } else {
    targetTab = await chrome.tabs.create({ url: Lib.buildSearchUrl(targetPrefix, queryFilter, targetOpts), active: true });
  }

  if (enableMonitoring) {
    Object.assign(store.settings, { enabled: true });
    Object.assign(store, { started: true, authRequired: false, lastAutoPausedToken: "" });
    if (store.rateLimitedUntil <= Date.now()) store.rateLimitedUntil = 0;
  }
  if (store.settings.enabled && store.settings.sources.x) {
    store.watchedTabId = typeof targetTab?.id === "number" ? targetTab.id : null;
    store.lastHeartbeatAt = Date.now();
    await setTabKeepAlive(store.watchedTabId, true);
  }

  return finalizeMutation(store, {
    local: { settings: store.settings, started: store.started, rateLimitedUntil: store.rateLimitedUntil },
    session: {
      watchedTabId: store.watchedTabId, lastHeartbeatAt: store.lastHeartbeatAt,
      authRequired: store.authRequired, lastAutoPausedToken: store.lastAutoPausedToken,
    },
    prevWatchedTabId, access, syncAlarm: true, tabId: store.watchedTabId,
  });
}

function validateSettingsUpdate(incoming, current) {
  let targetPrefix = current.targetPrefix;
  if (Object.hasOwn(incoming, "targetPrefix")) {
    const norm = typeof incoming.targetPrefix === "string" ? Lib.normalizeTargetPrefix(incoming.targetPrefix) : "";
    if (!norm) return { ok: false, error: "Invalid link prefix." };
    targetPrefix = norm;
  }
  let queryFilter = current.queryFilter;
  if (Object.hasOwn(incoming, "queryFilter")) {
    const fRes = Lib.validateQueryFilter(incoming.queryFilter);
    if (!fRes.ok) return { ok: false, error: fRes.error || "Invalid filter." };
    queryFilter = fRes.value;
  }
  let aliasPrefixes = current.aliasPrefixes;
  if (Object.hasOwn(incoming, "aliasPrefixes")) {
    if (incoming.aliasPrefixes !== undefined && !Array.isArray(incoming.aliasPrefixes)) {
      return { ok: false, error: "Alias prefixes must be a list." };
    }
    const rawAliases = incoming.aliasPrefixes || [];
    const primary = Lib.parseTargetPrefix(targetPrefix);
    const parsed = rawAliases.map((a) => (typeof a === "string" ? Lib.parseTargetPrefix(a) : null));
    if (!primary || parsed.some((p) => !p || Boolean(p.queryParam) !== Boolean(primary.queryParam))) {
      return { ok: false, error: "Invalid alias prefix." };
    }
    const unique = new Set(parsed.map((p) => p.prefix));
    unique.delete(primary.prefix);
    if (unique.size > 4) return { ok: false, error: "Up to 4 alias prefixes are supported." };
    aliasPrefixes = Lib.normalizeAliases(rawAliases, primary);
  } else if (targetPrefix !== current.targetPrefix) {
    aliasPrefixes = [];
  }
  const sources = Object.hasOwn(incoming, "sources")
    ? normalizeSources({ ...current.sources, ...(isPlainObj(incoming.sources) ? incoming.sources : {}) })
    : current.sources;
  return { ok: true, targetPrefix, queryFilter, aliasPrefixes, sources };
}

async function syncWatchedTabQuery(store, prevPrefix, prevOpts, session) {
  try {
    const tab = await chrome.tabs.get(store.watchedTabId);
    if (tab && Lib.isTargetSearchUrl(tab.url || "", prevPrefix, prevOpts)) {
      await chrome.tabs.update(store.watchedTabId, {
        url: Lib.buildSearchUrl(store.settings.targetPrefix, store.settings.queryFilter, getTargetOpts(store.settings)),
      }).catch(() => {});
      return;
    }
  } catch {}
  store.watchedTabId = null;
  store.authRequired = false;
  session.watchedTabId = null;
  session.authRequired = false;
}

// Opened by hand from a notification or popup: don't open it a second time later.
function markOpened(key) {
  if (!key) return Promise.resolve();
  return mutate(async (store) => {
    if (Object.hasOwn(store.seenCodes, key)) {
      const prev = store.seenCodes[key];
      store.seenCodes[key] = typeof prev === "number" ? { ts: prev, status: "opened" }
        : isPlainObj(prev) ? { ...prev, status: "opened" } : { ts: Date.now(), status: "opened" };
    }
    const item = store.history.find((h) => h && h.key === key);
    if (item) item.opened = true;
    await finalizeMutation(store, { local: { seenCodes: store.seenCodes, history: store.history }, updateToolbar: false });
  });
}

// Browser start, install or update: find our search tab again, or pause if no source is runnable.
async function resumeOrPause(reloadTab) {
  const store = await loadStore();
  const prevWatchedTabId = store.watchedTabId;
  const access = await getAccessFlags();

  if (store.settings.enabled) {
    let xOk = false;
    if (store.settings.sources.x && access.hasXAccess) {
      const match = await findOwnSearchTab(store);
      if (typeof match?.id === "number") {
        Object.assign(store, { watchedTabId: match.id, lastHeartbeatAt: Date.now(), authRequired: false });
        await setTabKeepAlive(match.id, true);
        if (reloadTab) await chrome.tabs.reload(match.id).catch(() => {});
        xOk = true;
      } else store.watchedTabId = null;
    } else if (!store.settings.sources.x) store.watchedTabId = null;
    if (!xOk && !(store.settings.sources.bluesky && access.hasBlueskyAccess)) store.settings.enabled = false;
  }

  await finalizeMutation(store, {
    local: { settings: store.settings },
    session: { watchedTabId: store.watchedTabId, lastHeartbeatAt: store.lastHeartbeatAt, authRequired: store.authRequired },
    prevWatchedTabId, access, syncAlarm: true, broadcast: false,
  });
}

async function handleNotificationAction(notifId, buttonIndex = 0) {
  try {
    const entry = await popNotificationTarget(notifId);
    if (entry) {
      let targetUrl = entry.url;
      if (buttonIndex === 1) {
        const safePost = Sources.sanitizePostUrl(entry.postUrl || entry.tweetUrl || "", entry.source || "x", Lib);
        targetUrl = safePost.postUrl || entry.url;
      }
      if (targetUrl && targetUrl === entry.url) await markOpened(entry.key);
      if (targetUrl) await openTab(targetUrl, true, false);
    }
    await chrome.notifications.clear(notifId);
  } catch {}
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm || alarm.name !== WATCHDOG_ALARM) return;

  const shouldPollBluesky = await mutate(async (store) => {
    if (!store.settings.enabled) return false;
    const now = Date.now();
    const access = await getAccessFlags();
    const xActive = store.settings.sources.x && access.hasXAccess && store.watchedTabId != null && !store.authRequired;

    if (xActive) {
      if (store.rateLimitedUntil > 0 && now >= store.rateLimitedUntil) {
        Object.assign(store, { rateLimitedUntil: 0, authRequired: false, lastHeartbeatAt: now });
        await safeReloadWatchedTab(store);
        await finalizeMutation(store, {
          local: { rateLimitedUntil: 0 },
          session: { watchedTabId: store.watchedTabId, lastHeartbeatAt: now, authRequired: false },
          access,
        });
      } else if (store.rateLimitedUntil <= now) {
        const staleMs = Math.max(store.settings.intervalSec, Lib.MIN_INTERVAL_SEC) * 1000 + 12000;
        // The tab may have planned a longer wait to spare X's quota: respect it.
        if (now > store.nextReloadAt + 12000 && now - store.lastHeartbeatAt > staleMs) {
          store.lastHeartbeatAt = now;
          if (await safeReloadWatchedTab(store)) await chrome.storage.session.set({ lastHeartbeatAt: now });
          else await finalizeMutation(store, { session: { watchedTabId: null, authRequired: false, lastHeartbeatAt: now }, access });
        }
      }
    }
    return Boolean(store.settings.enabled && store.settings.sources.bluesky);
  });

  if (shouldPollBluesky) await pollBluesky(false).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  mutate(async (store) => {
    if (store.watchedTabId !== tabId) return;
    store.watchedTabId = null;
    store.authRequired = false;
    const access = await getAccessFlags();
    if (!(store.settings.sources.bluesky && access.hasBlueskyAccess)) store.settings.enabled = false;
    await finalizeMutation(store, {
      local: { settings: store.settings }, session: { watchedTabId: null, authRequired: false },
      prevWatchedTabId: null, access, syncAlarm: true,
    });
  }).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo || typeof changeInfo.url !== "string") return;
  mutate(async (store) => {
    if (store.watchedTabId !== tabId) return;
    if (Lib.isTargetSearchUrl(changeInfo.url, store.settings.targetPrefix, getTargetOpts(store.settings))) {
      if (store.authRequired) {
        store.authRequired = false;
        store.lastHeartbeatAt = Date.now();
        await finalizeMutation(store, { session: { authRequired: false, lastHeartbeatAt: store.lastHeartbeatAt } });
      }
      return;
    }
    if (isXLoginRedirectUrl(changeInfo.url)) {
      if (!store.authRequired) {
        store.authRequired = true;
        await finalizeMutation(store, { session: { authRequired: true } });
      }
      return;
    }
    const prevTabId = store.watchedTabId;
    store.watchedTabId = null;
    store.authRequired = false;
    await finalizeMutation(store, { prevWatchedTabId: prevTabId, session: { watchedTabId: null, authRequired: false } });
  }).catch(() => {});
});

chrome.notifications.onClicked.addListener((notifId) => handleNotificationAction(notifId, 0));
if (!IS_FIREFOX && typeof chrome.notifications?.onButtonClicked?.addListener === "function") {
  chrome.notifications.onButtonClicked.addListener((notifId, idx) => handleNotificationAction(notifId, idx));
}
chrome.notifications.onClosed.addListener(() => {
  // Do not delete immediately — onClosed can race ahead of onClicked on Linux/Firefox.
  sweepExpiredNotifications().catch(() => {});
});

chrome.runtime.onInstalled.addListener((details) => {
  const reloadTab = details.reason === "install" || details.reason === "update";
  enqueueMutation(async () => {
    if (details.reason === "update") await chrome.storage.local.set({ started: true });
    await resumeOrPause(reloadTab);
  }).catch(() => {});
});
chrome.runtime.onStartup.addListener(() => { enqueueMutation(() => resumeOrPause(false)).catch(() => {}); });

if (typeof chrome.permissions?.onAdded?.addListener === "function") {
  chrome.permissions.onAdded.addListener((added) => {
    if (!Array.isArray(added?.origins) || added.origins.length === 0) return;
    const xAdded = added.origins.some(isXOrigin);
    const bskyAdded = added.origins.some(isBlueskyOrigin);
    if (!xAdded && !bskyAdded) return;

    mutate(async (store) => {
      const local = {};
      if (bskyAdded && !store.settings.sources.bluesky) {
        store.settings.sources.bluesky = true;
        local.settings = store.settings;
      }
      let latest = store;
      if (xAdded && store.settings.enabled && store.settings.sources.x) {
        if (await isWatcherTabLive(store.watchedTabId, store.settings)) {
          await setTabKeepAlive(store.watchedTabId, true);
          await chrome.tabs.reload(store.watchedTabId).catch(() => {});
        } else {
          if (local.settings) await chrome.storage.local.set(local);
          await resumeOrPause(true);
          latest = await loadStore();
          delete local.settings;
        }
      }
      await finalizeMutation(latest, { local, syncAlarm: true });
      return Boolean(bskyAdded && latest.settings.enabled && latest.settings.sources.bluesky);
    }).then((shouldPoll) => { if (shouldPoll) pollBluesky(true).catch(() => {}); }).catch(() => {});
  });
}

if (typeof chrome.permissions?.onRemoved?.addListener === "function") {
  chrome.permissions.onRemoved.addListener((removed) => {
    if (!Array.isArray(removed?.origins) || removed.origins.length === 0) return;
    const xRemoved = removed.origins.some(isXOrigin);
    const bskyRemoved = removed.origins.some(isBlueskyOrigin);
    if (!xRemoved && !bskyRemoved) return;

    mutate(async (store) => {
      const access = await getAccessFlags(), local = {}, session = {};
      let syncAlarm = false;
      if (bskyRemoved) {
        store.settings.sources.bluesky = false;
        store.sourceState.bluesky = emptyBlueskyState();
        local.settings = store.settings;
        session.sourceState = store.sourceState;
        const xRunnable = store.settings.sources.x && access.hasXAccess && store.watchedTabId != null && !store.authRequired;
        if (store.settings.enabled && !xRunnable) store.settings.enabled = false;
        syncAlarm = true;
      }
      if (xRemoved && !access.hasXAccess) syncAlarm = true;
      await finalizeMutation(store, { local, session, access, syncAlarm });
    }).catch(() => {});
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  if (!sender || sender.id !== chrome.runtime.id) {
    sendResponse(UNAUTH);
    return false;
  }

  const fromExtPage = isExtensionPage(sender);
  const senderTabId = typeof sender.tab?.id === "number" ? sender.tab.id : null;

  (async () => {
    switch (msg.type) {
      case "GET_STATE": {
        const [store, access] = await Promise.all([loadStore(), getAccessFlags()]);
        return fromExtPage ? buildPublicState(store, null, access) : buildTabState(store, senderTabId);
      }

      case "UPDATE_SETTINGS": {
        if (!fromExtPage) return UNAUTH;
        const result = await mutate(async (store) => {
          const incoming = isPlainObj(msg.settings) ? msg.settings : {};
          const v = validateSettingsUpdate(incoming, store.settings);
          if (!v.ok) return { _poll: false, payload: { ok: false, error: v.error } };

          const prevPrefix = store.settings.targetPrefix, prevOpts = getTargetOpts(store.settings);
          const prevSig = querySig(store.settings), prevEnabled = store.settings.enabled;
          const prevBsky = store.settings.sources.bluesky, prevWatchedTabId = store.watchedTabId;

          store.settings = normalizeSettings(
            { ...store.settings, ...incoming, targetPrefix: v.targetPrefix, aliasPrefixes: v.aliasPrefixes, queryFilter: v.queryFilter, sources: v.sources },
            prevPrefix
          );
          if (!store.settings.sources.x && !store.settings.sources.bluesky) store.settings.enabled = false;

          const queryChanged = querySig(store.settings) !== prevSig;
          const session = {};
          if (queryChanged) {
            Object.assign(store.sourceState.bluesky, { etag: "", lastPollAt: 0, nextPollAt: 0 });
            store.nextReloadAt = 0;
            store.lastHeartbeatAt = Date.now();
            Object.assign(session, { sourceState: store.sourceState, nextReloadAt: 0, lastHeartbeatAt: store.lastHeartbeatAt });
          }
          if (queryChanged && store.settings.enabled && store.settings.sources.x && store.watchedTabId != null) {
            await syncWatchedTabQuery(store, prevPrefix, prevOpts, session);
          }
          const payload = await finalizeMutation(store, { local: { settings: store.settings }, session, prevWatchedTabId, syncAlarm: true });
          return { _poll: store.settings.enabled && store.settings.sources.bluesky && (queryChanged || !prevBsky || !prevEnabled), payload };
        });
        if (result._poll) pollBluesky(true).catch(() => {});
        return result.payload;
      }

      case "OPEN_LINK": {
        if (!fromExtPage) return UNAUTH;
        if (!Lib.isSafeHttpsUrl(msg.url)) return { ok: false, reason: "invalid_url" };
        const bg = Boolean(msg.background);
        if (!(await openTab(msg.url, !bg, bg))) return { ok: false, reason: "open_failed" };
        if (typeof msg.key === "string" && msg.key) await markOpened(msg.key);
        return { ok: true };
      }

      case "TOGGLE_ENABLED": {
        const result = await mutate(async (store) => {
          const prevWatchedTabId = store.watchedTabId;
          const nextEnabled = typeof msg.enabled === "boolean" ? msg.enabled : !store.settings.enabled;
          let access = null;

          if (!fromExtPage) {
            const tabUrl = typeof sender.tab?.url === "string" ? sender.tab.url : "";
            const allowed =
              requireWatchedXTab(sender, store, { allowLoginPath: !nextEnabled }) ||
              (isAllowedXTab(sender, store.settings) &&
                Lib.isOwnSearchUrl(tabUrl, store.settings.targetPrefix, store.settings.queryFilter, getTargetOpts(store.settings)));
            if (!allowed) return { _poll: false, payload: UNAUTH };
          }
          if (store.rateLimitedUntil <= Date.now()) store.rateLimitedUntil = 0;

          if (nextEnabled) {
            if (!fromExtPage && !store.settings.sources.x) return { _poll: false, payload: UNAUTH };
            if (!store.settings.sources.x && !store.settings.sources.bluesky) {
              return { _poll: false, payload: { ok: false, reason: "no_sources" } };
            }
            store.lastAutoPausedToken = "";
            store.authRequired = false;

            if (fromExtPage) {
              access = await getAccessFlags();
              if (store.settings.sources.x && access.hasXAccess) {
                const opened = await openOrFocusSearchUnlocked(true, store);
                return { _poll: Boolean(opened?.ok !== false && store.settings.sources.bluesky), payload: opened };
              }
              if (!(store.settings.sources.bluesky && access.hasBlueskyAccess)) {
                return { _poll: false, payload: { ok: false, reason: store.settings.sources.x ? "no_access" : "permission_required" } };
              }
              store.watchedTabId = null;
            } else {
              store.watchedTabId = senderTabId;
              store.lastHeartbeatAt = Date.now();
              await setTabKeepAlive(store.watchedTabId, true);
            }
          }

          store.settings.enabled = nextEnabled;
          store.started = true;
          const payload = await finalizeMutation(store, {
            local: { settings: store.settings, rateLimitedUntil: store.rateLimitedUntil, started: true },
            session: {
              watchedTabId: store.watchedTabId, lastHeartbeatAt: store.lastHeartbeatAt,
              authRequired: store.authRequired, lastAutoPausedToken: store.lastAutoPausedToken,
            },
            prevWatchedTabId, access, syncAlarm: true, fromExtPage, tabId: senderTabId,
          });
          return { _poll: Boolean(nextEnabled && store.settings.sources.bluesky), payload };
        });
        if (result._poll) pollBluesky(true).catch(() => {});
        return result.payload;
      }

      case "CLAIM_WATCHER":
        return mutate(async (store) => {
          if (
            !isAllowedXTab(sender, store.settings) || !store.settings.enabled || !store.settings.sources.x ||
            !Lib.isOwnSearchUrl(sender.tab.url || "", store.settings.targetPrefix, store.settings.queryFilter, getTargetOpts(store.settings))
          ) return buildTabState(store, senderTabId);
          if (!(await isWatcherTabLive(store.watchedTabId, store.settings)) || store.watchedTabId === senderTabId) {
            const prevWatchedTabId = store.watchedTabId;
            store.watchedTabId = senderTabId;
            store.lastHeartbeatAt = Date.now();
            await setTabKeepAlive(senderTabId, true);
            return finalizeMutation(store, {
              session: { watchedTabId: senderTabId, lastHeartbeatAt: store.lastHeartbeatAt },
              prevWatchedTabId, syncAlarm: true, fromExtPage: false, tabId: senderTabId,
            });
          }
          return buildTabState(store, senderTabId);
        });

      case "OPEN_OR_FOCUS_SEARCH": {
        if (!fromExtPage) return UNAUTH;
        const enable = Boolean(msg.enable);
        const state = await enqueueMutation(() => openOrFocusSearchUnlocked(enable));
        if (enable && state?.ok !== false && state?.settings?.sources?.bluesky) pollBluesky(true).catch(() => {});
        return state;
      }

      case "MARK_OPENED":
        if (!fromExtPage && !requireWatchedXTab(sender, await loadStore())) return UNAUTH;
        await markOpened(typeof msg.key === "string" ? msg.key : "");
        return { ok: true };

      case "HEARTBEAT":
        return mutateWatchedX(sender, {}, async () => {
          const now = Date.now();
          await chrome.storage.session.set({ lastHeartbeatAt: now, nextReloadAt: Math.min(Number(msg.nextReloadAt) || 0, now + 150000) });
          return { ok: true };
        });

      case "CANDIDATE_FOUND":
        return processCandidate({
          source: "x", url: msg.url, tweetUrl: msg.tweetUrl || "", postUrl: msg.postUrl || msg.tweetUrl || "",
          publishedAt: msg.publishedAt, isQuoted: Boolean(msg.isQuoted), allowAutoOpen: msg.allowAutoOpen !== false,
          matchedPrefix: typeof msg.matchedPrefix === "string" ? msg.matchedPrefix : "",
          snippet: msg.snippet || "", rawText: msg.rawText || "",
        }, { xSender: sender });

      case "REPORT_AUTH_REQUIRED":
        return mutateWatchedX(sender, { allowLoginPath: true }, (store) => {
          store.authRequired = true;
          return finalizeMutation(store, { session: { authRequired: true }, fromExtPage: false, tabId: senderTabId });
        });

      case "REPORT_RATE_LIMIT":
        return mutateWatchedX(sender, {}, (store) => {
          const now = Date.now();
          store.consecutiveErrors += 1;
          const schedule = msg.source === "dom_error" ? DOM_BACKOFF_SEC : HTTP_BACKOFF_SEC;
          const untilMs = Number.isFinite(msg.resetEpochSec) && msg.resetEpochSec * 1000 > now
            ? msg.resetEpochSec * 1000 + 5000
            : now + pickBackoffMs(schedule, store.consecutiveErrors);
          store.rateLimitedUntil = Math.max(
            store.rateLimitedUntil, Math.min(now + MAX_COOLDOWN_MS, Math.max(now + MIN_COOLDOWN_MS, untilMs))
          );
          return finalizeMutation(store, {
            local: { rateLimitedUntil: store.rateLimitedUntil }, session: { consecutiveErrors: store.consecutiveErrors },
            fromExtPage: false, tabId: senderTabId,
          });
        });

      case "SEARCH_HEALTHY":
        return mutateWatchedX(sender, {}, async (store) => {
          const session = {};
          let authCleared = false;
          if (store.authRequired) { store.authRequired = false; session.authRequired = false; authCleared = true; }
          const inCooldown = store.rateLimitedUntil > Date.now();
          if (!inCooldown && store.consecutiveErrors !== 0) { store.consecutiveErrors = 0; session.consecutiveErrors = 0; }
          if (authCleared) await finalizeMutation(store, { session });
          else if (Object.keys(session).length > 0) await chrome.storage.session.set(session);
          return inCooldown ? { ok: false, reason: "in_cooldown" } : { ok: true };
        });

      case "CLEAR_RATE_LIMIT":
        return mutate(async (store) => {
          if (!fromExtPage && !requireWatchedXTab(sender, store)) return UNAUTH;
          if (!fromExtPage && store.rateLimitedUntil > Date.now()) return { ok: false, reason: "unexpired" };
          if (store.rateLimitedUntil !== 0) {
            store.rateLimitedUntil = 0;
            store.lastHeartbeatAt = Date.now();
            return finalizeMutation(store, {
              local: { rateLimitedUntil: 0 }, session: { lastHeartbeatAt: store.lastHeartbeatAt },
              fromExtPage, tabId: senderTabId,
            });
          }
          const access = await getAccessFlags();
          return fromExtPage ? buildPublicState(store, null, access) : buildTabState(store, senderTabId);
        });

      case "RETRY_NOW": {
        if (!fromExtPage) return UNAUTH;
        const result = await mutate(async (store) => {
          Object.assign(store, { rateLimitedUntil: 0, authRequired: false, consecutiveErrors: 0, lastHeartbeatAt: Date.now() });
          Object.assign(store.sourceState.bluesky, { rateLimitedUntil: 0, consecutiveErrors: 0, lastError: "", nextPollAt: 0 });
          const access = await getAccessFlags();
          if (store.watchedTabId != null && store.settings.sources.x && access.hasXAccess) await safeReloadWatchedTab(store);
          const payload = await finalizeMutation(store, {
            local: { rateLimitedUntil: 0 },
            session: {
              watchedTabId: store.watchedTabId, lastHeartbeatAt: store.lastHeartbeatAt,
              authRequired: false, consecutiveErrors: 0, sourceState: store.sourceState,
            },
            access,
          });
          return { _poll: store.settings.enabled && store.settings.sources.bluesky, payload };
        });
        if (result._poll) pollBluesky(true).catch(() => {});
        return result.payload;
      }

      case "CLEAR_HISTORY":
        if (!fromExtPage) return UNAUTH;
        return mutate((store) => {
          store.history = [];
          store.sessionHits = 0;
          return finalizeMutation(store, { local: { history: [] }, session: { sessionHits: 0 } });
        });

      case "CLEAR_SEEN":
        if (!fromExtPage) return UNAUTH;
        return mutate(async (store) => {
          store.seenCodes = {};
          await chrome.storage.local.set({ seenCodes: {} });
          await broadcastMessage({ type: "SEEN_CLEARED" });
          return finalizeMutation(store, { updateToolbar: false });
        });

      case "TEST_ALERT": {
        if (!fromExtPage) return UNAUTH;
        const store = await loadStore();
        const searchUrl = Lib.buildSearchUrl(store.settings.targetPrefix, store.settings.queryFilter, getTargetOpts(store.settings));
        const [soundOk, notificationOk] = await Promise.all([
          playAlertSound(),
          showMatchNotification({ token: "TEST", url: searchUrl, tweetUrl: "", postUrl: "", source: "x" }, true),
        ]);
        return { ok: soundOk || notificationOk, soundOk, notificationOk };
      }

      default:
        return null;
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));

  return true;
});
