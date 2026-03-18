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
      const subtitlesText = await downloadYouTubeCaptionTrack(track);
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

async function getYouTubeTranscriptBootstrap(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: extractYouTubeTranscriptBootstrap
  });

  return results?.[0]?.result || null;
}

function extractYouTubeCaptionInfo() {
  const extractTextRuns = (value) => {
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
  };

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
      name: extractTextRuns(track.name),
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
    apiKey: readYtCfg("INNERTUBE_API_KEY") || "",
    context,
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

async function downloadYouTubeCaptionTrack(track) {
  const attempted = [];
  const candidateUrls = buildYouTubeCaptionTrackCandidates(track?.baseUrl || "");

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
