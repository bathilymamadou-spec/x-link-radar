"use strict";

const Lib = globalThis.XLinkRadarLib;
const { t, tCount } = Lib;

const els = Object.fromEntries(
  [
    "app", "openSearchBtn", "openSettingsBtn", "statusText", "statusDetail", "toggleBtn",
    "notice", "noticeText", "stopBtn", "resumeXBtn", "retryNowBtn", "allowBtn",
    "picker", "address", "targetPrefix", "gapFill", "presetBtn", "presetMenu",
    "prefixHint", "suggestion", "suggestionText", "useSuggestionBtn", "keepTypedBtn", "prefixError",
    "addFilterBtn", "filterChip", "filterChipText", "editFilterBtn", "clearFilterBtn",
    "filterEditor", "filterInput", "applyFilterBtn", "cancelFilterBtn", "filterError",
    "firstStart", "startBtn", "found", "foundTitle", "clearHistoryBtn", "historyList", "empty",
    "autoOpen", "soundEnabled", "notificationsEnabled", "mainView", "settingsView", "closeSettingsBtn",
    "openInBackground", "pauseAfterAutoOpen", "ignoreQuoted",
    "intervalSec", "maxAgeSec", "testAlertBtn", "seenText", "clearSeenBtn",
    "presetTemplate", "rowTemplate", "feedback",
  ].map((id) => [id, document.getElementById(id)])
);

const CHECKBOXES = ["autoOpen", "openInBackground", "pauseAfterAutoOpen", "soundEnabled", "notificationsEnabled", "ignoreQuoted"];
const FOUND_SHOWN_MS = 60000;
const X_ORIGINS = ["https://x.com/*", "https://twitter.com/*"];
const enqueueAction = Lib.createSerialQueue();

let currentState = null, hasXAccess = false, feedbackTimer = null;
let choosingOther = false, usingKeyboard = false, filterEditorOpen = false;
let suggestedPrefix = "", lastPollAt = 0, cycle = { endsAt: 0, totalSec: 1 };
let shownHistory = "", shownPresetMenu = null;

const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const canonicalAliasesKey = (a) => (Array.isArray(a) ? [...a].sort().join(",") : "");
const sayNoAnswer = () => showFeedback(t("notAnswering"), true);
const syncPrefixWidth = () => { els.targetPrefix.parentElement.dataset.value = els.targetPrefix.value || els.targetPrefix.placeholder; };
const setPrefixValue = (v) => { els.targetPrefix.value = v; syncPrefixWidth(); };
const isActiveView = (st) => Boolean(st) && ["watching", "waiting"].includes(viewOf(st));
const describeDuration = (s) => (s % 3600 === 0 ? tCount("hours", s / 3600) : s % 60 === 0 ? tCount("minutes", s / 60) : tCount("seconds", s));
const hostOfUrl = (url) => { try { return new URL(url).hostname.replace(/^www\./i, "").toLowerCase(); } catch { return ""; } };
const send = (msg) => new Promise((r) => chrome.runtime.sendMessage(msg, (res) => r(chrome.runtime.lastError ? null : res || null)));

// popup.html holds the English text; each data-i18n* attribute names the message that replaces it.
function translatePage() {
  document.documentElement.lang = t("htmlLang");
  for (const root of [document, els.presetTemplate.content, els.rowTemplate.content]) {
    for (const el of root.querySelectorAll("[data-i18n]")) {
      [...el.childNodes].find((node) => node.nodeType === 3 && node.nodeValue.trim()).nodeValue = t(el.dataset.i18n);
    }
    for (const attr of ["title", "aria-label", "placeholder"]) {
      for (const el of root.querySelectorAll(`[data-i18n-${attr}]`)) el.setAttribute(attr, t(el.getAttribute(`data-i18n-${attr}`)));
    }
  }
}

function showFeedback(text, isError = false) {
  els.feedback.textContent = text;
  if (feedbackTimer) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { els.feedback.textContent = ""; }, Math.max(isError ? 5000 : 2800, text.length * 80));
}

function finishRunOnce(control) {
  control.ariaBusy = null;
  if (![control, document.body].includes(document.activeElement) || (!control.disabled && control.checkVisibility())) return;
  const next = !els.settingsView.hidden
    ? els.closeSettingsBtn
    : control === els.clearFilterBtn && els.addFilterBtn.checkVisibility()
      ? els.addFilterBtn
      : els.toggleBtn.checkVisibility() ? els.toggleBtn : els.startBtn;
  next.focus();
}

