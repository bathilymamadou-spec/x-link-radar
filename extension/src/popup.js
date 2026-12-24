"use strict";

const Lib = globalThis.XLinkRadarLib;

const els = {
  statusBadge: document.getElementById("statusBadge"),
  toggleBtn: document.getElementById("toggleBtn"),
  openSearchBtn: document.getElementById("openSearchBtn"),
  rateLimitBanner: document.getElementById("rateLimitBanner"),
  rateLimitText: document.getElementById("rateLimitText"),
  retryNowBtn: document.getElementById("retryNowBtn"),
  targetPrefix: document.getElementById("targetPrefix"),
  presetRow: document.getElementById("presetRow"),
  intervalSec: document.getElementById("intervalSec"),
  maxAgeSec: document.getElementById("maxAgeSec"),
  autoOpen: document.getElementById("autoOpen"),
  pauseAfterAutoOpen: document.getElementById("pauseAfterAutoOpen"),
  soundEnabled: document.getElementById("soundEnabled"),
  notificationsEnabled: document.getElementById("notificationsEnabled"),
  ignoreQuoted: document.getElementById("ignoreQuoted"),
  testAlertBtn: document.getElementById("testAlertBtn"),
  clearSeenBtn: document.getElementById("clearSeenBtn"),
  seenCount: document.getElementById("seenCount"),
  hitsCount: document.getElementById("hitsCount"),
  clearHistoryBtn: document.getElementById("clearHistoryBtn"),
  historyList: document.getElementById("historyList"),
  feedback: document.getElementById("feedback"),
};

let currentState = null;
let feedbackTimer = null;
let lastRejectedAt = 0;

function isSafeHttpsUrl(url) {
  return typeof url === "string" && /^https:\/\//i.test(url);
}

function showFeedback(text, isError = false) {
  els.feedback.textContent = text;
  els.feedback.classList.toggle("error", Boolean(isError));
  if (feedbackTimer) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    els.feedback.textContent = "";
    els.feedback.classList.remove("error");
  }, 2800);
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

function renderPresets(activePrefix) {
  els.presetRow.textContent = "";
  for (const preset of Lib.PRESETS) {
    const isActive = activePrefix === preset.prefix;
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "preset-chip";
    chip.textContent = preset.label;
    chip.setAttribute("aria-pressed", String(isActive));
    chip.classList.toggle("active", isActive);
    chip.addEventListener("click", async () => {
      chip.disabled = true;
      try {
        const next = await send({
          type: "UPDATE_SETTINGS",
          settings: { targetPrefix: preset.prefix },
        });
        if (!next || next.ok === false) {
          showFeedback("Could not switch.", true);
          return;
        }
        render(next);
        showFeedback(`Looking for ${preset.label} links.`);
      } finally {
        chip.disabled = false;
      }
    });
    els.presetRow.appendChild(chip);
  }
}

function syncStatusAndCooldown(state) {
  const s = { ...Lib.DEFAULT_SETTINGS, ...(state && state.settings) };
  const until = (state && Number(state.rateLimitedUntil)) || 0;
  const remainSec = Math.ceil((until - Date.now()) / 1000);
  const inCooldown = s.enabled && until > Date.now() && remainSec > 0;
  const lostTab = s.enabled && state.watchedTabId == null;

  els.statusBadge.classList.remove("idle", "watching", "cooldown");
  if (lostTab) {
    els.statusBadge.textContent = "Not watching";
    els.statusBadge.classList.add("cooldown");
  } else if (inCooldown) {
    els.statusBadge.textContent = "Waiting";
    els.statusBadge.classList.add("cooldown");
  } else if (s.enabled) {
    els.statusBadge.textContent = "Watching";
    els.statusBadge.classList.add("watching");
  } else {
    els.statusBadge.textContent = "Paused";
    els.statusBadge.classList.add("idle");
  }

  els.retryNowBtn.classList.toggle("hidden", lostTab);
  if (lostTab) {
    els.rateLimitBanner.classList.remove("hidden");
    els.rateLimitText.textContent =
      "The X tab left the search page. Check you're signed in to X, then click Resume.";
  } else if (inCooldown) {
    els.rateLimitBanner.classList.remove("hidden");
    els.rateLimitText.textContent = `X asked us to slow down. Resuming in ${Lib.formatCountdownShort(remainSec)}.`;
  } else {
    els.rateLimitBanner.classList.add("hidden");
  }
}

function emptyHistoryText() {
  const s = { ...Lib.DEFAULT_SETTINGS, ...(currentState && currentState.settings) };
  if (!s.enabled) return "Nothing yet. Click Start Watching.";
  return s.maxAgeSec > 0
    ? `Nothing yet. Only posts from the last ${Lib.formatCountdownShort(s.maxAgeSec)} count.`
    : "Nothing yet.";
}

