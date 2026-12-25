"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const Sources = require("../extension/src/lib/sources.js");
const RealLib = require("../extension/src/lib/matcher.js");

const VALID_PLC_DID = "did:plc:abcdefghijklmnopqrstuvwx";
const OTHER_PLC_DID = "did:plc:zyxwvutsrqponmlkjihgfedc";

function makeStubLib(options = {}) {
  const prefixDefault = "claude.ai/referral/";
  function matchUrl(rawUrl, targetPrefix, opts) {
    if (typeof rawUrl !== "string") return null;
    if (rawUrl.includes("...") || rawUrl.includes("\u2026")) return null;
    const candidates = [
      targetPrefix || prefixDefault,
      ...((opts && Array.isArray(opts.aliasPrefixes) && opts.aliasPrefixes) || []),
    ];
    for (const prefix of candidates) {
      const cleanPrefix = String(prefix)
        .replace(/^https?:\/\//i, "")
        .replace(/^www\./i, "");
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        continue;
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
      const hostPath = parsed.hostname.toLowerCase().replace(/^www\./, "") + parsed.pathname;
      if (!hostPath.startsWith(cleanPrefix)) continue;
      const token = hostPath.slice(cleanPrefix.length).split("/")[0];
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(token)) continue;
      return {
        token,
        key: `${cleanPrefix}${token}`,
        url: `https://${cleanPrefix}${token}`,
        matchedPrefix: cleanPrefix,
        allowAutoOpen: !parsed.searchParams.has("redirect"),
      };
    }
    return null;
  }

  function extractTargetUrlsFromText(text, targetPrefix, opts) {
    if (typeof text !== "string") return [];
    const results = [];
    const seen = new Set();
    const re = /https?:\/\/[^\s"'<>)]+/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      const hit = matchUrl(m[0], targetPrefix, opts);
      if (hit && !seen.has(hit.key)) {
        seen.add(hit.key);
        results.push(hit);
      }
    }
    return results;
  }

  const lib = {
    matchTargetUrl: (url, targetPrefix, opts) => {
      const hit = matchUrl(url, targetPrefix, opts);
      return hit ? { token: hit.token, key: hit.key, url: hit.url } : null;
    },
    extractTargetUrlsFromText,
    sanitizeTweetUrl: (rawUrl) => {
      const m = String(rawUrl).match(
        /^https:\/\/(?:x|twitter)\.com\/(?:([A-Za-z0-9_]{1,15})|i\/web)\/status\/(\d{1,20})$/
      );
      if (!m) return { tweetUrl: "", author: "" };
      const author = m[1] || "";
      return {
        author,
        tweetUrl: author
          ? `https://x.com/${author}/status/${m[2]}`
          : `https://x.com/i/web/status/${m[2]}`,
      };
    },
  };
  if (options.detailed !== false) {
    lib.matchTargetUrlDetailed = matchUrl;
  }
  return lib;
}

function makePost(overrides = {}) {
  const did = (overrides.author && overrides.author.did) || VALID_PLC_DID;
  const rkey = overrides.rkey || "3kabc123def";
  return {
    uri: `at://${did}/app.bsky.feed.post/${rkey}`,
    author: {
      did,
      handle: "alice.bsky.social",
    },
    indexedAt: "2026-12-25T00:15:00.000Z",
    record: {
      text: "",
      createdAt: "2026-12-25T00:14:30.000Z",
    },
    ...overrides,
  };
}

function makeStreamResponse(chunks, init = {}) {
  const encoder = new TextEncoder();
  const byteChunks = chunks.map((c) => (typeof c === "string" ? encoder.encode(c) : c));
  let idx = 0;
  let cancelled = false;
  return {
    status: init.status ?? 200,
    ok: init.ok ?? ((init.status ?? 200) >= 200 && (init.status ?? 200) < 300),
    url: init.url ?? Sources.BLUESKY_ENDPOINT,
    headers: new Headers(init.headers || { "content-type": "application/json; charset=utf-8" }),
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= byteChunks.length) return { done: true, value: undefined };
            return { done: false, value: byteChunks[idx++] };
          },
          async cancel() {
            cancelled = true;
          },
        };
      },
      async cancel() {
        cancelled = true;
      },
    },
    get wasCancelled() {
      return cancelled;
    },
  };
}

