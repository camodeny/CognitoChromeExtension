const API_BASE = "https://jimaku.cc";
const ANILIST_API = "https://graphql.anilist.co";
const JISHO_API = "https://jisho.org/api/v1/search/words";
const ENGLISH_DICTIONARY_API = "https://api.dictionaryapi.dev/api/v2/entries/en";
const TOP_FRAME_ID = 0;
const AUTO_LOAD_SESSION_PREFIX = "autoLoadTab:";
const AUTO_LOAD_RETRY_COOLDOWN_MS = 60000;
const definitionCache = new Map();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "LOOKUP_DEFINITION") {
    lookupDefinition(message.word)
      .then((definition) => sendResponse({ ok: true, definition }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "LOAD_YOUTUBE_SUBTITLES_FOR_TAB") {
    loadYouTubeSubtitlesForTab(message.tabId)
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
      fileName: getFileName(bestFile)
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

async function loadYouTubeSubtitlesForTab(tabId) {
  await ensureContentScript(tabId);

  const captionInfo = await getYouTubeCaptionInfo(tabId);
  if (!captionInfo?.videoId) {
    throw new Error("No usable YouTube subtitle track was found for this video.");
  }

  const transcriptResult = await downloadYouTubeSubtitlesViaAndroidPlayer(tabId, captionInfo);
  const subtitlesText = transcriptResult?.subtitlesText || "";
  const loadedTrack = transcriptResult?.track || null;
  if (!subtitlesText || !loadedTrack) {
    throw new Error("Unable to download YouTube subtitles. Android player did not return a usable caption track.");
  }

  const fileName = formatYouTubeTrackLabel(loadedTrack);
  const response = await chrome.tabs.sendMessage(tabId, {
    type: "SET_SUBTITLES",
    subtitlesText,
    fileName,
    sourceMeta: {
      entryName: captionInfo.title || "YouTube",
      fileName
    }
  }, { frameId: TOP_FRAME_ID });

  if (response && response.ok === false) {
    throw new Error(response.error || "The page rejected the YouTube subtitles.");
  }

  return {
    message: `Loaded YouTube subtitles${fileName ? ` (${fileName})` : ""}.`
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

async function getYouTubeCaptionInfo(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: extractYouTubeCaptionInfo
  });

  const captionInfo = results?.[0]?.result || null;
  if (!captionInfo?.captionTracks?.length) {
    throw new Error("This YouTube video does not expose subtitle tracks.");
  }

  return captionInfo;
}

async function downloadYouTubeSubtitlesViaAndroidPlayer(tabId, captionInfo) {
  const config = await getYouTubeTranscriptBootstrap(tabId);
  const apiKey = String(config?.apiKey || "").trim();
  const videoId = String(config?.videoId || captionInfo?.videoId || "").trim();
  if (!apiKey) {
    throw new Error("INNERTUBE API key was not present in page data.");
  }
  if (!videoId) {
    throw new Error("Video ID was not present in page data.");
  }

  const payload = await fetchYouTubeAndroidPlayerResponseInPage(tabId, {
    apiKey,
    videoId,
    visitorData: String(config?.visitorData || "").trim()
  });
  const playerCaptionInfo = normalizeYouTubePlayerCaptionInfo(payload, {
    title: captionInfo?.title || "",
    videoId,
    selectedTrack: captionInfo?.selectedTrack || null
  });
  const rankedTracks = rankYouTubeCaptionTracks(playerCaptionInfo).filter((track) => track?.baseUrl);
  if (!rankedTracks.length) {
    throw new Error("Android player response did not include caption tracks.");
  }

  let lastError = null;
  for (const track of rankedTracks) {
    try {
      const subtitlesText = await downloadYouTubeCaptionTrack(tabId, track);
      if (subtitlesText) {
        return { subtitlesText, track };
      }
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("Android player caption tracks did not return subtitle data.");
}

async function fetchYouTubeAndroidPlayerResponseInPage(tabId, options) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [options || null],
    func: fetchYouTubeAndroidPlayerResponseFromPage
  });

  const payload = results?.[0]?.result;
  if (!payload?.ok) {
    throw new Error(payload?.error || "youtubei player request failed in page context.");
  }

  return payload.data || null;
}

async function downloadYouTubeTranscriptViaInnertube(tabId, captionInfo, preferredTracks = []) {
  const config = await getYouTubeTranscriptBootstrap(tabId);
  const videoId = String(config?.videoId || captionInfo?.videoId || "").trim();
  if (!videoId) {
    throw new Error("Video ID was not present in page data.");
  }

  const preferredTrack = preferredTracks[0] || null;
  const languageCode =
    String(preferredTrack?.languageCode || "")
    || String(captionInfo?.selectedTrack?.languageCode || "")
    || String(config?.context?.client?.hl || "")
    || "en";
  const automatic = preferredTrack?.kind === "asr" || captionInfo?.selectedTrack?.kind === "asr";

  const payload = await downloadYouTubeTranscriptViaAndroidClientFromPage(tabId, {
    videoId,
    languageCode,
    automatic,
    visitorData: config?.visitorData || ""
  });
  const segments = extractYouTubeTranscriptSegments(payload);
  const subtitlesText = convertYouTubeTranscriptSegmentsToVtt(segments);
  if (!subtitlesText) {
    throw new Error("youtubei Android transcript response did not contain segments.");
  }

  return {
    subtitlesText,
    track: extractYouTubeTranscriptTrack(payload) || preferredTrack || null
  };
}

async function downloadYouTubeTranscriptViaAndroidClientFromPage(tabId, options) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [options || null],
    func: fetchYouTubeTranscriptViaAndroidClientInPage
  });

  const payload = results?.[0]?.result;
  if (!payload?.ok) {
    throw new Error(payload?.error || "Android transcript request failed.");
  }

  return payload.data || null;
}

