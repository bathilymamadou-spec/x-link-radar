"use strict";

const Lib = globalThis.XLinkRadarLib;
const Sources = globalThis.XLinkRadarSources;
const QR = globalThis.XLinkRadarQR;

const els = Object.fromEntries(
  [
    "app",
    "openSearchBtn",
    "openSettingsBtn",
    "statusText",
    "statusDetail",
    "toggleBtn",
    "notice",
    "noticeText",
    "stopBtn",
    "resumeXBtn",
    "retryNowBtn",
    "allowBtn",
    "picker",
    "address",
    "targetPrefix",
    "gap",
    "gapFill",
    "presetBtn",
    "presetMenu",
    "filterChip",
    "filterChipText",
    "editFilterBtn",
    "clearFilterBtn",
    "prefixHint",
    "suggestion",
    "suggestionText",
    "useSuggestionBtn",
    "keepTypedBtn",
    "saveRadarForm",
    "saveRadarName",
    "saveRadarSubmitBtn",
    "saveRadarCancelBtn",
    "saveRadarError",
    "prefixError",
    "firstStart",
    "startBtn",
    "found",
    "foundTitle",
    "clearHistoryBtn",
    "historyList",
    "empty",
    "autoOpen",
    "soundEnabled",
    "notificationsEnabled",
    "mainView",
    "settingsView",
    "closeSettingsBtn",
    "queryFilter",
    "queryFilterHint",
    "queryFilterError",
    "sourceX",
    "sourceXHint",
    "allowXBtn",
    "sourceBluesky",
    "openInBackground",
    "pauseAfterAutoOpen",
    "ignoreQuoted",
    "intervalSec",
    "intervalHint",
    "maxAgeSec",
    "savedRadarsList",
    "savedRadarsEmpty",
    "testAlertBtn",
    "seenText",
    "clearSeenBtn",
    "qrDialog",
    "qrCloseBtn",
    "qrMount",
    "qrWarning",
    "qrUrl",
    "qrCopyBtn",
    "presetTemplate",
    "rowTemplate",
    "savedRadarTemplate",
    "feedback",
    "feedbackText",
    "feedbackUndoBtn",
  ].map((id) => [id, document.getElementById(id)])
);

const CHECKBOXES = [
  "autoOpen",
  "openInBackground",
  "pauseAfterAutoOpen",
  "soundEnabled",
  "notificationsEnabled",
  "ignoreQuoted",
];
const FOUND_SHOWN_MS = 60000;
const X_ORIGINS = ["https://x.com/*", "https://twitter.com/*"];
const BLUESKY_ORIGIN = Sources ? Sources.BLUESKY_ORIGIN : "https://api.bsky.app/*";
const SVG_NS = "http://www.w3.org/2000/svg";
const X_ONLY_OP_RE = /(?:^|[\s(-])(?:filter|from|min_faves|min_retweets|min_replies|to):/i;

const enqueueAction = Lib.createSerialQueue();

let currentState = null;
let hasXAccess = false;
let hasBlueskyAccess = false;
let feedbackTimer = null;
let feedbackUndoAction = null;
let choosingOther = false;
let usingKeyboard = false;
let suggestedPrefix = "";
let lastPollAt = 0;
let cycle = { endsAt: 0, totalSec: 1 };
let shownHistory = "";
let shownPresetMenu = "";
let shownSavedRadars = "";
let qrReturnFocus = null;
let qrCurrentUrl = "";

function showFeedback(text, isError = false, undoAction = null) {
  els.feedbackText.textContent = text;
  feedbackUndoAction = typeof undoAction === "function" ? undoAction : null;
  els.feedbackUndoBtn.hidden = !feedbackUndoAction;
  if (feedbackTimer) clearTimeout(feedbackTimer);
  const minMs = feedbackUndoAction ? 5500 : isError ? 5000 : 2800;
  feedbackTimer = setTimeout(() => {
    els.feedbackText.textContent = "";
    feedbackUndoAction = null;
    els.feedbackUndoBtn.hidden = true;
  }, Math.max(minMs, text.length * 80));
}

function finishRunOnce(button) {
  button.ariaBusy = null;
  const lost = [button, document.body].includes(document.activeElement);
  if (lost && (button.disabled || !button.checkVisibility())) {
    const next = !els.settingsView.hidden
      ? els.closeSettingsBtn
      : els.toggleBtn.checkVisibility()
        ? els.toggleBtn
        : els.startBtn;
    next.focus();
  }
}

// Runs one click at a time. The button is not disabled meanwhile, since that
// would drop the keyboard focus; if it is gone afterwards, the focus moves on.
async function runOnce(button, task) {
  if (button.ariaBusy === "true") return;
  button.ariaBusy = "true";
  try {
    await task();
  } finally {
    finishRunOnce(button);
  }
}

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (response) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(response || null);
    });
  });
}

// Same text again would make screen readers repeat it.
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function describeDuration(seconds) {
  if (seconds % 3600 === 0) return plural(seconds / 3600, "hour");
  if (seconds % 60 === 0) return plural(seconds / 60, "minute");
  return plural(seconds, "second");
}

function settingsOf(state) {
  const raw = (state && state.settings) || {};
  const rawSources = raw.sources && typeof raw.sources === "object" ? raw.sources : {};
  return {
    ...Lib.DEFAULT_SETTINGS,
    ...raw,
    aliasPrefixes: Array.isArray(raw.aliasPrefixes) ? raw.aliasPrefixes : [],
    queryFilter: typeof raw.queryFilter === "string" ? raw.queryFilter : "",
    sources: {
      x: rawSources.x !== undefined ? Boolean(rawSources.x) : true,
      bluesky: Boolean(rawSources.bluesky),
    },
    savedRadars: Array.isArray(raw.savedRadars) ? raw.savedRadars : [],
  };
}

function bskyStateOf(state) {
  const b = state && state.sourceState && state.sourceState.bluesky;
  return b && typeof b === "object"
    ? {
        lastPollAt: Number(b.lastPollAt) || 0,
        nextPollAt: Number(b.nextPollAt) || 0,
        rateLimitedUntil: Number(b.rateLimitedUntil) || 0,
        consecutiveErrors: Number(b.consecutiveErrors) || 0,
        lastError: typeof b.lastError === "string" ? b.lastError : "",
      }
    : { lastPollAt: 0, nextPollAt: 0, rateLimitedUntil: 0, consecutiveErrors: 0, lastError: "" };
}

function canonicalAliasesKey(aliases) {
  if (!Array.isArray(aliases)) return "";
  return [...aliases].sort().join(",");
}

function sameRadar(a, b) {
  return (
    a.targetPrefix === b.targetPrefix &&
    canonicalAliasesKey(a.aliasPrefixes) === canonicalAliasesKey(b.aliasPrefixes) &&
    (a.queryFilter || "") === (b.queryFilter || "")
  );
}

function matchingPreset(s) {
  return (
    Lib.PRESETS.find((p) => {
      const pAliases = Array.isArray(p.aliases) ? p.aliases : [];
      return (
        s.targetPrefix === p.prefix &&
        !s.queryFilter &&
        canonicalAliasesKey(s.aliasPrefixes) === canonicalAliasesKey(pAliases)
      );
    }) || null
  );
}

