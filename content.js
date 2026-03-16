if (!globalThis.__jimakuOverlayInitialized) {
  globalThis.__jimakuOverlayInitialized = true;

let overlayState = {
  video: null,
  anchorEl: null,
  root: null,
  textEl: null,
  cues: [],
  rafId: null,
  hidden: false,
  meta: null,
  resizeObserver: null,
  mutationObserver: null,
  remotePlayback: { currentTime: 0, paused: true, seenAt: 0 }
};

const FRAME_HEARTBEAT_MS = 250;
const CHILD_TIME_MESSAGE = "JIMAKU_CHILD_TIME";

window.addEventListener("message", (event) => {
  if (window !== window.top) return;
  const data = event.data;
  if (!data || data.type !== CHILD_TIME_MESSAGE) return;
  overlayState.remotePlayback = {
    currentTime: Number(data.currentTime) || 0,
    paused: !!data.paused,
    seenAt: Date.now()
  };
  if (!overlayState.anchorEl) {
    const iframe = findPlayerIframe();
    if (iframe) {
      overlayState.anchorEl = iframe;
      positionOverlay();
    }
  }
});

if (window !== window.top) {
  startChildFrameHeartbeat();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "AUTO_DETECT") {
    sendResponse(autoDetectMetadata());
    return;
  }

  if (message.type === "SET_SUBTITLES") {
    waitForPlayableTarget(12000)
      .then((target) => {
        if (!target) {
          throw new Error("No supported video target found on this page yet.");
        }
        mountOverlay(target);
        overlayState.cues = parseSubtitleText(message.subtitlesText || "");
        overlayState.meta = message.sourceMeta || null;
        startLoop();
        sendResponse({ ok: true });
      })
      .catch((error) => {
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  }

  if (message.type === "TOGGLE_OVERLAY") {
    waitForPlayableTarget(5000)
      .then((target) => {
        if (!overlayState.root && target) {
          mountOverlay(target);
        }
        overlayState.hidden = !overlayState.hidden;
        if (overlayState.root) {
          overlayState.root.classList.toggle("hidden", overlayState.hidden);
        }
        sendResponse({ ok: true });
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "CLEAR_SUBTITLES") {
    clearOverlay();
    sendResponse({ ok: true });
    return;
  }
});

function autoDetectMetadata() {
  const title = detectTitle();
  const episode = detectEpisode();
  const video = findVideo();
  const iframe = findPlayerIframe();
  return {
    title,
    episode,
    hasVideo: !!video || !!iframe,
    message: `Detected${title ? ` title: ${title}` : ""}${episode ? `, episode: ${episode}` : ""}${video ? ", video player found" : iframe ? ", iframe player found" : ", video player not found yet"}`
  };
}

function detectTitle() {
  const candidates = [
    document.querySelector("meta[property='og:title']")?.content,
    document.querySelector("meta[name='twitter:title']")?.content,
    document.title,
    document.querySelector("h1")?.textContent
  ].filter(Boolean);

  for (const candidate of candidates) {
    const cleaned = cleanDetectedTitle(candidate);
    if (cleaned) return cleaned;
  }

  return "";
}

function cleanDetectedTitle(raw) {
  return String(raw)
    .replace(/\s*\|.*$/, "")
    .replace(/\s*-\s*episode\s*\d+.*$/i, "")
    .replace(/\s*-\s*ep\s*\d+.*$/i, "")
    .replace(/\bwatch\b/gi, "")
    .replace(/\bonline\b/gi, "")
    .replace(/\bsubbed\b|\bdubbed\b/gi, "")
    .replace(/\(\d{4}\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function detectEpisode() {
  const structuredEpisode = detectEpisodeFromStructuredData();
  if (structuredEpisode) return structuredEpisode;

  const titleSources = [
    document.querySelector("meta[property='og:title']")?.content,
    document.querySelector("meta[name='twitter:title']")?.content,
    document.querySelector("meta[property='og:description']")?.content,
    document.querySelector("meta[name='twitter:description']")?.content,
    document.querySelector("meta[name='description']")?.content,
    document.title,
    document.querySelector("h1")?.textContent,
    document.body?.innerText?.slice(0, 5000) || ""
  ].filter(Boolean);

  const urlSources = [location.pathname, location.search, location.hash].filter(Boolean);
  const sources = [...titleSources, ...urlSources];

  for (const source of sources) {
    const match = findEpisodeMatch(source);
    if (match) return match[1];
  }
  return "";
}

function detectEpisodeFromStructuredData() {
  const jsonKeys = [
    "sequence_number",
    "episode_number",
    "episodeNumber",
    "display_episode_number",
    "episodeSequenceNumber"
  ];

  for (const script of document.querySelectorAll("script")) {
    const text = script.textContent;
    if (!text || text.length > 2_000_000) continue;
    if (!jsonKeys.some((key) => text.includes(key))) continue;

    const match = findEpisodeNumberInJsonText(text);
    if (match) return match;
  }

  return "";
}

function findEpisodeNumberInJsonText(text) {
  const patterns = [
    /"sequence_number"\s*:\s*"?(\d{1,4})"?/i,
    /"episode_number"\s*:\s*"?(\d{1,4})"?/i,
    /"episodeNumber"\s*:\s*"?(\d{1,4})"?/i,
    /"display_episode_number"\s*:\s*"?(?:episode\s*)?(\d{1,4})"?/i,
    /"episodeSequenceNumber"\s*:\s*"?(\d{1,4})"?/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1];
  }

  return "";
}

function findEpisodeMatch(source) {
  const patterns = [
    /(?:^|[^a-z0-9])s\d{1,3}[\s._-]*e(\d{1,4})(?=$|[^a-z0-9])/i,
    /(?:^|[^a-z0-9])episode[\s:_-]*(\d{1,4})(?=$|[^a-z0-9])/i,
    /(?:^|[^a-z0-9])ep[\s:_-]*(\d{1,4})(?=$|[^a-z0-9])/i,
    /(?:^|[^a-z0-9])e[\s:_-]+(\d{1,4})(?=$|[^a-z0-9])/i
  ];

  for (const pattern of patterns) {
    const match = String(source).match(pattern);
    if (match) return match;
  }

  return null;
}

function findVideo() {
  const videos = collectVideos(document);
  if (!videos.length) return null;

  const ranked = videos
    .map((video) => ({ video, score: scoreVideo(video) }))
    .sort((a, b) => b.score - a.score);

  return ranked[0]?.video || null;
}

function findPlayerIframe() {
  if (window !== window.top) return null;
  const iframes = [...document.querySelectorAll("iframe")];
  if (!iframes.length) return null;

  const ranked = iframes
    .map((iframe) => ({ iframe, score: scoreIframe(iframe) }))
    .sort((a, b) => b.score - a.score);

  return ranked[0]?.score > 0 ? ranked[0].iframe : null;
}

function scoreIframe(iframe) {
  const rect = safeRect(iframe);
  const area = Math.max(0, rect.width) * Math.max(0, rect.height);
  if (area < 20000) return 0;
  const src = String(iframe.getAttribute("src") || "");
  const cls = String(iframe.className || "");
  const title = String(iframe.getAttribute("title") || "");
  let bonus = 0;
  if (/crunchyroll|vilos|player/i.test(src)) bonus += 500000;
  if (/video-player|player/i.test(cls)) bonus += 200000;
  if (/video|player/i.test(title)) bonus += 100000;
  if (/encrypted-media/i.test(String(iframe.getAttribute("allow") || ""))) bonus += 50000;
  return area + bonus;
}

function hasFreshRemotePlayback() {
  return Date.now() - (overlayState.remotePlayback?.seenAt || 0) < 3000;
}

function chooseAnchor() {
  if (window === window.top && hasFreshRemotePlayback()) {
    const iframe = findPlayerIframe();
    if (iframe) return { type: "iframe", element: iframe };
  }
  const video = findVideo();
  if (video) return { type: "video", element: video };
  const iframe = findPlayerIframe();
  if (iframe) return { type: "iframe", element: iframe };
  return { type: "none", element: null };
}

function startChildFrameHeartbeat() {
  let timer = null;
  const tick = () => {
    const video = findVideo();
    if (!video) return;
    try {
      window.top.postMessage({
        type: CHILD_TIME_MESSAGE,
        currentTime: video.currentTime || 0,
        paused: !!video.paused
      }, "*");
    } catch (error) {
      // ignore postMessage failures
    }
  };

  const begin = () => {
    if (timer) return;
    timer = setInterval(tick, FRAME_HEARTBEAT_MS);
    tick();
  };

  waitForVideo(15000).then((video) => {
    if (video) begin();
  });

  document.addEventListener("visibilitychange", tick, { passive: true });
  window.addEventListener("resize", tick, { passive: true });
}

function collectVideos(root, seen = new Set()) {
  const videos = [];
  const queue = [root];

  while (queue.length) {
    const node = queue.shift();
    if (!node || seen.has(node)) continue;
    seen.add(node);

    try {
      if (node instanceof HTMLVideoElement) {
        videos.push(node);
        continue;
      }

      if (node.querySelectorAll) {
        for (const video of node.querySelectorAll("video")) {
          if (!seen.has(video)) {
            seen.add(video);
            videos.push(video);
          }
        }
      }

      const elements = node.children ? [...node.children] : [];
      for (const el of elements) {
        if (el.shadowRoot) {
          queue.push(el.shadowRoot);
        }
      }
    } catch (error) {
      // Keep scanning other branches.
    }
  }

  return [...new Set(videos)];
}

function scoreVideo(video) {
  const rect = safeRect(video);
  const area = Math.max(0, rect.width) * Math.max(0, rect.height);
  const visibleBoost = rect.width > 120 && rect.height > 67 ? 1000000 : 0;
  const playingBoost = !video.paused ? 250000 : 0;
  const readyBoost = (video.readyState || 0) * 10000;
  const connectedBoost = video.isConnected ? 5000 : 0;
  const controlsPenalty = video.controls ? -1000 : 0;
  return area + visibleBoost + playingBoost + readyBoost + connectedBoost + controlsPenalty;
}

function safeRect(video) {
  try {
    return video.getBoundingClientRect();
  } catch (error) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
}

function waitForVideo(timeoutMs = 10000) {
  const existing = findVideo();
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    let observer = null;
    let poll = null;

    const finish = (video) => {
      if (settled) return;
      settled = true;
      if (observer) observer.disconnect();
      if (poll) clearInterval(poll);
      resolve(video || null);
    };

    const check = () => {
      const video = findVideo();
      if (video) {
        finish(video);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        finish(null);
      }
    };

    try {
      observer = new MutationObserver(check);
      observer.observe(document.documentElement || document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["style", "class", "src"]
      });
    } catch (error) {
      // Fallback to polling only.
    }

    poll = setInterval(check, 500);
    check();
  });
}

function waitForPlayableTarget(timeoutMs = 10000) {
  const existing = chooseAnchor().element;
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    let observer = null;
    let poll = null;

    const finish = (target) => {
      if (settled) return;
      settled = true;
      if (observer) observer.disconnect();
      if (poll) clearInterval(poll);
      resolve(target || null);
    };

    const check = () => {
      const target = chooseAnchor().element;
      if (target) {
        finish(target);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        finish(null);
      }
    };

    try {
      observer = new MutationObserver(check);
      observer.observe(document.documentElement || document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["style", "class", "src"]
      });
    } catch (error) {
      // polling only
    }

    poll = setInterval(check, 500);
    check();
  });
}