function renderHistory(history) {
  const list = Array.isArray(history) ? history : [];
  els.historyList.textContent = "";

  if (list.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = emptyHistoryText();
    els.historyList.appendChild(empty);
    return;
  }

  for (const item of list) {
    if (!item || !isSafeHttpsUrl(item.url)) continue;

    const card = document.createElement("div");
    card.className = "history-item";

    const top = document.createElement("div");
    top.className = "history-top";

    const label = item.token || "link";
    const tokenLink = document.createElement("a");
    tokenLink.className = "code-badge";
    tokenLink.href = item.url;
    tokenLink.target = "_blank";
    tokenLink.rel = "noopener noreferrer";
    tokenLink.textContent = label;
    tokenLink.title = item.url;

    const age = document.createElement("span");
    age.className = "meta";
    if (item.ageUnknown) {
      age.textContent = "unknown age";
    } else {
      const ts = Number.isFinite(item.publishedAt) ? item.publishedAt : item.detectedAt;
      age.dataset.ts = String(ts);
      age.textContent = Lib.formatAge(ts);
    }

    top.append(tokenLink, age);

    const metaRow = document.createElement("div");
    metaRow.className = "meta";
    const authorText = item.author ? `@${item.author}` : "Unknown";
    const statusText = item.opened
      ? "Opened"
      : item.ageUnknown
        ? "Post date unknown, not opened"
        : "Not opened";
    metaRow.textContent = `${authorText} · ${statusText}`;

    const actions = document.createElement("div");
    actions.className = "history-actions";

    const openBtn = document.createElement("a");
    openBtn.className = "mini-btn accent";
    openBtn.href = item.url;
    openBtn.target = "_blank";
    openBtn.rel = "noopener noreferrer";
    openBtn.textContent = "Open";
    openBtn.setAttribute("aria-label", `Open ${label}`);

    const copyBtn = document.createElement("button");
    copyBtn.className = "mini-btn";
    copyBtn.type = "button";
    copyBtn.textContent = "Copy";
    copyBtn.setAttribute("aria-label", `Copy ${label}`);
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(item.url);
        showFeedback(`Copied ${label}`);
      } catch {
        showFeedback("Clipboard unavailable.", true);
      }
    });

    actions.append(openBtn, copyBtn);

    if (isSafeHttpsUrl(item.tweetUrl)) {
      const postBtn = document.createElement("a");
      postBtn.className = "mini-btn";
      postBtn.href = item.tweetUrl;
      postBtn.target = "_blank";
      postBtn.rel = "noopener noreferrer";
      postBtn.textContent = "Post";
      postBtn.setAttribute("aria-label", `See the post for ${label}`);
      actions.appendChild(postBtn);
    }

    card.append(top, metaRow, actions);
    els.historyList.appendChild(card);
  }
}

