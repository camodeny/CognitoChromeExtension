const TOP_FRAME_ID = 0;
const FLASHCARD_APP_URL = getFlashcardAppUrl();
const $ = (id) => document.getElementById(id);

const apiKeyInput = $("apiKey");
const titleInput = $("title");
const episodeInput = $("episode");
const anilistIdInput = $("anilistId");
const flashcardEmailInput = $("flashcardEmail");
const flashcardPasswordInput = $("flashcardPassword");
const authLoggedOutEl = $("authLoggedOut");
const authLoggedInEl = $("authLoggedIn");
const authUserEl = $("authUser");
const flashcardDeckSelectEl = $("flashcardDeckSelect");
const refreshFlashcardDecksBtn = $("refreshFlashcardDecksBtn");
const flashcardDeckMetaEl = $("flashcardDeckMeta");
const loginBtn = $("loginBtn");
const logoutBtn = $("logoutBtn");
const openFlashcardAppBtn = $("openFlashcardAppBtn");
const popupTitleEl = $("popupTitle");
const popupSubheadingEl = $("popupSubheading");
const youtubeModeCardEl = $("youtubeModeCard");
const youtubeTrackRowEl = $("youtubeTrackRow");
const youtubeTrackSelectEl = $("youtubeTrackSelect");
const jimakuFieldsEl = $("jimakuFields");
const sourceButtonsEl = $("sourceButtons");
const detectBtn = $("detectBtn");
const loadBtn = $("loadBtn");
const popupHintEl = $("popupHint");
const statusEl = $("status");
const sidebarBtn = $("sidebarBtn");
const toggleBtn = $("toggleBtn");
let pageMode = "default";
let youtubeTrackOptions = [];
let flashcardUser = null;
let flashcardDecks = [];
let selectedFlashcardDeckId = "";

function getFlashcardAppUrl() {
  const configuredUrl = globalThis.__JIMAKU_OVERLAY_ENV__?.flashcardAppBase;
  if (typeof configuredUrl === "string" && configuredUrl.trim()) {
    return configuredUrl.trim().replace(/\/+$/, "");
  }

  return "https://cognito.pendergrass.dev";
}

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.style.color = isError ? "#b91c1c" : "#374151";
}

function renderFlashcardAuthState() {
  const isSignedIn = !!flashcardUser?.id;
  authLoggedOutEl.classList.toggle("hidden", isSignedIn);
  authLoggedInEl.classList.toggle("hidden", !isSignedIn);

  if (isSignedIn) {
    authUserEl.innerHTML = `<strong>Signed in</strong>${escapeHtml(flashcardUser.email)}`;
  } else {
    authUserEl.textContent = "";
  }

  if (!isSignedIn) {
    flashcardDeckMetaEl.textContent = "";
  }

  renderFlashcardDeckState();
}

function setFlashcardAuthBusy(isBusy) {
  loginBtn.disabled = isBusy;
  flashcardEmailInput.disabled = isBusy;
  flashcardPasswordInput.disabled = isBusy;
  logoutBtn.disabled = isBusy;
  openFlashcardAppBtn.disabled = isBusy;
  loginBtn.textContent = isBusy ? "Signing in..." : "Sign in or create account";
}

function renderFlashcardDeckState() {
  const isSignedIn = !!flashcardUser?.id;
  const selectedDeck = flashcardDecks.find((deck) => deck.id === selectedFlashcardDeckId) || null;

  flashcardDeckSelectEl.replaceChildren();

  if (!isSignedIn) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "Sign in to load decks";
    flashcardDeckSelectEl.appendChild(option);
    flashcardDeckSelectEl.disabled = true;
    refreshFlashcardDecksBtn.disabled = true;
    flashcardDeckMetaEl.textContent = "";
    return;
  }

  if (!flashcardDecks.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No decks found";
    flashcardDeckSelectEl.appendChild(option);
    flashcardDeckSelectEl.disabled = true;
    flashcardDeckMetaEl.textContent = "Create a deck in Cognito Lingua, then refresh.";
    return;
  }

  for (const deck of flashcardDecks) {
    const option = document.createElement("option");
    option.value = deck.id;
    option.textContent = deck.title;
    option.selected = deck.id === selectedFlashcardDeckId;
    flashcardDeckSelectEl.appendChild(option);
  }

  flashcardDeckSelectEl.disabled = false;
  flashcardDeckMetaEl.textContent = selectedDeck
    ? formatFlashcardDeckMeta(selectedDeck)
    : "Choose which deck the extension should use for future card adds.";
}