function mountOverlay(target) {
  const anchor = target || chooseAnchor().element;
  if (!anchor) {
    throw new Error("No supported player target found.");
  }

  if (overlayState.anchorEl === anchor && overlayState.root && overlayState.textEl) {
    overlayState.video = anchor instanceof HTMLVideoElement ? anchor : null;
    attachOverlayObservers(anchor);
    positionOverlay();
    return;
  }

  clearOverlay(false);

  const root = document.createElement("div");
  root.id = "jimaku-overlay-root";

  const textEl = document.createElement("div");
  textEl.id = "jimaku-overlay-text";
  root.appendChild(textEl);

  document.documentElement.appendChild(root);

  overlayState.video = anchor instanceof HTMLVideoElement ? anchor : null;
  overlayState.anchorEl = anchor;
  overlayState.root = root;
  overlayState.textEl = textEl;

  attachOverlayObservers(anchor);
  positionOverlay();
}

function attachOverlayObservers(target) {
  if (overlayState.resizeObserver) {
    overlayState.resizeObserver.disconnect();
  }
  if (overlayState.mutationObserver) {
    overlayState.mutationObserver.disconnect();
  }

  try {
    overlayState.resizeObserver = new ResizeObserver(() => positionOverlay());
    overlayState.resizeObserver.observe(target);
    const parent = target.parentElement;
    if (parent) overlayState.resizeObserver.observe(parent);
  } catch (error) {
    overlayState.resizeObserver = null;
  }

  try {
    overlayState.mutationObserver = new MutationObserver(() => positionOverlay());
    overlayState.mutationObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class", "style"]
    });
  } catch (error) {
    overlayState.mutationObserver = null;
  }

  window.addEventListener("resize", positionOverlay, { passive: true });
  window.addEventListener("scroll", positionOverlay, { passive: true, capture: true });
  document.addEventListener("fullscreenchange", positionOverlay, { passive: true });
}