describe("constants and PROVIDERS", () => {
  it("exports api.bsky.app exclusively (never public.api.bsky.app)", () => {
    assert.equal(Sources.BLUESKY_ORIGIN, "https://api.bsky.app/*");
    assert.equal(Sources.BLUESKY_API_ORIGIN, "https://api.bsky.app");
    assert.equal(
      Sources.BLUESKY_ENDPOINT,
      "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts"
    );
    assert.equal(Sources.BLUESKY_ENDPOINT.includes("public.api.bsky.app"), false);
    assert.deepEqual(Sources.PROVIDERS.bluesky, {
      id: "bluesky",
      label: "Bluesky",
      origin: "https://api.bsky.app/*",
      minIntervalSec: 30,
    });
  });
});

describe("sanitizePostUrl", () => {
  it("validates X post URLs strictly via lib.sanitizeTweetUrl", () => {
    assert.deepEqual(
      Sources.sanitizePostUrl("https://twitter.com/Alice_1/status/1234567890", "x", RealLib),
      { author: "Alice_1", postUrl: "https://x.com/Alice_1/status/1234567890" }
    );
    assert.deepEqual(
      Sources.sanitizePostUrl("https://x.com/i/web/status/42", undefined, RealLib),
      { author: "", postUrl: "https://x.com/i/web/status/42" }
    );
    assert.deepEqual(
      Sources.sanitizePostUrl("https://evil.com/alice/status/12345", "x", RealLib),
      { author: "", postUrl: "" }
    );
  });

  it("accepts canonical Bluesky handle and DID post URLs", () => {
    assert.deepEqual(
      Sources.sanitizePostUrl(
        "https://bsky.app/profile/Alice.Bsky.Social/post/3kabc_123.~:-",
        "bluesky"
      ),
      {
        author: "alice.bsky.social",
        postUrl: "https://bsky.app/profile/alice.bsky.social/post/3kabc_123.~:-",
      }
    );
    assert.deepEqual(
      Sources.sanitizePostUrl(
        `https://bsky.app/profile/${VALID_PLC_DID}/post/3kabc123`,
        "bluesky"
      ),
      {
        author: VALID_PLC_DID,
        postUrl: `https://bsky.app/profile/${VALID_PLC_DID}/post/3kabc123`,
      }
    );
    assert.deepEqual(
      Sources.sanitizePostUrl("https://bsky.app/profile/did:web:example.com/post/3kabc123", "bluesky"),
      {
        author: "did:web:example.com",
        postUrl: "https://bsky.app/profile/did:web:example.com/post/3kabc123",
      }
    );
  });

  it("rejects malformed, spoofed, invalid-handle, or non-allowlisted post URLs", () => {
    const badUrls = [
      "http://bsky.app/profile/alice.bsky.social/post/3kabc",
      "https://user:pass@bsky.app/profile/alice.bsky.social/post/3kabc",
      "https://bsky.app:443/profile/alice.bsky.social/post/3kabc",
      "https://bsky.app/profile/handle.invalid/post/3kabc",
      "https://bsky.app/profile/foo.invalid/post/3kabc",
      "https://bsky.app/profile/did:plc:SHORT/post/3kabc",
      "https://bsky.app/profile/did:web:example.com%2Fevil/post/3kabc",
      "https://bsky.app/profile/did:web:bad..example/post/3kabc",
      "https://bsky.app/profile/alice.bsky.social/post/..",
      "https://bsky.app/profile/alice.bsky.social/post/3kabc?foo=1",
      "https://bsky.app/profile/alice.bsky.social/post/3kabc#frag",
      "https://bsky.app/profile/alice\u202E.bsky.social/post/3kabc",
      "https://bsky.app/profile/alice.bsky.social/post/3kabc\n",
      "https://evil.bsky.app/profile/alice.bsky.social/post/3kabc",
    ];
    for (const bad of badUrls) {
      assert.deepEqual(Sources.sanitizePostUrl(bad, "bluesky"), { author: "", postUrl: "" }, bad);
    }
    assert.deepEqual(
      Sources.sanitizePostUrl("https://news.ycombinator.com/item?id=12345", "unknown"),
      { author: "", postUrl: "" }
    );
  });
});

