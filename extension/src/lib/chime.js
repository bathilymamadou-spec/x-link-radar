(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.XLinkRadarChime = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const RESUME_TIMEOUT_MS = 1000;
  let audioCtx = null;

  function getAudioContext() {
    const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx || audioCtx.state === "closed") {
      try {
        audioCtx = new Ctx();
      } catch {
        audioCtx = null;
        return null;
      }
    }
    return audioCtx;
  }

  async function resumeWithTimeout(ctx) {
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve(ctx.resume()).then(() => true, () => false),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), RESUME_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async function playChime() {
    const ctx = getAudioContext();
    if (!ctx) return false;

    if (ctx.state === "suspended") {
      const resumed = await resumeWithTimeout(ctx);
      if (!resumed) return false;
    }

    if (ctx.state === "closed") {
      return false;
    }

    try {
      const now = ctx.currentTime;
      // Crisp 3-note ascending chime: C6 -> E6 -> G6 (~450ms total)
      const notes = [
        { freq: 1046.5, start: 0.0, dur: 0.16, gain: 0.18 },
        { freq: 1318.51, start: 0.11, dur: 0.18, gain: 0.18 },
        { freq: 1567.98, start: 0.23, dur: 0.28, gain: 0.22 },
      ];

      for (const n of notes) {
        const osc = ctx.createOscillator();
        const harm = ctx.createOscillator();
        const env = ctx.createGain();
        const harmGain = ctx.createGain();

        osc.type = "triangle";
        osc.frequency.setValueAtTime(n.freq, now + n.start);

        harm.type = "sine";
        harm.frequency.setValueAtTime(n.freq * 2, now + n.start);
        harmGain.gain.setValueAtTime(0.18, now + n.start);

        env.gain.setValueAtTime(0.0001, now + n.start);
        env.gain.exponentialRampToValueAtTime(n.gain, now + n.start + 0.014);
        env.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);

        osc.connect(env);
        harm.connect(harmGain);
        harmGain.connect(env);
        env.connect(ctx.destination);

        osc.start(now + n.start);
        harm.start(now + n.start);
        osc.stop(now + n.start + n.dur + 0.02);
        harm.stop(now + n.start + n.dur + 0.02);
      }
      return true;
    } catch {
      return false;
    }
  }

  return Object.freeze({
    playChime,
  });
});
