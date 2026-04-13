# Cognito Mining Chrome Extension

A Chrome Manifest V3 extension that:

- detects the main HTML5 `<video>` element on the current page,
- pulls the current caption track directly from YouTube watch pages,
- resolves the anime on AniList from the detected title when needed,
- searches the Jimaku API for a matching entry,
- fetches subtitles for a selected episode,
- downloads the best subtitle candidate,
- signs in to the configured Cognito Lingua Auth0 tenant from the popup,
- renders the subtitle text as bottom captions plus an optional `asbplayer`-style sidebar next to the player, controlled from the extension popup.

## What it supports

- Jimaku API auth via `Authorization` header
- Cognito Lingua Auth0 sign-in via Chrome's `identity.launchWebAuthFlow` + PKCE
- Cognito Lingua API auth via `Authorization: Bearer <access_token>`
- Cognito Lingua deck selection via `GET /api/decks?user_id=...`
- One-click card creation from the definition card via `GET /api/decks/{deckId}/models` and `POST /api/decks/{deckId}/cards`
- AniList GraphQL title lookup via `https://graphql.anilist.co`
- Entry lookup via `GET /api/entries/search`
- Episode file lookup via `GET /api/entries/{id}/files?episode=...`
- YouTube watch-page caption extraction with a native-track-first fallback to XML transcript parsing
- ASS/SSA and SRT parsing
- Bottom-caption and sidebar transcript rendering on most normal HTML5 stream pages
- Clickable subtitle words with inline definition lookups for Japanese, Chinese, and English text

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

1. If you want to load Jimaku subtitles, generate an API key in your Jimaku account.
2. Open a page with an HTML5 video stream.
3. Click the extension icon.
4. On YouTube watch pages, click **Load subtitles** to pull the video's own captions directly.
5. Sign in with Auth0 from the popup and choose the deck you want the extension to use for future flashcard actions.
6. On non-YouTube pages, paste your Jimaku API key.
7. Click **Auto detect** or fill in title / episode manually.
8. Optionally provide an AniList ID for a more reliable match. If you leave it blank, the extension now resolves one from AniList automatically before searching Jimaku.
9. Click **Load subtitles**.
10. Use **Show sidebar** from the extension popup when you want the transcript panel.
11. Click a word in the bottom subtitle overlay or sidebar transcript to open its definition card.
12. Click **Add card** on the definition card to save that word to your selected Cognito Lingua deck.

## Notes

If you want this turned into a site-specific extension for a particular streaming site, the auto-detection logic can be made much more reliable by reading that site’s page metadata directly.

## Flashcard app environment

The extension reads its flashcard app base URL and Auth0 settings from `env-config.js`. That file can be regenerated from shell environment variables:

```sh
FLASHCARD_APP_ENV=local ./scripts/render-env-config.sh
FLASHCARD_APP_ENV=dev ./scripts/render-env-config.sh
FLASHCARD_APP_ENV=prod ./scripts/render-env-config.sh
```

Supported values:

- `local` -> `http://localhost:5173`
- `dev` -> `https://test-cognito.pendergrass.dev`
- `prod` -> `https://cognito.pendergrass.dev`

You can also override the URL directly:

```sh
FLASHCARD_APP_ENV=local FLASHCARD_APP_URL=http://localhost:3000 ./scripts/render-env-config.sh
``

The extension uses Chrome's redirect URL for Auth0 callbacks. After loading the unpacked extension, add the URL returned by `chrome.identity.getRedirectURL("auth0")` for that installed extension ID to the Auth0 application's allowed callback URLs and logout URLs.

After regenerating `env-config.js`, reload the unpacked extension in Chrome.

## GitHub releases

This repo includes a manual GitHub Actions workflow at `.github/workflows/release.yml` that packages the extension and publishes a GitHub Release.

To use it:

1. Update `manifest.json` with the version you want to ship.
2. Commit and push that version bump to GitHub.
3. In GitHub, open **Actions** -> **Release Extension** -> **Run workflow**.
4. Pick the branch or commit you want to release from.
5. Optionally enter a version. If you leave it blank, the workflow uses `manifest.json`'s version. If you enter one, it must match `manifest.json`.

The workflow creates or updates a release tagged `v<version>` and uploads a zip named `cognito-miner-v<version>.zip`.
