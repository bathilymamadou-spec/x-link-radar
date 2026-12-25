"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const PACK_SCRIPT = path.join(REPO_ROOT, "scripts", "pack.cjs");
const EXPECTED_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

function makeBaseManifests() {
  const shared = {
    manifest_version: 3,
    name: "X Link Radar",
    version: "1.2.0",
    description:
      "Watches X for fresh Claude passes, TestFlight betas, Luma events, and invite links the moment they're posted.",
    homepage_url: "https://github.com/bathilymamadou-spec/x-link-radar",
    host_permissions: ["https://x.com/*", "https://twitter.com/*"],
    content_security_policy: { extension_pages: EXPECTED_CSP },
    icons: { "16": "icons/icon16.png", "128": "icons/icon128.png" },
    action: {
      default_title: "X Link Radar",
      default_popup: "src/popup.html",
      default_icon: { "16": "icons/paused-16.png" },
    },
    content_scripts: [
      { matches: ["https://x.com/*"], js: ["src/lib/graphql-parser.js", "src/main-hook.js"], run_at: "document_start", world: "MAIN" },
      { matches: ["https://x.com/*"], js: ["src/lib/matcher.js", "src/content.js"], run_at: "document_start" },
    ],
  };
  return {
    chrome: {
      ...shared,
      minimum_chrome_version: "120",
      permissions: ["storage", "notifications", "alarms", "offscreen"],
      background: { service_worker: "src/background.js" },
    },
    firefox: {
      ...shared,
      permissions: ["storage", "notifications", "alarms"],
      background: { scripts: ["src/lib/matcher.js", "src/lib/chime.js", "src/background.js"] },
      browser_specific_settings: {
        gecko: {
          id: "x-link-radar@bathilymamadou-spec",
          strict_min_version: "140.0",
          data_collection_permissions: { required: ["none"] },
        },
      },
    },
  };
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function createFixture(t, { chromeManifest, firefoxManifest, pkg } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xlr-pack-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const defaults = makeBaseManifests();
  writeFile(dir, "package.json", JSON.stringify(pkg || { name: "x-link-radar", version: "1.2.0" }, null, 2));
  writeFile(dir, "extension/manifest.json", JSON.stringify(chromeManifest || defaults.chrome, null, 2));
  writeFile(dir, "extension/manifest.firefox.json", JSON.stringify(firefoxManifest || defaults.firefox, null, 2));

  for (const p of ["icons/icon16.png", "icons/icon128.png", "icons/paused-16.png"]) {
    writeFile(dir, `extension/${p}`, TINY_PNG);
  }
  for (const p of [
    "src/popup.html", "src/popup.js", "src/offscreen.html", "src/offscreen.js",
    "src/content.js", "src/main-hook.js", "src/background.js",
    "src/lib/graphql-parser.js", "src/lib/matcher.js", "src/lib/chime.js",
  ]) {
    writeFile(dir, `extension/${p}`, p.endsWith(".html") ? "<!doctype html>\n" : '"use strict";\n');
  }

  // Outside extension/ and junk files inside extension/ — must always be excluded.
  writeFile(dir, "README.md", "# Readme\n");
  for (const junk of [".DS_Store", ".hidden/secret.txt", "Thumbs.db", "src/debug.map", "src/old.bak", "src/old.orig", "src/old.swp", "src/old.tmp", "key.pem", "prev.crx", "prev.zip", "prev.xpi"]) {
    writeFile(dir, `extension/${junk}`, "junk");
  }
  return { dir, defaults };
}

const runPack = (args) => spawnSync(process.execPath, [PACK_SCRIPT, ...args], { encoding: "utf8" });
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const hasUnzip = () => spawnSync("unzip", ["-v"], { encoding: "utf8" }).status === 0;

function parseZipHeaders(zipBuf) {
  const eocdOffset = zipBuf.length - 22;
  assert.equal(zipBuf.readUInt32LE(eocdOffset), 0x06054b50, "EOCD signature");
  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  assert.equal(cdOffset + cdSize, eocdOffset, "CD ends right at EOCD");

  const entries = [];
  let ptr = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    assert.equal(zipBuf.readUInt32LE(ptr), 0x02014b50, "CD header signature");
    const flags = zipBuf.readUInt16LE(ptr + 8);
    const method = zipBuf.readUInt16LE(ptr + 10);
    const dosTime = zipBuf.readUInt16LE(ptr + 12);
    const dosDate = zipBuf.readUInt16LE(ptr + 14);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extAttrs = zipBuf.readUInt32LE(ptr + 38);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, "LFH signature");
    assert.equal(zipBuf.readUInt16LE(localOffset + 6), 0x0800, "LFH UTF-8 flag");
    assert.equal(zipBuf.readUInt16LE(localOffset + 10), 0x0000, "LFH DOS time");
    assert.equal(zipBuf.readUInt16LE(localOffset + 12), 0x0021, "LFH DOS date");

    entries.push({ name, flags, method, dosTime, dosDate, extAttrs });
    ptr += 46 + nameLen;
  }
  return entries;
}

