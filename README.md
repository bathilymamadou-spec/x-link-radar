<img src="extension/icons/icon128.png" width="96" alt="X Link Radar icon">

# X Link Radar

Watches X — and optionally Bluesky — for fresh invite links, betas, and events the moment they're posted.

`Chrome · Brave · Edge · Firefox / Zen` · `No server · No API key · No tracking` · `MIT`

I made it because the good ones, like Claude Pro guest passes, vanish in seconds, and refreshing X by hand gets old fast. The same thing happens with TestFlight betas, limited-seat Luma events, and invite drops. It runs entirely in your browser — no server, no API key, no tracking.

<p align="center"><img src="docs/popup.png" width="340" alt="The X Link Radar popup watching for Claude passes with a new code found"></p>

## What it can look for

Pick one of the three built-in presets, or paste any exact link prefix. Click **Add filter** right under the address bar to narrow matches by keyword or `from:@handle` — **commas mean OR** (`Paris, SF` matches either; `iOS from:@handle` requires both).

| Radar | Link prefix | Notes |
| --- | --- | --- |
| **Claude Pass** *(default)* | `claude.ai/referral/` | 7-day Claude Pro trials shared by subscribers (new accounts only; Claude asks for a card). Pairs well with **Pause after opening**. |
| **TestFlight** | `testflight.apple.com/join/` | Public iOS and macOS betas that close when they fill up. Filter by topic (e.g. `iOS from:@handle` or `camera, macOS`) and scan the local QR code to open on your phone. |
| **Luma Events** | `lu.ma/` *(also matches `luma.com/`)* | Limited-seat events and demo days. Filter by city or topic (e.g. `Paris, SF` or `AI from:@host`). |
| **Custom filtered links** | `docs.google.com/forms/d/e/`, `partiful.com/e/`, `discord.gg/` | Paste the start of any link without the code at the end (`example.com/invite/` or `example.com/redeem?code=`). For open forms or public invites like `discord.gg/`, add a filter and stay **notify-only**. |

Short links like `bit.ly`, `t.co`, and `forms.gle` don't work by design — you can't tell where they lead before opening them.

## Optional Bluesky (no X tab needed)

Bluesky watching is **off by default**. If you turn it on, your browser asks for optional access to `api.bsky.app` and searches public Bluesky posts directly for your watched prefix and filter — no Bluesky account, no developer server, and no X tab required. Turning it off stops all requests.

## Install

Store listings (Chrome Web Store and Firefox Add-ons) are planned. Until they're live, grab the prebuilt ZIP for your browser from **[GitHub Releases](https://github.com/bathilymamadou-spec/x-link-radar/releases/latest)** — each ZIP already has `manifest.json` at the root (no wrong-folder trap, and no manual `manifest.firefox.json` rename).

### Chrome, Brave, and Edge

1. Download **`x-link-radar-chrome.zip`** from [Releases](https://github.com/bathilymamadou-spec/x-link-radar/releases/latest) and unzip it somewhere permanent (if you move or delete the folder, the extension stops working).
2. Open `chrome://extensions` (`brave://extensions` on Brave, `edge://extensions` on Edge).
3. Turn on **Developer mode**, click **Load unpacked**, and select the unzipped folder containing `manifest.json`.
4. Click the puzzle icon next to the address bar and pin **X Link Radar**.

<details>
<summary>Screenshot &amp; troubleshooting for manual Chrome install</summary>

![The extensions page with Developer mode on and the Load unpacked button](docs/install.png)

- **"Manifest file is missing"?** Select the unzipped folder that directly contains `manifest.json` (and make sure you downloaded `x-link-radar-chrome.zip`, not the repository source archive).
- **Browser says it may be unsafe?** Browsers show that for anything installed outside their store. All the code is open in this repo if you want to look first.

</details>

### Firefox and Zen

1. Download **`x-link-radar-firefox.zip`** from [Releases](https://github.com/bathilymamadou-spec/x-link-radar/releases/latest) — `manifest.json` is already wired for Firefox.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on** and pick `manifest.json` inside the unzipped folder (or pick the ZIP directly).

> **Note:** Until the signed AMO add-on is published, Firefox removes temporary add-ons when you close the browser.

**It stops after the page reloads?** Firefox MV3 doesn't auto-grant site access. Click the X Link Radar icon, then **Allow access** (or turn on `x.com` under `about:addons` → X Link Radar → **Permissions**).

## Use it

1. **Pick what to watch** — choose a preset (or paste a link prefix), and click **Add filter** under the address bar if you want to filter by keywords or `from:@handle`.
2. **Start watching** — for X, sign in to X in the same browser and leave the search tab it opens alone; or turn on optional Bluesky to watch without an X tab.
3. **Act fast** — fresh matches show up with post context, a local QR code on TestFlight links, optional sound and desktop notification, and optional tab opening. Claiming it is up to you.

The gecko is green with its eye open while it's watching, grey and asleep when it isn't. On X, you'll also see this corner status bar:

<p align="center"><img src="docs/watching.png" width="400" alt="The bar on X: watching, with a new link to open"></p>

<details>
<summary>FAQ &amp; settings tips</summary>

- **It skips links I can see on the page.** Only posts from the last 2 minutes count by default, because older links are usually taken. You can change **Skip posts older than** in Settings.
- **It says "Waiting for X".** X limits how often you can search. The extension slows down ahead of limits, waits if throttled, and carries on by itself.
- **Pause after opening a link.** Great for one-shot drops like Claude Pass where catching one link is enough.
- **Open in background tab.** Opens matched links without stealing focus from what you're doing.
- **QR code for TestFlight.** Generates a scannable QR code 100% locally in the popup so you can jump straight to a beta on your phone.
- **No sound or notification?** Try **Test alert** in Settings and check that Do Not Disturb is off.
- **Updating.** Download the latest release ZIP, overwrite the files in the same folder, and click the reload arrow on the extension's card (or reload the temporary add-on in Firefox).

</details>

## Privacy & safety

- **Exact-site matching only:** never opens lookalike domains or short links (`t.co`, `bit.ly`, `forms.gle`). Stay **notify-only** for open forms or public community invites.
- **Built-in spam caps:** opens at most 2 tabs per minute and no more than 1 per account every 10 minutes.
- **Local-only data:** settings, seen links, and the last 50 matched links/snippets stay on your computer. Optional Bluesky queries go directly to `api.bsky.app` only when enabled, and TestFlight QR codes are rendered locally. See [PRIVACY.md](PRIVACY.md) for details.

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
- Licensed under [MIT](LICENSE). Not affiliated with X Corp., Bluesky, Apple, Anthropic, Google, Luma, Partiful, or Discord.