function render(state) {
  if (!state || typeof state !== "object" || !state.settings) return;
  currentState = state;
  const s = { ...Lib.DEFAULT_SETTINGS, ...state.settings };

  syncStatusAndCooldown(state);

  const isWatching = s.enabled && state.watchedTabId != null;
  els.toggleBtn.textContent = isWatching
    ? "Pause"
    : s.enabled
      ? "Resume Watching"
      : "Start Watching";
  els.toggleBtn.classList.toggle("stop", isWatching);

  if (document.activeElement !== els.targetPrefix) {
    els.targetPrefix.value = s.targetPrefix;
  }
  renderPresets(s.targetPrefix);

  if (document.activeElement !== els.intervalSec) {
    els.intervalSec.value = String(s.intervalSec);
  }
  if (document.activeElement !== els.maxAgeSec) {
    els.maxAgeSec.value = String(s.maxAgeSec);
  }

  els.autoOpen.checked = s.autoOpen;
  els.pauseAfterAutoOpen.checked = s.pauseAfterAutoOpen;
  els.soundEnabled.checked = s.soundEnabled;
  els.notificationsEnabled.checked = s.notificationsEnabled;
  els.ignoreQuoted.checked = s.ignoreQuoted;

  els.seenCount.textContent = String(state.seenCount || 0);
  els.hitsCount.textContent = String(
    Array.isArray(state.history) ? state.history.length : 0
  );

  renderHistory(state.history);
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

async function commitTargetPrefix() {
  const raw = els.targetPrefix.value.trim();
  const cleaned = Lib.normalizeTargetPrefix(raw);
  // Pasting a whole link, or just the site, of a preset means the preset itself.
  const fullUrl = `https://${raw.replace(/^https?:\/\//i, "")}`;
  const preset = Lib.PRESETS.find(
    (p) => Lib.matchTargetUrl(fullUrl, p.prefix) || (cleaned && p.prefix.startsWith(cleaned))
  );
  const normalized = preset ? preset.prefix : cleaned;
  if (!normalized) {
    if (currentState && currentState.settings) {
      els.targetPrefix.value = currentState.settings.targetPrefix;
    }
    lastRejectedAt = Date.now();
    showFeedback("That can't be watched. Try claude.ai/referral/ or site.com/redeem?code=", true);
    return false;
  }
  els.targetPrefix.value = normalized;
  const ok = await updateSettings({ targetPrefix: normalized });
  if (ok) showFeedback("Saved.");
  return ok;
}

function bindEvents() {
  els.toggleBtn.addEventListener("click", async () => {
    if (els.toggleBtn.disabled) return;
    els.toggleBtn.disabled = true;
    try {
      // Don't start on the old address when the one just typed is refused.
      const saved = currentState && currentState.settings.targetPrefix;
      const typed = els.targetPrefix.value.trim();
      if (lastRejectedAt && Date.now() - lastRejectedAt < 1000) return;
      if (typed !== saved && !(await commitTargetPrefix())) return;
      const s = currentState && currentState.settings;
      const isWatching = Boolean(s && s.enabled && currentState.watchedTabId != null);
      const next = await send({ type: "TOGGLE_ENABLED", enabled: !isWatching });
      if (!next || next.ok === false) {
        showFeedback("Could not toggle watcher.", true);
        return;
      }
      render(next);
      showFeedback(next.settings && next.settings.enabled ? "Watching X." : "Paused.");
    } finally {
      els.toggleBtn.disabled = false;
    }
  });

  els.openSearchBtn.addEventListener("click", async () => {
    els.openSearchBtn.disabled = true;
    try {
      const next = await send({ type: "OPEN_OR_FOCUS_SEARCH", enable: false });
      if (!next || next.ok === false) {
        showFeedback("Could not open X search.", true);
        return;
      }
      render(next);
    } finally {
      els.openSearchBtn.disabled = false;
    }
  });

  els.retryNowBtn.addEventListener("click", async () => {
    els.retryNowBtn.disabled = true;
    try {
      const next = await send({ type: "RETRY_NOW" });
      if (!next || next.ok === false) {
        showFeedback("Could not reload X.", true);
        return;
      }
      render(next);
      showFeedback("Reloading X...");
    } finally {
      els.retryNowBtn.disabled = false;
    }
  });

  // Select everything on the first click, so pasting replaces the old address.
  els.targetPrefix.addEventListener("mousedown", (event) => {
    if (document.activeElement === els.targetPrefix) return;
    event.preventDefault();
    els.targetPrefix.focus();
    els.targetPrefix.select();
  });
  els.targetPrefix.addEventListener("change", commitTargetPrefix);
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
    showFeedback(`Refreshing every ${els.intervalSec.value}s.`);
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
    showFeedback("Max age saved.");
  });

  const checkboxKeys = [
    "autoOpen",
    "pauseAfterAutoOpen",
    "soundEnabled",
    "notificationsEnabled",
    "ignoreQuoted",
  ];
  for (const key of checkboxKeys) {
    els[key].addEventListener("change", () => {
      updateSettings({ [key]: els[key].checked });
    });
  }

  els.testAlertBtn.addEventListener("click", async () => {
    els.testAlertBtn.disabled = true;
    try {
      const res = await send({ type: "TEST_ALERT" });
      if (!res) {
        showFeedback("Alert failed — check browser permissions.", true);
      } else if (res.soundOk && res.notificationOk) {
        showFeedback("Sent. Nothing on screen? Check Do Not Disturb and browser notifications.");
      } else if (res.soundOk) {
        showFeedback("Sound played, but notifications are blocked.", true);
      } else if (res.notificationOk) {
        showFeedback("Notification sent, but the sound could not play.", true);
      } else {
        showFeedback("Alert failed — check browser permissions.", true);
      }
    } finally {
      els.testAlertBtn.disabled = false;
    }
  });

  els.clearSeenBtn.addEventListener("click", async () => {
    const next = await send({ type: "CLEAR_SEEN" });
    if (!next || next.ok === false) {
      showFeedback("Could not clear seen links.", true);
      return;
    }
    render(next);
    showFeedback("Done. Links already seen can come up again.");
  });

  els.clearHistoryBtn.addEventListener("click", async () => {
    const next = await send({ type: "CLEAR_HISTORY" });
    if (!next || next.ok === false) {
      showFeedback("Could not clear history.", true);
      return;
    }
    render(next);
    showFeedback("History cleared.");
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
  bindEvents();
  const state = await send({ type: "GET_STATE" });
  if (state) render(state);

  let tick = 0;
  setInterval(() => {
    tick += 1;
    if (!currentState) return;
    syncStatusAndCooldown(currentState);
    if (
      tick % 5 === 0 &&
      Array.isArray(currentState.history) &&
      currentState.history.length > 0
    ) {
      // Only refresh the ages: rebuilding the list would steal keyboard focus.
      for (const el of els.historyList.querySelectorAll("[data-ts]")) {
        el.textContent = Lib.formatAge(Number(el.dataset.ts));
      }
    }
  }, 1000);
}

init();
