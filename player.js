(() => {
  if (globalThis.broadcastPlayer) return;
  const platform = Object.values(globalThis.broadcastPlatforms).find(p => p.hosts.includes(location.hostname));
  if (!platform) return;
  const lifetime = new AbortController();
  let active = false;
  let selection = null;
  let pendingNavigation = null;
  let navigationTimer;
  const pendingShadowHosts = new Map();
  const maxShadowHosts = 200;
  let shadowTimer;
  let discovery = null;
  let needsDiscovery = true;
  const promoted = new Set();
  let timer;
  let refreshPending = false;
  let visibilityDirty = false;
  const dirtyStyles = new Set();
  let url;
  let panel;
  let panelRoot;
  let tileButton;
  let tileActive = false;
  let helperAvailable = null;
  let fullscreenButton;
  let hideHint = false;
  let suspendBg = true;
  let label;
  const observers = new Map();
  const frameListeners = new Set();
  const visibilityAttributes = new Set(["class", "style", "hidden", "aria-hidden", "data-state"]);
  const attributeFilter = ["controls", "src", "id", ...visibilityAttributes, "popover", "data-video-id", "data-content-id", "video-id", "is-active"];
  const treeOptions = {subtree: true, childList: true};
  const discoveryOptions = {...treeOptions, attributes: true, attributeFilter};
  const playerAttributes = new MutationObserver(onChanges);
  const sheetObserver = new MutationObserver(onSheetChange);
  const sheetSelector = 'style,link[rel~="stylesheet" i]';
  function onSheetChange() {
    if (!active) return;
    if (discovery?.best) {
      visibilityDirty = true;
      armTimer();
    } else if (discovery?.hiddenVisibility?.size) discoverSoon();
  }
  function onSheetLoad(event) {
    if (event.target?.matches?.(sheetSelector)) onSheetChange();
  }
  function observeSheets() {
    sheetObserver.disconnect();
    for (const root of observers.keys()) {
      for (const sheet of root.querySelectorAll(sheetSelector)) {
        sheetObserver.observe(sheet, {subtree: true, characterData: true, childList: true,
          attributes: true, attributeFilter: ["rel", "href", "disabled", "media", "type"]});
      }
    }
  }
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
    if (!event.repeat) windowAction("restore", true);
  }

  function detachRoot(root, observer) {
    observer.disconnect();
    root.removeEventListener("slotchange", onSlotChange);
    root.removeEventListener("pointermove", trackPointer, true);
    root.removeEventListener("pointerout", leaveDocument, true);
    root.removeEventListener("loadedmetadata", onMetadata, true);
    root.removeEventListener("load", onSheetLoad, true);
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
    const style = el.ownerDocument.defaultView?.getComputedStyle(el);
    return style?.visibility === "visible" && style.contentVisibility !== "hidden" &&
      (style.display === "contents" || el.checkVisibility?.() !== false);
  }
  function isOpaque(media) {
    for (let el = media; el; el = composedParent(el)) {
      if (el.nodeType === Node.ELEMENT_NODE && el.ownerDocument.defaultView?.getComputedStyle(el).opacity === "0") return false;
    }
    return true;
  }

  function playerForVideo(media) {
    for (const selector of platform.players) {
      for (let node = media; node; node = parent(node)) {
        if (node.matches(selector)) return node;
      }
    }
    return platform.findPlayer?.(media) || (media.controls ? media : null);
  }

  function audioOnly(media) {
    const stream = media.srcObject;
    return media.readyState >= 1 && stream?.getAudioTracks?.().length > 0 &&
      stream.getVideoTracks?.().length === 0 && media.videoWidth === 0;
  }

  function scan() {
    // checkVisibility and geometry must reflect only the site's own styles.
    syncBackground(null);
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
        const player = playerForVideo(el);
        if (player) add(el, player, enclosing, audioOnly(el) ? -1 : !el.paused ? 3 : 2);
      }
    }
    function add(media, player, enclosing, priority) {
      const rect = media.getBoundingClientRect();
      const hiddenFrames = enclosing.filter(isCollapsed);
      const visible = isVisible(media) && isVisible(player) && enclosing.every(isVisible);
      if (rect.width && rect.height && !hiddenFrames.length && visible) {
        const activeReel = !!platform.isActiveReel?.(player);
        candidates.push({media, player, enclosing, activeReel, priority, opaque: isOpaque(media), area: rect.width * rect.height});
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
    candidates.sort((a, b) => b.opaque - a.opaque || b.activeReel - a.activeReel ||
      b.priority - a.priority || b.area - a.area);
    const best = candidates[0];
    return {roots, frames, candidates, best, hiddenPopovers, hiddenSizes, hiddenVisibility};
  }

  function identity({player, media}) {
    const mediaId = media.getAttribute("data-video-id") || media.getAttribute("data-content-id");
    const domId = mediaId || player.getAttribute("data-video-id") || player.getAttribute("data-content-id");
    const contentId = domId || platform.contentId?.(player, media) || null;
    const fromRoute = !domId && !!contentId && platform.contentIdFromURL;
    // A media URL is used only for equality in this document. Never fetch or persist it.
    const stream = media.srcObject;
    const source = stream ? null : media.currentSrc || media.src;
    return {contentId, mediaId, stream, source, fromRoute};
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
    // An embedded player can navigate to a different broadcast in the same frame.
    if (candidate.media.localName === "iframe") return !!old.source && old.source === next.source;
    const sameId = old.contentId && old.contentId === next.contentId;
    const youtube = platform.id === "youtube";
    if (sameId && !youtube) return true;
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
    if (pendingNavigation && event.target.localName === "video" && playerForVideo(event.target)) return discoverSoon();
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
    const {previous, expectedId, fromURL} = pendingNavigation;
    const old = previous.key;
    const sameNodes = c => c.media === previous.best.media && c.player === previous.best.player;
    const unchanged = (c, next) => sameNodes(c) && next.source === old.source && next.stream === old.stream;
    const exact = expectedId && result.candidates.find(c => {
      const next = identity(c);
      // A route-derived ID can change while the old VOD is still on screen.
      return next.contentId === expectedId && (url === fromURL || !next.fromRoute || !unchanged(c, next));
    });
    if (exact) {
      pendingNavigation = null;
      return exact;
    }
    if (fromURL === url) {
      selection = previous;
      pendingNavigation = null;
      return chooseTarget(result);
    }
    if (expectedId && platform.contentId) {
      // Even an ID-less origin can lead to a known VOD. Allow only explicit
      // ID-less layouts as fallbacks, never a preview with a conflicting ID.
      const fallback = result.candidates.find(c => {
        if (c.activeReel) return !sameNodes(c) && !identity(c).contentId;
        if (previous.otherPlayers.has(c.player) || !platform.allowsIdlessPlayer?.(c.player)) return false;
        const next = identity(c);
        return !next.contentId && !unchanged(c, next);
      });
      if (!fallback) return result.candidates.find(sameNodes) || null;
      pendingNavigation = null;
      return fallback;
    }
    const candidate = result.candidates.find(c => c.activeReel || !previous.otherPlayers.has(c.player) ||
      (location.pathname.startsWith("/shorts/") && c.media.paused === false));
    if (!candidate) return null;
    const next = identity(candidate);
    if (next.contentId && old.contentId ? next.contentId !== old.contentId : !unchanged(candidate, next)) {
      pendingNavigation = null;
    }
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
  // Resolve only the shorthands a site actually uses. Cache names, never DOM.
  const shorthandParts = new Map();
  function partsOf(name) {
    if (!shorthandParts.has(name)) shorthandParts.set(name, Object.keys(longhands({[name]: "initial"})));
    return shorthandParts.get(name);
  }
  const resetTransform = {transform: "none", scale: "none", translate: "none", rotate: "none"};
  const stage = longhands({...fill, ...resetTransform, position: "fixed", inset: "0", "z-index": "2147483646",
    background: "black", display: "block", overflow: "hidden"});
  // Only wrappers on the selected media path are adjusted. Never move a
  // sibling controls layer or a stacking ancestor outside the player.
  const wrapper = longhands({...fill, ...resetTransform});
  const surface = longhands({...fill, ...resetTransform, inset: "0"});
  const surfaceSelector = platform.surfaces.join(",");
  const video = longhands({...fill, ...resetTransform, inset: "0", "object-fit": "contain"});
  const rootStyle = longhands({overflow: "hidden"});
  // Sites sometimes clone a styled player while replacing it. A stamp lets us
  // remove only this view's copied attributes/styles before testing visibility.
  const stamp = "data-broadcast-layout-" + crypto.getRandomValues(new Uint32Array(1))[0].toString(36);
  const originals = new Map();
  const tokens = new WeakMap();
  const released = new Map();
  let nextStamp = 0;
  // Keep source order (including logical/physical aliases) and pending
  // substitutions. CSSOM alone cannot serialize a partially overridden var()
  // shorthand. If CSSOM already discarded its source, preserve computed sides.
  function originalStyle(el) {
    let raw = el.getAttribute("style");
    if (!raw || !/:\s*(?:!important\s*)?;/.test(raw)) return raw;
    const computed = el.ownerDocument.defaultView.getComputedStyle(el);
    for (const name of el.style) {
      if (name.startsWith("--") || el.style.getPropertyValue(name) ||
          !raw.includes(name + ":")) continue;
      const value = computed.getPropertyValue(name);
      const priority = el.style.getPropertyPriority(name) ? " !important" : "";
      if (value) raw += ";" + name + ":" + value + priority;
    }
    return raw;
  }
  function declarations(style) {
    return new Map(Array.from(style, name => [name, {
      value: style.getPropertyValue(name), priority: style.getPropertyPriority(name)
    }]));
  }
  function rememberSiteChanges(el, snapshot) {
    // Only compare declarations when a site actually changed inline style.
    if (snapshot.written === el.style.cssText) return;
    const current = declarations(el.style);
    const updates = new Map();
    for (const name of snapshot.expected.keys()) if (!current.has(name)) updates.set(name, null);
    for (const [name, next] of current) {
      const prev = snapshot.expected.get(name);
      if (prev?.value !== next.value || prev?.priority !== next.priority) updates.set(name, next);
    }
    if (/(?:var|env)\(/i.test(el.style.cssText)) {
      // Capture the shorthand before the next repair expands its longhands.
      for (const name of ["margin", "padding", "border", "border-top", "border-right", "border-bottom",
        "border-left", "border-width", "border-style", "border-color", "inset", "background", "overflow"]) {
        const value = el.style.getPropertyValue(name);
        if (!/(?:var|env)\(/i.test(value)) continue;
        const parts = partsOf(name);
        if (!parts.some(part => snapshot.props.has(part))) continue;
        for (const part of parts) updates.delete(part);
        updates.set(name, {value, priority: el.style.getPropertyPriority(name)});
      }
    }
    for (const [name, next] of updates) {
      snapshot.edits.delete(name);
      snapshot.edits.set(name, next);
    }
  }
  function restoreStyle(el, snapshot) {
    // Common case: leave every non-owned property exactly where the site
    // put it. Rebuilding the source is only needed for ordered declarations.
    if (snapshot.raw == null && snapshot.edits.size &&
        ![...snapshot.edits.values()].some(edit => /(?:var|env)\(/i.test(edit?.value))) {
      for (const name of snapshot.props.keys()) {
        const edit = snapshot.edits.get(name);
        if (edit) el.style.setProperty(name, edit.value, edit.priority);
        else el.style.removeProperty(name);
      }
      if (!el.style.length && el.hasAttribute("style")) el.removeAttribute("style");
      return;
    }
    // Reconstruct the site's declaration order, then merge only site edits.
    // Replaying edits on the live declaration preserves unresolved shorthand
    // sides which would otherwise disappear in another cssText round-trip.
    if (snapshot.raw == null) {
      // Chrome lazily materializes CSSOM writes. Synchronize the attribute
      // before removal so an absent style does not turn into style="".
      if (el.hasAttribute("style")) el.removeAttribute("style");
    } else el.setAttribute("style", snapshot.raw);
    for (const [name, next] of snapshot.edits) {
      if (next) el.style.setProperty(name, next.value, next.priority);
      else el.style.removeProperty(name);
    }
  }
  function cleanCopy(el) {
    const token = el.getAttribute(stamp);
    const original = originals.get(token);
    if (el === original) return;
    const snapshot = applied.get(original) || released.get(token);
    if (!snapshot) return;
    const copy = {...snapshot, edits: new Map(snapshot.edits)};
    rememberSiteChanges(el, copy);
    restoreStyle(el, copy);
    if ((promoted.has(original) || snapshot.wasPromoted) && el.getAttribute("popover") === "manual") el.removeAttribute("popover");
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

  function undoStyle(el, snapshot, keepCopy, wasPromoted = false) {
    const token = tokens.get(el);
    if (keepCopy) released.set(token, {...snapshot, wasPromoted, expires: performance.now() + 2000});
    restoreStyle(el, snapshot);
    originals.delete(token);
    tokens.delete(el);
    el.removeAttribute(stamp);
    applied.delete(el);
  }

  const backgroundStyle = {"content-visibility": "hidden"};
  const protectedSiblings = ["script", "style", "link", "meta", "title", "template", "audio", "video", "iframe",
    ...platform.players, platform.identityContainer].filter(Boolean).join(",");
  // Visit direct siblings only. Cross shadow boundaries via the host and
  // process each enclosing document separately, never the player's controls.
  function syncBackground(best) {
    // Direct siblings may churn without a new player layout. Copies expire
    // in insertion order and never require a cleanup timer.
    const now = performance.now();
    for (const [token, snapshot] of released) {
      if (now < snapshot.expires) break;
      released.delete(token);
    }
    const next = new Set();
    if (active && suspendBg && best && !pendingNavigation) {
      for (const target of [...best.enclosing, best.player]) {
        const doc = target.ownerDocument;
        for (let node = target; node && node !== doc.body && node !== doc.documentElement;) {
          const container = node.parentNode;
          if (!container?.children) break;
          for (const el of container.children) {
            if (el === node || el === panel || el.matches(protectedSiblings)) continue;
            next.add(el);
          }
          node = node.assignedSlot || container.host || container;
        }
      }
    }
    for (const [el, snapshot] of applied) {
      if (!snapshot.background || next.has(el)) continue;
      rememberSiteChanges(el, snapshot);
      undoStyle(el, snapshot, active);
    }
    for (const el of next) {
      const snapshot = applied.get(el);
      if (snapshot) {
        if (!snapshot.background || !styleNeedsRepair(el)) continue;
        rememberSiteChanges(el, snapshot);
      }
      applyStyle(el, backgroundStyle);
    }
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
          const positioned = node.matches(surfaceSelector) ||
            node.ownerDocument.defaultView.getComputedStyle(node).position !== "static";
          style(node, positioned ? surface : wrapper);
        }
        style(best.media, video);
      }
    }
    // Preserve property priorities and any later inline changes made by the site.
    for (const [el, snapshot] of applied) {
      if (snapshot.background) continue;
      rememberSiteChanges(el, snapshot);
      const values = desired.get(el);
      if (values && [...snapshot.props.keys()].every(name => name in values)) continue;
      undoStyle(el, snapshot, active && !values, previousTargets.has(el));
    }
    for (const [el, values] of desired) applyStyle(el, values);
    syncBackground(best);
  }
  function applyStyle(el, values) {
    if (!el.style) return;
    let snapshot = applied.get(el);
    if (!snapshot) {
      const background = values === backgroundStyle;
      snapshot = {background, raw: background ? el.getAttribute("style") : originalStyle(el), props: new Map(), edits: new Map()};
      applied.set(el, snapshot);
      const value = String(++nextStamp);
      tokens.set(el, value);
      originals.set(value, el);
      el.setAttribute(stamp, value);
    }
    for (const [name, value] of Object.entries(values)) {
      const current = el.style.getPropertyValue(name);
      const priority = el.style.getPropertyPriority(name);
      const old = snapshot.props.get(name);
      if (old && old.requested === value && old.written === current && priority === "important") continue;
      if (current !== value || priority !== "important") el.style.setProperty(name, value, "important");
      snapshot.props.set(name, {requested: value, written: el.style.getPropertyValue(name)});
    }
    snapshot.written = el.style.cssText;
    snapshot.expected = declarations(el.style);
  }

  const exitHint = "Esc";
  function setBorderlessLabel(borderless, helper) {
    if (typeof borderless === "boolean") tileActive = borderless;
    if (typeof helper === "boolean") helperAvailable = helper;
    if (!tileButton) return;
    if (tileActive) {
      if (tileButton.dataset.active === "true") return;
      tileButton.dataset.active = "true";
      tileButton.setAttribute("aria-label", "프레임리스 해제");
      const prefix = document.createElement("span");
      prefix.textContent = "프레임리스 ";
      tileButton.replaceChildren(prefix, "해제");
    } else {
      delete tileButton.dataset.active;
      tileButton.removeAttribute("aria-label");
      const text = helperAvailable === null ? "분할" : helperAvailable ? "프레임리스" : "4분할";
      if (tileButton.textContent !== text) tileButton.textContent = text;
    }
  }
  function setFullscreenLabel(fullscreen) {
    const text = fullscreen ? "전체화면 해제" : "전체화면";
    if (fullscreenButton && fullscreenButton.textContent !== text) fullscreenButton.textContent = text;
  }
  function ensurePanelOpen(force = false) {
    if (!active || !panel?.isConnected || panel.inert || (hideHint && !force)) return;
    try {
      if (panel.getAttribute("popover") !== "manual") panel.setAttribute("popover", "manual");
      if (!panel.matches(":popover-open")) panel.showPopover();
    } catch { /* A blocked hint must not interrupt player observation. */ }
  }
  function showHint(visible, force = false) {
    if (!panel || (visible && hideHint && !force)) return;
    const opacity = visible ? "1" : "0";
    if (panel.style.opacity !== opacity) {
      panel.style.setProperty("opacity", opacity, "important");
      panel.inert = !visible;
      if (!visible && label.textContent !== exitHint) {
        label.textContent = exitHint;
        label.removeAttribute("data-error");
      }
    }
    // An idle transparent popover would still occupy the top layer.
    if (visible) ensurePanelOpen(force);
    else if (panel.matches(":popover-open")) {
      try { panel.hidePopover(); } catch { /* The site may have removed it. */ }
    }
  }
  function configureHint(hide) {
    hideHint = hide;
    if (hide) showHint(false);
    else ensurePanelOpen();
  }
  function trackPointer(event) {
    let top = event.clientY;
    for (let win = event.view; win && win !== window; win = win.parent) {
      const frame = win.frameElement;
      if (!frame) return;
      top += frame.getBoundingClientRect().top + frame.clientTop;
    }
    const edge = window.innerWidth < 260 && panel && !panel.inert ? Math.max(64, panel.offsetHeight + 8) : 64;
    showHint(event.pointerType !== "touch" && top >= 0 && top <= edge);
  }
  function leaveDocument(event) {
    if (!event.relatedTarget) showHint(false);
  }
  function controls() {
    if (!panel) {
      panel = document.createElement("div");
      panel.setAttribute("popover", "manual");
      panel.inert = true;
      panel.style.cssText = "all:initial!important;position:fixed!important;inset:6px auto auto 50%!important;transform:translateX(-50%)!important;width:max-content!important;max-width:calc(100vw - 8px)!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;pointer-events:none!important;opacity:0!important;";
      panelRoot = panel.attachShadow({mode: "closed"});
      const styles = document.createElement("style");
      styles.textContent = `
        div { display:flex; align-items:center; gap:2px; background:#191921dc; border-radius:16px;
          padding:3px 5px; color:#fff7ef; font:12px/1.35 system-ui,sans-serif; }
        div > span { padding:0 6px; color:#eaded9; overflow-wrap:anywhere; }
        div > span:not([data-error]) { white-space:nowrap; }
        button { border:0; border-radius:12px; padding:4px 8px; font:inherit; color:inherit;
          background:transparent; white-space:nowrap; pointer-events:auto; cursor:pointer; }
        button:hover, button:focus-visible { background:#ffffff26; color:#ffb599; }
        button > span { pointer-events:none; }
        button[data-active="true"] { color:#ffbea8; background:#593a36; box-shadow:inset 0 0 0 1px #ff9474; }
        @media (max-width:360px) { button { padding:4px 5px; } div > span { padding:0 3px; } }
        @media (max-width:329px) {
          div { padding:3px; gap:1px; font-size:11px; }
          button { padding:5px 3px; } div > span { padding:0 2px; }
        }
        @media (max-width:279px) {
          div { font-size:10px; }
          button { padding:5px 2px; }
        }
        @media (max-width:259px) {
          div { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); box-sizing:border-box;
            width:calc(100vw - 8px); font-size:clamp(8px,7vw,11px); border-radius:10px; }
          div > span { grid-column:1/-1; }
          div > span:not([data-error]), button > span { display:none; }
          button { min-width:0; padding:3px 1px; white-space:normal; overflow-wrap:anywhere; }
        }
      `;
      const bar = document.createElement("div");
      bar.setAttribute("role", "group");
      bar.setAttribute("aria-label", "영상 창 제어");
      label = document.createElement("span");
      label.setAttribute("role", "status");
      label.textContent = exitHint;
      bar.append(label);
      for (const [action, text] of [["fitAspect", "비율 맞춤"], ["tile", "분할"], ["toggleFullscreen", "전체화면"], ["restore", "복구"]]) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.action = action;
        button.textContent = text;
        if (action === "restore") button.title = "일반 탭으로 복구";
        if (action === "tile") {
          tileButton = button;
          button.title = "영상 창 분할 배치 또는 프레임리스 해제";
        }
        if (action === "toggleFullscreen") {
          fullscreenButton = button;
          button.title = "전체화면 전환 또는 해제";
        }
        bar.append(button);
      }
      panelRoot.append(styles, bar);
    }
    if (!panel.isConnected) document.body?.append(panel);
  }

  function styleNeedsRepair(el) {
    const properties = applied.get(el)?.props;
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
      const best = discovery?.best;
      if (visibilityDirty && best && ![best.media, best.player, ...best.enclosing].every(isVisible)) {
        needsDiscovery = true;
        update = true;
      }
      visibilityDirty = false;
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
  // One deadline per navigation, no polling. An unchanged visible player
  // can return to path-only observation without scanning the page again.
  function watchNavigation() {
    clearTimeout(navigationTimer);
    if (!pendingNavigation) return;
    const transition = pendingNavigation;
    navigationTimer = setTimeout(() => {
      if (!active || transition !== pendingNavigation) return;
      const previous = transition.previous;
      const best = discovery?.best;
      if (best && best.media === previous.best.media && best.player === previous.best.player &&
          targetConnected(best) && [best.media, best.player, ...best.enclosing].every(isVisible)) {
        selection = previous;
        pendingNavigation = null;
        syncBackground(best);
        syncObservers(discovery);
      } else {
        refresh();
      }
    }, Math.max(0, Math.ceil(transition.expiresAt - performance.now())));
  }
  function selectMedia() {
    const result = scan();
    const best = chooseTarget(result);
    if (best && !pendingNavigation) selection = remember(best, result.candidates);
    discovery = watchScope(result, best);
    needsDiscovery = false;
  }
  function refresh(requirePlayer = false) {
    const transition = pendingNavigation;
    const currentURL = new URL(location.href);
    const pageURL = navigationKey(currentURL);
    const now = performance.now();
    const expired = pendingNavigation && now >= pendingNavigation.expiresAt;
    if (expired) {
      // The destination may still be loading after its previous player left.
      const {previous, fromURL} = pendingNavigation;
      const {best} = previous;
      const stillShowing = discovery?.best?.player === best.player && targetConnected(best) &&
        [best.media, best.player, ...best.enclosing].every(isVisible) &&
        !isCollapsed(best.media) && !best.enclosing.some(isCollapsed);
      selection = url === pageURL && (url === fromURL || stillShowing) ? previous : null;
      pendingNavigation = null;
      needsDiscovery = true;
    }
    if (url !== pageURL) {
      const previous = !expired && (selection || pendingNavigation?.previous);
      if (previous) {
        pendingNavigation = {previous, fromURL: pendingNavigation?.fromURL ?? url,
          expectedId: platform.navigationId?.(currentURL), expiresAt: now + 8000};
        selection = null;
      }
      needsDiscovery = true;
      url = pageURL;
    }
    if (needsDiscovery || !discovery || (discovery.best && !targetConnected(discovery.best))) {
      selectMedia();
    }
    if (transition !== pendingNavigation) watchNavigation();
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
    ensurePanelOpen(label.hasAttribute("data-error"));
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
    if (!active || !host?.isConnected || host.shadowRoot || pendingShadowHosts.has(host) ||
        host.nodeType !== Node.ELEMENT_NODE || pendingShadowHosts.size >= maxShadowHosts) return;
    pendingShadowHosts.set(host, performance.now() + 850);
    if (!discovery?.best) startShadowChecks();
  }
  function waitForShadowTree(root) {
    if (!root.isConnected || pendingShadowHosts.size >= maxShadowHosts) return;
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let el = root.nodeType === Node.ELEMENT_NODE ? root : walker.nextNode();
    for (let i = 0; el && i < maxShadowHosts && pendingShadowHosts.size < maxShadowHosts; i++) {
      waitForShadow(el);
      el = walker.nextNode();
    }
  }
  function startShadowChecks() {
    if (shadowTimer || !pendingShadowHosts.size) return;
    const delays = [150, 250, 450];
    let attempt = 0;
    function check() {
      if (!active || discovery?.best) return cancelShadowChecks();
      const now = performance.now();
      let next = delays[Math.min(++attempt, delays.length - 1)];
      for (const [el, expires] of pendingShadowHosts) {
        if (el.isConnected && el.shadowRoot) discoverSoon();
        if (!el.isConnected || el.shadowRoot || now >= expires) pendingShadowHosts.delete(el);
        else next = Math.min(next, expires - now);
      }
      shadowTimer = pendingShadowHosts.size ? setTimeout(check, Math.ceil(next)) : 0;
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
      if (el.localName === "video" || el.localName === "source") {
        if (!discovery.best) return true;
        const media = el.localName === "source" ? el.parentElement : el;
        // While a route is settling, ignore chat media that scan() itself
        // would reject. A later controls/container change can make it eligible.
        if (pendingNavigation && media?.localName === "video" && playerForVideo(media)) return true;
      }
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
      (platform.id === "custom" && !!el.querySelector("video"));
  }

  function navigationIdentity(el) {
    return attributeTargets.has(el) || el.matches("video, iframe") ||
      el.matches(platform.players.join(",")) ||
      (platform.identityContainer && el.matches(platform.identityContainer));
  }
  // Added light-DOM branches can carry copies inside nested open shadows,
  // even outside the observer scope chosen for the active player.
  function cleanBranch(node) {
    let sheets = node.matches(sheetSelector);
    if (node.hasAttribute(stamp)) cleanCopy(node);
    if (node.childElementCount) for (const child of node.querySelectorAll("[" + stamp + "]")) cleanCopy(child);
    if (!node.childElementCount && !node.shadowRoot) return sheets;
    const walker = node.ownerDocument.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
    for (let el = node; el; el = walker.nextNode()) {
      if (el.localName === "style" || el.localName === "link") sheets = true;
      if (!el.shadowRoot) continue;
      for (const child of el.shadowRoot.children) if (cleanBranch(child)) sheets = true;
    }
    return sheets;
  }
  function onChanges(changes) {
    const best = discovery?.best;
    const detached = best && !targetConnected(best);
    const added = new Set();
    let sheets = false;
    let siblingsChanged = false;
    for (const change of changes) {
      if (change.type !== "childList") continue;
      if (suspendBg && best && !pendingNavigation && discovery.path.has(change.target) &&
          !withinPlayer(change.target, best.player)) siblingsChanged = true;
      for (const node of change.removedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE &&
            (node.matches(sheetSelector) || node.querySelector(sheetSelector))) sheets = true;
      }
      for (const node of change.addedNodes) if (node.nodeType === Node.ELEMENT_NODE) added.add(node);
    }
    // Walk only outermost light-DOM branches in their final positions. A
    // moved copy or a copy inside a shadow root still gets its own check.
    branches: for (const node of added) {
      if (added.size > 1) {
        for (let p = node.parentElement; p; p = p.parentElement) if (added.has(p)) continue branches;
      }
      if (detached) waitForShadowTree(node);
      if (cleanBranch(node)) sheets = true;
    }
    if (sheets) {
      observeSheets();
      onSheetChange();
    }
    if (detached) return discoverSoon();
    if (siblingsChanged) syncBackground(best);
    for (const change of changes) {
      if (best && change.type === "attributes" && attributeTargets.has(change.target)) {
        visibilityDirty = true;
        armTimer();
      }
      if (change.type === "childList") {
        if (panel && !panel.isConnected) schedule();
        // A move can preserve both selected nodes and their relationship while
        // changing the container used for identity, replacements and observers.
        if (best) {
          for (const node of change.removedNodes) if (attributeTargets.has(node)) return discoverSoon();
        }
        if (best && !pendingNavigation && !withinPlayer(change.target, best.player)) continue;
        for (const node of change.removedNodes) if (inspectBranch(node, false)) return discoverSoon();
        for (const node of change.addedNodes) if (node.isConnected && inspectBranch(node, true)) return discoverSoon();
      } else if (pendingNavigation && ((["is-active", "video-id", "data-video-id", "data-content-id"].includes(change.attributeName) &&
                  navigationIdentity(change.target)) ||
                 (change.attributeName === "controls" && change.target.localName === "video" && change.target.controls) ||
                 (["class", "id"].includes(change.attributeName) && !attributeTargets.has(change.target) &&
                   change.target.matches(platform.players.join(",")) && change.target.querySelector("video")))) {
        return discoverSoon();
      } else if (!best && discovery?.hiddenVisibility?.has(change.target)) {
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
        if (["src", "controls", "id"].includes(change.attributeName)) schedule();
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
    root.addEventListener("load", onSheetLoad, true);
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
      // A newly discovered shadow can itself contain a not-yet-upgraded host.
      for (const root of result.roots) {
        if (!root.host || observers.has(root)) continue;
        waitForShadowTree(root);
      }
      startShadowChecks();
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
    const watchAttributes = !result.best || !!pendingNavigation;
    if (searching !== watchAttributes) {
      searching = watchAttributes;
      for (const [root, observer] of observers) observer.observe(root, searching ? discoveryOptions : treeOptions);
    }
    const targets = new Set();
    for (let node = result.best?.media; node; node = composedParent(node)) {
      if (node.nodeType === Node.ELEMENT_NODE) targets.add(node);
    }
    if (!result.best) {
      for (const node of result.hiddenVisibility || []) {
        if (node.nodeType === Node.ELEMENT_NODE) targets.add(node);
      }
    }
    if (targets.size !== attributeTargets.size || [...targets].some(node => !attributeTargets.has(node))) {
      playerAttributes.disconnect();
      for (const node of targets) playerAttributes.observe(node, {attributes: true});
      attributeTargets = targets;
    }
    let rootsChanged = false;
    for (const [root, observer] of observers) {
      if (result.roots.has(root)) continue;
      detachRoot(root, observer);
      observers.delete(root);
      rootsChanged = true;
    }
    for (const root of result.roots) {
      if (observers.has(root)) continue;
      observeRoot(root);
      rootsChanged = true;
    }
    if (rootsChanged) observeSheets();
    for (const frame of frameListeners) {
      if (!result.frames.has(frame)) forgetFrame(frame);
    }
    for (const frame of result.frames) {
      observeFrame(frame);
    }
  }
  let titleMark = null;
  function unmark() {
    if (!titleMark) return;
    const {token, created} = titleMark;
    titleMark = null;
    const node = document.head?.querySelector("title");
    if (!node) return;
    const raw = node.textContent;
    const start = raw.indexOf(token);
    if (start < 0) return; // The site has replaced the whole title.
    const end = start + token.length;
    const title = raw.slice(0, start) + raw.slice(end + (raw[end] === " " ? 1 : 0));
    if (node === created && !title) node.remove();
    else node.textContent = title;
  }
  function mark(token) {
    if (titleMark?.token === token && document.title.includes(token)) return;
    unmark();
    const node = document.head?.querySelector("title");
    // The document.title getter collapses whitespace and trims an empty suffix.
    document.title = token + " " + (node?.textContent ?? document.title);
    titleMark = {token, created: node ? null : document.head?.querySelector("title")};
  }
  function stop() {
    unmark();
    active = false;
    window.removeEventListener("pagehide", stop);
    window.removeEventListener("click", handlePopupClick, true);
    selection = null;
    pendingNavigation = null;
    clearTimeout(navigationTimer);
    sheetObserver.disconnect();
    cancelShadowChecks();
    discovery = null;
    needsDiscovery = true;
    url = undefined;
    clearTimeout(timer); timer = 0;
    refreshPending = false;
    visibilityDirty = false;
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
    panel?.remove();
    panel = panelRoot = tileButton = fullscreenButton = label = null;
    tileActive = false;
    helperAvailable = null;
    hideHint = false;
    suspendBg = true;
  }
  async function windowAction(action, fromEscape = false) {
    try {
      const command = {action, fromEscape};
      if (action === "tile") command.expectedBorderless = tileActive;
      const result = await chrome.runtime.sendMessage(command);
      if (!result.ok) throw new Error(result.message);
      if (typeof result.fullscreen === "boolean") setFullscreenLabel(result.fullscreen);
      if (typeof result.borderless === "boolean") setBorderlessLabel(result.borderless);
    } catch (error) {
      if (!active || !label) return;
      label.setAttribute("data-error", "");
      label.textContent = error.message || "확장 메뉴에서 일반 탭으로 복구하세요.";
      showHint(true, true);
    }
  }
  window.addEventListener("keydown", handleEscape, {capture: true, signal: lifetime.signal});
  // A frozen document can return after the tab has left its popup or the site
  // has been unregistered. Ask the worker to restart this document only.
  window.addEventListener("pageshow", event => {
    if (event.persisted && !active && chrome.runtime.id) {
      chrome.runtime.sendMessage({action: "resume"}).then(response => {
        if (response?.disabled === true) disableSite();
      }).catch(() => {});
    }
  }, {signal: lifetime.signal});
  function handlePopupClick(event) {
    if (!active || !event.isTrusted || event.button !== 0 || document.fullscreenElement ||
        event.target?.ownerDocument?.fullscreenElement) return;
    // The existing capture listener sees the closed shadow host, not the button.
    if (event.target === panel && !panel.inert) {
      const control = event.detail ? panelRoot.elementFromPoint(event.clientX, event.clientY) : panelRoot.activeElement;
      if (control?.dataset.action) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.detail > 0) control.blur();
        windowAction(control.dataset.action);
      }
      return;
    }
    const button = event.composedPath().find(el => el?.nodeType === Node.ELEMENT_NODE && (
      el.matches(platform.fullscreenButton) ||
      (el.matches('button,[role="button"]') &&
        /^(?:전체\s*화면(?:\s*(?:모드|보기|전환|종료))?|(?:(?:enter|exit|toggle)\s+)?full\s*screen)(?:\s*[(（][^()（）]+[)）])?$/i.test(
          (el.getAttribute("aria-label") || el.title || "").trim()))
    ));
    if (!button) return;
    windowAction("restore");
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function measureWindow() {
    const media = discovery?.best?.media;
    let ratio = null;
    if (media?.localName === "video") {
      const {videoWidth, videoHeight} = media;
      const value = videoWidth / videoHeight;
      if (videoWidth > 0 && videoHeight > 0 && value >= 0.25 && value <= 4.5) ratio = value;
    }
    return {ratio, frameWidth: Math.max(0, window.outerWidth - window.innerWidth),
      frameHeight: Math.max(0, window.outerHeight - window.innerHeight),
      area: {left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight}};
  }
  function onPlayerMessage(msg, sender, respond) {
    if (msg.action !== "player" || sender.id !== chrome.runtime.id) return;
    if ("origin" in msg && msg.origin !== siteOrigin) {
      respond({ok: false, message: "탭 주소가 바뀌었습니다. 다시 시도하세요."});
      return;
    }
    try {
      const result = {ok: true, customOrigin: siteOrigin};
      if (msg.method === "probe") globalThis.broadcastPlayer.probe();
      else if (msg.method === "open" || msg.method === "start" || msg.method === "config") {
        if ("hideHint" in msg) configureHint(msg.hideHint === true);
        if (typeof msg.suspend === "boolean" && suspendBg !== msg.suspend) {
          suspendBg = msg.suspend;
          if (active) syncBackground(discovery?.best);
        }
        if (msg.method !== "config") {
          if (!active) globalThis.broadcastPlayer.start(msg.method === "open");
          result.metrics = measureWindow();
        }
        if (typeof msg.fullscreen === "boolean") setFullscreenLabel(msg.fullscreen);
        if (typeof msg.borderless === "boolean" || typeof msg.helper === "boolean") {
          setBorderlessLabel(msg.borderless, msg.helper);
        }
      } else if (msg.method === "metrics") result.metrics = measureWindow();
      else if (msg.method === "mark") {
        if (typeof msg.token !== "string" || !/^FrameonMark-[0-9a-f]{16}$/.test(msg.token)) {
          throw new Error("영상 창 식별자가 올바르지 않습니다.");
        }
        if (!active) throw new Error("영상 창에서만 사용할 수 있습니다.");
        mark(msg.token);
      } else if (msg.method === "unmark") unmark();
      else if (msg.method === "stop") stop();
      else if (msg.method !== "ready") throw new Error("알 수 없는 플레이어 작업입니다.");
      respond({...result, active});
    } catch (error) { respond({ok: false, message: error.message}); }
  }
  const siteOrigin = location.protocol + "//" + location.hostname + "/*";
  function disableSite() {
    if (lifetime.signal.aborted) return;
    stop();
    lifetime.abort();
    chrome.runtime.onMessage.removeListener(onPlayerMessage);
    chrome.runtime.onMessage.removeListener(onRemove);
    delete globalThis.broadcastPlatforms;
    delete globalThis.broadcastPlayer;
  }
  function onRemove(msg, sender, respond) {
    if (sender.id !== chrome.runtime.id || msg.action !== "disableSite") return;
    if (msg.origin !== siteOrigin && !(Array.isArray(msg.origins) && msg.origins.includes(siteOrigin))) return;
    disableSite();
    respond({disabled: true, origin: siteOrigin});
  }
  chrome.runtime.onMessage.addListener(onPlayerMessage);
  chrome.runtime.onMessage.addListener(onRemove);
  globalThis.broadcastPlayer = {
    probe() {
      try {
        if (!scan().best) throw new Error("조작 가능한 플레이어를 찾지 못했습니다. 영상 페이지에서 플레이어가 표시된 뒤 다시 시도하세요.");
      } finally {
        if (active) syncBackground(discovery?.best);
      }
    },
    start(requirePlayer) {
      // An idle pagehide listener delays Chrome's normal window teardown. Do
      // not let a restore move a tab into an already closing source window.
      window.addEventListener("pagehide", stop);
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

