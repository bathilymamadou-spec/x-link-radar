"use strict";

const Lib = globalThis.XLinkRadarLib;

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
    "retryNowBtn",
    "allowBtn",
    "picker",
    "address",
    "targetPrefix",
    "gap",
    "gapFill",
    "presetBtn",
    "presetMenu",
    "prefixHint",
    "suggestion",
    "suggestionText",
    "useSuggestionBtn",
    "keepTypedBtn",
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
    "intervalSec",
    "maxAgeSec",
    "pauseAfterAutoOpen",
    "ignoreQuoted",
    "testAlertBtn",
    "seenText",
    "clearSeenBtn",
    "presetTemplate",
    "rowTemplate",
    "feedback",
  ].map((id) => [id, document.getElementById(id)])
);

const CHECKBOXES = [
  "autoOpen",
  "pauseAfterAutoOpen",
  "soundEnabled",
  "notificationsEnabled",
  "ignoreQuoted",
];
const FOUND_SHOWN_MS = 60000;
const X_ORIGINS = ["https://x.com/*", "https://twitter.com/*"];

let currentState = null;
let hasXAccess = true;
let feedbackTimer = null;
let choosingOther = false;
let usingKeyboard = false;
let suggestedPrefix = "";
let lastPollAt = 0;
let cycle = { endsAt: 0, totalSec: 1 };

function isSafeHttpsUrl(url) {
  return typeof url === "string" && /^https:\/\//i.test(url);
}

function showFeedback(text, isError = false) {
  els.feedback.textContent = text;
  if (feedbackTimer) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    els.feedback.textContent = "";
  }, Math.max(isError ? 5000 : 2800, text.length * 80));
}

