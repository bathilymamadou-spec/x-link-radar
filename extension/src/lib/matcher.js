(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.XLinkRadarLib = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const LUMA_RESERVED_TOKENS = new Set([
    "discover",
    "create",
    "signin",
    "pricing",
    "about",
    "help",
    "home",
    "events",
    "calendar",
    "explore",
    "user",
    "ios",
    "android",
    "blog",
    "terms",
    "privacy",
    "login",
    "signup",
    "pro",
    "api",
  ]);

  const PRESETS = Object.freeze([
    Object.freeze({
      id: "testflight",
      label: "TestFlight",
      prefix: "testflight.apple.com/join/",
      subtitle: "iOS & macOS betas",
      filterHint: "camera, AI, macOS",
    }),
    Object.freeze({
      id: "claude",
      label: "Claude Pass",
      prefix: "claude.ai/referral/",
      subtitle: "7-day Pro trials",
    }),
    Object.freeze({
      id: "luma",
      label: "Luma Events",
      prefix: "lu.ma/",
      aliases: Object.freeze(["luma.com/"]),
      subtitle: "Events & demos",
      filterHint: "Paris, SF, AI",
      minTokenLen: 3,
      reservedTokens: LUMA_RESERVED_TOKENS,
    }),
    Object.freeze({
      id: "forms",
      label: "Google Forms",
      prefix: "docs.google.com/forms/d/e/",
      subtitle: "Waitlists & signups",
      filterHint: "beta, study, grant",
      suffix: "/viewform",
      maxTokenLen: 256,
    }),
    Object.freeze({
      id: "partiful",
      label: "Partiful",
      prefix: "partiful.com/e/",
      subtitle: "RSVPs & meetups",
      filterHint: "NYC, from:@host",
    }),
  ]);

  const DEFAULT_TARGET_PREFIX = "testflight.apple.com/join/";
  const MIN_INTERVAL_SEC = 20;

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: false,
    targetPrefix: DEFAULT_TARGET_PREFIX,
    aliasPrefixes: Object.freeze([]),
    queryFilter: "",
    intervalSec: 25,
    maxAgeSec: 120,
    autoOpen: true,
    openInBackground: false,
    pauseAfterAutoOpen: false,
    soundEnabled: true,
    notificationsEnabled: true,
    ignoreQuoted: false,
    sources: Object.freeze({ x: true, bluesky: false }),
    savedRadars: Object.freeze([]),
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
    "api",
    "app",
    "faq",
    "help",
    "docs",
    "blog",
    "news",
    "home",
    "join",
    "team",
    "auth",
    "login",
    "logout",
    "admin",
    "null",
    "none",
    "true",
    "false",
    "undefined",
    "test",
    "demo",
    "beta",
  ]);

  const STOPWORDS_3 = new Set([
    "the",
    "for",
    "and",
    "new",
    "get",
    "app",
    "api",
    "faq",
    "pro",
    "all",
    "dev",
    "www",
    "org",
    "com",
    "net",
    "pdf",
    "jpg",
    "png",
    "zip",
    "use",
    "try",
    "see",
    "buy",
    "ios",
    "mac",
    "win",
    "web",
    "bot",
    "url",
    "ref",
    "doc",
    "git",
    "hub",
    "key",
    "src",
    "err",
    "tmp",
    "old",
    "now",
    "vip",
    "pay",
    "log",
    "run",
    "set",
    "add",
    "del",
    "via",
    "per",
    "etc",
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
    "l.facebook.com",
  ]);

  const TRACKING_PARAM_RE = /^utm(?:_[a-z0-9_]+)?$/i;
  const TRACKING_PARAMS = new Set([
    "fbclid",
    "gclid",
    "gbraid",
    "wbraid",
    "dclid",
    "msclkid",
    "yclid",
    "twclid",
    "mc_cid",
    "mc_eid",
    "igshid",
    "igsh",
    "ref",
    "ref_src",
    "ref_url",
    "si",
    "spm",
    "mkt_tok",
    "_hsenc",
    "_hsmi",
    "vero_id",
    "source",
    "via",
    "feature",
    "share",
  ]);

  const MEANINGFUL_QUERY_PARAMS = new Set([
    "sig",
    "signature",
    "pwd",
    "passcode",
    "tk",
    "token",
    "secret",
    "hmac",
    "exp",
    "expires",
    "auth",
    "ticket",
    "invite",
    "code",
  ]);

  const REDIRECT_PARAM_RE = /^(?:redirect|return|dest)/i;
  const REDIRECT_PARAMS = new Set([
    "next",
    "url",
    "goto",
    "continue",
    "dest",
    "target",
    "callback",
    "to",
    "r",
    "u",
    "link",
    "forward",
    "out",
  ]);

  const DANGEROUS_PARAM_VALUE_RE = /(?::\/\/|^\/\/|javascript:|data:)/i;
  const BLOCKED_HOST_SUFFIX_RE =
    /\.(?:localhost|local|internal|arpa|home\.arpa)$/i;
  const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;
  const CONTROL_OR_INVISIBLE_RE =
    /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200D\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD\u034F]/;
  const STRIP_INVISIBLE_RE =
    /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200D\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD\u034F]/g;

  const MAX_URL_LEN = 2048;
  const MAX_CANONICAL_URL_LEN = 1024;
  const MAX_TOKEN_LEN = 256;
  const MAX_EXTRACTED_MATCHES = 50;
  const MAX_QUERY_PARAMS = 8;
  const MAX_QUERY_PARAM_VAL_LEN = 256;
  const MAX_QUERY_PARAM_KEY_LEN = 64;
  const MAX_ALIASES = 4;
  const MAX_SEGMENTS = 6;
  const MAX_FILTER_LEN = 200;
  const MAX_FILTER_TOKENS = 12;
  const MAX_SEARCH_QUERY_LEN = 480;
  const MAX_SNIPPET_INPUT_LEN = 4000;

  const SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
  // Stops "evilclaude.ai/..." or "evil.com/claude.ai/..." from matching mid-URL.
  const LEFT_BOUNDARY = "(?<![A-Za-z0-9._/@=&?#%-])";
  const REPEATED_CHAR_RE = /^(.)\1+$/i;
  const TRAILING_PUNCT = ".,)]!?\"';:}`";

  const BLOCKED_FILTER_OPERATORS = new Set([
    "since",
    "until",
    "since_time",
    "until_time",
    "since_id",
    "max_id",
    "within_time",
    "url",
    "domain",
    "site",
    "near",
    "within",
    "geocode",
    "http",
    "https",
  ]);

  const SAFE_FILTER_FLAGS = new Set([
    "replies",
    "retweets",
    "nativeretweets",
    "quote",
    "links",
    "media",
    "images",
    "videos",
    "verified",
    "blue_verified",
    "news",
    "spaces",
  ]);

  const COUNT_OPERATORS = new Set([
    "min_faves",
    "min_retweets",
    "min_replies",
  ]);

  const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
  const LANG_RE = /^[a-z]{2,3}$/i;
  const ALLOWED_SEARCH_PARAMS = new Set(["q", "src", "f"]);
  const ALLOWED_SEARCH_SRC = new Set([
    "typed_query",
    "recent_search_click",
    "spelling_expansion_revert_click",
    "hashtag_click",
  ]);

  const HTML_ENTITIES = Object.freeze({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  });

  // 13-locale anchored live-pill patterns (EN, FR, ES, PT, DE, IT, JA, KO, ZH, AR, RU, TR, NL).
  const SHOW_NEW_POSTS_RES = [
    /^(?:Show|See)\s+(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s+(?:new\s+)?|new\s+)(?:post|posts|tweet|tweets|results?)\s*$/iu,
    /^(?:Afficher|Voir)\s+(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s+(?:nouveau(?:x)?\s+)?|(?:de\s+|les\s+)?nouveau(?:x)?\s+)(?:post|posts|tweet|tweets|r[ée]sultats?)\s*$/iu,
    /^(?:Mostrar|Ver)\s+(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s+(?:posts?|tweets?|publicaciones?|resultados?)(?:\s+nuev[oa]s?)?|nuev[oa]s?\s+(?:posts?|tweets?|publicaciones?|resultados?)|(?:posts?|tweets?|publicaciones?|resultados?)\s+nuev[oa]s?)\s*$/iu,
    /^(?:Mostrar|Ver)\s+(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s+(?:posts?|tweets?|publica[çc][õo]es|resultados?)(?:\s+nov[oa]s?)?|nov[oa]s?\s+(?:posts?|tweets?|publica[çc][õo]es|resultados?)|(?:posts?|tweets?|publica[çc][õo]es|resultados?)\s+nov[oa]s?)\s*$/iu,
    /^(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s+(?:neue[rn]?\s+)?|neue[rn]?\s+)(?:Posts?|Beitr[äa]ge|Tweets?|Ergebnisse)\s+(?:anzeigen|sehen)\s*$/iu,
    /^(?:Mostra|Vedi)\s+(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s+(?:nuov[oi]\s+)?|nuov[oi]\s+)(?:post|tweet|risultat[oi])\s*$/iu,
    /^(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s*件の(?:新しい)?|新しい)(?:ポスト|ツイート|結果)(?:を表示)?\s*$/u,
    /^(?:(?:새\s*(?:게시물|트윗)|(?:게시물|트윗)\s*\d+(?:[.,\s\u00a0\u202f]\d{3})*개|\d+(?:[.,\s\u00a0\u202f]\d{3})*개의?\s*(?:새\s*)?(?:게시물|트윗|결과))\s*(?:보기|표시)|\d+(?:[.,\s\u00a0\u202f]\d{3})*개의?\s*새\s*(?:게시물|트윗))\s*$/u,
    /^(?:显示|顯示|查看)\s*(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s*(?:条|則|个|個)?(?:新)?|新)(?:帖子|贴文|貼文|推文|结果|結果)\s*$/u,
    /^(?:عرض|إظهار|اظهار)\s+(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s+(?:منشور(?:ات)?|تغريد(?:ة|ات)|نتائ?ج)(?:\s+جديد(?:ة)?)?|(?:منشور(?:ات)?|تغريد(?:ة|ات)|نتائ?ج)\s+جديد(?:ة)?)\s*$/u,
    /^(?:Показать|Смотреть)\s+(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s+(?:нов(?:ых|ые|ый)\s+)?|нов(?:ых|ые|ый)\s+)(?:пост(?:а|ов|ы)?|твит(?:а|ов|ы)?|результат(?:а|ов|ы)?)\s*$/iu,
    /^(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s+(?:yeni\s+)?|yeni\s+)(?:gönderi|gonderi|tweet|sonu[çc])(?:yi|leri|ları|i|u)?\s+(?:göster|goster|gör|gor)\s*$/iu,
    /^(?:Toon|Bekijk)\s+(?:\d+(?:[.,\s\u00a0\u202f]\d{3})*\s+(?:nieuwe\s+)?|nieuwe\s+)(?:posts?|berichten|tweets?|resultaten)\s*$/iu,
  ];

  // 13-locale X error / rate-limit patterns.
  const X_ERROR_TEXT_RES = [
    /something went wrong\.?\s*try reloading|rate limit exceeded/i,
    /une erreur s['’]est produite|essayez de recharger|limite de taux d[ée]pass[ée]e|limite atteinte/i,
    /algo sali[óo] mal\.?\s*(?:intenta|prueba) recargar|l[íi]mite de (?:solicitudes|frecuencia|tasa) excedido/i,
    /algo deu errado\.?\s*tente recarregar|limite de (?:taxa|solicita[çc][õo]es) excedido/i,
    /etwas ist schiefgelaufen\.?\s*versuche,? neu zu laden|ratenlimit [üu]berschritten/i,
    /qualcosa [èe] andato storto\.?\s*prova a ricaricare|limite di frequenza superato/i,
    /問題が発生しました|再読み込みしてみてください|利用制限を超えました/,
    /문제가 발생했습니다|다시 로드해 보세요|요청 한도를 초과했습니다/,
    /出错了|出錯了|请尝试重新加载|請嘗試重新載入|超出速率限制/,
    /حدث خطأ ما|حاول إعادة التحميل|تم تجاوز حد الطلبات/,
    /что-то пошло не так|попробуйте перезагрузить|превышен лимит запросов/i,
    /bir şeyler ters gitti|yeniden yüklemeyi dene|(?:istek|hız) sınırı aşıldı/i,
    /er is iets misgegaan\.?\s*probeer opnieuw te laden|limiet overschreden/i,
  ];

  // 13-locale X login / sign-in wall patterns.
  const X_LOGIN_WALL_RES = [
    /sign in to x|log in to x|don['’]t miss what['’]s happening/i,
    /connectez-vous [àa] x|se connecter [àa] x|ne manquez pas ce qui se passe/i,
    /inici(?:a|ar) sesi[óo]n en x|no te pierdas lo que est[áa] pasando/i,
    /entrar no x|fa[çc]a login no x|n[ãa]o perca o que est[áa] acontecendo/i,
    /bei x anmelden|melde dich bei x an|verpasse nicht,? was gerade passiert/i,
    /accedi a x|non perderti ci[òo] che sta succedendo/i,
    /Xにログイン|今起きていることを見つけよう/,
    /X에 로그인|지금 일어나고 있는 일/,
    /登录\s*X|登入\s*X|别错过正在发生的事|別錯過正在發生的事/i,
    /تسجيل الدخول إلى X|سجّل الدخول إلى X|لا تفوّت ما يحدث/i,
    /вой(?:дите|ти) в x|не пропустите,? что происходит/i,
    /x['’]e giriş yap|olup bitenleri kaçırma/i,
    /log in bij x|inloggen bij x|mis niet wat er gebeurt/i,
  ];

  const TWEET_URL_RE =
    /^https:\/\/(?:x|twitter)\.com\/(?:([A-Za-z0-9_]{1,15})|i\/web)\/status\/(\d{1,20})$/;

  const SEARCH_HOSTS = new Set(["x.com", "twitter.com"]);

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function isShortenerOrRedirector(host, path = "/") {
    const h = String(host || "").toLowerCase().replace(/^www\./, "");
    if (LINK_SHORTENERS.has(h)) return true;
    if (
      h === "safelinks.protection.outlook.com" ||
      h.endsWith(".safelinks.protection.outlook.com")
    ) {
      return true;
    }
    const p = String(path || "/").toLowerCase();
    if (h === "google.com" && (p === "/url" || p.startsWith("/url/"))) return true;
    if (h === "youtube.com" && (p === "/redirect" || p.startsWith("/redirect/"))) {
      return true;
    }
    return false;
  }

  function isBlockedHost(host) {
    const h = String(host || "").toLowerCase();
    if (!h) return true;
    if (h === "localhost" || BLOCKED_HOST_SUFFIX_RE.test(h)) return true;
    return false;
  }

  function cleanTargetPrefix(raw) {
    if (typeof raw !== "string") return "";
    if (CONTROL_OR_INVISIBLE_RE.test(raw)) return "";
    const trimmed = raw
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/^www\./i, "");
    if (!trimmed || /\s/.test(trimmed)) return "";
    if (
      trimmed.includes("\\") ||
      ENCODED_TRAVERSAL_RE.test(trimmed) ||
      trimmed.includes("..")
    ) {
      return "";
    }

    const sepMatch = trimmed.match(/[/?#]/);
    const host = (sepMatch ? trimmed.slice(0, sepMatch.index) : trimmed).toLowerCase();
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host) || !/\.[a-z]{2,}$/i.test(host)) {
      return "";
    }
    if (isBlockedHost(host)) return "";

    let rest = sepMatch ? trimmed.slice(sepMatch.index) : "";
    rest = rest.split("#")[0];
    const pathOnly = rest.split("?")[0] || "/";
    if (isShortenerOrRedirector(host, pathOnly)) return "";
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
    const text = String(raw || "").trim().replace(/^https?:\/\//i, "");
    if (!text) return false;
    const sepMatch = text.match(/[/?#]/);
    const host = (sepMatch ? text.slice(0, sepMatch.index) : text)
      .replace(/^www\./i, "")
      .toLowerCase();
    const rest = sepMatch ? text.slice(sepMatch.index) : "/";
    const pathOnly = rest.split(/[?#]/)[0] || "/";
    return isShortenerOrRedirector(host, pathOnly);
  }

  function looksLikeCode(text) {
    return (
      /^[A-Za-z0-9_-]{4,256}$/.test(text) &&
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
      if (isBlockedHost(host)) return null;
      const path = url.pathname || "/";
      if (isShortenerOrRedirector(host, path)) return null;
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

  function getPresetByPrefix(prefix) {
    const normalized = normalizeTargetPrefix(prefix);
    if (!normalized) return null;
    for (const preset of PRESETS) {
      if (preset.prefix === normalized) return preset;
      if (Array.isArray(preset.aliases) && preset.aliases.includes(normalized)) {
        return preset;
      }
    }
    return null;
  }

  function normalizeAliases(rawList, primaryPrefix) {
    if (!Array.isArray(rawList) || rawList.length === 0) return [];
    const primary = parseTargetPrefix(primaryPrefix);
    if (!primary) return [];

    const out = [];
    const seen = new Set([primary.prefix]);
    for (const item of rawList) {
      if (out.length >= MAX_ALIASES) break;
      if (typeof item !== "string") continue;
      const parsed = parseTargetPrefix(item);
      if (!parsed) continue;
      if (Boolean(parsed.queryParam) !== Boolean(primary.queryParam)) continue;
      if (seen.has(parsed.prefix)) continue;
      seen.add(parsed.prefix);
      out.push(parsed.prefix);
    }
    return out;
  }

  function normalizeSuffix(rawSuffix) {
    if (typeof rawSuffix !== "string") return "";
    const trimmed = rawSuffix.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    if (
      CONTROL_OR_INVISIBLE_RE.test(trimmed) ||
      trimmed.includes("\\") ||
      trimmed.includes("..") ||
      ENCODED_TRAVERSAL_RE.test(trimmed) ||
      /[?#]/.test(trimmed)
    ) {
      return "";
    }
    return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  }

  function normalizeParamNameList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const out = [];
    const seen = new Set();
    for (const item of rawList) {
      if (typeof item !== "string") continue;
      const k = item.trim().toLowerCase();
      if (!k || k.length > MAX_QUERY_PARAM_KEY_LEN || CONTROL_OR_INVISIBLE_RE.test(k)) {
        continue;
      }
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(k);
    }
    return out;
  }

  function parseTargetSpec(target, opts = {}) {
    const primary = parseTargetPrefix(target);
    if (!primary) return null;

    const options = opts && typeof opts === "object" ? opts : {};
    const preset = getPresetByPrefix(primary.prefix);

    const aliasPrefixes = normalizeAliases(options.aliasPrefixes, primary.prefix);
    const prefixes = [primary.prefix, ...aliasPrefixes];
    const hosts = [];
    const hostSeen = new Set();
    for (const p of prefixes) {
      const parsed = parseTargetPrefix(p);
      if (parsed && !hostSeen.has(parsed.host)) {
        hostSeen.add(parsed.host);
        hosts.push(parsed.host);
      }
    }

    const rawMinToken =
      options.minTokenLen !== undefined
        ? Number(options.minTokenLen)
        : preset && Number.isFinite(preset.minTokenLen)
          ? preset.minTokenLen
          : 4;
    const minTokenLen = rawMinToken === 3 ? 3 : 4;

    const rawMaxToken =
      options.maxTokenLen !== undefined
        ? Number(options.maxTokenLen)
        : preset && Number.isFinite(preset.maxTokenLen)
          ? preset.maxTokenLen
          : MAX_TOKEN_LEN;
    const maxTokenLen = Math.max(
      minTokenLen,
      Math.min(MAX_TOKEN_LEN, Math.floor(Number.isFinite(rawMaxToken) ? rawMaxToken : MAX_TOKEN_LEN))
    );

    const rawMinSeg =
      options.minSegments !== undefined
        ? Number(options.minSegments)
        : preset && Number.isFinite(preset.minSegments)
          ? preset.minSegments
          : 1;
    const minSegments = Math.max(
      1,
      Math.min(MAX_SEGMENTS, Math.floor(Number.isFinite(rawMinSeg) ? rawMinSeg : 1))
    );

    const rawMaxSeg =
      options.maxSegments !== undefined
        ? Number(options.maxSegments)
        : preset && Number.isFinite(preset.maxSegments)
          ? preset.maxSegments
          : minSegments;
    const maxSegments = Math.max(
      minSegments,
      Math.min(MAX_SEGMENTS, Math.floor(Number.isFinite(rawMaxSeg) ? rawMaxSeg : minSegments))
    );

    const suffix =
      options.suffix !== undefined
        ? normalizeSuffix(options.suffix)
        : preset && preset.suffix
          ? normalizeSuffix(preset.suffix)
          : "";

    const reservedTokens = new Set();
    if (preset && preset.reservedTokens instanceof Set) {
      for (const tok of preset.reservedTokens) {
        if (typeof tok === "string" && tok) reservedTokens.add(tok.toLowerCase());
      }
    }
    if (options.reservedTokens instanceof Set || Array.isArray(options.reservedTokens)) {
      for (const tok of options.reservedTokens) {
        if (typeof tok === "string" && tok) reservedTokens.add(tok.toLowerCase());
      }
    }

    const keepParams = normalizeParamNameList(
      options.keepParams !== undefined
        ? options.keepParams
        : preset && preset.keepParams
    );
    const keyParams = normalizeParamNameList(
      options.keyParams !== undefined
        ? options.keyParams
        : preset && preset.keyParams
    );
    const stripAmbiguousParams =
      options.stripAmbiguousParams !== undefined
        ? Boolean(options.stripAmbiguousParams)
        : true;

    return {
      prefix: primary.prefix,
      canonicalPrefix: primary.prefix,
      host: primary.host,
      path: primary.path,
      queryParam: primary.queryParam,
      staticParams: primary.staticParams,
      prefixes,
      hosts,
      minTokenLen,
      maxTokenLen,
      minSegments,
      maxSegments,
      suffix,
      reservedTokens,
      keepParams,
      keyParams,
      stripAmbiguousParams,
    };
  }

  function textMentionsTargetHost(text, targetPrefix, opts = {}) {
    if (typeof text !== "string" || !text) return false;
    const spec = parseTargetSpec(targetPrefix, opts);
    if (!spec) return false;
    const lower = text.toLowerCase();
    return spec.hosts.some((h) => lower.includes(h));
  }

  function isValidSegment(seg, spec, isSingleSegment, isFirstSegment) {
    if (typeof seg !== "string" || !seg) return false;
    if (!SEGMENT_RE.test(seg)) return false;
    const lower = seg.toLowerCase();

    if (isSingleSegment) {
      if (seg.length < spec.minTokenLen || seg.length > spec.maxTokenLen) return false;
      if (REPEATED_CHAR_RE.test(seg)) return false;
      if (PLACEHOLDER_TOKENS.has(lower)) return false;
      if (seg.length === 3 && STOPWORDS_3.has(lower)) return false;
      if (spec.reservedTokens.has(lower)) return false;
      return true;
    }

    if (seg.length >= 3 && REPEATED_CHAR_RE.test(seg)) return false;
    if (isFirstSegment && spec.reservedTokens.has(lower)) return false;
    return true;
  }

  function isValidToken(token, spec) {
    if (typeof token !== "string" || !token) return false;
    const effective = spec || {
      minTokenLen: 4,
      maxTokenLen: MAX_TOKEN_LEN,
      minSegments: 1,
      maxSegments: 1,
      reservedTokens: new Set(),
    };
    const segments = token.split("/");
    if (segments.length < effective.minSegments || segments.length > effective.maxSegments) {
      return false;
    }
    if (token.length < effective.minTokenLen || token.length > effective.maxTokenLen) {
      return false;
    }
    if (segments.length === 1) {
      return isValidSegment(segments[0], effective, true, true);
    }
    if (REPEATED_CHAR_RE.test(token)) return false;
    let allPlaceholders = true;
    for (let i = 0; i < segments.length; i++) {
      if (!isValidSegment(segments[i], effective, false, i === 0)) return false;
      const lower = segments[i].toLowerCase();
      if (!PLACEHOLDER_TOKENS.has(lower) && !(segments[i].length === 3 && STOPWORDS_3.has(lower))) {
        allPlaceholders = false;
      }
    }
    return !allPlaceholders;
  }

  function isRedirectParamName(nameLower) {
    return REDIRECT_PARAMS.has(nameLower) || REDIRECT_PARAM_RE.test(nameLower);
  }

  function isTrackingParamName(nameLower) {
    return TRACKING_PARAM_RE.test(nameLower) || TRACKING_PARAMS.has(nameLower);
  }

  function isAllowedExtraParam(nameLower, val, spec, primaryParamLower, staticKeysLower) {
    if (!nameLower || nameLower.length > MAX_QUERY_PARAM_KEY_LEN) return false;
    if (typeof val !== "string" || val.length > MAX_QUERY_PARAM_VAL_LEN) return false;
    if (CONTROL_OR_INVISIBLE_RE.test(nameLower) || CONTROL_OR_INVISIBLE_RE.test(val)) {
      return false;
    }
    if (primaryParamLower && nameLower === primaryParamLower) return false;
    if (staticKeysLower.has(nameLower)) return false;
    if (isRedirectParamName(nameLower)) return false;
    if (DANGEROUS_PARAM_VALUE_RE.test(val)) return false;

    const explicitKeep = spec.keepParams.includes(nameLower);
    const inKeyParams = spec.keyParams.includes(nameLower);
    if (!explicitKeep && !inKeyParams) {
      if (isTrackingParamName(nameLower)) return false;
      if (spec.stripAmbiguousParams && (nameLower === "s" || nameLower === "t")) {
        return false;
      }
      if (!MEANINGFUL_QUERY_PARAMS.has(nameLower)) return false;
    } else if (spec.stripAmbiguousParams && nameLower === "s" && /^\d{1,3}$/.test(val)) {
      return false;
    }

    return true;
  }

  function collectExtraParams(searchParams, spec, primaryParamName, staticParams, reservedSlots) {
    const primaryLower = primaryParamName ? primaryParamName.toLowerCase() : "";
    const staticKeysLower = new Set(staticParams.map(([k]) => k.toLowerCase()));
    const kept = [];

    for (const [k, v] of searchParams.entries()) {
      const nameLower = k.toLowerCase();
      if (!isAllowedExtraParam(nameLower, v, spec, primaryLower, staticKeysLower)) {
        continue;
      }
      kept.push([k, v]);
    }

    kept.sort((a, b) => {
      if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
      if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
      return 0;
    });

    const maxExtra = Math.max(0, MAX_QUERY_PARAMS - reservedSlots);
    return kept.slice(0, maxExtra);
  }

  function formatQueryEntries(entries) {
    return entries
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
  }

  function buildKeyWithOptionalParams(baseKey, extraParams, spec) {
    if (!spec.keyParams.length || !extraParams.length) return baseKey;
    const keySet = new Set(spec.keyParams);
    const keyEntries = extraParams.filter(([k]) => keySet.has(k.toLowerCase()));
    if (!keyEntries.length) return baseKey;
    const sep = baseKey.includes("?") ? "&" : "?";
    return `${baseKey}${sep}${formatQueryEntries(keyEntries)}`;
  }

  // ---- queryFilter tokenizer / validator / text matcher ----

  function tokenizeQueryFilter(str) {
    const tokens = [];
    let i = 0;
    const len = str.length;

    while (i < len) {
      const ch = str[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === "(" || ch === ")") {
        tokens.push({ type: ch, raw: ch });
        i++;
        continue;
      }
      if (ch === '"' || (ch === "-" && str[i + 1] === '"')) {
        const negated = ch === "-";
        const start = negated ? i + 2 : i + 1;
        let end = start;
        while (end < len && str[end] !== '"') end++;
        if (end >= len) {
          return { ok: false, error: "Unbalanced quotation mark in filter." };
        }
        const inner = str.slice(start, end).trim();
        if (!inner) {
          return { ok: false, error: "Empty quoted phrase in filter." };
        }
        tokens.push({
          type: "phrase",
          negated,
          value: inner,
          raw: `${negated ? "-" : ""}"${inner}"`,
        });
        i = end + 1;
        continue;
      }

      let end = i;
      while (end < len && !/[\s()"]/.test(str[end])) end++;
      if (end < len && str[end] === '"') {
        return { ok: false, error: "Unexpected quotation mark in filter." };
      }
      tokens.push({ type: "word", raw: str.slice(i, end) });
      i = end;
    }

    return { ok: true, tokens };
  }

  function validateAndParseFilterTokens(raw) {
    if (raw === undefined || raw === null || raw === "") {
      return { ok: true, value: "", error: "", ast: null };
    }
    if (typeof raw !== "string") {
      return { ok: false, value: "", error: "Filter must be text.", ast: null };
    }
    if (CONTROL_OR_INVISIBLE_RE.test(raw)) {
      return {
        ok: false,
        value: "",
        error: "Filter contains unsupported control or invisible characters.",
        ast: null,
      };
    }

    const collapsed = raw.replace(/\s+/g, " ").trim();
    if (!collapsed) {
      return { ok: true, value: "", error: "", ast: null };
    }
    if (collapsed.length > MAX_FILTER_LEN) {
      return {
        ok: false,
        value: "",
        error: `Filter must be ${MAX_FILTER_LEN} characters or fewer.`,
        ast: null,
      };
    }

    const lexed = tokenizeQueryFilter(collapsed);
    if (!lexed.ok) {
      return { ok: false, value: "", error: lexed.error, ast: null };
    }

    let termCount = 0;
    const rawTokens = lexed.tokens;
    const normalizedItems = [];

    for (const tok of rawTokens) {
      if (tok.type === "(" || tok.type === ")") {
        normalizedItems.push({ kind: tok.type, raw: tok.raw });
        continue;
      }
      if (tok.type === "phrase") {
        termCount++;
        if (termCount > MAX_FILTER_TOKENS) {
          return {
            ok: false,
            value: "",
            error: `Filter must have ${MAX_FILTER_TOKENS} terms or fewer.`,
            ast: null,
          };
        }
        normalizedItems.push({
          kind: "phrase",
          negated: tok.negated,
          value: tok.value,
          raw: tok.raw,
        });
        continue;
      }

      const word = tok.raw;
      if (word === "OR") {
        normalizedItems.push({ kind: "OR", raw: "OR" });
        continue;
      }

      termCount++;
      if (termCount > MAX_FILTER_TOKENS) {
        return {
          ok: false,
          value: "",
          error: `Filter must have ${MAX_FILTER_TOKENS} terms or fewer.`,
          ast: null,
        };
      }

      if (word === "-") {
        return { ok: false, value: "", error: "Incomplete exclusion '-' in filter.", ast: null };
      }

      const negated = word.startsWith("-") && word.length > 1;
      const body = negated ? word.slice(1) : word;

      const opMatch = body.match(/^([A-Za-z_][A-Za-z0-9_]*):(.*)$/);
      if (opMatch) {
        const op = opMatch[1].toLowerCase();
        const arg = opMatch[2];
        if (BLOCKED_FILTER_OPERATORS.has(op)) {
          return {
            ok: false,
            value: "",
            error: `Operator '${op}:' is not allowed in filter.`,
            ast: null,
          };
        }
        if (op === "from" || op === "to") {
          const handle = arg.replace(/^@/, "");
          if (!HANDLE_RE.test(handle)) {
            return {
              ok: false,
              value: "",
              error: `Invalid handle for '${op}:'.`,
              ast: null,
            };
          }
          const lowerHandle = handle.toLowerCase();
          normalizedItems.push({
            kind: "op",
            op,
            negated,
            value: lowerHandle,
            raw: `${negated ? "-" : ""}${op}:${lowerHandle}`,
          });
          continue;
        }
        if (op === "lang") {
          if (!LANG_RE.test(arg)) {
            return {
              ok: false,
              value: "",
              error: "Invalid language code for 'lang:'.",
              ast: null,
            };
          }
          const lowerLang = arg.toLowerCase();
          normalizedItems.push({
            kind: "op",
            op: "lang",
            negated,
            value: lowerLang,
            raw: `${negated ? "-" : ""}lang:${lowerLang}`,
          });
          continue;
        }
        if (op === "filter") {
          const lowerFlag = arg.toLowerCase();
          if (!SAFE_FILTER_FLAGS.has(lowerFlag)) {
            return {
              ok: false,
              value: "",
              error: `Unsupported filter flag '${arg}'.`,
              ast: null,
            };
          }
          normalizedItems.push({
            kind: "op",
            op: "filter",
            negated,
            value: lowerFlag,
            raw: `${negated ? "-" : ""}filter:${lowerFlag}`,
          });
          continue;
        }
        if (COUNT_OPERATORS.has(op)) {
          if (negated || !/^\d{1,7}$/.test(arg)) {
            return {
              ok: false,
              value: "",
              error: `Invalid value for '${op}:'.`,
              ast: null,
            };
          }
          const num = Number(arg);
          if (!Number.isFinite(num) || num < 0 || num > 1000000) {
            return {
              ok: false,
              value: "",
              error: `Value for '${op}:' must be between 0 and 1000000.`,
              ast: null,
            };
          }
          normalizedItems.push({
            kind: "op",
            op,
            negated: false,
            value: num,
            raw: `${op}:${num}`,
          });
          continue;
        }
        return {
          ok: false,
          value: "",
          error: `Unsupported operator '${op}:'.`,
          ast: null,
        };
      }

      if (body.startsWith("@")) {
        const handle = body.slice(1);
        if (!HANDLE_RE.test(handle)) {
          return { ok: false, value: "", error: `Invalid mention '${body}'.`, ast: null };
        }
        normalizedItems.push({
          kind: "term",
          negated,
          value: `@${handle.toLowerCase()}`,
          raw: `${negated ? "-" : ""}@${handle.toLowerCase()}`,
        });
        continue;
      }

      if ((body.startsWith("#") || body.startsWith("$")) && body.length === 1) {
        return {
          ok: false,
          value: "",
          error: `Incomplete '${body}' token in filter.`,
          ast: null,
        };
      }

      normalizedItems.push({
        kind: "term",
        negated,
        value: body,
        raw: `${negated ? "-" : ""}${body}`,
      });
    }

    // Parse balanced parentheses and OR branches (non-recursive depth-safe parser).
    let pos = 0;

    function parseOrExpr(isNested) {
      const branches = [];
      let current = [];
      let sawOr = false;

      while (pos < normalizedItems.length) {
        const item = normalizedItems[pos];
        if (item.kind === ")") {
          if (!isNested) {
            return { ok: false, error: "Unbalanced ')' in filter." };
          }
          pos++;
          if (current.length === 0) {
            return {
              ok: false,
              error: sawOr ? "Dangling 'OR' in filter." : "Empty parentheses in filter.",
            };
          }
          branches.push(current);
          return {
            ok: true,
            node: branches.length === 1 ? { type: "and", items: branches[0] } : { type: "or", branches },
          };
        }

        if (item.kind === "OR") {
          if (current.length === 0) {
            return { ok: false, error: "Misplaced 'OR' in filter." };
          }
          sawOr = true;
          branches.push(current);
          current = [];
          pos++;
          continue;
        }

        if (item.kind === "(") {
          pos++;
          const sub = parseOrExpr(true);
          if (!sub.ok) return sub;
          current.push({ kind: "group", node: sub.node });
          continue;
        }

        current.push(item);
        pos++;
      }

      if (isNested) {
        return { ok: false, error: "Unbalanced '(' in filter." };
      }
      if (current.length === 0) {
        return { ok: false, error: "Dangling 'OR' in filter." };
      }
      branches.push(current);
      return {
        ok: true,
        node: branches.length === 1 ? { type: "and", items: branches[0] } : { type: "or", branches },
      };
    }

    const parsed = parseOrExpr(false);
    if (!parsed.ok) {
      return { ok: false, value: "", error: parsed.error, ast: null };
    }

    function formatNode(node) {
      if (node.type === "or") {
        return node.branches.map((branch) => branch.map(formatItem).join(" ")).join(" OR ");
      }
      return node.items.map(formatItem).join(" ");
    }

    function formatItem(item) {
      if (item.kind === "group") return `(${formatNode(item.node)})`;
      return item.raw;
    }

    return {
      ok: true,
      value: formatNode(parsed.node),
      error: "",
      ast: parsed.node,
    };
  }

  function validateQueryFilter(raw) {
    const res = validateAndParseFilterTokens(raw);
    return { ok: res.ok, value: res.value, error: res.error };
  }

  function normalizeQueryFilter(raw) {
    const res = validateAndParseFilterTokens(raw);
    return res.ok ? res.value : "";
  }

  function prefixToSearchTerm(pSpec) {
    return pSpec.queryParam ? pSpec.prefix : `https://${pSpec.prefix}`;
  }

  function buildSearchUrl(targetPrefix, queryFilter = "", opts = {}) {
    const spec =
      parseTargetSpec(targetPrefix, opts) || parseTargetSpec(DEFAULT_TARGET_PREFIX);
    const parsedPrefixes = spec.prefixes.map((p) => parseTargetPrefix(p)).filter(Boolean);
    const terms = parsedPrefixes.map(prefixToSearchTerm);
    const base = terms.length > 1 ? `(${terms.join(" OR ")})` : terms[0];

    const cleanFilter = normalizeQueryFilter(queryFilter);
    let q = base;
    if (cleanFilter) {
      const wrappedBase = terms.length > 1 ? base : `(${base})`;
      const combined = `${wrappedBase} (${cleanFilter})`;
      if (combined.length <= MAX_SEARCH_QUERY_LEN) {
        q = combined;
      }
    }
    if (q.length > MAX_SEARCH_QUERY_LEN) {
      q = terms[0];
    }

    const url = new URL("https://x.com/search");
    url.searchParams.set("q", q);
    url.searchParams.set("src", "typed_query");
    url.searchParams.set("f", "live");
    return url.toString();
  }

  function queryMentionsPrefix(query, pSpec) {
    const lower = query.toLowerCase();
    const cleanPath = pSpec.path.replace(/\/+$/, "").toLowerCase();
    const hostPathTarget = `${pSpec.host}${pSpec.path !== "/" ? cleanPath : ""}`;
    const hostPathRe = new RegExp(
      `(?:^|[\\s("'])(?:https?:\\/\\/)?(?:www\\.)?${escapeRegex(hostPathTarget)}(?:$|[\\s"')/?&])`,
      "gi"
    );

    let matchedHostPath = false;
    let m;
    while ((m = hostPathRe.exec(lower)) !== null) {
      if (m.index > 0 && lower[m.index - 1] === "-") continue;
      // Reject negated groups like "-(https://prefix)".
      if (m[0].startsWith("(") && m.index > 0 && lower[m.index - 1] === "-") continue;
      matchedHostPath = true;
      break;
    }
    if (!matchedHostPath) return false;

    if (pSpec.queryParam) {
      const paramRe = new RegExp(
        `(?:^|[?&\\s])${escapeRegex(pSpec.queryParam.toLowerCase())}=`,
        "i"
      );
      if (!paramRe.test(lower)) return false;
    }
    return true;
  }

  function isTargetSearchUrl(urlStr, targetPrefix, opts = {}) {
    if (typeof urlStr !== "string" || !urlStr) return false;
    if (CONTROL_OR_INVISIBLE_RE.test(urlStr)) return false;
    const spec =
      parseTargetSpec(targetPrefix, opts) || parseTargetSpec(DEFAULT_TARGET_PREFIX);
    try {
      const parsed = new URL(urlStr);
      if (parsed.protocol !== "https:") return false;
      if (parsed.username || parsed.password || parsed.port) return false;
      const afterProto = urlStr.replace(/^https:\/\//i, "");
      const auth = afterProto.split(/[/?#]/)[0];
      if (auth.includes("@") || auth.includes(":")) return false;
      if (!SEARCH_HOSTS.has(parsed.hostname.toLowerCase())) return false;
      if (!/^\/search\/?$/.test(parsed.pathname)) return false;
      if (parsed.searchParams.getAll("q").length !== 1) return false;

      const query = parsed.searchParams.get("q") || "";
      return spec.prefixes.some((p) => {
        const pSpec = parseTargetPrefix(p);
        return pSpec ? queryMentionsPrefix(query, pSpec) : false;
      });
    } catch {
      return false;
    }
  }

  // Exactly the search this extension builds. Any website can link to a search with
  // extra operators (from:, until:, PF=1), so only this one may be picked automatically.
  function isOwnSearchUrl(urlStr, targetPrefix, queryFilter = "", opts = {}) {
    if (!isTargetSearchUrl(urlStr, targetPrefix, opts)) return false;
    const params = new URL(urlStr).searchParams;
    for (const key of params.keys()) {
      if (!ALLOWED_SEARCH_PARAMS.has(key)) return false;
    }
    if (params.getAll("q").length !== 1) return false;
    const fVals = params.getAll("f");
    if (fVals.length > 1 || (fVals.length === 1 && fVals[0] !== "live")) return false;
    const srcVals = params.getAll("src");
    if (srcVals.length > 1 || (srcVals.length === 1 && !ALLOWED_SEARCH_SRC.has(srcVals[0]))) {
      return false;
    }
    const expectedQ = new URL(buildSearchUrl(targetPrefix, queryFilter, opts)).searchParams.get("q");
    return params.get("q") === expectedQ;
  }

  function isLatestSearchUrl(urlStr, targetPrefix, opts = {}) {
    if (!isTargetSearchUrl(urlStr, targetPrefix, opts)) return false;
    try {
      return new URL(urlStr).searchParams.get("f") === "live";
    } catch {
      return false;
    }
  }

  function ensureLatestSearchUrl(urlStr, targetPrefix, queryFilter = "", opts = {}) {
    if (!isTargetSearchUrl(urlStr, targetPrefix, opts)) {
      return buildSearchUrl(targetPrefix, queryFilter, opts);
    }
    try {
      const parsed = new URL(urlStr);
      parsed.searchParams.set("f", "live");
      return parsed.toString();
    } catch {
      return buildSearchUrl(targetPrefix, queryFilter, opts);
    }
  }

  function normalizePathnameForCompare(pathname) {
    return (pathname || "/").replace(/\/+$/, "") || "/";
  }

  function matchSinglePrefix(cleaned, parsed, host, prefixSpec, spec) {
    if (host !== prefixSpec.host) return null;

    if (prefixSpec.queryParam) {
      if (
        normalizePathnameForCompare(parsed.pathname) !==
        normalizePathnameForCompare(prefixSpec.path)
      ) {
        return null;
      }
      for (const [k, v] of prefixSpec.staticParams) {
        const vals = parsed.searchParams.getAll(k);
        if (vals.length !== 1 || vals[0] !== v) return null;
      }
      const tokenVals = parsed.searchParams.getAll(prefixSpec.queryParam);
      if (tokenVals.length !== 1) return null;
      const token = tokenVals[0];
      if (!isValidToken(token, spec)) return null;

      const primaryBaseEntries = [
        ...spec.staticParams,
        [spec.queryParam, token],
      ];
      const extraParams = collectExtraParams(
        parsed.searchParams,
        spec,
        prefixSpec.queryParam,
        prefixSpec.staticParams,
        primaryBaseEntries.length
      );
      const baseKey = `${spec.host}${spec.path}?${formatQueryEntries(primaryBaseEntries)}`;
      const key = buildKeyWithOptionalParams(baseKey, extraParams, spec);
      const allUrlEntries = [...primaryBaseEntries, ...extraParams];
      const url = `https://${spec.host}${spec.path}?${formatQueryEntries(allUrlEntries)}`;
      if (url.length > MAX_CANONICAL_URL_LEN) return null;

      return { token, key, url, matchedPrefix: prefixSpec.prefix };
    }

    if (!parsed.pathname.startsWith(prefixSpec.path)) {
      return null;
    }
    let remainder = parsed.pathname.slice(prefixSpec.path.length);
    remainder = remainder.replace(/\/+$/, "");
    if (!remainder) return null;

    if (spec.suffix) {
      if (remainder.toLowerCase().endsWith(spec.suffix.toLowerCase())) {
        remainder = remainder.slice(0, remainder.length - spec.suffix.length);
        remainder = remainder.replace(/\/+$/, "");
      }
    }
    if (!remainder) return null;
    if (!isValidToken(remainder, spec)) return null;

    const extraParams = collectExtraParams(parsed.searchParams, spec, "", [], 0);
    const baseKey = `${spec.canonicalPrefix}${remainder}`;
    const key = buildKeyWithOptionalParams(baseKey, extraParams, spec);
    const canonicalPath = `${spec.canonicalPrefix}${remainder}${spec.suffix || ""}`;
    const url = extraParams.length
      ? `https://${canonicalPath}?${formatQueryEntries(extraParams)}`
      : `https://${canonicalPath}`;
    if (url.length > MAX_CANONICAL_URL_LEN) return null;

    return { token: remainder, key, url, matchedPrefix: prefixSpec.prefix };
  }

  function matchTargetUrlDetailed(rawUrl, targetPrefix = DEFAULT_TARGET_PREFIX, opts = {}) {
    if (typeof rawUrl !== "string") return null;
    const rawTrimmed = rawUrl.trim();
    if (!rawTrimmed || rawTrimmed.length > MAX_URL_LEN) return null;
    if (CONTROL_OR_INVISIBLE_RE.test(rawTrimmed)) return null;
    if (
      rawTrimmed.includes("\u2026") ||
      rawTrimmed.includes("...") ||
      rawTrimmed.includes("..") ||
      rawTrimmed.includes("\\") ||
      ENCODED_TRAVERSAL_RE.test(rawTrimmed)
    ) {
      return null;
    }

    const spec = parseTargetSpec(targetPrefix, opts);
    if (!spec) return null;

    let end = rawTrimmed.length;
    while (end > 0 && TRAILING_PUNCT.includes(rawTrimmed[end - 1])) end--;
    const cleaned = rawTrimmed.slice(0, end);
    if (!cleaned) return null;

    const protoMatch = cleaned.match(/^https?:\/\//i);
    if (!protoMatch) return null;
    const afterProto = cleaned.slice(protoMatch[0].length);
    const authority = afterProto.split(/[/?#]/)[0];
    if (!authority || authority.includes("@") || authority.includes(":")) {
      return null;
    }

    let parsed;
    try {
      parsed = new URL(cleaned);
    } catch {
      return null;
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password || parsed.port) return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (isBlockedHost(host)) return null;

    for (const p of spec.prefixes) {
      const pSpec = parseTargetPrefix(p);
      if (!pSpec) continue;
      const hit = matchSinglePrefix(cleaned, parsed, host, pSpec, spec);
      if (hit) return hit;
    }
    return null;
  }

  function matchTargetUrl(rawUrl, targetPrefix = DEFAULT_TARGET_PREFIX, opts = {}) {
    const detailed = matchTargetUrlDetailed(rawUrl, targetPrefix, opts);
    if (!detailed) return null;
    return {
      token: detailed.token,
      key: detailed.key,
      url: detailed.url,
    };
  }

  // "https://evil.com/x;claude.ai/referral/abc" is one link to evil.com.
  function isInsideAnotherUrl(text, index) {
    const before = text.slice(Math.max(0, index - MAX_URL_LEN), index);
    const token = before.split(/\s/).pop();
    return /:\/\/|[a-z0-9-]\.[a-z]{2,}[/?#:]/i.test(token);
  }

  function extractTargetUrlsFromText(text, targetPrefix = DEFAULT_TARGET_PREFIX, opts = {}) {
    if (typeof text !== "string" || !text) return [];
    const spec = parseTargetSpec(targetPrefix, opts);
    if (!spec) return [];

    const results = [];
    const seen = new Set();

    for (const p of spec.prefixes) {
      if (results.length >= MAX_EXTRACTED_MATCHES) break;
      const pSpec = parseTargetPrefix(p);
      if (!pSpec) continue;

      let pattern;
      if (pSpec.queryParam) {
        const cleanPath = pSpec.path.replace(/\/+$/, "");
        pattern = new RegExp(
          `${LEFT_BOUNDARY}(?:https?:\\/\\/)?(?:www\\.)?${escapeRegex(pSpec.host)}(?:${escapeRegex(cleanPath)}\\/?)?\\?[^\\s"'<>)]{0,${MAX_URL_LEN}}`,
          "gi"
        );
      } else {
        pattern = new RegExp(
          `${LEFT_BOUNDARY}(?:https?:\\/\\/)?(?:www\\.)?${escapeRegex(pSpec.prefix)}[A-Za-z0-9._~:/?#@!$&*+=%;\\\\\\-\\u2026\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F\\u061C\\u200B-\\u200D\\u200E\\u200F\\u202A-\\u202E\\u2060\\u2066-\\u2069\\uFEFF\\u00AD\\u034F]{1,${MAX_URL_LEN}}`,
          "gi"
        );
      }

      let match;
      while ((match = pattern.exec(text)) !== null) {
        if (results.length >= MAX_EXTRACTED_MATCHES) break;
        if (isInsideAnotherUrl(text, match.index)) continue;
        const candidate = match[0];
        if (candidate.includes("\u2026") || candidate.includes("...")) continue;
        const withProto = /^https?:\/\//i.test(candidate)
          ? candidate
          : `https://${candidate}`;
        const parsed = matchTargetUrlDetailed(withProto, targetPrefix, opts);
        if (!parsed || seen.has(parsed.key)) continue;
        seen.add(parsed.key);
        results.push(parsed);
      }
    }

    return results;
  }

  function decodeHtmlEntitiesOnce(str) {
    return str.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (full, ent) => {
      if (ent[0] === "#") {
        const code =
          ent[1] === "x" || ent[1] === "X"
            ? parseInt(ent.slice(2), 16)
            : parseInt(ent.slice(1), 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
        if (code >= 0xd800 && code <= 0xdfff) return "";
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      const mapped = HTML_ENTITIES[ent.toLowerCase()];
      return mapped !== undefined ? mapped : full;
    });
  }

  function stripUrlsFromText(text, stripTargetUrls) {
    let out = text;
    if (Array.isArray(stripTargetUrls)) {
      const cap = Math.min(stripTargetUrls.length, MAX_EXTRACTED_MATCHES);
      for (let i = 0; i < cap; i++) {
        const target = stripTargetUrls[i];
        if (typeof target !== "string" || !target) continue;
        const re = new RegExp(escapeRegex(target), "gi");
        out = out.replace(re, " ");
      }
    }
    out = out.replace(/(?:https?:\/\/|www\.)[^\s"'<>]+/gi, " ");
    out = out.replace(/(?:^|[\s(])t\.co\/[A-Za-z0-9]+/gi, " ");
    return out;
  }

  function sanitizeSnippet(raw, opts = {}) {
    if (typeof raw !== "string" || !raw) return "";
    const options = opts && typeof opts === "object" ? opts : {};
    const maxLen =
      options.maxLen !== undefined && Number.isFinite(Number(options.maxLen))
        ? Math.max(0, Math.floor(Number(options.maxLen)))
        : 140;
    const decodeEntities = Boolean(options.decodeEntities);
    const stripUrls = options.stripUrls !== undefined ? Boolean(options.stripUrls) : true;
    const stripTargetUrls = options.stripTargetUrls;

    if (maxLen === 0) return "";

    let text = raw.slice(0, MAX_SNIPPET_INPUT_LEN);
    if (decodeEntities) {
      text = decodeHtmlEntitiesOnce(text);
    }

    // Turn line breaks, tabs, and special spaces into regular spaces before stripping controls.
    text = text.replace(/[\r\n\t\u00A0\u2028\u2029]+/g, " ");
    text = text.replace(STRIP_INVISIBLE_RE, "");
    text = text.replace(/(\p{M}{2})\p{M}+/gu, "$1");

    if (stripUrls) {
      text = stripUrlsFromText(text, stripTargetUrls);
    }

    text = text.replace(/\s+/g, " ").trim();
    if (!text) return "";

    const codePoints = Array.from(text);
    if (codePoints.length <= maxLen) return text;
    if (maxLen === 1) return "\u2026";

    const budget = maxLen - 1;
    let sliced = codePoints.slice(0, budget).join("");
    const wordFloor = Math.floor(maxLen * 0.6);
    const slicedPointsLen = Array.from(sliced).length;
    if (slicedPointsLen >= wordFloor) {
      const lastSpace = sliced.lastIndexOf(" ");
      if (lastSpace > 0 && Array.from(sliced.slice(0, lastSpace)).length >= wordFloor) {
        sliced = sliced.slice(0, lastSpace);
      }
    }
    return `${sliced.trimEnd()}\u2026`;
  }

  function parseTextFilter(queryFilter) {
    const empty = {
      includeTerms: [],
      excludeTerms: [],
      orGroups: [],
      fromHandles: [],
      excludeHandles: [],
      filterFlags: [],
      lang: null,
      excludeLangs: [],
    };
    const res = validateAndParseFilterTokens(queryFilter);
    if (!res.ok || !res.ast) return empty;

    function visit(node, inOr) {
      if (!node) return;
      if (node.type === "or") {
        const flatBranches = [];
        let allTerms = true;
        for (const branch of node.branches) {
          if (branch.length === 1 && (branch[0].kind === "term" || branch[0].kind === "phrase")) {
            flatBranches.push(
              branch[0].negated ? `-${branch[0].value.toLowerCase()}` : branch[0].value.toLowerCase()
            );
          } else {
            allTerms = false;
            flatBranches.push(
              branch
                .map((it) => (it.kind === "group" ? "" : it.raw.toLowerCase()))
                .filter(Boolean)
                .join(" ")
            );
          }
          for (const it of branch) {
            if (it.kind === "group") {
              visit(it.node, true);
            } else if (it.negated && (it.kind === "term" || it.kind === "phrase")) {
              empty.excludeTerms.push(it.value.toLowerCase());
            } else if (it.kind === "op" && it.op === "from" && it.negated) {
              empty.excludeHandles.push(it.value);
            } else if (it.kind === "op" && it.op === "lang" && it.negated) {
              empty.excludeLangs.push(it.value);
            } else if (it.kind === "op" && it.op === "filter") {
              empty.filterFlags.push(it.negated ? `-${it.value}` : it.value);
            }
          }
        }
        if (allTerms || flatBranches.some(Boolean)) {
          empty.orGroups.push(flatBranches.filter(Boolean));
        }
        return;
      }

      for (const item of node.items) {
        if (item.kind === "group") {
          visit(item.node, inOr);
          continue;
        }
        if (item.kind === "phrase" || item.kind === "term") {
          const val = item.value.toLowerCase();
          if (item.negated) {
            empty.excludeTerms.push(val);
          } else if (!inOr) {
            empty.includeTerms.push(val);
          }
          continue;
        }
        if (item.kind === "op") {
          if (item.op === "from") {
            if (item.negated) {
              empty.excludeHandles.push(item.value);
            } else if (!inOr) {
              empty.fromHandles.push(item.value);
            }
          } else if (item.op === "lang") {
            if (item.negated) {
              empty.excludeLangs.push(item.value);
            } else if (!inOr && !empty.lang) {
              empty.lang = item.value;
            }
          } else if (item.op === "filter") {
            empty.filterFlags.push(item.negated ? `-${item.value}` : item.value);
          }
        }
      }
    }

    visit(res.ast, false);
    return empty;
  }

  function termMatchesText(term, textNoUrls, textWithUrls) {
    const needle = String(term || "").toLowerCase();
    if (!needle) return true;
    const haystack = needle.includes("/") || needle.includes(".") ? textWithUrls : textNoUrls;
    if (!needle.includes(" ") && needle.length <= 4 && /^[\p{L}\p{N}_]+$/u.test(needle)) {
      const re = new RegExp(
        `(?:^|[^\\p{L}\\p{N}_])${escapeRegex(needle)}(?=$|[^\\p{L}\\p{N}_])`,
        "iu"
      );
      return re.test(haystack);
    }
    return haystack.includes(needle);
  }

  function prepareMatchText(rawText) {
    if (typeof rawText !== "string" || !rawText) {
      return { noUrls: "", withUrls: "" };
    }
    let cleaned = rawText.slice(0, 25000);
    cleaned = cleaned.replace(/[\r\n\t\u00A0\u2028\u2029]+/g, " ");
    cleaned = cleaned.replace(STRIP_INVISIBLE_RE, "");
    cleaned = cleaned.replace(/(\p{M}{2})\p{M}+/gu, "$1");
    const withUrls = cleaned.replace(/\s+/g, " ").trim().toLowerCase();
    const noUrls = stripUrlsFromText(cleaned, []).replace(/\s+/g, " ").trim().toLowerCase();
    return { noUrls, withUrls };
  }

  function matchesTextFilter(meta, queryFilter) {
    const parsed = validateAndParseFilterTokens(queryFilter);
    if (!parsed.ok || !parsed.ast) return true;

    const m = meta && typeof meta === "object" ? meta : {};
    const author = String(m.author || "").replace(/^@/, "").trim().toLowerCase();
    const lang = typeof m.lang === "string" && m.lang.trim()
      ? m.lang.trim().toLowerCase().split("-")[0]
      : "";
    const text = prepareMatchText(m.text);

    function evalItem(item) {
      if (item.kind === "group") return evalNode(item.node);
      if (item.kind === "phrase" || item.kind === "term") {
        const hit = termMatchesText(item.value, text.noUrls, text.withUrls);
        return item.negated ? !hit : hit;
      }
      if (item.kind === "op") {
        if (item.op === "from") {
          if (item.negated) return !author || author !== item.value;
          return Boolean(author) && author === item.value;
        }
        if (item.op === "to") {
          return true;
        }
        if (item.op === "lang") {
          if (!lang) return true;
          return item.negated ? lang !== item.value : lang === item.value;
        }
        if (item.op === "filter") {
          if (item.value === "replies" && typeof m.isReply === "boolean") {
            return item.negated ? !m.isReply : m.isReply;
          }
          if (
            (item.value === "retweets" || item.value === "nativeretweets") &&
            typeof m.isRetweet === "boolean"
          ) {
            return item.negated ? !m.isRetweet : m.isRetweet;
          }
          if (item.value === "quote" && typeof m.isQuoted === "boolean") {
            return item.negated ? !m.isQuoted : m.isQuoted;
          }
          return true;
        }
        return true;
      }
      return true;
    }

    function evalNode(node) {
      if (node.type === "or") {
        return node.branches.some((branch) => branch.every(evalItem));
      }
      return node.items.every(evalItem);
    }

    return evalNode(parsed.ast);
  }

  function isSafeHttpsUrl(raw, maxLen = MAX_URL_LEN) {
    if (typeof raw !== "string" || !raw) return false;
    const limit = Number.isFinite(Number(maxLen)) ? Math.max(0, Number(maxLen)) : MAX_URL_LEN;
    if (raw.length > limit) return false;
    if (raw !== raw.trim()) return false;
    if (CONTROL_OR_INVISIBLE_RE.test(raw)) return false;
    const afterProto = raw.match(/^https:\/\//i);
    if (!afterProto) return false;
    const auth = raw.slice(afterProto[0].length).split(/[/?#]/)[0];
    if (!auth || auth.includes("@")) return false;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:") return false;
      if (parsed.username || parsed.password) return false;
      if (!parsed.hostname) return false;
      return true;
    } catch {
      return false;
    }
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
    if (!trimmed || trimmed.length > 80) return false;
    return SHOW_NEW_POSTS_RES.some((re) => re.test(trimmed));
  }

  function isXErrorText(text) {
    if (typeof text !== "string" || !text) return false;
    return X_ERROR_TEXT_RES.some((re) => re.test(text));
  }

  function isXLoginWallText(text) {
    if (typeof text !== "string" || !text) return false;
    return X_LOGIN_WALL_RES.some((re) => re.test(text));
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
    parseTargetSpec,
    getPresetByPrefix,
    normalizeAliases,
    textMentionsTargetHost,
    validateQueryFilter,
    normalizeQueryFilter,
    buildSearchUrl,
    isTargetSearchUrl,
    isOwnSearchUrl,
    isLatestSearchUrl,
    ensureLatestSearchUrl,
    matchTargetUrl,
    matchTargetUrlDetailed,
    extractTargetUrlsFromText,
    sanitizeSnippet,
    parseTextFilter,
    matchesTextFilter,
    isSafeHttpsUrl,
    sanitizeTweetUrl,
    isFresh,
    formatAge,
    formatCountdownShort,
    matchesShowNewPostsLabel,
    isXErrorText,
    isXLoginWallText,
    computeSafeIntervalSec,
    createSerialQueue,
    pruneSeenMap,
  };
});