function matchingSavedRadar(s) {
  return s.savedRadars.find((r) => sameRadar(r, s)) || null;
}

function isCurrentRadarSavable(s) {
  if (!s.targetPrefix) return false;
  if (matchingPreset(s)) return false;
  if (matchingSavedRadar(s)) return false;
  return true;
}

function hostOfUrl(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

async function checkOriginAccess(origins, fallback) {
  if (!chrome.permissions || typeof chrome.permissions.contains !== "function") {
    return fallback;
  }
  try {
    return Boolean(await chrome.permissions.contains({ origins }));
  } catch {
    return false;
  }
}

async function refreshPermissions() {
  const [xOk, bskyOk] = await Promise.all([
    checkOriginAccess(X_ORIGINS, true),
    checkOriginAccess([BLUESKY_ORIGIN], false),
  ]);
  hasXAccess = xOk;
  hasBlueskyAccess = bskyOk;
}

function computeAvailability(state) {
  const s = settingsOf(state);
  const now = Date.now();
  const xEnabled = s.sources.x;
  const bskyEnabled = s.sources.bluesky;
  const authRequired = Boolean(state.authRequired);
  const xRunnable = xEnabled && hasXAccess && state.watchedTabId != null && !authRequired;
  const bskyRunnable = bskyEnabled && hasBlueskyAccess;
  const xWaitUntil = Number(state.rateLimitedUntil) || 0;
  const bsky = bskyStateOf(state);
  const bskyWaitUntil = bsky.rateLimitedUntil;
  const xLimited = xRunnable && xWaitUntil > now;
  const bskyLimited = bskyRunnable && bskyWaitUntil > now;
  const xHealthy = xRunnable && !xLimited;
  const bskyHealthy = bskyRunnable && !bskyLimited;
  return {
    s,
    now,
    bsky,
    xEnabled,
    bskyEnabled,
    authRequired,
    xRunnable,
    bskyRunnable,
    xWaitUntil,
    bskyWaitUntil,
    xLimited,
    bskyLimited,
    xHealthy,
    bskyHealthy,
  };
}

function viewOf(state) {
  const a = computeAvailability(state);
  if (!state.started && !a.s.enabled) return "first";
  if (!a.s.enabled) return "paused";
  if (!a.xEnabled && !a.bskyEnabled) return "paused";
  if (a.xEnabled && !hasXAccess && !a.bskyRunnable) return "blocked";
  if (a.xEnabled && a.authRequired && !a.bskyRunnable) return "auth";
  if (!a.xRunnable && !a.bskyRunnable) return "lost";
  if (!a.xHealthy && !a.bskyHealthy) return "waiting";
  return "watching";
}

function isActiveView(state) {
  if (!state) return false;
  const view = viewOf(state);
  return view === "watching" || view === "waiting";
}

function setPrefixValue(value) {
  els.targetPrefix.value = value;
  syncPrefixWidth();
}

function syncPrefixWidth() {
  els.targetPrefix.parentElement.dataset.value =
    els.targetPrefix.value || els.targetPrefix.placeholder;
}

function prefixProblem(raw) {
  if (Lib.isShortLink(raw)) return "Short links hide the real site, so they can't be watched.";
  return "That isn't the start of a link. Try something like testflight.apple.com/join/ or example.com/invite/";
}

function suggest(prefix) {
  suggestedPrefix = prefix;
  els.suggestion.hidden = !prefix;
  if (prefix) els.saveRadarForm.hidden = true;
  if (!prefix) return;
  els.prefixHint.hidden = true;
  setText(
    els.suggestionText,
    `This seems to include a code, so it would only find that one link. Look for ${prefix} instead?`
  );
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

function openSaveRadarForm() {
  suggest("");
  els.saveRadarError.textContent = "";
  els.saveRadarName.value = "";
  els.saveRadarForm.hidden = false;
  els.saveRadarName.focus();
}

function closeSaveRadarForm(restoreFocus = false) {
  if (els.saveRadarForm.hidden) return;
  els.saveRadarForm.hidden = true;
  els.saveRadarError.textContent = "";
  els.saveRadarName.value = "";
  if (restoreFocus && els.presetBtn.checkVisibility()) {
    els.presetBtn.focus();
  }
}

async function choosePreset(preset) {
  choosingOther = false;
  suggest("");
  setPrefixError("");
  closeSaveRadarForm(false);
  const wasActive = isActiveView(currentState);
  const aliases = Array.isArray(preset.aliases) ? [...preset.aliases] : [];
  const ok = await updateSettings({
    targetPrefix: preset.prefix,
    aliasPrefixes: aliases,
    queryFilter: "",
  });
  if (ok) {
    setPrefixValue(preset.prefix);
    showFeedback(
      wasActive ? `Now watching ${preset.label} links.` : `Set to ${preset.label}. Paused.`
    );
  }
  return ok;
}

async function chooseSavedRadar(radar) {
  choosingOther = false;
  suggest("");
  setPrefixError("");
  closeSaveRadarForm(false);
  const wasActive = isActiveView(currentState);
  const ok = await updateSettings({
    targetPrefix: radar.targetPrefix,
    aliasPrefixes: Array.isArray(radar.aliasPrefixes) ? [...radar.aliasPrefixes] : [],
    queryFilter: typeof radar.queryFilter === "string" ? radar.queryFilter : "",
  });
  if (ok) {
    setPrefixValue(radar.targetPrefix);
    showFeedback(wasActive ? `Now watching ${radar.name}.` : `Set to ${radar.name}. Paused.`);
  }
  return ok;
}

function buildPicker() {
  const options = [
    ...Lib.PRESETS,
    { id: "other", label: "Another link", prefix: "", subtitle: "Any site prefix" },
  ];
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
      if (option.prefix) {
        enqueueAction(() => choosePreset(option));
        return;
      }
      choosingOther = true;
      suggest("");
      setPrefixValue("");
      render(currentState);
      // Arrow keys must be able to go through the choices without leaving them.
      if (!usingKeyboard) els.targetPrefix.focus();
    });
    els.picker.append(label);
  }
}

function makeMenuItem(role, label, hint, checked, onClick) {
  const item = els.presetTemplate.content.firstElementChild.cloneNode(true);
  item.setAttribute("role", role);
  if (role === "menuitemradio") {
    item.setAttribute("aria-checked", String(Boolean(checked)));
  } else {
    item.removeAttribute("aria-checked");
  }
  item.querySelector(".name").textContent = label;
  item.querySelector(".hint").textContent = hint || "";
  item.addEventListener("click", onClick);
  return item;
}

function makeMenuSep() {
  const sep = document.createElement("div");
  sep.className = "menu-sep";
  sep.setAttribute("role", "separator");
  return sep;
}

function makeMenuLabel(text) {
  const el = document.createElement("div");
  el.className = "menu-label";
  el.setAttribute("role", "presentation");
  el.textContent = text;
  return el;
}

