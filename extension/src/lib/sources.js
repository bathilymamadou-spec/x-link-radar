(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.XLinkRadarSources = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  const BLUESKY_ORIGIN = "https://api.bsky.app/*";
  const BLUESKY_API_ORIGIN = "https://api.bsky.app";
  const BLUESKY_ENDPOINT = "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts";

  const MAX_POSTS_PER_POLL = 25;
  const MAX_AUTO_OPEN_PER_POST = 3;
  const MAX_RAW_TEXT_LEN = 2000;
  const DEFAULT_TIMEOUT_MS = 8000;
  const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
  const MIN_BACKOFF_MS = 60000;
  const MAX_BACKOFF_MS = 900000;

  const PROVIDERS = Object.freeze({
    bluesky: Object.freeze({
      id: "bluesky",
      label: "Bluesky",
      origin: BLUESKY_ORIGIN,
      minIntervalSec: 30,
    }),
  });

  // Control, bidi, zero-width, soft hyphen, and combining grapheme joiner characters.
  const UNSAFE_CHARS_RE =
    /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD\u034F]/;

  const TWEET_URL_RE =
    /^https:\/\/(?:x|twitter)\.com\/(?:([A-Za-z0-9_]{1,15})|i\/web)\/status\/(\d{1,20})$/;

  const DID_RE = /^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$/;
  const RKEY_RE = /^[A-Za-z0-9._~:-]{1,64}$/;
  const DNS_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  const DNS_TLD_RE = /^[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  const DID_WEB_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

  const AT_URI_RE =
    /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]+))\/app\.bsky\.feed\.post\/([A-Za-z0-9._~:-]{1,64})$/;

  const BSKY_POST_URL_RE =
    /^https:\/\/bsky\.app\/profile\/([^/?#%\\]+)\/post\/([A-Za-z0-9._~:-]{1,64})$/;

  const LANG_OP_RE = /^lang:([a-z]{2,3}(?:-[a-z]{2})?)$/i;
  const ANY_LANG_OP_RE = /^-?lang:/i;
  // from: is X-only (matches popup.js X_ONLY_OP_RE and matcher.js HANDLE_RE).
  const STRIPPED_OP_RE =
    /^-?(?:from|filter|min_faves|min_retweets|min_replies|to|domain|since|until|since_time|until_time|since_id|max_id|within_time|url|site|geocode|near|within):/i;

  const NUMERIC_RE = /^\d+(?:\.\d+)?$/;
  const INTEGER_RE = /^\d+$/;
  const JSON_CONTENT_TYPE_RE = /^application\/json(?:\s*;|\s*$)/i;

  const utf8Encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
  const utf8Decoder =
    typeof TextDecoder === "function" ? new TextDecoder("utf-8", { fatal: false }) : null;

  function resolveLib(lib) {
    if (lib && typeof lib === "object") return lib;
    if (root && root.XLinkRadarLib) return root.XLinkRadarLib;
    if (typeof globalThis !== "undefined" && globalThis.XLinkRadarLib) {
      return globalThis.XLinkRadarLib;
    }
    return null;
  }

  function stripUnsafeChars(str) {
    if (typeof str !== "string") return "";
    return str.replace(new RegExp(UNSAFE_CHARS_RE.source, "g"), "");
  }

  function isValidDid(did) {
    if (typeof did !== "string" || !DID_RE.test(did)) return false;
    if (did.startsWith("did:web:")) {
      const host = did.slice(8);
      if (!host || host.length > 253) return false;
      const labels = host.split(".");
      for (const label of labels) {
        if (!DID_WEB_LABEL_RE.test(label)) return false;
      }
    }
    return true;
  }

  function isValidBlueskyHandle(handle) {
    if (typeof handle !== "string" || !handle || handle.length > 253) return false;
    if (UNSAFE_CHARS_RE.test(handle)) return false;
    const lower = handle.toLowerCase();
    if (lower === "handle.invalid" || lower.endsWith(".invalid")) return false;
    const labels = lower.split(".");
    if (labels.length < 2) return false;
    for (let i = 0; i < labels.length; i++) {
      const label = labels[i];
      if (i === labels.length - 1) {
        if (!DNS_TLD_RE.test(label)) return false;
      } else if (!DNS_LABEL_RE.test(label)) {
        return false;
      }
    }
    return true;
  }

  function isValidRkey(rkey) {
    return typeof rkey === "string" && RKEY_RE.test(rkey) && rkey !== "." && rkey !== "..";
  }

  function sanitizePostUrl(rawUrl, source, lib) {
    const empty = { author: "", postUrl: "" };
    if (typeof rawUrl !== "string" || !rawUrl || UNSAFE_CHARS_RE.test(rawUrl)) {
      return empty;
    }
    const trimmed = rawUrl.trim();
    if (!trimmed) return empty;

    const src = typeof source === "string" && source ? source.toLowerCase() : "x";
    if (src === "x") {
      const effectiveLib = resolveLib(lib);
      if (effectiveLib && typeof effectiveLib.sanitizeTweetUrl === "function") {
        const res = effectiveLib.sanitizeTweetUrl(trimmed);
        if (!res || !res.tweetUrl) return empty;
        return {
          author: typeof res.author === "string" ? res.author : "",
          postUrl: String(res.tweetUrl),
        };
      }
      const match = trimmed.match(TWEET_URL_RE);
      if (!match) return empty;
      const author = match[1] || "";
      const statusId = match[2];
      return {
        author,
        postUrl: author
          ? `https://x.com/${author}/status/${statusId}`
          : `https://x.com/i/web/status/${statusId}`,
      };
    }

    if (src === "bluesky") {
      if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
        return empty;
      }
      const authorityMatch = trimmed.match(/^https:\/\/([^/?#]+)\//);
      if (!authorityMatch || authorityMatch[1] !== "bsky.app") {
        return empty;
      }
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        return empty;
      }
      if (
        parsed.protocol !== "https:" ||
        parsed.hostname !== "bsky.app" ||
        parsed.port ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash
      ) {
        return empty;
      }
      const match = trimmed.match(BSKY_POST_URL_RE);
      if (!match) return empty;
      const rawActor = match[1];
      const rkey = match[2];
      if (!isValidRkey(rkey)) return empty;

      let actor = "";
      if (isValidDid(rawActor)) {
        actor = rawActor;
      } else if (isValidBlueskyHandle(rawActor)) {
        actor = rawActor.toLowerCase();
      } else {
        return empty;
      }

      if (parsed.pathname !== `/profile/${rawActor}/post/${rkey}`) {
        return empty;
      }
      return {
        author: actor,
        postUrl: `https://bsky.app/profile/${actor}/post/${rkey}`,
      };
    }

    return empty;
  }

  function cleanPrefixForQuery(raw, lib) {
    if (typeof raw !== "string") return "";
    const cleaned = stripUnsafeChars(raw).trim();
    if (!cleaned) return "";
    const effectiveLib = resolveLib(lib);
    if (effectiveLib && typeof effectiveLib.parseTargetPrefix === "function") {
      const spec = effectiveLib.parseTargetPrefix(cleaned);
      if (spec && typeof spec.prefix === "string" && spec.prefix) {
        return stripUnsafeChars(spec.prefix).replace(/"/g, "").trim();
      }
    }
    return cleaned
      .replace(/^https?:\/\//i, "")
      .replace(/^www\./i, "")
      .replace(/"/g, "")
      .trim();
  }

  function tokenizeQueryFilter(raw) {
    if (typeof raw !== "string") return [];
    const cleaned = stripUnsafeChars(raw.replace(/[\t\r\n]+/g, " ")).trim();
    if (!cleaned) return [];
    const tokens = [];
    let i = 0;
    const len = cleaned.length;
    while (i < len) {
      while (i < len && /\s/.test(cleaned[i])) i++;
      if (i >= len) break;

      const negQuote = cleaned[i] === "-" && cleaned[i + 1] === '"';
      if (cleaned[i] === '"' || negQuote) {
        const quoteStart = negQuote ? i + 1 : i;
        const closeIdx = cleaned.indexOf('"', quoteStart + 1);
        if (closeIdx !== -1) {
          tokens.push({ value: cleaned.slice(i, closeIdx + 1), quoted: true });
          i = closeIdx + 1;
          continue;
        }
        // Unbalanced quote: drop the quote character and continue cleanly.
        i = quoteStart + 1;
        continue;
      }

      const start = i;
      while (i < len && !/\s/.test(cleaned[i])) i++;
      const value = cleaned.slice(start, i).replace(/"/g, "");
      if (value) tokens.push({ value, quoted: false });
    }
    return tokens;
  }

  function cleanFilterForBluesky(queryFilter) {
    const rawTokens = tokenizeQueryFilter(queryFilter);
    let lang = "";
    const kept = [];

    for (const token of rawTokens) {
      if (token.quoted) {
        kept.push({ value: token.value, quoted: true });
        continue;
      }
      const match = token.value.match(/^(\(*)([^\s()]+?)(\)*)$/);
      if (!match) {
        if (/^[()]+$/.test(token.value)) {
          for (const ch of token.value) kept.push({ value: ch, quoted: false });
        }
        continue;
      }
      const leadParens = match[1];
      const core = match[2];
      const trailParens = match[3];

      if (ANY_LANG_OP_RE.test(core)) {
        const langMatch = core.match(LANG_OP_RE);
        if (langMatch && !lang) {
          lang = langMatch[1].toLowerCase();
        }
        for (const ch of leadParens) kept.push({ value: ch, quoted: false });
        for (const ch of trailParens) kept.push({ value: ch, quoted: false });
        continue;
      }

      if (STRIPPED_OP_RE.test(core)) {
        for (const ch of leadParens) kept.push({ value: ch, quoted: false });
        for (const ch of trailParens) kept.push({ value: ch, quoted: false });
        continue;
      }

      for (const ch of leadParens) kept.push({ value: ch, quoted: false });
      kept.push({ value: core, quoted: false });
      for (const ch of trailParens) kept.push({ value: ch, quoted: false });
    }

    // Clean empty parentheses and dangling boolean operators while preserving quoted phrases.
    const normalized = [];
    for (const tok of kept) {
      if (tok.quoted) {
        normalized.push(tok);
        continue;
      }
      const upper = tok.value.toUpperCase();
      if (upper === "OR" || upper === "AND") {
        if (normalized.length === 0) continue;
        const last = normalized[normalized.length - 1];
        if (!last.quoted && (last.value === "(" || last.value === "OR" || last.value === "AND")) {
          continue;
        }
        normalized.push({ value: upper, quoted: false });
        continue;
      }
      if (tok.value === ")") {
        while (
          normalized.length > 0 &&
          !normalized[normalized.length - 1].quoted &&
          (normalized[normalized.length - 1].value === "OR" ||
            normalized[normalized.length - 1].value === "AND")
        ) {
          normalized.pop();
        }
        if (
          normalized.length > 0 &&
          !normalized[normalized.length - 1].quoted &&
          normalized[normalized.length - 1].value === "("
        ) {
          normalized.pop();
          continue;
        }
      }
      normalized.push(tok);
    }
    while (
      normalized.length > 0 &&
      !normalized[normalized.length - 1].quoted &&
      (normalized[normalized.length - 1].value === "OR" ||
        normalized[normalized.length - 1].value === "AND")
    ) {
      normalized.pop();
    }

    // Balance parens if stripping left strays (never touch quoted tokens).
    let depth = 0;
    let balanced = true;
    for (const tok of normalized) {
      if (tok.quoted) continue;
      if (tok.value === "(") depth++;
      else if (tok.value === ")") {
        depth--;
        if (depth < 0) {
          balanced = false;
          break;
        }
      }
    }
    if (depth !== 0) balanced = false;

    const finalTokens = balanced
      ? normalized
      : normalized.filter((tok) => tok.quoted || (tok.value !== "(" && tok.value !== ")"));

    const hasOr = finalTokens.some((tok) => !tok.quoted && tok.value === "OR");
    let cleanFilter = "";
    for (let i = 0; i < finalTokens.length; i++) {
      const tok = finalTokens[i];
      const prev = i > 0 ? finalTokens[i - 1] : null;
      if (!cleanFilter) {
        cleanFilter = tok.value;
      } else if (
        (!tok.quoted && tok.value === ")") ||
        (prev && !prev.quoted && prev.value === "(")
      ) {
        cleanFilter += tok.value;
      } else {
        cleanFilter += ` ${tok.value}`;
      }
    }

    return { lang, cleanFilter: cleanFilter.trim(), hasOr };
  }

  function buildBlueskySearchUrl(targetPrefix, queryFilter = "", opts = {}) {
    const options = opts && typeof opts === "object" ? opts : {};
    const lib = options.lib;
    const candidates = [targetPrefix];
    if (Array.isArray(options.aliasPrefixes)) {
      for (const alias of options.aliasPrefixes) {
        candidates.push(alias);
      }
    }

    const prefixes = [];
    const seen = new Set();
    for (const raw of candidates) {
      const cleaned = cleanPrefixForQuery(raw, lib);
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      prefixes.push(cleaned);
    }
    if (prefixes.length === 0) return "";

    const prefixQuery =
      prefixes.length === 1
        ? `"${prefixes[0]}"`
        : `(${prefixes.map((p) => `"${p}"`).join(" OR ")})`;

    const { lang, cleanFilter, hasOr } = cleanFilterForBluesky(queryFilter);
    let q = prefixQuery;
    if (cleanFilter) {
      q = hasOr ? `${prefixQuery} (${cleanFilter})` : `${prefixQuery} ${cleanFilter}`;
    }

    const url = new URL(BLUESKY_ENDPOINT);
    url.searchParams.set("q", q);
    url.searchParams.set("sort", "latest");
    url.searchParams.set("limit", String(MAX_POSTS_PER_POLL));
    if (lang) {
      url.searchParams.set("lang", lang);
    }
    return url.toString();
  }

  function buildFetchHeaders(etag) {
    const headers = { Accept: "application/json" };
    if (typeof etag === "string") {
      const clean = etag.trim();
      if (clean && !UNSAFE_CHARS_RE.test(clean)) {
        headers["If-None-Match"] = clean;
      }
    }
    return headers;
  }

  function getHeader(headers, name) {
    if (!headers || typeof headers !== "object" || typeof name !== "string") {
      return "";
    }
    const lower = name.toLowerCase();
    if (typeof headers.get === "function") {
      const v1 = headers.get(lower);
      if (v1 !== null && v1 !== undefined) return String(v1);
      const v2 = headers.get(name);
      if (v2 !== null && v2 !== undefined) return String(v2);
      return "";
    }
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower && headers[key] !== null && headers[key] !== undefined) {
        return String(headers[key]);
      }
    }
    return "";
  }

  function clampBackoffMs(rawMs) {
    return Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, Math.ceil(rawMs)));
  }

  function parseRetryAfterMs(headers, nowMs = Date.now()) {
    const retryAfter = getHeader(headers, "Retry-After").trim();
    if (retryAfter) {
      if (NUMERIC_RE.test(retryAfter)) {
        const secs = Number(retryAfter);
        if (Number.isFinite(secs) && secs >= 0) {
          return clampBackoffMs(secs * 1000);
        }
      } else {
        const parsedDate = Date.parse(retryAfter);
        if (Number.isFinite(parsedDate)) {
          return clampBackoffMs(parsedDate - nowMs);
        }
      }
    }

    const reset = getHeader(headers, "ratelimit-reset").trim();
    if (reset && NUMERIC_RE.test(reset)) {
      const epochSec = Number(reset);
      if (Number.isFinite(epochSec) && epochSec > 0) {
        return clampBackoffMs(epochSec * 1000 - nowMs);
      }
    }

    return null;
  }

  function parseIsoMs(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
    // Fallback for engines rejecting >3 fractional second digits.
    const trimmedFrac = value.replace(/(\.\d{3})\d+/, "$1");
    if (trimmedFrac !== value) {
      const fallback = Date.parse(trimmedFrac);
      if (Number.isFinite(fallback)) return fallback;
    }
    return null;
  }

  function extractExternalEmbedUrls(embed, onUrl) {
    if (!embed || typeof embed !== "object") return;
    if (embed.external && typeof embed.external.uri === "string" && embed.external.uri) {
      onUrl(embed.external.uri);
    }
    if (
      embed.media &&
      embed.media.external &&
      typeof embed.media.external.uri === "string" &&
      embed.media.external.uri
    ) {
      onUrl(embed.media.external.uri);
    }
  }

  function maskFacetByteSpans(text, facets) {
    if (!utf8Encoder || !utf8Decoder || !Array.isArray(facets) || facets.length === 0) {
      return text;
    }
    let bytes = null;
    for (const facet of facets) {
      if (!facet || typeof facet !== "object") continue;
      if (!Array.isArray(facet.features)) continue;
      const hasLinkFeature = facet.features.some(
        (f) => f && f.$type === "app.bsky.richtext.facet#link"
      );
      if (!hasLinkFeature) continue;
      const idx = facet.index;
      if (!idx || typeof idx !== "object") continue;
      const start = idx.byteStart;
      const end = idx.byteEnd;
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
        continue;
      }
      if (!bytes) bytes = utf8Encoder.encode(text);
      if (end > bytes.length) continue;
      // Only mask on valid UTF-8 code-point boundaries.
      if ((bytes[start] & 0xc0) === 0x80) continue;
      if (end < bytes.length && (bytes[end] & 0xc0) === 0x80) continue;
      for (let i = start; i < end; i++) {
        bytes[i] = 0x20;
      }
    }
    return bytes ? utf8Decoder.decode(bytes) : text;
  }

  function extractFacetUrls(facets, onUrl) {
    if (!Array.isArray(facets)) return;
    for (const facet of facets) {
      if (!facet || !Array.isArray(facet.features)) continue;
      for (const feature of facet.features) {
        if (
          feature &&
          feature.$type === "app.bsky.richtext.facet#link" &&
          typeof feature.uri === "string" &&
          feature.uri
        ) {
          onUrl(feature.uri);
        }
      }
    }
  }

  function extractRecordContentUrls(record, onUrl, onText) {
    if (!record || typeof record !== "object") return;
    extractFacetUrls(record.facets, onUrl);
    extractExternalEmbedUrls(record.embed, onUrl);
    if (typeof record.text === "string" && record.text) {
      onText(maskFacetByteSpans(record.text, record.facets));
    }
  }

  function extractQuotedEmbedUrls(quotedNode, onUrl, onText, depth = 0) {
    if (!quotedNode || typeof quotedNode !== "object" || depth > 2) return;
    if (quotedNode.value && typeof quotedNode.value === "object") {
      extractRecordContentUrls(quotedNode.value, onUrl, onText);
    }
    if (Array.isArray(quotedNode.embeds)) {
      for (const subEmbed of quotedNode.embeds) {
        extractExternalEmbedUrls(subEmbed, onUrl);
      }
    }
    if (quotedNode.embed && typeof quotedNode.embed === "object") {
      extractExternalEmbedUrls(quotedNode.embed, onUrl);
    }
    if (quotedNode.facets || quotedNode.text) {
      extractRecordContentUrls(quotedNode, onUrl, onText);
    }
    if (quotedNode.record && typeof quotedNode.record === "object" && depth < 1) {
      extractQuotedEmbedUrls(quotedNode.record, onUrl, onText, depth + 1);
    }
  }

  function matchSingleUrl(rawUrl, targetPrefix, opts, lib) {
    if (typeof rawUrl !== "string" || !rawUrl) return null;
    const matchFn =
      typeof lib.matchTargetUrlDetailed === "function"
        ? lib.matchTargetUrlDetailed
        : lib.matchTargetUrl;
    if (typeof matchFn !== "function") return null;
    const res = matchFn(rawUrl, targetPrefix, opts);
    if (!res || typeof res !== "object" || !res.key || !res.url) return null;
    return {
      key: res.key,
      token: res.token,
      url: res.url,
      matchedPrefix: res.matchedPrefix || targetPrefix,
      allowAutoOpen: res.allowAutoOpen !== false,
    };
  }

  function extractBlueskyCandidates(json, targetPrefix, opts = {}, lib) {
    const effectiveLib = resolveLib(lib);
    if (
      !json ||
      typeof json !== "object" ||
      !Array.isArray(json.posts) ||
      !effectiveLib ||
      (typeof effectiveLib.matchTargetUrlDetailed !== "function" &&
        typeof effectiveLib.matchTargetUrl !== "function")
    ) {
      return [];
    }

    const options = opts && typeof opts === "object" ? opts : {};
    const posts = json.posts.slice(0, MAX_POSTS_PER_POLL);
    const out = [];

    for (const post of posts) {
      if (!post || typeof post !== "object") continue;
      if (typeof post.uri !== "string" || UNSAFE_CHARS_RE.test(post.uri)) continue;

      const uriMatch = post.uri.match(AT_URI_RE);
      if (!uriMatch) continue;
      const uriDid = uriMatch[1];
      const rkey = uriMatch[2];
      if (!isValidDid(uriDid) || !isValidRkey(rkey)) continue;

      if (
        !post.author ||
        typeof post.author !== "object" ||
        typeof post.author.did !== "string" ||
        post.author.did !== uriDid
      ) {
        continue;
      }

      const actor = isValidBlueskyHandle(post.author.handle)
        ? post.author.handle.toLowerCase()
        : uriDid;
      const sanitized = sanitizePostUrl(
        `https://bsky.app/profile/${actor}/post/${rkey}`,
        "bluesky",
        effectiveLib
      );
      if (!sanitized.postUrl) continue;

      const record = post.record && typeof post.record === "object" ? post.record : null;
      const indexedAt = parseIsoMs(post.indexedAt);
      const createdAt = record ? parseIsoMs(record.createdAt) : null;
      const publishedAt =
        indexedAt !== null
          ? createdAt !== null
            ? Math.min(createdAt, indexedAt)
            : indexedAt
          : null;

      const rawText =
        record && typeof record.text === "string"
          ? record.text.slice(0, MAX_RAW_TEXT_LEN)
          : "";

      const perPost = new Map();
      function recordMatch(match, isQuoted) {
        if (!match || !match.key || !match.url) return;
        const existing = perPost.get(match.key);
        if (!existing) {
          perPost.set(match.key, { match, isQuoted: Boolean(isQuoted) });
        } else if (existing.isQuoted && !isQuoted) {
          existing.isQuoted = false;
          existing.match = match;
        }
      }

      function handleUrl(rawUrl, isQuoted) {
        const m = matchSingleUrl(rawUrl, targetPrefix, options, effectiveLib);
        if (m) recordMatch(m, isQuoted);
      }

      function handleText(text, isQuoted) {
        if (typeof effectiveLib.extractTargetUrlsFromText !== "function" || !text) {
          return;
        }
        const extracted = effectiveLib.extractTargetUrlsFromText(
          text,
          targetPrefix,
          options
        );
        if (!Array.isArray(extracted)) return;
        for (const item of extracted) {
          if (!item || typeof item !== "object" || !item.url) continue;
          const normalized =
            item.key && item.matchedPrefix
              ? {
                  key: item.key,
                  token: item.token,
                  url: item.url,
                  matchedPrefix: item.matchedPrefix,
                  allowAutoOpen: item.allowAutoOpen !== false,
                }
              : matchSingleUrl(item.url, targetPrefix, options, effectiveLib) ||
                (item.key
                  ? {
                      key: item.key,
                      token: item.token,
                      url: item.url,
                      matchedPrefix: item.matchedPrefix || targetPrefix,
                      allowAutoOpen: item.allowAutoOpen !== false,
                    }
                  : null);
          if (normalized) recordMatch(normalized, isQuoted);
        }
      }

      // 1. Direct facets, 2. external embeds, 3. plain-text backup (facet spans masked).
      if (record) {
        extractFacetUrls(record.facets, (u) => handleUrl(u, false));
        extractExternalEmbedUrls(record.embed, (u) => handleUrl(u, false));
      }
      extractExternalEmbedUrls(post.embed, (u) => handleUrl(u, false));
      if (record && typeof record.text === "string" && record.text) {
        handleText(maskFacetByteSpans(record.text, record.facets), false);
      }

      // 4. Quoted post embeds.
      const quotedEmbeds = [
        record && record.embed && record.embed.record,
        record &&
          record.embed &&
          record.embed.recordWithMedia &&
          record.embed.recordWithMedia.record,
        post.embed && post.embed.record,
        post.embed &&
          post.embed.recordWithMedia &&
          post.embed.recordWithMedia.record,
      ];
      for (const quoted of quotedEmbeds) {
        extractQuotedEmbedUrls(
          quoted,
          (u) => handleUrl(u, true),
          (t) => handleText(t, true),
          0
        );
      }

      const matches = Array.from(perPost.values());
      const underPostCap = matches.length <= MAX_AUTO_OPEN_PER_POST;
      for (const entry of matches) {
        out.push({
          source: "bluesky",
          key: entry.match.key,
          token: entry.match.token,
          url: entry.match.url,
          matchedPrefix: entry.match.matchedPrefix || targetPrefix,
          author: sanitized.author,
          postUrl: sanitized.postUrl,
          tweetUrl: "",
          publishedAt,
          isQuoted: entry.isQuoted,
          allowAutoOpen: underPostCap && entry.match.allowAutoOpen !== false,
          rawText,
        });
      }
    }

    return out;
  }

  function utf8ByteLength(text) {
    if (utf8Encoder) return utf8Encoder.encode(text).byteLength;
    return text.length * 3;
  }

  async function cancelBodyQuietly(res) {
    try {
      if (res && res.body && typeof res.body.cancel === "function") {
        await res.body.cancel();
      }
    } catch {
      // Ignore stream cancellation errors.
    }
  }

  async function readBodyWithLimit(res, maxBytes) {
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const chunk =
            value instanceof Uint8Array
              ? value
              : new Uint8Array(value.buffer || value, value.byteOffset || 0, value.byteLength);
          total += chunk.byteLength;
          if (total > maxBytes) {
            reader.cancel().catch(() => {});
            return { ok: false, error: "too_large" };
          }
          chunks.push(chunk);
        }
      } catch (err) {
        reader.cancel().catch(() => {});
        return { ok: false, error: err && err.name === "AbortError" ? "timeout" : "network_error" };
      }

      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (utf8Decoder) {
        return { ok: true, text: utf8Decoder.decode(merged) };
      }
      let out = "";
      for (let i = 0; i < merged.length; i++) {
        out += String.fromCharCode(merged[i]);
      }
      return { ok: true, text: out };
    }

    if (typeof res.text === "function") {
      const text = await res.text();
      if (typeof text !== "string") {
        return { ok: false, error: "bad_body" };
      }
      if (text.length > maxBytes || utf8ByteLength(text) > maxBytes) {
        return { ok: false, error: "too_large" };
      }
      return { ok: true, text };
    }

    return { ok: false, error: "bad_body" };
  }

  async function fetchBlueskyFeed(params = {}) {
    const {
      targetPrefix,
      queryFilter = "",
      opts = {},
      etag = "",
      fetchImpl = typeof globalThis !== "undefined" ? globalThis.fetch : undefined,
      lib,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      maxBytes = DEFAULT_MAX_BYTES,
    } = params && typeof params === "object" ? params : {};

    const searchOpts =
      opts && typeof opts === "object"
        ? lib !== undefined
          ? { ...opts, lib }
          : opts
        : { lib };
    const url = buildBlueskySearchUrl(targetPrefix, queryFilter, searchOpts);
    if (!url) {
      return { ok: false, status: 0, error: "invalid_query" };
    }
    if (new URL(url).origin !== BLUESKY_API_ORIGIN) {
      return { ok: false, status: 0, error: "bad_origin" };
    }
    if (typeof fetchImpl !== "function") {
      return { ok: false, status: 0, error: "no_fetch" };
    }

    const limitBytes = Math.max(1, Number(maxBytes) || DEFAULT_MAX_BYTES);
    const limitMs = Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let didTimeout = false;
    const timer =
      controller &&
      setTimeout(() => {
        didTimeout = true;
        controller.abort();
      }, limitMs);

    try {
      let res;
      try {
        res = await fetchImpl(url, {
          method: "GET",
          headers: buildFetchHeaders(etag),
          credentials: "omit",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          redirect: "error",
          signal: controller ? controller.signal : undefined,
        });
      } catch (err) {
        if (didTimeout || (err && err.name === "AbortError")) {
          return { ok: false, status: 0, error: "timeout" };
        }
        return { ok: false, status: 0, error: "network_error" };
      }

      if (!res || typeof res !== "object") {
        return { ok: false, status: 0, error: "network_error" };
      }

      if (typeof res.url === "string" && res.url) {
        let actualOrigin = "";
        try {
          actualOrigin = new URL(res.url).origin;
        } catch {
          actualOrigin = "";
        }
        if (actualOrigin !== BLUESKY_API_ORIGIN) {
          await cancelBodyQuietly(res);
          return { ok: false, status: 0, error: "bad_origin" };
        }
      }

      const rawEtag = getHeader(res.headers, "ETag").trim();
      const newEtag = rawEtag && !UNSAFE_CHARS_RE.test(rawEtag) ? rawEtag : "";
      const status = Number(res.status) || 0;

      if (status === 304) {
        return {
          ok: true,
          status: 304,
          notModified: true,
          etag: newEtag || (typeof etag === "string" ? etag.trim() : ""),
          candidates: [],
        };
      }

      if (status === 429 || status === 503 || status === 403) {
        await cancelBodyQuietly(res);
        return {
          ok: false,
          status,
          rateLimited: true,
          retryAfterMs: parseRetryAfterMs(res.headers),
          error: "rate_limited",
        };
      }

      const isOk =
        status >= 200 && status < 300 && (typeof res.ok === "boolean" ? res.ok : true);
      if (!isOk) {
        await cancelBodyQuietly(res);
        return { ok: false, status, error: "http_error" };
      }

      const contentType = getHeader(res.headers, "Content-Type").trim();
      if (!JSON_CONTENT_TYPE_RE.test(contentType)) {
        await cancelBodyQuietly(res);
        return { ok: false, status, error: "bad_content_type" };
      }

      const contentLength = getHeader(res.headers, "Content-Length").trim();
      if (contentLength && INTEGER_RE.test(contentLength) && Number(contentLength) > limitBytes) {
        await cancelBodyQuietly(res);
        return { ok: false, status, error: "too_large" };
      }

      let bodyResult;
      try {
        bodyResult = await readBodyWithLimit(res, limitBytes);
      } catch (err) {
        if (didTimeout || (err && err.name === "AbortError")) {
          return { ok: false, status: 0, error: "timeout" };
        }
        return { ok: false, status: 0, error: "network_error" };
      }

      if (!bodyResult.ok) {
        return {
          ok: false,
          status: bodyResult.error === "timeout" ? 0 : status,
          error: bodyResult.error,
        };
      }

      let json;
      try {
        json = JSON.parse(bodyResult.text);
      } catch {
        return { ok: false, status, error: "bad_json" };
      }
      if (!json || typeof json !== "object") {
        return { ok: false, status, error: "bad_json" };
      }

      const candidates = extractBlueskyCandidates(json, targetPrefix, opts, lib);
      return {
        ok: true,
        status: 200,
        etag: newEtag,
        candidates,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    BLUESKY_ORIGIN,
    BLUESKY_API_ORIGIN,
    BLUESKY_ENDPOINT,
    MAX_POSTS_PER_POLL,
    MAX_AUTO_OPEN_PER_POST,
    PROVIDERS,
    sanitizePostUrl,
    buildBlueskySearchUrl,
    buildFetchHeaders,
    parseRetryAfterMs,
    extractBlueskyCandidates,
    fetchBlueskyFeed,
  };
});
