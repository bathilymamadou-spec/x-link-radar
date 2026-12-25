"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const Lib = require("../extension/src/lib/matcher.js");
const GraphQL = require("../extension/src/lib/graphql-parser.js");

describe("normalizeTargetPrefix and parseTargetPrefix", () => {
  it("finds the address without its code in a whole link", () => {
    for (const [raw, expected] of [
      ["https://coolapp.com/invite/AbC1234", "coolapp.com/invite/"],
      ["discord.gg/x7Yz91", "discord.gg/"],
      ["site.com/redeem?code=ZX81QQ", "site.com/redeem?code="],
      ["site.com/invite/aB123?utm_source=x", "site.com/invite/"],
      ["site.com/invite", ""],
      ["site.com/Invite", ""],
      ["site.com/referrals", ""],
      ["site.com/AbC1234/", ""],
      ["claude.ai/referral/AbCdEf12/", "claude.ai/referral/"],
      ["docs.google.com/forms/d/e/1FAIpQLSf_abc-123XYZ/viewform", "docs.google.com/forms/d/e/"],
      ["lu.ma/paris-ai", "lu.ma/"],
      ["discord.gg/openai", "discord.gg/"],
      ["bit.ly/AbC1234", ""],
      ["claude.ai", ""],
    ]) {
      assert.equal(Lib.withoutCode(raw), expected, raw);
    }
  });

  it("recognises short links", () => {
    for (const s of ["https://www.bit.ly/abc", "https://forms.gle/xyz", "https://amzn.to/abc", "https://youtu.be/abc", "https://x.co/abc", "https://luma.link/abc"]) {
      assert.equal(Lib.isShortLink(s), true, s);
    }
    assert.equal(Lib.isShortLink("claude.ai/referral/"), false);
  });

  it("normalizes path, single-param, and multi-param prefixes and rejects invalid hosts", () => {
    assert.equal(Lib.normalizeTargetPrefix("https://www.Claude.ai/referral"), "claude.ai/referral/");
    assert.equal(Lib.normalizeTargetPrefix("Claude.AI/Referral/"), "claude.ai/Referral/");
    assert.equal(Lib.normalizeTargetPrefix("discord.gg"), "discord.gg/");
    assert.equal(
      Lib.normalizeTargetPrefix("https://www.perplexity.ai/pro?referral_code="),
      "perplexity.ai/pro?referral_code="
    );
    assert.equal(Lib.normalizeTargetPrefix("example.com?code="), "example.com/?code=");
    assert.equal(Lib.normalizeTargetPrefix("example.com/a/b?code=&other=1"), "example.com/a/b?other=1&code=");
    assert.equal(Lib.normalizeTargetPrefix("example.com/go?redirect=javascript:alert(1)&code="), "");
    assert.equal(Lib.normalizeTargetPrefix("claude.ai/referral/./AbCdEf12"), "");
    assert.equal(Lib.normalizeTargetPrefix("not a url"), "");
    assert.equal(Lib.normalizeTargetPrefix("localhost"), "");
    assert.equal(Lib.normalizeTargetPrefix(""), "");

    assert.deepEqual(Lib.parseTargetPrefix("https://www.claude.ai/referral"), {
      prefix: "claude.ai/referral/",
      host: "claude.ai",
      path: "/referral/",
      queryParam: null,
      staticParams: [],
    });
    assert.equal(
      Lib.matchTargetUrl("https://claude.ai/referral/AbCdEf12", "Claude.AI/Referral/"),
      null
    );
    assert.deepEqual(
      Lib.matchTargetUrl("https://claude.ai/referral/AbCdEf12", "CLAUDE.AI/referral/"),
      {
        token: "AbCdEf12",
        key: "claude.ai/referral/AbCdEf12",
        url: "https://claude.ai/referral/AbCdEf12",
      }
    );
    assert.deepEqual(Lib.parseTargetPrefix("example.com/redeem?campaign=x&code="), {
      prefix: "example.com/redeem?campaign=x&code=",
      host: "example.com",
      path: "/redeem",
      queryParam: "code",
      staticParams: [["campaign", "x"]],
    });
  });
});

