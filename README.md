<img src="extension/icons/icon128.png" width="96" alt="X Link Radar icon">

# X Link Radar

Watches X — and optionally Bluesky — to catch fresh betas, events, invites, and drops the moment they're posted.

`Chrome · Brave · Edge · Firefox / Zen` · `No server · No API key · No tracking` · `MIT`

I first built it so I'd stop missing Claude Pro guest passes that vanished in seconds. The same problem hits TestFlight betas, Luma events, Partiful RSVPs, and capped signup forms — anything posted first on social that fills up before the algorithm shows it to you.

<p align="center"><img src="docs/popup.png" width="340" alt="The X Link Radar popup watching for fresh links with a new match found"></p>

## What it's great for

Pair any link prefix with an optional keyword or `from:@handle` filter so you only catch the drops you actually want:

| Use case | Example link prefix | Tips |
| --- | --- | --- |
| **TestFlight betas** | `testflight.apple.com/join/` | Default preset. Add a topic filter like `camera, iOS, macOS` and scan the local QR code to open on your phone. |
| **Claude Pass** | `claude.ai/referral/` | 7-day Claude Pro trials shared by subscribers (new accounts only; requires a card). Works well with **Pause after opening**. |
| **Luma events** | `lu.ma/` *(also matches `luma.com/`)* | Limited-seat events and demo days. Add a city or topic filter like `Paris, SF, AI`. |
| **Google Forms waitlists** | `docs.google.com/forms/d/e/` | Paid studies, alphas, and capped signups. Use a filter and keep it **notify-only** rather than blind auto-open. |
| **Partiful RSVPs** | `partiful.com/e/` | Meetups and party RSVPs that fill fast. Filter by city or `from:@host`. |
| **Custom filtered links** | `discord.gg/`, `tally.so/r/`, `example.com/invite/` | Paste any exact site prefix without the code at the end. For public invites like `discord.gg/`, always add a filter and stay **notify-only**. |

Short links like `bit.ly`, `t.co`, and `forms.gle` are intentionally rejected — you can't tell where they lead before opening them.

## Optional Bluesky (no X tab needed)

Bluesky search is **off by default**. If you turn it on, your browser asks for optional access to `api.bsky.app` and queries public Bluesky posts directly for your watched prefix and filter — no Bluesky login, no developer server, and no X tab required. Turning it off stops all requests.

## Install

Store listings (Chrome Web Store and Firefox Add-ons) are planned. Until they are live, install the prebuilt release ZIP for your browser from **[GitHub Releases](https://github.com/bathilymamadou-spec/x-link-radar/releases/latest)** — each ZIP already has `manifest.json` at the root (no wrong-folder trap, and no manual `manifest.firefox.json` renaming).

### Chrome, Brave, and Edge

1. Download **`x-link-radar-chrome.zip`** from [Releases](https://github.com/bathilymamadou-spec/x-link-radar/releases/latest) and unzip it into a permanent folder (if you move or delete it, the extension stops working).
2. Open `chrome://extensions` (`brave://extensions` on Brave, `edge://extensions` on Edge).
3. Turn on **Developer mode**, click **Load unpacked**, and select the unzipped folder containing `manifest.json`.
4. Click the puzzle icon next to the address bar and pin **X Link Radar**.

<details>
<summary>Screenshot &amp; troubleshooting for manual Chrome install</summary>

![The extensions page with Developer mode on and the Load unpacked button](docs/install.png)

- **"Manifest file is missing"?** Select the unzipped folder that directly contains `manifest.json` (and make sure you downloaded `x-link-radar-chrome.zip`, not the repository source archive).
- **Browser warning about extensions outside the store?** Browsers show that for any unpacked extension they haven't reviewed. All source code is open in this repository.

</details>

### Firefox and Zen

1. Download **`x-link-radar-firefox.zip`** from [Releases](https://github.com/bathilymamadou-spec/x-link-radar/releases/latest) (no deleting or renaming `manifest.firefox.json` needed).
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on** and pick `manifest.json` inside the unzipped folder (or pick the ZIP directly).

> **Note:** Until the signed AMO add-on / `.xpi` is published, Firefox removes temporary add-ons when you close the browser.

**Stops after the page reloads?** Firefox MV3 doesn't auto-grant site access. Click the X Link Radar icon, then **Allow access** (or enable `x.com` under `about:addons` → X Link Radar → **Permissions**).

## How to use

1. **Pick a radar** — choose a preset (or paste a custom link prefix) and add an optional keyword or `from:@handle` filter.
2. **Start watching** — for X, sign in to X in the same browser and leave the search tab it opens running; or enable optional Bluesky to watch without an X tab.
3. **Act fast** — fresh matches show up with post context, a local QR button, optional sound and desktop notification, and optional tab opening.

The gecko is green with its eye open while watching, grey and asleep when paused. On X, you'll also see this corner status bar:

<p align="center"><img src="docs/watching.png" width="400" alt="The bar on X: watching, with a new link to open"></p>

<details>
<summary>FAQ &amp; settings tips</summary>

- **It skips links I can see on the page.** By default only posts from the last 2 minutes count, since older links are usually claimed. You can adjust **Skip posts older than** in Settings (0 for any age, up to 3600 seconds).
- **It says "Waiting for X".** X limits how often you can search. X Link Radar slows down ahead of limits, backs off if throttled, and resumes on its own.
- **Pause after opening a link.** Useful for one-shot drops like Claude Pass where catching one link is enough.
- **Open in background tab.** Opens matched links without stealing focus from what you're doing.
- **QR code.** Generates a scannable QR code 100% locally in the popup so you can send a matched link (like a TestFlight invite) straight to your phone.
- **No sound or notification?** Click **Test alert** in Settings and check that Do Not Disturb / Focus mode is off.
- **Updating.** Download the latest release ZIP, overwrite the files in the same folder, and click the reload arrow on the extension's card (or reload the temporary add-on in Firefox).

</details>

## Privacy & safety

- **Exact-site matching only:** never opens lookalike domains or short links (`t.co`, `bit.ly`, `forms.gle`). Use **notify-only** for untrusted forms or public community invites.
- **Built-in spam caps:** opens at most 2 tabs per minute and no more than 1 per account every 10 minutes.
- **Local-only data:** settings, saved radars, seen links, and the last 50 matched links/snippets stay on your computer. Optional Bluesky queries go directly to `api.bsky.app` only when enabled, and QR codes are rendered locally. See [PRIVACY.md](PRIVACY.md) for full details.

## For developers

```bash
npm run check       # syntax check across extension scripts and scripts/pack.cjs
npm test            # unit tests (mocked browser + packager tests)
npm run pack:check  # run all manifest, parity, and importScripts preflight checks
npm run pack        # build dist/x-link-radar-chrome.zip and dist/x-link-radar-firefox.zip
```

- Zero dependencies and zero build step — pure JS/HTML/CSS plus a zero-dependency deterministic PKZIP packager in [scripts/pack.cjs](scripts/pack.cjs).
- Supports **Chrome 120+** (and Chromium browsers) and **Firefox 140+** (required for `data_collection_permissions`).
- Extension icons live in [docs/icon](docs/icon).
- Keep `extension/manifest.json` and `extension/manifest.firefox.json` in sync — `npm run pack:check` validates version parity, manifest parity, referenced files, and `importScripts(...)` parity against `background.scripts`.
- Licensed under [MIT](LICENSE). Not affiliated with X Corp., Bluesky, Apple, Anthropic, Google, Luma, Partiful, or Discord.
