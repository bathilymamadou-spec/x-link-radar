(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  root.XLinkRadarSources = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  const BLUESKY_ORIGIN = "https://api.bsky.app/*";
  const BLUESKY_API_ORIGIN = "https://api.bsky.app";
  const BLUESKY_ENDPOINT = "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts";
  const MAX_POSTS_PER_POLL = 25;
  const MAX_FACETS_PER_POST = 50;
  const MAX_AUTO_OPEN_PER_POST = 3;
  const MAX_CANDIDATES_PER_POLL = 50;
  const MAX_RAW_TEXT_LEN = 2000;
  const MAX_ETAG_LEN = 256;
  const DEFAULT_TIMEOUT_MS = 8000;
  const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
  const MIN_BACKOFF_MS = 30000;
  const MAX_BACKOFF_MS = 900000;

  const PROVIDERS = Object.freeze({
    bluesky: Object.freeze({ id: "bluesky", label: "Bluesky", origin: BLUESKY_ORIGIN, minIntervalSec: 30 }),
  });

  const DID_RE = /^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$/;
  const RKEY_RE = /^[A-Za-z0-9._~:-]{1,64}$/;
  const DNS_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  const DNS_TLD_RE = /^[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  const DID_WEB_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const AT_URI_RE = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]+))\/app\.bsky\.feed\.post\/([A-Za-z0-9._~:-]{1,64})$/;
  const BSKY_POST_URL_RE = /^https:\/\/bsky\.app\/profile\/([^/?#%\\]+)\/post\/([A-Za-z0-9._~:-]{1,64})$/;
  const NUMERIC_RE = /^\d+(?:\.\d+)?$/;
  const INTEGER_RE = /^\d+$/;
  const JSON_CONTENT_TYPE_RE = /^application\/json(?:\s*;|\s*$)/i;

  const utf8Encoder = new TextEncoder();
  const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

  const resolveLib = (lib) => (lib && typeof lib === "object" ? lib : (root && root.XLinkRadarLib) || globalThis.XLinkRadarLib || null);
  const controlRe = (lib) => (lib && lib.CONTROL_OR_INVISIBLE_RE) || /[\u0000-\u001F\u007F-\u00A0]/;
  const hasUnsafe = (str, lib) => controlRe(lib).test(str);
  const stripUnsafe = (str, lib) => (typeof str === "string" ? str.replace(new RegExp(controlRe(lib).source, "g"), "") : "");
  const isValidRkey = (rkey) => typeof rkey === "string" && RKEY_RE.test(rkey) && rkey !== "." && rkey !== "..";

  function isValidDid(did) {
    if (typeof did !== "string" || !DID_RE.test(did)) return false;
    if (!did.startsWith("did:web:")) return true;
    const host = did.slice(8);
    return Boolean(host) && host.length <= 253 && host.split(".").every((l) => DID_WEB_LABEL_RE.test(l));
  }

  function isValidBlueskyHandle(handle, lib) {
    if (typeof handle !== "string" || !handle || handle.length > 253 || hasUnsafe(handle, lib)) return false;
    const lower = handle.toLowerCase();
    if (lower === "handle.invalid" || lower.endsWith(".invalid")) return false;
    const labels = lower.split(".");
    if (labels.length < 2) return false;
    return labels.every((l, i) => (i === labels.length - 1 ? DNS_TLD_RE : DNS_LABEL_RE).test(l));
  }

  function sanitizePostUrl(rawUrl, source, lib) {
    const empty = { author: "", postUrl: "" };
    const eLib = resolveLib(lib);
    if (typeof rawUrl !== "string" || !rawUrl || hasUnsafe(rawUrl, eLib)) return empty;
    const trimmed = rawUrl.trim();
    if (!trimmed) return empty;

    const src = typeof source === "string" && source ? source.toLowerCase() : "x";
    if (src === "x") {
      if (!eLib || typeof eLib.sanitizeTweetUrl !== "function") return empty;
      const res = eLib.sanitizeTweetUrl(trimmed);
      return res && res.tweetUrl ? { author: typeof res.author === "string" ? res.author : "", postUrl: String(res.tweetUrl) } : empty;
    }
    if (src !== "bluesky") return empty;
    if (eLib && typeof eLib.isSafeHttpsUrl === "function" && !eLib.isSafeHttpsUrl(trimmed)) return empty;
    if (/[?#\\]/.test(trimmed) || !trimmed.startsWith("https://bsky.app/")) return empty;
    let parsed;
    try { parsed = new URL(trimmed); } catch { return empty; }
    if (parsed.protocol !== "https:" || parsed.hostname !== "bsky.app" || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return empty;
    }
    const m = trimmed.match(BSKY_POST_URL_RE);
    if (!m || !isValidRkey(m[2])) return empty;
    const actor = isValidDid(m[1]) ? m[1] : isValidBlueskyHandle(m[1], eLib) ? m[1].toLowerCase() : "";
    if (!actor || parsed.pathname !== `/profile/${m[1]}/post/${m[2]}`) return empty;
    return { author: actor, postUrl: `https://bsky.app/profile/${actor}/post/${m[2]}` };
  }

  function cleanPrefixForQuery(raw, lib) {
    if (typeof raw !== "string") return "";
    const cleaned = stripUnsafe(raw, lib).trim();
    if (!cleaned) return "";
    if (lib && typeof lib.parseTargetPrefix === "function") {
      const spec = lib.parseTargetPrefix(cleaned);
      if (spec && typeof spec.prefix === "string" && spec.prefix) {
        return stripUnsafe(spec.prefix, lib).replace(/"/g, "").trim();
      }
    }
    return cleaned.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/"/g, "").trim();
  }

  function hasTopLevelOr(str) {
    for (let i = 0, depth = 0, inQ = false; i < str.length; i++) {
      const ch = str[i];
      if (ch === '"') inQ = !inQ;
      else if (!inQ && ch === "(") depth++;
      else if (!inQ && ch === ")" && depth > 0) depth--;
      else if (!inQ && depth === 0 && str.slice(i, i + 4) === " OR ") return true;
    }
    return false;
  }

  function buildBlueskySearchUrl(targetPrefix, queryFilter = "", opts = {}) {
    const o = opts && typeof opts === "object" ? opts : {};
    const lib = resolveLib(o.lib);
    const seen = new Set();
    const prefixes = [];
    for (const raw of [targetPrefix, ...(Array.isArray(o.aliasPrefixes) ? o.aliasPrefixes : [])]) {
      const cleaned = cleanPrefixForQuery(raw, lib);
      if (cleaned && !seen.has(cleaned.toLowerCase())) {
        seen.add(cleaned.toLowerCase());
        prefixes.push(cleaned);
      }
    }
    if (!prefixes.length) return "";
    const prefixQ = prefixes.length === 1 ? `"${prefixes[0]}"` : `(${prefixes.map((p) => `"${p}"`).join(" OR ")})`;
    const fmt = lib && typeof lib.formatFilterForBluesky === "function" ? lib.formatFilterForBluesky(queryFilter) : { q: "", lang: "" };
    const cleanFilter = fmt && typeof fmt.q === "string" ? fmt.q.trim() : "";
    const lang = fmt && typeof fmt.lang === "string" ? fmt.lang.trim() : "";
    const url = new URL(BLUESKY_ENDPOINT);
    url.searchParams.set("q", cleanFilter ? `${prefixQ} ${hasTopLevelOr(cleanFilter) ? `(${cleanFilter})` : cleanFilter}` : prefixQ);
    url.searchParams.set("sort", "latest");
    url.searchParams.set("limit", String(MAX_POSTS_PER_POLL));
    if (lang) url.searchParams.set("lang", lang);
    return url.toString();
  }

  function buildFetchHeaders(etag, lib) {
    const headers = { Accept: "application/json" };
    if (typeof etag === "string") {
      const clean = etag.trim();
      if (clean && clean.length <= MAX_ETAG_LEN && !hasUnsafe(clean, resolveLib(lib))) headers["If-None-Match"] = clean;
    }
    return headers;
  }

  function getHeader(headers, name) {
    if (!headers || typeof headers !== "object" || typeof name !== "string") return "";
    const lower = name.toLowerCase();
    if (typeof headers.get === "function") {
      const v = headers.get(lower) ?? headers.get(name);
      return v == null ? "" : String(v);
    }
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === lower && headers[k] != null) return String(headers[k]);
    }
    return "";
  }

  const clampBackoffMs = (ms) => Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, Math.ceil(ms)));

  function parseRetryAfterMs(headers, nowMs = Date.now()) {
    const retry = getHeader(headers, "Retry-After").trim();
    if (retry) {
      if (NUMERIC_RE.test(retry) && Number(retry) >= 0) return clampBackoffMs(Number(retry) * 1000);
      const dt = Date.parse(retry);
      if (Number.isFinite(dt)) return clampBackoffMs(dt - nowMs);
    }
    const reset = getHeader(headers, "ratelimit-reset").trim();
    if (reset && NUMERIC_RE.test(reset) && Number(reset) > 0) return clampBackoffMs(Number(reset) * 1000 - nowMs);
    return null;
  }

  function parseIsoMs(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
    const trimmed = value.replace(/(\.\d{3})\d+/, "$1");
    return trimmed !== value && Number.isFinite(Date.parse(trimmed)) ? Date.parse(trimmed) : null;
  }

  function getExternal(embed) {
    if (!embed || typeof embed !== "object") return [];
    const list = [];
    if (embed.external && typeof embed.external === "object") list.push(embed.external);
    if (embed.media && embed.media.external && typeof embed.media.external === "object") list.push(embed.media.external);
    return list;
  }

  function maskFacetByteSpans(text, facets) {
    if (!Array.isArray(facets) || !facets.length) return text;
    let bytes = null;
    for (let f = 0; f < Math.min(facets.length, MAX_FACETS_PER_POST); f++) {
      const facet = facets[f];
      if (!facet || !Array.isArray(facet.features)) continue;
      if (!facet.features.some((ft) => ft && ft.$type === "app.bsky.richtext.facet#link")) continue;
      const start = facet.index && facet.index.byteStart;
      const end = facet.index && facet.index.byteEnd;
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) return "";
      if (!bytes) bytes = utf8Encoder.encode(text);
      if (end > bytes.length || (bytes[start] & 0xc0) === 0x80 || (end < bytes.length && (bytes[end] & 0xc0) === 0x80)) return "";
      bytes.fill(0x20, start, end);
    }
    return bytes ? utf8Decoder.decode(bytes) : text;
  }

  function extractFacetUrls(facets, onUrl) {
    if (!Array.isArray(facets)) return;
    for (let f = 0; f < Math.min(facets.length, MAX_FACETS_PER_POST); f++) {
      const features = facets[f] && facets[f].features;
      if (!Array.isArray(features)) continue;
      for (const ft of features) {
        if (ft && ft.$type === "app.bsky.richtext.facet#link" && typeof ft.uri === "string" && ft.uri) onUrl(ft.uri);
      }
    }
  }

  function extractQuotedEmbedUrls(node, onUrl, onText, depth = 0) {
    if (!node || typeof node !== "object" || depth > 2) return;
    const scanRec = (rec) => {
      if (!rec || typeof rec !== "object") return;
      extractFacetUrls(rec.facets, onUrl);
      for (const ext of getExternal(rec.embed)) if (typeof ext.uri === "string" && ext.uri) onUrl(ext.uri);
      if (typeof rec.text === "string" && rec.text) {
        const masked = maskFacetByteSpans(rec.text, rec.facets);
        if (masked) onText(masked);
      }
    };
    scanRec(node.value);
    if (Array.isArray(node.embeds)) {
      for (const sub of node.embeds) for (const ext of getExternal(sub)) if (typeof ext.uri === "string" && ext.uri) onUrl(ext.uri);
    }
    for (const ext of getExternal(node.embed)) if (typeof ext.uri === "string" && ext.uri) onUrl(ext.uri);
    if (node.facets || node.text) scanRec(node);
    if (node.record && typeof node.record === "object" && depth < 1) extractQuotedEmbedUrls(node.record, onUrl, onText, depth + 1);
  }

  function extractBlueskyCandidates(json, targetPrefix, opts = {}, lib) {
    const eLib = resolveLib(lib);
    const matchFn = eLib && (eLib.matchTargetUrlDetailed || eLib.matchTargetUrl);
    if (!json || typeof json !== "object" || !Array.isArray(json.posts) || typeof matchFn !== "function") return [];

    const options = opts && typeof opts === "object" ? opts : {};
    const out = [];
    const matchOne = (rawUrl) => {
      if (typeof rawUrl !== "string" || !rawUrl) return null;
      const r = matchFn(rawUrl, targetPrefix, options);
      return r && r.key && r.url ? { key: r.key, token: r.token, url: r.url, matchedPrefix: r.matchedPrefix || targetPrefix, allowAutoOpen: r.allowAutoOpen !== false } : null;
    };

    for (const post of json.posts.slice(0, MAX_POSTS_PER_POLL)) {
      if (out.length >= MAX_CANDIDATES_PER_POLL) break;
      if (!post || typeof post !== "object" || typeof post.uri !== "string" || hasUnsafe(post.uri, eLib)) continue;
      const uriMatch = post.uri.match(AT_URI_RE);
      if (!uriMatch || !isValidDid(uriMatch[1]) || !isValidRkey(uriMatch[2])) continue;
      if (!post.author || typeof post.author !== "object" || post.author.did !== uriMatch[1]) continue;

      const actor = isValidBlueskyHandle(post.author.handle, eLib) ? post.author.handle.toLowerCase() : uriMatch[1];
      const sanitized = sanitizePostUrl(`https://bsky.app/profile/${actor}/post/${uriMatch[2]}`, "bluesky", eLib);
      if (!sanitized.postUrl) continue;

      const record = post.record && typeof post.record === "object" ? post.record : null;
      const indexedAt = parseIsoMs(post.indexedAt);
      const createdAt = record ? parseIsoMs(record.createdAt) : null;
      const publishedAt = indexedAt !== null ? (createdAt !== null ? Math.min(createdAt, indexedAt) : indexedAt) : null;
      const recordText = record && typeof record.text === "string" ? record.text : "";
      const externals = [...getExternal(record && record.embed), ...getExternal(post.embed)];
      const fallbackDesc =
        recordText === ""
          ? externals.map((e) => (typeof e.description === "string" ? e.description.trim() : "")).find(Boolean) || ""
          : "";
      const rawText = (recordText || fallbackDesc).slice(0, MAX_RAW_TEXT_LEN);
      const langs = record && Array.isArray(record.langs) ? record.langs.filter((l) => typeof l === "string" && l.trim()).slice(0, 8) : [];

      const perPost = new Map();
      const recordMatch = (m, isQuoted) => {
        if (!m || !m.key || !m.url) return;
        const ex = perPost.get(m.key);
        if (!ex) perPost.set(m.key, { match: m, isQuoted: Boolean(isQuoted) });
        else if (ex.isQuoted && !isQuoted) { ex.isQuoted = false; ex.match = m; }
      };
      const handleUrl = (u, q) => { const m = matchOne(u); if (m) recordMatch(m, q); };
      const handleText = (text, q) => {
        if (!text || typeof eLib.extractTargetUrlsFromText !== "function") return;
        const found = eLib.extractTargetUrlsFromText(text, targetPrefix, options);
        if (!Array.isArray(found)) return;
        for (const it of found) {
          if (!it || typeof it !== "object" || !it.url) continue;
          const norm = it.key && it.matchedPrefix
            ? { key: it.key, token: it.token, url: it.url, matchedPrefix: it.matchedPrefix, allowAutoOpen: it.allowAutoOpen !== false }
            : matchOne(it.url) || (it.key ? { key: it.key, token: it.token, url: it.url, matchedPrefix: it.matchedPrefix || targetPrefix, allowAutoOpen: it.allowAutoOpen !== false } : null);
          if (norm) recordMatch(norm, q);
        }
      };

      if (record) extractFacetUrls(record.facets, (u) => handleUrl(u, false));
      for (const ext of externals) if (typeof ext.uri === "string" && ext.uri) handleUrl(ext.uri, false);
      if (recordText) {
        const masked = maskFacetByteSpans(recordText, record && record.facets);
        if (masked) handleText(masked, false);
      } else if (fallbackDesc) {
        handleText(fallbackDesc, false);
      }
      for (const qNode of [
        record && record.embed && record.embed.record,
        record && record.embed && record.embed.recordWithMedia && record.embed.recordWithMedia.record,
        post.embed && post.embed.record,
        post.embed && post.embed.recordWithMedia && post.embed.recordWithMedia.record,
      ]) {
        extractQuotedEmbedUrls(qNode, (u) => handleUrl(u, true), (t) => handleText(t, true), 0);
      }

      const entries = Array.from(perPost.values());
      const direct = entries.filter((e) => !e.isQuoted);
      const quoted = entries.filter((e) => e.isQuoted);
      const directUnderCap = direct.length <= MAX_AUTO_OPEN_PER_POST;
      const quotedUnderCap = quoted.length <= MAX_AUTO_OPEN_PER_POST;
      for (const e of [...direct, ...quoted].slice(0, MAX_AUTO_OPEN_PER_POST)) {
        if (out.length >= MAX_CANDIDATES_PER_POLL) break;
        out.push({
          source: "bluesky",
          key: e.match.key,
          token: e.match.token,
          url: e.match.url,
          matchedPrefix: e.match.matchedPrefix || targetPrefix,
          author: sanitized.author,
          postUrl: sanitized.postUrl,
          tweetUrl: "",
          publishedAt,
          isQuoted: e.isQuoted,
          allowAutoOpen: (e.isQuoted ? quotedUnderCap : directUnderCap) && e.match.allowAutoOpen !== false,
          rawText,
          langs,
        });
      }
    }
    return out;
  }

  const cancelQuietly = async (res) => {
    try { if (res && res.body && typeof res.body.cancel === "function") await res.body.cancel(); } catch {}
  };

  async function readBodyWithLimit(res, maxBytes) {
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value.buffer || value, value.byteOffset || 0, value.byteLength);
          if ((total += chunk.byteLength) > maxBytes) { reader.cancel().catch(() => {}); return { ok: false, error: "too_large" }; }
          chunks.push(chunk);
        }
      } catch (err) {
        reader.cancel().catch(() => {});
        return { ok: false, error: err && err.name === "AbortError" ? "timeout" : "network_error" };
      }
      const merged = new Uint8Array(total);
      for (let i = 0, off = 0; i < chunks.length; off += chunks[i].byteLength, i++) merged.set(chunks[i], off);
      return { ok: true, text: utf8Decoder.decode(merged) };
    }
    if (typeof res.text === "function") {
      const text = await res.text();
      if (typeof text !== "string") return { ok: false, error: "bad_body" };
      return text.length > maxBytes || utf8Encoder.encode(text).byteLength > maxBytes ? { ok: false, error: "too_large" } : { ok: true, text };
    }
    return { ok: false, error: "bad_body" };
  }

  async function fetchBlueskyFeed(params = {}) {
    const {
      targetPrefix, queryFilter = "", opts = {}, etag = "",
      fetchImpl = globalThis.fetch, lib, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES,
    } = params && typeof params === "object" ? params : {};

    const eLib = resolveLib(lib);
    const searchOpts = opts && typeof opts === "object" ? (lib !== undefined ? { ...opts, lib } : opts) : { lib };
    const url = buildBlueskySearchUrl(targetPrefix, queryFilter, searchOpts);
    if (!url) return { ok: false, status: 0, error: "invalid_query" };
    if (new URL(url).origin !== BLUESKY_API_ORIGIN) return { ok: false, status: 0, error: "bad_origin" };
    if (typeof fetchImpl !== "function") return { ok: false, status: 0, error: "no_fetch" };

    const limitBytes = Math.max(1, Number(maxBytes) || DEFAULT_MAX_BYTES);
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let didTimeout = false;
    const timer = controller && setTimeout(() => { didTimeout = true; controller.abort(); }, Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));

    try {
      let res;
      try {
        res = await fetchImpl(url, {
          method: "GET", headers: buildFetchHeaders(etag, eLib), credentials: "omit",
          cache: "no-store", referrerPolicy: "no-referrer", redirect: "error",
          signal: controller ? controller.signal : undefined,
        });
      } catch (err) {
        return { ok: false, status: 0, error: didTimeout || (err && err.name === "AbortError") ? "timeout" : "network_error" };
      }
      if (!res || typeof res !== "object") return { ok: false, status: 0, error: "network_error" };
      if (typeof res.url === "string" && res.url) {
        let origin = "";
        try { origin = new URL(res.url).origin; } catch {}
        if (origin !== BLUESKY_API_ORIGIN) { await cancelQuietly(res); return { ok: false, status: 0, error: "bad_origin" }; }
      }

      const rawEtag = getHeader(res.headers, "ETag").trim();
      const newEtag = rawEtag && rawEtag.length <= MAX_ETAG_LEN && !hasUnsafe(rawEtag, eLib) ? rawEtag : "";
      const status = Number(res.status) || 0;
      if (status === 304) {
        const prev = typeof etag === "string" ? etag.trim() : "";
        return { ok: true, status: 304, notModified: true, etag: newEtag || (prev.length <= MAX_ETAG_LEN ? prev : ""), candidates: [] };
      }
      if (status === 429 || status === 503 || status === 403) {
        await cancelQuietly(res);
        return { ok: false, status, rateLimited: true, retryAfterMs: parseRetryAfterMs(res.headers), error: "rate_limited" };
      }
      if (status < 200 || status >= 300 || res.ok === false) { await cancelQuietly(res); return { ok: false, status, error: "http_error" }; }
      if (!JSON_CONTENT_TYPE_RE.test(getHeader(res.headers, "Content-Type").trim())) { await cancelQuietly(res); return { ok: false, status, error: "bad_content_type" }; }
      const cl = getHeader(res.headers, "Content-Length").trim();
      if (cl && INTEGER_RE.test(cl) && Number(cl) > limitBytes) { await cancelQuietly(res); return { ok: false, status, error: "too_large" }; }

      let body;
      try { body = await readBodyWithLimit(res, limitBytes); } catch (err) {
        return { ok: false, status: 0, error: didTimeout || (err && err.name === "AbortError") ? "timeout" : "network_error" };
      }
      if (!body.ok) return { ok: false, status: body.error === "timeout" ? 0 : status, error: body.error };
      let json;
      try { json = JSON.parse(body.text); } catch { return { ok: false, status, error: "bad_json" }; }
      if (!json || typeof json !== "object") return { ok: false, status, error: "bad_json" };
      return { ok: true, status: 200, etag: newEtag, candidates: extractBlueskyCandidates(json, targetPrefix, opts, eLib) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    BLUESKY_ORIGIN, BLUESKY_API_ORIGIN, BLUESKY_ENDPOINT,
    MAX_POSTS_PER_POLL, MAX_FACETS_PER_POST, MAX_AUTO_OPEN_PER_POST, MAX_CANDIDATES_PER_POLL,
    PROVIDERS, sanitizePostUrl, buildBlueskySearchUrl, buildFetchHeaders,
    parseRetryAfterMs, extractBlueskyCandidates, fetchBlueskyFeed,
  };
});
