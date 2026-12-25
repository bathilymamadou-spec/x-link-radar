(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.XLinkRadarQR = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const MAX_URL_CHARS = 512;

  // ISO/IEC 18004 Table 9 — ECC Level M for Versions 1–18.
  // Versions 1–14 match ISO/IEC 18004 v14-M (max 362 UTF-8 bytes);
  // Versions 15–18 extend ECC-M up to 560 bytes so all <=512-char URLs encode at Level M.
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
    null,
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
    [6, 30, 54],
    [6, 32, 58],
    [6, 34, 62],
    [6, 26, 46, 66],
    [6, 26, 48, 70],
    [6, 26, 50, 74],
    [6, 30, 54, 78],
    [6, 30, 56, 82],
  ]);

  // Control chars (C0/DEL/C1), raw whitespace, bidi overrides/isolates, zero-width chars, BOM.
  const UNSAFE_CHAR_RE = /[\u0000-\u0020\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;

  // GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1).
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGalois() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) {
      GF_EXP[i] = GF_EXP[i - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  const rsGenCache = new Map();

  function getRsGenerator(degree) {
    const cached = rsGenCache.get(degree);
    if (cached) return cached;
    let gen = new Uint8Array([1]);
    for (let i = 0; i < degree; i++) {
      const next = new Uint8Array(gen.length + 1);
      const root = GF_EXP[i];
      for (let j = 0; j < gen.length; j++) {
        next[j] ^= gen[j];
        next[j + 1] ^= gfMul(gen[j], root);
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
      if (factor !== 0) {
        for (let j = 0; j < ecCount; j++) {
          rem[j] ^= gfMul(gen[j + 1], factor);
        }
      }
    }
    return rem;
  }

  function isSafeQrUrl(raw) {
    if (typeof raw !== "string") return false;
    if (raw.length === 0 || raw.length > MAX_URL_CHARS) return false;
    if (UNSAFE_CHAR_RE.test(raw)) return false;

    const schemeEnd = raw.indexOf("://");
    if (schemeEnd === -1) return false;
    const afterScheme = raw.slice(schemeEnd + 3);
    const pathIdx = afterScheme.search(/[/?#]/);
    const authority = pathIdx === -1 ? afterScheme : afterScheme.slice(0, pathIdx);
    if (authority.includes("@")) return false;

    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return false;
    }
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (!parsed.hostname) return false;
    return true;
  }

  const textEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

  function toUtf8Bytes(str) {
    if (textEncoder) return textEncoder.encode(str);
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let cp = str.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
          i++;
        }
      }
      if (cp < 0x80) {
        out.push(cp);
      } else if (cp < 0x800) {
        out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      } else if (cp < 0x10000) {
        out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else {
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
      }
    }
    return Uint8Array.from(out);
  }

  function dataCapacityBytes(version) {
    const spec = VERSION_SPECS_M[version];
    const totalDataCw = spec[2] * spec[3] + spec[4] * spec[5];
    const countBits = version <= 9 ? 8 : 16;
    return Math.floor((totalDataCw * 8 - 4 - countBits) / 8);
  }

  function selectVersion(byteLen) {
    for (let v = 1; v < VERSION_SPECS_M.length; v++) {
      if (byteLen <= dataCapacityBytes(v)) return v;
    }
    return 0;
  }

  function buildDataCodewords(bytes, version) {
    const spec = VERSION_SPECS_M[version];
    const totalDataCw = spec[2] * spec[3] + spec[4] * spec[5];
    const totalDataBits = totalDataCw * 8;
    const countBits = version <= 9 ? 8 : 16;

    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) {
        bits.push((val >> i) & 1);
      }
    };

    // Byte mode indicator (0100) + character count + payload bytes.
    pushBits(0b0100, 4);
    pushBits(bytes.length, countBits);
    for (let i = 0; i < bytes.length; i++) {
      pushBits(bytes[i], 8);
    }

    // Terminator (up to 4 zero bits) + zero-pad to byte boundary.
    const termLen = Math.min(4, totalDataBits - bits.length);
    for (let i = 0; i < termLen; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const out = new Uint8Array(totalDataCw);
    let byteCount = bits.length / 8;
    for (let i = 0; i < byteCount; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) {
        b = (b << 1) | bits[i * 8 + j];
      }
      out[i] = b;
    }

    // Alternating pad codewords 0xEC, 0x11.
    let padToggle = true;
    while (byteCount < totalDataCw) {
      out[byteCount++] = padToggle ? 0xec : 0x11;
      padToggle = !padToggle;
    }
    return out;
  }

  function buildFinalCodewords(dataCw, version) {
    const [totalCw, ecPerBlock, g1Blocks, g1Len, g2Blocks, g2Len] = VERSION_SPECS_M[version];
    const dataBlocks = [];
    const eccBlocks = [];
    let offset = 0;

    for (let i = 0; i < g1Blocks; i++) {
      const blk = dataCw.subarray(offset, offset + g1Len);
      offset += g1Len;
      dataBlocks.push(blk);
      eccBlocks.push(rsEncode(blk, ecPerBlock));
    }
    for (let i = 0; i < g2Blocks; i++) {
      const blk = dataCw.subarray(offset, offset + g2Len);
      offset += g2Len;
      dataBlocks.push(blk);
      eccBlocks.push(rsEncode(blk, ecPerBlock));
    }

    const out = new Uint8Array(totalCw);
    let pos = 0;
    const maxDataLen = Math.max(g1Len, g2Len);
    for (let col = 0; col < maxDataLen; col++) {
      for (let b = 0; b < dataBlocks.length; b++) {
        if (col < dataBlocks[b].length) {
          out[pos++] = dataBlocks[b][col];
        }
      }
    }
    for (let col = 0; col < ecPerBlock; col++) {
      for (let b = 0; b < eccBlocks.length; b++) {
        out[pos++] = eccBlocks[b][col];
      }
    }
    return out;
  }

  function computeFormatBits(mask) {
    // ECC Level M = 00
    const data = mask & 0x07;
    let rem = data << 10;
    for (let i = 14; i >= 10; i--) {
      if ((rem >> i) & 1) {
        rem ^= 0x537 << (i - 10);
      }
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function computeVersionBits(version) {
    let rem = version << 12;
    for (let i = 17; i >= 12; i--) {
      if ((rem >> i) & 1) {
        rem ^= 0x1f25 << (i - 12);
      }
    }
    return (version << 12) | rem;
  }

  function setModule(modules, isFunc, size, r, c, dark) {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    const idx = r * size + c;
    modules[idx] = dark ? 1 : 0;
    isFunc[idx] = 1;
  }

  function placeFinder(modules, isFunc, size, top, left) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const isSep = dr === -1 || dr === 7 || dc === -1 || dc === 7;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = !isSep && (dist === 0 || dist === 1 || dist === 3);
        setModule(modules, isFunc, size, top + dr, left + dc, dark);
      }
    }
  }

  function placeAlignment(modules, isFunc, size, centerR, centerC) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setModule(modules, isFunc, size, centerR + dr, centerC + dc, dist === 0 || dist === 2);
      }
    }
  }

  function placeFormatBits(modules, isFunc, size, mask) {
    const bits = computeFormatBits(mask);
    const bit = (i) => (bits >> i) & 1;

    // Top-left copy (MSB bit 14 at (8,0) through LSB bit 0 at (0,8)).
    const tlCoords = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const [r, c] = tlCoords[i];
      setModule(modules, isFunc, size, r, c, bit(14 - i));
    }

    // Bottom-left copy (bits 14..8) and top-right copy (bits 7..0).
    for (let i = 0; i < 7; i++) {
      setModule(modules, isFunc, size, size - 1 - i, 8, bit(14 - i));
    }
    for (let i = 0; i < 8; i++) {
      setModule(modules, isFunc, size, 8, size - 8 + i, bit(7 - i));
    }
  }

  function placeVersionBits(modules, isFunc, size, version) {
    if (version < 7) return;
    const bits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = (bits >> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setModule(modules, isFunc, size, a, b, dark);
      setModule(modules, isFunc, size, b, a, dark);
    }
  }

  function buildBaseMatrix(version) {
    const size = version * 4 + 17;
    const modules = new Uint8Array(size * size);
    const isFunc = new Uint8Array(size * size);

    // Finder patterns + 1-module white separators.
    placeFinder(modules, isFunc, size, 0, 0);
    placeFinder(modules, isFunc, size, 0, size - 7);
    placeFinder(modules, isFunc, size, size - 7, 0);

    // Timing patterns (row 6 and col 6).
    for (let i = 8; i < size - 8; i++) {
      const dark = i % 2 === 0;
      setModule(modules, isFunc, size, 6, i, dark);
      setModule(modules, isFunc, size, i, 6, dark);
    }

    // Alignment patterns (skip the three finder corners).
    const centers = ALIGNMENT_CENTERS[version];
    const last = centers.length - 1;
    for (let i = 0; i < centers.length; i++) {
      for (let j = 0; j < centers.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) {
          continue;
        }
        placeAlignment(modules, isFunc, size, centers[i], centers[j]);
      }
    }

    // Dark module at (4*v + 9, 8).
    setModule(modules, isFunc, size, 4 * version + 9, 8, true);

    // Reserve format and version info modules before placing data.
    placeFormatBits(modules, isFunc, size, 0);
    placeVersionBits(modules, isFunc, size, version);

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
          const c = right - dx;
          const idx = r * size + c;
          if (!isFunc[idx]) {
            let bit = 0;
            if (bitIdx < totalBits) {
              bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
              bitIdx++;
            }
            modules[idx] = bit;
          }
        }
      }
      upward = !upward;
    }
  }

  function maskCondition(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function countFinderLikePatterns(line) {
    let count = 0;
    const n = line.length;
    for (let i = 0; i <= n - 11; i++) {
      // 1 0 1 1 1 0 1 0 0 0 0
      if (
        line[i] === 1 &&
        line[i + 1] === 0 &&
        line[i + 2] === 1 &&
        line[i + 3] === 1 &&
        line[i + 4] === 1 &&
        line[i + 5] === 0 &&
        line[i + 6] === 1 &&
        line[i + 7] === 0 &&
        line[i + 8] === 0 &&
        line[i + 9] === 0 &&
        line[i + 10] === 0
      ) {
        count++;
      }
      // 0 0 0 0 1 0 1 1 1 0 1
      if (
        line[i] === 0 &&
        line[i + 1] === 0 &&
        line[i + 2] === 0 &&
        line[i + 3] === 0 &&
        line[i + 4] === 1 &&
        line[i + 5] === 0 &&
        line[i + 6] === 1 &&
        line[i + 7] === 1 &&
        line[i + 8] === 1 &&
        line[i + 9] === 0 &&
        line[i + 10] === 1
      ) {
        count++;
      }
    }
    return count;
  }

  function scoreRuns(line) {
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
    return score;
  }

  function evaluatePenalty(modules, size) {
    let penalty = 0;
    const colBuf = new Uint8Array(size);

    // Rule 1 & Rule 3 across rows.
    for (let r = 0; r < size; r++) {
      const row = modules.subarray(r * size, (r + 1) * size);
      penalty += scoreRuns(row);
      penalty += countFinderLikePatterns(row) * 40;
    }

    // Rule 1 & Rule 3 across columns.
    for (let c = 0; c < size; c++) {
      for (let r = 0; r < size; r++) {
        colBuf[r] = modules[r * size + c];
      }
      penalty += scoreRuns(colBuf);
      penalty += countFinderLikePatterns(colBuf) * 40;
    }

    // Rule 2: 2x2 same-color blocks.
    for (let r = 0; r < size - 1; r++) {
      const rowOff = r * size;
      for (let c = 0; c < size - 1; c++) {
        const v = modules[rowOff + c];
        if (
          v === modules[rowOff + c + 1] &&
          v === modules[rowOff + size + c] &&
          v === modules[rowOff + size + c + 1]
        ) {
          penalty += 3;
        }
      }
    }

    // Rule 4: dark/light balance.
    let darkCount = 0;
    const total = size * size;
    for (let i = 0; i < total; i++) darkCount += modules[i];
    const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
    penalty += k * 10;

    return penalty;
  }

  function encodeQrMatrix(url) {
    if (!isSafeQrUrl(url)) return null;
    const bytes = toUtf8Bytes(url);
    const version = selectVersion(bytes.length);
    if (version === 0) return null;

    const dataCw = buildDataCodewords(bytes, version);
    const finalCw = buildFinalCodewords(dataCw, version);
    const { size, modules: baseModules, isFunc } = buildBaseMatrix(version);
    placeDataBits(baseModules, isFunc, size, finalCw);

    let bestModules = null;
    let bestPenalty = Infinity;

    for (let mask = 0; mask < 8; mask++) {
      const candidate = new Uint8Array(baseModules);
      for (let r = 0; r < size; r++) {
        const rowOff = r * size;
        for (let c = 0; c < size; c++) {
          const idx = rowOff + c;
          if (!isFunc[idx] && maskCondition(mask, r, c)) {
            candidate[idx] ^= 1;
          }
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
    const qz =
      quietZone === undefined
        ? 4
        : Number.isInteger(quietZone) && quietZone >= 0
          ? quietZone
          : 4;
    const size = matrix.size;
    const modules = matrix.modules;
    const parts = [];

    for (let r = 0; r < size; r++) {
      const rowOff = r * size;
      let c = 0;
      while (c < size) {
        if (modules[rowOff + c] === 1) {
          const start = c;
          while (c < size && modules[rowOff + c] === 1) c++;
          const run = c - start;
          parts.push(`M${start + qz} ${r + qz}h${run}v1h-${run}z`);
        } else {
          c++;
        }
      }
    }

    return {
      viewBoxSize: size + qz * 2,
      pathData: parts.join(""),
    };
  }

  return Object.freeze({
    MAX_URL_CHARS,
    encodeQrMatrix,
    buildQrSvgPath,
  });
});