function setFlashcardDeckBusy(isBusy) {
  refreshFlashcardDecksBtn.disabled = isBusy || !flashcardUser?.id;
  flashcardDeckSelectEl.disabled = isBusy || !flashcardUser?.id || flashcardDecks.length === 0;
}

function formatFlashcardDeckMeta(deck) {
  const parts = [];
  if (deck.language) {
    parts.push(deck.language);
  }
  if (deck.source) {
    parts.push(deck.source.replace(/_/g, " "));
  }
  if (Number.isFinite(deck.cardCount)) {
    parts.push(`${deck.cardCount} cards`);
  }
  return parts.length ? parts.join(" • ") : "Deck selected for future card adds.";
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function setSidebarButtonLabel(isOpen) {
  sidebarBtn.textContent = isOpen ? "Hide sidebar" : "Show sidebar";
}

function setOverlayButtonLabel(isHidden) {
  toggleBtn.textContent = isHidden ? "Show overlay" : "Hide overlay";
}

function syncControlLabels(state = {}) {
  const hasOverlay = !!state.hasOverlay;
  setSidebarButtonLabel(!!state.sidebarOpen);
  setOverlayButtonLabel(!hasOverlay || !!state.hidden);
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0];
}

function isInjectableUrl(url = "") {
  return /^https?:/i.test(url);
}

function isYouTubeWatchUrl(url = "") {
  try {
    const parsed = new URL(url);
    const isYouTubeHost = /(^|\.)youtube\.com$/i.test(parsed.hostname);
    return isYouTubeHost && parsed.pathname === "/watch";
  } catch (error) {
    return false;
  }
}

function applyPageMode(tab) {
  const isYouTubeMode = isYouTubeWatchUrl(tab?.url);
  pageMode = isYouTubeMode ? "youtube" : "default";

  document.body.dataset.pageMode = pageMode;
  popupTitleEl.textContent = isYouTubeMode ? "YouTube Caption Overlay" : "Jimaku Stream Overlay";
  popupSubheadingEl.textContent = isYouTubeMode
    ? "Use the current video's own captions for the overlay."
    : "Search Jimaku subtitles and overlay them on the active player.";
  youtubeModeCardEl.classList.toggle("hidden", !isYouTubeMode);
  youtubeTrackRowEl.classList.toggle("hidden", !isYouTubeMode);
  jimakuFieldsEl.classList.toggle("hidden", isYouTubeMode);
  detectBtn.classList.toggle("hidden", isYouTubeMode);
  sourceButtonsEl.classList.toggle("buttons-single", isYouTubeMode);
  loadBtn.textContent = isYouTubeMode ? "Load YouTube subtitles" : "Load subtitles";
  popupHintEl.textContent = isYouTubeMode
    ? "YouTube mode lets you choose from the video's available caption tracks before loading."
    : "On non-YouTube pages, load subtitles from Jimaku. ASS/SSA styling is still simplified to plain timed text.";
}

function setYouTubeTrackOptions(tracks = []) {
  youtubeTrackOptions = Array.isArray(tracks) ? tracks : [];
  youtubeTrackSelectEl.replaceChildren();

  if (!youtubeTrackOptions.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No caption tracks found";
    youtubeTrackSelectEl.appendChild(option);
    youtubeTrackSelectEl.disabled = true;
    return;
  }

  for (const track of youtubeTrackOptions) {
    const option = document.createElement("option");
    option.value = track.id || "";
    option.textContent = track.label || track.languageCode || "Unknown track";
    if (track.selected) {
      option.selected = true;
    }
    youtubeTrackSelectEl.appendChild(option);
  }

  youtubeTrackSelectEl.disabled = false;
}

async function refreshYouTubeTrackOptions() {
  if (pageMode !== "youtube") {
    return;
  }

  try {
    const tab = await getActiveTab();
    if (!tab?.id) {
      throw new Error("No active tab found.");
    }

    youtubeTrackSelectEl.disabled = true;
    youtubeTrackSelectEl.replaceChildren();
    const loadingOption = document.createElement("option");
    loadingOption.value = "";
    loadingOption.textContent = "Loading caption tracks...";
    youtubeTrackSelectEl.appendChild(loadingOption);

    const response = await chrome.runtime.sendMessage({
      type: "LIST_YOUTUBE_SUBTITLE_TRACKS_FOR_TAB",
      tabId: tab.id
    });

    if (!response?.ok) {
      throw new Error(response?.error || "Unable to load YouTube caption tracks.");
    }

    setYouTubeTrackOptions(response.tracks || []);
    if (!statusEl.textContent.trim()) {
      setStatus("Ready to load the selected YouTube subtitle track.");
    }
  } catch (error) {
    setYouTubeTrackOptions([]);
    setStatus(`Track list failed: ${error.message}`, true);
  }
}

