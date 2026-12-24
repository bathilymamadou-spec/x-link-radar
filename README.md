<img src="extension/icons/icon128.png" width="96" alt="">

# X Link Radar

A browser extension for Chrome, Brave and Edge (and Firefox, as an experiment) that watches X search and opens fresh invite links the moment they're posted.

I made it because the good ones, like Claude Pro guest passes, are gone within seconds, and refreshing X by hand gets old fast. It runs entirely in your browser with your own X session: no server, no API key, no tracking.

<p align="center"><img src="docs/popup.png" width="340" alt="The X Link Radar popup, watching for Claude passes, with a new code found"></p>

## Install

It isn't on the Chrome Web Store, so you add it by hand. It takes about two minutes, on a computer (not a phone).

1. **[Download the ZIP](https://github.com/bathilymamadou-spec/x-link-radar/archive/refs/heads/main.zip)** and unzip it (on Windows: right-click > **Extract All**). Keep the folder somewhere permanent, like Documents: if you move or delete it, the extension stops working.
2. Type `chrome://extensions` in the address bar and press Enter (`brave://extensions` on Brave, `edge://extensions` on Edge).
3. Turn on **Developer mode** and leave it on.
4. Click **Load unpacked**. Open the unzipped folder until you see the one named `extension`, and select it.
5. Click the puzzle icon next to the address bar and pin **X Link Radar**.

![The extensions page with Developer mode on and the Load unpacked button](docs/install.png)

**"Manifest file is missing"?** You picked the wrong folder. Select the one named `extension`.

**Browser says it may be unsafe?** Browsers say that about anything installed outside their store, because they haven't checked it. All the code is in this repo if you want to look first.

### Firefox and Zen (experimental)

It works there too, but Firefox only accepts it as a temporary add-on: it's removed every time you close the browser, and you have to load it again.

1. Download and unzip the ZIP as above.
2. In the `extension` folder, delete `manifest.json`, then rename `manifest.firefox.json` to `manifest.json`.
3. Type `about:debugging#/runtime/this-firefox` in the address bar and press Enter.
4. Click **Load Temporary Add-on** and pick that `manifest.json`.

**It stops after the page reloads?** Firefox isn't giving it permanent access to X. Click the X Link Radar icon, then **Allow access**. You can also turn on `x.com` in `about:addons` → X Link Radar → **Permissions**.

## Use it

1. Sign in to X in the same browser.
2. Click the X Link Radar icon, choose what to look for and click **Start watching**.
3. Leave the X tab it opens alone and do something else. When a new link shows up, it opens in a new tab with a sound and a notification, unless you untick those. Claiming it is up to you.

The gecko is green with its eye open while it's watching, grey and asleep when it isn't. You'll also see this bar in the corner of the X tab:

<p align="center"><img src="docs/watching.png" width="400" alt="The bar on X: watching, with a new link to open"></p>

**It skips links I can see on the page.** Only posts from the last 2 minutes count, because older links are usually taken. You can change that in the settings.

**It says "Waiting for X".** X limits how often you can search. The extension slows down before that happens, waits if it does, then carries on by itself.

**No sound or notification?** Try **Test alert** in the settings, and check that Do Not Disturb is off.

To update, download the ZIP again, replace the files in the same folder, and click the reload arrow on the extension's card.

## What it can look for

- **Claude Pass** (`claude.ai/referral/`): 7-day Claude Pro trials shared by subscribers. Only for people who have never had a paid Claude plan or trial, and Claude asks for a card.
- **TestFlight** (`testflight.apple.com/join/`): public iOS and macOS betas, which close when they fill up.
- **Another link**: paste the start of the link, without the code at the end. `example.com/invite/` and `example.com/redeem?code=` both work. Short links like `bit.ly` don't, since you can't tell where they lead.

## Staying safe

Anyone can post a link on X, so the extension only opens links on the exact site you chose, never lookalikes or short links it can't read. It opens 2 tabs a minute at most, and no more than one per account every 10 minutes, so a spammer can't flood you.

It can only see X, not your other tabs. Your settings and the last 50 links stay on your computer.

## For developers

```bash
npm run check   # syntax
npm test        # unit tests, with a mocked browser
```

No dependencies and no build step. The icons are drawn in [docs/icon](docs/icon). Needs Chrome 120 or newer, or Firefox 128 or newer. Firefox has its own `manifest.firefox.json`: when you change one manifest, change the other. Licensed under [MIT](LICENSE).
