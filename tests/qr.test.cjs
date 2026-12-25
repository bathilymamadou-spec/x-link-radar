"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const QR = require("../extension/src/lib/qr.js");
const Chime = require("../extension/src/lib/chime.js");

const VERSION_SPECS_M = [
  null,
  [26, 10, 1, 16, 0, 0, 0],
  [44, 16, 1, 28, 0, 0, 7],
  [70, 26, 1, 44, 0, 0, 7],
  [100, 18, 2, 32, 0, 0, 7],
  [134, 24, 2, 43, 0, 0, 7],
  [172, 16, 4, 27, 0, 0, 7],
  [196, 18, 4, 31, 0, 0, 0],
  [242, 22, 2, 38, 2, 39, 0],
  [292, 22, 3, 36, 2, 37, 0],
  [346, 26, 4, 43, 1, 44, 0],
  [404, 30, 1, 50, 4, 51, 0],
  [466, 22, 6, 36, 2, 37, 0],
  [532, 22, 8, 37, 1, 38, 0],
  [581, 24, 4, 40, 5, 41, 3],
  [655, 24, 5, 41, 5, 42, 3],
  [733, 28, 7, 45, 3, 46, 3],
  [815, 28, 10, 46, 1, 47, 3],
  [901, 26, 9, 43, 4, 44, 3],
];

const ALIGNMENT_CENTERS = [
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
];

// Independent GF(256) setup for Reed-Solomon syndrome verification.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}
function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}
function evalPoly(coeffs, x) {
  let acc = 0;
  for (let i = 0; i < coeffs.length; i++) {
    acc = gfMul(acc, x) ^ coeffs[i];
  }
  return acc;
}

function readFormatBits(modules, size) {
  const tlCoords = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  let tl = 0;
  for (const [r, c] of tlCoords) tl = (tl << 1) | modules[r * size + c];

  let split = 0;
  for (let i = 0; i < 7; i++) split = (split << 1) | modules[(size - 1 - i) * size + 8];
  for (let i = 0; i < 8; i++) split = (split << 1) | modules[8 * size + (size - 8 + i)];

  return { tl, split };
}

function readVersionBits(modules, size) {
  let bl = 0;
  let tr = 0;
  for (let i = 17; i >= 0; i--) {
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    bl = (bl << 1) | modules[a * size + b];
    tr = (tr << 1) | modules[b * size + a];
  }
  return { bl, tr };
}

function bchRemainder(val, poly, dataBits, totalBits) {
  let rem = val;
  for (let i = totalBits - 1; i >= totalBits - dataBits; i--) {
    if ((rem >> i) & 1) {
      rem ^= poly << (i - (totalBits - dataBits));
    }
  }
  return rem;
}

function maskCond(mask, r, c) {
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

function buildFunctionMask(version) {
  const size = version * 4 + 17;
  const isFunc = new Uint8Array(size * size);
  const mark = (r, c) => {
    if (r >= 0 && c >= 0 && r < size && c < size) isFunc[r * size + c] = 1;
  };
  for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) mark(top + dr, left + dc);
    }
  }
  for (let i = 8; i < size - 8; i++) {
    mark(6, i);
    mark(i, 6);
  }
  const centers = ALIGNMENT_CENTERS[version];
  const last = centers.length - 1;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) mark(centers[i] + dr, centers[j] + dc);
      }
    }
  }
  mark(4 * version + 9, 8);
  for (let i = 0; i <= 8; i++) {
    mark(8, i);
    mark(i, 8);
  }
  for (let i = 0; i < 8; i++) mark(8, size - 8 + i);
  for (let i = 0; i < 7; i++) mark(size - 1 - i, 8);
  if (version >= 7) {
    for (let r = 0; r < 6; r++) {
      for (let c = size - 11; c < size - 8; c++) {
        mark(r, c);
        mark(c, r);
      }
    }
  }
  return isFunc;
}