// Runs one click at a time without disabling the button (which drops focus).
async function runOnce(button, task) {
  if (button.ariaBusy === "true") return;
  button.ariaBusy = "true";
  try { await task(); } finally { finishRunOnce(button); }
}

async function sendAndRender(msg, errorText, successText = "") {
  const next = await send(msg);
  if (!next || next.ok === false) { showFeedback((next && next.error) || errorText, true); return null; }
  render(next);
  if (successText) showFeedback(successText);
  return next;
}

const updateSettings = async (patch) => Boolean(await sendAndRender({ type: "UPDATE_SETTINGS", settings: patch }, t("saveFailed")));

function settingsOf(state) {
  const raw = (state && state.settings) || {};
  return {
    ...Lib.DEFAULT_SETTINGS, ...raw,
    aliasPrefixes: Array.isArray(raw.aliasPrefixes) ? raw.aliasPrefixes : [],
    queryFilter: typeof raw.queryFilter === "string" ? raw.queryFilter : "",
  };
}

function getRememberedFilter(prefix) {
  const map = currentState && currentState.filtersByPrefix;
  return map && typeof map === "object" && typeof map[prefix] === "string" ? map[prefix] : "";
}

const matchingPreset = (s) =>
  Lib.PRESETS.find((p) => s.targetPrefix === p.prefix && canonicalAliasesKey(s.aliasPrefixes) === canonicalAliasesKey(p.aliases)) || null;

async function refreshPermissions() {
  if (!chrome.permissions || typeof chrome.permissions.contains !== "function") { hasXAccess = true; return; }
  try { hasXAccess = Boolean(await chrome.permissions.contains({ origins: X_ORIGINS })); } catch { hasXAccess = false; }
}

// Must stay synchronous inside the user-gesture handler before any await.
function requestXAccess(control, { grantedText = "", onGranted } = {}) {
  if (control.ariaBusy === "true") return;
  control.ariaBusy = "true";
  let req;
  try { req = chrome.permissions.request({ origins: X_ORIGINS }); } catch {
    showFeedback(t("accessDenied"), true);
    return finishRunOnce(control);
  }
  Promise.resolve(req)
    .then((g) => Boolean(g), () => false)
    .then(async () => {
      await refreshPermissions();
      if (hasXAccess) {
        const res = onGranted ? await onGranted() : (render(currentState), true);
        if (res !== false && grantedText) showFeedback(grantedText);
      } else {
        render(currentState);
        showFeedback(t("accessDenied"), true);
      }
    })
    .finally(() => finishRunOnce(control));
}

function viewOf(state) {
  const s = settingsOf(state);
  if (!state.started && !s.enabled) return "first";
  if (!s.enabled) return "paused";
  if (!hasXAccess) return "blocked";
  if (state.authRequired) return "auth";
  if (state.watchedTabId == null) return "lost";
  return (Number(state.rateLimitedUntil) || 0) > Date.now() ? "waiting" : "watching";
}

const prefixProblem = (raw) =>
  t(Lib.isShortLink(raw) ? "shortLinkError" : "notLinkError");

function resolvePrefixInput(raw, keepAsTyped = false) {
  const cleaned = Lib.normalizeTargetPrefix(raw);
  const cleanedLower = cleaned.toLowerCase();
  const fullUrl = `https://${raw.replace(/^https?:\/\//i, "")}`;
  const preset =
    (cleaned && Lib.getPresetByPrefix(cleaned)) ||
    Lib.PRESETS.find((p) => {
      const pAliases = Array.isArray(p.aliases) ? p.aliases : [];
      return (
        Lib.matchTargetUrl(fullUrl, p.prefix, { aliasPrefixes: pAliases }) ||
        (cleanedLower && (p.prefix.startsWith(cleanedLower) || pAliases.some((a) => a.startsWith(cleanedLower))))
      );
    }) ||
    null;
  const normalized = preset ? preset.prefix : cleaned;
  const shorter = preset || keepAsTyped === true ? "" : Lib.withoutCode(raw);
  return { cleaned, preset, normalized, shorter, ready: Boolean(normalized) && !shorter };
}

function suggest(prefix) {
  suggestedPrefix = prefix;
  els.suggestion.hidden = !prefix;
  if (!prefix) return;
  els.prefixHint.hidden = true;
  setText(els.suggestionText, t("suggestShorter", prefix));
}

