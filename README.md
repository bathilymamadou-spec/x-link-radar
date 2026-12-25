<img src="extension/icons/icon128.png" width="96" alt="X Link Radar icon">

# X Link Radar

[Lire en français](README.fr.md)

A browser extension that watches X for Claude passes, TestFlight betas, Luma events and invite links. When someone posts one, it tells you or opens it right away.

I made it because the good ones, like Claude Pro guest passes, vanish in seconds, and refreshing X by hand gets old fast. It runs entirely in your browser, doesn't need an API key and doesn't track you. It's in English and French, and follows your browser's language.

<p align="center"><img src="docs/popup.png" width="360" alt="The popup: watching for Claude passes, with a filter and two links found"></p>

## Install

It isn't in the browser stores, but you can get it from here on a computer. Firefox and Zen install it in one click, while Chrome, Brave and Edge take about two minutes.

### Firefox and Zen (140+)

1. Click **[Install X Link Radar](https://github.com/bathilymamadou-spec/x-link-radar/releases/latest/download/x-link-radar-firefox.xpi)** from Firefox or Zen.
2. Let GitHub install the add-on when the browser asks, then click **Add**.
3. If the popup asks for access to X, click **Allow access**.

Mozilla signs the file, so it stays installed when you close the browser. If you loaded an older version from `about:debugging`, remove that one first.

### Chrome, Brave and Edge (120+)

1. **[Download x-link-radar-chrome.zip](https://github.com/bathilymamadou-spec/x-link-radar/releases/latest/download/x-link-radar-chrome.zip)** and unzip it into a folder you'll keep, because the extension stops working if you move or delete it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder. If Chrome says the manifest file is missing, pick the folder that has `manifest.json` directly inside.

![The extensions page with Developer mode on and the Load unpacked button](docs/install.png)

### Updating

Firefox and Zen update it by themselves. Chrome, Brave and Edge don't, so download the ZIP again when there's a new version, replace the files in the same folder and click the reload arrow on the extension's card.

## Use it

1. Sign in to X in the same browser.
2. Click the gecko in your toolbar, choose what to look for, and click **Start watching**.
3. It opens an X tab to search in. Leave that one alone and carry on with what you were doing.

New links show up in the popup and on X, with a sound and a notification if you want them. If you only need one, turn on **Pause after opening a link** in the settings.

The gecko keeps its eye open while it's watching and closes it when it isn't. On X, you'll also see this bar:

<p align="center"><img src="docs/watching.png" width="400" alt="The bar on X: watching, with a new link to open"></p>

## What it can look for

| | Link | When it finds one |
| --- | --- | --- |
| **Claude Pass** *(default)* | `claude.ai/referral/` | Opens it. It's a 7-day Claude Pro trial for new accounts, and Claude asks for a card. |
| **TestFlight** | `testflight.apple.com/join/` | Opens it, since iOS and macOS betas close when they fill up. |
| **Luma Events** | `lu.ma/` and `luma.com/` | Only notifies you, so you can look at the event first. |
| **Another link** | `example.com/invite/` | Up to you. Paste the start of the link, without the code at the end. |

Anyone can post links like `discord.gg/`, so add a filter for those and untick **Open it**. Short links like `bit.ly` don't work because you can't tell where they lead.

### Filters

Click **Add filter** under the link to skip posts you don't care about. The extension remembers a filter for each link.

| Type | To get posts |
| --- | --- |
| `San Francisco, New York` | with either one |
| `iOS camera` | with both words |
| `"demo day"` | with that exact phrase |
| `-crypto` | without that word |
| `from:@handle` | from that account |
| `lang:fr` | in that language |

To combine a list with something else, put it in parentheses, like `(Paris, Montreal) -crypto`. You can skip the accents: `Montreal` also finds `Montréal`.

## If something seems wrong

- **It skipped a link you can see on X.** The post was probably too old. The limit is 2 minutes for Claude passes, 10 for TestFlight and an hour for Luma, and you can change it with **Skip posts older than** in the settings.
- **It found links but didn't open them all.** It opens at most 2 a minute and 20 an hour, and only one per account every 10 minutes, so a spammer can't flood you with tabs.
- **It says "Waiting for X".** X limits how often you can search. The extension waits, then starts again by itself.
- **You don't hear or see alerts.** Click **Test alert** in the settings and check that Do Not Disturb is off.

## Privacy

Your settings and the links it finds stay on your computer. X sees the searches, including your filter, as if you'd typed them yourself. [PRIVACY.md](PRIVACY.md) has the details.

## For developers

It's plain JavaScript with no dependencies or build step. To run it from source on Chrome, load the `extension` folder. On Firefox, run `npm run pack` and load `dist/x-link-radar-firefox.zip` from `about:debugging`.

```bash
npm run check       # syntax
npm test            # unit tests
npm run pack:check  # checks the manifests and languages
npm run pack        # builds the Chrome and Firefox ZIPs in dist/
```

Chrome uses `manifest.json` and Firefox uses `manifest.firefox.json`, so change both together. The texts are in `extension/_locales`. To add a language, copy the `en` folder, name it after the language code (`es`, for example) and translate each `message`.

[MIT](LICENSE). Not affiliated with X, Anthropic, Apple, Luma or Discord.