// Runs one click at a time. The button is not disabled meanwhile, since that
// would drop the keyboard focus; if it is gone afterwards, the focus moves on.
async function runOnce(button, task) {
  if (button.ariaBusy === "true") return;
  button.ariaBusy = "true";
  try {
    await task();
  } finally {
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
  return { ...Lib.DEFAULT_SETTINGS, ...(state && state.settings) };
}

// The browser can hold back the access to X, and people can turn it off. The
// extension then only runs on the page when its icon is clicked, until a reload.
async function checkXAccess() {
  try {
    hasXAccess = await chrome.permissions.contains({ origins: [X_ORIGINS[0]] });
  } catch {
    hasXAccess = true;
  }
}

function viewOf(state) {
  if (!hasXAccess) return "blocked";
  if (!state.started && !state.settings.enabled) return "first";
  if (!state.settings.enabled) return "paused";
  if (state.watchedTabId == null) return "lost";
  if ((Number(state.rateLimitedUntil) || 0) > Date.now()) return "waiting";
  return "watching";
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
  return "That isn't the start of a link. Try something like claude.ai/referral/";
}

function suggest(prefix) {
  suggestedPrefix = prefix;
  els.suggestion.hidden = !prefix;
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

async function choosePreset(preset) {
  choosingOther = false;
  suggest("");
  setPrefixError("");
  const ok = await updateSettings({ targetPrefix: preset.prefix });
  if (ok) setPrefixValue(preset.prefix);
  return ok;
}

function buildPicker() {
  const options = [...Lib.PRESETS, { id: "other", label: "Another link", prefix: "" }];
  for (const option of options) {
    const label = document.createElement("label");
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "preset";
    radio.value = option.id;
    const hint = document.createElement("span");
    hint.textContent = option.prefix;
    label.append(radio, option.label, hint);
    radio.addEventListener("change", () => {
      if (option.prefix) {
        choosePreset(option);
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

function buildPresetMenu() {
  for (const preset of [...Lib.PRESETS, { label: "Another link", prefix: "" }]) {
    const item = els.presetTemplate.content.firstElementChild.cloneNode(true);
    item.dataset.prefix = preset.prefix;
    item.querySelector(".name").textContent = preset.label;
    item.querySelector(".hint").textContent = preset.prefix;
    item.addEventListener("click", async () => {
      togglePresetMenu(false);
      if (!preset.prefix) {
        els.targetPrefix.focus();
        els.targetPrefix.select();
        showFeedback("Paste the start of the link, without the code at the end.");
        return;
      }
      els.presetBtn.focus();
      if (await choosePreset(preset)) showFeedback(`Looking for ${preset.label} links.`);
    });
    els.presetMenu.append(item);
  }
}

function togglePresetMenu(open) {
  els.presetMenu.hidden = !open;
  els.presetBtn.setAttribute("aria-expanded", String(open));
  if (open) {
    const items = [...els.presetMenu.children];
    (items.find((i) => i.getAttribute("aria-checked") === "true") || items[0]).focus();
  }
}

function showSettings(open) {
  els.settingsView.hidden = !open;
  els.mainView.hidden = open;
  (open ? els.closeSettingsBtn : els.openSettingsBtn).focus();
}

// The latest link, if it was found in the last minute and fits the address shown.
function freshToken(state) {
  const item = Array.isArray(state.history) ? state.history[0] : null;
  if (!item || !item.token || Date.now() - item.detectedAt > FOUND_SHOWN_MS) return "";
  return Lib.matchTargetUrl(item.url, state.settings.targetPrefix) ? item.token : "";
}

// The line after the address fills up until the next check. A link found in the
// last minute completes the address instead.
function syncGap(view, endsAt, remainSec, intervalSec, token) {
  els.gapFill.classList.toggle("found-now", Boolean(token));
  setText(els.gapFill, token);
  if (token) return;
  if (cycle.endsAt !== endsAt) {
    cycle = { endsAt, totalSec: Math.max(intervalSec, remainSec) };
  }
  const done = view === "watching" ? 1 - remainSec / cycle.totalSec : 0;
  els.gapFill.style.width = `${Math.round(done * 100)}%`;
}

function syncStatus(state) {
  const s = settingsOf(state);
  const view = viewOf(state);
  els.app.dataset.state = view;
  els.app.toggleAttribute("data-awake", view === "watching" || view === "waiting");

  const checkSec = Math.max(0, Math.ceil(((Number(state.nextReloadAt) || 0) - Date.now()) / 1000));
  const waitSec = Math.max(0, Math.ceil(((Number(state.rateLimitedUntil) || 0) - Date.now()) / 1000));

  const text = {
    first: ["Choose a link to look for", ""],
    paused: ["Paused", ""],
    lost: ["Not watching", ""],
    blocked: ["No access to X", ""],
    waiting: ["Waiting for X", `Watching again in ${Lib.formatCountdownShort(waitSec)}`],
    watching: ["Watching", checkSec > 0 ? `Next check in ${checkSec}s` : "Checking now"],
  }[view];
  setText(els.statusText, text[0]);
  setText(els.statusDetail, text[1]);
  els.statusDetail.hidden = !text[1];

  const running = view === "watching" || view === "waiting";
  setText(els.toggleBtn, running ? "Pause" : view === "lost" ? "Resume" : "Start watching");
  els.toggleBtn.classList.toggle("go", !running);
  els.toggleBtn.hidden = view === "first" || view === "blocked";

  els.notice.hidden = !["lost", "waiting", "blocked"].includes(view);
  els.stopBtn.hidden = view !== "lost";
  els.retryNowBtn.hidden = view !== "waiting";
  els.allowBtn.hidden = view !== "blocked";
  setText(
    els.noticeText,
    view === "lost"
      ? "The X tab left the search page. Check you're signed in to X, then resume."
      : view === "waiting"
        ? "X limits how often you can search."
        : view === "blocked"
          ? "Your browser only lets this run on X when you click the icon, so it stops at each reload."
          : ""
  );

  syncGap(view, state.nextReloadAt, checkSec, s.intervalSec, freshToken(state));
  return view;
}

function describeAge(item) {
  if (item.ageUnknown) return { text: "Time unknown", ts: null };
  const ts = Number.isFinite(item.publishedAt) ? item.publishedAt : item.detectedAt;
  return { text: Lib.formatAge(ts), ts };
}

function buildRow(item) {
  const row = els.rowTemplate.content.firstElementChild.cloneNode(true);
  const get = (selector) => row.querySelector(selector);
  const name = item.token || "link";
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
    // "auxclick" is the middle button, which opens links too.
    for (const type of ["click", "auxclick"]) {
      link.addEventListener(type, (event) => {
        if (event.button !== 2 && !item.opened) send({ type: "MARK_OPENED", key: item.key });
      });
    }
  }

  get(".author").textContent = item.author ? `@${item.author}` : "Unknown author";
  const age = describeAge(item);
  get(".age").textContent = age.text;
  if (age.ts) get(".age").dataset.ts = String(age.ts);
  else if (!item.opened) get(".age").title = "Not opened automatically, it could be an old post.";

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
  if (isSafeHttpsUrl(item.tweetUrl)) {
    post.href = item.tweetUrl;
    post.setAttribute("aria-label", `See the post for ${name}`);
  } else {
    post.style.visibility = "hidden";
  }
  return row;
}

let shownHistory = "";

function renderHistory(state, view) {
  const list = (Array.isArray(state.history) ? state.history : []).filter(
    (item) => item && isSafeHttpsUrl(item.url)
  );
  els.found.hidden = list.length === 0;
  els.empty.hidden = list.length > 0 || view === "first";
  setText(els.foundTitle, `${plural(list.length, "link")} found`);

  const maxAge = settingsOf(state).maxAgeSec;
  setText(
    els.empty,
    maxAge > 0
      ? `No links yet. Posts older than ${describeDuration(maxAge)} are skipped.`
      : "No links yet."
  );

  // Rebuilding an unchanged list would lose the scroll position and the focus.
  const signature = JSON.stringify(list.map((item) => [item.key, item.url, item.opened]));
  if (signature === shownHistory) return;
  shownHistory = signature;
  els.historyList.replaceChildren(...list.map(buildRow));
}

function render(state) {
  if (!state || typeof state !== "object" || !state.settings) return;
  currentState = state;
  const s = settingsOf(state);
  const view = syncStatus(state);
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
  for (const item of els.presetMenu.children) {
    item.setAttribute("aria-checked", String(item.dataset.prefix === (preset ? preset.prefix : "")));
  }

  const editing =
    document.activeElement === els.targetPrefix || els.prefixError.textContent || suggestedPrefix || (first && choosingOther);
  if (!editing) setPrefixValue(s.targetPrefix);

  if (document.activeElement !== els.intervalSec) {
    els.intervalSec.value = String(s.intervalSec);
  }
  if (document.activeElement !== els.maxAgeSec) {
    els.maxAgeSec.value = String(s.maxAgeSec);
  }
  for (const key of CHECKBOXES) els[key].checked = s[key];

  const seen = Number(state.seenCount) || 0;
  setText(els.seenText, seen > 0 ? `${plural(seen, "link")} already seen` : "No links seen yet");
  els.clearSeenBtn.disabled = seen === 0;

  renderHistory(state, view);
}

async function updateSettings(patch) {
  const next = await send({ type: "UPDATE_SETTINGS", settings: patch });
  if (!next || next.ok === false) {
    showFeedback("Could not save settings.", true);
    return false;
  }
  render(next);
  return true;
}

async function commitTargetPrefix(keepAsTyped = false) {
  const raw = els.targetPrefix.value.trim();
  const cleaned = Lib.normalizeTargetPrefix(raw);
  // Pasting a whole link, or just the site, of a preset means the preset itself.
  const fullUrl = `https://${raw.replace(/^https?:\/\//i, "")}`;
  const preset = Lib.PRESETS.find(
    (p) => Lib.matchTargetUrl(fullUrl, p.prefix) || (cleaned && p.prefix.startsWith(cleaned))
  );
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
  const changed = currentState && currentState.settings.targetPrefix !== normalized;
  const ok = await updateSettings({ targetPrefix: normalized });
  if (ok && changed) showFeedback("Saved.");
  return ok;
}

function sayNoAnswer() {
  showFeedback("The extension isn't answering. Close this and open it again.", true);
}

async function toggleWatching() {
  if (!currentState) {
    sayNoAnswer();
    return;
  }
  const running = currentState.settings.enabled && currentState.watchedTabId != null;
  // Don't start on the old address when the one just typed is refused.
  if (!running && els.targetPrefix.value.trim() !== currentState.settings.targetPrefix) {
    if (!(await commitTargetPrefix())) return;
  }
  const next = await send({ type: "TOGGLE_ENABLED", enabled: !running });
  if (!next || next.ok === false) {
    showFeedback(running ? "Could not pause." : "Could not start.", true);
    return;
  }
  render(next);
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

  document.addEventListener("pointerdown", () => (usingKeyboard = false), true);
  document.addEventListener(
    "keydown",
    (event) => {
      usingKeyboard = true;
      if (event.key === "Escape" && !els.settingsView.hidden) {
        event.preventDefault();
        showSettings(false);
      }
    },
    true
  );

  els.openSettingsBtn.addEventListener("click", () => showSettings(true));
  els.closeSettingsBtn.addEventListener("click", () => showSettings(false));

  els.presetBtn.addEventListener("click", () => togglePresetMenu(els.presetMenu.hidden));
  els.presetBtn.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    togglePresetMenu(true);
  });
  els.presetMenu.addEventListener("keydown", (event) => {
    const items = [...els.presetMenu.children];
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
        showFeedback("Could not reload X.", true);
        return;
      }
      render(next);
      showFeedback("Reloading X.");
    })
  );

  els.allowBtn.addEventListener("click", () =>
    runOnce(els.allowBtn, async () => {
      // Nothing may be awaited before this: browsers only ask right after a click.
      await chrome.permissions.request({ origins: X_ORIGINS }).catch(() => {});
      await checkXAccess();
      render(currentState);
      if (hasXAccess) showFeedback("Access allowed.");
      else showFeedback("Not allowed. You can also do it in the extension's permissions.", true);
    })
  );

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
    els[key].addEventListener("change", () => {
      updateSettings({ [key]: els[key].checked });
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
  buildPresetMenu();
  bindEvents();
  for (const event of [chrome.permissions.onAdded, chrome.permissions.onRemoved]) {
    event.addListener(async () => {
      await checkXAccess();
      render(currentState);
    });
  }
  await checkXAccess();
  render(await send({ type: "GET_STATE" }));
  if (!currentState) sayNoAnswer();

  let tick = 0;
  setInterval(() => {
    tick += 1;
    if (!currentState) return;
    const view = syncStatus(currentState);

    // The page picks its next check after each reload and can move it meanwhile.
    const now = Date.now();
    const pollMs = now >= (currentState.nextReloadAt || 0) ? 1500 : 5000;
    if (view === "watching" && now - lastPollAt > pollMs) {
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