function decodeQrBytes(matrix) {
  const { version, size, modules } = matrix;
  const { tl } = readFormatBits(modules, size);
  const unmasked = tl ^ 0x5412;
  const mask = (unmasked >> 10) & 0x07;
  const isFunc = buildFunctionMask(version);

  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        const idx = r * size + c;
        if (!isFunc[idx]) {
          let bit = modules[idx];
          if (maskCond(mask, r, c)) bit ^= 1;
          bits.push(bit);
        }
      }
    }
    upward = !upward;
  }

  const [totalCw, ecPerBlock, g1Blocks, g1Len, g2Blocks, g2Len] = VERSION_SPECS_M[version];
  const codewords = new Uint8Array(totalCw);
  for (let i = 0; i < totalCw; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
    codewords[i] = b;
  }

  const numBlocks = g1Blocks + g2Blocks;
  const dataBlocks = [];
  const eccBlocks = [];
  for (let b = 0; b < numBlocks; b++) {
    dataBlocks.push(new Uint8Array(b < g1Blocks ? g1Len : g2Len));
    eccBlocks.push(new Uint8Array(ecPerBlock));
  }

  let pos = 0;
  const maxLen = Math.max(g1Len, g2Len);
  for (let col = 0; col < maxLen; col++) {
    for (let b = 0; b < numBlocks; b++) {
      if (col < dataBlocks[b].length) dataBlocks[b][col] = codewords[pos++];
    }
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (let b = 0; b < numBlocks; b++) {
      eccBlocks[b][col] = codewords[pos++];
    }
  }

  // Verify Reed-Solomon syndromes equal 0 at every root alpha^0..alpha^(ecPerBlock-1).
  for (let b = 0; b < numBlocks; b++) {
    const full = new Uint8Array(dataBlocks[b].length + eccBlocks[b].length);
    full.set(dataBlocks[b], 0);
    full.set(eccBlocks[b], dataBlocks[b].length);
    for (let r = 0; r < ecPerBlock; r++) {
      assert.equal(evalPoly(full, GF_EXP[r]), 0, `RS syndrome non-zero v${version} blk ${b} root ${r}`);
    }
  }

  // Flatten data blocks and parse byte-mode payload.
  const dataBits = [];
  for (const blk of dataBlocks) {
    for (const byte of blk) {
      for (let i = 7; i >= 0; i--) dataBits.push((byte >> i) & 1);
    }
  }
  const readBits = (start, len) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | dataBits[start + i];
    return v;
  };
  assert.equal(readBits(0, 4), 0b0100, "mode indicator must be byte mode (0100)");
  const countBits = version <= 9 ? 8 : 16;
  const byteLen = readBits(4, countBits);
  const out = new Uint8Array(byteLen);
  let cursor = 4 + countBits;
  for (let i = 0; i < byteLen; i++) {
    out[i] = readBits(cursor, 8);
    cursor += 8;
  }
  return {
    text: new TextDecoder().decode(out),
    freeBits: bits.length,
    totalCw,
    mask,
  };
}

function assertFinderAndSeparators(modules, size, top, left) {
  for (let dr = 0; dr < 7; dr++) {
    for (let dc = 0; dc < 7; dc++) {
      const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
      const expected = dist === 0 || dist === 1 || dist === 3 ? 1 : 0;
      assert.equal(
        modules[(top + dr) * size + (left + dc)],
        expected,
        `finder mismatch at (${top + dr}, ${left + dc})`
      );
    }
  }
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      if (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) continue;
      const r = top + dr;
      const c = left + dc;
      if (r >= 0 && c >= 0 && r < size && c < size) {
        assert.equal(modules[r * size + c], 0, `separator not light at (${r}, ${c})`);
      }
    }
  }
}

