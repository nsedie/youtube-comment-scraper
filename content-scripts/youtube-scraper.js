(function () {
  "use strict";

  if (globalThis.__YCS_INJECTED__) return;
  globalThis.__YCS_INJECTED__ = true;

  const MAX_COMMENT_PAGES = 5000;
  const MAX_REPLY_PAGES = 5000;
  const MAX_DOM_ROUNDS = 1200;
  const state = {
    signature: location.href,
    status: "idle",
    lastResult: null,
    scrapeController: null,
    scrapePromise: null
  };

  /**
   * Detect whether the current page is a YouTube Shorts page.
   */
  function isShortsPage() {
    return /^\/shorts\//.test(location.pathname);
  }

  /**
   * On Shorts pages, comments live inside an engagement-panel overlay that
   * must be explicitly opened by clicking the comments button.  Returns the
   * engagement panel element once it is visible and populated, or null on
   * non-Shorts pages.
   */
  async function openShortsCommentsPanel(signal) {
    if (!isShortsPage()) return null;

    // Check if the panel is already expanded
    let panel = getShortsCommentsPanel();
    if (panel && panel.getAttribute("visibility") === "ENGAGEMENT_PANEL_VISIBILITY_EXPANDED") {
      return panel;
    }

    // Click the comment button on the active reel to open the panel
    const commentButton = findShortsCommentButton();

    if (commentButton) {
      commentButton.click();
      await sleep(1200, signal);
    }

    // Wait for the engagement panel to appear and expand
    panel = await waitFor(() => {
      const el = getShortsCommentsPanel();
      if (el && el.getAttribute("visibility") === "ENGAGEMENT_PANEL_VISIBILITY_EXPANDED") return el;
      return null;
    }, 15000, signal, "the Shorts comments panel to open").catch(() => null);

    if (!panel && commentButton) {
      // Retry click once
      commentButton.click();
      await sleep(1000, signal);
      panel = getShortsCommentsPanel();
    }

    return panel ?? null;
  }

  /**
   * Finds the comment button on the active YouTube Short.
   * YouTube uses multiple element structures across different versions.
   */
  function findShortsCommentButton() {
    const activeReel = document.querySelector("ytd-reel-video-renderer[is-active]");
    const roots = activeReel ? [activeReel, document] : [document];
    const selectors = [
      "#comments-button button",
      "#comments-button yt-button-shape button",
      "reel-action-bar-view-model button[aria-label*='comment' i]",
      "button[aria-label*='comment' i]",
      "#comments-button"
    ];
    for (const root of roots) {
      for (const selector of selectors) {
        for (const el of root.querySelectorAll(selector)) {
          if (isVisible(el)) return el;
        }
      }
    }
    return document.querySelector("#comments-button button, button[aria-label*='comment' i]") ?? null;
  }

  /**
   * Returns the Shorts engagement panel for comments, or null.
   */
  function getShortsCommentsPanel() {
    return document.querySelector(
      'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-comments-section"]'
    ) ?? document.querySelector(
      'ytd-engagement-panel-section-list-renderer[target-id*="comments"]'
    );
  }

  /**
   * Returns the root DOM element that contains comment threads.
   * On Shorts this is the engagement panel; on regular videos it's
   * the standard ytd-comments section.
   */
  function getCommentsRoot() {
    if (isShortsPage()) {
      return getShortsCommentsPanel() ?? document.querySelector("ytd-comments#comments");
    }
    return document.querySelector("ytd-comments#comments");
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message)
      .then((response) => sendResponse({ ok: true, ...response }))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        });
      });
    return true;
  });

  void watchNavigation();

  async function handleMessage(message) {
    refreshForNavigation();

    switch (message?.type) {
      case "YCS_PING":
        return { pong: true };

      case "YCS_GET_STATE":
        return { state: getState() };

      case "YCS_START_SCRAPE":
        return { result: await startScrape(message) };

      case "YCS_STOP_SCRAPE":
        cancelScrape();
        return {};

      default:
        return {};
    }
  }

  async function startScrape(options) {
    if (!isVideoPage()) {
      throw new Error("Open a YouTube watch, shorts, or live video page first.");
    }
    if (state.scrapePromise) return state.scrapePromise;

    const limit = normalizeLimit(options?.limit);
    const includeReplies = options?.includeReplies !== false;
    const controller = new AbortController();
    state.scrapeController = controller;
    state.status = "loading";
    state.scrapePromise = scrapeVideo({ limit, includeReplies, signal: controller.signal })
      .finally(() => {
        state.scrapeController = null;
        state.scrapePromise = null;
      });

    return state.scrapePromise;
  }

  const REPLY_CONCURRENCY = 3;

  async function scrapeVideo({ limit, includeReplies, signal }) {
    const videoId = getVideoId();
    const videoUrl = canonicalVideoUrl(videoId);
    const scrapedAt = new Date().toISOString();
    const settings = await getSettings();

    if (settings.cache) {
      const cached = await getCachedResult(videoId, includeReplies);
      if (cached?.comments?.length) {
        state.lastResult = cached;
        state.status = "ready";
        await setBadgeText(String(cached.comments.length));
        return cached;
      }
    }

    const collector = createCollector(limit, includeReplies);
    const pageData = await getPageMainData();
    const config = mergeYouTubeConfig(pageData, getYouTubeConfig());

    let videoTitle = pageData?.videoDetails?.videoId === videoId ? cleanText(pageData.videoDetails.title) : "";
    let channel = pageData?.videoDetails?.videoId === videoId ? cleanText(pageData.videoDetails.author) : "";
    let confirmedZeroComments = false;
    let commentsUnavailable = "";
    let apiPages = 0;
    let apiFailed = false;
    let apiCompleted = false;
    let apiEndpointUsed = "";

    const initialEndpoints = [];
    const seenInitialTokens = new Set();
    const queueInitialEndpoint = (ep) => {
      if (!ep?.token || seenInitialTokens.has(ep.token)) return;
      seenInitialTokens.add(ep.token);
      initialEndpoints.push({
        token: ep.token,
        apiUrl: ep.apiUrl || inferContinuationApiUrl(ep.token)
      });
    };

    if (config.apiKey && config.context) {
      sendProgress("loading", collector, "Fetching video comment metadata from YouTube API...");

      // 1. Fresh /youtubei/v1/next lookup for the exact active videoId (works on Shorts, Watch, and Live, even after SPA navigation)
      try {
        const nextRoot = await fetchInnerTube(config, "/youtubei/v1/next", { videoId }, signal);
        const meta = extractVideoMetadata(nextRoot);
        if (meta.title) videoTitle = meta.title;
        if (meta.channel) channel = meta.channel;

        const nextPanel = findCommentPanel(nextRoot);
        if (nextPanel) {
          const disabled = extractPanelDisabledMessage(nextPanel);
          if (disabled) {
            commentsUnavailable = disabled;
          } else {
            if (isPanelZeroComments(nextPanel)) confirmedZeroComments = true;
            const newestEp = findNewestSortEndpoint(nextPanel) || findNewestSortEndpoint(nextRoot);
            if (newestEp) {
              queueInitialEndpoint(newestEp);
            } else {
              for (const ep of findContinuationEndpoints(nextPanel, false)) {
                queueInitialEndpoint(ep);
              }
            }
          }
        }
      } catch (error) {
        if (error?.name === "AbortError") throw error;
      }

      // 2. For Shorts, also inspect matching ytInitialReelWatchSequenceResponse or use the reverse-engineered Shorts /browse endpoint
      if (isShortsPage() && !commentsUnavailable) {
        const reelSeq = pageData?.reelWatchSequence ?? getInitialReelWatchSequence();
        const matchingReel = findMatchingReelEntry(reelSeq, videoId);
        if (matchingReel) {
          const reelPanel = findCommentPanel(matchingReel);
          if (reelPanel) {
            const disabled = extractPanelDisabledMessage(reelPanel);
            if (disabled) commentsUnavailable = disabled;
            if (isPanelZeroComments(reelPanel)) confirmedZeroComments = true;
            const newestEp = findNewestSortEndpoint(reelPanel);
            if (newestEp) queueInitialEndpoint(newestEp);
            for (const ep of findContinuationEndpoints(reelPanel, false)) queueInitialEndpoint(ep);
          }
        }

        // Constructed reverse-engineered FEcomment_shorts_web_top_level newest-first token on /youtubei/v1/browse
        queueInitialEndpoint({
          token: buildShortsCommentsToken(videoId, 1),
          apiUrl: "/youtubei/v1/browse"
        });
      }

      // 3. Fallback to ytInitialData if still no endpoints (e.g., watch page where /next omitted panel)
      if (!initialEndpoints.length && !commentsUnavailable) {
        const initialData = pageData?.initialData ?? getInitialData();
        const initialVideoId = extractInitialVideoId(initialData);
        if (!initialVideoId || initialVideoId === videoId) {
          const commentPanel = findCommentPanel(initialData);
          const newestEp = findNewestSortEndpoint(initialData);
          if (newestEp) queueInitialEndpoint(newestEp);
          if (commentPanel) {
            if (isPanelZeroComments(commentPanel)) confirmedZeroComments = true;
            const disabled = extractPanelDisabledMessage(commentPanel);
            if (disabled) commentsUnavailable = disabled;
            for (const ep of findContinuationEndpoints(commentPanel, false)) queueInitialEndpoint(ep);
          }
        }
      }

      if (commentsUnavailable) {
        throw new Error(commentsUnavailable);
      }

      // Try initial endpoints until one returns comments (or confirms 0 comments)
      for (const initEp of initialEndpoints) {
        throwIfAborted(signal);
        try {
          const payload = await fetchInnerTube(config, initEp.apiUrl, { continuation: initEp.token }, signal);
          apiPages += 1;
          apiEndpointUsed = initEp.apiUrl;
          const disabled = extractPanelDisabledMessage(payload);
          if (disabled) {
            commentsUnavailable = disabled;
            break;
          }
          const parsed = parseCommentPayload(payload, {
            mode: "top",
            includeReplies,
            scrapedAt,
            defaultApiUrl: initEp.apiUrl
          });
          collector.addMany(parsed.comments);
          collector.addCommentTokens(parsed.commentTokens);
          if (includeReplies) collector.addReplyTokens(parsed.replyTokens);
          if (parsed.comments.length || parsed.commentTokens.length) {
            break;
          }
          // API succeeded with 0 comments and no next page
          if (!parsed.comments.length && !parsed.commentTokens.length) {
            confirmedZeroComments = true;
          }
        } catch (error) {
          if (error?.name === "AbortError") throw error;
          // Try next candidate endpoint (e.g. /browse fallback on Shorts)
        }
      }

      if (commentsUnavailable) {
        throw new Error(commentsUnavailable);
      }

      if (collector.comments.length || collector.commentQueue.length) {
        sendProgress("loading", collector, "Loading newest-first comments from YouTube...");
        try {
          // Phase 1: Paginate top-level comment pages sequentially (preserves newest-first ordering)
          while (
            collector.commentQueue.length &&
            !collector.topLimitReached() &&
            apiPages < MAX_COMMENT_PAGES
          ) {
            throwIfAborted(signal);
            const item = collector.commentQueue.shift();
            const payload = await fetchInnerTube(config, item.apiUrl, { continuation: item.token }, signal);
            const parsed = parseCommentPayload(payload, {
              mode: "top",
              includeReplies,
              scrapedAt,
              defaultApiUrl: item.apiUrl
            });
            collector.addMany(parsed.comments);
            collector.addCommentTokens(parsed.commentTokens);
            if (includeReplies) collector.addReplyTokens(parsed.replyTokens);
            apiPages += 1;

            if (apiPages % 2 === 0) {
              sendProgress(
                "loading",
                collector,
                `Loaded ${collector.comments.length.toLocaleString()} comments across ${apiPages.toLocaleString()} pages...`
              );
            }
            await sleep(50, signal);
          }

          // Phase 2: Paginate reply threads with bounded concurrency
          if (includeReplies && collector.replyQueue.length) {
            const totalReplyPagesGuard = MAX_COMMENT_PAGES + MAX_REPLY_PAGES;
            const runReplyWorker = async () => {
              while (collector.replyQueue.length && apiPages < totalReplyPagesGuard) {
                throwIfAborted(signal);
                const item = collector.replyQueue.shift();
                if (!item) break;
                const payload = await fetchInnerTube(config, item.apiUrl, { continuation: item.token }, signal);
                const parsed = parseCommentPayload(payload, {
                  mode: "reply",
                  parentCommentId: item.parentCommentId,
                  includeReplies,
                  scrapedAt,
                  defaultApiUrl: item.apiUrl
                });
                collector.addMany(parsed.comments);
                collector.addReplyTokens(parsed.replyTokens, item.parentCommentId);
                apiPages += 1;

                if (apiPages % 4 === 0) {
                  sendProgress(
                    "loading",
                    collector,
                    `Loaded ${collector.comments.length.toLocaleString()} comments (${collector.replyQueue.length.toLocaleString()} reply threads remaining)...`
                  );
                }
                await sleep(30, signal);
              }
            };

            const workerCount = Math.min(REPLY_CONCURRENCY, collector.replyQueue.length);
            await Promise.all(Array.from({ length: workerCount }, () => runReplyWorker()));
          }

          apiCompleted = true;
        } catch (error) {
          if (error?.name === "AbortError") throw error;
          apiFailed = true;
          sendProgress("loading", collector, "YouTube interrupted an API request; finishing with the rendered page...");
        }
      } else if (confirmedZeroComments && apiPages > 0) {
        apiCompleted = true;
      }
    }

    // Fallback to DOM ONLY if API did not complete cleanly or yielded 0 comments when not confirmed zero
    if (!apiCompleted && (apiFailed || (!collector.comments.length && !confirmedZeroComments))) {
      await ensureCommentsSection(signal);
      await selectNewestFirst(signal);
      await sleep(700, signal);

      const domSeed = parseDomComments(includeReplies, scrapedAt);
      collector.addMany(domSeed.comments);
      await collectFromDom(collector, signal, includeReplies);
    }

    if (!collector.comments.length) {
      const scope = getCommentsRoot() ?? document;
      const headerText = cleanText(
        scope.querySelector("ytd-comments-header-renderer")?.textContent ??
        document.querySelector("ytd-comments-header-renderer")?.textContent ?? ""
      );
      const isZero = confirmedZeroComments || /0\s+comments/i.test(headerText) || headerText === "Comments";

      if (isShortsPage()) {
        const panelTitle = cleanText(getShortsCommentsPanel()?.querySelector("#title-text, #title")?.textContent ?? "");
        if (!isZero && !/comment/i.test(panelTitle)) {
          throw new Error("YouTube did not expose comments yet. Try clicking the comments icon on the Short and re-scraping.");
        }
      } else if (!isZero) {
        throw new Error("YouTube did not expose comments yet. Wait a moment for them to load on the page and try again.");
      }
    }

    const comments = collector.finalize().map((comment) => ({
      ...comment,
      permalink: buildCommentUrl(videoUrl, comment.commentId)
    }));
    const sourceLabel = apiCompleted
      ? (apiEndpointUsed.includes("browse") ? "youtubei-browse" : "youtubei-continuation")
      : (apiPages && !apiFailed ? "youtubei-continuation" : "youtube-dom");

    const result = {
      videoId,
      videoUrl,
      videoTitle: videoTitle || getVideoTitle(),
      channel: channel || getChannelName(),
      scraperVersion: "1.0.6",
      scrapedAt,
      sort: "newest",
      includeReplies,
      pagesFetched: apiPages,
      source: sourceLabel,
      comments,
      commentCount: comments.length,
      topLevelCommentCount: comments.filter((comment) => !comment.isReply).length,
      replyCommentCount: comments.filter((comment) => comment.isReply).length
    };

    state.lastResult = result;
    state.status = "ready";
    await setBadgeText(String(result.commentCount));
    if (settings.cache) await setCachedResult(videoId, includeReplies, result);
    sendProgress("ready", collector, `Finished: ${result.commentCount.toLocaleString()} comments, newest first.`);
    return result;
  }

  function createCollector(limit, includeReplies) {
    const comments = [];
    const commentIds = new Set();
    const skippedTopLevelIds = new Set();
    const commentQueue = [];
    const replyQueue = [];
    const seenCommentTokens = new Set();
    const seenReplyTokens = new Set();
    let sequence = 0;

    return {
      comments,
      commentQueue,
      replyQueue,
      seenCommentTokens,
      seenReplyTokens,
      addMany(items) {
        for (const item of items) this.add(item);
      },
      add(item) {
        if (!item?.commentId || commentIds.has(item.commentId)) return false;
        if (item.isReply) {
          if (!includeReplies) return false;
          if (item.parentCommentId && skippedTopLevelIds.has(item.parentCommentId)) return false;
        } else if (limit != null && this.topLevelCount() >= limit) {
          skippedTopLevelIds.add(item.commentId);
          return false;
        }
        item.__sequence = sequence++;
        commentIds.add(item.commentId);
        comments.push(item);
        return true;
      },
      addCommentTokens(tokens) {
        for (const entry of tokens ?? []) {
          const token = typeof entry === "string" ? entry : entry?.token;
          const apiUrl = (typeof entry === "object" && entry?.apiUrl) || inferContinuationApiUrl(token);
          if (token && !seenCommentTokens.has(token)) {
            seenCommentTokens.add(token);
            commentQueue.push({ token, apiUrl });
          }
        }
      },
      addReplyTokens(tokens, fallbackParentId = "") {
        for (const item of tokens ?? []) {
          const token = typeof item === "string" ? item : item?.token;
          const parentCommentId =
            typeof item === "string" ? fallbackParentId : item?.parentCommentId || fallbackParentId;
          if (parentCommentId && skippedTopLevelIds.has(parentCommentId)) continue;
          const apiUrl = (typeof item === "object" && item?.apiUrl) || inferContinuationApiUrl(token);
          if (token && !seenReplyTokens.has(token)) {
            seenReplyTokens.add(token);
            replyQueue.push({ token, apiUrl, parentCommentId });
          }
        }
      },
      topLevelCount() {
        return comments.reduce((count, item) => count + (item.isReply ? 0 : 1), 0);
      },
      topLimitReached() {
        return limit != null && this.topLevelCount() >= limit;
      },
      hardStop() {
        return !includeReplies && this.topLimitReached();
      },
      hasUnresolvedReplies() {
        const repliesByParent = new Map();
        for (const item of comments) {
          if (item.isReply && item.parentCommentId) {
            repliesByParent.set(item.parentCommentId, (repliesByParent.get(item.parentCommentId) ?? 0) + 1);
          }
        }
        return comments.some((item) =>
          !item.isReply && Number(item.replyCount) > (repliesByParent.get(item.commentId) ?? 0)
        );
      },
      finalize() {
        const repliesByParent = new Map();
        for (const item of comments) {
          if (item.isReply && item.parentCommentId) {
            repliesByParent.set(item.parentCommentId, (repliesByParent.get(item.parentCommentId) ?? 0) + 1);
          }
        }
        for (const item of comments) {
          if (!item.isReply) item.replyCount = Math.max(Number(item.replyCount) || 0, repliesByParent.get(item.commentId) ?? 0);
        }
        return comments
          .sort(compareNewestFirst)
          .map(({ __sequence, ...item }) => item);
      }
    };
  }

  function parseCommentPayload(root, { mode, parentCommentId = "", includeReplies, scrapedAt, defaultApiUrl = "" }) {
    const result = { comments: [], commentTokens: [], replyTokens: [] };

    const targetParentId = parentCommentId || extractAppendReplyTargetId(root);
    result.comments.push(...parseEntityComments(root, mode, targetParentId, scrapedAt));

    if (mode === "reply") {
      walkReplyComments(root, targetParentId, result, scrapedAt);
      // Extract ALL continuation endpoints in reply pages (including buttonRenderer.command for "Show more replies")
      const nextReplyEndpoints = findContinuationEndpoints(root, null, defaultApiUrl);
      result.replyTokens = nextReplyEndpoints.map((ep) => ({
        token: ep.token,
        apiUrl: ep.apiUrl,
        parentCommentId: targetParentId
      }));
      return result;
    }

    walkTopCommentThreads(root, result, includeReplies, scrapedAt, buildEntityCommentMap(root), defaultApiUrl);
    result.commentTokens = findContinuationEndpoints(root, false, defaultApiUrl);

    if (!result.commentTokens.length) {
      const replyTokenSet = new Set(result.replyTokens.map((t) => (typeof t === "string" ? t : t.token)));
      for (const ep of findAllContinuationEndpoints(root, defaultApiUrl)) {
        if (!replyTokenSet.has(ep.token) && ep.token.length > 20) {
          result.commentTokens.push(ep);
        }
      }
    }

    if (includeReplies && !result.replyTokens.length) {
      const hasReplies = result.comments.some((c) => !c.isReply && Number(c.replyCount) > 0);
      if (hasReplies) {
        const commentTokenSet = new Set(result.commentTokens.map((t) => (typeof t === "string" ? t : t.token)));
        for (const ep of findContinuationEndpoints(root, true, defaultApiUrl)) {
          if (!commentTokenSet.has(ep.token)) {
            result.replyTokens.push({ token: ep.token, apiUrl: ep.apiUrl, parentCommentId: "" });
          }
        }
      }
    }

    return result;
  }

  function extractAppendReplyTargetId(root) {
    const endpoints = root?.onResponseReceivedEndpoints ?? [];
    for (const ep of endpoints) {
      const targetId = ep?.appendContinuationItemsAction?.targetId ?? ep?.reloadContinuationItemsCommand?.targetId ?? "";
      if (typeof targetId === "string" && targetId.startsWith("comment-replies-item-")) {
        return targetId.replace(/^comment-replies-item-/, "");
      }
    }
    return "";
  }

  function buildToolbarStateMap(root) {
    const map = new Map();
    const mutations = root?.frameworkUpdates?.entityBatchUpdate?.mutations ?? [];
    for (const mutation of mutations) {
      const stateEntity = mutation.payload?.engagementToolbarStateEntityPayload;
      if (stateEntity?.key) {
        map.set(stateEntity.key, stateEntity.likeState ?? "");
      }
    }
    return map;
  }

  function parseEntityComments(root, mode, parentCommentId, scrapedAt) {
    const comments = [];
    const mutations = root?.frameworkUpdates?.entityBatchUpdate?.mutations ?? [];
    const toolbarStateMap = buildToolbarStateMap(root);

    for (const mutation of mutations) {
      const entity = mutation.payload?.commentEntityPayload;
      if (!entity?.properties?.commentId) continue;

      const properties = entity.properties;
      const author = entity.author ?? {};
      const toolbar = entity.toolbar ?? {};
      const commentId = String(properties.commentId);
      const replyLevel = Number(properties.replyLevel ?? 0) || 0;
      const isReply = Boolean(parentCommentId) || replyLevel > 0 || (mode === "reply");
      const commentParentId = parentCommentId
        ? String(parentCommentId)
        : (isReply && commentId.includes(".") ? commentId.split(".")[0] : "");
      const publishedTime = cleanText(properties.publishedTime ?? "");
      const authorName = cleanText(author.displayName ?? properties.authorButtonA11y ?? "").replace(/^@/, "");
      const authorUrl = normalizeUrl(
        author.channelCommand?.innertubeCommand?.commandMetadata?.webCommandMetadata?.url ?? ""
      );

      const likeState = toolbarStateMap.get(properties.toolbarStateKey) ?? "";
      const rawLikes =
        likeState === "TOOLBAR_LIKE_STATE_LIKED"
          ? (cleanText(toolbar.likeCountLiked) || toolbar.likeCountA11y || 0)
          : (cleanText(toolbar.likeCountNotliked) || toolbar.likeCountA11y || 0);
      const rawReplies = cleanText(toolbar.replyCount) || toolbar.replyCountA11y || 0;

      comments.push({
        commentId,
        parentCommentId: commentParentId,
        isReply,
        author: authorName,
        authorChannelUrl: authorUrl,
        text: cleanText(properties.content?.content ?? ""),
        likes: parseCount(rawLikes),
        replyCount: parseCount(rawReplies),
        publishedTime,
        publishedAt: relativeDateToIso(publishedTime, scrapedAt),
        source: "youtubei-entity"
      });
    }
    return comments;
  }

  function walkTopCommentThreads(node, result, includeReplies, scrapedAt, entityCommentMap, defaultApiUrl = "") {
    if (!node || typeof node !== "object") return;
    if (node.commentThreadRenderer) {
      const thread = node.commentThreadRenderer;
      const renderer = thread.comment?.commentRenderer;
      const viewModel = thread.commentViewModel?.commentViewModel ?? thread.commentViewModel;
      const entityCommentId = viewModel?.commentId || entityCommentMap.get(viewModel?.commentKey) || "";
      if (renderer) {
        const top = mapCommentRenderer(renderer, "", scrapedAt);
        top.replyCount = extractReplyCount(thread, renderer);
        result.comments.push(top);
      }
      const topCommentId = renderer
        ? result.comments.at(-1)?.commentId
        : entityCommentId || extractReplyParentId(thread.replies?.commentRepliesRenderer) || extractReplyParentIdBroad(thread.replies);
      const repliesRenderer = thread.replies?.commentRepliesRenderer;
      if (topCommentId && thread.replies) {
        if (repliesRenderer) {
          if (includeReplies) walkReplyComments(repliesRenderer, topCommentId, result, scrapedAt);
          const replyEndpoints = findContinuationEndpoints({ commentRepliesRenderer: repliesRenderer }, true, defaultApiUrl);
          result.replyTokens.push(...replyEndpoints.map((ep) => ({
            token: ep.token,
            apiUrl: ep.apiUrl,
            parentCommentId: topCommentId
          })));
        } else {
          if (includeReplies) walkReplyComments(thread.replies, topCommentId, result, scrapedAt);
          const replyEndpoints = findAllContinuationEndpoints(thread.replies, defaultApiUrl);
          result.replyTokens.push(...replyEndpoints.map((ep) => ({
            token: ep.token,
            apiUrl: ep.apiUrl,
            parentCommentId: topCommentId
          })));
        }
      }
      return;
    }
    if (node.commentRenderer) {
      result.comments.push(mapCommentRenderer(node.commentRenderer, "", scrapedAt));
      return;
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === "object") {
        walkTopCommentThreads(value, result, includeReplies, scrapedAt, entityCommentMap, defaultApiUrl);
      }
    }
  }

  function buildEntityCommentMap(root) {
    const map = new Map();
    const mutations = root?.frameworkUpdates?.entityBatchUpdate?.mutations ?? [];
    for (const mutation of mutations) {
      const entity = mutation.payload?.commentEntityPayload;
      if (entity?.key && entity.properties?.commentId) map.set(entity.key, String(entity.properties.commentId));
    }
    return map;
  }

  function extractReplyParentId(replies) {
    const targetId = replies?.targetId ?? "";
    return String(targetId).replace(/^comment-replies-item-/, "");
  }

  function extractReplyParentIdBroad(node) {
    if (!node || typeof node !== "object") return "";
    for (const [key, value] of Object.entries(node)) {
      if (key === "targetId" && typeof value === "string" && value) {
        return String(value).replace(/^comment-replies-item-/, "");
      }
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === "object") {
        const found = extractReplyParentIdBroad(value);
        if (found) return found;
      }
    }
    return "";
  }

  function extractEndpointFromNode(node, defaultApiUrl = "") {
    if (!node || typeof node !== "object") return [];
    const found = [];
    const addCommand = (cmd) => {
      const token = cmd?.continuationCommand?.token;
      if (typeof token === "string" && token.length > 10) {
        const apiUrl =
          cmd?.commandMetadata?.webCommandMetadata?.apiUrl ||
          (cmd?.continuationCommand?.request === "CONTINUATION_REQUEST_TYPE_BROWSE" ? "/youtubei/v1/browse" : "") ||
          defaultApiUrl ||
          inferContinuationApiUrl(token);
        found.push({ token, apiUrl });
      }
    };

    if (node.continuationCommand?.token) addCommand(node);
    if (node.continuationEndpoint) addCommand(node.continuationEndpoint);
    if (node.button?.buttonRenderer?.command) addCommand(node.button.buttonRenderer.command);
    if (node.reloadContinuationData?.continuation) {
      found.push({
        token: node.reloadContinuationData.continuation,
        apiUrl: defaultApiUrl || inferContinuationApiUrl(node.reloadContinuationData.continuation)
      });
    }
    if (node.nextContinuationData?.continuation) {
      found.push({
        token: node.nextContinuationData.continuation,
        apiUrl: defaultApiUrl || inferContinuationApiUrl(node.nextContinuationData.continuation)
      });
    }
    return found;
  }

  function findAllContinuationEndpoints(root, defaultApiUrl = "") {
    const endpoints = [];
    const seen = new Set();
    function walk(node) {
      if (!node || typeof node !== "object") return;
      for (const ep of extractEndpointFromNode(node, defaultApiUrl)) {
        if (!seen.has(ep.token)) {
          seen.add(ep.token);
          endpoints.push(ep);
        }
      }
      if (typeof node.token === "string" && node.token.length > 20 && !seen.has(node.token)) {
        seen.add(node.token);
        endpoints.push({ token: node.token, apiUrl: defaultApiUrl || inferContinuationApiUrl(node.token) });
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === "object") walk(value);
      }
    }
    walk(root);
    return endpoints;
  }

  function findContinuationEndpoints(root, insideReplies, defaultApiUrl = "") {
    const endpoints = [];
    const seen = new Set();

    function walk(node, replyContext) {
      if (!node || typeof node !== "object") return;
      const nextReplyContext = replyContext || Boolean(node.commentRepliesRenderer);
      const matchesScope =
        insideReplies === null ? true : (insideReplies === true ? nextReplyContext : !nextReplyContext);
      if (matchesScope) {
        for (const ep of extractEndpointFromNode(node, defaultApiUrl)) {
          if (!seen.has(ep.token)) {
            seen.add(ep.token);
            endpoints.push(ep);
          }
        }
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === "object") walk(value, nextReplyContext);
      }
    }

    walk(root, false);
    return endpoints;
  }

  function walkReplyComments(node, parentCommentId, result, scrapedAt) {
    if (!node || typeof node !== "object") return;
    if (node.commentRenderer) {
      result.comments.push(mapCommentRenderer(node.commentRenderer, parentCommentId, scrapedAt));
      return;
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === "object") walkReplyComments(value, parentCommentId, result, scrapedAt);
    }
  }

  function mapCommentRenderer(renderer, parentCommentId, scrapedAt) {
    const commentId = String(renderer.commentId ?? buildFallbackId({
      author: textFrom(renderer.authorText),
      text: textFrom(renderer.contentText),
      publishedTime: textFrom(renderer.publishedTimeText)
    }));
    const publishedTime = textFrom(renderer.publishedTimeText);
    return {
      commentId,
      parentCommentId: parentCommentId ? String(parentCommentId) : "",
      isReply: Boolean(parentCommentId),
      author: textFrom(renderer.authorText),
      authorChannelUrl: getEndpointUrl(renderer.authorEndpoint),
      text: textFrom(renderer.contentText),
      likes: parseCount(textFrom(renderer.voteCount)),
      replyCount: Number(renderer.replyCount ?? 0) || 0,
      publishedTime,
      publishedAt: relativeDateToIso(publishedTime, scrapedAt),
      source: "youtubei-continuation"
    };
  }

  function extractReplyCount(thread, renderer) {
    const numeric = [renderer.replyCount, renderer.replyCountText, thread.replyCount]
      .map((value) => Number(value))
      .find((value) => Number.isFinite(value) && value > 0);
    if (numeric) return numeric;

    const candidates = [];
    collectTextValues(thread.replies?.commentRepliesRenderer, candidates);
    for (const candidate of candidates) {
      const match = candidate.match(/([\d,.]+)\s+(?:repl(?:y|ies)|responses?)/i);
      if (match) return parseCount(match[1]);
    }
    return 0;
  }

  function inferContinuationApiUrl(token) {
    if (typeof token === "string" && token.startsWith("4qmF")) {
      return "/youtubei/v1/browse";
    }
    return "/youtubei/v1/next";
  }

  function readCookieValue(name) {
    try {
      const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
      return match ? decodeURIComponent(match[1]) : "";
    } catch {
      return "";
    }
  }

  async function buildSapisidAuthHeader() {
    const sapisid =
      readCookieValue("SAPISID") ||
      readCookieValue("__Secure-3PAPISID") ||
      readCookieValue("__Secure-1PAPISID");
    if (!sapisid || !globalThis.crypto?.subtle) return "";
    const timestamp = Math.floor(Date.now() / 1000);
    const input = `${timestamp} ${sapisid} ${location.origin}`;
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(input));
    const hash = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return `SAPISIDHASH ${timestamp}_${hash}`;
  }

  async function fetchInnerTube(config, apiPath, bodyPayload, signal) {
    const normalizedPath = apiPath?.startsWith("/") ? apiPath : `/${apiPath || "youtubei/v1/next"}`;
    const endpoint = new URL(normalizedPath, location.origin);
    if (config.apiKey) endpoint.searchParams.set("key", config.apiKey);

    const context = config.context ?? {
      client: {
        clientName: "WEB",
        clientVersion: "2.20261125.00.00",
        hl: navigator.language || "en-US",
        gl: "US"
      }
    };

    const headers = {
      "content-type": "application/json",
      "x-youtube-client-name": String(config.clientName ?? "1"),
      "x-youtube-client-version": String(config.clientVersion ?? context.client?.clientVersion ?? ""),
      "x-origin": location.origin
    };
    const visitorData = config.visitorData || context.client?.visitorData;
    if (visitorData) headers["x-goog-visitor-id"] = visitorData;
    if (config.loggedIn) {
      headers["x-youtube-bootstrap-logged-in"] = "true";
      if (config.sessionIndex !== "") headers["x-goog-authuser"] = String(config.sessionIndex);
      const auth = await buildSapisidAuthHeader().catch(() => "");
      if (auth) headers.authorization = auth;
    }

    for (let attempt = 0; attempt < 4; attempt += 1) {
      throwIfAborted(signal);
      const response = await fetch(endpoint, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        signal,
        headers,
        body: JSON.stringify({ context, ...bodyPayload })
      });

      if (response.ok) return await response.json();
      if (response.status !== 429 && response.status < 500) {
        throw new Error(`YouTube comments request failed (${response.status}).`);
      }
      await sleep(700 * (attempt + 1), signal);
    }
    throw new Error("YouTube comments requests were rate limited repeatedly.");
  }

  function findScrollContainer(element) {
    let current = element;
    while (current && current !== document.body && current !== document.documentElement) {
      try {
        const style = window.getComputedStyle(current);
        const overflowY = style.overflowY;
        if (overflowY === "auto" || overflowY === "scroll") {
          return current;
        }
      } catch {}
      current = current.parentElement;
    }
    return window;
  }

  async function collectFromDom(collector, signal, includeReplies) {
    sendProgress("loading", collector, "Using the rendered comments section to finish collection...");
    const isShorts = isShortsPage();
    const scope = getCommentsRoot() ?? document;
    const commentsRoot = scope.querySelector("ytd-comments#comments") ?? scope.querySelector("ytd-comment-thread-renderer") ?? scope;
    commentsRoot?.scrollIntoView?.({ block: "start", behavior: "auto" });

    // On Shorts, comments may still be loading into the panel — wait for at
    // least one thread or view-model to appear before starting collection.
    if (isShorts && !scope.querySelector("ytd-comment-thread-renderer, ytd-comment-view-model")) {
      sendProgress("loading", collector, "Waiting for Shorts comments to render...");
      await waitFor(() => scope.querySelector("ytd-comment-thread-renderer, ytd-comment-view-model"), 15000, signal, "Shorts comment threads to render").catch(() => null);
      await sleep(500, signal);
    }

    // Shorts panels render a fixed batch; use a higher stall tolerance
    const maxStalled = isShorts ? 30 : 12;
    let stalled = 0;
    let previousDomCount = scope.querySelectorAll("ytd-comment-thread-renderer, ytd-comment-view-model").length;

    for (let round = 0; round < MAX_DOM_ROUNDS && stalled < maxStalled && !collector.topLimitReached(); round += 1) {
      throwIfAborted(signal);
      clickCommentLoaders();
      collector.addMany(parseDomComments(includeReplies, new Date().toISOString()).comments);
      
      const currentDomCount = scope.querySelectorAll("ytd-comment-thread-renderer, ytd-comment-view-model").length;
      if (currentDomCount === previousDomCount) stalled += 1;
      else {
        stalled = 0;
        previousDomCount = currentDomCount;
      }
      if (round % 5 === 0) sendProgress("loading", collector, `Rendered page progress: ${collector.comments.length.toLocaleString()} comments...`);
      
      const lastThread = scope.querySelectorAll("ytd-comment-thread-renderer, ytd-comment-view-model").item(-1);
      lastThread?.scrollIntoView?.({ block: "end", behavior: "instant" });

      const scrollContainer = isShorts
        ? (findScrollContainer(lastThread) || getShortsCommentsPanel()?.querySelector("#content") || getShortsCommentsPanel() || window)
        : window;

      if (scrollContainer === window) {
        window.scrollBy({ top: Math.max(400, window.innerHeight * 0.8), behavior: "instant" });
      } else {
        scrollContainer.scrollTop = (scrollContainer.scrollTop ?? 0) + 600;
        scrollContainer.dispatchEvent(new Event("scroll", { bubbles: true }));
      }

      await sleep(350, signal);
    }

    // Second pass: expand reply threads that haven't been loaded yet
    if (includeReplies) {
      sendProgress("loading", collector, "Expanding reply threads...");
      const threads = Array.from(scope.querySelectorAll("ytd-comment-thread-renderer"));
      for (let i = 0; i < threads.length; i += 1) {
        throwIfAborted(signal);
        const thread = threads[i];
        thread.scrollIntoView({ block: "center", behavior: "auto" });
        clickCommentLoaders();
        await sleep(200, signal);
        // Collect any newly rendered replies
        collector.addMany(parseDomComments(true, new Date().toISOString()).comments);
        if (i % 20 === 0) sendProgress("loading", collector, `Expanding replies: ${collector.comments.length.toLocaleString()} comments (thread ${i + 1}/${threads.length})...`);
      }
      // Final sweep after all reply expanders have been clicked
      await sleep(500, signal);
      clickCommentLoaders();
      await sleep(500, signal);
      collector.addMany(parseDomComments(true, new Date().toISOString()).comments);
    }
  }

  function parseDomComments(includeReplies, scrapedAt) {
    const comments = [];
    const scope = getCommentsRoot() ?? document;
    const threads = Array.from(scope.querySelectorAll("ytd-comment-thread-renderer"));
    
    for (const thread of threads) {
      const topRenderer =
        thread.querySelector("#comment ytd-comment-view-model") ??
        thread.querySelector("#comment ytd-comment-renderer") ??
        thread.querySelector("ytd-comment-view-model") ??
        thread.querySelector("ytd-comment-renderer");
      if (!topRenderer) continue;
      const top = mapDomComment(topRenderer, "", scrapedAt);
      top.replyCount = Math.max(top.replyCount, extractDomReplyCount(thread));
      comments.push(top);

      if (!includeReplies) continue;
      for (const replyRenderer of thread.querySelectorAll(
        "#replies ytd-comment-view-model, #replies ytd-comment-renderer, ytd-comment-replies-renderer ytd-comment-view-model, ytd-comment-replies-renderer ytd-comment-renderer"
      )) {
        comments.push(mapDomComment(replyRenderer, top.commentId, scrapedAt));
      }
    }

    // Fallback: If no ytd-comment-thread-renderer was found, search directly for view models
    if (!comments.length) {
      const allViewModels = Array.from(scope.querySelectorAll("ytd-comment-view-model, ytd-comment-renderer"));
      for (const vm of allViewModels) {
        comments.push(mapDomComment(vm, "", scrapedAt));
      }
    }

    return { comments };
  }

  function mapDomComment(renderer, parentCommentId, scrapedAt) {
    const authorNode =
      renderer.querySelector("#author-text") ??
      renderer.querySelector("a#author-text") ??
      renderer.querySelector("#header-author a") ??
      renderer.querySelector("a[href*='/@']");
    const textNode =
      renderer.querySelector("#content-text") ??
      renderer.querySelector("yt-formatted-string#content-text") ??
      renderer.querySelector("#expander #content-text") ??
      renderer.querySelector("#content");
    const publishedNode =
      renderer.querySelector("#published-time-text a") ??
      renderer.querySelector("#published-time-text") ??
      renderer.querySelector("a.yt-core-attributed-string__link") ??
      renderer.querySelector("[id*='published']");

    const publishedTime = cleanText(publishedNode?.textContent ?? "");
    const text = cleanText(textNode?.textContent ?? "");
    const author = cleanText(authorNode?.textContent ?? "").replace(/^@/, "");
    const commentId = getDomCommentId(renderer) || buildFallbackId({ author, text, publishedTime });

    // Likes extraction: try vote-count-middle, then aria-label on like button
    const voteNode = renderer.querySelector("#vote-count-middle, [id*='vote-count']");
    let likes = parseCount(cleanText(voteNode?.textContent ?? "0"));
    if (!likes) {
      const likeBtn =
        renderer.querySelector("#like-button button") ??
        renderer.querySelector("ytd-toggle-button-renderer#like-button button") ??
        renderer.querySelector("button[aria-label*='like' i]");
      const aria = likeBtn?.getAttribute("aria-label") ?? "";
      const match = aria.match(/([\d,.]+)\s*(?:like|other)/i);
      if (match) likes = parseCount(match[1]);
    }

    return {
      commentId: String(commentId),
      parentCommentId: parentCommentId ? String(parentCommentId) : "",
      isReply: Boolean(parentCommentId),
      author,
      authorChannelUrl: normalizeUrl(authorNode?.getAttribute("href") ?? ""),
      text,
      likes,
      replyCount: 0,
      publishedTime,
      publishedAt: relativeDateToIso(publishedTime, scrapedAt),
      source: "youtube-dom"
    };
  }

  function getDomCommentId(renderer) {
    const candidates = [
      renderer.getAttribute("comment-id"),
      renderer.getAttribute("data-comment-id"),
      renderer.getAttribute("data-id"),
      renderer.data?.commentId,
      renderer.__data?.commentId,
      renderer.data?.commentViewModel?.commentViewModel?.commentId,
      renderer.__data?.commentViewModel?.commentViewModel?.commentId,
      renderer.data?.commentKey,
      renderer.__data?.commentKey,
      renderer.commentId
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate && candidate !== "comment") return candidate;
    }

    // YouTube often uses the literal id "comment" for every rendered row.
    const elementId = renderer.getAttribute("id");
    if (elementId && !["comment", "content", "replies", "body", "main"].includes(elementId)) return elementId;

    const permalink = renderer.querySelector('a[href*="lc="]')?.getAttribute("href") ?? "";
    try {
      const lc = new URL(permalink, location.origin).searchParams.get("lc");
      if (lc) return lc;
    } catch {}

    const thread = renderer.closest?.("ytd-comment-thread-renderer");
    if (thread) {
      const threadCandidates = [
        thread.data?.commentViewModel?.commentViewModel?.commentId,
        thread.__data?.commentViewModel?.commentViewModel?.commentId,
        thread.data?.commentThreadRenderer?.commentViewModel?.commentViewModel?.commentKey
      ];
      for (const tc of threadCandidates) {
        if (typeof tc === "string" && tc) return tc;
      }
    }

    return "";
  }

  function extractDomReplyCount(thread) {
    const values = Array.from(thread.querySelectorAll("button, yt-formatted-string, #replies, ytd-comment-replies-renderer"))
      .map((node) => cleanText(node.textContent ?? ""));
    for (const value of values) {
      const match = value.match(/([\d,.]+)\s+(?:repl(?:y|ies)|responses?)/i);
      if (match) return parseCount(match[1]);
    }
    return 0;
  }

  function clickCommentLoaders() {
    const scope = getCommentsRoot() ?? document;
    const phrases = ["show more comments", "load more comments", "view more replies", "show more replies", "view replies", "more replies", "more comments"];
    const replyPattern = /\d+\s*(?:repl(?:y|ies)|responses?)/i;
    for (const element of scope.querySelectorAll("button, yt-button-shape, tp-yt-paper-button, ytd-button-renderer")) {
      const text = cleanText(element.textContent ?? "").toLowerCase();
      if ((phrases.some((phrase) => text.includes(phrase)) || replyPattern.test(text)) && isVisible(element)) element.click();
    }
    // Directly target YouTube's reply expander elements
    for (const renderer of scope.querySelectorAll("ytd-comment-replies-renderer")) {
      const expander = renderer.querySelector("#more-replies button, #more-replies yt-button-shape, [slot='more-replies'] button, ytd-continuation-item-renderer");
      if (expander && isVisible(expander)) expander.click();
      // Click the main "View N replies" button within the reply renderer
      for (const btn of renderer.querySelectorAll("button, yt-button-shape")) {
        const btnText = cleanText(btn.textContent ?? "").toLowerCase();
        if (/repl(?:y|ies)/i.test(btnText) && isVisible(btn)) { btn.click(); break; }
      }
    }
    // Trigger lazy loading continuation items
    for (const continuationItem of scope.querySelectorAll("ytd-continuation-item-renderer")) {
      continuationItem.scrollIntoView?.({ block: "end", behavior: "instant" });
      const btn = continuationItem.querySelector("button, yt-button-shape");
      if (btn && isVisible(btn)) btn.click();
    }
  }

  async function ensureCommentsSection(signal) {
    // On Shorts pages, we must first open the engagement panel overlay
    if (isShortsPage()) {
      const panel = await openShortsCommentsPanel(signal);
      if (!panel) {
        throw new Error("Could not open the Shorts comments panel. Try clicking the comments icon manually and re-scraping.");
      }

      // Wait specifically for actual comment threads to appear (not just a header).
      // Shorts panels load comments asynchronously after the panel opens.
      const root = await waitFor(() => {
        const unavailable = getCommentsUnavailableMessage();
        if (unavailable) throw new Error(unavailable);

        // Prefer actual comment threads over just the header
        const thread = panel.querySelector("ytd-comment-thread-renderer");
        if (thread) return thread;

        // Accept the header only if it explicitly shows "0 comments"
        const header = panel.querySelector("ytd-comments-header-renderer");
        if (header) {
          const headerText = cleanText(header.textContent ?? "");
          if (/0\s+comments/i.test(headerText) || headerText === "Comments") return header;
        }

        return null;
      }, 30000, signal, "comments to load inside the Shorts panel").catch(() => null);

      if (root) root.scrollIntoView({ block: "start", behavior: "auto" });
      // Extra wait for Shorts – comments render progressively
      await sleep(1500, signal);
      return;
    }

    // Regular video path
    const root = await waitFor(() => {
      const unavailable = getCommentsUnavailableMessage();
      if (unavailable) throw new Error(unavailable);
      
      const host = document.querySelector("ytd-comments#comments, ytd-engagement-panel-section-list-renderer[target-id*='comments']");
      if (host) host.scrollIntoView({ block: "start", behavior: "auto" });
      
      return document.querySelector("ytd-comment-thread-renderer, ytd-comments-header-renderer");
    }, 45000, signal, "the YouTube comments section to finish loading");
    
    if (root) root.scrollIntoView({ block: "start", behavior: "auto" });
    await sleep(500, signal);
  }

  function getCommentsUnavailableMessage() {
    const scope = getCommentsRoot() ?? document;
    const text = cleanText(scope.querySelector("ytd-message-renderer, ytd-comments #message, #comments #message, #message")?.textContent ?? "");
    if (/comments are turned off|comments? (?:have been )?disabled|restricted mode/i.test(text)) {
      return `YouTube cannot load comments for this video: ${text}`;
    }
    return "";
  }

  async function selectNewestFirst(signal) {
    const scope = getCommentsRoot() ?? document;
    const sortTimeout = isShortsPage() ? 5000 : 20000;
    const header = await waitFor(
      () => scope.querySelector("ytd-comments-header-renderer, ytd-engagement-panel-title-header-renderer"),
      sortTimeout,
      signal,
      "the comments sort control"
    ).catch(() => null);
    if (!header) return false;
    const current = cleanText(header.textContent ?? "").toLowerCase();
    if (current.includes("newest")) return true;

    const button = Array.from(
      scope.querySelectorAll(
        "ytd-engagement-panel-title-header-renderer yt-sort-filter-sub-menu-renderer button, " +
        "ytd-engagement-panel-title-header-renderer button[aria-label*='Sort' i], " +
        "ytd-comments-header-renderer button, ytd-comments-header-renderer tp-yt-paper-button, ytd-comments-header-renderer yt-button-shape"
      )
    ).find((element) => {
      const label = cleanText((element.getAttribute("aria-label") ?? "") + " " + (element.textContent ?? ""));
      return /sort|top comments|newest/i.test(label) && isVisible(element);
    });
    if (!button) return false;
    button.click();
    await sleep(300, signal);

    const newest = await waitFor(
      () => Array.from(document.querySelectorAll("tp-yt-paper-item, ytd-menu-service-item-renderer, [role='menuitem'], yt-list-item-view-model"))
        .find((element) => /newest/i.test(cleanText(element.textContent ?? "")) && isVisible(element)),
      5000,
      signal,
      "the Newest sort option"
    ).catch(() => null);
    if (!newest) return false;
    newest.click();
    await sleep(900, signal);
    return true;
  }

  function collectDomContinuationTokens() {
    const tokens = [];
    const seen = new Set();
    const addFrom = (value) => {
      const found = findTokensInObject(value);
      for (const token of found) {
        if (!seen.has(token)) {
          seen.add(token);
          tokens.push(token);
        }
      }
    };
    for (const element of (getCommentsRoot() ?? document).querySelectorAll("ytd-comments #contents ytd-continuation-item-renderer, ytd-comments ytd-continuation-item-renderer, ytd-continuation-item-renderer")) {
      addFrom(element.data);
      addFrom(element.__data);
      for (const attribute of Array.from(element.attributes)) {
        if (attribute.value.includes("continuation")) addFrom(attribute.value);
      }
    }
    return tokens;
  }

  async function getPageMainData() {
    try {
      const response = await chrome.runtime.sendMessage({ type: "YCS_GET_PAGE_DATA" });
      return response?.pageData ?? null;
    } catch {
      return null;
    }
  }

  function mergeYouTubeConfig(pageData, scriptConfig) {
    let context = pageData?.context ?? scriptConfig?.context ?? null;
    if (context && !context.client) context = { client: context };
    return {
      apiKey: pageData?.apiKey || scriptConfig?.apiKey || "",
      context,
      clientName: pageData?.clientName || scriptConfig?.clientName || "1",
      clientVersion: pageData?.clientVersion || scriptConfig?.clientVersion || context?.client?.clientVersion || "",
      visitorData: pageData?.visitorData || context?.client?.visitorData || "",
      loggedIn: Boolean(pageData?.loggedIn),
      sessionIndex: pageData?.sessionIndex ?? ""
    };
  }

  function parseJsAssignedJson(text, varName) {
    const match = text.match(new RegExp(`(?:var\\s+|window\\[["'])${varName}(?:["']\\])?\\s*=\\s*`));
    if (!match || match.index == null) return null;
    let start = match.index + match[0].length;
    while (/\s/.test(text[start] ?? "")) start += 1;
    const firstChar = text[start];
    if (firstChar === "{" || firstChar === "[") {
      const end = findBalancedJsonEnd(text, start);
      if (end >= 0) {
        try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
      }
      return null;
    }
    // YouTube Shorts embeds ytInitialReelWatchSequenceResponse as a single-quoted '\x7b\x22...' string
    if (firstChar === "'" || firstChar === '"') {
      let out = "";
      for (let i = start + 1; i < text.length; i += 1) {
        const c = text[i];
        if (c === firstChar) {
          try { return JSON.parse(out); } catch { return null; }
        }
        if (c === "\\") {
          const next = text[i + 1];
          if (next === "x") {
            out += String.fromCharCode(parseInt(text.slice(i + 2, i + 4), 16));
            i += 3;
          } else if (next === "u") {
            out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
            i += 5;
          } else if (next === "n") { out += "\n"; i += 1; }
          else if (next === "r") { out += "\r"; i += 1; }
          else if (next === "t") { out += "\t"; i += 1; }
          else { out += next; i += 1; }
        } else {
          out += c;
        }
      }
    }
    return null;
  }

  function getInitialData() {
    if (globalThis.ytInitialData && typeof globalThis.ytInitialData === "object") return globalThis.ytInitialData;
    const script = document.querySelector("script#ytInitialData");
    if (script?.textContent) {
      try { return JSON.parse(script.textContent); } catch { /* Continue with a script scan. */ }
    }
    for (const scriptNode of document.scripts) {
      const parsed = parseJsAssignedJson(scriptNode.textContent ?? "", "ytInitialData");
      if (parsed) return parsed;
    }
    return null;
  }

  function getInitialReelWatchSequence() {
    if (
      globalThis.ytInitialReelWatchSequenceResponse &&
      typeof globalThis.ytInitialReelWatchSequenceResponse === "object"
    ) {
      return globalThis.ytInitialReelWatchSequenceResponse;
    }
    for (const scriptNode of document.scripts) {
      const text = scriptNode.textContent ?? "";
      if (!text.includes("ytInitialReelWatchSequenceResponse")) continue;
      const parsed = parseJsAssignedJson(text, "ytInitialReelWatchSequenceResponse");
      if (parsed) return parsed;
    }
    return null;
  }

  function getYouTubeConfig() {
    let apiKey = "";
    let context = null;
    let clientName = "1";
    let clientVersion = "";
    for (const script of document.scripts) {
      const text = script.textContent ?? "";
      if (!apiKey) apiKey = text.match(/[\"']?INNERTUBE_API_KEY[\"']?\s*[:=]\s*[\"']([^\"']+)/)?.[1] ?? "";
      if (!context) context = extractJsonValue(text, "INNERTUBE_CONTEXT");
      const name = text.match(/[\"']?INNERTUBE_CLIENT_NAME[\"']?\s*[:=]\s*[\"']([^\"']+)/)?.[1];
      const version = text.match(/[\"']?INNERTUBE_CLIENT_VERSION[\"']?\s*[:=]\s*[\"']([^\"']+)/)?.[1];
      if (name) clientName = name;
      if (version) clientVersion = version;
    }
    if (context && !context.client) context = { client: context };
    return { apiKey, context, clientName, clientVersion };
  }

  function encodeProtoVarint(value) {
    const bytes = [];
    let v = value >>> 0;
    while (v >= 0x80) {
      bytes.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    bytes.push(v);
    return bytes;
  }

  function bytesToBase64(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  /**
   * Constructs a YouTube Shorts /youtubei/v1/browse comments continuation token
   * directly from the 11-char videoId (sortMode: 0 = Top, 1 = Newest).
   */
  function buildShortsCommentsToken(videoId, sortMode = 1) {
    const encoder = new TextEncoder();
    const vidBytes = encoder.encode(String(videoId ?? ""));
    const panelBytes = encoder.encode("shorts-engagement-panel-comments-section");
    const browseIdBytes = encoder.encode("FEcomment_shorts_web_top_level");

    const innerSub = [
      0x22, ...encodeProtoVarint(vidBytes.length), ...vidBytes,
      0x30, sortMode & 0xff, 0x78, 0x02, 0xc8, 0x01, 0x00
    ];
    const field53Payload = [
      0x22, ...encodeProtoVarint(innerSub.length), ...innerSub,
      0x30, 0x01, 0x42, ...encodeProtoVarint(panelBytes.length), ...panelBytes
    ];
    const innerProto = [
      0xaa, 0x03, ...encodeProtoVarint(field53Payload.length), ...field53Payload
    ];
    const innerB64Bytes = encoder.encode(bytesToBase64(innerProto));
    const outerBody = [
      0x12, ...encodeProtoVarint(browseIdBytes.length), ...browseIdBytes,
      0x1a, ...encodeProtoVarint(innerB64Bytes.length), ...innerB64Bytes
    ];
    const outerProto = [
      0xe2, 0xa9, 0x85, 0xb2, 0x02, ...encodeProtoVarint(outerBody.length), ...outerBody
    ];
    return bytesToBase64(outerProto).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function extractJsonValue(text, key) {
    const marker = `"${key}"`;
    const markerIndex = text.indexOf(marker);
    if (markerIndex < 0) return null;
    const colon = text.indexOf(":", markerIndex + marker.length);
    if (colon < 0) return null;
    let start = colon + 1;
    while (/\s/.test(text[start] ?? "")) start += 1;
    if (text[start] !== "{" && text[start] !== "[") return null;
    const end = findBalancedJsonEnd(text, start);
    if (end < 0) return null;
    try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  }

  function findBalancedJsonEnd(text, start) {
    const open = text[start];
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const character = text[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') quoted = false;
        continue;
      }
      if (character === '"') quoted = true;
      else if (character === open) depth += 1;
      else if (character === close && --depth === 0) return index;
    }
    return -1;
  }

  function isCommentsPanelRenderer(renderer) {
    if (!renderer || typeof renderer !== "object") return false;
    const panelId = renderer.panelIdentifier ?? "";
    const targetId = renderer.targetId ?? "";
    const tag = renderer.identifier?.tag ?? "";
    return (
      panelId === "engagement-panel-comments-section" ||
      panelId === "shorts-engagement-panel-comments-section" ||
      targetId === "engagement-panel-comments-section" ||
      targetId === "shorts-engagement-panel-comments-section" ||
      tag === "shorts-comments-panel" ||
      panelId.includes("comments") ||
      targetId.includes("comments")
    );
  }

  function findCommentPanel(root) {
    if (!root || typeof root !== "object") return null;

    const panels = root.engagementPanels ?? [];
    for (const panel of panels) {
      const renderer = panel.engagementPanelSectionListRenderer;
      if (isCommentsPanelRenderer(renderer)) {
        return renderer;
      }
    }

    const panel = root.engagementPanelSectionListRenderer;
    if (isCommentsPanelRenderer(panel)) {
      return panel;
    }
    if (root.commentSectionRenderer) return root.commentSectionRenderer;
    for (const value of Object.values(root)) {
      const found = findCommentPanel(value);
      if (found) return found;
    }
    return null;
  }

  function findNewestSortEndpoint(root) {
    const menuContainer = findFirstObjectByPredicate(root, (value) =>
      Boolean(value?.sortFilterSubMenuRenderer?.subMenuItems)
    );
    const items = menuContainer?.sortFilterSubMenuRenderer?.subMenuItems ?? [];
    const newest = items.find((item) => /newest/i.test(textFrom(item.title)));
    const token = newest?.serviceEndpoint?.continuationCommand?.token ?? "";
    if (!token) return null;
    const apiUrl =
      newest?.serviceEndpoint?.commandMetadata?.webCommandMetadata?.apiUrl ||
      (newest?.serviceEndpoint?.continuationCommand?.request === "CONTINUATION_REQUEST_TYPE_BROWSE"
        ? "/youtubei/v1/browse"
        : "") ||
      inferContinuationApiUrl(token);
    return { token, apiUrl };
  }

  function findMatchingReelEntry(reelSeq, videoId) {
    if (!reelSeq || !videoId) return null;
    for (const entry of reelSeq.entries ?? []) {
      const rwe = entry?.command?.reelWatchEndpoint;
      if (rwe?.videoId === videoId) {
        return rwe?.unserializedPrefetchData?.reelItemWatchResponse ?? entry;
      }
    }
    return null;
  }

  function extractInitialVideoId(initialData) {
    return (
      initialData?.currentVideoEndpoint?.watchEndpoint?.videoId ??
      initialData?.playerOverlays?.playerOverlayRenderer?.videoDetails?.playerOverlayVideoDetailsRenderer?.videoId ??
      ""
    );
  }

  function extractVideoMetadata(nextRoot) {
    const results = nextRoot?.contents?.twoColumnWatchNextResults?.results?.results?.contents ?? [];
    let title = "";
    let channel = "";
    for (const item of results) {
      if (item.videoPrimaryInfoRenderer?.title && !title) {
        title = textFrom(item.videoPrimaryInfoRenderer.title);
      }
      const owner = item.videoSecondaryInfoRenderer?.owner?.videoOwnerRenderer;
      if (owner?.title && !channel) {
        channel = textFrom(owner.title);
      }
    }
    if (!title) {
      const microTitle = textFrom(nextRoot?.microformat?.playerMicroformatRenderer?.title);
      if (microTitle) title = microTitle;
    }
    if (!channel) {
      const microOwner = cleanText(nextRoot?.microformat?.playerMicroformatRenderer?.ownerChannelName ?? "");
      if (microOwner) channel = microOwner;
    }
    return { title, channel };
  }

  function extractPanelDisabledMessage(node) {
    const msg = findFirstObjectByPredicate(node, (value) => Boolean(value?.messageRenderer));
    const text = textFrom(msg?.messageRenderer?.text ?? msg?.messageRenderer?.subtext ?? "");
    if (/comments are turned off|comments? (?:have been )?disabled|restricted mode/i.test(text)) {
      return `YouTube cannot load comments for this video: ${text}`;
    }
    return "";
  }

  function isPanelZeroComments(panel) {
    const info = textFrom(panel?.header?.engagementPanelTitleHeaderRenderer?.contextualInfo);
    if (info === "0") return true;
    const countText = textFrom(findFirstObject(panel, "countText"));
    return /^0\b/.test(countText);
  }

  function findFirstObject(root, key) {
    if (!root || typeof root !== "object") return null;
    if (Object.prototype.hasOwnProperty.call(root, key) && root[key] !== undefined) return root[key];
    for (const value of Object.values(root)) {
      if (value && typeof value === "object") {
        const found = findFirstObject(value, key);
        if (found) return found;
      }
    }
    return null;
  }

  function findFirstObjectByPredicate(root, predicate) {
    if (!root || typeof root !== "object") return null;
    if (predicate(root)) return root;
    for (const value of Object.values(root)) {
      const found = findFirstObjectByPredicate(value, predicate);
      if (found) return found;
    }
    return null;
  }

  function findTokensInObject(root) {
    const tokens = [];
    const seen = new Set();
    function walk(value) {
      if (!value) return;
      if (typeof value === "string") {
        const match = value.match(/(?:continuation(?:Command|Endpoint)?[^\"]*token[\"']?\s*[:=]\s*[\"'])([^\"']+)/i);
        if (match && !seen.has(match[1])) {
          seen.add(match[1]);
          tokens.push(match[1]);
        }
        return;
      }
      if (typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (/token|continuation/i.test(key) && typeof child === "string" && child.length > 10 && !seen.has(child)) {
          seen.add(child);
          tokens.push(child);
        }
        walk(child);
      }
    }
    walk(root);
    return tokens;
  }

  function textFrom(value) {
    if (value == null) return "";
    if (typeof value === "string") return cleanText(value);
    if (Array.isArray(value)) return cleanText(value.map(textFrom).join(""));
    if (typeof value === "object") {
      if (typeof value.simpleText === "string") return cleanText(value.simpleText);
      if (Array.isArray(value.runs)) return cleanText(value.runs.map((run) => run.text ?? "").join(""));
      if (value.text) return textFrom(value.text);
    }
    return "";
  }

  function collectTextValues(value, output) {
    if (!value) return;
    const text = textFrom(value);
    if (text) output.push(text);
    if (typeof value !== "object") return;
    for (const child of Object.values(value)) collectTextValues(child, output);
  }

  function getEndpointUrl(endpoint) {
    const path = endpoint?.commandMetadata?.webCommandMetadata?.url ?? endpoint?.url ?? "";
    return normalizeUrl(path);
  }

  function parseCount(value) {
    const text = cleanText(String(value ?? "")).toUpperCase().replace(/,/g, "");
    const match = text.match(/([\d.]+)\s*([KMB])?/);
    if (!match) return 0;
    const number = Number(match[1]);
    if (!Number.isFinite(number)) return 0;
    return Math.round(number * ({ K: 1000, M: 1000000, B: 1000000000 }[match[2]] ?? 1));
  }

  function relativeDateToIso(value, reference) {
    const text = cleanText(value).toLowerCase();
    const now = new Date(reference || Date.now()).getTime();
    if (!text) return "";
    if (/just now|now|second ago|seconds ago/.test(text)) return new Date(now).toISOString();
    const match = text.match(/([\d,.]+)\s*(second|minute|hour|day|week|month|year)s?/);
    if (match) {
      const amount = Number(match[1].replace(/,/g, ""));
      const multipliers = { second: 1000, minute: 60000, hour: 3600000, day: 86400000, week: 604800000, month: 2592000000, year: 31536000000 };
      return new Date(now - amount * (multipliers[match[2]] ?? 0)).toISOString();
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? "" : new Date(parsed).toISOString();
  }

  function compareNewestFirst(a, b) {
    const aTime = Date.parse(a.publishedAt || "");
    const bTime = Date.parse(b.publishedAt || "");
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return bTime - aTime;
    if (Number.isFinite(aTime) && !Number.isFinite(bTime)) return -1;
    if (!Number.isFinite(aTime) && Number.isFinite(bTime)) return 1;
    return (a.__sequence ?? 0) - (b.__sequence ?? 0);
  }

  let fallbackSequence = 0;
  function buildFallbackId({ author, text, publishedTime }) {
    if (author || text || publishedTime) {
      const input = `${author}\u0000${publishedTime}\u0000${text}`;
      let hash = 2166136261;
      for (let index = 0; index < input.length; index += 1) {
        hash ^= input.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
      }
      return `fallback-${(hash >>> 0).toString(16)}`;
    }
    return `fallback-auto-${++fallbackSequence}`;
  }

  function getVideoId() {
    const url = new URL(location.href);
    if (url.pathname === "/watch") return url.searchParams.get("v") ?? "";
    const match = url.pathname.match(/^\/(?:shorts|live)\/([^/?]+)/);
    return match?.[1] ?? "";
  }

  function canonicalVideoUrl(videoId) { return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`; }
  function buildCommentUrl(videoUrl, commentId) {
    const url = new URL(videoUrl);
    url.searchParams.set("lc", String(commentId ?? ""));
    return url.href;
  }
  function isVideoPage() { return location.hostname.endsWith("youtube.com") && Boolean(getVideoId()); }
  function getVideoTitle() {
    if (isShortsPage()) {
      const shortsTitle = cleanText(
        document.querySelector(
          "yt-shorts-video-title-view-model, h2.ytShortsVideoTitleViewModelShortsVideoTitle, ytd-reel-player-header-renderer h2"
        )?.textContent ?? ""
      );
      if (shortsTitle) return shortsTitle;
    }
    return cleanText(document.title.replace(/\s*-\s*YouTube\s*$/i, ""));
  }
  function getChannelName() {
    if (isShortsPage()) {
      const shortsChannel = cleanText(
        document.querySelector(
          "yt-reel-channel-bar-view-model a, ytd-reel-player-header-renderer #channel-name a"
        )?.textContent ?? ""
      );
      if (shortsChannel) return shortsChannel;
    }
    return cleanText(document.querySelector("ytd-video-owner-renderer #channel-name a, ytd-channel-name a")?.textContent ?? "");
  }
  function normalizeUrl(value) { return value ? new URL(value, location.origin).href : ""; }
  function cleanText(value) { return String(value ?? "").replace(/\s+/g, " ").trim(); }
  function isVisible(element) { return Boolean(element && element.offsetParent !== null); }
  function normalizeLimit(value) { return Number.isFinite(value) && value > 0 ? Math.max(1, Math.round(value)) : null; }

  async function getSettings() {
    const response = await chrome.runtime.sendMessage({ type: "YCS_GET_SETTINGS" });
    return response?.settings ?? { cache: false, includeReplies: true, autoClear: 200 };
  }

  async function getCachedResult(videoId, includeReplies) {
    const response = await chrome.runtime.sendMessage({ type: "YCS_CACHE_GET", videoId });
    const entry = response?.entry;
    return entry?.includeReplies === includeReplies ? entry : null;
  }

  async function setCachedResult(videoId, includeReplies, result) {
    await chrome.runtime.sendMessage({ type: "YCS_CACHE_SET", videoId, payload: result, includeReplies });
  }

  async function setBadgeText(text) {
    await chrome.runtime.sendMessage({ type: "YCS_SET_BADGE", text }).catch(() => {});
  }

  function sendProgress(status, collector, message) {
    chrome.runtime.sendMessage({
      type: "YCS_PROGRESS",
      progress: {
        status,
        message,
        comments: collector.comments.length,
        topLevel: collector.topLevelCount(),
        replies: collector.comments.filter((comment) => comment.isReply).length
      }
    }).catch(() => {});
  }

  function getState() {
    return {
      isVideoPage: isVideoPage(),
      videoId: getVideoId(),
      title: getVideoTitle(),
      status: state.status,
      lastResult: state.lastResult
    };
  }

  function refreshForNavigation() {
    if (state.signature === location.href) return;
    cancelScrape();
    state.signature = location.href;
    state.status = "idle";
    state.lastResult = null;
  }

  async function watchNavigation() {
    while (true) {
      await sleep(1000);
      refreshForNavigation();
    }
  }

  function cancelScrape() {
    if (state.scrapeController) state.scrapeController.abort();
    state.scrapeController = null;
    state.scrapePromise = null;
    state.status = "idle";
  }

  function throwIfAborted(signal) {
    if (signal?.aborted) throw new DOMException("Scrape aborted.", "AbortError");
  }

  function sleep(milliseconds, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, milliseconds);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException("Scrape aborted.", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function waitFor(predicate, timeout, signal, description) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      throwIfAborted(signal);
      const value = predicate();
      if (value) return value;
      await sleep(250, signal);
    }
    throw new Error(`Timed out while waiting for ${description}.`);
  }
})();
