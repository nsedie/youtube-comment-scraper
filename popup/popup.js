const elements = {
  pageStatus: document.getElementById("page-status"),
  statusValue: document.getElementById("status-value"),
  countValue: document.getElementById("count-value"),
  topLevelValue: document.getElementById("top-level-value"),
  repliesValue: document.getElementById("replies-value"),
  limit: document.getElementById("limit"),
  includeReplies: document.getElementById("includeReplies"),
  scrapeButton: document.getElementById("scrape-button"),
  stopButton: document.getElementById("stop-button"),
  copyJson: document.getElementById("copy-json"),
  copyCsv: document.getElementById("copy-csv"),
  downloadJson: document.getElementById("download-json"),
  downloadCsv: document.getElementById("download-csv"),
  downloadXlsx: document.getElementById("download-xlsx"),
  cache: document.getElementById("cache"),
  autoClear: document.getElementById("autoClear"),
  clearCache: document.getElementById("clear-cache")
};

const EXPORT_COLUMNS = [
  ["video_id", "videoId"],
  ["video_url", "videoUrl"],
  ["video_title", "videoTitle"],
  ["channel", "channel"],
  ["comment_url", "commentUrl"],
  ["comment_id", "commentId"],
  ["parent_comment_id", "parentCommentId"],
  ["is_reply", "isReply"],
  ["author", "author"],
  ["author_channel_url", "authorChannelUrl"],
  ["comment_text", "text"],
  ["sentiment", "sentiment"],
  ["theme", "theme"],
  ["likes", "likes"],
  ["reply_count", "replyCount"],
  ["published_time", "publishedTime"],
  ["published_date", "publishedDate"],
  ["published_time_formatted", "publishedTimeFormatted"],
  ["scrape_position", "position"],
  ["scraped_date", "scrapedDate"],
  ["scraped_time", "scrapedTime"]
];

let activeTabId = null;
let lastResult = null;

async function ensureContentScript(tabId) {
  if (!Number.isInteger(tabId)) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: "YCS_PING" });
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content-scripts/youtube-scraper.js"]
    });
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ["content-scripts/style.css"]
    });
  }
}

initialize().catch(showError);

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "YCS_PROGRESS") return;
  if (message.progress) {
    renderProgress(message.progress);
  }
});

async function initialize() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  const settings = await chrome.runtime.sendMessage({ type: "YCS_GET_SETTINGS" });
  if (!settings?.ok) throw new Error(settings?.error ?? "Could not load settings.");
  hydrateSettings(settings.settings);
  bindEvents();

  if (!Number.isInteger(activeTabId)) {
    renderEmptyState("No active tab found.");
    return;
  }

  const pageState = await requestPageState();
  renderPageState(pageState);
}

function bindEvents() {
  elements.scrapeButton.addEventListener("click", onScrapeClick);
  elements.stopButton.addEventListener("click", onStopClick);
  elements.copyJson.addEventListener("click", () => runAction(() => copyCurrent("json")));
  elements.copyCsv.addEventListener("click", () => runAction(() => copyCurrent("csv")));
  elements.downloadJson.addEventListener("click", () => runAction(() => downloadCurrent("json")));
  elements.downloadCsv.addEventListener("click", () => runAction(() => downloadCurrent("csv")));
  elements.downloadXlsx.addEventListener("click", () => runAction(() => downloadCurrent("xlsx")));
  elements.clearCache.addEventListener("click", () => runAction(onClearCacheClick));
  for (const key of ["cache", "includeReplies"]) {
    elements[key].addEventListener("change", () => runAction(saveSettings));
  }
  elements.autoClear.addEventListener("change", () => runAction(saveSettings));
}

async function onScrapeClick() {
  if (!Number.isInteger(activeTabId)) {
    renderEmptyState("Open a YouTube video tab first.");
    return;
  }

  setScrapeUi(true);
  renderStatus("Loading");
  elements.pageStatus.textContent = "Preparing newest-first comment collection...";

  try {
    await ensureContentScript(activeTabId);
    const response = await chrome.tabs.sendMessage(activeTabId, {
      type: "YCS_START_SCRAPE",
      limit: parseLimitInput(elements.limit.value),
      includeReplies: elements.includeReplies.checked
    });
    if (!response?.ok) throw new Error(response?.error ?? "Failed to scrape comments.");
    lastResult = response.result;
    renderResult(lastResult);
  } catch (error) {
    if (error?.message?.toLowerCase().includes("aborted")) {
      elements.pageStatus.textContent = "Scrape stopped. Partial results are not exported.";
    } else {
      showError(error);
    }
  } finally {
    setScrapeUi(false);
  }
}