function renderPresetMenu(s) {
  const activePreset = matchingPreset(s);
  const activeSaved = activePreset ? null : matchingSavedRadar(s);
  const savable = isCurrentRadarSavable(s);
  const sig = JSON.stringify([
    activePreset ? activePreset.id : "",
    activeSaved ? activeSaved.id : "",
    savable,
    s.savedRadars.slice(0, 10).map((r) => [r.id, r.name, r.targetPrefix, r.queryFilter || ""]),
  ]);
  if (sig === shownPresetMenu) return;
  if (!els.presetMenu.hidden && els.presetMenu.contains(document.activeElement)) return;
  shownPresetMenu = sig;

  const nodes = [];
  for (const preset of Lib.PRESETS) {
    nodes.push(
      makeMenuItem(
        "menuitemradio",
        preset.label,
        preset.prefix,
        activePreset && activePreset.id === preset.id,
        async () => {
          togglePresetMenu(false);
          els.presetBtn.focus();
          await enqueueAction(() => choosePreset(preset));
        }
      )
    );
  }

  const saved = s.savedRadars.slice(0, 10);
  if (saved.length > 0) {
    nodes.push(makeMenuSep());
    nodes.push(makeMenuLabel("Saved"));
    for (const radar of saved) {
      const hint = radar.queryFilter ? radar.queryFilter : radar.targetPrefix;
      nodes.push(
        makeMenuItem(
          "menuitemradio",
          radar.name,
          hint,
          activeSaved && activeSaved.id === radar.id,
          async () => {
            togglePresetMenu(false);
            els.presetBtn.focus();
            await enqueueAction(() => chooseSavedRadar(radar));
          }
        )
      );
    }
  }

  nodes.push(makeMenuSep());
  nodes.push(
    makeMenuItem("menuitem", "Another link\u2026", "", false, () => {
      togglePresetMenu(false);
      els.targetPrefix.focus();
      els.targetPrefix.select();
      showFeedback("Paste the start of the link, without the code at the end.");
    })
  );
  if (savable) {
    nodes.push(
      makeMenuItem("menuitem", "Save current radar", "", false, () => {
        togglePresetMenu(false);
        openSaveRadarForm();
      })
    );
  }

  els.presetMenu.replaceChildren(...nodes);
}

function togglePresetMenu(open) {
  if (open && currentState) renderPresetMenu(settingsOf(currentState));
  els.presetMenu.hidden = !open;
  els.presetBtn.setAttribute("aria-expanded", String(open));
  if (open) {
    const items = [...els.presetMenu.querySelectorAll("button")];
    if (items.length === 0) return;
    (items.find((i) => i.getAttribute("aria-checked") === "true") || items[0]).focus();
  }
}

function showSettings(open) {
  els.settingsView.hidden = !open;
  els.mainView.hidden = open;
  if (!open) setQueryFilterError("");
  (open ? els.closeSettingsBtn : els.openSettingsBtn).focus();
}

// The latest link, if it was found in the last minute and fits the address shown.
function freshToken(state) {
  const item = Array.isArray(state.history) ? state.history[0] : null;
  if (!item || !item.token || Date.now() - item.detectedAt > FOUND_SHOWN_MS) return "";
  const s = settingsOf(state);
  return Lib.matchTargetUrl(item.url, s.targetPrefix, { aliasPrefixes: s.aliasPrefixes })
    ? item.token
    : "";
}

function nextCheckInfo(state) {
  const a = computeAvailability(state);
  const candidates = [];
  if (a.xHealthy) {
    candidates.push({
      endsAt: Number(state.nextReloadAt) || 0,
      intervalSec: a.s.intervalSec,
    });
  }
  if (a.bskyHealthy) {
    candidates.push({
      endsAt: a.bsky.nextPollAt || 0,
      intervalSec: Math.max(a.s.intervalSec, 30),
    });
  }
  if (candidates.length === 0) {
    return { endsAt: 0, intervalSec: a.s.intervalSec, sourceLabel: "" };
  }
  const scheduled = candidates.filter((c) => c.endsAt > 0);
  const chosen =
    scheduled.length > 0
      ? scheduled.reduce((min, cur) => (cur.endsAt < min.endsAt ? cur : min))
      : candidates[0];
  let sourceLabel = "";
  if (a.xHealthy && a.bskyHealthy) sourceLabel = "X + Bluesky";
  else if (!a.xEnabled && a.bskyHealthy) sourceLabel = "Bluesky";
  return { ...chosen, sourceLabel };
}

// The line after the address fills up until the next check. A link found in the
// last minute completes the address instead.
function syncGap(view, endsAt, remainSec, intervalSec, token) {
  els.gapFill.classList.toggle("found-now", Boolean(token));
  setText(els.gapFill, token);
  if (token) return;
  if (cycle.endsAt !== endsAt) {
    cycle = { endsAt, totalSec: Math.max(intervalSec, remainSec, 1) };
  }
  const done = view === "watching" && endsAt > 0 ? 1 - remainSec / cycle.totalSec : 0;
  els.gapFill.style.width = `${Math.max(0, Math.min(100, Math.round(done * 100)))}%`;
}

