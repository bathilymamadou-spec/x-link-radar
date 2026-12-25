(function () {
  "use strict";

  if (window.__XLR_CONTENT_LOADED__) return;
  window.__XLR_CONTENT_LOADED__ = true;

  const Lib = globalThis.XLinkRadarLib;
  if (!Lib) return;

  const TCO_KEY_RE = /^https?:\/\/t\.co\/([A-Za-z0-9]{4,32})\/?$/i;
  const TCO_URL_RE = /^https?:\/\/t\.co\/[A-Za-z0-9]+/i;
  const STATUS_HREF_RE = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,20})/;
  const LOGIN_PATH_RE = /^\/(?:i\/flow\/login|login|account\/access)(?:\/|$)/;
  const LOGIN_CONTROL_SELECTOR =
    'a[href^="/i/flow/login"], a[href="/login"], [data-testid="loginButton"], input[autocomplete="username"]';
  const LOGIN_COLUMN_SELECTOR =
    'a[href^="/i/flow/login"], a[href="/login"], [data-testid="loginButton"]';
  const NO_RESULTS_RE =
    /(?:\bno results for\b|\baucun r[ée]sultat pour\b|\bno hay resultados para\b|\bnenhum resultado para\b|\bkeine ergebnisse f[üu]r\b|\bnessun risultato per\b|一致する結果はありません|검색\s*결과가\s*없습니다|没有找到|找不到相關結果|لا توجد نتائج لـ|ничего не найдено|sonu[çc] bulunamad[ıi]|geen resultaten voor)/i;
  const MAX_SENT_KEYS = 500;
  const MAX_TCO_CACHE = 500;
  const MAX_TWEETS_PER_BATCH = 100;
  const MAX_URLS_PER_TWEET = 20;
  const MAX_TEXT_LEN = 25000;
  const MAX_TEXT_NODES = 500;
  const MAX_AUTO_OPEN_PER_POST = 3;
  const scriptBootAt = Date.now();

  let settings = { ...Lib.DEFAULT_SETTINGS };
  let isWatchedTab = false;
  let sessionHits = 0;
  // Wall-clock deadline: background tabs throttle timers, so counting ticks drifts.
  let nextReloadAt = Date.now() + Lib.DEFAULT_SETTINGS.intervalSec * 1000;
  let rateLimitedUntil = 0;
  let authRequired = false;
  let rateLimitRemaining = null;
  let adaptiveIntervalSec = null;
  let lastPillClickAt = 0;
  let lastClaimAttemptAt = 0;
  let lastStateRefreshAt = 0;
  let hasState = false;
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

  function normalizeTcoKey(raw) {
    if (typeof raw !== "string") return "";
    const match = raw.trim().match(TCO_KEY_RE);
    if (!match) return "";
    return `https://t.co/${match[1]}`;
  }

  function rememberTco(shortUrl, expandedUrl) {
    if (typeof shortUrl !== "string" || typeof expandedUrl !== "string") return false;
    const canonicalKey = normalizeTcoKey(shortUrl);
    if (!canonicalKey) return false;
    if (expandedUrl.length > 2048 || !/^https?:\/\//i.test(expandedUrl)) return false;
    const isNew = tcoMap[canonicalKey] !== expandedUrl;

    if (!(canonicalKey in tcoMap)) {
      const keys = Object.keys(tcoMap);
      if (keys.length >= MAX_TCO_CACHE) {
        const dropCount = keys.length - (MAX_TCO_CACHE - 50);
        for (let i = 0; i < dropCount; i++) {
          delete tcoMap[keys[i]];
        }
      }
    }
    tcoMap[canonicalKey] = expandedUrl;
    return isNew;
  }

  function getTargetOpts() {
    return {
      aliasPrefixes: Array.isArray(settings.aliasPrefixes) ? settings.aliasPrefixes : [],
    };
  }

  function getAliasesSignature(rawAliases) {
    return JSON.stringify(Array.isArray(rawAliases) ? rawAliases : []);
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

  function isOnLoginPath() {
    return LOGIN_PATH_RE.test(location.pathname || "");
  }

  function isOnSearchPage() {
    return Lib.isTargetSearchUrl(location.href, settings.targetPrefix, getTargetOpts());
  }

  function shouldShowHud() {
    return isOnSearchPage() || (authRequired && isWatchedTab && isOnLoginPath());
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
    if (next && typeof next === "object" && next.ok !== false) applyState(next);
  }

  function triggerAuthRequired() {
    const canReport =
      isActiveOnThisPage() ||
      (Boolean(settings.enabled) && isWatchedTab && isOnLoginPath());
    if (!canReport) return;

    const wasAuthRequired = authRequired;
    authRequired = true;
    syncHud();
    if (!wasAuthRequired) {
      safeSendMessage({ type: "REPORT_AUTH_REQUIRED" }).then((next) => {
        if (next && typeof next === "object" && next.ok !== false) applyState(next);
      });
    }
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
    if (state && typeof state === "object" && state.ok !== false) applyState(state);
  }

  function applyState(state) {
    if (!state || typeof state !== "object" || state.ok === false) return;
    const wasActive = isActiveOnThisPage();
    const prevPrefix = settings.targetPrefix;
    const prevFilter = settings.queryFilter || "";
    const prevAliases = getAliasesSignature(settings.aliasPrefixes);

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
    if (typeof state.authRequired === "boolean") {
      authRequired = state.authRequired;
    }

    const nextFilter = settings.queryFilter || "";
    const nextAliases = getAliasesSignature(settings.aliasPrefixes);
    const targetChanged =
      prevPrefix !== settings.targetPrefix ||
      prevFilter !== nextFilter ||
      prevAliases !== nextAliases;

    if (targetChanged) {
      sentKeys.clear();
      scannedArticles = new WeakSet();
      pendingArticles.clear();
      earlyStatus = null;
      rateLimitRemaining = null;
      adaptiveIntervalSec = null;
      if (typeof state.authRequired !== "boolean") {
        authRequired = false;
      }
      scheduleReload();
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
    } else if (nowActive && targetChanged) {
      signalMainHookReady();
      sendHeartbeat();
      queueAllArticles();
      scheduleDomScan(100);
    } else if (secondsUntilReload() > getEffectiveIntervalSec() * 1.1 + 5) {
      scheduleReload();
    }

    syncHud();
  }

  async function refreshStateFromBackground() {
    lastStateRefreshAt = Date.now();
    const state = await safeSendMessage({
      type: "GET_STATE",
    });
    if (state) hasState = true;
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

  function inferMatchedPrefixFromText(match, text, targetPrefix, targetOpts) {
    if (match && typeof match.matchedPrefix === "string" && match.matchedPrefix) {
      return match.matchedPrefix;
    }
    const spec = Lib.parseTargetSpec(targetPrefix, targetOpts);
    if (!spec) return targetPrefix;
    if (spec.prefixes.length === 1) return spec.prefixes[0];

    const lowerText = String(text || "").toLowerCase();
    const lowerToken = String((match && match.token) || "").toLowerCase();
    for (const p of spec.prefixes) {
      if (lowerToken && lowerText.includes((p + lowerToken).toLowerCase())) {
        return p;
      }
    }
    for (const p of spec.prefixes) {
      const pSpec = Lib.parseTargetPrefix(p);
      if (
        pSpec &&
        pSpec.queryParam &&
        lowerText.includes(`${pSpec.host}${pSpec.path}`.toLowerCase())
      ) {
        return p;
      }
    }
    return spec.canonicalPrefix;
  }

  function matchCandidateDetailed(candidateUrl, targetPrefix, targetOpts) {
    if (typeof Lib.matchTargetUrlDetailed === "function") {
      return Lib.matchTargetUrlDetailed(candidateUrl, targetPrefix, targetOpts);
    }
    const match = Lib.matchTargetUrl(candidateUrl, targetPrefix, targetOpts);
    return match ? { ...match, matchedPrefix: targetPrefix } : null;
  }

  function emitPostMatches(matches, meta) {
    if (matches.length === 0) return;
    const rawText = typeof meta.text === "string" ? meta.text.slice(0, MAX_TEXT_LEN) : "";
    const decodeEntities = Boolean(meta.decodeEntities);
    if (
      settings.queryFilter &&
      !Lib.matchesTextFilter(
        {
          text: rawText,
          author: meta.author || "",
          isQuoted: Boolean(meta.isQuoted),
          isRetweet: Boolean(meta.isRetweet),
        },
        settings.queryFilter
      )
    ) {
      return;
    }
    const snippet = rawText
      ? Lib.sanitizeSnippet(rawText, {
          maxLen: 160,
          decodeEntities,
          stripUrls: true,
        })
      : "";
    const allowAutoOpen = matches.length <= MAX_AUTO_OPEN_PER_POST;
    const capped = matches.slice(0, MAX_AUTO_OPEN_PER_POST);
    for (const match of capped) {
      sendCandidate({
        key: match.key,
        token: match.token,
        url: match.url,
        matchedPrefix: match.matchedPrefix || settings.targetPrefix,
        tweetUrl: meta.tweetUrl,
        postUrl: meta.tweetUrl,
        author: meta.author,
        publishedAt: meta.publishedAt,
        isQuoted: meta.isQuoted,
        isRetweet: meta.isRetweet,
        allowAutoOpen,
        source: "x",
        snippet,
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
    const targetOpts = getTargetOpts();
    const tweetCount = Math.min(data.tweets.length, MAX_TWEETS_PER_BATCH);
    for (let i = 0; i < tweetCount; i++) {
      const tweet = data.tweets[i];
      if (!tweet || typeof tweet !== "object") continue;

      const foundKeys = new Set();
      const postMatches = [];
      const safeText = typeof tweet.text === "string" ? tweet.text.slice(0, MAX_TEXT_LEN) : "";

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
          const match = matchCandidateDetailed(candidateUrl, targetPrefix, targetOpts);
          if (!match || foundKeys.has(match.key)) continue;
          foundKeys.add(match.key);
          postMatches.push(match);
        }
      }

      if (safeText) {
        const textMatches = Lib.extractTargetUrlsFromText(safeText, targetPrefix, targetOpts);
        for (const match of textMatches) {
          if (foundKeys.has(match.key)) continue;
          foundKeys.add(match.key);
          postMatches.push({
            ...match,
            matchedPrefix: inferMatchedPrefixFromText(match, safeText, targetPrefix, targetOpts),
          });
        }
      }

      const sanitized = Lib.sanitizeTweetUrl(tweet.tweetUrl);
      emitPostMatches(postMatches, {
        tweetUrl: sanitized.tweetUrl,
        author: sanitized.author,
        publishedAt: Number.isFinite(tweet.publishedAt) ? tweet.publishedAt : null,
        isQuoted: Boolean(tweet.isQuoted),
        isRetweet: Boolean(tweet.isRetweet),
        text: safeText,
        decodeEntities: true,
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
        const quoteWrapper = t.closest('[role="link"][tabindex="0"], [data-testid="quoteTweet"]');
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

  function extractDomTweetText(block) {
    if (!block) return "";
    const parts = [];
    let visited = 0;

    function walk(node) {
      if (!node || visited >= MAX_TEXT_NODES) return;
      visited++;

      if (node.nodeType === 3) {
        const val = typeof node.nodeValue === "string" ? node.nodeValue : node.textContent;
        if (typeof val === "string" && val) parts.push(val);
        return;
      }

      if (node.nodeType !== 1 && node.nodeType !== undefined) return;

      const tag = String(node.tagName || "").toUpperCase();
      if (tag === "BR") {
        parts.push(" ");
        return;
      }
      if (tag === "IMG") {
        const alt = typeof node.getAttribute === "function" ? node.getAttribute("alt") : "";
        if (alt) parts.push(alt);
        return;
      }

      const ariaHidden =
        typeof node.getAttribute === "function" ? node.getAttribute("aria-hidden") : null;
      if (ariaHidden === "true") {
        const text = (node.textContent || "").trim();
        if (text === "\u2026" || text === "...") return;
      }

      if (node.childNodes === undefined) {
        if (typeof node.textContent === "string" && node.textContent) parts.push(node.textContent);
        return;
      }

      for (let i = 0; i < node.childNodes.length; i++) {
        if (visited >= MAX_TEXT_NODES) break;
        walk(node.childNodes[i]);
      }
    }

    walk(block);
    return parts.join("").slice(0, MAX_TEXT_LEN);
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
    const targetOpts = getTargetOpts();
    const spec = Lib.parseTargetSpec(targetPrefix, targetOpts);
    if (!spec) return;

    const groups = new Map();
    const groupTexts = new Map();

    function getGroupKey(ctx) {
      return `${ctx.isQuoted ? "q" : "o"}:${ctx.tweetUrl}:${ctx.publishedAt}`;
    }

    function addGroupMatch(ctx, match) {
      const groupKey = getGroupKey(ctx);
      let group = groups.get(groupKey);
      if (!group) {
        group = { ctx, groupKey, seen: new Set(), matches: [] };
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

      const directMatch = matchCandidateDetailed(href, targetPrefix, targetOpts);
      if (directMatch) {
        addGroupMatch(resolveDomTimeContext(anchor, article), directMatch);
        continue;
      }

      if (TCO_URL_RE.test(href)) {
        const tcoKey = normalizeTcoKey(href);
        const mapped = tcoKey ? tcoMap[tcoKey] : "";
        if (!mapped) continue;
        const parsedMapped = matchCandidateDetailed(mapped, targetPrefix, targetOpts);
        if (parsedMapped) {
          addGroupMatch(resolveDomTimeContext(anchor, article), parsedMapped);
        }
      }
    }

    const textBlocks = article.querySelectorAll('[data-testid="tweetText"]');
    for (const block of textBlocks) {
      const ctx = resolveDomTimeContext(block, article);
      const groupKey = getGroupKey(ctx);
      const text = extractDomTweetText(block);
      if (text) {
        const prev = groupTexts.get(groupKey) || "";
        if (text.length > prev.length) groupTexts.set(groupKey, text);
      }
      if (!Lib.textMentionsTargetHost(text, targetPrefix, targetOpts)) continue;
      const extracted = Lib.extractTargetUrlsFromText(text, targetPrefix, targetOpts);
      if (extracted.length === 0) continue;

      for (const match of extracted) {
        addGroupMatch(ctx, {
          ...match,
          matchedPrefix: inferMatchedPrefixFromText(match, text, targetPrefix, targetOpts),
        });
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
        text: groupTexts.get(group.groupKey) || "",
        decodeEntities: false,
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
    if (!isActiveOnThisPage() || isRateLimited() || authRequired) return;
    if (!Lib.isLatestSearchUrl(location.href, settings.targetPrefix, getTargetOpts())) return;
    const now = Date.now();
    if (now - lastPillClickAt < 3000) return;

    const column = document.querySelector('[data-testid="primaryColumn"]');
    if (!column) return;

    const buttons = column.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      if (btn.closest('article, [data-testid="UserCell"]')) continue;
      const label = (btn.textContent || "").trim();
      if (label && label.length <= 64 && Lib.matchesShowNewPostsLabel(label)) {
        lastPillClickAt = now;
        btn.click();
        scheduleReload();
        sendHeartbeat();
        queueAllArticles();
        scheduleDomScan(450);
        return;
      }
    }
  }

  function collectNonNoiseText(root) {
    if (!root) return "";
    if (root.childNodes === undefined) {
      return typeof root.textContent === "string" ? root.textContent : "";
    }
    const parts = [];
    let visited = 0;
    const MAX_NODES = 1000;

    function walk(node) {
      if (!node || visited >= MAX_NODES) return;
      visited++;
      if (node.nodeType === 3) {
        const val = typeof node.nodeValue === "string" ? node.nodeValue : node.textContent;
        if (typeof val === "string" && val) parts.push(val);
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== undefined) return;
      const tag = String(node.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SCRIPT" || tag === "STYLE") {
        return;
      }
      const testId =
        typeof node.getAttribute === "function" ? node.getAttribute("data-testid") : "";
      if (testId === "UserCell" || testId === "SearchBox_Search_Input") return;
      if (
        typeof node.getAttribute === "function" &&
        node.getAttribute("role") === "combobox"
      ) {
        return;
      }
      if (node.childNodes === undefined) {
        if (typeof node.textContent === "string" && node.textContent) parts.push(node.textContent);
        return;
      }
      for (let i = 0; i < node.childNodes.length; i++) {
        if (visited >= MAX_NODES) break;
        walk(node.childNodes[i]);
      }
    }

    walk(root);
    return parts.join(" ");
  }

  function stripLiteralInsensitive(text, needle) {
    if (!text || !needle) return text;
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return text.replace(new RegExp(escaped, "gi"), " ");
  }

  function stripEchoedQuery(text) {
    let out = typeof text === "string" ? text : "";
    if (!out) return "";
    try {
      const q = new URL(location.href).searchParams.get("q") || "";
      if (q && q.length <= 512) out = stripLiteralInsensitive(out, q);
    } catch {
      // Ignore malformed URL.
    }
    const filter = (settings.queryFilter || "").trim();
    if (filter && filter.length <= 256) out = stripLiteralInsensitive(out, filter);
    return out;
  }

  function hasLoginWallDom() {
    if (isOnLoginPath()) return true;

    const dialogs = document.querySelectorAll('[role="dialog"], [data-testid="sheetDialog"]');
    for (const dialog of dialogs) {
      if (dialog.querySelector && dialog.querySelector(LOGIN_CONTROL_SELECTOR)) {
        return true;
      }
    }

    const col = document.querySelector('[data-testid="primaryColumn"]');
    if (!col) return false;
    if (col.querySelectorAll('article[data-testid="tweet"]').length > 0) return false;

    if (col.querySelector && col.querySelector(LOGIN_COLUMN_SELECTOR)) {
      return true;
    }

    const emptyStates = col.querySelectorAll
      ? col.querySelectorAll('[data-testid="emptyState"]')
      : [];
    for (const emptyEl of emptyStates) {
      if (Lib.isXLoginWallText(stripEchoedQuery(emptyEl.textContent || ""))) {
        return true;
      }
    }
    return false;
  }

  function detectLoginWall() {
    if (authRequired) return;
    const canCheck =
      isActiveOnThisPage() ||
      (Boolean(settings.enabled) && isWatchedTab && isOnLoginPath());
    if (!canCheck) return;
    if (Date.now() - scriptBootAt <= 3000) return;
    if (document.readyState !== "complete") return;
    if (!hasLoginWallDom()) return;

    triggerAuthRequired();
  }

  function detectXErrorScreen() {
    if (!isActiveOnThisPage() || isRateLimited() || authRequired) return;
    if (Date.now() - scriptBootAt <= 3000) return;
    if (document.readyState !== "complete") return;

    const col = document.querySelector('[data-testid="primaryColumn"]');
    if (!col) return;
    if (col.querySelectorAll('article[data-testid="tweet"]').length > 0) return;

    if (col.querySelector && col.querySelector('[data-testid="error-detail"]')) {
      reportRateLimit("dom_error", null);
      return;
    }

    const emptyState = col.querySelector
      ? col.querySelector('[data-testid="emptyState"]')
      : null;
    if (emptyState && NO_RESULTS_RE.test(stripEchoedQuery(collectNonNoiseText(emptyState)))) {
      return;
    }

    const text = stripEchoedQuery(collectNonNoiseText(col));
    if (NO_RESULTS_RE.test(text)) return;
    if (!Lib.isXErrorText(text)) return;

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

  const HUD_CSS = `
    :host {
      all: initial;
      position: fixed;
      bottom: 20px;
      right: 88px;
      z-index: 2147483647;
    }
    .bar {
      --bg: #ffffff;
      --hover: #eff3f4;
      --line: #cfd9de;
      --edge: #cfd9de;
      --ink: #0f1419;
      --ink-2: #536471;
      --accent: #1f7a1c;
      --on-accent: #ffffff;
      --mark: #c6ecbf;
      --mark-ink: #12400f;
      --gecko: #2f9e2b;
      --gecko-off: #868a8e;
      max-width: calc(100vw - 108px);
      box-sizing: border-box;
      overflow: hidden;
      background: var(--bg);
      color: var(--ink);
      border: 1px solid var(--edge);
      border-radius: 8px;
      box-shadow: 0 2px 8px rgb(15 20 25 / 0.14);
      font: 13px/18px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      white-space: nowrap;
    }
    .bar.dim, .bar.black {
      --bg: #1e2b38;
      --hover: #2b3a48;
      --line: #4b5c6b;
      --edge: #738596;
      --ink: #f7f9f9;
      --ink-2: #a9b8c4;
      --accent: #7ccb78;
      --on-accent: #0a260a;
      --mark: #275f25;
      --mark-ink: #effaee;
      --gecko: #4db648;
      box-shadow: 0 2px 8px rgb(0 0 0 / 0.4);
    }
    .bar.black {
      --bg: #16181c;
      --hover: #26292d;
      --line: #3e4347;
      --edge: #6d7379;
      --ink: #e7e9ea;
      --ink-2: #9aa0a5;
      box-shadow: none;
    }
    @media (max-width: 640px) {
      :host { right: 16px; }
      .bar { max-width: calc(100vw - 32px); }
    }
    .new, .main {
      display: flex;
      align-items: center;
    }
    .new {
      min-height: 38px;
      padding: 0 12px;
      border-bottom: 1px solid var(--line);
    }
    .new a {
      display: flex;
      align-items: center;
      flex: 1;
      min-width: 0;
      color: inherit;
      text-decoration: none;
    }
    .new a:hover { text-decoration: underline; }
    .prefix {
      flex: 0 1 auto;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .code {
      flex: 0 1 auto;
      min-width: 80px;
      overflow: hidden;
      text-overflow: ellipsis;
      background: var(--mark);
      color: var(--mark-ink);
      line-height: 22px;
    }
    .code.short { min-width: 0; }
    .outcome {
      margin-left: auto;
      padding-left: 16px;
      color: var(--ink-2);
      font-size: 12px;
    }
    .outcome.open { color: var(--accent); font-size: 13px; font-weight: 600; }
    .main {
      min-height: 38px;
      padding: 0 4px 0 10px;
    }
    .gecko {
      flex: none;
      width: 20px;
      height: 20px;
      margin-right: 8px;
      fill: #ffffff;
    }
    .head { fill: var(--gecko-off); }
    .on .head { fill: var(--gecko); }
    .ink { fill: #12400f; }
    .line { fill: none; stroke: #ffffff; stroke-width: 1.7; stroke-linecap: round; }
    .on .asleep, .gecko:not(.on) .awake { display: none; }
    .status { flex: none; font-weight: 600; }
    .detail {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      margin-left: 8px;
      color: var(--ink-2);
      font-variant-numeric: tabular-nums;
      white-space: pre;
    }
    .actions {
      display: flex;
      flex: none;
      margin-left: auto;
      padding-left: 12px;
    }
    button {
      min-height: 30px;
      padding: 0 8px;
      border: 0;
      border-radius: 6px;
      background: none;
      color: var(--ink);
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { background: var(--hover); }
    button.go { color: var(--accent); }
    button.toggle {
      margin-right: 4px;
      padding: 0 10px;
      background: var(--hover);
    }
    button.toggle:hover { background: color-mix(in srgb, var(--hover) 88%, var(--ink)); }
    button.toggle.go { background: var(--accent); color: var(--on-accent); }
    button.toggle.go:hover { background: color-mix(in srgb, var(--accent) 88%, var(--ink)); }
    button.icon {
      display: grid;
      place-items: center;
      width: 30px;
      padding: 0;
      color: var(--ink-2);
    }
    .icon svg {
      width: 16px;
      height: 16px;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.5;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
    :focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: -2px;
    }
    .minimized .status.hidden + .detail { margin-left: 0; }
    .minimized .actions { padding-left: 4px; }
    .hidden { display: none !important; }
    @media (forced-colors: active) {
      .gecko, .code { forced-color-adjust: none; }
    }
  `;

  const GECKO = [
    ["path", { class: "head", d: "M6 30C4.3 30 3.3 29 3.3 27.3C3.3 23 1.3 19.5 1.3 14C1.3 6.5 7 2 13.8 2C17.5 2 20.5 3.7 21.7 6.3C26.5 7.5 31 11.2 31 16C31 20.3 27.5 21.9 23 22.4C18 23 14.8 24.3 14.3 27.6C14 29.2 13.2 30 11.7 30z" }],
    ["circle", { class: "ink", cx: 27.2, cy: 13, r: 1 }],
    ["path", { class: "line", d: "M29.4 17C24 19.4 16.5 19.7 10.8 16.2" }],
    ["path", { class: "line asleep", d: "M9.6 9.3C11.6 12.2 16.4 12.2 18.4 9.3" }],
    ["circle", { class: "awake", cx: 14, cy: 9.3, r: 4.9 }],
    ["ellipse", { class: "awake ink", cx: 14, cy: 9.3, rx: 1.5, ry: 3.9 }],
  ];
  const ICON_RELOAD = "M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3";
  const ICON_MINIMIZE = "M4.5 6.5 8 10l3.5-3.5";
  const ICON_EXPAND = "M4.5 9.5 8 6l3.5 3.5";

  // Built node by node: X's page rules can block innerHTML.
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function svg(size, className, ...shapes) {
    const NS = "http://www.w3.org/2000/svg";
    const root = document.createElementNS(NS, "svg");
    root.setAttribute("viewBox", `0 0 ${size} ${size}`);
    root.setAttribute("aria-hidden", "true");
    if (className) root.setAttribute("class", className);
    for (const [tag, attrs] of shapes) {
      const shape = document.createElementNS(NS, tag);
      for (const [name, value] of Object.entries(attrs)) shape.setAttribute(name, value);
      root.append(shape);
    }
    return root;
  }

  function iconButton(label, path, onClick) {
    const button = el("button", "icon");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.append(svg(16, "", ["path", { d: path }]));
    button.addEventListener("click", (event) => {
      if (event.isTrusted) onClick();
    });
    return button;
  }

  // X has a light, a dim and a black theme, whatever the system setting is.
  function pageTheme() {
    const color = getComputedStyle(document.body).backgroundColor;
    const [r, g, b, a = 1] = (color.match(/[\d.]+/g) || []).map(Number);
    if (r === undefined || a === 0) return "black";
    const brightness = (r + g + b) / 3;
    return brightness > 127 ? "light" : brightness > 12 ? "dim" : "black";
  }

  function mountHud() {
    if (!document.body) return;
    if (hudHost) {
      // X can replace the page's content and take the bar with it.
      if (!hudHost.isConnected) document.body.appendChild(hudHost);
      return;
    }

    hudHost = document.createElement("div");
    hudHost.id = "x-link-radar-hud";
    const shadow = hudHost.attachShadow({ mode: "closed" });
    const style = el("style", "", HUD_CSS);

    const bar = el("div", "bar");
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "X Link Radar");

    const toast = el("div");
    toast.setAttribute("role", "status");

    const gecko = svg(32, "gecko", ...GECKO);
    const status = el("span", "status", "Paused");
    const detail = el("span", "detail");

    const latestBtn = el("button", "go hidden", "Switch to Latest");
    latestBtn.type = "button";
    latestBtn.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      window.location.href = Lib.ensureLatestSearchUrl(
        location.href,
        settings.targetPrefix,
        settings.queryFilter,
        getTargetOpts()
      );
    });

    const toggleBtn = el("button", "toggle", "Start");
    toggleBtn.type = "button";
    toggleBtn.addEventListener("click", async (event) => {
      if (!event.isTrusted) return;
      const next = await safeSendMessage({
        type: "TOGGLE_ENABLED",
        enabled: !isActiveOnThisPage(),
      });
      if (next && typeof next === "object" && next.ok !== false) {
        applyState(next);
      }
    });

    const reloadBtn = iconButton("Check now", ICON_RELOAD, () => window.location.reload());
    const minBtn = iconButton("Minimize", ICON_MINIMIZE, () => {
      hudMinimized = !hudMinimized;
      syncHud();
    });

    const actions = el("span", "actions");
    actions.append(latestBtn, toggleBtn, reloadBtn, minBtn);
    const main = el("div", "main");
    main.append(gecko, status, detail, actions);
    bar.append(toast, main);
    shadow.append(style, bar);
    document.body.appendChild(hudHost);

    hudRefs = { bar, toast, gecko, status, detail, latestBtn, toggleBtn, reloadBtn, minBtn };
  }

  function toastPrefixLabel(item) {
    if (typeof item.matchedPrefix === "string" && item.matchedPrefix) {
      return item.matchedPrefix;
    }
    try {
      const parsed = new URL(item.url);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
      const token = typeof item.token === "string" ? item.token : "";
      if (token && parsed.search) {
        const idx = parsed.search.indexOf(token);
        if (idx > 0) {
          return `${host}${parsed.pathname}${parsed.search.slice(0, idx)}`;
        }
      }
      if (token && parsed.pathname && parsed.pathname !== "/") {
        const idx = parsed.pathname.indexOf(token);
        if (idx > 0) {
          return `${host}${parsed.pathname.slice(0, idx)}`;
        }
      }
      return `${host}/`;
    } catch {
      return settings.targetPrefix;
    }
  }

  function showToast(item) {
    if (!item || !item.url || !shouldShowHud()) return;
    if (!Lib.isSafeHttpsUrl(item.url)) return;
    mountHud();
    if (!hudRefs) return;

    const token = item.token || "";
    const link = el("a");
    link.href = item.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const code = el("span", token.length < 10 ? "code short" : "code", token);
    const outcome = el("span", "outcome");
    const showOutcome = (opened) => {
      outcome.textContent = opened ? "Opened" : "Open";
      outcome.classList.toggle("open", !opened);
    };
    showOutcome(item.opened);
    // "auxclick" is the middle button, which opens links too.
    for (const type of ["click", "auxclick"]) {
      link.addEventListener(type, (event) => {
        if (!event.isTrusted || event.button === 2 || item.opened) return;
        showOutcome(true);
        safeSendMessage({ type: "MARK_OPENED", key: item.key });
      });
    }
    link.append(
      el("span", "prefix", token ? toastPrefixLabel(item) : item.url),
      code,
      outcome
    );
    link.setAttribute("aria-label", `Open ${token || item.url}`);
    const row = el("div", "new");
    row.append(link);
    hudRefs.toast.replaceChildren(row);

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (hudRefs) hudRefs.toast.replaceChildren();
    }, 8000);
  }

  function syncHud() {
    if (invalidated || !shouldShowHud()) {
      if (hudHost) hudHost.style.display = "none";
      return;
    }

    mountHud();
    if (!hudHost || !hudRefs) return;

    hudHost.style.display = "block";
    const active = isActiveOnThisPage();
    const needsAuth = authRequired && Boolean(settings.enabled) && isWatchedTab;
    const rateLimited = active && isRateLimited();
    const needsLatest =
      isOnSearchPage() &&
      !Lib.isLatestSearchUrl(location.href, settings.targetPrefix, getTargetOpts());

    const found = sessionHits > 0 ? `${sessionHits} link${sessionHits === 1 ? "" : "s"}` : "";
    let status = "Paused";
    let details = [found];
    if (needsAuth) {
      status = "Sign in to X";
      details = [found];
    } else if (rateLimited) {
      const remainSec = Math.max(1, Math.ceil((rateLimitedUntil - Date.now()) / 1000));
      status = "Waiting for X";
      details = [Lib.formatCountdownShort(remainSec), found];
    } else if (active) {
      const fewLeft = Number.isFinite(rateLimitRemaining) && rateLimitRemaining <= 20;
      status = "Watching";
      details = [
        `${secondsUntilReload()}s`,
        found,
        fewLeft ? `${rateLimitRemaining} checks left` : "",
      ];
    } else if (settings.enabled && !isWatchedTab) {
      status = "Not watching this tab";
      details = [];
    }
    if (hudMinimized) details = details.slice(0, 1);
    else if (needsLatest && !needsAuth) details = [];

    const theme = pageTheme();
    for (const name of ["dim", "black"]) hudRefs.bar.classList.toggle(name, theme === name);
    hudRefs.bar.classList.toggle("minimized", hudMinimized);

    hudRefs.gecko.classList.toggle("on", active && !needsAuth);
    hudRefs.status.textContent = status;
    // A running clock says enough when the bar is small.
    hudRefs.status.classList.toggle("hidden", hudMinimized && active && !rateLimited && !needsAuth);
    hudRefs.detail.textContent = details.filter(Boolean).join("   ");
    hudRefs.detail.classList.toggle("hidden", !hudRefs.detail.textContent);

    hudRefs.toggleBtn.textContent = active
      ? "Pause"
      : settings.enabled
        ? "Watch this tab"
        : "Start";
    hudRefs.toggleBtn.classList.toggle("go", !active);

    hudRefs.latestBtn.classList.toggle("hidden", hudMinimized || !needsLatest || needsAuth);
    hudRefs.toggleBtn.classList.toggle("hidden", hudMinimized);
    // Reloading checks nothing while paused, signed out, or while X refuses to answer.
    hudRefs.reloadBtn.classList.toggle(
      "hidden",
      hudMinimized || !active || rateLimited || needsAuth
    );
    const label = hudMinimized ? "Expand" : "Minimize";
    hudRefs.minBtn.title = label;
    hudRefs.minBtn.setAttribute("aria-label", label);
    hudRefs.minBtn
      .querySelector("path")
      .setAttribute("d", hudMinimized ? ICON_EXPAND : ICON_MINIMIZE);
  }

  function handleSearchStatus(data) {
    if (data.type === "AUTH_REQUIRED") {
      triggerAuthRequired();
    } else if (data.type === "SEARCH_OK") {
      if (authRequired) {
        authRequired = false;
        syncHud();
      }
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
          detectLoginWall();
          signalMainHookReady();
        }

        // No answer yet: the watched address is unknown, so don't check it. Once
        // answered, only ask again while watching is on but no longer done here.
        const needsState =
          !hasState || (settings.enabled && !isWatchedTab && isOnSearchPage());
        if (needsState && Date.now() - lastStateRefreshAt >= 5000) {
          refreshStateFromBackground();
        }

        if (isActiveOnThisPage()) {
          if (authRequired) {
            // Wait for the user to sign in again rather than reloading a login wall.
          } else if (isRateLimited()) {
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
        if (!teardownIfInvalidated()) {
          detectLoginWall();
          detectXErrorScreen();
        }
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
