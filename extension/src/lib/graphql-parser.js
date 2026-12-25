(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.XLinkRadarGraphQL = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const X_HOST_RE = /^(?:[a-z0-9-]+\.)*(?:x|twitter)\.com$/i;
  const GRAPHQL_ENDPOINT_RE =
    /(?:^\/i\/api)?\/graphql\/[^/]+\/(SearchTimeline|TweetDetail)$/i;
  const ADAPTIVE_ENDPOINT_RE = /^(?:\/i\/api)?\/2\/search\/adaptive\.json$/i;

  const IGNORED_CARD_HOSTS = new Set([
    "t.co",
    "x.com",
    "www.x.com",
    "twitter.com",
    "www.twitter.com",
    "pbs.twimg.com",
    "video.twimg.com",
    "abs.twimg.com",
  ]);

  function getTargetApiEndpoint(url) {
    if (typeof url !== "string" || !url) return null;
    try {
      const parsed = new URL(url, "https://x.com");
      if (!X_HOST_RE.test(parsed.hostname)) return null;
      const gMatch = parsed.pathname.match(GRAPHQL_ENDPOINT_RE);
      if (gMatch) {
        return gMatch[1].toLowerCase() === "tweetdetail"
          ? "TweetDetail"
          : "SearchTimeline";
      }
      if (ADAPTIVE_ENDPOINT_RE.test(parsed.pathname)) {
        return "adaptive";
      }
      return null;
    } catch {
      return null;
    }
  }

  function isTargetApiUrl(url) {
    return Boolean(getTargetApiEndpoint(url));
  }

  const AUTH_ERROR_CODES = new Set([32, 89, 215, 239]);
  const AUTH_ERROR_MESSAGE_RE =
    /could not authenticate|invalid or expired token|bad authentication/i;

  function hasRateLimitError(payload) {
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.errors)) {
      return false;
    }
    return payload.errors.some((err) => {
      if (!err || typeof err !== "object") return false;
      if (Number(err.code) === 88) return true;
      return /rate limit/i.test(String(err.message || ""));
    });
  }

  function hasAuthError(payload) {
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.errors)) {
      return false;
    }
    return payload.errors.some((err) => {
      if (!err || typeof err !== "object") return false;
      const code = Number(err.code);
      if (Number.isFinite(code) && AUTH_ERROR_CODES.has(code)) return true;
      return AUTH_ERROR_MESSAGE_RE.test(String(err.message || ""));
    });
  }

  function parseTimestamp(createdAt) {
    if (typeof createdAt !== "string" || !createdAt) return null;
    const ms = Date.parse(createdAt);
    return Number.isFinite(ms) ? ms : null;
  }

  // Every edit gets a new ID and date, so an old post could look brand new.
  // The first ID in the edit history holds the original time (snowflake format).
  function originalPublishedAt(node, createdAt) {
    const control = node.edit_control || {};
    const ids =
      control.edit_tweet_ids ||
      (control.edit_control_initial && control.edit_control_initial.edit_tweet_ids);
    if (Array.isArray(ids) && ids.length > 1 && /^\d{15,20}$/.test(ids[0])) {
      return Number((BigInt(ids[0]) >> 22n) + 1288834974657n);
    }
    return parseTimestamp(createdAt);
  }

  function extractUrls(urlEntities, tcoMap, targetList, seenUrls) {
    if (!Array.isArray(urlEntities)) return;
    for (const entry of urlEntities) {
      if (!entry || typeof entry !== "object") continue;
      const expanded =
        typeof entry.expanded_url === "string" && entry.expanded_url
          ? entry.expanded_url
          : "";
      const shortUrl =
        typeof entry.url === "string" && entry.url ? entry.url : "";

      if (shortUrl && expanded && /^https?:\/\/t\.co\/[A-Za-z0-9]+$/i.test(shortUrl)) {
        tcoMap[shortUrl] = expanded;
      }

      const candidateUrl = expanded || shortUrl;
      if (candidateUrl && !seenUrls.has(candidateUrl)) {
        seenUrls.add(candidateUrl);
        targetList.push({
          url: shortUrl || candidateUrl,
          expandedUrl: candidateUrl,
        });
      }
    }
  }

  function pushCardUrl(strVal, targetList, seenUrls) {
    if (typeof strVal !== "string" || !/^https?:\/\/[^\s]+$/i.test(strVal)) {
      return;
    }
    if (seenUrls.has(strVal)) return;
    try {
      const host = new URL(strVal).hostname.toLowerCase();
      if (IGNORED_CARD_HOSTS.has(host)) return;
    } catch {
      return;
    }
    seenUrls.add(strVal);
    targetList.push({ url: strVal, expandedUrl: strVal });
  }

  function extractCardUrls(node, targetList, seenUrls) {
    const bindingValues = node.card && node.card.legacy && node.card.legacy.binding_values;
    if (!bindingValues || typeof bindingValues !== "object") return;

    if (Array.isArray(bindingValues)) {
      for (const bv of bindingValues) {
        pushCardUrl(bv && bv.value && bv.value.string_value, targetList, seenUrls);
      }
      return;
    }

    for (const val of Object.values(bindingValues)) {
      pushCardUrl(val && val.string_value, targetList, seenUrls);
    }
  }

  function extractScreenName(tweetObj) {
    const userResult =
      tweetObj &&
      tweetObj.core &&
      tweetObj.core.user_results &&
      tweetObj.core.user_results.result;
    if (!userResult || typeof userResult !== "object") return "";
    if (userResult.core && typeof userResult.core.screen_name === "string") {
      return userResult.core.screen_name;
    }
    if (userResult.legacy && typeof userResult.legacy.screen_name === "string") {
      return userResult.legacy.screen_name;
    }
    return "";
  }

  function unwrapTweet(node) {
    if (!node || typeof node !== "object") return null;
    if (node.__typename === "TweetWithVisibilityResults" && node.tweet) {
      return node.tweet;
    }
    if (node.tweet && typeof node.tweet === "object" && node.tweet.legacy) {
      return node.tweet;
    }
    return node;
  }

  function isTweetObject(obj) {
    if (!obj || typeof obj !== "object") return false;
    return (
      typeof obj.rest_id === "string" &&
      Boolean(obj.legacy) &&
      typeof obj.legacy === "object"
    );
  }

  function buildTweetUrl(author, tweetId) {
    if (!tweetId) return "";
    if (author) return `https://x.com/${author}/status/${tweetId}`;
    return `https://x.com/i/web/status/${tweetId}`;
  }

  function parseSearchResponse(payload) {
    const tcoMap = Object.create(null);
    const tweetsById = new Map();
    const visited = new WeakSet();

    function upsertTweet(tweet) {
      if (!tweet.tweetId) return;
      const existing = tweetsById.get(tweet.tweetId);
      if (!existing) {
        tweetsById.set(tweet.tweetId, tweet);
        return;
      }

      const mergedUrls = [...existing.urls];
      const known = new Set(mergedUrls.map((u) => u.expandedUrl));
      for (const u of tweet.urls) {
        if (!known.has(u.expandedUrl)) {
          known.add(u.expandedUrl);
          mergedUrls.push(u);
        }
      }

      tweetsById.set(tweet.tweetId, {
        tweetId: existing.tweetId,
        author: existing.author || tweet.author,
        tweetUrl: existing.tweetUrl || tweet.tweetUrl,
        publishedAt: Number.isFinite(existing.publishedAt)
          ? existing.publishedAt
          : tweet.publishedAt,
        text:
          (tweet.text || "").length > (existing.text || "").length
            ? tweet.text
            : existing.text,
        urls: mergedUrls,
        isRetweet: existing.isRetweet || tweet.isRetweet,
        isQuoted: existing.isQuoted && tweet.isQuoted,
      });
    }

    function processTweetNode(rawNode, flags, depth = 0) {
      if (depth > 6) return;
      const node = unwrapTweet(rawNode);
      if (!isTweetObject(node)) return;

      const legacy = node.legacy;
      const retweetResult =
        (legacy.retweeted_status_result && legacy.retweeted_status_result.result) ||
        (node.retweeted_status_result && node.retweeted_status_result.result);
      if (retweetResult) {
        processTweetNode(
          retweetResult,
          { isRetweet: true, isQuoted: Boolean(flags.isQuoted) },
          depth + 1
        );
        return;
      }

      const tweetId = node.rest_id || legacy.id_str || "";
      const author = extractScreenName(node);
      const publishedAt = originalPublishedAt(node, legacy.created_at);

      const noteResult =
        node.note_tweet &&
        node.note_tweet.note_tweet_results &&
        node.note_tweet.note_tweet_results.result;

      const text =
        (noteResult && typeof noteResult.text === "string" && noteResult.text) ||
        (typeof legacy.full_text === "string" && legacy.full_text) ||
        (typeof legacy.text === "string" && legacy.text) ||
        "";

      const urls = [];
      const seenUrls = new Set();
      extractUrls(legacy.entities && legacy.entities.urls, tcoMap, urls, seenUrls);
      if (noteResult && noteResult.entity_set) {
        extractUrls(noteResult.entity_set.urls, tcoMap, urls, seenUrls);
      }
      extractCardUrls(node, urls, seenUrls);

      upsertTweet({
        tweetId,
        author,
        tweetUrl: buildTweetUrl(author, tweetId),
        publishedAt,
        text,
        urls,
        isRetweet: Boolean(flags.isRetweet),
        isQuoted: Boolean(flags.isQuoted),
      });

      const quotedResult =
        node.quoted_status_result && node.quoted_status_result.result;
      if (quotedResult) {
        processTweetNode(
          quotedResult,
          { isRetweet: false, isQuoted: true },
          depth + 1
        );
      }
    }

    function processLegacyGlobalObjects(globalObjects) {
      if (!globalObjects || typeof globalObjects !== "object") return;
      const tweets = globalObjects.tweets;
      const users = globalObjects.users || {};
      if (!tweets || typeof tweets !== "object") return;

      const quotedIds = new Set();
      const retweetedOriginalIds = new Set();
      for (const t of Object.values(tweets)) {
        if (!t || typeof t !== "object") continue;
        if (typeof t.quoted_status_id_str === "string") {
          quotedIds.add(t.quoted_status_id_str);
        }
        if (typeof t.retweeted_status_id_str === "string") {
          retweetedOriginalIds.add(t.retweeted_status_id_str);
        }
      }

      for (const t of Object.values(tweets)) {
        if (!t || typeof t !== "object") continue;
        if (t.retweeted_status_id_str && tweets[t.retweeted_status_id_str]) {
          continue;
        }
        const tweetId = t.id_str || String(t.id || "");
        const user = t.user_id_str ? users[t.user_id_str] : null;
        const author = (user && user.screen_name) || "";
        const publishedAt = parseTimestamp(t.created_at);
        const text = t.full_text || t.text || "";
        const urls = [];
        const seenUrls = new Set();
        extractUrls(t.entities && t.entities.urls, tcoMap, urls, seenUrls);

        upsertTweet({
          tweetId,
          author,
          tweetUrl: buildTweetUrl(author, tweetId),
          publishedAt,
          text,
          urls,
          isRetweet:
            Boolean(t.retweeted_status_id_str) || retweetedOriginalIds.has(tweetId),
          isQuoted: quotedIds.has(tweetId),
        });
      }
    }

    function walk(value) {
      if (!value || typeof value !== "object") return;
      if (visited.has(value)) return;
      visited.add(value);
      if (value.promotedMetadata) return; // Ads are not search results.

      if (Array.isArray(value)) {
        for (const item of value) {
          walk(item);
        }
        return;
      }

      if (value.globalObjects && typeof value.globalObjects === "object") {
        processLegacyGlobalObjects(value.globalObjects);
      }

      if (value.entities && Array.isArray(value.entities.urls)) {
        for (const entry of value.entities.urls) {
          if (
            entry &&
            typeof entry === "object" &&
            typeof entry.url === "string" &&
            typeof entry.expanded_url === "string" &&
            /^https?:\/\/t\.co\/[A-Za-z0-9]+$/i.test(entry.url)
          ) {
            tcoMap[entry.url] = entry.expanded_url;
          }
        }
      }

      const unwrapped = unwrapTweet(value);
      if (isTweetObject(unwrapped)) {
        processTweetNode(unwrapped, { isRetweet: false, isQuoted: false }, 0);
        return;
      }

      for (const key of Object.keys(value)) {
        walk(value[key]);
      }
    }

    walk(payload);

    return {
      tcoMap,
      tweets: Array.from(tweetsById.values()),
    };
  }

  return {
    getTargetApiEndpoint,
    isTargetApiUrl,
    hasRateLimitError,
    hasAuthError,
    parseSearchResponse,
  };
});