describe("buildBlueskySearchUrl", () => {
  it("sets sort=latest, limit=25, never cursor, and strips X-only from: while keeping clean terms", () => {
    const raw = Sources.buildBlueskySearchUrl("claude.ai/referral/", "-spam from:alice");
    const parsed = new URL(raw);
    assert.equal(parsed.origin, "https://api.bsky.app");
    assert.equal(parsed.pathname, "/xrpc/app.bsky.feed.searchPosts");
    assert.equal(parsed.searchParams.get("sort"), "latest");
    assert.equal(parsed.searchParams.get("limit"), "25");
    assert.equal(parsed.searchParams.has("cursor"), false);
    assert.equal(parsed.searchParams.get("q"), '"claude.ai/referral/" -spam');
  });

  it("extracts lang:xx into dedicated param and strips X-only ops (failing closed on blocked ops)", () => {
    const filter = [
      "lang:en",
      "from:alice",
      "-from:bob",
      "filter:links",
      "-filter:replies",
      "min_faves:10",
      "min_retweets:2",
      "min_replies:1",
      "to:bob",
      "-to:carol",
      "-lang:de",
      "-walletini",
    ].join(" ");
    const parsed = new URL(Sources.buildBlueskySearchUrl("discord.gg/", filter, { lib: RealLib }));
    assert.equal(parsed.searchParams.get("lang"), "en");
    assert.equal(parsed.searchParams.get("q"), '"discord.gg/" -walletini');

    const withBlocked = new URL(Sources.buildBlueskySearchUrl("discord.gg/", "since:2026-01-01 -walletini", { lib: RealLib }));
    assert.equal(withBlocked.searchParams.get("q"), '"discord.gg/"');
  });

  it("supports 3-letter lang codes and aliasPrefixes with parenthesized OR terms", () => {
    const parsed = new URL(
      Sources.buildBlueskySearchUrl("lu.ma/", "lang:jpn (beta OR invite)", {
        aliasPrefixes: ["luma.com/", "lu.ma/"],
        lib: RealLib,
      })
    );
    assert.equal(parsed.searchParams.get("lang"), "jpn");
    assert.equal(parsed.searchParams.get("q"), '("lu.ma/" OR "luma.com/") (beta OR invite)');
    assert.equal(parsed.searchParams.has("cursor"), false);
  });

  it("delegates filter formatting to lib.formatFilterForBluesky and handles blocked ops, commas, and quotes", () => {
    const blocked = new URL(
      Sources.buildBlueskySearchUrl("claude.ai/referral/", "(filter:links OR domain:x.com) OR free", { lib: RealLib })
    );
    assert.equal(blocked.searchParams.get("q"), '"claude.ai/referral/"');

    const commaFilter = new URL(
      Sources.buildBlueskySearchUrl("lu.ma/", "Paris, SF -crypto from:@host", {
        aliasPrefixes: ["luma.com/"],
        lib: RealLib,
      })
    );
    assert.equal(commaFilter.searchParams.get("q"), '("lu.ma/" OR "luma.com/") (Paris OR SF) -crypto');

    const trailingOr = new URL(
      Sources.buildBlueskySearchUrl("claude.ai/referral/", "(free OR filter:links) -spam", { lib: RealLib })
    );
    assert.equal(trailingOr.searchParams.get("q"), '"claude.ai/referral/" free -spam');

    const quotedPhrase = new URL(
      Sources.buildBlueskySearchUrl("claude.ai/referral/", '"this OR that" -"filter:links"', { lib: RealLib })
    );
    assert.equal(quotedPhrase.searchParams.get("q"), '"claude.ai/referral/" "this OR that" -"filter:links"');
  });

  it("returns empty string if prefix is blank", () => {
    assert.equal(Sources.buildBlueskySearchUrl("   "), "");
  });
});