async function getYouTubeTranscriptBootstrap(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: extractYouTubeTranscriptBootstrap
  });

  return results?.[0]?.result || null;
}

function extractYouTubeCaptionInfo() {
  const playerResponseCandidates = [];
  const videoId = new URLSearchParams(location.search).get("v") || "";
  const pageTitle = document.querySelector("meta[property='og:title']")?.content
    || document.title.replace(/\s*-\s*YouTube\s*$/i, "").trim();
  const player = document.getElementById("movie_player");

  try {
    if (window.ytInitialPlayerResponse) {
      playerResponseCandidates.push(window.ytInitialPlayerResponse);
    }
  } catch (error) {
    // ignore inaccessible globals
  }

  try {
    const raw = window.ytplayer?.config?.args?.player_response;
    if (raw) {
      playerResponseCandidates.push(typeof raw === "string" ? JSON.parse(raw) : raw);
    }
  } catch (error) {
    // ignore malformed fallback payloads
  }

  try {
    const watchFlexy = document.querySelector("ytd-watch-flexy");
    if (watchFlexy?.playerData) {
      playerResponseCandidates.push(watchFlexy.playerData);
    }
  } catch (error) {
    // ignore DOM property access failures
  }

  let selectedTrack = null;
  try {
    const currentTrack = player?.getOption?.("captions", "track");
    if (currentTrack && typeof currentTrack === "object") {
      selectedTrack = {
        vssId: currentTrack.vssId || "",
        languageCode: currentTrack.languageCode || "",
        kind: currentTrack.kind || ""
      };
    }
  } catch (error) {
    // ignore player option failures
  }

  let defaultCaptionTrackIndex = -1;
  let captionTracks = [];

  for (const candidate of playerResponseCandidates) {
    const tracklist = candidate?.captions?.playerCaptionsTracklistRenderer;
    const tracks = Array.isArray(tracklist?.captionTracks) ? tracklist.captionTracks : [];
    if (!tracks.length) continue;

    captionTracks = tracks.map((track) => ({
      baseUrl: (() => {
        if (!track.baseUrl) {
          return "";
        }
        try {
          return new URL(track.baseUrl, location.origin).toString();
        } catch (error) {
          return track.baseUrl || "";
        }
      })(),
      languageCode: track.languageCode || "",
      vssId: track.vssId || "",
      kind: track.kind || "",
      name: Array.isArray(track.name?.runs)
        ? track.name.runs.map((item) => item?.text || "").join("")
        : track.name?.simpleText || "",
      isTranslated: (() => {
        if (!track.baseUrl) {
          return false;
        }
        try {
          return new URL(track.baseUrl, location.origin).searchParams.has("tlang");
        } catch (error) {
          return false;
        }
      })()
    }));

    if (Number.isInteger(tracklist.defaultCaptionTrackIndex)) {
      defaultCaptionTrackIndex = tracklist.defaultCaptionTrackIndex;
    }
    break;
  }

  return {
    title: playerResponseCandidates.find((candidate) => candidate?.videoDetails?.title)?.videoDetails?.title || pageTitle,
    videoId,
    selectedTrack,
    defaultCaptionTrackIndex,
    captionTracks
  };
}

function extractYouTubeTranscriptBootstrap() {
  const readYtCfg = (key) => {
    try {
      if (window.ytcfg?.get) {
        return window.ytcfg.get(key);
      }
    } catch (error) {
      // ignore ytcfg access failures
    }
    return undefined;
  };

  const recursiveFind = (root, predicate, seen = new WeakSet()) => {
    if (!root || typeof root !== "object") {
      return null;
    }
    if (seen.has(root)) {
      return null;
    }
    seen.add(root);

    if (predicate(root)) {
      return root;
    }

    if (Array.isArray(root)) {
      for (const item of root) {
        const match = recursiveFind(item, predicate, seen);
        if (match) {
          return match;
        }
      }
      return null;
    }

    for (const key of Object.keys(root)) {
      const match = recursiveFind(root[key], predicate, seen);
      if (match) {
        return match;
      }
    }

    return null;
  };

  const candidates = [
    window.ytInitialData,
    document.querySelector("ytd-watch-flexy")?.data,
    document.querySelector("ytd-app")?.data
  ];

  let transcriptEndpoint = null;
  for (const candidate of candidates) {
    transcriptEndpoint = recursiveFind(candidate, (node) => typeof node?.getTranscriptEndpoint?.params === "string");
    if (transcriptEndpoint?.getTranscriptEndpoint?.params) {
      break;
    }
  }

  const context = readYtCfg("INNERTUBE_CONTEXT") || {
    client: {
      hl: readYtCfg("HL") || "en",
      gl: readYtCfg("GL") || "US",
      clientName: "WEB",
      clientVersion: readYtCfg("INNERTUBE_CLIENT_VERSION") || readYtCfg("INNERTUBE_CONTEXT_CLIENT_VERSION") || "2.20240313.00.00"
    }
  };

  return {
    videoId: new URLSearchParams(location.search).get("v") || "",
    params: transcriptEndpoint?.getTranscriptEndpoint?.params || "",
    apiUrl:
      transcriptEndpoint?.commandMetadata?.webCommandMetadata?.apiUrl
      || transcriptEndpoint?.getTranscriptEndpoint?.commandMetadata?.webCommandMetadata?.apiUrl
      || "/youtubei/v1/get_transcript",
    apiKey: readYtCfg("INNERTUBE_API_KEY") || "",
    context,
    clientName: readYtCfg("INNERTUBE_CONTEXT_CLIENT_NAME") || "",
    clientVersion: readYtCfg("INNERTUBE_CONTEXT_CLIENT_VERSION") || readYtCfg("INNERTUBE_CLIENT_VERSION") || "",
    visitorData:
      readYtCfg("VISITOR_DATA")
      || context?.client?.visitorData
      || ""
  };
}

