"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const Chime = require("../extension/src/lib/chime.js");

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
