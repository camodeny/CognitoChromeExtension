if (!globalThis.__jimakuOverlayInitialized) {
  globalThis.__jimakuOverlayInitialized = true;

let overlayState = {
  video: null,
  anchorEl: null,
  mountTargetEl: null,
  layoutEl: null,
  root: null,
  noticeEl: null,
  captionEl: null,
  sidebarEl: null,
  headerTitleEl: null,
  headerMetaEl: null,
  listEl: null,
  mountStyleSnapshot: null,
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
  noticeTimerId: null
};

const FRAME_HEARTBEAT_MS = 250;
const CHILD_TIME_MESSAGE = "JIMAKU_CHILD_TIME";
const SIDEBAR_MIN_WIDTH_PX = 260;
const SIDEBAR_MAX_WIDTH_PX = 360;
const SIDEBAR_GAP_PX = 12;
const SIDEBAR_CONTEXT_BEFORE = 2;
const SIDEBAR_CONTEXT_AFTER = 4;
const PAGE_METADATA_POLL_MS = 2000;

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

function snapshotInlineStyle(element) {
  return element.getAttribute("style");
}

function restoreInlineStyle(element, snapshot) {
  if (!element) return;
  if (snapshot == null) {
    element.removeAttribute("style");
    return;
  }
  element.setAttribute("style", snapshot);
}

function applyMountedTargetStyles(element) {
  if (!element) return;
  element.dataset.jimakuOverlayHost = "true";
  element.style.position = "relative";
  element.style.boxSizing = "border-box";
  element.style.isolation = "isolate";
  element.style.overflow = "visible";
}

function syncMountedTargetLayout() {
  const { layoutEl, sidebarEl } = overlayState;
  if (!layoutEl) return;

  const sidebarVisible = overlayState.sidebarOpen && !overlayState.hidden;
  layoutEl.dataset.sidebarOpen = sidebarVisible ? "true" : "false";
  if (sidebarEl) {
    sidebarEl.style.display = sidebarVisible ? "" : "none";
    sidebarEl.setAttribute("aria-hidden", sidebarVisible ? "false" : "true");
  }

  if (sidebarVisible) {
    layoutEl.style.display = "grid";
    layoutEl.style.gridAutoRows = "minmax(0, auto)";
    layoutEl.style.alignItems = "stretch";
    layoutEl.style.justifyItems = "stretch";
    layoutEl.style.minWidth = "0";
    layoutEl.style.maxWidth = "100%";
    return;
  }

  layoutEl.style.display = "";
  layoutEl.style.gridTemplateColumns = "";
  layoutEl.style.gridAutoRows = "";
  layoutEl.style.alignItems = "";
  layoutEl.style.justifyItems = "";
  layoutEl.style.minWidth = "";
  layoutEl.style.maxWidth = "";
  layoutEl.style.columnGap = "";
}

function findMountTarget(anchor) {
  if (!anchor) return null;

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

function inManagedFullscreen() {
  const fullscreenEl = document.fullscreenElement;
  return !!(fullscreenEl && overlayState.layoutEl && fullscreenEl.contains(overlayState.layoutEl));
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

function mountOverlay(target) {
  const anchor = target || chooseAnchor().element;
  if (!anchor) {
    throw new Error("No supported player target found.");
  }

  const mountTarget = findMountTarget(anchor);
  if (!mountTarget?.parentNode) {
    throw new Error("Unable to attach the sidebar to the player container.");
  }

  if (
    overlayState.anchorEl === anchor &&
    overlayState.mountTargetEl === mountTarget &&
    overlayState.layoutEl &&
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

  headerEl.appendChild(headerTitleEl);
  headerEl.appendChild(headerMetaEl);
  sidebarEl.appendChild(headerEl);
  sidebarEl.appendChild(listEl);
  root.appendChild(noticeEl);
  root.appendChild(captionEl);
  const mountStyleSnapshot = snapshotInlineStyle(mountTarget);
  applyMountedTargetStyles(mountTarget);
  mountTarget.appendChild(sidebarEl);
  mountTarget.appendChild(root);

  overlayState.video = anchor instanceof HTMLVideoElement ? anchor : null;
  overlayState.anchorEl = anchor;
  overlayState.mountTargetEl = mountTarget;
  overlayState.layoutEl = mountTarget;
  overlayState.root = root;
  overlayState.noticeEl = noticeEl;
  overlayState.captionEl = captionEl;
  overlayState.sidebarEl = sidebarEl;
  overlayState.headerTitleEl = headerTitleEl;
  overlayState.headerMetaEl = headerMetaEl;
  overlayState.listEl = listEl;
  overlayState.mountStyleSnapshot = mountStyleSnapshot;
  overlayState.mountNaturalWidth = Math.max(0, mountRect.width);
  overlayState.renderSignature = "";
  overlayState.captionSignature = "";

  updateOverlayHeader();
  updateSidebarVisibility();
  attachOverlayObservers(anchor);
  positionOverlay();
}

function teardownMountedLayout() {
  window.removeEventListener("resize", positionOverlay);
  window.removeEventListener("scroll", positionOverlay, true);
  document.removeEventListener("fullscreenchange", positionOverlay);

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
  if (overlayState.noticeTimerId) {
    window.clearTimeout(overlayState.noticeTimerId);
    overlayState.noticeTimerId = null;
  }

  const {
    mountTargetEl,
    mountStyleSnapshot,
    root,
    sidebarEl
  } = overlayState;

  if (root) {
    root.remove();
  }
  if (sidebarEl) {
    sidebarEl.remove();
  }

  if (mountTargetEl) {
    delete mountTargetEl.dataset.jimakuOverlayHost;
    delete mountTargetEl.dataset.sidebarOpen;
    delete mountTargetEl.dataset.overlayVisible;
    restoreInlineStyle(mountTargetEl, mountStyleSnapshot);
  }

  overlayState.mountTargetEl = null;
  overlayState.layoutEl = null;
  overlayState.root = null;
  overlayState.noticeEl = null;
  overlayState.captionEl = null;
  overlayState.sidebarEl = null;
  overlayState.headerTitleEl = null;
  overlayState.headerMetaEl = null;
  overlayState.listEl = null;
  overlayState.mountStyleSnapshot = null;
  overlayState.mountNaturalWidth = 0;
  overlayState.renderSignature = "";
  overlayState.captionSignature = "";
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
    if (overlayState.mountTargetEl && overlayState.mountTargetEl !== target) {
      overlayState.resizeObserver.observe(overlayState.mountTargetEl);
    }
    if (overlayState.layoutEl) {
      overlayState.resizeObserver.observe(overlayState.layoutEl);
    }
    const parent = overlayState.layoutEl?.parentElement || target.parentElement;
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

  window.removeEventListener("resize", positionOverlay);
  window.removeEventListener("scroll", positionOverlay, true);
  document.removeEventListener("fullscreenchange", positionOverlay);
  window.addEventListener("resize", positionOverlay, { passive: true });
  window.addEventListener("scroll", positionOverlay, { passive: true, capture: true });
  document.addEventListener("fullscreenchange", positionOverlay, { passive: true });
}

function positionOverlay() {
  const { root, layoutEl } = overlayState;
  if (!root || !layoutEl) return;

  const currentBest = chooseAnchor();
  if (currentBest.element) {
    const nextMountTarget = findMountTarget(currentBest.element);
    if (currentBest.element !== overlayState.anchorEl || nextMountTarget !== overlayState.mountTargetEl) {
      mountOverlay(currentBest.element);
      return;
    }

    overlayState.anchorEl = currentBest.element;
    overlayState.video = currentBest.type === "video" ? currentBest.element : null;
  }

  const target = overlayState.mountTargetEl;
  if (!target) return;

  const rect = safeRect(target);
  if (!overlayState.sidebarOpen && rect.width > 0) {
    overlayState.mountNaturalWidth = rect.width;
  }

  const layoutWidth = safeRect(layoutEl).width;
  const parentWidth = layoutWidth || overlayState.layoutEl.parentElement?.clientWidth || rect.width || overlayState.mountNaturalWidth || 0;
  const baseWidth = inManagedFullscreen()
    ? "100%"
    : overlayState.mountNaturalWidth > 0
      ? `min(100%, ${Math.round(overlayState.mountNaturalWidth)}px)`
      : "";
  let sidebarWidth = Math.round(Math.max(
    SIDEBAR_MIN_WIDTH_PX,
    Math.min(SIDEBAR_MAX_WIDTH_PX, parentWidth * 0.28)
  ));
  const maxAllowedSidebarWidth = Math.max(0, parentWidth - 220);
  sidebarWidth = maxAllowedSidebarWidth > 0
    ? Math.min(sidebarWidth, maxAllowedSidebarWidth)
    : 0;

  const visible = !overlayState.hidden && rect.width > 40 && rect.height > 30;
  layoutEl.style.width = baseWidth;
  layoutEl.style.setProperty("--jimaku-sidebar-width", `${Math.max(0, sidebarWidth)}px`);
  layoutEl.style.setProperty("--jimaku-sidebar-gap", `${SIDEBAR_GAP_PX}px`);
  layoutEl.dataset.overlayVisible = visible ? "true" : "false";
  root.classList.toggle("hidden", !visible);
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
  if (!overlayState.layoutEl) return;
  syncMountedTargetLayout();
}

function renderBottomCaption(text) {
  const { captionEl } = overlayState;
  if (!captionEl) return;

  const nextText = String(text || "");
  if (nextText === overlayState.captionSignature) {
    return;
  }

  overlayState.captionSignature = nextText;
  captionEl.textContent = nextText;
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
    textEl.textContent = cue.text || " ";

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
