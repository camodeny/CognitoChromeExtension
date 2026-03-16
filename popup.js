const TOP_FRAME_ID = 0;
const $ = (id) => document.getElementById(id);

const apiKeyInput = $("apiKey");
const titleInput = $("title");
const episodeInput = $("episode");
const anilistIdInput = $("anilistId");
const statusEl = $("status");

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.style.color = isError ? "#b91c1c" : "#374151";
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0];
}

function isInjectableUrl(url = "") {
  return /^https?:/i.test(url);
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

  if (saved.apiKey) {
    setStatus("API key loaded from saved settings.");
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

  try {
    const tab = await getActiveTab();
    await ensureContentScript(tab);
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

    setStatus(response.message || "Subtitles loaded.");
  } catch (error) {
    setStatus(`Failed: ${error.message}`, true);
  }
}

async function toggleOverlay() {
  try {
    await sendToTab("TOGGLE_OVERLAY", {}, { frameId: TOP_FRAME_ID });
    setStatus("Overlay toggled.");
  } catch (error) {
    setStatus(`Toggle failed: ${error.message}`, true);
  }
}

async function clearOverlay() {
  try {
    await sendToTab("CLEAR_SUBTITLES", {}, { frameId: TOP_FRAME_ID });
    setStatus("Overlay cleared.");
  } catch (error) {
    setStatus(`Clear failed: ${error.message}`, true);
  }
}

$("detectBtn").addEventListener("click", autoDetect);
$("loadBtn").addEventListener("click", loadSubtitles);
$("toggleBtn").addEventListener("click", toggleOverlay);
$("clearBtn").addEventListener("click", clearOverlay);

[apiKeyInput, titleInput, episodeInput, anilistIdInput].forEach((input) => {
  input.addEventListener("input", () => schedulePersistStatus());
  input.addEventListener("change", () => schedulePersistStatus());
});

restoreSettings();