function positionOverlay() {
  const { root } = overlayState;
  if (!root) return;

  const currentBest = chooseAnchor();
  if (currentBest.element) {
    overlayState.anchorEl = currentBest.element;
    overlayState.video = currentBest.type === "video" ? currentBest.element : null;
  }

  const target = overlayState.anchorEl;
  if (!target) return;

  const rect = safeRect(target);
  root.style.left = `${Math.max(0, rect.left + window.scrollX)}px`;
  root.style.top = `${Math.max(0, rect.top + window.scrollY)}px`;
  root.style.width = `${Math.max(0, rect.width)}px`;
  root.style.height = `${Math.max(0, rect.height)}px`;
  root.style.display = rect.width > 40 && rect.height > 30 ? "block" : "none";
}

function startLoop() {
  stopLoop();
  const tick = () => {
    renderCue();
    overlayState.rafId = requestAnimationFrame(tick);
  };
  overlayState.rafId = requestAnimationFrame(tick);
}

function stopLoop() {
  if (overlayState.rafId) {
    cancelAnimationFrame(overlayState.rafId);
    overlayState.rafId = null;
  }
}

function renderCue() {
  const { textEl, cues } = overlayState;
  if (!textEl) return;

  if (window === window.top && hasFreshRemotePlayback()) {
    const iframe = findPlayerIframe();
    if (iframe) {
      overlayState.video = null;
      overlayState.anchorEl = iframe;
    }
  } else {
    const localVideo = findVideo();
    if (localVideo) {
      overlayState.video = localVideo;
      overlayState.anchorEl = localVideo;
    } else if (!overlayState.anchorEl) {
      const iframe = findPlayerIframe();
      if (iframe) overlayState.anchorEl = iframe;
    }
  }

  positionOverlay();

  let now = null;
  if (overlayState.video) {
    now = overlayState.video.currentTime;
  } else if (hasFreshRemotePlayback()) {
    now = overlayState.remotePlayback.currentTime;
  }

  if (!Number.isFinite(now)) {
    textEl.textContent = "";
    return;
  }

  const cue = cues.find((item) => now >= item.start && now <= item.end);
  textEl.textContent = cue ? cue.text : "";
}