function assertStructure(matrix, expectedVersion) {
  const { version, size, modules } = matrix;
  assert.equal(version, expectedVersion);
  assert.equal(size, version * 4 + 17);
  assert.equal(modules.length, size * size);

  // All 3 finder patterns + separators.
  assertFinderAndSeparators(modules, size, 0, 0);
  assertFinderAndSeparators(modules, size, 0, size - 7);
  assertFinderAndSeparators(modules, size, size - 7, 0);

  // Alternating timing patterns on row 6 and col 6.
  for (let i = 8; i < size - 8; i++) {
    const expected = i % 2 === 0 ? 1 : 0;
    assert.equal(modules[6 * size + i], expected, `row 6 timing at ${i}`);
    assert.equal(modules[i * size + 6], expected, `col 6 timing at ${i}`);
  }

  // Dark module at (4*v + 9, 8).
  assert.equal(modules[(4 * version + 9) * size + 8], 1, "dark module must be 1");

  // Alignment patterns for v2+.
  const centers = ALIGNMENT_CENTERS[version];
  const last = centers.length - 1;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      const cr = centers[i];
      const cc = centers[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          const expected = dist === 0 || dist === 2 ? 1 : 0;
          assert.equal(
            modules[(cr + dr) * size + (cc + dc)],
            expected,
            `alignment v${version} mismatch at (${cr + dr}, ${cc + dc})`
          );
        }
      }
    }
  }

  // Format BCH(15,5) masked with 0x5412, ECC level M (00).
  const fmt = readFormatBits(modules, size);
  assert.equal(fmt.tl, fmt.split, "format bit copies must match");
  const fmtRaw = fmt.tl ^ 0x5412;
  assert.equal(bchRemainder(fmtRaw, 0x537, 5, 15), 0, "format BCH remainder must be 0");
  const eccBits = (fmtRaw >> 13) & 0x03;
  assert.equal(eccBits, 0b00, "ECC indicator must be Level M (00)");

  // Version BCH(18,6) for v7+.
  if (version >= 7) {
    const ver = readVersionBits(modules, size);
    assert.equal(ver.bl, ver.tr, "version bit copies must match");
    assert.equal(bchRemainder(ver.bl, 0x1f25, 6, 18), 0, "version BCH remainder must be 0");
    assert.equal((ver.bl >> 12) & 0x3f, version, "version info must match symbol version");
    if (version === 7) {
      assert.equal(ver.bl, 0x07c94, "v7 version info must match ISO/IEC 18004 0x07C94");
    }
  }
}

function makeHttpsUrlOfLength(totalLen) {
  const prefix = "https://example.com/invite?code=";
  return prefix + "a".repeat(totalLen - prefix.length);
}

