"use strict";

const Lib = globalThis.XLinkRadarLib;
const Sources = globalThis.XLinkRadarSources;
const QR = globalThis.XLinkRadarQR;

const els = Object.fromEntries(
  [
    "app", "openSearchBtn", "openSettingsBtn", "statusText", "statusDetail", "toggleBtn",
    "notice", "noticeText", "stopBtn", "resumeXBtn", "retryNowBtn", "allowBtn",
    "picker", "address", "targetPrefix", "gap", "gapFill", "presetBtn", "presetMenu",
    "filterBar", "addFilterBtn", "filterChip", "filterChipText", "editFilterBtn", "clearFilterBtn",
    "prefixHint", "suggestion", "suggestionText", "useSuggestionBtn", "keepTypedBtn", "prefixError",
    "firstStart", "startBtn", "found", "foundTitle", "clearHistoryBtn", "historyList", "empty",
    "autoOpen", "soundEnabled", "notificationsEnabled", "mainView", "settingsView", "closeSettingsBtn",
    "queryFilter", "queryFilterHint", "queryFilterError", "sourceX", "sourceXHint", "allowXBtn",
    "sourceBluesky", "openInBackground", "pauseAfterAutoOpen", "ignoreQuoted",
    "intervalSec", "intervalHint", "maxAgeSec", "testAlertBtn", "seenText", "clearSeenBtn",
    "qrDialog", "qrCloseBtn", "qrMount", "qrWarning", "qrUrl", "qrCopyBtn",
    "presetTemplate", "rowTemplate", "feedback",
  ].map((id) => [id, document.getElementById(id)])
);

const CHECKBOXES = [
  "autoOpen", "openInBackground", "pauseAfterAutoOpen",
  "soundEnabled", "notificationsEnabled", "ignoreQuoted",
];
const FOUND_SHOWN_MS = 60000;
const X_ORIGINS = ["https://x.com/*", "https://twitter.com/*"];
const BLUESKY_ORIGIN = Sources ? Sources.BLUESKY_ORIGIN : "https://api.bsky.app/*";
const TESTFLIGHT_PREFIX = "https://testflight.apple.com/join/";
const SVG_NS = "http://www.w3.org/2000/svg";
const X_ONLY_OP_RE = /(?:^|[\s(-])(?:filter|from|min_faves|min_retweets|min_replies|to):/i;
const X_DENIED_TEXT = "Not allowed. You can also do it in the extension's permissions.";

const enqueueAction = Lib.createSerialQueue();

let currentState = null;
let hasXAccess = false;
let hasBlueskyAccess = false;
let allowTarget = "";
let feedbackTimer = null;
let qrCopyTimer = null;
let choosingOther = false;
let usingKeyboard = false;
let suggestedPrefix = "";
let lastPollAt = 0;
let cycle = { endsAt: 0, totalSec: 1 };
let shownHistory = "";
let shownPresetMenu = "";
let qrReturnFocus = null;
let qrCurrentUrl = "";

const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const canonicalAliasesKey = (aliases) => (Array.isArray(aliases) ? [...aliases].sort().join(",") : "");
const sayNoAnswer = () => showFeedback("The extension isn't answering. Close this and open it again.", true);
const syncPrefixWidth = () => { els.targetPrefix.parentElement.dataset.value = els.targetPrefix.value || els.targetPrefix.placeholder; };
const setPrefixValue = (value) => { els.targetPrefix.value = value; syncPrefixWidth(); };
const isActiveView = (state) => Boolean(state) && ["watching", "waiting"].includes(viewOf(state));

function describeDuration(seconds) {
  if (seconds % 3600 === 0) return plural(seconds / 3600, "hour");
  if (seconds % 60 === 0) return plural(seconds / 60, "minute");
  return plural(seconds, "second");
}

function hostOfUrl(url) {
  try { return new URL(url).hostname.replace(/^www\./i, "").toLowerCase(); } catch { return ""; }
}

function showFeedback(text, isError = false) {
  els.feedback.textContent = text;
  if (feedbackTimer) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    els.feedback.textContent = "";
  }, Math.max(isError ? 5000 : 2800, text.length * 80));
}

function finishRunOnce(control) {
  control.ariaBusy = null;
  if (![control, document.body].includes(document.activeElement)) return;
  if (!control.disabled && control.checkVisibility()) return;
  const next = !els.settingsView.hidden
    ? els.closeSettingsBtn
    : control === els.clearFilterBtn && els.addFilterBtn.checkVisibility()
      ? els.addFilterBtn
      : els.toggleBtn.checkVisibility()
        ? els.toggleBtn
        : els.startBtn;
  next.focus();
}

// Runs one click at a time without disabling the button (which drops focus).
async function runOnce(button, task) {
  if (button.ariaBusy === "true") return;
  button.ariaBusy = "true";
  try { await task(); } finally { finishRunOnce(button); }
}

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (response) => {
      resolve(chrome.runtime.lastError ? null : response || null);
    });
  });
}

async function sendAndRender(msg, errorText, successText = "") {
  const next = await send(msg);
  if (!next || next.ok === false) {
    showFeedback((next && next.error) || errorText, true);
    return null;
  }
  render(next);
  if (successText) showFeedback(successText);
  return next;
}

const updateSettings = async (patch) =>
  Boolean(await sendAndRender({ type: "UPDATE_SETTINGS", settings: patch }, "Could not save settings."));

function settingsOf(state) {
  const raw = (state && state.settings) || {};
  const src = raw.sources && typeof raw.sources === "object" ? raw.sources : {};
  return {
    ...Lib.DEFAULT_SETTINGS,
    ...raw,
    aliasPrefixes: Array.isArray(raw.aliasPrefixes) ? raw.aliasPrefixes : [],
    queryFilter: typeof raw.queryFilter === "string" ? raw.queryFilter : "",
    sources: { x: src.x !== undefined ? Boolean(src.x) : true, bluesky: Boolean(src.bluesky) },
  };
}

function bskyStateOf(state) {
  const b = state && state.sourceState && state.sourceState.bluesky;
  return b && typeof b === "object"
    ? { lastPollAt: Number(b.lastPollAt) || 0, nextPollAt: Number(b.nextPollAt) || 0, rateLimitedUntil: Number(b.rateLimitedUntil) || 0 }
    : { lastPollAt: 0, nextPollAt: 0, rateLimitedUntil: 0 };
}

