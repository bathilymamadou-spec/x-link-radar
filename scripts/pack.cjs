"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const TARGETS = { chrome: "x-link-radar-chrome.zip", firefox: "x-link-radar-firefox.zip" };
const VERSION_RE = /^\d+(\.\d+){0,3}$/;
const EXCLUDED_EXTS = new Set([".map", ".bak", ".orig", ".swp", ".tmp", ".pem", ".crx", ".zip", ".xpi"]);
const FIREFOX_EXCLUDED = new Set(["src/offscreen.html", "src/offscreen.js"]);

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let b = 0; b < 8; b++) i = (i & 1) ? 0xedb88320 ^ (i >>> 1) : i >>> 1;
  return i >>> 0;
});

function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const normPerms = (a) => (Array.isArray(a) ? Array.from(new Set(a)).sort(cmp) : []);
const canonical = (v) =>
  Array.isArray(v) ? v.map(canonical) : isObj(v) ? Object.fromEntries(Object.keys(v).sort(cmp).map((k) => [k, canonical(v[k])])) : v;
const stableJson = (v) => JSON.stringify(canonical(v));
const isValidVersion = (v) =>
  typeof v === "string" && VERSION_RE.test(v) && v.split(".").every((p) => !(p.length > 1 && p.startsWith("0")) && Number(p) <= 65535);

function parseArgs(argv) {
  let checkOnly = false, rootDir = path.resolve(__dirname, "..");
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") checkOnly = true;
    else if (arg === "--root" || arg.startsWith("--root=")) {
      const val = arg === "--root" ? argv[++i] : arg.slice(7);
      if (!val) throw new Error(`Missing directory argument after ${arg}`);
      rootDir = path.resolve(val);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return { checkOnly, rootDir };
}

function readJson(filePath, label, errors) {
  if (!fs.existsSync(filePath)) return errors.push(`Missing JSON file: ${label}`), null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return isObj(parsed) ? parsed : (errors.push(`${label} must contain a JSON object at top level`), null);
  } catch (err) {
    return errors.push(`Invalid JSON in ${label}: ${err.message}`), null;
  }
}

function normPath(ref) {
  if (typeof ref !== "string" || !ref || ref.includes("\\") || ref.startsWith("/") || ref.includes("\0")) return null;
  const n = path.posix.normalize(ref.replace(/^\.\//, ""));
  return n === "." || n.startsWith("..") || n.startsWith("/") ? null : n;
}

function collectExtensionFiles(extensionDir) {
  const files = new Map();
  (function walk(dir, prefix) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmp(a.name, b.name))) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isSymbolicLink()) throw new Error(`Refusing to package symlink inside extension/: ${rel}`);
      if (e.isDirectory()) { if (!e.name.startsWith(".")) walk(path.join(dir, e.name), rel); }
      else if (e.isFile()) {
        const lower = e.name.toLowerCase();
        if (rel === "manifest.firefox.json" || e.name.startsWith(".") || lower === "thumbs.db") continue;
        if (!EXCLUDED_EXTS.has(path.posix.extname(lower))) files.set(rel, fs.readFileSync(path.join(dir, e.name)));
      }
    }
  })(extensionDir, "");
  return files;
}

function collectReferencedFiles(m) {
  const refs = [];
  const add = (value, field) => value !== undefined && refs.push({ value, field });
  const addMap = (obj, base) => isObj(obj) && Object.entries(obj).forEach(([k, v]) => add(v, `${base}.${k}`));
  const addArr = (arr, base) => Array.isArray(arr) && arr.forEach((v, i) => add(v, `${base}[${i}]`));
  addMap(m.icons, "icons");
  if (isObj(m.action)) {
    add(m.action.default_popup, "action.default_popup");
    if (typeof m.action.default_icon === "string") add(m.action.default_icon, "action.default_icon");
    else addMap(m.action.default_icon, "action.default_icon");
  }
  if (isObj(m.background)) {
    add(m.background.service_worker, "background.service_worker");
    addArr(m.background.scripts, "background.scripts");
  }
  if (Array.isArray(m.content_scripts)) {
    m.content_scripts.forEach((cs, i) => {
      if (isObj(cs)) { addArr(cs.js, `content_scripts[${i}].js`); addArr(cs.css, `content_scripts[${i}].css`); }
    });
  }
  return refs;
}

