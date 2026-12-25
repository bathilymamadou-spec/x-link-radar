(function () {
  "use strict";

  if (window.__XLR_MAIN_HOOK__) return;
  window.__XLR_MAIN_HOOK__ = true;

  const MAX_BUFFERED_BATCHES = 30;
  const MAX_TCO_CACHE = 500;
  const recentBatches = [];
  const mergedTcoMap = Object.create(null);

  function getEndpoint(url) {
    const parser = globalThis.XLinkRadarGraphQL;
    return parser ? parser.getTargetApiEndpoint(url) : null;
  }

  function extractRequestUrl(input) {
    if (typeof input === "string") return input;
    if (input && typeof input.url === "string") return input.url;
    if (input && typeof input.href === "string") return input.href;
    return "";
  }

  function parseIntHeader(raw) {
    if (raw === null || raw === undefined || raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.floor(n) : null;
  }

  function extractFetchRateHeaders(response) {
    try {
      if (!response || !response.headers || typeof response.headers.get !== "function") {
        return { limit: null, remaining: null, resetEpochSec: null };
      }
      return {
        limit: parseIntHeader(response.headers.get("x-rate-limit-limit")),
        remaining: parseIntHeader(response.headers.get("x-rate-limit-remaining")),
        resetEpochSec: parseIntHeader(response.headers.get("x-rate-limit-reset")),
      };
    } catch {
      return { limit: null, remaining: null, resetEpochSec: null };
    }
  }

  function extractXhrRateHeaders(xhr) {
    try {
      if (!xhr || typeof xhr.getResponseHeader !== "function") {
        return { limit: null, remaining: null, resetEpochSec: null };
      }
      return {
        limit: parseIntHeader(xhr.getResponseHeader("x-rate-limit-limit")),
        remaining: parseIntHeader(xhr.getResponseHeader("x-rate-limit-remaining")),
        resetEpochSec: parseIntHeader(xhr.getResponseHeader("x-rate-limit-reset")),
      };
    } catch {
      return { limit: null, remaining: null, resetEpochSec: null };
    }
  }

  function pruneMergedTco() {
    const keys = Object.keys(mergedTcoMap);
    if (keys.length <= MAX_TCO_CACHE) return;
    const dropCount = keys.length - MAX_TCO_CACHE;
    for (let i = 0; i < dropCount; i++) {
      delete mergedTcoMap[keys[i]];
    }
  }

  function emit(type, payload) {
    try {
      window.postMessage(
        { source: "XLR_MAIN_HOOK", type, ...payload },
        window.location.origin
      );
    } catch {
      // Ignore postMessage failures during navigation/teardown.
    }
  }

  function emitRateLimitInfo(endpoint, meta) {
    if (!meta || (meta.remaining === null && meta.resetEpochSec === null)) return;
    emit("RATE_LIMIT_INFO", {
      endpoint,
      limit: meta.limit,
      remaining: meta.remaining,
      resetEpochSec: meta.resetEpochSec,
    });
  }

  function emitRateLimited(endpoint, meta) {
    emit("RATE_LIMITED", {
      endpoint,
      status: 429,
      remaining: 0,
      resetEpochSec: (meta && meta.resetEpochSec) || null,
    });
  }

  function reportFailure(endpoint, status, rateMeta) {
    if (status === 429) {
      emitRateLimited(endpoint, rateMeta);
    } else if (status === 401) {
      emit("AUTH_REQUIRED", { endpoint, status: 401 });
    } else {
      emit("SEARCH_FAILED", { endpoint, status });
    }
  }

  function hasAuthErrorPayload(payload) {
    const parser = globalThis.XLinkRadarGraphQL;
    return Boolean(
      payload &&
        typeof payload === "object" &&
        parser &&
        typeof parser.hasAuthError === "function" &&
        parser.hasAuthError(payload)
    );
  }

  function handlePayload(endpoint, payload, rateMeta) {
    try {
      const parser = globalThis.XLinkRadarGraphQL;
      if (!parser || typeof parser.parseSearchResponse !== "function") return;
      if (!payload || typeof payload !== "object") return;

      if (
        typeof parser.hasRateLimitError === "function" &&
        parser.hasRateLimitError(payload)
      ) {
        emitRateLimited(endpoint, rateMeta);
        return;
      }

      // An empty result page is still a working search.
      const hasErrors = Array.isArray(payload.errors) && payload.errors.length > 0;
      if (!hasErrors && (payload.data || payload.globalObjects)) {
        emit("SEARCH_OK", { endpoint });
      }

      const parsed = parser.parseSearchResponse(payload);
      if (!parsed) return;

      const hasTweets = Array.isArray(parsed.tweets) && parsed.tweets.length > 0;
      const hasTco = parsed.tcoMap && Object.keys(parsed.tcoMap).length > 0;
      if (!hasTweets && !hasTco) return;

      if (hasTco) {
        Object.assign(mergedTcoMap, parsed.tcoMap);
        pruneMergedTco();
      }

      const batch = {
        endpoint,
        replay: false,
        tweets: parsed.tweets || [],
        tcoMap: parsed.tcoMap || {},
      };

      recentBatches.push(batch);
      if (recentBatches.length > MAX_BUFFERED_BATCHES) {
        recentBatches.shift();
      }

      emit("TIMELINE_DATA", batch);
    } catch {
      // Never disrupt X's own network flow.
    }
  }

  window.addEventListener("message", (event) => {
    try {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data;
      if (!data || data.source !== "XLR_CONTENT" || data.type !== "READY") return;

      for (const batch of recentBatches) {
        emit("TIMELINE_DATA", { ...batch, replay: true });
      }
      if (Object.keys(mergedTcoMap).length > 0) {
        emit("TIMELINE_DATA", {
          endpoint: "SearchTimeline",
          replay: true,
          tweets: [],
          tcoMap: { ...mergedTcoMap },
        });
      }
    } catch {
      // Ignore unexpected messages.
    }
  });

  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = function (...args) {
      let endpoint = null;
      try {
        endpoint = getEndpoint(extractRequestUrl(args[0]));
      } catch {
        endpoint = null;
      }
      const promise = originalFetch.apply(this, args);

      if (endpoint && promise && typeof promise.then === "function") {
        promise
          .then((response) => {
            try {
              if (!response) return;
              const rateMeta = extractFetchRateHeaders(response);
              if (response.status >= 400) {
                if (response.status === 403 && typeof response.clone === "function") {
                  response
                    .clone()
                    .json()
                    .then((json) => {
                      if (hasAuthErrorPayload(json)) {
                        emit("AUTH_REQUIRED", { endpoint, status: 403 });
                      } else {
                        reportFailure(endpoint, response.status, rateMeta);
                      }
                    })
                    .catch(() => {
                      reportFailure(endpoint, response.status, rateMeta);
                    });
                  return;
                }
                reportFailure(endpoint, response.status, rateMeta);
                return;
              }
              if (rateMeta.remaining !== null || rateMeta.resetEpochSec !== null) {
                emitRateLimitInfo(endpoint, rateMeta);
              }
              if (!response.ok || typeof response.clone !== "function") return;
              response
                .clone()
                .json()
                .then((json) => handlePayload(endpoint, json, rateMeta))
                .catch(() => {});
            } catch {
              // Ignore clone/read errors.
            }
          })
          .catch(() => {});
      }

      return promise;
    };
  }

  const xhrProto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (xhrProto && typeof xhrProto.open === "function" && typeof xhrProto.send === "function") {
    const originalOpen = xhrProto.open;
    const originalSend = xhrProto.send;
    const trackedUrlMap = new WeakMap();

    xhrProto.open = function (method, url, ...rest) {
      try {
        trackedUrlMap.set(this, typeof url === "string" ? url : String(url || ""));
      } catch {
        // Ignore WeakMap errors.
      }
      return originalOpen.call(this, method, url, ...rest);
    };

    xhrProto.send = function (...args) {
      try {
        const endpoint = getEndpoint(trackedUrlMap.get(this) || "");
        if (endpoint) {
          this.addEventListener("load", function () {
            try {
              const rateMeta = extractXhrRateHeaders(this);
              if (this.status >= 400) {
                if (this.status === 403) {
                  let json = null;
                  try {
                    if (this.responseType === "json" && this.response) {
                      json = this.response;
                    } else if (
                      (this.responseType === "" || this.responseType === "text") &&
                      typeof this.responseText === "string" &&
                      this.responseText
                    ) {
                      json = JSON.parse(this.responseText);
                    }
                  } catch {
                    json = null;
                  }
                  if (hasAuthErrorPayload(json)) {
                    emit("AUTH_REQUIRED", { endpoint, status: 403 });
                    return;
                  }
                }
                reportFailure(endpoint, this.status, rateMeta);
                return;
              }
              if (rateMeta.remaining !== null || rateMeta.resetEpochSec !== null) {
                emitRateLimitInfo(endpoint, rateMeta);
              }
              if (this.status < 200 || this.status >= 300) return;
              if (this.responseType === "json" && this.response) {
                handlePayload(endpoint, this.response, rateMeta);
              } else if (
                (this.responseType === "" || this.responseType === "text") &&
                typeof this.responseText === "string" &&
                this.responseText
              ) {
                handlePayload(endpoint, JSON.parse(this.responseText), rateMeta);
              }
            } catch {
              // Ignore malformed/non-JSON responses.
            }
          });
        }
      } catch {
        // Never disrupt XHR execution.
      }
      return originalSend.apply(this, args);
    };
  }
})();
