<img src="extension/icons/icon128.png" width="96" alt="X Link Radar icon">

# X Link Radar

Watches X for fresh Claude passes, TestFlight betas, Luma events, and invite links the moment they're posted.

`Chrome 120+ · Brave · Edge · Firefox 140+ / Zen` · `100% local · No server · No API key · No tracking` · `MIT`

I made it because the good ones, like Claude Pro guest passes, vanish in seconds, and refreshing X by hand gets old fast. The same thing happens with TestFlight betas, limited-seat Luma events, and invite drops. It runs entirely in your browser — no server, no API key, no tracking.

<p align="center">
  <img src="docs/popup.png" width="340" alt="X Link Radar popup screenshot (v1.1 styling)">
  <br>
  <sub><em>Popup preview (currently shows v1.1 styling).</em></sub>
</p>

## What it can look for

Pick one of the three built-in presets, or paste any exact link prefix.

| Radar | Link prefix | Notes |
| --- | --- | --- |
| **Claude Pass** *(default)* | `claude.ai/referral/` | 7-day Claude Pro trials shared by subscribers (new accounts only; Claude asks for a card). Pairs well with **Pause after opening**. |
| **TestFlight** | `testflight.apple.com/join/` | Public iOS and macOS betas that close when they fill up. Narrow by topic or author (e.g. `iOS from:@handle` or `camera, macOS`). |
| **Luma Events** | `lu.ma/` *(also matches `luma.com/`)* | Limited-seat events and demo days. Defaults to **notify-only** so you can inspect the event before opening; filter by city or topic (e.g. `Montreal, Paris` or `"demo day" from:@host`). |
| **Custom filtered links** | `docs.google.com/forms/d/e/`, `partiful.com/e/`, `discord.gg/` | Paste the start of any link without the code at the end (`example.com/invite/` or `example.com/redeem?code=`). For open forms or public invites like `discord.gg/`, add a filter and stay **notify-only**. |

Short links like `bit.ly`, `t.co`, and `forms.gle` don't work by design — you can't tell where they lead before opening them.

### Inline filter (right under the address bar)

Available right under the link address bar — even on first run — and automatically **remembered per link prefix**:

- **Commas mean OR:** `San Francisco, New York` matches posts mentioning either city. Combine OR choices with exclusions or authors using parentheses like `(Paris, SF) -crypto` or `(Paris, SF) from:@host`.
- **Spaces mean AND:** `iOS camera` requires both words.
- **Accent-insensitive:** `Montreal` matches `Montréal` (and `cafe` matches `café`).
- **Exclude words with `-`:** `AI -crypto -nft` skips posts containing `crypto` or `nft`.
- **Exact phrases with quotes:** `"demo day"` matches the exact phrase.
- **Author filter:** `from:@handle` matches only posts from that account.
- **Language filter:** `lang:en`, `lang:fr`, etc. narrows to posts in that language.

## Install