async function onStopClick() {
  if (!Number.isInteger(activeTabId)) return;
  await ensureContentScript(activeTabId);
  await chrome.tabs.sendMessage(activeTabId, { type: "YCS_STOP_SCRAPE" }).catch(() => {});
  setScrapeUi(false);
}

async function onClearCacheClick() {
  const response = await chrome.runtime.sendMessage({ type: "YCS_CACHE_CLEAR" });
  if (!response?.ok) throw new Error(response?.error ?? "Could not clear cache.");
  elements.pageStatus.textContent = "Cached results cleared.";
}

async function requestPageState() {
  try {
    await ensureContentScript(activeTabId);
    const response = await chrome.tabs.sendMessage(activeTabId, { type: "YCS_GET_STATE" });
    if (!response?.ok) throw new Error(response?.error ?? "Could not read page state.");
    return response.state;
  } catch {
    return { isVideoPage: false, status: "idle", lastResult: null };
  }
}

function renderPageState(pageState) {
  if (!pageState?.isVideoPage) {
    renderEmptyState("Open a YouTube video before scraping comments.");
    return;
  }
  lastResult = pageState.lastResult ?? null;
  elements.pageStatus.textContent = pageState.title
    ? `Ready: ${pageState.title}`
    : `Ready on video ${pageState.videoId ?? ""}`;
  if (lastResult) renderResult(lastResult);
  else renderStatus(titleCase(pageState.status ?? "idle"));
}

function renderResult(result) {
  lastResult = result;
  renderStatus("Ready");
  const comments = result.comments ?? [];
  const topLevel = comments.filter((comment) => !comment.isReply).length;
  const replies = comments.length - topLevel;
  elements.countValue.textContent = String(comments.length);
  elements.topLevelValue.textContent = String(topLevel);
  elements.repliesValue.textContent = String(replies);
  elements.pageStatus.textContent = `Scraped ${comments.length.toLocaleString()} comments (${topLevel.toLocaleString()} top-level + ${replies.toLocaleString()} replies), newest first. YCS v${result.scraperVersion ?? "1.0.6"}.`;
}

function renderProgress(progress) {
  renderStatus(titleCase(progress.status ?? "Loading"));
  elements.countValue.textContent = String(progress.comments ?? 0);
  elements.topLevelValue.textContent = String(progress.topLevel ?? 0);
  elements.repliesValue.textContent = String(progress.replies ?? 0);
  elements.pageStatus.textContent = progress.message ?? "Collecting comments...";
}

function renderEmptyState(message) {
  elements.pageStatus.textContent = message;
  renderStatus("Idle");
  elements.countValue.textContent = "0";
  elements.topLevelValue.textContent = "0";
  elements.repliesValue.textContent = "0";
}

function renderStatus(value) { elements.statusValue.textContent = value; }

function setScrapeUi(scraping) {
  elements.scrapeButton.disabled = scraping;
  elements.stopButton.hidden = !scraping;
}

function runAction(action) {
  Promise.resolve().then(action).catch(showError);
}

function showError(error) {
  renderStatus("Error");
  elements.pageStatus.textContent = error instanceof Error ? error.message : String(error);
}

function hydrateSettings(settings) {
  elements.cache.checked = Boolean(settings.cache);
  elements.includeReplies.checked = settings.includeReplies !== false;
  elements.autoClear.value = String(settings.autoClear ?? 200);
}

async function saveSettings() {
  const response = await chrome.runtime.sendMessage({
    type: "YCS_UPDATE_SETTINGS",
    body: {
      cache: elements.cache.checked,
      includeReplies: elements.includeReplies.checked,
      autoClear: Number(elements.autoClear.value)
    }
  });
  if (!response?.ok) throw new Error(response?.error ?? "Could not save settings.");
}

async function copyCurrent(format) {
  const result = await ensureResult();
  await navigator.clipboard.writeText(format === "csv" ? serializeCsv(result) : serializeJson(result));
  elements.pageStatus.textContent = `Copied ${format.toUpperCase()} to clipboard.`;
}