function normalizeYouTubePlayerCaptionInfo(payload, fallback = {}) {
  const tracklist = payload?.captions?.playerCaptionsTracklistRenderer || {};
  const tracks = Array.isArray(tracklist?.captionTracks) ? tracklist.captionTracks : [];

  return {
    title: payload?.videoDetails?.title || fallback.title || "",
    videoId: fallback.videoId || "",
    selectedTrack: fallback.selectedTrack || null,
    defaultCaptionTrackIndex: Number.isInteger(tracklist?.defaultCaptionTrackIndex)
      ? tracklist.defaultCaptionTrackIndex
      : -1,
    captionTracks: tracks.map((track) => ({
      baseUrl: track.baseUrl || "",
      languageCode: track.languageCode || "",
      vssId: track.vssId || "",
      kind: track.kind || "",
      name: extractYouTubeTextRuns(track.name),
      isTranslated: (() => {
        try {
          return new URL(track.baseUrl || "", "https://www.youtube.com").searchParams.has("tlang");
        } catch (error) {
          return false;
        }
      })()
    }))
  };
}

function fetchYouTubeAndroidPlayerResponseFromPage(options) {
  const apiKey = String(options?.apiKey || "").trim();
  const videoId = String(options?.videoId || "").trim();
  const visitorData = String(options?.visitorData || "").trim();

  if (!apiKey) {
    return Promise.resolve({ ok: false, error: "INNERTUBE API key was not present in page data." });
  }
  if (!videoId) {
    return Promise.resolve({ ok: false, error: "Video ID was not present in page data." });
  }

  return fetch(`/youtubei/v1/player?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(visitorData ? { "X-Goog-Visitor-Id": visitorData } : {})
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: "ANDROID",
          clientVersion: "20.10.38",
          visitorData: visitorData || undefined
        }
      },
      videoId
    })
  })
    .then(async (response) => {
      const text = await response.text();
      if (!response.ok) {
        return {
          ok: false,
          error: `youtubei player request failed (${response.status}) in page context.`
        };
      }

      try {
        return {
          ok: true,
          data: JSON.parse(text)
        };
      } catch (error) {
        return {
          ok: false,
          error: "youtubei player response was not valid JSON."
        };
      }
    })
    .catch((error) => ({
      ok: false,
      error: error?.message || "youtubei player request failed in page context."
    }));
}


function fetchYouTubeTranscriptViaAndroidClientInPage(options) {
  const ANDROID_CLIENT_VERSION = "19.09.37";

  const utf8Encoder = new TextEncoder();

  const encodeVarint = (value) => {
    const bytes = [];
    let remaining = Number(value) >>> 0;
    while (remaining >= 0x80) {
      bytes.push((remaining & 0x7f) | 0x80);
      remaining >>>= 7;
    }
    bytes.push(remaining);
    return bytes;
  };

  const encodeStringField = (fieldNumber, text) => {
    const valueBytes = [...utf8Encoder.encode(String(text || ""))];
    return [
      (fieldNumber << 3) | 2,
      ...encodeVarint(valueBytes.length),
      ...valueBytes
    ];
  };

  const encodeBoolField = (fieldNumber, enabled) => ([
    (fieldNumber << 3),
    enabled ? 1 : 0
  ]);

  const bytesToBase64 = (bytes) => {
    let binary = "";
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary);
  };

  const buildTranscriptParams = (videoId, languageCode, automatic, encodeNested) => {
    const nested = [];
    if (automatic) {
      nested.push(...encodeStringField(1, "asr"));
    }
    nested.push(...encodeStringField(2, languageCode));
    nested.push(...encodeStringField(3, ""));

    const nestedBase64 = bytesToBase64(nested);
    const nestedValue = encodeNested ? encodeURIComponent(nestedBase64) : nestedBase64;

    const outer = [
      ...encodeStringField(1, videoId),
      ...encodeStringField(2, nestedValue),
      ...encodeBoolField(3, true)
    ];

    return bytesToBase64(outer);
  };

  const requestTranscript = async (params) => {
    const response = await fetch("/youtubei/v1/get_transcript?prettyPrint=false", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...(options?.visitorData ? { "X-Goog-Visitor-Id": String(options.visitorData) } : {})
      },
      body: JSON.stringify({
        context: {
          client: {
            hl: String(options?.languageCode || "en"),
            gl: "US",
            clientName: "ANDROID",
            clientVersion: ANDROID_CLIENT_VERSION,
            androidSdkVersion: 30,
            visitorData: String(options?.visitorData || "") || undefined
          }
        },
        params
      })
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`youtubei Android transcript request failed (${response.status}).`);
    }

    try {
      return JSON.parse(text);
    } catch (error) {
      throw new Error("youtubei Android transcript response was not valid JSON.");
    }
  };

  return Promise.resolve()
    .then(async () => {
      const paramVariants = [
        buildTranscriptParams(options?.videoId || "", options?.languageCode || "en", !!options?.automatic, false),
        buildTranscriptParams(options?.videoId || "", options?.languageCode || "en", !!options?.automatic, true)
      ];

      let lastError = null;
      for (const params of paramVariants) {
        try {
          const data = await requestTranscript(params);
          return { ok: true, data };
        } catch (error) {
          lastError = error;
        }
      }

      return {
        ok: false,
        error: lastError?.message || "youtubei Android transcript request failed."
      };
    })
    .catch((error) => ({
      ok: false,
      error: error?.message || "youtubei Android transcript page fetch failed."
    }));
}

function rankYouTubeCaptionTracks(captionInfo) {
  const tracks = Array.isArray(captionInfo?.captionTracks) ? captionInfo.captionTracks : [];
  if (!tracks.length) {
    return [];
  }

  const selectedTrack = captionInfo?.selectedTrack || null;
  const defaultIndex = Number.isInteger(captionInfo?.defaultCaptionTrackIndex)
    ? captionInfo.defaultCaptionTrackIndex
    : -1;

  return tracks
    .map((track, index) => {
      let score = 0;

      if (selectedTrack?.vssId && track.vssId === selectedTrack.vssId) score += track.isTranslated ? 300 : 2000;
      if (!selectedTrack?.vssId && selectedTrack?.languageCode && track.languageCode === selectedTrack.languageCode) {
        score += track.isTranslated ? 250 : 1500;
      }
      if (index === defaultIndex) score += 1000;
      if (!track.isTranslated) score += 500;
      if (track.kind !== "asr") score += 150;
      if (track.baseUrl) score += 50;
      if (track.languageCode === "en") score += 25;

      return { track, score };
    })
    .sort((left, right) => right.score - left.score)
    .map((item) => item.track);
}

async function downloadYouTubeCaptionTrack(tabId, track) {
  const attempted = [];
  const candidateUrls = [];
  const addCandidates = (urls) => {
    for (const url of urls) {
      if (!url || candidateUrls.includes(url)) continue;
      candidateUrls.push(url);
    }
  };

  addCandidates(buildYouTubeCaptionTrackCandidates(track?.baseUrl || ""));

  for (const candidate of candidateUrls) {
    try {
      const text = await fetchYouTubeCaptionTrack(candidate);
      const parsed = parseYouTubeCaptionDownload(text);
      if (parsed) {
        return parsed;
      }
      attempted.push(describeAttempt(candidate, "empty response"));
    } catch (error) {
      attempted.push(describeAttempt(candidate, error?.message || "fetch failed"));
    }
  }

  const details = attempted.length ? ` Attempts: ${attempted.join(" | ")}` : "";
  throw new Error(`Unable to download YouTube subtitles.${details}`);
}

function buildYouTubeCaptionTrackCandidates(baseUrl) {
  if (!baseUrl) {
    return [];
  }

  const candidates = [
    updateUrlSearchParam(baseUrl, "fmt", "vtt"),
    baseUrl,
    updateUrlSearchParam(baseUrl, "fmt", "json3"),
    updateUrlSearchParam(baseUrl, "fmt", "srv3")
  ];

  return [...new Set(candidates.filter(Boolean))];
}

function describeAttempt(url, outcome) {
  try {
    const parsed = new URL(url);
    const lang = parsed.searchParams.get("lang");
    const fmt = parsed.searchParams.get("fmt") || "default";
    return `${lang || "unknown"}:${fmt}:${outcome}`;
  } catch (error) {
    return outcome;
  }
}

async function fetchYouTubeCaptionTrack(url) {
  const response = await fetch(url, { credentials: "include" });
  if (!response.ok) {
    throw new Error(`YouTube subtitle request failed (${response.status}).`);
  }
  return response.text();
}

async function fetchYouTubeCaptionTrackFromPage(tabId, url) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [url],
    func: fetchYouTubeCaptionTrackInPage
  });

  const payload = results?.[0]?.result;
  if (!payload?.ok) {
    const message = payload?.error || "Unable to fetch the YouTube subtitle track from the page.";
    throw new Error(message);
  }

  return String(payload.text || "");
}

async function getYouTubeCaptionTrackUrlsFromPlayer(tabId, track) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [track || null],
    func: extractYouTubeCaptionTrackUrlsFromPlayer
  });

  const payload = results?.[0]?.result;
  return Array.isArray(payload?.urls) ? payload.urls.filter(Boolean) : [];
}

async function captureYouTubeCaptionTrackTextFromPlayer(tabId, track) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [track || null],
    func: captureYouTubeCaptionTrackTextInPage
  });

  const payload = results?.[0]?.result;
  if (!payload?.ok) {
    throw new Error(payload?.error || "No player transcript response was captured.");
  }

  return String(payload.text || "");
}

async function extractYouTubeTranscriptFromPage(tabId, preferredTracks) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [Array.isArray(preferredTracks) ? preferredTracks : []],
    func: extractYouTubeTranscriptFromPageContext
  });

  const payload = results?.[0]?.result;
  if (!payload?.ok) {
    throw new Error(payload?.error || "Transcript UI extraction failed.");
  }

  return {
    subtitlesText: String(payload.subtitlesText || ""),
    track: payload.track && typeof payload.track === "object"
      ? {
        languageCode: payload.track.languageCode || "",
        name: payload.track.name || "",
        kind: payload.track.kind || "",
        isTranslated: !!payload.track.isTranslated
      }
      : null
  };
}

function extractYouTubeCaptionTrackUrlsFromPlayer(track) {
  const timedTextPattern = /\/api\/timedtext\b/i;
  const player = document.getElementById("movie_player");
  const subtitleButton = document.querySelector(".ytp-subtitles-button");
  const desiredLanguage = String(track?.languageCode || "");
  const desiredVssId = String(track?.vssId || "");
  const wasEnabled = subtitleButton?.getAttribute("aria-pressed") === "true";
  const collected = new Set();

  const collect = () => {
    for (const entry of performance.getEntriesByType("resource")) {
      const name = String(entry?.name || "");
      if (!timedTextPattern.test(name)) continue;

      if (!desiredLanguage && !desiredVssId) {
        collected.add(name);
        continue;
      }

      try {
        const url = new URL(name);
        const lang = url.searchParams.get("lang") || "";
        const vssId = url.searchParams.get("vssid") || "";
        if (
          (!desiredLanguage || lang === desiredLanguage) &&
          (!desiredVssId || vssId === desiredVssId)
        ) {
          collected.add(name);
        }
      } catch (error) {
        // ignore malformed resource timing entries
      }
    }
  };

  return Promise.resolve()
    .then(async () => {
      collect();
      try {
        if (desiredLanguage) {
          player?.setOption?.("captions", "track", {
            languageCode: desiredLanguage,
            vssId: desiredVssId || undefined
          });
        }
        player?.setOption?.("captions", "reload", true);
      } catch (error) {
        // ignore player API failures and fall back to the current player state
      }

      if (!wasEnabled && subtitleButton instanceof HTMLElement) {
        subtitleButton.click();
      }

      await new Promise((resolve) => setTimeout(resolve, 1200));
      collect();

      if (!wasEnabled && subtitleButton instanceof HTMLElement && subtitleButton.getAttribute("aria-pressed") === "true") {
        subtitleButton.click();
      }

      return { urls: [...collected] };
    })
    .catch(() => ({ urls: [...collected] }));
}

function captureYouTubeCaptionTrackTextInPage(track) {
  const timedTextPattern = /\/api\/timedtext\b/i;
  const player = document.getElementById("movie_player");
  const subtitleButton = document.querySelector(".ytp-subtitles-button");
  const desiredLanguage = String(track?.languageCode || "");
  const desiredVssId = String(track?.vssId || "");
  const wasEnabled = subtitleButton?.getAttribute("aria-pressed") === "true";
  const originalFetch = window.fetch;
  const originalXhrOpen = XMLHttpRequest.prototype.open;
  const originalXhrSend = XMLHttpRequest.prototype.send;
  let resolved = false;
  let cleanup = null;

  const matchesTrack = (rawUrl = "") => {
    if (!timedTextPattern.test(rawUrl)) {
      return false;
    }
    try {
      const url = new URL(rawUrl, location.origin);
      const lang = url.searchParams.get("lang") || "";
      const vssId = url.searchParams.get("vssid") || "";
      const tlang = url.searchParams.get("tlang") || "";

      if (desiredVssId && vssId && vssId === desiredVssId) {
        return true;
      }
      if (desiredLanguage && (lang === desiredLanguage || tlang === desiredLanguage)) {
        return true;
      }
      return !desiredLanguage && !desiredVssId;
    } catch (error) {
      return timedTextPattern.test(rawUrl);
    }
  };

  return new Promise((resolve) => {
    const finish = (payload) => {
      if (resolved) return;
      resolved = true;
      try {
        cleanup?.();
      } catch (error) {
        // ignore cleanup failures
      }
      resolve(payload);
    };

    const maybeStore = (rawUrl, text) => {
      if (!matchesTrack(rawUrl)) {
        return;
      }
      const trimmed = String(text || "").trim();
      if (!trimmed) {
        return;
      }
      finish({ ok: true, text: trimmed });
    };

    window.fetch = async function patchedFetch(...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const rawUrl = typeof args[0] === "string" ? args[0] : args[0]?.url || response?.url || "";
        if (matchesTrack(rawUrl)) {
          const cloned = response.clone();
          cloned.text().then((text) => maybeStore(rawUrl, text)).catch(() => {});
        }
      } catch (error) {
        // ignore interception failures
      }
      return response;
    };

    XMLHttpRequest.prototype.open = function patchedOpen(method, url, ...rest) {
      this.__jimakuTimedTextUrl = String(url || "");
      return originalXhrOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function patchedSend(...args) {
      try {
        this.addEventListener("load", () => {
          try {
            maybeStore(this.__jimakuTimedTextUrl || this.responseURL || "", this.responseText || "");
          } catch (error) {
            // ignore interception failures
          }
        }, { once: true });
      } catch (error) {
        // ignore listener failures
      }
      return originalXhrSend.apply(this, args);
    };

    cleanup = () => {
      window.fetch = originalFetch;
      XMLHttpRequest.prototype.open = originalXhrOpen;
      XMLHttpRequest.prototype.send = originalXhrSend;
      if (!wasEnabled && subtitleButton instanceof HTMLElement && subtitleButton.getAttribute("aria-pressed") === "true") {
        subtitleButton.click();
      }
    };

    Promise.resolve()
      .then(async () => {
        try {
          if (desiredLanguage) {
            player?.setOption?.("captions", "track", {
              languageCode: desiredLanguage,
              vssId: desiredVssId || undefined
            });
          }
          player?.setOption?.("captions", "reload", true);
        } catch (error) {
          // ignore player API failures
        }

        if (!wasEnabled && subtitleButton instanceof HTMLElement) {
          subtitleButton.click();
        }

        await new Promise((resolveTimeout) => setTimeout(resolveTimeout, 2500));
        finish({ ok: false, error: "No player transcript response was captured." });
      })
      .catch((error) => finish({ ok: false, error: error?.message || "Player capture failed." }));
  });
}

function extractYouTubeTranscriptFromPageContext(preferredTracks) {
  const preferred = Array.isArray(preferredTracks) ? preferredTracks : [];

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const parseTimestampToSeconds = (value) => {
    const parts = String(value || "").trim().split(":").map((part) => Number(part));
    if (!parts.length || parts.some((part) => !Number.isFinite(part))) {
      return NaN;
    }
    if (parts.length === 3) {
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    if (parts.length === 2) {
      return parts[0] * 60 + parts[1];
    }
    if (parts.length === 1) {
      return parts[0];
    }
    return NaN;
  };

  const formatTimestamp = (seconds) => {
    const totalMs = Math.max(0, Math.round(Number(seconds || 0) * 1000));
    const hours = Math.floor(totalMs / 3_600_000);
    const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
    const secs = Math.floor((totalMs % 60_000) / 1000);
    const millis = totalMs % 1000;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
  };

  const buildVttFromSegments = (segments) => {
    const normalized = segments
      .map((segment, index) => {
        const start = Number(segment?.start);
        const nextStart = Number(segments[index + 1]?.start);
        const end = Number.isFinite(segment?.end)
          ? Number(segment.end)
          : Number.isFinite(nextStart) && nextStart > start
            ? nextStart
            : start + 4;
        const text = String(segment?.text || "").trim();
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !text) {
          return null;
        }
        return `${formatTimestamp(start)} --> ${formatTimestamp(end)}\n${text}`;
      })
      .filter(Boolean);

    if (!normalized.length) {
      return "";
    }

    return `WEBVTT\n\n${normalized.join("\n\n")}\n`;
  };

  const extractRunsText = (value) => {
    if (Array.isArray(value?.runs)) {
      return value.runs.map((item) => item?.text || "").join("");
    }
    return value?.simpleText || "";
  };

  const segmentsFromRendererData = (items) => {
    const rawSegments = Array.isArray(items) ? items : [];
    const segments = rawSegments
      .map((item) => item?.transcriptSegmentRenderer || null)
      .filter(Boolean)
      .map((segment) => ({
        start: Number(segment.startMs) / 1000,
        end: Number(segment.endMs) / 1000,
        text: extractRunsText(segment.snippet).replace(/\s+/g, " ").trim(),
        startTimeText: extractRunsText(segment.startTimeText).trim()
      }))
      .filter((segment) => Number.isFinite(segment.start) && segment.text);

    return segments;
  };

  const findTranscriptSegmentsInObject = (root, seen = new WeakSet()) => {
    if (!root || typeof root !== "object") {
      return null;
    }
    if (seen.has(root)) {
      return null;
    }
    seen.add(root);

    const direct = root?.transcriptSegmentListRenderer?.initialSegments;
    if (Array.isArray(direct) && direct.length) {
      return direct;
    }

    if (Array.isArray(root)) {
      for (const item of root) {
        const nested = findTranscriptSegmentsInObject(item, seen);
        if (nested) {
          return nested;
        }
      }
      return null;
    }

    for (const key of Object.keys(root)) {
      const nested = findTranscriptSegmentsInObject(root[key], seen);
      if (nested) {
        return nested;
      }
    }

    return null;
  };

  const tryStructuredData = () => {
    const candidates = [
      window.ytInitialData,
      document.querySelector("ytd-app")?.data,
      document.querySelector("ytd-watch-flexy")?.data
    ];

    for (const candidate of candidates) {
      const rawSegments = findTranscriptSegmentsInObject(candidate);
      const segments = segmentsFromRendererData(rawSegments);
      const subtitlesText = buildVttFromSegments(segments);
      if (subtitlesText) {
        return {
          subtitlesText,
          track: preferred[0] || null
        };
      }
    }

    return null;
  };

  const openTranscriptPanel = async () => {
    const transcriptPanel = document.querySelector('ytd-engagement-panel-section-list-renderer[target-id*="transcript"]');
    if (transcriptPanel) {
      return transcriptPanel;
    }

    const transcriptButton = [
      ...document.querySelectorAll("button, tp-yt-paper-button")
    ].find((element) => {
      const text = String(element.textContent || "").trim();
      const aria = String(element.getAttribute?.("aria-label") || "").trim();
      return /transcript/i.test(text) || /transcript/i.test(aria);
    });

    if (!(transcriptButton instanceof HTMLElement)) {
      throw new Error("Transcript button not found on the page.");
    }

    transcriptButton.click();

    const timeoutAt = Date.now() + 5000;
    while (Date.now() < timeoutAt) {
      const panel = document.querySelector('ytd-engagement-panel-section-list-renderer[target-id*="transcript"]');
      if (panel) {
        return panel;
      }
      await sleep(100);
    }

    throw new Error("Transcript panel did not open.");
  };

  const parseSegmentsFromDom = (panel) => {
    const segmentNodes = [...panel.querySelectorAll("ytd-transcript-segment-renderer")];
    const segments = [];

    for (const node of segmentNodes) {
      const timeEl = node.querySelector(
        "#start-offset, #segment-timestamp, [class*='start-offset'], [class*='timestamp']"
      );
      const textEl = node.querySelector(
        "#segment-text, [class*='segment-text'], yt-formatted-string"
      );

      const timeText = String(timeEl?.textContent || "").trim();
      let text = String(textEl?.textContent || "").trim();
      if (timeText && text === timeText) {
        text = String(node.textContent || "").replace(timeText, "").trim();
      }
      text = text.replace(/\s+/g, " ").trim();

      const start = parseTimestampToSeconds(timeText);
      if (!Number.isFinite(start) || !text) {
        continue;
      }

      segments.push({ start, end: NaN, text });
    }

    return segments;
  };

  return Promise.resolve()
    .then(async () => {
      const structured = tryStructuredData();
      if (structured?.subtitlesText) {
        return { ok: true, ...structured };
      }

      const panel = await openTranscriptPanel();
      await sleep(800);

      const domSegments = parseSegmentsFromDom(panel);
      const subtitlesText = buildVttFromSegments(domSegments);
      if (subtitlesText) {
        return {
          ok: true,
          subtitlesText,
          track: preferred[0] || null
        };
      }

      throw new Error("Transcript segments were not available in page data or DOM.");
    })
    .catch((error) => ({
      ok: false,
      error: error?.message || "Transcript extraction failed."
    }));
}

function fetchYouTubeCaptionTrackInPage(url) {
  return fetch(url, { credentials: "include" })
    .then(async (response) => {
      const text = await response.text();
      if (!response.ok) {
        return {
          ok: false,
          error: `YouTube subtitle request failed (${response.status}).`
        };
      }

      return { ok: true, text };
    })
    .catch((error) => ({
      ok: false,
      error: error?.message || "Page fetch failed."
    }));
}

function parseYouTubeCaptionDownload(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    return "";
  }
  if (/^\s*WEBVTT\b/i.test(trimmed)) {
    return text;
  }
  if (/<timedtext[\s>]/i.test(trimmed) || /<p\b[^>]*\bt="/i.test(trimmed)) {
    return convertYouTubeSrv3TranscriptToVtt(trimmed);
  }
  if (/^\s*<\?xml/i.test(trimmed) || /<transcript[\s>]/i.test(trimmed)) {
    return convertYouTubeXmlTranscriptToVtt(trimmed);
  }
  if (/^\s*[\[{]/.test(trimmed)) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed?.events)) {
        return convertYouTubeJsonTranscriptToVtt(parsed);
      }
    } catch (error) {
      // Fall through to the raw text return below.
    }
  }

  return text;
}

function extractYouTubeTranscriptSegments(payload) {
  const roots = [
    payload?.actions,
    payload?.frameworkUpdates?.entityBatchUpdate?.mutations,
    payload
  ];

  for (const root of roots) {
    const rawSegments = findYouTubeTranscriptSegments(root);
    const segments = normalizeYouTubeTranscriptSegments(rawSegments);
    if (segments.length) {
      return segments;
    }
  }

  return [];
}

function findYouTubeTranscriptSegments(root, seen = new WeakSet()) {
  if (!root || typeof root !== "object") {
    return null;
  }
  if (seen.has(root)) {
    return null;
  }
  seen.add(root);

  const direct = root?.transcriptSegmentListRenderer?.initialSegments
    || root?.transcriptRenderer?.content?.transcriptSearchPanelRenderer?.body?.transcriptSegmentListRenderer?.initialSegments
    || root?.updateEngagementPanelAction?.content?.transcriptRenderer?.content?.transcriptSearchPanelRenderer?.body?.transcriptSegmentListRenderer?.initialSegments
    || root?.elementsCommand?.transformEntityCommand?.arguments?.transformTranscriptSegmentListArguments?.overwrite?.initialSegments;
  if (Array.isArray(direct) && direct.length) {
    return direct;
  }

  if (Array.isArray(root)) {
    for (const item of root) {
      const nested = findYouTubeTranscriptSegments(item, seen);
      if (nested) {
        return nested;
      }
    }
    return null;
  }

  for (const key of Object.keys(root)) {
    const nested = findYouTubeTranscriptSegments(root[key], seen);
    if (nested) {
      return nested;
    }
  }

  return null;
}

function normalizeYouTubeTranscriptSegments(rawSegments) {
  const items = Array.isArray(rawSegments) ? rawSegments : [];
  return items
    .map((item) => item?.transcriptSegmentRenderer || item)
    .filter(Boolean)
    .map((segment) => ({
      start: Number(segment.startMs) / 1000,
      end: Number(segment.endMs) / 1000,
      text: extractYouTubeTextRuns(segment.snippet).replace(/\s+/g, " ").trim()
    }))
    .filter((segment) => Number.isFinite(segment.start) && segment.text);
}

function extractYouTubeTextRuns(value) {
  if (Array.isArray(value?.runs)) {
    return value.runs.map((item) => item?.text || "").join("");
  }
  if (value?.simpleText) {
    return value.simpleText;
  }
  if (value?.elementsAttributedString?.content) {
    return value.elementsAttributedString.content;
  }
  return "";
}

function convertYouTubeTranscriptSegmentsToVtt(segments) {
  const cues = [];

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const nextStart = Number(segments[index + 1]?.start);
    const start = Number(segment?.start);
    const explicitEnd = Number(segment?.end);
    const end = Number.isFinite(explicitEnd) && explicitEnd > start
      ? explicitEnd
      : Number.isFinite(nextStart) && nextStart > start
        ? nextStart
        : start + 4;

    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !segment.text) {
      continue;
    }

    cues.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}\n${segment.text}`);
  }

  if (!cues.length) {
    return "";
  }

  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