Store listings (Chrome Web Store and Firefox Add-ons) are planned, and future prebuilt browser ZIPs will be published on [GitHub Releases](https://github.com/bathilymamadou-spec/x-link-radar/releases). Until then, install manually from the repository archive:

**Requirements:** **Chrome 120+** (or Chromium-based Brave / Edge) or **Firefox 140+** / Zen (Firefox 140+ is required for AMO's `data_collection_permissions` manifest key).

### Chrome, Brave, and Edge

1. Download the repository ZIP: **[Download main.zip](https://github.com/bathilymamadou-spec/x-link-radar/archive/refs/heads/main.zip)** and unzip it somewhere permanent (if you move or delete the folder, the extension stops working).
2. Open `chrome://extensions` (`brave://extensions` on Brave, `edge://extensions` on Edge).
3. Turn on **Developer mode**, click **Load unpacked**, and select the **`extension`** folder inside the unzipped archive.
4. Click the puzzle icon next to the address bar and pin **X Link Radar**.

<details>
<summary>Screenshot &amp; troubleshooting for manual Chrome install</summary>

![The extensions page with Developer mode on and the Load unpacked button](docs/install.png)

- **"Manifest file is missing"?** Select the **`extension`** subfolder inside the unzipped archive (the folder that directly contains `manifest.json`), not the outer `x-link-radar-main` folder.
- **Browser says it may be unsafe?** Browsers show that for anything installed outside their store. All the code is open in this repo if you want to look first.

</details>

### Firefox and Zen (Firefox 140+)

**Option 1 — Manual unzip:**

1. Download **[main.zip](https://github.com/bathilymamadou-spec/x-link-radar/archive/refs/heads/main.zip)** and unzip it.
2. Open the **`extension`** folder, delete `manifest.json`, and rename `manifest.firefox.json` to `manifest.json`.
3. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and pick the renamed `manifest.json`.

**Option 2 — Build a ready-to-load Firefox ZIP locally:**

1. Clone the repo (or unzip `main.zip`) and run `npm run pack` (requires Node.js, zero dependencies).
2. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and pick `dist/x-link-radar-firefox.zip`.

> **Note:** Until the signed AMO add-on is published, Firefox removes temporary add-ons when you close the browser.

**It stops after the page reloads?** Firefox MV3 doesn't auto-grant site access. Click the X Link Radar icon, then **Allow access** (or turn on `x.com` under `about:addons` → X Link Radar → **Permissions**).

## Use it

1. **Pick what to watch** — choose a preset (or paste a link prefix) and optionally narrow matches using the inline filter under the address bar.
2. **Start watching** — sign in to X in the same browser and leave the search tab it opens alone.
3. **Act fast** — fresh matches show up with post context, optional sound and desktop notification, and optional tab opening. Claiming it is up to you.

The gecko is green with its eye open while it's watching, grey and asleep when it isn't. On X, you'll also see this corner status bar:

<p align="center"><img src="docs/watching.png" width="400" alt="The bar on X: watching, with a new link to open"></p>

<details>
<summary>FAQ &amp; settings tips</summary>

- **It skips links I can see on the page.** By default, posts older than 2 minutes (Claude Pass), 10 minutes (TestFlight), or 1 hour (Luma Events) are skipped, because older links are usually taken. You can change **Skip posts older than** in Settings.
- **It says "Waiting for X".** X limits how often you can search. The extension slows down ahead of limits, waits if throttled, and carries on by itself.
- **Pause after opening a link.** Great for one-shot drops like Claude Pass where catching one link is enough.
- **Open in background tab.** Opens matched links without stealing focus from what you're doing.
- **No sound or notification?** Try **Test alert** in Settings and check that Do Not Disturb is off.
- **Updating.** Download a fresh `main.zip` (or pull the repo), replace the files in the same folder, and click the reload arrow on the extension's card (or reload the temporary add-on in Firefox).

</details>

## Privacy & safety

- **Exact-site matching only:** never opens lookalike domains or short links (`t.co`, `bit.ly`, `forms.gle`). Stay **notify-only** for open forms or public community invites.
- **Built-in spam caps:** opens at most 2 tabs per minute and no more than 1 per account every 10 minutes.
- **100% local, zero outbound requests:** extension pages enforce `default-src 'none'` (no `connect-src`), Firefox declares `data_collection_permissions: { required: ["none"] }`, and all settings, remembered filters, seen links, and the last 50 matched links/snippets stay on your computer. See [PRIVACY.md](PRIVACY.md) for details.

## For developers

```bash
npm run check       # syntax check across extension scripts and scripts/pack.cjs
npm test            # unit tests (mocked browser + packager tests)
npm run pack:check  # manifest, version, CSP, action, and referenced-file preflight
npm run pack        # build dist/x-link-radar-chrome.zip and dist/x-link-radar-firefox.zip
```

- Zero dependencies and zero build step — pure JS/HTML/CSS plus a deterministic pure-Node PKZIP packager in [scripts/pack.cjs](scripts/pack.cjs).
- Supports **Chrome 120+** (and Chromium browsers) and **Firefox 140+** (required for `data_collection_permissions`).
- Extension icons live in [docs/icon](docs/icon).
- Keep `extension/manifest.json` and `extension/manifest.firefox.json` in sync — `npm run pack:check` enforces version parity, cross-manifest parity (including `content_security_policy` and `action`), referenced files, and Firefox `strict_min_version >= 140`.
- Licensed under [MIT](LICENSE). Not affiliated with X Corp., Apple, Anthropic, Google, Luma, Partiful, or Discord.