function setPrefixError(text) {
  setText(els.prefixError, text);
  els.address.classList.toggle("invalid", Boolean(text));
  els.targetPrefix.setAttribute("aria-invalid", String(Boolean(text)));
}

function setFilterError(text) {
  setText(els.filterError, text);
  els.filterInput.setAttribute("aria-invalid", String(Boolean(text)));
}

function syncFilterBar(s) {
  const hasFilter = Boolean(s.queryFilter);
  els.filterEditor.hidden = !filterEditorOpen;
  els.addFilterBtn.hidden = filterEditorOpen || hasFilter;
  els.filterChip.hidden = filterEditorOpen || !hasFilter;
  if (hasFilter) { setText(els.filterChipText, t("filterLabel", s.queryFilter)); els.filterChipText.title = s.queryFilter; }
}

function openFilterEditor(selectAll = false) {
  const s = settingsOf(currentState);
  filterEditorOpen = true;
  setFilterError("");
  els.filterInput.value = s.queryFilter;
  syncFilterBar(s);
  els.filterInput.focus();
  if (selectAll && s.queryFilter) els.filterInput.select();
}

function closeFilterEditor({ restoreFocus = false } = {}) {
  const hadFocus = els.filterEditor.contains(document.activeElement);
  filterEditorOpen = false;
  setFilterError("");
  if (currentState) syncFilterBar(settingsOf(currentState));
  else els.filterEditor.hidden = true;
  if (restoreFocus || hadFocus) {
    const target = currentState && settingsOf(currentState).queryFilter ? els.editFilterBtn : els.addFilterBtn;
    if (target && target.checkVisibility()) target.focus();
  }
}

async function commitFilterEditorUnlocked({ showSavedFeedback = true, restoreFocus = true } = {}) {
  if (!filterEditorOpen) return true;
  const check = Lib.validateQueryFilter(els.filterInput.value.trim());
  if (!check.ok) { setFilterError(check.error || t("filterInvalid")); els.filterInput.focus(); return false; }
  if (check.value === settingsOf(currentState).queryFilter) { closeFilterEditor({ restoreFocus }); return true; }
  const next = await send({ type: "UPDATE_SETTINGS", settings: { queryFilter: check.value } });
  if (!next || next.ok === false) { setFilterError((next && next.error) || t("filterSaveFailed")); els.filterInput.focus(); return false; }
  const hadFocus = els.filterEditor.contains(document.activeElement);
  filterEditorOpen = false;
  setFilterError("");
  render(next);
  const saved = settingsOf(next).queryFilter;
  if (showSavedFeedback) showFeedback(t(saved ? "filterSaved" : "filterCleared"));
  if (restoreFocus && hadFocus) {
    const target = saved ? els.editFilterBtn : els.addFilterBtn;
    if (target && target.checkVisibility()) target.focus();
  }
  return true;
}

const hasUnsavedFilterDraft = (cur) => filterEditorOpen && els.filterInput.value.trim() !== cur.queryFilter;

const presetKey = (id) => `preset${id[0].toUpperCase()}${id.slice(1)}`;
const presetLabel = (id) => t(presetKey(id));

async function choosePreset(preset) {
  choosingOther = false;
  suggest("");
  setPrefixError("");
  const cur = settingsOf(currentState);
  const keepDraft = hasUnsavedFilterDraft(cur);
  if (filterEditorOpen && !keepDraft) closeFilterEditor();
  const wasActive = isActiveView(currentState);
  const prefixChanged = cur.targetPrefix !== preset.prefix;
  const remembered = prefixChanged ? getRememberedFilter(preset.prefix) : cur.queryFilter;
  const patch = {
    targetPrefix: preset.prefix,
    aliasPrefixes: Array.isArray(preset.aliases) ? [...preset.aliases] : [],
    queryFilter: remembered,
    ...(prefixChanged || !matchingPreset(cur) ? preset.defaults || {} : {}),
  };
  const ok = await updateSettings(patch);
  if (ok) {
    setPrefixValue(preset.prefix);
    const notifyOnly = Boolean(patch.autoOpen === false && preset.defaults && preset.defaults.autoOpen === false);
    const base = t(`${wasActive ? "nowWatching" : "presetSaved"}${notifyOnly ? "Notify" : ""}`, presetLabel(preset.id));
    showFeedback(prefixChanged && remembered && !keepDraft ? `${base} ${t("filterRestored")}` : base);
  }
  return ok;
}