describe("matchTargetUrl", () => {
  it("refuses prefixes that can never match or that hide their destination", () => {
    for (const raw of ["example.com/redeem?code=abc", "t.co/", "https://bit.ly/x"]) {
      assert.equal(Lib.normalizeTargetPrefix(raw), "", raw);
    }
    assert.equal(
      Lib.normalizeTargetPrefix("example.com/redeem?code="),
      "example.com/redeem?code="
    );
  });

  it("does not build a match out of another site's URL", () => {
    for (const text of [
      "https://evilclaude.ai/referral/FakeCode9",
      "https://evil.example/claude.ai/referral/FakeCode9",
      "https://evil.example/?u=https://claude.ai/referral/FakeCode9",
      "https://evil.example/path;claude.ai/referral/FakeCode9",
      "evil.example/a(claude.ai/referral/FakeCode9",
      "claude.ai/Referral/WrongCase9",
    ]) {
      assert.deepEqual(Lib.extractTargetUrlsFromText(text, "claude.ai/referral/"), [], text);
    }
    assert.equal(
      Lib.matchTargetUrl("https://claude.ai:8443/referral/FakeCode9", "claude.ai/referral/"),
      null
    );
    assert.equal(
      Lib.extractTargetUrlsFromText("👉claude.ai/referral/RealCode9", "claude.ai/referral/")
        .length,
      1
    );
  });

  it("backs off when the quota is empty even without a reset time", () => {
    assert.equal(Lib.computeSafeIntervalSec(25, 0, null).backoffMs, 60000);
  });

  it("handles very long input quickly", () => {
    const started = Date.now();
    const long = `https://e.com/r?code=${"!".repeat(25000)}a`;
    assert.equal(Lib.matchTargetUrl(long, "e.com/r?code="), null);
    assert.ok(Date.now() - started < 200);
  });

  it("matches Claude Pass, Discord, TestFlight, and multi-param query targets while preserving token case", () => {
    assert.deepEqual(
      Lib.matchTargetUrl("https://claude.ai/referral/Yf0pTAqtQw", "claude.ai/referral/"),
      {
        token: "Yf0pTAqtQw",
        key: "claude.ai/referral/Yf0pTAqtQw",
        url: "https://claude.ai/referral/Yf0pTAqtQw",
      }
    );
    assert.deepEqual(
      Lib.matchTargetUrl("http://www.claude.ai/referral/AbCd12_ef-34?utm_source=x#top", "claude.ai/referral/"),
      {
        token: "AbCd12_ef-34",
        key: "claude.ai/referral/AbCd12_ef-34",
        url: "https://claude.ai/referral/AbCd12_ef-34",
      }
    );
    assert.deepEqual(
      Lib.matchTargetUrl("https://discord.gg/XyZ123ab)!", "discord.gg/"),
      {
        token: "XyZ123ab",
        key: "discord.gg/XyZ123ab",
        url: "https://discord.gg/XyZ123ab",
      }
    );
    assert.deepEqual(
      Lib.matchTargetUrl("https://testflight.apple.com/join/AbCd1234", "testflight.apple.com/join/"),
      {
        token: "AbCd1234",
        key: "testflight.apple.com/join/AbCd1234",
        url: "https://testflight.apple.com/join/AbCd1234",
      }
    );
    assert.deepEqual(
      Lib.matchTargetUrl(
        "https://www.example.com/redeem/?code=MyCode99&campaign=x&utm=1",
        "example.com/redeem?campaign=x&code="
      ),
      {
        token: "MyCode99",
        key: "example.com/redeem?campaign=x&code=MyCode99",
        url: "https://example.com/redeem?campaign=x&code=MyCode99",
      }
    );
    assert.equal(
      Lib.matchTargetUrl(
        "https://example.com/redeem?campaign=wrong&code=MyCode99",
        "example.com/redeem?campaign=x&code="
      ),
      null
    );
  });

  it("rejects bare, short, truncated, repeated-char, placeholder, and spoofed hosts", () => {
    assert.equal(Lib.matchTargetUrl("https://claude.ai/referral/", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("https://claude.ai/referral", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("https://claude.ai/referral/abc", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("https://claude.ai/referral/Yf0pT\u2026", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("https://claude.ai/referral/Yf0pT...", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("https://claude.ai/referral/xxxxxxxx", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("https://claude.ai/referral/example", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("https://claude.ai/referral/YourCode", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("https://claude.ai@evil.com/referral/Yf0pTAqtQw", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("https://claude.ai.evil.com/referral/Yf0pTAqtQw", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("javascript:alert(1)", "claude.ai/referral/"), null);
  });
});

describe("extractTargetUrlsFromText", () => {
  it("matches case-insensitively, handles multi-param query text, skips truncated links, and deduplicates", () => {
    const text = [
      "Guide: https://claude.ai/referral/",
      "Truncated: https://claude.ai/referral/Yf0pT\u2026",
      "Ellipsis: claude.ai/referral/AbCdEf...",
      "Valid 1: https://claude.ai/referral/Yf0pTAqtQw.",
      "Valid 1 dup: claude.ai/referral/Yf0pTAqtQw",
      "Mixed case: Claude.ai/referral/MiXeDcAsE1",
      "Upper host: CLAUDE.AI/referral/UpPeRcAsE2",
    ].join("\n");

    assert.deepEqual(Lib.extractTargetUrlsFromText(text, "claude.ai/referral/"), [
      {
        token: "Yf0pTAqtQw",
        key: "claude.ai/referral/Yf0pTAqtQw",
        url: "https://claude.ai/referral/Yf0pTAqtQw",
        matchedPrefix: "claude.ai/referral/",
      },
      {
        token: "MiXeDcAsE1",
        key: "claude.ai/referral/MiXeDcAsE1",
        url: "https://claude.ai/referral/MiXeDcAsE1",
        matchedPrefix: "claude.ai/referral/",
      },
      {
        token: "UpPeRcAsE2",
        key: "claude.ai/referral/UpPeRcAsE2",
        url: "https://claude.ai/referral/UpPeRcAsE2",
        matchedPrefix: "claude.ai/referral/",
      },
    ]);

    assert.deepEqual(
      Lib.extractTargetUrlsFromText(
        "Drop: https://example.com/redeem?code=Fast99&campaign=x",
        "example.com/redeem?campaign=x&code="
      ),
      [
        {
          token: "Fast99",
          key: "example.com/redeem?campaign=x&code=Fast99",
          url: "https://example.com/redeem?campaign=x&code=Fast99",
          matchedPrefix: "example.com/redeem?campaign=x&code=",
        },
      ]
    );
  });
});

describe("sanitizeTweetUrl", () => {
  it("accepts only canonical X/Twitter status URLs", () => {
    assert.deepEqual(
      Lib.sanitizeTweetUrl("https://x.com/alice_1/status/1234567890"),
      { author: "alice_1", tweetUrl: "https://x.com/alice_1/status/1234567890" }
    );
    assert.deepEqual(
      Lib.sanitizeTweetUrl("https://twitter.com/i/web/status/987654321"),
      { author: "", tweetUrl: "https://x.com/i/web/status/987654321" }
    );
    assert.deepEqual(Lib.sanitizeTweetUrl("javascript:alert(1)"), {
      author: "",
      tweetUrl: "",
    });
    assert.deepEqual(Lib.sanitizeTweetUrl("https://evil.example/alice/status/123"), {
      author: "",
      tweetUrl: "",
    });
    assert.deepEqual(Lib.sanitizeTweetUrl("chrome://settings"), {
      author: "",
      tweetUrl: "",
    });
  });
});

describe("search URL helpers", () => {
  it("builds, strictly detects, and enforces Latest search URLs", () => {
    const claudeUrl = Lib.buildSearchUrl("claude.ai/referral/");
    assert.equal(Lib.isTargetSearchUrl(claudeUrl, "claude.ai/referral/"), true);
    assert.equal(Lib.isLatestSearchUrl(claudeUrl, "claude.ai/referral/"), true);
    assert.equal(Lib.isTargetSearchUrl(claudeUrl, "discord.gg/"), false);

    // Negative boundary checks
    assert.equal(
      Lib.isTargetSearchUrl("https://x.com/search_evil?q=claude.ai/referral/&f=live", "claude.ai/referral/"),
      false
    );
    assert.equal(
      Lib.isTargetSearchUrl("https://x.com/search?q=notclaude.ai/referral/&f=live", "claude.ai/referral/"),
      false
    );
    assert.equal(
      Lib.isTargetSearchUrl("https://x.com/search?q=example.com/redeem?other=1&f=live", "example.com/redeem?code="),
      false
    );
    assert.equal(
      Lib.isTargetSearchUrl("https://x.com/search?q=example.com/redeem?code=&f=live", "example.com/redeem?code="),
      true
    );

    const discordTop = "https://x.com/search?q=https%3A%2F%2Fdiscord.gg%2F&src=typed_query";
    assert.equal(Lib.isTargetSearchUrl(discordTop, "discord.gg/"), true);
    assert.equal(Lib.isLatestSearchUrl(discordTop, "discord.gg/"), false);
    const fixed = Lib.ensureLatestSearchUrl(discordTop, "discord.gg/");
    assert.equal(new URL(fixed).searchParams.get("f"), "live");
    assert.equal(
      Lib.ensureLatestSearchUrl("https://x.com/home", "discord.gg/"),
      Lib.buildSearchUrl("discord.gg/")
    );
  });
});

describe("freshness, formatting, labels, and error helpers", () => {
  const now = Date.parse("2026-12-24T18:00:00Z");

  it("treats unknown timestamps as NOT fresh when maxAgeSec > 0", () => {
    assert.equal(Lib.isFresh(now - 30_000, 120, now), true);
    assert.equal(Lib.isFresh(now - 121_000, 120, now), false);
    assert.equal(Lib.isFresh(null, 120, now), false);
    assert.equal(Lib.isFresh(null, 0, now), true);
    assert.equal(Lib.isFresh(now - 3600_000, 0, now), true);
    assert.equal(Lib.isFresh(now + 15_000, 120, now), true);
    assert.equal(Lib.isFresh(now + 120_000, 120, now), false);
  });

  it("formats relative ages and countdowns concisely", () => {
    assert.equal(Lib.formatAge(now - 2_000, now), "just now");
    assert.equal(Lib.formatAge(now - 12_000, now), "12s ago");
    assert.equal(Lib.formatAge(now - 180_000, now), "3m ago");
    assert.equal(Lib.formatAge(now - 7_200_000, now), "2h ago");
    assert.equal(Lib.formatAge(now - 172_800_000, now), "2d ago");

    assert.equal(Lib.formatCountdownShort(45), "45s");
    assert.equal(Lib.formatCountdownShort(120), "2m");
    assert.equal(Lib.formatCountdownShort(135), "2m 15s");
    assert.equal(Lib.formatCountdownShort(0), "0s");
  });

  it("anchors live pill labels to prevent matching user profile cells", () => {
    assert.equal(Lib.matchesShowNewPostsLabel("Show 5 posts"), true);
    assert.equal(Lib.matchesShowNewPostsLabel("Show new posts"), true);
    assert.equal(Lib.matchesShowNewPostsLabel("See 2 new posts"), true);
    assert.equal(Lib.matchesShowNewPostsLabel("Afficher 3 posts"), true);
    assert.equal(Lib.matchesShowNewPostsLabel("Voir 1 nouveau post"), true);
    assert.equal(Lib.matchesShowNewPostsLabel("Afficher de nouveaux posts"), true);
    assert.equal(Lib.matchesShowNewPostsLabel("Show 5 posts@evilhandleFollow"), false);
    assert.equal(Lib.matchesShowNewPostsLabel("Show more"), false);
    assert.equal(Lib.matchesShowNewPostsLabel("Show replies"), false);
    assert.equal(Lib.matchesShowNewPostsLabel("Post"), false);
  });

  it("detects X error screens without false positives", () => {
    assert.equal(Lib.isXErrorText("Something went wrong. Try reloading."), true);
    assert.equal(Lib.isXErrorText("Rate limit exceeded"), true);
    assert.equal(Lib.isXErrorText("Une erreur s'est produite. Essayez de recharger."), true);
    assert.equal(Lib.isXErrorText("Fresh invite: https://discord.gg/AbCd1234"), false);
  });
});

describe("computeSafeIntervalSec", () => {
  const now = Date.parse("2026-12-24T18:00:00Z");

  it("enforces MIN_INTERVAL_SEC floor, paces quota, and clamps backoff", () => {
    assert.deepEqual(Lib.computeSafeIntervalSec(5, null, null, now), {
      backoffMs: 0,
      intervalSec: Lib.MIN_INTERVAL_SEC,
    });
    assert.deepEqual(Lib.computeSafeIntervalSec(25, 40, now / 1000 + 300, now), {
      backoffMs: 0,
      intervalSec: 25,
    });
    assert.deepEqual(Lib.computeSafeIntervalSec(25, 7, now / 1000 + 300, now), {
      backoffMs: 0,
      intervalSec: 60,
    });
    assert.deepEqual(Lib.computeSafeIntervalSec(25, 2, now / 1000 + 200, now), {
      backoffMs: 205000,
      intervalSec: 30,
    });
    assert.deepEqual(Lib.computeSafeIntervalSec(25, 0, now / 1000 + 10, now), {
      backoffMs: 60000,
      intervalSec: 30,
    });
    assert.deepEqual(Lib.computeSafeIntervalSec(25, 0, now / 1000 + 2000, now), {
      backoffMs: 900000,
      intervalSec: 30,
    });
  });
});

describe("pruneSeenMap and createSerialQueue", () => {
  it("prunes seen maps preserving opened entries over newer notified floods", () => {
    const map = { a: { ts: 100 }, b: { ts: 400 }, c: { ts: 200 }, d: { ts: 300 } };
    const pruned = Lib.pruneSeenMap(map, 2);
    assert.equal(Object.getPrototypeOf(pruned), null);
    assert.deepEqual(Object.keys(pruned).sort(), ["b", "d"]);

    const mixed = {
      oldOpened: { ts: 10, status: "opened" },
      legacyOld: 20,
      notif1: { ts: 500, status: "notified" },
      notif2: { ts: 600, status: "notified" },
    };
    const keepOpened = Lib.pruneSeenMap(mixed, 2);
    assert.deepEqual(Object.keys(keepOpened).sort(), ["notif2", "oldOpened"]);
  });

  it("serializes concurrent async updates and isolates errors", async () => {
    const enqueue = Lib.createSerialQueue();
    let count = 0;
    const tasks = [20, 4, 15, 2, 8].map((ms) =>
      enqueue(async () => {
        const snapshot = count;
        await new Promise((resolve) => setTimeout(resolve, ms));
        count = snapshot + 1;
        return count;
      })
    );
    assert.deepEqual(await Promise.all(tasks), [1, 2, 3, 4, 5]);
    await assert.rejects(
      () =>
        enqueue(async () => {
          throw new Error("boom");
        }),
      /boom/
    );
    assert.equal(
      await enqueue(async () => {
        count += 10;
        return count;
      }),
      15
    );
  });
});

describe("graphql-parser", () => {
  it("validates API host and endpoint names strictly", () => {
    assert.equal(
      GraphQL.getTargetApiEndpoint("https://x.com/i/api/graphql/abc/SearchTimeline"),
      "SearchTimeline"
    );
    assert.equal(
      GraphQL.getTargetApiEndpoint("https://api.x.com/graphql/xyz/TweetDetail"),
      "TweetDetail"
    );
    assert.equal(
      GraphQL.getTargetApiEndpoint("https://x.com/i/api/2/search/adaptive.json"),
      "adaptive"
    );
    assert.equal(
      GraphQL.getTargetApiEndpoint("https://evil.com/i/api/graphql/abc/SearchTimeline"),
      null
    );
    assert.equal(
      GraphQL.isTargetApiUrl("https://x.com/i/api/graphql/abc/HomeTimeline"),
      false
    );

    assert.equal(GraphQL.hasRateLimitError({ errors: [{ code: 88, message: "Error" }] }), true);
    assert.equal(GraphQL.hasRateLimitError({ errors: [{ code: 99, message: "Rate limit exceeded" }] }), true);
    assert.equal(GraphQL.hasRateLimitError({ errors: [{ code: 34, message: "Not found" }] }), false);
  });

  it("handles quotes, visibility wrappers, RTs, object/array card bindings, legacy globalObjects RT attribution, and cycles", () => {
    const payload = {
      data: {
        entries: [
          {
            __typename: "Tweet",
            rest_id: "100",
            core: { user_results: { result: { core: { screen_name: "quoter" } } } },
            legacy: {
              created_at: "Thu Dec 24 11:01:28 +0000 2026",
              full_text: "search https://t.co/bare",
              entities: {
                urls: [{ url: "https://t.co/bare", expanded_url: "https://claude.ai/referral/" }],
              },
            },
            quoted_status_result: {
              result: {
                __typename: "TweetWithVisibilityResults",
                tweet: {
                  __typename: "Tweet",
                  rest_id: "101",
                  core: { user_results: { result: { legacy: { screen_name: "author_q" } } } },
                  legacy: {
                    created_at: "Thu Dec 24 10:37:21 +0000 2026",
                    full_text: "link https://t.co/full",
                    entities: {
                      urls: [
                        {
                          url: "https://t.co/full",
                          expanded_url: "https://claude.ai/referral/Yf0pTAqtQw",
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
          {
            __typename: "Tweet",
            rest_id: "200",
            core: { user_results: { result: { core: { screen_name: "rt_user" } } } },
            legacy: { created_at: "Thu Dec 24 17:00:00 +0000 2026", full_text: "RT" },
            retweeted_status_result: {
              result: {
                __typename: "Tweet",
                rest_id: "201",
                core: { user_results: { result: { core: { screen_name: "orig_user" } } } },
                legacy: { created_at: "Thu Dec 24 16:50:00 +0000 2026", full_text: "card" },
                card: {
                  legacy: {
                    binding_values: {
                      thumbnail: { string_value: "https://pbs.twimg.com/media/abc.jpg" },
                      card_url: { string_value: "https://testflight.apple.com/join/ObjCard9" },
                    },
                  },
                },
              },
            },
          },
        ],
      },
      globalObjects: {
        users: {
          u1: { screen_name: "orig_legacy" },
          u2: { screen_name: "rt_legacy" },
        },
        tweets: {
          "301": {
            id_str: "301",
            user_id_str: "u1",
            created_at: "Thu Dec 24 16:40:00 +0000 2026",
            full_text: "Legacy orig",
            entities: {
              urls: [
                {
                  url: "https://t.co/leg1",
                  expanded_url: "https://discord.gg/LegacyCode9",
                },
              ],
            },
          },
          "302": {
            id_str: "302",
            user_id_str: "u2",
            retweeted_status_id_str: "301",
            created_at: "Thu Dec 24 16:59:00 +0000 2026",
            full_text: "RT legacy",
          },
        },
      },
    };
    payload.self = payload;

    const result = GraphQL.parseSearchResponse(payload);
    assert.equal(Object.getPrototypeOf(result.tcoMap), null);
    const byId = new Map(result.tweets.map((t) => [t.tweetId, t]));

    assert.equal(byId.has("200"), false);
    assert.equal(byId.has("302"), false);
    assert.equal(byId.get("101").isQuoted, true);
    assert.equal(byId.get("201").isRetweet, true);
    assert.deepEqual(
      byId.get("201").urls.map((u) => u.expandedUrl),
      ["https://testflight.apple.com/join/ObjCard9"]
    );
    assert.equal(byId.get("301").isRetweet, true);
    assert.equal(byId.get("301").author, "orig_legacy");
    assert.equal(byId.get("301").publishedAt, Date.parse("Thu Dec 24 16:40:00 +0000 2026"));
  });
});

describe("graphql-parser edge cases", () => {
  const tweet = (id, extra = {}) => ({
    __typename: "Tweet",
    rest_id: id,
    legacy: { created_at: "Thu Dec 24 17:59:00 +0000 2026", full_text: "hi" },
    ...extra,
  });

  it("skips promoted posts", () => {
    const item = (result, extra) => ({ itemContent: { tweet_results: { result }, ...extra } });
    const { tweets } = GraphQL.parseSearchResponse({
      data: [item(tweet("1"), { promotedMetadata: { advertiser: {} } }), item(tweet("2"))],
    });
    assert.deepEqual(tweets.map((t) => t.tweetId), ["2"]);
  });

  it("dates an edited post from its first version", () => {
    const original = Date.parse("2026-12-24T17:30:00Z");
    const firstId = String((BigInt(original) - 1288834974657n) << 22n);
    const { tweets } = GraphQL.parseSearchResponse({
      data: [tweet("3", { edit_control: { edit_tweet_ids: [firstId, "3"] } })],
    });
    assert.equal(tweets[0].publishedAt, original);
  });

  it("detects authentication errors by code and message", () => {
    for (const code of [32, 89, 215, 239]) {
      assert.equal(GraphQL.hasAuthError({ errors: [{ code, message: "Err" }] }), true, `code ${code}`);
    }
    assert.equal(
      GraphQL.hasAuthError({ errors: [{ code: 99, message: "Could not authenticate you" }] }),
      true
    );
    assert.equal(
      GraphQL.hasAuthError({ errors: [{ message: "Invalid or expired token." }] }),
      true
    );
    assert.equal(
      GraphQL.hasAuthError({ errors: [{ message: "Bad Authentication data." }] }),
      true
    );
    assert.equal(GraphQL.hasAuthError({ errors: [{ code: 88, message: "Rate limit" }] }), false);
    assert.equal(GraphQL.hasAuthError({ errors: [{ code: 34, message: "Not found" }] }), false);
    assert.equal(GraphQL.hasAuthError(null), false);
    assert.equal(GraphQL.hasAuthError({}), false);
  });
});

describe("v2 presets, defaults, aliases, and target specs", () => {
  it("exports locked DEFAULT_SETTINGS and 3 ordered PRESETS without savedRadars or filterHint", () => {
    assert.equal(Lib.DEFAULT_TARGET_PREFIX, "claude.ai/referral/");
    assert.deepEqual(Lib.DEFAULT_SETTINGS, {
      enabled: false,
      targetPrefix: "claude.ai/referral/",
      aliasPrefixes: [],
      queryFilter: "",
      intervalSec: 25,
      maxAgeSec: 120,
      autoOpen: true,
      openInBackground: false,
      pauseAfterAutoOpen: false,
      soundEnabled: true,
      notificationsEnabled: true,
      ignoreQuoted: false,
    });
    assert.equal("sources" in Lib.DEFAULT_SETTINGS, false);
    assert.equal("savedRadars" in Lib.DEFAULT_SETTINGS, false);

    assert.deepEqual(
      Lib.PRESETS.map((p) => p.id),
      ["claude", "testflight", "luma"]
    );
    for (const p of Lib.PRESETS) {
      assert.equal("filterHint" in p, false, p.id);
    }
    assert.equal(Lib.PRESETS[0].label, "Claude Pass");
    assert.equal(Lib.PRESETS[0].prefix, "claude.ai/referral/");
    assert.equal(Lib.PRESETS[0].subtitle, "7-day Pro trials");
    assert.deepEqual(Lib.PRESETS[0].defaults, { autoOpen: true, maxAgeSec: 120 });
    assert.equal(Lib.PRESETS[1].label, "TestFlight");
    assert.equal(Lib.PRESETS[1].prefix, "testflight.apple.com/join/");
    assert.equal(Lib.PRESETS[1].subtitle, "iOS & macOS betas");
    assert.deepEqual(Lib.PRESETS[1].defaults, { autoOpen: true, maxAgeSec: 600 });
    assert.equal(Lib.PRESETS[2].label, "Luma Events");
    assert.equal(Lib.PRESETS[2].prefix, "lu.ma/");
    assert.deepEqual(Lib.PRESETS[2].aliases, ["luma.com/"]);
    assert.equal(Lib.PRESETS[2].subtitle, "Events & demos");
    assert.equal(Lib.PRESETS[2].minTokenLen, 3);
    assert.deepEqual(Lib.PRESETS[2].defaults, { autoOpen: false, maxAgeSec: 3600 });
    assert.equal(Lib.PRESETS[2].reservedTokens instanceof Set, true);
    for (const word of [
      "discover", "create", "signin", "pricing", "about", "help", "home",
      "events", "calendar", "explore", "user", "ios", "android", "blog",
      "terms", "privacy", "login", "signup", "pro", "api", "settings",
      "account", "profile", "manage", "host", "event", "embed", "dashboard",
      "invite", "support", "careers", "legal", "status",
    ]) {
      assert.equal(Lib.PRESETS[2].reservedTokens.has(word), true, word);
    }

    assert.equal(Lib.getPresetByPrefix("lu.ma/").id, "luma");
    assert.equal(Lib.getPresetByPrefix("https://www.luma.com").id, "luma");
    assert.equal(Lib.getPresetByPrefix("LUMA.COM/").id, "luma");
    assert.equal(Lib.getPresetByPrefix("claude.ai/Referral/").id, "claude");
    assert.equal(Lib.getPresetByPrefix("docs.google.com/forms/d/e/"), null);
    assert.equal(Lib.getPresetByPrefix("discord.gg/"), null);
  });

  it("normalizes aliases (max 4, distinct, valid, non-shortener, same mode)", () => {
    assert.deepEqual(
      Lib.normalizeAliases(
        [
          "lu.ma/",
          "https://www.luma.com/",
          "LUMA.COM",
          "t.co/",
          "google.com/url",
          "a.example/",
          "b.example/x",
          "c.example/y?code=",
          "d.example/",
          "e.example/",
        ],
        "lu.ma/"
      ),
      ["luma.com/", "a.example/", "b.example/x/", "d.example/"]
    );
    assert.deepEqual(Lib.normalizeAliases("not-an-array", "lu.ma/"), []);
    assert.deepEqual(Lib.normalizeAliases(["luma.com/"], "localhost"), []);
  });

  it("auto-includes preset aliases when omitted and respects explicit []", () => {
    const specAuto = Lib.parseTargetSpec("lu.ma/");
    assert.deepEqual(specAuto.prefixes, ["lu.ma/", "luma.com/"]);
    assert.deepEqual(specAuto.hosts, ["lu.ma", "luma.com"]);
    assert.equal(specAuto.minTokenLen, 3);
    assert.equal(specAuto.reservedTokens.has("settings"), true);

    const specDisabled = Lib.parseTargetSpec("lu.ma/", { aliasPrefixes: [] });
    assert.deepEqual(specDisabled.prefixes, ["lu.ma/"]);
    assert.deepEqual(specDisabled.hosts, ["lu.ma"]);

    assert.equal(Lib.textMentionsTargetHost("Event at luma.com/sf1", "lu.ma/"), true);
    assert.equal(Lib.textMentionsTargetHost("Event at luma.com/sf1", "lu.ma/", { aliasPrefixes: [] }), false);
  });
});

describe("v2 flexible URL matching and security hardening", () => {
  it("matches Google Forms /viewform out of the box, supports long tokens up to 256 chars, preserves custom path case, and strips trailing } / `", () => {
    const prodOpts = { aliasPrefixes: [] };
    const tok120 = `1FAIpQLSe${"Ab9_".repeat(27)}Ab9`;
    assert.equal(tok120.length, 120);
    assert.equal(Lib.withoutCode(`https://docs.google.com/forms/d/e/${tok120}`), "docs.google.com/forms/d/e/");
    assert.equal(Lib.withoutCode(`https://docs.google.com/forms/d/e/${tok120}/viewform?usp=sf_link`), "docs.google.com/forms/d/e/");

    const tok256 = `1FAIpQLSe${"a".repeat(247)}`;
    assert.equal(tok256.length, 256);
    assert.equal(
      Lib.matchTargetUrl(`https://docs.google.com/forms/d/e/${tok256}/viewform?usp=sf_link`, "docs.google.com/forms/d/e/", prodOpts).token,
      tok256
    );
    assert.equal(
      Lib.matchTargetUrl(`https://docs.google.com/forms/d/e/${tok256}x/viewform`, "docs.google.com/forms/d/e/", prodOpts),
      null
    );

    const formWithSuffix = Lib.matchTargetUrlDetailed(
      `https://docs.google.com/forms/d/e/${tok120}/viewform?usp=sf_link`,
      "docs.google.com/forms/d/e/",
      prodOpts
    );
    const formNoSuffix = Lib.matchTargetUrlDetailed(
      `https://docs.google.com/forms/d/e/${tok120}`,
      "docs.google.com/forms/d/e/",
      prodOpts
    );
    assert.deepEqual(formWithSuffix, {
      token: tok120,
      key: `docs.google.com/forms/d/e/${tok120}`,
      url: `https://docs.google.com/forms/d/e/${tok120}/viewform`,
      matchedPrefix: "docs.google.com/forms/d/e/",
    });
    assert.equal(formNoSuffix.key, formWithSuffix.key);
    assert.equal(formNoSuffix.url, formWithSuffix.url);
    assert.equal(
      Lib.matchTargetUrl(`https://docs.google.com/forms/d/e/${tok120}/edit`, "docs.google.com/forms/d/e/", prodOpts),
      null
    );
    assert.equal(
      Lib.matchTargetUrl(`https://docs.google.com/forms/d/e/${tok120}/extra`, "docs.google.com/forms/d/e/", prodOpts),
      null
    );

    // Non-Google path with /viewform also preserves canonical /viewform URL and dedup key.
    assert.deepEqual(
      Lib.matchTargetUrl("https://example.com/survey/AbCd1234/viewform", "example.com/survey/", prodOpts),
      {
        token: "AbCd1234",
        key: "example.com/survey/AbCd1234",
        url: "https://example.com/survey/AbCd1234/viewform",
      }
    );
    assert.equal(
      Lib.matchTargetUrl("https://example.com/survey/AbCd1234/edit", "example.com/survey/", prodOpts),
      null
    );

    // Mixed-case custom paths preserve exact path casing while host stays lowercase.
    assert.equal(Lib.normalizeTargetPrefix("Example.COM/Invite/"), "example.com/Invite/");
    assert.deepEqual(
      Lib.matchTargetUrl("https://example.com/Invite/AbC123", "example.com/Invite/", prodOpts),
      {
        token: "AbC123",
        key: "example.com/Invite/AbC123",
        url: "https://example.com/Invite/AbC123",
      }
    );
    assert.equal(
      Lib.matchTargetUrl("https://example.com/invite/AbC123", "example.com/Invite/", prodOpts),
      null
    );
    assert.deepEqual(
      Lib.extractTargetUrlsFromText(
        "Good https://example.com/Invite/AbC123 and wrong https://example.com/invite/XyZ999",
        "example.com/Invite/",
        prodOpts
      ),
      [
        {
          token: "AbC123",
          key: "example.com/Invite/AbC123",
          url: "https://example.com/Invite/AbC123",
          matchedPrefix: "example.com/Invite/",
        },
      ]
    );
    assert.deepEqual(
      Lib.matchTargetUrl("https://example.com/Redeem?code=AbC123", "example.com/Redeem?code=", prodOpts),
      {
        token: "AbC123",
        key: "example.com/Redeem?code=AbC123",
        url: "https://example.com/Redeem?code=AbC123",
      }
    );
    assert.equal(
      Lib.matchTargetUrl("https://example.com/redeem?code=AbC123", "example.com/Redeem?code=", prodOpts),
      null
    );
    assert.equal(
      Lib.matchTargetUrl("https://claude.ai/Referral/WrongCase9", "claude.ai/referral/", prodOpts),
      null
    );

    assert.equal(
      Lib.matchTargetUrl("https://claude.ai/referral/Yf0pTAqtQw}", "claude.ai/referral/").token,
      "Yf0pTAqtQw"
    );
    assert.equal(
      Lib.matchTargetUrl("https://claude.ai/referral/Yf0pTAqtQw`", "claude.ai/referral/").token,
      "Yf0pTAqtQw"
    );

    // Exact backward-compatible key shapes.
    assert.deepEqual(
      Object.keys(Lib.parseTargetPrefix("claude.ai/referral/")).sort(),
      ["host", "path", "prefix", "queryParam", "staticParams"]
    );
    assert.deepEqual(
      Object.keys(Lib.matchTargetUrl("https://claude.ai/referral/Yf0pTAqtQw", "claude.ai/referral/")).sort(),
      ["key", "token", "url"]
    );

    // extractTargetUrlsFromText with Google Forms /viewform, truncation, and /edit rejection.
    assert.deepEqual(
      Lib.extractTargetUrlsFromText(
        [
          `https://docs.google.com/forms/d/e/${tok120}/viewform?usp=sf_link&sig=abc9`,
          `https://docs.google.com/forms/d/e/${tok120}/viewfo\u2026`,
          `https://docs.google.com/forms/d/e/${tok120}/edit`,
        ].join(" "),
        "docs.google.com/forms/d/e/",
        prodOpts
      ),
      [
        {
          token: tok120,
          key: `docs.google.com/forms/d/e/${tok120}`,
          url: `https://docs.google.com/forms/d/e/${tok120}/viewform`,
          matchedPrefix: "docs.google.com/forms/d/e/",
        },
      ]
    );
  });

  it("enforces opt-in minTokenLen 3 with trimmed placeholders and expanded reservedTokens", () => {
    assert.equal(Lib.matchTargetUrl("https://lu.ma/sf1", "lu.ma/").token, "sf1");
    assert.equal(Lib.matchTargetUrl("https://lu.ma/ai", "lu.ma/"), null);
    for (const good of ["demo", "beta", "team", "news", "docs", "join"]) {
      assert.equal(Lib.matchTargetUrl(`https://discord.gg/${good}`, "discord.gg/").token, good, good);
    }
    for (const bad of ["the", "api", "faq", "pro", "aaa", "discover", "pricing", "login", "settings", "account", "dashboard", "status"]) {
      assert.equal(Lib.matchTargetUrl(`https://lu.ma/${bad}`, "lu.ma/"), null, bad);
    }
    // Custom prefix keeps minTokenLen 4 by default.
    assert.equal(Lib.matchTargetUrl("https://example.com/e/sf1", "example.com/e/"), null);
    assert.equal(Lib.matchTargetUrl("https://example.com/e/sf1", "example.com/e/", { minTokenLen: 3 }).token, "sf1");

    // Alias canonicalization to primary prefix (auto-enabled for lu.ma/, opt-out via aliasPrefixes: []).
    const detailed = Lib.matchTargetUrlDetailed("https://luma.com/sf1", "lu.ma/");
    assert.deepEqual(detailed, {
      token: "sf1",
      key: "lu.ma/sf1",
      url: "https://lu.ma/sf1",
      matchedPrefix: "luma.com/",
    });
    assert.equal(Lib.matchTargetUrl("https://luma.com/sf1", "lu.ma/", { aliasPrefixes: [] }), null);
    assert.deepEqual(
      Lib.extractTargetUrlsFromText("Drop https://lu.ma/sf1 and https://luma.com/sf1 and https://luma.com/ny2", "lu.ma/"),
      [
        { token: "sf1", key: "lu.ma/sf1", url: "https://lu.ma/sf1", matchedPrefix: "lu.ma/" },
        { token: "ny2", key: "lu.ma/ny2", url: "https://lu.ma/ny2", matchedPrefix: "luma.com/" },
      ]
    );
  });

  it("rejects traversal, dot-segments, encoded slashes/dots, backslashes, userinfo, ports, local TLDs, and redirectors", () => {
    for (const badPrefix of [
      "app.localhost/join/",
      "printer.local/join/",
      "corp.internal/join/",
      "1.1.in-addr.arpa/join/",
      "router.home.arpa/join/",
      "google.com/url",
      "https://www.google.com/url?q=",
      "l.facebook.com/l.php?u=",
      "youtube.com/redirect",
      "safelinks.protection.outlook.com/",
      "nam10.safelinks.protection.outlook.com/",
      "example.com/a%2fb/",
      "example.com/a\\b/",
      "example.com/../join/",
      "example.com/./join/",
    ]) {
      assert.equal(Lib.normalizeTargetPrefix(badPrefix), "", badPrefix);
    }
    assert.equal(Lib.isShortLink("https://google.com/url?q=https://example.com"), true);
    assert.equal(Lib.isShortLink("https://l.facebook.com/l.php?u=x"), true);
    assert.equal(Lib.isShortLink("https://youtube.com/redirect?q=x"), true);
    assert.equal(Lib.isShortLink("https://nam11.safelinks.protection.outlook.com/?url=x"), true);
    assert.equal(Lib.isShortLink("https://docs.google.com/forms/d/e/"), false);

    for (const badUrl of [
      "https://claude.ai/referral/./AbCd1234",
      "https://claude.ai/referral/AbCd..12",
      "https://claude.ai/referral/AbCd%2e12",
      "https://claude.ai/referral/AbCd%2f12",
      "https://claude.ai/referral/AbCd%5c12",
      "https://claude.ai/referral/AbCd\\12",
      "https://user:pass@claude.ai/referral/AbCd1234",
      "https://@claude.ai/referral/AbCd1234",
      "https://claude.ai:443/referral/AbCd1234",
      "https://claude.ai/referral/AbCd\u202E1234",
      "https://claude.ai/referral/AbCd\u200B1234",
      "https://claude.ai/referral/AbCd\u00A01234",
      "https://claude.ai/referral/AbCd\uD83D1234",
    ]) {
      assert.equal(Lib.matchTargetUrl(badUrl, "claude.ai/referral/"), null, badUrl);
    }
  });

  it("strips all extra query params unconditionally and caps extracted matches at 50", () => {
    const raw =
      "https://example.com/e/AbCd1234?utm_source=tw&utm=1&fbclid=1&auth=%20//evil.com&code=vbscript:evil&sig=good1&exp=ok1&redirect=https://evil.com&s=20&t=99";
    assert.deepEqual(Lib.matchTargetUrl(raw, "example.com/e/"), {
      token: "AbCd1234",
      key: "example.com/e/AbCd1234",
      url: "https://example.com/e/AbCd1234",
    });

    assert.equal(
      Lib.matchTargetUrl("https://claude.ai/referral/AbC12345?u=a%2Fb", "claude.ai/referral/").token,
      "AbC12345"
    );
    assert.equal(Lib.matchTargetUrl("https://claude.ai/referral/..%2Fadmin", "claude.ai/referral/"), null);
    assert.equal(Lib.matchTargetUrl("https://claude.ai/referral/abc%2Fdef", "claude.ai/referral/"), null);

    // Caps extracted matches at 50 per text block.
    const block = Array.from({ length: 75 }, (_, i) => `https://claude.ai/referral/Code${i}Ab`).join(" ");
    assert.equal(Lib.extractTargetUrlsFromText(block, "claude.ai/referral/").length, 50);
  });

  it("handles 25KB adversarial ReDoS inputs in under 50ms", () => {
    const inputs = [
      `https://e.com/r?code=${"!".repeat(25000)}a`,
      `https://claude.ai/referral/${"a/".repeat(12500)}`,
      `${"claude.ai/referral/".repeat(1300)}AbCd1234`,
      `https://docs.google.com/forms/d/e/${"a".repeat(25000)}/viewform`,
    ];
    for (const input of inputs) {
      const start = performance.now();
      Lib.matchTargetUrl(input, "docs.google.com/forms/d/e/");
      Lib.extractTargetUrlsFromText(input, "claude.ai/referral/");
      Lib.extractTargetUrlsFromText(input, "e.com/r?code=");
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 50, `took ${elapsed.toFixed(1)}ms`);
    }
  });
});

describe("v1.2 queryFilter and hardened search URL checks", () => {
  it("validates allowed syntax and rejects dangerous/malformed operators", () => {
    assert.deepEqual(Lib.validateQueryFilter(""), { ok: true, value: "", error: "" });
    assert.deepEqual(
      Lib.validateQueryFilter('  (Paris OR SF)  "demo day" #ai $AAPL from:@Host -from:Spam lang:EN  '),
      {
        ok: true,
        value: '(Paris OR SF) "demo day" #ai $AAPL from:host -from:spam lang:en',
        error: "",
      }
    );
    assert.equal(Lib.validateQueryFilter("(Paris OR SF) (AI OR ML)").ok, true);
    assert.equal(Lib.validateQueryFilter("14:30 beta").ok, true);
    assert.equal(Lib.validateQueryFilter("a or b").ok, true);
    assert.equal(Lib.normalizeQueryFilter("  AI   macOS "), "AI macOS");
    assert.equal(Lib.normalizeQueryFilter("since:2025-01-01"), "");

    for (const [op, raw] of [
      ["to", "to:@bob"],
      ["filter", "filter:links"],
      ["min_faves", "min_faves:5"],
      ["min_retweets", "min_retweets:2"],
      ["min_replies", "min_replies:1"],
      ["unknownop", "unknownop:foo"],
    ]) {
      assert.deepEqual(Lib.validateQueryFilter(raw), {
        ok: false,
        value: "",
        error: `Unsupported operator '${op}:'.`,
      });
    }

    for (const bad of [
      "a".repeat(201),
      "t1 t2 t3 t4 t5 t6 t7 t8 t9 t10 t11 t12 t13",
      "AI\u202Ebeta",
      "AI\u200Bbeta",
      "AI\nbeta",
      '"unbalanced',
      "(Paris OR SF",
      "Paris OR SF)",
      "((Paris OR SF))",
      "(a OR (b OR c))",
      "()",
      "OR Paris",
      "Paris OR",
      "since:2026-01-01",
      "until:2026-12-31",
      "since_time:123",
      "until_time:123",
      "since_id:123",
      "max_id:123",
      "within_time:1d",
      "url:evil.com",
      "domain:evil.com",
      "site:evil.com",
      "near:Paris",
      "within:10km",
      "geocode:1,2,3",
      "http://evil.com",
      "https://evil.com",
      "from:bad-handle!",
      "lang:english",
    ]) {
      assert.equal(Lib.validateQueryFilter(bad).ok, false, bad);
    }
  });

  it("builds byte-identical v1.1 URLs when empty, parenthesizes filters, and strictly locks isOwnSearchUrl", () => {
    assert.equal(
      Lib.buildSearchUrl("claude.ai/referral/"),
      "https://x.com/search?q=https%3A%2F%2Fclaude.ai%2Freferral%2F&src=typed_query&f=live"
    );
    assert.equal(
      Lib.buildSearchUrl("example.com/redeem?campaign=x&code="),
      "https://x.com/search?q=example.com%2Fredeem%3Fcampaign%3Dx%26code%3D&src=typed_query&f=live"
    );

    const filtered = Lib.buildSearchUrl("lu.ma/", "Paris OR SF", { aliasPrefixes: ["luma.com/"] });
    assert.equal(
      new URL(filtered).searchParams.get("q"),
      "(https://lu.ma/ OR https://luma.com/) (Paris OR SF)"
    );
    assert.ok(new URL(filtered).searchParams.get("q").length <= 480);
    assert.equal(Lib.isTargetSearchUrl(filtered, "lu.ma/", { aliasPrefixes: ["luma.com/"] }), true);
    assert.equal(Lib.isOwnSearchUrl(filtered, "lu.ma/", "Paris OR SF", { aliasPrefixes: ["luma.com/"] }), true);
    assert.equal(Lib.isOwnSearchUrl(filtered, "lu.ma/", "", { aliasPrefixes: ["luma.com/"] }), false);
    assert.equal(Lib.isOwnSearchUrl(filtered, "lu.ma/", "Paris OR SF"), true);
    assert.equal(Lib.isOwnSearchUrl(filtered, "lu.ma/", "Paris OR SF", { aliasPrefixes: [] }), false);

    const singleFiltered = Lib.buildSearchUrl("testflight.apple.com/join/", "AI");
    assert.equal(
      new URL(singleFiltered).searchParams.get("q"),
      "(https://testflight.apple.com/join/) (AI)"
    );

    // Rejects tampered protocols, ports, userinfo, negated prefixes/groups, PF/LF, duplicates, unknown params.
    const base = Lib.buildSearchUrl("claude.ai/referral/");
    for (const bad of [
      base.replace("https://", "http://"),
      "https://user:pass@x.com/search?q=https%3A%2F%2Fclaude.ai%2Freferral%2F&src=typed_query&f=live",
      "https://x.com:443/search?q=https%3A%2F%2Fclaude.ai%2Freferral%2F&src=typed_query&f=live",
      "https://x.com/search?q=-https%3A%2F%2Fclaude.ai%2Freferral%2F&src=typed_query&f=live",
      "https://x.com/search?q=-(https%3A%2F%2Fclaude.ai%2Freferral%2F)&src=typed_query&f=live",
      "https://x.com/search?q=-(foo%20OR%20https%3A%2F%2Fclaude.ai%2Freferral%2F)&src=typed_query&f=live",
      "https://x.com/search?q=evil.com%2Fclaude.ai%2Freferral%2F&src=typed_query&f=live",
      `${base}&pf=on`,
      `${base}&PF=1`,
      `${base}&lf=on`,
      `${base}&LF=1`,
      `${base}&extra=1`,
      `${base}&f=top`,
      `${base}&q=https%3A%2F%2Fclaude.ai%2Freferral%2F`,
    ]) {
      assert.equal(Lib.isOwnSearchUrl(bad, "claude.ai/referral/"), false, bad);
    }
    assert.equal(
      Lib.isTargetSearchUrl("https://x.com/search?q=-https%3A%2F%2Fclaude.ai%2Freferral%2F&f=live", "claude.ai/referral/"),
      false
    );
    assert.equal(
      Lib.isTargetSearchUrl("https://x.com/search?q=-(https%3A%2F%2Fclaude.ai%2Freferral%2F)&f=live", "claude.ai/referral/"),
      false
    );
    assert.equal(
      Lib.isTargetSearchUrl("https://x.com/search?q=-(foo%20OR%20https%3A%2F%2Fclaude.ai%2Freferral%2F)&f=live", "claude.ai/referral/"),
      false
    );
    assert.equal(
      Lib.isTargetSearchUrl("https://x.com/search?q=evil.com%2Fclaude.ai%2Freferral%2F&f=live", "claude.ai/referral/"),
      false
    );
    assert.equal(
      Lib.isLatestSearchUrl(filtered, "lu.ma/", { aliasPrefixes: ["luma.com/"] }),
      true
    );
    const lumaTop = "https://x.com/search?q=https%3A%2F%2Fluma.com%2F&src=typed_query";
    assert.equal(Lib.isLatestSearchUrl(lumaTop, "lu.ma/", { aliasPrefixes: ["luma.com/"] }), false);
    assert.equal(
      new URL(Lib.ensureLatestSearchUrl(lumaTop, "lu.ma/", "Paris", { aliasPrefixes: ["luma.com/"] })).searchParams.get("f"),
      "live"
    );
  });
});

describe("v1.2 snippets, text filter, isSafeHttpsUrl, and 13-locale helpers", () => {
  it("sanitizes snippets including ZWJ, bidi, controls, combining marks, entities, URLs, and code-point truncation", () => {
    const dirty = "A\u200DB\u202E\u200B\uFEFF\u00AD\u034F\u061C\u0000\nhello\te\u0301\u0302\u0303\u0304 &amp; &lt;b&gt; &amp;lt; https://t.co/abc123 lu.ma/sf1 🎉";
    const clean = Lib.sanitizeSnippet(dirty, {
      maxLen: 140,
      decodeEntities: true,
      stripUrls: true,
      stripTargetUrls: ["lu.ma/sf1"],
    });
    assert.equal(clean, "AB hello e\u0301\u0302 & <b> &lt; 🎉");
    assert.equal(Lib.sanitizeSnippet("hi(t.co/abc123)"), "hi()");

    const truncated = Lib.sanitizeSnippet("🚀".repeat(20), { maxLen: 10 });
    assert.equal(Array.from(truncated).length, 10);
    assert.equal(truncated.endsWith("…"), true);

    const wordCut = Lib.sanitizeSnippet("super awesome testflight camera beta link dropping right now", { maxLen: 26 });
    assert.equal(wordCut.endsWith("…"), true);
    assert.ok(Array.from(wordCut).length <= 26);
  });

  it("supports comma-as-OR, accent-insensitive matching, AST fail-closed evaluation, recheckOnly, and -lang:xx", () => {
    assert.deepEqual(Lib.validateQueryFilter("Paris, SF, AI"), {
      ok: true,
      value: "Paris OR SF OR AI",
      error: "",
    });
    assert.deepEqual(Lib.validateQueryFilter("San Francisco, New York"), {
      ok: true,
      value: "San Francisco OR New York",
      error: "",
    });
    assert.deepEqual(Lib.validateQueryFilter("(Paris, SF) -crypto"), {
      ok: true,
      value: "(Paris OR SF) -crypto",
      error: "",
    });
    assert.deepEqual(Lib.validateQueryFilter('"Paris, France", SF'), {
      ok: true,
      value: '"Paris, France" OR SF',
      error: "",
    });
    for (const badComma of [", Paris", "Paris,", "Paris,, SF", "(Paris,)"]) {
      assert.equal(Lib.validateQueryFilter(badComma).ok, false, badComma);
    }
    assert.equal(Lib.matchesTextFilter({ text: "Demo day in San Francisco tonight" }, "San Francisco, New York"), true);
    assert.equal(Lib.matchesTextFilter({ text: "New York founders meetup" }, "San Francisco, New York"), true);
    assert.equal(Lib.matchesTextFilter({ text: "San Jose and New Orleans" }, "San Francisco, New York"), false);
    assert.equal(Lib.matchesTextFilter({ text: "meetup in SF tonight" }, "Paris, SF, AI"), true);
    assert.equal(Lib.matchesTextFilter({ text: "SF crypto drop" }, "(Paris, SF) -crypto"), false);

    // Accent-insensitive matching.
    assert.equal(Lib.matchesTextFilter({ text: "Meetup à Montréal ce soir" }, "Montreal"), true);
    assert.equal(Lib.matchesTextFilter({ text: "Montreal AI demo" }, "Montréal"), true);
    assert.equal(Lib.matchesTextFilter({ text: "Zürich founders" }, "Zurich"), true);

    // Word boundaries: >=4 chars word-start, <=3 chars exact/digit-friendly.
    assert.equal(Lib.matchesTextFilter({ text: "Parisian meetup" }, "paris"), true);
    assert.equal(Lib.matchesTextFilter({ text: "quick comparison" }, "paris"), false);
    assert.equal(Lib.matchesTextFilter({ text: "iOS18 beta" }, "ios"), true);
    assert.equal(Lib.matchesTextFilter({ text: "curious minds" }, "ios"), false);
    assert.equal(Lib.matchesTextFilter({ text: "mac14 app" }, "mac"), true);
    assert.equal(Lib.matchesTextFilter({ text: "macOS app" }, "mac"), false);
    assert.equal(Lib.matchesTextFilter({ text: "OpenAI drop" }, "ai"), false);

    // recheckOnly checks top-level from:/-from: and top-level excludes without re-serialization.
    assert.equal(
      Lib.matchesTextFilter({ author: "attacker", text: "url:scam" }, 'from:official -"url:scam"', { recheckOnly: true }),
      false
    );
    assert.equal(
      Lib.matchesTextFilter({ author: "official", text: "clean a)b" }, 'from:official -"a)b"', { recheckOnly: true }),
      false
    );
    assert.equal(
      Lib.matchesTextFilter({ author: "official", text: "completely unrelated" }, "from:official (Paris OR SF)", { recheckOnly: true }),
      true
    );

    // -lang:xx checks meta.lang and meta.langs array.
    assert.equal(Lib.matchesTextFilter({ text: "hello", lang: "fr" }, "-lang:fr"), false);
    assert.equal(Lib.matchesTextFilter({ text: "hello", langs: ["en-US", "fr"] }, "-lang:fr"), false);
    assert.equal(Lib.matchesTextFilter({ text: "hello", langs: ["en-US"] }, "-lang:fr"), true);
    assert.equal(Lib.matchesTextFilter({ text: "hello" }, "-lang:fr"), true);

    assert.equal("formatFilterForBluesky" in Lib, false);
    assert.equal("parseTextFilter" in Lib, false);
  });

  it("matches text filters with Unicode word boundaries and fail-closed invalid filters", () => {
    // OR-branch negations must not be hoisted to top-level excludes.
    assert.equal(
      Lib.matchesTextFilter({ author: "bot", text: "alpha launch" }, "(-spam OR alpha) (-from:bot OR alpha)"),
      true
    );
    assert.equal(
      Lib.matchesTextFilter({ author: "bot", text: "spam only" }, "(-spam OR alpha) (-from:bot OR alpha)"),
      false
    );

    assert.equal(
      Lib.matchesTextFilter({ author: "host", text: "New AI demo in Paris! https://lu.ma/sf1" }, 'AI -spam (Paris OR SF) from:@host'),
      true
    );
    // Short word boundary ("air" must not match "ai").
    assert.equal(
      Lib.matchesTextFilter({ author: "host", text: "Fresh air in Paris" }, "ai"),
      false
    );
    // Empty author or non-exact handle fails positive X from:.
    assert.equal(Lib.matchesTextFilter({ author: "", text: "AI meetup" }, "from:host"), false);
    assert.equal(Lib.matchesTextFilter({ author: "host2", text: "AI meetup" }, "from:host"), false);
    assert.equal(Lib.matchesTextFilter({ author: "host.bsky.social", text: "AI meetup" }, "from:host"), false);
    // Invalid non-empty filter fails CLOSED.
    assert.equal(Lib.validateQueryFilter("from:alice.bsky.social").ok, false);
    assert.equal(
      Lib.matchesTextFilter({ author: "bob.bsky.social", text: "AI meetup" }, "from:alice.bsky.social"),
      false
    );
    assert.equal(Lib.matchesTextFilter({ text: "hello" }, "since:2025-01-01"), false);
    // Exclusions override includes/OR.
    assert.equal(
      Lib.matchesTextFilter({ author: "host", text: "AI Paris spam" }, "AI -spam (Paris OR SF)"),
      false
    );
    // -test must not strip testflight.apple.com URLs.
    assert.equal(
      Lib.matchesTextFilter({ author: "dev", text: "Beta invite https://testflight.apple.com/join/AbCd1234" }, "-test"),
      true
    );
    // Negated term inside OR only negates its own branch.
    assert.equal(
      Lib.matchesTextFilter({ author: "dev", text: "beta spam" }, "(-spam OR beta)"),
      true
    );
  });

  it("validates isSafeHttpsUrl and canonical CONTROL_OR_INVISIBLE_RE strictly", () => {
    assert.equal(Lib.CONTROL_OR_INVISIBLE_RE instanceof RegExp, true);
    assert.equal(Lib.CONTROL_OR_INVISIBLE_RE.test("🚀"), false);
    for (const bad of ["\u00A0", "\u00AD", "\u034F", "\u2060", "\u202E", "\u200B", "\uD83D", "\uDE80"]) {
      assert.equal(Lib.CONTROL_OR_INVISIBLE_RE.test(bad), true, JSON.stringify(bad));
    }

    assert.equal(Lib.isSafeHttpsUrl("https://testflight.apple.com/join/AbCd1234"), true);
    for (const badUrl of [
      "http://testflight.apple.com/join/AbCd1234",
      "https://user:pass@example.com/",
      "https://example.com:443/",
      "https://localhost/",
      "https://printer.local/",
      "https://127.0.0.1/",
      "https://[::1]/",
      "https://2130706433/",
      "https://example.com/has space",
      "https://example.com/a\\b",
      "https://example.com/\u202Eabc",
      "https://example.com/\u00A0abc",
      "https://example.com/\uD83D",
      " https://example.com/",
      "https://example.com/" + "a".repeat(2050),
      "javascript:alert(1)",
    ]) {
      assert.equal(Lib.isSafeHttpsUrl(badUrl), false, badUrl);
    }
  });

  it("matches 13-locale show-new-posts, error, login-wall, and no-results labels", () => {
    for (const label of [
      "No results for foo",
      "Aucun résultat pour foo",
      "No hay resultados para foo",
      "Keine Ergebnisse für foo",
      "一致する結果はありません",
      "Geen resultaten voor foo",
    ]) {
      assert.equal(Lib.isXNoResultsText(label), true, label);
    }
    assert.equal(Lib.isXNoResultsText("Fresh invite https://claude.ai/referral/AbCd1234"), false);
    for (const label of [
      "Show 1,234 new posts",
      "Afficher 3 nouveaux posts",
      "Mostrar 5 posts nuevos",
      "Mostrar 4 publicações novas",
      "3 neue Posts anzeigen",
      "Mostra 2 nuovi post",
      "5件のポストを表示",
      "게시물 5개 보기",
      "显示 5 条帖子",
      "顯示 3 則新貼文",
      "عرض 4 منشورات جديدة",
      "Показать 5 новых постов",
      "3 yeni gönderi göster",
      "Toon 2 nieuwe posts",
    ]) {
      assert.equal(Lib.matchesShowNewPostsLabel(label), true, label);
    }

    for (const err of [
      "Something went wrong. Try reloading.",
      "Une erreur s’est produite.",
      "Algo salió mal. Intenta recargar.",
      "Algo deu errado. Tente recarregar.",
      "Etwas ist schiefgelaufen. Versuche, neu zu laden.",
      "Qualcosa è andato storto. Prova a ricaricare.",
      "問題が発生しました",
      "문제가 발생했습니다",
      "出错了",
      "حدث خطأ ما",
      "Что-то пошло не так",
      "Bir şeyler ters gitti",
      "Er is iets misgegaan. Probeer opnieuw te laden.",
    ]) {
      assert.equal(Lib.isXErrorText(err), true, err);
    }

    for (const wall of [
      "Sign in to X",
      "Log in to X",
      "Don't miss what's happening",
      "Connectez-vous à X",
      "Se connecter à X",
      "Ne manquez pas ce qui se passe",
    ]) {
      assert.equal(Lib.isXLoginWallText(wall), true, wall);
    }
    assert.equal(Lib.isXLoginWallText("Fresh beta: https://testflight.apple.com/join/AbCd1234"), false);
  });
});