test("valid build produces deterministic, unzip-readable Chrome and Firefox ZIPs with manifest swap and exclusions", (t) => {
  const { dir, defaults } = createFixture(t);
  const res1 = runPack(["--root", dir]);
  assert.equal(res1.status, 0, res1.stderr || res1.stdout);

  const chromeZipPath = path.join(dir, "dist", "x-link-radar-chrome.zip");
  const firefoxZipPath = path.join(dir, "dist", "x-link-radar-firefox.zip");
  const chromeBuf = fs.readFileSync(chromeZipPath);
  const firefoxBuf = fs.readFileSync(firefoxZipPath);
  const chromeHash = sha256(chromeBuf);
  const firefoxHash = sha256(firefoxBuf);

  assert.match(res1.stdout, new RegExp(`x-link-radar-chrome\\.zip.*sha256=${chromeHash}`));
  assert.match(res1.stdout, new RegExp(`x-link-radar-firefox\\.zip.*sha256=${firefoxHash}`));

  const chromeEntries = parseZipHeaders(chromeBuf);
  const firefoxEntries = parseZipHeaders(firefoxBuf);
  const chromeNames = chromeEntries.map((e) => e.name);
  const firefoxNames = firefoxEntries.map((e) => e.name);

  assert.deepEqual(chromeNames, [...chromeNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.deepEqual(firefoxNames, [...firefoxNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.ok(chromeNames.includes("manifest.json") && firefoxNames.includes("manifest.json"));
  assert.ok([...chromeNames, ...firefoxNames].every((n) => !n.startsWith("extension/") && !n.includes("\\")));

  for (const e of [...chromeEntries, ...firefoxEntries]) {
    assert.equal(e.flags, 0x0800);
    assert.equal(e.dosTime, 0x0000);
    assert.equal(e.dosDate, 0x0021);
    assert.equal(e.extAttrs >>> 16, 0o100644);
    assert.ok(e.method === 0 || e.method === 8);
  }

  for (const bad of ["manifest.firefox.json", ".DS_Store", ".hidden/secret.txt", "Thumbs.db", "src/debug.map", "src/old.bak", "src/old.orig", "src/old.swp", "src/old.tmp", "key.pem", "prev.crx", "prev.zip", "prev.xpi", "README.md"]) {
    assert.ok(!chromeNames.includes(bad), `Chrome ZIP must exclude ${bad}`);
    assert.ok(!firefoxNames.includes(bad), `Firefox ZIP must exclude ${bad}`);
  }

  assert.ok(chromeNames.includes("src/offscreen.html") && chromeNames.includes("src/offscreen.js"));
  assert.ok(!firefoxNames.includes("src/offscreen.html") && !firefoxNames.includes("src/offscreen.js"));

  if (hasUnzip()) {
    execFileSync("unzip", ["-tq", chromeZipPath]);
    execFileSync("unzip", ["-tq", firefoxZipPath]);
    assert.deepEqual(JSON.parse(execFileSync("unzip", ["-p", chromeZipPath, "manifest.json"], { encoding: "utf8" })), defaults.chrome);
    assert.deepEqual(JSON.parse(execFileSync("unzip", ["-p", firefoxZipPath, "manifest.json"], { encoding: "utf8" })), defaults.firefox);
  }

  const future = new Date("2030-06-15T12:34:56Z");
  fs.utimesSync(path.join(dir, "extension/src/background.js"), future, future);
  const res2 = runPack(["--root", dir]);
  assert.equal(res2.status, 0, res2.stderr || res2.stdout);
  assert.equal(sha256(fs.readFileSync(chromeZipPath)), chromeHash);
  assert.equal(sha256(fs.readFileSync(firefoxZipPath)), firefoxHash);
});

test("--check validates without creating dist/ ZIPs", (t) => {
  const { dir } = createFixture(t);
  const res = runPack(["--root", dir, "--check"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(fs.existsSync(path.join(dir, "dist")), false);
  assert.match(res.stdout, /x-link-radar-chrome\.zip \(check\):/);
  assert.match(res.stdout, /x-link-radar-firefox\.zip \(check\):/);
});

test("fails on version mismatch and invalid version format", (t) => {
  const d1 = makeBaseManifests();
  d1.firefox.version = "1.2.1";
  const f1 = createFixture(t, { chromeManifest: d1.chrome, firefoxManifest: d1.firefox });
  const r1 = runPack(["--root", f1.dir, "--check"]);
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /Version mismatch/);

  const d2 = makeBaseManifests();
  d2.chrome.version = d2.firefox.version = "1.02.0";
  const f2 = createFixture(t, { chromeManifest: d2.chrome, firefoxManifest: d2.firefox, pkg: { name: "x-link-radar", version: "1.02.0" } });
  const r2 = runPack(["--root", f2.dir, "--check"]);
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /Invalid version/);
});

test("fails on missing referenced file and description > 132 chars", (t) => {
  const f1 = createFixture(t);
  fs.unlinkSync(path.join(f1.dir, "extension/src/lib/chime.js"));
  const r1 = runPack(["--root", f1.dir, "--check"]);
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /missing referenced file.*src\/lib\/chime\.js/);

  const d2 = makeBaseManifests();
  d2.chrome.description = d2.firefox.description = "x".repeat(133);
  const f2 = createFixture(t, { chromeManifest: d2.chrome, firefoxManifest: d2.firefox });
  const r2 = runPack(["--root", f2.dir, "--check"]);
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /description exceeds 132 chars/);
});

test("fails on content_security_policy parity mismatch", (t) => {
  const defaults = makeBaseManifests();
  defaults.firefox.content_security_policy = {
    extension_pages: "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
  };
  const { dir } = createFixture(t, { chromeManifest: defaults.chrome, firefoxManifest: defaults.firefox });
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Manifest parity mismatch in content_security_policy/);
});

test("fails on action parity mismatch", (t) => {
  const defaults = makeBaseManifests();
  defaults.firefox.action = { ...defaults.firefox.action, default_title: "Different Title" };
  const { dir } = createFixture(t, { chromeManifest: defaults.chrome, firefoxManifest: defaults.firefox });
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Manifest parity mismatch in action/);
});

