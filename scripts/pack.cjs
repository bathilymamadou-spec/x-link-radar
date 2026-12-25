"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const CHROME_ZIP_NAME = "x-link-radar-chrome.zip";
const FIREFOX_ZIP_NAME = "x-link-radar-firefox.zip";
const VERSION_RE = /^\d+(\.\d+){0,3}$/;
const MAX_NAME_LEN = 75;
const MAX_DESC_LEN = 132;
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021; // 1980-01-01
const UTF8_FLAG = 0x0800;
const UNIX_FILE_MODE = 0o100644;
const VERSION_MADE_BY = (3 << 8) | 20; // UNIX, PKZIP 2.0
const VERSION_NEEDED = 20;

const ALWAYS_EXCLUDED_EXTS = new Set([
  ".map",
  ".bak",
  ".orig",
  ".swp",
  ".tmp",
  ".pem",
  ".crx",
  ".zip",
  ".xpi",
]);
const FIREFOX_EXCLUDED_PATHS = new Set([
  "src/offscreen.html",
  "src/offscreen.js",
]);

// Standard IEEE 802.3 CRC-32 lookup table.
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isPlainObject(val) {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function canonicalize(val) {
  if (Array.isArray(val)) return val.map(canonicalize);
  if (!isPlainObject(val)) return val;
  const out = {};
  for (const key of Object.keys(val).sort()) {
    out[key] = canonicalize(val[key]);
  }
  return out;
}

function stableJson(val) {
  return JSON.stringify(canonicalize(val));
}

function comparePosix(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function parseArgs(argv) {
  let checkOnly = false;
  let rootDir = path.resolve(__dirname, "..");
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      checkOnly = true;
    } else if (arg === "--root") {
      const next = argv[++i];
      if (!next) throw new Error("Missing directory argument after --root");
      rootDir = path.resolve(next);
    } else if (arg.startsWith("--root=")) {
      const value = arg.slice("--root=".length);
      if (!value) throw new Error("Missing directory argument after --root=");
      rootDir = path.resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { checkOnly, rootDir };
}

function readJsonFile(filePath, label, errors) {
  if (!fs.existsSync(filePath)) {
    errors.push(`Missing JSON file: ${label}`);
    return null;
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    errors.push(`Cannot read ${label}: ${err.message}`);
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    errors.push(`Invalid JSON in ${label}: ${err.message}`);
    return null;
  }
  if (!isPlainObject(parsed)) {
    errors.push(`${label} must contain a JSON object at top level`);
    return null;
  }
  return parsed;
}

function isValidVersion(version) {
  if (typeof version !== "string" || !VERSION_RE.test(version)) return false;
  return version.split(".").every((part) => {
    if (part.length > 1 && part.startsWith("0")) return false;
    const num = Number(part);
    return Number.isInteger(num) && num >= 0 && num <= 65535;
  });
}

function shouldExcludeBase(relPosix) {
  if (relPosix === "manifest.firefox.json") return true;
  const parts = relPosix.split("/");
  if (parts.some((segment) => segment.startsWith("."))) return true;
  const base = parts[parts.length - 1];
  const lower = base.toLowerCase();
  if (lower === "thumbs.db") return true;
  const ext = path.posix.extname(lower);
  if (ALWAYS_EXCLUDED_EXTS.has(ext)) return true;
  return false;
}

function collectExtensionFiles(extensionDir) {
  const files = new Map();
  function walk(absDir, relPrefix) {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    entries.sort((a, b) => comparePosix(a.name, b.name));
    for (const entry of entries) {
      const absPath = path.join(absDir, entry.name);
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw new Error(`Refusing to package symlink inside extension/: ${relPosix}`);
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue;
        walk(absPath, relPosix);
      } else if (entry.isFile()) {
        if (shouldExcludeBase(relPosix)) continue;
        files.set(relPosix, fs.readFileSync(absPath));
      }
    }
  }
  walk(extensionDir, "");
  return files;
}

function normalizeManifestPath(ref) {
  if (typeof ref !== "string" || ref.length === 0) return null;
  if (ref.includes("\\") || ref.startsWith("/") || ref.includes("\0")) return null;
  const stripped = ref.replace(/^\.\//, "");
  const normalized = path.posix.normalize(stripped);
  if (normalized === "." || normalized.startsWith("..") || normalized.startsWith("/")) {
    return null;
  }
  return normalized;
}

function collectReferencedFiles(manifest) {
  const refs = [];
  const add = (value, field) => {
    if (value !== undefined) refs.push({ value, field });
  };
  if (isPlainObject(manifest.icons)) {
    for (const [size, p] of Object.entries(manifest.icons)) {
      add(p, `icons.${size}`);
    }
  }
  if (isPlainObject(manifest.action)) {
    if (manifest.action.default_popup !== undefined) {
      add(manifest.action.default_popup, "action.default_popup");
    }
    if (typeof manifest.action.default_icon === "string") {
      add(manifest.action.default_icon, "action.default_icon");
    } else if (isPlainObject(manifest.action.default_icon)) {
      for (const [size, p] of Object.entries(manifest.action.default_icon)) {
        add(p, `action.default_icon.${size}`);
      }
    }
  }
  if (isPlainObject(manifest.background)) {
    if (manifest.background.service_worker !== undefined) {
      add(manifest.background.service_worker, "background.service_worker");
    }
    if (Array.isArray(manifest.background.scripts)) {
      manifest.background.scripts.forEach((p, idx) => {
        add(p, `background.scripts[${idx}]`);
      });
    }
  }
  if (Array.isArray(manifest.content_scripts)) {
    manifest.content_scripts.forEach((cs, csIdx) => {
      if (!isPlainObject(cs)) return;
      if (Array.isArray(cs.js)) {
        cs.js.forEach((p, jIdx) => add(p, `content_scripts[${csIdx}].js[${jIdx}]`));
      }
      if (Array.isArray(cs.css)) {
        cs.css.forEach((p, cIdx) => add(p, `content_scripts[${csIdx}].css[${cIdx}]`));
      }
    });
  }
  return refs;
}

function stripJsComments(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const sc = source[i];
        out += sc;
        i++;
        if (sc === "\\" && i < len) {
          out += source[i];
          i++;
        } else if (sc === quote) {
          break;
        }
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function parseImportScriptsArgs(argListText) {
  const args = [];
  let i = 0;
  const len = argListText.length;
  while (i < len) {
    while (i < len && /[\s,]/.test(argListText[i])) i++;
    if (i >= len) break;
    const quote = argListText[i];
    if (quote !== '"' && quote !== "'") {
      return { ok: false, error: `Non-literal argument in importScripts(${argListText.trim()})` };
    }
    i++;
    let value = "";
    let closed = false;
    while (i < len) {
      const ch = argListText[i];
      if (ch === "\\") {
        if (i + 1 >= len) {
          return { ok: false, error: "Unterminated escape in importScripts()" };
        }
        value += argListText[i + 1];
        i += 2;
      } else if (ch === quote) {
        closed = true;
        i++;
        break;
      } else {
        value += ch;
        i++;
      }
    }
    if (!closed) {
      return { ok: false, error: "Unterminated string literal in importScripts()" };
    }
    while (i < len && /\s/.test(argListText[i])) i++;
    if (i < len && argListText[i] !== ",") {
      return {
        ok: false,
        error: `Unsupported expression in importScripts(${argListText.trim()})`,
      };
    }
    args.push(value);
  }
  return { ok: true, args };
}

function extractImportScripts(source, workerPath) {
  const code = stripJsComments(source);
  const results = [];
  const workerDir = path.posix.dirname(workerPath);
  const re = /(?<![.\w$])importScripts\s*\(/g;
  let match;
  while ((match = re.exec(code)) !== null) {
    // Ignore function definitions such as "function importScripts(...)".
    const before = code.slice(0, match.index).trimEnd();
    if (before.endsWith("function")) continue;
    let i = match.index + match[0].length;
    let depth = 1;
    let inQuote = null;
    while (i < code.length && depth > 0) {
      const ch = code[i];
      if (inQuote) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === inQuote) inQuote = null;
      } else {
        if (ch === '"' || ch === "'" || ch === "`") {
          inQuote = ch;
        } else if (ch === "(") {
          depth++;
        } else if (ch === ")") {
          depth--;
          if (depth === 0) break;
        }
      }
      i++;
    }
    if (depth !== 0) {
      return { ok: false, error: "Unterminated importScripts(...) call" };
    }
    const inner = code.slice(match.index + match[0].length, i);
    const parsed = parseImportScriptsArgs(inner);
    if (!parsed.ok) return parsed;
    for (const rawArg of parsed.args) {
      const resolved = normalizeManifestPath(
        workerDir === "." ? rawArg : path.posix.join(workerDir, rawArg)
      );
      if (!resolved) {
        return { ok: false, error: `Invalid importScripts path: "${rawArg}"` };
      }
      results.push(resolved);
    }
    re.lastIndex = i + 1;
  }
  return { ok: true, scripts: results };
}

function normalizePermArray(arr) {
  if (!Array.isArray(arr)) return [];
  return Array.from(new Set(arr)).sort(comparePosix);
}

function runPreflight(rootDir) {
  const errors = [];
  const extensionDir = path.join(rootDir, "extension");
  if (!fs.existsSync(extensionDir) || !fs.statSync(extensionDir).isDirectory()) {
    return {
      errors: [`Missing extension directory: ${extensionDir}`],
      chromeFiles: null,
      firefoxFiles: null,
    };
  }

  // Check 1: Valid JSON for package.json, manifest.json, manifest.firefox.json.
  const pkg = readJsonFile(path.join(rootDir, "package.json"), "package.json", errors);
  const chromeManifest = readJsonFile(
    path.join(extensionDir, "manifest.json"),
    "extension/manifest.json",
    errors
  );
  const firefoxManifest = readJsonFile(
    path.join(extensionDir, "manifest.firefox.json"),
    "extension/manifest.firefox.json",
    errors
  );

  if (!pkg || !chromeManifest || !firefoxManifest) {
    return { errors, chromeFiles: null, firefoxFiles: null };
  }

  // Check 2: 3-way version parity + valid extension version format.
  const versions = {
    "package.json": pkg.version,
    "extension/manifest.json": chromeManifest.version,
    "extension/manifest.firefox.json": firefoxManifest.version,
  };
  for (const [label, version] of Object.entries(versions)) {
    if (!isValidVersion(version)) {
      errors.push(`Invalid version "${version}" in ${label} (expected ^\\d+(\\.\\d+){0,3}$, parts 0-65535, no leading zeros)`);
    }
  }
  if (
    chromeManifest.version !== pkg.version ||
    firefoxManifest.version !== pkg.version
  ) {
    errors.push(
      `Version mismatch: package.json=${pkg.version}, extension/manifest.json=${chromeManifest.version}, extension/manifest.firefox.json=${firefoxManifest.version}`
    );
  }

  // Check 3: MV3 + store name/description length limits.
  for (const [label, manifest] of [
    ["extension/manifest.json", chromeManifest],
    ["extension/manifest.firefox.json", firefoxManifest],
  ]) {
    if (manifest.manifest_version !== 3) {
      errors.push(`${label}: manifest_version must be 3 (got ${manifest.manifest_version})`);
    }
    if (typeof manifest.name !== "string" || manifest.name.trim().length === 0) {
      errors.push(`${label}: name must be a non-empty string`);
    } else if (manifest.name.length > MAX_NAME_LEN) {
      errors.push(`${label}: name exceeds ${MAX_NAME_LEN} chars (${manifest.name.length})`);
    }
    if (
      typeof manifest.description !== "string" ||
      manifest.description.trim().length === 0
    ) {
      errors.push(`${label}: description must be a non-empty string`);
    } else if (manifest.description.length > MAX_DESC_LEN) {
      errors.push(
        `${label}: description exceeds ${MAX_DESC_LEN} chars (${manifest.description.length})`
      );
    }
  }

  // Check 4: Target-specific invariants.
  if (
    !isPlainObject(chromeManifest.background) ||
    typeof chromeManifest.background.service_worker !== "string" ||
    chromeManifest.background.service_worker.length === 0
  ) {
    errors.push("extension/manifest.json: must define background.service_worker");
  }
  if (Object.prototype.hasOwnProperty.call(chromeManifest, "browser_specific_settings")) {
    errors.push("extension/manifest.json: must not contain browser_specific_settings");
  }

  if (
    !isPlainObject(firefoxManifest.background) ||
    !Array.isArray(firefoxManifest.background.scripts) ||
    firefoxManifest.background.scripts.length === 0 ||
    !firefoxManifest.background.scripts.every(
      (s) => typeof s === "string" && s.length > 0
    )
  ) {
    errors.push("extension/manifest.firefox.json: must define non-empty background.scripts array");
  }
  const gecko = firefoxManifest.browser_specific_settings?.gecko;
  if (!isPlainObject(gecko) || typeof gecko.id !== "string" || gecko.id.trim().length === 0) {
    errors.push("extension/manifest.firefox.json: must define browser_specific_settings.gecko.id");
  }
  if (
    !isPlainObject(gecko?.data_collection_permissions) ||
    !Array.isArray(gecko.data_collection_permissions.required) ||
    gecko.data_collection_permissions.required.length === 0
  ) {
    errors.push(
      "extension/manifest.firefox.json: must define browser_specific_settings.gecko.data_collection_permissions.required"
    );
  }
  if (Object.prototype.hasOwnProperty.call(firefoxManifest, "minimum_chrome_version")) {
    errors.push("extension/manifest.firefox.json: must not contain minimum_chrome_version");
  }
  if (
    Array.isArray(firefoxManifest.permissions) &&
    firefoxManifest.permissions.includes("offscreen")
  ) {
    errors.push('extension/manifest.firefox.json: must not include "offscreen" permission');
  }

  // Build entry maps (Chrome uses manifest.json; Firefox swaps manifest.firefox.json -> manifest.json).
  let chromeFiles;
  try {
    chromeFiles = collectExtensionFiles(extensionDir);
  } catch (err) {
    errors.push(err.message);
    return { errors, chromeFiles: null, firefoxFiles: null };
  }
  const firefoxRawManifest = fs.readFileSync(
    path.join(extensionDir, "manifest.firefox.json")
  );
  const firefoxFiles = new Map();
  for (const [relPosix, buf] of chromeFiles.entries()) {
    if (FIREFOX_EXCLUDED_PATHS.has(relPosix)) continue;
    firefoxFiles.set(relPosix, buf);
  }
  firefoxFiles.set("manifest.json", firefoxRawManifest);

  for (const excluded of FIREFOX_EXCLUDED_PATHS) {
    if (firefoxFiles.has(excluded)) {
      errors.push(`Firefox ZIP must exclude ${excluded}`);
    }
  }

  // Check 5: Every referenced file exists in its target ZIP entry map.
  for (const [label, manifest, fileMap] of [
    ["extension/manifest.json", chromeManifest, chromeFiles],
    ["extension/manifest.firefox.json", firefoxManifest, firefoxFiles],
  ]) {
    for (const { value, field } of collectReferencedFiles(manifest)) {
      const normalized = normalizeManifestPath(value);
      if (!normalized) {
        errors.push(`${label}: invalid file reference in ${field}: "${value}"`);
      } else if (!fileMap.has(normalized)) {
        errors.push(`${label}: missing referenced file for ${field}: ${normalized}`);
      }
    }
  }

  // Check 6: Cross-manifest parity guard.
  const chromePermsNoOffscreen = normalizePermArray(chromeManifest.permissions).filter(
    (p) => p !== "offscreen"
  );
  const firefoxPerms = normalizePermArray(firefoxManifest.permissions);
  if (stableJson(chromePermsNoOffscreen) !== stableJson(firefoxPerms)) {
    errors.push(
      `Manifest parity mismatch in permissions (Chrome minus offscreen vs Firefox): ${stableJson(chromePermsNoOffscreen)} vs ${stableJson(firefoxPerms)}`
    );
  }
  for (const field of ["host_permissions", "optional_host_permissions"]) {
    const cVal = normalizePermArray(chromeManifest[field]);
    const fVal = normalizePermArray(firefoxManifest[field]);
    if (stableJson(cVal) !== stableJson(fVal)) {
      errors.push(
        `Manifest parity mismatch in ${field}: ${stableJson(cVal)} vs ${stableJson(fVal)}`
      );
    }
  }
  for (const field of ["content_scripts", "icons", "name", "description", "homepage_url"]) {
    if (stableJson(chromeManifest[field]) !== stableJson(firefoxManifest[field])) {
      errors.push(`Manifest parity mismatch in ${field}`);
    }
  }

  // Check 7: background.js importScripts(...) parity with Firefox background.scripts (minus worker).
  const workerPath = normalizeManifestPath(chromeManifest.background?.service_worker);
  if (
    workerPath &&
    chromeFiles.has(workerPath) &&
    Array.isArray(firefoxManifest.background?.scripts)
  ) {
    const workerSource = chromeFiles.get(workerPath).toString("utf8");
    const parsedImports = extractImportScripts(workerSource, workerPath);
    if (!parsedImports.ok) {
      errors.push(`${workerPath}: ${parsedImports.error}`);
    } else {
      const ffScripts = firefoxManifest.background.scripts
        .map(normalizeManifestPath)
        .filter(Boolean);
      const ffWithoutWorker = ffScripts.filter((s) => s !== workerPath);
      if (stableJson(parsedImports.scripts) !== stableJson(ffWithoutWorker)) {
        errors.push(
          `importScripts parity mismatch: ${workerPath} imports ${JSON.stringify(parsedImports.scripts)} but Firefox background.scripts (minus ${workerPath}) has ${JSON.stringify(ffWithoutWorker)}`
        );
      }
      if (!ffScripts.includes(workerPath)) {
        errors.push(
          `extension/manifest.firefox.json: background.scripts must include ${workerPath}`
        );
      } else if (ffScripts[ffScripts.length - 1] !== workerPath) {
        errors.push(
          `extension/manifest.firefox.json: ${workerPath} must be the last entry in background.scripts`
        );
      }
    }
  }

  return { errors, chromeFiles, firefoxFiles };
}

function buildZipBuffer(fileMap) {
  const names = Array.from(fileMap.keys()).sort(comparePosix);
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  let totalUncompressed = 0;

  for (const name of names) {
    const raw = fileMap.get(name);
    const nameBuf = Buffer.from(name, "utf8");
    const checksum = crc32(raw);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(VERSION_NEEDED, 4);
    lfh.writeUInt16LE(UTF8_FLAG, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(DOS_TIME, 10);
    lfh.writeUInt16LE(DOS_DATE, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(VERSION_MADE_BY, 4);
    cdh.writeUInt16LE(VERSION_NEEDED, 6);
    cdh.writeUInt16LE(UTF8_FLAG, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(DOS_TIME, 12);
    cdh.writeUInt16LE(DOS_DATE, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE((UNIX_FILE_MODE << 16) >>> 0, 38);
    cdh.writeUInt32LE(localOffset, 42);

    localParts.push(lfh, nameBuf, payload);
    centralParts.push(cdh, nameBuf);
    localOffset += lfh.length + nameBuf.length + payload.length;
    totalUncompressed += raw.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  const zipBuffer = Buffer.concat([...localParts, centralDir, eocd]);
  const sha256 = crypto.createHash("sha256").update(zipBuffer).digest("hex");

  return {
    buffer: zipBuffer,
    entries: names.length,
    uncompressedBytes: totalUncompressed,
    compressedBytes: zipBuffer.length,
    sha256,
  };
}

function writeAtomic(filePath, buffer) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.tmp-${path.basename(filePath)}-${process.pid}`);
  try {
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

function main() {
  const { checkOnly, rootDir } = parseArgs(process.argv.slice(2));
  const { errors, chromeFiles, firefoxFiles } = runPreflight(rootDir);

  if (errors.length > 0) {
    console.error("Packaging preflight failed:");
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  const targets = [
    { name: CHROME_ZIP_NAME, files: chromeFiles },
    { name: FIREFOX_ZIP_NAME, files: firefoxFiles },
  ];

  const distDir = path.join(rootDir, "dist");
  if (!checkOnly) {
    fs.mkdirSync(distDir, { recursive: true });
  }

  for (const target of targets) {
    const built = buildZipBuffer(target.files);
    if (!checkOnly) {
      writeAtomic(path.join(distDir, target.name), built.buffer);
    }
    const modeLabel = checkOnly ? "check" : `dist/${target.name}`;
    console.log(
      `${target.name} (${modeLabel}): ${built.entries} entries, ${built.compressedBytes} bytes compressed, ${built.uncompressedBytes} bytes uncompressed, sha256=${built.sha256}`
    );
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  buildZipBuffer,
  crc32,
  extractImportScripts,
  runPreflight,
};