function matchingPreset(s) {
  return (
    Lib.PRESETS.find((p) => {
      const pAliases = Array.isArray(p.aliases) ? p.aliases : [];
      return s.targetPrefix === p.prefix && canonicalAliasesKey(s.aliasPrefixes) === canonicalAliasesKey(pAliases);
    }) || null
  );
}

async function checkOriginAccess(origins, fallback) {
  if (!chrome.permissions || typeof chrome.permissions.contains !== "function") return fallback;
  try { return Boolean(await chrome.permissions.contains({ origins })); } catch { return false; }
}

async function refreshPermissions() {
  [hasXAccess, hasBlueskyAccess] = await Promise.all([
    checkOriginAccess(X_ORIGINS, true),
    checkOriginAccess([BLUESKY_ORIGIN], false),
  ]);
}

// Must stay synchronous inside the user-gesture handler before any await.
function requestOriginAccess(control, origins, opts = {}) {
  if (control.ariaBusy === "true") return;
  control.ariaBusy = "true";
  let req;
  try {
    req = chrome.permissions.request({ origins });
  } catch {
    if (opts.onDenied) opts.onDenied();
    if (opts.deniedText) showFeedback(opts.deniedText, true);
    finishRunOnce(control);
    return;
  }
  Promise.resolve(req)
    .then((granted) => Boolean(granted), () => false)
    .then(async (granted) => {
      await refreshPermissions();
      const ok = opts.checkGranted ? Boolean(opts.checkGranted(granted)) : granted;
      if (ok) {
        const res = opts.onGranted ? await opts.onGranted() : (render(currentState), true);
        if (res !== false && opts.grantedText) showFeedback(opts.grantedText);
      } else {
        if (opts.onDenied) opts.onDenied();
        render(currentState);
        if (opts.deniedText) showFeedback(opts.deniedText, true);
      }
    })
    .finally(() => finishRunOnce(control));
}

function computeAvailability(state) {
  const s = settingsOf(state);
  const now = Date.now();
  const bsky = bskyStateOf(state);
  const xEnabled = s.sources.x;
  const bskyEnabled = s.sources.bluesky;
  const authRequired = Boolean(state.authRequired);
  const xRunnable = xEnabled && hasXAccess && state.watchedTabId != null && !authRequired;
  const bskyRunnable = bskyEnabled && hasBlueskyAccess;
  const xWaitUntil = Number(state.rateLimitedUntil) || 0;
  const bskyWaitUntil = bsky.rateLimitedUntil;
  const xLimited = xRunnable && xWaitUntil > now;
  const bskyLimited = bskyRunnable && bskyWaitUntil > now;
  return {
    s, now, bsky, xEnabled, bskyEnabled, authRequired, xRunnable, bskyRunnable,
    xWaitUntil, bskyWaitUntil, xLimited, bskyLimited,
    xHealthy: xRunnable && !xLimited,
    bskyHealthy: bskyRunnable && !bskyLimited,
  };
}

function viewOf(state) {
  const a = computeAvailability(state);
  if (!state.started && !a.s.enabled) return "first";
  if (!a.s.enabled || (!a.xEnabled && !a.bskyEnabled)) return "paused";
  if (a.xEnabled && !hasXAccess && !a.bskyRunnable) return "blocked";
  if (a.xEnabled && a.authRequired && !a.bskyRunnable) return "auth";
  if (!a.xRunnable && !a.bskyRunnable) return "lost";
  if (!a.xHealthy && !a.bskyHealthy) return "waiting";
  return "watching";
}

function prefixProblem(raw) {
  if (Lib.isShortLink(raw)) return "Short links hide the real site, so they can't be watched.";
  return "That isn't the start of a link. Try something like claude.ai/referral/ or example.com/invite/";
}

function resolvePrefixInput(raw, keepAsTyped = false) {
  const cleaned = Lib.normalizeTargetPrefix(raw);
  const fullUrl = `https://${raw.replace(/^https?:\/\//i, "")}`;
  const preset =
    Lib.PRESETS.find((p) => {
      const pAliases = Array.isArray(p.aliases) ? p.aliases : [];
      return (
        Lib.matchTargetUrl(fullUrl, p.prefix, { aliasPrefixes: pAliases }) ||
        (cleaned && (p.prefix.startsWith(cleaned) || pAliases.some((a) => a.startsWith(cleaned))))
      );
    }) || null;
  const normalized = preset ? preset.prefix : cleaned;
  const shorter = preset || keepAsTyped === true ? "" : Lib.withoutCode(raw);
  return { cleaned, preset, normalized, shorter, ready: Boolean(normalized) && !shorter };
}

function suggest(prefix) {
  suggestedPrefix = prefix;
  els.suggestion.hidden = !prefix;
  if (!prefix) return;
  els.prefixHint.hidden = true;
  setText(els.suggestionText, `This seems to include a code, so it would only find that one link. Look for ${prefix} instead?`);
}

function setPrefixError(text) {
  setText(els.prefixError, text);
  els.address.classList.toggle("invalid", Boolean(text));
  els.targetPrefix.setAttribute("aria-invalid", String(Boolean(text)));
}

function setQueryFilterError(text) {
  setText(els.queryFilterError, text);
  els.queryFilter.setAttribute("aria-invalid", String(Boolean(text)));
}

function updateQueryFilterHint(value, s) {
  const usesXOnly = s.sources.bluesky && X_ONLY_OP_RE.test(value || "");
  setText(
    els.queryFilterHint,
    usesXOnly
      ? "Optional. Operators like from:, filter:, to:, and min_faves: only apply on X."
      : "Optional. Applies to X & Bluesky."
  );
}

async function choosePreset(preset) {
  choosingOther = false;
  suggest("");
  setPrefixError("");
  const cur = settingsOf(currentState);
  const wasActive = isActiveView(currentState);
  const patch = { targetPrefix: preset.prefix, aliasPrefixes: Array.isArray(preset.aliases) ? [...preset.aliases] : [] };
  if (cur.targetPrefix !== preset.prefix) patch.queryFilter = "";
  const ok = await updateSettings(patch);
  if (ok) {
    setPrefixValue(preset.prefix);
    showFeedback(wasActive ? `Now watching ${preset.label} links.` : `Set to ${preset.label}. Paused.`);
  }
  return ok;
}

