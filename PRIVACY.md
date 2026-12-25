# Privacy Policy — X Link Radar

_Effective date: December 25, 2026 · Applies to X Link Radar v1.2.0_

**Short version:** No developer server. No analytics. No tracking. No ads. Everything stays in your browser unless you explicitly turn on optional Bluesky watching.

## What stays on your computer

X Link Radar stores the following locally using your browser's extension storage (`chrome.storage.local` / `browser.storage.local`):

- **Settings and preferences:** your watched link prefix, optional keyword/`from:` filter, check interval, freshness window, alert toggles (open, background tab, sound, notification), pause-after-open and quote-ignore options, and rate-limit cooldown state.
- **Seen links:** identifiers of links the extension has already handled so the same link is not opened twice. Clicking **Forget** clears this list.
- **Recent history:** the last **50** matched links along with their post metadata and short text snippets so you can inspect context before clicking. Clicking **Clear** deletes this history.

None of this data is sent to the developer or any third party.

## X (Twitter) session and permissions

- X Link Radar requests host access to `https://x.com/*` and `https://twitter.com/*` strictly to read search results on X tabs opened for watching and display a small corner status bar when watching is active.
- Your X login session stays strictly between your browser and X. The extension never reads, stores, or transmits your credentials or cookies, never accesses unrelated tabs, and never modifies or posts content on your behalf.

## Optional Bluesky watching (off by default)

- Bluesky watching is **disabled by default**.
- Access to `https://api.bsky.app/*` is declared as an **optional host permission** and is requested only when you explicitly enable Bluesky. In addition, the extension's Content Security Policy (`connect-src https://api.bsky.app`) restricts outbound network requests from extension pages strictly to `https://api.bsky.app`.
- When enabled, your browser sends **only your watched link prefix and optional filter** directly to Bluesky's public search API (`api.bsky.app`). No Bluesky account or password is used, and no traffic passes through any developer server.
- Turning Bluesky off stops all requests immediately.

## Local TestFlight QR code generation

When you display a QR code for a matched TestFlight link to open a beta on your phone, the QR code is generated **100% locally** inside the extension popup as an inline SVG. No link is sent to any external QR service.

## Page-world script boundary (`world: "MAIN"`)

Two small read-only scripts (`src/lib/graphql-parser.js` and `src/main-hook.js`) run in the page's JavaScript world (`world: "MAIN"`) on `x.com` and `twitter.com` only. They inspect responses X already fetches for your search tab to extract matching link candidates (URL, author handle, timestamp, and snippet) and pass them to the extension's isolated content script via bounded messages. They cannot read extension storage, cannot call browser extension APIs, and never send data off your device.

## Data sharing, retention, and deletion

- X Link Radar does **not** collect, sell, rent, or share personal data, and includes **no** analytics, telemetry, crash reporting, or advertising SDKs.
- Local data remains on your device until you clear it (**Clear** for the last 50 links/snippets, **Forget** for seen links) or uninstall the extension, which removes all stored data.

## Trademarks

X Link Radar is an independent open-source project and is not affiliated with or endorsed by X Corp., Bluesky, Apple, Anthropic, Google, Luma, Partiful, or Discord.

## Contact and source code

All source code is public under the MIT License:

- Repository: [https://github.com/bathilymamadou-spec/x-link-radar](https://github.com/bathilymamadou-spec/x-link-radar)
- Questions or privacy reports: [GitHub Issues](https://github.com/bathilymamadou-spec/x-link-radar/issues)
