const windowRecords = chrome.storage.local;
const key = id => "window-tab-" + id;
// The queue owns durable records. Event handlers only capture synchronous
// moves or invalidate a pending native apply before the next await.
const opening = new Map();
const popupWindows = new Map();
const replacing = new Map();
const returnMoves = new Map();
const restoring = new Set();
// Only the newest completed document may restart or close its popup.
const completions = new Map();
// The popup owns this record until it returns, restarts or navigates. Its
// lifetime is independent of which writer takes over automatic registration.
const pendingSiteTabs = new Map();
const cleanupTabKey = id => "pending-site-tab-" + id;
// Navigation can itself wake the worker, before storage.session replies.
let changedBeforeCleanup = new Set();
function forgetCleanup(id) {
  changedBeforeCleanup?.add(id);
  const entry = pendingSiteTabs.get(id);
  pendingSiteTabs.delete(id);
  if (entry?.persisted) chrome.storage.session?.remove(cleanupTabKey(id)).catch(() => {});
}
function resumeInterrupted(origin) {
  let found = false;
  for (const [id, entry] of pendingSiteTabs) {
    if (entry.origin !== origin || !(entry.wasActive || entry.disabled)) continue;
    found = true;
    if (entry.restart) continue;
    // Replacing the entry also cancels an in-flight return. The same
    // transition covers a failed return recovered from storage.session.
    const next = {...entry, restart: true};
    pendingSiteTabs.set(id, next);
    if (entry.persisted) chrome.storage.session?.set({[cleanupTabKey(id)]: next}).catch(() => {});
  }
  return found;
}
const popupStore = {
  track(saved, fullscreen) {
    activeTabsCache?.add(saved.tabId);
    popupWindows.set(saved.popup, {tabId: saved.tabId, fullscreen});
  },
  async save(saved, fullscreen) {
    await windowRecords.set({[key(saved.tabId)]: saved});
    this.track(saved, fullscreen);
  },
  async close(id) {
    await windowRecords.remove(key(id));
    forgetCleanup(id);
    activeTabsCache?.delete(id);
    for (const [win, entry] of popupWindows) if (entry.tabId === id) popupWindows.delete(win);
  },
  async reconcile(records) {
    const saved = Object.entries(records).filter(([name, item]) =>
      Number.isInteger(item?.tabId) && name === key(item.tabId)).map(([, item]) => item);
    // Until the snapshot arrives, a completion must queue behind us. A
    // confirmed empty set, on the other hand, can skip ordinary tabs.
    const windows = saved.length ? await chrome.windows?.getAll?.({windowTypes: ["popup"], populate: true}) : [];
    if (!windows) return;
    const live = new Map(windows.map(w => [w.id, w]));
    activeTabsCache = new Set();
    const interrupted = [];
    await Promise.allSettled(saved.map(async item => {
      const win = live.get(item.popup);
      const tab = win?.tabs?.find(t => t.id === item.tabId);
      if (!tab || (item.incognito != null && item.incognito !== win.incognito)) {
        // onReplaced can itself wake a cold worker. The replacement handler
        // needs the old record, even though that ID has already disappeared.
        if (replacing.has(item.tabId)) return;
        if (!tab && chrome.tabs.get) {
          const moved = await chrome.tabs.get(item.tabId).catch(() => null);
          if (moved && moved.windowId !== item.popup) await player(item.tabId, "stop").catch(() => {});
        }
        if (!replacing.has(item.tabId)) await this.close(item.tabId);
        return;
      }
      const fullscreen = win.state === "fullscreen";
      this.track(item, fullscreen);
      const ready = await player(item.tabId, "ready");
      if (!ready.active) {
        // A worker may stop between saving a newly opened popup and sending open.
        if (tab.status === "complete" && !completions.has(tab.id)) {
          interrupted.push([item, watchCompletion(tab.id)]);
        }
        return;
      }
      if ((await chrome.tabs.get(item.tabId)).windowId !== win.id) return;
      await player(item.tabId, "unmark").catch(() => {});
      if (!fullscreen && "preFullscreenState" in item) {
        delete item.preFullscreenState;
        await windowRecords.set({[key(item.tabId)]: item});
      }
      await player(item.tabId, "config", undefined, undefined, records["hide-top-hint"] === true, fullscreen, undefined,
        borderlessFor(win.incognito), helperForPlayer(win.incognito), records["suspend-background"] !== false);
    }));
    // Restoring multiple tabs can change their shared source window's order.
    for (const [item, watch] of interrupted) {
      try { await syncPopupDocument(item, watch.current); }
      catch (error) { if (watch.current()) await report(item.tabId, error); }
      finally { watch.finish(); }
    }
  }
};
let pending = Promise.resolve();
// Only hints for the synchronous shortcut path. The queue checks Chrome's state again.
let registeredCache = null;
let activeTabsCache = null;
let retryReconcile = false;
let retryRevocations = false;
// The same origin can be revoked again while an earlier return awaits Chrome.
// Only the queue turn that observed that generation may finish its cleanup.
const pendingRevocations = new Map();
const cleanupKey = "pending-site-cleanup";
const pendingPrompts = new Map();
function rememberPrompt(tab, origin) {
  for (const [id, item] of pendingPrompts) if (item.expiresAt <= Date.now()) pendingPrompts.delete(id);
  const prompt = {tabId: tab.id, origin, host: new URL(tab.url).hostname,
    windowId: tab.windowId, expiresAt: Date.now() + 15000};
  pendingPrompts.set(tab.id, prompt);
  return prompt;
}
function forgetPrompt(prompt) {
  if (prompt && pendingPrompts.get(prompt.tabId) === prompt) pendingPrompts.delete(prompt.tabId);
}
let promptWindowId = null;

function enqueue(task) {
  const result = pending.then(async () => {
    if (retryReconcile) await reconcilePopups();
    if (retryRevocations) await reconcileRevocations();
    return task();
  });
  pending = result.catch(() => {});
  return result;
}
async function reconcilePopups() {
  try {
    const records = await windowRecords.get(null);
    layoutPreset = presets.has(records["layout-preset"]) ? records["layout-preset"] : "auto";
    await popupStore.reconcile(records);
  } catch {
    // Either initial snapshot can fail before the popup cache is known.
  }
  retryReconcile = activeTabsCache === null;
}
async function record(id) {
  return (await windowRecords.get(key(id)))[key(id)];
}
async function forgetRecord(id) {
  return popupStore.close(id);
}
function popupRecords() {
  if (activeTabsCache?.size === 0) return Promise.resolve({});
  return windowRecords.get(activeTabsCache ? Array.from(activeTabsCache, key) : null);
}
async function floatingFrom(windowId) {
  return Object.values(await popupRecords()).filter(saved => saved?.origin === windowId);
}
async function player(tabId, method, documentId, expectedOrigin, hideHint, fullscreen, token, borderless, helper, suspend, requestId) {
  const target = documentId ? {documentId} : {frameId: 0};
  const message = {action: "player", method};
  if (requestId !== undefined) message.requestId = requestId;
  if (token !== undefined) message.token = token;
  if (hideHint !== undefined) message.hideHint = hideHint;
  if (typeof fullscreen === "boolean") message.fullscreen = fullscreen;
  if (typeof borderless === "boolean") message.borderless = borderless;
  if (typeof helper === "boolean") message.helper = helper;
  if (typeof suspend === "boolean") message.suspend = suspend;
  if (expectedOrigin) message.origin = expectedOrigin;
  const result = await chrome.tabs.sendMessage(tabId, message, target);
  if (!result?.ok) throw new Error(result?.message || "플레이어에 접근할 수 없습니다.");
  if (expectedOrigin && result.customOrigin !== expectedOrigin) throw addressChanged();
  return result;
}
async function startPlayer(saved, origin, documentId, current) {
  if ((await chrome.tabs.get(saved.tabId)).windowId !== saved.popup) return;
  const [win, settings] = await Promise.all([chrome.windows.get(saved.popup),
    chrome.storage.local.get(["hide-top-hint", "suspend-background"])]);
  if (current && !current()) return;
  await player(saved.tabId, "start", documentId, origin, settings["hide-top-hint"] === true, win.state === "fullscreen",
    undefined, borderlessFor(win.incognito), helperForPlayer(win.incognito), settings["suspend-background"] !== false);
}
function addressChanged() {
  return new Error("탭 주소가 바뀌었습니다. 다시 시도하세요.");
}
function unregisteredMessage(origin) {
  return "확장 메뉴에서 '이 사이트 추가' 또는 '이 사이트 켜기'를 먼저 누르세요. (" + new URL(origin).origin + ")";
}
const privatePromptMessage = "현재 시크릿 탭의 확장 메뉴에서 '이 사이트 추가' 또는 '이 사이트 켜기'를 누르세요.";
async function checkTarget(tabId, origin) {
  if (!await siteRegistered(origin)) throw new Error(unregisteredMessage(origin));
  if (siteOrigin((await chrome.tabs.get(tabId)).url) !== origin) throw addressChanged();
}
async function installPlayer(tabId, origin) {
  await checkTarget(tabId, origin);
  // The tab may commit another document during any await. Pin the file injection
  // to the top document whose URL we actually checked, even with a broad grant.
  try {
    const [frame] = await chrome.scripting.executeScript({target: {tabId}, func: () => location.origin});
    if (!frame?.documentId || siteOrigin(frame.result) !== origin) throw addressChanged();
    await chrome.scripting.executeScript({target: {tabId, documentIds: [frame.documentId]}, files: filesForOrigin(origin)});
    await checkTarget(tabId, origin);
    return {...await player(tabId, "ready", frame.documentId, origin), documentId: frame.documentId};
  } catch (error) {
    // A same-frame navigation can win while Chrome dispatches the files. Clean
    // up only an unregistered receiver, never another enabled site's player.
    const current = await player(tabId, "ready").catch(() => null);
    const actual = current?.customOrigin;
    if (actual && siteOrigin(actual) === actual && !await siteRegistered(actual)) {
      await chrome.tabs.sendMessage(tabId, {action: "disableSite", origin: actual}, {frameId: 0}).catch(() => {});
    }
    if (siteOrigin((await chrome.tabs.get(tabId)).url) !== origin) throw addressChanged();
    throw new Error("이 페이지에는 접근할 수 없습니다. 지원하는 영상 탭에서 실행하세요.", {cause: error});
  }
}
async function inject(tabId, expectedOrigin) {
  const ready = await player(tabId, "ready").catch(() => null);
  const tab = await chrome.tabs.get(tabId);
  // A cached document can outlive both its registration and our access to tab.url.
  const origin = tab.url ? siteOrigin(tab.url) : ready?.customOrigin;
  if (!origin) throw new Error("이 페이지에는 접근할 수 없습니다.");
  if ((expectedOrigin && expectedOrigin !== origin) || (ready && ready.customOrigin !== origin)) throw addressChanged();
  if (!ready) return installPlayer(tabId, origin);
  await checkTarget(tabId, origin);
  return ready;
}
function originalIndex(tabs, saved) {
  // Older records may still have only the two adjacent IDs after an upgrade.
  const before = new Set(saved.beforeIds ?? [saved.before]);
  const after = new Set(saved.afterIds ?? [saved.after]);
  const inGroup = saved.groupId != null && saved.groupId !== -1 &&
    tabs.some(t => t.groupId === saved.groupId && (before.has(t.id) || after.has(t.id)));
  let low = null, high = null;
  for (const tab of tabs) {
    if (inGroup && tab.groupId !== saved.groupId) continue;
    if (before.has(tab.id)) low = Math.max(low ?? 0, tab.index + 1);
    if (after.has(tab.id)) high = Math.min(high ?? tabs.length, tab.index);
  }
  const index = low !== null && high !== null ? Math.min(Math.max(saved.index, low), high)
    : low ?? high ?? Math.min(saved.index, tabs.length);
  const pinned = tabs.filter(t => t.pinned).length;
  return saved.pinned ? Math.min(index, pinned) : Math.max(index, pinned);
}

function outsideGroup(tabs, index) {
  const group = tabs[index]?.groupId;
  if (group == null || group === -1 || tabs[index - 1]?.groupId !== group) return index;
  while (tabs[index]?.groupId === group) index++;
  return index;
}

function beginReturn(id, windowId) {
  const guard = {windowId, attachments: [], manual: null, moved: false};
  returnMoves.set(id, guard);
  return guard;
}
async function atDestination(id, windowId) {
  const current = await chrome.tabs.get(id);
  return current.windowId === windowId && !returnMoves.get(id)?.manual ? current : null;
}

async function respectPriorDrag(id, windowId, moved) {
  const guard = returnMoves.get(id);
  const moves = guard.attachments;
  const arrival = moves.at(-1);
  // A drag into our destination turns the queued cross-window move into
  // a reorder. Only the drag emits onAttached, at the user's chosen index.
  const reordered = moves.length === 1 && arrival.newWindowId === windowId &&
    moved?.windowId === windowId && arrival.newPosition !== moved.index;
  const prior = reordered ? arrival : moves.at(-2);
  // Only compensate our first arrival, never a later move back by the user.
  if (!prior || arrival.newWindowId !== windowId || moves.find(m => m.newWindowId === windowId) !== arrival) return;
  guard.manual = prior;
  const target = await chrome.windows.get(prior.newWindowId).catch(() => null);
  if (target?.type !== "normal") return;
  const latest = await chrome.tabs.get(id);
  if (moves.at(-1) !== arrival || latest.windowId !== windowId || (!reordered && latest.index !== arrival.newPosition) ||
      (moved && (moved.windowId !== windowId || moved.index !== latest.index || moved.pinned !== latest.pinned))) return;
  await chrome.tabs.move(id, {windowId: target.id, index: prior.newPosition});
}
async function moveForReturn(id, windowId, index) {
  const guard = returnMoves.get(id);
  // A drag to the exact return index produces the same onAttached and
  // move result as a normal return. Queue a read as Chrome serializes the
  // destination, immediately before the native move. Use the snapshot even
  // when its reply arrives last. A read started by onAttached is too late.
  let snapshot;
  const moved = await chrome.tabs.move(id, {
    windowId,
    get index() {
      if (guard.restorePin) snapshot ??= chrome.tabs.get(id).catch(() => null);
      return index;
    }
  });
  if (guard.moved) return;
  guard.moved = true;
  if (guard.restorePin) {
    const before = await snapshot;
    if (before?.windowId === windowId && !guard.manual) {
      guard.manual = {newWindowId: windowId, newPosition: before.index};
    }
  }
  await respectPriorDrag(id, windowId, moved);
}
async function returnToWindow(id, windowId, saved, isCurrent) {
  const guard = beginReturn(id, windowId);
  guard.restorePin = saved.pinned;
  const tabs = await chrome.tabs.query({windowId});
  if ((await chrome.tabs.get(id)).windowId !== saved.popup) throw new Error("탭이 다른 창으로 이동했습니다.");
  if (isCurrent && !isCurrent()) throw addressChanged();
  let index = originalIndex(tabs, saved);
  const groupId = saved.groupId ?? -1;
  if (groupId !== -1 && tabs.some(t => t.groupId === groupId)) {
    // Chrome rejects ungrouped insertions in the middle of a group.
    await moveForReturn(id, windowId, -1);
    if (!await atDestination(id, windowId)) throw new Error("탭이 다른 창으로 이동했습니다.");
    const joined = await chrome.tabs.group({groupId, tabIds: [id]}).then(() => true, () => false);
    if (joined) {
      const members = (await chrome.tabs.query({windowId})).filter(t => t.groupId === groupId);
      const current = await atDestination(id, windowId);
      if (current?.groupId !== groupId) throw new Error("탭이 다른 위치로 이동했습니다.");
      if (members.length) {
        index = Math.max(members[0].index, Math.min(index, members.at(-1).index));
        // The tab is already back in its group even if the group moved again.
        await chrome.tabs.move(id, {index}).catch(() => {});
        return;
      }
    }
    if (!await atDestination(id, windowId)) throw new Error("탭이 다른 창으로 이동했습니다.");
  }
  index = outsideGroup(tabs, index);
  try {
    await moveForReturn(id, windowId, index);
    return index;
  } catch {
    // Group boundaries may have changed between the query and the move.
    if ((await chrome.tabs.get(id)).windowId !== saved.popup) throw new Error("탭이 다른 창으로 이동했습니다.");
    if (isCurrent && !isCurrent()) throw addressChanged();
    await moveForReturn(id, windowId, -1);
  }
}