function buildPicker() {
  for (const option of [...Lib.PRESETS, { id: "other", prefix: "" }]) {
    const label = document.createElement("label");
    const radio = Object.assign(document.createElement("input"), { type: "radio", name: "preset", value: option.id });
    label.append(
      radio,
      Object.assign(document.createElement("span"), { textContent: presetLabel(option.id) }),
      Object.assign(document.createElement("span"), { className: "subtitle", textContent: t(`${presetKey(option.id)}Hint`) })
    );
    radio.addEventListener("change", () => {
      if (option.prefix) return void enqueueAction(() => choosePreset(option));
      choosingOther = true;
      suggest("");
      setPrefixError("");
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
  if (sig === shownPresetMenu || (!els.presetMenu.hidden && els.presetMenu.contains(document.activeElement))) return;
  shownPresetMenu = sig;
  const sep = Object.assign(document.createElement("div"), { className: "menu-sep" });
  sep.setAttribute("role", "separator");
  const nodes = Lib.PRESETS.map((preset) =>
    makeMenuItem("menuitemradio", presetLabel(preset.id), preset.prefix, activePreset && activePreset.id === preset.id, async () => {
      togglePresetMenu(false);
      els.presetBtn.focus();
      await enqueueAction(() => choosePreset(preset));
    })
  );
  nodes.push(sep, makeMenuItem("menuitem", t("presetOtherMenu"), "", false, () => {
    togglePresetMenu(false);
    els.targetPrefix.focus();
    els.targetPrefix.select();
    showFeedback(t("pasteHint"));
  }));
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
  if (open && filterEditorOpen) closeFilterEditor();
  els.settingsView.hidden = !open;
  els.mainView.hidden = open;
  if (focusTarget) focusTarget.focus();
  else if (usingKeyboard) (open ? els.closeSettingsBtn : els.openSettingsBtn).focus();
}

// The latest link, if it was found in the last minute and fits the address shown.
function freshToken(state) {
  const item = Array.isArray(state.history) ? state.history[0] : null;
  if (!item || !item.token || Date.now() - item.detectedAt > FOUND_SHOWN_MS) return "";
  const s = settingsOf(state);
  return Lib.matchTargetUrl(item.url, s.targetPrefix, { aliasPrefixes: s.aliasPrefixes }) ? item.token : "";
}

function syncGap(view, endsAt, remainSec, intervalSec, token) {
  els.gapFill.classList.toggle("found-now", Boolean(token));
  setText(els.gapFill, token);
  if (token) return;
  if (cycle.endsAt !== endsAt) cycle = { endsAt, totalSec: Math.max(intervalSec, remainSec, 1) };
  const done = view === "watching" && endsAt > 0 ? 1 - remainSec / cycle.totalSec : 0;
  els.gapFill.style.width = `${Math.max(0, Math.min(100, Math.round(done * 100)))}%`;
}

function buildStatusModel(state, view, s, checkSec, waitSec) {
  const armed = view === "watching" && s.pauseAfterAutoOpen && s.autoOpen ? ` \u00b7 ${t("stopsAfterOne")}` : "";
  const checkText = checkSec > 0 ? t("nextCheckIn", checkSec) : t("checkingNow");
  const MODELS = {
    first: { title: t("chooseLinkFirst") },
    paused: { title: t("paused"), detail: state.lastAutoPausedToken ? t("pausedAfterOpening", state.lastAutoPausedToken) : "" },
    blocked: { title: t("noXAccess"), noticeText: t("noticeBlocked"), showStop: true, showAllow: true },
    auth: { title: t("signInToX"), noticeText: t("noticeAuth"), showStop: true, showOpenX: true },
    lost: { title: t("notWatching"), noticeText: t("noticeLost"), showStop: true },
    waiting: { title: t("waitingForX"), detail: t("watchingAgainIn", Lib.formatCountdownShort(waitSec)), noticeText: t("noticeWaiting"), showRetry: true },
    watching: { title: t("watching"), detail: `${checkText}${armed}` },
  };
  return MODELS[view];
}

function syncStatus(state) {
  const s = settingsOf(state), now = Date.now(), view = viewOf(state);
  const running = view === "watching" || view === "waiting";
  els.app.dataset.state = view;
  els.app.toggleAttribute("data-awake", running);

  const nextEndsAt = view === "watching" ? Number(state.nextReloadAt) || 0 : 0;
  const waitEndsAt = view === "waiting" ? Number(state.rateLimitedUntil) || 0 : 0;
  const checkSec = nextEndsAt > 0 ? Math.max(0, Math.ceil((nextEndsAt - now) / 1000)) : 0;
  const waitSec = waitEndsAt > 0 ? Math.max(0, Math.ceil((waitEndsAt - now) / 1000)) : 0;
  const model = buildStatusModel(state, view, s, checkSec, waitSec);
  const detail = model.detail || "", noticeText = model.noticeText || "";

  setText(els.statusText, model.title);
  setText(els.statusDetail, detail);
  els.statusDetail.hidden = !detail;

  setText(els.toggleBtn, t(running ? "pause" : view === "lost" ? "resume" : "startWatching"));
  els.toggleBtn.classList.toggle("go", !running);
  els.toggleBtn.hidden = view === "first" || view === "blocked" || view === "auth";

  els.openSearchBtn.hidden = view === "first" || view === "blocked" || view === "lost" || !hasXAccess;
  els.notice.hidden = !noticeText;
  setText(els.noticeText, noticeText);
  els.stopBtn.hidden = !model.showStop;
  els.resumeXBtn.hidden = !model.showOpenX;
  els.retryNowBtn.hidden = !model.showRetry;
  els.allowBtn.hidden = !model.showAllow;

  syncGap(view, nextEndsAt, checkSec, s.intervalSec, running ? freshToken(state) : "");
  return { view, nextEndsAt, waitEndsAt };
}

function describeAge(item) {
  if (item.ageUnknown) return { text: t("unknownTime"), ts: null };
  const ts = Number.isFinite(item.publishedAt) ? item.publishedAt : item.detectedAt;
  return { text: Lib.formatAge(ts), ts };
}

const formatAuthor = (item) => (!item.author ? t("unknownAuthor") : item.author.startsWith("@") ? item.author : `@${item.author}`);

function siteLabelForItem(item, s) {
  const itemHost = hostOfUrl(item.url);
  if (!itemHost) return "";
  const spec = Lib.parseTargetSpec(s.targetPrefix, { aliasPrefixes: s.aliasPrefixes });
  return !spec || !spec.hosts.includes(itemHost) ? itemHost : "";
}

function buildRow(item, s) {
  const row = els.rowTemplate.content.firstElementChild.cloneNode(true);
  const get = (sel) => row.querySelector(sel);
  const name = item.token || "link";
  row.dataset.key = item.key || item.url;
  row.classList.toggle("new", !item.opened);

  const code = get(".code"), open = get(".open");
  Object.assign(code, { href: item.url, textContent: name, title: item.url });
  open.href = item.url;
  open.setAttribute("aria-label", t("openLabel", name));
  if (!item.opened) code.tabIndex = -1;

  for (const link of [code, open]) {
    link.addEventListener("click", (event) => {
      if (event.button !== 0) return;
      const plainClick = !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
      if (settingsOf(currentState).openInBackground && plainClick) {
        event.preventDefault();
        const hadFocus = document.activeElement === link;
        send({ type: "OPEN_LINK", url: item.url, background: true, key: item.key }).then((res) => {
          if (!res || res.ok === false) return showFeedback(t("openFailed"), true);
          if (!item.opened) { item.opened = true; row.classList.remove("new"); code.tabIndex = 0; if (hadFocus) code.focus(); }
          showFeedback(t("openedInBackground"));
          send({ type: "GET_STATE" }).then(render);
        });
        return;
      }
      if (!item.opened) send({ type: "MARK_OPENED", key: item.key });
    });
    link.addEventListener("auxclick", (e) => { if (e.button === 1 && !item.opened) send({ type: "MARK_OPENED", key: item.key }); });
  }

  const siteText = siteLabelForItem(item, s), site = get(".site");
  site.hidden = !siteText;
  site.textContent = siteText;
  get(".author").textContent = formatAuthor(item);

  const age = describeAge(item), ageEl = get(".age");
  ageEl.textContent = age.text;
  if (age.ts) ageEl.dataset.ts = String(age.ts);
  else if (!item.opened) ageEl.title = t("unknownTimeHint");

  const snippetText = typeof item.snippet === "string" ? item.snippet.trim() : "", snippet = get(".snippet");
  snippet.hidden = !snippetText;
  snippet.textContent = snippetText;
  if (snippetText) snippet.title = snippetText;

  const copy = get(".copy");
  copy.setAttribute("aria-label", t("copyLabel", name));
  copy.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(item.url); showFeedback(t("linkCopied")); }
    catch { showFeedback(t("copyFailed"), true); }
  });

  const post = get(".post"), postUrl = item.postUrl || item.tweetUrl;
  if (Lib.isSafeHttpsUrl(postUrl)) { post.href = postUrl; post.setAttribute("aria-label", t("seePostLabel", name)); }
  else { post.classList.add("ghost"); post.setAttribute("aria-hidden", "true"); post.tabIndex = -1; }
  return row;
}

