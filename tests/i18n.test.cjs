"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { LOCALES_DIR, makeI18n, readMessages } = require("./i18n-mock.cjs");
const Lib = require("../extension/src/lib/matcher.js");

const SRC = path.join(__dirname, "../extension/src");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const locales = fs.readdirSync(LOCALES_DIR);
const en = readMessages("en");

function inLocale(locale, fn) {
  const saved = globalThis.chrome;
  globalThis.chrome = { i18n: makeI18n(locale) };
  try { return fn(); } finally { globalThis.chrome = saved; }
}

describe("translations", () => {
  it("has the same messages and placeholders in every language", () => {
    assert.ok(locales.includes("en") && locales.includes("fr"));
    const slots = (text) => [...new Set(text.match(/\$\d/g) || [])].sort();
    for (const locale of locales) {
      const messages = readMessages(locale);
      assert.deepEqual(Object.keys(messages), Object.keys(en), locale);
      for (const [key, { message }] of Object.entries(messages)) {
        assert.ok(message.trim(), `${locale}: ${key} is empty`);
        assert.deepEqual(slots(message), slots(en[key].message), `${locale}: ${key}`);
        assert.doesNotMatch(message, /\$(?!\d)/, `${locale}: ${key} has a stray $`);
      }
    }
  });

  it("has key names browsers can tell apart (they ignore case)", () => {
    const keys = Object.keys(en).map((k) => k.toLowerCase());
    assert.equal(new Set(keys).size, keys.length);
  });

  it("has a message for every key the scripts name", () => {
    let count = 0;
    for (const file of ["popup.js", "content.js", "background.js", "lib/matcher.js"]) {
      const src = read(file);
      for (const [, key] of src.matchAll(/\bt\("(\w+)"/g)) { count++; assert.ok(en[key], `${file}: ${key}`); }
      for (const [, key] of src.matchAll(/\btCount\("(\w+)"/g)) {
        count++;
        assert.ok(en[`${key}_one`] && en[`${key}_other`], `${file}: ${key}`);
      }
    }
    assert.ok(count > 90, `only found ${count} keys`);
    for (const id of [...Lib.PRESETS.map((p) => p.id), "other"]) {
      const key = `preset${id[0].toUpperCase()}${id.slice(1)}`;
      assert.ok(en[key] && en[`${key}Hint`], key);
    }
    for (const base of ["nowWatching", "presetSaved", "linkUpdated", "linkSaved"]) assert.ok(en[base] && en[`${base}Notify`], base);
  });

  it("keeps the English text in popup.html identical to the English messages", () => {
    const html = read("popup.html");
    const decode = (s) => s.replace(/&amp;/g, "&");
    let count = 0;
    for (const [, tag, text] of html.matchAll(/<([^<>]*\bdata-i18n="\w+"[^<>]*)>(?:<input[^>]*>)?([^<]*)/g)) {
      const key = tag.match(/\bdata-i18n="(\w+)"/)[1];
      count++;
      assert.equal(decode(text), en[key].message, key);
    }
    for (const [tag] of html.matchAll(/<[^<>]*\bdata-i18n-[^<>]*>/g)) {
      for (const [, attr, key] of tag.matchAll(/\bdata-i18n-([a-z-]+)="(\w+)"/g)) {
        count++;
        assert.equal(decode(tag.match(new RegExp(`\\s${attr}="([^"]*)"`))[1]), en[key].message, key);
      }
    }
    assert.ok(count > 50, `only found ${count} texts`);
  });

  it("formats ages, durations and filter errors in French", () => {
    inLocale("fr", () => {
      const now = 1_000_000_000;
      assert.equal(Lib.formatAge(now - 2_000, now), "à l'instant");
      assert.equal(Lib.formatAge(now - 180_000, now), "il y a 3\u00a0min");
      assert.equal(Lib.formatCountdownShort(135), "2\u00a0min 15\u00a0s");
      assert.equal(Lib.tCount("linksFound", 1), "1 lien trouvé");
      assert.equal(Lib.tCount("linksFound", 2), "2 liens trouvés");
      assert.equal(Lib.validateQueryFilter("(Paris").error, "Il manque une parenthèse fermante.");
    });
  });
});