function buildPicker() {
  const options = [...Lib.PRESETS, { id: "other", label: "Another link", prefix: "", subtitle: "Any site prefix" }];
  for (const option of options) {
    const label = document.createElement("label");
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "preset";
    radio.value = option.id;
    const name = document.createElement("span");
    name.textContent = option.label;
    const subtitle = document.createElement("span");
    subtitle.className = "subtitle";
    subtitle.textContent = option.subtitle || option.prefix;
    label.append(radio, name, subtitle);
    radio.addEventListener("change", () => {
      if (option.prefix) return void enqueueAction(() => choosePreset(option));
      choosingOther = true;
      suggest("");
      setPrefixValue("");
      render(currentState);
      if (!usingKeyboard) els.targetPrefix.focus();
    });
    els.picker.append(label);
  }
}

function makeMenuItem(role, label, hint, checked, onClick) {
  const item = els.presetTemplate.content.firstElementChild.cloneNode(true);
  item.setAttribute("role", role);
  if (role === "menuitemradio") item.setAttribute("aria-checked", String(Boolean(checked)));
  else item.removeAttribute("aria-checked");
  item.querySelector(".name").textContent = label;
  item.querySelector(".hint").textContent = hint || "";
  item.addEventListener("click", onClick);
  return item;
}

function renderPresetMenu(s) {
  const activePreset = matchingPreset(s);
  const sig = activePreset ? activePreset.id : "";
  if (sig === shownPresetMenu) return;
  if (!els.presetMenu.hidden && els.presetMenu.contains(document.activeElement)) return;
  shownPresetMenu = sig;

  const sep = document.createElement("div");
  sep.className = "menu-sep";
  sep.setAttribute("role", "separator");

  const nodes = Lib.PRESETS.map((preset) =>
    makeMenuItem("menuitemradio", preset.label, preset.prefix, activePreset && activePreset.id === preset.id, async () => {
      togglePresetMenu(false);
      els.presetBtn.focus();
      await enqueueAction(() => choosePreset(preset));
    })
  );
  nodes.push(
    sep,
    makeMenuItem("menuitem", "Another link\u2026", "", false, () => {
      togglePresetMenu(false);
      els.targetPrefix.focus();
      els.targetPrefix.select();
      showFeedback("Paste the start of the link, without the code at the end.");
    })
  );
  els.presetMenu.replaceChildren(...nodes);
}

function togglePresetMenu(open) {
  if (open && currentState) renderPresetMenu(settingsOf(currentState));
  els.presetMenu.hidden = !open;
  els.presetBtn.setAttribute("aria-expanded", String(open));
  if (!open) return;
  const items = [...els.presetMenu.querySelectorAll("button")];
  if (items.length) (items.find((i) => i.getAttribute("aria-checked") === "true") || items[0]).focus();
}

function showSettings(open, focusTarget = null) {
  els.settingsView.hidden = !open;
  els.mainView.hidden = open;
  if (!open) setQueryFilterError("");
  if (focusTarget) focusTarget.focus();
  else if (usingKeyboard) (open ? els.closeSettingsBtn : els.openSettingsBtn).focus();
}

const openFilterSettings = (selectAll = false) => {
  showSettings(true, els.queryFilter);
  if (selectAll) els.queryFilter.select();
};

// The latest link, if it was found in the last minute and fits the address shown.
function freshToken(state) {
  const item = Array.isArray(state.history) ? state.history[0] : null;
  if (!item || !item.token || Date.now() - item.detectedAt > FOUND_SHOWN_MS) return "";
  const s = settingsOf(state);
  return Lib.matchTargetUrl(item.url, s.targetPrefix, { aliasPrefixes: s.aliasPrefixes }) ? item.token : "";
}

function nextCheckInfo(state, a) {
  const candidates = [];
  if (a.xHealthy) candidates.push({ endsAt: Number(state.nextReloadAt) || 0, intervalSec: a.s.intervalSec });
  if (a.bskyHealthy) candidates.push({ endsAt: a.bsky.nextPollAt || 0, intervalSec: Math.max(a.s.intervalSec, 30) });
  if (!candidates.length) return { endsAt: 0, intervalSec: a.s.intervalSec, sourceLabel: "" };
  const scheduled = candidates.filter((c) => c.endsAt > 0);
  const chosen = scheduled.length ? scheduled.reduce((min, cur) => (cur.endsAt < min.endsAt ? cur : min)) : candidates[0];
  const sourceLabel = a.xHealthy && a.bskyHealthy ? "X + Bluesky" : !a.xEnabled && a.bskyHealthy ? "Bluesky" : "";
  return { ...chosen, sourceLabel };
}

function syncGap(view, endsAt, remainSec, intervalSec, token) {
  els.gapFill.classList.toggle("found-now", Boolean(token));
  setText(els.gapFill, token);
  if (token) return;
  if (cycle.endsAt !== endsAt) cycle = { endsAt, totalSec: Math.max(intervalSec, remainSec, 1) };
  const done = view === "watching" && endsAt > 0 ? 1 - remainSec / cycle.totalSec : 0;
  els.gapFill.style.width = `${Math.max(0, Math.min(100, Math.round(done * 100)))}%`;
}