function extractYouTubeTranscriptTrack(payload) {
  const menuItems = findYouTubeTranscriptLanguageMenuItems(payload);
  const selected = menuItems.find((item) => item?.selected) || menuItems[0] || null;
  if (!selected) {
    return null;
  }

  const title = String(selected.title || "").trim();
  return {
    languageCode: "",
    name: title,
    kind: "",
    isTranslated: false
  };
}

function findYouTubeTranscriptLanguageMenuItems(root, seen = new WeakSet()) {
  if (!root || typeof root !== "object") {
    return [];
  }
  if (seen.has(root)) {
    return [];
  }
  seen.add(root);

  const direct = root?.transcriptRenderer?.content?.transcriptSearchPanelRenderer?.footer?.transcriptFooterRenderer?.languageMenu?.sortFilterSubMenuRenderer?.subMenuItems
    || root?.updateEngagementPanelAction?.content?.transcriptRenderer?.content?.transcriptSearchPanelRenderer?.footer?.transcriptFooterRenderer?.languageMenu?.sortFilterSubMenuRenderer?.subMenuItems;
  if (Array.isArray(direct) && direct.length) {
    return direct;
  }

  if (Array.isArray(root)) {
    for (const item of root) {
      const nested = findYouTubeTranscriptLanguageMenuItems(item, seen);
      if (nested.length) {
        return nested;
      }
    }
    return [];
  }

  for (const key of Object.keys(root)) {
    const nested = findYouTubeTranscriptLanguageMenuItems(root[key], seen);
    if (nested.length) {
      return nested;
    }
  }

  return [];
}

