(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.XLinkRadarLib = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const PRESETS = Object.freeze([
    { id: "claude", label: "Claude Pass", prefix: "claude.ai/referral/" },
    { id: "testflight", label: "TestFlight", prefix: "testflight.apple.com/join/" },
  ]);

  const DEFAULT_TARGET_PREFIX = "claude.ai/referral/";
  const MIN_INTERVAL_SEC = 20;

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: false,
    targetPrefix: DEFAULT_TARGET_PREFIX,
    intervalSec: 25,
    maxAgeSec: 120,
    autoOpen: true,
    pauseAfterAutoOpen: false,
    soundEnabled: true,
    notificationsEnabled: true,
    ignoreQuoted: false,
  });

  const PLACEHOLDER_TOKENS = new Set([
    "example",
    "yourcode",
    "placeholder",
    "referral",
    "invite",
    "link",
    "code",
    "testcode",
    "abcdefgh",
    "username",
    "yourlink",
  ]);

  // These hide the real destination, so auto-opening them would never be safe.
  const LINK_SHORTENERS = new Set([
    "t.co",
    "bit.ly",
    "tinyurl.com",
    "goo.gl",
    "is.gd",
    "ow.ly",
    "buff.ly",
    "cutt.ly",
    "rebrand.ly",
    "lnkd.in",
    "rb.gy",
    "t.ly",
    "shorturl.at",
    "tiny.cc",
    "dub.sh",
    "dlvr.it",
  ]);

  const MAX_URL_LEN = 2048;
  const TOKEN_RE = /^[A-Za-z0-9_-]{4,64}$/;
  // Stops "evilclaude.ai/..." or "evil.com/claude.ai/..." from matching mid-URL.
  const LEFT_BOUNDARY = "(?<![A-Za-z0-9._/@=&?#%-])";
  const REPEATED_CHAR_RE = /^(.)\1+$/i;
  const TRAILING_PUNCT = ".,)]!?\"';:";

  const SHOW_NEW_POSTS_RE =
    /^(Show|See|Afficher|Voir)\s+((\d+\s+(?:new\s+|nouveau(?:x)?\s+)?)|((?:de\s+|les\s+)?(?:new|nouveau(?:x)?)\s+))(post|posts|tweet|tweets|r[ée]sultats?)\s*$/i;

  const X_ERROR_TEXT_RE =
    /something went wrong\.\s*try reloading|rate limit exceeded|une erreur s'est produite|essayez de recharger/i;

  const TWEET_URL_RE =
    /^https:\/\/(?:x|twitter)\.com\/(?:([A-Za-z0-9_]{1,15})|i\/web)\/status\/(\d{1,20})$/;

  const SEARCH_HOSTS = new Set(["x.com", "twitter.com"]);

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function isValidToken(token) {
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return false;
    if (REPEATED_CHAR_RE.test(token)) return false;
    if (PLACEHOLDER_TOKENS.has(token.toLowerCase())) return false;
    return true;
  }

  function cleanTargetPrefix(raw) {
    if (typeof raw !== "string") return "";
    const trimmed = raw
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/^www\./i, "");
    if (!trimmed || /\s/.test(trimmed)) return "";

    const sepMatch = trimmed.match(/[/?#]/);
    const host = (sepMatch ? trimmed.slice(0, sepMatch.index) : trimmed).toLowerCase();
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host) || !/\.[a-z]{2,}$/i.test(host)) {
      return "";
    }
    if (LINK_SHORTENERS.has(host)) return "";

    let rest = sepMatch ? trimmed.slice(sepMatch.index) : "";
    rest = rest.split("#")[0];
    if (!rest) return host + "/";
    if (!rest.startsWith("/") && !rest.startsWith("?")) return "";

    if (!rest.includes("?") && !rest.includes("=") && !rest.endsWith("/")) {
      rest += "/";
    }
    return host + rest;
  }

  // Returns "" for anything the matcher could not act on, so callers never store
  // a prefix that would silently match nothing.
  function normalizeTargetPrefix(raw) {
    return parseTargetPrefix(raw) ? cleanTargetPrefix(raw) : "";
  }

  function isShortLink(raw) {
    const host = String(raw).trim().replace(/^https?:\/\//i, "").split(/[/?#]/)[0];
    return LINK_SHORTENERS.has(host.replace(/^www\./i, "").toLowerCase());
  }

  function looksLikeCode(text) {
    return (
      /^[A-Za-z0-9_-]{4,64}$/.test(text) &&
      (/[A-Za-z].*\d|\d.*[A-Za-z]|[a-z][A-Z]/.test(text) || /^[A-Z]{6,}$/.test(text))
    );
  }

  // People paste a whole invite link, and watching for that exact one finds
  // nothing. Returns the address without what looks like a code, or "". It is a
  // guess that widens the search, so the user has to agree before it is used.
  function withoutCode(raw) {
    const text = String(raw).trim().split("#")[0];
    for (const part of [text, text.split("?")[0]]) {
      const cut = Math.max(part.lastIndexOf("/"), part.lastIndexOf("="));
      if (cut >= 0 && looksLikeCode(part.slice(cut + 1))) {
        return normalizeTargetPrefix(part.slice(0, cut + 1));
      }
    }
    return "";
  }

  function parseTargetPrefix(raw) {
    const normalized = cleanTargetPrefix(raw);
    if (!normalized) return null;

    const qIdx = normalized.indexOf("?");
    if (qIdx !== -1) {
      let url;
      try {
        url = new URL(`https://${normalized}`);
      } catch {
        return null;
      }

      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      const path = url.pathname || "/";
      const staticParams = [];
      const emptyParams = [];

      for (const [k, v] of url.searchParams.entries()) {
        if (!k) continue;
        if (v === "") {
          emptyParams.push(k);
        } else {
          staticParams.push([k, v]);
        }
      }

      const queryParam =
        emptyParams.length > 0 ? emptyParams[emptyParams.length - 1] : "";
      if (!queryParam) return null;

      const canonicalParams = staticParams
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .concat(`${encodeURIComponent(queryParam)}=`)
        .join("&");

      return {
        prefix: `${host}${path}?${canonicalParams}`,
        host,
        path,
        queryParam,
        staticParams,
      };
    }

    const slashIdx = normalized.indexOf("/");
    const host = slashIdx === -1 ? normalized : normalized.slice(0, slashIdx);
    let path = slashIdx === -1 ? "/" : normalized.slice(slashIdx);
    if (!path.endsWith("/")) path += "/";
    return {
      prefix: `${host}${path}`,
      host,
      path,
      queryParam: null,
      staticParams: [],
    };
  }

  function buildSearchUrl(targetPrefix) {
    const spec =
      parseTargetPrefix(targetPrefix) || parseTargetPrefix(DEFAULT_TARGET_PREFIX);
    const query = spec.queryParam ? spec.prefix : `https://${spec.prefix}`;
    return `https://x.com/search?q=${encodeURIComponent(query)}&src=typed_query&f=live`;
  }

  function isTargetSearchUrl(urlStr, targetPrefix) {
    if (typeof urlStr !== "string" || !urlStr) return false;
    const spec =
      parseTargetPrefix(targetPrefix) || parseTargetPrefix(DEFAULT_TARGET_PREFIX);
    try {
      const parsed = new URL(urlStr);
      if (!SEARCH_HOSTS.has(parsed.hostname.toLowerCase())) return false;
      if (!/^\/search\/?$/.test(parsed.pathname)) return false;

      const query = (parsed.searchParams.get("q") || "").toLowerCase();
      const hostRe = new RegExp(
        `(?:^|[\\s"'/:@])${escapeRegex(spec.host)}(?:$|[\\s"'/?&])`,
        "i"
      );
      if (!hostRe.test(query)) return false;

      if (spec.path !== "/") {
        const cleanPath = spec.path.replace(/\/+$/, "").toLowerCase();
        const hostPathRe = new RegExp(
          `${escapeRegex(spec.host)}${escapeRegex(cleanPath)}(?:$|[\\s"'/?&])`,
          "i"
        );
        if (!hostPathRe.test(query)) return false;
      }

      if (spec.queryParam) {
        const paramRe = new RegExp(
          `(?:^|[?&\\s])${escapeRegex(spec.queryParam.toLowerCase())}=`,
          "i"
        );
        if (!paramRe.test(query)) return false;
      }

      return true;
    } catch {
      return false;
    }
  }

  // Exactly the search this extension builds. Any website can link to a search with
  // extra operators (from:, until:), so only this one may be picked automatically.
  function isOwnSearchUrl(urlStr, targetPrefix) {
    if (!isTargetSearchUrl(urlStr, targetPrefix)) return false;
    const params = new URL(urlStr).searchParams;
    // "pf" and "lf" are X's own "people you follow" and "near you" filters.
    if (params.getAll("q").length !== 1 || params.has("pf") || params.has("lf")) {
      return false;
    }
    return params.get("q") === new URL(buildSearchUrl(targetPrefix)).searchParams.get("q");
  }

  function isLatestSearchUrl(urlStr, targetPrefix) {
    if (!isTargetSearchUrl(urlStr, targetPrefix)) return false;
    try {
      return new URL(urlStr).searchParams.get("f") === "live";
    } catch {
      return false;
    }
  }

  function ensureLatestSearchUrl(urlStr, targetPrefix) {
    if (!isTargetSearchUrl(urlStr, targetPrefix)) {
      return buildSearchUrl(targetPrefix);
    }
    try {
      const parsed = new URL(urlStr);
      parsed.searchParams.set("f", "live");
      return parsed.toString();
    } catch {
      return buildSearchUrl(targetPrefix);
    }
  }

  function normalizePathnameForCompare(pathname) {
    return (pathname || "/").replace(/\/+$/, "") || "/";
  }

  function matchTargetUrl(rawUrl, targetPrefix = DEFAULT_TARGET_PREFIX) {
    if (typeof rawUrl !== "string") return null;
    const rawTrimmed = rawUrl.trim();
    if (!rawTrimmed || rawTrimmed.length > MAX_URL_LEN) return null;

    if (rawTrimmed.includes("\u2026") || rawTrimmed.includes("...")) {
      return null;
    }

    const spec = parseTargetPrefix(targetPrefix);
    if (!spec) return null;

    let end = rawTrimmed.length;
    while (end > 0 && TRAILING_PUNCT.includes(rawTrimmed[end - 1])) end--;
    const cleaned = rawTrimmed.slice(0, end);
    let parsed;
    try {
      parsed = new URL(cleaned);
    } catch {
      return null;
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (host !== spec.host || parsed.port) return null;

    if (spec.queryParam) {
      if (
        normalizePathnameForCompare(parsed.pathname) !==
        normalizePathnameForCompare(spec.path)
      ) {
        return null;
      }
      for (const [k, v] of spec.staticParams) {
        if (parsed.searchParams.get(k) !== v) return null;
      }
      const token = parsed.searchParams.get(spec.queryParam);
      if (!isValidToken(token)) return null;

      const canonicalParams = spec.staticParams
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .concat(`${encodeURIComponent(spec.queryParam)}=${encodeURIComponent(token)}`)
        .join("&");

      return {
        token,
        key: `${spec.host}${spec.path}?${canonicalParams}`,
        url: `https://${spec.host}${spec.path}?${canonicalParams}`,
      };
    }

    if (!parsed.pathname.startsWith(spec.path)) {
      return null;
    }
    const remainder = parsed.pathname.slice(spec.path.length);
    const token = remainder.split("/")[0];
    if (!isValidToken(token)) return null;

    return {
      token,
      key: `${spec.host}${spec.path}${token}`,
      url: `https://${spec.host}${spec.path}${token}`,
    };
  }

  // "https://evil.com/x;claude.ai/referral/abc" is one link to evil.com.
  function isInsideAnotherUrl(text, index) {
    const before = text.slice(Math.max(0, index - MAX_URL_LEN), index);
    const token = before.split(/\s/).pop();
    return /:\/\/|[a-z0-9-]\.[a-z]{2,}[/?#:]/i.test(token);
  }

  function extractTargetUrlsFromText(text, targetPrefix = DEFAULT_TARGET_PREFIX) {
    if (typeof text !== "string" || !text) return [];
    const spec = parseTargetPrefix(targetPrefix);
    if (!spec) return [];

    const results = [];
    const seen = new Set();

    if (spec.queryParam) {
      const cleanPath = spec.path.replace(/\/+$/, "");
      const pattern = new RegExp(
        `${LEFT_BOUNDARY}(?:https?:\\/\\/)?(?:www\\.)?${escapeRegex(spec.host)}(?:${escapeRegex(cleanPath)}\\/?)?\\?[^\\s"'<>)]*`,
        "gi"
      );
      let match;
      while ((match = pattern.exec(text)) !== null) {
        if (isInsideAnotherUrl(text, match.index)) continue;
        const candidate = match[0];
        if (candidate.includes("\u2026") || candidate.includes("...")) continue;
        const parsed = matchTargetUrl(
          /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`,
          spec.prefix
        );
        if (!parsed || seen.has(parsed.key)) continue;
        seen.add(parsed.key);
        results.push(parsed);
      }
      return results;
    }

    const pattern = new RegExp(
      `${LEFT_BOUNDARY}(?:https?:\\/\\/)?(?:www\\.)?${escapeRegex(spec.prefix)}([A-Za-z0-9_-]+)(\\u2026|\\.\\.\\.)?`,
      "gi"
    );

    let match;
    while ((match = pattern.exec(text)) !== null) {
      if (match[2] || isInsideAnotherUrl(text, match.index)) continue;
      const candidate = match[0].replace(/^https?:\/\//i, "");
      const parsed = matchTargetUrl(`https://${candidate}`, spec.prefix);
      if (!parsed || seen.has(parsed.key)) continue;
      seen.add(parsed.key);
      results.push(parsed);
    }

    return results;
  }

  function sanitizeTweetUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) {
      return { tweetUrl: "", author: "" };
    }
    const match = rawUrl.trim().match(TWEET_URL_RE);
    if (!match) return { tweetUrl: "", author: "" };
    const author = match[1] || "";
    const statusId = match[2];
    return {
      author,
      tweetUrl: author
        ? `https://x.com/${author}/status/${statusId}`
        : `https://x.com/i/web/status/${statusId}`,
    };
  }

  function isFresh(publishedAtMs, maxAgeSec, nowMs = Date.now()) {
    const limit = Number(maxAgeSec);
    if (!Number.isFinite(limit) || limit <= 0) return true;
    if (!Number.isFinite(publishedAtMs)) return false;

    const ageSec = (nowMs - publishedAtMs) / 1000;
    return ageSec <= limit && ageSec >= -60;
  }

  function formatAge(publishedAtMs, nowMs = Date.now()) {
    if (!Number.isFinite(publishedAtMs)) return "unknown age";
    const diffSec = Math.max(0, Math.floor((nowMs - publishedAtMs) / 1000));
    if (diffSec < 5) return "just now";
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDays = Math.floor(diffHr / 24);
    return `${diffDays}d ago`;
  }

  function formatCountdownShort(totalSec) {
    const sec = Math.max(0, Math.ceil(Number(totalSec) || 0));
    if (sec < 60) return `${sec}s`;
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
  }

  function matchesShowNewPostsLabel(label) {
    if (typeof label !== "string") return false;
    const trimmed = label.trim();
    if (!trimmed) return false;
    return SHOW_NEW_POSTS_RE.test(trimmed);
  }

  function isXErrorText(text) {
    if (typeof text !== "string" || !text) return false;
    return X_ERROR_TEXT_RE.test(text);
  }

  function computeSafeIntervalSec(
    baseIntervalSec,
    remaining,
    resetEpochSec,
    nowMs = Date.now()
  ) {
    const base = Math.max(
      MIN_INTERVAL_SEC,
      Number(baseIntervalSec) || DEFAULT_SETTINGS.intervalSec
    );
    if (Number.isFinite(remaining) && remaining <= 2 && !Number.isFinite(resetEpochSec)) {
      return { backoffMs: 60000, intervalSec: Math.max(30, base) };
    }
    if (!Number.isFinite(remaining) || !Number.isFinite(resetEpochSec)) {
      return { backoffMs: 0, intervalSec: base };
    }

    const secsUntilReset = Math.max(
      0,
      Math.ceil((resetEpochSec * 1000 - nowMs) / 1000)
    );

    if (remaining <= 2) {
      return {
        backoffMs: Math.min(900000, Math.max(60000, (secsUntilReset + 5) * 1000)),
        intervalSec: Math.max(30, base),
      };
    }

    const safeBudget = Math.max(1, remaining - 2);
    const paced = Math.ceil(secsUntilReset / safeBudget);
    return {
      backoffMs: 0,
      intervalSec: Math.max(base, Math.min(120, paced)),
    };
  }

  function createSerialQueue() {
    let tail = Promise.resolve();
    return function enqueue(fn) {
      const run = tail.then(fn, fn);
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    };
  }

  function pruneSeenMap(seenMap, maxEntries = 1000) {
    const out = Object.create(null);
    if (!seenMap || typeof seenMap !== "object") return out;
    const limit = Math.max(1, Number(maxEntries) || 1000);
    const entries = Object.entries(seenMap);

    if (entries.length > limit) {
      entries.sort((a, b) => {
        const ta = typeof a[1] === "number" ? a[1] : Number(a[1] && a[1].ts) || 0;
        const tb = typeof b[1] === "number" ? b[1] : Number(b[1] && b[1].ts) || 0;
        return tb - ta;
      });
    }

    const count = Math.min(entries.length, limit);
    for (let i = 0; i < count; i++) {
      out[entries[i][0]] = entries[i][1];
    }
    return out;
  }

  return {
    PRESETS,
    DEFAULT_TARGET_PREFIX,
    MIN_INTERVAL_SEC,
    DEFAULT_SETTINGS,
    normalizeTargetPrefix,
    isShortLink,
    withoutCode,
    parseTargetPrefix,
    buildSearchUrl,
    isTargetSearchUrl,
    isOwnSearchUrl,
    isLatestSearchUrl,
    ensureLatestSearchUrl,
    matchTargetUrl,
    extractTargetUrlsFromText,
    sanitizeTweetUrl,
    isFresh,
    formatAge,
    formatCountdownShort,
    matchesShowNewPostsLabel,
    isXErrorText,
    computeSafeIntervalSec,
    createSerialQueue,
    pruneSeenMap,
  };
});