function buildStatusModel(state, view, a, nextInfo, checkSec, waitSec) {
  const armed = view === "watching" && a.s.pauseAfterAutoOpen && a.s.autoOpen ? " \u00b7 stops after 1" : "";
  const checkText = checkSec > 0 ? `Next check in ${checkSec}s` : "Checking now";
  const fmtRem = (until) => Lib.formatCountdownShort(Math.ceil((until - a.now) / 1000));

  if (view === "first") return { title: "Choose a link to look for" };
  if (view === "paused") {
    if (!a.xEnabled && !a.bskyEnabled) {
      return { title: "Paused", detail: "Turn on a source in Settings", toggleLabel: "Open Settings", toggleGo: false };
    }
    return { title: "Paused", detail: state.lastAutoPausedToken ? `Paused after opening ${state.lastAutoPausedToken}.` : "" };
  }
  if (view === "blocked") {
    return {
      title: "No access to X",
      noticeText: "Your browser only lets this run on X when you click the icon, so it stops at each reload.",
      showStop: true,
      allowTarget: "x",
    };
  }
  if (view === "auth") {
    return {
      title: "Sign in to X",
      noticeText: "Your X tab needs to be signed in before it can watch search.",
      showStop: true,
      resumeXLabel: "Open X tab",
    };
  }
  if (view === "lost") {
    return !a.xEnabled && a.bskyEnabled && !hasBlueskyAccess
      ? { title: "Not watching", noticeText: "Bluesky access is turned off. Turn it back on to keep watching.", showStop: true, allowTarget: "bluesky" }
      : { title: "Not watching", noticeText: "The X tab left the search page. Check you're signed in to X, then resume.", showStop: true };
  }
  if (view === "waiting") {
    const both = a.xRunnable && a.bskyRunnable;
    return {
      title: both ? "Waiting" : a.bskyRunnable ? "Waiting for Bluesky" : "Waiting for X",
      detail: `Watching again in ${Lib.formatCountdownShort(waitSec)}`,
      noticeText: both ? "Both sources asked to slow down." : a.bskyRunnable ? "Bluesky limits how often you can search." : "X limits how often you can search.",
      showRetry: true,
    };
  }
  if (a.xEnabled && !a.xHealthy && a.bskyHealthy) {
    const notice = !hasXAccess
      ? { noticeText: "X access needed \u2014 still checking Bluesky.", allowTarget: "x" }
      : a.authRequired
        ? { noticeText: "Sign in to X \u2014 still checking Bluesky.", resumeXLabel: "Open X tab" }
        : state.watchedTabId == null
          ? { noticeText: "X tab stopped \u2014 still checking Bluesky.", resumeXLabel: "Resume" }
          : { noticeText: `X is waiting (${fmtRem(a.xWaitUntil)}) \u2014 still checking Bluesky.`, showRetry: true };
    return { title: "Watching Bluesky", detail: `${checkText}${armed}`, ...notice };
  }
  if (a.bskyEnabled && !a.bskyHealthy && a.xHealthy) {
    const notice = !hasBlueskyAccess
      ? { noticeText: "Bluesky access needed \u2014 still checking X.", allowTarget: "bluesky" }
      : { noticeText: `Bluesky is waiting (${fmtRem(a.bskyWaitUntil)}) \u2014 still checking X.`, showRetry: true };
    return { title: "Watching X", detail: `${checkText}${armed}`, ...notice };
  }
  return {
    title: "Watching",
    detail: nextInfo.sourceLabel ? `${nextInfo.sourceLabel} \u00b7 ${checkText.toLowerCase()}${armed}` : `${checkText}${armed}`,
  };
}

function syncStatus(state) {
  const a = computeAvailability(state);
  const view = viewOf(state);
  const running = view === "watching" || view === "waiting";
  els.app.dataset.state = view;
  els.app.toggleAttribute("data-awake", running);

  const nextInfo = nextCheckInfo(state, a);
  const checkSec = nextInfo.endsAt > 0 ? Math.max(0, Math.ceil((nextInfo.endsAt - a.now) / 1000)) : 0;
  const activeWaits = [a.xLimited && a.xWaitUntil, a.bskyLimited && a.bskyWaitUntil].filter(Boolean);
  const waitEndsAt = activeWaits.length ? Math.min(...activeWaits) : 0;
  const waitSec = waitEndsAt > 0 ? Math.max(0, Math.ceil((waitEndsAt - a.now) / 1000)) : 0;

  const model = buildStatusModel(state, view, a, nextInfo, checkSec, waitSec);
  const detail = model.detail || "";
  const noticeText = model.noticeText || "";
  allowTarget = model.allowTarget || "";

  setText(els.statusText, model.title);
  setText(els.statusDetail, detail);
  els.statusDetail.hidden = !detail;

  setText(els.toggleBtn, model.toggleLabel ?? (running ? "Pause" : view === "lost" ? "Resume" : "Start watching"));
  els.toggleBtn.classList.toggle("go", model.toggleGo ?? !running);
  els.toggleBtn.hidden = view === "first" || view === "blocked" || view === "auth";

  els.openSearchBtn.hidden = view === "first" || view === "blocked" || view === "lost" || !a.xEnabled || !hasXAccess;
  els.notice.hidden = !noticeText;
  setText(els.noticeText, noticeText);
  els.stopBtn.hidden = !model.showStop;
  els.resumeXBtn.hidden = !model.resumeXLabel;
  if (model.resumeXLabel) setText(els.resumeXBtn, model.resumeXLabel);
  els.retryNowBtn.hidden = !model.showRetry;
  els.allowBtn.hidden = !allowTarget;

  syncGap(view, nextInfo.endsAt, checkSec, nextInfo.intervalSec, running ? freshToken(state) : "");
  return { view, nextEndsAt: nextInfo.endsAt, waitEndsAt };
}

function describeAge(item) {
  if (item.ageUnknown) return { text: "Time unknown", ts: null };
  const ts = Number.isFinite(item.publishedAt) ? item.publishedAt : item.detectedAt;
  return { text: Lib.formatAge(ts), ts };
}

function formatAuthor(item) {
  if (!item.author) return "Unknown author";
  return item.source === "bluesky" || item.author.startsWith("@") ? item.author : `@${item.author}`;
}

function siteLabelForItem(item, s) {
  const itemHost = hostOfUrl(item.url);
  if (!itemHost) return "";
  const spec = Lib.parseTargetSpec(s.targetPrefix, { aliasPrefixes: s.aliasPrefixes });
  return !spec || !spec.hosts.includes(itemHost) ? itemHost : "";
}

function sourceLabelForItem(item, s) {
  const multiSource = s.sources.x && s.sources.bluesky;
  if (item.source === "bluesky") {
    const author = typeof item.author === "string" ? item.author.toLowerCase() : "";
    return author.endsWith(".bsky.social") ? "" : multiSource || s.sources.x ? "bsky" : "";
  }
  return multiSource ? "X" : "";
}

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function resetQrCopyButton() {
  if (qrCopyTimer) {
    clearTimeout(qrCopyTimer);
    qrCopyTimer = null;
  }
  setText(els.qrCopyBtn, "Copy link");
}