function captureHistoryFocus() {
  const active = document.activeElement;
  if (!active || !els.historyList.contains(active)) return null;
  const row = active.closest(".row");
  const selector = row && row.dataset.key && [".open", ".code", ".copy", ".post"].find((sel) => active.matches(sel));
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
  setText(els.foundTitle, tCount("linksFound", list.length));
  setText(els.empty, s.maxAgeSec > 0 ? t("noLinksSkipping", describeDuration(s.maxAgeSec)) : t("noLinksYet"));

  const signature = JSON.stringify([s.targetPrefix, canonicalAliasesKey(s.aliasPrefixes), list.map((it) => [it.key, it.url, it.opened, it.snippet || ""])]);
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
  syncFilterBar(s);

  const editing = document.activeElement === els.targetPrefix || els.prefixError.textContent || suggestedPrefix || (first && choosingOther);
  if (!editing) setPrefixValue(s.targetPrefix);

  if (document.activeElement !== els.intervalSec) els.intervalSec.value = String(s.intervalSec);
  if (document.activeElement !== els.maxAgeSec) els.maxAgeSec.value = String(s.maxAgeSec);
  for (const key of CHECKBOXES) els[key].checked = s[key];
  els.autoOpen.parentElement.title = t(s.openInBackground ? "openInBackgroundTab" : "openInTab");

  const seen = Number(state.seenCount) || 0;
  setText(els.seenText, seen > 0 ? tCount("seenCount", seen) : t("seenNone"));
  els.clearSeenBtn.disabled = seen === 0;
  renderHistory(state, view);
}

