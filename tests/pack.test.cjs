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
      "Watches X and optional Bluesky search for fresh betas, events, invites, and drops the moment they're posted.",
    homepage_url: "https://github.com/bathilymamadou-spec/x-link-radar",
    host_permissions: ["https://x.com/*", "https://twitter.com/*"],
    optional_host_permissions: ["https://api.bsky.app/*"],
    icons: {
      "16": "icons/icon16.png",
      "128": "icons/icon128.png",
    },
    action: {
      default_title: "X Link Radar",
      default_popup: "src/popup.html",
      default_icon: {
        "16": "icons/paused-16.png",
      },
    },
    content_scripts: [
      {
        matches: ["https://x.com/*"],
        js: ["src/lib/graphql-parser.js", "src/main-hook.js"],
        run_at: "document_start",
        world: "MAIN",
      },
      {
        matches: ["https://x.com/*"],
        js: ["src/lib/matcher.js", "src/content.js"],
        run_at: "document_start",
      },
    ],
  };

  const chrome = {
    ...shared,
    minimum_chrome_version: "120",
    permissions: ["storage", "notifications", "alarms", "offscreen"],
    background: {
      service_worker: "src/background.js",
    },
  };

  const firefox = {
    ...shared,
    permissions: ["storage", "notifications", "alarms"],
    background: {
      scripts: [
        "src/lib/matcher.js",
        "src/lib/sources.js",
        "src/lib/chime.js",
        "src/background.js",
      ],
    },
    browser_specific_settings: {
      gecko: {
        id: "x-link-radar@bathilymamadou-spec",
        strict_min_version: "140.0",
        data_collection_permissions: {
          required: ["none"],
        },
      },
    },
  };

  return { chrome, firefox };
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function createFixture(t, { chromeManifest, firefoxManifest, pkg, backgroundJs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xlr-pack-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const defaults = makeBaseManifests();
  writeFile(
    dir,
    "package.json",
    JSON.stringify(
      pkg || {
        name: "x-link-radar",
        version: "1.2.0",
        description: defaults.chrome.description,
      },
      null,
      2
    )
  );
  writeFile(
    dir,
    "extension/manifest.json",
    JSON.stringify(chromeManifest || defaults.chrome, null, 2)
  );
  writeFile(
    dir,
    "extension/manifest.firefox.json",
    JSON.stringify(firefoxManifest || defaults.firefox, null, 2)
  );

  // Core referenced files.
  writeFile(dir, "extension/icons/icon16.png", TINY_PNG);
  writeFile(dir, "extension/icons/icon128.png", TINY_PNG);
  writeFile(dir, "extension/icons/paused-16.png", TINY_PNG);
  writeFile(dir, "extension/src/popup.html", "<!doctype html><title>Popup</title>\n");
  writeFile(dir, "extension/src/popup.js", '"use strict";\n');
  writeFile(dir, "extension/src/offscreen.html", "<!doctype html><title>Audio</title>\n");
  writeFile(dir, "extension/src/offscreen.js", '"use strict";\n');
  writeFile(dir, "extension/src/content.js", '"use strict";\n');
  writeFile(dir, "extension/src/main-hook.js", '"use strict";\n');
  writeFile(dir, "extension/src/lib/graphql-parser.js", '"use strict";\n');
  writeFile(dir, "extension/src/lib/matcher.js", '"use strict";\n');
  writeFile(dir, "extension/src/lib/sources.js", '"use strict";\n');
  writeFile(dir, "extension/src/lib/chime.js", '"use strict";\n');
  writeFile(
    dir,
    "extension/src/background.js",
    backgroundJs ??
      `"use strict";\n// https://example.com comment with importScripts("fake.js")\nif (typeof importScripts === "function") {\n  importScripts("lib/matcher.js", "lib/sources.js", "lib/chime.js");\n}\n`
  );

  // Outside extension/ — must never be packaged.
  writeFile(dir, "README.md", "# Readme\n");
  writeFile(dir, "docs/popup.png", TINY_PNG);

  // Junk files inside extension/ — must always be excluded.
  writeFile(dir, "extension/.DS_Store", "junk");
  writeFile(dir, "extension/.hidden/secret.txt", "junk");
  writeFile(dir, "extension/Thumbs.db", "junk");
  writeFile(dir, "extension/src/debug.map", "junk");
  writeFile(dir, "extension/src/old.bak", "junk");
  writeFile(dir, "extension/src/old.orig", "junk");
  writeFile(dir, "extension/src/old.swp", "junk");
  writeFile(dir, "extension/src/old.tmp", "junk");
  writeFile(dir, "extension/key.pem", "junk");
  writeFile(dir, "extension/prev.crx", "junk");
  writeFile(dir, "extension/prev.zip", "junk");
  writeFile(dir, "extension/prev.xpi", "junk");

  return { dir, defaults };
}

function runPack(args) {
  return spawnSync(process.execPath, [PACK_SCRIPT, ...args], {
    encoding: "utf8",
  });
}

function parseZipHeaders(zipBuf) {
  // Locate EOCD at end (no comment).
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
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extAttrs = zipBuf.readUInt32LE(ptr + 38);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, "LFH signature");
    assert.equal(zipBuf.readUInt16LE(localOffset + 6), 0x0800, "LFH UTF-8 flag");
    assert.equal(zipBuf.readUInt16LE(localOffset + 10), 0x0000, "LFH DOS time");
    assert.equal(zipBuf.readUInt16LE(localOffset + 12), 0x0021, "LFH DOS date");

    entries.push({ name, flags, method, dosTime, dosDate, compSize, uncompSize, extAttrs });
    ptr += 46 + nameLen;
  }
  return entries;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function hasUnzip() {
  return spawnSync("unzip", ["-v"], { encoding: "utf8" }).status === 0;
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

  assert.match(res1.stdout, new RegExp(`x-link-radar-chrome\\.zip.*entries.*compressed.*uncompressed.*sha256=${chromeHash}`));
  assert.match(res1.stdout, new RegExp(`x-link-radar-firefox\\.zip.*entries.*compressed.*uncompressed.*sha256=${firefoxHash}`));

  const chromeEntries = parseZipHeaders(chromeBuf);
  const firefoxEntries = parseZipHeaders(firefoxBuf);
  const chromeNames = chromeEntries.map((e) => e.name);
  const firefoxNames = firefoxEntries.map((e) => e.name);

  // Sorted POSIX names, manifest.json at root (never wrapped in extension/).
  assert.deepEqual(chromeNames, [...chromeNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.deepEqual(firefoxNames, [...firefoxNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.ok(chromeNames.includes("manifest.json"));
  assert.ok(firefoxNames.includes("manifest.json"));
  assert.ok(chromeNames.every((n) => !n.startsWith("extension/") && !n.includes("\\")));
  assert.ok(firefoxNames.every((n) => !n.startsWith("extension/") && !n.includes("\\")));

  // Fixed DOS metadata, UTF-8 flag, and UNIX 0o100644 mode on all entries.
  for (const e of [...chromeEntries, ...firefoxEntries]) {
    assert.equal(e.flags, 0x0800);
    assert.equal(e.dosTime, 0x0000);
    assert.equal(e.dosDate, 0x0021);
    assert.equal(e.extAttrs >>> 16, 0o100644);
    assert.ok(e.method === 0 || e.method === 8);
  }

  // Exclusions in both ZIPs.
  const alwaysExcluded = [
    "manifest.firefox.json",
    ".DS_Store",
    ".hidden/secret.txt",
    "Thumbs.db",
    "src/debug.map",
    "src/old.bak",
    "src/old.orig",
    "src/old.swp",
    "src/old.tmp",
    "key.pem",
    "prev.crx",
    "prev.zip",
    "prev.xpi",
    "README.md",
    "docs/popup.png",
  ];
  for (const bad of alwaysExcluded) {
    assert.ok(!chromeNames.includes(bad), `Chrome ZIP must exclude ${bad}`);
    assert.ok(!firefoxNames.includes(bad), `Firefox ZIP must exclude ${bad}`);
  }

  // Offscreen files present in Chrome ZIP, excluded from Firefox ZIP.
  assert.ok(chromeNames.includes("src/offscreen.html"));
  assert.ok(chromeNames.includes("src/offscreen.js"));
  assert.ok(!firefoxNames.includes("src/offscreen.html"));
  assert.ok(!firefoxNames.includes("src/offscreen.js"));

  // Validate with system unzip if available.
  if (hasUnzip()) {
    execFileSync("unzip", ["-tq", chromeZipPath]);
    execFileSync("unzip", ["-tq", firefoxZipPath]);
    const chromeManifestInZip = JSON.parse(
      execFileSync("unzip", ["-p", chromeZipPath, "manifest.json"], { encoding: "utf8" })
    );
    const firefoxManifestInZip = JSON.parse(
      execFileSync("unzip", ["-p", firefoxZipPath, "manifest.json"], { encoding: "utf8" })
    );
    assert.deepEqual(chromeManifestInZip, defaults.chrome);
    assert.deepEqual(firefoxManifestInZip, defaults.firefox);
  }

  // Determinism across file mtime changes.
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

test("fails on version mismatch", (t) => {
  const defaults = makeBaseManifests();
  defaults.firefox.version = "1.2.1";
  const { dir } = createFixture(t, {
    chromeManifest: defaults.chrome,
    firefoxManifest: defaults.firefox,
  });
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Version mismatch/);
});

test("fails on invalid version format", (t) => {
  const defaults = makeBaseManifests();
  defaults.chrome.version = "1.02.0";
  defaults.firefox.version = "1.02.0";
  const { dir } = createFixture(t, {
    chromeManifest: defaults.chrome,
    firefoxManifest: defaults.firefox,
    pkg: { name: "x-link-radar", version: "1.02.0" },
  });
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Invalid version/);
});

test("fails on missing referenced file", (t) => {
  const { dir } = createFixture(t);
  fs.unlinkSync(path.join(dir, "extension/src/lib/sources.js"));
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /missing referenced file.*src\/lib\/sources\.js/);
});

test("fails on description > 132 chars", (t) => {
  const defaults = makeBaseManifests();
  const tooLong = "x".repeat(133);
  defaults.chrome.description = tooLong;
  defaults.firefox.description = tooLong;
  const { dir } = createFixture(t, {
    chromeManifest: defaults.chrome,
    firefoxManifest: defaults.firefox,
  });
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /description exceeds 132 chars/);
});

test("fails on manifest parity mismatch", (t) => {
  const defaults = makeBaseManifests();
  defaults.firefox.optional_host_permissions = [];
  const { dir } = createFixture(t, {
    chromeManifest: defaults.chrome,
    firefoxManifest: defaults.firefox,
  });
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Manifest parity mismatch in optional_host_permissions/);
});