function openQrDialog(item, triggerBtn) {
  if (!Lib.isSafeHttpsUrl(item.url)) return showFeedback("Cannot make a QR code for this link.", true);
  const name = item.token || "link";
  qrReturnFocus = triggerBtn;
  qrCurrentUrl = item.url;
  resetQrCopyButton();
  els.qrMount.replaceChildren();

  const matrix = QR && typeof QR.encodeQrMatrix === "function" ? QR.encodeQrMatrix(item.url) : null;
  const pathInfo = matrix && typeof QR.buildQrSvgPath === "function" ? QR.buildQrSvgPath(matrix, 4) : null;

  if (!pathInfo) {
    const fallback = document.createElement("p");
    fallback.className = "qr-fallback";
    fallback.textContent = "Link is too long for a QR code.";
    els.qrMount.append(fallback);
  } else {
    const sz = pathInfo.viewBoxSize;
    const svg = svgEl("svg", {
      class: "qr-code", viewBox: `0 0 ${sz} ${sz}`, width: 168, height: 168,
      "shape-rendering": "crispEdges", role: "img", "aria-label": `QR code for ${name}`,
    });
    svg.append(svgEl("rect", { width: sz, height: sz, fill: "#ffffff" }), svgEl("path", { d: pathInfo.pathData, fill: "#000000" }));
    els.qrMount.append(svg);
  }

  let isPunycode = false;
  try { isPunycode = new URL(item.url).hostname.toLowerCase().split(".").some((l) => l.startsWith("xn--")); } catch {}
  els.qrWarning.hidden = !isPunycode;
  els.qrUrl.textContent = item.url;

  if (!els.qrDialog.open) els.qrDialog.showModal();
  (usingKeyboard ? els.qrCloseBtn : els.qrDialog).focus();
}

function buildRow(item, s) {
  const row = els.rowTemplate.content.firstElementChild.cloneNode(true);
  const get = (sel) => row.querySelector(sel);
  const name = item.token || "link";
  row.dataset.key = item.key || item.url;
  row.classList.toggle("new", !item.opened);

  const code = get(".code");
  code.href = item.url;
  code.textContent = name;
  code.title = item.url;
  const open = get(".open");
  open.href = item.url;
  open.setAttribute("aria-label", `Open ${name}`);
  if (!item.opened) code.tabIndex = -1;

  for (const link of [code, open]) {
    link.addEventListener("click", (event) => {
      if (event.button !== 0) return;
      const plainClick = !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
      if (settingsOf(currentState).openInBackground && plainClick) {
        event.preventDefault();
        const hadFocus = document.activeElement === link;
        send({ type: "OPEN_LINK", url: item.url, background: true, key: item.key }).then((res) => {
          if (!res || res.ok === false) return showFeedback("Could not open the link.", true);
          if (!item.opened) {
            item.opened = true;
            row.classList.remove("new");
            code.tabIndex = 0;
            if (hadFocus) code.focus();
          }
          showFeedback("Opened in background.");
          send({ type: "GET_STATE" }).then(render);
        });
        return;
      }
      if (!item.opened) send({ type: "MARK_OPENED", key: item.key });
    });
    link.addEventListener("auxclick", (event) => {
      if (event.button === 1 && !item.opened) send({ type: "MARK_OPENED", key: item.key });
    });
  }

  const siteText = siteLabelForItem(item, s);
  const site = get(".site");
  site.hidden = !siteText;
  site.textContent = siteText;

  get(".author").textContent = formatAuthor(item);

  const srcText = sourceLabelForItem(item, s);
  const src = get(".src");
  src.hidden = !srcText;
  src.textContent = srcText;

  const age = describeAge(item);
  const ageEl = get(".age");
  ageEl.textContent = age.text;
  if (age.ts) ageEl.dataset.ts = String(age.ts);
  else if (!item.opened) ageEl.title = "Not opened automatically, it could be an old post.";

  const snippetText = typeof item.snippet === "string" ? item.snippet.trim() : "";
  const snippet = get(".snippet");
  snippet.hidden = !snippetText;
  snippet.textContent = snippetText;
  if (snippetText) snippet.title = snippetText;

  const qr = get(".qr");
  const isTestFlight = item.url.startsWith(TESTFLIGHT_PREFIX);
  qr.hidden = !isTestFlight;
  if (isTestFlight) {
    qr.setAttribute("aria-label", `QR code for ${name}`);
    qr.addEventListener("click", () => openQrDialog(item, qr));
  }

  const copy = get(".copy");
  copy.setAttribute("aria-label", `Copy ${name}`);
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(item.url);
      showFeedback("Link copied.");
    } catch {
      showFeedback("Could not copy the link.", true);
    }
  });

  const post = get(".post");
  const postUrl = item.postUrl || item.tweetUrl;
  if (Lib.isSafeHttpsUrl(postUrl)) {
    post.href = postUrl;
    post.setAttribute("aria-label", `See post for ${name}`);
  } else {
    post.classList.add("ghost");
    post.setAttribute("aria-hidden", "true");
    post.tabIndex = -1;
  }
  return row;
}

function captureHistoryFocus() {
  const active = document.activeElement;
  if (!active || !els.historyList.contains(active)) return null;
  const row = active.closest(".row");
  const selector = row && row.dataset.key && [".open", ".code", ".qr", ".copy", ".post"].find((s) => active.matches(s));
  return selector ? { key: row.dataset.key, selector } : null;
}

function restoreHistoryFocus(saved) {
  if (!saved) return;
  for (const row of els.historyList.children) {
    if (row.dataset.key !== saved.key) continue;
    const primary = row.querySelector(saved.selector);
    const target = primary && primary.checkVisibility() ? primary : row.querySelector(".code, .open, .copy");
    if (target) target.focus();
    return;
  }
}

function renderHistory(state, view) {
  const s = settingsOf(state);
  const list = (Array.isArray(state.history) ? state.history : []).filter((it) => it && Lib.isSafeHttpsUrl(it.url));
  els.found.hidden = list.length === 0;
  els.empty.hidden = list.length > 0 || view === "first";
  setText(els.foundTitle, `${plural(list.length, "link")} found`);
  setText(els.empty, s.maxAgeSec > 0 ? `No links yet. Posts older than ${describeDuration(s.maxAgeSec)} are skipped.` : "No links yet.");

  const signature = JSON.stringify([
    s.targetPrefix, canonicalAliasesKey(s.aliasPrefixes), s.sources.x, s.sources.bluesky,
    list.map((it) => [it.key, it.url, it.opened, it.snippet || "", it.source || "x"]),
  ]);
  if (signature === shownHistory) return;
  shownHistory = signature;
  const savedFocus = captureHistoryFocus();
  els.historyList.replaceChildren(...list.map((item) => buildRow(item, s)));
  restoreHistoryFocus(savedFocus);
}