function syncStatus(state) {
  const a = computeAvailability(state);
  const s = a.s;
  const view = viewOf(state);
  els.app.dataset.state = view;
  els.app.toggleAttribute("data-awake", view === "watching" || view === "waiting");

  const nextInfo = nextCheckInfo(state);
  const checkSec =
    nextInfo.endsAt > 0 ? Math.max(0, Math.ceil((nextInfo.endsAt - a.now) / 1000)) : 0;

  const activeWaits = [];
  if (a.xLimited) activeWaits.push(a.xWaitUntil);
  if (a.bskyLimited) activeWaits.push(a.bskyWaitUntil);
  const waitEndsAt = activeWaits.length > 0 ? Math.min(...activeWaits) : 0;
  const waitSec = waitEndsAt > 0 ? Math.max(0, Math.ceil((waitEndsAt - a.now) / 1000)) : 0;

  const armedSuffix =
    view === "watching" && s.pauseAfterAutoOpen && s.autoOpen ? " \u00b7 stops after 1" : "";

  let title = "Paused";
  let detail = "";
  let noticeText = "";
  let showStop = false;
  let showResumeX = false;
  let resumeXLabel = "Resume";
  let showRetry = false;
  let showAllow = false;

  if (view === "first") {
    title = "Choose a link to look for";
  } else if (view === "paused") {
    title = "Paused";
    if (state.lastAutoPausedToken) {
      detail = `Paused after opening ${state.lastAutoPausedToken}.`;
    } else if (!a.xEnabled && !a.bskyEnabled) {
      detail = "No sources turned on.";
    }
  } else if (view === "blocked") {
    title = "No access to X";
    noticeText =
      "Your browser only lets this run on X when you click the icon, so it stops at each reload.";
    showAllow = true;
  } else if (view === "auth") {
    title = "Sign in to X";
    noticeText = "Your X tab needs to be signed in before it can watch search.";
    showStop = true;
    showResumeX = true;
    resumeXLabel = "Open X tab";
  } else if (view === "lost") {
    title = "Not watching";
    if (!a.xEnabled && a.bskyEnabled && !hasBlueskyAccess) {
      noticeText = "Bluesky access is turned off. Turn it back on to keep watching.";
      showStop = true;
      showAllow = true;
    } else {
      noticeText = "The X tab left the search page. Check you're signed in to X, then resume.";
      showStop = true;
    }
  } else if (view === "waiting") {
    if (a.xRunnable && a.bskyRunnable) {
      title = "Waiting";
      noticeText = "Both sources asked to slow down.";
    } else if (a.bskyRunnable) {
      title = "Waiting for Bluesky";
      noticeText = "Bluesky limits how often you can search.";
    } else {
      title = "Waiting for X";
      noticeText = "X limits how often you can search.";
    }
    detail = `Watching again in ${Lib.formatCountdownShort(waitSec)}`;
    showRetry = true;
  } else {
    const checkText = checkSec > 0 ? `Next check in ${checkSec}s` : "Checking now";
    const xDegraded = a.xEnabled && !a.xHealthy && a.bskyHealthy;
    const bskyDegraded = a.bskyEnabled && !a.bskyHealthy && a.xHealthy;

    if (xDegraded) {
      title = "Watching Bluesky";
      detail = `${checkText}${armedSuffix}`;
      if (!hasXAccess) {
        noticeText = "X access needed \u2014 still checking Bluesky.";
        showAllow = true;
      } else if (a.authRequired) {
        noticeText = "Sign in to X \u2014 still checking Bluesky.";
        showResumeX = true;
        resumeXLabel = "Open X tab";
      } else if (state.watchedTabId == null) {
        noticeText = "X tab stopped \u2014 still checking Bluesky.";
        showResumeX = true;
        resumeXLabel = "Resume";
      } else {
        const xRem = Lib.formatCountdownShort(Math.ceil((a.xWaitUntil - a.now) / 1000));
        noticeText = `X is waiting (${xRem}) \u2014 still checking Bluesky.`;
        showRetry = true;
      }
    } else if (bskyDegraded) {
      title = "Watching X";
      detail = `${checkText}${armedSuffix}`;
      if (!hasBlueskyAccess) {
        noticeText = "Bluesky access needed \u2014 still checking X.";
        showAllow = true;
      } else {
        const bRem = Lib.formatCountdownShort(Math.ceil((a.bskyWaitUntil - a.now) / 1000));
        noticeText = `Bluesky is waiting (${bRem}) \u2014 still checking X.`;
        showRetry = true;
      }
    } else {
      title = "Watching";
      detail = nextInfo.sourceLabel
        ? `${nextInfo.sourceLabel} \u00b7 ${checkText.toLowerCase()}${armedSuffix}`
        : `${checkText}${armedSuffix}`;
    }
  }

  setText(els.statusText, title);
  setText(els.statusDetail, detail);
  els.statusDetail.hidden = !detail;

  const running = view === "watching" || view === "waiting";
  setText(els.toggleBtn, running ? "Pause" : view === "lost" ? "Resume" : "Start watching");
  els.toggleBtn.classList.toggle("go", !running);
  els.toggleBtn.hidden = view === "first" || view === "blocked" || view === "auth";

  els.openSearchBtn.hidden =
    view === "first" || view === "blocked" || view === "lost" || !a.xEnabled || !hasXAccess;

  els.notice.hidden = !noticeText;
  setText(els.noticeText, noticeText);
  els.stopBtn.hidden = !showStop;
  els.resumeXBtn.hidden = !showResumeX;
  setText(els.resumeXBtn, resumeXLabel);
  els.retryNowBtn.hidden = !showRetry;
  els.allowBtn.hidden = !showAllow;

  syncGap(view, nextInfo.endsAt, checkSec, nextInfo.intervalSec, freshToken(state));
  return { view, nextEndsAt: nextInfo.endsAt, waitEndsAt };
}

function describeAge(item) {
  if (item.ageUnknown) return { text: "Time unknown", ts: null };
  const ts = Number.isFinite(item.publishedAt) ? item.publishedAt : item.detectedAt;
  return { text: Lib.formatAge(ts), ts };
}

function formatAuthor(item) {
  if (!item.author) return "Unknown author";
  if (item.source === "bluesky" || item.author.startsWith("@")) return item.author;
  return `@${item.author}`;
}

function siteLabelForItem(item, s) {
  const itemHost = hostOfUrl(item.url);
  if (!itemHost) return "";
  const spec =
    typeof Lib.parseTargetSpec === "function"
      ? Lib.parseTargetSpec(s.targetPrefix, { aliasPrefixes: s.aliasPrefixes })
      : null;
  if (!spec) return itemHost;
  if (s.aliasPrefixes.length > 0 || spec.prefixes.length > 1) return itemHost;
  if (itemHost !== spec.host) return itemHost;
  if (item.matchedPrefix && item.matchedPrefix !== spec.prefix) return itemHost;
  return "";
}

function openQrDialog(item, triggerBtn) {
  if (!Lib.isSafeHttpsUrl(item.url)) {
    showFeedback("Cannot make a QR code for this link.", true);
    return;
  }
  const name = item.token || "link";
  qrReturnFocus = triggerBtn;
  qrCurrentUrl = item.url;
  els.qrMount.replaceChildren();

  const matrix = QR && typeof QR.encodeQrMatrix === "function" ? QR.encodeQrMatrix(item.url) : null;
  const pathInfo =
    matrix && typeof QR.buildQrSvgPath === "function" ? QR.buildQrSvgPath(matrix, 4) : null;

  if (!pathInfo) {
    const fallback = document.createElement("p");
    fallback.className = "qr-fallback";
    fallback.textContent = "Link is too long for a QR code.";
    els.qrMount.append(fallback);
  } else {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "qr-code");
    svg.setAttribute("viewBox", `0 0 ${pathInfo.viewBoxSize} ${pathInfo.viewBoxSize}`);
    svg.setAttribute("width", "168");
    svg.setAttribute("height", "168");
    svg.setAttribute("shape-rendering", "crispEdges");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", `QR code for ${name}`);

    const bg = document.createElementNS(SVG_NS, "rect");
    bg.setAttribute("width", String(pathInfo.viewBoxSize));
    bg.setAttribute("height", String(pathInfo.viewBoxSize));
    bg.setAttribute("fill", "#ffffff");

    const fg = document.createElementNS(SVG_NS, "path");
    fg.setAttribute("d", pathInfo.pathData);
    fg.setAttribute("fill", "#000000");

    svg.append(bg, fg);
    els.qrMount.append(svg);
  }

  let isPunycode = false;
  try {
    isPunycode = new URL(item.url)
      .hostname.toLowerCase()
      .split(".")
      .some((label) => label.startsWith("xn--"));
  } catch {
    isPunycode = false;
  }
  els.qrWarning.hidden = !isPunycode;
  els.qrUrl.textContent = item.url;

  if (!els.qrDialog.open) els.qrDialog.showModal();
  els.qrCloseBtn.focus();
}