async function ensureContentScript(tab) {
  if (!tab?.id) {
    throw new Error("No active tab found.");
  }
  if (!isInjectableUrl(tab.url)) {
    throw new Error("This page does not allow extension injection. Open a normal website with a video player.");
  }

  try {
    await chrome.scripting.insertCSS({
      target: { tabId: tab.id, allFrames: true },
      files: ["content.css"]
    });
  } catch (error) {
    // CSS may already be present, or the page may block duplicate insertion.
  }

  await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true },
    files: ["content.js"]
  });
}

async function sendToTab(type, payload = {}, options = {}) {
  const tab = await getActiveTab();
  await ensureContentScript(tab);
  return chrome.tabs.sendMessage(tab.id, { type, ...payload }, options);
}

async function restoreSettings() {
  const saved = await chrome.storage.sync.get(["apiKey", "title", "episode", "anilistId"]);
  apiKeyInput.value = saved.apiKey || "";
  titleInput.value = saved.title || "";
  episodeInput.value = saved.episode || "";
  anilistIdInput.value = saved.anilistId || "";
  syncControlLabels();
  if (saved.apiKey && pageMode !== "youtube") {
    setStatus("API key loaded from saved settings.");
  }
}

async function refreshFlashcardAuthUser() {
  const response = await chrome.runtime.sendMessage({ type: "GET_FLASHCARD_AUTH_USER" });
  if (!response?.ok) {
    throw new Error(response?.error || "Unable to load account.");
  }

  flashcardUser = response.user || null;
  renderFlashcardAuthState();
}

async function refreshFlashcardDecks({ showStatus = false } = {}) {
  if (!flashcardUser?.id) {
    flashcardDecks = [];
    selectedFlashcardDeckId = "";
    renderFlashcardDeckState();
    return;
  }

  setFlashcardDeckBusy(true);
  flashcardDeckMetaEl.textContent = "Loading decks...";

  try {
    const response = await chrome.runtime.sendMessage({ type: "GET_FLASHCARD_DECKS" });
    if (!response?.ok) {
      throw new Error(response?.error || "Unable to load decks.");
    }

    flashcardDecks = Array.isArray(response.decks) ? response.decks : [];
    selectedFlashcardDeckId = response.selectedDeck?.id || "";
    renderFlashcardDeckState();

    if (showStatus) {
      if (selectedFlashcardDeckId) {
        const selectedDeck = flashcardDecks.find((deck) => deck.id === selectedFlashcardDeckId);
        setStatus(`Flashcard deck ready: ${selectedDeck?.title || "Selected deck"}.`);
      } else {
        setStatus("No flashcard decks found for this account.");
      }
    }
  } catch (error) {
    flashcardDecks = [];
    selectedFlashcardDeckId = "";
    renderFlashcardDeckState();
    flashcardDeckMetaEl.textContent = error.message || "Unable to load decks.";
    if (showStatus) {
      setStatus(`Deck load failed: ${error.message}`, true);
    }
  } finally {
    setFlashcardDeckBusy(false);
  }
}

async function updateSelectedFlashcardDeck() {
  const deckId = flashcardDeckSelectEl.value;
  if (!flashcardUser?.id || !deckId) {
    return;
  }

  setFlashcardDeckBusy(true);

  try {
    const response = await chrome.runtime.sendMessage({
      type: "SET_FLASHCARD_SELECTED_DECK",
      payload: { deckId }
    });
    if (!response?.ok) {
      throw new Error(response?.error || "Unable to save flashcard deck.");
    }

    selectedFlashcardDeckId = response.selectedDeck?.id || deckId;
    renderFlashcardDeckState();
    const selectedDeck = flashcardDecks.find((deck) => deck.id === selectedFlashcardDeckId);
    setStatus(`Selected flashcard deck: ${selectedDeck?.title || "Deck"}.`);
  } catch (error) {
    renderFlashcardDeckState();
    setStatus(`Deck selection failed: ${error.message}`, true);
  } finally {
    setFlashcardDeckBusy(false);
  }
}