async function finishPlayer(id, alreadyStopped = false) {
  const cleaned = alreadyStopped || await player(id, "stop").then(() => true, () => false);
  await forgetRecord(id);
  return cleaned;
}
async function restore(tab, saved, alreadyStopped = false, isCurrent) {
  if (restoring.has(tab.id)) return;
  restoring.add(tab.id);
  try { return await restoreTab(tab, saved, alreadyStopped, isCurrent); }
  finally { restoring.delete(tab.id); returnMoves.delete(tab.id); }
}
async function restoreTab(tab, saved, alreadyStopped, isCurrent) {
  if (tab.windowId !== saved.popup) return finishPlayer(tab.id, alreadyStopped);
  const origin = saved.origin == null ? null : await chrome.windows.get(saved.origin).catch(() => null);
  let destination;
  let restoreIndex;
  if (origin?.type === "normal") {
    try {
      restoreIndex = await returnToWindow(tab.id, origin.id, saved, isCurrent);
      destination = origin.id;
    } catch (error) {
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (!current) return forgetRecord(tab.id);
      if (current.windowId !== saved.popup) return finishPlayer(tab.id, alreadyStopped);
      if (await chrome.windows.get(origin.id).catch(() => null)) throw error;
    }
  }
  if (destination === undefined) {
    const current = await chrome.tabs.get(tab.id);
    if (current.windowId !== saved.popup) return finishPlayer(tab.id, alreadyStopped);
    if (isCurrent && !isCurrent()) return;
    const guard = beginReturn(tab.id, null);
    const win = await chrome.windows.create({tabId: tab.id, type: "normal", focused: true, incognito: tab.incognito});
    destination = win.id;
    guard.windowId = destination;
    await respectPriorDrag(tab.id, destination, win.tabs?.find(t => t.id === tab.id));
  }
  const cleaned = await finishPlayer(tab.id, alreadyStopped);
  const arrived = await atDestination(tab.id, destination);
  if (!arrived) return;
  const restored = await chrome.tabs.update(tab.id,
    saved.pinned && !arrived.pinned ? {active: true, pinned: true} : {active: true});
  const current = await atDestination(tab.id, destination);
  // If Chrome processed a cross-window drag just before our pending pin,
  // the update result itself belongs to that other window. Undo only our
  // own pin, and only while no subsequent move or pin change has occurred.
  if (restored.windowId !== destination && saved.pinned && !arrived.pinned && restored.pinned) {
    const guard = returnMoves.get(tab.id);
    const manual = guard?.manual;
    const latest = await chrome.tabs.get(tab.id);
    if (manual && guard.manual === manual && manual.newWindowId === restored.windowId &&
        latest.windowId === restored.windowId && latest.pinned && latest.index === restored.index) {
      const unpinned = await chrome.tabs.update(tab.id, {pinned: false});
      const now = await chrome.tabs.get(tab.id);
      if (guard.manual === manual && now.windowId === manual.newWindowId && !now.pinned &&
          now.index === unpinned.index && now.index !== manual.newPosition) {
        await chrome.tabs.move(tab.id, {index: manual.newPosition});
      }
    }
    return;
  }
  if (!current || restored.windowId !== destination || current.index !== restored.index ||
      current.pinned !== restored.pinned) return;
  // Pinning after a cross-window move may place the tab at the end of the
  // pinned group. Reorder within that group once Chrome has applied the pin.
  if (saved.pinned && restoreIndex !== undefined && restored.index !== restoreIndex) {
    await chrome.tabs.move(tab.id, {index: restoreIndex});
  }
  if (!await atDestination(tab.id, destination)) return;
  await chrome.windows.update(destination, {focused: true});
  // A newly committed document may still be loading without a content script.
  if (!cleaned && tab.status !== "loading" && restored.status !== "loading") await chrome.tabs.reload(tab.id);
}
async function openPlayer(tab, expectedOrigin) {
  const win = await chrome.windows.get(tab.windowId);
  if (win.type !== "normal") throw new Error("일반 Chrome 창의 영상 탭에서 실행하세요.");
  const {customOrigin: origin} = await inject(tab.id, expectedOrigin || siteOrigin(tab.url));
  const {requestId} = await player(tab.id, "probe", undefined, origin);
  const floating = await floatingFrom(win.id);
  const siblings = await chrome.tabs.query({windowId: win.id});
  const source = siblings.find(t => t.id === tab.id);
  if (!source) throw new Error("탭이 다른 창으로 이동했습니다. 다시 시도하세요.");
  if (siteOrigin(source.url) !== origin) throw addressChanged();
  const beforeIds = siblings.slice(0, source.index).map(t => t.id);
  const afterIds = siblings.slice(source.index + 1).map(t => t.id);
  for (const other of floating) {
    if (other.afterIds?.includes(tab.id) || other.after === tab.id) beforeIds.push(other.tabId);
    if (other.beforeIds?.includes(tab.id) || other.before === tab.id) afterIds.push(other.tabId);
  }
  // Capture attachments synchronously: their queued cleanup runs after this operation.
  const moves = [];
  opening.set(tab.id, moves);
  let popup;
  try {
    popup = await chrome.windows.create({tabId: tab.id, type: "popup", focused: true, incognito: tab.incognito,
      width: Math.min(960, win.width), height: Math.min(600, win.height), left: win.left, top: win.top});
    const current = await chrome.tabs.get(tab.id);
    if (current.windowId !== popup.id) throw new Error("탭이 다른 창으로 이동했습니다. 다시 시도하세요.");
    const manual = moves.findLast(info => info.newWindowId !== popup.id && info.newWindowId !== win.id);
    if (manual) {
      // The browser accepted the user's move before it processed windows.create.
      const target = await chrome.windows.get(manual.newWindowId).catch(() => null);
      if (target?.type === "normal" && (await chrome.tabs.get(tab.id)).windowId === popup.id) {
        await chrome.tabs.move(tab.id, {windowId: target.id, index: manual.newPosition});
        throw new Error("탭이 다른 창으로 이동했습니다. 다시 시도하세요.");
      }
    }
  } finally {
    opening.delete(tab.id);
  }
  const saved = {tabId: tab.id, popup: popup.id, origin: win.id, index: source.index,
    beforeIds, afterIds, groupId: source.groupId ?? -1,
    pinned: source.pinned, incognito: !!tab.incognito, created: Date.now()};
  try {
    await popupStore.save(saved, popup.state === "fullscreen");
    await checkTarget(tab.id, origin);
    const settings = await chrome.storage.local.get(["auto-fit-aspect", "hide-top-hint", "suspend-background"]);
    const {metrics} = await player(tab.id, "open", undefined, origin, settings["hide-top-hint"] === true,
      popup.state === "fullscreen", undefined, borderlessFor(tab.incognito), helperForPlayer(tab.incognito),
      settings["suspend-background"] !== false, requestId);
    await checkTarget(tab.id, origin);
    if (settings["auto-fit-aspect"] !== false && validRatio(metrics?.ratio)) {
      // A failed resize must not undo a successful open.
      await fitWindowToAspect(popup.id, metrics, tab.id).catch(() => {});
    }
  } catch (error) {
    await restore(await chrome.tabs.get(tab.id), saved);
    throw error;
  }
}

importScripts("layout.js");
function validRatio(ratio) {
  return Number.isFinite(ratio) && ratio >= 0.25 && ratio <= 4.5;
}
function fitAspectBounds(win, metrics) {
  if (!validRatio(metrics?.ratio)) return null;
  const {ratio, frameWidth, frameHeight, area} = metrics;
  if (!area || ![win.width, win.left, win.top, frameWidth, frameHeight,
    area.width, area.height, area.left, area.top].every(Number.isFinite) ||
    frameWidth < 0 || frameHeight < 0) return null;
  const maxWidth = area.width - frameWidth, maxHeight = area.height - frameHeight;
  const width = Math.min(win.width - frameWidth, maxWidth, maxHeight * ratio);
  if (width < 1 || width / ratio < 1) return null;
  let w = Math.round(width), h = Math.round(width / ratio);
  // Preserve exact integer pixels for common ratios (including portrait).
  // For unusual dimensions keep the closest pixel instead of shrinking far.
  for (let y = 1; y <= 32; y++) {
    const x = Math.round(y * ratio);
    if (x / y !== ratio) continue;
    const scale = Math.min(Math.round(width / x), Math.floor(maxWidth / x), Math.floor(maxHeight / y));
    if (scale > 0 && Math.abs(scale * x - width) <= 16) {
      w = scale * x;
      h = scale * y;
    }
    break;
  }
  const targetWidth = w + frameWidth, targetHeight = h + frameHeight;
  return {
    width: targetWidth, height: targetHeight,
    left: Math.max(area.left, Math.min(win.left, area.left + area.width - targetWidth)),
    top: Math.max(area.top, Math.min(win.top, area.top + area.height - targetHeight))
  };
}
function windowBounds({left, top, width, height}) {
  return {left, top, width, height};
}
function sameBounds(a, b) {
  return Object.keys(windowBounds(a)).every(name => a[name] === b[name]);
}
function nearBounds(a, b, pixels) {
  return Object.keys(windowBounds(a)).every(k => Math.abs(a[k] - b[k]) <= pixels);
}
async function stillOwnWindow(tabId, id, expected, drift = 0) {
  if ((await chrome.tabs.get(tabId)).windowId !== id) return false;
  const current = await chrome.windows.get(id);
  if (current.state !== "normal" || !(drift ? nearBounds(current, expected, drift) : sameBounds(current, expected))) return false;
  return current;
}
async function undoFit(tabId, id, before, lastWrite) {
  if (!await stillOwnWindow(tabId, id, lastWrite)) return;
  const target = windowBounds(before);
  let restored;
  if (await applyBounds(id, target, win => { restored = win; })) return;
  // A window manager can add a fixed frame inset even during rollback.
  // Correct that small residual once, only if the user has not intervened.
  const dw = before.width - restored.width, dh = before.height - restored.height;
  if (Math.max(Math.abs(dw), Math.abs(dh)) > 32 || !await stillOwnWindow(tabId, id, restored)) return;
  if (target.width + dw > 0 && target.height + dh > 0) {
    await chrome.windows.update(id, {...target, width: target.width + dw, height: target.height + dh});
  }
}
async function fitWindowToAspect(id, metrics, tabId, normalized) {
  const win = await chrome.windows.get(id, {populate: true});
  // Right after leaving fullscreen the renderer can still report the old
  // borderless viewport. Chrome's current window and tab share one snapshot.
  const tab = win.tabs?.find(t => t.active);
  if (tab?.width > 0 && tab.height > 0 && tab.width <= win.width && tab.height <= win.height) {
    metrics = {...metrics, frameWidth: win.width - tab.width, frameHeight: win.height - tab.height};
  }
  const bounds = fitAspectBounds(win, metrics);
  if (win.state !== "normal" || !bounds || (normalized && !sameBounds(win, normalized))) return false;
  let lastWrite;
  try {
    const placed = await applyBounds(id, bounds, result => { lastWrite = result; }, tabId);
    if (placed) lastWrite = null;
    return placed;
  } finally {
    // Chrome can clamp just one dimension and still resolve update().
    if (lastWrite) await undoFit(tabId, id, win, lastWrite).catch(() => {});
  }
}
async function fitAspect(tab, win) {
  const origin = siteOrigin(tab.url);
  if (!origin) throw new Error("영상 비율 정보를 읽을 수 없습니다.");
  let normalized = win;
  try {
    if (win.state !== "normal") normalized = await chrome.windows.update(win.id, {state: "normal"});
    const {metrics} = await player(tab.id, "metrics", undefined, origin);
    if (!validRatio(metrics?.ratio)) throw new Error("영상 비율 정보를 읽을 수 없습니다.");
    if ((await chrome.tabs.get(tab.id)).windowId !== win.id || !await fitWindowToAspect(win.id, metrics, tab.id, normalized)) {
      throw new Error("영상 비율에 맞춰 창 크기를 변경할 수 없습니다.");
    }
  } catch (error) {
    if (win.state !== "normal" && await stillOwnWindow(tab.id, win.id, normalized).catch(() => false)) {
      await chrome.windows.update(win.id, {state: win.state}).catch(() => {});
    }
    throw error;
  }
}
async function applyBounds(id, bounds, onWrite, tabId, swap = false) {
  let placed = await chrome.windows.update(id, bounds);
  onWrite?.(placed);
  // Swaps exchange outer frames. A small DWM inset is not a DPI change.
  if (swap && nearBounds(placed, bounds, 12)) return true;
  // On mixed-DPI Windows desktops, the first cross-display move can scale
  // both dimensions by the previous display's DPI. Size once at the new DPI.
  if (Math.abs(placed.width - bounds.width) > 2 && Math.abs(placed.height - bounds.height) > 2 &&
      Math.abs(placed.width * bounds.height / bounds.width - placed.height) <= 2) {
    if (tabId != null && !await stillOwnWindow(tabId, id, placed, swap ? 4 : 0)) return false;
    placed = await chrome.windows.update(id, bounds);
    onWrite?.(placed);
  }
  return Object.keys(bounds).every(k => Math.abs(placed[k] - bounds[k]) <= (swap ? 12 : 2));
}
const presets = new Set(["auto", "horizontal", "vertical", "focus3", "grid"]);
let layoutPreset = "auto";
const layoutUndo = new Map();
function layoutFor(preset) {
  if (preset === "grid") return {mode: "custom", rows: 2, cols: 2};
  return {mode: ({horizontal: "row", vertical: "column"})[preset] ?? preset};
}
function modeKey(name, incognito) {
  return name + (incognito ? "-private" : "-regular");
}
async function rememberLayout(incognito, changes) {
  const key = modeKey("layout-undo", incognito);
  if (changes.length) {
    layoutUndo.set(incognito, changes);
    await chrome.storage.session?.set({[key]: changes}).catch(() => {});
  } else {
    layoutUndo.delete(incognito);
    await chrome.storage.session?.remove(key).catch(() => {});
  }
}
async function undoPlacement({saved, before, normal, written, clipped, swap}) {
  if (!written || !await stillOwnWindow(saved.tabId, saved.popup, written)) return false;
  let restored;
  const restore = bounds => applyBounds(saved.popup, bounds, w => { restored = w; }, saved.tabId, swap).catch(() => false);
  let placed = await restore(windowBounds(normal));
  // Try the exact Snap frame first. Chrome may reject it or clip its invisible edges.
  if (!placed && clipped && await stillOwnWindow(saved.tabId, saved.popup, restored ?? written)) {
    placed = (restored && sameBounds(restored, clipped)) || await restore(clipped);
  }
  if (!placed) {
    if (restored && await stillOwnWindow(saved.tabId, saved.popup, restored)) {
      await applyBounds(saved.popup, windowBounds(written), undefined, saved.tabId);
    }
    return false;
  }
  if (!await stillOwnWindow(saved.tabId, saved.popup, restored, swap ? 4 : 0)) return false;
  if (before.state !== "normal") {
    const win = await chrome.windows.update(saved.popup, {state: before.state});
    if (win.state !== before.state) return false;
    if (before.state === "fullscreen") {
      const current = await record(saved.tabId);
      if (current?.popup === saved.popup) {
        current.preFullscreenState = before.preFullscreenState ?? "normal";
        await windowRecords.set({[key(saved.tabId)]: current});
        await syncFullscreen(current, true);
      }
    }
  }
  return true;
}
async function placeWindow({saved, win}, bounds, swapRestore) {
  const id = saved.popup;
  const current = await chrome.windows.get(id);
  if (current.state !== win.state || !sameBounds(current, win) ||
      (await chrome.tabs.get(saved.tabId)).windowId !== id) return null;
  const before = {state: current.state, preFullscreenState: saved.preFullscreenState};
  const normal = current.state === "normal" ? current : await chrome.windows.update(id, {state: "normal"});
  const change = {saved: {tabId: saved.tabId, popup: id}, before, normal: windowBounds(normal), written: windowBounds(normal)};
  if (swapRestore) {
    change.swap = true;
    if (before.state === "normal" && !sameBounds(normal, swapRestore)) change.clipped = swapRestore;
  }
  let placed = false;
  try {
    const settled = await stillOwnWindow(saved.tabId, id, normal, change.swap && before.state !== "normal" ? 4 : 0);
    if (!settled) return null;
    if (change.swap && before.state !== "normal") {
      change.normal = windowBounds(settled);
      change.written = windowBounds(settled);
    }
    placed = await applyBounds(id, bounds, result => { change.written = windowBounds(result); }, saved.tabId, change.swap);
    if (!placed) return null;
    if (current.state === "fullscreen" || "preFullscreenState" in saved) await syncFullscreen(saved, false).catch(() => {});
    return change;
  } finally {
    if (!placed && (before.state !== "normal" || !sameBounds(normal, change.written))) {
      await undoPlacement(change).catch(() => {});
    }
  }
}
async function confirmSwap(change) {
  const {saved, written} = change;
  const actual = await stillOwnWindow(saved.tabId, saved.popup, written, 4).catch(() => false);
  if (!actual) return false;
  // Store the settled frame so that later undo still protects a 1px manual move.
  change.written = windowBounds(actual);
  return true;
}
async function placeSwapWindow(popup, targetBounds, restoreBounds) {
  const change = await placeWindow(popup, targetBounds, restoreBounds);
  if (!change) return null;
  if (!await confirmSwap(change) ||
      (!sameBounds(change.normal, targetBounds) && sameBounds(change.normal, change.written))) {
    await undoPlacement(change).catch(() => {});
    return null;
  }
  return change;
}
async function undoLayout(incognito) {
  if (borderlessActive || restoringHost) throw new Error("프레임리스 해제와 복구가 끝난 뒤 다시 시도하세요.");
  const changes = layoutUndo.get(incognito);
  if (!changes?.length) throw new Error("되돌릴 배치가 없습니다.");
  await rememberLayout(incognito, []);
  let restored = 0;
  for (const change of changes) {
    if (await undoPlacement(change).catch(() => false)) restored++;
  }
  return changes.length + "개 중 " + restored + "개 창을 되돌렸습니다.";
}
async function workArea(tabId) {
  const [frame] = await chrome.scripting.executeScript({target: {tabId},
    func: () => ({left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight})});
  const area = frame?.result;
  return area && [area.left, area.top, area.width, area.height].every(Number.isFinite) &&
    area.width > 0 && area.height > 0 ? area : null;
}
function onMonitor(win, area) {
  const x = win.left + win.width / 2, y = win.top + win.height / 2;
  return x >= area.left && x < area.left + area.width && y >= area.top && y < area.top + area.height;
}
function swapBounds(win, area) {
  const bounds = windowBounds(win);
  if (!area) return bounds;
  // Trim Snap's invisible frame, then fit the window to this monitor's work
  // area. Its origin can be negative, including on a portrait monitor.
  for (const [start, size] of [["left", "width"], ["top", "height"]]) {
    const leading = area[start] - win[start];
    const trailing = win[start] + win[size] - (area[start] + area[size]);
    if (leading > 0 && leading <= 8) bounds[size] -= leading;
    if (trailing > 0 && trailing <= 8) bounds[size] -= trailing;
    bounds[size] = Math.min(area[size], Math.max(100, bounds[size]));
    bounds[start] = Math.max(area[start], Math.min(win[start], area[start] + area[size] - bounds[size]));
  }
  return bounds;
}
function shortTabTitle(tab) {
  let title = (tab?.title || "").replace(/\s+/g, " ").trim()
    .replace(/(?:\s*(?:-\s*(?:YouTube|SOOP|Twitch|CHZZK|Chrome)|:\s*치지직))+$/i, "").trim();
  if (!title) {
    try { title = new URL(tab.url).hostname; } catch { /* The tab may no longer grant URL access. */ }
  }
  const chars = Array.from(title || "영상 창");
  return chars.length > 14 ? chars.slice(0, 13).join("").trimEnd() + "…" : chars.join("");
}
function popupTitle({saved, win}) {
  return shortTabTitle(win.tabs.find(t => t.id === saved.tabId));
}
function slotPosition(slot, cols, rows, focus) {
  const labels = focus === "horizontal" ? ["주 화면", "우상", "우하"] :
    focus === "vertical" ? ["주 화면", "좌하", "우하"] :
    cols === 2 && rows === 2 ? ["좌상", "우상", "좌하", "우하"] :
    cols === 2 && rows === 1 ? ["왼쪽", "오른쪽"] :
    cols === 1 && rows === 2 ? ["위", "아래"] : [];
  return labels[slot] || (slot + 1) + "번";
}
function focusOrientation(slots) {
  const [main, side] = slots;
  if (main.left < side.left) return "horizontal";
  if (main.top < side.top) return "vertical";
  return main.width > side.width ? "horizontal" : "vertical";
}
function swapTarget(popup, currentId, bounds, slot, position, sameMonitor) {
  const current = popup?.saved.tabId === currentId;
  return {...windowBounds(bounds), slot, position, sameMonitor, tabId: popup?.saved.tabId ?? null,
    kind: current ? "self" : popup ? "window" : "empty", current, empty: !popup, title: popup ? popupTitle(popup) : "빈 칸"};
}
async function popupTargets(tab, popups, borderless) {
  const area = await workArea(tab.id).catch(() => null);
  const local = [], other = [];
  for (const popup of popups) {
    const here = !area || popup.saved.tabId === tab.id || onMonitor(popup.win, area);
    (here ? local : other).push(popup);
  }
  const byPosition = (a, b) => a.win.top - b.win.top || a.win.left - b.win.left;
  local.sort(byPosition);
  other.sort(byPosition);
  // Snap/DWM insets can leave the tops of one row several pixels apart.
  const lines = [];
  for (const popup of local) {
    const line = lines.at(-1);
    if (!line || popup.win.top - line[0].win.top > 12) lines.push([popup]);
    else line.push(popup);
  }
  const ordered = lines.flatMap(line => line.sort((a, b) => a.win.left - b.win.left));
  const aligned = lines.every(line => line.length === lines[0].length);
  const focus = ordered.length === 3 && !aligned && lines.length === 2 &&
    (ordered[0].win.height > ordered[1].win.height + 12 || ordered[0].win.width > ordered[1].win.width + 12)
    ? focusOrientation(ordered.map(p => p.win)) : null;
  const cols = focus ? 2 : aligned ? lines[0].length : Math.min(2, ordered.length);
  const rows = Math.ceil(ordered.length / cols);
  return {ok: true, borderless, cols, rows, preset: focus ? "focus3" : "auto", focus,
    targets: ordered.map((p, i) => swapTarget(p, tab.id, p.win, i,
      aligned || focus ? slotPosition(i, cols, rows, focus) : (i + 1) + "번", true)),
    otherTargets: other.map((p, i) => swapTarget(p, tab.id, p.win, null, (i + 1) + "번", false))};
}
async function swapTargets(tab) {
  const popups = await openPopups(tab.incognito);
  if (!popups.some(p => p.saved.tabId === tab.id && p.win.id === tab.windowId))
    throw new Error("영상 창에서만 사용할 수 있습니다.");
  if (restoringHost) throw new Error("프레임리스 창 복구가 끝난 뒤 다시 시도하세요.");
  if (!borderlessActive) return popupTargets(tab, popups, false);
  if (!borderlessFor(tab.incognito)) throw new Error("다른 창 모드에서 프레임리스 분할이 사용 중입니다.");
  return runNative(() => nativeSwapTargets(tab, popups));
}
async function swapCell(tab, targetTabId, targetSlot) {
  if (targetTabId === tab.id) throw new Error("현재 창과 다른 영상 창을 선택하세요.");
  if (borderlessActive) {
    if (!borderlessFor(tab.incognito)) throw new Error("다른 창 모드에서 프레임리스 분할이 사용 중입니다.");
    return runNative(() => swapNative(tab, targetTabId, targetSlot));
  }
  if (restoringHost) throw new Error("프레임리스 창 복구가 끝난 뒤 다시 시도하세요.");
  if (targetSlot != null && targetTabId == null) throw new Error("빈 칸 이동은 프레임리스 분할에서만 사용할 수 있습니다.");
  const popups = await openPopups(tab.incognito);
  const i = popups.findIndex(p => p.saved.tabId === tab.id && p.win.id === tab.windowId);
  if (i < 0) throw new Error("영상 창에서만 사용할 수 있습니다.");
  const a = popups[i];
  const candidates = popups.slice(i + 1).concat(popups.slice(0, i));
  const chosen = targetTabId != null && candidates.find(p => p.saved.tabId === targetTabId);
  if (targetTabId != null && !chosen) throw new Error("선택한 영상 창을 찾을 수 없습니다. 교환할 창을 다시 선택하세요.");
  if (!candidates.length) throw new Error("같은 모드의 영상 창이 두 개 이상 필요합니다.");
  const area = await workArea(tab.id).catch(() => null);
  const b = chosen || (area && candidates.find(p => onMonitor(p.win, area))) || candidates[0];
  if ([a, b].some(p => p.win.state === "minimized")) throw new Error("최소화된 창은 복원한 뒤 교환하세요.");
  const otherArea = area && onMonitor(b.win, area) ? area : await workArea(b.saved.tabId).catch(() => null);
  const homeA = swapBounds(a.win, area), homeB = swapBounds(b.win, otherArea);
  const first = await placeSwapWindow(a, homeB, homeA).catch(() => null);
  if (!first) throw new Error("첫 번째 창을 옮기지 못했습니다.");
  const second = await placeSwapWindow(b, homeA, homeB).catch(() => null);
  const [firstHeld, secondHeld] = await Promise.all([confirmSwap(first), second && confirmSwap(second)]);
  if (!firstHeld || !secondHeld) {
    if (second) await undoPlacement(second).catch(() => {});
    await undoPlacement(first).catch(() => {});
    throw new Error("두 창의 위치를 교환하지 못했습니다.");
  }
  await rememberLayout(tab.incognito, [first, second]);
  return chosen ? popupTitle(b) + " 창과 위치를 교환했습니다." : "다음 영상 창과 위치를 교환했습니다.";
}