function buildRow(item, s) {
  const row = els.rowTemplate.content.firstElementChild.cloneNode(true);
  const get = (selector) => row.querySelector(selector);
  const name = item.token || "link";
  const multiSource = s.sources.x && s.sources.bluesky;
  row.classList.toggle("new", !item.opened);

  const code = get(".code");
  code.href = item.url;
  code.textContent = name;
  code.title = item.url;
  const open = get(".open");
  open.href = item.url;
  open.setAttribute("aria-label", `Open ${name}`);
  // Same address as the Open link beside it: one stop for the keyboard is enough.
  if (!item.opened) code.tabIndex = -1;

  for (const link of [code, open]) {
    link.addEventListener("click", (event) => {
      if (event.button !== 0) return;
      const latest = settingsOf(currentState);
      const plainClick = !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
      if (latest.openInBackground && plainClick) {
        event.preventDefault();
        send({ type: "OPEN_LINK", url: item.url, background: true, key: item.key }).then((res) => {
          if (res && res.ok !== false) {
            showFeedback("Opened in background.");
            send({ type: "GET_STATE" }).then(render);
          } else {
            showFeedback("Could not open the link.", true);
          }
        });
        return;
      }
      if (!item.opened) send({ type: "MARK_OPENED", key: item.key });
    });
    // "auxclick" is the middle button, which opens links too.
    link.addEventListener("auxclick", (event) => {
      if (event.button === 1 && !item.opened) send({ type: "MARK_OPENED", key: item.key });
    });
  }

  const site = get(".site");
  const siteText = siteLabelForItem(item, s);
  site.hidden = !siteText;
  site.textContent = siteText;

  get(".author").textContent = formatAuthor(item);

  const src = get(".src");
  const srcText = item.source === "bluesky" ? "bsky" : multiSource ? "X" : "";
  src.hidden = !srcText;
  src.textContent = srcText;

  const age = describeAge(item);
  get(".age").textContent = age.text;
  if (age.ts) get(".age").dataset.ts = String(age.ts);
  else if (!item.opened) get(".age").title = "Not opened automatically, it could be an old post.";

  const snippet = get(".snippet");
  const snippetText = typeof item.snippet === "string" ? item.snippet.trim() : "";
  snippet.hidden = !snippetText;
  snippet.textContent = snippetText;
  if (snippetText) snippet.title = snippetText;

  const qr = get(".qr");
  qr.setAttribute("aria-label", `QR code for ${name}`);
  qr.addEventListener("click", () => openQrDialog(item, qr));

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

function renderHistory(state, view) {
  const s = settingsOf(state);
  const list = (Array.isArray(state.history) ? state.history : []).filter(
    (item) => item && Lib.isSafeHttpsUrl(item.url)
  );
  els.found.hidden = list.length === 0;
  els.empty.hidden = list.length > 0 || view === "first";
  setText(els.foundTitle, `${plural(list.length, "link")} found`);

  const maxAge = s.maxAgeSec;
  setText(
    els.empty,
    maxAge > 0
      ? `No links yet. Posts older than ${describeDuration(maxAge)} are skipped.`
      : "No links yet."
  );

  // Rebuilding an unchanged list would lose the scroll position and the focus.
  const multiSource = s.sources.x && s.sources.bluesky;
  const signature = JSON.stringify([
    s.targetPrefix,
    canonicalAliasesKey(s.aliasPrefixes),
    multiSource,
    list.map((item) => [
      item.key,
      item.url,
      item.opened,
      item.snippet || "",
      item.source || "x",
      item.matchedPrefix || "",
    ]),
  ]);
  if (signature === shownHistory) return;
  shownHistory = signature;
  els.historyList.replaceChildren(...list.map((item) => buildRow(item, s)));
}

function renderSavedRadarsSettings(s) {
  const list = s.savedRadars.slice(0, 10);
  const sig = JSON.stringify(
    list.map((r) => [r.id, r.name, r.targetPrefix, canonicalAliasesKey(r.aliasPrefixes), r.queryFilter || ""])
  );
  if (sig === shownSavedRadars) return;
  shownSavedRadars = sig;

  els.savedRadarsEmpty.hidden = list.length > 0;
  const rows = list.map((radar) => {
    const row = els.savedRadarTemplate.content.firstElementChild.cloneNode(true);
    row.querySelector(".radar-name").textContent = radar.name;
    const detail = radar.queryFilter
      ? `${radar.targetPrefix} \u00b7 ${radar.queryFilter}`
      : radar.targetPrefix;
    row.querySelector(".radar-detail").textContent = detail;
    row.querySelector(".radar-detail").title = detail;

    const useBtn = row.querySelector(".radar-use");
    useBtn.setAttribute("aria-label", `Use ${radar.name}`);
    useBtn.addEventListener("click", () =>
      runOnce(useBtn, async () => {
        const ok = await enqueueAction(() => chooseSavedRadar(radar));
        if (ok) showSettings(false);
      })
    );

    const delBtn = row.querySelector(".radar-delete");
    delBtn.setAttribute("aria-label", `Delete ${radar.name}`);
    delBtn.addEventListener("click", () =>
      runOnce(delBtn, async () => {
        const backup = {
          name: radar.name,
          targetPrefix: radar.targetPrefix,
          aliasPrefixes: Array.isArray(radar.aliasPrefixes) ? [...radar.aliasPrefixes] : [],
          queryFilter: typeof radar.queryFilter === "string" ? radar.queryFilter : "",
        };
        const next = await send({ type: "DELETE_RADAR", id: radar.id });
        if (!next || next.ok === false) {
          showFeedback("Could not delete saved radar.", true);
          return;
        }
        render(next);
        showFeedback(`Deleted ${backup.name}.`, false, async () => {
          const restored = await send({ type: "SAVE_RADAR", ...backup });
          if (restored && restored.ok !== false) {
            render(restored);
            showFeedback(`Restored ${backup.name}.`);
          } else {
            showFeedback((restored && restored.error) || "Could not restore radar.", true);
          }
        });
      })
    );

    return row;
  });

  els.savedRadarsList.replaceChildren(...rows);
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
    for (const radio of els.picker.querySelectorAll("input")) {
      radio.checked = radio.value === chosen;
    }
  }

  renderPresetMenu(s);

  const showFilter = !first && Boolean(s.queryFilter);
  els.filterChip.hidden = !showFilter;
  if (showFilter) {
    const chipLabel = `Filter: ${s.queryFilter}`;
    setText(els.filterChipText, chipLabel);
    els.filterChipText.title = s.queryFilter;
  }

  const editing =
    document.activeElement === els.targetPrefix ||
    els.prefixError.textContent ||
    suggestedPrefix ||
    (first && choosingOther);
  if (!editing) setPrefixValue(s.targetPrefix);

  if (document.activeElement !== els.queryFilter && !els.queryFilterError.textContent) {
    els.queryFilter.value = s.queryFilter;
  }
  updateQueryFilterHint(
    document.activeElement === els.queryFilter ? els.queryFilter.value : s.queryFilter,
    s
  );

  els.sourceX.checked = s.sources.x;
  els.sourceBluesky.checked = s.sources.bluesky;
  els.allowXBtn.hidden = hasXAccess;
  setText(
    els.sourceXHint,
    hasXAccess ? "Needs an X tab open" : "Browser permission needed"
  );
  setText(
    els.intervalHint,
    s.sources.bluesky ? "20 to 120 \u00b7 Bluesky min 30s" : "20 to 120"
  );

  if (document.activeElement !== els.intervalSec) {
    els.intervalSec.value = String(s.intervalSec);
  }
  if (document.activeElement !== els.maxAgeSec) {
    els.maxAgeSec.value = String(s.maxAgeSec);
  }
  for (const key of CHECKBOXES) els[key].checked = s[key];

  els.autoOpen.parentElement.title = s.openInBackground
    ? "Open the link in a background tab \u00b7 More options in Settings"
    : "Open the link in a new tab \u00b7 More options in Settings";

  renderSavedRadarsSettings(s);

  const seen = Number(state.seenCount) || 0;
  setText(els.seenText, seen > 0 ? `${plural(seen, "link")} already seen` : "No links seen yet");
  els.clearSeenBtn.disabled = seen === 0;

  renderHistory(state, view);
}