async function commitTargetPrefixUnlocked(keepAsTyped = false) {
  const raw = els.targetPrefix.value.trim();
  const { cleaned, preset, normalized, shorter } = resolvePrefixInput(raw, keepAsTyped);
  suggest(shorter);
  if (shorter) { els.keepTypedBtn.hidden = !cleaned; return false; }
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
  const prefixChanged = cur.targetPrefix !== normalized;
  const changed = prefixChanged || canonicalAliasesKey(cur.aliasPrefixes) !== canonicalAliasesKey(nextAliases);
  const wasActive = isActiveView(currentState);
  const patch = { targetPrefix: normalized, aliasPrefixes: nextAliases };
  let notifyOnlyDefault = false, restoredFilter = "";

  const keepDraft = hasUnsavedFilterDraft(cur);
  if (prefixChanged) {
    if (filterEditorOpen && !keepDraft) closeFilterEditor();
    restoredFilter = getRememberedFilter(normalized);
    patch.queryFilter = restoredFilter;
    if (preset) {
      Object.assign(patch, preset.defaults || {});
      notifyOnlyDefault = Boolean(preset.defaults && preset.defaults.autoOpen === false);
    } else if (matchingPreset(cur)) {
      patch.autoOpen = false;
      notifyOnlyDefault = true;
    }
  }

  const ok = await updateSettings(patch);
  if (ok && changed) {
    const base = t(`${wasActive ? "linkUpdated" : "linkSaved"}${notifyOnlyDefault ? "Notify" : ""}`);
    showFeedback(restoredFilter && !keepDraft ? `${base} ${t("filterRestored")}` : base);
  }
  return ok;
}

const commitTargetPrefix = (keepAsTyped = false) => enqueueAction(() => commitTargetPrefixUnlocked(keepAsTyped));

async function toggleWatchingUnlocked(forceEnable = null) {
  if (!currentState) return sayNoAnswer();
  const s = settingsOf(currentState);
  const nextEnabled = typeof forceEnable === "boolean" ? forceEnable : !isActiveView(currentState);
  if (nextEnabled && !els.address.hidden && els.targetPrefix.value.trim() !== s.targetPrefix) {
    if (!(await commitTargetPrefixUnlocked())) return;
  }
  if (nextEnabled && filterEditorOpen) {
    if (!(await commitFilterEditorUnlocked({ showSavedFeedback: false, restoreFocus: false }))) return;
  }
  const next = await send({ type: "TOGGLE_ENABLED", enabled: nextEnabled });
  if (!next || next.ok === false) {
    return showFeedback(t(next && next.reason === "no_access" ? "accessFirst" : nextEnabled ? "startFailed" : "pauseFailed"), true);
  }
  render(next);
}

