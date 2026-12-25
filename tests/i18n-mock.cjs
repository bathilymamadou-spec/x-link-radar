"use strict";

const fs = require("node:fs");
const path = require("node:path");

const LOCALES_DIR = path.join(__dirname, "../extension/_locales");
const readMessages = (locale) => JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, locale, "messages.json"), "utf8"));

// Stands in for chrome.i18n, but throws on an unknown key where browsers return "".
function makeI18n(locale = "en") {
  const messages = readMessages(locale);
  return {
    getMessage(key, values = []) {
      if (!Object.hasOwn(messages, key)) throw new Error(`Unknown message: ${key}`);
      return messages[key].message.replace(/\$(\d)/g, (_, n) => values[n - 1] ?? "");
    },
  };
}

module.exports = { LOCALES_DIR, makeI18n, readMessages };