test("fails when data_collection_permissions is present with strict_min_version < 140", (t) => {
  const defaults = makeBaseManifests();
  defaults.firefox.browser_specific_settings.gecko.strict_min_version = "128.0";
  const { dir } = createFixture(t, { chromeManifest: defaults.chrome, firefoxManifest: defaults.firefox });
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /strict_min_version must be >= 140/);
});

test("fails on target-specific manifest invariants and invalid JSON", (t) => {
  const defaults = makeBaseManifests();
  defaults.chrome.browser_specific_settings = { gecko: { id: "bad@example" } };
  defaults.firefox.minimum_chrome_version = "120";
  defaults.firefox.permissions.push("offscreen");
  defaults.firefox.optional_host_permissions = ["https://example.com/*"];
  delete defaults.firefox.browser_specific_settings.gecko.data_collection_permissions;
  const { dir } = createFixture(t, { chromeManifest: defaults.chrome, firefoxManifest: defaults.firefox });
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /must not contain browser_specific_settings/);
  assert.match(res.stderr, /must not contain minimum_chrome_version/);
  assert.match(res.stderr, /must not include "offscreen" permission/);
  assert.match(res.stderr, /data_collection_permissions\.required/);
  assert.match(res.stderr, /Manifest parity mismatch in optional_host_permissions/);

  const f2 = createFixture(t);
  writeFile(f2.dir, "extension/manifest.json", "{ broken json");
  const r2 = runPack(["--root", f2.dir, "--check"]);
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /Invalid JSON in extension\/manifest\.json/);
});