function onStartOrToggleClick(button) {
  if (button.ariaBusy === "true") return;
  if (!currentState) return sayNoAnswer();
  const s = settingsOf(currentState);
  // Firefox MV3 first-run & paused start: request X permission synchronously before any await.
  if (!isActiveView(currentState) && !hasXAccess) {
    const typed = els.targetPrefix.value.trim();
    if (!els.address.hidden && typed !== s.targetPrefix && !resolvePrefixInput(typed).ready) {
      return void runOnce(button, () => commitTargetPrefix());
    }
    if (filterEditorOpen) {
      const check = Lib.validateQueryFilter(els.filterInput.value.trim());
      if (!check.ok) { setFilterError(check.error || t("filterInvalid")); els.filterInput.focus(); return; }
    }
    return requestXAccess(button, { onGranted: () => enqueueAction(() => toggleWatchingUnlocked(true)) });
  }
  runOnce(button, () => enqueueAction(() => toggleWatchingUnlocked()));
}

function bindMainControls() {
  for (const button of [els.toggleBtn, els.startBtn]) button.addEventListener("click", () => onStartOrToggleClick(button));
  els.stopBtn.addEventListener("click", () => runOnce(els.stopBtn, () => sendAndRender({ type: "TOGGLE_ENABLED", enabled: false }, t("pauseFailed"))));
  els.resumeXBtn.addEventListener("click", () => runOnce(els.resumeXBtn, () => sendAndRender({ type: "OPEN_OR_FOCUS_SEARCH", enable: true }, t("openSearchFailed"))));
  els.openSearchBtn.addEventListener("click", () => runOnce(els.openSearchBtn, () => sendAndRender({ type: "OPEN_OR_FOCUS_SEARCH", enable: false }, t("openSearchFailed"))));
  els.retryNowBtn.addEventListener("click", () => runOnce(els.retryNowBtn, () => sendAndRender({ type: "RETRY_NOW" }, t("retryFailed"), t("retrying"))));
  els.allowBtn.addEventListener("click", () => requestXAccess(els.allowBtn, {
    grantedText: t("accessAllowed"),
    onGranted: async () => {
      const next = await send({ type: "TOGGLE_ENABLED", enabled: true });
      render(next && next.ok !== false ? next : currentState);
    },
  }));
  document.addEventListener("pointerdown", () => (usingKeyboard = false), true);
  document.addEventListener("keydown", (event) => {
    usingKeyboard = true;
    if (event.key !== "Escape" || !els.presetMenu.hidden) return;
    if (filterEditorOpen && els.settingsView.hidden) { event.preventDefault(); closeFilterEditor({ restoreFocus: true }); }
    else if (!els.settingsView.hidden) { event.preventDefault(); showSettings(false); }
  }, true);
}

function bindAddressAndMenu() {
  els.presetBtn.addEventListener("click", () => togglePresetMenu(els.presetMenu.hidden));
  els.presetBtn.addEventListener("keydown", (e) => { if (e.key === "ArrowDown") { e.preventDefault(); togglePresetMenu(true); } });
  els.presetMenu.addEventListener("keydown", (e) => {
    const items = [...els.presetMenu.querySelectorAll("button")];
    if (!items.length) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) { e.preventDefault(); items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus(); }
    else if (e.key === "Home" || e.key === "End") { e.preventDefault(); items.at(e.key === "Home" ? 0 : -1).focus(); }
    else if (e.key === "Escape") { e.preventDefault(); togglePresetMenu(false); els.presetBtn.focus(); }
  });
  for (const ev of ["focusin", "mousedown"]) document.addEventListener(ev, (e) => { if (!els.address.contains(e.target)) togglePresetMenu(false); });
  els.address.addEventListener("mousedown", (e) => {
    if (document.activeElement === els.targetPrefix || e.target.closest("button")) return;
    e.preventDefault();
    els.targetPrefix.focus();
    els.targetPrefix.select();
  });
  els.targetPrefix.addEventListener("input", () => { setPrefixError(""); suggest(""); els.prefixHint.hidden = els.app.dataset.state !== "first"; syncPrefixWidth(); });
  els.targetPrefix.addEventListener("change", () => commitTargetPrefix());
  els.targetPrefix.addEventListener("blur", () => {
    if (currentState && currentState.settings.enabled && !els.targetPrefix.value.trim()) setPrefixValue(currentState.settings.targetPrefix);
  });
  els.targetPrefix.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); els.targetPrefix.blur(); } });
  els.useSuggestionBtn.addEventListener("click", () => runOnce(els.useSuggestionBtn, async () => { setPrefixValue(suggestedPrefix); await commitTargetPrefix(true); }));
  els.keepTypedBtn.addEventListener("click", () => runOnce(els.keepTypedBtn, () => commitTargetPrefix(true)));
}