describe("qr.js — ISO/IEC 18004 encoder", () => {
  it("exposes UMD global and exports", () => {
    assert.equal(globalThis.XLinkRadarQR, QR);
    assert.equal(typeof QR.encodeQrMatrix, "function");
    assert.equal(typeof QR.buildQrSvgPath, "function");
  });

  it("matches exact free-module counts against ISO/IEC 18004 v1-v18 ECC-M specs", () => {
    for (let v = 1; v <= 18; v++) {
      const isFunc = buildFunctionMask(v);
      let freeBits = 0;
      for (let i = 0; i < isFunc.length; i++) {
        if (isFunc[i] === 0) freeBits++;
      }
      const [totalCw, ecPerBlock, g1Blocks, g1Len, g2Blocks, g2Len, remBits] = VERSION_SPECS_M[v];
      assert.equal(g1Blocks * g1Len + g2Blocks * g2Len + (g1Blocks + g2Blocks) * ecPerBlock, totalCw);
      assert.equal(freeBits, totalCw * 8 + remBits, `v${v} free bit count mismatch`);
    }
  });

  it("encodes URLs cleanly across v1/v2 through v14, v16 (~450B), and v18 (512B)", () => {
    const cases = [
      ["https://x.co/a", 1], // 14 bytes -> v1-M (21x21)
      ["https://x.co/ab", 2], // 15 bytes -> v2-M (25x25)
      ["https://claude.ai/referral/AbC12345", 3], // 35 bytes -> v3-M (29x29)
      [makeHttpsUrlOfLength(122), 7], // v7-M (45x45, version BCH)
      [makeHttpsUrlOfLength(123), 8], // v8-M (49x49)
      [makeHttpsUrlOfLength(213), 10], // v10-M (16-bit byte count)
      [makeHttpsUrlOfLength(362), 14], // v14-M max (73x73)
      [makeHttpsUrlOfLength(450), 16], // v16-M max (81x81)
      [makeHttpsUrlOfLength(512), 18], // v18-M (89x89, MAX_URL_CHARS)
    ];

    for (const [url, expectedVersion] of cases) {
      const matrix = QR.encodeQrMatrix(url);
      assert.ok(matrix, `expected matrix for len=${url.length}`);
      assertStructure(matrix, expectedVersion);
      const decoded = decodeQrBytes(matrix);
      assert.equal(decoded.text, url, `round-trip decode failed for len=${url.length}`);
    }
  });

  it("encodes UTF-8 URLs accurately and rejects multibyte URLs exceeding v18-M byte capacity", () => {
    const utf8Url = "https://example.com/r/caf\u00e9?n=\u2713";
    const matrix = QR.encodeQrMatrix(utf8Url);
    assert.ok(matrix);
    assertStructure(matrix, 3);
    assert.equal(decodeQrBytes(matrix).text, utf8Url);

    // 300 chars (<=512 chars) but encoded UTF-8 is >560 bytes -> must return null.
    const tooManyBytes = "https://example.com/" + "\u65e5".repeat(200); // 20 + 600 = 620 bytes
    assert.equal(QR.encodeQrMatrix(tooManyBytes), null);
  });

  it("builds valid SVG run-length paths with quiet zone and zero unsafe markup", () => {
    const matrix = QR.encodeQrMatrix("https://testflight.apple.com/join/Zx9AbC12");
    assert.ok(matrix);
    const svg = QR.buildQrSvgPath(matrix, 4);
    assert.ok(svg);
    assert.equal(svg.viewBoxSize, matrix.size + 8);
    assert.match(svg.pathData, /^(M\d+ \d+h\d+v1h-\d+z)+$/);
    assert.doesNotMatch(svg.pathData, /script|data:|style|href|http|on[a-z]+=/i);

    // Rasterize SVG path segments and assert exact equality with matrix inside quiet zone.
    const qz = 4;
    const grid = new Uint8Array(svg.viewBoxSize * svg.viewBoxSize);
    const re = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/g;
    let m;
    while ((m = re.exec(svg.pathData)) !== null) {
      const x = Number(m[1]);
      const y = Number(m[2]);
      const run = Number(m[3]);
      assert.equal(run, Number(m[4]));
      for (let i = 0; i < run; i++) grid[y * svg.viewBoxSize + (x + i)] = 1;
    }
    for (let r = 0; r < svg.viewBoxSize; r++) {
      for (let c = 0; c < svg.viewBoxSize; c++) {
        const inside =
          r >= qz && r < qz + matrix.size && c >= qz && c < qz + matrix.size;
        const expected = inside ? matrix.modules[(r - qz) * matrix.size + (c - qz)] : 0;
        assert.equal(grid[r * svg.viewBoxSize + c], expected, `SVG mismatch at (${r}, ${c})`);
      }
    }

    assert.equal(QR.buildQrSvgPath(null), null);
    assert.equal(QR.buildQrSvgPath({ size: 0, modules: new Uint8Array(0) }), null);
  });

  it("rejects unsafe, invalid, non-HTTPS, credentialed, bidi, control, and oversized inputs", () => {
    const bad = [
      null,
      undefined,
      123,
      {},
      [],
      "",
      "http://example.com/invite/abc",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "ftp://example.com/file",
      "https://user:pass@example.com/invite",
      "https://user@example.com/invite",
      "https://:@example.com/invite",
      "https://example.com/\u202eabc",
      "https://example.com/\u200babc",
      "https://example.com/\u0000abc",
      "https://example.com/\u00a0abc",
      "https://example.com/\u00adabc",
      "https://example.com/\u034fabc",
      "https://example.com/\u2060abc",
      "https://example.com/\ud83dabc",
      "https://example.com/\nabc",
      "https://example.com/has space",
      "https://example.com/a\\b",
      "https://example.com:443/a",
      "https://localhost/a",
      "https://printer.local/a",
      "https://127.0.0.1/a",
      "https://[::1]/a",
      " https://example.com/padded",
      "https://example.com/ok\u007f",
      "not a url",
      makeHttpsUrlOfLength(513),
    ];
    for (const input of bad) {
      assert.equal(QR.encodeQrMatrix(input), null, `should reject ${JSON.stringify(input)}`);
    }
  });
});

