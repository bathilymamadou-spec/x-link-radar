(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.XLinkRadarLib = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const LUMA_RESERVED_TOKENS = new Set([
    "discover", "create", "signin", "pricing", "about", "help", "home", "events",
    "calendar", "explore", "user", "ios", "android", "blog", "terms", "privacy",
    "login", "signup", "pro", "api", "settings", "account", "profile", "manage",
    "host", "event", "embed", "dashboard", "invite", "support", "careers", "legal", "status",
  ]);

  const PRESETS = Object.freeze([
    Object.freeze({ id: "claude", label: "Claude Pass", prefix: "claude.ai/referral/", subtitle: "7-day Pro trials" }),
    Object.freeze({ id: "testflight", label: "TestFlight", prefix: "testflight.apple.com/join/", subtitle: "iOS & macOS betas" }),
    Object.freeze({
      id: "luma",
      label: "Luma Events",
      prefix: "lu.ma/",
      aliases: Object.freeze(["luma.com/"]),
      subtitle: "Events & demos",
      minTokenLen: 3,
      reservedTokens: LUMA_RESERVED_TOKENS,
    }),
  ]);

  const DEFAULT_TARGET_PREFIX = "claude.ai/referral/";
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
  });

  const PLACEHOLDER_TOKENS = new Set([
    "example", "yourcode", "placeholder", "referral", "invite", "link", "code", "testcode",
    "abcdefgh", "username", "yourlink", "api", "faq", "help", "blog", "home", "auth",
    "login", "logout", "admin", "null", "none", "true", "false", "undefined", "test",
  ]);

  const GENERIC_PATH_WORDS = new Set([
    ...PLACEHOLDER_TOKENS, ...LUMA_RESERVED_TOKENS,
    "invites", "referrals", "join", "redeem", "contact", "download", "share", "claim",
    "start", "open", "docs", "team", "news", "app", "demo", "beta", "users", "pages",
    "page", "info", "more", "feed", "search", "watch", "play", "read", "list", "form",
    "forms", "survey", "waitlist",
  ]);

  const STOPWORDS_3 = new Set([
    "the", "for", "and", "new", "get", "app", "api", "faq", "pro", "all", "dev", "www",
    "org", "com", "net", "pdf", "jpg", "png", "zip", "use", "try", "see", "buy", "ios",
    "mac", "win", "web", "bot", "url", "ref", "doc", "git", "hub", "key", "src", "err",
    "tmp", "old", "now", "vip", "pay", "log", "run", "set", "add", "del", "via", "per", "etc",
  ]);

  const LINK_SHORTENERS = new Set([
    "t.co", "bit.ly", "tinyurl.com", "goo.gl", "is.gd", "ow.ly", "buff.ly", "cutt.ly",
    "rebrand.ly", "lnkd.in", "rb.gy", "t.ly", "shorturl.at", "tiny.cc", "dub.sh",
    "dlvr.it", "l.facebook.com", "forms.gle", "amzn.to", "youtu.be", "x.co", "luma.link",
  ]);

  const REDIRECT_PARAM_RE = /^(?:redirect|return|dest)/i;
  const REDIRECT_PARAMS = new Set([
    "next", "url", "goto", "continue", "dest", "target", "callback", "to", "r", "u", "link", "forward", "out",
  ]);
  const DANGEROUS_PARAM_VALUE_RE = /^\s*\/\/|(?:^|\s)[a-z][a-z0-9+.-]*:|:\/\//i;
  const BLOCKED_HOST_SUFFIX_RE = /\.(?:localhost|local|internal|arpa|home\.arpa)$/i;
  const IPV4_OR_INT_HOST_RE = /^\d+(?:\.\d+){0,3}$|^0x[0-9a-f]+$/i;
  const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;
  const DOT_SEGMENT_RE = /(?:^|\/)\.(?:\/|$)/;
  // C0/DEL/C1, NBSP, soft hyphen, CGJ, bidi marks/overrides/isolates, zero-width chars, BOM, lone surrogates.
  const CONTROL_OR_INVISIBLE_RE =
    /[\u0000-\u001F\u007F-\u00A0\u00AD\u034F\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const STRIP_INVISIBLE_RE = new RegExp(CONTROL_OR_INVISIBLE_RE.source, "g");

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
  const LEFT_BOUNDARY = "(?<![A-Za-z0-9._/@=&?#%-])";
  const REPEATED_CHAR_RE = /^(.)\1+$/i;
  const TRAILING_PUNCT = ".,)]!?\"';:}`";

  const BLOCKED_FILTER_OPERATORS = new Set([
    "since", "until", "since_time", "until_time", "since_id", "max_id", "within_time",
    "url", "domain", "site", "near", "within", "geocode", "http", "https",
  ]);
  const SAFE_FILTER_FLAGS = new Set([
    "replies", "retweets", "nativeretweets", "quote", "links", "media",
    "images", "videos", "verified", "blue_verified", "news", "spaces",
  ]);
  const COUNT_OPERATORS = new Set(["min_faves", "min_retweets", "min_replies"]);
  const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
  const LANG_RE = /^[a-z]{2,3}$/i;
  const ALLOWED_SEARCH_PARAMS = new Set(["q", "src", "f"]);
  const ALLOWED_SEARCH_SRC = new Set([
    "typed_query", "recent_search_click", "spelling_expansion_revert_click", "hashtag_click",
  ]);
  const SEARCH_HOSTS = new Set(["x.com", "twitter.com"]);
  const TWEET_URL_RE =
    /^https:\/\/(?:x|twitter)\.com\/(?:([A-Za-z0-9_]{1,15})|i\/web)\/status\/(\d{1,20})$/;
  const HTML_ENTITIES = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " });

  // 13-locale X UI patterns (EN, FR, ES, PT, DE, IT, JA, KO, ZH, AR, RU, TR, NL).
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
  const NO_RESULTS_RE =
    /(?:\bno results for\b|\baucun r[ée]sultat pour\b|\bno hay resultados para\b|\bnenhum resultado para\b|\bkeine ergebnisse f[üu]r\b|\bnessun risultato per\b|一致する結果はありません|검색\s*결과가\s*없습니다|没有找到|找不到相關結果|لا توجد نتائج لـ|ничего не найдено|sonu[çc] bulunamad[ıi]|geen resultaten voor)/i;

  const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const isRedirectParamName = (k) => REDIRECT_PARAMS.has(k) || REDIRECT_PARAM_RE.test(k);
  const isBlockedHost = (host) => {
    const h = String(host || "").toLowerCase();
    return !h || h === "localhost" || BLOCKED_HOST_SUFFIX_RE.test(h) || h.startsWith("[") || h.includes(":") || IPV4_OR_INT_HOST_RE.test(h);
  };
  function isShortenerOrRedirector(host, path = "/") {
    const h = String(host || "").toLowerCase().replace(/^www\./, "");
    if (LINK_SHORTENERS.has(h) || h === "safelinks.protection.outlook.com" || h.endsWith(".safelinks.protection.outlook.com")) {
      return true;
    }
    const p = String(path || "/").toLowerCase();
    return (h === "google.com" && (p === "/url" || p.startsWith("/url/"))) || (h === "youtube.com" && (p === "/redirect" || p.startsWith("/redirect/")));
  }

  function cleanTargetPrefix(raw) {
    if (typeof raw !== "string" || CONTROL_OR_INVISIBLE_RE.test(raw)) return "";
    const trimmed = raw.trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "");
    if (!trimmed || /\s/.test(trimmed) || trimmed.includes("\\") || ENCODED_TRAVERSAL_RE.test(trimmed) || trimmed.includes("..")) return "";
    const sepMatch = trimmed.match(/[/?#]/);
    const host = (sepMatch ? trimmed.slice(0, sepMatch.index) : trimmed).toLowerCase();
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host) || !/\.[a-z]{2,}$/i.test(host) || isBlockedHost(host)) return "";
    const rest = (sepMatch ? trimmed.slice(sepMatch.index) : "").split("#")[0];
    const qIdx = rest.indexOf("?");
    const pathOnly = (qIdx === -1 ? rest : rest.slice(0, qIdx)) || "/";
    if (DOT_SEGMENT_RE.test(pathOnly) || isShortenerOrRedirector(host, pathOnly)) return "";
    if (!rest) return host + "/";
    if (!rest.startsWith("/") && !rest.startsWith("?")) return "";
    const lowerPath = pathOnly.toLowerCase();
    return qIdx === -1 ? host + (lowerPath.endsWith("/") ? lowerPath : `${lowerPath}/`) : host + lowerPath + rest.slice(qIdx);
  }

  function parseTargetPrefix(raw) {
    const normalized = cleanTargetPrefix(raw);
    if (!normalized) return null;
    if (normalized.includes("?")) {
      let url;
      try { url = new URL(`https://${normalized}`); } catch { return null; }
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      const path = (url.pathname || "/").toLowerCase();
      if (isBlockedHost(host) || isShortenerOrRedirector(host, path)) return null;
      const staticParams = [];
      const emptyParams = [];
      for (const [k, v] of url.searchParams.entries()) {
        if (!k) continue;
        if (v === "") emptyParams.push(k);
        else {
          if (isRedirectParamName(k.toLowerCase()) || DANGEROUS_PARAM_VALUE_RE.test(v)) return null;
          staticParams.push([k, v]);
        }
      }
      const queryParam = emptyParams[emptyParams.length - 1] || "";
      if (!queryParam) return null;
      const qs = [...staticParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`), `${encodeURIComponent(queryParam)}=`].join("&");
      return { prefix: `${host}${path}?${qs}`, host, path, queryParam, staticParams };
    }
    const slashIdx = normalized.indexOf("/");
    const host = slashIdx === -1 ? normalized : normalized.slice(0, slashIdx);
    let path = slashIdx === -1 ? "/" : normalized.slice(slashIdx).toLowerCase();
    if (!path.endsWith("/")) path += "/";
    return { prefix: `${host}${path}`, host, path, queryParam: null, staticParams: [] };
  }

  const normalizeTargetPrefix = (raw) => {
    const parsed = parseTargetPrefix(raw);
    return parsed ? parsed.prefix : "";
  };

  function isShortLink(raw) {
    const text = String(raw || "").trim().replace(/^https?:\/\//i, "");
    if (!text) return false;
    const sep = text.match(/[/?#]/);
    const host = (sep ? text.slice(0, sep.index) : text).replace(/^www\./i, "").toLowerCase();
    const path = (sep ? text.slice(sep.index) : "/").split(/[?#]/)[0] || "/";
    return isShortenerOrRedirector(host, path);
  }

  function looksLikeCode(text, allowSlug) {
    if (!/^[A-Za-z0-9_-]{4,256}$/.test(text)) return false;
    if (/[A-Za-z].*\d|\d.*[A-Za-z]|[a-z][A-Z]/.test(text) || /^[A-Z]{6,}$/.test(text)) return true;
    if (!allowSlug || GENERIC_PATH_WORDS.has(text.toLowerCase())) return false;
    return /^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(text) || /^[a-z]{5,}$/.test(text);
  }

  function withoutCode(raw) {
    const text = String(raw).trim().split("#")[0];
    for (const candidate of [text, text.split("?")[0]]) {
      let part = candidate.replace(/\/viewform\/?$/i, "");
      const noProto = part.replace(/^https?:\/\//i, "");
      // Only strip trailing slash when a parent path segment exists (keeps "site.com/AbC1234/" rejected).
      if (part.endsWith("/") && noProto.slice(0, -1).split("/").length >= 3) part = part.slice(0, -1);
      const cut = Math.max(part.lastIndexOf("/"), part.lastIndexOf("="));
      if (cut >= 0 && looksLikeCode(part.slice(cut + 1), part[cut] !== "=")) {
        return normalizeTargetPrefix(part.slice(0, cut + 1));
      }
    }
    return "";
  }

  function getPresetByPrefix(prefix) {
    const norm = normalizeTargetPrefix(prefix);
    return norm ? PRESETS.find((p) => p.prefix === norm || (Array.isArray(p.aliases) && p.aliases.includes(norm))) || null : null;
  }

  function normalizeAliases(rawList, primaryPrefix) {
    if (!Array.isArray(rawList) || !rawList.length) return [];
    const primary = typeof primaryPrefix === "string" ? parseTargetPrefix(primaryPrefix) : primaryPrefix;
    if (!primary) return [];
    const out = [];
    const seen = new Set([primary.prefix]);
    for (const item of rawList) {
      if (out.length >= MAX_ALIASES) break;
      if (typeof item !== "string") continue;
      const p = parseTargetPrefix(item);
      if (p && Boolean(p.queryParam) === Boolean(primary.queryParam) && !seen.has(p.prefix)) {
        seen.add(p.prefix);
        out.push(p.prefix);
      }
    }
    return out;
  }

  function normalizeSuffix(raw) {
    if (typeof raw !== "string") return "";
    const t = raw.trim().replace(/\/+$/, "");
    if (!t || CONTROL_OR_INVISIBLE_RE.test(t) || t.includes("\\") || t.includes("..") || ENCODED_TRAVERSAL_RE.test(t) || /[?#]/.test(t)) return "";
    return t.startsWith("/") ? t : `/${t}`;
  }

  function normalizeParamNameList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const out = [];
    const seen = new Set();
    for (const item of rawList) {
      if (typeof item !== "string") continue;
      const k = item.trim().toLowerCase();
      if (k && k.length <= MAX_QUERY_PARAM_KEY_LEN && !CONTROL_OR_INVISIBLE_RE.test(k) && !seen.has(k)) {
        seen.add(k);
        out.push(k);
      }
    }
    return out;
  }

  function parseSpecInternal(target, opts) {
    const primary = parseTargetPrefix(target);
    if (!primary) return null;
    const o = opts && typeof opts === "object" ? opts : {};
    const preset = PRESETS.find((p) => p.prefix === primary.prefix || (Array.isArray(p.aliases) && p.aliases.includes(primary.prefix))) || null;
    const rawAliases = o.aliasPrefixes !== undefined ? o.aliasPrefixes : preset && preset.prefix === primary.prefix && Array.isArray(preset.aliases) ? preset.aliases : [];
    const parsedPrefixes = [primary];
    for (const a of normalizeAliases(rawAliases, primary)) {
      const p = parseTargetPrefix(a);
      if (p) parsedPrefixes.push(p);
    }
    const hosts = [...new Set(parsedPrefixes.map((p) => p.host))];
    const clampInt = (v, fb, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(Number.isFinite(Number(v)) ? Number(v) : fb)));
    const minTokenLen = (o.minTokenLen !== undefined ? Number(o.minTokenLen) : preset?.minTokenLen) === 3 ? 3 : 4;
    const maxTokenLen = clampInt(o.maxTokenLen !== undefined ? o.maxTokenLen : preset?.maxTokenLen, MAX_TOKEN_LEN, minTokenLen, MAX_TOKEN_LEN);
    const minSegments = clampInt(o.minSegments !== undefined ? o.minSegments : preset?.minSegments, 1, 1, MAX_SEGMENTS);
    const maxSegments = clampInt(o.maxSegments !== undefined ? o.maxSegments : preset?.maxSegments, minSegments, minSegments, MAX_SEGMENTS);
    const reservedTokens = new Set();
    for (const src of [preset?.reservedTokens, o.reservedTokens]) {
      if (src instanceof Set || Array.isArray(src)) {
        for (const t of src) if (typeof t === "string" && t) reservedTokens.add(t.toLowerCase());
      }
    }
    return {
      parsedPrefixes,
      spec: {
        prefix: primary.prefix,
        canonicalPrefix: primary.prefix,
        host: primary.host,
        path: primary.path,
        queryParam: primary.queryParam,
        staticParams: primary.staticParams,
        prefixes: parsedPrefixes.map((p) => p.prefix),
        hosts,
        minTokenLen,
        maxTokenLen,
        minSegments,
        maxSegments,
        suffix: normalizeSuffix(o.suffix !== undefined ? o.suffix : preset?.suffix),
        reservedTokens,
        keepParams: normalizeParamNameList(o.keepParams !== undefined ? o.keepParams : preset?.keepParams),
        keyParams: normalizeParamNameList(o.keyParams !== undefined ? o.keyParams : preset?.keyParams),
        stripAmbiguousParams: o.stripAmbiguousParams !== undefined ? Boolean(o.stripAmbiguousParams) : true,
      },
    };
  }

  const parseTargetSpec = (target, opts = {}) => parseSpecInternal(target, opts)?.spec || null;

  function textMentionsTargetHost(text, targetPrefix, opts = {}) {
    if (typeof text !== "string" || !text) return false;
    const spec = parseTargetSpec(targetPrefix, opts);
    if (!spec) return false;
    const lower = text.toLowerCase();
    return spec.hosts.some((h) => lower.includes(h));
  }

  function isValidSegment(seg, spec, isSingle, isFirst) {
    if (typeof seg !== "string" || !seg || !SEGMENT_RE.test(seg)) return false;
    const lower = seg.toLowerCase();
    if (isSingle) {
      return !(seg.length < spec.minTokenLen || seg.length > spec.maxTokenLen || REPEATED_CHAR_RE.test(seg) || PLACEHOLDER_TOKENS.has(lower) || (seg.length === 3 && STOPWORDS_3.has(lower)) || spec.reservedTokens.has(lower));
    }
    return !(seg.length >= 3 && REPEATED_CHAR_RE.test(seg)) && !(isFirst && spec.reservedTokens.has(lower));
  }

  function isValidToken(token, spec) {
    if (typeof token !== "string" || !token) return false;
    const segs = token.split("/");
    if (segs.length < spec.minSegments || segs.length > spec.maxSegments || token.length < spec.minTokenLen || token.length > spec.maxTokenLen) return false;
    if (segs.length === 1) return isValidSegment(segs[0], spec, true, true);
    if (REPEATED_CHAR_RE.test(token)) return false;
    let allPlaceholders = true;
    for (let i = 0; i < segs.length; i++) {
      if (!isValidSegment(segs[i], spec, false, i === 0)) return false;
      const lower = segs[i].toLowerCase();
      if (!PLACEHOLDER_TOKENS.has(lower) && !(segs[i].length === 3 && STOPWORDS_3.has(lower))) allPlaceholders = false;
    }
    return !allPlaceholders;
  }

  const formatQueryEntries = (entries) => entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");

  function collectExtraParams(searchParams, spec, primaryParamName, staticParams, reservedSlots) {
    if (!spec.keepParams.length && !spec.keyParams.length) return [];
    const primaryLower = primaryParamName ? primaryParamName.toLowerCase() : "";
    const staticKeys = new Set(staticParams.map(([k]) => k.toLowerCase()));
    const allowed = new Set([...spec.keepParams, ...spec.keyParams]);
    const kept = [];
    for (const [k, v] of searchParams.entries()) {
      const nl = k.toLowerCase();
      if (!allowed.has(nl) || nl.length > MAX_QUERY_PARAM_KEY_LEN || v.length > MAX_QUERY_PARAM_VAL_LEN) continue;
      if (CONTROL_OR_INVISIBLE_RE.test(nl) || CONTROL_OR_INVISIBLE_RE.test(v)) continue;
      if ((primaryLower && nl === primaryLower) || staticKeys.has(nl) || isRedirectParamName(nl) || DANGEROUS_PARAM_VALUE_RE.test(v)) continue;
      if (spec.stripAmbiguousParams && nl === "s" && /^\d{1,3}$/.test(v)) continue;
      kept.push([k, v]);
    }
    kept.sort((a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    return kept.slice(0, Math.max(0, MAX_QUERY_PARAMS - reservedSlots));
  }

  function buildKeyWithOptionalParams(baseKey, extraParams, spec) {
    if (!spec.keyParams.length || !extraParams.length) return baseKey;
    const keySet = new Set(spec.keyParams);
    const entries = extraParams.filter(([k]) => keySet.has(k.toLowerCase()));
    return entries.length ? `${baseKey}${baseKey.includes("?") ? "&" : "?"}${formatQueryEntries(entries)}` : baseKey;
  }

  // ---- Unified queryFilter parser / formatter / AST evaluator ----

  function parseFilter(raw) {
    const fail = (error) => ({ ok: false, value: "", error, ast: null });
    if (raw === undefined || raw === null || raw === "") return { ok: true, value: "", error: "", ast: null };
    if (typeof raw !== "string") return fail("Filter must be text.");
    if (CONTROL_OR_INVISIBLE_RE.test(raw)) return fail("Filter contains unsupported control or invisible characters.");
    const collapsed = raw.replace(/\s+/g, " ").trim();
    if (!collapsed) return { ok: true, value: "", error: "", ast: null };
    if (collapsed.length > MAX_FILTER_LEN) return fail(`Filter must be ${MAX_FILTER_LEN} characters or fewer.`);

    const items = [];
    let termCount = 0;
    const bump = () => ++termCount <= MAX_FILTER_TOKENS;

    for (let i = 0; i < collapsed.length; ) {
      const ch = collapsed[i];
      if (ch === " ") { i++; continue; }
      if (ch === "(" || ch === ")" || ch === ",") { items.push({ kind: ch, raw: ch }); i++; continue; }
      if (ch === '"' || (ch === "-" && collapsed[i + 1] === '"')) {
        const negated = ch === "-";
        const start = negated ? i + 2 : i + 1;
        let end = start;
        while (end < collapsed.length && collapsed[end] !== '"') end++;
        if (end >= collapsed.length) return fail("Unbalanced quotation mark in filter.");
        const inner = collapsed.slice(start, end).trim();
        if (!inner) return fail("Empty quoted phrase in filter.");
        if (!bump()) return fail(`Filter must have ${MAX_FILTER_TOKENS} terms or fewer.`);
        items.push({ kind: "phrase", negated, value: inner, raw: `${negated ? "-" : ""}"${inner}"` });
        i = end + 1;
        continue;
      }
      let end = i;
      while (end < collapsed.length && !/[ ()",]/.test(collapsed[end])) end++;
      if (end < collapsed.length && collapsed[end] === '"') return fail("Unexpected quotation mark in filter.");
      const word = collapsed.slice(i, end);
      i = end;
      if (word === "OR") { items.push({ kind: "OR", raw: "OR" }); continue; }
      if (!bump()) return fail(`Filter must have ${MAX_FILTER_TOKENS} terms or fewer.`);
      if (word === "-") return fail("Incomplete exclusion '-' in filter.");

      const negated = word.startsWith("-") && word.length > 1;
      const body = negated ? word.slice(1) : word;
      const opMatch = body.match(/^([A-Za-z_][A-Za-z0-9_]*):(.*)$/);
      if (opMatch) {
        const op = opMatch[1].toLowerCase();
        const arg = opMatch[2];
        if (BLOCKED_FILTER_OPERATORS.has(op)) return fail(`Operator '${op}:' is not allowed in filter.`);
        if (op === "from" || op === "to") {
          const h = arg.replace(/^@/, "");
          if (!HANDLE_RE.test(h)) return fail(`Invalid handle for '${op}:'.`);
          const lower = h.toLowerCase();
          items.push({ kind: "op", op, negated, value: lower, raw: `${negated ? "-" : ""}${op}:${lower}` });
        } else if (op === "lang") {
          if (!LANG_RE.test(arg)) return fail("Invalid language code for 'lang:'.");
          const lower = arg.toLowerCase();
          items.push({ kind: "op", op: "lang", negated, value: lower, raw: `${negated ? "-" : ""}lang:${lower}` });
        } else if (op === "filter") {
          const lower = arg.toLowerCase();
          if (!SAFE_FILTER_FLAGS.has(lower)) return fail(`Unsupported filter flag '${arg}'.`);
          items.push({ kind: "op", op: "filter", negated, value: lower, raw: `${negated ? "-" : ""}filter:${lower}` });
        } else if (COUNT_OPERATORS.has(op)) {
          const num = Number(arg);
          if (negated || !/^\d{1,7}$/.test(arg) || !Number.isFinite(num) || num < 0 || num > 1000000) {
            return fail(`Invalid value for '${op}:'.`);
          }
          items.push({ kind: "op", op, negated: false, value: num, raw: `${op}:${num}` });
        } else {
          return fail(`Unsupported operator '${op}:'.`);
        }
        continue;
      }
      if (body.startsWith("@")) {
        const h = body.slice(1);
        if (!HANDLE_RE.test(h)) return fail(`Invalid mention '${body}'.`);
        const lower = `@${h.toLowerCase()}`;
        items.push({ kind: "term", negated, value: lower, raw: `${negated ? "-" : ""}${lower}` });
        continue;
      }
      if ((body.startsWith("#") || body.startsWith("$")) && body.length === 1) {
        return fail(`Incomplete '${body}' token in filter.`);
      }
      items.push({ kind: "term", negated, value: body, raw: `${negated ? "-" : ""}${body}` });
    }

    // Precedence: unquoted comma-OR binds tighter than space-AND, which binds tighter than explicit OR.
    // "Paris, SF -crypto" -> "(Paris OR SF) -crypto"; "Paris, SF, AI" -> "Paris OR SF OR AI".
    let pos = 0;
    const unwrap = (list) => (list.length === 1 && list[0].kind === "group" ? list[0].node : { type: "and", items: list });
    const parseAtom = () => {
      const it = items[pos];
      if (!it || it.kind === ")" || it.kind === "OR" || it.kind === ",") return null;
      pos++;
      if (it.kind !== "(") return { ok: true, item: it };
      const sub = parseOrExpr(true);
      return sub.ok ? { ok: true, item: { kind: "group", node: sub.node } } : sub;
    };
    const parseCommaOr = () => {
      const first = parseAtom();
      if (!first) return { ok: false, error: "Misplaced separator in filter." };
      if (!first.ok) return first;
      const branches = [[first.item]];
      while (pos < items.length && items[pos].kind === ",") {
        pos++;
        const next = parseAtom();
        if (!next) return { ok: false, error: "Dangling comma in filter." };
        if (!next.ok) return next;
        branches.push([next.item]);
      }
      return { ok: true, item: branches.length === 1 ? first.item : { kind: "group", node: { type: "or", branches } } };
    };
    const parseOrExpr = (isNested) => {
      const branches = [];
      let current = [];
      let sawOr = false;
      while (pos < items.length) {
        const it = items[pos];
        if (it.kind === ")") {
          if (!isNested) return { ok: false, error: "Unbalanced ')' in filter." };
          pos++;
          if (!current.length) return { ok: false, error: sawOr ? "Dangling 'OR' in filter." : "Empty parentheses in filter." };
          branches.push(current);
          return { ok: true, node: branches.length === 1 ? unwrap(current) : { type: "or", branches } };
        }
        if (it.kind === "OR") {
          if (!current.length) return { ok: false, error: "Misplaced 'OR' in filter." };
          sawOr = true;
          branches.push(current);
          current = [];
          pos++;
          continue;
        }
        if (it.kind === ",") return { ok: false, error: "Misplaced comma in filter." };
        const part = parseCommaOr();
        if (!part.ok) return part;
        current.push(part.item);
      }
      if (isNested) return { ok: false, error: "Unbalanced '(' in filter." };
      if (!current.length) return { ok: false, error: "Dangling 'OR' in filter." };
      branches.push(current);
      return { ok: true, node: branches.length === 1 ? unwrap(current) : { type: "or", branches } };
    };

    const parsed = parseOrExpr(false);
    return parsed.ok ? { ok: true, value: formatFilterNode(parsed.node), error: "", ast: parsed.node } : fail(parsed.error);
  }

  const formatFilterItem = (it) => (it.kind === "group" ? `(${formatFilterNode(it.node)})` : it.raw);
  const formatFilterNode = (n) => (n.type === "or" ? n.branches.map((b) => b.map(formatFilterItem).join(" ")).join(" OR ") : n.items.map(formatFilterItem).join(" "));
  const validateQueryFilter = (raw) => { const r = parseFilter(raw); return { ok: r.ok, value: r.value, error: r.error }; };
  const normalizeQueryFilter = (raw) => { const r = parseFilter(raw); return r.ok ? r.value : ""; };

  function formatFilterForBluesky(queryFilter) {
    const res = parseFilter(queryFilter);
    if (!res.ok || !res.ast) return { q: "", lang: "" };
    let lang = "";
    const stripItem = (it, top) => {
      if (it.kind === "group") {
        const c = stripNode(it.node, false);
        return !c ? null : c.type === "and" && c.items.length === 1 ? c.items[0] : { kind: "group", node: c };
      }
      if (it.kind === "op") {
        if (it.op === "lang" && !it.negated && top && !lang) lang = it.value;
        return null;
      }
      return it;
    };
    const stripNode = (n, top) => {
      if (n.type === "or") {
        const branches = n.branches.map((b) => b.map((it) => stripItem(it, false)).filter(Boolean)).filter((b) => b.length);
        return !branches.length ? null : branches.length === 1 ? { type: "and", items: branches[0] } : { type: "or", branches };
      }
      const kept = n.items.map((it) => stripItem(it, top)).filter(Boolean);
      return kept.length ? { type: "and", items: kept } : null;
    };
    const cleaned = stripNode(res.ast, true);
    return { q: cleaned ? formatFilterNode(cleaned) : "", lang };
  }

  function parseTextFilter(queryFilter) {
    const out = { includeTerms: [], excludeTerms: [], orGroups: [], fromHandles: [], excludeHandles: [], filterFlags: [], lang: null, excludeLangs: [] };
    const res = parseFilter(queryFilter);
    if (!res.ok || !res.ast) return out;
    const visit = (n, inOr) => {
      if (n.type === "or") {
        const flat = n.branches.map((b) =>
          b.length === 1 && (b[0].kind === "term" || b[0].kind === "phrase")
            ? `${b[0].negated ? "-" : ""}${b[0].value.toLowerCase()}`
            : b.map((it) => (it.kind === "group" ? formatFilterItem(it) : it.raw).toLowerCase()).join(" ")
        );
        if (flat.length) out.orGroups.push(flat);
        return;
      }
      for (const it of n.items) {
        if (it.kind === "group") visit(it.node, inOr);
        else if (it.kind === "phrase" || it.kind === "term") {
          const val = it.value.toLowerCase();
          if (it.negated) out.excludeTerms.push(val);
          else if (!inOr) out.includeTerms.push(val);
        } else if (it.kind === "op") {
          if (it.op === "from") (it.negated ? out.excludeHandles : !inOr ? out.fromHandles : []).push(it.value);
          else if (it.op === "lang") {
            if (it.negated) out.excludeLangs.push(it.value);
            else if (!inOr && !out.lang) out.lang = it.value;
          } else if (it.op === "filter") out.filterFlags.push(`${it.negated ? "-" : ""}${it.value}`);
        }
      }
    };
    visit(res.ast, false);
    return out;
  }

  function buildSearchUrl(targetPrefix, queryFilter = "", opts = {}) {
    const info = parseSpecInternal(targetPrefix, opts) || parseSpecInternal(DEFAULT_TARGET_PREFIX, {});
    const terms = info.parsedPrefixes.map((p) => (p.queryParam ? p.prefix : `https://${p.prefix}`));
    const base = terms.length > 1 ? `(${terms.join(" OR ")})` : terms[0];
    const cleanFilter = normalizeQueryFilter(queryFilter);
    let q = base;
    if (cleanFilter) {
      const combined = `${terms.length > 1 ? base : `(${base})`} (${cleanFilter})`;
      if (combined.length <= MAX_SEARCH_QUERY_LEN) q = combined;
    }
    if (q.length > MAX_SEARCH_QUERY_LEN) q = terms[0];
    const url = new URL("https://x.com/search");
    url.searchParams.set("q", q);
    url.searchParams.set("src", "typed_query");
    url.searchParams.set("f", "live");
    return url.toString();
  }

  function queryMentionsPrefix(query, pSpec) {
    const lower = query.toLowerCase();
    const negDepth = new Uint8Array(lower.length);
    const stack = [];
    for (let i = 0; i < lower.length; i++) {
      if (lower[i] === "(") stack.push((stack.length > 0 && stack[stack.length - 1]) || (i > 0 && lower[i - 1] === "-"));
      else if (lower[i] === ")" && stack.length) stack.pop();
      if (stack.length && stack[stack.length - 1]) negDepth[i] = 1;
    }
    const cleanPath = pSpec.path.replace(/\/+$/, "").toLowerCase();
    const hostPathTarget = `${pSpec.host}${pSpec.path !== "/" ? cleanPath : ""}`;
    const re = new RegExp(`(?:^|[\\s("'])(?:https?:\\/\\/)?(?:www\\.)?${escapeRegex(hostPathTarget)}(?:$|[\\s"')/?&])`, "gi");
    let matched = false;
    let m;
    while ((m = re.exec(lower)) !== null) {
      const termPos = m.index + (m[0].length > 0 && /[\s("']/.test(m[0][0]) ? 1 : 0);
      if ((m.index > 0 && lower[m.index - 1] === "-") || negDepth[termPos]) continue;
      matched = true;
      break;
    }
    if (!matched) return false;
    return !pSpec.queryParam || new RegExp(`(?:^|[?&\\s])${escapeRegex(pSpec.queryParam.toLowerCase())}=`, "i").test(lower);
  }

  function isTargetSearchUrl(urlStr, targetPrefix, opts = {}) {
    if (typeof urlStr !== "string" || !urlStr || CONTROL_OR_INVISIBLE_RE.test(urlStr)) return false;
    const info = parseSpecInternal(targetPrefix, opts) || parseSpecInternal(DEFAULT_TARGET_PREFIX, {});
    try {
      const p = new URL(urlStr);
      const auth = urlStr.replace(/^https:\/\//i, "").split(/[/?#]/)[0];
      if (p.protocol !== "https:" || p.username || p.password || p.port || auth.includes("@") || auth.includes(":")) return false;
      if (!SEARCH_HOSTS.has(p.hostname.toLowerCase()) || !/^\/search\/?$/.test(p.pathname) || p.searchParams.getAll("q").length !== 1) return false;
      const q = p.searchParams.get("q") || "";
      return info.parsedPrefixes.some((pSpec) => queryMentionsPrefix(q, pSpec));
    } catch { return false; }
  }

  function isOwnSearchUrl(urlStr, targetPrefix, queryFilter = "", opts = {}) {
    if (!isTargetSearchUrl(urlStr, targetPrefix, opts)) return false;
    const params = new URL(urlStr).searchParams;
    for (const k of params.keys()) if (!ALLOWED_SEARCH_PARAMS.has(k)) return false;
    const f = params.getAll("f");
    const src = params.getAll("src");
    if (params.getAll("q").length !== 1 || f.length > 1 || (f.length === 1 && f[0] !== "live")) return false;
    if (src.length > 1 || (src.length === 1 && !ALLOWED_SEARCH_SRC.has(src[0]))) return false;
    return params.get("q") === new URL(buildSearchUrl(targetPrefix, queryFilter, opts)).searchParams.get("q");
  }

  function isLatestSearchUrl(urlStr, targetPrefix, opts = {}) {
    if (!isTargetSearchUrl(urlStr, targetPrefix, opts)) return false;
    try { return new URL(urlStr).searchParams.get("f") === "live"; } catch { return false; }
  }

  function ensureLatestSearchUrl(urlStr, targetPrefix, queryFilter = "", opts = {}) {
    if (!isTargetSearchUrl(urlStr, targetPrefix, opts)) return buildSearchUrl(targetPrefix, queryFilter, opts);
    try { const p = new URL(urlStr); p.searchParams.set("f", "live"); return p.toString(); } catch { return buildSearchUrl(targetPrefix, queryFilter, opts); }
  }

  function matchSinglePrefix(parsed, host, pSpec, spec) {
    if (host !== pSpec.host) return null;
    if (pSpec.queryParam) {
      const norm = (p) => (p || "/").replace(/\/+$/, "") || "/";
      if (norm(parsed.pathname) !== norm(pSpec.path)) return null;
      for (const [k, v] of pSpec.staticParams) {
        const vals = parsed.searchParams.getAll(k);
        if (vals.length !== 1 || vals[0] !== v) return null;
      }
      const tokenVals = parsed.searchParams.getAll(pSpec.queryParam);
      if (tokenVals.length !== 1 || !isValidToken(tokenVals[0], spec)) return null;
      const baseEntries = [...spec.staticParams, [spec.queryParam, tokenVals[0]]];
      const extra = collectExtraParams(parsed.searchParams, spec, pSpec.queryParam, pSpec.staticParams, baseEntries.length);
      const baseKey = `${spec.host}${spec.path}?${formatQueryEntries(baseEntries)}`;
      const url = `https://${spec.host}${spec.path}?${formatQueryEntries([...baseEntries, ...extra])}`;
      return url.length > MAX_CANONICAL_URL_LEN ? null : { token: tokenVals[0], key: buildKeyWithOptionalParams(baseKey, extra, spec), url, matchedPrefix: pSpec.prefix };
    }
    if (!parsed.pathname.startsWith(pSpec.path)) return null;
    let rem = parsed.pathname.slice(pSpec.path.length).replace(/\/+$/, "");
    if (!rem) return null;
    if (spec.suffix && rem.toLowerCase().endsWith(spec.suffix.toLowerCase())) rem = rem.slice(0, -spec.suffix.length).replace(/\/+$/, "");
    if (!rem || !isValidToken(rem, spec)) return null;
    const extra = collectExtraParams(parsed.searchParams, spec, "", [], 0);
    const canonicalPath = `${spec.canonicalPrefix}${rem}${spec.suffix || ""}`;
    const url = extra.length ? `https://${canonicalPath}?${formatQueryEntries(extra)}` : `https://${canonicalPath}`;
    return url.length > MAX_CANONICAL_URL_LEN ? null : { token: rem, key: buildKeyWithOptionalParams(`${spec.canonicalPrefix}${rem}`, extra, spec), url, matchedPrefix: pSpec.prefix };
  }

  function matchWithInfo(rawUrl, info) {
    if (typeof rawUrl !== "string") return null;
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > MAX_URL_LEN || CONTROL_OR_INVISIBLE_RE.test(trimmed)) return null;
    if (trimmed.includes("\u2026") || trimmed.includes("...") || trimmed.includes("..") || trimmed.includes("\\") || ENCODED_TRAVERSAL_RE.test(trimmed)) return null;
    let end = trimmed.length;
    while (end > 0 && TRAILING_PUNCT.includes(trimmed[end - 1])) end--;
    const cleaned = trimmed.slice(0, end);
    const proto = cleaned.match(/^https?:\/\//i);
    if (!proto) return null;
    const afterProto = cleaned.slice(proto[0].length);
    const sep = afterProto.search(/[/?#]/);
    const auth = sep === -1 ? afterProto : afterProto.slice(0, sep);
    const rawPath = sep === -1 ? "/" : afterProto.slice(sep).split(/[?#]/)[0] || "/";
    if (!auth || auth.includes("@") || auth.includes(":") || DOT_SEGMENT_RE.test(rawPath)) return null;
    let parsed;
    try { parsed = new URL(cleaned); } catch { return null; }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password || parsed.port) return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (isBlockedHost(host)) return null;
    for (const pSpec of info.parsedPrefixes) {
      const hit = matchSinglePrefix(parsed, host, pSpec, info.spec);
      if (hit) return hit;
    }
    return null;
  }

  const matchTargetUrlDetailed = (rawUrl, targetPrefix = DEFAULT_TARGET_PREFIX, opts = {}) => {
    const info = parseSpecInternal(targetPrefix, opts);
    return info ? matchWithInfo(rawUrl, info) : null;
  };
  const matchTargetUrl = (rawUrl, targetPrefix = DEFAULT_TARGET_PREFIX, opts = {}) => {
    const d = matchTargetUrlDetailed(rawUrl, targetPrefix, opts);
    return d ? { token: d.token, key: d.key, url: d.url } : null;
  };

  function extractTargetUrlsFromText(text, targetPrefix = DEFAULT_TARGET_PREFIX, opts = {}) {
    if (typeof text !== "string" || !text) return [];
    const info = parseSpecInternal(targetPrefix, opts);
    if (!info) return [];
    const results = [];
    const seen = new Set();
    const inv = "\\u2026\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F\\u061C\\u200B-\\u200D\\u200E\\u200F\\u202A-\\u202E\\u2060\\u2066-\\u2069\\uFEFF\\u00AD\\u034F";
    for (const pSpec of info.parsedPrefixes) {
      if (results.length >= MAX_EXTRACTED_MATCHES) break;
      const re = pSpec.queryParam
        ? new RegExp(`${LEFT_BOUNDARY}(?:https?:\\/\\/)?(?:www\\.)?${escapeRegex(pSpec.host)}(?:${escapeRegex(pSpec.path.replace(/\/+$/, ""))}\\/?)?\\?[^\\s"'<>)]{0,${MAX_URL_LEN}}`, "gi")
        : new RegExp(`${LEFT_BOUNDARY}(?:https?:\\/\\/)?(?:www\\.)?${escapeRegex(pSpec.prefix)}[A-Za-z0-9._~:/?#@!$&*+=%;\\\\\\-${inv}]{1,${MAX_URL_LEN}}`, "gi");
      let m;
      while ((m = re.exec(text)) !== null && results.length < MAX_EXTRACTED_MATCHES) {
        const before = text.slice(Math.max(0, m.index - MAX_URL_LEN), m.index).split(/\s/).pop();
        if (/:\/\/|[a-z0-9-]\.[a-z]{2,}[/?#:]/i.test(before)) continue;
        if (m[0].includes("\u2026") || m[0].includes("...")) continue;
        const parsed = matchWithInfo(/^https?:\/\//i.test(m[0]) ? m[0] : `https://${m[0]}`, info);
        if (parsed && !seen.has(parsed.key)) { seen.add(parsed.key); results.push(parsed); }
      }
    }
    return results;
  }

  function decodeHtmlEntitiesOnce(str) {
    return str.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (full, ent) => {
      if (ent[0] === "#") {
        const code = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
        return code >= 0xd800 && code <= 0xdfff ? "" : String.fromCodePoint(code);
      }
      return HTML_ENTITIES[ent.toLowerCase()] ?? full;
    });
  }

  function stripUrlsFromText(text, stripTargetUrls) {
    let out = text;
    if (Array.isArray(stripTargetUrls)) {
      for (let i = 0; i < Math.min(stripTargetUrls.length, MAX_EXTRACTED_MATCHES); i++) {
        if (typeof stripTargetUrls[i] === "string" && stripTargetUrls[i]) {
          out = out.replace(new RegExp(escapeRegex(stripTargetUrls[i]), "gi"), " ");
        }
      }
    }
    return out.replace(/(?:https?:\/\/|www\.)[^\s"'<>]+/gi, " ").replace(/(?<![A-Za-z0-9_.])t\.co\/[A-Za-z0-9]+/gi, "");
  }

  function sanitizeSnippet(raw, opts = {}) {
    if (typeof raw !== "string" || !raw) return "";
    const o = opts && typeof opts === "object" ? opts : {};
    const maxLen = o.maxLen !== undefined && Number.isFinite(Number(o.maxLen)) ? Math.max(0, Math.floor(Number(o.maxLen))) : 140;
    if (!maxLen) return "";
    let text = raw.slice(0, MAX_SNIPPET_INPUT_LEN);
    if (o.decodeEntities) text = decodeHtmlEntitiesOnce(text);
    text = text.replace(/[\r\n\t\u00A0\u2028\u2029]+/g, " ").replace(STRIP_INVISIBLE_RE, "").replace(/(\p{M}{2})\p{M}+/gu, "$1");
    if (o.stripUrls !== false) text = stripUrlsFromText(text, o.stripTargetUrls);
    text = text.replace(/\s+/g, " ").trim();
    if (!text) return "";
    const cps = Array.from(text);
    if (cps.length <= maxLen) return text;
    if (maxLen === 1) return "\u2026";
    let sliced = cps.slice(0, maxLen - 1).join("");
    const lastSpace = sliced.lastIndexOf(" ");
    if (lastSpace > 0 && Array.from(sliced.slice(0, lastSpace)).length >= Math.floor(maxLen * 0.6)) sliced = sliced.slice(0, lastSpace);
    return `${sliced.trimEnd()}\u2026`;
  }

  function termMatchesText(term, textNoUrls, textWithUrls) {
    const needle = String(term || "").toLowerCase();
    if (!needle) return true;
    const haystack = needle.includes("/") || needle.includes(".") ? textWithUrls : textNoUrls;
    if (!needle.includes(" ") && /^[\p{L}\p{N}_]+$/u.test(needle)) {
      const pat = needle.length >= 4 ? `(?<![\\p{L}\\p{N}_])${escapeRegex(needle)}` : `(?<![\\p{L}\\p{N}_])${escapeRegex(needle)}(?![\\p{L}_])`;
      return new RegExp(pat, "iu").test(haystack);
    }
    return haystack.includes(needle);
  }

  function normalizeLangList(meta) {
    const out = [];
    const add = (v) => {
      if (typeof v !== "string") return;
      const base = v.trim().toLowerCase().split("-")[0];
      if (base && !out.includes(base)) out.push(base);
    };
    add(meta.lang);
    if (Array.isArray(meta.langs)) meta.langs.forEach(add);
    else add(meta.langs);
    return out;
  }

  function matchesTextFilter(meta, queryFilter, opts = {}) {
    if (queryFilter === undefined || queryFilter === null || queryFilter === "" || (typeof queryFilter === "string" && !queryFilter.trim())) return true;
    const parsed = parseFilter(queryFilter);
    if (!parsed.ok || !parsed.ast) return false; // fail CLOSED on invalid non-empty filter
    const o = opts && typeof opts === "object" ? opts : {};
    const m = meta && typeof meta === "object" ? meta : {};
    const author = String(m.author || "").replace(/^@/, "").trim().toLowerCase();
    const langs = normalizeLangList(m);
    const cleaned = (typeof m.text === "string" ? m.text : "").slice(0, 25000).replace(/[\r\n\t\u00A0\u2028\u2029]+/g, " ").replace(STRIP_INVISIBLE_RE, "").replace(/(\p{M}{2})\p{M}+/gu, "$1");
    const withUrls = cleaned.replace(/\s+/g, " ").trim().toLowerCase();
    const noUrls = stripUrlsFromText(cleaned, []).replace(/\s+/g, " ").trim().toLowerCase();

    const evalLeaf = (it) => {
      if (it.kind === "phrase" || it.kind === "term") {
        const hit = termMatchesText(it.value, noUrls, withUrls);
        return it.negated ? !hit : hit;
      }
      if (it.op === "from") return o.ignoreFrom ? true : it.negated ? !author || author !== it.value : Boolean(author) && author === it.value;
      if (it.op === "lang") return !langs.length ? true : it.negated ? !langs.includes(it.value) : langs.includes(it.value);
      if (it.op === "filter") {
        if (it.value === "replies" && typeof m.isReply === "boolean") return it.negated ? !m.isReply : m.isReply;
        if ((it.value === "retweets" || it.value === "nativeretweets") && typeof m.isRetweet === "boolean") return it.negated ? !m.isRetweet : m.isRetweet;
        if (it.value === "quote" && typeof m.isQuoted === "boolean") return it.negated ? !m.isQuoted : m.isQuoted;
      }
      return true;
    };
    const evalItem = (it, top) => (it.kind === "group" ? evalNode(it.node, top) : o.recheckOnly && top && !it.negated && it.op !== "from" ? true : evalLeaf(it));
    const evalNode = (n, top) => (n.type === "or" ? (o.recheckOnly ? true : n.branches.some((b) => b.every((it) => evalItem(it, false)))) : n.items.every((it) => evalItem(it, top)));
    return evalNode(parsed.ast, true);
  }

  function isSafeHttpsUrl(raw, maxLen = MAX_URL_LEN) {
    const limit = Number.isFinite(Number(maxLen)) ? Math.max(0, Number(maxLen)) : MAX_URL_LEN;
    if (typeof raw !== "string" || !raw || raw.length > limit || raw !== raw.trim()) return false;
    if (/\s/.test(raw) || raw.includes("\\") || CONTROL_OR_INVISIBLE_RE.test(raw)) return false;
    const proto = raw.match(/^https:\/\//i);
    if (!proto) return false;
    const auth = raw.slice(proto[0].length).split(/[/?#]/)[0];
    if (!auth || auth.includes("@") || auth.includes(":") || auth.startsWith("[")) return false;
    try {
      const p = new URL(raw);
      return p.protocol === "https:" && !p.username && !p.password && !p.port && !isBlockedHost(p.hostname);
    } catch { return false; }
  }

  function sanitizeTweetUrl(rawUrl) {
    const m = typeof rawUrl === "string" ? rawUrl.trim().match(TWEET_URL_RE) : null;
    if (!m) return { tweetUrl: "", author: "" };
    return { author: m[1] || "", tweetUrl: m[1] ? `https://x.com/${m[1]}/status/${m[2]}` : `https://x.com/i/web/status/${m[2]}` };
  }

  function isFresh(publishedAtMs, maxAgeSec, nowMs = Date.now()) {
    const limit = Number(maxAgeSec);
    if (!Number.isFinite(limit) || limit <= 0) return true;
    if (!Number.isFinite(publishedAtMs)) return false;
    const age = (nowMs - publishedAtMs) / 1000;
    return age <= limit && age >= -60;
  }

  function formatAge(publishedAtMs, nowMs = Date.now()) {
    if (!Number.isFinite(publishedAtMs)) return "unknown age";
    const s = Math.max(0, Math.floor((nowMs - publishedAtMs) / 1000));
    if (s < 5) return "just now";
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
  }

  function formatCountdownShort(totalSec) {
    const sec = Math.max(0, Math.ceil(Number(totalSec) || 0));
    if (sec < 60) return `${sec}s`;
    const rem = sec % 60;
    return rem === 0 ? `${Math.floor(sec / 60)}m` : `${Math.floor(sec / 60)}m ${rem}s`;
  }

  const matchesShowNewPostsLabel = (label) => typeof label === "string" && Boolean(label.trim()) && label.trim().length <= 80 && SHOW_NEW_POSTS_RES.some((r) => r.test(label.trim()));
  const isXErrorText = (text) => typeof text === "string" && Boolean(text) && X_ERROR_TEXT_RES.some((r) => r.test(text));
  const isXLoginWallText = (text) => typeof text === "string" && Boolean(text) && X_LOGIN_WALL_RES.some((r) => r.test(text));
  const isXNoResultsText = (text) => typeof text === "string" && Boolean(text) && NO_RESULTS_RE.test(text);

  function computeSafeIntervalSec(baseIntervalSec, remaining, resetEpochSec, nowMs = Date.now()) {
    const base = Math.max(MIN_INTERVAL_SEC, Number(baseIntervalSec) || DEFAULT_SETTINGS.intervalSec);
    if (Number.isFinite(remaining) && remaining <= 2 && !Number.isFinite(resetEpochSec)) return { backoffMs: 60000, intervalSec: Math.max(30, base) };
    if (!Number.isFinite(remaining) || !Number.isFinite(resetEpochSec)) return { backoffMs: 0, intervalSec: base };
    const secs = Math.max(0, Math.ceil((resetEpochSec * 1000 - nowMs) / 1000));
    if (remaining <= 2) return { backoffMs: Math.min(900000, Math.max(60000, (secs + 5) * 1000)), intervalSec: Math.max(30, base) };
    return { backoffMs: 0, intervalSec: Math.max(base, Math.min(120, Math.ceil(secs / Math.max(1, remaining - 2)))) };
  }

  function createSerialQueue() {
    let tail = Promise.resolve();
    return (fn) => {
      const run = tail.then(fn, fn);
      tail = run.then(() => undefined, () => undefined);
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
        const oa = Boolean(a[1] && typeof a[1] === "object" && a[1].status === "opened");
        const ob = Boolean(b[1] && typeof b[1] === "object" && b[1].status === "opened");
        if (oa !== ob) return ob ? 1 : -1;
        const ta = typeof a[1] === "number" ? a[1] : Number(a[1] && a[1].ts) || 0;
        const tb = typeof b[1] === "number" ? b[1] : Number(b[1] && b[1].ts) || 0;
        return tb - ta;
      });
    }
    for (let i = 0; i < Math.min(entries.length, limit); i++) out[entries[i][0]] = entries[i][1];
    return out;
  }

  return {
    PRESETS, DEFAULT_TARGET_PREFIX, MIN_INTERVAL_SEC, DEFAULT_SETTINGS, CONTROL_OR_INVISIBLE_RE,
    normalizeTargetPrefix, isShortLink, withoutCode, parseTargetPrefix, parseTargetSpec,
    getPresetByPrefix, normalizeAliases, textMentionsTargetHost, validateQueryFilter,
    normalizeQueryFilter, formatFilterForBluesky, buildSearchUrl, isTargetSearchUrl,
    isOwnSearchUrl, isLatestSearchUrl, ensureLatestSearchUrl, matchTargetUrl,
    matchTargetUrlDetailed, extractTargetUrlsFromText, sanitizeSnippet, parseTextFilter,
    matchesTextFilter, isSafeHttpsUrl, sanitizeTweetUrl, isFresh, formatAge,
    formatCountdownShort, matchesShowNewPostsLabel, isXErrorText, isXLoginWallText,
    isXNoResultsText, computeSafeIntervalSec, createSerialQueue, pruneSeenMap,
  };
});
