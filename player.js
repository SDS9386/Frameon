(() => {
  if (globalThis.broadcastPlayer) return;
  const platform = Object.values(globalThis.broadcastPlatforms).find(p => p.hosts.includes(location.hostname));
  if (!platform) return;
  const lifetime = new AbortController();
  let active = false;
  let selection = null;
  // The selected broadcast never borrows an ad's media ID, source, or stream.
  let entry = null;
  let openRequest = null;
  let openingOwner = null;
  let entryDirty = false;
  let entryDeadline;
  let entryLost = false;
  let pendingNavigation = null;
  let navigationTimer;
  let frameNavigation, embedNavigation;
  const pendingShadowHosts = new Map();
  let checkedHosts = new WeakSet();
  const maxShadowHosts = 200;
  let shadowTimer;
  let discovery = null;
  let needsDiscovery = true;
  const promoted = new Set();
  let timer;
  let refreshPending = false;
  let visibilityDirty = false;
  let transitionsDirty = false;
  let layoutDirty = false;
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
  let sessionId = 0;
  let bgBypass = false;
  let pointerInside = false;
  let panelCovered = false;
  const hoverEvents = ["pointermove", "pointerover", "pointerenter", "mouseover"];
  let moreButton, bypassButton, tools;
  let swapButton, swapPicker, pendingSwap, pickerMode;
  let label;
  const observers = new Map();
  const frameListeners = new Set();
  const visibilityAttributes = new Set(["class", "style", "hidden", "aria-hidden", "data-state"]);
  const identityAttributes = ["data-video-id", "data-content-id", ...(platform.identityAttributes || [])];
  const attributeFilter = ["controls", "src", "srcdoc", "id", ...visibilityAttributes, "popover", ...identityAttributes,
    "video-id", "is-active", "data-ad", "data-ad-id"];
  const treeOptions = {subtree: true, childList: true};
  const discoveryOptions = {...treeOptions, attributes: true, attributeFilter};
  const linkAttributes = ["aria-controls", "aria-owns", "popovertarget"];
  const controlAttributes = ["aria-label", "title", "role", "type", ...linkAttributes, "data-control", "data-controls",
    ...(platform.discoveryAttributes || [])];
  const searchOptions = {...discoveryOptions, attributeFilter: [...attributeFilter, ...controlAttributes]};
  const playerAttributes = new MutationObserver(onChanges);
  const sheetObserver = new MutationObserver(() => onSheetChange());
  const sheetSelector = 'style,link[rel~="stylesheet" i]';
  function isSheet(el) {
    return el.localName === "style" || (el.localName === "link" && el.matches(sheetSelector));
  }
  function onSheetChange(remeasure = true) {
    if (!active) return;
    if (remeasure) transitionsDirty = true;
    if (discovery?.best) {
      if (remeasure && discovery.best.scope) layoutDirty = true;
      visibilityDirty = true;
      armTimer();
    } else if (discovery?.hiddenVisibility?.size) discoverSoon();
  }
  function onSheetLoad(event) {
    if (!isSheet(event.target)) return;
    observeSheet(event.target);
    onSheetChange();
  }
  function observeSheet(sheet) {
    // MutationObserver keeps weak references to its targets. Replacing a
    // stylesheet doesn't require re-registering every sheet in every root.
    sheetObserver.observe(sheet, {subtree: true, characterData: true, childList: true,
      attributes: true, attributeFilter: ["rel", "href", "disabled", "media", "type"]});
  }
  const resizeSignals = new WeakSet();
  const resizeBefore = new Map();
  const visualEvents = ["transitionend", "transitioncancel", "animationend", "animationcancel"];
  let resizeFrame = 0;
  function onVisualChange(event) {
    if (resizeSignals.has(event)) return;
    if (event.type === "resize" && event.isTrusted) {
      for (const node of resizeBefore.keys()) if (node.ownerDocument.defaultView === event.target) resizeBefore.delete(node);
    }
    if (event.type !== "resize") {
      if (menuAncestors.has(event.target)) syncMenus();
      if (!attributeTargets.has(event.target)) return;
    }
    const best = discovery?.best;
    onSheetChange(event.type === "resize" && event.isTrusted && !!best &&
      (best.player.ownerDocument.defaultView === event.target ||
       best.enclosing.some(frame => frame.ownerDocument.defaultView === event.target)));
  }
  function onFullscreenChange() {
    if (document.fullscreenElement) showHint(false);
  }
  const waitingSizes = new ResizeObserver(entries => {
    if (!active) return;
    const best = discovery?.best;
    if (entry && entries.some(({target}) => entry.collapsed.has(target) && !isCollapsed(target))) {
      checkEntry();
    }
    if (entries.some(({target}) => {
      const collapsed = isCollapsed(target);
      return best ? collapsed && (best.media === target || best.enclosing.includes(target)) : !collapsed;
    })) discoverSoon();
  });
  // CSSOM edits (insertRule, replaceSync) need not mutate a <style> node or
  // change any dimensions. Treat visibility notifications only as a signal
  // to recheck CSS, never as a reason to reject an offscreen video.
  const visibilityTargets = new Set();
  const visibilityEvents = ["timeupdate", "playing", "play", "pause", "loadedmetadata", "pointerdown", "click", "keydown", "input"];
  function signalVisibility() {
    if (!active || (!discovery?.best && !discovery?.hiddenVisibility?.size)) return;
    visibilityDirty = true;
    armTimer();
  }
  // :has() and sibling combinators can hide a player without mutating it.
  // Watch direct siblings of the composed path, never entire chat subtrees.
  const siblingObserver = new MutationObserver(changes => {
    if (changes.some(({target}) => attributeTargets.has(parent(target)))) {
      transitionsDirty = true;
      signalVisibility();
    }
  });
  function observeSibling(el) {
    if (el !== panel && !attributeTargets.has(el) && attributeTargets.has(parent(el))) {
      siblingObserver.observe(el, {attributes: true, attributeFilter: ["class", "id", "hidden", "data-state"]});
    }
  }
  // Occlusion and translucent frames can keep isVisible false across CSSOM
  // edits. Let Chrome emit transitionend for visibility alone on those nodes.
  // A zero-specificity layer yields to the site's own transition rules.
  // An author transition may replace that signal when a class changes.
  const visibilitySheets = new Map();
  let nextVisibility = 0;
  function syncVisibilityTransition(el, watch) {
    const view = el.ownerDocument.defaultView;
    if (!view || !el.isConnected) return;
    if (watch.inline && Object.entries(watch.inline).every(([name, value]) =>
      el.style.getPropertyValue(name) === value && el.style.getPropertyPriority(name))) return;
    // Drop our override before reading the site's current transition list.
    const rule = watch.sheet.cssRules[0].cssRules[0].style;
    if (rule.getPropertyPriority("transition-property")) rule.transition = "visibility 1ms";
    const css = view.getComputedStyle(el);
    const props = css.transitionProperty.split(", ");
    const index = Math.max(props.lastIndexOf("all"), props.lastIndexOf("visibility"));
    if (index >= 0) {
      // The last matching entry wins. A nonzero delay also fires events
      // with zero duration, but "all 0s" alone never emits transitionend.
      const durations = css.transitionDuration.split(", "), delays = css.transitionDelay.split(", ");
      if (parseFloat(durations[index % durations.length]) + parseFloat(delays[index % delays.length]) > 0) return;
    }
    const site = css.transitionProperty === "none" ? "" : css.transition + ", ";
    const transition = site + "visibility 1ms";
    rule.setProperty("transition", transition, "important");
    // Important inline declarations need the same reversible override as layout.
    if (el.style.getPropertyPriority("transition-property") || el.style.getPropertyPriority("transition-duration")) {
      watch.inline = longhands({transition});
      if (applied.has(el)) rememberSiteChanges(el, applied.get(el));
      applyStyle(el, watch.inline);
    }
  }
  function watchOccluded(el) {
    const root = el.getRootNode(), view = el.ownerDocument.defaultView;
    if (!view || !root.adoptedStyleSheets || visibilitySheets.has(el)) return;
    const sheet = new view.CSSStyleSheet();
    const id = String(++nextVisibility);
    const selector = ':where([' + visibilityStamp + '="' + id + '"])';
    sheet.replaceSync("@layer { " + selector + " { transition: visibility 1ms; } }");
    const watch = {root, sheet};
    root.adoptedStyleSheets.push(sheet);
    visibilitySheets.set(el, watch);
    el.setAttribute(visibilityStamp, id);
    syncVisibilityTransition(el, watch);
  }
  const visibilityObserver = new IntersectionObserver(entries => {
    if (!active) return;
    for (const {target, isVisible} of entries) {
      if (!visibilityTargets.has(target) || !target.isConnected) continue;
      if (!isVisible) watchOccluded(target);
      if (entry?.hidden.includes(target) || (discovery?.best ? !isVisible : isVisible)) signalVisibility();
    }
  }, {trackVisibility: true, delay: 150});
  function watchVisibility(best) {
    const next = new Set(best ? [best.media, best.player, best.stage, ...best.enclosing].filter(el => el?.isConnected) : []);
    if (entry) for (const node of entry.hidden) if (node.isConnected) next.add(node);
    for (const el of visibilityTargets) {
      const watch = visibilitySheets.get(el);
      if (!next.has(el) || (watch && watch.root !== el.getRootNode())) {
        visibilityObserver.unobserve(el);
        el.removeAttribute(visibilityStamp);
        visibilityTargets.delete(el);
        if (watch) {
          const sheets = watch.root.adoptedStyleSheets;
          const index = sheets.indexOf(watch.sheet);
          if (index >= 0) sheets.splice(index, 1);
          visibilitySheets.delete(el);
        }
      }
    }
    for (const el of next) {
      if (!visibilityTargets.has(el)) visibilityObserver.observe(el);
      visibilityTargets.add(el);
    }
  }
  const waitingPopovers = new MutationObserver(changes => {
    if (changes.some(change => !change.target.hasAttribute("popover"))) discoverSoon();
  });
  let attributeTargets = new Set();
  let rootOptions = searchOptions;
  function handleEscape(event) {
    if (!active || event.key !== "Escape" || event.isComposing || event.defaultPrevented || document.fullscreenElement ||
        event.target?.ownerDocument?.fullscreenElement) return;
    if (swapPicker && !swapPicker.hidden) {
      event.preventDefault();
      event.stopImmediatePropagation();
      setSwapPickerOpen(false);
      swapButton.focus({preventScroll: true});
      return;
    }
    if (siteMenuOpen(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.repeat) windowAction("restore", true);
  }

  function detachRoot(root, observer) {
    observer.disconnect();
    if (root.nodeType === Node.DOCUMENT_NODE || root.mode === "closed") {
      for (const type of menuEvents) root.removeEventListener(type, onMenuInput, true);
      if (root !== document) root.removeEventListener("click", handlePopupClick, true);
    }
    root.removeEventListener("toggle", onPortalChange, true);
    root.removeEventListener("close", onPortalChange, true);
    root.removeEventListener("beforetoggle", onPortalChange, true);
    for (const type of visualEvents) root.removeEventListener(type, onVisualChange, true);
    for (const type of visibilityEvents) root.removeEventListener(type, signalVisibility, true);
    root.removeEventListener("fullscreenchange", onFullscreenChange, true);
    root.defaultView?.removeEventListener("resize", onVisualChange);
    root.removeEventListener("slotchange", onSlotChange);
    for (const type of hoverEvents) root.defaultView?.removeEventListener(type, trackPointer, true);
    if (root === document) root.removeEventListener("pointerleave", leaveDocument);
    root.removeEventListener("loadedmetadata", onMetadata, true);
    root.removeEventListener("load", onSheetLoad, true);
    if (root.nodeType === Node.DOCUMENT_NODE && root !== document) {
      root.removeEventListener("keydown", handleEscape, true);
    }
  }
  const applied = new Map();

  function matchesPlatformFrame(el) {
    const raw = el.getAttribute("src");
    if (!raw || el.hasAttribute("srcdoc") || excludedFrame(el)) return false;
    try {
      const u = new URL(raw, el.ownerDocument.baseURI);
      if (platform.embeds?.has(u.hostname)) {
        const nonVideo = /(?:^|[\s_-])(?:maps?|captcha|recaptcha|checkout|payments?|pay|login|signin|auth|social|widgets?)(?:$|[\s_-])|지도|결제|로그인/i;
        if (nonVideo.test([el.name, el.title, el.getAttribute("aria-label")].join(" ")) ||
            inRegion(el, "[inert],[role=dialog]", nonVideo) || isAuxiliary(el)) return false;
      }
      return u.protocol === "https:" && !u.port && !u.username && !u.password && platform.matchFrame(u);
    } catch { return false; }
  }
  function excludedFrame(el) {
    const label = [el.name, el.title, el.getAttribute("aria-label")].join(" ");
    return chatName.test(label) || adName.test(label) || isPreview(el) || inChat(el) ||
      inAdRegion(el) || imaFrame(el);
  }

  function isCollapsed(el) {
    const rect = el.getBoundingClientRect();
    // The default iframe border makes a 1px tracking pixel look 5px wide.
    return !rect.width || !rect.height || (el.localName === "iframe" &&
      (el.clientWidth <= 1 || el.clientHeight <= 1 || rect.width <= 1 || rect.height <= 1));
  }
  function isVisible(el) {
    const style = el.ownerDocument.defaultView?.getComputedStyle(el);
    return style?.visibility === "visible" && style.contentVisibility !== "hidden" &&
      (style.display === "contents" || el.checkVisibility?.() !== false);
  }
  function visiblePath(media, player, stage, enclosing) {
    return isVisible(media) && (player === media || isVisible(player)) &&
      (stage === player || stage === media || isVisible(stage)) && enclosing.every(isVisible);
  }
  function isOpaque(media) {
    for (let el = media; el; el = composedParent(el)) {
      if (el.nodeType === Node.ELEMENT_NODE && el.ownerDocument.defaultView?.getComputedStyle(el).opacity === "0") return false;
    }
    return true;
  }

  const controlsSelector = 'button,[role=button],[role=slider],input[type=range],[data-plyr],[data-control],[aria-controls],' +
    'media-play-button,media-mute-button,media-volume-slider,media-time-slider';
  const labelSelector = ':is(div,span):is([aria-label],[title])';
  const stopName = /^(?:일시\s*)?정지(?:\s*(?:\([^()（）]+\)|（[^()（）]+）))?$/;
  const fullscreenName = /^(?:풀\s*스크린|화면\s*확대|全画面|フルスクリーン|全屏|전체\s*화면(?:\s*(?:모드|(?:으로\s*)?(?:보기|전환)|종료|해제))?|(?:(?:enter|exit|toggle|watch\s+in)\s+)?full\s*screen(?:\s+mode)?)(?:\s*[(（](?:f|f11|esc|escape|alt\s*\+\s*enter)[)）]|\s+(?:keyboard\s+shortcut|단축키)\s+f)?$/i;
  const conflictingScreen = /극장|영화관|미니|채팅|공유|다운로드|화면\s*속\s*화면|웹\s*전체|网页全屏|画中画|theat(?:er|re)|mini|chat|picture[\s-]*in[\s-]*picture|\b(?:pip|share|download|web[\s-]*full[\s-]*screen)\b/i;
  const controlBars = '.control-bar,.control_bar,.controlbar,.controls,.player-controls,.video-controls,' +
    '[role=toolbar],[data-controls],[class*="control-bar"],[class*="control_bar"]';
  const controlHints = [controlsSelector, labelSelector, controlBars, platform.controlBars, platform.fullscreenButton].join(",");
  const adapterControls = [controlBars, platform.controlBars, platform.fullscreenButton].join(",");
  const boundary = 'html,body,main,nav,aside,header,footer,#app,#root,#__next,[role=main],[role=navigation],' +
    '[role=complementary],[role=feed],[role=log],[role=list],[role=listitem],ytd-watch-grid,ytd-watch-flexy,' +
    'ytd-reel-video-renderer,ytm-reel-video-renderer';
  const unrelated = /(?:^|[\s_-])(?:chat|chatroom|chatting|sidebar|comments?|recommend(?:ed|ations?)?|playlist|feed|cards?|ads?|advert(?:ising)?)(?:$|[\s_-])/i;
  // A chat toggle is an action. A wrapper such as playlist-controls needs
  // adapter or media evidence in its own branch before it can be promoted.
  const directControl = 'button,a[href],input,select,[role=button],[role=slider],[role=link]';
  const namedControls = /(?:^|[\s_-])(?:playlist|chat|comments?|feed|cards?)[_-](?:controls?|control[_-]?bar|toolbar)(?:$|[\s_-])/i;
  const chatName = /(?:^|[\s_-])(?:chat|livechat|chatroom|chatting|comments?)(?:$|[\s_-])|채팅|댓글/i;
  // A page can advertise chat state on any layout ancestor. Discard only
  // the state class, retaining a separate .chat, container ID or role=log.
  const chatState = /(?:^|\s)(?:\S+[-_])?(?:(?:has|with|without|no|show|hide)[-_]chat(?:ting)?|chat(?:ting)?[-_](?:open|opened|closed|visible|hidden|shown|enabled|disabled|expanded|collapsed))(?=\s|$)/gi;
  const adName = /(?:^|[\s_-])(?:ads?|advert(?:ising|isement)?)(?:$|[\s_-])|광고/i;
  const playerSelector = platform.players.join(",");
  const adTokens = /^(?:ad-playing|ad-showing|ad-interrupting|ad-loading|has-ad|flag-ads|vjs-ad-playing|vjs-ad-loading|jw-flag-ads)$/i;
  const adStateSelector = [platform.adState, ".ad-playing,.ad-showing,.ad-interrupting,.ad-loading,.has-ad,.flag-ads"]
    .filter(Boolean).join(",");
  const adLayers = [platform.adLayers, ".ad-video,.ad_container,.ad-container,.ad_area,.ad-layer,.ad-overlay," +
    ".ad-player,.ad-slot,.ad-banner,.ima-ad-container,#adLayer,#adPlayer,[data-ad],[data-ad-id]"]
    .filter(Boolean).join(",");
  function adState(el) {
    return el.localName !== "video" && el.matches(adStateSelector) && el.matches(playerSelector);
  }
  function controlName(node) {
    let classes = node.getAttribute("class") || "";
    // Only a recognized player can own a state token. Never mask a separate
    // ad slot on the same element, its ID, or any surrounding ad container.
    if (/ad/i.test(classes) && adState(node)) classes = classes.split(/\s+/).filter(c => !adTokens.test(c)).join(" ");
    return node.id + " " + (/chat/i.test(classes) ? classes.replace(chatState, "") : classes);
  }
  function imaFrame(el) {
    if (el.localName !== "iframe" || el.hasAttribute("srcdoc")) return false;
    try { return new URL(el.src).origin === "https://imasdk.googleapis.com"; }
    catch { return false; }
  }
  function adNode(node) {
    return node.matches(adLayers) || adName.test(controlName(node)) ||
      (adState(node) && (isAuxiliary(node) || inRegion(node, "dialog,[role=dialog],[inert]"))) ||
      (node.localName === "video" && adName.test([node.title, node.getAttribute("aria-label")].join(" ")));
  }
  function inAdRegion(el) {
    for (let node = el; node; node = composedParent(node)) {
      if (node.nodeType === Node.ELEMENT_NODE && adNode(node)) return true;
    }
    return false;
  }
  function inRegion(el, selector, name) {
    for (let node = el; node; node = composedParent(node)) {
      if (node.nodeType === Node.ELEMENT_NODE && (node.matches(selector) || name?.test(controlName(node)))) return true;
    }
    return false;
  }
  function isPreview(el) {
    return platform.preview && inRegion(el, platform.preview);
  }
  function inChat(el) {
    return inRegion(el, "[role=log]", chatName);
  }
  function inFeed(el) {
    // Activity effects can carry the broadcast's own ID. Unlike an aside
    // with a dedicated player, they cannot be a navigation destination.
    return inChat(el) || inRegion(el, "[role=feed],[data-gift],[data-badge]",
      /(?:^|[\s_-])(?:feed|cards?|gifts?|badges?)(?:$|[\s_-])/i);
  }
  function isAuxiliary(el) {
    // A playlist is also a legitimate destination for a new main video.
    return inFeed(el) || inRegion(el, "aside,nav,[role=complementary],[role=navigation],[data-ad],[data-ad-id]",
      /(?:^|[\s_-])(?:aside|sidebar|recommend(?:ed|ations?)?|ads?|advert(?:ising|isement)?)(?:$|[\s_-])/i);
  }
  function controlBranch(node) {
    if (node.matches(boundary)) return "blocked";
    const name = controlName(node);
    if (!unrelated.test(name) || node.matches(directControl)) return "normal";
    return namedControls.test(name) ? "ambiguous" : "blocked";
  }
  // The page hides both the shadow root and the assignedSlot of projected
  // children in closed mode. Remember only positive results: a host can
  // upgrade after discovery. Never enter Frameon's own closed panel.
  const closedRoots = new WeakMap();
  function shadowOf(el) {
    if (el?.nodeType !== Node.ELEMENT_NODE || el === panel || (panelRoot && el.getRootNode() === panelRoot)) return null;
    try {
      const root = el.shadowRoot || closedRoots.get(el) || globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el);
      if (root?.mode === "closed") closedRoots.set(el, root);
      return root;
    } catch { return null; }
  }
  function slotOf(node) {
    const slot = node.assignedSlot;
    if (slot) return slot;
    const root = closedRoots.get(node.parentElement);
    if (root) {
      for (const candidate of root.querySelectorAll("slot")) {
        if (root.slotAssignment === "manual" ? candidate.assignedNodes().includes(node) :
            candidate.name === (node.slot || "")) return candidate;
      }
    }
  }
  function childrenOf(node) {
    if (node.localName === "slot") {
      const assigned = node.assignedElements();
      if (assigned.length) return assigned;
    }
    return (shadowOf(node) || node).children;
  }
  function buttonCaption(el) {
    if (!el.matches("button,[role=button],div,span,a")) return "";
    // A short text label is often wrapped for styling. An icon, hidden hint
    // or a second action inside the button is not its visible caption.
    let child = el;
    for (let depth = 0; child.childElementCount; depth++) {
      if (depth >= 3 || child.childElementCount !== 1) return "";
      child = child.firstElementChild;
      if (!child.matches("span,div,b,strong,em") ||
          child.matches('[hidden],[aria-hidden=true],[role=img],.icon,[class*="-icon"],[aria-label],[title]')) return "";
    }
    const text = el.textContent;
    return text.length <= 48 ? text.trim() : "";
  }
  function controlKind(el) {
    const label = (el.getAttribute("aria-label") || el.title || "").trim();
    const caption = buttonCaption(el);
    if (conflictingScreen.test(label) || conflictingScreen.test(el.title) || conflictingScreen.test(caption)) return "conflict";
    if (fullscreenName.test(label || caption)) return "screen";
    const name = [el.getAttribute("aria-label"), el.getAttribute("title"), el.getAttribute("data-plyr"),
      el.getAttribute("data-control"), el.getAttribute("data-action"), el.getAttribute("data-a-target"),
      el.getAttribute("class"), !el.childElementCount && el.textContent?.slice(0, 48),
      el.localName.startsWith("media-") && el.localName].filter(Boolean).join(" ");
    if (/\b(?:mute|unmute|volume|sound)\b|소리|음소거|음량|볼륨/i.test(name)) return "volume";
    if (/\b(?:seek|scrub|timeline|progress|time slider)\b|탐색|진행|재생\s*위치/i.test(name)) return "seek";
    if (/\b(?:settings|speed|quality|captions?|subtitles?|pip)\b|설정|화질|배속|재생\s*속도|자막/i.test(name)) return "options";
    // A standalone stop action can carry a shortcut, unlike e.g. "계정 정지".
    if (/\b(?:play|pause|playback-toggle)\b|재생/i.test(name) || stopName.test(label || caption)) return "play";
    if (el.matches(platform.fullscreenButton)) return "screen";
  }
  function useInnerStage(scope, player) {
    scope.stage = player;
    for (const layer of scope.layers.keys()) {
      if (!withinPlayer(layer, player)) scope.layers.delete(layer);
    }
  }
  const iconActions = 'button,[role=button],[tabindex]:not([tabindex="-1"]),[onclick]';
  const mediaReadout = /^(?:\d+(?:\.\d+)?\s*[x×]|(?:\d+:)?\d{1,2}:\d{2}(?:\s*\/\s*(?:\d+:)?\d{1,2}:\d{2})?)$/i;
  function iconMedia(media) {
    const playing = !media.paused && !media.ended;
    const audible = !media.muted && media.volume > 0;
    if ((!playing && !audible) || (media.loop && media.muted) || audioOnly(media)) return false;
    if (!(media.currentSrc || media.srcObject || media.readyState >= 1 ||
          (media.src && media.getAttribute("src")?.trim() !== ""))) return false;
    const duration = media.duration;
    if (!(duration > 10 || (Number.isNaN(duration) &&
          (media.srcObject || (playing && audible && media.readyState < 1))))) return false;
    if (isAuxiliary(media) || inRegion(media, "[inert]", adName)) return false;
    const {width, height} = media.getBoundingClientRect();
    return Math.min(width, height) >= 160 && width * height >= 57600;
  }
  function iconActionKind(el, css, kind) {
    if (el.matches("[role=slider],input[type=range]")) return "slider";
    // Focusability or a pointer cursor alone is not a media signal. Reject
    // ordinary page actions even if their caption is preceded by an SVG.
    const action = el.matches(iconActions);
    if (!action && !(el.childElementCount === 1 && (el.matches("a[href]") || css.cursor === "pointer"))) return;
    const label = (el.getAttribute("aria-label") || el.getAttribute("title") || "").trim();
    if (label && !kind && !mediaReadout.test(label)) return;
    const text = el.textContent.trim();
    if (text) return action && mediaReadout.test(text) ? "readout" : undefined;
    if (el.matches("svg,i,img") || el.querySelector("svg,i,img,[role=img],.icon") ||
        css.backgroundImage.startsWith("url(") || css.maskImage?.startsWith("url(")) return "icon";
  }
  function adjacentAction(el, bounds) {
    const box = el.getBoundingClientRect();
    // A page shell can contain two actions several screens away. Allow a
    // gap of one control row on any side, independent of the scroll offset.
    const gap = Math.max(48, box.height);
    return box.width > 0 && box.height > 0 && box.left <= bounds.right + gap && box.right >= bounds.left - gap &&
      box.top <= bounds.bottom + gap && box.bottom >= bounds.top - gap;
  }
  // Only compare surfaces sharing a single custom player. Never discard a
  // candidate merely because it is offscreen, transparent, muted or small.
  function companionSurface(video, ranking = false) {
    if (video.controls || explicitId(video) || video.matches("[aria-controls],[role=button],[tabindex]:not([tabindex='-1'])") ||
        isAuxiliary(video) || inAdRegion(video)) return false;
    const view = video.ownerDocument.defaultView;
    const css = view.getComputedStyle(video);
    const rect = video.getBoundingClientRect();
    const hidden = !isVisible(video) || (!rect.width && !rect.height);
    // A hidden standby can be armed for autoplay before it has any source.
    const dormant = video.paused && !video.srcObject && !video.currentTime && !video.played.length &&
      (!video.autoplay || (hidden && video.readyState === 0 &&
        !video.currentSrc && !video.src && !video.querySelector("source[src]")));
    const passive = css.pointerEvents === "none";
    const blurred = /blur\((?!0px\))/.test(css.filter);
    const decoration = passive && (blurred || video.matches('[aria-hidden="true"],[role=presentation]')) &&
      (Number(css.opacity) <= .5 || video.muted);
    // A playing thumbnail can lose a ranking tie inside a known owner,
    // but cannot justify inferring a generic player across two live streams.
    const tiny = (ranking || dormant) && passive && video.muted &&
      rect.width > 0 && rect.height > 0 && rect.width <= 120 && rect.height <= 90;
    if (!(hidden ? dormant : decoration || tiny || (dormant && passive && css.opacity === "0"))) return false;
    if (video.id && video.getRootNode().querySelector('[aria-controls~="' + CSS.escape(video.id) + '"]')) return false;
    return true;
  }
  function mainSurface(media) {
    const {width, height} = media.getBoundingClientRect();
    return Math.min(width, height) >= 160 && width * height >= 57600 && isVisible(media);
  }
  // Inspect only the sibling branches on this video's composed path. A budget
  // exhausted by a page shell is not evidence that it is safe to promote it.
  function controlScope(media, player, icons = false) {
    const layers = new Map(), watched = new Set(), parents = new Set();
    const excluded = new Set();
    const nearby = new Set(), dedicated = new Set();
    const adjacent = new Map(), nearbyKinds = new Set();
    let truncated = false, blocked = false;
    let inferred = false;
    let actionCount = 0, hasIconOrSlider = false;
    let companions;
    function singleVideo(container) {
      // The composed walk can visit a slotted companion outside this DOM
      // subtree. Discount only the exact nodes it already classified.
      for (const video of container.querySelectorAll("video")) {
        if (video !== media && !companions?.has(video)) return false;
      }
      return true;
    }
    const bounds = icons && media.getBoundingClientRect();
    let stage = player, outside = !player || player === media, depth = 0, budget = 240;
    for (let branch = media, container; (container = parent(branch)); branch = container) {
      if (outside && ++depth > (player && player !== media ? 2 : 12)) break;
      const outerBranch = outside && controlBranch(container);
      if (outerBranch === "blocked") break;
      const bars = [], kinds = new Set();
      let specificBar = false, linked = false, local = false, allowance, evidence = 0;
      function inspect(el, level, ambiguousParent = false) {
        budget--;
        allowance--;
        if (el === panel || el.localName === "script" || el.localName === "style") return false;
        const branch = controlBranch(el);
        // Decorative ads and dormant embeds are not alternative players.
        // Never collect button evidence from those subtrees.
        if (el.matches(".ads") || (platform.controlDecorations && el.matches(platform.controlDecorations)) ||
            (el.localName === "iframe" && (!isVisible(el) || isCollapsed(el)))) return false;
        if (!outside && (el.matches(adLayers) || imaFrame(el)) && trustedOwner(player)) return false;
        // A chat beside this video's controls is a separate branch. Keep
        // its actions out of discovery and remove its column while expanded.
        if (!ambiguousParent && (el.matches("[role=log]") ||
            (chatName.test(controlName(el)) && branch !== "ambiguous" && !el.matches(directControl)))) {
          excluded.add(el);
          return false;
        }
        if (el.localName === "video" && outside && platform.id === "custom" && branch === "normal" &&
            !ambiguousParent && companionSurface(el) && explicitPlayer(el) === explicitPlayer(media) &&
            mainSurface(media) && !companionSurface(media)) {
          (companions ??= new Set()).add(el);
          return false;
        }
        if (el.localName === "video" || el.localName === "iframe" ||
            (branch === "blocked" && el.localName !== "footer")) {
          blocked = true;
          return false;
        }
        const specific = el.matches(platform.controlBars);
        const ambiguous = branch === "ambiguous";
        const before = evidence;
        const bar = specific || el.matches(controlBars);
        const caption = el.matches(labelSelector) || (!el.childElementCount && el.matches("span,div") &&
          !el.matches("[aria-hidden=true],[hidden]") && fullscreenName.test(buttonCaption(el)));
        const action = el.matches(controlsSelector) || el.matches(platform.fullscreenButton);
        if (action || caption || bar || level <= 1) watched.add(el);
        if (level <= 1 || el.localName.includes("-")) {
          nearby.add(el);
          if (bar || el.matches(platform.fullscreenButton)) dedicated.add(el);
        }
        const kind = (action || caption) && controlKind(el);
        if (kind === "conflict" || (kind === "screen" && inChat(el) && !inChat(media))) return false;
        if (icons) {
          if (branch !== "normal" || isAuxiliary(el) ||
              el.matches("[hidden],[inert],:disabled,[disabled],[aria-disabled=true]")) return false;
          const css = el.ownerDocument.defaultView.getComputedStyle(el);
          if (css.opacity === "0") return false;
          const type = iconActionKind(el, css, kind);
          if (type) {
            // Stop at the action. A focusable SVG inside a button is not a
            // second control. Offscreen controls still have a rendered box.
            if (css.pointerEvents === "none" || !isVisible(el) || !adjacentAction(el, bounds)) return false;
            watched.add(el);
            actionCount++;
            if (type === "icon" || type === "slider") hasIconOrSlider = true;
            return true;
          }
          if (el.matches("button,[role=button],a[href]")) return false;
        }
        const controlsMedia = media.id && el.getAttribute("aria-controls")?.split(/\s+/).includes(media.id);
        if (kind) kinds.add(kind);
        if (controlsMedia) linked = true;
        if (specific || controlsMedia) evidence++;
        let found = !icons && !!(kind || controlsMedia);
        if (icons || !action || ambiguous) {
          for (const child of childrenOf(el)) {
            if (allowance <= 0 || level >= 12) { truncated = true; break; }
            if (inspect(child, level + 1, ambiguousParent || ambiguous)) found = true;
          }
        }
        if (icons) return found;
        if (ambiguous && evidence === before) blocked = true;
        if (el.localName === "footer" && !bar && !local && !linked) blocked = true;
        // Native players can attach actions directly to icons in .controls.
        // Keep the bar in the same top layer so it can actually receive clicks.
        if (bar && (found || (media.controls &&
            ((el.matches(".controls") && el.childElementCount) || el.querySelector(controlsSelector))))) {
          local = true;
          found = true;
        }
        if (specific) specificBar = true;
        return found || specific;
      }
      parents.add(container);
      // Visit explicit controls first. Reserve at least one inspection per
      // sibling and bound a single badge/overlay subtree independently.
      const priority = [], rest = [];
      for (const sibling of childrenOf(container)) {
        if (sibling === branch) continue;
        if (priority.length + rest.length >= budget) { truncated = true; break; }
        const direct = sibling.matches(platform.controlBars) ||
          (media.id && sibling.getAttribute("aria-controls")?.split(/\s+/).includes(media.id));
        (direct ? priority : rest).push(sibling);
      }
      let remaining = priority.length + rest.length;
      for (const sibling of priority.concat(rest)) {
        remaining--;
        allowance = Math.min(80, budget - remaining);
        if (inspect(sibling, 0)) bars.push(sibling);
      }
      if (outside && blocked) break;
      if (icons) {
        // Keep the nearest complete, single-video scope. Unlike a named
        // toolbar, two anonymous actions cannot justify a partial walk.
        if (truncated || outerBranch !== "normal") break;
        if (bars.length) layers.set(container, {branch, bars});
        // Time and speed readouts can support a control, but a pair of
        // appointment times by itself is not a player toolbar.
        if (hasIconOrSlider && actionCount >= 2) {
          stage = container.localName === "slot" ? container.getRootNode().host || container : container;
          break;
        }
        continue;
      }
      if (outside && outerBranch === "normal" && bars.length) {
        for (const kind of ["play", "volume", "seek"]) if (kinds.has(kind)) nearbyKinds.add(kind);
      }
      const pair = nearbyKinds.size >= 2;
      const clickLayer = media.controls && kinds.has("play") && bars.some(bar => {
        const view = media.ownerDocument.defaultView;
        return /^(absolute|fixed)$/.test(view.getComputedStyle(bar).position) &&
          (view.getComputedStyle(media).pointerEvents === "none" ||
            bar.getBoundingClientRect().height >= media.getBoundingClientRect().height * .7);
      });
      // After finding an inner overlay, only an adapter-specific or explicitly
      // linked outer bar can justify expanding beyond the identified player.
      // A long unrelated badge branch must not erase positive evidence from
      // the other branches. Before inferring a truncated shell, rule out a
      // second video that the bounded walk might have missed.
      const generic = outerBranch === "normal" && (!layers.size || (media.controls && local)) &&
        (pair || kinds.has("screen") || local || clickLayer);
      if (bars.length && (!outside || specificBar || linked ||
          (generic && (!truncated || singleVideo(container))))) {
        // Only a slot in a shadow tree projects into a host. A light DOM
        // slot can instead contain the video and toolbar directly.
        if (outside) {
          stage = container.localName === "slot" ? container.getRootNode().host || container : container;
          inferred = !player && !specificBar && !pair && !local;
          for (const [node, layer] of adjacent) layers.set(node, layer);
        }
        layers.set(container, {branch, bars});
        if (outside && stage) break;
      } else if (outside && nearbyKinds.size && bars.length && outerBranch === "normal") {
        adjacent.set(container, {branch, bars});
      }
      if (container === player) {
        outside = true;
        if (blocked) break;
      }
      if (budget <= 0) { truncated = true; break; }
    }
    // An outer toolbar is optional. Never take ownership of the site's
    // popover or disqualify an explicitly visible inner player with it.
    const scope = {stage, layers, watched, parents, nearby, dedicated, excluded, truncated, blocked, inferred, icons,
      companions: companions?.size || 0};
    if (player && stage !== player && !promoted.has(stage) &&
        (player.localName === platform.vime?.player || stage.hasAttribute("popover") || !isVisible(stage))) {
      useInnerStage(scope, player);
    }
    return scope;
  }
  function explicitPlayer(media) {
    for (const selector of platform.players) {
      for (let node = media; node; node = parent(node)) {
        if (node.matches(selector)) return node;
      }
    }
  }
  function playerForVideo(media, component) {
    if (isPreview(media) || inAdRegion(media)) return null;
    let player = component || explicitPlayer(media);
    if (!player && media.controls) player = media;
    const scope = controlScope(media, player);
    if (!scope.stage) return null;
    return {player: player || scope.stage, scope};
  }

  function audioOnly(media) {
    const stream = media.srcObject;
    return media.readyState >= 1 && stream?.getAudioTracks?.().length > 0 &&
      stream.getVideoTracks?.().length === 0 && media.videoWidth === 0;
  }

  function primaryFrameTarget(candidate) {
    return candidate.priority >= 0 && !isAuxiliary(candidate.media || candidate.player);
  }
  function vimeOwner(el) {
    if (!platform.vime) return;
    for (let node = parent(el); node; node = parent(node)) {
      if (node.localName === platform.vime.player) return node;
    }
  }
  function hoverCandidate(media, enclosing) {
    if (media.controls || media.muted && media.loop || isAuxiliary(media) || isPreview(media) ||
        inAdRegion(media) || inRegion(media, "[inert],dialog,[role=dialog]", /(?:^|[\s_-])preview(?:$|[\s_-])/i) ||
        audioOnly(media) || !isVisible(media) || !isOpaque(media) ||
        enclosing.some(f => !isVisible(f) || isCollapsed(f))) return false;
    const ready = media.readyState >= 1 || !media.paused && !media.ended;
    if (!ready || !(media.currentSrc || media.srcObject || media.getAttribute("src")?.trim())) return false;
    return mainSurface(media);
  }

  // Entry ads are a presentation of a particular player, never standalone
  // cycling candidates. A frame is only evidence on its parent's side.
  function trustedOwner(player) {
    return !player.matches("video,iframe") && player.matches(playerSelector) &&
      !isPreview(player) && !isAuxiliary(player) && !inAdRegion(player) &&
      !inRegion(player, "dialog,[role=dialog],[inert]");
  }
  function ownedBy(el, player) {
    for (let node = el; node; node = parent(node)) {
      if (node === player) return true;
      if (node.matches("aside,nav,[role=complementary],dialog,[role=dialog],article[data-ad-id],.ad-slot,.advertisement") ||
          (node.matches(".ad-banner") && (node !== el || node.matches("video,iframe") || node.querySelector("video,iframe"))) ||
          (node !== el && node.matches(playerSelector) && explicitPlayer(node) !== player && !inAdRegion(node))) return false;
    }
    return false;
  }
  function surfaceSize(el) {
    if (!isVisible(el)) return 0;
    const {width, height} = el.getBoundingClientRect();
    return width >= 160 && height >= 90 ? 2 : width && height ? 1 : 0;
  }
  function ownerKey(player) {
    const domId = explicitId(player);
    const route = platform.navigationId?.(new URL(player.ownerDocument.URL));
    // Do not ask an adapter to derive the broadcast identity from an ad.
    if (route && adState(player)) return route;
    return platform.contentId?.(player, player, domId) || domId || route || null;
  }
  function entryView(player, enclosing, candidates, previous) {
    if (!trustedOwner(player) || !isVisible(player) || enclosing.some(f => !isVisible(f) || isCollapsed(f))) return;
    const state = adState(player);
    const videos = [], ads = [], layers = [];
    for (const node of player.querySelectorAll("video,iframe," + adLayers)) {
      if (!ownedBy(node, player) || inFeed(node)) continue;
      if (node.localName === "video") {
        (inAdRegion(node) ? ads : videos).push(node);
      } else if (node.localName === "iframe" ? imaFrame(node) : !node.matches(directControl)) {
        layers.push(node);
      }
    }
    const marked = platform.mainVideo && videos.filter(v => v.matches(platform.mainVideo));
    const primary = marked?.length === 1 ? marked[0] : null;
    // Some Prism builds put the second video directly next to the named
    // content video without an ad wrapper.
    if (platform.id === "chzzk" && primary && videos.length === 2) {
      const other = videos.find(v => v !== primary);
      if (!other.paused && !other.ended && !explicitId(other)) {
        ads.push(other);
        videos.splice(videos.indexOf(other), 1);
      }
    }
    const playing = ads.some(v => !v.paused && !v.ended && surfaceSize(v) === 2);
    // YouTube leaves an empty ad-module mounted during ordinary playback.
    const surfaces = layers.filter(el => !el.querySelector("video,iframe") &&
      (!el.matches(".ytp-ad-module") || el.childElementCount));
    const overlay = surfaces.some(el => !el.matches(".ad-banner") && surfaceSize(el) === 2);
    const label = surfaces.some(el => el.matches(platform.adLayers) && surfaceSize(el));
    const own = candidates.filter(c => c.player === player && videos.includes(c.media));
    const main = own.find(c => c.media === primary) || (own.length === 1 ? own[0] : null);
    const visibleAd = playing || overlay || (own.length > 0 && (state || label));
    if (previous?.initial && !visibleAd) {
      const same = candidates.find(c => c.player === player && c.media === previous.initial);
      if (same) return {content: same};
    }
    if (!previous && !visibleAd) return;
    if (!previous && platform.id === "custom" && !videos.length && !state &&
        !(explicitId(player) && (overlay || ads.some(v => v.closest(adLayers))))) return;
    if (!previous && !main && surfaceSize(player) !== 2) return;
    const key = ownerKey(player);
    const original = primary || videos.find(v => v === selection?.best.media) ||
      (videos.length === 1 && (ads.length || overlay) ? videos[0] : null);
    const originalId = !state && explicitId(original);
    const expected = previous?.expected || key ||
      (originalId && (platform.contentId?.(player, original, originalId) || originalId)) || null;
    if (expected && key && expected !== key) return;
    const slot = previous?.slot;
    const retained = slot?.media.deref();
    const plausible = own.filter(c => !isAuxiliary(c.media) && c.priority >= 0 &&
      (!original || original === c.media) && (!slot || retained === c.media ||
        (!retained?.isConnected && (primary === c.media || slot.parent.deref() === parent(c.media)))));
    const next = plausible.length === 1 ? plausible[0] : null;
    const nextId = next && identity(next).contentId;
    // A labelled, shared media element remains provisional until its ad
    // state clears. A separate ad may remain mounted (even at opacity zero).
    const compatible = next && (!expected || !nextId || expected === nextId ||
      (platform.comparableIds && !platform.comparableIds(expected, nextId))) && (!selection || matchesSelection(next));
    const content = compatible && !state &&
      (!visibleAd || (ads.length && !next.media.paused && !next.media.ended));
    if (previous && content) return {content: next};
    const presentation = compatible && visibleAd && (!state || original === next.media) ? next : null;
    const rect = player.getBoundingClientRect();
    const ad = {player, enclosing, expected, state, videos, ads, layers, signals: new Map(),
      route: navigationKey(new URL(player.ownerDocument.URL)), document: player.ownerDocument,
      slot: slot || (original ? {media: new WeakRef(original), parent: new WeakRef(parent(original))} : null),
      hidden: videos.filter(v => !isVisible(v)), collapsed: new Set(videos.filter(isCollapsed)), waiting: !visibleAd};
    // A visible original keeps its normal surface layout. If it is hidden
    // there is deliberately no media target, only the verified shell.
    if (presentation?.scope) useInnerStage(presentation.scope, player);
    return {ad, player, stage: player, media: presentation?.media || null, scope: presentation?.scope,
      enclosing, activeReel: !!platform.isActiveReel?.(player), priority: 3,
      opaque: isOpaque(player), area: rect.width * rect.height};
  }
  function scan(known, local, probe = false) {
    // checkVisibility and geometry must reflect only the site's own styles.
    if (!local) syncBackground(null);
    if (active && !known && !local) {
      openPortals.clear();
      dialogObserver.disconnect();
      sheetObserver.disconnect();
    }
    const roots = local ? discovery.roots : known?.roots ?? new Set();
    const frames = local ? discovery.frames : known?.frames ?? new Set();
    const owners = new Map();
    const candidates = [];
    const customVideos = [];
    const unmatched = [];
    const components = new Map();
    function componentOf(owner) {
      if (!components.has(owner)) components.set(owner, {count: 0});
      return components.get(owner);
    }
    const hiddenPopovers = new Set();
    const hiddenSizes = new Set();
    const hiddenVisibility = new Set();
    const shadowHosts = [];
    function considerVideo(media, enclosing) {
      // Collect both slots during the existing root walk. The UI can precede
      // its provider or live below a different closed shadow host.
      const owner = vimeOwner(media);
      if (owner) {
        const data = componentOf(owner);
        data.count++;
        data.media = media;
        data.enclosing = enclosing;
        // Still count this video against any enclosing anonymous toolbar,
        // even if this component is incomplete or belongs to a chat preview.
        customVideos.push({media, enclosing, recognized: true});
        return;
      }
      const match = playerForVideo(media);
      const item = {media, enclosing, recognized: !!match || inAdRegion(media)};
      if (probe && !item.recognized) unmatched.push(item);
      if (platform.id === "custom") customVideos.push(item);
      if (match) add(media, match.player, enclosing, audioOnly(media) ? -1 : !media.paused ? 3 : 2, match.scope);
      else if (active && !known && platform.id === "custom") {
        for (let node = parent(media); node && node !== media.ownerDocument.body; node = parent(node)) waitForShadow(node);
      }
    }
    function visit(root, enclosing) {
      if (!root || roots.has(root)) return;
      roots.add(root);
      if (root.host) cleanShadowCopies(root);
      for (const el of root.querySelectorAll("*")) {
        if (el === panel) continue;
        if (el.localName === platform.vime?.ui) {
          const owner = vimeOwner(el);
          if (owner && isVisible(el) && childrenOf(el).length && !isAuxiliary(el) && !inAdRegion(el)) {
            componentOf(owner).ui = el;
          }
        }
        if (el.matches(playerSelector) && explicitPlayer(el) === el) owners.set(el, enclosing);
        if (active) {
          registerPortal(el);
          if (isSheet(el)) observeSheet(el);
        }
        const shadow = shadowOf(el);
        if (shadow) visit(shadow, enclosing);
        else if (active && platform.id === "custom" && shadowHosts.length < maxShadowHosts &&
                 (el.localName.includes("-") || el.matches("div,section,article,main"))) shadowHosts.push(el);
        if (el.localName === "iframe") {
          frames.add(el);
          if (excludedFrame(el)) continue;
          let doc;
          try { doc = el.contentDocument; } catch {}
          const before = candidates.length;
          if (doc) visit(doc, [...enclosing, el]);
          // Keep an empty embed selected if only a chat preview has appeared.
          // A main player will enlarge its enclosing frame itself.
          if ((candidates.length === before || (selection?.best.media === el &&
              !candidates.slice(before).some(primaryFrameTarget))) && matchesPlatformFrame(el)) add(el, el, enclosing, 2);
        }
        if (el.localName === "video") considerVideo(el, enclosing);
      }
    }
    function watchHidden(media, visible, collapsed, hiddenFrames) {
      if (collapsed) hiddenSizes.add(media);
      for (const frame of hiddenFrames) hiddenSizes.add(frame);
      for (let node = media; node; node = composedParent(node)) {
        if (!visible) hiddenVisibility.add(node);
        if (node.hasAttribute?.("popover")) hiddenPopovers.add(node);
      }
    }
    function add(media, player, enclosing, priority, scope) {
      const stage = scope?.stage ?? player;
      const rect = media.getBoundingClientRect();
      const collapsed = media.localName === "iframe" ? isCollapsed(media) : !rect.width || !rect.height;
      const hiddenFrames = enclosing.filter(isCollapsed);
      const visible = visiblePath(media, player, stage, enclosing);
      if (!collapsed && !hiddenFrames.length && visible) {
        const activeReel = !!platform.isActiveReel?.(player);
        candidates.push({media, player, stage, scope, enclosing, activeReel, priority, opaque: isOpaque(media), area: rect.width * rect.height});
      } else if (!selection || matchesSelection({media, player, stage, enclosing})) {
        watchHidden(media, visible, collapsed, hiddenFrames);
      }
    }
    if (local) {
      const {player, enclosing} = local;
      owners.set(player, enclosing);
      for (const media of player.querySelectorAll("video")) considerVideo(media, enclosing);
    } else if (known) {
      // Only metadata changed since the last empty navigation scan. Recheck
      // its videos in document order, including explicit controls, without
      // walking unrelated DOM or rebuilding the root and portal observers.
      for (const {ref, enclosing} of known.waitingVideos) {
        const media = ref.deref();
        if (media?.isConnected && inCurrentScope(media)) considerVideo(media, enclosing);
      }
    } else if (platform && platform.route.test(location.pathname)) visit(document, []);
    roots.add(document);
    for (const [owner, {media, enclosing, count, ui}] of components) {
      if (!ui || count !== 1 || isAuxiliary(media) || audioOnly(media) || owner.hasAttribute("audio") ||
          (media.readyState >= 2 && !media.videoWidth && !media.videoHeight) ||
          inRegion(media, "[inert],[data-preview],#inline-preview-player", /(?:^|[\s_-])preview(?:$|[\s_-])/i)) continue;
      let provider = parent(media);
      while (provider && provider !== owner && provider.localName !== platform.vime.provider) provider = parent(provider);
      if (!provider || provider === owner || withinPlayer(ui, provider)) continue;
      const match = playerForVideo(media, owner);
      if (match) add(media, owner, enclosing, media.paused ? 2 : 3, match.scope);
    }
    const bound = entry || openingOwner;
    let successor;
    for (const [player, enclosing] of owners) {
      if (bound && player !== bound.player) continue;
      if (bound && (enclosing.length !== bound.enclosing.length ||
          enclosing.some((frame, i) => frame !== bound.enclosing[i]))) continue;
      const view = entryView(player, enclosing, candidates, bound);
      if (!view) continue;
      if (view.content) { successor = view.content; break; }
      for (let i = candidates.length - 1; i >= 0; i--) {
        if (candidates[i].player === player) candidates.splice(i, 1);
      }
      candidates.push(view);
    }
    // A hidden icon player loses the visible controls or geometry needed to
    // qualify. Track its path until it can pass the full checks again.
    const previous = selection?.best;
    if (previous?.scope?.icons && targetConnected(previous)) {
      const {media, player, stage, enclosing} = previous;
      const visible = visiblePath(media, player, stage, enclosing);
      const collapsed = isCollapsed(media);
      if (!visible || collapsed) watchHidden(media, visible, collapsed, enclosing.filter(isCollapsed));
    }
    // Finish all documents first: even a later allowed embed must preclude
    // the fallback entirely, including for manual player cycling.
    if (!candidates.length && customVideos.length) {
      // Count even videos inside excluded branches (e.g. a chat preview)
      // without rescanning a stage or overlooking a nested shadow.
      const counts = new Map();
      if (customVideos.length > 1) {
        for (const {media} of customVideos) {
          for (let node = parent(media); node; node = parent(node)) counts.set(node, (counts.get(node) || 0) + 1);
        }
      }
      for (const item of customVideos) {
        const {media, enclosing, recognized} = item;
        if (recognized || !iconMedia(media)) continue;
        const scope = controlScope(media, null, true);
        if (probe) item.missingControls = !scope.stage && !scope.blocked;
        if (!scope.stage || counts.get(scope.stage) > 1 + scope.companions) continue;
        add(media, scope.stage, enclosing, media.paused ? 2 : 3, scope);
      }
    }
    if (platform.channelLive?.(location.pathname)) {
      const primary = candidates.filter(c => c.priority >= 0 && !isAuxiliary(c.media || c.player) &&
        !inRegion(c.media || c.player, "ytd-video-preview,[data-preview]", /(?:^|[\s_-])preview(?:$|[\s_-])/i) &&
        platform.allowsIdlessPlayer(c.player));
      candidates.length = 0;
      if (primary.length === 1) candidates.push(primary[0]);
      if (successor !== candidates[0]) successor = null;
    }
    if (platform.id === "custom" && candidates.length > 1) {
      const groups = new Map();
      for (const c of candidates) {
        if (c.ad || c.priority < 0 || !owners.has(c.player) || isAuxiliary(c.media)) continue;
        if (!groups.has(c.player)) groups.set(c.player, []);
        groups.get(c.player).push(c);
      }
      for (const group of groups.values()) {
        if (group.length < 2) continue;
        const main = group.filter(c => !companionSurface(c.media, true));
        if (main.length !== 1 || !mainSurface(main[0].media)) continue;
        for (const c of group) if (c !== main[0]) c.priority = 1;
      }
    }
    candidates.sort((a, b) => b.opaque - a.opaque || b.activeReel - a.activeReel ||
      b.priority - a.priority || b.area - a.area);
    // A chat clip with only an inferred action remains available for
    // explicit cycling but cannot open an independent window on its own.
    const best = candidates.find(c => !c.scope?.inferred || !inChat(c.media));
    if (active && !best) for (const host of shadowHosts) waitForShadow(host);
    const waitingVideos = pendingNavigation && !components.size && !candidates.length && !hiddenVisibility.size && !hiddenSizes.size &&
      customVideos.length ? customVideos.map(({media, enclosing}) => ({ref: new WeakRef(media), enclosing})) : null;
    // An ambiguous player or a visible toolbar rejected by the media-state
    // guard will not become eligible just because the mouse moves.
    const hover = !best && unmatched.some(({media, enclosing, missingControls}) => {
      if (missingControls === false || !hoverCandidate(media, enclosing)) return false;
      if (missingControls) return true;
      const scope = controlScope(media, null, true);
      return !scope.stage && !scope.blocked;
    });
    return {roots, frames, candidates, best, hiddenPopovers, hiddenSizes, hiddenVisibility, waitingVideos, successor, hover};
  }

  function explicitId(el) {
    return el?.getAttribute("data-video-id")?.trim() || el?.getAttribute("data-content-id")?.trim() ||
      (platform.id === "custom" ? el?.getAttribute("data-channel")?.trim() : null);
  }
  function identity({player, media, stage, ad}) {
    if (ad) return {contentId: ad.expected, fromRoute: true};
    const mediaId = explicitId(media);
    let domId = mediaId || explicitId(player);
    // A live stream's blob URL and tracks can both change on a quality
    // switch. Only inherit an enclosing ID from a single, stable video slot.
    let inherited = false;
    if (platform.id === "custom" && media.localName === "video" && !mediaId) {
      const shell = domId ? player : explicitId(stage) ? stage : parent(stage || player);
      const id = explicitId(shell);
      domId = null;
      if (id && !shell.matches("body,html") && !isAuxiliary(media)) {
        const videos = shell.querySelectorAll("video");
        const shadowVideos = shadowOf(shell)?.querySelectorAll("video");
        if (videos.length + (shadowVideos?.length || 0) === 1 && (videos[0] || shadowVideos?.[0]) === media) {
          domId = id;
          inherited = true;
        }
      }
    }
    const contentId = platform.contentId?.(player, media, domId) || domId || null;
    const fromRoute = !domId && !!contentId && platform.contentIdFromURL;
    // A media URL is used only for equality in this document. Never fetch or persist it.
    const stream = media.srcObject;
    const source = stream ? null : media.currentSrc || media.src;
    return {contentId, mediaId, stream, source, fromRoute, inherited};
  }

  function remember(best, candidates) {
    const container = best.player.parentNode;
    const key = identity(best);
    if (selection && !key.contentId) key.contentId = selection.key.contentId;
    return {
      best, key, container, mediaPath: domPosition(best.media), auxiliary: platform.id === "custom" && isAuxiliary(best.media),
      slot: Array.prototype.indexOf.call(container.children, best.player),
      containerPath: domPosition(container), documentURL: best.player.ownerDocument.URL,
      otherPlayers: new WeakSet(candidates.filter(c => !c.ad && c.player !== best.player).map(c => c.player))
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
    if (platform.id === "custom" && candidate.media !== selection.best.media) {
      if (!selection.auxiliary && isAuxiliary(candidate.media)) return false;
      if (old.inherited || next.inherited) {
        if (!sameId || !old.inherited || !next.inherited) return false;
        // An unchanged stream or blob in the same single-video player
        // survives a preceding sibling. Other replacements need the same slot.
        if (candidate.player === selection.best.player &&
            ((old.stream && old.stream === next.stream) ||
             (old.source?.startsWith("blob:") && old.source === next.source))) return true;
        return domPosition(candidate.media) === selection.mediaPath;
      }
    }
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

  function waitingForVideo(media) {
    const current = discovery?.best?.media;
    return media?.localName === "video" && (pendingNavigation ||
      (current?.localName === "iframe" && current.contentDocument === media.ownerDocument)) && navigationIdentity(media);
  }

  function onMetadata(event) {
    if (!active) return;
    if (entry || (selection && adState(selection.best.player))) {
      if (withinPlayer(event.target, (entry || selection.best).player)) checkEntry();
      return;
    }
    if (waitingForVideo(event.target)) return discoverSoon();
    if (!selection && !discovery?.best && platform.id === "custom" && event.target.localName === "video" &&
        event.target.isConnected && !isAuxiliary(event.target) &&
        (!pendingNavigation?.frame || pendingNavigation.frame === event.target.ownerDocument)) {
      if (!pendingNavigation || !discovery?.waitingVideos) return discoverSoon();
      discovery.metadataReady = true;
      return schedule();
    }
    if (!selection) return;
    if (selection.best.media === event.target) {
      const next = identity(selection.best);
      const previous = selection.key;
      if ((previous.contentId || previous.stream || previous.source) && !sameVideo(selection.best)) return discoverSoon();
      next.contentId ||= previous.contentId;
      selection.key = next;
    } else {
      const best = discovery?.best;
      if (!best || (withinPlayer(event.target, best.stage) &&
          [best.media, best.player, best.stage, ...best.enclosing].some(el => isCollapsed(el) || !isVisible(el)))) discoverSoon();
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
    const {previous, expectedId, fromURL, frame, frameKey, expiresAt} = pendingNavigation;
    const returned = fromURL === (frameKey ?? url);
    const fromMain = !isAuxiliary(previous.best.media);
    const candidates = result.candidates.filter(c => (!frame || c.player.ownerDocument === frame) &&
      (!fromMain || !inFeed(c.media || c.player)) && (!c.ad || !expectedId || c.ad.expected === expectedId));
    const old = previous.key;
    const sameNodes = c => c.media === previous.best.media && c.player === previous.best.player;
    const unchanged = (c, next) => sameNodes(c) && next.source === old.source && next.stream === old.stream;
    const exact = expectedId && candidates.find(c => {
      if (fromMain && isAuxiliary(c.media) && !c.player.matches(platform.players.join(","))) return false;
      const next = identity(c);
      // A route-derived ID can change while the old VOD is still on screen.
      return next.contentId === expectedId && (returned || !next.fromRoute || !unchanged(c, next));
    });
    if (exact) {
      pendingNavigation = null;
      return exact;
    }
    if (returned) {
      selection = previous;
      pendingNavigation = null;
      return chooseTarget(result);
    }
    if (expectedId && platform.contentId) {
      // Before the deadline, only trust known ID-less layouts. Afterwards
      // a new main video is eligible, but a conflicting ID is still excluded.
      const fallback = candidates.find(c => {
        if (fromMain && isAuxiliary(c.media)) return false;
        if (c.activeReel) return !sameNodes(c) && !identity(c).contentId;
        if (previous.otherPlayers.has(c.player)) return false;
        if (!platform.allowsIdlessPlayer?.(c.player) && (expiresAt || c.media?.localName !== "video")) return false;
        const next = identity(c);
        return (!next.contentId || (platform.comparableIds && !platform.comparableIds(expectedId, next.contentId))) &&
          !unchanged(c, next);
      });
      if (!fallback) return candidates.find(sameNodes) || null;
      pendingNavigation = null;
      return fallback;
    }
    const candidate = candidates.find(c => {
      if (c.activeReel) return true;
      // ID-less routes (clips and live channels) can paint a sidebar preview
      // before the main player. Never let that preview end the transition.
      if (fromMain && isAuxiliary(c.media)) return false;
      return !previous.otherPlayers.has(c.player) ||
        (location.pathname.startsWith("/shorts/") && c.media?.paused === false);
    });
    if (!candidate) return null;
    const next = identity(candidate);
    const changed = next.contentId && old.contentId ? next.contentId !== old.contentId : !unchanged(candidate, next);
    // After the deadline we are only waiting for an eligible main player.
    // A returning broadcast can legitimately reuse the prior content ID.
    if (expiresAt === null || changed) pendingNavigation = null;
    return candidate;
  }

  function chooseTarget(result) {
    if (pendingNavigation) return navigationTarget(result);
    if (entryLost) return null;
    const bound = entry || openingOwner;
    if (bound) return result.successor || result.candidates.find(c => c.ad && c.player === bound.player) || null;
    if (!selection) {
      // On first open a playing sidebar preview can outrank a paused VOD.
      // Break ties within the top visibility/reel group, without reordering
      // the list used for explicit cycling or promoting audio-only streams.
      const {best, candidates} = result;
      if (!best) return null;
      const expected = candidates.length > 1 && platform.navigationId?.(new URL(location.href));
      if (expected) {
        const exact = candidates.find(c => c.opaque === best.opaque && c.activeReel === best.activeReel &&
          c.priority >= 0 && !inFeed(c.media) && identity(c).contentId === expected);
        if (exact) return exact;
      }
      if (candidates.length > 1) {
        const group = candidates.filter(c => c.opaque === best.opaque && c.activeReel === best.activeReel &&
          c.priority >= 0 && !isAuxiliary(c.media));
        // A native controls attribute alone is no stronger than an inferred
        // button when the video has no source. Keep both for manual cycling.
        return group.find(({media, player, scope, ad}) => ad || media.localName === "iframe" ||
          (media !== player && !scope?.inferred) || media.srcObject || media.currentSrc ||
          media.getAttribute("src")?.trim() || media.querySelector('source[src]:not([src=""])')) || group[0] || best;
      }
      return best;
    }
    const old = selection.best;
    const midroll = result.candidates.find(c => c.ad && c.player === old.player);
    if (midroll) return midroll;
    const exact = result.candidates.find(c => c.player === old.player && c.media === old.media);
    if (exact && sameVideo(exact)) return exact;
    // The original iframe URL must still match. A changed src is a new
    // broadcast, whereas pushState in its own document keeps src intact.
    if (old.media.localName === "iframe" && sameVideo(old)) {
      const inner = result.candidates.find(c => c.enclosing.includes(old.media) && primaryFrameTarget(c));
      if (inner) return inner;
    }
    const matches = result.candidates.filter(matchesSelection);
    if (matches.length !== 1) return null;
    const next = matches[0];
    return next.player === old.player || next.player.parentNode.children[selection.slot] === next.player ? next : null;
  }

  function matchesSelection(candidate) {
    return !candidate.ad && !selection.otherPlayers.has(candidate.player) && sameVideo(candidate) &&
      (candidate.player === selection.best.player || sameContainer(candidate));
  }

  function targetConnected(best) {
    if (!best?.player.isConnected || !best.stage.isConnected || (best.media && !best.media.isConnected)) return false;
    let doc = document;
    for (const frame of best.enclosing) {
      if (!frame.isConnected || frame.ownerDocument !== doc) return false;
      doc = frame.contentDocument;
    }
    if (best.player.ownerDocument !== doc || best.stage.ownerDocument !== doc) return false;
    let found = false;
    for (let el = best.media || best.player; el; el = parent(el)) {
      if (el === best.player) found = true;
      if (el === best.stage) return found;
    }
    return false;
  }

  function parent(el) {
    return slotOf(el) || el.parentElement || el.getRootNode().host;
  }

  function composedParent(node) {
    return slotOf(node) || node.parentNode || node.host ||
      (node !== document && node.nodeType === Node.DOCUMENT_NODE ? node.defaultView?.frameElement : null);
  }

  function withinPlayer(node, player) {
    for (; node; node = composedParent(node)) if (node === player) return true;
    return false;
  }

  function watchScope(result, best) {
    if (!best) return {roots: result.roots, frames: result.frames, best, hiddenPopovers: result.hiddenPopovers,
      hiddenSizes: result.hiddenSizes, hiddenVisibility: result.hiddenVisibility, waitingVideos: result.waitingVideos};
    const path = new Set();
    for (let node = best.media || best.player; node; node = composedParent(node)) path.add(node);
    // Existing external shadows can receive stamped copies or portals.
    // Retain structural observation, but keep attribute checks on the path.
    return {path, roots: result.roots, frames: result.frames, best};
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
  // Save the site's box model before showPopover changes display and positioning.
  // A later inline-style repair must not treat our own overrides as site CSS.
  let boxModels = new WeakMap();
  // Read the site's responsive rules with our own inline declarations lifted.
  // Keep the top layer and stamps in place and reapply before the next paint.
  function remeasurePath(best) {
    boxModels = new WeakMap();
    for (let el = best.media; el; el = parent(el)) {
      const snapshot = applied.get(el);
      if (snapshot) {
        rememberSiteChanges(el, snapshot);
        restoreStyle(el, snapshot);
        snapshot.written = el.style.cssText;
      }
      if (el === best.stage) break;
    }
  }
  function boxModel(node) {
    let model = boxModels.get(node);
    if (model) return model;
    const css = node.ownerDocument.defaultView.getComputedStyle(node);
    const typed = node.computedStyleMap?.();
    const inset = side => typed?.get(side)?.toString() || node.style[side] || "auto";
    const top = inset("top"), bottom = inset("bottom"), left = inset("left"), right = inset("right");
    const transformed = [css.transform, css.translate, css.scale, css.rotate].some(value => value !== "none");
    const centered = axis => transformed && (css.translate.split(/\s+/)[axis] === "-50%" ||
      Array.from(typed?.get("transform") || []).some(part => part[axis ? "y" : "x"]?.toString() === "-50%"));
    const reserved = (a, b, axis) => a !== "auto" && b !== "auto" &&
      !(a === "50%" && centered(axis)) && [a, b].some(value => value !== "0px" && value !== "0%");
    model = {display: css.display, position: css.position, direction: css.flexDirection, wrap: css.flexWrap, transformed,
      rows: typed?.get("grid-template-rows")?.toString() || css.gridTemplateRows, row: css.gridRowStart,
      columns: typed?.get("grid-template-columns")?.toString() || css.gridTemplateColumns,
      top, bottom, left, right, reserveHeight: reserved(top, bottom, 1), reserveWidth: reserved(left, right, 0)};
    boxModels.set(node, model);
    return model;
  }
  function pathInsetsChanged(best) {
    // Inset pairs left to the site may change without touching any property
    // we own (for example when a side rail closes). Check only shared boxes.
    for (let node = best.media; node && node !== best.stage; node = parent(node)) {
      const box = boxModels.get(node);
      if (box?.position !== "absolute" || !node.computedStyleMap ||
          !(best.scope.layers.has(node) || best.scope.layers.has(parent(node)))) continue;
      const style = node.computedStyleMap(), props = applied.get(node)?.props;
      for (const side of ["top", "bottom", "left", "right"]) {
        if (style.get(side)?.toString() !== (props?.get(side)?.written ?? box[side])) return true;
      }
    }
    return false;
  }
  function gridTracks(value) {
    const tracks = [];
    let depth = 0, start = 0;
    for (let i = 0; i < value.length; i++) {
      if (value[i] === "(") depth++;
      else if (value[i] === ")") depth--;
      else if (!depth && /\s/.test(value[i])) {
        if (i > start) tracks.push(value.slice(start, i));
        start = i + 1;
      }
    }
    if (start < value.length) tracks.push(value.slice(start));
    return tracks;
  }
  // Expand small fixed repeats only. Resolved pixel rows would freeze auto
  // tracks (and percentages) at their pre-promotion sizes.
  function gridRows(value) {
    if (/\[|subgrid/.test(value)) return [];
    const rows = [];
    for (const track of gridTracks(value)) {
      if (!track.startsWith("repeat(")) { rows.push(track); continue; }
      const repeat = /^repeat\((\d+),\s*(.+)\)$/.exec(track);
      if (!repeat) return [];
      const count = Number(repeat[1]), group = gridTracks(repeat[2]);
      if (!group.length || rows.length + count * group.length > 64) return [];
      for (let i = 0; i < count; i++) rows.push(...group);
    }
    return rows;
  }
  function layerBars(bars) {
    return bars.flatMap(el => el.localName === "slot" ? Array.from(childrenOf(el)) : [el]);
  }
  function inFlow(el) {
    const css = el.ownerDocument.defaultView?.getComputedStyle(el);
    return !!css && css.display !== "none" && !/^(absolute|fixed)$/.test(css.position);
  }
  function mediaLayout(best, style) {
    const {media, stage: target, scope} = best;
    if (media?.localName !== "video") return;
    for (const el of scope.excluded) if (withinPlayer(el, target)) style(el, {display: "none"});
    boxModel(target);
    const fills = new Map();
    for (let node = media; node !== target; node = parent(node)) {
      if (node.localName === "slot") continue;
      const box = boxModel(node);
      const positioned = node.matches(surfaceSelector) || box.position !== "static";
      const values = node === media ? video : positioned ? surface : wrapper;
      const shared = scope.layers.has(node) || scope.layers.has(parent(node));
      if (!shared) fills.set(node, values);
      else {
        // Preserve a transform's stacking context without scaling or shifting
        // the enlarged picture. A single offset is not a reserved track.
        const sharedFill = {...wrapper};
        if (box.transformed) sharedFill.transform = "translateZ(0)";
        if (box.position === "absolute") {
          // An auto-sized replaced element uses its intrinsic aspect ratio.
          const space = (a, b) => node === media ? "calc(100% - (" + a + ") - (" + b + "))" : "auto";
          if (box.reserveHeight) sharedFill.height = space(box.top, box.bottom);
          else if (box.top !== "0px" || box.bottom !== "0px") sharedFill.top = sharedFill.bottom = "0px";
          if (box.reserveWidth) sharedFill.width = space(box.left, box.right);
          else if (box.left !== "0px" || box.right !== "0px") sharedFill.left = sharedFill.right = "0px";
        } else if (box.position !== "static") {
          Object.assign(sharedFill, {top: "0px", left: "0px", right: "0px", bottom: "0px"});
        }
        if (node === media) sharedFill["object-fit"] = "contain";
        fills.set(node, sharedFill);
      }
    }
    for (const [layer, {branch, bars}] of scope.layers) {
      const flow = layerBars(bars).filter(inFlow);
      if (!flow.length) continue;
      const container = layer.localName === "slot" && layer !== target ? parent(layer) : layer;
      let child = branch;
      while (child?.localName === "slot") child = Array.from(childrenOf(child)).find(el => withinPlayer(media, el));
      if (!fills.has(child)) continue;
      const box = boxModel(container);
      const pathStyle = {...fills.get(child), "min-height": "0"};
      // Contain late badges, but allow a player's own menu to extend over
      // the adjacent toolbar when the site allows overflow.
      if (child !== media && !child.querySelector(inlineMenu) && !shadowOf(child)?.querySelector(inlineMenu)) {
        Object.assign(pathStyle, {"overflow-x": "clip", "overflow-y": "clip"});
      }
      // An absolute surface cannot participate in the flex/grid track. Only
      // put it back in flow for a confirmed, non-overlay sibling toolbar.
      if (/^(absolute|fixed)$/.test(boxModel(child).position)) {
        Object.assign(pathStyle, longhands({position: "relative", inset: "auto"}));
      }
      function placement() {
        const r = child.getBoundingClientRect();
        const bars = flow.map(el => el.getBoundingClientRect()).filter(bar => bar.width && bar.height);
        const beside = bars.some(bar => bar.top < r.bottom && bar.bottom > r.top &&
          (bar.left >= r.right || bar.right <= r.left));
        const stacked = bars.some(bar => bar.bottom <= r.top || bar.top >= r.bottom);
        return {beside, stacked, r};
      }
      if (box.display.endsWith("grid")) {
        const grid = {display: "grid"};
        const tracks = gridRows(box.rows);
        let row = Number(boxModel(child).row) || 1 + flow.filter(el =>
          el.compareDocumentPosition(branch) & Node.DOCUMENT_POSITION_FOLLOWING).length;
        // Multiple columns can share one row. Do not invent a row for each
        // adjacent control when the site supplied its own grid placement.
        const multiColumn = gridTracks(box.columns).length > 1 || /repeat\(|subgrid/.test(box.columns);
        if (multiColumn && boxModel(child).row === "auto") {
          // Auto-placement can put several cells on one fixed-height row.
          // Confirm a shared row and locate it from the resolved pixel tracks.
          row = 0;
          const {beside, r} = placement();
          if (beside && box.rows !== "none") {
            const css = container.ownerDocument.defaultView.getComputedStyle(container);
            const y = r.top + r.height / 2;
            let top = container.getBoundingClientRect().top + parseFloat(css.borderTopWidth) + parseFloat(css.paddingTop);
            row = 1 + gridTracks(css.gridTemplateRows).findIndex(track => {
              const end = top + parseFloat(track);
              const inside = top <= y && y < end;
              top = end + (parseFloat(css.rowGap) || 0);
              return inside;
            });
          }
        }
        if (row && box.rows === "none") {
          grid["grid-template-rows"] = Array.from({length: flow.length + 1}, (_, i) =>
            i === row - 1 ? "minmax(0, 1fr)" : "auto").join(" ");
        } else if (tracks.length >= row && row > 0) {
          tracks[row - 1] = "minmax(0, 1fr)";
          grid["grid-template-rows"] = tracks.join(" ");
        }
        const rows = grid["grid-template-rows"];
        if (rows && !CSS.supports("grid-template-rows", rows)) delete grid["grid-template-rows"];
        style(container, grid);
      } else {
        let direction = box.direction;
        const flex = {display: "flex"};
        if (box.display.endsWith("flex")) {
          if (direction.startsWith("row") && box.wrap !== "nowrap") {
            const {beside, stacked} = placement();
            if (stacked && !beside) {
              direction = box.wrap === "wrap-reverse" ? "column-reverse" : "column";
              flex["flex-wrap"] = "nowrap";
            }
          }
        } else {
          const {beside, stacked} = placement();
          if (!beside && !stacked && !/^(absolute|fixed)$/.test(boxModel(child).position)) continue;
          direction = beside ? "row" : "column";
        }
        style(container, {...flex, "flex-direction": direction});
        const axis = direction.startsWith("row") ? "width" : "height";
        Object.assign(pathStyle, {"flex-grow": "1", "flex-shrink": "1", "flex-basis": "0px",
          ["min-" + axis]: "0", [axis]: "0px"});
      }
      fills.set(child, pathStyle);
    }
    for (const [el, values] of fills) style(el, values);
  }
  // Sites sometimes clone a styled player while replacing it. A stamp lets us
  // remove only this view's copied attributes/styles before testing visibility.
  const stamp = "data-broadcast-layout-" + crypto.getRandomValues(new Uint32Array(1))[0].toString(36);
  const visibilityStamp = stamp + "-visibility";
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
        "border-left", "border-width", "border-style", "border-color", "inset", "background", "overflow",
        "gap", "place-items", "place-content", "place-self", "text-decoration", "animation", "font",
        "border-radius", "margin-inline", "padding-inline", "inset-inline", "border-inline",
        "margin-block", "padding-block", "inset-block", "border-block", "flex", "transition"]) {
        const value = el.style.getPropertyValue(name);
        if (!/(?:var|env)\(/i.test(value)) continue;
        const parts = partsOf(name);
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
  // A site can hold a detached clone beyond the short released-snapshot
  // cache. Carry the restoration data on the clone instead of retaining
  // every past player in memory for the duration of a long broadcast.
  function stampedStyle(data) {
    try {
      const [raw, written, wasPromoted, changes] = JSON.parse(data);
      if ((raw !== null && typeof raw !== "string") || typeof written !== "string" ||
          typeof wasPromoted !== "boolean" || !Array.isArray(changes)) return;
      const edits = new Map(changes);
      for (const [name, edit] of edits) {
        if (typeof name !== "string" || (edit !== null && (typeof edit?.value !== "string" ||
            !["", "important"].includes(edit.priority)))) return;
      }
      const css = document.createElement("div").style;
      css.cssText = written;
      const expected = declarations(css);
      return {raw, written, wasPromoted, edits, expected, props: expected};
    } catch { return; }
  }
  function cleanCopy(el) {
    const data = el.getAttribute(stamp);
    const split = data.indexOf(":");
    if (split < 0) return;
    const token = data.slice(0, split);
    const original = originals.get(token);
    if (el === original) return;
    // The same token can span several layouts. Compare site edits against
    // the exact declarations copied with this node, even if the source is live.
    const snapshot = stampedStyle(data.slice(split + 1)) || applied.get(original) || released.get(token);
    if (!snapshot) return;
    const copy = {...snapshot, edits: new Map(snapshot.edits)};
    rememberSiteChanges(el, copy);
    restoreStyle(el, copy);
    if ((snapshot.wasPromoted ?? promoted.has(original)) && el.getAttribute("popover") === "manual") el.removeAttribute("popover");
    el.removeAttribute(stamp);
  }
  function cleanShadowCopies(root) {
    if (!observers.has(root)) {
      for (const el of root.querySelectorAll("[" + stamp + "]")) cleanCopy(el);
      for (const el of root.querySelectorAll("[" + bgStamp + "]")) cleanBackgroundCopy(el);
      for (const el of root.querySelectorAll("[" + visibilityStamp + "]")) {
        if (!visibilityTargets.has(el)) el.removeAttribute(visibilityStamp);
      }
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
    boxModels.delete(el);
  }

  // Background nodes own just one declaration. Copies carry a session key
  // referencing a shared value record, never an element or the site's cssText.
  const bgStamp = stamp + "-bg";
  const bgStyles = new Map();
  // Only intern common values. A clone can outlive its original and this
  // bounded cache, so its stamp also carries the complete declaration.
  const bgValues = new Map();
  const maxBackgroundValues = 64;
  const bgParents = new Map();
  const openPortals = new Set();
  const portalOwners = new Set();
  const menuEvents = ["click", "keydown", "contextmenu"];
  const menuLink = "[aria-controls], [aria-owns], [popovertarget]";
  const menuRole = '[role="menu"], [role="listbox"], [role="dialog"]';
  const menuChoice = '[role^="menuitem"],[role="option"],[class*="quality" i],[id*="quality" i],[class*="settings-menu" i]';
  const inlineMenu = menuRole + "," + menuChoice + ',[aria-haspopup]:not([aria-haspopup=false])';
  const notificationRole = '[role="status"], [role="alert"], [role="tooltip"], [role="log"]';
  const menuItem = 'button, a[href], [role="button"], [role^="menuitem"], [role="option"], [role="slider"], input, select';
  const menuLinks = new Set();
  const menuTargetIds = new Set();
  const linkedMenus = new Map();
  const menuObserver = new MutationObserver(syncMenus);
  let menuAncestors = new WeakSet();
  let menuStage, menuIntent, intentTimer;
  // Some sites retain an unlinked popup and reveal it by changing a class.
  // Observe only during the short interval after the user's input, and stop
  // after the first matching menu or a bounded number of mutations.
  const intentObserver = new MutationObserver(changes => {
    for (const {target} of changes) {
      if (!menuIntent || --menuIntent.budget < 0) return clearMenuIntent();
      if (target.isConnected && !target.hidden && !inMenuScope(target) &&
          (target.localName === "div" || target.matches(menuRole))) inspectMenu(target);
    }
  });
  function clearMenuIntent() {
    intentObserver.disconnect();
    clearTimeout(intentTimer);
    menuIntent = null;
  }
  const bgProperty = "content-visibility";
  const bgSuffix = ";content-visibility:hidden!important;";
  const protectedSiblings = ["script", "style", "link", "meta", "title", "template", "audio", "video", "iframe",
    "dialog", "[popover]", ...platform.players, platform.identityContainer].filter(Boolean).join(",");
  const dialogObserver = new MutationObserver(changes => {
    for (const {target} of changes) updatePortal(target);
  });
  const backgroundObserver = new MutationObserver(changes => {
    for (const {target} of changes) {
      if (bgStyles.has(target) && !ownsBackground(target)) hideBackground(target);
    }
  });
  function ownsBackground(el) {
    return el.style.getPropertyValue(bgProperty) === "hidden" && el.style.getPropertyPriority(bgProperty) === "important";
  }
  function hideBackground(el) {
    const value = el.style.getPropertyValue(bgProperty);
    const priority = el.style.getPropertyPriority(bgProperty);
    const raw = el.getAttribute("style");
    const key = JSON.stringify([value, priority, raw !== null]);
    if (!bgValues.has(key)) {
      if (bgValues.size >= maxBackgroundValues) bgValues.delete(bgValues.keys().next().value);
      bgValues.set(key, {value, priority, hadStyle: raw !== null});
    }
    bgStyles.set(el, bgValues.get(key));
    el.setAttribute(bgStamp, key);
    // Preserve the original spelling/order when there are no site edits.
    // CSSOM serializes existing declarations on the first setProperty().
    if (raw) el.setAttribute("style", raw + bgSuffix);
    if (!raw || !ownsBackground(el)) el.style.setProperty(bgProperty, "hidden", "important");
    backgroundObserver.observe(el, {attributes: true, attributeFilter: ["style"]});
  }
  function revealBackground(el, saved = bgStyles.get(el)) {
    if (!saved) return;
    if (ownsBackground(el)) {
      const raw = el.getAttribute("style");
      if (raw?.endsWith(bgSuffix)) el.setAttribute("style", raw.slice(0, -bgSuffix.length));
      else if (saved.value) el.style.setProperty(bgProperty, saved.value, saved.priority);
      else el.style.removeProperty(bgProperty);
      if (!saved.hadStyle && !el.style.length && el.hasAttribute("style")) el.removeAttribute("style");
    }
    el.removeAttribute(bgStamp);
    bgStyles.delete(el);
  }
  function cleanBackgroundCopy(el) {
    if (bgStyles.has(el)) return;
    const key = el.getAttribute(bgStamp);
    let saved = bgValues.get(key);
    if (!saved) {
      let fields;
      try { fields = JSON.parse(key); } catch { return; }
      if (!Array.isArray(fields) || fields.length !== 3) return;
      const [value, priority, hadStyle] = fields;
      if (typeof value !== "string" || (value && !CSS.supports(bgProperty, value)) ||
          (priority !== "" && priority !== "important") || typeof hadStyle !== "boolean") return;
      saved = {value, priority, hadStyle};
    }
    revealBackground(el, saved);
  }
  function updateSibling(el) {
    const pathNode = bgParents.get(el.parentNode);
    if (!pathNode || !el.isConnected || el === pathNode || el === panel || !el.style ||
        portalOwners.has(el) || el.matches(protectedSiblings) ||
        (discovery?.best?.media?.controls && el.matches(".controls") && controlBranch(el) === "normal")) {
      revealBackground(el);
    } else if (!bgStyles.has(el)) hideBackground(el);
  }
  function refreshPortals() {
    const previous = new Set(portalOwners);
    portalOwners.clear();
    for (const el of openPortals) {
      if (!el.isConnected || !(linkedMenus.get(el)?.visible || el.matches("dialog[open], :popover-open"))) {
        openPortals.delete(el);
        continue;
      }
      for (let node = el; node; node = composedParent(node)) {
        const pathNode = bgParents.get(node.parentNode);
        if (pathNode && pathNode !== node) portalOwners.add(node);
      }
    }
    for (const owner of previous) if (!portalOwners.has(owner)) updateSibling(owner);
    for (const owner of portalOwners) revealBackground(owner);
  }
  function updatePortal(el) {
    if (!active || el === panel || promoted.has(el) || linkedMenus.has(el)) return;
    if (el.isConnected && el.matches("dialog[open], :popover-open")) openPortals.add(el);
    else openPortals.delete(el);
    refreshPortals();
  }
  function onPortalChange(event) {
    const el = event.target;
    // The top layer is ordered by insertion, not z-index. Remember an
    // intervening popup once, including our own promoted players and menus.
    if (event.type === "beforetoggle" && event.newState === "open" && el !== panel &&
        el.ownerDocument === document && el.hasAttribute("popover") && panel?.matches(":popover-open")) {
      panelCovered = true;
    }
    if (linkedMenus.get(el)?.raised) {
      if (event.type === "toggle" && event.newState === "closed") syncMenus();
      return;
    }
    if (el === panel) {
      if (event.type === "toggle" && event.newState === "closed" && !el.matches(":popover-open")) setToolsOpen(false);
      return;
    }
    if (!el.matches?.("dialog, [popover]")) return;
    if (event.type === "beforetoggle") queueMicrotask(() => updatePortal(el));
    else updatePortal(el);
  }
  function registerPortal(el, hasAttributes = el.hasAttributes()) {
    if (el === panel) return;
    if (menuStage && hasAttributes && withinPlayer(el, menuStage) && el.matches(inlineMenu)) {
      for (let node = parent(el); node && node !== menuStage; node = parent(node)) {
        if (applied.get(node)?.props.get("overflow-y")?.requested === "clip") { schedule(); break; }
      }
    }
    // A role-less popup can follow a trusted click, even without attributes.
    if (menuStage && (hasAttributes || menuIntent || linkedMenus.has(el))) inspectMenu(el);
    if (el.localName === "dialog") dialogObserver.observe(el, {attributes: true, attributeFilter: ["open"]});
    else if (!hasAttributes || !el.hasAttribute("popover")) return;
    if (!promoted.has(el) && el.matches("dialog[open], :popover-open")) {
      // A new shadow can open its popover before observeRoot sees beforetoggle.
      if (!openPortals.has(el) && el.ownerDocument === document && el.matches(":popover-open") &&
          panel?.matches(":popover-open")) panelCovered = true;
      openPortals.add(el);
    }
  }
  // Keep site dialogs and site popovers in their native lifecycle. Only a
  // separately rendered, player-owned menu may borrow our own top-layer slot.
  function inMenuScope(el) {
    if (withinPlayer(el, menuStage)) return true;
    for (const [menu, state] of linkedMenus) if (state.visible && withinPlayer(el, menu)) return true;
    return false;
  }
  function isPlayerDialog(el) {
    return discovery?.path?.has(el) && el.matches?.('[role=dialog]:not(dialog):not([aria-modal=true])');
  }
  // Check the item, not the panel's empty centre. A non-modal dialog can
  // have focus while being completely covered by the promoted video.
  function menuItemHit(item) {
    if (!isVisible(item) || !isOpaque(item) || item.matches(":disabled,[aria-disabled=true]")) return false;
    const r = item.getBoundingClientRect(), win = item.ownerDocument.defaultView;
    const x1 = Math.max(0, r.left), x2 = Math.min(win.innerWidth, r.right);
    const y1 = Math.max(0, r.top), y2 = Math.min(win.innerHeight, r.bottom);
    if (x2 <= x1 || y2 <= y1) return false;
    let x = (x1 + x2) / 2, y = (y1 + y2) / 2;
    for (let node = item; node;) {
      if (!withinPlayer(node.getRootNode().elementFromPoint(x, y), node)) return false;
      const frame = node.ownerDocument.defaultView.frameElement;
      if (!frame) break;
      const box = frame.getBoundingClientRect();
      if (!frame.offsetWidth || !frame.offsetHeight) return false;
      x = box.left + (x + frame.clientLeft) * box.width / frame.offsetWidth;
      y = box.top + (y + frame.clientTop) * box.height / frame.offsetHeight;
      node = frame;
    }
    return true;
  }
  // A portal and its choices can each live in a separate shadow.
  function* menuContents(el) {
    yield el;
    for (const root of discovery.roots) {
      if (root.host && root.ownerDocument === el.ownerDocument && withinPlayer(root.host, el)) yield root;
    }
  }
  function firstMenuItem(el) {
    for (const root of menuContents(el)) {
      const item = root.querySelector(menuItem);
      if (item) return item;
    }
  }
  // A portal can need background rendering without being a reason to eat Esc.
  // Only menus are viewport-tested. Scrolled media remain eligible as before.
  function interactiveMenu(el) {
    if (!el?.isConnected || !el.ownerDocument.defaultView || isPlayerDialog(el)) return false;
    if (el.matches("dialog:modal")) return true;
    if (!isVisible(el) || !isOpaque(el)) return false;
    for (let node = el; node; node = parent(node)) {
      if (node.matches(notificationRole + ',[hidden],[inert],[aria-hidden="true"],[data-state="closed"]')) return false;
    }
    let hasItems = false;
    for (const root of menuContents(el)) {
      for (const item of root.querySelectorAll(menuItem)) {
        hasItems = true;
        if (menuItemHit(item)) return true;
      }
    }
    return !hasItems && el.matches(menuItem + ",[tabindex]") && menuItemHit(el);
  }
  function siteMenuOpen(event) {
    for (const menu of openPortals) {
      if ((linkedMenus.get(menu)?.visible || menu.matches("dialog[open], :popover-open")) && interactiveMenu(menu)) return true;
    }
    if (!menuStage) return false;
    const selector = menuRole + ', [aria-haspopup][aria-expanded="true"]';
    if (event.composedPath().some(el => el.matches?.(menuRole) && interactiveMenu(el))) return true;
    for (const root of [menuStage, ...discovery.roots]) {
      if (root !== menuStage && !(root.host && withinPlayer(root.host, menuStage))) continue;
      for (const el of root.querySelectorAll(selector)) {
        if (el.matches(menuRole) && interactiveMenu(el)) return true;
        for (const id of menuIds(el)) {
          const menu = linkedMenu(el, id);
          if (menu && menu !== menuStage && !withinPlayer(menuStage, menu) && interactiveMenu(menu)) return true;
        }
      }
    }
    return false;
  }
  // Outside a closed tree composedPath starts at the host. Defer to the
  // listener inside that tree, where the actual button and label are known.
  function inputPath(event) {
    const path = event.composedPath();
    return observers.has(closedRoots.get(path[0])) ? null : path;
  }
  function onMenuInput(event) {
    if (!active || !menuStage || !event.isTrusted || event.target === panel ||
        (event.type === "keydown" && !["Enter", " ", "ContextMenu"].includes(event.key))) return;
    const path = inputPath(event);
    if (!path) return;
    clearMenuIntent();
    const context = event.type === "contextmenu" || event.key === "ContextMenu";
    const trigger = context ? path[0] : path.find(el => el.matches?.(menuItem + ", [aria-haspopup], " + menuLink));
    if (!trigger?.matches || !inMenuScope(trigger)) return;
    if (trigger.matches(menuLink)) {
      menuLinks.add(trigger);
      syncMenus();
    } else if (context || trigger.matches("[aria-haspopup]:not([aria-haspopup=false])") ||
        controlKind(trigger) === "options" || /^(?:more|menu|settings|quality|더보기|메뉴|설정|화질)$/i.test(
          trigger.getAttribute("aria-label") || trigger.title || buttonCaption(trigger))) {
      // A delayed portal needs both a menu-opening action and matching popup
      // semantics. Ordinary transport controls do not start this observer.
      const delay = 2000;
      menuIntent = {trigger: new WeakRef(trigger), until: performance.now() + delay, budget: 96};
      const options = {subtree: true, attributes: true,
        attributeFilter: ["hidden", "aria-hidden", "data-state", "class", "style"]};
      intentObserver.observe(trigger.ownerDocument, options);
      // Attribute records do not cross shadow boundaries. Reuse the same
      // short-lived input budget for menus that only toggle hidden.
      let watched = 0;
      for (const root of discovery.roots) {
        if (!root.host || root.ownerDocument !== trigger.ownerDocument) continue;
        if (++watched > 32) break;
        intentObserver.observe(root, options);
      }
      intentTimer = setTimeout(clearMenuIntent, delay);
    }
  }
  function menuEvidence(el, trigger) {
    const item = firstMenuItem(el);
    if (!item) return false;
    if (trigger.id && el.getAttribute("aria-labelledby")?.split(/\s+/).includes(trigger.id)) return true;
    if (el.matches('[role=menu],[role=listbox],' + menuChoice) || item.matches(menuChoice)) return true;
    // A generic floating container or dialog with a button can be a banner.
    // Without menu semantics, require a familiar player choice.
    return /\b(?:\d{3,4}p|[UFS]?HD|auto|quality|speed|captions?|subtitles?|more)\b|화질|자동|배속|자막|더보기/i.test(
      item.getAttribute("aria-label") || item.textContent.slice(0, 64));
  }
  function inspectMenu(el) {
    if ((el.hasAttribute("aria-controls") || el.hasAttribute("aria-owns") || el.hasAttribute("popovertarget")) &&
        inMenuScope(el)) {
      menuLinks.add(el);
      syncMenus();
    }
    if (!menuIntent && !menuTargetIds.size && !linkedMenus.size) return;
    if (linkedMenus.has(el) || (menuTargetIds.size && menuTargetIds.has(el.id))) syncMenus();
    if (menuIntent && performance.now() > menuIntent.until) clearMenuIntent();
    if (!menuIntent || linkedMenus.has(el)) return;
    if (el.matches(menuItem)) el = el.parentElement?.closest(menuRole) || el;
    const role = el.hasAttribute("role") && el.matches(menuRole);
    if ((!role && el.localName !== "div") || inRegion(el, notificationRole) || linkedMenus.has(el)) return;
    const trigger = menuIntent.trigger.deref();
    if (!trigger?.isConnected || !inMenuScope(trigger) || trigger.ownerDocument !== el.ownerDocument ||
        inMenuScope(el) || !eligibleMenu(el) || !menuEvidence(el, trigger)) return;
    if (!/^(fixed|absolute)$/.test(el.ownerDocument.defaultView?.getComputedStyle(el).position)) return;
    const intent = menuIntent;
    const claim = () => {
      if (intent !== menuIntent || !el.isConnected || linkedMenus.has(el)) return;
      clearMenuIntent();
      linkedMenus.set(el, {trigger});
      syncMenus();
    };
    // Allow a role or explicit link in the same insertion batch to win.
    if (role) claim();
    else queueMicrotask(claim);
  }
  function menuIds(control) {
    return linkAttributes.flatMap(name =>
      control.getAttribute(name)?.trim().split(/\s+/) || []).filter(Boolean).slice(0, 16);
  }
  function linkedMenu(trigger, id) {
    const direct = trigger.getRootNode().getElementById?.(id) || trigger.ownerDocument.getElementById(id);
    if (direct) return direct;
    // A portal may be rendered in another shadow. Repeated local IDs
    // cannot establish ownership. Keep the fallback bounded and document-local.
    let found, checked = 0;
    for (const root of discovery.roots) {
      if (!root.host || root.ownerDocument !== trigger.ownerDocument) continue;
      if (++checked > 32) return;
      const candidate = root.getElementById(id);
      if (!candidate) continue;
      if (found) return;
      found = candidate;
    }
    return found;
  }
  function eligibleMenu(el) {
    if (!el?.style || !el.ownerDocument.defaultView || el === panel || el.matches("body, html, video, iframe, dialog") ||
        (el.hasAttribute("popover") && !linkedMenus.get(el)?.raised) ||
        withinPlayer(el, menuStage) || withinPlayer(menuStage, el) ||
        el.querySelector("video, iframe, [autofocus]")) return false;
    for (let node = el; node?.nodeType === Node.ELEMENT_NODE; node = parent(node)) {
      if (node.matches("aside, nav, [role=log], [role=feed], [role=complementary]") ||
          /(?:^|[\s_-])(?:chat|comments?|ads?|advertisement|recommendations?)(?:$|[\s_-])/i.test(controlName(node))) return false;
    }
    return true;
  }
  function lowerMenu(el, state) {
    if (!state.raised) return;
    if (el.getAttribute("popover") === "manual") el.removeAttribute("popover");
    state.raised = false;
    const snapshot = applied.get(el);
    if (snapshot) {
      rememberSiteChanges(el, snapshot);
      undoStyle(el, snapshot, active, true);
    }
    // Finish leaving the top layer before content-visibility suspends the
    // owner. Otherwise Chrome can retain a boxless menu after restoration.
    if (active && el.isConnected) el.getBoundingClientRect();
  }
  const menuBorders = ["top", "right", "bottom", "left"].flatMap(side =>
    ["width", "style", "color"].map(part => "border-" + side + "-" + part));
  function raiseMenu(el, state) {
    const view = el.ownerDocument.defaultView;
    const css = view.getComputedStyle(el);
    const absolute = css.position === "absolute";
    if ((!absolute && css.position !== "fixed") || applied.has(el) || el.hasAttribute("popover")) return;
    const originalBox = absolute && el.getBoundingClientRect();
    // Undo only changes caused by the browser's default [popover] stylesheet.
    // Preserve site geometry, without moving the node or losing its listeners.
    const before = {}, typed = el.computedStyleMap?.();
    for (const name of ["top", "left", "right", "bottom", "width", "height", "box-sizing",
        "margin", ...menuBorders, "padding", "background-color", "color", "overflow"]) {
      // The resolved CSSOM value of an auto inset is a pixel offset. Retain
      // auto itself so bottom/right anchored menus follow future resizes.
      before[name] = typed?.get(name)?.toString() === "auto" ? "auto" : css.getPropertyValue(name);
    }
    state.raised = true;
    try {
      el.setAttribute("popover", "manual");
      openPopover(el);
      for (const name of Object.keys(before)) {
        if (css.getPropertyValue(name) === before[name] ||
            (before[name] === "auto" && typed?.get(name)?.toString() === "auto")) delete before[name];
      }
      // A positioned ancestor is no longer the containing block in the top
      // layer. Use the actual displacement to retain margins and transforms.
      if (absolute) Object.assign(before, {position: "fixed", inset: "0 auto auto 0"});
      applyStyle(el, longhands(before));
      if (absolute) {
        const box = el.getBoundingClientRect(), zoom = el.currentCSSZoom || 1;
        applyStyle(el, {left: (originalBox.left - box.left) / zoom + "px",
          top: (originalBox.top - box.top) / zoom + "px"});
      }
      applied.get(el).wasPromoted = true;
    } catch {
      lowerMenu(el, state);
      state.blocked = true;
    }
  }
  function triggerPriority(el) {
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return -1;
    const expanded = el.getAttribute("aria-expanded");
    return expanded === "true" ? 2 : expanded === "false" ? 0 : 1;
  }
  function syncMenus() {
    if (!active || !menuStage) return;
    menuObserver.disconnect();
    menuTargetIds.clear();
    const links = new Map(), watched = new Set(), revealed = new Set();
    for (const trigger of menuLinks) {
      if (!trigger.isConnected || !trigger.ownerDocument.defaultView || !inMenuScope(trigger)) {
        menuLinks.delete(trigger);
        continue;
      }
      menuObserver.observe(trigger, {attributes: true,
        attributeFilter: [...linkAttributes, "aria-expanded", "hidden", "aria-hidden"]});
      for (const id of menuIds(trigger)) {
        menuTargetIds.add(id);
        const el = linkedMenu(trigger, id);
        if (!el || !eligibleMenu(el)) continue;
        const other = links.get(el);
        if (!other || triggerPriority(trigger) > triggerPriority(other)) links.set(el, trigger);
        if (!linkedMenus.has(el)) linkedMenus.set(el, {trigger, linked: true});
      }
    }
    for (const [el, state] of linkedMenus) {
      const trigger = links.get(el) || state.trigger;
      if (!el.isConnected || !trigger.isConnected || !trigger.ownerDocument.defaultView || !inMenuScope(trigger) ||
          (state.linked && !links.has(el)) || !eligibleMenu(el)) {
        lowerMenu(el, state);
        linkedMenus.delete(el);
        openPortals.delete(el);
        continue;
      }
      state.trigger = trigger;
      let visible = trigger.getAttribute("aria-expanded") !== "false";
      for (let node = el; node && node !== el.ownerDocument.body; node = parent(node)) {
        watched.add(node);
        if (node.matches('[hidden], [aria-hidden="true"], [data-state="closed"]')) visible = false;
        // An ancestor suspended by Frameon hides its children's geometry.
        if (visible && bgStyles.has(node)) {
          revealed.add(node);
          revealBackground(node);
        }
      }
      if (state.raised && (!el.matches(":popover-open") || el.getAttribute("popover") !== "manual")) {
        lowerMenu(el, state);
        state.blocked = true;
      }
      const view = el.ownerDocument.defaultView;
      visible = visible && isVisible(el) && isOpaque(el);
      if (visible) {
        const {width, height} = el.getBoundingClientRect();
        visible = !!width && !!height &&
          (el.matches(menuRole) || (/^(fixed|absolute)$/.test(view.getComputedStyle(el).position) &&
            !!firstMenuItem(el)));
      }
      if (!visible) state.blocked = false;
      if (visible && !state.raised && !state.blocked) raiseMenu(el, state);
      state.visible = visible && !state.blocked;
      if (!state.visible) {
        lowerMenu(el, state);
        openPortals.delete(el);
      } else openPortals.add(el);
    }
    refreshPortals();
    // Re-suspend CSS-hidden owners before resuming observation, otherwise our
    // own content-visibility writes would repeatedly wake a closed menu.
    for (const owner of revealed) if (!portalOwners.has(owner)) updateSibling(owner);
    menuAncestors = new WeakSet(watched);
    for (const node of watched) menuObserver.observe(node, {attributes: true,
      attributeFilter: ["hidden", "aria-hidden", "data-state", "style", "class", "popover"]});
  }
  function resetMenus() {
    menuObserver.disconnect();
    menuAncestors = new WeakSet();
    clearMenuIntent();
    menuStage = null;
    menuLinks.clear();
    menuTargetIds.clear();
    for (const [el, state] of linkedMenus) {
      lowerMenu(el, state);
      openPortals.delete(el);
    }
    linkedMenus.clear();
  }
  function pruneMenus() {
    // A chat row replacement should never measure every menu again.
    for (const trigger of menuLinks) {
      if (!trigger.isConnected || !trigger.ownerDocument.defaultView || !inMenuScope(trigger)) return syncMenus();
    }
    for (const [el, {trigger}] of linkedMenus) {
      if (!el.isConnected || !el.ownerDocument.defaultView || !trigger.isConnected || !inMenuScope(trigger)) return syncMenus();
    }
  }
  function syncBackground(best) {
    if (menuStage && menuStage !== best?.stage) resetMenus();
    const now = performance.now();
    for (const [token, snapshot] of released) {
      if (now < snapshot.expires) break;
      released.delete(token);
    }
    const enabled = active && suspendBg && !bgBypass && best && !pendingNavigation;
    // scan() always clears the previous path. Stable paths are maintained by
    // childList deltas, including moves, rather than rescanning every sibling.
    if (enabled && bgParents.size) return;
    bgParents.clear();
    portalOwners.clear();
    if (!enabled) {
      backgroundObserver.disconnect();
      for (const el of bgStyles.keys()) revealBackground(el);
      return;
    }
    for (const target of [...best.enclosing, best.stage]) {
      const doc = target.ownerDocument;
      for (let node = target; node && node !== doc.body && node !== doc.documentElement;) {
        const container = node.parentNode;
        if (!container?.children) break;
        bgParents.set(container, node);
        node = slotOf(node) || container.host || container;
      }
    }
    refreshPortals();
    for (const container of bgParents.keys()) {
      for (const el of container.children) updateSibling(el);
    }
  }

  function rememberSize(el) {
    if (resizeBefore.has(el) || !el.isConnected) return;
    const {width, height} = el.getBoundingClientRect();
    resizeBefore.set(el, {width, height});
  }
  function flushResize() {
    resizeFrame = 0;
    const windows = new Set();
    for (const [node, before] of resizeBefore) {
      const win = node.ownerDocument.defaultView;
      if (!node.isConnected || !win || win.closed || win.document !== node.ownerDocument) continue;
      const {width, height} = node.getBoundingClientRect();
      if (width !== before.width || height !== before.height) windows.add(win);
    }
    resizeBefore.clear();
    for (const win of windows) {
      const event = new win.Event("resize");
      resizeSignals.add(event);
      win.dispatchEvent(event);
    }
  }
  function layout(best, intermediate = false) {
    const previousTargets = new Set(promoted);
    const desired = new Map();
    function style(el, values) {
      desired.set(el, Object.assign(desired.get(el) || {}, values));
    }
    const targets = best ? [...best.enclosing, best.stage] : [];
    if (targets.length !== previousTargets.size || targets.some(el => !previousTargets.has(el))) {
      for (const el of previousTargets) rememberSize(el);
      for (const el of targets) rememberSize(el);
      syncBackground(null);
    }
    for (const target of targets) {
      style(target, stage);
      style(target.ownerDocument.documentElement, rootStyle);
    }
    if (best) mediaLayout(best, style);
    for (const el of promoted) if (!targets.includes(el)) release(el);
    for (const target of targets) {
      try { promote(target); }
      catch (error) {
        // A site may cancel beforetoggle on the optional outer toolbar.
        // Retry once with the inner player, before applying any new styles.
        if (target !== best.stage || target === best.player || !targetConnected(best) ||
            !visiblePath(best.media, best.player, best.player, best.enclosing)) throw error;
        useInnerStage(best.scope, best.player);
        best.stage = best.player;
        boxModels.delete(target);
        return layout(best, intermediate);
      }
    }
    if (best?.stage === best?.media && best?.media?.localName === "video") style(best.media, video);
    // Keep only the visibility signal while the selected player is hidden,
    // so a second CSSOM edit can bring it back without a playback event.
    const tracked = best || (active && discovery?.hiddenVisibility?.size && selection?.best);
    if (tracked) {
      for (const [el, watch] of visibilitySheets) {
        if (watch.inline && (el === tracked.media || el === tracked.player || el === tracked.stage ||
            tracked.enclosing.includes(el))) style(el, watch.inline);
      }
    }
    // Preserve property priorities and any later inline changes made by the site.
    for (const [el, snapshot] of applied) {
      if (linkedMenus.get(el)?.raised) continue;
      rememberSiteChanges(el, snapshot);
      const values = desired.get(el);
      if (values && [...snapshot.props.keys()].every(name => name in values)) continue;
      undoStyle(el, snapshot, active && !values, previousTargets.has(el));
    }
    for (const [el, values] of desired) applyStyle(el, values);
    syncBackground(best);
    if (active && !intermediate && resizeBefore.size && !resizeFrame) resizeFrame = requestAnimationFrame(flushResize);
  }
  function applyStyle(el, values) {
    if (!el.style) return;
    let snapshot = applied.get(el);
    if (!snapshot) {
      snapshot = {raw: originalStyle(el), props: new Map(), edits: new Map()};
      applied.set(el, snapshot);
      const value = String(++nextStamp);
      tokens.set(el, value);
      originals.set(value, el);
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
    const backup = JSON.stringify([snapshot.raw, snapshot.written,
      promoted.has(el) || !!linkedMenus.get(el)?.raised, [...snapshot.edits]]);
    const data = tokens.get(el) + ":" + backup;
    if (el.getAttribute(stamp) !== data) el.setAttribute(stamp, data);
  }

  const exitHint = "Esc";
  function setBorderlessLabel(borderless, helper) {
    if (typeof borderless === "boolean" && tileActive !== borderless) {
      tileActive = borderless;
      if (swapPicker && (!swapPicker.hidden || pendingSwap?.lookup)) {
        swapButton.focus({preventScroll: true});
        setSwapPickerOpen(false);
      }
    }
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
  function setToolsOpen(open) {
    if (!tools || open === !tools.hidden) return;
    if (!open) setSwapPickerOpen(false);
    tools.hidden = !open;
    moreButton.setAttribute("aria-expanded", String(open));
  }
  function setSwapPickerOpen(open) {
    if (!open) {
      // Closing the tools cancels a lookup, including its one-click shortcut.
      // A swap already sent to the worker must still block duplicate clicks.
      if (pendingSwap?.lookup) pendingSwap = null;
      pickerMode = undefined;
      swapPicker.replaceChildren();
    }
    swapPicker.hidden = !open;
    swapButton.setAttribute("aria-expanded", String(open));
  }
  function targetKind(target) {
    return target.kind ?? (target.current ? "self" : target.empty ? "empty" : "window");
  }
  function swapChoice(target, remote = false) {
    const {position, title, tabId, slot} = target;
    const kind = targetKind(target);
    const button = document.createElement("button");
    button.type = "button";
    const current = kind === "self";
    if (current) {
      button.disabled = true;
      button.dataset.current = "true";
    } else {
      button.dataset.action = "swapTarget";
    }
    if (kind === "empty") {
      button.dataset.slot = slot;
      button.textContent = position + " · 빈 칸으로 이동";
    } else {
      if (!current) button.dataset.tabId = tabId;
      if (!remote) {
        const location = document.createElement("span");
        location.textContent = position + (current ? " · 현재" : "");
        button.append(location);
      }
      const name = document.createElement("span");
      name.textContent = title;
      button.append(name);
      button.title = title;
    }
    return button;
  }
  function chooseSwapTarget({targets = [], otherTargets = [], cols = 1, preset, focus, borderless}) {
    const choices = targets.filter(t => targetKind(t) !== "self").concat(otherTargets);
    if (!choices.length) return showNotice("교환할 다른 영상 창이 없습니다.");
    // Never let a missing ID fall through to the legacy untargeted swap.
    for (const choice of choices) {
      const id = targetKind(choice) === "empty" ? choice.slot : choice.tabId;
      if (!Number.isSafeInteger(id) || id < 0) throw new Error("교환할 창 정보를 확인할 수 없습니다. 다시 시도하세요.");
    }
    if (choices.length === 1 && targetKind(choices[0]) === "window") return {targetTabId: choices[0].tabId};

    clearNotice();
    pickerMode = borderless;
    const grid = document.createElement("section");
    grid.style.setProperty("--cols", preset === "focus3" ? 2 : Math.max(1, cols));
    if (preset === "focus3" && focus) grid.dataset.focus = focus;
    for (const target of targets) grid.append(swapChoice(target));
    swapPicker.append(grid);
    if (otherTargets.length) {
      const heading = document.createElement("p");
      heading.textContent = "다른 모니터";
      swapPicker.append(heading);
      for (const target of otherTargets) swapPicker.append(swapChoice(target, true));
    }
    setSwapPickerOpen(true);
  }
  function toggleBgBypass() {
    bgBypass = !bgBypass;
    bypassButton.textContent = bgBypass ? "이 창 절전 켜기" : "이 창 절전 끄기";
    syncBackground(discovery?.best);
    return {ok: true, bgBypass};
  }
  function syncPanelZoom() {
    const body = document.body;
    if (!body) return;
    // vw/vh and the breakpoints already account for tab zoom and DPI.
    // Cancel only the CSS zoom inherited through the panel's ancestors.
    const zoom = body.currentCSSZoom || ((parseFloat(getComputedStyle(document.documentElement).zoom) || 1) *
      (parseFloat(getComputedStyle(body).zoom) || 1));
    if (zoom !== 1 || panel.style.zoom && panel.style.zoom !== "initial") {
      panel.style.setProperty("zoom", String(1 / zoom), "important");
    }
  }
  function ensurePanelOpen(force = false) {
    if (!active || !panel || panel.inert || document.fullscreenElement || (hideHint && !force)) return;
    try {
      if (!panel.isConnected) controls();
      if (panel.getAttribute("popover") !== "manual") panel.setAttribute("popover", "manual");
      const focused = panelCovered && panelRoot.activeElement;
      if (panelCovered && panel.matches(":popover-open")) panel.hidePopover();
      if (!panel.matches(":popover-open")) panel.showPopover();
      panelCovered = false;
      if (focused) focused.focus({preventScroll: true});
    } catch { /* A blocked hint must not interrupt player observation. */ }
  }
  function showHint(visible, force = false) {
    if (!panel || (visible && (document.fullscreenElement || (hideHint && !force)))) return;
    if (visible && panel.inert) syncPanelZoom();
    const opacity = visible ? "1" : "0";
    if (panel.style.opacity !== opacity || panel.style.getPropertyPriority("opacity") !== "important") {
      panel.style.setProperty("opacity", opacity, "important");
    }
    if (panel.inert === visible) panel.inert = !visible;
    if (visible) return ensurePanelOpen(force);
    panelCovered = false;
    pointerInside = false;
    setToolsOpen(false);
    clearNotice();
    if (panel.matches(":popover-open")) {
      try { panel.hidePopover(); } catch { /* The site may have removed it. */ }
    }
  }
  function clearNotice() {
    if (!label.hasAttribute("data-error")) return;
    label.textContent = exitHint;
    label.removeAttribute("data-error");
  }
  function showNotice(message) {
    label.setAttribute("data-error", "");
    label.textContent = message;
    showHint(true, true);
  }
  function configureHint(hide) {
    hideHint = hide;
    if (hide) showHint(false);
    else ensurePanelOpen();
  }
  function hideWhenIdle() {
    if (!pointerInside && !panelRoot?.activeElement) showHint(false);
  }
  function onPanelFocusOut(event) {
    // A native Tab can run microtasks before focus reaches the next button.
    if (panelRoot.contains(event.relatedTarget)) return;
    const session = sessionId;
    queueMicrotask(() => { if (session === sessionId) hideWhenIdle(); });
  }
  const hintMenu = menuRole + ',dialog,[aria-modal=true],[role=alertdialog],[role^=menuitem],[role=option]';
  const hintControl = directControl + ',textarea,summary,[contenteditable=true]';
  function hoverPath(event) {
    const path = event.composedPath();
    let hit = path[0];
    // pointerenter and composed events from closed trees can report only
    // the host. Restore the innermost hit before testing small actions.
    if (event.type === "pointerenter" || closedRoots.has(hit)) {
      for (let root; (root = shadowOf(hit));) {
        const next = root.elementFromPoint(event.clientX, event.clientY);
        if (next?.getRootNode() !== root) break;
        hit = next;
      }
      const inner = [];
      for (let node = hit; node && node !== path[0]; node = composedParent(node)) inner.push(node);
      path.unshift(...inner);
    }
    // Chrome enters the iframe element before its inner button. Let the
    // observed child document decide from the actual pointer target.
    if (hit.localName === "iframe" && observers.has(hit.contentDocument)) return null;
    return path;
  }
  function blocksHint(path, top) {
    if (path.some(el => (el.matches?.(hintMenu) && !isPlayerDialog(el)) || linkedMenus.get(el)?.visible)) return true;
    if (ownsFullscreen(path)) return true;
    // Let users reach an open bar across title links and gaps between its
    // buttons. The very edge also works when a site fills the entire header.
    if (top <= 6 || (!panel.inert && panel.matches(":popover-open") && panel.style.opacity === "1")) return false;
    return path.some(el => {
      if (!el.matches?.(hintControl) || discovery?.path?.has(el)) return false;
      if (!el.matches("button,[role=button]")) return true;
      // A click-to-play surface can itself be a button. Only measure actual
      // button candidates on entry, and still protect a small nested action.
      const {width, height} = el.getBoundingClientRect();
      const view = el.ownerDocument.defaultView;
      return width * height < view.innerWidth * view.innerHeight * 0.3;
    });
  }
  function trackPointer(event) {
    if (!active || !panel) return;
    // Only the outer window delivers viewport-relative coordinates. A child
    // frame may start above the viewport, and an open bar can extend past 48px.
    let top = event.clientY;
    if (top > 48 && event.currentTarget === window && panel.inert) return;
    if (document.fullscreenElement || (hideHint && panel.inert) ||
        event.pointerType === "touch" || event.sourceCapabilities?.firesTouchEvents) return;
    if (event.type !== "pointermove" && event.relatedTarget) return;
    const view = event.view || event.target.ownerDocument?.defaultView || event.currentTarget;
    for (let win = view; win && win !== window; win = win.parent) {
      const frame = win.frameElement;
      if (!frame) return;
      // A promoted frame fills its parent, but its CSS pixels may still
      // differ from the parent's. Older Chrome lacks currentCSSZoom.
      if (promoted.has(frame)) {
        top *= frame.currentCSSZoom || (win.innerHeight ? win.parent.innerHeight / win.innerHeight : 1);
      } else {
        const rect = frame.getBoundingClientRect(), height = frame.offsetHeight;
        top = rect.top + (top + frame.clientTop) * (height ? rect.height / height : 1);
      }
    }
    const band = Math.min(48, Math.max(24, window.innerHeight / 4));
    // On entry Chrome dispatches pointerenter once per ancestor. Only the
    // actual hit may activate the bar, never a toolbar surrounding a button.
    if (event.type === "pointerenter" && (top > band || !event.target.matches ||
        view.document.elementFromPoint(event.clientX, event.clientY) !== event.target)) return;
    // A small movement during a press must not turn the following blur into
    // a pointer exit. A drag over the page still cannot open a closed panel.
    let inside = (!panel.inert && event.target === panel) || (!event.buttons && top >= 0 &&
      (top <= band || (!panel.inert && top <= panel.getBoundingClientRect().bottom + 2)));
    if (inside && event.target !== panel) {
      const path = hoverPath(event);
      if (!path) return;
      inside = !blocksHint(path, top);
    }
    pointerInside = inside;
    if (pointerInside) showHint(true);
    else if (!panel.inert) hideWhenIdle();
  }
  function leaveDocument(event) {
    // A null pointerout target is also common at frame and shadow boundaries.
    // Only leaving the outer document ends a hover across those boundaries.
    if (!event.relatedTarget && event.pointerType !== "touch") {
      pointerInside = false;
      hideWhenIdle();
    }
  }
  function controls() {
    if (!panel) {
      panel = document.createElement("div");
      panel.setAttribute("popover", "manual");
      panel.inert = true;
      panel.style.cssText = "all:initial!important;position:fixed!important;inset:6px auto auto 50%!important;transform:translateX(-50%)!important;width:max-content!important;max-width:calc(100vw - 8px)!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;pointer-events:none!important;opacity:0!important;";
      panel.style.setProperty("max-height", "calc(100vh - 12px)", "important");
      panel.style.setProperty("overflow", "auto", "important");
      panelRoot = panel.attachShadow({mode: "closed"});
      const styles = document.createElement("style");
      styles.textContent = `
        div, [role=status] { display:flex; align-items:center; justify-content:center; gap:2px;
          background:#191921ed; border-radius:16px; padding:3px 5px; color:#fff7ef; font:12px/1.35 system-ui,sans-serif; }
        [hidden], [role=status]:not([data-error]) { display:none; }
        [role=status] { color:#ffcfac; overflow-wrap:anywhere; margin-top:2px; }
        div > span { padding:0 4px; color:#eaded9; white-space:nowrap; }
        button { border:0; border-radius:12px; padding:4px 7px; font:inherit; color:inherit;
          background:transparent; white-space:nowrap; pointer-events:auto; cursor:pointer; }
        button:hover, button:focus-visible { background:#ffffff26; color:#ffb599; }
        button > span { pointer-events:none; }
        button[data-active="true"], button[aria-expanded=true] {
          color:#ffbea8; background:#593a36; box-shadow:inset 0 0 0 1px #ff9474; }
        /* Keep the row gap inside the hit area without intercepting clicks outside the controls. */
        div { pointer-events:auto; }
        #tools { border-top:2px solid transparent; background-clip:padding-box; }
        #swap-picker:not([hidden]) { display:block; }
        #swap-picker { contain:inline-size; box-sizing:border-box; max-height:clamp(42px,100vh - 84px,320px);
          overflow:auto; overscroll-behavior:contain; direction:ltr;
          margin-top:2px; padding:6px; font-size:clamp(11px,3vw,12px); border-radius:12px; }
        #swap-picker section { display:grid; gap:4px; grid-template-columns:repeat(var(--cols),minmax(0,1fr)); }
        @media (min-width:190px) {
          #swap-picker [data-focus=horizontal] button:first-child { grid-row:span 2; }
          #swap-picker [data-focus=vertical] button:first-child { grid-column:span 2; }
        }
        #swap-picker button { min-width:0; max-width:100%; padding:5px 7px; background:#ffffff10;
          border:1px solid #ffffff24; border-radius:8px; text-align:start; }
        #swap-picker button span { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        #swap-picker section span:first-child, #swap-picker p { color:#cabfba; font-size:11px; }
        #swap-picker [data-current=true] { border-color:#ff9474; background:#593a36; cursor:default; }
        #swap-picker [data-current=true] span:first-child { color:#ffbea8; }
        #swap-picker [data-slot] { border-style:dashed; border-color:#ffffff78; text-align:center;
          white-space:normal; word-break:keep-all; overflow-wrap:anywhere; }
        #swap-picker button:enabled:is(:hover,:focus-visible) { background:#ffffff26; border-color:#ff9474; }
        #swap-picker p { margin:7px 3px 0; }
        #swap-picker > button { max-width:calc(100% - 3px); margin:3px 3px 0 0; border-radius:14px; }
        @media (max-width:440px) {
          div { gap:1px; padding:3px; font-size:11px; }
          button { padding:5px 3px; } div > span { padding:0 2px; }
        }
        @media (max-width:380px) {
          div { font-size:10px; }
          button { padding:5px 2px; }
        }
        @media (max-width:329px) {
          [data-action=fitAspect] span { display:none; }
          div { font-size:9px; padding:3px 2px; }
          button { padding:6px 1px; } div > span { padding:0 1px; }
        }
        @media (max-width:279px) { div { font-size:8px; } }
        @media (min-width:260px) { [data-action=more] { min-width:24px; } }
        @media (max-width:259px) {
          div { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); box-sizing:border-box;
            width:calc(100vw - 8px); font-size:clamp(8px,7vw,11px); border-radius:10px; }
          div > span, [data-action=tile] span { display:none; }
          button { min-width:0; padding:3px 1px; white-space:normal; overflow-wrap:anywhere; }
          [data-action=more], #tools button:last-child { grid-column:1/-1; }
          #swap-picker { max-height:max(42px,100vh - 148px); }
          #swap-picker section { grid-template-columns:repeat(min(2,var(--cols)),minmax(0,1fr)); }
        }
        @media (max-width:259px) and (max-height:200px) {
          div:first-of-type:has(~ #swap-picker:not([hidden])) { display:none; }
          div:first-of-type, #tools { grid-template-columns:repeat(3,minmax(0,1fr)); }
          [data-action=more], #tools button:last-child { grid-column:auto; }
          #swap-picker { max-height:max(42px,100vh - 64px); }
        }
        @media (max-width:189px) and (max-height:110px) {
          div:first-of-type, #tools { font-size:9px; }
        }
        @media (max-width:189px) { #swap-picker section { grid-template-columns:minmax(0,1fr); } }
      `;
      const bar = document.createElement("div");
      bar.setAttribute("role", "group");
      bar.setAttribute("aria-label", "영상 창 제어");
      const esc = document.createElement("span");
      esc.textContent = exitHint;
      bar.append(esc);
      tools = document.createElement("div");
      tools.id = "tools";
      tools.hidden = true;
      tools.setAttribute("role", "group");
      tools.setAttribute("aria-label", "추가 도구");
      label = document.createElement("span");
      label.setAttribute("role", "status");
      label.textContent = exitHint;
      function button(row, action, text, title = text) {
        const control = document.createElement("button");
        control.type = "button";
        control.dataset.action = action;
        control.textContent = text;
        control.title = title;
        row.append(control);
        return control;
      }
      const fit = button(bar, "fitAspect", "비율", "비율 맞춤");
      fit.setAttribute("aria-label", "비율 맞춤");
      fit.append(document.createElement("span"));
      fit.lastChild.textContent = " 맞춤";
      tileButton = button(bar, "tile", "분할", "영상 창 분할 배치 또는 프레임리스 해제");
      fullscreenButton = button(bar, "toggleFullscreen", "전체화면", "전체화면 전환 또는 해제");
      button(bar, "restore", "복구", "일반 탭으로 복구");
      moreButton = button(bar, "more", "⋯", "추가 도구");
      moreButton.setAttribute("aria-label", "추가 도구");
      moreButton.setAttribute("aria-controls", tools.id);
      moreButton.setAttribute("aria-expanded", "false");
      swapPicker = document.createElement("div");
      swapPicker.id = "swap-picker";
      swapPicker.hidden = true;
      swapPicker.setAttribute("role", "group");
      swapPicker.setAttribute("aria-label", "교환할 영상 창 또는 이동할 빈 칸");
      swapButton = button(tools, "swapCell", "칸 교환");
      swapButton.setAttribute("aria-controls", swapPicker.id);
      swapButton.setAttribute("aria-expanded", "false");
      button(tools, "reselect", "본영상 재선택");
      bypassButton = button(tools, "toggleBgBypass", "이 창 절전 끄기");
      panelRoot.append(styles, bar, tools, swapPicker, label);
      panelRoot.addEventListener("focusout", onPanelFocusOut);
      panelRoot.addEventListener("click", handlePanelClick, true);
    }
    if (!panel.isConnected) document.body?.append(panel);
    if (!panel.inert) syncPanelZoom();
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
  let controlsDirty = false;
  const controlObserver = new MutationObserver(checkControls);
  function checkControls(changes) {
    const scope = discovery?.best?.scope;
    if (!active || !scope) return;
    if (changes) {
      let inspect = false, newLink = false;
      for (const {attributeName: name, target} of changes) {
        if (linkAttributes.includes(name) && menuStage && !menuLinks.has(target) &&
            target.matches(menuLink) && inMenuScope(target)) {
          menuLinks.add(target);
          newLink = true;
        }
        // Auto-hiding bars can change flow without changing the control tree.
        // A cosmetic class or animated opacity must not reapply the layout.
        if (scope.barFlow.has(target)) {
          if (scope.barFlow.get(target) !== inFlow(target)) layoutDirty = true;
          // An overlay can reserve space via :has() even when it never joins
          // normal flow. Coalesce its inset check with path style changes.
          else if (visibilityAttributes.has(name)) visibilityDirty = true;
        }
        if (name === "hidden" || name === "style") continue;
        if ((name === "class" || name === "id") && scope.dedicated.has(target) === target.matches(adapterControls)) continue;
        inspect = true;
      }
      if (newLink) syncMenus();
      if (!inspect) {
        if (layoutDirty || visibilityDirty) armTimer();
        return;
      }
    }
    controlsDirty = true;
    armTimer();
  }
  function watchControls(scope) {
    controlObserver.disconnect();
    if (!scope) return;
    const nearAttributes = [...controlAttributes, "class", "id"];
    const barAttributes = [...nearAttributes, "hidden", "style"];
    scope.barFlow = new Map();
    for (const {bars} of scope.layers.values()) {
      for (const bar of layerBars(bars)) {
        scope.barFlow.set(bar, inFlow(bar));
        controlObserver.observe(bar, {attributes: true, attributeFilter: barAttributes});
      }
    }
    for (const el of scope.watched) {
      if (scope.barFlow.has(el)) continue;
      controlObserver.observe(el, {attributes: true, attributeFilter: scope.nearby.has(el) ? nearAttributes : controlAttributes});
    }
  }
  function updateControls(best) {
    const old = best.scope;
    if (!old || !targetConnected(best)) return false;
    const scope = controlScope(best.media, old.icons ? null : best.player, old.icons);
    if (best.ad) useInnerStage(scope, best.player);
    if (old.icons && scope.stage !== best.player) return false;
    if (!isVisible(scope.stage)) return false;
    // A partial scan cannot disprove an established control relationship.
    // Real removals, moves, or boundaries must still release the old stage.
    if (scope.truncated && !scope.blocked && old.stage !== scope.stage &&
        withinPlayer(scope.stage, old.stage) && isVisible(old.stage) &&
        [...old.layers].every(([node, {branch, bars}]) => parent(branch) === node &&
          bars.every(bar => bar.isConnected && parent(bar) === node && controlBranch(bar) !== "blocked"))) return false;
    best.scope = scope;
    best.stage = scope.stage;
    watchControls(scope);
    if (old.stage !== scope.stage || old.layers.size !== scope.layers.size) return true;
    if (old.excluded.size !== scope.excluded.size || [...scope.excluded].some(el => !old.excluded.has(el))) return true;
    for (const [node, {branch, bars}] of scope.layers) {
      const before = old.layers.get(node);
      if (before?.branch !== branch || before.bars.length !== bars.length ||
          before.bars.some((el, i) => el !== bars[i])) return true;
    }
    return false;
  }
  function armTimer() {
    if (active && !timer) timer = setTimeout(() => {
      timer = 0;
      let update = refreshPending || layoutDirty;
      const best = discovery?.best;
      if (controlsDirty && best && !needsDiscovery && updateControls(best)) {
        best.layoutFailed = false;
        update = true;
      }
      controlsDirty = false;
      if (transitionsDirty) {
        transitionsDirty = false;
        for (const [el, watch] of visibilitySheets) syncVisibilityTransition(el, watch);
      }
      if (visibilityDirty && entry && (entry.hidden.some(el => el.isConnected && isVisible(el) && !isCollapsed(el)) ||
          entrySignalChanged())) {
        entryDirty = update = true;
      }
      if (visibilityDirty && best && !visiblePath(best.media || best.player, best.player, best.stage, best.enclosing)) {
        needsDiscovery = true;
        update = true;
      }
      if (visibilityDirty && !best && discovery?.hiddenVisibility?.size && selection) {
        const {media, player, stage, enclosing} = selection.best;
        if (targetConnected(selection.best) && visiblePath(media, player, stage, enclosing)) {
          needsDiscovery = true;
          update = true;
        }
      }
      if (visibilityDirty && !needsDiscovery && best?.scope?.layers.size && pathInsetsChanged(best)) {
        layoutDirty = update = true;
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
  // Only a selected same-origin document can advance its own history. Its
  // parent iframe.src and the top-level URL both stay unchanged on pushState.
  function onEmbedNavigation(event) {
    const url = event.currentTarget.currentEntry?.url;
    if (!url || !event.from?.url || navigationKey(new URL(event.from.url)) !== navigationKey(new URL(url))) discoverSoon();
  }
  function watchFrameNavigation(doc, embed) {
    // An empty embed is still selected in its parent document. Watch its
    // own history too until a video takes over, even in nested frames.
    const inner = embed?.defaultView?.navigation;
    if (embedNavigation !== inner) {
      embedNavigation?.removeEventListener("currententrychange", onEmbedNavigation);
      embedNavigation = inner;
      embedNavigation?.addEventListener("currententrychange", onEmbedNavigation);
    }
    const next = doc !== document ? doc?.defaultView?.navigation : undefined;
    if (frameNavigation === next) return;
    frameNavigation?.removeEventListener("currententrychange", schedule);
    frameNavigation = next;
    frameNavigation?.addEventListener("currententrychange", schedule);
  }
  // One deadline per navigation, no polling. An unchanged visible player
  // can return to path-only observation without scanning the page again.
  function watchNavigation() {
    clearTimeout(navigationTimer);
    if (!pendingNavigation?.expiresAt) return;
    const transition = pendingNavigation;
    navigationTimer = setTimeout(() => {
      if (!active || transition !== pendingNavigation) return;
      const previous = transition.previous;
      const best = discovery?.best;
      if (best && best.media === previous.best.media && best.player === previous.best.player &&
          targetConnected(best) && visiblePath(best.media, best.player, best.stage, best.enclosing)) {
        selection = previous;
        if (transition.frame) selection.documentURL = transition.frame.URL;
        pendingNavigation = null;
        syncBackground(best);
        syncObservers(discovery);
      } else {
        refresh();
      }
    }, Math.max(0, Math.ceil(transition.expiresAt - performance.now())));
  }
  const adEvents = ["playing", "ended", "emptied"];
  const entryFilter = [...attributeFilter, ...(platform.discoveryAttributes || [])];
  // Coalesce animations and UI classes on an ad path. Only a change of
  // role, identity, visibility or usable size warrants rebuilding its layout.
  const entryAttributes = new MutationObserver(changes => {
    if (!entry) return;
    if (changes.some(c => !visibilityAttributes.has(c.attributeName))) return checkEntry();
    entry.checkSignals = true;
    signalVisibility();
  });
  function entrySignal(el) {
    return (adNode(el) ? 4 : 0) + (platform.mainVideo && el.matches(platform.mainVideo) ? 8 : 0) + surfaceSize(el);
  }
  function entrySignalChanged() {
    if (!entry.checkSignals) return false;
    entry.checkSignals = false;
    for (const [el, value] of entry.signals) if (entrySignal(el) !== value) return true;
    return false;
  }
  function checkEntry() {
    if (!active || !discovery || pendingNavigation || entryLost) return;
    entryDirty = true;
    schedule();
  }
  function setEntry(next) {
    entryAttributes.disconnect();
    if (entry && entry.player !== next?.player) {
      for (const type of adEvents) entry.player.removeEventListener(type, checkEntry, true);
    }
    if (!next?.waiting) {
      clearTimeout(entryDeadline);
      entryDeadline = 0;
    } else if (!entryDeadline) {
      // A single grace period for the gap between the two presentations.
      // Expiry releases the shell, never another player's sidebar preview.
      entryDeadline = setTimeout(() => {
        if (!entry?.waiting || !active) return;
        setEntry(null);
        entryLost = true;
        entryDirty = true;
        schedule();
        showNotice("광고 후 본영상을 찾지 못했습니다. 본영상을 다시 선택하세요.");
      }, 30000);
    }
    if (next && entry?.player !== next.player) {
      for (const type of adEvents) next.player.addEventListener(type, checkEntry, true);
    }
    entry = next;
    entryDirty = false;
  }
  function selectMedia(manual, known, local) {
    const result = scan(known, local);
    const {candidates} = result;
    let best = chooseTarget(result);
    if (manual && candidates.length > 1) {
      const index = candidates.findIndex(c => c.media === manual.media && (c.media || c.player === manual.player));
      if (index >= 0) {
        // Prefer a playing main video on the first request. Subsequent
        // requests must also reach the third or fourth candidate.
        const larger = !manual.cycling && candidates.find(c =>
          c.opaque && c.priority === 3 && c.area > candidates[index].area);
        best = larger || candidates[(index + 1) % candidates.length];
      }
    }
    if (!best && entry) entryLost = true;
    const others = local && (selection?.otherPlayers || entry?.otherPlayers);
    if (best?.ad) best.ad.otherPlayers = others || new WeakSet(
      candidates.filter(c => !c.ad && c.player !== best.player).map(c => c.player));
    setEntry(best?.ad || null);
    if (best && !best.ad && !pendingNavigation) {
      const cycling = !!manual || (selection?.cycling && selection.best.media === best.media);
      selection = remember(best, candidates);
      if (others) selection.otherPlayers = others;
      selection.cycling = cycling;
    }
    discovery = watchScope(result, best);
    needsDiscovery = false;
    return candidates.length;
  }
  function reselect() {
    const previous = {media: discovery?.best?.media, player: discovery?.best?.player, cycling: selection?.cycling};
    setEntry(null);
    entryLost = false;
    selection = pendingNavigation = null;
    clearTimeout(navigationTimer);
    // Measure original sizes, not the outgoing player's full-window rectangle.
    layout(null, true);
    url = navigationKey(new URL(location.href));
    const count = selectMedia(previous);
    refresh();
    return {ok: true, selected: !!discovery.best, count};
  }
  const noLayoutSpace = "조작부를 배치할 영상 공간이 부족합니다.";
  function refresh(requirePlayer = false) {
    const transition = pendingNavigation;
    const currentURL = new URL(location.href);
    const pageURL = navigationKey(currentURL);
    const now = performance.now();
    const expired = pendingNavigation?.expiresAt && now >= pendingNavigation.expiresAt;
    if (expired) {
      // The destination may still be loading after its previous player left.
      const {previous, fromURL, frame, frameKey, expectedId} = pendingNavigation;
      const {best} = previous;
      const stillShowing = discovery?.best?.player === best.player && targetConnected(best) &&
        visiblePath(best.media, best.player, best.stage, best.enclosing) &&
        !isCollapsed(best.media) && !best.enclosing.some(isCollapsed);
      selection = url === pageURL && ((frameKey ?? url) === fromURL || stillShowing) ? previous : null;
      if (selection && frame) selection.documentURL = frame.URL;
      // If the old player disappeared, keep the destination constraints for
      // late arrivals. Never turn the deadline into a fresh pick of a preview.
      pendingNavigation = !selection && url === pageURL && (frame || expectedId || platform.id === "custom")
        ? {...pendingNavigation, expiresAt: null} : null;
      needsDiscovery = true;
    }
    if (url !== pageURL) {
      setEntry(null);
      entryLost = false;
      const previous = !expired && (selection || pendingNavigation?.previous);
      if (previous) {
        pendingNavigation = {previous, fromURL: pendingNavigation?.frame ? url : pendingNavigation?.fromURL ?? url,
          expectedId: platform.navigationId?.(currentURL), expiresAt: now + 8000};
        selection = null;
      }
      needsDiscovery = true;
      url = pageURL;
    } else if (!pendingNavigation || pendingNavigation.frame) {
      const previous = selection || pendingNavigation?.previous;
      const last = pendingNavigation?.frame ?? previous?.best.media.ownerDocument;
      const frame = previous?.best.enclosing.at(-1)?.contentDocument;
      // A reload can replace the Document before the coalesced history
      // callback runs. Follow only the URL reached in that same frame.
      if (frame && (frame === last || frame.URL === last.URL)) {
        const destination = new URL(frame.URL);
        const frameKey = navigationKey(destination);
        const fromURL = navigationKey(new URL(previous.documentURL));
        if (frameKey !== (pendingNavigation?.frameKey ?? fromURL)) {
          pendingNavigation = {previous, frame, frameKey, fromURL,
            expectedId: platform.navigationId?.(destination), expiresAt: now + 8000};
          selection = null;
          needsDiscovery = true;
        } else if (pendingNavigation) pendingNavigation.frame = frame;
      }
    }
    if (entry && (pendingNavigation || entry.player.ownerDocument !== entry.document ||
        entry.route !== navigationKey(new URL(entry.document.URL)))) {
      setEntry(null);
      entryLost = !pendingNavigation;
      needsDiscovery = true;
    }
    const local = entry || (entryDirty && discovery?.best);
    if (local && !pendingNavigation && targetConnected({player: local.player, stage: local.player, enclosing: local.enclosing}) &&
        (entryDirty || needsDiscovery || !targetConnected(discovery.best))) {
      selectMedia(null, null, local);
    } else if (needsDiscovery || !discovery || (discovery.best && !targetConnected(discovery.best))) {
      selectMedia();
    } else if (pendingNavigation && discovery.metadataReady) {
      selectMedia(null, discovery);
    }
    if (transition !== pendingNavigation) watchNavigation();
    const result = discovery;
    if (requirePlayer && !result.best) throw new Error(openingOwner ? entryChanged :
      "영상 창을 여는 동안 플레이어가 사라졌습니다. 다시 시도하세요.");
    // Only external removals should retry a failed promotion. Layout itself can
    // add and remove the attribute synchronously when native showPopover throws.
    waitingPopovers.disconnect();
    const best = result.best;
    const remeasure = layoutDirty;
    layoutDirty = false;
    try {
      if (remeasure && best?.scope) {
        remeasurePath(best);
        best.layoutFailed = false;
      }
      if (!best?.layoutFailed) {
        layout(best);
        // A 100%-high rail or an oversubscribed grid can consume the entire
        // stage. Undo once before ResizeObserver sees a self-induced collapse.
        // Keep the selection until the viewport, CSS or controls change.
        if (best?.scope?.layers.size && isCollapsed(best.media)) {
          if (requirePlayer) throw new Error(noLayoutSpace);
          layout(null);
          best.layoutFailed = !isCollapsed(best.media);
        }
      }
    }
    catch (error) {
      result.best = null;
      // A cancelled promotion can leave measurements for elements that
      // never reached applyStyle, so undoStyle cannot evict them.
      boxModels = new WeakMap();
      layout(null);
      if (requirePlayer) throw error;
    }
    controls();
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
    for (; node; node = composedParent(node)) {
      if (node === document) return true;
      if (node.nodeType === Node.DOCUMENT_NODE) {
        const frame = node.defaultView?.frameElement;
        if (!frame || frame.contentDocument !== node) return false;
      }
    }
    return false;
  }
  function pruneFrameScope() {
    pruneMenus();
    for (const el of openPortals) if (!inCurrentScope(el)) openPortals.delete(el);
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
    if (excludedFrame(frame)) return;
    const doc = frame.contentDocument;
    if (!doc || observers.has(doc)) return;
    discovery.roots.add(doc);
    observeRoot(doc);
    return doc.documentElement && inspectBranch(doc.documentElement);
  }
  function frameNeedsDiscovery(frame) {
    const best = discovery.best || selection?.best || pendingNavigation?.previous.best;
    return frame === best?.media || best?.enclosing.includes(frame) ||
      (!discovery.best && matchesPlatformFrame(frame));
  }
  function onFrameLoad(event) {
    const frame = event.currentTarget;
    if (frameNeedsDiscovery(frame)) return discoverSoon();
    pruneFrameScope();
    if (frameListeners.has(frame) && observeFrameContents(frame)) discoverSoon();
    if (openPortals.size || portalOwners.size) refreshPortals();
  }
  function cancelShadowChecks() {
    clearTimeout(shadowTimer);
    shadowTimer = 0;
    pendingShadowHosts.clear();
  }
  // attachShadow itself produces no mutation record. Give each nearby host
  // one bounded upgrade window. Once selected, inspect only its new root.
  function watchControlHost(host) {
    if (platform.id !== "custom" || host === panel || checkedHosts.has(host) ||
        !(host.localName.includes("-") || host.matches("div,span,section,article"))) return;
    checkedHosts.add(host);
    waitForShadow(host);
  }
  function waitForShadow(host) {
    if (!active || !host?.isConnected || host === panel || pendingShadowHosts.has(host) ||
        host.nodeType !== Node.ELEMENT_NODE || pendingShadowHosts.size >= maxShadowHosts || shadowOf(host)) return;
    pendingShadowHosts.set(host, performance.now() + 1600);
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
    const delays = [150, 250, 450, 400];
    let attempt = 0;
    function check() {
      if (!active) return cancelShadowChecks();
      const now = performance.now();
      let next = delays[Math.min(++attempt, delays.length - 1)];
      for (const [el, expires] of pendingShadowHosts) {
        const root = el.isConnected && shadowOf(el);
        if (root) {
          // Never drop a host from the pending set before its root is
          // observed. A synchronous stop can precede the scheduled scan.
          if (!observers.has(root)) {
            discovery.roots.add(root);
            observeRoot(root);
            for (const child of root.children) inspectBranch(child, true);
          }
          if (discovery.best) checkControls();
          else discoverSoon();
        }
        if (!el.isConnected || root || now >= expires) pendingShadowHosts.delete(el);
        else next = Math.min(next, expires - now);
      }
      shadowTimer = pendingShadowHosts.size ? setTimeout(check, Math.ceil(next)) : 0;
    }
    shadowTimer = setTimeout(check, delays[0]);
  }
  // Outer controls can live beside the stage. Use the same composed parents
  // that controlScope inspected, even when that sibling is currently hidden.
  function inControlBranch(container, scope) {
    const body = container?.ownerDocument.body;
    for (let p = container; p && p !== body; p = parent(p)) {
      if (scope.parents.has(p)) return true;
      // The player and a suspended chat may share an outer wrapper. These
      // branches are excluded from the control walk even inside that wrapper.
      if (p.localName === "aside" || p.localName === "nav" || p.localName === "main") return false;
      if (bgStyles.has(p) && p.localName !== "footer") {
        const name = controlName(p);
        if (p.getAttribute("role") === "log" || (unrelated.test(name) && !namedControls.test(name))) return false;
      }
    }
    return false;
  }
  // Walk each added branch once. Do not return early on a candidate: later
  // descendants can still carry stamps, stylesheets, frames or shadows.
  function inspectBranch(node, inScope) {
    if (node.nodeType !== Node.ELEMENT_NODE || node === panel) return false;
    const walker = node.childElementCount && node.ownerDocument.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
    const best = discovery?.best, scope = best?.scope;
    let checkHints = scope && !controlsDirty && (inScope ?? inControlBranch(parent(node), scope));
    let discover = false;
    for (let el = node; el; el = walker && walker.nextNode()) {
      if (el === panel) continue;
      const attributes = el.hasAttributes();
      if (attributes && el.hasAttribute(stamp)) cleanCopy(el);
      if (attributes && el.hasAttribute(bgStamp)) cleanBackgroundCopy(el);
      if (attributes && el.hasAttribute(visibilityStamp) && !visibilityTargets.has(el)) el.removeAttribute(visibilityStamp);
      if (!el.isConnected) continue;
      const root = shadowOf(el);
      if (!active) {
        if (root) for (const child of root.children) inspectBranch(child);
        continue;
      }
      registerPortal(el, attributes);
      if (isSheet(el)) {
        observeSheet(el);
        onSheetChange();
      }
      if (el === best?.media) discover = true;
      if (best && !entryDirty && (entry || best.player !== best.media) &&
          (attributes || el.localName === "video") && withinPlayer(el, best.player) &&
          (entry && el.localName === "video" || imaFrame(el) || el.matches(adLayers)) &&
          (entry || trustedOwner(best.player))) checkEntry();
      if (scope && !controlsDirty) {
        if (checkHints && (attributes || el.localName === "button" || el.localName.startsWith("media-")) &&
            el.matches(controlHints)) checkControls();
        // An existing player path can itself move into an added wrapper.
        if (!checkHints && scope.parents.has(el)) checkHints = true;
      }
      if (el.localName === "iframe") {
        if (frameNeedsDiscovery(el)) discover = true;
        discovery.frames.add(el);
        observeFrame(el);
        if (observeFrameContents(el)) discover = true;
      }
      if (el.localName === "video" || el.localName === "source") {
        const media = el.localName === "source" ? el.parentElement : el;
        if (!best || waitingForVideo(media)) discover = true;
      } else if (!best && isLateControl(el)) discover = true;
      if (root) {
        discovery.roots.add(root);
        observeRoot(root);
        for (const child of root.children) if (inspectBranch(child)) discover = true;
      } else if (!best) waitForShadow(el);
      else if (scope && platform.id === "custom" && el.localName.includes("-") &&
               inControlBranch(parent(el), scope)) {
        // A newly inserted host can leave the current layout unchanged until
        // its custom element upgrades. Don't wait for another layout pass.
        watchControlHost(el);
        startShadowChecks();
      }
    }
    return discover;
  }
  function isLateControl(el) {
    if (el.localName === platform.vime?.ui && vimeOwner(el)) return true;
    if (!el.matches(controlHints) && !(platform.id === "custom" && el.matches(iconActions))) return false;
    for (let node = parent(el); node && node !== el.ownerDocument.body; node = parent(node)) {
      if (node.querySelector("video") || shadowOf(node)?.querySelector("video")) return true;
    }
    return false;
  }

  function matchesPlayerContainer(el) {
    return el.matches(platform.players.join(",")) ||
      (platform.id === "custom" && !!(el.querySelector("video") || shadowOf(el)?.querySelector("video")));
  }

  function navigationIdentity(el) {
    if (attributeTargets.has(el)) return true;
    if (!el.isConnected) return false;
    const video = el.localName === "video", frame = el.localName === "iframe";
    if (!video && !frame && !el.matches(platform.players.join(",")) &&
        !(platform.identityContainer && el.matches(platform.identityContainer))) return false;
    if (isPreview(el) || inAdRegion(el)) return false;
    if (isAuxiliary(el)) {
      // A dedicated player may itself be mounted in an aside. Only its
      // exact destination ID can justify a scan, whether the change came
      // from the media itself or from its enclosing player.
      if (!pendingNavigation?.expectedId || inFeed(el)) return false;
      const media = video ? el : el.querySelector("video");
      const match = media && !inFeed(media) && playerForVideo(media);
      return !!match && match.player.matches(platform.players.join(",")) &&
        identity({...match, media}).contentId === pendingNavigation.expectedId;
    }
    if (video) return !!vimeOwner(el) || !!playerForVideo(el);
    return !frame || matchesPlatformFrame(el);
  }
  function onChanges(changes) {
    if (!active || !discovery) return;
    const best = discovery.best;
    const detached = best && !targetConnected(best);
    let added, siblings;
    let removed = false, discover = detached;
    for (const change of changes) {
      if (change.type !== "childList") continue;
      const direct = bgParents.has(change.target);
      for (const node of change.removedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        removed = true;
        if (direct) (siblings ??= new Set()).add(node);
        if (best?.scope?.watched.has(node) || best?.scope?.excluded.has(node)) checkControls();
        if (isSheet(node) || (node.childElementCount && node.querySelector(sheetSelector))) onSheetChange();
        if (best ? attributeTargets.has(node) : node.matches("video, source, iframe") ||
            node.querySelector("video, source, iframe")) discover = true;
      }
      for (const node of change.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (attributeTargets.has(change.target) || change.target.host) observeSibling(node);
        (added ??= new Set()).add(node);
        if (best?.scope?.parents.has(change.target) && node !== panel) checkControls();
        if (direct) (siblings ??= new Set()).add(node);
      }
    }
    if (added) {
      // Siblings in a burst share both walks. Keep the answers only for this
      // delivery, and distinguish the DOM parent from the assigned slot.
      let outerParent, controlParent, inScope;
      branches: for (const node of added) {
        if (added.size > 1) {
          if (changes.length > 1 && node.parentElement !== outerParent) {
            for (let p = node.parentElement; p; p = p.parentElement) if (added.has(p)) continue branches;
            outerParent = node.parentElement;
          }
          if (best?.scope && !controlsDirty) {
            const container = parent(node);
            if (controlParent !== container) {
              controlParent = container;
              inScope = inControlBranch(container, best.scope);
            }
          }
        }
        if (detached) waitForShadowTree(node);
        if (inspectBranch(node, inScope)) discover = true;
      }
    }
    if (removed && (observers.size > 1 || frameListeners.size)) pruneFrameScope();
    else if (removed) pruneMenus();
    if ((added || removed) && (openPortals.size || portalOwners.size)) refreshPortals();
    if (siblings) for (const node of siblings) updateSibling(node);
    if (entry && removed && [...entry.videos, ...entry.ads, ...entry.layers].some(el =>
        !el.isConnected || !withinPlayer(el, entry.player))) checkEntry();
    if (discover) return discoverSoon();
    for (const change of changes) {
      // A removed badge has lost its auxiliary ancestors by delivery time.
      // The childList pass above already handled removal of the selected path.
      if (change.type === "attributes" && !change.target.isConnected && !attributeTargets.has(change.target)) continue;
      if (change.type === "attributes" && attributeTargets.has(change.target)) {
        if (best && ["class","id","data-ad","data-ad-id"].includes(change.attributeName)) {
          if (change.target === best.player && adState(best.player) !== !!entry?.state &&
              (entry || trustedOwner(best.player))) checkEntry();
          else if (adNode(change.target)) discover = true;
        }
        if (visibilityAttributes.has(change.attributeName) || change.attributeName === "id") transitionsDirty = true;
        if (panel && !panel.inert && (change.target === document.body || change.target === document.documentElement) &&
            (change.attributeName === "style" || change.attributeName === "class")) syncPanelZoom();
        visibilityDirty = true;
        armTimer();
      }
      if (change.type === "childList") {
        if (panel && !panel.isConnected) schedule();
      } else if (pendingNavigation && ((["is-active", "video-id", ...identityAttributes].includes(change.attributeName) &&
                  navigationIdentity(change.target)) ||
                 (change.attributeName === "controls" && change.target.localName === "video" &&
                  change.target.controls && navigationIdentity(change.target)) ||
                 (["class", "id"].includes(change.attributeName) && !attributeTargets.has(change.target) &&
                   change.target.matches(platform.players.join(",")) && navigationIdentity(change.target) &&
                   change.target.querySelector("video")))) {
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
      } else if (change.target === best?.media || change.target === best?.player || change.target === best?.stage) {
        if (["src", "srcdoc"].includes(change.attributeName) && change.target.localName === "iframe") return discoverSoon();
        if (identityAttributes.includes(change.attributeName)) return discoverSoon();
        // UI state classes on the selected player/video don't affect their
        // fixed inline layout. Geometry writes are handled by the style branch.
        if (change.attributeName === "controls") checkControls();
        if (["src", "id"].includes(change.attributeName)) schedule();
      } else if (!best && (change.target.matches("video,source") ||
                 ((["class", "id"].includes(change.attributeName) || controlAttributes.includes(change.attributeName)) &&
                   (matchesPlayerContainer(change.target) || isLateControl(change.target))) ||
                 (change.target.localName === "iframe" && frameNeedsDiscovery(change.target)) ||
                 change.attributeName === "video-id" || identityAttributes.includes(change.attributeName))) {
        return discoverSoon();
      }
    }
    if (discover) discoverSoon();
  }

  function onSlotChange(event) {
    const slot = event.target;
    const best = discovery?.best;
    if (!best) return discoverSoon();
    // slotchange also fires for an unrelated badge assigned alongside the
    // video. Only a changed composed ancestry invalidates the selection.
    if (attributeTargets.has(slot) || slot.assignedNodes?.().some(node => attributeTargets.has(node))) {
      let size = 0;
      for (let node = best.media || best.player; node; node = composedParent(node)) {
        if (!discovery.path.has(node)) return discoverSoon();
        size++;
      }
      if (size !== discovery.path.size || !targetConnected(best)) return discoverSoon();
    }
    if (best.scope && inControlBranch(slot, best.scope)) checkControls();
  }
  function observeRoot(root) {
    if (root === panelRoot || observers.has(root)) return;
    if (root.nodeType === Node.DOCUMENT_NODE || root.mode === "closed") {
      for (const type of menuEvents) root.addEventListener(type, onMenuInput, true);
      if (root !== document) root.addEventListener("click", handlePopupClick, true);
    }
    root.addEventListener("toggle", onPortalChange, true);
    root.addEventListener("beforetoggle", onPortalChange, true);
    root.addEventListener("close", onPortalChange, true);
    for (const type of visualEvents) root.addEventListener(type, onVisualChange, true);
    for (const type of visibilityEvents) root.addEventListener(type, signalVisibility, true);
    root.addEventListener("fullscreenchange", onFullscreenChange, true);
    root.defaultView?.addEventListener("resize", onVisualChange);
    if (root.host) root.addEventListener("slotchange", onSlotChange);
    if (root.nodeType === Node.DOCUMENT_NODE) {
      for (const type of hoverEvents) root.defaultView?.addEventListener(type, trackPointer, {capture: true, passive: true});
      if (root === document) root.addEventListener("pointerleave", leaveDocument);
    }
    root.addEventListener("loadedmetadata", onMetadata, true);
    root.addEventListener("load", onSheetLoad, true);
    if (root.nodeType === Node.DOCUMENT_NODE && root !== document) {
      root.addEventListener("keydown", handleEscape, true);
    }
    const observer = new MutationObserver(onChanges);
    observer.observe(root, rootOptions);
    observers.set(root, observer);
  }
  function syncObservers(result) {
    const media = result.best?.media;
    watchFrameNavigation(result.best?.player.ownerDocument ?? pendingNavigation?.frame ?? selection?.best.media.ownerDocument,
      media?.contentDocument);
    watchControls(result.best?.scope);
    if (result.best?.stage && !result.best.layoutFailed && menuStage !== result.best.stage) {
      menuStage = result.best.stage;
      for (const root of [menuStage, ...result.roots]) {
        if (root !== menuStage && !(root.host && withinPlayer(root.host, menuStage))) continue;
        for (const el of root.querySelectorAll(menuLink)) menuLinks.add(el);
      }
      if (menuLinks.size) syncMenus();
    }
    waitingSizes.disconnect();
    watchVisibility(result.best || (result.hiddenVisibility?.size && selection?.best));
    if (result.best) {
      const scope = result.best.scope;
      for (const host of pendingShadowHosts.keys()) {
        if (!scope?.parents.has(host) && !scope?.nearby.has(host)) pendingShadowHosts.delete(host);
      }
      if (scope && platform.id === "custom") {
        for (const host of scope.parents) watchControlHost(host);
        for (const host of scope.nearby) watchControlHost(host);
      }
      if (pendingShadowHosts.size) startShadowChecks();
      else cancelShadowChecks();
      waitingSizes.observe(media || result.best.player);
      if (entry) {
        for (const el of entry.collapsed) waitingSizes.observe(el);
        for (const child of [...entry.videos, ...entry.ads, ...entry.layers]) {
          for (let node = child; node && node !== entry.player; node = parent(node)) {
            if (node !== media && !applied.has(node) && !entry.signals.has(node)) {
              entry.signals.set(node, entrySignal(node));
              entryAttributes.observe(node, {attributes: true, attributeFilter: entryFilter});
            }
          }
        }
      }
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
        targets.add(selection.best.stage);
        for (const frame of selection.best.enclosing) targets.add(frame);
      }
      for (const target of targets) {
        if (target.isConnected) waitingPopovers.observe(target, {attributes: true, attributeFilter: ["popover"]});
      }
    }
    // Keep structural observation for replacement players and cloned styles.
    // Once selected, only the media and its ancestors can affect our applied layout or identity.
    const options = !result.best ? searchOptions : pendingNavigation ? discoveryOptions : treeOptions;
    if (rootOptions !== options) {
      rootOptions = options;
      for (const [root, observer] of observers) observer.observe(root, rootOptions);
    }
    const targets = new Set();
    for (let node = media || result.best?.player; node; node = composedParent(node)) {
      if (node.nodeType === Node.ELEMENT_NODE) targets.add(node);
    }
    if (!result.best) {
      for (const node of result.hiddenVisibility || []) {
        if (node.nodeType === Node.ELEMENT_NODE) targets.add(node);
      }
    }
    if (targets.size !== attributeTargets.size || [...targets].some(node => !attributeTargets.has(node))) {
      playerAttributes.disconnect();
      siblingObserver.disconnect();
      for (const node of targets) playerAttributes.observe(node, {attributes: true});
      attributeTargets = targets;
      for (const node of targets) {
        for (const sibling of childrenOf(node)) observeSibling(sibling);
      }
    }
    for (const [root, observer] of observers) {
      if (result.roots.has(root)) continue;
      detachRoot(root, observer);
      observers.delete(root);
    }
    for (const root of result.roots) {
      if (observers.has(root)) continue;
      observeRoot(root);
    }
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
  function stop(event) {
    sessionId++;
    setEntry(null);
    openRequest = openingOwner = null;
    entryLost = false;
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    resizeFrame = 0;
    resizeBefore.clear();
    unmark();
    active = false;
    window.removeEventListener("pagehide", stop);
    window.removeEventListener("click", handlePopupClick, true);
    selection = null;
    pendingNavigation = null;
    clearTimeout(navigationTimer);
    sheetObserver.disconnect();
    dialogObserver.disconnect();
    resetMenus();
    openPortals.clear();
    // A pending host may have attached a root and received a stamped clone
    // synchronously, before either the upgrade check or mutation delivery.
    for (const host of pendingShadowHosts.keys()) {
      const root = host.isConnected && shadowOf(host);
      if (root && !observers.has(root)) for (const child of root.children) inspectBranch(child);
    }
    cancelShadowChecks();
    checkedHosts = new WeakSet();
    discovery = null;
    needsDiscovery = true;
    url = undefined;
    clearTimeout(timer); timer = 0;
    refreshPending = false;
    visibilityDirty = false;
    transitionsDirty = false;
    layoutDirty = false;
    dirtyStyles.clear();
    for (const [root, observer] of observers) {
      // A synchronous stop can race delivery of a newly connected clone.
      for (const change of observer.takeRecords()) {
        for (const node of change.addedNodes) {
          if (node.isConnected) inspectBranch(node);
        }
      }
      detachRoot(root, observer);
    }
    observers.clear();
    playerAttributes.disconnect();
    siblingObserver.disconnect();
    waitingPopovers.disconnect();
    controlObserver.disconnect();
    controlsDirty = false;
    waitingSizes.disconnect();
    watchVisibility(null);
    visibilityObserver.disconnect();
    attributeTargets.clear();
    rootOptions = searchOptions;
    for (const frame of frameListeners) forgetFrame(frame);
    watchFrameNavigation();
    window.removeEventListener("popstate", schedule);
    window.navigation?.removeEventListener("currententrychange", schedule);
    layout(null);
    bgValues.clear();
    released.clear();
    originals.clear();
    showHint(false);
    panelRoot?.removeEventListener("focusout", onPanelFocusOut);
    panelRoot?.removeEventListener("click", handlePanelClick, true);
    panel?.remove();
    panel = panelRoot = tileButton = fullscreenButton = label = null;
    moreButton = bypassButton = tools = null;
    swapButton = swapPicker = pendingSwap = null;
    tileActive = false;
    helperAvailable = null;
    hideHint = false;
    suspendBg = true;
    bgBypass = false;
    pointerInside = false;
    if (event?.type === "pagehide") resizeBefore.clear();
    else flushResize();
  }
  function describeError(error) {
    const message = typeof error === "string" ? error : error?.message || "";
    if (/\p{Script=Hangul}/u.test(message)) return message;
    if (/Extension context invalidated|Receiving end does not exist|Could not establish connection/i.test(message))
      return "확장 프로그램이 새로고침되었습니다. 이 페이지를 새로고침한 뒤 다시 시도하세요.";
    if (/message (?:port|channel) closed|port disconnected|before a response/i.test(message))
      return "응답을 받지 못했습니다. 잠시 후 다시 시도하세요.";
    if (/\bbounds\b/i.test(message))
      return "창 위치를 바꿀 수 없습니다. 창 크기나 화면 경계를 확인한 뒤 다시 시도하세요.";
    return "작업을 완료하지 못했습니다. 확장 메뉴에서 다시 시도하세요.";
  }
  async function windowAction(action, fromEscape = false, target) {
    const session = sessionId;
    let swap;
    try {
      if (action === "more") return setToolsOpen(tools.hidden);
      if (action === "toggleBgBypass") return toggleBgBypass();
      if (action === "reselect") {
        const {count, selected} = reselect();
        if (!selected) showNotice("선택할 수 있는 영상이 없습니다.");
        else if (count === 1) showNotice("선택할 수 있는 영상이 하나입니다.");
        return;
      }
      if (action === "swapCell") {
        if (!target && !swapPicker.hidden) return setSwapPickerOpen(false);
        if (pendingSwap) return;
        pendingSwap = swap = {lookup: !target, mode: pickerMode};
        if (!target) {
          const list = await chrome.runtime.sendMessage({action: "swapTargets"});
          if (session !== sessionId || !active || pendingSwap !== swap) return;
          if (!list?.ok) throw new Error(list?.message || "작업을 완료하지 못했습니다.");
          target = chooseSwapTarget(list);
          if (!target) return;
          swap.mode = list.borderless;
          swap.lookup = false;
        }
      }
      const command = {action};
      if (swap) {
        Object.assign(command, target);
        if (typeof swap.mode === "boolean") command.expectedBorderless = swap.mode;
      }
      else command.fromEscape = fromEscape;
      if (action === "tile") command.expectedBorderless = tileActive;
      const result = await chrome.runtime.sendMessage(command);
      if (session !== sessionId || !active) return;
      if (!result?.ok) throw new Error(result?.message || "작업을 완료하지 못했습니다.");
      if (typeof result.fullscreen === "boolean") setFullscreenLabel(result.fullscreen);
      if (typeof result.borderless === "boolean") setBorderlessLabel(result.borderless);
      if (swap) showHint(false);
    } catch (error) {
      if (session !== sessionId || !active || !label || (swap && pendingSwap !== swap)) return;
      if (swap && !swapPicker.hidden) {
        if (swapPicker.contains(panelRoot.activeElement)) swapButton.focus();
        setSwapPickerOpen(false);
      }
      showNotice(describeError(error));
    } finally {
      if (swap && pendingSwap === swap) pendingSwap = null;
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
  // Some sites swallow all off-player clicks in document capture. Resolve
  // only our closed panel at the window, leaving uncertain hits to the root.
  function capturePanelClick(event) {
    if (!panelRoot || !event.isTrusted || panel.inert) return;
    const hit = event.detail ? panelRoot.elementFromPoint(event.clientX, event.clientY) : panelRoot.activeElement;
    if (hit && hit.getRootNode() === panelRoot && hit.closest("button[data-action]")) handlePanelClick(event, hit);
  }
  function handlePanelClick(event, hit = event.target) {
    if (!active || !event.isTrusted || event.button !== 0 || panel.inert || document.fullscreenElement) return;
    event.stopImmediatePropagation();
    const control = hit.closest("button[data-action]");
    if (!control || control.disabled) return;
    event.preventDefault();
    if (event.detail > 0) {
      pointerInside = true;
      control.blur();
    }
    const {action, tabId, slot} = control.dataset;
    if (action === "swapTarget") {
      windowAction("swapCell", false, tabId !== undefined ? {targetTabId: Number(tabId)} : {targetSlot: Number(slot)});
    } else windowAction(action);
  }
  function ownsFullscreen(path) {
    const target = discovery?.best?.stage;
    if (!target) return false;
    const vimeControl = target.localName === platform.vime?.player && path.find(el =>
      el.localName === platform.vime.fullscreen && vimeOwner(el) === target);
    if (vimeControl && vimeControl.matches("[disabled],[aria-disabled=true]")) return false;
    // Prefer the actual action over a nested decorative icon. Plain
    // div/span controls need a recognized label or an adapter selector.
    const button = path.find(el => el.matches?.('button,[role=button],input[type=button],a[href]')) ||
      path.find(el => el.matches?.(platform.fullscreenButton) ||
        (el.matches?.("div,span") && discovery.best.scope?.watched.has(el) && controlKind(el) === "screen")) || vimeControl;
    if (!button || !withinPlayer(button, target) || inChat(button) || button.matches(':disabled,[aria-disabled=true]') ||
        path.some(el => el !== target && !isPlayerDialog(el) &&
          el.matches?.('dialog,[role=dialog],[role=menu],[role=listbox],[role=slider],[role=menuitem]'))) return false;
    const kind = controlKind(button);
    if (kind === "screen") return button.matches(platform.fullscreenButton) ||
      !!(button.getAttribute("aria-label") || button.title || discovery.best.scope?.watched.has(button));
    // A web component may put the action on its host and use an unlabelled
    // shadow button. Never infer it from a child icon or override a label.
    if (kind || button.getAttribute("aria-label") || button.title) return false;
    if (vimeControl) return true;
    const host = path.find(el => el.matches?.(platform.fullscreenButton) && shadowOf(el) && withinPlayer(button, el));
    return host && withinPlayer(host, target) && !host.matches("[disabled],[aria-disabled=true]") && controlKind(host) === "screen";
  }
  function handlePopupClick(event) {
    if (event.target === panel) return capturePanelClick(event);
    if (!active || !event.isTrusted || event.button !== 0 || document.fullscreenElement ||
        event.target?.ownerDocument?.fullscreenElement) return;
    const path = inputPath(event);
    if (!path || !ownsFullscreen(path)) return;
    windowAction("restore");
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function measureWindow() {
    const media = entry ? null : discovery?.best?.media;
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
    if (sender.id !== chrome.runtime.id) return;
    const method = msg.action === "player" ? msg.method : msg.action;
    const local = method === "reselect" || method === "toggleBgBypass";
    if (msg.action !== "player" && !local) return;
    if ("origin" in msg && msg.origin !== siteOrigin) {
      respond({ok: false, message: "탭 주소가 바뀌었습니다. 다시 시도하세요."});
      return;
    }
    try {
      if (local) {
        if (!active) return respond({ok: false, message: "영상 창이 열려 있지 않습니다."});
        return respond(method === "reselect" ? reselect() : toggleBgBypass());
      }
      const result = {ok: true, customOrigin: siteOrigin};
      if (msg.method === "probe") result.requestId = globalThis.broadcastPlayer.probe();
      else if (msg.method === "open" || msg.method === "start" || msg.method === "config") {
        if ("hideHint" in msg) configureHint(msg.hideHint === true);
        const suspend = msg.suspend ?? msg.suspendBg;
        if (typeof suspend === "boolean" && suspendBg !== suspend) {
          suspendBg = suspend;
          if (active) syncBackground(discovery?.best);
        }
        if (msg.method !== "config") {
          if (!active) globalThis.broadcastPlayer.start(msg.method === "open", msg.requestId);
          if (msg.method === "open" && discovery?.best?.layoutFailed) throw new Error(noLayoutSpace);
          result.metrics = measureWindow();
        }
        if (typeof msg.fullscreen === "boolean") setFullscreenLabel(msg.fullscreen);
        const helper = msg.helper ?? msg.helperAvailable;
        if (typeof msg.borderless === "boolean" || typeof helper === "boolean") {
          setBorderlessLabel(msg.borderless, helper);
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
      else if (msg.method === "ready") {
        result.instance = stamp;
        if (entry) result.entry = entry.waiting ? "waiting" : "playing";
        else if (entryLost) result.entry = "lost";
      }
      else throw new Error("알 수 없는 플레이어 작업입니다.");
      respond({...result, active, bgBypass});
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
    if (msg.instance && msg.instance !== stamp) return;
    if (msg.origin !== siteOrigin && !(Array.isArray(msg.origins) && msg.origins.includes(siteOrigin))) return;
    disableSite();
    respond({disabled: true, origin: siteOrigin});
  }
  chrome.runtime.onMessage.addListener(onPlayerMessage);
  chrome.runtime.onMessage.addListener(onRemove);
  const entryChanged = "광고 전환 중 원래 플레이어가 사라졌습니다. 본영상이 표시되면 다시 시도하세요.";
  let requestNumber = 0;
  globalThis.broadcastPlayer = {
    probe() {
      openRequest = null;
      try {
        const result = scan(null, null, true);
        const best = active ? result.best : chooseTarget(result);
        if (!best && result.hover) throw new Error("영상 위에 마우스를 올려 재생 조작부가 표시된 뒤 다시 시도하세요.");
        if (!best) throw new Error("조작 가능한 플레이어를 찾지 못했습니다. 본영상이나 플레이어가 표시된 뒤 다시 시도하세요.");
        if (active || !trustedOwner(best.player)) return;
        // No observers or timers in a normal tab. A stale request holds
        // only weak DOM references and cannot authorize a different page.
        const doc = best.player.ownerDocument;
        openRequest = {id: stamp + "-" + ++requestNumber, expires: performance.now() + 10000,
          document: new WeakRef(doc), route: navigationKey(new URL(doc.URL)),
          url: navigationKey(new URL(location.href)), player: new WeakRef(best.player),
          enclosing: best.enclosing.map(el => new WeakRef(el)), expected: identity(best).contentId || ownerKey(best.player),
          slot: best.ad?.slot, initial: best.ad ? null : new WeakRef(best.media)};
        return openRequest.id;
      } finally {
        if (active) syncBackground(discovery?.best);
      }
    },
    start(requirePlayer, requestId) {
      const request = openRequest;
      openRequest = null;
      if (requestId !== undefined) {
        const player = request?.player.deref();
        if (!request || request.id !== requestId || performance.now() > request.expires ||
            request.url !== navigationKey(new URL(location.href)) || !player?.isConnected ||
            player.ownerDocument !== request.document.deref() ||
            request.route !== navigationKey(new URL(player.ownerDocument.URL))) {
          throw new Error(entryChanged);
        }
        openingOwner = {player, enclosing: request.enclosing.map(ref => ref.deref()),
          expected: request.expected, slot: request.slot, initial: request.initial?.deref()};
      }
      // An idle pagehide listener delays Chrome's normal window teardown. Do
      // not let a restore move a tab into an already closing source window.
      window.addEventListener("pagehide", stop);
      window.addEventListener("click", handlePopupClick, {capture: true, signal: lifetime.signal});
      active = true;
      window.addEventListener("popstate", schedule);
      window.navigation?.addEventListener("currententrychange", schedule);
      try { refresh(requirePlayer); }
      catch (error) { stop(); throw error; }
      finally { openingOwner = null; }
    },
    stop
  };
})();