// Browsers refuse the whole extension if default_locale and _locales don't agree.
function checkLocales(extDir, manifest, errors) {
  const dir = path.join(extDir, "_locales"), fallback = manifest.default_locale;
  const locales = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => !name.startsWith(".")).sort(cmp) : [];
  if (fallback === undefined && !locales.length) return;
  if (typeof fallback !== "string" || !locales.includes(fallback)) {
    errors.push(`extension: default_locale is ${JSON.stringify(fallback)}, missing _locales/${fallback}/messages.json`);
    return;
  }
  const all = new Map(locales.map((name) => [name, readJson(path.join(dir, name, "messages.json"), `extension/_locales/${name}/messages.json`, errors) || {}]));
  const expected = Object.keys(all.get(fallback));
  for (const [name, messages] of all) {
    for (const key of expected) if (!Object.hasOwn(messages, key)) errors.push(`extension/_locales/${name}: missing message "${key}"`);
    for (const key of Object.keys(messages)) if (!expected.includes(key)) errors.push(`extension/_locales/${name}: unknown message "${key}"`);
    const key = /^__MSG_(\w+)__$/.exec(manifest.description)?.[1];
    if (!key) continue;
    const text = messages[key]?.message;
    if (typeof text !== "string" || !text.trim()) errors.push(`extension: no description in ${name}`);
    else if (text.length > 132) errors.push(`extension: description exceeds 132 chars (${text.length}) in ${name}`);
  }
}

function runPreflight(rootDir) {
  const errors = [];
  const check = (ok, msg) => !ok && errors.push(msg);
  const extDir = path.join(rootDir, "extension");
  if (!fs.existsSync(extDir) || !fs.statSync(extDir).isDirectory()) {
    return { errors: [`Missing extension directory: ${extDir}`], chromeFiles: null, firefoxFiles: null };
  }

  const pkg = readJson(path.join(rootDir, "package.json"), "package.json", errors);
  const chrome = readJson(path.join(extDir, "manifest.json"), "extension/manifest.json", errors);
  const firefox = readJson(path.join(extDir, "manifest.firefox.json"), "extension/manifest.firefox.json", errors);
  if (!pkg || !chrome || !firefox) return { errors, chromeFiles: null, firefoxFiles: null };

  // 3-way version parity + format, MV3, store limits.
  for (const [label, v] of [["package.json", pkg.version], ["extension/manifest.json", chrome.version], ["extension/manifest.firefox.json", firefox.version]]) {
    check(isValidVersion(v), `Invalid version "${v}" in ${label}`);
  }
  check(
    chrome.version === pkg.version && firefox.version === pkg.version,
    `Version mismatch: package.json=${pkg.version}, extension/manifest.json=${chrome.version}, extension/manifest.firefox.json=${firefox.version}`
  );
  const manifests = [["extension/manifest.json", chrome], ["extension/manifest.firefox.json", firefox]];
  for (const [label, m] of manifests) {
    check(m.manifest_version === 3, `${label}: manifest_version must be 3 (got ${m.manifest_version})`);
    check(typeof m.name === "string" && m.name.trim().length > 0, `${label}: name must be a non-empty string`);
    if (typeof m.name === "string") check(m.name.length <= 75, `${label}: name exceeds 75 chars (${m.name.length})`);
    check(typeof m.description === "string" && m.description.trim().length > 0, `${label}: description must be a non-empty string`);
    if (typeof m.description === "string") check(m.description.length <= 132, `${label}: description exceeds 132 chars (${m.description.length})`);
  }

  checkLocales(extDir, chrome, errors);

  // Target-specific invariants.
  const gecko = firefox.browser_specific_settings?.gecko;
  check(isObj(chrome.background) && typeof chrome.background.service_worker === "string" && chrome.background.service_worker.length > 0, "extension/manifest.json: must define background.service_worker");
  check(!Object.hasOwn(chrome, "browser_specific_settings"), "extension/manifest.json: must not contain browser_specific_settings");
  check(isObj(firefox.background) && Array.isArray(firefox.background.scripts) && firefox.background.scripts.length > 0 && firefox.background.scripts.every((s) => typeof s === "string" && s), "extension/manifest.firefox.json: must define non-empty background.scripts array");
  check(isObj(gecko) && typeof gecko.id === "string" && gecko.id.trim().length > 0, "extension/manifest.firefox.json: must define browser_specific_settings.gecko.id");
  check(isObj(gecko?.data_collection_permissions) && Array.isArray(gecko.data_collection_permissions.required) && gecko.data_collection_permissions.required.length > 0, "extension/manifest.firefox.json: must define browser_specific_settings.gecko.data_collection_permissions.required");
  if (gecko?.data_collection_permissions !== undefined) {
    const minVer = typeof gecko.strict_min_version === "string" ? parseFloat(gecko.strict_min_version) : NaN;
    check(Number.isFinite(minVer) && minVer >= 140, `extension/manifest.firefox.json: gecko.strict_min_version must be >= 140 when data_collection_permissions is present (got ${JSON.stringify(gecko.strict_min_version)})`);
  }
  check(!Object.hasOwn(firefox, "minimum_chrome_version"), "extension/manifest.firefox.json: must not contain minimum_chrome_version");
  check(!Array.isArray(firefox.permissions) || !firefox.permissions.includes("offscreen"), 'extension/manifest.firefox.json: must not include "offscreen" permission');

  // Build entry maps (Firefox swaps manifest.firefox.json -> manifest.json and excludes offscreen).
  let chromeFiles;
  try { chromeFiles = collectExtensionFiles(extDir); } catch (err) {
    return { errors: [...errors, err.message], chromeFiles: null, firefoxFiles: null };
  }
  const firefoxFiles = new Map([...chromeFiles].filter(([rel]) => !FIREFOX_EXCLUDED.has(rel)));
  firefoxFiles.set("manifest.json", fs.readFileSync(path.join(extDir, "manifest.firefox.json")));

  // Referenced files must exist in their target ZIP.
  for (const [label, m, fileMap] of [[manifests[0][0], chrome, chromeFiles], [manifests[1][0], firefox, firefoxFiles]]) {
    for (const { value, field } of collectReferencedFiles(m)) {
      const normalized = normPath(value);
      if (!normalized) errors.push(`${label}: invalid file reference in ${field}: "${value}"`);
      else if (!fileMap.has(normalized)) errors.push(`${label}: missing referenced file for ${field}: ${normalized}`);
    }
  }

  // Cross-manifest parity.
  const cPerms = normPerms(chrome.permissions).filter((p) => p !== "offscreen");
  const fPerms = normPerms(firefox.permissions);
  check(stableJson(cPerms) === stableJson(fPerms), `Manifest parity mismatch in permissions: ${stableJson(cPerms)} vs ${stableJson(fPerms)}`);
  for (const field of ["host_permissions", "optional_host_permissions"]) {
    const cVal = normPerms(chrome[field]), fVal = normPerms(firefox[field]);
    check(stableJson(cVal) === stableJson(fVal), `Manifest parity mismatch in ${field}: ${stableJson(cVal)} vs ${stableJson(fVal)}`);
  }
  for (const field of ["content_security_policy", "action", "content_scripts", "icons", "name", "description", "default_locale", "homepage_url"]) {
    check(stableJson(chrome[field]) === stableJson(firefox[field]), `Manifest parity mismatch in ${field}`);
  }
  return { errors, chromeFiles, firefoxFiles };
}