test("fails on importScripts mismatch", (t) => {
  const { dir } = createFixture(t, {
    backgroundJs: `"use strict";\nimportScripts("lib/matcher.js", "lib/chime.js");\n`,
  });
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /importScripts parity mismatch/);
});

test("fails on target-specific manifest invariants", (t) => {
  const defaults = makeBaseManifests();
  defaults.chrome.browser_specific_settings = { gecko: { id: "bad@example" } };
  defaults.firefox.minimum_chrome_version = "120";
  defaults.firefox.permissions.push("offscreen");
  delete defaults.firefox.browser_specific_settings.gecko.data_collection_permissions;
  const { dir } = createFixture(t, {
    chromeManifest: defaults.chrome,
    firefoxManifest: defaults.firefox,
  });
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /must not contain browser_specific_settings/);
  assert.match(res.stderr, /must not contain minimum_chrome_version/);
  assert.match(res.stderr, /must not include "offscreen" permission/);
  assert.match(res.stderr, /data_collection_permissions\.required/);
});

test("fails on invalid JSON", (t) => {
  const { dir } = createFixture(t);
  writeFile(dir, "extension/manifest.json", "{ broken json");
  const res = runPack(["--root", dir, "--check"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Invalid JSON in extension\/manifest\.json/);
});

test("real repo package.json and manifests have v1.2.0 metadata parity", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const chrome = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "extension/manifest.json"), "utf8")
  );
  const firefox = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "extension/manifest.firefox.json"), "utf8")
  );

  assert.equal(pkg.version, "1.2.0");
  assert.equal(chrome.version, "1.2.0");
  assert.equal(firefox.version, "1.2.0");
  assert.ok(chrome.description.length <= 132);
  assert.equal(chrome.description, firefox.description);
  assert.equal(pkg.description, chrome.description);
  assert.equal(chrome.homepage_url, firefox.homepage_url);
  assert.deepEqual(chrome.optional_host_permissions, ["https://api.bsky.app/*"]);
  assert.deepEqual(firefox.optional_host_permissions, ["https://api.bsky.app/*"]);
  assert.deepEqual(firefox.browser_specific_settings.gecko, {
    id: "x-link-radar@bathilymamadou-spec",
    strict_min_version: "140.0",
    data_collection_permissions: {
      required: ["none"],
    },
  });
});
