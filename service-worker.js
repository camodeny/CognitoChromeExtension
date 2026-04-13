importScripts("env-config.js");

const API_BASE = "https://jimaku.cc";
const ANILIST_API = "https://graphql.anilist.co";
const JISHO_API = "https://jisho.org/api/v1/search/words";
const DONG_CHINESE_DICTIONARY_BASE = "https://www.dong-chinese.com/wiki";
const GOOGLE_TRANSLATE_API = "https://translate.googleapis.com/translate_a/single";
const ENGLISH_DICTIONARY_API = "https://api.dictionaryapi.dev/api/v2/entries/en";
const FLASHCARD_APP_BASE = getFlashcardAppBase();
const TOP_FRAME_ID = 0;
const AUTO_LOAD_SESSION_PREFIX = "autoLoadTab:";
const AUTO_LOAD_RETRY_COOLDOWN_MS = 60000;
const FLASHCARD_AUTH_SESSION_STORAGE_KEY = "flashcardAuthSession";
const FLASHCARD_USER_STORAGE_KEY = "flashcardUser";
const FLASHCARD_SELECTED_DECK_STORAGE_KEY = "flashcardSelectedDeck";
const FLASHCARD_AUTH_EXPIRY_SKEW_MS = 60000;
const definitionCache = new Map();
const chineseSentenceCache = new Map();
const koreanSentenceCache = new Map();

importScripts("youtube.js");

function getFlashcardAppBase() {
  const configuredUrl = globalThis.__JIMAKU_OVERLAY_ENV__?.flashcardAppBase;
  if (typeof configuredUrl === "string" && configuredUrl.trim()) {
    return configuredUrl.trim().replace(/\/+$/, "");
  }

  return "https://cognito.pendergrass.dev";
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "LOOKUP_DEFINITION") {
    lookupDefinition(message.word, message.sourceMeta)
      .then((definition) => sendResponse({ ok: true, definition }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "LOAD_YOUTUBE_SUBTITLES_FOR_TAB") {
    loadYouTubeSubtitlesForTab(message.tabId, { trackId: message.trackId })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "LIST_YOUTUBE_SUBTITLE_TRACKS_FOR_TAB") {
    listYouTubeSubtitleTracksForTab(message.tabId)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "LOAD_SUBTITLES_FOR_TAB") {
    loadSubtitlesForTab(message.tabId, message.payload)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "PAGE_METADATA_CHANGED") {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "Missing tab context." });
      return;
    }

    maybeAutoLoadForTab(tabId, message.payload)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "DISABLE_AUTO_LOAD_FOR_TAB") {
    disableAutoLoadForTab(message.tabId)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "GET_FLASHCARD_AUTH_USER") {
    refreshFlashcardAuthUser()
      .then((user) => sendResponse({ ok: true, user }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "FLASHCARD_AUTH_LOGIN" || message.type === "FLASHCARD_LOGIN_OR_REGISTER") {
    signInFlashcardUser()
      .then((user) => sendResponse({ ok: true, user }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "FLASHCARD_LOGOUT") {
    logoutFlashcardAuthUser()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "GET_FLASHCARD_DECKS") {
    getFlashcardDeckState()
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "SET_FLASHCARD_SELECTED_DECK") {
    saveFlashcardSelectedDeck(message.payload || {})
      .then((selectedDeck) => sendResponse({ ok: true, selectedDeck }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "ADD_FLASHCARD_CARD") {
    addFlashcardCard(message.payload || {})
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "PREPARE_FLASHCARD_CARD") {
    prepareFlashcardCard(message.payload || {})
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "ADD_FLASHCARD_CARD_WITH_MEDIA") {
    addFlashcardCardWithMedia(message.payload || {})
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
});

function isInjectableUrl(url = "") {
  return /^https?:/i.test(url);
}

async function ensureContentScript(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab?.id) {
    throw new Error("Target tab not found.");
  }
  if (!isInjectableUrl(tab.url)) {
    throw new Error("This page does not allow extension injection. Open a normal website with a video player.");
  }

  try {
    await chrome.scripting.insertCSS({
      target: { tabId, allFrames: true },
      files: ["content.css"]
    });
  } catch (error) {
    // Ignore duplicate insertion issues.
  }

  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ["content.js"]
  });
}

async function loadSubtitlesForTab(tabId, { apiKey, title, episode, anilistId, entryId, entryName }, options = {}) {
  await ensureContentScript(tabId);

  const numericEpisode = Number(episode);
  if (!Number.isFinite(numericEpisode) || numericEpisode < 1) {
    throw new Error("Provide a valid episode number.");
  }

  let aniListMatch = null;
  let resolvedAniListId = anilistId || null;
  let entry = entryId
    ? { id: entryId, name: entryName || title || "Jimaku" }
    : null;

  if (!entry) {
    aniListMatch = await resolveAniListMatch(title, anilistId);
    resolvedAniListId = aniListMatch?.id || anilistId || null;
    entry = await findEntry(apiKey, { title, anilistId: resolvedAniListId });
    if (!entry?.id) {
      throw new Error("No matching Jimaku entry found.");
    }
  }

  const files = await getFiles(apiKey, entry.id, numericEpisode);
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error(`No subtitle files found for episode ${numericEpisode}.`);
  }

  const bestFile = chooseBestFile(files, numericEpisode);
  if (!bestFile) {
    throw new Error("No usable subtitle file was returned by Jimaku.");
  }

  const text = await downloadSubtitle(apiKey, entry.id, bestFile);

  const response = await chrome.tabs.sendMessage(tabId, {
    type: "SET_SUBTITLES",
    subtitlesText: text,
    fileName: getFileName(bestFile),
    sourceMeta: {
      entryId: entry.id,
      entryName: entry.name || entry.english_name || title,
      anilistId: resolvedAniListId,
      episode: numericEpisode,
      fileName: getFileName(bestFile),
      languageCode: inferSubtitleLanguageCodeFromFileName(getFileName(bestFile))
    }
  }, { frameId: TOP_FRAME_ID });

  if (response && response.ok === false) {
    throw new Error(response.error || "The page rejected the subtitles.");
  }

  const pageMetadata = options.pageMetadata || await getPageMetadata(tabId);
  await saveAutoLoadContext(tabId, {
    apiKey,
    title: title || entry.name || entry.english_name || "",
    anilistId: resolvedAniListId,
    entryId: entry.id,
    entryName: entry.name || entry.english_name || title || "Jimaku",
    pageTitle: pageMetadata?.title || "",
    pageUrl: pageMetadata?.url || "",
    lastAttemptedEpisode: numericEpisode,
    lastAttemptedAt: Date.now(),
    lastLoadedEpisode: numericEpisode
  });

  return {
    anilistId: resolvedAniListId,
    anilistTitle: aniListMatch?.preferredTitle || null,
    message: formatLoadMessage({
      fileName: getFileName(bestFile),
      entryName: entry.name || entry.english_name || "Jimaku",
      anilistId: resolvedAniListId,
      anilistTitle: aniListMatch?.preferredTitle || null,
      usedResolvedAniList: !anilistId && !!aniListMatch?.id
    })
  };
}

async function maybeAutoLoadForTab(tabId, payload = {}) {
  const context = await getAutoLoadContext(tabId);
  if (!context?.apiKey || !context?.entryId) {
    return { skipped: "no-context" };
  }

  const episode = Number(payload.episode);
  if (!Number.isFinite(episode) || episode < 1) {
    return { skipped: "invalid-episode" };
  }

  if (episode === Number(context.lastLoadedEpisode)) {
    return { skipped: "already-loaded" };
  }

  const attemptedRecently =
    episode === Number(context.lastAttemptedEpisode) &&
    Date.now() - Number(context.lastAttemptedAt || 0) < AUTO_LOAD_RETRY_COOLDOWN_MS;
  if (attemptedRecently) {
    return { skipped: "cooldown" };
  }

  if (!titlesLookRelated(payload.title, context.pageTitle || context.title || context.entryName)) {
    return { skipped: "title-mismatch" };
  }

  await saveAutoLoadContext(tabId, {
    ...context,
    pageTitle: payload.title || context.pageTitle || "",
    pageUrl: payload.url || context.pageUrl || "",
    lastAttemptedEpisode: episode,
    lastAttemptedAt: Date.now()
  });

  try {
    const result = await loadSubtitlesForTab(tabId, {
      apiKey: context.apiKey,
      title: context.title || payload.title || context.entryName || "",
      episode,
      anilistId: context.anilistId || null,
      entryId: context.entryId,
      entryName: context.entryName || context.title || ""
    }, {
      pageMetadata: {
        title: payload.title || context.pageTitle || "",
        episode,
        url: payload.url || context.pageUrl || ""
      }
    });

    return { autoLoaded: true, ...result };
  } catch (error) {
    await saveAutoLoadContext(tabId, {
      ...context,
      pageTitle: payload.title || context.pageTitle || "",
      pageUrl: payload.url || context.pageUrl || "",
      lastAttemptedEpisode: episode,
      lastAttemptedAt: Date.now()
    });
    throw error;
  }
}

async function disableAutoLoadForTab(tabId) {
  if (!tabId) return;
  await chrome.storage.session.remove(getAutoLoadSessionKey(tabId));
}

async function getPageMetadata(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: "AUTO_DETECT" }, { frameId: TOP_FRAME_ID });
    return response || null;
  } catch (error) {
    return null;
  }
}