describe("buildFetchHeaders and parseRetryAfterMs", () => {
  it("adds If-None-Match only for clean non-empty ETags <= 256 chars", () => {
    assert.deepEqual(Sources.buildFetchHeaders(""), { Accept: "application/json" });
    assert.deepEqual(Sources.buildFetchHeaders('W/"abc123"'), {
      Accept: "application/json",
      "If-None-Match": 'W/"abc123"',
    });
    assert.deepEqual(Sources.buildFetchHeaders("bad\r\nX-Evil: 1"), {
      Accept: "application/json",
    });
    assert.deepEqual(Sources.buildFetchHeaders("a".repeat(257)), {
      Accept: "application/json",
    });
  });

  it("parses retry-after seconds/HTTP-date and ratelimit-reset with [30s, 900s] clamping", () => {
    const now = Date.UTC(2026, 11, 25, 0, 0, 0);
    assert.equal(Sources.parseRetryAfterMs(new Headers({ "retry-after": "15" }), now), 30000);
    assert.equal(Sources.parseRetryAfterMs(new Headers({ "retry-after": "180" }), now), 180000);
    assert.equal(Sources.parseRetryAfterMs(new Headers({ "retry-after": "3600" }), now), 900000);
    assert.equal(
      Sources.parseRetryAfterMs(
        { "Retry-After": new Date(now + 240000).toUTCString() },
        now
      ),
      240000
    );
    assert.equal(
      Sources.parseRetryAfterMs(
        { get: (k) => (k === "ratelimit-reset" ? String(now / 1000 + 300) : null) },
        now
      ),
      300000
    );
    assert.equal(
      Sources.parseRetryAfterMs(new Headers({ "ratelimit-reset": String(now / 1000 + 5000) }), now),
      900000
    );
    assert.equal(Sources.parseRetryAfterMs(new Headers({ "retry-after": "invalid" }), now), null);
    assert.equal(Sources.parseRetryAfterMs({}, now), null);
  });
});

