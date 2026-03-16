# Jimaku Stream Overlay

A Chrome Manifest V3 extension that:

- detects the main HTML5 `<video>` element on the current page,
- resolves the anime on AniList from the detected title when needed,
- searches the Jimaku API for a matching entry,
- fetches subtitles for a selected episode,
- downloads the best subtitle candidate,
- renders the subtitle text as bottom captions plus an optional `asbplayer`-style sidebar next to the player, controlled from the extension popup.

## What it supports

- Jimaku API auth via `Authorization` header
- AniList GraphQL title lookup via `https://graphql.anilist.co`
- Entry lookup via `GET /api/entries/search`
- Episode file lookup via `GET /api/entries/{id}/files?episode=...`
- ASS/SSA and SRT parsing
- Bottom-caption and sidebar transcript rendering on most normal HTML5 stream pages

## Current limitations

- This works only on pages that expose a browser-visible HTML5 video element.
- If a site uses DRM, canvas rendering, or a deeply sandboxed cross-origin iframe, the overlay may not attach correctly.
- ASS styling is simplified to plain timed text. Positioning, karaoke, transforms, and advanced typography are not reproduced.
- The Jimaku search parameter shape is partially inferred from the docs snippets, so the service worker includes a fallback search strategy (`query` then `q`).
- Download path support includes both the documented site-style path and an API-style fallback because the docs snippets did not expose the exact file-download operation example.

## Install locally

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select this folder

## Use

1. Generate an API key in your Jimaku account.
2. Open a page with an HTML5 video stream.
3. Click the extension icon.
4. Paste your API key.
5. Click **Auto detect** or fill in title / episode manually.
6. Optionally provide an AniList ID for a more reliable match. If you leave it blank, the extension now resolves one from AniList automatically before searching Jimaku.
7. Click **Load subtitles**.
8. Use **Show sidebar** from the extension popup when you want the transcript panel.

## Notes

If you want this turned into a site-specific extension for a particular streaming site, the auto-detection logic can be made much more reliable by reading that site’s page metadata directly.