async function refreshOverlayState() {
  try {
    const response = await sendToTab("GET_OVERLAY_STATE", {}, { frameId: TOP_FRAME_ID });
    if (!response?.ok) return;
    syncControlLabels(response);
  } catch (error) {
    // Ignore state refresh failures on pages without a player.
  }
}

async function persistSettings() {
  await chrome.storage.sync.set({
    apiKey: apiKeyInput.value.trim(),
    title: titleInput.value.trim(),
    episode: episodeInput.value.trim(),
    anilistId: anilistIdInput.value.trim()
  });
}

let saveTimer = null;
function schedulePersistStatus(message = "Settings saved.") {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await persistSettings();
      setStatus(message);
    } catch (error) {
      setStatus(`Save failed: ${error.message}`, true);
    }
  }, 250);
}

async function autoDetect() {
  try {
    const response = await sendToTab("AUTO_DETECT", {}, { frameId: TOP_FRAME_ID });
    if (!response) {
      setStatus("No response from the page.", true);
      return;
    }

    titleInput.value = response.title || titleInput.value;
    episodeInput.value = response.episode || episodeInput.value;
    await persistSettings();
    setStatus(response.message || "Detected stream metadata.");
  } catch (error) {
    setStatus(`Auto detect failed: ${error.message}`, true);
  }
}

async function loadSubtitles() {
  const apiKey = apiKeyInput.value.trim();
  const title = titleInput.value.trim();
  const episode = Number(episodeInput.value);
  const anilistId = anilistIdInput.value.trim() ? Number(anilistIdInput.value) : null;

  try {
    const tab = await getActiveTab();
    await ensureContentScript(tab);

    if (pageMode === "youtube") {
      if (!youtubeTrackOptions.length || youtubeTrackSelectEl.disabled) {
        await refreshYouTubeTrackOptions();
      }

      setStatus("Loading YouTube subtitles...");
      const response = await chrome.runtime.sendMessage({
        type: "LOAD_YOUTUBE_SUBTITLES_FOR_TAB",
        tabId: tab.id,
        trackId: youtubeTrackSelectEl.value || ""
      });

      if (!response?.ok) {
        throw new Error(response?.error || "Unknown error");
      }

      await refreshOverlayState();
      setStatus(response.message || "YouTube subtitles loaded.");
      return;
    }

    if (!apiKey) {
      setStatus("Add your Jimaku API key first.", true);
      return;
    }
    if (!title && !anilistId) {
      setStatus("Provide an anime title or an AniList ID.", true);
      return;
    }
    if (!Number.isFinite(episode) || episode < 1) {
      setStatus("Provide a valid episode number.", true);
      return;
    }

    await persistSettings();
    setStatus(anilistId ? "Searching Jimaku..." : "Resolving AniList and searching Jimaku...");
    const response = await chrome.runtime.sendMessage({
      type: "LOAD_SUBTITLES_FOR_TAB",
      tabId: tab.id,
      payload: { apiKey, title, episode, anilistId }
    });

    if (!response?.ok) {
      throw new Error(response?.error || "Unknown error");
    }

    if (response.anilistId) {
      anilistIdInput.value = String(response.anilistId);
      await persistSettings();
    }

    await refreshOverlayState();
    setStatus(response.message || "Subtitles loaded.");
  } catch (error) {
    setStatus(`Failed: ${error.message}`, true);
  }
}

async function toggleSidebar() {
  try {
    const response = await sendToTab("TOGGLE_SIDEBAR", {}, { frameId: TOP_FRAME_ID });
    if (!response?.ok) {
      throw new Error(response?.error || "Unknown error");
    }
    syncControlLabels(response);
    setStatus(response.sidebarOpen ? "Transcript sidebar shown." : "Transcript sidebar hidden.");
  } catch (error) {
    setStatus(`Sidebar failed: ${error.message}`, true);
  }
}

async function toggleOverlay() {
  try {
    const response = await sendToTab("TOGGLE_OVERLAY", {}, { frameId: TOP_FRAME_ID });
    if (!response?.ok) {
      throw new Error(response?.error || "Unknown error");
    }
    syncControlLabels(response);
    setStatus(response.hidden ? "Overlay hidden." : "Overlay shown.");
  } catch (error) {
    setStatus(`Toggle failed: ${error.message}`, true);
  }
}