function getAutoLoadSessionKey(tabId) {
  return `${AUTO_LOAD_SESSION_PREFIX}${tabId}`;
}

async function getAutoLoadContext(tabId) {
  const key = getAutoLoadSessionKey(tabId);
  const stored = await chrome.storage.session.get(key);
  return stored?.[key] || null;
}

async function saveAutoLoadContext(tabId, context) {
  const key = getAutoLoadSessionKey(tabId);
  await chrome.storage.session.set({
    [key]: {
      ...context,
      updatedAt: Date.now()
    }
  });
}

async function getFlashcardAuthUser() {
  const stored = await chrome.storage.local.get(FLASHCARD_USER_STORAGE_KEY);
  return normalizeFlashcardUser(stored?.[FLASHCARD_USER_STORAGE_KEY]);
}

async function getFlashcardAuthSession() {
  const stored = await chrome.storage.local.get(FLASHCARD_AUTH_SESSION_STORAGE_KEY);
  return normalizeFlashcardAuthSession(stored?.[FLASHCARD_AUTH_SESSION_STORAGE_KEY]);
}

async function saveFlashcardAuthSession(session) {
  const normalizedSession = normalizeFlashcardAuthSession(session);
  if (!normalizedSession?.accessToken) {
    throw new Error("Auth0 sign-in succeeded but no access token was returned.");
  }

  await chrome.storage.local.set({
    [FLASHCARD_AUTH_SESSION_STORAGE_KEY]: normalizedSession
  });

  return normalizedSession;
}

async function saveFlashcardAuthUser(user) {
  const normalizedUser = normalizeFlashcardUser(user);
  if (!normalizedUser) {
    throw new Error("Sign-in succeeded but no valid user was returned.");
  }

  await chrome.storage.local.set({
    [FLASHCARD_USER_STORAGE_KEY]: normalizedUser
  });

  return normalizedUser;
}

async function clearFlashcardAuthUser() {
  await chrome.storage.local.remove([
    FLASHCARD_AUTH_SESSION_STORAGE_KEY,
    FLASHCARD_USER_STORAGE_KEY,
    FLASHCARD_SELECTED_DECK_STORAGE_KEY
  ]);
}

async function refreshFlashcardAuthUser() {
  const config = getFlashcardAuthConfig();
  if (!config.enabled) {
    return getFlashcardAuthUser();
  }

  const accessToken = await ensureFlashcardAccessToken({ interactive: false });
  if (!accessToken) {
    await clearFlashcardAuthUser();
    return null;
  }

  try {
    return await fetchAuthenticatedFlashcardUser(accessToken);
  } catch (error) {
    await clearFlashcardAuthUser();
    return null;
  }
}

async function signInFlashcardUser() {
  const config = getFlashcardAuthConfig();
  if (!config.enabled) {
    throw new Error("Auth0 is not configured for this extension.");
  }

  const accessToken = await ensureFlashcardAccessToken({ interactive: true });
  if (!accessToken) {
    throw new Error("Auth0 did not return an access token.");
  }

  return fetchAuthenticatedFlashcardUser(accessToken);
}

async function logoutFlashcardAuthUser() {
  const config = getFlashcardAuthConfig();
  const redirectUri = chrome.identity.getRedirectURL("auth0");

  await clearFlashcardAuthUser();

  if (!config.enabled) {
    return;
  }

  const logoutUrl = new URL(`https://${config.domain}/v2/logout`);
  logoutUrl.searchParams.set("client_id", config.clientId);
  logoutUrl.searchParams.set("returnTo", redirectUri);

  try {
    await chrome.identity.launchWebAuthFlow({
      url: logoutUrl.toString(),
      interactive: false
    });
  } catch (error) {
    // Clearing local auth state is enough even if the remote logout redirect is not configured.
  }
}

function normalizeFlashcardUser(user) {
  if (!user || typeof user !== "object") {
    return null;
  }

  const id = user.id == null ? "" : String(user.id).trim();
  const email = typeof user.email === "string" ? user.email.trim() : "";

  if (!id || !email) {
    return null;
  }

  return {
    id,
    email,
    name: typeof user.name === "string" ? user.name : "",
    created_at: user.created_at || null,
    updated_at: user.updated_at || null
  };
}

function normalizeFlashcardAuthSession(session) {
  if (!session || typeof session !== "object") {
    return null;
  }

  const accessToken = typeof session.accessToken === "string" ? session.accessToken.trim() : "";
  const refreshToken = typeof session.refreshToken === "string" ? session.refreshToken.trim() : "";
  const tokenType = typeof session.tokenType === "string" ? session.tokenType.trim() : "Bearer";
  const scope = typeof session.scope === "string" ? session.scope.trim() : "";
  const expiresAt = Number.isFinite(Number(session.expiresAt))
    ? Number(session.expiresAt)
    : 0;

  if (!accessToken || !expiresAt) {
    return null;
  }

  return {
    accessToken,
    refreshToken,
    tokenType,
    scope,
    expiresAt
  };
}

function normalizeFlashcardDeck(deck) {
  if (!deck || typeof deck !== "object") {
    return null;
  }

  const id = deck.id == null ? "" : String(deck.id).trim();
  const titleSource = typeof deck.title === "string" ? deck.title : deck.name;
  const title = typeof titleSource === "string" ? titleSource.trim() : "";

  if (!id || !title) {
    return null;
  }

  return {
    id,
    title,
    language: typeof deck.language === "string" ? deck.language.trim() : "",
    source: typeof deck.source === "string" ? deck.source.trim() : "",
    cardCount: Number.isFinite(Number(deck.card_count))
      ? Number(deck.card_count)
      : Number.isFinite(Number(deck.cardCount))
        ? Number(deck.cardCount)
        : null
  };
}

function normalizeFlashcardModel(model) {
  if (!model || typeof model !== "object") {
    return null;
  }

  const id = model.id == null ? "" : String(model.id).trim();
  const name = typeof model.name === "string" ? model.name.trim() : "";
  const fields = Array.isArray(model.fields)
    ? model.fields.map((field) => String(field || "").trim()).filter(Boolean)
    : [];
  const fieldContentTypes = model.field_content_types && typeof model.field_content_types === "object"
    ? Object.fromEntries(
      Object.entries(model.field_content_types)
        .map(([fieldName, contentType]) => [String(fieldName || "").trim(), String(contentType || "").trim().toLowerCase()])
        .filter(([fieldName]) => fieldName)
    )
    : {};

  if (!id || !fields.length) {
    return null;
  }

  return {
    id,
    name,
    isCloze: !!model.is_cloze,
    fields,
    fieldContentTypes
  };
}

function getFlashcardAuthConfig() {
  const rawConfig = globalThis.__JIMAKU_OVERLAY_ENV__?.flashcardAuth;
  const domain = typeof rawConfig?.domain === "string"
    ? rawConfig.domain.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "")
    : "";
  const clientId = typeof rawConfig?.clientId === "string" ? rawConfig.clientId.trim() : "";
  const audience = typeof rawConfig?.audience === "string" ? rawConfig.audience.trim() : "";
  const useRefreshTokens = rawConfig?.useRefreshTokens === true
    || String(rawConfig?.useRefreshTokens || "").trim().toLowerCase() === "true";
  const scope = useRefreshTokens
    ? "openid profile email offline_access"
    : "openid profile email";

  return {
    enabled: !!(domain && clientId && audience),
    domain,
    clientId,
    audience,
    useRefreshTokens,
    scope
  };
}