async function downloadCurrent(format) {
  const result = await ensureResult();
  if (format === "xlsx") {
    await downloadXlsx(result);
    return;
  }
  const payload = format === "csv" ? serializeCsv(result, true) : serializeJson(result);
  const blob = new Blob([payload], { type: format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8" });
  await downloadBlob(blob, buildFilename(result, format));
}

async function ensureResult() {
  if (lastResult) return lastResult;
  const pageState = await requestPageState();
  if (pageState?.lastResult) {
    lastResult = pageState.lastResult;
    return lastResult;
  }
  throw new Error("No scraped comments available yet.");
}

function serializeJson(result) { return JSON.stringify(result, null, 2); }

function serializeCsv(result, withBom = false) {
  const rows = buildExportRows(result);
  const csv = [
    EXPORT_COLUMNS.map(([label]) => label),
    ...rows.map((row) => EXPORT_COLUMNS.map(([, key]) => row[key]))
  ].map((row) => row.map(escapeCsv).join(",")).join("\r\n");
  return withBom ? `\uFEFF${csv}` : csv;
}

async function downloadXlsx(result) {
  if (!globalThis.XLSX?.utils) throw new Error("The XLSX export library is not available.");
  const rows = buildExportRows(result);
  const sheet = XLSX.utils.aoa_to_sheet([
    EXPORT_COLUMNS.map(([label]) => label),
    ...rows.map((row) => EXPORT_COLUMNS.map(([, key]) => row[key]))
  ]);
  const commentUrlColumn = EXPORT_COLUMNS.findIndex(([label]) => label === "comment_url");
  rows.forEach((row, index) => {
    const cellAddress = XLSX.utils.encode_cell({ c: commentUrlColumn, r: index + 1 });
    if (sheet[cellAddress] && row.commentUrl) {
      sheet[cellAddress].l = { Target: row.commentUrl, Tooltip: "Open YouTube comment" };
    }
  });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Comments");
  const payload = XLSX.write(workbook, { bookType: "xlsx", type: "array", compression: true });
  await downloadBlob(new Blob([payload], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), buildFilename(result, "xlsx"));
}

async function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  try {
    await chrome.downloads.download({ url, filename, saveAs: true });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
}

function formatDate(isoString) {
  if (!isoString) return { date: "", time: "" };
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return { date: "", time: "" };
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return { date: `${dd}-${mm}-${yyyy}`, time: `${hh}:${min}` };
}

function buildExportRows(result) {
  return (result.comments ?? []).map((comment, index) => {
    const pub = formatDate(comment.publishedAt);
    const scr = formatDate(result.scrapedAt);
    return {
      videoId: result.videoId ?? "",
      videoUrl: result.videoUrl ?? "",
      videoTitle: result.videoTitle ?? "",
      channel: result.channel ?? "",
      commentUrl: comment.permalink ?? buildCommentUrl(result.videoUrl, comment.commentId),
      commentId: comment.commentId ?? "",
      parentCommentId: comment.parentCommentId ?? "",
      isReply: comment.isReply ? "true" : "false",
      author: comment.author ?? "",
      authorChannelUrl: comment.authorChannelUrl ?? "",
      text: comment.text ?? "",
      sentiment: "",
      theme: "",
      likes: comment.likes ?? 0,
      replyCount: comment.replyCount ?? 0,
      publishedTime: comment.publishedTime ?? "",
      publishedDate: pub.date,
      publishedTimeFormatted: pub.time,
      position: index + 1,
      scrapedDate: scr.date,
      scrapedTime: scr.time
    };
  });
}

function buildCommentUrl(videoUrl, commentId) {
  const url = new URL(videoUrl || "https://www.youtube.com/watch");
  url.searchParams.set("lc", String(commentId ?? ""));
  return url.href;
}

function escapeCsv(value) { return `"${String(value ?? "").replace(/"/g, '""')}"`; }

function buildFilename(result, format) {
  const slug = (result.videoId || "youtube-comments").replace(/[^a-z0-9_-]+/gi, "-").slice(0, 80);
  return `${slug || "youtube-comments"}-comments.${format}`;
}

function parseLimitInput(value) {
  const number = Number(String(value ?? "").trim());
  return Number.isFinite(number) && number > 0 ? Math.max(1, Math.round(number)) : null;
}

function titleCase(value) { return String(value ?? "").charAt(0).toUpperCase() + String(value ?? "").slice(1); }
