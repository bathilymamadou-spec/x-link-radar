(function () {
  "use strict";

  if (window.__XLR_CONTENT_LOADED__) return;
  window.__XLR_CONTENT_LOADED__ = true;

  const Lib = globalThis.XLinkRadarLib;
  if (!Lib) return;

  const TCO_KEY_RE = /^https:\/\/t\.co\/[A-Za-z0-9]{4,32}$/i;
  const TCO_URL_RE = /^https?:\/\/t\.co\/[A-Za-z0-9]+/i;
  const STATUS_HREF_RE = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,20})/;
  const MAX_SENT_KEYS = 500;
  const MAX_TCO_CACHE = 500;
  const MAX_TWEETS_PER_BATCH = 100;
  const MAX_URLS_PER_TWEET = 20;
  const MAX_TEXT_LEN = 25000;
  const MAX_AUTO_OPEN_PER_POST = 3;
  const scriptBootAt = Date.now();

  let settings = { ...Lib.DEFAULT_SETTINGS };
  let isWatchedTab = false;
  let sessionHits = 0;
  // Wall-clock deadline: background tabs throttle timers, so counting ticks drifts.
  let nextReloadAt = Date.now() + Lib.DEFAULT_SETTINGS.intervalSec * 1000;
  let rateLimitedUntil = 0;
  let rateLimitRemaining = null;
  let adaptiveIntervalSec = null;
  let lastPillClickAt = 0;
  let lastClaimAttemptAt = 0;
  let lastErrorReportAt = 0;
  let lastUrl = location.href;
  let toastTimer = null;
  let domScanTimer = null;
  let observer = null;
  let invalidated = false;
  let earlyStatus = null;

  const intervalIds = [];
  const tcoMap = Object.create(null);
  const sentKeys = new Set();
  const pendingArticles = new Set();
  let scannedArticles = new WeakSet();

  let hudHost = null;
  let hudRefs = null;
  let hudMinimized = false;

  function teardownIfInvalidated() {
    if (invalidated) return true;
    try {
      if (chrome.runtime && chrome.runtime.id) return false;
    } catch {
      // Context invalidated.
    }
    invalidated = true;
    for (const id of intervalIds) clearInterval(id);
    intervalIds.length = 0;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (domScanTimer) {
      clearTimeout(domScanTimer);
      domScanTimer = null;
    }
    if (hudHost) hudHost.style.display = "none";
    return true;
  }

  function rememberSentKey(key) {
    if (sentKeys.size >= MAX_SENT_KEYS) {
      const oldest = sentKeys.values().next().value;
      if (oldest !== undefined) sentKeys.delete(oldest);
    }
    sentKeys.add(key);
  }

  function rememberTco(shortUrl, expandedUrl) {
    if (typeof shortUrl !== "string" || typeof expandedUrl !== "string") return false;
    if (!TCO_KEY_RE.test(shortUrl)) return false;
    if (expandedUrl.length > 2048 || !/^https?:\/\//i.test(expandedUrl)) return false;
    const isNew = tcoMap[shortUrl] !== expandedUrl;

    if (!(shortUrl in tcoMap)) {
      const keys = Object.keys(tcoMap);
      if (keys.length >= MAX_TCO_CACHE) {
        const dropCount = keys.length - (MAX_TCO_CACHE - 50);
        for (let i = 0; i < dropCount; i++) {
          delete tcoMap[keys[i]];
        }
      }
    }
    tcoMap[shortUrl] = expandedUrl;
    return isNew;
  }

  function isRateLimited() {
    return Date.now() < rateLimitedUntil;
  }

  function secondsUntilReload() {
    return Math.max(0, Math.ceil((nextReloadAt - Date.now()) / 1000));
  }

  function scheduleReload() {
    nextReloadAt = Date.now() + jitteredInterval(getEffectiveIntervalSec()) * 1000;
  }

  function getEffectiveIntervalSec() {
    return Math.max(Lib.MIN_INTERVAL_SEC, settings.intervalSec, adaptiveIntervalSec || 0);
  }

  function jitteredInterval(sec) {
    const base = Math.max(Lib.MIN_INTERVAL_SEC, Number(sec) || Lib.DEFAULT_SETTINGS.intervalSec);
    return Math.max(Lib.MIN_INTERVAL_SEC, Math.round(base * (0.95 + Math.random() * 0.15)));
  }

  function isOnSearchPage() {
    return Lib.isTargetSearchUrl(location.href, settings.targetPrefix);
  }

  function shouldShowHud() {
    return isOnSearchPage();
  }

  function isActiveOnThisPage() {
    return Boolean(settings.enabled) && isWatchedTab && isOnSearchPage();
  }

  function isSearchEndpoint(endpoint) {
    return endpoint === "SearchTimeline" || endpoint === "adaptive";
  }

  function safeSendMessage(payload) {
    if (teardownIfInvalidated()) return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(response || null);
        });
      } catch {
        teardownIfInvalidated();
        resolve(null);
      }
    });
  }

  function signalMainHookReady() {
    try {
      window.postMessage(
        { source: "XLR_CONTENT", type: "READY" },
        window.location.origin
      );
    } catch {
      // Ignore postMessage failures.
    }
  }

  async function reportRateLimit(source, resetEpochSec) {
    if (!isActiveOnThisPage()) return;
    const now = Date.now();
    if (now - lastErrorReportAt < 5000) return;
    lastErrorReportAt = now;

    const next = await safeSendMessage({
      type: "REPORT_RATE_LIMIT",
      source,
      resetEpochSec: Number.isFinite(resetEpochSec) ? resetEpochSec : null,
    });
    if (next) applyState(next);
  }

  async function tryClaimWatcher() {
    if (!settings.enabled || !isOnSearchPage() || isWatchedTab) return;
    const now = Date.now();
    if (now - lastClaimAttemptAt < 4000) return;
    lastClaimAttemptAt = now;

    const state = await safeSendMessage({
      type: "CLAIM_WATCHER",
      url: location.href,
    });
    if (state) applyState(state);
  }

  function applyState(state) {
    if (!state || typeof state !== "object") return;
    const wasActive = isActiveOnThisPage();
    const prevPrefix = settings.targetPrefix;

    if (state.settings && typeof state.settings === "object") {
      settings = { ...Lib.DEFAULT_SETTINGS, ...state.settings };
    }
    if (typeof state.isWatchedTab === "boolean") {
      isWatchedTab = state.isWatchedTab;
    }
    if (typeof state.sessionHits === "number") {
      sessionHits = state.sessionHits;
    }
    if (typeof state.rateLimitedUntil === "number") {
      rateLimitedUntil = state.rateLimitedUntil;
    }

    if (prevPrefix !== settings.targetPrefix) {
      sentKeys.clear();
      scannedArticles = new WeakSet();
      pendingArticles.clear();
    }

    const nowActive = isActiveOnThisPage();
    if (!wasActive && nowActive) {
      sentKeys.clear();
      scheduleReload();
      signalMainHookReady();
      sendHeartbeat();
      queueAllArticles();
      scheduleDomScan(100);
      if (earlyStatus && Date.now() - earlyStatus.at < 30000) {
        handleSearchStatus(earlyStatus.data);
      }
      earlyStatus = null;
    } else if (nowActive && prevPrefix !== settings.targetPrefix) {
      signalMainHookReady();
      queueAllArticles();
      scheduleDomScan(100);
    } else if (secondsUntilReload() > getEffectiveIntervalSec() * 1.1 + 5) {
      scheduleReload();
    }

    syncHud();
  }

  async function refreshStateFromBackground() {
    const state = await safeSendMessage({
      type: "GET_STATE",
    });
    applyState(state);
    if (isActiveOnThisPage()) {
      sendHeartbeat();
      queueAllArticles();
      scheduleDomScan(150);
    } else if (settings.enabled && isOnSearchPage() && !isWatchedTab) {
      tryClaimWatcher();
    }
  }

  function sendHeartbeat() {
    if (!isActiveOnThisPage()) return;
    safeSendMessage({ type: "HEARTBEAT", nextReloadAt });
  }

  function sendCandidate(candidate) {
    // Someone reposting or quoting a link must not mask the original post.
    const dedupKey = candidate.key
      ? `${candidate.author}:${candidate.allowAutoOpen}:${candidate.isQuoted}:${candidate.key}`
      : "";
    if (!dedupKey || sentKeys.has(dedupKey)) return;
    rememberSentKey(dedupKey);

    safeSendMessage({
      type: "CANDIDATE_FOUND",
      ...candidate,
    }).then((res) => {
      // No answer, or the watcher changed hands: let the next scan try again.
      if (!res || ["disabled", "unauthorized", "in_flight"].includes(res.reason)) {
        sentKeys.delete(dedupKey);
      }
    });
  }

  function emitPostMatches(matches, meta) {
    if (matches.length === 0) return;
    const allowAutoOpen = matches.length <= MAX_AUTO_OPEN_PER_POST;
    const capped = matches.slice(0, MAX_AUTO_OPEN_PER_POST);
    for (const match of capped) {
      sendCandidate({
        key: match.key,
        token: match.token,
        url: match.url,
        tweetUrl: meta.tweetUrl,
        author: meta.author,
        publishedAt: meta.publishedAt,
        isQuoted: meta.isQuoted,
        isRetweet: meta.isRetweet,
        allowAutoOpen,
        source: meta.source,
      });
    }
  }

  function handleGraphQLBatch(data) {
    if (data.tcoMap && typeof data.tcoMap === "object" && !Array.isArray(data.tcoMap)) {
      const entries = Object.entries(data.tcoMap);
      const limit = Math.min(entries.length, MAX_TCO_CACHE);
      let learned = false;
      for (let i = 0; i < limit; i++) {
        if (rememberTco(entries[i][0], entries[i][1])) learned = true;
      }
      if (learned && isActiveOnThisPage()) {
        // Posts already on screen may contain short links we can only resolve now.
        scannedArticles = new WeakSet();
        queueAllArticles();
        scheduleDomScan(100);
      }
    }

    if (!isActiveOnThisPage()) return;
    if (!Array.isArray(data.tweets)) return;

    const targetPrefix = settings.targetPrefix;
    const tweetCount = Math.min(data.tweets.length, MAX_TWEETS_PER_BATCH);
    for (let i = 0; i < tweetCount; i++) {
      const tweet = data.tweets[i];
      if (!tweet || typeof tweet !== "object") continue;

      const foundKeys = new Set();
      const postMatches = [];

      if (Array.isArray(tweet.urls)) {
        const urlCount = Math.min(tweet.urls.length, MAX_URLS_PER_TWEET);
        for (let j = 0; j < urlCount; j++) {
          const entry = tweet.urls[j];
          if (!entry || typeof entry !== "object") continue;
          const candidateUrl =
            typeof entry.expandedUrl === "string"
              ? entry.expandedUrl
              : typeof entry.url === "string"
                ? entry.url
                : "";
          const match = Lib.matchTargetUrl(candidateUrl, targetPrefix);
          if (!match || foundKeys.has(match.key)) continue;
          foundKeys.add(match.key);
          postMatches.push(match);
        }
      }

      if (typeof tweet.text === "string" && tweet.text) {
        const safeText = tweet.text.slice(0, MAX_TEXT_LEN);
        const textMatches = Lib.extractTargetUrlsFromText(safeText, targetPrefix);
        for (const match of textMatches) {
          if (foundKeys.has(match.key)) continue;
          foundKeys.add(match.key);
          postMatches.push(match);
        }
      }

      const sanitized = Lib.sanitizeTweetUrl(tweet.tweetUrl);
      emitPostMatches(postMatches, {
        tweetUrl: sanitized.tweetUrl,
        author: sanitized.author,
        publishedAt: Number.isFinite(tweet.publishedAt) ? tweet.publishedAt : null,
        isQuoted: Boolean(tweet.isQuoted),
        isRetweet: Boolean(tweet.isRetweet),
        source: "graphql",
      });
    }
  }

  function extractTimeMeta(timeEl) {
    if (!timeEl) {
      return { publishedAt: null, tweetUrl: "", author: "" };
    }
    const dt = timeEl.getAttribute("datetime");
    const parsedMs = dt ? Date.parse(dt) : NaN;
    const publishedAt = Number.isFinite(parsedMs) ? parsedMs : null;

    let tweetUrl = "";
    let author = "";
    const link = timeEl.closest("a[href]");
    if (link) {
      const href = link.getAttribute("href") || "";
      const match = href.match(STATUS_HREF_RE);
      if (match) {
        author = match[1];
        tweetUrl = `https://x.com/${author}/status/${match[2]}`;
      }
    }

    return { publishedAt, tweetUrl, author };
  }

  function getArticleTimes(article) {
    const allTimes = Array.from(article.querySelectorAll("time[datetime]"));
    if (allTimes.length === 0) return { outerTime: null, allTimes };

    const outerTime =
      allTimes.find((t) => {
        const quoteWrapper = t.closest('[role="link"][tabindex="0"]');
        return !quoteWrapper || !article.contains(quoteWrapper);
      }) || allTimes[0];

    return { outerTime, allTimes };
  }

  function resolveDomTimeContext(node, article) {
    const { outerTime, allTimes } = getArticleTimes(article);
    if (!outerTime) {
      return { publishedAt: null, tweetUrl: "", author: "", isQuoted: false };
    }

    if (allTimes.length > 1) {
      let cur = node.parentElement;
      while (cur && cur !== article) {
        const isQuoteBox =
          cur.getAttribute("role") === "link" ||
          cur.getAttribute("data-testid") === "quoteTweet" ||
          cur.getAttribute("tabindex") === "0";
        if (isQuoteBox) {
          const innerTime = cur.querySelector("time[datetime]");
          if (innerTime && innerTime !== outerTime) {
            return { ...extractTimeMeta(innerTime), isQuoted: true };
          }
        }
        cur = cur.parentElement;
      }
    }

    return { ...extractTimeMeta(outerTime), isQuoted: false };
  }

  function scanArticle(article) {
    if (!article || !article.isConnected) return;
    if (scannedArticles.has(article)) return;
    if (article.closest('[data-testid="placementTracking"]')) {
      scannedArticles.add(article); // Ad.
      return;
    }
    // Still rendering: without its date we could not tell whether it is fresh.
    if (settings.maxAgeSec > 0 && !article.querySelector("time[datetime]")) return;

    const targetPrefix = settings.targetPrefix;
    const spec = Lib.parseTargetPrefix(targetPrefix);
    if (!spec) return;

    const groups = new Map();

    function addGroupMatch(ctx, match) {
      const groupKey = `${ctx.isQuoted ? "q" : "o"}:${ctx.tweetUrl}:${ctx.publishedAt}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = { ctx, seen: new Set(), matches: [] };
        groups.set(groupKey, group);
      }
      if (group.seen.has(match.key)) return;
      group.seen.add(match.key);
      group.matches.push(match);
    }

    const anchors = article.querySelectorAll("a[href]");
    for (const anchor of anchors) {
      const href = anchor.getAttribute("href") || "";
      if (!href) continue;

      const directMatch = Lib.matchTargetUrl(href, targetPrefix);
      if (directMatch) {
        addGroupMatch(resolveDomTimeContext(anchor, article), directMatch);
        continue;
      }

      if (TCO_URL_RE.test(href)) {
        const mapped = tcoMap[href];
        if (!mapped) continue;
        const parsedMapped = Lib.matchTargetUrl(mapped, targetPrefix);
        if (parsedMapped) {
          addGroupMatch(resolveDomTimeContext(anchor, article), parsedMapped);
        }
      }
    }

    const textBlocks = article.querySelectorAll('[data-testid="tweetText"]');
    for (const block of textBlocks) {
      const text = (block.textContent || "").trim().slice(0, MAX_TEXT_LEN);
      if (!text.toLowerCase().includes(spec.host)) continue;
      const extracted = Lib.extractTargetUrlsFromText(text, targetPrefix);
      if (extracted.length === 0) continue;

      const ctx = resolveDomTimeContext(block, article);
      for (const match of extracted) {
        addGroupMatch(ctx, match);
      }
    }

    scannedArticles.add(article);
    for (const group of groups.values()) {
      emitPostMatches(group.matches, {
        tweetUrl: group.ctx.tweetUrl,
        author: group.ctx.author,
        publishedAt: group.ctx.publishedAt,
        isQuoted: group.ctx.isQuoted,
        isRetweet: false,
        source: "dom",
      });
    }
  }

  function queueAllArticles() {
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    for (const article of articles) {
      if (!scannedArticles.has(article)) {
        pendingArticles.add(article);
      }
    }
  }

  function flushPendingArticles() {
    if (!isActiveOnThisPage()) {
      pendingArticles.clear();
      return;
    }
    for (const article of pendingArticles) {
      scanArticle(article);
    }
    pendingArticles.clear();
  }

  function scheduleDomScan(delayMs = 200) {
    if (domScanTimer || invalidated) return;
    domScanTimer = setTimeout(() => {
      domScanTimer = null;
      if (teardownIfInvalidated()) return;
      try {
        flushPendingArticles();
      } catch {
        // Ignore transient DOM issues.
      }
    }, delayMs);
  }

  function clickShowNewPostsPill() {
    if (!isActiveOnThisPage() || isRateLimited()) return;
    if (!Lib.isLatestSearchUrl(location.href, settings.targetPrefix)) return;
    const now = Date.now();
    if (now - lastPillClickAt < 3000) return;

    const column = document.querySelector('[data-testid="primaryColumn"]');
    if (!column) return;

    const buttons = column.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      if (btn.closest('article, [data-testid="UserCell"]')) continue;
      const label = (btn.textContent || "").trim();
      if (label && Lib.matchesShowNewPostsLabel(label)) {
        lastPillClickAt = now;
        btn.click();
        queueAllArticles();
        scheduleDomScan(450);
        return;
      }
    }
  }

  function detectXErrorScreen() {
    if (!isActiveOnThisPage() || isRateLimited()) return;
    if (Date.now() - scriptBootAt <= 3000) return;
    if (document.readyState !== "complete") return;

    const col = document.querySelector('[data-testid="primaryColumn"]');
    if (!col) return;
    if (col.querySelectorAll('article[data-testid="tweet"]').length > 0) return;
    if (!Lib.isXErrorText(col.textContent || "")) return;

    reportRateLimit("dom_error", null);
  }

  function collectArticlesFromNode(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.matches && node.matches('article[data-testid="tweet"]')) {
      pendingArticles.add(node);
      return;
    }
    if (node.closest) {
      const parentArticle = node.closest('article[data-testid="tweet"]');
      if (parentArticle) {
        scannedArticles.delete(parentArticle);
        pendingArticles.add(parentArticle);
      }
    }
    if (node.querySelectorAll) {
      const nested = node.querySelectorAll('article[data-testid="tweet"]');
      for (const art of nested) pendingArticles.add(art);
    }
  }

  function ensureObserver() {
    if (observer || !document.documentElement) return;
    observer = new MutationObserver((mutations) => {
      if (teardownIfInvalidated()) return;
      if (!isActiveOnThisPage()) return;
      let added = false;
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          collectArticlesFromNode(node);
          added = true;
        }
      }
      if (added && pendingArticles.size > 0) {
        scheduleDomScan(180);
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  }

  function mountHud() {
    if (hudHost || !document.body) return;

    hudHost = document.createElement("div");
    hudHost.id = "x-link-radar-hud";
    const shadow = hudHost.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        all: initial;
        position: fixed;
        bottom: 18px;
        right: 18px;
        z-index: 2147483647;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .wrap {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 8px;
      }
      .toast {
        display: none;
        max-width: 300px;
        background: #132218;
        color: #dcfce7;
        border: 1px solid #22c55e;
        border-radius: 10px;
        padding: 8px 11px;
        font-size: 12px;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
      }
      .toast.visible { display: block; }
      .toast a {
        color: #86efac;
        font-weight: 600;
        text-decoration: none;
      }
      .toast a:hover { text-decoration: underline; }
      .pill {
        display: flex;
        align-items: center;
        gap: 8px;
        background: rgba(15, 17, 23, 0.94);
        color: #f1f5f9;
        border: 1px solid rgba(217, 119, 87, 0.45);
        border-radius: 999px;
        padding: 7px 10px 7px 12px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
        backdrop-filter: blur(8px);
        font-size: 12px;
        line-height: 1;
      }
      .dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #64748b;
        flex-shrink: 0;
      }
      .dot.active {
        background: #22c55e;
        box-shadow: 0 0 0 0 rgba(34, 197, 94, 0.7);
        animation: pulse 1.8s infinite;
      }
      @media (prefers-reduced-motion: reduce) {
        .dot.active { animation: none; }
      }
      .dot.warn { background: #f59e0b; }
      @keyframes pulse {
        0% { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0.65); }
        70% { box-shadow: 0 0 0 7px rgba(34, 197, 94, 0); }
        100% { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0); }
      }
      .status { font-weight: 600; white-space: nowrap; }
      .status.warn { color: #fcd34d; }
      .count {
        color: #fdba74;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .sep {
        width: 1px;
        height: 14px;
        background: rgba(148, 163, 184, 0.25);
      }
      button {
        border: none;
        cursor: pointer;
        border-radius: 999px;
        font-family: inherit;
        font-size: 11px;
        font-weight: 600;
        padding: 5px 9px;
        transition: opacity 0.15s;
      }
      button:hover { opacity: 0.92; }
      button:focus-visible,
      a:focus-visible {
        outline: 2px solid #fdba74;
        outline-offset: 2px;
      }
      .toggle { background: #b84b27; color: #fff; }
      .toggle.active { background: #334155; color: #e2e8f0; }
      .warn-btn {
        background: rgba(245, 158, 11, 0.18);
        color: #fcd34d;
        border: 1px solid rgba(245, 158, 11, 0.55);
      }
      .icon-btn {
        background: rgba(148, 163, 184, 0.16);
        color: #e2e8f0;
        padding: 5px 7px;
      }
      .hidden { display: none !important; }
    `;

    const wrap = document.createElement("div");
    wrap.className = "wrap";

    const toast = document.createElement("div");
    toast.className = "toast";
    toast.setAttribute("role", "status");

    const pill = document.createElement("div");
    pill.className = "pill";
    pill.setAttribute("role", "region");
    pill.setAttribute("aria-label", "X Link Radar");

    const dot = document.createElement("span");
    dot.className = "dot";

    const status = document.createElement("span");
    status.className = "status";
    status.textContent = "Paused";

    const count = document.createElement("span");
    count.className = "count hidden";

    const sep = document.createElement("span");
    sep.className = "sep";

    const latestBtn = document.createElement("button");
    latestBtn.className = "warn-btn hidden";
    latestBtn.textContent = "Switch to Latest";
    latestBtn.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      window.location.href = Lib.ensureLatestSearchUrl(
        location.href,
        settings.targetPrefix
      );
    });

    const toggleBtn = document.createElement("button");
    toggleBtn.className = "toggle";
    toggleBtn.textContent = "Start";
    toggleBtn.addEventListener("click", async (event) => {
      if (!event.isTrusted) return;
      const next = await safeSendMessage({
        type: "TOGGLE_ENABLED",
        enabled: !isActiveOnThisPage(),
      });
      applyState(next);
    });

    const reloadBtn = document.createElement("button");
    reloadBtn.className = "icon-btn";
    reloadBtn.title = "Reload now";
    reloadBtn.setAttribute("aria-label", "Reload search");
    reloadBtn.textContent = "↻";
    reloadBtn.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      window.location.reload();
    });

    const minBtn = document.createElement("button");
    minBtn.className = "icon-btn";
    minBtn.title = "Minimize / Expand";
    minBtn.setAttribute("aria-label", "Minimize radar");
    minBtn.textContent = "−";
    minBtn.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      hudMinimized = !hudMinimized;
      syncHud();
    });

    pill.append(dot, status, count, sep, latestBtn, toggleBtn, reloadBtn, minBtn);
    wrap.append(toast, pill);
    shadow.append(style, wrap);
    document.body.appendChild(hudHost);

    hudRefs = { toast, dot, status, count, sep, latestBtn, toggleBtn, reloadBtn, minBtn };
  }

  function showToast(item) {
    if (!item || !item.url || !shouldShowHud()) return;
    if (!/^https:\/\//i.test(item.url)) return;
    if (!hudHost) mountHud();
    if (!hudRefs) return;

    hudRefs.toast.textContent = "";
    const label = document.createElement("span");
    label.textContent = "New link: ";
    const link = document.createElement("a");
    link.href = item.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = item.token || item.url;
    hudRefs.toast.append(label, link);
    hudRefs.toast.classList.add("visible");

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (hudRefs) hudRefs.toast.classList.remove("visible");
    }, 8000);
  }

  function syncHud() {
    if (invalidated || !shouldShowHud()) {
      if (hudHost) hudHost.style.display = "none";
      return;
    }

    if (!hudHost && document.body) mountHud();
    if (!hudHost || !hudRefs) return;

    hudHost.style.display = "block";
    const active = isActiveOnThisPage();
    const rateLimited = active && isRateLimited();
    const needsLatest =
      isOnSearchPage() && !Lib.isLatestSearchUrl(location.href, settings.targetPrefix);

    hudRefs.dot.classList.toggle("active", active && !rateLimited);
    hudRefs.dot.classList.toggle("warn", rateLimited);
    hudRefs.status.classList.toggle("warn", rateLimited);

    if (rateLimited) {
      const remainSec = Math.max(1, Math.ceil((rateLimitedUntil - Date.now()) / 1000));
      hudRefs.status.textContent = `X limit · retry in ${Lib.formatCountdownShort(remainSec)}`;
    } else if (active) {
      const quotaSuffix =
        Number.isFinite(rateLimitRemaining) && rateLimitRemaining <= 20
          ? ` · ${rateLimitRemaining} checks left`
          : "";
      hudRefs.status.textContent = `Watching · refresh in ${secondsUntilReload()}s${quotaSuffix}`;
    } else if (settings.enabled && !isWatchedTab) {
      hudRefs.status.textContent = "Not watching this tab";
    } else {
      hudRefs.status.textContent = "Paused";
    }

    const showCount = !hudMinimized && sessionHits > 0;
    hudRefs.count.textContent = `${sessionHits} found`;
    hudRefs.count.classList.toggle("hidden", !showCount);

    hudRefs.toggleBtn.textContent = active
      ? "Pause"
      : settings.enabled
        ? "Watch this tab"
        : "Start";
    hudRefs.toggleBtn.classList.toggle("active", active);

    hudRefs.sep.classList.toggle("hidden", hudMinimized);
    hudRefs.latestBtn.classList.toggle("hidden", hudMinimized || !needsLatest);
    hudRefs.toggleBtn.classList.toggle("hidden", hudMinimized);
    hudRefs.reloadBtn.classList.toggle("hidden", hudMinimized);
    hudRefs.minBtn.textContent = hudMinimized ? "+" : "−";
    hudRefs.minBtn.setAttribute(
      "aria-label",
      hudMinimized ? "Expand radar" : "Minimize radar"
    );
  }

  function handleSearchStatus(data) {
    if (data.type === "SEARCH_OK") {
      if (!isRateLimited()) safeSendMessage({ type: "SEARCH_HEALTHY" });
    } else if (data.type === "SEARCH_FAILED") {
      reportRateLimit("dom_error", null);
    } else if (data.type === "RATE_LIMITED") {
      reportRateLimit("http_429", data.resetEpochSec);
    } else if (data.type === "RATE_LIMIT_INFO") {
      if (Number.isFinite(data.remaining)) rateLimitRemaining = data.remaining;
      const pacing = Lib.computeSafeIntervalSec(
        settings.intervalSec,
        data.remaining,
        data.resetEpochSec
      );
      if (pacing.backoffMs > 0) {
        reportRateLimit("header", data.resetEpochSec);
        return;
      }
      adaptiveIntervalSec = pacing.intervalSec;
      const planned = secondsUntilReload();
      if (
        (adaptiveIntervalSec > settings.intervalSec && planned < adaptiveIntervalSec) ||
        planned > adaptiveIntervalSec + 10
      ) {
        nextReloadAt = Date.now() + adaptiveIntervalSec * 1000;
        sendHeartbeat();
      }
      syncHud();
    }
  }

  window.addEventListener("message", (event) => {
    if (teardownIfInvalidated()) return;
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.source !== "XLR_MAIN_HOOK") return;

    if (data.type === "TIMELINE_DATA") {
      // Always hydrate validated t.co mappings on search pages, never mutate cooldowns here.
      if (isOnSearchPage()) {
        handleGraphQLBatch(data);
      }
    } else if (isSearchEndpoint(data.endpoint)) {
      if (isActiveOnThisPage()) {
        handleSearchStatus(data);
      } else {
        // X can answer before we know this tab is the watched one. Keep it for then.
        if (data.type !== "SEARCH_OK") earlyStatus = { data, at: Date.now() };
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (teardownIfInvalidated() || !msg || typeof msg !== "object") return;
    if (msg.type === "STATE_UPDATED") {
      applyState(msg.state);
    } else if (msg.type === "NEW_MATCH" && msg.item) {
      sessionHits =
        typeof msg.sessionHits === "number" ? msg.sessionHits : sessionHits + 1;
      showToast(msg.item);
      syncHud();
    } else if (msg.type === "SEEN_CLEARED") {
      sentKeys.clear();
      scannedArticles = new WeakSet();
      pendingArticles.clear();
      queueAllArticles();
      scheduleDomScan(150);
    }
  });

  function startLoops() {
    intervalIds.push(
      setInterval(() => {
        if (teardownIfInvalidated()) return;
        if (location.href !== lastUrl) {
          lastUrl = location.href;
          refreshStateFromBackground();
          signalMainHookReady();
        }

        if (isActiveOnThisPage()) {
          if (isRateLimited()) {
            // Wait for the cooldown to end.
          } else if (rateLimitedUntil > 0) {
            rateLimitedUntil = 0;
            safeSendMessage({ type: "CLEAR_RATE_LIMIT" });
            window.location.reload();
            return;
          } else {
            if (Date.now() >= nextReloadAt) {
              scheduleReload();
              window.location.reload();
              return;
            }
          }
        }
        syncHud();
      }, 1000)
    );

    intervalIds.push(
      setInterval(() => {
        if (!teardownIfInvalidated()) clickShowNewPostsPill();
      }, 1500)
    );

    intervalIds.push(
      setInterval(() => {
        if (!teardownIfInvalidated()) sendHeartbeat();
      }, 10000)
    );

    intervalIds.push(
      setInterval(() => {
        if (!teardownIfInvalidated()) detectXErrorScreen();
      }, 3000)
    );

    // Gentle fallback reconciliation scan for any missed articles.
    intervalIds.push(
      setInterval(() => {
        if (teardownIfInvalidated() || !isActiveOnThisPage()) return;
        queueAllArticles();
        flushPendingArticles();
      }, 10000)
    );
  }

  function init() {
    ensureObserver();
    signalMainHookReady();
    refreshStateFromBackground();
    startLoops();

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => {
        syncHud();
        if (isActiveOnThisPage()) {
          queueAllArticles();
          scheduleDomScan(300);
        }
      });
    } else {
      syncHud();
      if (isActiveOnThisPage()) {
        queueAllArticles();
        scheduleDomScan(300);
      }
    }
  }

  init();
})();