function render(state) {
  if (!state || typeof state !== "object" || !state.settings) return;
  currentState = state;
  const s = settingsOf(state);
  const { view } = syncStatus(state);
  const first = view === "first";

  els.picker.hidden = !first;
  els.firstStart.hidden = !first;
  const preset = Lib.PRESETS.find((p) => p.prefix === s.targetPrefix);
  const showOther = choosingOther || !preset;
  els.address.hidden = first && !showOther;
  els.prefixHint.hidden = !first || !showOther || Boolean(els.prefixError.textContent || suggestedPrefix);
  if (first) {
    const chosen = showOther ? "other" : preset.id;
    for (const radio of els.picker.querySelectorAll("input")) radio.checked = radio.value === chosen;
  }

  renderPresetMenu(s);

  els.filterBar.hidden = first;
  if (!first) {
    const hasFilter = Boolean(s.queryFilter);
    els.addFilterBtn.hidden = hasFilter;
    els.filterChip.hidden = !hasFilter;
    if (hasFilter) {
      setText(els.filterChipText, `Filter: ${s.queryFilter}`);
      els.filterChipText.title = s.queryFilter;
    }
  }

  const editing = document.activeElement === els.targetPrefix || els.prefixError.textContent || suggestedPrefix || (first && choosingOther);
  if (!editing) setPrefixValue(s.targetPrefix);

  if (document.activeElement !== els.queryFilter && !els.queryFilterError.textContent) els.queryFilter.value = s.queryFilter;
  updateQueryFilterHint(document.activeElement === els.queryFilter ? els.queryFilter.value : s.queryFilter, s);

  els.sourceX.checked = s.sources.x;
  els.sourceBluesky.checked = s.sources.bluesky;
  els.allowXBtn.hidden = hasXAccess;
  setText(els.sourceXHint, hasXAccess ? "Needs an X tab open" : "Browser permission needed");
  setText(els.intervalHint, s.sources.bluesky ? "20 to 120 \u00b7 Bluesky min 30s" : "20 to 120");

  if (document.activeElement !== els.intervalSec) els.intervalSec.value = String(s.intervalSec);
  if (document.activeElement !== els.maxAgeSec) els.maxAgeSec.value = String(s.maxAgeSec);
  for (const key of CHECKBOXES) els[key].checked = s[key];
  els.autoOpen.parentElement.title = s.openInBackground ? "Open the link in a background tab" : "Open the link in a new tab";

  const seen = Number(state.seenCount) || 0;
  setText(els.seenText, seen > 0 ? `${plural(seen, "link")} already seen` : "No links seen yet");
  els.clearSeenBtn.disabled = seen === 0;

  renderHistory(state, view);
}

async function commitTargetPrefixUnlocked(keepAsTyped = false) {
  const raw = els.targetPrefix.value.trim();
  const { cleaned, preset, normalized, shorter } = resolvePrefixInput(raw, keepAsTyped);
  suggest(shorter);
  if (shorter) {
    els.keepTypedBtn.hidden = !cleaned;
    return false;
  }
  if (!normalized) {
    if (currentState && currentState.settings.enabled) {
      setPrefixValue(currentState.settings.targetPrefix);
      showFeedback(prefixProblem(raw), true);
    } else {
      setPrefixError(prefixProblem(raw));
      els.prefixHint.hidden = true;
    }
    return false;
  }
  setPrefixError("");
  if (preset) choosingOther = false;
  setPrefixValue(normalized);
  const cur = settingsOf(currentState);
  const nextAliases = preset && Array.isArray(preset.aliases) ? [...preset.aliases] : [];
  const changed = cur.targetPrefix !== normalized || canonicalAliasesKey(cur.aliasPrefixes) !== canonicalAliasesKey(nextAliases);
  const wasActive = isActiveView(currentState);
  const ok = await updateSettings({ targetPrefix: normalized, aliasPrefixes: nextAliases });
  if (ok && changed) showFeedback(wasActive ? "Updated. Watching new link." : "Saved. Paused.");
  return ok;
}

const commitTargetPrefix = (keepAsTyped = false) => enqueueAction(() => commitTargetPrefixUnlocked(keepAsTyped));

async function toggleWatchingUnlocked(forceEnable = null) {
  if (!currentState) return sayNoAnswer();
  const s = settingsOf(currentState);
  const running = isActiveView(currentState);
  const nextEnabled = typeof forceEnable === "boolean" ? forceEnable : !running;
  if (nextEnabled && !s.sources.x && !s.sources.bluesky) return showSettings(true, els.sourceX);
  if (nextEnabled && !els.address.hidden && els.targetPrefix.value.trim() !== s.targetPrefix) {
    if (!(await commitTargetPrefixUnlocked())) return;
  }
  const next = await send({ type: "TOGGLE_ENABLED", enabled: nextEnabled });
  if (!next || next.ok === false) {
    const err =
      next && next.reason === "permission_required"
        ? "Allow source access first."
        : next && next.reason === "no_access"
          ? "Allow X access first, or turn off X in Settings."
          : nextEnabled ? "Could not start." : "Could not pause.";
    return showFeedback(err, true);
  }
  render(next);
}

function onStartOrToggleClick(button) {
  if (button.ariaBusy === "true") return;
  if (!currentState) return sayNoAnswer();
  const s = settingsOf(currentState);
  const running = isActiveView(currentState);
  if (!running && !s.sources.x && !s.sources.bluesky) return showSettings(true, els.sourceX);
  // Firefox MV3 first-run & paused start: request X permission synchronously before any await.
  if (!running && s.sources.x && !hasXAccess) {
    const typed = els.targetPrefix.value.trim();
    if (!els.address.hidden && typed !== s.targetPrefix && !resolvePrefixInput(typed).ready) {
      return void runOnce(button, () => commitTargetPrefix());
    }
    return requestOriginAccess(button, X_ORIGINS, {
      checkGranted: () => hasXAccess,
      deniedText: X_DENIED_TEXT,
      onGranted: () => enqueueAction(() => toggleWatchingUnlocked(true)),
    });
  }
  runOnce(button, () => enqueueAction(() => toggleWatchingUnlocked()));
}

