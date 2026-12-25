"use strict";

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || !chrome.runtime.id || sender.id !== chrome.runtime.id || sender.tab) {
    return false;
  }
  if (msg && msg.type === "PLAY_CHIME") {
    const chime = globalThis.XLinkRadarChime;
    if (!chime || typeof chime.playChime !== "function") {
      sendResponse({ ok: false });
      return false;
    }
    chime
      .playChime()
      .then((ok) => sendResponse({ ok: Boolean(ok) }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  return false;
});