async function tile(tab, area, layout, snapshot = {}) {
  if (!area) {
    area = await workArea(tab.id).catch(() => null);
    if (!area) throw new Error("배치할 모니터의 영상 창에서 배치 단축키를 다시 누르세요.");
  }
  const all = await openPopups(tab.incognito);
  const available = snapshot.currentMonitor ? all.filter(({win}) => onMonitor(win, area)) : all;
  if (!available.length && snapshot.currentMonitor) throw new Error("현재 모니터에 영상 창이 없습니다.");
  available.sort((a,b) => Number(b.saved.tabId === tab.id) - Number(a.saved.tabId === tab.id) ||
    a.saved.created - b.saved.created);
  if (!available.length) throw new Error("먼저 방송을 영상 창으로 여세요.");
  const cells = gridCells(area, layout, available.length);
  const selected = available.slice(0, cells.length);
  const changes = [];
  for (const [i, popup] of selected.entries()) {
    const placed = await placeWindow(popup, cells[i]).catch(() => null);
    if (placed) changes.push(placed);
  }
  // Reuse the final live snapshot for both success counts and the toolbar.
  let popups;
  try { popups = await openPopups(tab.incognito); }
  catch (error) {
    // Successful writes remain undoable even when the final read fails.
    if (changes.length) await rememberLayout(tab.incognito, changes);
    throw error;
  }
  snapshot.popups = popups;
  const live = new Set(popups.map(({saved}) => saved.tabId));
  const remaining = changes.filter(({saved}) => live.has(saved.tabId));
  const count = remaining.length;
  if (count) await rememberLayout(tab.incognito, remaining);
  if (!count) throw new Error("현재 모니터 크기에 방송 창을 배치할 수 없습니다.");
  if (count < selected.length) throw new Error(selected.length + "개 중 " + count + "개 창만 배치했습니다.");
  return selected.length + "개 중 " + count + "개 창을 배치했습니다.";
}
async function clearError(tabId) {
  await chrome.action.setBadgeText({tabId, text: ""});
  await chrome.action.setTitle({tabId, title: chrome.runtime.getManifest().name});
}
async function syncFullscreen(saved, fullscreen) {
  const entry = popupWindows.get(saved.popup);
  if (entry?.tabId === saved.tabId) entry.fullscreen = fullscreen;
  if (!fullscreen && "preFullscreenState" in saved) {
    delete saved.preFullscreenState;
    await windowRecords.set({[key(saved.tabId)]: saved});
  }
  await player(saved.tabId, "config", undefined, undefined, undefined, fullscreen).catch(() => {});
}
async function toggleFullscreen(saved, win) {
  const entering = win.state !== "fullscreen";
  const previous = saved.preFullscreenState === "maximized" ? "maximized" : "normal";
  const updated = await chrome.windows.update(saved.popup, {state: entering ? "fullscreen" : previous});
  const fullscreen = updated.state === "fullscreen";
  if (entering && fullscreen) {
    saved.preFullscreenState = win.state === "maximized" ? "maximized" : "normal";
    await windowRecords.set({[key(saved.tabId)]: saved});
  }
  await syncFullscreen(saved, fullscreen);
  return fullscreen;
}
const hostName = "com.frameon.borderless";
const hostRequests = new Map();
let nativePort = null;
let nextHostId = 0;
let borderlessActive = false;
let borderlessCount = 0;

let borderlessIncognito = null;
let applyingTabs = null;
let helperProbe = null;
let helperAvailable = null;
let helperSyncQueued = false;
let hostVersion = null;
let nativePending = Promise.resolve();
let helperInfo = {};
let restoreMode = null;
let pendingHostWindows = 0;
const nativeTokens = new Map();
function helperReason(error) {
  if (error?.reason) return error.reason;
  if (error?.missing || /native messaging host not found/i.test(error?.message)) return "missing";
  if (/forbidden/i.test(error?.message)) return "forbidden";
  if (/timeout|응답하지 않습니다/i.test(error?.message)) return "timeout";
  if (/disconnect|exited|closed|연결이 종료/i.test(error?.message)) return "disconnected";
  return "error";
}
function helperError(error) {
  const reason = helperReason(error);
  const message = {
    missing: "배포 폴더에서 보더리스 도우미 설치.bat를 실행하세요.",
    forbidden: "도우미가 이 확장 ID를 허용하지 않습니다. 설치 파일을 다시 실행하세요.",
    timeout: "프레임리스 도우미가 응답하지 않습니다. 다시 확인하거나 기본 4분할을 선택하세요.",
    disconnected: "프레임리스 도우미 연결이 종료되었습니다. 다시 확인하세요."
  }[reason] ?? error.message ?? "프레임리스 도우미 연결 오류입니다.";
  return Object.assign(new Error(message), {reason, result: error.result});
}
function rememberHelper(version, reason = null) {
  helperInfo = {version: version || null, reason, checkedAt: Date.now()};
  chrome.storage.session?.set({helperInfo}).catch(() => {});
}
function isOutdated(version) {
  return !!version && version !== chrome.runtime.getManifest().version;
}
function diagnostics(incognito) {
  const version = hostVersion || helperInfo.version || null;
  return {helperVersion: version, helperOutdated: isOutdated(version),
    helperCheckedAt: helperInfo.checkedAt ?? null, helperReason: helperInfo.reason ?? null,
    pendingRestore: restoreMode === incognito ? restoringHost?.count ?? pendingHostWindows : 0};
}
async function recoverWindows(incognito) {
  if ((borderlessActive && !borderlessFor(incognito)) || (restoringHost && restoreMode !== incognito))
    throw new Error("다른 창 모드에서 도우미를 사용 중입니다.");
  restoreMode = incognito;
  try {
    const result = await sendHost({type: "recover"});
    if (!Number.isInteger(result.recovered) || !Number.isInteger(result.remaining))
      throw new Error("도우미를 최신 버전으로 다시 설치하세요.");
    rememberHelper(result.version);
    setHelperAvailable(true);
    // remaining can include hidden windows outside this port's retry queue.
    if (!borderlessActive) endHostSession(result);
    return {...result, ...diagnostics(incognito)};
  } catch (error) {
    if (!borderlessActive && error.result) endHostSession(error.result);
    if (!error.result) {
      rememberHelper(null, helperReason(error));
      setHelperAvailable(helperReason(error) === "missing" ? false : null);
    }
    throw helperError(error);
  } finally {
    if (!borderlessActive && !restoringHost && nativePort) disconnectHost();
  }
}
function sourceToken(tab, popups) {
  const fromToken = nativeTokens.get(tab.windowId);
  if (!fromToken || !borderlessFor(tab.incognito) || !nativePort ||
      !popups.some(p => p.saved.tabId === tab.id && p.win.id === tab.windowId))
    throw new Error("분할을 다시 적용한 뒤 교환하세요.");
  return fromToken;
}
function supportsSlots() {
  return !/^(?:1\.|2\.0\.)/.test(hostVersion);
}
async function nativeSwapTargets(tab, popups) {
  const fromToken = sourceToken(tab, popups);
  const byToken = new Map();
  for (const popup of popups) {
    const token = nativeTokens.get(popup.win.id);
    if (token) byToken.set(token, popup);
  }
  const fallback = () => popupTargets(tab, [...byToken.values()], true);
  // Older hosts support token swaps, but cannot enumerate empty cells.
  if (!supportsSlots()) return fallback();
  let result;
  try { result = await sendHost({type: "slots", fromToken}); }
  catch (error) {
    if (error.result && nativePort && borderlessFor(tab.incognito) && error.result.active !== false) return fallback();
    if (error.result?.active === false) endHostSession(error.result);
    throw error;
  }
  if (!result.active || !nativePort || !borderlessFor(tab.incognito)) {
    if (!result.active) endHostSession(result);
    throw new Error("프레임리스 분할이 종료되었습니다.");
  }
  if (!Array.isArray(result.slots) || !result.slots.length) return fallback();
  // A picker read can finish reconciliation after a timed-out state probe.
  retainSlotTokens(result, fromToken);
  const {cols, rows, preset} = result;
  const slots = result.slots.slice().sort((a, b) => a.slot - b.slot);
  const focus = preset === "focus3" && slots.length === 3 ? focusOrientation(slots) : null;
  const targets = [];
  for (const cell of slots) {
    const popup = byToken.get(cell.token);
    // Never present a stale/foreign token as an empty, selectable cell.
    if (cell.token && !popup) continue;
    targets.push(swapTarget(popup, tab.id, cell, cell.slot, slotPosition(cell.slot, cols, rows, focus), true));
  }
  const otherTargets = [];
  for (const item of result.otherMonitors || []) {
    const popup = byToken.get(item.token);
    if (!popup || item.token === fromToken) continue;
    const target = swapTarget(popup, tab.id, item, null, "다른 모니터", false);
    otherTargets.push({...target, monitorIndex: item.monitorIndex});
  }
  return {ok: true, borderless: true, cols, rows, preset, focus, targets, otherTargets};
}
async function swapNative(tab, targetTabId, targetSlot) {
  const popups = await openPopups(tab.incognito);
  const target = targetTabId != null && popups.find(p => p.saved.tabId === targetTabId);
  // A drag can finish while getAll() is pending. Check both endpoints before
  // translating IDs to the current native session's tokens.
  const [from, to] = await Promise.all([chrome.tabs.get(tab.id),
    target && chrome.tabs.get(targetTabId).catch(() => null)]);
  if (from.windowId !== tab.windowId || from.incognito !== tab.incognito) throw addressChanged();
  const fromToken = sourceToken(tab, popups);
  const request = {type: "swap", fromToken};
  let title;
  if (targetTabId != null) {
    const toToken = target && to?.windowId === target.win.id && to.incognito === tab.incognito && nativeTokens.get(target.win.id);
    if (!toToken) throw new Error("선택한 창이 현재 프레임리스 분할에 포함되어 있지 않습니다. 분할을 다시 적용하세요.");
    if (toToken === fromToken) throw new Error("현재 창과 다른 영상 창을 선택하세요.");
    request.toToken = toToken;
    title = popupTitle(target);
  } else if (targetSlot != null) {
    if (!Number.isSafeInteger(targetSlot) || targetSlot < 0) throw new Error("올바른 칸을 선택하세요.");
    request.toSlot = targetSlot;
  }
  let result;
  try { result = await sendHost(request); }
  catch (error) {
    if (error.result?.active === false) endHostSession(error.result);
    throw error;
  }
  if (!result.active) {
    endHostSession(result);
    throw new Error("프레임리스 분할이 종료되었습니다.");
  }
  if (title) return title + " 창과 위치를 교환했습니다.";
  if (request.toSlot != null) return "선택한 빈 칸으로 이동했습니다.";
  return result.message || "같은 모니터의 다음 창과 교환했습니다.";
}
function notifyHostError(type, incognito, message) {
  const active = borderlessFor(incognito);
  siteChanges?.postMessage({type, incognito, message, active, count: active ? borderlessCount : 0,
    pendingRestore: diagnostics(incognito).pendingRestore});
}
async function showHostFailure(mode, failure) {
  const message = localizeError(failure);
  const popups = await openPopups(mode);
  await Promise.allSettled(popups.map(({saved}) => report(saved.tabId, new Error(message))));
  notifyHostError("hostError", mode, message);
}