function updateUrlSearchParam(rawUrl, key, value) {
  try {
    const url = new URL(rawUrl);
    url.searchParams.set(key, value);
    return url.toString();
  } catch (error) {
    return rawUrl;
  }
}

function convertYouTubeXmlTranscriptToVtt(xmlText) {
  const cues = [];
  const pattern = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  let match = null;

  while ((match = pattern.exec(xmlText))) {
    const attrs = match[1] || "";
    const start = Number(extractXmlAttribute(attrs, "start"));
    const dur = Number(extractXmlAttribute(attrs, "dur"));
    if (!Number.isFinite(start) || !Number.isFinite(dur) || dur <= 0) {
      continue;
    }

    const body = decodeXmlEntities(
      String(match[2] || "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, "")
    ).trim();

    if (!body) {
      continue;
    }

    cues.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(start + dur)}\n${body}`);
  }

  if (!cues.length) {
    throw new Error("YouTube returned an empty subtitle transcript.");
  }

  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

function convertYouTubeSrv3TranscriptToVtt(xmlText) {
  const cues = [];
  const paragraphPattern = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  let match = null;

  while ((match = paragraphPattern.exec(xmlText))) {
    const attrs = match[1] || "";
    const startMs = Number(extractXmlAttribute(attrs, "t"));
    const durationMs = Number(extractXmlAttribute(attrs, "d"));
    if (!Number.isFinite(startMs) || !Number.isFinite(durationMs) || durationMs <= 0) {
      continue;
    }

    const rawBody = String(match[2] || "");
    const segmentPattern = /<s\b[^>]*>([\s\S]*?)<\/s>/g;
    const segments = [];
    let segmentMatch = null;

    while ((segmentMatch = segmentPattern.exec(rawBody))) {
      segments.push(segmentMatch[1] || "");
    }

    const body = decodeXmlEntities(
      (segments.length ? segments.join("") : rawBody)
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, "")
    ).trim();
    if (!body) {
      continue;
    }

    const start = startMs / 1000;
    const end = (startMs + durationMs) / 1000;
    cues.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}\n${body}`);
  }

  if (!cues.length) {
    throw new Error("YouTube returned an empty subtitle transcript.");
  }

  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