function setSourceSetting(key, wantsOn, checkbox) {
  if (!currentState) {
    checkbox.checked = !wantsOn;
    return sayNoAnswer();
  }
  const cur = settingsOf(currentState);
  const nextSources = { ...cur.sources, [key]: wantsOn };
  const turningOffLast = !nextSources.x && !nextSources.bluesky;
  const patch = turningOffLast && currentState.settings.enabled ? { sources: nextSources, enabled: false } : { sources: nextSources };
  updateSettings(patch).then((ok) => {
    if (!ok) return void (checkbox.checked = cur.sources[key]);
    if (turningOffLast) showFeedback("Paused \u2014 no sources turned on.");
    else if (key === "x") showFeedback(wantsOn ? "X turned on." : "X turned off. Using Bluesky only.");
    else showFeedback("Bluesky turned off.");
  });
}

function bindMainControls() {
  for (const button of [els.toggleBtn, els.startBtn]) button.addEventListener("click", () => onStartOrToggleClick(button));
  els.stopBtn.addEventListener("click", () =>
    runOnce(els.stopBtn, () => sendAndRender({ type: "TOGGLE_ENABLED", enabled: false }, "Could not pause."))
  );
  els.resumeXBtn.addEventListener("click", () =>
    runOnce(els.resumeXBtn, () => sendAndRender({ type: "OPEN_OR_FOCUS_SEARCH", enable: true }, "Could not open X search."))
  );
  els.openSearchBtn.addEventListener("click", () =>
    runOnce(els.openSearchBtn, () => sendAndRender({ type: "OPEN_OR_FOCUS_SEARCH", enable: false }, "Could not open X search."))
  );
  els.retryNowBtn.addEventListener("click", () =>
    runOnce(els.retryNowBtn, () => sendAndRender({ type: "RETRY_NOW" }, "Could not retry.", "Checking again now."))
  );
  els.allowBtn.addEventListener("click", () => {
    if (allowTarget === "bluesky") {
      return requestOriginAccess(els.allowBtn, [BLUESKY_ORIGIN], {
        checkGranted: (g) => g && hasBlueskyAccess,
        grantedText: "Bluesky access allowed.",
        deniedText: "Bluesky permission wasn't granted.",
        onGranted: async () => {
          const msg = currentState && settingsOf(currentState).enabled ? { type: "TOGGLE_ENABLED", enabled: true } : { type: "GET_STATE" };
          const next = await send(msg);
          render(next && next.ok !== false ? next : currentState);
        },
      });
    }
    requestOriginAccess(els.allowBtn, X_ORIGINS, {
      checkGranted: () => hasXAccess,
      grantedText: "Access allowed.",
      deniedText: X_DENIED_TEXT,
      onGranted: async () => {
        const next = await send({ type: "TOGGLE_ENABLED", enabled: true });
        render(next && next.ok !== false ? next : currentState);
      },
    });
  });

  document.addEventListener("pointerdown", () => (usingKeyboard = false), true);
  document.addEventListener(
    "keydown",
    (event) => {
      usingKeyboard = true;
      if (event.key === "Escape" && !els.qrDialog.open && !els.settingsView.hidden) {
        event.preventDefault();
        showSettings(false);
      }
    },
    true
  );
}

function bindAddressAndMenu() {
  els.presetBtn.addEventListener("click", () => togglePresetMenu(els.presetMenu.hidden));
  els.presetBtn.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    togglePresetMenu(true);
  });
  els.presetMenu.addEventListener("keydown", (event) => {
    const items = [...els.presetMenu.querySelectorAll("button")];
    if (!items.length) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) {
      event.preventDefault();
      items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      items.at(event.key === "Home" ? 0 : -1).focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      togglePresetMenu(false);
      els.presetBtn.focus();
    }
  });
  for (const ev of ["focusin", "mousedown"]) {
    document.addEventListener(ev, (event) => {
      if (!els.address.contains(event.target)) togglePresetMenu(false);
    });
  }
  els.address.addEventListener("mousedown", (event) => {
    if (document.activeElement === els.targetPrefix || event.target.closest("button")) return;
    event.preventDefault();
    els.targetPrefix.focus();
    els.targetPrefix.select();
  });
  els.targetPrefix.addEventListener("input", () => {
    setPrefixError("");
    suggest("");
    els.prefixHint.hidden = els.app.dataset.state !== "first";
    syncPrefixWidth();
  });
  els.targetPrefix.addEventListener("change", () => commitTargetPrefix());
  els.targetPrefix.addEventListener("blur", () => {
    if (currentState && currentState.settings.enabled && !els.targetPrefix.value.trim()) {
      setPrefixValue(currentState.settings.targetPrefix);
    }
  });
  els.targetPrefix.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); els.targetPrefix.blur(); }
  });
  els.useSuggestionBtn.addEventListener("click", () =>
    runOnce(els.useSuggestionBtn, async () => { setPrefixValue(suggestedPrefix); await commitTargetPrefix(true); })
  );
  els.keepTypedBtn.addEventListener("click", () => runOnce(els.keepTypedBtn, () => commitTargetPrefix(true)));
}

function bindFilterControls() {
  els.addFilterBtn.addEventListener("click", () => openFilterSettings(false));
  els.editFilterBtn.addEventListener("click", () => openFilterSettings(true));
  els.clearFilterBtn.addEventListener("click", () =>
    runOnce(els.clearFilterBtn, async () => { if (await updateSettings({ queryFilter: "" })) showFeedback("Filter cleared."); })
  );
  els.queryFilter.addEventListener("input", () => {
    setQueryFilterError("");
    if (currentState) updateQueryFilterHint(els.queryFilter.value, settingsOf(currentState));
  });
  els.queryFilter.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); els.queryFilter.blur(); }
  });
  els.queryFilter.addEventListener("change", async () => {
    const raw = els.queryFilter.value.trim();
    if (raw) {
      const check = Lib.validateQueryFilter(raw);
      if (!check.ok) return setQueryFilterError(check.error || "Invalid filter.");
    }
    const next = await send({ type: "UPDATE_SETTINGS", settings: { queryFilter: raw } });
    if (!next || next.ok === false) return setQueryFilterError((next && next.error) || "Could not save filter.");
    setQueryFilterError("");
    render(next);
    const saved = settingsOf(next).queryFilter;
    els.queryFilter.value = saved;
    showFeedback(saved ? "Filter saved." : "Filter cleared.");
  });
}

