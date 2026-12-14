const DEFAULT_SETTINGS = {
  cache: false,
  includeReplies: true,
  autoClear: 200
};

const CACHE_PREFIX = "YCS_CACHE_";

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(DEFAULT_SETTINGS);
  await chrome.storage.local.set({ ...DEFAULT_SETTINGS, ...existing });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((response) => sendResponse({ ok: true, ...response }))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    });

  return true;
});

async function handleMessage(message, sender) {
  switch (message?.type) {
    case "YCS_GET_SETTINGS":
      return { settings: await getSettings() };

    case "YCS_UPDATE_SETTINGS":
      return { settings: await updateSettings(message.body ?? {}) };

    case "YCS_SET_BADGE":
      await setBadge(sender?.tab?.id, message.text);
      return {};

    case "YCS_PROGRESS":
      await chrome.runtime.sendMessage({
        type: "YCS_PROGRESS",
        progress: message.progress ?? {}
      }).catch(() => {});
      return {};

    case "YCS_CACHE_GET":
      return { entry: await getCacheEntry(message.videoId) };

    case "YCS_CACHE_SET":
      if (message.videoId && message.payload) {
        await setCacheEntry(message.videoId, message.payload);
      }
      return {};

    case "YCS_CACHE_CLEAR":
      await clearCache();
      return {};

    case "YCS_GET_PAGE_DATA":
      return { pageData: await getPageMainData(sender?.tab?.id) };

    default:
      return {};
  }
}

async function getPageMainData(tabId) {
  if (!Number.isInteger(tabId)) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => {
        const cfg = globalThis.ytcfg?.data_ ?? null;
        const player = globalThis.ytInitialPlayerResponse ?? null;
        const videoDetails = player?.videoDetails
          ? {
              videoId: String(player.videoDetails.videoId ?? ""),
              title: String(player.videoDetails.title ?? ""),
              author: String(player.videoDetails.author ?? "")
            }
          : null;

        let initialData = null;
        if (globalThis.ytInitialData && typeof globalThis.ytInitialData === "object") {
          try {
            initialData = JSON.parse(JSON.stringify(globalThis.ytInitialData));
          } catch {}
        }

        let reelWatchSequence = null;
        if (
          globalThis.ytInitialReelWatchSequenceResponse &&
          typeof globalThis.ytInitialReelWatchSequenceResponse === "object"
        ) {
          try {
            reelWatchSequence = JSON.parse(JSON.stringify(globalThis.ytInitialReelWatchSequenceResponse));
          } catch {}
        }

        let context = null;
        if (cfg?.INNERTUBE_CONTEXT && typeof cfg.INNERTUBE_CONTEXT === "object") {
          try {
            context = JSON.parse(JSON.stringify(cfg.INNERTUBE_CONTEXT));
          } catch {}
        }

        return {
          apiKey: String(cfg?.INNERTUBE_API_KEY ?? ""),
          context,
          clientName: String(cfg?.INNERTUBE_CLIENT_NAME ?? "1"),
          clientVersion: String(cfg?.INNERTUBE_CLIENT_VERSION ?? ""),
          visitorData: String(cfg?.VISITOR_DATA ?? cfg?.INNERTUBE_CONTEXT?.client?.visitorData ?? ""),
          loggedIn: Boolean(cfg?.LOGGED_IN),
          sessionIndex: cfg?.SESSION_INDEX != null ? String(cfg.SESSION_INDEX) : "",
          videoDetails,
          initialData,
          reelWatchSequence
        };
      }
    });
    return results?.[0]?.result ?? null;
  } catch {
    return null;
  }
}

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function updateSettings(partial) {
  const current = await getSettings();
  const next = { ...current };

  if (typeof partial.cache === "boolean") next.cache = partial.cache;
  if (typeof partial.includeReplies === "boolean") next.includeReplies = partial.includeReplies;
  if (Number.isFinite(partial.autoClear) && partial.autoClear >= 25) {
    next.autoClear = Math.min(5000, Math.round(partial.autoClear));
  }

  await chrome.storage.local.set(next);
  return next;
}

async function setBadge(tabId, text) {
  if (!Number.isInteger(tabId)) return;
  await chrome.action.setBadgeText({ tabId, text: String(text ?? "") });
  await chrome.action.setBadgeBackgroundColor({ tabId, color: "#cc0000" });
}

async function getCacheEntry(videoId) {
  if (!videoId) return null;
  const key = `${CACHE_PREFIX}${videoId}`;
  const stored = await chrome.storage.local.get(key);
  return stored[key] ?? null;
}

async function setCacheEntry(videoId, payload) {
  const settings = await getSettings();
  if (!settings.cache || !videoId) return;

  const key = `${CACHE_PREFIX}${videoId}`;
  const entry = { ...payload, cachedAt: new Date().toISOString() };
  await chrome.storage.local.set({ [key]: entry });

  const estimate = await navigator.storage?.estimate?.();
  const limit = settings.autoClear * 1024 * 1024;
  if (estimate?.usage > limit) await clearCache();
}

async function clearCache() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((key) => key.startsWith(CACHE_PREFIX));
  if (keys.length) await chrome.storage.local.remove(keys);
}