async function ensureFlashcardAccessToken({ interactive = false, forceRefresh = false } = {}) {
  const config = getFlashcardAuthConfig();
  if (!config.enabled) {
    return null;
  }

  const session = await getFlashcardAuthSession();
  const now = Date.now();
  if (
    session?.accessToken
    && !forceRefresh
    && session.expiresAt - FLASHCARD_AUTH_EXPIRY_SKEW_MS > now
  ) {
    return session.accessToken;
  }

  if (!interactive) {
    await clearFlashcardAuthUser();
    return null;
  }

  const nextSession = await runInteractiveFlashcardAuthFlow();
  return nextSession.accessToken;
}

async function runInteractiveFlashcardAuthFlow() {
  const config = getFlashcardAuthConfig();
  if (!config.enabled) {
    throw new Error("Auth0 is not configured for this extension.");
  }

  const redirectUri = chrome.identity.getRedirectURL("auth0");
  const state = createRandomToken();
  const authorizeUrl = new URL(`https://${config.domain}/authorize`);
  authorizeUrl.searchParams.set("response_type", "token");
  authorizeUrl.searchParams.set("client_id", config.clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", config.scope);
  authorizeUrl.searchParams.set("audience", config.audience);
  authorizeUrl.searchParams.set("state", state);

  let callbackUrl = "";
  try {
    callbackUrl = await chrome.identity.launchWebAuthFlow({
      url: authorizeUrl.toString(),
      interactive: true
    });
  } catch (error) {
    throw new Error(formatFlashcardAuthLaunchError(error, authorizeUrl.toString()));
  }

  if (!callbackUrl) {
    throw new Error("Auth0 sign-in did not complete.");
  }

  const callback = new URL(callbackUrl);
  const hashParams = new URLSearchParams(callback.hash.replace(/^#/, ""));
  const errorCode = callback.searchParams.get("error") || hashParams.get("error");
  if (errorCode) {
    throw new Error(
      formatFlashcardAuthError(
        errorCode,
        callback.searchParams.get("error_description") || hashParams.get("error_description")
      )
    );
  }

  const returnedState = callback.searchParams.get("state") || hashParams.get("state");
  if (returnedState !== state) {
    throw new Error("Auth0 returned an invalid state value.");
  }

  const accessToken = hashParams.get("access_token");
  if (!accessToken) {
    throw new Error(
      "Auth0 completed the redirect but did not return an access token. Check that the Auth0 application allows implicit access-token responses for this SPA client."
    );
  }

  return saveFlashcardAuthSession({
    accessToken,
    refreshToken: "",
    tokenType: hashParams.get("token_type") || "Bearer",
    scope: hashParams.get("scope") || config.scope,
    expiresAt: Date.now() + (Number(hashParams.get("expires_in")) || 0) * 1000
  });
}

async function fetchAuthenticatedFlashcardUser(accessToken) {
  const url = `${FLASHCARD_APP_BASE}/api/auth/me`;
  let response;
  try {
    response = await fetch(url, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`
      }
    });
  } catch (error) {
    throw new Error(formatFlashcardNetworkError({
      context: "Cognito auth verification",
      url,
      error,
      hint: "Check that flashcardAppBase points to a reachable Cognito deployment and reload the extension after changing env-config.js."
    }));
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.ok) {
    throw new Error(
      data?.message || data?.error || `Unable to load the authenticated user (${response.status})`
    );
  }

  return saveFlashcardAuthUser(data.user);
}

function formatFlashcardAuthError(code, description) {
  const normalizedCode = String(code || "").trim();
  const normalizedDescription = String(description || "").trim();
  const fallback = "Unable to complete the Auth0 sign-in flow.";
  const lowerDescription = normalizedDescription.toLowerCase();

  if (normalizedCode === "access_denied" && lowerDescription === "unauthorized") {
    return "Auth0 rejected the code exchange. Add this extension's redirect URL to the Auth0 application's allowed callback and logout URLs.";
  }

  if (normalizedCode && normalizedDescription && !lowerDescription.includes(normalizedCode.toLowerCase())) {
    return `${normalizedDescription} (${normalizedCode})`;
  }

  return normalizedDescription || normalizedCode || fallback;
}

function formatFlashcardAuthLaunchError(error, authorizeUrl) {
  const message = String(error?.message || error || "").trim();
  if (!message) {
    return "Unable to open the Auth0 sign-in window.";
  }
  if (/The user did not approve access|User interaction required|canceled|cancelled/i.test(message)) {
    return "Auth0 sign-in was canceled before completion.";
  }
  if (/Failed to fetch/i.test(message)) {
    return `Unable to open Auth0 sign-in at ${authorizeUrl}. Check that the Auth0 domain is reachable and the browser allowed the redirect flow.`;
  }
  return `Auth0 sign-in failed before redirect completion: ${message}`;
}

function formatFlashcardNetworkError({ context, url, error, hint = "" }) {
  const message = String(error?.message || error || "").trim();
  if (!message || /Failed to fetch/i.test(message) || error instanceof TypeError) {
    return `${context} request failed for ${url}. ${hint}`.trim();
  }
  return `${context} request failed for ${url}: ${message}`;
}

function createRandomToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function getFlashcardDeckState() {
  const user = await getFlashcardAuthUser();
  if (!user?.id) {
    return {
      decks: [],
      selectedDeck: null
    };
  }

  const payload = await fetchFlashcardJson(`/api/decks?user_id=${encodeURIComponent(user.id)}`);
  if (!payload.ok) {
    throw new Error(payload.error || payload.message || `Request failed (${payload.status})`);
  }

  const decks = Array.isArray(payload.decks)
    ? payload.decks.map(normalizeFlashcardDeck).filter(Boolean)
    : [];
  const selectedDeck = await resolveFlashcardSelectedDeck(user.id, decks);

  return { decks, selectedDeck };
}

async function resolveFlashcardSelectedDeck(userId, decks) {
  const stored = await chrome.storage.local.get(FLASHCARD_SELECTED_DECK_STORAGE_KEY);
  const selectedDeck = normalizeStoredFlashcardSelectedDeck(
    stored?.[FLASHCARD_SELECTED_DECK_STORAGE_KEY]
  );

  const matchingStoredDeck = selectedDeck?.userId === String(userId)
    ? decks.find((deck) => deck.id === selectedDeck.id) || null
    : null;

  if (matchingStoredDeck) {
    const normalizedSelection = {
      ...matchingStoredDeck,
      userId: String(userId)
    };
    await chrome.storage.local.set({
      [FLASHCARD_SELECTED_DECK_STORAGE_KEY]: normalizedSelection
    });
    return normalizedSelection;
  }

  if (!decks.length) {
    await chrome.storage.local.remove(FLASHCARD_SELECTED_DECK_STORAGE_KEY);
    return null;
  }

  const fallbackSelection = {
    ...decks[0],
    userId: String(userId)
  };
  await chrome.storage.local.set({
    [FLASHCARD_SELECTED_DECK_STORAGE_KEY]: fallbackSelection
  });
  return fallbackSelection;
}

function normalizeStoredFlashcardSelectedDeck(value) {
  if (!value || typeof value !== "object") {
    return null;
  }

  const deck = normalizeFlashcardDeck(value);
  const userId = value.userId == null ? "" : String(value.userId).trim();
  if (!deck || !userId) {
    return null;
  }

  return {
    ...deck,
    userId
  };
}

async function saveFlashcardSelectedDeck({ deckId }) {
  const user = await getFlashcardAuthUser();
  if (!user?.id) {
    throw new Error("Sign in to choose a flashcard deck.");
  }

  const normalizedDeckId = String(deckId || "").trim();
  if (!normalizedDeckId) {
    throw new Error("Choose a flashcard deck.");
  }

  const { decks } = await getFlashcardDeckState();
  const matchingDeck = decks.find((deck) => deck.id === normalizedDeckId);
  if (!matchingDeck) {
    throw new Error("The selected deck is no longer available.");
  }

  const selectedDeck = {
    ...matchingDeck,
    userId: user.id
  };

  await chrome.storage.local.set({
    [FLASHCARD_SELECTED_DECK_STORAGE_KEY]: selectedDeck
  });

  return selectedDeck;
}

async function addFlashcardCard({ definition, contextText, sourceMeta }) {
  const draft = await prepareFlashcardCard({ definition, contextText, sourceMeta });

  const payload = await fetchFlashcardJson(`/api/decks/${encodeURIComponent(draft.selectedDeck.id)}/cards`, {
    method: "POST",
    body: {
      user_id: draft.user.id,
      model_id: draft.model.id,
      fields: draft.fields
    }
  });

  if (!payload.ok) {
    throw new Error(payload.error || payload.message || `Request failed (${payload.status})`);
  }

  return {
    selectedDeck: draft.selectedDeck,
    model: draft.model,
    cards: Array.isArray(payload.data?.cards) ? payload.data.cards : [],
    note: payload.data?.note || null
  };
}

async function prepareFlashcardCard({ definition, contextText, sourceMeta }) {
  const user = await getFlashcardAuthUser();
  if (!user?.id) {
    throw new Error("Sign in to add cards.");
  }

  const { selectedDeck } = await getFlashcardDeckState();
  if (!selectedDeck?.id) {
    throw new Error("Choose a flashcard deck first.");
  }

  const model = await getPreferredFlashcardModel(selectedDeck.id, user.id, definition, sourceMeta);
  if (!model) {
    throw new Error("No usable note type found for the selected deck.");
  }

  const fields = await buildFlashcardFields({
    model,
    definition,
    contextText,
    sourceMeta
  });

  return {
    user,
    selectedDeck,
    model,
    fields,
    upload: {
      videoFieldName: getFlashcardVideoFieldName(model)
    }
  };
}

async function addFlashcardCardWithMedia({ definition, contextText, sourceMeta, media }) {
  const draft = await prepareFlashcardCard({ definition, contextText, sourceMeta });
  const videoFieldName = String(draft.upload?.videoFieldName || "").trim();
  if (!videoFieldName) {
    throw new Error("The selected deck's Chinese model does not expose a video field.");
  }

  const blob = decodeBinaryPayloadToBlob(media?.bytes, media?.mimeType);
  const fileName = String(media?.fileName || "").trim();
  if (!blob || !fileName) {
    throw new Error("The recorded sentence clip could not be prepared for upload.");
  }

  const fields = {
    ...draft.fields,
    [videoFieldName]: buildVideoFieldReference(fileName)
  };

  const formData = new FormData();
  formData.append("user_id", String(draft.user.id));
  formData.append("model_id", String(draft.model.id));
  formData.append("fields", JSON.stringify(fields));
  formData.append("tags", JSON.stringify([]));
  formData.append("media", blob, fileName);

  const payload = await fetchFlashcardFormData(
    `/api/decks/${encodeURIComponent(draft.selectedDeck.id)}/cards`,
    formData
  );
  if (!payload.ok) {
    throw new Error(payload.error || payload.message || `Request failed (${payload.status})`);
  }

  return {
    selectedDeck: draft.selectedDeck,
    model: draft.model,
    cards: Array.isArray(payload.data?.cards) ? payload.data.cards : [],
    note: payload.data?.note || null
  };
}

async function getPreferredFlashcardModel(deckId, userId, definition, sourceMeta) {
  const payload = await fetchFlashcardJson(
    `/api/decks/${encodeURIComponent(deckId)}/models?user_id=${encodeURIComponent(userId)}`
  );
  if (!payload.ok) {
    throw new Error(payload.error || payload.message || `Request failed (${payload.status})`);
  }

  const models = Array.isArray(payload.data?.models)
    ? payload.data.models.map(normalizeFlashcardModel).filter(Boolean)
    : [];

  if (!models.length) {
    return null;
  }

  const normalizedDefinition = definition ? normalizeDefinitionForCard(definition) : null;
  const miningLanguage = normalizedDefinition
    ? getMiningFlashcardLanguage(normalizedDefinition, sourceMeta)
    : "";
  if (miningLanguage === "chinese") {
    const chineseMiningModel = models.find((model) => hasNamedChineseMiningFields(model.fields));
    if (chineseMiningModel) {
      return chineseMiningModel;
    }
  }
  if (miningLanguage === "korean") {
    const koreanMiningModel = models.find((model) => hasNamedKoreanMiningFields(model.fields));
    if (koreanMiningModel) {
      return koreanMiningModel;
    }
  }

  const exactFrontBack = models.find(
    (model) => model.fields.includes("Front") && model.fields.includes("Back")
  );
  if (exactFrontBack) {
    return exactFrontBack;
  }

  const nonClozeTwoField = models.find((model) => !model.isCloze && model.fields.length >= 2);
  if (nonClozeTwoField) {
    return nonClozeTwoField;
  }

  return models[0];
}

async function buildFlashcardFields({ model, definition, contextText, sourceMeta }) {
  const normalizedDefinition = normalizeDefinitionForCard(definition);
  const miningLanguage = getMiningFlashcardLanguage(normalizedDefinition, sourceMeta);
  const miningCardContent = !model.isCloze && miningLanguage === "chinese"
    ? await buildChineseFlashcardContent({
      definition: normalizedDefinition,
      contextText
    })
    : !model.isCloze && miningLanguage === "korean"
      ? await buildKoreanFlashcardContent({
        definition: normalizedDefinition,
        contextText
      })
      : null;
  const backContent = miningCardContent?.back || buildFlashcardBackContent({
    definition: normalizedDefinition,
    contextText,
    sourceMeta
  });

  const fields = {};
  for (const fieldName of model.fields) {
    fields[fieldName] = "";
  }

  if (model.isCloze) {
    const clozeField = model.fields[0];
    const extraField = model.fields[1] || model.fields[0];
    fields[clozeField] = buildClozeFront(normalizedDefinition.title, contextText);
    if (extraField !== clozeField) {
      fields[extraField] = backContent;
    }
    return fields;
  }

  if (miningLanguage === "chinese" && miningCardContent
    && applyNamedChineseMiningFields(fields, model.fields, miningCardContent, sourceMeta)) {
    return fields;
  }

  if (miningLanguage === "korean" && miningCardContent
    && applyNamedKoreanMiningFields(fields, model.fields, miningCardContent, sourceMeta)) {
    return fields;
  }

  const frontField = pickFieldName(model.fields, ["Front", "Expression", "Word", "Term"]) || model.fields[0];
  const backField = pickFieldName(model.fields, ["Back", "Meaning", "Definition", "Answer"]) || model.fields[1] || model.fields[0];

  fields[frontField] = miningCardContent?.front || normalizedDefinition.title;
  if (backField !== frontField) {
    fields[backField] = backContent;
  }

  if (model.fields.length > 2) {
    const notesField = model.fields.find((field) => ![frontField, backField].includes(field));
    if (notesField && !fields[notesField]) {
      fields[notesField] = buildFlashcardNotes(sourceMeta);
    }
  }

  return fields;
}

function normalizeDefinitionForCard(definition) {
  const title = typeof definition?.title === "string" ? definition.title.trim() : "";
  const meta = typeof definition?.meta === "string" ? definition.meta.trim() : "";
  const language = typeof definition?.language === "string" ? definition.language.trim().toLowerCase() : "";
  const pinyin = typeof definition?.pinyin === "string" ? definition.pinyin.trim() : "";
  const romanization = typeof definition?.romanization === "string" ? definition.romanization.trim() : "";
  const english = typeof definition?.english === "string" ? definition.english.trim() : "";
  const entries = Array.isArray(definition?.entries)
    ? definition.entries
      .map((entry) => ({
        label: typeof entry?.label === "string" ? entry.label.trim() : "",
        text: typeof entry?.text === "string" ? entry.text.trim() : ""
      }))
      .filter((entry) => entry.text)
    : [];

  if (!title) {
    throw new Error("Choose a word with a loaded definition first.");
  }

  if (!entries.length) {
    throw new Error("No definition text is available to add yet.");
  }

  return {
    title,
    meta,
    entries,
    language,
    pinyin,
    romanization,
    english
  };
}

function normalizeMiningFlashcardLanguage(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return "";
  if (normalized === "chinese" || normalized === "zh" || normalized === "cmn" || normalized.startsWith("zh-")) {
    return "chinese";
  }
  if (normalized === "korean" || normalized === "ko" || normalized === "kor" || normalized.startsWith("ko-")) {
    return "korean";
  }
  return "";
}

function getMiningFlashcardLanguage(definition, sourceMeta) {
  const definitionLanguage = normalizeMiningFlashcardLanguage(definition?.language);
  if (definitionLanguage === "chinese" || definitionLanguage === "korean") {
    return definitionLanguage;
  }

  const hintedLanguage = normalizeMiningFlashcardLanguage(
    sourceMeta?.languageCode || sourceMeta?.language || inferSubtitleLanguageCodeFromFileName(sourceMeta?.fileName)
  );
  if (hintedLanguage === "chinese" && hasHanCharacters(definition?.title)) {
    return "chinese";
  }
  if (hintedLanguage === "korean" && hasHangulCharacters(definition?.title)) {
    return "korean";
  }

  return "";
}

async function buildChineseFlashcardContent({ definition, contextText }) {
  const sentence = String(contextText || "").trim();
  const sentenceDetails = sentence ? await lookupChineseSentenceDetails(sentence) : { pinyin: "", english: "" };
  const wordEnglish = definition.english || extractPrimaryDefinitionEnglish(definition);

  return {
    chinese: definition.title,
    pinyin: definition.pinyin,
    english: wordEnglish,
    chineseSentence: sentence,
    chineseSentencePinyin: sentenceDetails.pinyin,
    englishSentence: sentenceDetails.english,
    front: renderFlashcardLines([
      definition.title,
      sentence
    ], { preserveEmpty: false }),
    back: renderFlashcardLines([
      definition.title,
      definition.pinyin,
      wordEnglish,
      sentence,
      sentenceDetails.pinyin,
      sentenceDetails.english
    ], { preserveEmpty: true })
  };
}

async function buildKoreanFlashcardContent({ definition, contextText }) {
  const sentence = String(contextText || "").trim();
  const sentenceDetails = sentence ? await lookupKoreanSentenceDetails(sentence) : { romanization: "", english: "" };
  const wordEnglish = definition.english || extractPrimaryDefinitionEnglish(definition);

  return {
    korean: definition.title,
    romanization: definition.romanization,
    english: wordEnglish,
    koreanSentence: sentence,
    koreanSentenceRomanization: sentenceDetails.romanization,
    englishSentence: sentenceDetails.english,
    front: renderFlashcardLines([
      definition.title,
      sentence
    ], { preserveEmpty: false }),
    back: renderFlashcardLines([
      definition.title,
      definition.romanization,
      wordEnglish,
      sentence,
      sentenceDetails.romanization,
      sentenceDetails.english
    ], { preserveEmpty: true })
  };
}

function hasNamedChineseMiningFields(fieldNames) {
  const normalizedFields = new Set((Array.isArray(fieldNames) ? fieldNames : []).map(normalizeFlashcardFieldKey));
  return normalizedFields.has("chinese") && normalizedFields.has("chinese sentence");
}

function applyNamedChineseMiningFields(fields, fieldNames, chineseCardContent, sourceMeta) {
  let populatedAnyField = false;
  const sourceNotes = buildFlashcardNotes(sourceMeta);

  for (const fieldName of fieldNames) {
    const normalizedField = normalizeFlashcardFieldKey(fieldName);
    if (normalizedField === "chinese") {
      fields[fieldName] = chineseCardContent.chinese;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "pinyin") {
      fields[fieldName] = chineseCardContent.pinyin;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "english") {
      fields[fieldName] = chineseCardContent.english;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "chinese sentence") {
      fields[fieldName] = chineseCardContent.chineseSentence;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "chinese sentence pinyin") {
      fields[fieldName] = chineseCardContent.chineseSentencePinyin;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "english sentence") {
      fields[fieldName] = chineseCardContent.englishSentence;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "video") {
      fields[fieldName] = "";
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "source") {
      fields[fieldName] = sourceNotes;
      populatedAnyField = true;
    }
  }

  return populatedAnyField;
}

function hasNamedKoreanMiningFields(fieldNames) {
  const normalizedFields = new Set((Array.isArray(fieldNames) ? fieldNames : []).map(normalizeFlashcardFieldKey));
  return normalizedFields.has("korean") && normalizedFields.has("korean sentence");
}

function applyNamedKoreanMiningFields(fields, fieldNames, koreanCardContent, sourceMeta) {
  let populatedAnyField = false;
  const sourceNotes = buildFlashcardNotes(sourceMeta);

  for (const fieldName of fieldNames) {
    const normalizedField = normalizeFlashcardFieldKey(fieldName);
    if (normalizedField === "korean") {
      fields[fieldName] = koreanCardContent.korean;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "romanization") {
      fields[fieldName] = koreanCardContent.romanization;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "english") {
      fields[fieldName] = koreanCardContent.english;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "korean sentence") {
      fields[fieldName] = koreanCardContent.koreanSentence;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "korean sentence romanization") {
      fields[fieldName] = koreanCardContent.koreanSentenceRomanization;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "english sentence") {
      fields[fieldName] = koreanCardContent.englishSentence;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "video") {
      fields[fieldName] = "";
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "source") {
      fields[fieldName] = sourceNotes;
      populatedAnyField = true;
      continue;
    }
    if (normalizedField === "tags") {
      fields[fieldName] = "";
      populatedAnyField = true;
    }
  }

  return populatedAnyField;
}

function normalizeFlashcardFieldKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function renderFlashcardLines(lines, { preserveEmpty = false } = {}) {
  const normalizedLines = preserveEmpty
    ? lines.map((line) => String(line || "").trim())
    : lines.map((line) => String(line || "").trim()).filter(Boolean);

  return normalizedLines
    .map((line) => `<div>${line ? escapeFlashcardHtml(line) : "&nbsp;"}</div>`)
    .join("");
}

function extractPrimaryDefinitionEnglish(definition) {
  if (definition.english) {
    return definition.english;
  }

  for (const entry of definition.entries) {
    if (entry?.text) {
      return entry.text;
    }
  }

  return "";
}

async function lookupChineseSentenceDetails(sentence) {
  const details = await lookupTranslatedSentenceDetails(sentence, {
    sourceLanguage: "zh-CN",
    cache: chineseSentenceCache
  });
  return {
    pinyin: details.romanization,
    english: details.english
  };
}

async function lookupKoreanSentenceDetails(sentence) {
  return lookupTranslatedSentenceDetails(sentence, {
    sourceLanguage: "ko",
    cache: koreanSentenceCache
  });
}

async function lookupTranslatedSentenceDetails(sentence, { sourceLanguage, cache }) {
  const normalizedSentence = String(sentence || "").trim();
  if (!normalizedSentence) {
    return { romanization: "", english: "" };
  }

  if (cache.has(normalizedSentence)) {
    return cache.get(normalizedSentence);
  }

  const url = new URL(GOOGLE_TRANSLATE_API);
  url.searchParams.set("client", "gtx");
  url.searchParams.set("sl", sourceLanguage);
  url.searchParams.set("tl", "en");
  url.searchParams.append("dt", "t");
  url.searchParams.append("dt", "rm");
  url.searchParams.set("q", normalizedSentence);

  try {
    const response = await fetch(url.toString());
    if (!response.ok) {
      throw new Error(`Sentence translation failed (${response.status}).`);
    }

    const payload = await response.json();
    const details = {
      romanization: extractGoogleTranslateRomanization(payload),
      english: extractGoogleTranslateText(payload)
    };

    cache.set(normalizedSentence, details);
    if (cache.size > 200) {
      const firstKey = cache.keys().next().value;
      if (firstKey) cache.delete(firstKey);
    }

    return details;
  } catch (error) {
    return { romanization: "", english: "" };
  }
}

function extractGoogleTranslateText(payload) {
  const segments = Array.isArray(payload?.[0]) ? payload[0] : [];
  return segments
    .map((segment) => (typeof segment?.[0] === "string" ? segment[0].trim() : ""))
    .filter(Boolean)
    .join(" ")
    .trim();
}

function extractGoogleTranslateRomanization(payload) {
  const directRomanization = Array.isArray(payload?.[0])
    ? payload[0]
      .map((segment) => (typeof segment?.[3] === "string" ? segment[3].trim() : ""))
      .filter(Boolean)
      .join(" ")
      .trim()
    : "";

  if (directRomanization) {
    return directRomanization;
  }

  return typeof payload?.[1]?.[3] === "string" ? payload[1][3].trim() : "";
}

function buildFlashcardBackContent({ definition, contextText, sourceMeta }) {
  const sections = [];

  if (definition.meta) {
    sections.push(`<div><em>${escapeFlashcardHtml(definition.meta)}</em></div>`);
  }

  if (definition.entries.length) {
    const items = definition.entries
      .map((entry) => {
        const label = entry.label ? `<strong>${escapeFlashcardHtml(entry.label)}:</strong> ` : "";
        return `<li>${label}${escapeFlashcardHtml(entry.text)}</li>`;
      })
      .join("");
    sections.push(`<ul>${items}</ul>`);
  }

  const normalizedContextText = String(contextText || "").trim();
  if (normalizedContextText) {
    sections.push(
      `<div><strong>Context:</strong> ${escapeFlashcardHtml(normalizedContextText)}</div>`
    );
  }

  const notes = buildFlashcardNotes(sourceMeta);
  if (notes) {
    sections.push(`<div><strong>Source:</strong> ${escapeFlashcardHtml(notes)}</div>`);
  }

  return sections.join("");
}

function buildFlashcardNotes(sourceMeta) {
  if (!sourceMeta || typeof sourceMeta !== "object") {
    return "";
  }

  const parts = [];
  const entryName = typeof sourceMeta.entryName === "string" ? sourceMeta.entryName.trim() : "";
  const episode = sourceMeta.episode == null ? "" : String(sourceMeta.episode).trim();
  const fileName = typeof sourceMeta.fileName === "string" ? sourceMeta.fileName.trim() : "";

  if (entryName) {
    parts.push(entryName);
  }
  if (episode) {
    parts.push(`Episode ${episode}`);
  }
  if (fileName) {
    parts.push(fileName);
  }

  return parts.join(" • ");
}

function buildClozeFront(title, contextText) {
  const normalizedTitle = String(title || "").trim();
  const normalizedContext = String(contextText || "").trim();
  if (!normalizedContext) {
    return `{{c1::${normalizedTitle}}}`;
  }

  const escapedTitle = normalizedTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = normalizedContext.match(new RegExp(escapedTitle, "i"));
  if (!match) {
    return `${normalizedContext}<br>{{c1::${normalizedTitle}}}`;
  }

  return `${normalizedContext.slice(0, match.index)}{{c1::${match[0]}}}${normalizedContext.slice(match.index + match[0].length)}`;
}

function pickFieldName(fieldNames, preferredNames) {
  for (const preferredName of preferredNames) {
    const exactMatch = fieldNames.find((fieldName) => fieldName === preferredName);
    if (exactMatch) {
      return exactMatch;
    }
  }

  const lowered = preferredNames.map((name) => name.toLowerCase());
  return fieldNames.find((fieldName) => lowered.includes(fieldName.toLowerCase())) || "";
}

function getFlashcardVideoFieldName(model) {
  if (!model || model.isCloze) {
    return "";
  }

  const contentTypeMatch = model.fields.find(
    (fieldName) => model.fieldContentTypes?.[fieldName] === "video"
  );
  if (contentTypeMatch) {
    return contentTypeMatch;
  }

  return pickFieldName(model.fields, ["video", "Video", "Clip", "Sentence Video"]);
}

function buildVideoFieldReference(fileName) {
  const safeName = String(fileName || "").replace(/"/g, "&quot;");
  return `<video controls src="${safeName}"></video>`;
}

function decodeBinaryPayloadToBlob(bytes, fallbackMimeType = "") {
  if (bytes instanceof ArrayBuffer) {
    return new Blob([bytes], { type: String(fallbackMimeType || "application/octet-stream").trim() });
  }

  if (!Array.isArray(bytes) && !(bytes instanceof Uint8Array)) {
    return null;
  }
  try {
    const normalizedBytes = bytes instanceof Uint8Array
      ? bytes
      : Uint8Array.from(bytes.map((value) => Number(value) & 0xff));
    return new Blob([normalizedBytes], {
      type: String(fallbackMimeType || "application/octet-stream").trim()
    });
  } catch (error) {
    return null;
  }
}

function decodeDataUrlToBlob(dataUrl, fallbackMimeType = "") {
  const normalizedDataUrl = String(dataUrl || "");
  if (!normalizedDataUrl.startsWith("data:")) {
    return null;
  }

  const commaIndex = normalizedDataUrl.indexOf(",");
  if (commaIndex < 0) {
    return null;
  }

  const header = normalizedDataUrl.slice(5, commaIndex);
  const base64 = normalizedDataUrl.slice(commaIndex + 1);
  if (!/;base64(?:;|$)/i.test(header)) {
    return null;
  }

  const mimeType = String(
    header
      .replace(/;base64(?:;|$)/i, "")
      .replace(/;$/, "")
      .trim() || fallbackMimeType || "application/octet-stream"
  ).trim();
  try {
    const binary = atob(base64);
    const normalizedBytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      normalizedBytes[index] = binary.charCodeAt(index);
    }
    return new Blob([normalizedBytes], { type: mimeType });
  } catch (error) {
    return null;
  }
}

function escapeFlashcardHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function fetchFlashcardFormData(path, formData) {
  const response = await fetchFlashcardWithAuth(`${FLASHCARD_APP_BASE}${path}`, {
    method: "POST",
    headers: {
      Accept: "application/json"
    },
    body: formData
  });

  let data = {};
  try {
    data = await response.json();
  } catch (error) {
    data = {};
  }

  return {
    response,
    data,
    status: response.status,
    ok: response.ok && !!data?.ok,
    error: data?.error || "",
    message: data?.message || ""
  };
}

async function fetchFlashcardJson(path, options = {}) {
  const response = await fetchFlashcardWithAuth(`${FLASHCARD_APP_BASE}${path}`, {
    method: options.method || "GET",
    headers: {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  let data = {};
  try {
    data = await response.json();
  } catch (error) {
    data = {};
  }

  return {
    response,
    data,
    status: response.status,
    ok: response.ok && !!data?.ok,
    error: data?.error || "",
    message: data?.message || "",
    user: data?.user || null,
    decks: data?.decks || null
  };
}

async function fetchFlashcardWithAuth(url, init = {}) {
  const headers = new Headers(init.headers || {});
  const accessToken = await ensureFlashcardAccessToken({ interactive: false });

  if (accessToken) {
    headers.set("Authorization", `Bearer ${accessToken}`);
  }

  let response;
  try {
    response = await fetch(url, {
      ...init,
      headers
    });
  } catch (error) {
    throw new Error(formatFlashcardNetworkError({
      context: "Cognito API",
      url,
      error,
      hint: "Check that the configured flashcard app URL is reachable from the browser extension."
    }));
  }

  if (response.status === 401 && accessToken) {
    const refreshedToken = await ensureFlashcardAccessToken({
      interactive: false,
      forceRefresh: true
    });

    if (refreshedToken) {
      headers.set("Authorization", `Bearer ${refreshedToken}`);
      try {
        response = await fetch(url, {
          ...init,
          headers
        });
      } catch (error) {
        throw new Error(formatFlashcardNetworkError({
          context: "Cognito API retry",
          url,
          error,
          hint: "The first authenticated request returned 401 and the retry could not reach the server."
        }));
      }
    }

    if (response.status === 401) {
      await clearFlashcardAuthUser();
    }
  }

  return response;
}

function formatLoadMessage({ fileName, entryName, anilistId, anilistTitle, usedResolvedAniList }) {
  const parts = [];
  if (usedResolvedAniList && anilistId) {
    parts.push(`Resolved AniList ${anilistId}${anilistTitle ? ` (${anilistTitle})` : ""}.`);
  }
  parts.push(`Loaded ${fileName} from ${entryName}.`);
  return parts.join(" ");
}

async function fetchJson(url, apiKey) {
  let response = await fetch(url, {
    headers: { Authorization: apiKey }
  });

  if (response.status === 401 || response.status === 403) {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` }
    });
  }

  if (!response.ok) {
    throw new Error(`Jimaku request failed (${response.status})`);
  }

  return response.json();
}

async function fetchText(url, apiKey) {
  let response = await fetch(url, {
    headers: { Authorization: apiKey }
  });

  if (response.status === 401 || response.status === 403) {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` }
    });
  }

  if (!response.ok) {
    throw new Error(`Subtitle download failed (${response.status})`);
  }

  return response.text();
}

async function resolveAniListMatch(title, explicitAniListId) {
  if (explicitAniListId) {
    return {
      id: Number(explicitAniListId),
      preferredTitle: null
    };
  }
  if (!title) {
    return null;
  }

  const searchTerms = buildAniListSearchTerms(title);
  for (const search of searchTerms) {
    try {
      const items = await searchAniList(search);
      if (!items.length) continue;
      const match = rankAniListMedia(items, title)[0];
      if (match?.id) {
        return {
          id: Number(match.id),
          preferredTitle: getAniListPreferredTitle(match)
        };
      }
    } catch (error) {
      // Fall back to a title-only Jimaku search if AniList is unavailable.
    }
  }

  return null;
}

function buildAniListSearchTerms(title) {
  const raw = String(title || "").trim();
  const variants = [
    raw,
    raw.replace(/\s*[:|-]\s*season\s*\d+\b.*$/i, ""),
    raw.replace(/\s+\d+(?:st|nd|rd|th)\s+season\b.*$/i, ""),
    raw.replace(/\bseason\s*\d+\b.*$/i, "")
  ];

  return [...new Set(variants.map((value) => value.trim()).filter(Boolean))];
}

async function searchAniList(search) {
  const query = `
    query ($search: String) {
      Page(perPage: 8) {
        media(search: $search, type: ANIME, isAdult: false, sort: SEARCH_MATCH) {
          id
          format
          status
          seasonYear
          episodes
          title {
            romaji
            english
            native
            userPreferred
          }
          synonyms
        }
      }
    }
  `;

  const response = await fetch(ANILIST_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify({
      query,
      variables: { search }
    })
  });

  if (!response.ok) {
    throw new Error(`AniList request failed (${response.status})`);
  }

  const data = await response.json();
  if (Array.isArray(data?.errors) && data.errors.length) {
    throw new Error(data.errors[0]?.message || "AniList returned an error.");
  }

  return Array.isArray(data?.data?.Page?.media) ? data.data.Page.media : [];
}

async function findEntry(apiKey, { title, anilistId }) {
  const attempts = [];

  if (anilistId) {
    attempts.push(`${API_BASE}/api/entries/search?anilist_id=${encodeURIComponent(anilistId)}`);
  }
  if (title) {
    attempts.push(`${API_BASE}/api/entries/search?query=${encodeURIComponent(title)}`);
    attempts.push(`${API_BASE}/api/entries/search?q=${encodeURIComponent(title)}`);
  }

  for (const url of attempts) {
    try {
      const data = await fetchJson(url, apiKey);
      const items = normalizeToArray(data);
      if (!items.length) continue;
      return rankEntries(items, title, anilistId)[0] || null;
    } catch (error) {
      // continue to next shape / param fallback
    }
  }

  return null;
}

async function getFiles(apiKey, entryId, episode) {
  const url = `${API_BASE}/api/entries/${encodeURIComponent(entryId)}/files?episode=${encodeURIComponent(episode)}`;
  const data = await fetchJson(url, apiKey);
  return normalizeToArray(data);
}

async function downloadSubtitle(apiKey, entryId, file) {
  const fileName = getFileName(file);
  const candidates = [
    `${API_BASE}/entry/${encodeURIComponent(entryId)}/download/${encodeURIComponent(fileName)}`,
    `${API_BASE}/api/entries/${encodeURIComponent(entryId)}/download/${encodeURIComponent(fileName)}`
  ];

  for (const url of candidates) {
    try {
      const text = await fetchText(url, apiKey);
      if (text && text.length > 20) {
        return text;
      }
    } catch (error) {
      // try next candidate
    }
  }

  throw new Error("Unable to download subtitle text from Jimaku.");
}

function normalizeToArray(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.entries)) return data.entries;
  if (data?.id) return [data];
  return [];
}

function rankEntries(entries, title, anilistId) {
  const query = normalizeTitle(title || "");
  return [...entries]
    .map((entry) => {
      let score = 0;
      if (anilistId && Number(entry.anilist_id) === Number(anilistId)) score += 1000;
      const names = [entry.name, entry.english_name, entry.japanese_name].filter(Boolean).map(normalizeTitle);
      for (const name of names) {
        if (query && name === query) score += 100;
        if (query && name.includes(query)) score += 30;
      }
      if (entry.movie) score -= 5;
      return { entry, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.entry);
}

function rankAniListMedia(items, title) {
  const query = normalizeTitle(title || "");
  return [...items]
    .map((item) => {
      let score = 0;
      const names = [
        item.title?.userPreferred,
        item.title?.english,
        item.title?.romaji,
        item.title?.native,
        ...(Array.isArray(item.synonyms) ? item.synonyms : [])
      ]
        .filter(Boolean)
        .map(normalizeTitle);

      for (const name of names) {
        if (query && name === query) score += 150;
        if (query && (name.startsWith(query) || query.startsWith(name))) score += 60;
        if (query && name.includes(query)) score += 25;
      }

      if (item.format === "TV") score += 20;
      if (item.format === "TV_SHORT") score += 10;
      if (["MOVIE", "SPECIAL", "OVA", "ONA", "MUSIC"].includes(item.format)) score -= 10;
      if (item.status === "RELEASING") score += 5;

      return { item, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item);
}

function chooseBestFile(files, episode) {
  return [...files]
    .filter((file) => /\.(ass|ssa|srt|vtt)$/i.test(getFileName(file)))
    .sort((a, b) => scoreFile(b, episode) - scoreFile(a, episode))[0] || null;
}

function scoreFile(file, episode) {
  const name = getFileName(file).toLowerCase();
  let score = 0;
  if (/\.ass$/i.test(name)) score += 30;
  if (/\.ssa$/i.test(name)) score += 25;
  if (/\.srt$/i.test(name)) score += 20;
  if (/\.vtt$/i.test(name)) score += 10;
  if (/(\[jpn\]|japanese|日本語|jp sub)/i.test(name)) score += 20;
  if (/(chs|cht|eng|dual|multi|bilingual|简中|繁中|english)/i.test(name)) score -= 15;
  if (new RegExp(`(^|[^0-9])${String(episode).padStart(2, "0")}(?![0-9])`).test(name)) score += 12;
  if (/linebreak/i.test(name)) score += 5;
  return score;
}

function inferSubtitleLanguageCodeFromFileName(fileName) {
  const name = String(fileName || "").trim();
  if (!name) return "";

  if (/(^|[^a-z])(chs|gb|zh-hans|zhs)([^a-z]|$)|简中|簡中|简体|簡體/iu.test(name)) {
    return "zh-Hans";
  }
  if (/(^|[^a-z])(cht|big5|zh-hant|zht)([^a-z]|$)|繁中|繁體/iu.test(name)) {
    return "zh-Hant";
  }
  if (/(^|[^a-z])(chi|zho|zh)([^a-z]|$)|chinese|mandarin|中文|汉语|漢語/iu.test(name)) {
    return "zh";
  }
  if (/(^|[^a-z])(jpn|ja)([^a-z]|$)|japanese|日本語|かな|カナ/iu.test(name)) {
    return "ja";
  }
  if (/(^|[^a-z])(eng|en)([^a-z]|$)|english/iu.test(name)) {
    return "en";
  }

  return "";
}

function getFileName(file) {
  return file.name || file.filename || file.file_name || file.path || "subtitle.ass";
}

function getAniListPreferredTitle(item) {
  return item?.title?.english || item?.title?.romaji || item?.title?.userPreferred || item?.title?.native || null;
}

function titlesLookRelated(left, right) {
  const a = normalizeTitle(left || "");
  const b = normalizeTitle(right || "");
  if (!a || !b) return true;
  if (a === b || a.includes(b) || b.includes(a)) return true;

  const aTokens = a.split(" ").filter((token) => token.length > 2);
  const bTokenSet = new Set(b.split(" ").filter((token) => token.length > 2));
  const shared = aTokens.filter((token) => bTokenSet.has(token));
  return shared.length >= Math.min(2, aTokens.length, bTokenSet.size);
}

function normalizeTitle(value) {
  return String(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\(\d{4}\)/g, "")
    .replace(/\b\d{4}\b/g, "")
    .replace(/['’]/gu, "")
    .replace(/[._-]+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function lookupDefinition(word, sourceMeta) {
  const query = normalizeLookupQuery(word);
  if (!query) {
    throw new Error("Choose a word to look up.");
  }

  const languageHint = detectLookupLanguageHint(query, sourceMeta);
  const cacheKey = `${languageHint || "auto"}:${query.toLowerCase()}`;
  if (definitionCache.has(cacheKey)) {
    return definitionCache.get(cacheKey);
  }

  const definition = await lookupDefinitionByLanguage(query, languageHint);

  definitionCache.set(cacheKey, definition);
  if (definitionCache.size > 200) {
    const firstKey = definitionCache.keys().next().value;
    if (firstKey) definitionCache.delete(firstKey);
  }

  return definition;
}

function normalizeLookupQuery(word) {
  return String(word || "")
    .normalize("NFKC")
    .trim()
    .replace(/^[^\p{L}\p{N}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[^\p{L}\p{N}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/gu, "");
}

async function lookupDefinitionByLanguage(query, languageHint) {
  if (languageHint === "japanese") {
    return lookupJapaneseDefinition(query);
  }
  if (languageHint === "chinese") {
    return lookupChineseDefinition(query);
  }
  if (languageHint === "english") {
    return lookupEnglishDefinition(query);
  }
  if (hasJapaneseKana(query)) {
    return lookupJapaneseDefinition(query);
  }
  if (hasHanCharacters(query)) {
    return lookupHanDefinition(query);
  }
  return lookupEnglishDefinition(query);
}

async function lookupHanDefinition(query) {
  try {
    return await lookupJapaneseDefinition(query);
  } catch (error) {
    if (!isLookupNotFoundError(error)) {
      throw error;
    }
  }

  return lookupChineseDefinition(query);
}

function detectLookupLanguageHint(query, sourceMeta) {
  if (hasJapaneseKana(query)) {
    return "japanese";
  }
  if (!hasHanCharacters(query)) {
    return "english";
  }

  const hintedLanguage = normalizeLookupLanguageCode(
    sourceMeta?.languageCode || sourceMeta?.language || inferSubtitleLanguageCodeFromFileName(sourceMeta?.fileName)
  );
  if (hintedLanguage) {
    return hintedLanguage;
  }
  return "";
}

function normalizeLookupLanguageCode(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return "";
  if (normalized === "ja" || normalized === "jpn" || normalized.startsWith("ja-")) {
    return "japanese";
  }
  if (
    normalized === "zh" ||
    normalized === "cmn" ||
    normalized === "chi" ||
    normalized === "zho" ||
    normalized.startsWith("zh-")
  ) {
    return "chinese";
  }
  if (normalized === "en" || normalized === "eng" || normalized.startsWith("en-")) {
    return "english";
  }
  return "";
}

function hasHanCharacters(value) {
  return /\p{Script=Han}/u.test(String(value || ""));
}

function hasHangulCharacters(value) {
  return /\p{Script=Hangul}/u.test(String(value || ""));
}

function hasJapaneseKana(value) {
  return /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(String(value || ""));
}

function isLookupNotFoundError(error) {
  return /No definition found/i.test(error?.message || "");
}

async function lookupJapaneseDefinition(query) {
  const response = await fetch(`${JISHO_API}?keyword=${encodeURIComponent(query)}`);
  if (!response.ok) {
    throw new Error(`Dictionary lookup failed (${response.status}).`);
  }

  const payload = await response.json();
  const items = Array.isArray(payload?.data) ? payload.data : [];
  const entry = rankJishoEntries(items, query)[0];
  if (!entry) {
    throw new Error(`No definition found for "${query}".`);
  }

  const japanese = Array.isArray(entry.japanese) ? entry.japanese[0] || {} : {};
  const senses = Array.isArray(entry.senses) ? entry.senses.slice(0, 4) : [];
  const metaParts = [];

  if (japanese.reading) {
    metaParts.push(japanese.reading);
  }
  if (entry.is_common) {
    metaParts.push("Common");
  }
  if (Array.isArray(entry.jlpt) && entry.jlpt.length) {
    metaParts.push(entry.jlpt.join(", "));
  }

  return {
    title: japanese.word || entry.slug || query,
    meta: metaParts.join(" • "),
    entries: senses.map((sense) => ({
      label: normalizeSenseLabel(sense.parts_of_speech),
      text: Array.isArray(sense.english_definitions)
        ? sense.english_definitions.slice(0, 4).join("; ")
        : ""
    })).filter((sense) => sense.text),
    sourceUrl: `https://jisho.org/search/${encodeURIComponent(query)}`,
    sourceLabel: "Open in Jisho"
  };
}

async function lookupChineseDefinition(query) {
  const response = await fetch(`${DONG_CHINESE_DICTIONARY_BASE}/${encodeURIComponent(query)}`);
  if (!response.ok) {
    throw new Error(`Dictionary lookup failed (${response.status}).`);
  }

  const html = await response.text();
  const payload = extractDongChinesePreloadedData(html);
  if (payload?.error) {
    throw new Error(payload.details || `No definition found for "${query}".`);
  }

  const items = Array.isArray(payload) ? payload : payload ? [payload] : [];
  const entry = rankDongChineseEntries(items, query)[0];
  if (!entry) {
    throw new Error(`No definition found for "${query}".`);
  }

  const dictionaryItems = Array.isArray(entry.items) ? entry.items.slice(0, 4) : [];
  const primaryItem = dictionaryItems.find((item) => item?.pinyin) || dictionaryItems[0] || null;
  const metaParts = [];
  const alternateForm = entry.simp && entry.trad && entry.simp !== entry.trad ? entry.trad : "";

  if (alternateForm && alternateForm !== entry.simp) {
    metaParts.push(alternateForm);
  }
  if (primaryItem?.pinyin) {
    metaParts.push(primaryItem.pinyin);
  }
  if (Number.isFinite(entry.statistics?.hskLevel)) {
    metaParts.push(`HSK ${entry.statistics.hskLevel}`);
  }

  return {
    title: entry.simp || entry.trad || query,
    meta: metaParts.join(" • "),
    language: "chinese",
    pinyin: primaryItem?.pinyin || "",
    english: entry.gloss || (
      Array.isArray(primaryItem?.definitions)
        ? primaryItem.definitions.slice(0, 4).filter(Boolean).join("; ")
        : ""
    ),
    entries: dictionaryItems
      .map((item) => ({
        label: normalizeDongChineseSourceLabel(item?.source),
        text: Array.isArray(item?.definitions)
          ? item.definitions.slice(0, 4).filter(Boolean).join("; ")
          : ""
      }))
      .filter((item) => item.text),
    sourceUrl: `${DONG_CHINESE_DICTIONARY_BASE}/${encodeURIComponent(query)}`,
    sourceLabel: "Open in Dong Chinese"
  };
}

function rankJishoEntries(entries, query) {
  const normalizedQuery = normalizeTitle(query);
  return [...entries]
    .map((entry) => {
      let score = 0;
      const japaneseForms = Array.isArray(entry.japanese) ? entry.japanese : [];

      for (const form of japaneseForms) {
        const word = normalizeTitle(form.word || "");
        const reading = normalizeTitle(form.reading || "");
        if (word && word === normalizedQuery) score += 120;
        if (reading && reading === normalizedQuery) score += 100;
        if (word && word.includes(normalizedQuery)) score += 35;
        if (reading && reading.includes(normalizedQuery)) score += 20;
      }

      if (normalizeTitle(entry.slug || "") === normalizedQuery) score += 80;
      if (entry.is_common) score += 15;

      return { entry, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((item) => item.entry);
}

function normalizeSenseLabel(partsOfSpeech) {
  const parts = Array.isArray(partsOfSpeech) ? partsOfSpeech : [];
  const filtered = parts.filter((part) => part && !/wikipedia definition/i.test(part));
  return filtered.join(", ");
}

function extractDongChinesePreloadedData(html) {
  const match = String(html || "").match(/window\.preloadedData=(.*?);window\.preloadedDataKey=/s);
  if (!match?.[1]) {
    throw new Error("The Chinese dictionary returned an unexpected response.");
  }

  try {
    return JSON.parse(match[1]);
  } catch (error) {
    throw new Error("The Chinese dictionary returned invalid data.");
  }
}

function rankDongChineseEntries(entries, query) {
  return [...entries]
    .map((entry) => {
      let score = 0;
      const normalizedQuery = normalizeTitle(query);
      const names = [entry?.simp, entry?.trad, entry?.gloss].filter(Boolean).map(normalizeTitle);
      for (const name of names) {
        if (name === normalizedQuery) score += 120;
        if (name.includes(normalizedQuery)) score += 30;
      }
      if (Array.isArray(entry?.items) && entry.items.some((item) => Array.isArray(item?.definitions) && item.definitions.length)) {
        score += 10;
      }
      return { entry, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((item) => item.entry);
}

function normalizeDongChineseSourceLabel(source) {
  const normalized = String(source || "").trim().toLowerCase();
  if (!normalized) return "";
  if (normalized === "cedict") {
    return "CC-CEDICT";
  }
  return normalized.toUpperCase();
}

async function lookupEnglishDefinition(query) {
  const response = await fetch(`${ENGLISH_DICTIONARY_API}/${encodeURIComponent(query.toLowerCase())}`);
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload?.message || `No definition found for "${query}".`);
  }

  const entry = Array.isArray(payload) ? payload[0] : null;
  if (!entry) {
    throw new Error(`No definition found for "${query}".`);
  }

  const phonetic = Array.isArray(entry.phonetics)
    ? entry.phonetics.find((item) => item?.text)?.text || ""
    : "";
  const meanings = Array.isArray(entry.meanings) ? entry.meanings.slice(0, 4) : [];

  return {
    title: entry.word || query,
    meta: phonetic,
    entries: meanings
      .map((meaning) => ({
        label: meaning.partOfSpeech || "",
        text: Array.isArray(meaning.definitions)
          ? meaning.definitions
            .slice(0, 3)
            .map((definition) => definition?.definition)
            .filter(Boolean)
            .join("; ")
          : ""
      }))
      .filter((meaning) => meaning.text),
    sourceUrl: Array.isArray(entry.sourceUrls) ? entry.sourceUrls[0] || "" : "",
    sourceLabel: "Open source"
  };
}