function bindSettingsControls() {
  els.openSettingsBtn.addEventListener("click", () => showSettings(true));
  els.closeSettingsBtn.addEventListener("click", () => showSettings(false));
  els.allowXBtn.addEventListener("click", () =>
    requestOriginAccess(els.allowXBtn, X_ORIGINS, {
      checkGranted: () => hasXAccess,
      grantedText: "Access allowed.",
      deniedText: X_DENIED_TEXT,
      onGranted: async () => {
        const s = settingsOf(currentState);
        if (currentState && s.enabled && s.sources.x && currentState.watchedTabId == null) {
          const next = await send({ type: "OPEN_OR_FOCUS_SEARCH", enable: true });
          render(next && next.ok !== false ? next : currentState);
        } else {
          render(currentState);
        }
      },
    })
  );
  els.sourceX.addEventListener("change", () => setSourceSetting("x", els.sourceX.checked, els.sourceX));
  els.sourceBluesky.addEventListener("change", () => {
    const wantsOn = els.sourceBluesky.checked;
    if (!wantsOn) return setSourceSetting("bluesky", false, els.sourceBluesky);
    if (!currentState) { els.sourceBluesky.checked = false; return sayNoAnswer(); }
    requestOriginAccess(els.sourceBluesky, [BLUESKY_ORIGIN], {
      checkGranted: (g) => g && hasBlueskyAccess,
      grantedText: "Bluesky turned on. No X tab needed.",
      deniedText: "Bluesky permission wasn't granted.",
      onDenied: () => { els.sourceBluesky.checked = false; },
      onGranted: async () => {
        const ok = await updateSettings({ sources: { ...settingsOf(currentState).sources, bluesky: true } });
        if (!ok) { els.sourceBluesky.checked = false; render(currentState); }
        return ok;
      },
    });
  });

  for (const [key, fmt] of [["intervalSec", (v) => `Checking every ${v} seconds.`], ["maxAgeSec", () => "Saved."]]) {
    els[key].addEventListener("change", async () => {
      const raw = els[key].value.trim();
      if (raw === "") {
        if (currentState && currentState.settings) els[key].value = String(currentState.settings[key]);
        return;
      }
      if (!(await updateSettings({ [key]: Number(raw) }))) return;
      els[key].value = String(currentState.settings[key]);
      showFeedback(fmt(els[key].value));
    });
  }
  for (const key of CHECKBOXES) {
    els[key].addEventListener("change", async () => {
      const checked = els[key].checked;
      if (!(await updateSettings({ [key]: checked }))) els[key].checked = !checked;
    });
  }
  els.testAlertBtn.addEventListener("click", () =>
    runOnce(els.testAlertBtn, async () => {
      const res = await send({ type: "TEST_ALERT" });
      if (!res || (!res.soundOk && !res.notificationOk)) showFeedback("The alert failed. Check the browser's permissions.", true);
      else if (res.soundOk && res.notificationOk) showFeedback("Sent. Nothing on screen? Check Do Not Disturb and browser notifications.");
      else if (res.soundOk) showFeedback("Sound played, but notifications are blocked.", true);
      else showFeedback("Notification sent, but the sound could not play.", true);
    })
  );
  els.clearSeenBtn.addEventListener("click", () =>
    runOnce(els.clearSeenBtn, () => sendAndRender({ type: "CLEAR_SEEN" }, "Could not clear seen links.", "Done. Links already seen can come up again."))
  );
  els.clearHistoryBtn.addEventListener("click", () =>
    runOnce(els.clearHistoryBtn, () => sendAndRender({ type: "CLEAR_HISTORY" }, "Could not clear the list.", "List cleared."))
  );
}

function bindQrDialog() {
  els.qrCloseBtn.addEventListener("click", () => els.qrDialog.close());
  els.qrDialog.addEventListener("click", (event) => { if (event.target === els.qrDialog) els.qrDialog.close(); });
  els.qrDialog.addEventListener("close", () => {
    els.qrMount.replaceChildren();
    qrCurrentUrl = "";
    resetQrCopyButton();
    const target = qrReturnFocus;
    qrReturnFocus = null;
    if (target && target.isConnected && target.checkVisibility()) target.focus();
    else if (els.historyList.checkVisibility() && els.historyList.firstElementChild) {
      (els.historyList.querySelector(".qr:not([hidden]), .open, .code") || els.toggleBtn).focus();
    } else if (els.toggleBtn.checkVisibility()) els.toggleBtn.focus();
  });
  els.qrCopyBtn.addEventListener("click", async () => {
    if (!qrCurrentUrl) return;
    let label = "Copied";
    try { await navigator.clipboard.writeText(qrCurrentUrl); } catch { label = "Copy failed"; }
    setText(els.qrCopyBtn, label);
    if (qrCopyTimer) clearTimeout(qrCopyTimer);
    qrCopyTimer = setTimeout(() => { qrCopyTimer = null; setText(els.qrCopyBtn, "Copy link"); }, 2000);
  });
}

function bindRuntimeMessages() {
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (!sender || sender.id !== chrome.runtime.id || sender.tab) return;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "STATE_UPDATED" && msg.state) render(msg.state);
    else if (msg.type === "NEW_MATCH") send({ type: "GET_STATE" }).then(render);
  });
}

async function init() {
  buildPicker();
  bindMainControls();
  bindAddressAndMenu();
  bindFilterControls();
  bindSettingsControls();
  bindQrDialog();
  bindRuntimeMessages();

  for (const event of [chrome.permissions.onAdded, chrome.permissions.onRemoved]) {
    event.addListener(async () => { await refreshPermissions(); render(currentState); });
  }
  await refreshPermissions();
  render(await send({ type: "GET_STATE" }));
  if (!currentState) sayNoAnswer();

  let tick = 0;
  setInterval(() => {
    tick += 1;
    if (!currentState) return;
    const { view, nextEndsAt, waitEndsAt } = syncStatus(currentState);
    const now = Date.now();
    const deadline = view === "waiting" ? waitEndsAt : nextEndsAt;
    const pollMs = deadline > 0 && now >= deadline ? 1500 : 5000;
    if ((view === "watching" || view === "waiting") && now - lastPollAt > pollMs) {
      lastPollAt = now;
      send({ type: "GET_STATE" }).then(render);
    }
    if (tick % 5 === 0) {
      for (const el of els.historyList.querySelectorAll("[data-ts]")) {
        setText(el, Lib.formatAge(Number(el.dataset.ts)));
      }
    }
  }, 1000);
}

init();
