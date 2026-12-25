(function () {
  "use strict";

  if (window.__XLR_MAIN_HOOK__) return;
  window.__XLR_MAIN_HOOK__ = true;

  const MAX_BUFFERED_BATCHES = 30;
  const MAX_TCO_CACHE = 500;
  const recentBatches = [];
  const mergedTcoMap = Object.create(null);

  const getParser = () => globalThis.XLinkRadarGraphQL || null;
  const getEndpoint = (url) => {
    const parser = getParser();
    return parser ? parser.getTargetApiEndpoint(url) : null;
  };
  const extractRequestUrl = (input) =>
    typeof input === "string"
      ? input
      : input && typeof input.url === "string"
        ? input.url
        : input && typeof input.href === "string"
          ? input.href
          : "";
  const parseIntHeader = (raw) => {
    if (raw === null || raw === undefined || raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.floor(n) : null;
  };

  function extractRateHeaders(getHeader) {
    const empty = { limit: null, remaining: null, resetEpochSec: null };
    if (typeof getHeader !== "function") return empty;
    try {
      return {
        limit: parseIntHeader(getHeader("x-rate-limit-limit")),
        remaining: parseIntHeader(getHeader("x-rate-limit-remaining")),
        resetEpochSec: parseIntHeader(getHeader("x-rate-limit-reset")),
      };
    } catch {
      return empty;
    }
  }

  function emit(type, payload) {
    try {
      window.postMessage({ source: "XLR_MAIN_HOOK", type, ...payload }, window.location.origin);
    } catch {
      // Ignore postMessage failures during navigation/teardown.
    }
  }

  function emitRateLimited(endpoint, meta) {
    emit("RATE_LIMITED", { endpoint, status: 429, remaining: 0, resetEpochSec: meta?.resetEpochSec || null });
  }

  function reportFailure(endpoint, status, rateMeta) {
    if (status === 429) emitRateLimited(endpoint, rateMeta);
    else if (status === 401) emit("AUTH_REQUIRED", { endpoint, status: 401 });
    else emit("SEARCH_FAILED", { endpoint, status });
  }

  function hasAuthErrorPayload(payload) {
    const parser = getParser();
    return Boolean(payload && typeof payload === "object" && parser?.hasAuthError?.(payload));
  }

  function pruneMergedTco() {
    const keys = Object.keys(mergedTcoMap);
    for (let i = 0; i < keys.length - MAX_TCO_CACHE; i++) delete mergedTcoMap[keys[i]];
  }

  function handlePayload(endpoint, payload, rateMeta, requestPageUrl) {
    try {
      const parser = getParser();
      if (!parser || typeof parser.parseSearchResponse !== "function" || !payload || typeof payload !== "object") {
        return;
      }
      if (hasAuthErrorPayload(payload)) {
        emit("AUTH_REQUIRED", { endpoint, status: 200 });
        return;
      }
      if (parser.hasRateLimitError?.(payload)) {
        emitRateLimited(endpoint, rateMeta);
        return;
      }
      // An empty result page is still a working search.
      const hasErrors = Array.isArray(payload.errors) && payload.errors.length > 0;
      if (!hasErrors && (payload.data || payload.globalObjects)) emit("SEARCH_OK", { endpoint });

      const parsed = parser.parseSearchResponse(payload);
      if (!parsed) return;
      const hasTweets = Array.isArray(parsed.tweets) && parsed.tweets.length > 0;
      const hasTco = parsed.tcoMap && Object.keys(parsed.tcoMap).length > 0;
      if (!hasTweets && !hasTco) return;

      if (hasTco) {
        Object.assign(mergedTcoMap, parsed.tcoMap);
        pruneMergedTco();
      }
      const batch = { endpoint, replay: false, tweets: parsed.tweets || [], tcoMap: parsed.tcoMap || {} };
      recentBatches.push({ url: requestPageUrl || window.location.href, batch });
      if (recentBatches.length > MAX_BUFFERED_BATCHES) recentBatches.shift();
      emit("TIMELINE_DATA", batch);
    } catch {
      // Never disrupt X's own network flow.
    }
  }

  function readJsonResult(readJson, onSuccess, onError) {
    try {
      const value = readJson();
      if (value && typeof value.then === "function") value.then(onSuccess, onError);
      else onSuccess(value);
    } catch {
      onError();
    }
  }

  function handleResponseStatus(endpoint, status, rateMeta, readJson, requestPageUrl) {
    if (status >= 400) {
      if (status === 403 && typeof readJson === "function") {
        readJsonResult(
          readJson,
          (json) =>
            hasAuthErrorPayload(json)
              ? emit("AUTH_REQUIRED", { endpoint, status: 403 })
              : reportFailure(endpoint, 403, rateMeta),
          () => reportFailure(endpoint, 403, rateMeta)
        );
        return;
      }
      reportFailure(endpoint, status, rateMeta);
      return;
    }
    if (rateMeta.remaining !== null || rateMeta.resetEpochSec !== null) {
      emit("RATE_LIMIT_INFO", {
        endpoint,
        limit: rateMeta.limit,
        remaining: rateMeta.remaining,
        resetEpochSec: rateMeta.resetEpochSec,
      });
    }
    if (status < 200 || status >= 300 || typeof readJson !== "function") return;
    readJsonResult(readJson, (json) => handlePayload(endpoint, json, rateMeta, requestPageUrl), () => {});
  }

  function readXhrJson(xhr) {
    if (xhr.responseType === "json" && xhr.response) return xhr.response;
    if ((xhr.responseType === "" || xhr.responseType === "text") && typeof xhr.responseText === "string" && xhr.responseText) {
      return JSON.parse(xhr.responseText);
    }
    return null;
  }

  window.addEventListener("message", (event) => {
    try {
      if (event.source !== window || event.origin !== window.location.origin) return;
      if (event.data?.source !== "XLR_CONTENT" || event.data?.type !== "READY") return;
      const currentUrl = window.location.href;
      for (const entry of recentBatches) {
        if (entry.url === currentUrl) emit("TIMELINE_DATA", { ...entry.batch, replay: true });
      }
      if (Object.keys(mergedTcoMap).length > 0) {
        emit("TIMELINE_DATA", { endpoint: "SearchTimeline", replay: true, tweets: [], tcoMap: { ...mergedTcoMap } });
      }
    } catch {
      // Ignore unexpected messages.
    }
  });

  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = function (...args) {
      let endpoint = null;
      const requestPageUrl = window.location.href;
      try { endpoint = getEndpoint(extractRequestUrl(args[0])); } catch { endpoint = null; }
      const promise = originalFetch.apply(this, args);
      if (endpoint && promise && typeof promise.then === "function") {
        promise.then((response) => {
          try {
            if (!response) return;
            const rateMeta = extractRateHeaders(
              typeof response.headers?.get === "function" ? (n) => response.headers.get(n) : null
            );
            const readJson = typeof response.clone === "function" ? () => response.clone().json() : null;
            handleResponseStatus(endpoint, response.status, rateMeta, readJson, requestPageUrl);
          } catch {
            // Ignore unexpected response wrapper errors.
          }
        }).catch(() => {});
      }
      return promise;
    };
  }

  const xhrProto = window.XMLHttpRequest?.prototype;
  if (xhrProto && typeof xhrProto.open === "function" && typeof xhrProto.send === "function") {
    const originalOpen = xhrProto.open;
    const originalSend = xhrProto.send;
    const trackedUrlMap = new WeakMap();

    xhrProto.open = function (method, url, ...rest) {
      try { trackedUrlMap.set(this, typeof url === "string" ? url : String(url || "")); } catch {}
      return originalOpen.call(this, method, url, ...rest);
    };

    xhrProto.send = function (...args) {
      try {
        const endpoint = getEndpoint(trackedUrlMap.get(this) || "");
        if (endpoint) {
          const requestPageUrl = window.location.href;
          this.addEventListener("load", function () {
            try {
              const rateMeta = extractRateHeaders(
                typeof this.getResponseHeader === "function" ? (n) => this.getResponseHeader(n) : null
              );
              handleResponseStatus(endpoint, this.status, rateMeta, () => readXhrJson(this), requestPageUrl);
            } catch {
              // Ignore malformed/non-JSON responses.
            }
          }, { once: true });
        }
      } catch {
        // Never disrupt XHR execution.
      }
      return originalSend.apply(this, args);
    };
  }
})();