// A slow settings probe must never hold up ordinary tab restoration.
function runNative(task) {
  const result = nativePending.then(() => task());
  nativePending = result.catch(() => {});
  return result;
}
function borderlessFor(incognito = false) {
  return borderlessActive && borderlessIncognito === incognito;
}
async function syncBorderless(incognito) {
  const popups = await openPopups(incognito);
  await Promise.allSettled(popups.map(({saved, win}) =>
    player(saved.tabId, "config", undefined, undefined, undefined, undefined, undefined,
      borderlessFor(win.incognito), helperAvailable)));
}
// Availability is shared across modes. Split ownership stays per window.
function setHelperAvailable(available) {
  if (helperAvailable === available) return;
  helperAvailable = available;
  chrome.storage.session?.set({helperAvailable}).catch(() => {});
  if (helperSyncQueued || !activeTabsCache?.size) return;
  helperSyncQueued = true;
  enqueue(() => {
    helperSyncQueued = false;
    return syncBorderless();
  }).catch(() => {});
}
function helperForPlayer(incognito) {
  if (!chrome.runtime.connectNative) setHelperAvailable(false);
  else if (helperAvailable === null && !helperProbe) probeHelper(incognito).catch(() => {});
  return helperAvailable;
}
function setBorderlessState(active, count, incognito = borderlessIncognito) {
  const changed = active !== borderlessActive;
  if (!active) nativeTokens.clear();
  borderlessActive = active;
  borderlessIncognito = active ? incognito : null;
  borderlessCount = active ? count : 0;
  // Capture the outgoing session's owner before clearing it. Serialize labels
  // with open/start so a late response cannot overwrite the latest state.
  if (changed && !helperSyncQueued) enqueue(() => syncBorderless(incognito)).catch(() => {});
}
// A count alone cannot identify a lost window. Accept only a complete subset
// of this session's tokens. Never infer membership from window or slot order.
function retainHostTokens(tokens, count) {
  if (!Array.isArray(tokens) || tokens.length !== count) return false;
  const live = new Set(tokens);
  const lost = [...nativeTokens].filter(([, token]) => !live.has(token));
  if (nativeTokens.size - lost.length !== count) return false;
  for (const [id] of lost) nativeTokens.delete(id);
  return true;
}
function retainSlotTokens(result, fromToken) {
  if (borderlessCount >= nativeTokens.size || !Array.isArray(result.slots) ||
      (result.count != null && result.count !== borderlessCount)) return;
  const cells = result.slots.concat(result.otherMonitors || []);
  const tokens = cells.map(cell => cell?.token).filter(Boolean);
  if (tokens.includes(fromToken)) retainHostTokens(tokens, borderlessCount);
}
async function refreshHostTokens(port, count) {
  // Count-only hosts enumerate the whole session from any surviving window.
  // If the first window was dropped, try the next only on an explicit reply.
  for (const fromToken of nativeTokens.values()) {
    if (nativePort !== port || !borderlessActive || borderlessCount !== count || nativeTokens.size <= count) return;
    let result;
    try { result = await sendHost({type: "slots", fromToken}); }
    catch (error) {
      if (error.result?.active === true) continue;
      if (error.result?.active === false && nativePort === port && borderlessActive) endHostSession(error.result);
      return;
    }
    if (nativePort !== port || !borderlessActive || borderlessCount !== count) return;
    if (result.active === false) return endHostSession(result);
    retainSlotTokens(result, fromToken);
    return;
  }
}
function updateActiveHost(result) {
  if (!borderlessActive || !Number.isSafeInteger(result.count) || result.count < 1) return;
  const {count} = result;
  const decreased = count < borderlessCount;
  setBorderlessState(true, count);
  if (count >= nativeTokens.size || retainHostTokens(result.tokens, count) || !decreased || !supportsSlots()) return;
  const port = nativePort;
  runNative(() => refreshHostTokens(port, count));
}
// The host can finish restoring detached HWNDs after the visible split
// ends. Keep this port exclusive until the last retry or a single deadline.
let restoringHost = null;
let splitRollback = null;
async function finishSplitRollback() {
  const targets = splitRollback;
  splitRollback = null;
  if (targets) await restoreSplitWindows(targets);
}
async function settlePriorSplit() {
  if (restoringHost) await restoringHost.done;
  // A layout command may already own the queue and be waiting for the port.
  // Let it finish the previous rollback before taking a new window snapshot.
  if (splitRollback) await finishSplitRollback();
}
function waitForHostRestore(result) {
  if (!Number.isInteger(result?.pendingRestore) || result.pendingRestore <= 0 || !nativePort) return false;
  if (borderlessActive) restoreMode = borderlessIncognito;
  setBorderlessState(false, 0);
  if (!restoringHost) {
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const timer = setTimeout(() => disconnectHost(), 2500);
    restoringHost = {done, timer, finish};
  }
  restoringHost.count = result.pendingRestore;
  return true;
}
function endHostSession(result) {
  if (!waitForHostRestore(result)) disconnectHost();
}
function disconnectHost(error = new Error("프레임리스 도우미 연결이 종료되었습니다.")) {
  if (restoringHost) {
    if (restoringHost.rollback) {
      splitRollback = restoringHost.rollback;
      enqueue(finishSplitRollback);
    }
    clearTimeout(restoringHost.timer);
    restoringHost.finish();
    restoringHost = null;
  }
  const port = nativePort;
  nativePort = null;
  hostVersion = null;
  pendingHostWindows = 0;
  setBorderlessState(false, 0);
  for (const request of hostRequests.values()) {
    clearTimeout(request.timer);
    request.reject(error);
  }
  hostRequests.clear();
  port?.disconnect();
}
function connectHost() {
  const port = chrome.runtime.connectNative(hostName);
  nativePort = port;
  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message;
    if (port !== nativePort) return;
    const error = new Error(reason || "프레임리스 도우미 연결이 종료되었습니다.");
    const mode = borderlessIncognito;
    const failure = helperError(error);
    rememberHelper(null, failure.reason);
    if (mode != null) setHelperAvailable(null);
    disconnectHost(failure);
    if (mode != null) enqueue(() => showHostFailure(mode, failure.message)).catch(() => {});
  });
  port.onMessage.addListener(result => {
    if (port !== nativePort) return;
    const request = hostRequests.get(result.id);
    // An expired read can still reply on a live port. Discard all its fields.
    if (!request && result.event !== "state") return;
    if (Number.isInteger(result.pendingRestore)) pendingHostWindows = Math.max(0, result.pendingRestore);
    if (request) {
      clearTimeout(request.timer);
      hostRequests.delete(result.id);
      if (result.ok) request.resolve(result);
      else {
        const error = new Error(result.message || "프레임리스 분할에 실패했습니다.");
        error.result = result;
        request.reject(error);
      }
    } else {
      const mode = borderlessIncognito;
      if (mode != null && result.message && (result.active === false || result.count < borderlessCount)) {
        enqueue(() => showHostFailure(mode, result.message)).catch(() => {});
      }
      if (result.active === false) endHostSession(result);
      else if (result.active === true) updateActiveHost(result);
    }
  });
  return port;
}
async function sendHost(payload, timeoutMs = 3000) {
  const port = nativePort || connectHost();
  const id = ++nextHostId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (port !== nativePort || !hostRequests.has(id)) return;
      const error = helperError(new Error("프레임리스 도우미가 응답하지 않습니다."));
      // Closing a live port makes the host restore every window. A delayed
      // read says nothing about the layout or an outstanding restore retry.
      if ((borderlessActive || restoringHost) && (payload.type === "ping" || payload.type === "slots")) {
        hostRequests.delete(id);
        reject(error);
        return;
      }
      rememberHelper(null, error.reason);
      setHelperAvailable(null);
      disconnectHost(error);
    }, timeoutMs);
    hostRequests.set(id, {resolve, reject, timer});
    try { port.postMessage({...payload, id}); }
    catch (error) { disconnectHost(error); }
  });
}
async function pingHost() {
  try {
    if (!chrome.runtime.connectNative) throw Object.assign(new Error("도우미를 사용할 수 없습니다."), {missing: true});
    const result = await sendHost({type: "ping"});
    hostVersion = result.version;
    rememberHelper(hostVersion);
    setHelperAvailable(true);
    return result;
  } catch (error) {
    const failure = helperError(error);
    if (!borderlessActive && !restoringHost) {
      rememberHelper(null, failure.reason);
      setHelperAvailable(failure.reason === "missing" ? false : null);
    }
    throw failure;
  }
}
async function checkHost(incognito) {
  // Never ping (or time out and close) the other mode's live port.
  if (restoringHost || (borderlessActive && !borderlessFor(incognito))) {
    return {installed: true, version: hostVersion, outdated: isOutdated(hostVersion)};
  }
  restoreMode = incognito;
  try {
    const result = await pingHost();
    if (result.active === false) endHostSession(result);
    else if (result.active === true) updateActiveHost(result);
    return {installed: true, version: result.version, outdated: isOutdated(result.version)};
  } catch (error) {
    if (error.result?.active === false) endHostSession(error.result);
    return {installed: error.reason === "missing" ? false : null, version: hostVersion, outdated: isOutdated(hostVersion),
      reason: error.reason, error: localizeError(error)};
  } finally {
    if (!borderlessActive && !restoringHost && nativePort) disconnectHost();
  }
}
async function probeHelper(incognito = false) {
  // A concurrent probe from the other mode must not inherit a stalled read.
  const cached = restoringHost || (borderlessActive && !borderlessFor(incognito));
  if (!cached) helperProbe ??= runNative(() => checkHost(incognito)).finally(() => { helperProbe = null; });
  const result = cached ? {installed: true, version: hostVersion} : await helperProbe;
  const active = borderlessFor(incognito);
  const info = diagnostics(incognito);
  return {...result, ...info, outdated: info.helperOutdated, reason: result.reason ?? info.helperReason,
    checkedAt: info.helperCheckedAt, active, count: active ? borderlessCount : 0, extensionId: chrome.runtime.id};
}
async function openPopups(incognito) {
  if (!chrome.windows?.getAll || activeTabsCache?.size === 0) return [];
  const [records, windows] = await Promise.all([
    popupRecords(), chrome.windows.getAll({windowTypes: ["popup"], populate: true})
  ]);
  const byId = new Map(windows.map(w => [w.id, w]));
  const available = [];
  for (const [name, saved] of Object.entries(records)) {
    if (!name.startsWith("window-tab-") || name !== key(saved?.tabId)) continue;
    const win = byId.get(saved.popup);
    if (win && (incognito === undefined || win.incognito === incognito) &&
        win.tabs?.some(t => t.id === saved.tabId)) available.push({saved, win});
  }
  return available.sort((a, b) => a.saved.created - b.saved.created);
}
async function restoreSplitWindows(targets) {
  for (const target of [...targets].reverse()) {
    await restoreSplitWindow(target).catch(() => {});
  }
}
async function restoreSplitWindow({saved, win, origState, origPreFullscreen, normal}) {
  if (origState === "normal" && origPreFullscreen === undefined) return;
  const latest = await record(saved.tabId);
  if (borderlessActive || latest?.popup !== win.id) return;
  const tab = await chrome.tabs.get(saved.tabId);
  if (tab.windowId !== win.id) return;
  const current = await chrome.windows.get(win.id);
  // Never undo a manual state change made while the native request was pending.
  if (current.state !== "normal" || !sameBounds(current, normal)) return;
  if (current.state !== origState) await chrome.windows.update(win.id, {state: origState});
  if (origPreFullscreen !== undefined) {
    latest.preFullscreenState = origPreFullscreen;
    await windowRecords.set({[key(tab.id)]: latest});
  }
  await syncFullscreen(latest, origState === "fullscreen");
}
async function toggleBorderless(tab, requireHelper = false, expectedBorderless) {
  const incognito = tab?.incognito ?? false;
  await settlePriorSplit();
  if (typeof expectedBorderless === "boolean" && expectedBorderless !== borderlessFor(incognito)) return "";
  if (borderlessActive) {
    if (!borderlessFor(incognito)) throw new Error("다른 창 모드에서 프레임리스 분할이 사용 중입니다.");
    let result;
    try { result = await sendHost({type: "restore"}); }
    catch (error) { result = error.result; throw error; }
    finally { endHostSession(result); }
    return "프레임리스 분할을 해제했습니다.";
  }
  const available = await openPopups(incognito);
  if (!available.length) throw new Error("먼저 방송을 영상 창으로 여세요.");
  restoreMode = incognito;
  const targets = available.map(({saved, win}) => ({
    saved, win, origState: win.state, origPreFullscreen: saved.preFullscreenState
  }));
  applyingTabs = new Set(targets.map(({saved}) => saved.tabId));
  const marked = [];
  const changed = [];
  let applied = false;
  let failedResult;
  try {
    let ping;
    try { ping = await pingHost(); }
    catch (error) {
      if (requireHelper || error.reason !== "missing") throw error;
      return null;
    }
    if (!ping.active && waitForHostRestore(ping)) {
      throw new Error("프레임리스 창을 복구하고 있습니다. 잠시 후 다시 시도하세요.");
    }
    for (const target of targets) {
      const {saved, win} = target;
      if (applyingTabs.size !== targets.length) throw addressChanged();
      const actual = await chrome.windows.get(win.id);
      if (actual.state !== win.state || !sameBounds(actual, win) ||
          (await chrome.tabs.get(saved.tabId)).windowId !== win.id)
        throw new Error("영상 창 위치나 상태가 바뀌었습니다. 다시 시도하세요.");
      target.normal = win.state === "normal" ? actual : await chrome.windows.update(win.id, {state: "normal"});
      changed.push(target);
      if (win.state === "fullscreen" || "preFullscreenState" in saved) await syncFullscreen(saved, false);
    }
    const coverTaskbar = (await chrome.storage.local.get("borderless-cover-taskbar"))["borderless-cover-taskbar"] !== false;
    const tokens = targets.map(() => "FrameonMark-" + Array.from(crypto.getRandomValues(new Uint8Array(8)),
      byte => byte.toString(16).padStart(2, "0")).join(""));
    for (const [i, {saved, win}] of targets.entries()) {
      const tabId = saved.tabId;
      if (applyingTabs.size !== targets.length || (await chrome.tabs.get(tabId)).windowId !== win.id) throw addressChanged();
      marked.push(tabId);
      await player(tabId, "mark", undefined, undefined, undefined, undefined, tokens[i]);
    }
    // An earlier marked tab could now be the active tab of an ordinary window.
    const tabs = await Promise.all(marked.map(id => chrome.tabs.get(id)));
    if (!nativePort || applyingTabs.size !== targets.length || tabs.some((t, i) =>
      t.windowId !== targets[i].win.id || t.incognito !== incognito)) throw addressChanged();
    const result = await sendHost({type: "apply", coverTaskbar, tokens, preset: layoutPreset});
    applied = result.active === true;
    if (!nativePort || !applied || result.count !== tokens.length || applyingTabs.size !== targets.length) {
      throw new Error("모든 영상 창을 배치할 수 없습니다.");
    }
    targets.forEach(({win}, i) => nativeTokens.set(win.id, tokens[i]));
    setBorderlessState(true, result.count, incognito);
    return "프레임리스 분할을 적용했습니다. (" + result.count + "개 창)";
  } catch (error) {
    failedResult = error.result;
    throw error;
  } finally {
    applyingTabs = null;
    await Promise.allSettled(marked.map(id => player(id, "unmark")));
    if (!borderlessActive) {
      if (!restoringHost) {
        // A failed apply can already be retrying restoration. If we initiated
        // rollback, use its retry count without masking the original failure.
        const result = applied && nativePort
          ? await sendHost({type: "restore"}).catch(error => error.result)
          : failedResult;
        endHostSession(result);
      }
      // The native windows can still have temporary split bounds. Restore
      // Chrome's state only after the port has finished restoring the frames.
      if (restoringHost && changed.length) restoringHost.rollback = changed;
      else await restoreSplitWindows(changed);
    }
  }
}