async function updateSettings(patch) {
  const next = await send({ type: "UPDATE_SETTINGS", settings: patch });
  if (!next || next.ok === false) {
    showFeedback((next && next.error) || "Could not save settings.", true);
    return false;
  }
  render(next);
  return true;
}

async function commitTargetPrefixUnlocked(keepAsTyped = false) {
  const raw = els.targetPrefix.value.trim();
  const cleaned = Lib.normalizeTargetPrefix(raw);
  // Pasting a whole link, or just the site, of a preset means the preset itself.
  const fullUrl = `https://${raw.replace(/^https?:\/\//i, "")}`;
  const preset = Lib.PRESETS.find((p) => {
    const pAliases = Array.isArray(p.aliases) ? p.aliases : [];
    const opts = { aliasPrefixes: pAliases };
    return (
      Lib.matchTargetUrl(fullUrl, p.prefix, opts) ||
      (cleaned && (p.prefix.startsWith(cleaned) || pAliases.some((a) => a.startsWith(cleaned))))
    );
  });
  const normalized = preset ? preset.prefix : cleaned;
  const shorter = preset || keepAsTyped === true ? "" : Lib.withoutCode(raw);
  suggest(shorter);
  if (shorter) {
    els.keepTypedBtn.hidden = !cleaned;
    return false;
  }
  if (!normalized) {
    // While watching, the field must keep showing what is really being watched.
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
  const changed =
    cur.targetPrefix !== normalized ||
    canonicalAliasesKey(cur.aliasPrefixes) !== canonicalAliasesKey(nextAliases);
  const wasActive = isActiveView(currentState);
  const ok = await updateSettings({ targetPrefix: normalized, aliasPrefixes: nextAliases });
  if (ok && changed) {
    showFeedback(wasActive ? "Updated. Watching new link." : "Saved. Paused.");
  }
  return ok;
}

function commitTargetPrefix(keepAsTyped = false) {
  return enqueueAction(() => commitTargetPrefixUnlocked(keepAsTyped));
}

function sayNoAnswer() {
  showFeedback("The extension isn't answering. Close this and open it again.", true);
}

async function toggleWatchingUnlocked() {
  if (!currentState) {
    sayNoAnswer();
    return;
  }
  const s = settingsOf(currentState);
  const view = viewOf(currentState);
  const running = view === "watching" || view === "waiting";
  if (!running && !s.sources.x && !s.sources.bluesky) {
    showFeedback("Turn on X or Bluesky in Settings first.", true);
    return;
  }
  // Don't start on the old address when the one just typed is refused.
  if (
    !running &&
    !els.address.hidden &&
    els.targetPrefix.value.trim() !== s.targetPrefix
  ) {
    if (!(await commitTargetPrefixUnlocked())) return;
  }
  const next = await send({ type: "TOGGLE_ENABLED", enabled: !running });
  if (!next || next.ok === false) {
    if (next && next.reason === "permission_required") {
      showFeedback("Allow source access first.", true);
    } else if (next && next.reason === "no_access") {
      showFeedback("Allow X access first, or turn off X in Settings.", true);
    } else {
      showFeedback(running ? "Could not pause." : "Could not start.", true);
    }
    return;
  }
  render(next);
}

function toggleWatching() {
  return enqueueAction(() => toggleWatchingUnlocked());
}

function requestXAccess(button) {
  if (button.ariaBusy === "true") return;
  button.ariaBusy = "true";
  // Must stay synchronous inside the click handler before any await.
  let req;
  try {
    req = chrome.permissions.request({ origins: X_ORIGINS });
  } catch {
    showFeedback("Not allowed. You can also do it in the extension's permissions.", true);
    finishRunOnce(button);
    return;
  }
  Promise.resolve(req)
    .then(
      () => true,
      () => false
    )
    .then(async () => {
      await refreshPermissions();
      render(currentState);
      if (hasXAccess) showFeedback("Access allowed.");
      else showFeedback("Not allowed. You can also do it in the extension's permissions.", true);
    })
    .finally(() => {
      finishRunOnce(button);
    });
}

function requestBlueskyAccess(button) {
  if (button.ariaBusy === "true") return;
  button.ariaBusy = "true";
  let req;
  try {
    req = chrome.permissions.request({ origins: [BLUESKY_ORIGIN] });
  } catch {
    showFeedback("Bluesky permission wasn't granted.", true);
    finishRunOnce(button);
    return;
  }
  Promise.resolve(req)
    .then(
      (granted) => Boolean(granted),
      () => false
    )
    .then(async (granted) => {
      await refreshPermissions();
      render(currentState);
      if (granted && hasBlueskyAccess) showFeedback("Bluesky access allowed.");
      else showFeedback("Bluesky permission wasn't granted.", true);
    })
    .finally(() => {
      finishRunOnce(button);
    });
}

function bindEvents() {
  for (const button of [els.toggleBtn, els.startBtn]) {
    button.addEventListener("click", () => runOnce(button, toggleWatching));
  }
  els.stopBtn.addEventListener("click", () =>
    runOnce(els.stopBtn, async () => {
      const next = await send({ type: "TOGGLE_ENABLED", enabled: false });
      if (next && next.ok !== false) render(next);
      else showFeedback("Could not pause.", true);
    })
  );

  els.resumeXBtn.addEventListener("click", () =>
    runOnce(els.resumeXBtn, async () => {
      const next = await send({ type: "OPEN_OR_FOCUS_SEARCH", enable: true });
      if (!next || next.ok === false) {
        showFeedback("Could not open X search.", true);
        return;
      }
      render(next);
    })
  );

  els.feedbackUndoBtn.addEventListener("click", () => {
    const action = feedbackUndoAction;
    feedbackUndoAction = null;
    els.feedbackUndoBtn.hidden = true;
    if (feedbackTimer) clearTimeout(feedbackTimer);
    if (typeof action === "function") action();
  });

  document.addEventListener("pointerdown", () => (usingKeyboard = false), true);
  document.addEventListener(
    "keydown",
    (event) => {
      usingKeyboard = true;
      if (event.key !== "Escape") return;
      if (els.qrDialog.open) return;
      if (!els.saveRadarForm.hidden) {
        event.preventDefault();
        closeSaveRadarForm(true);
      } else if (!els.settingsView.hidden) {
        event.preventDefault();
        showSettings(false);
      }
    },
    true
  );

  els.openSettingsBtn.addEventListener("click", () => showSettings(true));
  els.closeSettingsBtn.addEventListener("click", () => showSettings(false));

  els.editFilterBtn.addEventListener("click", () => {
    showSettings(true);
    els.queryFilter.focus();
    els.queryFilter.select();
  });
  els.clearFilterBtn.addEventListener("click", () =>
    runOnce(els.clearFilterBtn, async () => {
      if (await updateSettings({ queryFilter: "" })) {
        showFeedback("Filter cleared.");
      }
    })
  );

  els.presetBtn.addEventListener("click", () => togglePresetMenu(els.presetMenu.hidden));
  els.presetBtn.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    togglePresetMenu(true);
  });
  els.presetMenu.addEventListener("keydown", (event) => {
    const items = [...els.presetMenu.querySelectorAll("button")];
    if (items.length === 0) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) {
      event.preventDefault();
      const index = items.indexOf(document.activeElement);
      items[(index + step + items.length) % items.length].focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      items.at(event.key === "Home" ? 0 : -1).focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      togglePresetMenu(false);
      els.presetBtn.focus();
    }
  });
  document.addEventListener("focusin", (event) => {
    if (!els.address.contains(event.target)) togglePresetMenu(false);
  });
  document.addEventListener("mousedown", (event) => {
    if (!els.address.contains(event.target)) togglePresetMenu(false);
  });

  els.saveRadarForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!currentState) {
      sayNoAnswer();
      return;
    }
    const name = els.saveRadarName.value.trim();
    if (!name) {
      setText(els.saveRadarError, "Enter a name for this radar.");
      els.saveRadarName.focus();
      return;
    }
    if (name.length > 40) {
      setText(els.saveRadarError, "Name must be 40 characters or fewer.");
      els.saveRadarName.focus();
      return;
    }
    const s = settingsOf(currentState);
    const res = await send({
      type: "SAVE_RADAR",
      name,
      targetPrefix: s.targetPrefix,
      aliasPrefixes: s.aliasPrefixes,
      queryFilter: s.queryFilter,
    });
    if (!res || res.ok === false) {
      setText(els.saveRadarError, (res && res.error) || "Could not save radar.");
      return;
    }
    closeSaveRadarForm(false);
    render(res);
    els.presetBtn.focus();
    showFeedback(`Saved "${name}".`);
  });
  els.saveRadarName.addEventListener("input", () => {
    setText(els.saveRadarError, "");
  });
  els.saveRadarCancelBtn.addEventListener("click", () => closeSaveRadarForm(true));

  els.openSearchBtn.addEventListener("click", () =>
    runOnce(els.openSearchBtn, async () => {
      const next = await send({ type: "OPEN_OR_FOCUS_SEARCH", enable: false });
      if (!next || next.ok === false) {
        showFeedback("Could not open X search.", true);
        return;
      }
      render(next);
    })
  );

  els.retryNowBtn.addEventListener("click", () =>
    runOnce(els.retryNowBtn, async () => {
      const next = await send({ type: "RETRY_NOW" });
      if (!next || next.ok === false) {
        showFeedback("Could not retry.", true);
        return;
      }
      render(next);
      showFeedback("Checking again now.");
    })
  );

  els.allowBtn.addEventListener("click", () => {
    const a = currentState ? computeAvailability(currentState) : null;
    const needBluesky =
      a && a.bskyEnabled && !hasBlueskyAccess && (!a.xEnabled || (hasXAccess && a.xHealthy));
    if (needBluesky) {
      requestBlueskyAccess(els.allowBtn);
    } else {
      requestXAccess(els.allowBtn);
    }
  });
  els.allowXBtn.addEventListener("click", () => requestXAccess(els.allowXBtn));

  // Select everything on the first click, so pasting replaces the old address.
  els.address.addEventListener("mousedown", (event) => {
    if (document.activeElement === els.targetPrefix) return;
    if (event.target.closest("button")) return;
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
  els.useSuggestionBtn.addEventListener("click", () =>
    runOnce(els.useSuggestionBtn, async () => {
      setPrefixValue(suggestedPrefix);
      await commitTargetPrefix(true);
    })
  );
  els.keepTypedBtn.addEventListener("click", () =>
    runOnce(els.keepTypedBtn, () => commitTargetPrefix(true))
  );
  els.targetPrefix.addEventListener("blur", () => {
    const running = currentState && currentState.settings.enabled;
    // While watching, the field must show what is really being watched.
    if (running && !els.targetPrefix.value.trim()) {
      setPrefixValue(currentState.settings.targetPrefix);
    }
  });
  els.targetPrefix.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      els.targetPrefix.blur();
    }
  });

  els.queryFilter.addEventListener("input", () => {
    setQueryFilterError("");
    if (currentState) updateQueryFilterHint(els.queryFilter.value, settingsOf(currentState));
  });
  els.queryFilter.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      els.queryFilter.blur();
    }
  });
  els.queryFilter.addEventListener("change", async () => {
    const raw = els.queryFilter.value.trim();
    if (raw && typeof Lib.validateQueryFilter === "function") {
      const check = Lib.validateQueryFilter(raw);
      if (!check.ok) {
        setQueryFilterError(check.error || "Invalid filter.");
        return;
      }
    }
    const next = await send({ type: "UPDATE_SETTINGS", settings: { queryFilter: raw } });
    if (!next || next.ok === false) {
      setQueryFilterError((next && next.error) || "Could not save filter.");
      return;
    }
    setQueryFilterError("");
    render(next);
    const saved = settingsOf(next).queryFilter;
    els.queryFilter.value = saved;
    showFeedback(saved ? "Filter saved." : "Filter cleared.");
  });

  els.sourceX.addEventListener("change", async () => {
    const wantsOn = els.sourceX.checked;
    if (!currentState) {
      els.sourceX.checked = !wantsOn;
      sayNoAnswer();
      return;
    }
    const cur = settingsOf(currentState);
    const nextSources = { ...cur.sources, x: wantsOn };
    const turningOffLast = !wantsOn && !nextSources.bluesky;
    const patch =
      turningOffLast && currentState.settings.enabled
        ? { sources: nextSources, enabled: false }
        : { sources: nextSources };
    const ok = await updateSettings(patch);
    if (!ok) {
      els.sourceX.checked = cur.sources.x;
      return;
    }
    if (turningOffLast) {
      showFeedback("Paused \u2014 no sources turned on.");
    } else if (!wantsOn) {
      showFeedback("X turned off. Using Bluesky only.");
    } else {
      showFeedback("X turned on.");
    }
  });

  els.sourceBluesky.addEventListener("change", () => {
    const wantsOn = els.sourceBluesky.checked;
    if (!currentState) {
      els.sourceBluesky.checked = !wantsOn;
      sayNoAnswer();
      return;
    }
    const cur = settingsOf(currentState);
    if (wantsOn) {
      // CRITICAL: call chrome.permissions.request synchronously before any await!
      let req;
      try {
        req = chrome.permissions.request({ origins: [BLUESKY_ORIGIN] });
      } catch {
        els.sourceBluesky.checked = false;
        showFeedback("Bluesky permission wasn't granted.", true);
        return;
      }
      Promise.resolve(req)
        .then(
          (granted) => Boolean(granted),
          () => false
        )
        .then(async (granted) => {
          await refreshPermissions();
          if (!granted || !hasBlueskyAccess) {
            els.sourceBluesky.checked = false;
            render(currentState);
            showFeedback("Bluesky permission wasn't granted.", true);
            return;
          }
          const latest = settingsOf(currentState);
          const ok = await updateSettings({ sources: { ...latest.sources, bluesky: true } });
          if (!ok) {
            els.sourceBluesky.checked = false;
            render(currentState);
            return;
          }
          showFeedback("Bluesky turned on. No X tab needed.");
        });
      return;
    }

    const nextSources = { ...cur.sources, bluesky: false };
    const turningOffLast = !nextSources.x;
    const patch =
      turningOffLast && currentState.settings.enabled
        ? { sources: nextSources, enabled: false }
        : { sources: nextSources };
    updateSettings(patch).then((ok) => {
      if (!ok) {
        els.sourceBluesky.checked = cur.sources.bluesky;
        return;
      }
      if (turningOffLast) {
        showFeedback("Paused \u2014 no sources turned on.");
      } else {
        showFeedback("Bluesky turned off.");
      }
    });
  });

  els.intervalSec.addEventListener("change", async () => {
    const raw = els.intervalSec.value.trim();
    if (raw === "") {
      if (currentState && currentState.settings) {
        els.intervalSec.value = String(currentState.settings.intervalSec);
      }
      return;
    }
    const ok = await updateSettings({ intervalSec: Number(raw) });
    if (!ok) return;
    els.intervalSec.value = String(currentState.settings.intervalSec);
    showFeedback(`Checking every ${els.intervalSec.value} seconds.`);
  });

  els.maxAgeSec.addEventListener("change", async () => {
    const raw = els.maxAgeSec.value.trim();
    if (raw === "") {
      if (currentState && currentState.settings) {
        els.maxAgeSec.value = String(currentState.settings.maxAgeSec);
      }
      return;
    }
    const ok = await updateSettings({ maxAgeSec: Number(raw) });
    if (!ok) return;
    els.maxAgeSec.value = String(currentState.settings.maxAgeSec);
    showFeedback("Saved.");
  });

  for (const key of CHECKBOXES) {
    els[key].addEventListener("change", async () => {
      const checked = els[key].checked;
      const ok = await updateSettings({ [key]: checked });
      if (!ok) {
        els[key].checked = !checked;
        return;
      }
      if (key === "autoOpen" && checked && !settingsOf(currentState).pauseAfterAutoOpen) {
        showFeedback(
          "Will open new links. Turn on 'Pause after opening' in Settings for one-shot drops."
        );
      }
    });
  }

  els.testAlertBtn.addEventListener("click", () =>
    runOnce(els.testAlertBtn, async () => {
      const res = await send({ type: "TEST_ALERT" });
      if (!res) {
        showFeedback("The alert failed. Check the browser's permissions.", true);
      } else if (res.soundOk && res.notificationOk) {
        showFeedback("Sent. Nothing on screen? Check Do Not Disturb and browser notifications.");
      } else if (res.soundOk) {
        showFeedback("Sound played, but notifications are blocked.", true);
      } else if (res.notificationOk) {
        showFeedback("Notification sent, but the sound could not play.", true);
      } else {
        showFeedback("The alert failed. Check the browser's permissions.", true);
      }
    })
  );

  els.clearSeenBtn.addEventListener("click", () =>
    runOnce(els.clearSeenBtn, async () => {
      const next = await send({ type: "CLEAR_SEEN" });
      if (!next || next.ok === false) {
        showFeedback("Could not clear seen links.", true);
        return;
      }
      render(next);
      showFeedback("Done. Links already seen can come up again.");
    })
  );

  els.clearHistoryBtn.addEventListener("click", () =>
    runOnce(els.clearHistoryBtn, async () => {
      const next = await send({ type: "CLEAR_HISTORY" });
      if (!next || next.ok === false) {
        showFeedback("Could not clear the list.", true);
        return;
      }
      render(next);
      showFeedback("List cleared.");
    })
  );

  els.qrCloseBtn.addEventListener("click", () => els.qrDialog.close());
  els.qrDialog.addEventListener("click", (event) => {
    if (event.target === els.qrDialog) els.qrDialog.close();
  });
  els.qrDialog.addEventListener("close", () => {
    els.qrMount.replaceChildren();
    qrCurrentUrl = "";
    const target = qrReturnFocus;
    qrReturnFocus = null;
    if (target && target.isConnected && target.checkVisibility()) {
      target.focus();
    } else if (els.historyList.checkVisibility() && els.historyList.firstElementChild) {
      const fallback = els.historyList.querySelector(".qr, .open, .code");
      (fallback || els.toggleBtn).focus();
    } else if (els.toggleBtn.checkVisibility()) {
      els.toggleBtn.focus();
    }
  });
  els.qrCopyBtn.addEventListener("click", async () => {
    if (!qrCurrentUrl) return;
    try {
      await navigator.clipboard.writeText(qrCurrentUrl);
      showFeedback("Link copied.");
    } catch {
      showFeedback("Could not copy the link.", true);
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "STATE_UPDATED" && msg.state) {
      render(msg.state);
    } else if (msg.type === "NEW_MATCH") {
      send({ type: "GET_STATE" }).then(render);
    }
  });
}

async function init() {
  buildPicker();
  bindEvents();
  for (const event of [chrome.permissions.onAdded, chrome.permissions.onRemoved]) {
    event.addListener(async () => {
      await refreshPermissions();
      render(currentState);
    });
  }
  await refreshPermissions();
  render(await send({ type: "GET_STATE" }));
  if (!currentState) sayNoAnswer();

  let tick = 0;
  setInterval(() => {
    tick += 1;
    if (!currentState) return;
    const { view, nextEndsAt, waitEndsAt } = syncStatus(currentState);

    // Background picks its next check after each reload/poll and can move it meanwhile.
    const now = Date.now();
    const deadline = view === "waiting" ? waitEndsAt : nextEndsAt;
    const pollMs = deadline > 0 && now >= deadline ? 1500 : 5000;
    if ((view === "watching" || view === "waiting") && now - lastPollAt > pollMs) {
      lastPollAt = now;
      send({ type: "GET_STATE" }).then(render);
    }

    if (tick % 5 === 0) {
      // Only refresh the ages: rebuilding the list would steal keyboard focus.
      for (const el of els.historyList.querySelectorAll("[data-ts]")) {
        setText(el, Lib.formatAge(Number(el.dataset.ts)));
      }
    }
  }, 1000);
}

init();
