if (!globalThis.__jimakuOverlayInitialized) {
  globalThis.__jimakuOverlayInitialized = true;

let overlayState = {
  video: null,
  anchorEl: null,
  mountTargetEl: null,
  root: null,
  noticeEl: null,
  captionEl: null,
  sidebarEl: null,
  headerTitleEl: null,
  headerMetaEl: null,
  listEl: null,
  definitionCardEl: null,
  definitionTitleEl: null,
  definitionMetaEl: null,
  definitionBodyEl: null,
  definitionLinkEl: null,
  definitionAddCardButtonEl: null,
  definitionAddStatusEl: null,
  definitionAnchorEl: null,
  currentDefinition: null,
  mountNaturalWidth: 0,
  cues: [],
  rafId: null,
  hidden: false,
  sidebarOpen: false,
  meta: null,
  resizeObserver: null,
  mutationObserver: null,
  remotePlayback: { currentTime: 0, paused: true, seenAt: 0 },
  renderSignature: "",
  captionSignature: "",
  noticeTimerId: null,
  definitionRequestId: 0,
  remountRafId: null,
  pendingMountTargetEl: null,
  mountInProgress: false,
  positionRafId: null
};

const FRAME_HEARTBEAT_MS = 250;
const CHILD_TIME_MESSAGE = "JIMAKU_CHILD_TIME";
const SIDEBAR_MIN_WIDTH_PX = 260;
const SIDEBAR_MAX_WIDTH_PX = 360;
const SIDEBAR_GAP_PX = 12;
const SIDEBAR_CONTEXT_BEFORE = 2;
const SIDEBAR_CONTEXT_AFTER = 4;
const PAGE_METADATA_POLL_MS = 2000;
const HAS_INTL_SEGMENTER = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function";
const LOOKUP_SEGMENTERS = new Map();

document.addEventListener("pointerdown", handleDocumentPointerDown, true);
document.addEventListener("keydown", handleDocumentKeyDown, true);

let pageMetadataLastSignature = "";
let pageMetadataPollId = null;
let pageMetadataReportTimerId = null;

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
} else {
  startPageMetadataTracking();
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
        overlayState.meta = message.sourceMeta || null;
        overlayState.hidden = false;
        mountOverlay(target);
        overlayState.cues = parseSubtitleText(message.subtitlesText || "");
        updateOverlayHeader();
        showLoadNotice(buildLoadNoticeMessage(overlayState.meta));
        overlayState.renderSignature = "";
        startLoop();
        sendResponse({ ok: true });
      })
      .catch((error) => {
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  }

  if (message.type === "GET_OVERLAY_STATE") {
    sendResponse(buildOverlayStateResponse());
    return;
  }

  if (message.type === "TOGGLE_SIDEBAR") {
    waitForPlayableTarget(5000)
      .then((target) => {
        if (!overlayState.root && !target) {
          throw new Error("No supported video target found on this page yet.");
        }
        if (!overlayState.root && target) {
          mountOverlay(target);
        }
        overlayState.sidebarOpen = !overlayState.sidebarOpen;
        if (overlayState.sidebarOpen) {
          overlayState.hidden = false;
        }
        updateSidebarVisibility();
        positionOverlay();
        sendResponse(buildOverlayStateResponse());
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "TOGGLE_OVERLAY") {
    waitForPlayableTarget(5000)
      .then((target) => {
        if (!overlayState.root && !target) {
          throw new Error("No supported video target found on this page yet.");
        }
        if (!overlayState.root && target) {
          mountOverlay(target);
        }
        overlayState.hidden = !overlayState.hidden;
        if (overlayState.hidden) {
          overlayState.sidebarOpen = false;
        }
        updateSidebarVisibility();
        positionOverlay();
        sendResponse(buildOverlayStateResponse());
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === "CLEAR_SUBTITLES") {
    overlayState.meta = null;
    clearOverlay();
    sendResponse(buildOverlayStateResponse());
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
    url: location.href,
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

function detectEpisode(options = {}) {
  const includeBodyText = options.includeBodyText !== false;
  const structuredEpisode = detectEpisodeFromStructuredData();
  if (structuredEpisode) return structuredEpisode;

  const titleSources = [
    document.querySelector("meta[property='og:title']")?.content,
    document.querySelector("meta[name='twitter:title']")?.content,
    document.querySelector("meta[property='og:description']")?.content,
    document.querySelector("meta[name='twitter:description']")?.content,
    document.querySelector("meta[name='description']")?.content,
    document.title,
    document.querySelector("h1")?.textContent
  ].filter(Boolean);
  if (includeBodyText) {
    titleSources.push(document.body?.innerText?.slice(0, 5000) || "");
  }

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

function startPageMetadataTracking() {
  if (pageMetadataPollId) return;

  const scheduleReport = () => {
    window.clearTimeout(pageMetadataReportTimerId);
    pageMetadataReportTimerId = window.setTimeout(reportPageMetadataIfChanged, 150);
  };

  const wrapHistoryMethod = (methodName) => {
    const original = history[methodName];
    if (typeof original !== "function") return;
    history[methodName] = function patchedHistoryMethod(...args) {
      const result = original.apply(this, args);
      scheduleReport();
      return result;
    };
  };

  wrapHistoryMethod("pushState");
  wrapHistoryMethod("replaceState");

  window.addEventListener("popstate", scheduleReport, { passive: true });
  window.addEventListener("hashchange", scheduleReport, { passive: true });
  window.addEventListener("load", scheduleReport, { passive: true });
  document.addEventListener("visibilitychange", scheduleReport, { passive: true });

  pageMetadataPollId = window.setInterval(reportPageMetadataIfChanged, PAGE_METADATA_POLL_MS);
  scheduleReport();
}

function reportPageMetadataIfChanged() {
  const title = detectTitle();
  const episode = detectEpisode({ includeBodyText: false });
  const signature = `${location.href}\n${title}\n${episode}`;
  if (!episode || signature === pageMetadataLastSignature) {
    return;
  }

  pageMetadataLastSignature = signature;
  const pending = chrome.runtime.sendMessage({
    type: "PAGE_METADATA_CHANGED",
    payload: {
      title,
      episode,
      url: location.href
    }
  });
  if (pending?.catch) {
    pending.catch(() => {
      // Ignore extension shutdown / transient runtime errors.
    });
  }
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

function isOverlayNode(node) {
  return !!(node && node.nodeType === Node.ELEMENT_NODE && node.id && String(node.id).startsWith("jimaku-overlay-"));
}

function isOverlayManagedNode(node) {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
  if (node.dataset?.jimakuOverlayHost === "true") return true;
  if (isOverlayNode(node)) return true;
  return !!node.closest?.(
    "#jimaku-overlay-root, #jimaku-overlay-sidebar, #jimaku-overlay-definition, [data-jimaku-overlay-host='true']"
  );
}

function syncMountedTargetLayout() {
  const { sidebarEl } = overlayState;
  if (!sidebarEl) return;

  const sidebarVisible = overlayState.sidebarOpen && !overlayState.hidden;
  if (sidebarEl) {
    sidebarEl.classList.toggle("visible", sidebarVisible);
    sidebarEl.setAttribute("aria-hidden", sidebarVisible ? "false" : "true");
  }
}

function getActiveFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

function findMountTarget(anchor) {
  if (!anchor) return null;

  const fullscreenEl = getActiveFullscreenElement();
  if (
    fullscreenEl instanceof Element &&
    fullscreenEl !== document.body &&
    fullscreenEl !== document.documentElement &&
    fullscreenEl.contains(anchor) &&
    !isOverlayManagedNode(fullscreenEl)
  ) {
    return fullscreenEl;
  }

  const start = anchor instanceof HTMLVideoElement || anchor instanceof HTMLIFrameElement
    ? anchor.parentElement
    : anchor;
  if (!start) return null;

  const anchorRect = safeRect(anchor);
  let best = start;
  let current = start.parentElement;
  let depth = 0;

  while (current && depth < 4) {
    if (current === document.body || current === document.documentElement || isOverlayNode(current)) {
      break;
    }

    const rect = safeRect(current);
    const widthClose = Math.abs(rect.width - anchorRect.width) <= Math.max(24, anchorRect.width * 0.08);
    const heightClose = Math.abs(rect.height - anchorRect.height) <= Math.max(24, anchorRect.height * 0.08);

    if (!widthClose || !heightClose) {
      break;
    }

    best = current;
    current = current.parentElement;
    depth += 1;
  }

  return best;
}

function buildOverlayStateResponse() {
  return {
    ok: true,
    hidden: overlayState.hidden,
    sidebarOpen: overlayState.sidebarOpen,
    hasOverlay: !!overlayState.root,
    hasSubtitles: overlayState.cues.length > 0
  };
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

function queueOverlayRemount(target) {
  overlayState.pendingMountTargetEl = target || overlayState.pendingMountTargetEl || null;
  if (overlayState.remountRafId) {
    return;
  }

  overlayState.remountRafId = requestAnimationFrame(() => {
    overlayState.remountRafId = null;
    const nextTarget = overlayState.pendingMountTargetEl || chooseAnchor().element;
    overlayState.pendingMountTargetEl = null;
    if (!nextTarget) {
      return;
    }
    mountOverlay(nextTarget);
  });
}

function scheduleOverlayPosition() {
  if (!overlayState.root || overlayState.positionRafId) {
    return;
  }

  overlayState.positionRafId = requestAnimationFrame(() => {
    overlayState.positionRafId = null;
    positionOverlay();
  });
}

function refreshPlaybackTarget(force = false) {
  const needsRemotePlayback = window === window.top && hasFreshRemotePlayback();
  const hasConnectedAnchor = !!overlayState.anchorEl?.isConnected;
  const hasConnectedVideo = !!overlayState.video?.isConnected;
  const needsRefresh =
    force
    || !hasConnectedAnchor
    || (needsRemotePlayback
      ? !!overlayState.video
      : !hasConnectedVideo);

  if (!needsRefresh) {
    return;
  }

  const nextTarget = chooseAnchor();
  if (!nextTarget.element) {
    if (!hasConnectedAnchor) {
      overlayState.anchorEl = null;
    }
    if (needsRemotePlayback || !hasConnectedVideo) {
      overlayState.video = null;
    }
    return;
  }

  overlayState.anchorEl = nextTarget.element;
  overlayState.video = nextTarget.type === "video" ? nextTarget.element : null;
}

function mountOverlay(target) {
  const anchor = target || chooseAnchor().element;
  if (!anchor) {
    throw new Error("No supported player target found.");
  }

  if (overlayState.mountInProgress) {
    queueOverlayRemount(anchor);
    return;
  }

  const mountTarget = findMountTarget(anchor);
  if (!mountTarget?.isConnected) {
    throw new Error("Unable to locate the player container.");
  }

  if (
    overlayState.anchorEl === anchor &&
    overlayState.mountTargetEl === mountTarget &&
    overlayState.root &&
    overlayState.listEl &&
    overlayState.captionEl
  ) {
    overlayState.video = anchor instanceof HTMLVideoElement ? anchor : null;
    updateOverlayHeader();
    updateSidebarVisibility();
    attachOverlayObservers(anchor);
    positionOverlay();
    return;
  }

  overlayState.mountInProgress = true;
  try {
    teardownMountedLayout();

    const mountRect = safeRect(mountTarget);
    const root = document.createElement("div");
    root.id = "jimaku-overlay-root";

    const noticeEl = document.createElement("div");
    noticeEl.id = "jimaku-overlay-notice";

    const captionEl = document.createElement("div");
    captionEl.id = "jimaku-overlay-caption";

    const sidebarEl = document.createElement("section");
    sidebarEl.id = "jimaku-overlay-sidebar";

    const headerEl = document.createElement("header");
    headerEl.id = "jimaku-overlay-header";

    const headerTitleEl = document.createElement("div");
    headerTitleEl.id = "jimaku-overlay-title";

    const headerMetaEl = document.createElement("div");
    headerMetaEl.id = "jimaku-overlay-meta";

    const listEl = document.createElement("div");
    listEl.id = "jimaku-overlay-list";

    const definitionCardEl = document.createElement("aside");
    definitionCardEl.id = "jimaku-overlay-definition";
    definitionCardEl.setAttribute("aria-hidden", "true");

    const definitionHeaderEl = document.createElement("div");
    definitionHeaderEl.className = "jimaku-overlay-definition-header";

    const definitionHeadingWrapEl = document.createElement("div");
    definitionHeadingWrapEl.className = "jimaku-overlay-definition-heading";

    const definitionTitleEl = document.createElement("div");
    definitionTitleEl.id = "jimaku-overlay-definition-title";

    const definitionMetaEl = document.createElement("div");
    definitionMetaEl.id = "jimaku-overlay-definition-meta";

    const definitionCloseEl = document.createElement("button");
    definitionCloseEl.type = "button";
    definitionCloseEl.className = "jimaku-overlay-definition-close";
    definitionCloseEl.setAttribute("aria-label", "Close definition");
    definitionCloseEl.textContent = "Close";

    const definitionBodyEl = document.createElement("div");
    definitionBodyEl.id = "jimaku-overlay-definition-body";

    const definitionLinkEl = document.createElement("a");
    definitionLinkEl.id = "jimaku-overlay-definition-link";
    definitionLinkEl.target = "_blank";
    definitionLinkEl.rel = "noreferrer noopener";

    const definitionAddCardButtonEl = document.createElement("button");
    definitionAddCardButtonEl.type = "button";
    definitionAddCardButtonEl.className = "jimaku-overlay-definition-add-card";
    definitionAddCardButtonEl.textContent = "Add card";

    const definitionAddStatusEl = document.createElement("div");
    definitionAddStatusEl.className = "jimaku-overlay-definition-status";

    definitionHeadingWrapEl.appendChild(definitionTitleEl);
    definitionHeadingWrapEl.appendChild(definitionMetaEl);
    definitionHeaderEl.appendChild(definitionHeadingWrapEl);
    definitionHeaderEl.appendChild(definitionCloseEl);
    definitionCardEl.appendChild(definitionHeaderEl);
    definitionCardEl.appendChild(definitionBodyEl);
    definitionCardEl.appendChild(definitionAddCardButtonEl);
    definitionCardEl.appendChild(definitionAddStatusEl);
    definitionCardEl.appendChild(definitionLinkEl);

    headerEl.appendChild(headerTitleEl);
    headerEl.appendChild(headerMetaEl);
    sidebarEl.appendChild(headerEl);
    sidebarEl.appendChild(listEl);
    root.appendChild(noticeEl);
    root.appendChild(captionEl);
    document.body.appendChild(sidebarEl);
    document.body.appendChild(root);
    document.body.appendChild(definitionCardEl);

    root.addEventListener("click", handleOverlayInteraction);
    sidebarEl.addEventListener("click", handleOverlayInteraction);
    definitionCloseEl.addEventListener("click", closeDefinitionCard);
    definitionAddCardButtonEl.addEventListener("click", addCurrentDefinitionAsCard);

    overlayState.video = anchor instanceof HTMLVideoElement ? anchor : null;
    overlayState.anchorEl = anchor;
    overlayState.mountTargetEl = mountTarget;
    overlayState.root = root;
    overlayState.noticeEl = noticeEl;
    overlayState.captionEl = captionEl;
    overlayState.sidebarEl = sidebarEl;
    overlayState.headerTitleEl = headerTitleEl;
    overlayState.headerMetaEl = headerMetaEl;
    overlayState.listEl = listEl;
    overlayState.definitionCardEl = definitionCardEl;
    overlayState.definitionTitleEl = definitionTitleEl;
    overlayState.definitionMetaEl = definitionMetaEl;
    overlayState.definitionBodyEl = definitionBodyEl;
    overlayState.definitionLinkEl = definitionLinkEl;
    overlayState.definitionAddCardButtonEl = definitionAddCardButtonEl;
    overlayState.definitionAddStatusEl = definitionAddStatusEl;
    overlayState.mountNaturalWidth = Math.max(0, mountRect.width);
    overlayState.renderSignature = "";
    overlayState.captionSignature = "";

    updateOverlayHeader();
    updateSidebarVisibility();
    attachOverlayObservers(anchor);
    positionOverlay(true);
  } finally {
    overlayState.mountInProgress = false;
  }
}

function teardownMountedLayout() {
  window.removeEventListener("resize", scheduleOverlayPosition);
  window.removeEventListener("scroll", scheduleOverlayPosition, true);
  document.removeEventListener("fullscreenchange", scheduleOverlayPosition);
  document.removeEventListener("webkitfullscreenchange", scheduleOverlayPosition);

  if (overlayState.resizeObserver) {
    overlayState.resizeObserver.disconnect();
    overlayState.resizeObserver = null;
  }
  if (overlayState.mutationObserver) {
    overlayState.mutationObserver.disconnect();
    overlayState.mutationObserver = null;
  }

  if (overlayState.captionEl) {
    overlayState.captionEl.textContent = "";
  }
  if (overlayState.noticeEl) {
    overlayState.noticeEl.textContent = "";
    overlayState.noticeEl.classList.remove("visible");
  }
  if (overlayState.listEl) {
    overlayState.listEl.replaceChildren();
  }
  closeDefinitionCard();
  if (overlayState.noticeTimerId) {
    window.clearTimeout(overlayState.noticeTimerId);
    overlayState.noticeTimerId = null;
  }
  if (overlayState.remountRafId) {
    cancelAnimationFrame(overlayState.remountRafId);
    overlayState.remountRafId = null;
  }
  if (overlayState.positionRafId) {
    cancelAnimationFrame(overlayState.positionRafId);
    overlayState.positionRafId = null;
  }
  overlayState.pendingMountTargetEl = null;

  const {
    mountTargetEl,
    root,
    sidebarEl,
    definitionCardEl
  } = overlayState;

  if (root) {
    root.remove();
  }
  if (sidebarEl) {
    sidebarEl.remove();
  }
  if (definitionCardEl) {
    definitionCardEl.remove();
  }

  overlayState.mountTargetEl = null;
  overlayState.root = null;
  overlayState.noticeEl = null;
  overlayState.captionEl = null;
  overlayState.sidebarEl = null;
  overlayState.headerTitleEl = null;
  overlayState.headerMetaEl = null;
  overlayState.listEl = null;
  overlayState.definitionCardEl = null;
  overlayState.definitionTitleEl = null;
  overlayState.definitionMetaEl = null;
  overlayState.definitionBodyEl = null;
  overlayState.definitionLinkEl = null;
  overlayState.definitionAddCardButtonEl = null;
  overlayState.definitionAddStatusEl = null;
  overlayState.definitionAnchorEl = null;
  overlayState.currentDefinition = null;
  overlayState.mountNaturalWidth = 0;
  overlayState.renderSignature = "";
  overlayState.captionSignature = "";
  overlayState.mountInProgress = false;
}

function attachOverlayObservers(target) {
  if (overlayState.resizeObserver) {
    overlayState.resizeObserver.disconnect();
  }
  if (overlayState.mutationObserver) {
    overlayState.mutationObserver.disconnect();
  }

  try {
    overlayState.resizeObserver = new ResizeObserver(() => scheduleOverlayPosition());
    overlayState.resizeObserver.observe(target);
    if (overlayState.mountTargetEl && overlayState.mountTargetEl !== target) {
      overlayState.resizeObserver.observe(overlayState.mountTargetEl);
    }
    const parent = overlayState.mountTargetEl?.parentElement || target.parentElement;
    if (parent) overlayState.resizeObserver.observe(parent);
  } catch (error) {
    overlayState.resizeObserver = null;
  }

  try {
    const observedRoots = [
      target.parentElement,
      overlayState.mountTargetEl?.parentElement,
      document.body
    ].filter((node, index, list) => node && list.indexOf(node) === index);

    const mutationObserver = new MutationObserver((records) => {
      const shouldReposition = records.some((record) => {
        if (isOverlayManagedNode(record.target)) {
          return false;
        }
        return [...record.addedNodes, ...record.removedNodes].some((node) => !isOverlayManagedNode(node));
      });
      if (!shouldReposition) {
        return;
      }

      scheduleOverlayPosition();
    });

    for (const root of observedRoots) {
      mutationObserver.observe(root, {
        subtree: true,
        childList: true
      });
    }
    overlayState.mutationObserver = mutationObserver;
  } catch (error) {
    overlayState.mutationObserver = null;
  }

  window.removeEventListener("resize", scheduleOverlayPosition);
  window.removeEventListener("scroll", scheduleOverlayPosition, true);
  document.removeEventListener("fullscreenchange", scheduleOverlayPosition);
  document.removeEventListener("webkitfullscreenchange", scheduleOverlayPosition);
  window.addEventListener("resize", scheduleOverlayPosition, { passive: true });
  window.addEventListener("scroll", scheduleOverlayPosition, { passive: true, capture: true });
  document.addEventListener("fullscreenchange", scheduleOverlayPosition, { passive: true });
  document.addEventListener("webkitfullscreenchange", scheduleOverlayPosition, { passive: true });
}

function positionOverlay(forceRefresh = false) {
  const { root, sidebarEl } = overlayState;
  if (!root) return;

  const previousAnchor = overlayState.anchorEl;
  const previousMountTarget = overlayState.mountTargetEl;

  refreshPlaybackTarget(forceRefresh);

  if (overlayState.anchorEl) {
    const nextMountTarget = findMountTarget(overlayState.anchorEl);
    if (overlayState.anchorEl !== previousAnchor || nextMountTarget !== previousMountTarget) {
      queueOverlayRemount(overlayState.anchorEl);
      return;
    }
  }

  const target = overlayState.mountTargetEl;
  if (!target) return;

  const rect = safeRect(target);
  if (!overlayState.sidebarOpen && rect.width > 0) {
    overlayState.mountNaturalWidth = rect.width;
  }

  const parentWidth = rect.width || overlayState.mountNaturalWidth || 0;
  let sidebarWidth = Math.round(Math.max(
    SIDEBAR_MIN_WIDTH_PX,
    Math.min(SIDEBAR_MAX_WIDTH_PX, parentWidth * 0.28)
  ));
  const maxAllowedSidebarWidth = Math.max(0, parentWidth - 220);
  sidebarWidth = maxAllowedSidebarWidth > 0
    ? Math.min(sidebarWidth, maxAllowedSidebarWidth)
    : 0;

  const visible = !overlayState.hidden && rect.width > 40 && rect.height > 30;
  const sidebarVisible = overlayState.sidebarOpen && visible;
  const viewportPadding = 12;
  root.style.left = `${Math.round(rect.left)}px`;
  root.style.top = `${Math.round(rect.top)}px`;
  root.style.width = `${Math.max(0, Math.round(rect.width))}px`;
  root.style.height = `${Math.max(0, Math.round(rect.height))}px`;

  if (sidebarEl) {
    sidebarEl.classList.toggle("visible", sidebarVisible);
    sidebarEl.setAttribute("aria-hidden", sidebarVisible ? "false" : "true");
    const fitsRight = rect.right + SIDEBAR_GAP_PX + sidebarWidth + viewportPadding <= window.innerWidth;
    const fitsLeft = rect.left - SIDEBAR_GAP_PX - sidebarWidth >= viewportPadding;
    let sidebarLeft = fitsRight
      ? rect.right + SIDEBAR_GAP_PX
      : fitsLeft
        ? rect.left - SIDEBAR_GAP_PX - sidebarWidth
        : Math.max(viewportPadding, Math.min(window.innerWidth - sidebarWidth - viewportPadding, rect.left));
    let sidebarTop = rect.top;
    let sidebarHeight = rect.height;

    if (!fitsRight && !fitsLeft) {
      sidebarWidth = Math.max(260, Math.min(window.innerWidth - viewportPadding * 2, rect.width));
      sidebarLeft = Math.max(viewportPadding, Math.min(window.innerWidth - sidebarWidth - viewportPadding, rect.left));
      sidebarTop = Math.max(viewportPadding, Math.min(window.innerHeight - 240, rect.bottom + SIDEBAR_GAP_PX));
      sidebarHeight = Math.min(Math.max(220, window.innerHeight * 0.34), window.innerHeight - sidebarTop - viewportPadding);
    } else {
      sidebarTop = Math.max(viewportPadding, Math.min(window.innerHeight - 180, sidebarTop));
      sidebarHeight = Math.min(rect.height, window.innerHeight - sidebarTop - viewportPadding);
    }

    sidebarEl.style.left = `${Math.round(sidebarLeft)}px`;
    sidebarEl.style.top = `${Math.round(sidebarTop)}px`;
    sidebarEl.style.width = `${Math.max(0, Math.round(sidebarWidth))}px`;
    sidebarEl.style.height = `${Math.max(0, Math.round(sidebarHeight))}px`;
  }

  const rootHidden = root.classList.contains("hidden");
  if (rootHidden === visible) {
    root.classList.toggle("hidden", !visible);
  }

  if (overlayState.definitionCardEl?.getAttribute("aria-hidden") === "false") {
    positionDefinitionCard(overlayState.definitionAnchorEl);
  }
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
  const { cues } = overlayState;
  if (!overlayState.listEl || !overlayState.captionEl) return;

  refreshPlaybackTarget();

  let now = null;
  if (overlayState.video) {
    now = overlayState.video.currentTime;
  } else if (hasFreshRemotePlayback()) {
    now = overlayState.remotePlayback.currentTime;
  }

  if (!Number.isFinite(now)) {
    renderBottomCaption("");
    renderSidebarState(null, -1, 0);
    return;
  }

  const context = findCueContext(cues, now);
  const activeCue = context.activeIndex >= 0 ? cues[context.activeIndex] : null;
  renderBottomCaption(activeCue ? activeCue.text : "");
  renderSidebarState(now, context.activeIndex, context.focusIndex);
}

function clearOverlay(removeNode = true) {
  stopLoop();
  overlayState.cues = [];
  overlayState.hidden = false;
  overlayState.sidebarOpen = false;
  closeDefinitionCard();
  if (overlayState.noticeTimerId) {
    window.clearTimeout(overlayState.noticeTimerId);
    overlayState.noticeTimerId = null;
  }
  if (removeNode) {
    teardownMountedLayout();
    overlayState.video = null;
    overlayState.anchorEl = null;
  }
  overlayState.renderSignature = "";
  overlayState.captionSignature = "";
}

function buildLoadNoticeMessage(meta) {
  if (!meta) return "Subtitles loaded.";

  const parts = [];
  if (meta.entryName) {
    parts.push(meta.entryName);
  }
  if (meta.episode) {
    parts.push(`Episode ${meta.episode}`);
  }
  if (meta.fileName) {
    parts.push(meta.fileName);
  }

  return parts.length ? `Loaded ${parts.join(" • ")}` : "Subtitles loaded.";
}

function showLoadNotice(message) {
  const { noticeEl } = overlayState;
  if (!noticeEl || !message) return;

  if (overlayState.noticeTimerId) {
    window.clearTimeout(overlayState.noticeTimerId);
  }

  noticeEl.textContent = message;
  noticeEl.classList.add("visible");
  overlayState.noticeTimerId = window.setTimeout(() => {
    noticeEl.classList.remove("visible");
    overlayState.noticeTimerId = null;
  }, 3200);
}

function updateOverlayHeader() {
  if (!overlayState.headerTitleEl || !overlayState.headerMetaEl) return;

  const title = overlayState.meta?.entryName || detectTitle() || "Jimaku Sidebar";
  const metaParts = [];

  if (overlayState.meta?.episode) {
    metaParts.push(`Episode ${overlayState.meta.episode}`);
  }
  if (overlayState.meta?.fileName) {
    metaParts.push(overlayState.meta.fileName);
  }

  overlayState.headerTitleEl.textContent = title;
  overlayState.headerMetaEl.textContent = metaParts.join(" • ");
}

function updateSidebarVisibility() {
  if (!overlayState.root) return;
  syncMountedTargetLayout();
  overlayState.renderSignature = "";
}

function renderInteractiveText(container, text) {
  if (!container) return;

  const fragment = document.createDocumentFragment();
  const segments = segmentSubtitleText(text, overlayState.meta);

  for (const segment of segments) {
    if (segment.type === "newline") {
      fragment.appendChild(document.createElement("br"));
      continue;
    }

    if (!segment.lookup) {
      fragment.appendChild(document.createTextNode(segment.text));
      continue;
    }

    const wordEl = document.createElement("button");
    wordEl.type = "button";
    wordEl.className = "jimaku-overlay-word";
    wordEl.dataset.lookupWord = segment.lookup;
    wordEl.textContent = segment.text;
    fragment.appendChild(wordEl);
  }

  container.replaceChildren(fragment);
}

function segmentSubtitleText(text, sourceMeta) {
  const raw = String(text || "");
  if (!raw) return [];

  const parts = raw.split(/(\n)/);
  const segments = [];

  for (const part of parts) {
    if (!part) continue;
    if (part === "\n") {
      segments.push({ type: "newline" });
      continue;
    }

    const segmenter = getLookupSegmenter(resolveLookupSegmenterLocale(part, sourceMeta));
    if (!segmenter) {
      segments.push({
        type: "text",
        text: part,
        lookup: isLookupToken(part) ? normalizeLookupWord(part) : ""
      });
      continue;
    }

    for (const item of segmenter.segment(part)) {
      const lookup = item.isWordLike && isLookupToken(item.segment)
        ? normalizeLookupWord(item.segment)
        : "";
      segments.push({
        type: "text",
        text: item.segment,
        lookup
      });
    }
  }

  return segments;
}

function getLookupSegmenter(locale) {
  if (!HAS_INTL_SEGMENTER) {
    return null;
  }

  const normalizedLocale = locale || "und";
  if (!LOOKUP_SEGMENTERS.has(normalizedLocale)) {
    try {
      LOOKUP_SEGMENTERS.set(normalizedLocale, new Intl.Segmenter(normalizedLocale, { granularity: "word" }));
    } catch (error) {
      LOOKUP_SEGMENTERS.set(normalizedLocale, null);
    }
  }

  return LOOKUP_SEGMENTERS.get(normalizedLocale) || null;
}

function resolveLookupSegmenterLocale(text, sourceMeta) {
  if (hasJapaneseKana(text)) {
    return "ja";
  }
  if (!hasHanCharacters(text)) {
    return "en";
  }

  const hintedLocale = normalizeLookupSegmenterLocale(
    sourceMeta?.languageCode || sourceMeta?.language || inferSubtitleLanguageCodeFromFileName(sourceMeta?.fileName)
  );
  if (hintedLocale) {
    return hintedLocale;
  }
  return "und";
}

function normalizeLookupSegmenterLocale(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return "";
  if (normalized === "ja" || normalized === "jpn" || normalized.startsWith("ja-")) {
    return "ja";
  }
  if (
    normalized === "zh" ||
    normalized === "cmn" ||
    normalized === "chi" ||
    normalized === "zho" ||
    normalized.startsWith("zh-")
  ) {
    return "zh";
  }
  if (normalized === "en" || normalized === "eng" || normalized.startsWith("en-")) {
    return "en";
  }
  return "";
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

function hasHanCharacters(value) {
  return /\p{Script=Han}/u.test(String(value || ""));
}

function hasJapaneseKana(value) {
  return /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(String(value || ""));
}

function isLookupToken(value) {
  const token = String(value || "").trim();
  if (!token) return false;
  if (!/[\p{L}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(token)) {
    return false;
  }
  return !/^\p{N}+$/u.test(token);
}

function normalizeLookupWord(value) {
  return String(value || "").normalize("NFKC").trim();
}

function handleOverlayInteraction(event) {
  const wordEl = event.target.closest(".jimaku-overlay-word");
  if (!wordEl) return;

  event.preventDefault();
  event.stopPropagation();
  openDefinitionCard(wordEl);
}

function handleDocumentPointerDown(event) {
  const cardEl = overlayState.definitionCardEl;
  if (!cardEl || cardEl.getAttribute("aria-hidden") === "true") return;

  const target = event.target;
  if (cardEl.contains(target)) return;
  if (target.closest?.(".jimaku-overlay-word")) return;
  closeDefinitionCard();
}

function handleDocumentKeyDown(event) {
  if (event.key !== "Escape") return;
  closeDefinitionCard();
}

async function openDefinitionCard(wordEl) {
  const query = normalizeLookupWord(wordEl?.dataset.lookupWord || wordEl?.textContent || "");
  if (!query || !overlayState.definitionCardEl) return;

  const requestId = ++overlayState.definitionRequestId;
  overlayState.definitionAnchorEl = wordEl;
  showDefinitionCard({
    title: query,
    meta: "Looking up definition...",
    entries: [],
    sourceUrl: "",
    sourceLabel: "",
    canAddCard: false,
    addCardStatus: "",
    addCardStatusTone: "",
    addCardButtonLabel: "Add card"
  }, wordEl);

  try {
    const response = await chrome.runtime.sendMessage({
      type: "LOOKUP_DEFINITION",
      word: query,
      sourceMeta: overlayState.meta || null
    });

    if (requestId !== overlayState.definitionRequestId) {
      return;
    }

    if (!response?.ok || !response.definition) {
      throw new Error(response?.error || "No definition found.");
    }

    showDefinitionCard({
      ...response.definition,
      canAddCard: Array.isArray(response.definition.entries) && response.definition.entries.some((entry) => entry?.text),
      addCardStatus: "",
      addCardStatusTone: "",
      addCardButtonLabel: "Add card"
    }, wordEl);
  } catch (error) {
    if (requestId !== overlayState.definitionRequestId) {
      return;
    }

    showDefinitionCard({
      title: query,
      meta: error.message || "No definition found.",
      entries: [],
      sourceUrl: "",
      sourceLabel: "",
      canAddCard: false,
      addCardStatus: "",
      addCardStatusTone: "",
      addCardButtonLabel: "Add card"
    }, wordEl);
  }
}

function showDefinitionCard(definition, anchorEl) {
  const {
    definitionCardEl,
    definitionTitleEl,
    definitionMetaEl,
    definitionBodyEl,
    definitionLinkEl,
    definitionAddCardButtonEl,
    definitionAddStatusEl
  } = overlayState;

  if (
    !definitionCardEl ||
    !definitionTitleEl ||
    !definitionMetaEl ||
    !definitionBodyEl ||
    !definitionLinkEl ||
    !definitionAddCardButtonEl ||
    !definitionAddStatusEl
  ) {
    return;
  }

  overlayState.currentDefinition = {
    title: definition.title || "",
    meta: definition.meta || "",
    language: definition.language || "",
    pinyin: definition.pinyin || "",
    english: definition.english || "",
    entries: Array.isArray(definition.entries) ? definition.entries : [],
    sourceUrl: definition.sourceUrl || "",
    sourceLabel: definition.sourceLabel || ""
  };

  definitionTitleEl.textContent = definition.title || "Definition";
  definitionMetaEl.textContent = definition.meta || "";
  definitionBodyEl.replaceChildren();

  const entries = Array.isArray(definition.entries) ? definition.entries : [];
  if (!entries.length) {
    const emptyEl = document.createElement("div");
    emptyEl.className = "jimaku-overlay-definition-empty";
    emptyEl.textContent = definition.meta || "No definition found.";
    definitionBodyEl.appendChild(emptyEl);
  } else {
    for (const entry of entries) {
      const entryEl = document.createElement("section");
      entryEl.className = "jimaku-overlay-definition-entry";

      if (entry.label) {
        const labelEl = document.createElement("div");
        labelEl.className = "jimaku-overlay-definition-label";
        labelEl.textContent = entry.label;
        entryEl.appendChild(labelEl);
      }

      if (entry.text) {
        const textEl = document.createElement("div");
        textEl.className = "jimaku-overlay-definition-text";
        textEl.textContent = entry.text;
        entryEl.appendChild(textEl);
      }

      definitionBodyEl.appendChild(entryEl);
    }
  }

  if (definition.sourceUrl) {
    definitionLinkEl.href = definition.sourceUrl;
    definitionLinkEl.textContent = definition.sourceLabel || "Open source";
    definitionLinkEl.style.display = "";
  } else {
    definitionLinkEl.removeAttribute("href");
    definitionLinkEl.textContent = "";
    definitionLinkEl.style.display = "none";
  }

  definitionAddCardButtonEl.disabled = !definition.canAddCard;
  definitionAddCardButtonEl.textContent = definition.addCardButtonLabel || "Add card";
  definitionAddStatusEl.textContent = definition.addCardStatus || "";
  definitionAddStatusEl.dataset.statusTone = definition.addCardStatusTone || "";

  definitionCardEl.setAttribute("aria-hidden", "false");
  positionDefinitionCard(anchorEl);
}

function closeDefinitionCard() {
  const cardEl = overlayState.definitionCardEl;
  if (!cardEl) return;

  overlayState.definitionRequestId += 1;
  overlayState.definitionAnchorEl = null;
  overlayState.currentDefinition = null;
  cardEl.setAttribute("aria-hidden", "true");
  cardEl.style.left = "";
  cardEl.style.top = "";
}

async function addCurrentDefinitionAsCard() {
  const definition = overlayState.currentDefinition;
  const buttonEl = overlayState.definitionAddCardButtonEl;
  const statusEl = overlayState.definitionAddStatusEl;
  if (!definition || !buttonEl || !statusEl) {
    return;
  }

  buttonEl.disabled = true;
  buttonEl.textContent = "Adding...";
  statusEl.textContent = "Saving to selected deck...";
  statusEl.dataset.statusTone = "";

  try {
    const response = await chrome.runtime.sendMessage({
      type: "ADD_FLASHCARD_CARD",
      payload: {
        definition,
        contextText: overlayState.captionSignature || "",
        sourceMeta: overlayState.meta || null
      }
    });

    if (!response?.ok) {
      throw new Error(response?.error || "Unable to add card.");
    }

    buttonEl.textContent = "Added";
    statusEl.textContent = `Saved to ${response.selectedDeck?.title || "selected deck"}.`;
    statusEl.dataset.statusTone = "success";
  } catch (error) {
    buttonEl.disabled = false;
    buttonEl.textContent = "Add card";
    statusEl.textContent = error.message || "Unable to add card.";
    statusEl.dataset.statusTone = "error";
  }
}

function positionDefinitionCard(anchorEl) {
  const { definitionCardEl } = overlayState;
  if (!definitionCardEl || !anchorEl?.isConnected) return;

  const anchorRect = anchorEl.getBoundingClientRect();
  const padding = 12;

  definitionCardEl.style.left = `${padding}px`;
  definitionCardEl.style.top = `${padding}px`;

  const cardRect = definitionCardEl.getBoundingClientRect();
  let left = anchorRect.left;
  let top = anchorRect.bottom + 10;

  const maxLeft = Math.max(padding, window.innerWidth - cardRect.width - padding);
  left = Math.min(Math.max(padding, left), maxLeft);

  if (top + cardRect.height > window.innerHeight - padding) {
    top = anchorRect.top - cardRect.height - 10;
  }
  const maxTop = Math.max(padding, window.innerHeight - cardRect.height - padding);
  top = Math.min(Math.max(padding, top), maxTop);

  definitionCardEl.style.left = `${Math.round(left)}px`;
  definitionCardEl.style.top = `${Math.round(top)}px`;
}

function renderBottomCaption(text) {
  const { captionEl } = overlayState;
  if (!captionEl) return;

  const nextText = String(text || "");
  if (nextText === overlayState.captionSignature) {
    return;
  }

  overlayState.captionSignature = nextText;
  renderInteractiveText(captionEl, nextText);
}

function findCueContext(cues, now) {
  if (!cues.length) {
    return { activeIndex: -1, focusIndex: 0 };
  }

  let low = 0;
  let high = cues.length - 1;
  let activeIndex = -1;
  let insertAt = cues.length;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const cue = cues[mid];

    if (now < cue.start) {
      insertAt = mid;
      high = mid - 1;
    } else if (now > cue.end) {
      low = mid + 1;
    } else {
      activeIndex = mid;
      insertAt = mid + 1;
      break;
    }
  }

  if (activeIndex >= 0) {
    return { activeIndex, focusIndex: activeIndex };
  }

  if (insertAt >= cues.length) {
    return { activeIndex: -1, focusIndex: cues.length - 1 };
  }

  return { activeIndex: -1, focusIndex: Math.max(0, insertAt) };
}

function renderSidebarState(now, activeIndex, focusIndex) {
  const { listEl, cues } = overlayState;
  if (!listEl) return;
  if (!overlayState.sidebarOpen) {
    overlayState.renderSignature = "";
    return;
  }

  const start = cues.length
    ? Math.max(0, focusIndex - SIDEBAR_CONTEXT_BEFORE)
    : 0;
  const end = cues.length
    ? Math.min(cues.length, focusIndex + SIDEBAR_CONTEXT_AFTER + 1)
    : 0;
  const signature = `${activeIndex}:${focusIndex}:${start}:${end}:${cues.length}:${Number.isFinite(now) ? 1 : 0}`;

  if (signature === overlayState.renderSignature) {
    return;
  }
  overlayState.renderSignature = signature;

  listEl.replaceChildren();

  if (!cues.length) {
    listEl.appendChild(buildSidebarMessage(
      "Load subtitles from the extension popup to populate the sidebar."
    ));
    return;
  }

  if (!Number.isFinite(now)) {
    listEl.appendChild(buildSidebarMessage(
      "Waiting for playback time from the player."
    ));
    return;
  }

  let activeCueEl = null;

  for (let index = start; index < end; index += 1) {
    const cue = cues[index];
    const cueEl = document.createElement("article");
    cueEl.className = "jimaku-overlay-cue";

    if (index === activeIndex) {
      cueEl.classList.add("active");
      activeCueEl = cueEl;
    } else if (cue.end < now) {
      cueEl.classList.add("past");
    } else {
      cueEl.classList.add("upcoming");
    }

    const timeEl = document.createElement("div");
    timeEl.className = "jimaku-overlay-cue-time";
    timeEl.textContent = formatCueTimestamp(cue.start);

    const textEl = document.createElement("div");
    textEl.className = "jimaku-overlay-cue-text";
    renderInteractiveText(textEl, cue.text || " ");

    cueEl.appendChild(timeEl);
    cueEl.appendChild(textEl);
    listEl.appendChild(cueEl);
  }

  if (overlayState.sidebarOpen && activeCueEl) {
    activeCueEl.scrollIntoView({ block: "nearest" });
  }
}

function buildSidebarMessage(message) {
  const el = document.createElement("div");
  el.className = "jimaku-overlay-empty";
  el.textContent = message;
  return el;
}

function formatCueTimestamp(time) {
  if (!Number.isFinite(time)) return "--:--";
  const totalSeconds = Math.max(0, Math.floor(time));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }

  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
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
