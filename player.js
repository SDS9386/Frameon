(() => {
  if (globalThis.broadcastPlayer) return;
  const platform = Object.values(globalThis.broadcastPlatforms).find(p => p.hosts.includes(location.hostname));
  if (!platform) return;
  const lifetime = new AbortController();
  let active = false;
  let selection = null;
  let pendingNavigation = null;
  const pendingShadowHosts = new Set();
  let shadowTimer;
  let discovery = null;
  let needsDiscovery = true;
  const promoted = new Set();
  let timer;
  let refreshPending = false;
  const dirtyStyles = new Set();
  let url;
  let panel;
  let label;
  const observers = new Map();
  const frameListeners = new Set();
  const attributeFilter = ["controls", "src", "hidden", "id", "class", "style", "popover", "data-video-id", "data-content-id", "video-id"];
  const treeOptions = {subtree: true, childList: true};
  const discoveryOptions = {...treeOptions, attributes: true, attributeFilter};
  const playerAttributes = new MutationObserver(onChanges);
  const waitingSizes = new ResizeObserver(entries => {
    if (!active) return;
    const best = discovery?.best;
    if (entries.some(({target}) => {
      const collapsed = isCollapsed(target);
      return best ? collapsed && (best.media === target || best.enclosing.includes(target)) : !collapsed;
    })) discoverSoon();
  });
  const waitingPopovers = new MutationObserver(changes => {
    if (changes.some(change => !change.target.hasAttribute("popover"))) discoverSoon();
  });
  let attributeTargets = new Set();
  let searching = true;
  function handleEscape(event) {
    if (!active || event.key !== "Escape" || document.fullscreenElement ||
        event.target?.ownerDocument?.fullscreenElement) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    exitView();
  }

  function detachRoot(root, observer) {
    observer.disconnect();
    root.removeEventListener("slotchange", onSlotChange);
    root.removeEventListener("pointermove", trackPointer, true);
    root.removeEventListener("pointerout", leaveDocument, true);
    root.removeEventListener("loadedmetadata", onMetadata, true);
    if (root.nodeType === Node.DOCUMENT_NODE && root !== document) {
      root.removeEventListener("keydown", handleEscape, true);
      root.removeEventListener("click", handlePopupClick, true);
    }
  }
  const applied = new Map();

  function matchesPlatformFrame(el) {
    const raw = el.getAttribute("src");
    if (!raw) return false;
    try {
      const u = new URL(raw, el.ownerDocument.baseURI);
      return (u.protocol === "http:" || u.protocol === "https:") && platform.matchFrame(u);
    } catch { return false; }
  }

  function isCollapsed(el) {
    const rect = el.getBoundingClientRect();
    return !rect.width || !rect.height;
  }
  function isVisible(el) {
    return el.ownerDocument.defaultView?.getComputedStyle(el).visibility === "visible";
  }
  function isOpaque(media) {
    for (let el = media; el; el = composedParent(el)) {
      if (el.nodeType === Node.ELEMENT_NODE && el.ownerDocument.defaultView?.getComputedStyle(el).opacity === "0") return false;
    }
    return true;
  }

  function scan() {
    const roots = new Set();
    const frames = new Set();
    const candidates = [];
    const hiddenPopovers = new Set();
    const hiddenSizes = new Set();
    const hiddenVisibility = new Set();
    function visit(root, enclosing) {
      if (!root || roots.has(root)) return;
      roots.add(root);
      if (root.host) cleanShadowCopies(root);
      for (const el of root.querySelectorAll("*")) {
        if (el === panel) continue;
        if (el.shadowRoot) visit(el.shadowRoot, enclosing);
        if (el.localName === "iframe") {
          frames.add(el);
          let doc;
          try { doc = el.contentDocument; } catch {}
          if (doc) visit(doc, [...enclosing, el]);
          if (matchesPlatformFrame(el)) add(el, el, enclosing, 0);
        }
        if (el.localName !== "video") continue;
        let player;
        for (const selector of platform.players) {
          for (let node = el; node; node = parent(node)) {
            if (node.matches(selector)) { player = node; break; }
          }
          if (player) break;
        }
        if (!player) player = platform.findPlayer?.(el);
        if (!player && el.controls) player = el;
        if (player) add(el, player, enclosing, !el.paused ? 3 : 2);
      }
    }
    function add(media, player, enclosing, priority) {
      const rect = media.getBoundingClientRect();
      const hiddenFrames = enclosing.filter(isCollapsed);
      const visible = isVisible(media) && isVisible(player) && enclosing.every(isVisible);
      if (rect.width && rect.height && !hiddenFrames.length && visible) {
        candidates.push({media, player, enclosing, priority, opaque: isOpaque(media), area: rect.width * rect.height});
      } else if (!selection || matchesSelection({media, player, enclosing})) {
        if (!visible) {
          for (let node = media; node; node = composedParent(node)) hiddenVisibility.add(node);
        }
        if (!rect.width || !rect.height) hiddenSizes.add(media);
        for (const frame of hiddenFrames) hiddenSizes.add(frame);
        for (let node = media; node; node = composedParent(node)) {
          if (node.hasAttribute?.("popover")) hiddenPopovers.add(node);
        }
      }
    }
    if (platform && platform.route.test(location.pathname)) visit(document, []);
    roots.add(document);
    candidates.sort((a, b) => b.opaque - a.opaque || b.priority - a.priority || b.area - a.area);
    const best = candidates[0];
    return {roots, frames, candidates, best, hiddenPopovers, hiddenSizes, hiddenVisibility};
  }

  function identity({player, media}) {
    const mediaId = media.getAttribute("data-video-id") || media.getAttribute("data-content-id");
    const contentId = mediaId || player.getAttribute("data-video-id") || player.getAttribute("data-content-id") ||
      platform.contentId?.(player, media) || null;
    // A media URL is used only for equality in this document. Never fetch or persist it.
    const stream = media.srcObject;
    const source = stream ? null : media.currentSrc || media.src;
    return {contentId, mediaId, stream, source};
  }

  function remember(best, candidates) {
    const container = best.player.parentNode;
    const key = identity(best);
    if (selection && !key.contentId) key.contentId = selection.key.contentId;
    return {
      best, key, container, mediaPath: domPosition(best.media),
      slot: Array.prototype.indexOf.call(container.children, best.player),
      containerPath: domPosition(container), documentURL: best.player.ownerDocument.URL,
      otherPlayers: new WeakSet(candidates.filter(c => c.player !== best.player).map(c => c.player))
    };
  }

  function domPosition(node) {
    const steps = [];
    while (node && node.nodeType !== Node.DOCUMENT_NODE) {
      if (node.nodeType === Node.DOCUMENT_FRAGMENT_NODE && node.host) {
        steps.push("shadow");
        node = node.host;
      } else {
        const siblings = node.parentNode?.children;
        if (!siblings) return null;
        steps.push(node.localName + ":" + Array.prototype.indexOf.call(siblings, node));
        node = node.parentNode;
      }
    }
    return steps.join("/");
  }

  function sameContainer(candidate) {
    const container = candidate.player.parentNode;
    if (container === selection.container) return true;
    const old = selection.best;
    if (old.player.ownerDocument === candidate.player.ownerDocument && selection.container.isConnected) return false;
    return old.enclosing.length === candidate.enclosing.length &&
      old.enclosing.every((frame, index) => frame === candidate.enclosing[index]) &&
      (candidate.player.ownerDocument === old.player.ownerDocument ||
       candidate.player.ownerDocument.URL === selection.documentURL) &&
      selection.containerPath !== null && domPosition(container) === selection.containerPath;
  }

  function sameVideo(candidate) {
    const old = selection.key;
    const next = identity(candidate);
    if (old.contentId && next.contentId && old.contentId !== next.contentId) return false;
    const sameId = old.contentId && old.contentId === next.contentId;
    const youtube = platform === globalThis.broadcastPlatforms.youtube;
    if (sameId && !youtube) return true;
    // An embedded player can navigate to a different broadcast in the same frame.
    if (candidate.media.localName === "iframe") return !!old.source && old.source === next.source;
    // Quality controls may change the source of the exact same video element.
    // A replacement player/media pair must still pass an identity check.
    if (candidate.media === selection.best.media && candidate.player === selection.best.player &&
        (youtube || old.stream === next.stream)) return true;
    if (old.stream || next.stream) {
      if (old.stream === next.stream) return true;
      // A player can wrap the same video tracks in a new MediaStream.
      const oldTracks = old.stream?.getVideoTracks?.();
      const nextTracks = next.stream?.getVideoTracks?.();
      return !!oldTracks?.length && oldTracks.length === nextTracks?.length &&
        oldTracks.every(track => nextTracks.includes(track));
    }
    if (sameId) {
      // YouTube's watch ID belongs to the entire player, including ads.
      if (old.mediaId && old.mediaId === next.mediaId) return true;
      if (old.source || next.source) return !!old.source && old.source === next.source;
      return candidate.media === selection.best.media || domPosition(candidate.media) === selection.mediaPath;
    }
    if (old.source && next.source) return old.source === next.source;
    return candidate.media === selection.best.media;
  }

  function onMetadata(event) {
    if (!active) return;
    if (pendingNavigation && (discovery?.best?.media === event.target || !discovery?.best)) return discoverSoon();
    if (!selection) return;
    if (selection.best.media === event.target) {
      const next = identity(selection.best);
      const previous = selection.key;
      if ((previous.contentId || previous.stream || previous.source) && !sameVideo(selection.best)) return discoverSoon();
      next.contentId ||= previous.contentId;
      selection.key = next;
    } else {
      const best = discovery?.best;
      if (!best || (withinPlayer(event.target, best.player) &&
          [best.media, best.player, ...best.enclosing].some(el => isCollapsed(el) || !isVisible(el)))) discoverSoon();
    }
  }

  function navigationKey(u) {
    if (platform.navigationKey) return platform.navigationKey(u);
    const params = new URLSearchParams(u.search);
    for (const key of [...params.keys()]) if (/^(?:t|time|start|utm_.*)$/i.test(key)) params.delete(key);
    params.sort();
    return u.pathname + "?" + params;
  }

  // A history update may precede the new DOM or metadata by several frames.
  // Keep displaying the old target without committing it as the new selection.
  function navigationTarget(result) {
    const {previous, expectedId} = pendingNavigation;
    const candidate = result.candidates.find(c => !previous.otherPlayers.has(c.player) ||
      (expectedId && identity(c).contentId === expectedId));
    if (!candidate) return null;
    const next = identity(candidate);
    const old = previous.key;
    const stale = next.contentId && old.contentId ? next.contentId === old.contentId
      : candidate.media === previous.best.media && candidate.player === previous.best.player &&
        next.source === old.source && next.stream === old.stream;
    if (!stale) pendingNavigation = null;
    return candidate;
  }

  function chooseTarget(result) {
    if (pendingNavigation) return navigationTarget(result);
    if (!selection) return result.best;
    const old = selection.best;
    const exact = result.candidates.find(c => c.player === old.player && c.media === old.media);
    if (exact && sameVideo(exact)) return exact;
    const matches = result.candidates.filter(matchesSelection);
    if (matches.length !== 1) return null;
    const next = matches[0];
    return next.player === old.player || next.player.parentNode.children[selection.slot] === next.player ? next : null;
  }

  function matchesSelection(candidate) {
    return !selection.otherPlayers.has(candidate.player) && sameVideo(candidate) &&
      (candidate.player === selection.best.player || sameContainer(candidate));
  }

  function targetConnected(best) {
    if (!best?.player.isConnected || !best.media.isConnected) return false;
    let doc = document;
    for (const frame of best.enclosing) {
      if (!frame.isConnected || frame.ownerDocument !== doc) return false;
      doc = frame.contentDocument;
    }
    if (best.player.ownerDocument !== doc) return false;
    for (let el = best.media; el; el = parent(el)) if (el === best.player) return true;
    return false;
  }

  function parent(el) {
    return el.assignedSlot || el.parentElement || el.getRootNode().host;
  }

  function composedParent(node) {
    return node.assignedSlot || node.parentNode || node.host ||
      (node !== document && node.nodeType === Node.DOCUMENT_NODE ? node.defaultView?.frameElement : null);
  }

  function withinPlayer(node, player) {
    for (; node; node = composedParent(node)) if (node === player) return true;
    return false;
  }

  function watchScope(result, best) {
    if (!best) return {roots: result.roots, frames: result.frames, best, hiddenPopovers: result.hiddenPopovers,
      hiddenSizes: result.hiddenSizes, hiddenVisibility: result.hiddenVisibility};
    const path = new Set();
    for (let node = best.media; node; node = composedParent(node)) path.add(node);
    const relevant = node => path.has(node) || withinPlayer(node, best.player);
    return {path, roots: new Set([...result.roots].filter(relevant)),
      frames: new Set([...result.frames].filter(relevant)), best};
  }

  const fill = {width: "100%", height: "100%", "max-width": "none", "max-height": "none",
    "min-width": "0", "min-height": "0", "box-sizing": "border-box", margin: "0", padding: "0", border: "0"};
  // Save and restore individual declarations, including per-side values/priorities
  // when the site sets only margin-left, one border, or one overflow axis.
  function longhands(values) {
    const css = document.createElement("div").style;
    for (const [name, value] of Object.entries(values)) css.setProperty(name, value);
    return Object.fromEntries(Array.from(css, name => [name, css.getPropertyValue(name)]));
  }
  const stage = longhands({...fill, position: "fixed", inset: "0", "z-index": "2147483646",
    background: "black", display: "block", overflow: "hidden", transform: "none"});
  const wrapper = longhands(fill);
  const surface = longhands({...fill, inset: "0"});
  const video = longhands({...fill, inset: "0", "object-fit": "contain", transform: "none"});
  const rootStyle = longhands({overflow: "hidden"});
  // Sites sometimes clone a styled player while replacing it. A stamp lets us
  // remove only this view's copied attributes/styles before testing visibility.
  const stamp = "data-broadcast-layout-" + crypto.getRandomValues(new Uint32Array(1))[0].toString(36);
  const originals = new Map();
  const tokens = new WeakMap();
  const released = new Map();
  let nextStamp = 0;
  function restoreProperty(el, name, old) {
    if (el.style.getPropertyValue(name) === old.written && el.style.getPropertyPriority(name) === "important") {
      el.style.setProperty(name, old.value, old.priority);
    }
  }
  function cleanCopy(el) {
    const token = el.getAttribute(stamp);
    const original = originals.get(token);
    if (el === original) return;
    const snapshot = released.get(token);
    const props = applied.get(original) || snapshot?.props;
    if (!props) return;
    for (const [name, old] of props) restoreProperty(el, name, old);
    if ((promoted.has(original) || snapshot?.wasPromoted) && el.getAttribute("popover") === "manual") el.removeAttribute("popover");
    el.removeAttribute(stamp);
  }
  function cleanShadowCopies(root) {
    if (!observers.has(root)) {
      for (const el of root.querySelectorAll("[" + stamp + "]")) cleanCopy(el);
    }
  }
  // A manual popover paints the existing node above clipping and stacking ancestors.
  function onPlayerToggle(event) {
    if (event.newState === "closed" && promoted.has(event.target)) schedule();
  }
  function openPopover(el) {
    el.showPopover();
    if (!el.isConnected || !el.matches(":popover-open")) throw new Error("사이트가 팝오버 열기를 차단했습니다.");
  }
  function promote(el) {
    if (promoted.has(el)) {
      if (!el.hasAttribute("popover")) el.setAttribute("popover", "manual");
      if (el.getAttribute("popover") !== "manual") throw new Error("사이트가 팝오버를 사용하고 있습니다.");
      if (!el.matches(":popover-open")) {
        try { openPopover(el); }
        catch (error) { release(el); throw error; }
      }
      return;
    }
    if (el.hasAttribute("popover")) throw new Error("사이트가 이미 이 요소를 팝오버로 사용하고 있습니다.");
    el.setAttribute("popover", "manual");
    try { openPopover(el); }
    catch (error) { el.removeAttribute("popover"); throw error; }
    promoted.add(el);
    el.addEventListener("toggle", onPlayerToggle);
  }

  function release(el) {
    // Removing the attribute closes a popover, including one in an old frame
    // document where calling hidePopover() would throw InvalidStateError.
    el.removeEventListener("toggle", onPlayerToggle);
    if (el.getAttribute("popover") === "manual") el.removeAttribute("popover");
    promoted.delete(el);
  }

  function layout(best) {
    const previousTargets = new Set(promoted);
    const desired = new Map();
    function style(el, values) {
      desired.set(el, Object.assign(desired.get(el) || {}, values));
    }
    const targets = best ? [...best.enclosing, best.player] : [];
    for (const el of promoted) if (!targets.includes(el)) release(el);
    for (const target of targets) {
      promote(target);
      style(target, stage);
      style(target.ownerDocument.documentElement, rootStyle);
    }
    if (best) {
      if (best.media.localName === "video") {
        for (let node = parent(best.media); node && best.player !== best.media && node !== best.player; node = parent(node)) {
          style(node, node.matches(platform.surfaces.join(",")) ? surface : wrapper);
        }
        style(best.media, video);
      }
    }
    // Preserve property priorities and any later inline changes made by the site.
    const now = performance.now();
    for (const [token, snapshot] of released) if (now >= snapshot.expires) released.delete(token);
    for (const [el, props] of applied) {
      if (active && !desired.has(el)) {
        released.set(tokens.get(el), {props: new Map(props), wasPromoted: previousTargets.has(el), expires: now + 2000});
      }
      for (const [name, old] of props) {
        if (desired.get(el)?.[name] !== undefined) continue;
        restoreProperty(el, name, old);
        props.delete(name);
      }
      if (!props.size) {
        originals.delete(tokens.get(el));
        tokens.delete(el);
        el.removeAttribute(stamp);
        applied.delete(el);
      }
    }
    for (const [el, values] of desired) {
      if (!el.style) continue;
      let props = applied.get(el);
      if (!props) {
        props = new Map();
        applied.set(el, props);
        const value = String(++nextStamp);
        tokens.set(el, value);
        originals.set(value, el);
        el.setAttribute(stamp, value);
      }
      for (const [name, value] of Object.entries(values)) {
        const current = el.style.getPropertyValue(name);
        const priority = el.style.getPropertyPriority(name);
        const old = props.get(name);
        if (old && old.requested === value && old.written === current && priority === "important") continue;
        if (!old || old.written !== current || priority !== "important") {
          props.set(name, {value: current, priority});
        }
        if (current !== value || priority !== "important") el.style.setProperty(name, value, "important");
        props.get(name).requested = value;
        props.get(name).written = el.style.getPropertyValue(name);
      }
    }
  }

  const exitHint = "전체화면을 종료하려면 Esc를 누르세요";
  function ensurePanelOpen() {
    if (!active || !panel?.isConnected) return;
    try {
      if (panel.getAttribute("popover") !== "manual") panel.setAttribute("popover", "manual");
      if (!panel.matches(":popover-open")) panel.showPopover();
    } catch { /* A blocked hint must not interrupt player observation. */ }
  }
  function showHint(visible) {
    if (visible) ensurePanelOpen();
    const opacity = visible ? "1" : "0";
    if (panel && panel.style.opacity !== opacity) panel.style.setProperty("opacity", opacity, "important");
  }
  function trackPointer(event) {
    let top = event.clientY;
    for (let win = event.view; win && win !== window; win = win.parent) {
      const frame = win.frameElement;
      if (!frame) return;
      top += frame.getBoundingClientRect().top + frame.clientTop;
    }
    showHint(event.pointerType !== "touch" && top >= 0 && top <= 64);
  }
  function leaveDocument(event) {
    if (!event.relatedTarget) showHint(false);
  }
  function controls() {
    if (!panel) {
      panel = document.createElement("div");
      panel.setAttribute("popover", "manual");
      panel.style.cssText = "all:initial!important;position:fixed!important;inset:12px auto auto 50%!important;transform:translateX(-50%)!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;pointer-events:none!important;opacity:0!important;";
      label = document.createElement("span");
      label.style.cssText = "display:block;border-radius:20px;background:#24232dee;color:#fff7ef;font:13px/1.4 system-ui;padding:8px 14px;text-align:center;";
      label.textContent = exitHint;
      panel.attachShadow({mode: "closed"}).append(label);
    }
    if (!panel.isConnected) document.body?.append(panel);
  }

  function styleNeedsRepair(el) {
    const properties = applied.get(el);
    if (!properties) return false;
    for (const [name, state] of properties) {
      if (el.style.getPropertyValue(name) !== state.written ||
          el.style.getPropertyPriority(name) !== "important") return true;
    }
    return false;
  }
  function armTimer() {
    if (active && !timer) timer = setTimeout(() => {
      timer = 0;
      let update = refreshPending;
      if (!update) {
        for (const el of dirtyStyles) {
          if (styleNeedsRepair(el)) { update = true; break; }
        }
      }
      refreshPending = false;
      dirtyStyles.clear();
      if (update) refresh();
    }, 120);
  }
  function schedule() {
    refreshPending = true;
    armTimer();
  }
  function discoverSoon() {
    needsDiscovery = true;
    schedule();
  }
  function refresh(requirePlayer = false) {
    const currentURL = new URL(location.href);
    const pageURL = navigationKey(currentURL);
    if (url !== pageURL) {
      const previous = selection || pendingNavigation?.previous;
      pendingNavigation = previous ? {previous, expectedId: platform.navigationId?.(currentURL),
        expiresAt: performance.now() + 8000} : null;
      selection = null;
      needsDiscovery = true;
      url = pageURL;
    }
    if (pendingNavigation && performance.now() >= pendingNavigation.expiresAt) {
      selection = pendingNavigation.previous;
      pendingNavigation = null;
      needsDiscovery = true;
    }
    if (needsDiscovery || !discovery || (discovery.best && !targetConnected(discovery.best))) {
      const result = scan();
      const best = chooseTarget(result);
      if (best && !pendingNavigation) selection = remember(best, result.candidates);
      discovery = watchScope(result, best);
      needsDiscovery = false;
    }
    const result = discovery;
    if (requirePlayer && !result.best) throw new Error("영상 창을 여는 동안 플레이어가 사라졌습니다. 다시 시도하세요.");
    const previous = [...promoted].filter(el => el.matches(":popover-open"));
    // Only external removals should retry a failed promotion. Layout itself can
    // add and remove the attribute synchronously when native showPopover throws.
    waitingPopovers.disconnect();
    try { layout(result.best); }
    catch (error) {
      result.best = null;
      layout(null);
      if (requirePlayer) throw error;
    }
    controls();
    if (panel.isConnected && panel.matches(":popover-open") && [...promoted].some(el => !previous.includes(el))) {
      try { panel.hidePopover(); } catch { /* The site may already have dismissed it. */ }
    }
    ensurePanelOpen();
    syncObservers(result);
  }

  function observeFrame(frame) {
    if (!frameListeners.has(frame)) {
      frame.addEventListener("load", onFrameLoad);
      frameListeners.add(frame);
    }
  }
  function forgetFrame(frame) {
    frame.removeEventListener("load", onFrameLoad);
    frameListeners.delete(frame);
  }
  // Navigation can leave the old Document and its descendants isConnected.
  // Check each frame/document link before retaining its event subscriptions.
  function inCurrentScope(node) {
    if (discovery.best && discovery.path.has(node)) return true;
    const anchor = discovery.best?.player || document;
    for (; node; node = composedParent(node)) {
      if (node === anchor) return true;
      if (node.nodeType === Node.DOCUMENT_NODE) {
        const frame = node.defaultView?.frameElement;
        if (!frame || frame.contentDocument !== node) return false;
      }
    }
    return false;
  }
  function pruneFrameScope() {
    for (const root of discovery.roots) {
      if (inCurrentScope(root)) continue;
      detachRoot(root, observers.get(root));
      discovery.roots.delete(root);
      observers.delete(root);
    }
    for (const frame of discovery.frames) {
      if (inCurrentScope(frame)) continue;
      forgetFrame(frame);
      discovery.frames.delete(frame);
    }
    if (!discovery.best && discovery.hiddenSizes) {
      for (const target of discovery.hiddenSizes) if (!inCurrentScope(target)) return discoverSoon();
    }
  }
  function observeFrameContents(frame) {
    const doc = frame.contentDocument;
    if (!doc || observers.has(doc)) return;
    discovery.roots.add(doc);
    observeRoot(doc);
    return doc.documentElement && inspectBranch(doc.documentElement, true);
  }
  function frameNeedsDiscovery(frame) {
    const best = discovery.best || selection?.best;
    return frame === best?.media || best?.enclosing.includes(frame) ||
      (!discovery.best && matchesPlatformFrame(frame));
  }
  function onFrameLoad(event) {
    const frame = event.currentTarget;
    if (frameNeedsDiscovery(frame)) return discoverSoon();
    pruneFrameScope();
    if (frameListeners.has(frame) && observeFrameContents(frame)) discoverSoon();
  }
  function cancelShadowChecks() {
    clearTimeout(shadowTimer);
    shadowTimer = 0;
    pendingShadowHosts.clear();
  }
  // attachShadow itself produces no mutation record. Only check recently
  // encountered hosts, for a bounded time while there is no selected player.
  function waitForShadow(host) {
    if (!active || discovery?.best || !host?.isConnected || host.shadowRoot ||
        host.nodeType !== Node.ELEMENT_NODE || pendingShadowHosts.size >= 200) return;
    pendingShadowHosts.add(host);
    if (shadowTimer) return;
    const delays = [150, 250, 450];
    let attempt = 0;
    function check() {
      if (!active || discovery?.best) return cancelShadowChecks();
      for (const el of pendingShadowHosts) {
        if (!el.isConnected) pendingShadowHosts.delete(el);
        else if (el.shadowRoot) {
          cancelShadowChecks();
          discoverSoon();
          return;
        }
      }
      if (++attempt === delays.length || !pendingShadowHosts.size) return cancelShadowChecks();
      shadowTimer = setTimeout(check, delays[attempt]);
    }
    shadowTimer = setTimeout(check, delays[0]);
  }
  // Only walk the changed branch, including open shadows nested in wrappers.
  // Observe an empty badge too: it may acquire an iframe control later.
  function inspectBranch(node, added) {
    if (node.nodeType !== Node.ELEMENT_NODE || node === panel) return false;
    const walker = node.ownerDocument.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
    for (let el = node; el; el = walker.nextNode()) {
      // Secondary media in controls and overlays cannot displace a connected selection.
      if (el === discovery.best?.media) return true;
      if (el.localName === "iframe") {
        if (frameNeedsDiscovery(el)) return true;
        if (added) {
          discovery.frames.add(el);
          observeFrame(el);
          if (observeFrameContents(el)) return true;
        } else if (frameListeners.has(el)) pruneFrameScope();
      }
      if (!discovery.best && (el.localName === "video" || el.localName === "source")) return true;
      const root = el.shadowRoot;
      if (!root) {
        if (added && !discovery.best) waitForShadow(el);
        continue;
      }
      if (added) {
        cleanShadowCopies(root);
        discovery.roots.add(root);
        observeRoot(root);
      } else if (observers.has(root) && (!el.isConnected ||
          (discovery.best && !withinPlayer(el, discovery.best.player)))) {
        detachRoot(root, observers.get(root));
        observers.delete(root);
        discovery.roots.delete(root);
      }
      for (const child of root.children) if (inspectBranch(child, added)) return true;
    }
    return false;
  }

  function matchesPlayerContainer(el) {
    return el.matches(platform.players.join(",")) ||
      (platform === globalThis.broadcastPlatforms.custom && !!el.querySelector("video"));
  }

  function onChanges(changes) {
    const best = discovery?.best;
    for (const change of changes) {
      if (change.type !== "childList") continue;
      for (const node of change.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.hasAttribute(stamp)) cleanCopy(node);
        if (node.childElementCount) for (const child of node.querySelectorAll("[" + stamp + "]")) cleanCopy(child);
      }
    }
    if (best && !targetConnected(best)) return discoverSoon();
    for (const change of changes) {
      if (change.type === "childList") {
        if (panel && !panel.isConnected) schedule();
        // A move can preserve both selected nodes and their relationship while
        // changing the container used for identity, replacements and observers.
        if (best) {
          for (const node of change.removedNodes) if (attributeTargets.has(node)) return discoverSoon();
        }
        if (best && !withinPlayer(change.target, best.player)) continue;
        for (const node of change.removedNodes) if (inspectBranch(node, false)) return discoverSoon();
        for (const node of change.addedNodes) if (node.isConnected && inspectBranch(node, true)) return discoverSoon();
      } else if (!best && discovery?.hiddenVisibility?.has(change.target) &&
                 ["style", "class", "hidden"].includes(change.attributeName)) {
        return discoverSoon();
      } else if (change.attributeName === "style") {
        if (applied.has(change.target)) {
          dirtyStyles.add(change.target);
          armTimer();
        }
      } else if (change.attributeName === "popover") {
        if (promoted.has(change.target) && !change.target.hasAttribute("popover")) schedule();
      } else if (change.attributeName === "video-id" && best && withinPlayer(best.media, change.target)) {
        return discoverSoon();
      } else if (change.target === best?.media || change.target === best?.player) {
        if (change.attributeName === "src" && change.target.localName === "iframe") return discoverSoon();
        if (change.attributeName === "data-video-id" || change.attributeName === "data-content-id") return discoverSoon();
        // UI state classes on the selected player/video don't affect their
        // fixed inline layout. Geometry writes are handled by the style branch.
        if (change.attributeName !== "class") schedule();
      } else if (!best && (change.target.matches("video,source") ||
                 (["class", "id"].includes(change.attributeName) && matchesPlayerContainer(change.target)) ||
                 (change.target.localName === "iframe" && frameNeedsDiscovery(change.target)) ||
                 change.attributeName === "video-id" || change.attributeName === "data-video-id" || change.attributeName === "data-content-id")) {
        return discoverSoon();
      }
    }
  }

  function onSlotChange(event) {
    const slot = event.target;
    if (!discovery?.best || attributeTargets.has(slot) ||
        slot.assignedNodes?.().some(node => attributeTargets.has(node))) discoverSoon();
  }
  function observeRoot(root) {
    if (observers.has(root)) return;
    if (root.host) root.addEventListener("slotchange", onSlotChange);
    if (root.nodeType === Node.DOCUMENT_NODE) {
      root.addEventListener("pointermove", trackPointer, {capture: true, passive: true});
      root.addEventListener("pointerout", leaveDocument, true);
    }
    root.addEventListener("loadedmetadata", onMetadata, true);
    if (root.nodeType === Node.DOCUMENT_NODE && root !== document) {
      root.addEventListener("keydown", handleEscape, true);
      root.addEventListener("click", handlePopupClick, true);
    }
    const observer = new MutationObserver(onChanges);
    observer.observe(root, searching ? discoveryOptions : treeOptions);
    observers.set(root, observer);
  }
  function syncObservers(result) {
    waitingSizes.disconnect();
    if (result.best) {
      cancelShadowChecks();
      waitingSizes.observe(result.best.media);
      for (const frame of result.best.enclosing) waitingSizes.observe(frame);
    } else {
      waitForShadow(selection?.container);
      for (const target of result.hiddenSizes || []) waitingSizes.observe(target);
      const targets = new Set(result.hiddenPopovers);
      if (selection) {
        targets.add(selection.best.player);
        for (const frame of selection.best.enclosing) targets.add(frame);
      }
      for (const target of targets) {
        if (target.isConnected) waitingPopovers.observe(target, {attributes: true, attributeFilter: ["popover"]});
      }
    }
    // Keep structural observation for replacement players and cloned styles.
    // Once selected, only the media and its ancestors can affect our applied layout or identity.
    if (searching !== !result.best) {
      searching = !result.best;
      for (const [root, observer] of observers) observer.observe(root, searching ? discoveryOptions : treeOptions);
    }
    const targets = new Set();
    for (let node = result.best?.media; node; node = composedParent(node)) {
      if (node.nodeType === Node.ELEMENT_NODE) targets.add(node);
    }
    if (targets.size !== attributeTargets.size || [...targets].some(node => !attributeTargets.has(node))) {
      playerAttributes.disconnect();
      for (const node of targets) playerAttributes.observe(node, {attributes: true, attributeFilter});
      attributeTargets = targets;
    }
    for (const [root, observer] of observers) {
      if (!result.roots.has(root)) { detachRoot(root, observer); observers.delete(root); }
    }
    for (const root of result.roots) observeRoot(root);
    for (const frame of frameListeners) {
      if (!result.frames.has(frame)) forgetFrame(frame);
    }
    for (const frame of result.frames) {
      observeFrame(frame);
    }
  }
  function stop() {
    active = false;
    window.removeEventListener("click", handlePopupClick, true);
    selection = null;
    pendingNavigation = null;
    cancelShadowChecks();
    discovery = null;
    needsDiscovery = true;
    url = undefined;
    clearTimeout(timer); timer = 0;
    refreshPending = false;
    dirtyStyles.clear();
    for (const [root, observer] of observers) detachRoot(root, observer);
    observers.clear();
    playerAttributes.disconnect();
    waitingPopovers.disconnect();
    waitingSizes.disconnect();
    attributeTargets.clear();
    searching = true;
    for (const frame of frameListeners) forgetFrame(frame);
    window.removeEventListener("popstate", schedule);
    window.navigation?.removeEventListener("currententrychange", schedule);
    layout(null);
    released.clear();
    originals.clear();
    showHint(false);
    if (label) label.textContent = exitHint;
    panel?.remove();
  }
  async function exitView() {
    try {
      const result = await chrome.runtime.sendMessage({action: "restore"});
      if (!result.ok) throw new Error(result.message);
    } catch (error) {
      if (!active) return;
      label.textContent = error.message || "확장 메뉴에서 일반 탭으로 복구하세요.";
      showHint(true);
    }
  }
  window.addEventListener("keydown", handleEscape, {capture: true, signal: lifetime.signal});
  function handlePopupClick(event) {
    if (!active || !event.isTrusted || event.button !== 0 || document.fullscreenElement ||
        event.target?.ownerDocument?.fullscreenElement) return;
    const button = event.composedPath().find(el => el?.nodeType === Node.ELEMENT_NODE && (
      el.matches(platform.fullscreenButton) ||
      (el.matches('button,[role="button"]') && /^(전체\s*화면|full\s*screen)(?:$|\s*[(（]|\s+(?:모드|보기|전환))/i.test(
        el.getAttribute("aria-label") || el.title || ""))
    ));
    if (!button) return;
    exitView();
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function onPlayerMessage(msg, sender, respond) {
    if (msg.action !== "player" || sender.id !== chrome.runtime.id) return;
    try {
      if (msg.method === "probe") globalThis.broadcastPlayer.probe();
      else if (msg.method === "open" || msg.method === "start") globalThis.broadcastPlayer.start(msg.method === "open");
      else if (msg.method === "stop") stop();
      else if (msg.method !== "ready") throw new Error("알 수 없는 플레이어 작업입니다.");
      respond({ok: true});
    } catch (error) { respond({ok: false, message: error.message}); }
  }
  chrome.runtime.onMessage.addListener(onPlayerMessage);
  if (platform === globalThis.broadcastPlatforms.custom) {
    const onRemove = (msg, sender, respond) => {
      if (msg.action !== "disableSite" || msg.origin !== location.protocol + "//" + location.hostname + "/*") return;
      stop();
      lifetime.abort();
      chrome.runtime.onMessage.removeListener(onPlayerMessage);
      chrome.runtime.onMessage.removeListener(onRemove);
      delete globalThis.broadcastPlatforms.custom;
      delete globalThis.broadcastPlayer;
      respond({disabled: true});
    };
    chrome.runtime.onMessage.addListener(onRemove);
  }
  globalThis.broadcastPlayer = {
    probe() {
      if (!platform) throw new Error("YouTube, 치지직, Twitch 또는 숲TV 영상 탭에서 실행하세요.");
      if (!scan().best) throw new Error("조작 가능한 플레이어를 찾지 못했습니다. 영상 페이지에서 플레이어가 표시된 뒤 다시 시도하세요.");
    },
    start(requirePlayer) {
      window.addEventListener("click", handlePopupClick, {capture: true, signal: lifetime.signal});
      active = true;
      window.addEventListener("popstate", schedule);
      window.navigation?.addEventListener("currententrychange", schedule);
      try { refresh(requirePlayer); }
      catch (error) { stop(); throw error; }
    },
    stop
  };
})();