function buildZipBuffer(fileMap) {
  const names = Array.from(fileMap.keys()).sort(cmp);
  const localParts = [], centralParts = [];
  let offset = 0, uncompressedBytes = 0;

  for (const name of names) {
    const raw = fileMap.get(name), nameBuf = Buffer.from(name, "utf8");
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;

    // Shared 24-byte PKZIP metadata: verNeeded(20), UTF-8(0x0800), method, DOS 1980-01-01, CRC32, sizes, nameLen.
    const meta = Buffer.alloc(24);
    meta.writeUInt16LE(20, 0); meta.writeUInt16LE(0x0800, 2);
    meta.writeUInt16LE(useDeflate ? 8 : 0, 4); meta.writeUInt16LE(0x0021, 8);
    meta.writeUInt32LE(crc32(raw), 10); meta.writeUInt32LE(payload.length, 14);
    meta.writeUInt32LE(raw.length, 18); meta.writeUInt16LE(nameBuf.length, 22);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); meta.copy(lfh, 4);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); cdh.writeUInt16LE((3 << 8) | 20, 4);
    meta.copy(cdh, 6); cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38); cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, payload);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
    uncompressedBytes += raw.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10); eocd.writeUInt32LE(centralDir.length, 12); eocd.writeUInt32LE(offset, 16);

  const buffer = Buffer.concat([...localParts, centralDir, eocd]);
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  return { buffer, entries: names.length, uncompressedBytes, compressedBytes: buffer.length, sha256 };
}

function writeAtomic(filePath, buffer) {
  const tmp = path.join(path.dirname(filePath), `.tmp-${path.basename(filePath)}-${process.pid}`);
  try { fs.writeFileSync(tmp, buffer); fs.renameSync(tmp, filePath); } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    throw err;
  }
}

function main() {
  const { checkOnly, rootDir } = parseArgs(process.argv.slice(2));
  const { errors, chromeFiles, firefoxFiles } = runPreflight(rootDir);
  if (errors.length) { console.error("Packaging preflight failed:\n" + errors.map((e) => `  - ${e}`).join("\n")); process.exit(1); }
  const distDir = path.join(rootDir, "dist");
  if (!checkOnly) fs.mkdirSync(distDir, { recursive: true });
  for (const [name, files] of [[TARGETS.chrome, chromeFiles], [TARGETS.firefox, firefoxFiles]]) {
    const built = buildZipBuffer(files);
    if (!checkOnly) writeAtomic(path.join(distDir, name), built.buffer);
    console.log(`${name} (${checkOnly ? "check" : `dist/${name}`}): ${built.entries} entries, ${built.compressedBytes} bytes compressed, ${built.uncompressedBytes} bytes uncompressed, sha256=${built.sha256}`);
  }
}

if (require.main === module) { try { main(); } catch (err) { console.error(`Error: ${err.message}`); process.exit(1); } }

module.exports = { buildZipBuffer, crc32, runPreflight };