async function windowStatus(tab, snapshot) {
  const incognito = tab?.incognito ?? false;
  const popups = snapshot ?? await openPopups(incognito);
  const current = popups.find(({saved}) => saved.tabId === tab?.id);
  const canUndoLayout = !borderlessActive && !restoringHost && !!layoutUndo.get(incognito)?.some(change =>
    popups.some(p => p.saved.tabId === change.saved.tabId && p.win.id === change.saved.popup &&
      p.win.state === "normal" && sameBounds(p.win, change.written)));
  return {active: !!current, fullscreen: current?.win.state === "fullscreen",
    layoutPreset, canUndoLayout,
    ...diagnostics(incognito),
    openCount: popups.length, borderless: borderlessFor(incognito)};
}
async function perform(action, tabId, area, layout, expectedOrigin, fromEscape = false, expectedBorderless, mode,
    targetTabId, targetSlot) {
  if (action === "setLayoutPreset") {
    const preset = layout?.preset ?? layout;
    if (!presets.has(preset)) throw new Error("올바른 배치 형식을 선택하세요.");
    await chrome.storage.local.set({"layout-preset": preset});
    layoutPreset = preset;
    return {ok: true, layoutPreset};
  }
  if (action === "recoverWindows") {
    const incognito = tabId != null && (await chrome.tabs.get(tabId)).incognito;
    return runNative(() => recoverWindows(incognito));
  }
  if (action === "helperStatus") return probeHelper(tabId != null && (await chrome.tabs.get(tabId)).incognito);
  const tab = tabId == null && action === "tile" && borderlessFor(false) ? null : await chrome.tabs.get(tabId);
  if (action === "swapTargets") return swapTargets(tab);
  const saved = tab && action !== "status" && action !== "tile" && action !== "swapCell" &&
    action !== "undoLayout" && await record(tabId);
  const inPopup = saved && tab.windowId === saved.popup;
  let message = "";
  const snapshot = {currentMonitor: mode === "preset-current"};
  if (action === "swapCell") {
    if (typeof expectedBorderless === "boolean" && expectedBorderless !== borderlessFor(tab.incognito))
      throw new Error("배치 상태가 바뀌었습니다. 교환할 창을 다시 선택하세요.");
    message = await swapCell(tab, targetTabId, targetSlot);
  }
  else if (action === "undoLayout") message = await undoLayout(tab.incognito);
  else if (action === "reselect" || action === "toggleBgBypass") {
    if (!inPopup) throw new Error("영상 창에서만 사용할 수 있습니다.");
    const reply = await player(tabId, action);
    return {...reply, ...await windowStatus(tab)};
  } else if (action === "toggle" || action === "restore") {
    const win = action === "restore" && fromEscape && inPopup ? await chrome.windows.get(saved.popup) : null;
    if (win?.state === "fullscreen") await toggleFullscreen(saved, win);
    else if (saved) await restore(tab, saved);
    else if (action === "toggle") await openPlayer(tab, expectedOrigin);
  } else if (action === "fitAspect" || action === "toggleFullscreen") {
    if (!inPopup) throw new Error("영상 창에서만 사용할 수 있습니다.");
    const win = await chrome.windows.get(saved.popup);
    if (action === "fitAspect") {
      await fitAspect(tab, win);
      await syncFullscreen(saved, false);
    } else await toggleFullscreen(saved, win);
  } else if (action === "tile") {
    if (mode === "grid" || mode === "preset" || mode === "preset-current") {
      if (borderlessActive) throw new Error("먼저 프레임리스 분할을 해제하세요.");
      await settlePriorSplit();
      message = await tile(tab, undefined, mode === "grid" ? undefined : layoutFor(layoutPreset), snapshot);
    } else if (mode === "borderless") {
      message = await runNative(() => toggleBorderless(tab, true, expectedBorderless));
    } else {
      const native = !area && !layout
        ? await runNative(() => toggleBorderless(tab, false, expectedBorderless)) : null;
      message = native ?? await tile(tab, area, layout, snapshot);
    }
  } else if (action === "status") {
    message = (await chrome.action.getBadgeText({tabId})) === "!" ? await chrome.action.getTitle({tabId}) : "";
  } else throw new Error("알 수 없는 작업입니다.");
  if (action !== "status" && tab) await clearError(tabId);
  const state = await windowStatus(tab, snapshot.popups);
  if (state.active && action === "status") {
    const ready = await player(tab.id, "ready").catch(() => null);
    state.bgBypass = !!ready?.bgBypass;
    if (ready?.entry) state.entry = ready.entry;
  }
  return {ok: true, message, ...state};
}
// Without the tabs permission Chrome hides chrome:// URLs, even for tabs we
// created. Keep the ID only for this browser session and discard it on navigation.
let accessTab;
async function rememberAccessTab(value) {
  accessTab = value;
  await chrome.storage.session?.set({accessTab: value}).catch(() => {});
}
async function openManage(siteAccess = false) {
  const options = chrome.runtime.getURL("popup.html");
  const url = siteAccess ? "chrome://extensions/?id=" + chrome.runtime.id : options + "?page=manage";
  // A second request can arrive before Chrome commits the first tab's URL.
  const existing = (await chrome.tabs.query({})).find(tab => {
    const address = (tab.pendingUrl || tab.url)?.split("#")[0];
    return address === url || (siteAccess ? !address && tab.id === accessTab?.id :
      address === options || address === options + "?view=manage");
  });
  if (existing) {
    try {
      const tab = await chrome.tabs.update(existing.id, {active: true});
      await chrome.windows.update(tab.windowId, {focused: true});
      if (siteAccess) await rememberAccessTab({id: existing.id, loaded: tab.status === "complete"});
      return {ok: true};
    } catch (error) {
      if (await chrome.tabs.get(existing.id).catch(() => null)) throw error;
    }
  }
  const created = await chrome.tabs.create({url, active: true});
  if (siteAccess) await rememberAccessTab({id: created.id, loaded: created.status === "complete"});
  return {ok: true};
}
// Keep the original errors for recovery and diagnostics. Translate only at UI boundaries.
function localizeError(error) {
  const message = typeof error === "string" ? error : error?.message || "";
  if (/[가-힣]/.test(message)) return message;
  if (/invalid value for bounds|bounds must be/i.test(message))
    return "창 위치나 크기를 적용할 수 없습니다. 창을 화면 안으로 옮긴 뒤 다시 시도하세요.";
  if (/no tab with id|tab (?:was )?closed/i.test(message)) return "탭을 찾을 수 없습니다. 사용할 탭에서 메뉴를 다시 여세요.";
  if (/no window with id|window (?:was )?closed/i.test(message)) return "창을 찾을 수 없습니다. 영상 창을 다시 열어 주세요.";
  if (/tabs cannot be edited|dragging a tab/i.test(message)) return "탭 드래그를 마친 뒤 다시 시도하세요.";
  if (/cannot read propert(?:y|ies)/i.test(message)) return "현재 상태를 확인하지 못했습니다. 메뉴를 다시 열어 주세요.";
  if (/receiving end does not exist|could not establish connection|extension context invalidated/i.test(message))
    return "확장 프로그램에 연결할 수 없습니다. 메뉴를 다시 열거나 페이지를 새로고침하세요.";
  if (/message (?:port|channel) closed|port disconnected|asynchronous response|before a response/i.test(message))
    return "연결이 끊겨 결과를 확인하지 못했습니다. 다시 불러온 뒤 변경 상태를 확인하세요.";
  if (/cannot access (?:contents|a chrome:)|missing host permission/i.test(message))
    return "이 페이지에 접근할 수 없습니다. 사이트 관리에서 접근 권한을 확인하세요.";
  return "작업을 완료하지 못했습니다. 다시 시도하세요.";
}
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg.action === "resume" && sender.tab && sender.frameId === 0) {
    const id = sender.tab.id;
    enqueue(async () => {
      const origin = siteOrigin(sender.url);
      if (!origin || !await siteRegistered(origin)) return {ok: true, disabled: true};
      const saved = await record(id);
      if (saved) await startPlayer(saved, origin, sender.documentId);
      return {ok: true};
    }).then(respond, () => respond({ok: false}));
    return true;
  }
  // Both the options page and the standalone confirmation have a sender tab.
  const fromPopup = sender.tab && sender.frameId === 0 && sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL("popup.html");
  const contentTab = fromPopup ? null : sender.tab;
  if (contentTab && (sender.frameId !== 0 || !["restore", "fitAspect", "toggleFullscreen", "tile", "swapTargets", "swapCell", "undoLayout", "reselect", "toggleBgBypass"].includes(msg.action))) return;
  if (msg.action === "recoverWindows") {
    runNative(() => recoverWindows(sender.tab?.incognito === true))
      .then(respond, error => respond({ok: false, message: localizeError(error), reason: helperReason(error)}));
    return true;
  }
  if (msg.action === "helperStatus") {
    probeHelper(sender.tab?.incognito === true).then(respond, error => respond({installed: null, error: localizeError(error)}));
    return true;
  }
  if (["siteStatus", "addSite", "removeSite", "editSite", "setSiteEnabled", "grantFailed"].includes(msg.action)) {
    enqueue(() => manageSite(msg, sender.tab?.incognito)).then(respond, error => respond({ok: false, message: localizeError(error)}));
    return true;
  }
  enqueue(async () => {
    if (contentTab) {
      const expected = (msg.action === "tile" || msg.action === "swapCell") && typeof msg.expectedBorderless === "boolean"
        ? msg.expectedBorderless : undefined;
      return perform(msg.action, contentTab.id, undefined, undefined, undefined, msg.fromEscape === true, expected,
        undefined, msg.targetTabId, msg.targetSlot);
    }
    if (msg.action === "setLayoutPreset") return perform(msg.action, msg.tabId, undefined, msg.preset ?? msg.layoutPreset);
    if (msg.action === "openManage") return openManage();
    if (msg.action === "openChromeSiteAccess") return openManage(true);
    const id = msg.tabId;
    if (msg.action === "toggle" && msg.origin) {
      if (siteOrigin((await chrome.tabs.get(id)).url) !== msg.origin) throw new Error("탭 주소가 바뀌었습니다.");
      if (await record(id)) return perform("status", id);
    }
    return perform(msg.action, id, msg.area, msg.layout, msg.origin, false, msg.expectedBorderless, msg.mode,
      msg.targetTabId, msg.targetSlot);
  })
    .then(respond, error => respond({ok: false, message: localizeError(error)}));
  return true;
});
async function report(tabId, error) {
  try {
    await chrome.action.setBadgeText({tabId, text: "!"});
    await chrome.action.setTitle({tabId, title: localizeError(error)});
  } catch (badgeError) {
    // The shortcut may finish after the user has closed its tab.
    if (await chrome.tabs.get(tabId).then(() => true, () => false)) {
      console.error("방송 창 오류 표시 실패", badgeError);
    }
  }
}
async function openConfirmation(tab, origin) {
  if (tab.incognito) throw new Error("시크릿 탭에서는 확장 메뉴를 열어 주세요.");
  const base = chrome.runtime.getURL("popup.html?prompt=register&tabId=");
  const url = base + tab.id + "&origin=" + encodeURIComponent(origin);
  // A service worker can go to sleep while a confirmation is still open.
  const windows = await chrome.windows.getAll?.({windowTypes: ["popup"], populate: true}).catch(() => []) ?? [];
  const previous = windows.find(w => {
    const first = w.tabs?.[0];
    return !w.incognito && (w.id === promptWindowId || promptWindowId === null) && (first?.pendingUrl || first?.url)?.startsWith(base);
  });
  if (previous) {
    try {
      await chrome.tabs.update(previous.tabs[0].id, {url});
      await chrome.windows.update(previous.id, {focused: true}).catch(() => {});
      promptWindowId = previous.id;
      return;
    } catch { /* The user may have closed it during the lookup. */ }
  }
  const win = await chrome.windows.create({type: "popup", url, width: 340, height: 320, focused: true});
  promptWindowId = win.id;
}
function onCommand(command, tab) {
  if (command === "tile" && borderlessFor(false) && tab?.id == null) {
    return enqueue(() => borderlessFor(false) && perform("tile", undefined)).catch(error => console.warn(error.message));
  }
  if (tab?.id == null) return;
  const origin = command === "toggle" && siteOrigin(tab.url);
  let prompt, opened;
  if (origin && registeredCache && activeTabsCache && !registeredCache.has(origin) && !activeTabsCache.has(tab.id)) {
    prompt = rememberPrompt(tab, origin);
    // Do not yield before calling openPopup: it may need the shortcut's user gesture.
    try {
      if (chrome.action.openPopup) {
        opened = Promise.resolve(chrome.action.openPopup({windowId: tab.windowId})).then(() => true, () => false);
      }
    } catch { /* Older Chrome versions use the standalone confirmation. */ }
  }
  return enqueue(async () => {
    try {
      if (origin && !await record(tab.id) && !await siteRegistered(origin)) {
        if (tab.incognito && !prompt && chrome.action.openPopup) {
          // A cold worker cannot tell synchronously whether this tab is enabled.
          prompt = rememberPrompt(tab, origin);
          try { await chrome.action.openPopup({windowId: tab.windowId}); return; }
          catch { /* Keep the fallback inside the private tab. */ }
        }
        if (await opened) return;
        forgetPrompt(prompt);
        const current = await chrome.tabs.get(tab.id);
        if (siteOrigin(current.url) !== origin) return;
        if (tab.incognito || current.incognito) {
          return report(tab.id, new Error(privatePromptMessage));
        }
        try { await openConfirmation(current, origin); }
        catch { await report(tab.id, new Error(unregisteredMessage(origin))); }
        return;
      }
      forgetPrompt(prompt);
      await perform(command, tab.id, undefined, undefined, origin);
    } catch (error) {
      forgetPrompt(prompt);
      await report(tab.id, error);
    }
  });
}
chrome.commands.onCommand.addListener(onCommand);
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes["layout-preset"]) {
    const next = changes["layout-preset"].newValue;
    layoutPreset = presets.has(next) ? next : "auto";
  }
  const cover = changes["borderless-cover-taskbar"];
  if (cover && cover.oldValue !== (cover.newValue !== false)) {
    const coverTaskbar = cover.newValue !== false, port = nativePort;
    runNative(async () => {
      if (!borderlessActive || nativePort !== port) return;
      const incognito = borderlessIncognito;
      let result, failure;
      try {
        result = await sendHost({type: "setCoverTaskbar", coverTaskbar});
      } catch (error) {
        result = error.result;
        failure = localizeError(error);
      }
      if (nativePort === port && borderlessFor(incognito)) {
        // Older hosts can omit active but still report the tracked window count.
        if (result?.active === true || (result?.active == null && result?.count > 0)) updateActiveHost(result);
        else endHostSession(result);
      }
      if (failure) notifyHostError("coverError", incognito, failure);
    });
  }
  const hint = changes["hide-top-hint"];
  const background = changes["suspend-background"];
  if (!hint && !background) return;
  const hide = hint && hint.newValue === true;
  const suspend = background && background.newValue !== false;
  return enqueue(async () => {
    const records = Object.entries(await popupRecords()).filter(([name]) => name.startsWith("window-tab-"));
    await Promise.allSettled(records.map(async ([, saved]) => {
      if ((await chrome.tabs.get(saved.tabId)).windowId === saved.popup) {
        await player(saved.tabId, "config", undefined, undefined, hide, undefined, undefined, undefined, undefined, suspend);
      }
    }));
  });
});
// Read the settled state on the queue, never an intermediate normalization
// from fit, tiling or native rollback. Ordinary moves need no storage read.
chrome.windows?.onBoundsChanged?.addListener(win => {
  const entry = popupWindows.get(win.id);
  if (!entry || !win.state || entry.fullscreen === (win.state === "fullscreen")) return;
  return enqueue(async () => {
    if (popupWindows.get(win.id) !== entry) return;
    const current = await chrome.windows.get(win.id).catch(() => null);
    if (!current || entry.fullscreen === (current.state === "fullscreen")) return;
    const saved = await record(entry.tabId);
    if (saved?.popup === win.id && (await chrome.tabs.get(entry.tabId)).windowId === win.id) {
      await syncFullscreen(saved, current.state === "fullscreen");
    }
  }).catch(() => {});
});
chrome.windows?.onRemoved?.addListener(id => {
  popupWindows.delete(id);
  nativeTokens.delete(id);
  if (promptWindowId === id) promptWindowId = null;
  for (const item of pendingPrompts.values()) if (item.windowId === id) forgetPrompt(item);
});
chrome.tabs.onReplaced?.addListener((id, oldId) => {
  completions.delete(oldId);
  forgetCleanup(oldId);
  applyingTabs?.delete(oldId);
  replacing.set(oldId, id);
  const prompt = pendingPrompts.get(oldId);
  pendingPrompts.delete(oldId);
  return enqueue(() => replaceTab(id, oldId, prompt))
    .catch(error => report(id, error)).finally(() => replacing.delete(oldId));
});
async function replaceTab(id, oldId, prompt) {
  if (accessTab?.id === oldId) await rememberAccessTab(null);
  // Intermediate replacement IDs may already be gone when the queue catches up.
  let tab;
  do {
    while (replacing.has(id)) id = replacing.get(id);
    tab = await chrome.tabs.get(id).catch(() => null);
  } while (replacing.has(id));
  if (tab && prompt && prompt.windowId === tab.windowId && prompt.origin === siteOrigin(tab.url) &&
      prompt.expiresAt > Date.now() && !pendingPrompts.has(id)) {
    pendingPrompts.set(id, {...prompt, tabId: id});
  }
  const records = await popupRecords();
  const prior = records[key(oldId)] ?? await record(oldId);
  if (!tab) {
    if (prior) await forgetRecord(oldId);
    return;
  }
  const updates = {};
  for (const [name, item] of Object.entries(records)) {
    if (name !== key(item?.tabId) || item.tabId === oldId) continue;
    let changed = false;
    for (const field of ["beforeIds", "afterIds"]) {
      if (!item[field]?.includes(oldId)) continue;
      item[field] = item[field].map(value => value === oldId ? id : value);
      changed = true;
    }
    for (const field of ["before", "after"]) {
      if (item[field] === oldId) { item[field] = id; changed = true; }
    }
    if (changed) updates[name] = item;
  }
  if (Object.keys(updates).length) await windowRecords.set(updates);
  if (!prior) return;
  const win = tab.windowId === prior.popup && await chrome.windows.get(prior.popup).catch(() => null);
  if (!win || win.type !== "popup" || win.incognito !== tab.incognito || records[key(id)] ||
      (prior.incognito != null && tab.incognito !== prior.incognito)) return forgetRecord(oldId);
  const saved = {...prior, tabId: id};
  // Write the successor first so an interrupted migration retains a return path.
  await popupStore.save(saved, win.state === "fullscreen");
  await forgetRecord(oldId);
  const undo = layoutUndo.get(win.incognito);
  const replaced = undo?.filter(change => change.saved?.tabId === oldId && change.saved.popup === win.id);
  if (replaced?.length) {
    for (const change of replaced) change.saved.tabId = id;
    await rememberLayout(win.incognito, undo);
  }
  // A completion queued during migration already owns this document.
  if (completions.has(id)) return;
  const watch = watchCompletion(id);
  try { await syncPopupDocument(saved, watch.current); }
  finally { watch.finish(); }
}
chrome.tabs.onRemoved.addListener(id => {
  completions.delete(id);
  forgetCleanup(id);
  applyingTabs?.delete(id);
  pendingPrompts.delete(id);
  return enqueue(async () => {
    if (accessTab?.id === id) await rememberAccessTab(null);
    if (activeTabsCache?.has(id) !== false || replacing.has(id)) await forgetRecord(id);
  });
});
chrome.tabs.onAttached.addListener((id, info) => {
  applyingTabs?.delete(id);
  forgetCleanup(id);
  opening.get(id)?.push(info);
  const guard = returnMoves.get(id);
  if (guard) {
    if (guard.attachments.length || (guard.windowId != null && guard.windowId !== info.newWindowId)) guard.manual = info;
    guard.attachments.push(info);
  }
  return enqueue(() => handleAttachment(id, info));
});
async function handleAttachment(id, info) {
  if (activeTabsCache?.has(id) === false && !replacing.has(id)) return;
  const saved = await record(id);
  if (!saved || saved.popup === info.newWindowId) return;
  const current = await chrome.tabs.get(id).catch(() => null);
  if (!current) return forgetRecord(id);
  if (current.windowId === saved.popup) return;
  await finishPlayer(id);
}
function watchCompletion(id) {
  const watch = {
    current: () => completions.get(id) === watch,
    finish() { if (watch.current()) completions.delete(id); }
  };
  completions.set(id, watch);
  return watch;
}
async function syncPopupDocument(saved, current) {
  const id = saved.tabId;
  const stillHere = tab => current() && tab?.windowId === saved.popup && tab.status !== "loading" &&
    (saved.incognito == null || saved.incognito === tab.incognito);
  if (!stillHere(await chrome.tabs.get(id).catch(() => null))) return;
  try {
    const ready = await inject(id);
    if (!ready.active && current()) await startPlayer(saved, ready.customOrigin, undefined, current);
  } catch (error) {
    // The next navigation may already have completed while ready was pending.
    if (!stillHere(await chrome.tabs.get(id).catch(() => null))) return;
    try {
      // Stop a live receiver, but don't reload a new unsupported document just
      // because it never had one.
      const stopped = await player(id, "stop").catch(() => null);
      if (!current()) return;
      const remaining = stopped || await player(id, "ready").catch(() => null);
      const target = await chrome.tabs.get(id).catch(() => null);
      if (!stillHere(target)) return;
      await restore(target, saved, !remaining?.active, current);
    } catch (restoreError) {
      if (current()) await report(id, restoreError);
      return;
    }
    if (current()) await report(id, error);
  }
}
chrome.tabs.onUpdated.addListener((id, {status}) => {
  if (status === "loading" || status === "complete") forgetCleanup(id);
  if (status === "loading") completions.delete(id);
  if (status === "loading" && (accessTab === undefined || accessTab?.id === id)) {
    // On worker wake-up, wait for the session lookup before invalidating the ID.
    return enqueue(async () => {
      if (accessTab?.id === id && accessTab.loaded) await rememberAccessTab(null);
    });
  }
  if (status !== "complete") return;
  // A normal tab's completion must not follow a queued toggle into its new popup.
  if (accessTab !== undefined && accessTab?.id !== id && activeTabsCache?.has(id) === false && !replacing.has(id)) return;
  const watch = watchCompletion(id);
  enqueue(async () => {
    try {
      if (accessTab?.id === id && !accessTab.loaded) await rememberAccessTab({id, loaded: true});
      if (!watch.current() || (activeTabsCache?.has(id) === false && !replacing.has(id))) return;
      const saved = await record(id);
      if (saved) await syncPopupDocument(saved, watch.current);
    } finally { watch.finish(); }
  });
});