describe("extractBlueskyCandidates", () => {
  const stubLib = makeStubLib({ detailed: true });
  const fallbackLib = makeStubLib({ detailed: false });

  it("extracts URLs from facet .uri only (ignoring spoofed display text), caps emitted per post at 3, and keeps direct/quoted caps separate", () => {
    const facetDisplay = "https://claude.ai/referral/FakeDisp";
    const spoofPost = makePost({
      record: {
        text: `${facetDisplay} and https://claude.ai/referral/PlainTxt`,
        createdAt: "2026-12-25T00:14:00.000Z",
        langs: ["en-US", "fr"],
        facets: [
          {
            index: { byteStart: 0, byteEnd: Buffer.byteLength(facetDisplay, "utf8") },
            features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://evil.example/phish" }],
          },
          {
            index: { byteStart: 0, byteEnd: 4 },
            features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://claude.ai/referral/FacetWin" }],
          },
        ],
      },
    });
    const spoofRes = Sources.extractBlueskyCandidates({ posts: [spoofPost] }, "claude.ai/referral/", {}, stubLib);
    assert.deepEqual(spoofRes.map((c) => c.token).sort(), ["FacetWin", "PlainTxt"]);
    assert.deepEqual(spoofRes[0].langs, ["en-US", "fr"]);
    assert.equal(spoofRes[0].source, "bluesky");
    assert.equal(spoofRes[0].tweetUrl, "");
    assert.equal(spoofRes[0].matchedPrefix, "claude.ai/referral/");
    assert.equal(spoofRes[0].postUrl, "https://bsky.app/profile/alice.bsky.social/post/3kabc123def");
    assert.equal(spoofRes.every((c) => c.allowAutoOpen === true), true);

    // 1 direct match + 4 quoted matches -> caps emitted at 3, direct stays allowAutoOpen:true, quoted false.
    const mixedPost = makePost({
      rkey: "3kmixed",
      record: {
        text: "Direct https://claude.ai/referral/Direct01",
        createdAt: "2026-12-25T00:14:00.000Z",
      },
      embed: {
        record: {
          record: {
            value: {
              text: "Q https://claude.ai/referral/Quote001 https://claude.ai/referral/Quote002 https://claude.ai/referral/Quote003 https://claude.ai/referral/Quote004",
            },
          },
        },
      },
    });
    const mixed = Sources.extractBlueskyCandidates({ posts: [mixedPost] }, "claude.ai/referral/", {}, stubLib);
    assert.equal(mixed.length, 3);
    const directItem = mixed.find((c) => c.token === "Direct01");
    assert.ok(directItem);
    assert.equal(directItem.isQuoted, false);
    assert.equal(directItem.allowAutoOpen, true);
    for (const q of mixed.filter((c) => c.isQuoted)) {
      assert.equal(q.allowAutoOpen, false);
    }
  });

  it("caps facets per post at 50, total per-poll candidates at 50, skips malformed facet fallback, and reads Bridgy description", () => {
    // 60 facets -> only first 50 scanned, emitted capped at 3, allowAutoOpen false.
    const manyFacets = Array.from({ length: 60 }, (_, i) => ({
      features: [{ $type: "app.bsky.richtext.facet#link", uri: `https://claude.ai/referral/Code${String(i).padStart(3, "0")}x` }],
    }));
    const facetCapPost = makePost({ rkey: "3kfacets", record: { text: "", facets: manyFacets, createdAt: "2026-12-25T00:14:00.000Z" } });
    const facetCapRes = Sources.extractBlueskyCandidates({ posts: [facetCapPost] }, "claude.ai/referral/", {}, stubLib);
    assert.equal(facetCapRes.length, 3);
    assert.equal(facetCapRes.every((c) => c.allowAutoOpen === false), true);

    // 25 posts x 3 matches = 75 -> capped at 50 total per poll.
    const manyPosts = Array.from({ length: 25 }, (_, i) =>
      makePost({
        rkey: `3kp${i}`,
        record: {
          text: `https://claude.ai/referral/A${i}Code1 https://claude.ai/referral/B${i}Code2 https://claude.ai/referral/C${i}Code3`,
          createdAt: "2026-12-25T00:14:00.000Z",
        },
      })
    );
    assert.equal(Sources.extractBlueskyCandidates({ posts: manyPosts }, "claude.ai/referral/", {}, stubLib).length, 50);

    // Malformed facet byte offsets skip unmasked text fallback.
    const badOffset = makePost({
      rkey: "3kbadfacet",
      record: {
        text: "😀 https://claude.ai/referral/Hidden99",
        createdAt: "2026-12-25T00:14:00.000Z",
        facets: [{ index: { byteStart: 1, byteEnd: 3 }, features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://evil.example/" }] }],
      },
    });
    assert.deepEqual(Sources.extractBlueskyCandidates({ posts: [badOffset] }, "claude.ai/referral/", {}, stubLib), []);

    // Bridgy Fed external description fallback when record.text === "".
    const bridgy = makePost({
      rkey: "3kbridgy",
      record: {
        text: "",
        createdAt: "2026-12-25T00:14:00.000Z",
        embed: {
          external: {
            uri: "https://example.org/post",
            description: "Fresh drop https://claude.ai/referral/Bridgy99",
          },
        },
      },
    });
    const bridgyRes = Sources.extractBlueskyCandidates({ posts: [bridgy] }, "claude.ai/referral/", {}, stubLib);
    assert.equal(bridgyRes.length, 1);
    assert.equal(bridgyRes[0].token, "Bridgy99");
    assert.equal(bridgyRes[0].rawText, "Fresh drop https://claude.ai/referral/Bridgy99");
  });

  it("sets allowAutoOpen true for <=3 matches and caps >3 direct matches at 3 with allowAutoOpen false", () => {
    const post = makePost({
      record: {
        text: "Grab https://claude.ai/referral/OneCode1 https://claude.ai/referral/TwoCode2 https://claude.ai/referral/TriCode3",
        createdAt: "2026-12-25T00:14:00.000Z",
      },
    });
    const candidates = Sources.extractBlueskyCandidates(
      { posts: [post] },
      "claude.ai/referral/",
      {},
      fallbackLib
    );
    assert.equal(candidates.length, 3);
    assert.equal(candidates.every((c) => c.allowAutoOpen === true), true);
    assert.equal(candidates.every((c) => c.matchedPrefix === "claude.ai/referral/"), true);

    const fourPost = makePost({
      rkey: "3kfour",
      record: {
        text: "https://claude.ai/referral/Code0001 https://claude.ai/referral/Code0002 https://claude.ai/referral/Code0003 https://claude.ai/referral/Code0004",
        createdAt: "2026-12-25T00:14:00.000Z",
      },
    });
    const four = Sources.extractBlueskyCandidates(
      { posts: [fourPost] },
      "claude.ai/referral/",
      {},
      fallbackLib
    );
    assert.equal(four.length, 3);
    assert.equal(four.every((c) => c.allowAutoOpen === false), true);
  });

  it("prefers non-quoted when quoted post repeats the same key", () => {
    const post = makePost({
      record: {
        text: "",
        createdAt: "2026-12-25T00:14:00.000Z",
        facets: [
          {
            features: [
              { $type: "app.bsky.richtext.facet#link", uri: "https://claude.ai/referral/SameKey1" },
            ],
          },
        ],
      },
      embed: {
        recordWithMedia: {
          record: {
            record: {
              value: { text: "https://claude.ai/referral/SameKey1" },
            },
          },
        },
      },
    });
    const res = Sources.extractBlueskyCandidates({ posts: [post] }, "claude.ai/referral/", {}, stubLib);
    assert.equal(res.length, 1);
    assert.equal(res[0].isQuoted, false);
  });

  it("rejects DID mismatch, handle.invalid fallback to DID, bad did:web chars, and bad rkey", () => {
    const mismatched = makePost({
      uri: `at://${VALID_PLC_DID}/app.bsky.feed.post/3kmismatch`,
      author: { did: OTHER_PLC_DID, handle: "alice.bsky.social" },
      record: { text: "https://claude.ai/referral/Mismatch1", createdAt: "2026-12-25T00:14:00.000Z" },
    });
    const badDidWeb = makePost({
      uri: "at://did:web:example.com%2Fevil/app.bsky.feed.post/3kbadweb",
      author: { did: "did:web:example.com%2Fevil", handle: "alice.bsky.social" },
      record: { text: "https://claude.ai/referral/BadWeb01", createdAt: "2026-12-25T00:14:00.000Z" },
    });
    const badRkey = makePost({
      uri: `at://${VALID_PLC_DID}/app.bsky.feed.post/..`,
      author: { did: VALID_PLC_DID, handle: "alice.bsky.social" },
      record: { text: "https://claude.ai/referral/BadRkey1", createdAt: "2026-12-25T00:14:00.000Z" },
    });
    const invalidHandle = makePost({
      uri: `at://${VALID_PLC_DID}/app.bsky.feed.post/3kinvhandle`,
      author: { did: VALID_PLC_DID, handle: "handle.invalid" },
      record: { text: "https://claude.ai/referral/ValidDid1", createdAt: "2026-12-25T00:14:00.000Z" },
    });

    const res = Sources.extractBlueskyCandidates(
      { posts: [mismatched, badDidWeb, badRkey, invalidHandle] },
      "claude.ai/referral/",
      {},
      stubLib
    );
    assert.equal(res.length, 1);
    assert.equal(res[0].token, "ValidDid1");
    assert.equal(res[0].author, VALID_PLC_DID);
    assert.equal(res[0].postUrl, `https://bsky.app/profile/${VALID_PLC_DID}/post/3kinvhandle`);
  });

  it("clamps future createdAt to indexedAt, preserves older bridged createdAt, and nulls missing indexedAt", () => {
    const future = makePost({
      rkey: "3kfuture",
      indexedAt: "2026-12-25T00:10:00.000Z",
      record: {
        text: "https://claude.ai/referral/Future01",
        createdAt: "2026-12-25T02:00:00.123456+00:00",
      },
    });
    const bridged = makePost({
      rkey: "3kbridge",
      indexedAt: "2026-12-25T00:10:00.000Z",
      record: {
        text: "https://claude.ai/referral/Bridge01",
        createdAt: "2026-12-20T00:00:00.000Z",
      },
    });
    const missingIdx = makePost({
      rkey: "3knoidx",
      indexedAt: "not-a-date",
      record: {
        text: "https://claude.ai/referral/NoIdx001",
        createdAt: "2026-12-25T00:10:00.000Z",
      },
    });

    const res = Sources.extractBlueskyCandidates(
      { posts: [future, bridged, missingIdx] },
      "claude.ai/referral/",
      {},
      stubLib
    );
    const byToken = new Map(res.map((c) => [c.token, c]));
    assert.equal(byToken.get("Future01").publishedAt, Date.parse("2026-12-25T00:10:00.000Z"));
    assert.equal(byToken.get("Bridge01").publishedAt, Date.parse("2026-12-20T00:00:00.000Z"));
    assert.equal(byToken.get("NoIdx001").publishedAt, null);
  });

  it("caps processed posts at 25", () => {
    const posts = Array.from({ length: 30 }, (_, i) =>
      makePost({
        rkey: `3kpost${i}`,
        record: {
          text: `https://claude.ai/referral/PostCode${String(i).padStart(2, "0")}`,
          createdAt: "2026-12-25T00:14:00.000Z",
        },
      })
    );
    const res = Sources.extractBlueskyCandidates({ posts }, "claude.ai/referral/", {}, stubLib);
    assert.equal(res.length, 25);
  });

  it("preserves alias matchedPrefix with real matcher.js while canonicalizing key and url", () => {
    const savedGlobal = globalThis.XLinkRadarLib;
    const realLib = require("../extension/src/lib/matcher.js");
    try {
      const plainPost = makePost({
        rkey: "3kluma1",
        record: {
          text: "Event at https://luma.com/ev9999",
          createdAt: "2026-12-25T00:14:00.000Z",
        },
      });
      const facetPost = makePost({
        rkey: "3kluma2",
        record: {
          text: "Join here",
          createdAt: "2026-12-25T00:14:00.000Z",
          facets: [
            {
              features: [
                { $type: "app.bsky.richtext.facet#link", uri: "https://luma.com/ev9999" },
              ],
            },
          ],
        },
      });
      const res = Sources.extractBlueskyCandidates(
        { posts: [plainPost, facetPost] },
        "lu.ma/",
        { aliasPrefixes: ["luma.com/"] },
        realLib
      );
      assert.equal(res.length, 2);
      for (const item of res) {
        assert.equal(item.key, "lu.ma/ev9999");
        assert.equal(item.url, "https://lu.ma/ev9999");
        assert.equal(item.matchedPrefix, "luma.com/");
      }
    } finally {
      if (savedGlobal === undefined) delete globalThis.XLinkRadarLib;
      else globalThis.XLinkRadarLib = savedGlobal;
    }
  });
});

describe("fetchBlueskyFeed", () => {
  const stubLib = makeStubLib();

  it("passes hardcoded hardened fetch options and returns parsed candidates on 200", async () => {
    let seenUrl = "";
    let seenInit = null;
    const payload = JSON.stringify({
      posts: [
        makePost({
          record: {
            text: "https://claude.ai/referral/LiveHit1",
            createdAt: "2026-12-25T00:14:00.000Z",
          },
        }),
      ],
    });
    const res = await Sources.fetchBlueskyFeed({
      targetPrefix: "claude.ai/referral/",
      queryFilter: "lang:en",
      etag: 'W/"e1"',
      lib: stubLib,
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return makeStreamResponse([payload], {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            etag: 'W/"e2"',
          },
        });
      },
    });

    assert.equal(new URL(seenUrl).origin, "https://api.bsky.app");
    assert.equal(seenInit.credentials, "omit");
    assert.equal(seenInit.cache, "no-store");
    assert.equal(seenInit.referrerPolicy, "no-referrer");
    assert.equal(seenInit.redirect, "error");
    assert.equal(seenInit.headers["If-None-Match"], 'W/"e1"');
    assert.ok(seenInit.signal);
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.etag, 'W/"e2"');
    assert.equal(res.candidates.length, 1);
    assert.equal(res.candidates[0].token, "LiveHit1");
  });

  it("handles 304 Not Modified preserving ETag", async () => {
    const res = await Sources.fetchBlueskyFeed({
      targetPrefix: "claude.ai/referral/",
      etag: 'W/"prev"',
      lib: stubLib,
      fetchImpl: async () => ({
        status: 304,
        ok: false,
        url: Sources.BLUESKY_ENDPOINT,
        headers: new Headers(),
      }),
    });
    assert.deepEqual(res, {
      ok: true,
      status: 304,
      notModified: true,
      etag: 'W/"prev"',
      candidates: [],
    });
  });

  it("returns rateLimited with retryAfterMs on 429, 503, and 403", async () => {
    for (const status of [429, 503, 403]) {
      const res = await Sources.fetchBlueskyFeed({
        targetPrefix: "claude.ai/referral/",
        lib: stubLib,
        fetchImpl: async () => ({
          status,
          ok: false,
          url: Sources.BLUESKY_ENDPOINT,
          headers: new Headers({ "retry-after": "120" }),
        }),
      });
      assert.deepEqual(res, {
        ok: false,
        status,
        rateLimited: true,
        retryAfterMs: 120000,
        error: "rate_limited",
      });
    }
  });

  it("rejects bad redirect origin, non-JSON content-type, and oversized bodies (>2MB)", async () => {
    const badOrigin = await Sources.fetchBlueskyFeed({
      targetPrefix: "claude.ai/referral/",
      lib: stubLib,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        url: "https://evil.example/xrpc/app.bsky.feed.searchPosts",
        headers: new Headers({ "content-type": "application/json" }),
      }),
    });
    assert.deepEqual(badOrigin, { ok: false, status: 0, error: "bad_origin" });

    const badType = await Sources.fetchBlueskyFeed({
      targetPrefix: "claude.ai/referral/",
      lib: stubLib,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        url: Sources.BLUESKY_ENDPOINT,
        headers: new Headers({ "content-type": "text/html" }),
      }),
    });
    assert.deepEqual(badType, { ok: false, status: 200, error: "bad_content_type" });

    const tooLargeHeader = await Sources.fetchBlueskyFeed({
      targetPrefix: "claude.ai/referral/",
      lib: stubLib,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        url: Sources.BLUESKY_ENDPOINT,
        headers: new Headers({
          "content-type": "application/json",
          "content-length": String(2 * 1024 * 1024 + 1),
        }),
      }),
    });
    assert.deepEqual(tooLargeHeader, { ok: false, status: 200, error: "too_large" });

    const bigStream = makeStreamResponse(["a".repeat(1024 * 1024 + 1), "b".repeat(1024 * 1024 + 1)]);
    const tooLargeStream = await Sources.fetchBlueskyFeed({
      targetPrefix: "claude.ai/referral/",
      lib: stubLib,
      fetchImpl: async () => bigStream,
    });
    assert.deepEqual(tooLargeStream, { ok: false, status: 200, error: "too_large" });

    const tooLargeText = await Sources.fetchBlueskyFeed({
      targetPrefix: "claude.ai/referral/",
      lib: stubLib,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        url: Sources.BLUESKY_ENDPOINT,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => "x".repeat(2 * 1024 * 1024 + 1),
      }),
    });
    assert.deepEqual(tooLargeText, { ok: false, status: 200, error: "too_large" });
  });

  it("forwards top-level params.lib to buildBlueskySearchUrl when global XLinkRadarLib is absent", async () => {
    const savedGlobal = globalThis.XLinkRadarLib;
    delete globalThis.XLinkRadarLib;
    let parseCalls = 0;
    let seenUrl = "";
    const customLib = {
      ...stubLib,
      parseTargetPrefix(raw) {
        parseCalls++;
        assert.equal(raw, "https://www.lu.ma/sf");
        return { prefix: "lu.ma/sf/" };
      },
    };
    try {
      const res = await Sources.fetchBlueskyFeed({
        targetPrefix: "https://www.lu.ma/sf",
        lib: customLib,
        fetchImpl: async (url) => {
          seenUrl = url;
          return makeStreamResponse(['{"posts":[]}'], {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      assert.equal(res.ok, true);
      assert.equal(parseCalls, 1);
      assert.equal(new URL(seenUrl).searchParams.get("q"), '"lu.ma/sf/"');
    } finally {
      if (savedGlobal === undefined) delete globalThis.XLinkRadarLib;
      else globalThis.XLinkRadarLib = savedGlobal;
    }
  });

  it("aborts and returns timeout when fetch exceeds timeoutMs", async () => {
    const res = await Sources.fetchBlueskyFeed({
      targetPrefix: "claude.ai/referral/",
      timeoutMs: 25,
      lib: stubLib,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });
    assert.deepEqual(res, { ok: false, status: 0, error: "timeout" });
  });
});
