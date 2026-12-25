(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.XLinkRadarQR = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  const MAX_URL_CHARS = 512;

  // ISO/IEC 18004 Table 9 — ECC Level M for Versions 1–18 (max 560 UTF-8 bytes).
  // Tuple: [totalCodewords, ecPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw, remainderBits]
  const VERSION_SPECS_M = Object.freeze([
    null,
    [26, 10, 1, 16, 0, 0, 0],    // v1  (21x21, max 14 bytes)
    [44, 16, 1, 28, 0, 0, 7],    // v2  (25x25, max 26 bytes)
    [70, 26, 1, 44, 0, 0, 7],    // v3  (29x29, max 42 bytes)
    [100, 18, 2, 32, 0, 0, 7],   // v4  (33x33, max 62 bytes)
    [134, 24, 2, 43, 0, 0, 7],   // v5  (37x37, max 84 bytes)
    [172, 16, 4, 27, 0, 0, 7],   // v6  (41x41, max 106 bytes)
    [196, 18, 4, 31, 0, 0, 0],   // v7  (45x45, max 122 bytes)
    [242, 22, 2, 38, 2, 39, 0],  // v8  (49x49, max 152 bytes)
    [292, 22, 3, 36, 2, 37, 0],  // v9  (53x53, max 180 bytes)
    [346, 26, 4, 43, 1, 44, 0],  // v10 (57x57, max 213 bytes)
    [404, 30, 1, 50, 4, 51, 0],  // v11 (61x61, max 251 bytes)
    [466, 22, 6, 36, 2, 37, 0],  // v12 (65x65, max 287 bytes)
    [532, 22, 8, 37, 1, 38, 0],  // v13 (69x69, max 331 bytes)
    [581, 24, 4, 40, 5, 41, 3],  // v14 (73x73, max 362 bytes)
    [655, 24, 5, 41, 5, 42, 3],  // v15 (77x77, max 412 bytes)
    [733, 28, 7, 45, 3, 46, 3],  // v16 (81x81, max 450 bytes)
    [815, 28, 10, 46, 1, 47, 3], // v17 (85x85, max 504 bytes)
    [901, 26, 9, 43, 4, 44, 3],  // v18 (89x89, max 560 bytes)
  ]);

  // ISO/IEC 18004 Annex E Table E.1 — Alignment pattern center coordinates.
  const ALIGNMENT_CENTERS = Object.freeze([
    null, [],
    [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62],
    [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82],
  ]);

  const CONTROL_RE =
    /[\u0000-\u0020\u007F-\u00A0\u00AD\u034F\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const BLOCKED_HOST_SUFFIX_RE = /\.(?:localhost|local|internal|arpa|home\.arpa)$/i;
  const IPV4_OR_INT_HOST_RE = /^\d+(?:\.\d+){0,3}$|^0x[0-9a-f]+$/i;
  const FINDER_A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const FINDER_B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const textEncoder = new TextEncoder();

  // GF(256) with primitive polynomial 0x11d.
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
  }
  GF_EXP.copyWithin(255, 0, 255);
  GF_EXP[510] = GF_EXP[0];
  GF_EXP[511] = GF_EXP[1];

  const gfMul = (a, b) => (a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0);
  const rsGenCache = new Map();

  function getRsGenerator(degree) {
    let gen = rsGenCache.get(degree);
    if (gen) return gen;
    gen = new Uint8Array([1]);
    for (let i = 0; i < degree; i++) {
      const next = new Uint8Array(gen.length + 1);
      for (let j = 0; j < gen.length; j++) {
        next[j] ^= gen[j];
        next[j + 1] ^= gfMul(gen[j], GF_EXP[i]);
      }
      gen = next;
    }
    rsGenCache.set(degree, gen);
    return gen;
  }

  function rsEncode(data, ecCount) {
    const gen = getRsGenerator(ecCount);
    const rem = new Uint8Array(ecCount);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      rem.copyWithin(0, 1);
      rem[ecCount - 1] = 0;
      if (factor) {
        for (let j = 0; j < ecCount; j++) rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return rem;
  }

  function isSafeQrUrl(raw) {
    const lib = (root && root.XLinkRadarLib) || globalThis.XLinkRadarLib;
    if (lib && typeof lib.isSafeHttpsUrl === "function") {
      return lib.isSafeHttpsUrl(raw, MAX_URL_CHARS);
    }
    if (typeof raw !== "string" || !raw || raw.length > MAX_URL_CHARS || raw !== raw.trim()) return false;
    if (/\s/.test(raw) || raw.includes("\\") || CONTROL_RE.test(raw)) return false;
    const m = raw.match(/^https:\/\//i);
    if (!m) return false;
    const auth = raw.slice(m[0].length).split(/[/?#]/)[0];
    if (!auth || auth.includes("@") || auth.includes(":") || auth.startsWith("[")) return false;
    try {
      const p = new URL(raw);
      const h = p.hostname.toLowerCase();
      if (p.protocol !== "https:" || p.username || p.password || p.port || !h) return false;
      return !(
        h === "localhost" ||
        BLOCKED_HOST_SUFFIX_RE.test(h) ||
        h.startsWith("[") ||
        h.includes(":") ||
        IPV4_OR_INT_HOST_RE.test(h)
      );
    } catch {
      return false;
    }
  }

  function dataCapacityBytes(version) {
    const s = VERSION_SPECS_M[version];
    const totalDataCw = s[2] * s[3] + s[4] * s[5];
    return Math.floor((totalDataCw * 8 - 4 - (version <= 9 ? 8 : 16)) / 8);
  }

  function buildDataCodewords(bytes, version) {
    const s = VERSION_SPECS_M[version];
    const totalDataCw = s[2] * s[3] + s[4] * s[5];
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4);
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
    const termLen = Math.min(4, totalDataCw * 8 - bits.length);
    for (let i = 0; i < termLen; i++) bits.push(0);
    while (bits.length % 8) bits.push(0);

    const out = new Uint8Array(totalDataCw);
    let byteCount = bits.length / 8;
    for (let i = 0; i < byteCount; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
      out[i] = b;
    }
    for (let pad = true; byteCount < totalDataCw; pad = !pad) {
      out[byteCount++] = pad ? 0xec : 0x11;
    }
    return out;
  }

  function buildFinalCodewords(dataCw, version) {
    const [totalCw, ecPerBlock, g1Blocks, g1Len, g2Blocks, g2Len] = VERSION_SPECS_M[version];
    const dataBlocks = [];
    const eccBlocks = [];
    let offset = 0;
    for (let i = 0; i < g1Blocks; i++, offset += g1Len) {
      const blk = dataCw.subarray(offset, offset + g1Len);
      dataBlocks.push(blk);
      eccBlocks.push(rsEncode(blk, ecPerBlock));
    }
    for (let i = 0; i < g2Blocks; i++, offset += g2Len) {
      const blk = dataCw.subarray(offset, offset + g2Len);
      dataBlocks.push(blk);
      eccBlocks.push(rsEncode(blk, ecPerBlock));
    }
    const out = new Uint8Array(totalCw);
    let pos = 0;
    for (let col = 0; col < Math.max(g1Len, g2Len); col++) {
      for (const blk of dataBlocks) if (col < blk.length) out[pos++] = blk[col];
    }
    for (let col = 0; col < ecPerBlock; col++) {
      for (const ecc of eccBlocks) out[pos++] = ecc[col];
    }
    return out;
  }

  function computeBch(val, shift, poly, xorMask) {
    let rem = val << shift;
    for (let i = shift + 4; i >= shift; i--) {
      if ((rem >> i) & 1) rem ^= poly << (i - shift);
    }
    return ((val << shift) | rem) ^ xorMask;
  }

  function setModule(modules, isFunc, size, r, c, dark) {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    const idx = r * size + c;
    modules[idx] = dark ? 1 : 0;
    isFunc[idx] = 1;
  }

  function placePattern(modules, isFunc, size, top, left, minD, maxD, fn) {
    for (let dr = minD; dr <= maxD; dr++) {
      for (let dc = minD; dc <= maxD; dc++) {
        setModule(modules, isFunc, size, top + dr, left + dc, fn(dr, dc));
      }
    }
  }

  function placeFormatBits(modules, isFunc, size, mask) {
    const bits = computeBch(mask & 7, 10, 0x537, 0x5412);
    const bit = (i) => (bits >> i) & 1;
    const tl = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) setModule(modules, isFunc, size, tl[i][0], tl[i][1], bit(14 - i));
    for (let i = 0; i < 7; i++) setModule(modules, isFunc, size, size - 1 - i, 8, bit(14 - i));
    for (let i = 0; i < 8; i++) setModule(modules, isFunc, size, 8, size - 8 + i, bit(7 - i));
  }

  function buildBaseMatrix(version) {
    const size = version * 4 + 17;
    const modules = new Uint8Array(size * size);
    const isFunc = new Uint8Array(size * size);

    const finderFn = (dr, dc) => {
      if (dr === -1 || dr === 7 || dc === -1 || dc === 7) return false;
      const d = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
      return d === 0 || d === 1 || d === 3;
    };
    for (const [r, c] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
      placePattern(modules, isFunc, size, r, c, -1, 7, finderFn);
    }
    for (let i = 8; i < size - 8; i++) {
      setModule(modules, isFunc, size, 6, i, i % 2 === 0);
      setModule(modules, isFunc, size, i, 6, i % 2 === 0);
    }
    const centers = ALIGNMENT_CENTERS[version];
    const last = centers.length - 1;
    const alignFn = (dr, dc) => {
      const d = Math.max(Math.abs(dr), Math.abs(dc));
      return d === 0 || d === 2;
    };
    for (let i = 0; i < centers.length; i++) {
      for (let j = 0; j < centers.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
        placePattern(modules, isFunc, size, centers[i], centers[j], -2, 2, alignFn);
      }
    }
    setModule(modules, isFunc, size, 4 * version + 9, 8, true);
    placeFormatBits(modules, isFunc, size, 0);
    if (version >= 7) {
      let rem = version << 12;
      for (let i = 17; i >= 12; i--) if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
      const vBits = (version << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const dark = (vBits >> i) & 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setModule(modules, isFunc, size, a, b, dark);
        setModule(modules, isFunc, size, b, a, dark);
      }
    }
    return { size, modules, isFunc };
  }

  function placeDataBits(modules, isFunc, size, codewords) {
    const totalBits = codewords.length * 8;
    let bitIdx = 0;
    let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < size; step++) {
        const r = upward ? size - 1 - step : step;
        for (let dx = 0; dx < 2; dx++) {
          const idx = r * size + (right - dx);
          if (!isFunc[idx]) {
            modules[idx] =
              bitIdx < totalBits ? (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1 : 0;
            if (bitIdx < totalBits) bitIdx++;
          }
        }
      }
      upward = !upward;
    }
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return ((r >> 1) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  }

  function scoreLine(line) {
    let score = 0;
    let runVal = line[0];
    let runLen = 1;
    for (let i = 1; i < line.length; i++) {
      if (line[i] === runVal) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runVal = line[i];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
    for (let i = 0; i <= line.length - 11; i++) {
      let matchA = true;
      let matchB = true;
      for (let k = 0; k < 11 && (matchA || matchB); k++) {
        if (line[i + k] !== FINDER_A[k]) matchA = false;
        if (line[i + k] !== FINDER_B[k]) matchB = false;
      }
      if (matchA) score += 40;
      if (matchB) score += 40;
    }
    return score;
  }

  function evaluatePenalty(modules, size) {
    let penalty = 0;
    const colBuf = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      penalty += scoreLine(modules.subarray(i * size, (i + 1) * size));
      for (let r = 0; r < size; r++) colBuf[r] = modules[r * size + i];
      penalty += scoreLine(colBuf);
    }
    for (let r = 0; r < size - 1; r++) {
      const off = r * size;
      for (let c = 0; c < size - 1; c++) {
        const v = modules[off + c];
        if (v === modules[off + c + 1] && v === modules[off + size + c] && v === modules[off + size + c + 1]) {
          penalty += 3;
        }
      }
    }
    let dark = 0;
    const total = size * size;
    for (let i = 0; i < total; i++) dark += modules[i];
    return penalty + Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  }

  function encodeQrMatrix(url) {
    if (!isSafeQrUrl(url)) return null;
    const bytes = textEncoder.encode(url);
    let version = 0;
    for (let v = 1; v < VERSION_SPECS_M.length; v++) {
      if (bytes.length <= dataCapacityBytes(v)) {
        version = v;
        break;
      }
    }
    if (!version) return null;

    const finalCw = buildFinalCodewords(buildDataCodewords(bytes, version), version);
    const { size, modules: base, isFunc } = buildBaseMatrix(version);
    placeDataBits(base, isFunc, size, finalCw);

    let bestModules = null;
    let bestPenalty = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const candidate = new Uint8Array(base);
      for (let r = 0; r < size; r++) {
        const off = r * size;
        for (let c = 0; c < size; c++) {
          if (!isFunc[off + c] && maskBit(mask, r, c)) candidate[off + c] ^= 1;
        }
      }
      placeFormatBits(candidate, isFunc, size, mask);
      const penalty = evaluatePenalty(candidate, size);
      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        bestModules = candidate;
      }
    }
    return { version, size, modules: bestModules };
  }

  function buildQrSvgPath(matrix, quietZone) {
    if (
      !matrix ||
      !Number.isInteger(matrix.size) ||
      matrix.size <= 0 ||
      !matrix.modules ||
      matrix.modules.length !== matrix.size * matrix.size
    ) {
      return null;
    }
    const qz = Number.isInteger(quietZone) && quietZone >= 0 ? quietZone : 4;
    const { size, modules } = matrix;
    const parts = [];
    for (let r = 0; r < size; r++) {
      const off = r * size;
      for (let c = 0; c < size; ) {
        if (modules[off + c] === 1) {
          const start = c;
          while (c < size && modules[off + c] === 1) c++;
          parts.push(`M${start + qz} ${r + qz}h${c - start}v1h-${c - start}z`);
        } else {
          c++;
        }
      }
    }
    return { viewBoxSize: size + qz * 2, pathData: parts.join("") };
  }

  return Object.freeze({
    MAX_URL_CHARS,
    encodeQrMatrix,
    buildQrSvgPath,
  });
});