test("real repo package.json and manifests pass preflight with v1.3.1 X-only parity and strict CSP", () => {
  const pack = require(PACK_SCRIPT);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const chrome = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "extension/manifest.json"), "utf8"));
  const firefox = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "extension/manifest.firefox.json"), "utf8"));

  const res = pack.runPreflight(REPO_ROOT);
  assert.deepEqual(res.errors, []);
  assert.equal(pkg.version, "1.3.1");
  assert.equal(chrome.version, "1.3.1");
  assert.equal(firefox.version, "1.3.1");
  assert.equal(chrome.description, "__MSG_extDescription__");
  assert.equal(chrome.default_locale, "en");
  for (const files of [res.chromeFiles, res.firefoxFiles]) {
    assert.ok(files.has("_locales/en/messages.json") && files.has("_locales/fr/messages.json"));
  }
  assert.equal(chrome.description, firefox.description);
  assert.equal(chrome.homepage_url, firefox.homepage_url);
  assert.equal(chrome.optional_host_permissions, undefined);
  assert.equal(firefox.optional_host_permissions, undefined);
  assert.equal(chrome.content_security_policy.extension_pages, EXPECTED_CSP);
  assert.equal(firefox.content_security_policy.extension_pages, EXPECTED_CSP);
  assert.doesNotMatch(chrome.content_security_policy.extension_pages, /\bconnect-src\b/);
  assert.doesNotMatch(firefox.content_security_policy.extension_pages, /\bconnect-src\b/);
  assert.deepEqual(firefox.background.scripts, ["src/lib/matcher.js", "src/lib/chime.js", "src/background.js"]);
  assert.deepEqual(firefox.browser_specific_settings.gecko, {
    id: "x-link-radar@bathilymamadou-spec",
    strict_min_version: "140.0",
    update_url: "https://github.com/bathilymamadou-spec/x-link-radar/releases/latest/download/firefox-updates.json",
    data_collection_permissions: { required: ["none"] },
  });
  assert.ok(pack.buildZipBuffer(res.chromeFiles).entries > 0);
  assert.ok(pack.buildZipBuffer(res.firefoxFiles).entries > 0);
});

test("preflight checks the languages of a translated manifest", (t) => {
  const { runPreflight } = require(PACK_SCRIPT);
  const { chrome, firefox } = makeBaseManifests();
  for (const m of [chrome, firefox]) Object.assign(m, { default_locale: "en", description: "__MSG_about__" });
  const { dir } = createFixture(t, { chromeManifest: chrome, firefoxManifest: firefox });
  const put = (locale, messages) => writeFile(dir, `extension/_locales/${locale}/messages.json`, JSON.stringify(messages));

  assert.match(runPreflight(dir).errors.join("\n"), /missing _locales\/en\/messages\.json/);

  put("en", { about: { message: "Short." } });
  put("fr", { about: { message: "Court." } });
  assert.deepEqual(runPreflight(dir).errors, []);

  put("fr", { about: { message: "x".repeat(133) } });
  assert.match(runPreflight(dir).errors.join("\n"), /description exceeds 132 chars \(133\) in fr/);

  put("fr", { other: { message: "Autre." } });
  const errors = runPreflight(dir).errors.join("\n");
  assert.match(errors, /_locales\/fr: missing message "about"/);
  assert.match(errors, /_locales\/fr: unknown message "other"/);

  delete firefox.default_locale;
  writeFile(dir, "extension/manifest.firefox.json", JSON.stringify(firefox));
  assert.match(runPreflight(dir).errors.join("\n"), /parity mismatch in default_locale/);
});