const optimizedHosts = new Map([
  ["youtube.com", "youtube"], ["www.youtube.com", "youtube"], ["m.youtube.com", "youtube"],
  ["www.youtube-nocookie.com", "youtube"], ["chzzk.naver.com", "chzzk"],
  ["twitch.tv", "twitch"], ["www.twitch.tv", "twitch"], ["player.twitch.tv", "twitch"], ["clips.twitch.tv", "twitch"],
  ["play.sooplive.com", "soop"], ["vod.sooplive.com", "soop"]
]);
function filesForOrigin(origin) {
  const adapter = optimizedHosts.get(new URL(origin).hostname) || "custom";
  return ["platforms/" + adapter + ".js", "player.js"];
}

function normalizeAddress(input) {
  if (typeof input !== "string") throw new Error("올바른 사이트 주소를 입력하세요.");
  let value = input.trim();
  // A bare host may include a port. Do not reinterpret other schemes as HTTPS.
  if (!/^[a-z][\w+.-]*:(?!\d+(?:[/?#]|$))/i.test(value)) value = "https://" + value;
  let url;
  try { url = new URL(value); } catch { throw new Error("올바른 사이트 주소를 입력하세요."); }
  // Compare DNS aliases for exclusions only. Request exactly the browser's hostname.
  const policyHost = url.hostname.replace(/\.+$/, "");
  if (!["http:", "https:"].includes(url.protocol) || policyHost === "chromewebstore.google.com" ||
      (policyHost === "chrome.google.com" && url.pathname.startsWith("/webstore"))) {
    throw new Error("등록할 수 없는 주소입니다.");
  }
  if (url.username || url.password || !url.hostname || /[%*\s]/.test(url.hostname)) {
    throw new Error("올바른 사이트 주소를 입력하세요.");
  }
  return url.protocol + "//" + url.hostname + "/*";
}
function siteOrigin(url) {
  if (!url) return null;
  try { return normalizeAddress(url); } catch { return null; }
}
async function listRegisteredSites(strict = false, index) {
  try {
    const scripts = await chrome.scripting.getRegisteredContentScripts();
    if (index) for (const script of scripts) index.set(script.id, script);
    const sites = scripts.filter(script => script.id?.startsWith("site-")).map(script => script.matches?.[0])
      .filter(origin => origin && siteOrigin(origin) === origin)
      .map(origin => ({origin, host: new URL(origin).hostname, display: origin.slice(0, -2)}))
      .sort((a, b) => a.display.localeCompare(b.display));
    registeredCache = new Set(sites.map(site => site.origin));
    return sites;
  } catch (error) {
    registeredCache = null;
    if (strict) throw new Error("사이트 사용 상태를 확인하지 못했습니다. 다시 불러오세요.", {cause: error});
    return [];
  }
}
// Saved addresses survive an OFF switch. Only registered scripts enable playback.
// All writes run on the same queue as permission events and site changes.
const savedKey = "saved-sites";
async function savedSites() {
  const values = (await chrome.storage.local.get(savedKey))[savedKey];
  return new Set(Array.isArray(values) ? values.filter(o => o && siteOrigin(o) === o) : []);
}
async function saveSites(sites) {
  await chrome.storage.local.set({[savedKey]: [...sites].sort()});
}
async function listSites() {
  const [saved, scripts] = await Promise.all([savedSites(), listRegisteredSites()]);
  const enabled = new Set(scripts.map(script => script.origin));
  for (const origin of enabled) saved.add(origin);
  return describeSites(saved, enabled);
}
function describeSites(saved, enabled) {
  return [...saved].map(origin => {
    const host = new URL(origin).hostname;
    return {origin, host, display: origin.slice(0, -2), enabled: enabled.has(origin), optimized: optimizedHosts.has(host)};
  }).sort((a, b) => a.display.localeCompare(b.display));
}
function siteId(origin) {
  return "site-" + btoa(origin).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
}
async function siteRegistered(origin) {
  const scripts = await chrome.scripting.getRegisteredContentScripts({ids: [siteId(origin)]});
  if (scripts.length) registeredCache?.add(origin);
  else registeredCache?.delete(origin);
  return scripts.length > 0;
}
async function unregisterSite(origin, epoch) {
  // Prevent new documents from starting while existing tabs are being cleaned up.
  await chrome.scripting.unregisterContentScripts({ids: [siteId(origin)]});
  registeredCache?.delete(origin);
  if (epoch === undefined) return disableOpenTabs(origin);
  if (!pendingRevocations.has(origin)) pendingRevocations.set(origin, epoch);
}
async function disableOpenTabs(origin) {
  const granted = await chrome.permissions.contains({origins: [origin]});
  return disableMatchingTabs(new Set([origin]), granted ? {url: origin} : {});
}
async function disableMatchingTabs(origins, query = {}, epoch = permissionEpoch) {
  if (!origins.size) return "";
  // onAdded runs synchronously while this queue is awaiting Chrome. Check
  // each origin again at dispatch and through restore's final move guard.
  const valid = origin => origins.has(origin) && !(pendingRevocations.get(origin) > epoch) &&
    !(managedGrants.get(origin)?.approvalEpoch > epoch);
  // Revoked URLs may already be hidden. Each top document checks its own
  // exact origin. Keep the scalar shape for an old single-site receiver.
  const tabs = await chrome.tabs.query(query).catch(() => chrome.tabs.query(query));
  const addresses = [...origins.keys()].filter(valid);
  if (!addresses.length) return "";
  const disable = (tab, document) => {
    const known = document?.origin ?? siteOrigin(tab.url);
    if (known && !valid(known)) return;
    const remaining = known ? [known] : addresses.filter(valid);
    if (!remaining.length) return;
    const origin = remaining.length === 1 ? remaining[0] : undefined;
    const message = {action: "disableSite", origin};
    if (document?.instance) message.instance = document.instance;
    if (!origin) message.origins = remaining;
    return chrome.tabs.sendMessage(tab.id, message, {frameId: 0})
      .then(reply => reply?.disabled && valid(reply.origin ?? origin) ? reply.origin ?? origin : null, () => null);
  };
  const records = await popupRecords();
  await Promise.all(tabs.filter(tab => !records[key(tab.id)]).map(tab => disable(tab)));
  let incomplete = false;
  for (const tab of tabs) {
    const saved = records[key(tab.id)];
    if (!saved) continue;
    const previous = pendingSiteTabs.get(tab.id);
    if (previous && (previous.popup !== saved.popup || previous.created !== saved.created)) {
      forgetCleanup(tab.id);
      continue;
    }
    if (previous && (previous.restart || !valid(previous.origin))) continue;
    const document = previous ?? {tabId: tab.id, popup: saved.popup, created: saved.created, origin: siteOrigin(tab.url)};
    pendingSiteTabs.set(tab.id, document);
    const current = () => pendingSiteTabs.get(tab.id) === document && (!document.origin || valid(document.origin));
    const eligible = t => current() && t?.windowId === saved.popup && t.status !== "loading" &&
      (saved.incognito == null || t.incognito === saved.incognito) &&
      (!t.url || (valid(siteOrigin(t.url)) && (!document.origin || siteOrigin(t.url) === document.origin)));
    let retryReturn = false;
    try {
      if (!eligible(tab)) continue;
      // Capture the match before disableSite removes both listeners. On a
      // retry, a new receiver supersedes the journal, even at the same URL.
      const ready = await player(tab.id, "ready").catch(() => null);
      if (!current() || (ready && (!valid(ready.customOrigin) || (document.origin && ready.customOrigin !== document.origin) ||
          (previous && previous.instance !== ready.instance)))) continue;
      // The pre-dispatch journal identifies a recipient, not a completed
      // shutdown. Retry that exact instance even if this ready reply was lost.
      if (!document.disabled || ready) {
        document.origin = ready?.customOrigin ?? document.origin;
        document.instance = ready?.instance ?? document.instance;
        // The receiver can disappear before its reply is recorded. On
        // reapproval a live player will report active and skip the restart.
        document.wasActive = ready?.active ?? document.wasActive ?? true;
        if (origins === pendingRevocations && document.origin && !document.persisted) {
          document.persisted = true;
          await chrome.storage.session?.set({[cleanupKey]: [...origins.keys()], [cleanupTabKey(tab.id)]: document}).catch(() => {});
          if (!current()) continue;
        }
        let reply = await disable(tab, document);
        if (!current()) continue;
        document.origin ??= reply;
        if (!valid(document.origin)) continue;
        if (!reply) reply = await disable(tab, document);
        if (!reply) {
          const live = await player(tab.id, "ready").catch(() => null);
          if (!current() || (live && (live.customOrigin !== document.origin || live.instance !== document.instance))) continue;
          if (live) throw new Error("영상 창 기능을 끄지 못했습니다.");
        }
        document.disabled = !!reply;
      }
      const latest = await chrome.tabs.get(tab.id);
      if (eligible(latest)) await restore(latest, saved, true, current);
    } catch (error) {
      if (!current()) continue;
      incomplete = true;
      retryReturn = true;
      await report(tab.id, error).catch(() => {});
    } finally {
      if (!retryReturn && pendingSiteTabs.get(tab.id) === document) forgetCleanup(tab.id);
    }
  }
  return incomplete ? " 일부 영상 창을 복구하지 못했습니다. 해당 창에서 다시 복구하세요." : "";
}
async function rollbackGrant(expected, newlyGranted) {
  if (grantSnapshotPending || newlyGranted !== true || !expected || siteOrigin(expected) !== expected) return;
  const removedAt = recentRevocations.get(expected);
  if (await siteRegistered(expected)) return;
  // A second editor can already have approval but not yet have sent its write.
  if (!await restoreGrantIntents(expected)) return;
  if (chrome.permissions.getAll) {
    const actual = await chrome.permissions.getAll();
    if (!actual?.origins?.includes(expected)) return;
  }
  if (await siteRegistered(expected)) return;
  const state = managedGrants.get(expected);
  if (recentRevocations.get(expected) !== removedAt || state?.removal || state?.approval > 1 ||
      state?.rollback || (state?.pending && !state.tokens.size)) return;
  if (state?.tokens.size) {
    state.rollback = true;
    await chrome.storage.session?.set({[rollbackKey(expected)]: expected}).catch(() => {});
    return;
  }
  await chrome.permissions.remove({origins: [expected]});
}
async function siteStatus(tab, message = "", fromManage = tab.id == null) {
  const origin = siteOrigin(tab.url);
  const host = tab.url ? new URL(tab.url).hostname : "";
  const [saved, scripts, grants, granted] = await Promise.all([
    savedSites(), listRegisteredSites(true),
    fromManage ? Promise.resolve().then(() => chrome.permissions.getAll?.()).catch(() => null) : null,
    origin && chrome.permissions.contains({origins: [origin]})
  ]);
  const enabled = new Set(scripts.map(script => script.origin));
  for (const address of enabled) saved.add(address);
  const registered = enabled.has(origin);
  const result = {ok: true, message, siteCount: saved.size};
  if (fromManage) {
    return {...result, sites: describeSites(saved, enabled),
      grantedOrigins: grants?.origins ?? [], grantsKnown: !!grants?.origins};
  }
  const prompt = pendingPrompts.get(tab.id);
  forgetPrompt(prompt);
  if (prompt && !registered && prompt.expiresAt > Date.now() &&
      prompt.origin === origin && prompt.windowId === tab.windowId) result.prompt = prompt;
  return {...result, origin, host, registered, saved: saved.has(origin), granted: !!granted,
    active: activeTabsCache?.has(tab.id)};
}

async function registerSite(origin) {
  await chrome.scripting.registerContentScripts([{id: siteId(origin), js: filesForOrigin(origin),
    matches: [origin], runAt: "document_start", persistAcrossSessions: true}]);
  registeredCache?.add(origin);
}
async function removeSiteAccess(origin) {
  const access = {origins: [origin]};
  const removed = await chrome.permissions.remove(access);
  if (!await chrome.permissions.contains(access)) return "";
  const grants = (await chrome.permissions.getAll()).origins;
  if (grants.includes(new URL(origin).protocol + "//*/*") || grants.includes("<all_urls>")) {
    return " Chrome에서 모든 사이트 접근은 계속 허용됩니다.";
  }
  if (removed) return " Chrome에서 이 사이트 접근은 계속 허용됩니다.";
  throw new Error("Chrome에서 사이트 접근 권한을 해제하지 못했습니다.");
}
async function dropSite(origin) {
  try {
    const notice = await unregisterSite(origin);
    if (await siteRegistered(origin)) throw new Error("다른 창에서 사이트를 다시 켰습니다.");
    return notice + await removeSiteAccess(origin);
  } catch (error) {
    // A failed revocation must not leave the previous address disabled.
    if (await chrome.permissions.contains({origins: [origin]}) && !await siteRegistered(origin)) {
      await registerSite(origin);
      await applyToOpenTabs(origin);
    }
    throw error;
  }
}
async function applySite(tabId, origin) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (siteOrigin(tab?.url) !== origin) return false;
  try {
    if (await chrome.action.getBadgeText({tabId}) === "!") {
      const title = await chrome.action.getTitle({tabId});
      if (title === unregisteredMessage(origin) || (tab.incognito && title === privatePromptMessage)) await clearError(tabId);
    }
  } catch { /* A badge failure must not undo a registered site. */ }
  const interrupted = pendingSiteTabs.get(tabId);
  const current = () => interrupted?.restart && interrupted.origin === origin &&
    pendingSiteTabs.get(tabId) === interrupted;
  const resuming = current() && tab.windowId === interrupted.popup;
  try {
    const ready = await installPlayer(tabId, origin);
    // A removal can cancel the restart while the document-pinned ready
    // response is in flight. Hand its receiver to cleanup before testing
    // restart eligibility or sending start. Navigation drops the entry.
    if (resuming && pendingSiteTabs.get(tabId) === interrupted && ready.instance) {
      interrupted.instance = ready.instance;
      interrupted.disabled = false;
      if (interrupted.persisted) {
        const journal = {[cleanupTabKey(tabId)]: interrupted};
        if (!interrupted.restart) journal[cleanupKey] = [...pendingRevocations.keys()];
        await chrome.storage.session?.set(journal).catch(() => {});
      }
    }
    if (!ready.active && resuming && current()) {
      const saved = await record(tabId);
      if (saved?.popup === interrupted.popup && saved.created === interrupted.created && current()) {
        await startPlayer(saved, origin, ready.documentId, current);
        if (current() && !(await player(tabId, "ready", ready.documentId, origin)).active) return false;
      }
    }
    if (current()) forgetCleanup(tabId);
    return true;
  } catch { return false; }
}

// Notify other open management tabs after registration. Chrome can grant access
// before the script exists, or the site can already have permission.
const siteChanges = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("frameon-sites") : null;
// BroadcastChannel delivery and permissions.onAdded have no guaranteed order.
// A short grace period also covers a worker woken by onAdded after grantStart.
// One generation per origin. A delayed event can only commit while its
// state object and generation are still current, including across awaits.
const managedGrants = new Map();
// onRemoved can precede grantStart even in a running worker. Keep the
// cutoff independent of the short-lived auto-registration state.
const recentRevocations = new Map();
const grantLifetime = 120000;
let grantSnapshotPending = true;
let permissionEpoch = 0;
const grantTransitions = {
  added(origin) {
    const state = grantState(origin);
    state.generation++;
    state.approval++;
    state.approvalEpoch = permissionEpoch;
    state.addedAt = Date.now();
    state.pending = true;
    resumeInterrupted(origin);
    settleGrant(origin, state);
  },
  cancelAuto(origin, through = permissionEpoch) {
    const state = managedGrants.get(origin);
    if (!state || state.approvalEpoch > through) return;
    state.generation++;
    state.pending = false;
    settleGrant(origin, state);
  },
  async disableUnregistered(origin) {
    if (!await restoreGrantIntents(origin)) return "";
    if (managedGrants.get(origin)?.tokens.size || await siteRegistered(origin)) return "";
    const grants = await chrome.permissions.getAll?.();
    if (!grants?.origins?.includes(origin) || managedGrants.get(origin)?.tokens.size) return "";
    return removeSiteAccess(origin);
  }
};
const grantMessages = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("frameon-grants") : null;
const grantKey = token => "frameon-grant-" + token;
const rollbackKey = origin => "frameon-rollback-" + origin;
const revokedIntentKey = token => "frameon-invalidated-" + token;
const revocationPrefix = "frameon-revoked-at-";
const intentKeys = token => [grantKey(token), revokedIntentKey(token)];
function invalidateIntent(token, origin) {
  // Keep this separate from the consumed intent until the popup acknowledges
  // the write. A renderer that disappears cannot leave a permanent marker.
  const marker = {origin, expiresAt: Date.now() + grantLifetime};
  return chrome.storage.session?.set({[revokedIntentKey(token)]: marker}).then(() => true, () => false);
}
async function restoreGrantIntents(...origins) {
  const saved = chrome.storage.session ? await chrome.storage.session.get(null).catch(() => null) : {};
  if (!saved) return null;
  // Read the cutoffs before the intents, regardless of the snapshot's key order.
  const entries = Object.entries(saved);
  const captured = new Set();
  for (const [name, time] of entries) {
    if (!name.startsWith(revocationPrefix)) continue;
    const origin = name.slice(revocationPrefix.length);
    if (origins.length && !origins.includes(origin)) continue;
    captured.add(origin);
    if (Number.isSafeInteger(time) && time + grantLifetime >= Date.now() && time > (recentRevocations.get(origin) ?? 0)) {
      recentRevocations.set(origin, time);
    }
  }
  for (const [name, intent] of entries) {
    if (name.startsWith("frameon-invalidated-") && !(intent?.expiresAt > Date.now()) &&
        !saved[grantKey(name.slice("frameon-invalidated-".length))]) {
      await chrome.storage.session.remove(name).catch(() => {});
    }
    if (!name.startsWith("frameon-grant-") || !intent?.token || name !== grantKey(intent.token)) continue;
    if (origins.length && !origins.includes(intent.origin)) continue;
    if (intent.expiresAt <= Date.now()) {
      await chrome.storage.session.remove(intentKeys(intent.token)).catch(() => {});
      onPermissionsAdded({origins: [intent.origin]});
    } else {
      const removedAt = recentRevocations.get(intent.origin);
      const invalidated = removedAt != null && (intent.startedAt ?? 0) <= removedAt;
      const marker = saved[revokedIntentKey(intent.token)];
      if (invalidated || (marker?.origin ?? marker) === intent.origin) {
        const state = grantState(intent.origin);
        state.removal ||= 1;
        state.pending = true;
        if (invalidated && !marker && !await invalidateIntent(intent.token, intent.origin)) {
          captured.delete(intent.origin);
        }
      }
      onGrantMessage({data: {...intent, type: "grantStart"}});
    }
  }
  if (!origins.length) {
    if (grantSnapshotPending && Array.isArray(saved[cleanupKey])) {
      for (const origin of saved[cleanupKey]) {
        if (origin && siteOrigin(origin) === origin) pendingRevocations.set(origin, permissionEpoch);
      }
    }
    if (changedBeforeCleanup) {
      for (const [name, entry] of entries) {
        if (!name.startsWith("pending-site-tab-")) continue;
        const id = entry?.tabId;
        if (Number.isInteger(id) && name === cleanupTabKey(id) && !changedBeforeCleanup.has(id) &&
            Number.isInteger(entry.popup) && (pendingRevocations.has(entry.origin) ||
              (entry.restart && entry.origin && siteOrigin(entry.origin) === entry.origin))) {
          // A worker can stop after handoff but before the grant is applied.
          // Check the current permission again before choosing the direction.
          pendingRevocations.set(entry.origin, permissionEpoch);
          pendingSiteTabs.set(id, {...entry, restart: false});
        } else chrome.storage.session.remove(name).catch(() => {});
      }
      changedBeforeCleanup = null;
      if (pendingRevocations.size) retryRevocations = true;
    }
    for (const [name, origin] of entries) {
      if (!name.startsWith("frameon-rollback-") || !origin || siteOrigin(origin) !== origin || name !== rollbackKey(origin)) continue;
      if (grantSnapshotPending && recentRevocations.has(origin)) {
        chrome.storage.session.remove(name).catch(() => {});
        continue;
      }
      const state = grantState(origin);
      if (!state.removal) state.rollback = true;
      settleGrant(origin, state);
    }
    grantSnapshotPending = false;
  }
  // Keep the cutoff until every affected token has its own durable marker.
  // A newer removal may have arrived while those writes were pending.
  const consumed = [...captured].filter(origin => !(recentRevocations.get(origin) > saved[revocationPrefix + origin]));
  if (consumed.length) await chrome.storage.session.remove(consumed.map(origin => revocationPrefix + origin)).catch(() => {});
  return saved;
}
function grantState(origin) {
  if (!managedGrants.has(origin)) managedGrants.set(origin, {tokens: new Map(), pending: false, generation: 0, removal: 0, approval: 0});
  return managedGrants.get(origin);
}
function settleGrant(origin, state) {
  clearTimeout(state.timer);
  state.timer = null;
  if (state.tokens.size) return;
  if (state.rollback) {
    // Serialized behind the last writer. A committed script always wins.
    enqueue(async () => {
      if (managedGrants.get(origin) !== state || state.tokens.size) return;
      managedGrants.delete(origin);
      await chrome.storage.session?.remove(rollbackKey(origin)).catch(() => {});
      await rollbackGrant(origin, true);
    });
    return;
  }
  if (!state.pending) {
    managedGrants.delete(origin);
    return;
  }
  const generation = state.generation;
  const timer = state.timer = setTimeout(() => enqueue(async () => {
    const valid = () => state.generation === generation && managedGrants.get(origin) === state &&
      state.timer === timer && state.pending && !state.tokens.size;
    if (!valid()) return;
    try { await acceptGrant(origin, null, valid); }
    finally { if (valid()) managedGrants.delete(origin); }
  }), 500);
}
function onGrantMessage({data}) {
  const {type, origin, token} = data || {};
  if (!token || !origin || siteOrigin(origin) !== origin) return;
  if (type === "grantStart") {
    const state = grantState(origin);
    if (state.tokens.has(token)) return;
    // Bound abandoned transactions even if a renderer dies without pagehide.
    const remaining = data.expiresAt ? Math.max(0, data.expiresAt - Date.now()) : grantLifetime;
    const timeout = setTimeout(() => onGrantMessage({data: {type: "grantAbort", origin, token}}), remaining);
    state.tokens.set(token, timeout);
    settleGrant(origin, state);
  } else if (type === "deferRollback") {
    const state = grantState(origin);
    state.rollback = true;
    settleGrant(origin, state);
  } else if (type === "grantEnd" || type === "grantAbort") {
    chrome.storage.session?.remove(intentKeys(token)).catch(() => {});
    // A missed grantStart warrants checking for an orphaned approval, but
    // grantAbort alone is not a grant and cannot cancel a pending return.
    const state = type === "grantAbort" ? grantState(origin) : managedGrants.get(origin);
    if (type !== "grantAbort" && !state?.tokens.has(token)) return;
    clearTimeout(state.tokens.get(token));
    state.tokens.delete(token);
    if (type === "grantAbort" || data.approved) state.pending = true;
    settleGrant(origin, state);
  }
}
if (grantMessages) grantMessages.onmessage = onGrantMessage;

function onPermissionsAdded({origins = []}) {
  permissionEpoch++;
  for (const origin of origins) {
    if (!origin || siteOrigin(origin) !== origin) continue;
    grantTransitions.added(origin);
  }
}
chrome.permissions.onAdded?.addListener(onPermissionsAdded);

async function applyToOpenTabs(origin, restartOnly = false) {
  const tabs = restartOnly ? [] : await chrome.tabs.query({url: origin}).catch(() => []);
  const ids = new Set(tabs.map(tab => tab.id));
  // A transient query failure must not strand a known disabled popup.
  // applySite checks its current URL, window and document before starting.
  for (const [id, entry] of pendingSiteTabs) {
    if (entry.restart && entry.origin === origin) ids.add(id);
  }
  const applied = await Promise.all(Array.from(ids, id => applySite(id, origin)));
  return !applied.includes(false);
}

async function acceptGrant(origin, batch, valid) {
  if (!origin || siteOrigin(origin) !== origin || !valid()) return;
  if (!batch && !await restoreGrantIntents(origin)) return;
  if (!valid()) return;
  let changed = false;
  try {
    const saved = batch?.saved ?? await savedSites();
    const id = siteId(origin);
    const fresh = batch?.epoch === permissionEpoch;
    const script = fresh ? batch.index.get(id) : (await chrome.scripting.getRegisteredContentScripts({ids: [id]}))[0];
    // A broad grant alone never turns an OFF site back on.
    if (!(fresh ? batch.origins.has(origin) : (await chrome.permissions.getAll()).origins?.includes(origin)) || !valid()) return;
    if (!saved.has(origin)) {
      saved.add(origin);
      if (!batch) await saveSites(saved);
      changed = true;
    }
    if (!valid()) return;
    if (script) {
      const js = filesForOrigin(origin);
      if (script.js?.length === js.length && js.every((file, i) => file === script.js[i])) {
        await applyToOpenTabs(origin, true);
        return;
      }
      if (batch && (!await chrome.permissions.contains({origins: [origin]}) || !valid())) return;
      await chrome.scripting.updateContentScripts([{id, js}]);
      await disableOpenTabs(origin);
    } else {
      if (batch && (!await chrome.permissions.contains({origins: [origin]}) || !valid())) return;
      await registerSite(origin);
    }
    changed = true;
    await applyToOpenTabs(origin);
  } catch (error) {
    // Chrome owns this grant. A registration failure must not revoke it.
    console.warn("사이트 권한을 등록에 반영하지 못했습니다.", origin, error.message);
  } finally {
    if (changed && !batch) siteChanges?.postMessage("changed");
  }
}

async function reconcileRevocations() {
  retryRevocations = false;
  try { await removeRevokedSites(); }
  catch {
    // An unavailable snapshot is not proof that every site is already OFF.
    retryRevocations = true;
  }
}
async function removeRevokedSites(batch) {
  const epoch = permissionEpoch;
  // Retry a transient read now, since this may be the worker's only event.
  const registered = batch?.registered ?? await listRegisteredSites(true).catch(() => listRegisteredSites(true));
  if (!registered.length && !pendingRevocations.size) return;
  // Once a script is gone, another registration snapshot cannot tell us
  // which open documents still need cleanup. Retain the outstanding origins
  // across queue turns, but never disable a site enabled in the meantime.
  const retrying = pendingRevocations.size > 0;
  for (const [origin, generation] of pendingRevocations) {
    if (generation > epoch) continue;
    if (await chrome.permissions.contains({origins: [origin]}) && pendingRevocations.get(origin) === generation) {
      pendingRevocations.delete(origin);
      // A reapproval may have woken the worker before the journal loaded.
      if (resumeInterrupted(origin) && !managedGrants.has(origin)) {
        const state = grantState(origin);
        state.pending = true;
        settleGrant(origin, state);
      }
    }
  }
  const saved = batch?.saved ?? await savedSites().catch(() => null);
  for (const {origin} of registered) {
    try {
      if (batch?.epoch === permissionEpoch && batch.origins.has(origin)) continue;
      if (await chrome.permissions.contains({origins: [origin]})) continue;
      saved?.add(origin);
      await unregisterSite(origin, epoch);
      grantTransitions.cancelAuto(origin, epoch);
      if (managedGrants.get(origin)?.approvalEpoch > epoch && pendingRevocations.get(origin) <= epoch) {
        pendingRevocations.delete(origin);
      }
    } catch (error) {
      retryRevocations = true;
      console.warn("사이트 권한 해제를 반영하지 못했습니다.", origin, error.message);
    }
  }
  if (!pendingRevocations.size && !retrying) return;
  try {
    if (!await disableMatchingTabs(pendingRevocations, {}, epoch)) {
      for (const [origin, generation] of pendingRevocations) {
        if (generation <= epoch) pendingRevocations.delete(origin);
      }
    }
  } finally {
    for (const [id, entry] of pendingSiteTabs) {
      if (!entry.restart && !pendingRevocations.has(entry.origin)) forgetCleanup(id);
    }
    if (pendingRevocations.size) {
      retryRevocations = true;
      // Save the unfinished returns together with their origins. This also
      // retries a transient session write failure before disableSite.
      const pending = {[cleanupKey]: [...pendingRevocations.keys()]};
      for (const [id, entry] of pendingSiteTabs) {
        if (entry.restart) continue;
        entry.persisted = true;
        pending[cleanupTabKey(id)] = entry;
      }
      await chrome.storage.session?.set(pending).catch(() => {});
    } else await chrome.storage.session?.remove(cleanupKey).catch(() => {});
    if (!batch && saved) await saveSites(saved);
    if (!batch) siteChanges?.postMessage("changed");
  }
}
async function syncGrantedSites() {
  // One snapshot per sync, including abandoned intents from a previous worker.
  if (!await restoreGrantIntents()) return;
  const index = new Map(), epoch = permissionEpoch;
  const [registered, saved, grants] = await Promise.all([
    listRegisteredSites(true, index), savedSites(), chrome.permissions.getAll?.()
  ]);
  for (const {origin} of registered) saved.add(origin);
  const batch = {registered, saved, index, epoch, origins: new Set(grants?.origins)};
  try {
    await removeRevokedSites(batch);
    const required = new Set(chrome.runtime.getManifest().host_permissions);
    for (const origin of batch.origins) {
      if (!saved.has(origin) && required.has(origin)) continue;
      await acceptGrant(origin, batch, () => !managedGrants.has(origin));
    }
  } finally {
    await saveSites(saved);
    siteChanges?.postMessage("changed");
  }
}

// Commit a new registration before removing a previous one. Undo only work
// done here: a concurrent registration or a failed injection must survive.
async function enableSite(origin, saved, oldOrigin) {
  if (!await chrome.permissions.contains({origins: [origin]})) throw new Error("이 사이트의 접근 권한이 필요합니다.");
  const registered = await siteRegistered(origin);
  if (!registered) await registerSite(origin);
  try {
    const next = new Set(saved).add(origin);
    if (oldOrigin) next.delete(oldOrigin);
    await saveSites(next);
    if (oldOrigin) {
      const notice = await dropSite(oldOrigin);
      grantTransitions.cancelAuto(oldOrigin);
      return notice;
    }
  } catch (error) {
    if (!registered) await unregisterSite(origin).catch(() => {});
    if (oldOrigin) await saveSites(saved).catch(() => {});
    throw error;
  }
}

async function editSite({oldOrigin, newOrigin, newlyGranted, enabled}) {
  const origin = normalizeAddress(newOrigin);
  let notice;
  if (origin === oldOrigin) throw new Error("변경된 내용이 없습니다.");
  try {
    const saved = await savedSites();
    if (!oldOrigin || siteOrigin(oldOrigin) !== oldOrigin) throw new Error("수정할 사이트가 더 이상 등록되어 있지 않습니다.");
    const wasEnabled = await siteRegistered(oldOrigin);
    if (!wasEnabled && !saved.has(oldOrigin)) throw new Error("수정할 사이트가 더 이상 등록되어 있지 않습니다.");
    if (enabled !== undefined && wasEnabled !== enabled) throw new Error("사이트 상태가 바뀌었습니다. 다시 시도하세요.");
    if (saved.has(origin) || await siteRegistered(origin)) throw new Error("이미 등록된 사이트입니다.");
    if (!wasEnabled) {
      if (managedGrants.has(origin) || (await chrome.permissions.getAll?.())?.origins?.includes(origin)) {
        throw new Error("등록이 진행 중인 사이트입니다.");
      }
      saved.delete(oldOrigin);
      await saveSites(saved.add(origin));
      return "사이트 주소를 수정했습니다. 꺼짐 상태를 유지합니다.";
    }
    notice = await enableSite(origin, saved.add(oldOrigin), oldOrigin);
  } catch (error) {
    await rollbackGrant(origin, newlyGranted).catch(() => {});
    throw error;
  }
  const message = await applyToOpenTabs(origin) ? "사이트를 수정했습니다." : "사이트를 수정했습니다. 페이지를 새로고침하면 적용됩니다.";
  return message + notice;
}

async function addSite({action, origin, tabId, fromManage, newlyGranted}) {
  const expected = normalizeAddress(origin);
  try {
    if (!fromManage && siteOrigin((await chrome.tabs.get(tabId)).url) !== expected) {
      throw new Error("탭 주소가 바뀌었습니다. 확장 메뉴를 다시 여세요.");
    }
    const saved = await savedSites();
    if (action === "setSiteEnabled") {
      if (!saved.has(expected) && !await siteRegistered(expected)) throw new Error("이미 삭제된 사이트입니다.");
    } else if (fromManage && (saved.has(expected) || await siteRegistered(expected))) {
      throw new Error("이미 등록된 사이트입니다.");
    }
    await enableSite(expected, saved);
  } catch (error) {
    await rollbackGrant(expected, newlyGranted).catch(() => {});
    throw error;
  }
  const message = action === "setSiteEnabled" ? "사이트를 켰습니다." : "사이트를 등록했습니다.";
  if (!await applyToOpenTabs(expected)) return message + " 페이지를 새로고침하면 적용됩니다.";
  if (fromManage) return message;
  const commands = await chrome.commands.getAll().catch(() => []);
  const shortcut = commands.find(command => command.name === "toggle")?.shortcut;
  return message + (shortcut ? " '영상 창 열기' 버튼이나 단축키(" + shortcut + ")로 영상 창을 여세요."
    : " 확장 메뉴의 '영상 창 열기'를 사용하세요.");
}

async function disableSite({action, origin, tabId, fromList, fromManage}) {
  if (!origin || siteOrigin(origin) !== origin) throw new Error("등록할 수 없는 주소입니다.");
  if (!fromManage && !fromList && siteOrigin((await chrome.tabs.get(tabId)).url) !== origin) {
    throw new Error("탭 주소가 바뀌었습니다. 확장 메뉴를 다시 여세요.");
  }
  const saved = await savedSites();
  const registered = await siteRegistered(origin);
  if (!saved.has(origin) && !registered) throw new Error("이미 삭제된 사이트입니다.");
  if (action === "removeSite") {
    let notice = "";
    saved.delete(origin);
    await saveSites(saved);
    try {
      if (registered) notice = await dropSite(origin);
      else notice = await grantTransitions.disableUnregistered(origin);
      grantTransitions.cancelAuto(origin);
    } catch (error) {
      await saveSites(saved.add(origin));
      throw error;
    }
    return "사이트를 삭제했습니다." + notice;
  }
  if (!saved.has(origin)) await saveSites(saved.add(origin));
  const notice = registered ? await dropSite(origin) : await grantTransitions.disableUnregistered(origin);
  grantTransitions.cancelAuto(origin);
  return notice ? "영상 창 기능을 껐습니다." + notice : "사이트를 껐습니다.";
}
async function manageSite(msg, incognito = false) {
  const {action, tabId, fromManage} = msg;
  if ((action === "editSite" && msg.enabled !== false) || action === "addSite" || (action === "setSiteEnabled" && msg.enabled) || action === "grantFailed") {
    // The explicit transaction now owns registration and any rollback.
    const target = action === "editSite" ? msg.newOrigin : msg.origin;
    // Reconcile the intent before consuming its token. If storage is still
    // unavailable we cannot prove this transaction owns the current grant.
    const token = msg.grantToken;
    const session = grantSnapshotPending ? await restoreGrantIntents() : token ? await restoreGrantIntents(target) : {};
    const marker = session?.[revokedIntentKey(token)];
    // A claim is single-use. Consume only the intent on the first write;
    // a retry can arrive in a different worker before grantEnd.
    if (token) {
      const keys = action === "grantFailed" ? intentKeys(token) : grantKey(token);
      await chrome.storage.session?.remove(keys).catch(() => {});
    }
    const removedAt = recentRevocations.get(target);
    let state = managedGrants.get(target);
    if (!session || !token || !state?.tokens.has(token) ||
        (marker?.origin ?? marker) === target || (removedAt != null && (msg.grantStartedAt ?? 0) <= removedAt)) {
      // A claim with no corresponding start must never cancel the independent
      // approval. Its onAdded may have been lost with the previous worker.
      if (token && target && siteOrigin(target) === target && !state?.pending) {
        state = grantState(target);
        state.pending = true;
      }
      msg = {...msg, newlyGranted: false};
    }
    if (state) {
      // The intent cannot own a grant observed before the click.
      if (state.removal || state.approval > 1 ||
          (state.addedAt && msg.grantStartedAt && state.addedAt < msg.grantStartedAt)) {
        msg = {...msg, newlyGranted: false};
      }
      if (state.tokens.has(msg.grantToken)) {
        clearTimeout(state.tokens.get(msg.grantToken));
        state.tokens.delete(msg.grantToken);
      }
      // Preserve an independent Chrome approval if the explicit write fails.
      if (state.pending && !msg.newlyGranted) settleGrant(target, state);
      else grantTransitions.cancelAuto(target);
    }
    if (action === "grantFailed") {
      await rollbackGrant(target, msg.newlyGranted);
      return {ok: true};
    }
  }
  let message;
  if (action === "editSite") message = await editSite(msg);
  else if (action === "addSite" || (action === "setSiteEnabled" && msg.enabled === true)) message = await addSite(msg);
  else if (action === "removeSite" || (action === "setSiteEnabled" && msg.enabled === false)) message = await disableSite(msg);
  if (message) siteChanges?.postMessage("changed");
  const tab = fromManage ? {incognito} : await chrome.tabs.get(tabId).catch(() => null);
  if (!tab && action === "siteStatus") throw new Error("대상 탭이 닫혔습니다.");
  const result = await siteStatus(tab || {id: tabId, incognito}, message, !!fromManage);
  if (action === "removeSite" || action === "setSiteEnabled") {
    Object.assign(result, await windowStatus(tab || {incognito}));
    // The host's next state event may lag behind removal of the last window.
    if (!result.openCount && result.borderless) {
      disconnectHost();
      result.borderless = false;
    }
  }
  return result;
}
function onPermissionsRemoved({origins = []} = {}) {
  permissionEpoch++;
  for (const entry of pendingSiteTabs.values()) {
    if (!entry.restart || !origins.includes(entry.origin)) continue;
    // Keep the document identity until a pending injection reports its
    // receiver. The flag alone cancels start and the final forgetCleanup.
    entry.restart = false;
    pendingRevocations.set(entry.origin, permissionEpoch);
  }
  const removedAt = Date.now();
  // grantStart may still be in transit. Record the cutoff without depending
  // on a successful read or on this worker surviving to see the token.
  const saveCutoffs = () => chrome.storage.session?.set(Object.fromEntries(
    origins.map(origin => [revocationPrefix + origin, recentRevocations.get(origin)])));
  // No live popup intent predates its two-minute lease.
  for (const [origin, time] of recentRevocations) {
    if (time + grantLifetime < removedAt) recentRevocations.delete(origin);
  }
  for (const origin of origins) {
    recentRevocations.set(origin, removedAt);
    const state = managedGrants.get(origin);
    if (!state) continue;
    state.removal++;
    for (const token of state.tokens.keys()) {
      invalidateIntent(token, origin);
    }
    state.rollback = false;
    chrome.storage.session?.remove(rollbackKey(origin)).catch(() => {});
    grantTransitions.cancelAuto(origin);
  }
  // Retry with the newest timestamps, including any intervening removal.
  const recorded = origins.length && saveCutoffs()?.catch(saveCutoffs).catch(() => {});
  // Persist invalidation for intents saved before their broadcast arrived.
  // A cold worker already does this during its initial session snapshot.
  const capture = !grantSnapshotPending && origins.length;
  return enqueue(async () => {
    await recorded;
    if (capture) await restoreGrantIntents(...origins);
    await reconcileRevocations();
  });
}
chrome.permissions.onRemoved.addListener(onPermissionsRemoved);

enqueue(async () => {
  // Retry a failed session snapshot before releasing the cold-start event log.
  const session = await restoreGrantIntents() || await restoreGrantIntents();
  accessTab = session?.accessTab ?? null;
  // A direct helperStatus request can complete while storage is being read.
  if (!helperInfo.checkedAt && session?.helperInfo) helperInfo = session.helperInfo;
  if (helperAvailable === null && (!helperInfo.reason || helperInfo.reason === "missing") && typeof session?.helperAvailable === "boolean") {
    helperAvailable = session.helperAvailable;
  }
  if (!chrome.runtime.connectNative) setHelperAvailable(false);
  await listRegisteredSites();
  for (const incognito of [false, true]) {
    const undo = session?.[modeKey("layout-undo", incognito)];
    if (Array.isArray(undo)) layoutUndo.set(incognito, undo);
  }
  if (windowRecords.get) await reconcilePopups();
  if (pendingRevocations.size) await reconcileRevocations();
});

chrome.runtime.onInstalled.addListener(() => enqueue(async () => {
  await syncGrantedSites();
  const entries = Object.entries(await windowRecords.get(null)).filter(([name]) => name.startsWith("window-tab-"));
  if (!entries.length) return;
  const popups = await chrome.windows.getAll({windowTypes: ["popup"], populate: true});
  for (const [name, saved] of entries) {
    const exists = popups.some(win => win.id === saved.popup && win.tabs.some(tab => tab.id === saved.tabId));
    if (!exists) {
      await windowRecords.remove(name);
      activeTabsCache?.delete(saved.tabId);
    }
    else await chrome.tabs.reload(saved.tabId).catch(() => {});
  }
}));
chrome.runtime.onStartup.addListener(() => enqueue(async () => {
  // Chrome IDs only identify windows and tabs within one browser session.
  const keys = Object.keys(await windowRecords.get(null)).filter(name => name.startsWith("window-tab-"));
  if (keys.length) await windowRecords.remove(keys);
  activeTabsCache = new Set();
  retryReconcile = false;
  popupWindows.clear();
  await syncGrantedSites();
}));