function convertYouTubeJsonTranscriptToVtt(payload) {
  const events = Array.isArray(payload?.events) ? payload.events : [];
  const cues = [];

  for (const event of events) {
    const startMs = Number(event?.tStartMs);
    const durationMs = Number(event?.dDurationMs);
    const segments = Array.isArray(event?.segs) ? event.segs : [];
    if (!Number.isFinite(startMs) || !Number.isFinite(durationMs) || durationMs <= 0 || !segments.length) {
      continue;
    }

    const body = segments
      .map((segment) => decodeXmlEntities(segment?.utf8 || ""))
      .join("")
      .replace(/\r/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!body) {
      continue;
    }

    const start = startMs / 1000;
    const end = (startMs + durationMs) / 1000;
    cues.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}\n${body}`);
  }

  if (!cues.length) {
    throw new Error("YouTube returned an empty subtitle transcript.");
  }

  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

function extractXmlAttribute(attrs, name) {
  const match = String(attrs).match(new RegExp(`${name}=\"([^\"]+)\"`));
  return match?.[1] || "";
}

function decodeXmlEntities(value) {
  return String(value || "")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'");
}

function formatVttTimestamp(value) {
  const totalMs = Math.max(0, Math.round(Number(value || 0) * 1000));
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1000);
  const millis = totalMs % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