function bindFilterControls() {
  const applyFilter = () => runOnce(els.applyFilterBtn, () => enqueueAction(() => commitFilterEditorUnlocked({ showSavedFeedback: true, restoreFocus: true })));
  els.addFilterBtn.addEventListener("click", () => openFilterEditor(false));
  els.editFilterBtn.addEventListener("click", () => openFilterEditor(true));
  els.clearFilterBtn.addEventListener("click", () => runOnce(els.clearFilterBtn, async () => {
    if (await updateSettings({ queryFilter: "" })) showFeedback(t("filterCleared"));
  }));
  els.applyFilterBtn.addEventListener("click", applyFilter);
  els.cancelFilterBtn.addEventListener("click", () => closeFilterEditor({ restoreFocus: true }));
  els.filterInput.addEventListener("input", () => setFilterError(""));
  els.filterInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); applyFilter(); } });
}

function bindSettingsControls() {
  els.openSettingsBtn.addEventListener("click", () => showSettings(true));
  els.closeSettingsBtn.addEventListener("click", () => showSettings(false));
  for (const [key, fmt] of [["intervalSec", (v) => t("intervalSaved", v)], ["maxAgeSec", () => t("saved")]]) {
    els[key].addEventListener("change", async () => {
      const raw = els[key].value.trim();
      if (raw === "") { if (currentState && currentState.settings) els[key].value = String(currentState.settings[key]); return; }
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
  els.testAlertBtn.addEventListener("click", () => runOnce(els.testAlertBtn, async () => {
    const res = await send({ type: "TEST_ALERT" });
    if (!res || (!res.soundOk && !res.notificationOk)) showFeedback(t("alertFailed"), true);
    else if (res.soundOk && res.notificationOk) showFeedback(t("alertSent"));
    else if (res.soundOk) showFeedback(t("alertNoNotification"), true);
    else showFeedback(t("alertNoSound"), true);
  }));
  els.clearSeenBtn.addEventListener("click", () => runOnce(els.clearSeenBtn, () => sendAndRender({ type: "CLEAR_SEEN" }, t("seenClearFailed"), t("seenCleared"))));
  els.clearHistoryBtn.addEventListener("click", () => runOnce(els.clearHistoryBtn, () => sendAndRender({ type: "CLEAR_HISTORY" }, t("listClearFailed"), t("listCleared"))));
}

function bindRuntimeMessages() {
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (!sender || sender.id !== chrome.runtime.id || sender.tab || !msg || typeof msg !== "object") return;
    if (msg.type === "STATE_UPDATED" && msg.state) render(msg.state);
    else if (msg.type === "NEW_MATCH") send({ type: "GET_STATE" }).then(render);
  });
}

async function init() {
  translatePage();
  buildPicker();
  bindMainControls();
  bindAddressAndMenu();
  bindFilterControls();
  bindSettingsControls();
  bindRuntimeMessages();
  for (const ev of [chrome.permissions.onAdded, chrome.permissions.onRemoved]) ev.addListener(async () => { await refreshPermissions(); render(currentState); });
  await refreshPermissions();
  render(await send({ type: "GET_STATE" }));
  if (!currentState) sayNoAnswer();

  let tick = 0;
  setInterval(() => {
    tick += 1;
    if (!currentState) return;
    const { view, nextEndsAt, waitEndsAt } = syncStatus(currentState);
    const now = Date.now(), deadline = view === "waiting" ? waitEndsAt : nextEndsAt;
    if ((view === "watching" || view === "waiting") && now - lastPollAt > (deadline > 0 && now >= deadline ? 1500 : 5000)) {
      lastPollAt = now;
      send({ type: "GET_STATE" }).then(render);
    }
    if (tick % 5 === 0) for (const el of els.historyList.querySelectorAll("[data-ts]")) setText(el, Lib.formatAge(Number(el.dataset.ts)));
  }, 1000);
}

init();
