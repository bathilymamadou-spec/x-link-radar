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
      ["bit.ly/AbC1234", ""],
      ["claude.ai", ""],
    ]) {
      assert.equal(Lib.withoutCode(raw), expected, raw);
    }
  });

  it("recognises short links", () => {
    assert.equal(Lib.isShortLink("https://www.bit.ly/abc"), true);
    assert.equal(Lib.isShortLink("claude.ai/referral/"), false);
  });

  it("normalizes path, single-param, and multi-param prefixes and rejects invalid hosts", () => {
    assert.equal(Lib.normalizeTargetPrefix("https://www.Claude.ai/referral"), "claude.ai/referral/");
    assert.equal(Lib.normalizeTargetPrefix("discord.gg"), "discord.gg/");
    assert.equal(
      Lib.normalizeTargetPrefix("https://www.perplexity.ai/pro?referral_code="),
      "perplexity.ai/pro?referral_code="
    );
    assert.equal(Lib.normalizeTargetPrefix("example.com?code="), "example.com?code=");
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
      },
      {
        token: "MiXeDcAsE1",
        key: "claude.ai/referral/MiXeDcAsE1",
        url: "https://claude.ai/referral/MiXeDcAsE1",
      },
      {
        token: "UpPeRcAsE2",
        key: "claude.ai/referral/UpPeRcAsE2",
        url: "https://claude.ai/referral/UpPeRcAsE2",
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
  it("prunes seen maps into null-prototype objects keeping newest entries", () => {
    const map = { a: { ts: 100 }, b: { ts: 400 }, c: { ts: 200 }, d: { ts: 300 } };
    const pruned = Lib.pruneSeenMap(map, 2);
    assert.equal(Object.getPrototypeOf(pruned), null);
    assert.deepEqual(Object.keys(pruned).sort(), ["b", "d"]);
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
});