function clearOverlay(removeNode = true) {
  stopLoop();
  overlayState.cues = [];
  if (overlayState.resizeObserver) {
    overlayState.resizeObserver.disconnect();
    overlayState.resizeObserver = null;
  }
  if (overlayState.mutationObserver) {
    overlayState.mutationObserver.disconnect();
    overlayState.mutationObserver = null;
  }
  if (overlayState.textEl) {
    overlayState.textEl.textContent = "";
  }
  if (removeNode && overlayState.root) {
    overlayState.root.remove();
    overlayState.root = null;
    overlayState.textEl = null;
    overlayState.video = null;
    overlayState.anchorEl = null;
  }
}

function parseSubtitleText(text) {
  const normalized = String(text || "").replace(/^\uFEFF/, "");
  if (/^\[Script Info\]/m.test(normalized) || /^Dialogue:/m.test(normalized)) {
    return parseAss(normalized);
  }
  return parseSrt(normalized);
}

function parseSrt(text) {
  const chunks = text.split(/\n\s*\n/);
  const cues = [];

  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
    if (lines.length < 2) continue;

    const timingLine = lines.find((line) => /-->/.test(line));
    if (!timingLine) continue;

    const [startRaw, endRaw] = timingLine.split(/\s*-->\s*/);
    const start = parseTimecode(startRaw);
    const end = parseTimecode(endRaw);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;

    const textLines = lines.slice(lines.indexOf(timingLine) + 1);
    cues.push({
      start,
      end,
      text: cleanupSubtitleText(textLines.join("\n"))
    });
  }

  return cues;
}

function parseAss(text) {
  const cues = [];
  const lines = text.split(/\r?\n/);

  for (const line of lines) {
    if (!line.startsWith("Dialogue:")) continue;
    const payload = line.slice("Dialogue:".length).trim();
    const parts = splitAssFields(payload, 10);
    if (parts.length < 10) continue;

    const start = parseTimecode(parts[1]);
    const end = parseTimecode(parts[2]);
    const rawText = parts.slice(9).join(",");
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;

    cues.push({
      start,
      end,
      text: cleanupAssText(rawText)
    });
  }

  return cues;
}

function splitAssFields(value, minParts) {
  const parts = [];
  let current = "";
  let commasSeen = 0;

  for (const char of value) {
    if (char === "," && commasSeen < minParts - 1) {
      parts.push(current);
      current = "";
      commasSeen += 1;
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts.map((part) => part.trim());
}

function cleanupAssText(text) {
  return cleanupSubtitleText(
    String(text)
      .replace(/\\N/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\{[^}]*\}/g, "")
  );
}

function cleanupSubtitleText(text) {
  return String(text)
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/\r/g, "")
    .trim();
}

function parseTimecode(raw) {
  const value = String(raw).trim().replace(",", ".");
  const match = value.match(/(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?/);
  if (!match) return NaN;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  const fraction = Number((match[4] || "0").padEnd(3, "0"));
  return hours * 3600 + minutes * 60 + seconds + fraction / 1000;
}
}
