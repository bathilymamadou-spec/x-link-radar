# X Link Radar privacy policy

_Effective December 25, 2026, for version 1.3.1_

X Link Radar has no server and collects nothing about you. It has no analytics, crash reports or ads. What it saves stays in your browser. The only sites involved are X, where it searches, the sites of the links you open and, on Firefox, GitHub for updates.

## What it saves on your computer

- Your settings, including the link you're looking for and your filters.
- The links it has already seen, up to 1,000, so it doesn't open the same one twice. **Forget** in the settings erases them.
- The last 50 links it found. For each one, it keeps the author's handle, the address and time of the post, and up to 140 characters of its text. **Clear** in the popup erases them.

While the browser is open, it also remembers a few temporary things, such as which tab it's watching and which accounts' links it opened recently. They're gone when you close the browser.

Uninstalling the extension deletes everything it saved.

## What other sites see

**X** gets the search, which contains the link you're looking for and your filter, just as if you'd typed it yourself. The extension reloads that search regularly in a tab where you're signed in.

**The sites you open** see a normal visit from your browser. When **Open it** is ticked, the extension can open a link without you clicking it. Untick it if you'd rather choose yourself.

**GitHub** gets a request from Firefox now and then, to check for a new version of the extension. You can turn automatic updates off in `about:addons`. The Chrome version doesn't check for updates.

## What it can access

The extension only asks for access to `x.com` and `twitter.com`. It loads on every page there, but it only looks for links on search pages for the link you've chosen. It reads the posts on the page and the results X sends to it, and adds a small bar at the bottom.

It can reload the search and click X's "Show new posts" button. It doesn't post, like, follow or send messages, and it doesn't read your password or cookies.

## For the technically curious

- The popup and background pages run under a content security policy that blocks network requests: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'`.
- Two scripts, [main-hook.js](extension/src/main-hook.js) and [graphql-parser.js](extension/src/lib/graphql-parser.js), run inside X's own pages (`world: "MAIN"`). They read a copy of the search results and post pages X loads, and pass the posts and links to the rest of the extension. They make no requests of their own and can't reach the extension's storage.
- The Firefox version declares that it collects no data (`data_collection_permissions: { required: ["none"] }`).

## Questions

Open an issue on [GitHub](https://github.com/bathilymamadou-spec/x-link-radar/issues). All the [code](https://github.com/bathilymamadou-spec/x-link-radar) is public under the MIT License.

X Link Radar is an independent project. It isn't affiliated with or endorsed by X Corp., Apple, Anthropic, Google, Luma, Partiful or Discord.