function createMockAudioContextClass(options = {}) {
  const instances = [];
  class MockAudioContext {
    constructor() {
      if (options.throwOnConstruct) {
        throw new Error("AudioContext blocked");
      }
      this.state = options.initialState || "running";
      this.currentTime = 1.5;
      this.destination = { id: "dest" };
      this.oscillators = [];
      this.gains = [];
      this.resumed = 0;
      instances.push(this);
    }
    async resume() {
      this.resumed++;
      if (options.throwOnResume) throw new Error("resume failed");
      this.state = "running";
    }
    createOscillator() {
      const osc = {
        type: "",
        freqs: [],
        started: [],
        stopped: [],
        connections: [],
        frequency: {
          setValueAtTime: (val, t) => osc.freqs.push([val, t]),
        },
        connect: (dst) => osc.connections.push(dst),
        start: (t) => osc.started.push(t),
        stop: (t) => osc.stopped.push(t),
      };
      this.oscillators.push(osc);
      return osc;
    }
    createGain() {
      const g = {
        values: [],
        ramps: [],
        connections: [],
        gain: {
          setValueAtTime: (val, t) => g.values.push([val, t]),
          exponentialRampToValueAtTime: (val, t) => g.ramps.push([val, t]),
        },
        connect: (dst) => g.connections.push(dst),
      };
      this.gains.push(g);
      return g;
    }
  }
  return { MockAudioContext, instances };
}

function loadFreshChime(AudioContextMock) {
  const chimePath = require.resolve("../extension/src/lib/chime.js");
  delete require.cache[chimePath];
  const prevAudio = globalThis.AudioContext;
  const prevWebkit = globalThis.webkitAudioContext;
  if (AudioContextMock === undefined) {
    delete globalThis.AudioContext;
    delete globalThis.webkitAudioContext;
  } else {
    globalThis.AudioContext = AudioContextMock;
    delete globalThis.webkitAudioContext;
  }
  try {
    return require(chimePath);
  } finally {
    globalThis._restoreAudio = () => {
      if (prevAudio === undefined) delete globalThis.AudioContext;
      else globalThis.AudioContext = prevAudio;
      if (prevWebkit === undefined) delete globalThis.webkitAudioContext;
      else globalThis.webkitAudioContext = prevWebkit;
    };
  }
}

describe("chime.js — shared AudioContext chime", () => {
  it("exposes UMD global and plays the 3-note C6 -> E6 -> G6 chime", async () => {
    assert.equal(globalThis.XLinkRadarChime, Chime);
    const { MockAudioContext, instances } = createMockAudioContextClass();
    const chime = loadFreshChime(MockAudioContext);
    try {
      assert.equal(await chime.playChime(), true);
      assert.equal(instances.length, 1);
      const ctx = instances[0];
      assert.equal(ctx.oscillators.length, 6);
      const fundamentals = ctx.oscillators.filter((o) => o.type === "triangle");
      assert.deepEqual(
        fundamentals.map((o) => o.freqs[0][0]),
        [1046.5, 1318.51, 1567.98]
      );
      // Reuses existing running context.
      assert.equal(await chime.playChime(), true);
      assert.equal(instances.length, 1);
    } finally {
      globalThis._restoreAudio();
      delete globalThis._restoreAudio;
    }
  });

  it("resumes a suspended AudioContext and returns false if resume throws", async () => {
    const okMock = createMockAudioContextClass({ initialState: "suspended" });
    const chimeOk = loadFreshChime(okMock.MockAudioContext);
    try {
      assert.equal(await chimeOk.playChime(), true);
      assert.equal(okMock.instances[0].resumed, 1);
      assert.equal(okMock.instances[0].state, "running");
    } finally {
      globalThis._restoreAudio();
      delete globalThis._restoreAudio;
    }

    const failMock = createMockAudioContextClass({
      initialState: "suspended",
      throwOnResume: true,
    });
    const chimeFail = loadFreshChime(failMock.MockAudioContext);
    try {
      assert.equal(await chimeFail.playChime(), false);
    } finally {
      globalThis._restoreAudio();
      delete globalThis._restoreAudio;
    }

    // Hanging resume() times out after ~1000ms and returns false.
    const hangCtx = {
      state: "suspended",
      currentTime: 0,
      destination: {},
      resume: () => new Promise(() => {}),
      createOscillator() { throw new Error("should not create"); },
      createGain() { throw new Error("should not create"); },
    };
    const chimeHang = loadFreshChime(function HangingAudio() { return hangCtx; });
    try {
      const start = Date.now();
      assert.equal(await chimeHang.playChime(), false);
      const elapsed = Date.now() - start;
      assert.ok(elapsed >= 900 && elapsed < 2500, `expected ~1000ms timeout, got ${elapsed}ms`);
    } finally {
      globalThis._restoreAudio();
      delete globalThis._restoreAudio;
    }
  });

  it("recreates AudioContext when previous context is closed", async () => {
    const { MockAudioContext, instances } = createMockAudioContextClass();
    const chime = loadFreshChime(MockAudioContext);
    try {
      assert.equal(await chime.playChime(), true);
      assert.equal(instances.length, 1);
      instances[0].state = "closed";
      assert.equal(await chime.playChime(), true);
      assert.equal(instances.length, 2);
      assert.equal(instances[1].oscillators.length, 6);
    } finally {
      globalThis._restoreAudio();
      delete globalThis._restoreAudio;
    }
  });

  it("catches synchronous AudioContext constructor errors and missing API safely", async () => {
    const throwing = createMockAudioContextClass({ throwOnConstruct: true });
    const chimeThrow = loadFreshChime(throwing.MockAudioContext);
    try {
      assert.equal(await chimeThrow.playChime(), false);
    } finally {
      globalThis._restoreAudio();
      delete globalThis._restoreAudio;
    }

    const chimeMissing = loadFreshChime(undefined);
    try {
      assert.equal(await chimeMissing.playChime(), false);
    } finally {
      globalThis._restoreAudio();
      delete globalThis._restoreAudio;
    }
  });
});