function formatYouTubeTrackLabel(track) {
  if (!track) {
    return "YouTube captions";
  }

  const parts = [];
  if (track.name) {
    parts.push(track.name);
  } else if (track.languageCode) {
    parts.push(track.languageCode);
  }
  if (track.kind === "asr") {
    parts.push("Auto-generated");
  }

  return parts.length ? `YouTube • ${parts.join(" • ")}` : "YouTube captions";
}

function formatYouTubeTrackAttemptLabel(track) {
  if (!track) {
    return "unknown";
  }

  const parts = [];
  if (track.languageCode) {
    parts.push(track.languageCode);
  }
  if (track.name) {
    parts.push(track.name);
  }
  if (track.isTranslated) {
    parts.push("translated");
  }
  if (track.kind === "asr") {
    parts.push("asr");
  }

  return parts.join("/") || "unknown";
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

async function lookupDefinition(word) {
  const query = normalizeLookupQuery(word);
  if (!query) {
    throw new Error("Choose a word to look up.");
  }

  const cacheKey = query.toLowerCase();
  if (definitionCache.has(cacheKey)) {
    return definitionCache.get(cacheKey);
  }

  const definition = hasJapaneseCharacters(query)
    ? await lookupJapaneseDefinition(query)
    : await lookupEnglishDefinition(query);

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

function hasJapaneseCharacters(value) {
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(String(value || ""));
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