async function clearOverlay() {
  try {
    const tab = await getActiveTab();
    const response = await sendToTab("CLEAR_SUBTITLES", {}, { frameId: TOP_FRAME_ID });
    if (!response?.ok) {
      throw new Error(response?.error || "Unknown error");
    }
    if (tab?.id) {
      await chrome.runtime.sendMessage({
        type: "DISABLE_AUTO_LOAD_FOR_TAB",
        tabId: tab.id
      });
    }
    syncControlLabels(response);
    setStatus("Overlay cleared.");
  } catch (error) {
    setStatus(`Clear failed: ${error.message}`, true);
  }
}

async function loginToFlashcardApp() {
  const email = flashcardEmailInput.value.trim();
  const password = flashcardPasswordInput.value;

  if (!email || !email.includes("@")) {
    setStatus("Enter a valid flashcard account email.", true);
    flashcardEmailInput.focus();
    return;
  }

  if (!password.trim()) {
    setStatus("Enter your flashcard account password.", true);
    flashcardPasswordInput.focus();
    return;
  }

  setFlashcardAuthBusy(true);

  try {
    const response = await chrome.runtime.sendMessage({
      type: "FLASHCARD_LOGIN_OR_REGISTER",
      payload: { email, password }
    });

    if (!response?.ok) {
      throw new Error(response?.error || "Unable to sign in.");
    }

    flashcardUser = response.user || null;
    flashcardDecks = [];
    selectedFlashcardDeckId = "";
    flashcardPasswordInput.value = "";
    renderFlashcardAuthState();
    await refreshFlashcardDecks();
    setStatus(`Signed in to Cognito Lingua as ${flashcardUser?.email || email}.`);
  } catch (error) {
    setStatus(`Flashcard login failed: ${error.message}`, true);
  } finally {
    setFlashcardAuthBusy(false);
  }
}

async function logoutFromFlashcardApp() {
  setFlashcardAuthBusy(true);

  try {
    const response = await chrome.runtime.sendMessage({ type: "FLASHCARD_LOGOUT" });
    if (!response?.ok) {
      throw new Error(response?.error || "Unable to sign out.");
    }

    flashcardUser = null;
    flashcardDecks = [];
    selectedFlashcardDeckId = "";
    flashcardPasswordInput.value = "";
    renderFlashcardAuthState();
    setStatus("Signed out of Cognito Lingua.");
  } catch (error) {
    setStatus(`Flashcard logout failed: ${error.message}`, true);
  } finally {
    setFlashcardAuthBusy(false);
  }
}

async function openFlashcardApp() {
  await chrome.tabs.create({ url: FLASHCARD_APP_URL });
}

detectBtn.addEventListener("click", autoDetect);
loadBtn.addEventListener("click", loadSubtitles);
$("sidebarBtn").addEventListener("click", toggleSidebar);
$("toggleBtn").addEventListener("click", toggleOverlay);
$("clearBtn").addEventListener("click", clearOverlay);
loginBtn.addEventListener("click", loginToFlashcardApp);
logoutBtn.addEventListener("click", logoutFromFlashcardApp);
openFlashcardAppBtn.addEventListener("click", openFlashcardApp);
refreshFlashcardDecksBtn.addEventListener("click", () => {
  refreshFlashcardDecks({ showStatus: true });
});
flashcardDeckSelectEl.addEventListener("change", updateSelectedFlashcardDeck);
flashcardEmailInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    loginToFlashcardApp();
  }
});
flashcardPasswordInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    loginToFlashcardApp();
  }
});

[apiKeyInput, titleInput, episodeInput, anilistIdInput].forEach((input) => {
  input.addEventListener("input", () => schedulePersistStatus());
  input.addEventListener("change", () => schedulePersistStatus());
});

async function initPopup() {
  try {
    const tab = await getActiveTab();
    applyPageMode(tab);
  } catch (error) {
    applyPageMode(null);
  }

  renderFlashcardAuthState();

  try {
    await restoreSettings();
    await refreshFlashcardAuthUser();
    await refreshFlashcardDecks();
    if (pageMode === "youtube") {
      await refreshYouTubeTrackOptions();
    }
    await refreshOverlayState();
  } catch (error) {
    setStatus(`Popup setup failed: ${error.message}`, true);
  }

  if (pageMode === "youtube" && !statusEl.textContent.trim()) {
    setStatus("Ready to load the selected YouTube subtitle track.");
  }
}

initPopup();