describe("offscreen.js — sender verification and chime delegation", () => {
  it("loads lib/chime.js before offscreen.js in offscreen.html", () => {
    const html = fs.readFileSync(
      path.join(__dirname, "../extension/src/offscreen.html"),
      "utf8"
    );
    const chimeIdx = html.indexOf('<script src="lib/chime.js"></script>');
    const offIdx = html.indexOf('<script src="offscreen.js"></script>');
    assert.ok(chimeIdx !== -1, "offscreen.html must include lib/chime.js");
    assert.ok(offIdx > chimeIdx, "lib/chime.js must load before offscreen.js");
  });

  it("rejects untrusted senders and delegates trusted PLAY_CHIME to XLinkRadarChime", async () => {
    const src = fs.readFileSync(
      path.join(__dirname, "../extension/src/offscreen.js"),
      "utf8"
    );
    let listener = null;
    let calls = 0;
    const sandbox = {
      chrome: {
        runtime: {
          id: "ext-id-123",
          onMessage: {
            addListener(fn) {
              listener = fn;
            },
          },
        },
      },
      XLinkRadarChime: {
        async playChime() {
          calls++;
          return true;
        },
      },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(src, sandbox, { filename: "offscreen.js" });
    assert.equal(typeof listener, "function");

    const responses = [];
    const send = (r) => responses.push(r);

    assert.equal(listener({ type: "PLAY_CHIME" }, null, send), false);
    assert.equal(listener({ type: "PLAY_CHIME" }, undefined, send), false);
    assert.equal(listener({ type: "PLAY_CHIME" }, { id: "other-ext" }, send), false);
    assert.equal(listener({ type: "PLAY_CHIME" }, { id: "ext-id-123", tab: { id: 1 } }, send), false);
    assert.equal(listener({ type: "PLAY_CHIME" }, {}, send), false);
    assert.equal(calls, 0);
    assert.equal(responses.length, 0);

    // Trusted sender with non-matching message type ignored.
    assert.equal(listener({ type: "OTHER" }, { id: "ext-id-123" }, send), false);
    assert.equal(calls, 0);

    // Trusted sender with PLAY_CHIME delegates and replies { ok: true }.
    const asyncReply = await new Promise((resolve) => {
      const keepOpen = listener({ type: "PLAY_CHIME" }, { id: "ext-id-123" }, resolve);
      assert.equal(keepOpen, true);
    });
    assert.equal(calls, 1);
    assert.deepEqual({ ...asyncReply }, { ok: true });

    // Guard against undefined === undefined if runtime.id is missing.
    sandbox.chrome.runtime.id = undefined;
    assert.equal(listener({ type: "PLAY_CHIME" }, { id: undefined }, send), false);
    assert.equal(calls, 1);
  });
});
