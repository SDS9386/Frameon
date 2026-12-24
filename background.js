const windowRecords = chrome.storage.local;
const key = id => "window-tab-" + id;
// The queue owns durable records. Event handlers only capture synchronous
// moves or invalidate a pending native apply before the next await.
const opening = new Map();
const popupWindows = new Map();
const replacing = new Set();
const restoring = new Set();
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
    activeTabsCache?.delete(id);
    for (const [win, entry] of popupWindows) if (entry.tabId === id) popupWindows.delete(win);
  },
  async reconcile(records) {
    activeTabsCache = new Set();
    const saved = Object.entries(records).filter(([name, item]) =>
      Number.isInteger(item?.tabId) && name === key(item.tabId)).map(([, item]) => item);
    if (!saved.length) return;
    const windows = await chrome.windows?.getAll?.({windowTypes: ["popup"], populate: true});
    if (!windows) return;
    const live = new Map(windows.map(w => [w.id, w]));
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
      if (!ready.active || (await chrome.tabs.get(item.tabId)).windowId !== win.id) return;
      await player(item.tabId, "unmark").catch(() => {});
      if (!fullscreen && "preFullscreenState" in item) {
        delete item.preFullscreenState;
        await windowRecords.set({[key(item.tabId)]: item});
      }
      await player(item.tabId, "config", undefined, undefined, undefined, fullscreen, undefined,
        borderlessFor(win.incognito), helperForPlayer(win.incognito), records["suspend-background"] !== false);
    }));
  }
};
let pending = Promise.resolve();
// Only hints for the synchronous shortcut path. The queue checks Chrome's state again.
let registeredCache = null;
let activeTabsCache = null;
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
  const result = pending.then(task);
  pending = result.catch(() => {});
  return result;
}
async function record(id) {
  return (await windowRecords.get(key(id)))[key(id)];
}
async function forgetRecord(id) {
  return popupStore.close(id);
}
function popupRecords() {
  return windowRecords.get(activeTabsCache ? Array.from(activeTabsCache, key) : null);
}
async function floatingFrom(windowId) {
  return Object.values(await popupRecords()).filter(saved => saved?.origin === windowId);
}
async function player(tabId, method, documentId, expectedOrigin, hideHint, fullscreen, token, borderless, helper, suspend) {
  const target = documentId ? {documentId} : {frameId: 0};
  const message = {action: "player", method};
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
async function startPlayer(saved, origin, documentId) {
  if ((await chrome.tabs.get(saved.tabId)).windowId !== saved.popup) return;
  const [win, settings] = await Promise.all([chrome.windows.get(saved.popup),
    chrome.storage.local.get(["hide-top-hint", "suspend-background"])]);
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
    return await player(tabId, "ready", frame.documentId, origin);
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

async function returnToWindow(id, windowId, saved) {
  const tabs = await chrome.tabs.query({windowId});
  if ((await chrome.tabs.get(id)).windowId !== saved.popup) throw new Error("탭이 다른 창으로 이동했습니다.");
  let index = originalIndex(tabs, saved);
  const groupId = saved.groupId ?? -1;
  if (groupId !== -1 && tabs.some(t => t.groupId === groupId)) {
    // Chrome rejects ungrouped insertions in the middle of a group.
    await chrome.tabs.move(id, {windowId, index: -1});
    if ((await chrome.tabs.get(id)).windowId !== windowId) throw new Error("탭이 다른 창으로 이동했습니다.");
    const joined = await chrome.tabs.group({groupId, tabIds: [id]}).then(() => true, () => false);
    if (joined) {
      const members = (await chrome.tabs.query({windowId})).filter(t => t.groupId === groupId);
      const current = await chrome.tabs.get(id);
      if (current.windowId !== windowId || current.groupId !== groupId) throw new Error("탭이 다른 위치로 이동했습니다.");
      if (members.length) {
        index = Math.max(members[0].index, Math.min(index, members.at(-1).index));
        // The tab is already back in its group even if the group moved again.
        await chrome.tabs.move(id, {index}).catch(() => {});
        return;
      }
    }
    if ((await chrome.tabs.get(id)).windowId !== windowId) throw new Error("탭이 다른 창으로 이동했습니다.");
  }
  index = outsideGroup(tabs, index);
  try {
    await chrome.tabs.move(id, {windowId, index});
    return index;
  } catch {
    // Group boundaries may have changed between the query and the move.
    if ((await chrome.tabs.get(id)).windowId !== saved.popup) throw new Error("탭이 다른 창으로 이동했습니다.");
    await chrome.tabs.move(id, {windowId, index: -1});
  }
}

async function finishPlayer(id, alreadyStopped = false) {
  const cleaned = alreadyStopped || await player(id, "stop").then(() => true, () => false);
  await forgetRecord(id);
  return cleaned;
}
async function restore(tab, saved, alreadyStopped = false) {
  if (restoring.has(tab.id)) return;
  restoring.add(tab.id);
  try { return await restoreTab(tab, saved, alreadyStopped); }
  finally { restoring.delete(tab.id); }
}
async function restoreTab(tab, saved, alreadyStopped) {
  if (tab.windowId !== saved.popup) return finishPlayer(tab.id, alreadyStopped);
  const origin = saved.origin == null ? null : await chrome.windows.get(saved.origin).catch(() => null);
  let destination;
  let restoreIndex;
  if (origin?.type === "normal") {
    try {
      restoreIndex = await returnToWindow(tab.id, origin.id, saved);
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
    const win = await chrome.windows.create({tabId: tab.id, type: "normal", focused: true, incognito: tab.incognito});
    destination = win.id;
  }
  const cleaned = await finishPlayer(tab.id, alreadyStopped);
  if ((await chrome.tabs.get(tab.id)).windowId !== destination) return;
  const restored = await chrome.tabs.update(tab.id, {active: true, pinned: saved.pinned});
  // Pinning after a cross-window move may place the tab at the end of the
  // pinned group. Reorder within that group once Chrome has applied the pin.
  if (saved.pinned && restoreIndex !== undefined && restored.index !== restoreIndex) {
    await chrome.tabs.move(tab.id, {index: restoreIndex});
  }
  await chrome.windows.update(destination, {focused: true});
  // A newly committed document may still be loading without a content script.
  if (!cleaned && tab.status !== "loading" && restored.status !== "loading") await chrome.tabs.reload(tab.id);
}
async function openPlayer(tab, expectedOrigin) {
  const win = await chrome.windows.get(tab.windowId);
  if (win.type !== "normal") throw new Error("일반 Chrome 창의 영상 탭에서 실행하세요.");
  const {customOrigin: origin} = await inject(tab.id, expectedOrigin || siteOrigin(tab.url));
  await player(tab.id, "probe", undefined, origin);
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
      settings["suspend-background"] !== false);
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
async function stillOwnWindow(tabId, id, expected) {
  if ((await chrome.tabs.get(tabId)).windowId !== id) return false;
  const current = await chrome.windows.get(id);
  return current.state === "normal" && sameBounds(current, expected);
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
    const placed = await applyBounds(id, bounds, result => { lastWrite = result; });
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
async function applyBounds(id, bounds, onWrite) {
  let placed = await chrome.windows.update(id, bounds);
  onWrite?.(placed);
  // On mixed-DPI Windows desktops, the first cross-display move can scale
  // both dimensions by the previous display's DPI. Size once at the new DPI.
  if (Math.abs(placed.width - bounds.width) > 2 && Math.abs(placed.height - bounds.height) > 2 &&
      Math.abs(placed.width * bounds.height / bounds.width - placed.height) <= 2) {
    placed = await chrome.windows.update(id, bounds);
    onWrite?.(placed);
  }
  return Object.keys(bounds).every(k => Math.abs(placed[k] - bounds[k]) <= 2);
}
async function tile(tab, area, layout) {
  if (!area) {
    try {
      const [frame] = await chrome.scripting.executeScript({target: {tabId: tab.id},
        func: () => ({left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight})});
      area = frame.result;
    } catch { throw new Error("배치할 모니터의 영상 창에서 배치 단축키를 다시 누르세요."); }
  }
  const available = (await openPopups(tab.incognito)).map(({saved}) => saved);
  available.sort((a,b) => Number(b.tabId === tab.id) - Number(a.tabId === tab.id) || a.created - b.created);
  if (!available.length) throw new Error("먼저 방송을 영상 창으로 여세요.");
  const cells = gridCells(area, layout, available.length);
  const selected = available.slice(0, cells.length);
  const placed = new Map();
  for (const [i, saved] of selected.entries()) {
    try {
      const original = await chrome.windows.get(saved.popup);
      const {id, state} = original;
      let normal = original;
      try {
        if (state !== "normal") normal = await chrome.windows.update(id, {state: "normal"});
        if (await applyBounds(id, cells[i])) {
          placed.set(id, saved.tabId);
          if (state === "fullscreen" || "preFullscreenState" in saved) {
            await syncFullscreen(saved, false).catch(() => {});
          }
          continue;
        }
      } catch { /* Placement may fail after normalization. */ }
      const {left, top, width, height} = normal;
      await applyBounds(id, {left, top, width, height}).catch(() => {});
      if (state !== "normal") await chrome.windows.update(id, {state});
    } catch { /* Closing a window must not prevent placement of the others. */ }
  }
  // Chrome can accept a bounds update while a popup is already closing.
  const remaining = await chrome.windows.getAll({windowTypes: ["popup"], populate: true});
  const count = remaining.filter(w => placed.has(w.id) && w.tabs.some(t => t.id === placed.get(w.id))).length;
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

// A slow settings probe must never hold up ordinary tab restoration.
function runNative(task) {
  const result = nativePending.then(task);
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
  borderlessActive = active;
  borderlessIncognito = active ? incognito : null;
  borderlessCount = active ? count : 0;
  // Capture the outgoing session's owner before clearing it. Serialize labels
  // with open/start so a late response cannot overwrite the latest state.
  if (changed && !helperSyncQueued) enqueue(() => syncBorderless(incognito)).catch(() => {});
}
// The host can finish restoring detached HWNDs after the visible split
// ends. Keep this port exclusive until the last retry or a single deadline.
let restoringHost = null;
function waitForHostRestore(result) {
  if (!Number.isInteger(result?.pendingRestore) || result.pendingRestore <= 0 || !nativePort) return false;
  setBorderlessState(false, 0);
  if (!restoringHost) {
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const timer = setTimeout(() => disconnectHost(), 2500);
    restoringHost = {done, timer, finish};
  }
  return true;
}
function endHostSession(result) {
  if (!waitForHostRestore(result)) disconnectHost();
}
function disconnectHost(error = new Error("프레임리스 도우미 연결이 종료되었습니다.")) {
  if (restoringHost) {
    clearTimeout(restoringHost.timer);
    restoringHost.finish();
    restoringHost = null;
  }
  const port = nativePort;
  nativePort = null;
  hostVersion = null;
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
    error.missing = reason ? /native messaging host not found/i.test(reason) : !borderlessActive;
    disconnectHost(error);
  });
  port.onMessage.addListener(result => {
    if (port !== nativePort) return;
    const request = hostRequests.get(result.id);
    if (request) {
      clearTimeout(request.timer);
      hostRequests.delete(result.id);
      if (result.ok) request.resolve(result);
      else {
        const error = new Error(result.message || "프레임리스 분할에 실패했습니다.");
        error.result = result;
        request.reject(error);
      }
    } else if (result.event === "state") {
      if (!result.active) endHostSession(result);
      else if (borderlessActive) setBorderlessState(true, result.count);
    }
  });
  return port;
}
async function sendHost(payload, timeoutMs = 3000) {
  const port = nativePort || connectHost();
  const id = ++nextHostId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => disconnectHost(new Error("프레임리스 도우미가 응답하지 않습니다.")), timeoutMs);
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
    setHelperAvailable(true);
    return result;
  } catch (error) {
    // A timeout or a forbidden extension ID does not prove the host is absent.
    if (error.missing) setHelperAvailable(false);
    throw error;
  }
}
async function checkHost(incognito) {
  if (restoringHost) return {installed: true, version: hostVersion};
  // Never ping (or time out and close) the other mode's live port.
  if (borderlessActive && !borderlessFor(incognito)) return {installed: true, version: hostVersion};
  try {
    const result = await pingHost();
    if (!result.active && result.pendingRestore > 0) waitForHostRestore(result);
    else if (borderlessActive) setBorderlessState(result.active === true, result.count);
    return {installed: true, version: result.version};
  } catch (error) {
    if (error.missing) return {installed: false, version: null};
    const reason = /forbidden/i.test(error.message)
      ? "도우미가 이 확장 ID를 허용하지 않습니다. 설치 파일을 다시 실행하세요." : error.message;
    return {installed: null, version: null, error: reason};
  } finally {
    if (!borderlessActive && !restoringHost && nativePort) disconnectHost();
  }
}
async function probeHelper(incognito = false) {
  helperProbe ??= runNative(() => checkHost(incognito)).finally(() => { helperProbe = null; });
  const result = await helperProbe;
  const active = borderlessFor(incognito);
  return {...result, active, count: active ? borderlessCount : 0, extensionId: chrome.runtime.id};
}
async function openPopups(incognito) {
  if (!chrome.windows?.getAll || activeTabsCache?.size === 0) return [];
  const [records, windows] = await Promise.all([
    popupRecords(), chrome.windows.getAll({windowTypes: ["popup"], populate: true})
  ]);
  const available = [];
  for (const [name, saved] of Object.entries(records)) {
    if (!name.startsWith("window-tab-") || name !== key(saved?.tabId)) continue;
    const win = windows.find(w => w.id === saved.popup && (incognito === undefined || w.incognito === incognito) &&
      w.tabs?.some(t => t.id === saved.tabId));
    if (win) available.push({saved, win});
  }
  return available.sort((a, b) => a.saved.created - b.saved.created);
}
async function restoreSplitWindows(targets) {
  for (const target of [...targets].reverse()) {
    await restoreSplitWindow(target).catch(() => {});
  }
}
async function restoreSplitWindow({saved, win, origState, origPreFullscreen}) {
  if (origState === "normal" && origPreFullscreen === undefined) return;
  const tab = await chrome.tabs.get(saved.tabId);
  if (tab.windowId !== win.id) return;
  const current = await chrome.windows.get(win.id);
  // Never undo a manual state change made while the native request was pending.
  if (current.state !== "normal" && current.state !== origState) return;
  if (current.state !== origState) await chrome.windows.update(win.id, {state: origState});
  if (origPreFullscreen !== undefined) {
    saved.preFullscreenState = origPreFullscreen;
    await windowRecords.set({[key(tab.id)]: saved});
  }
  await syncFullscreen(saved, origState === "fullscreen");
}
async function toggleBorderless(tab, requireHelper = false, expectedBorderless) {
  const incognito = tab?.incognito ?? false;
  if (restoringHost) await restoringHost.done;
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
    catch {
      if (requireHelper) throw new Error("배포 폴더에서 보더리스 도우미 설치.bat를 실행하세요.");
      return null; // The helper may be missing or not authorized for this extension ID.
    }
    if (!ping.active && waitForHostRestore(ping)) {
      throw new Error("프레임리스 창을 복구하고 있습니다. 잠시 후 다시 시도하세요.");
    }
    for (const target of targets) {
      const {saved, win} = target;
      if (applyingTabs.size !== targets.length) throw addressChanged();
      if (win.state !== "normal") await chrome.windows.update(win.id, {state: "normal"});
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
    const result = await sendHost({type: "apply", coverTaskbar, tokens});
    applied = result.active === true;
    if (!nativePort || !applied || result.count !== tokens.length || applyingTabs.size !== targets.length) {
      throw new Error("모든 영상 창을 배치할 수 없습니다.");
    }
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
      await restoreSplitWindows(changed);
    }
  }
}

async function windowStatus(tab) {
  const incognito = tab?.incognito ?? false;
  const popups = await openPopups(incognito);
  const current = popups.find(({saved}) => saved.tabId === tab?.id);
  return {active: !!current, fullscreen: current?.win.state === "fullscreen",
    openCount: popups.length, borderless: borderlessFor(incognito)};
}
async function perform(action, tabId, area, layout, expectedOrigin, fromEscape = false, expectedBorderless, mode) {
  if (action === "helperStatus") return probeHelper(tabId != null && (await chrome.tabs.get(tabId)).incognito);
  const tab = tabId == null && action === "tile" && borderlessFor(false) ? null : await chrome.tabs.get(tabId);
  const saved = tab && action !== "status" && action !== "tile" && await record(tabId);
  const inPopup = saved && tab.windowId === saved.popup;
  let message = "";
  if (action === "toggle" || action === "restore") {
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
    if (mode === "grid") {
      if (borderlessActive) throw new Error("먼저 프레임리스 분할을 해제하세요.");
      if (restoringHost) await restoringHost.done;
      message = await tile(tab);
    } else if (mode === "borderless") {
      message = await runNative(() => toggleBorderless(tab, true, expectedBorderless));
    } else {
      const native = !area && !layout
        ? await runNative(() => toggleBorderless(tab, false, expectedBorderless)) : null;
      message = native ?? await tile(tab, area, layout);
    }
  } else if (action === "status") {
    message = (await chrome.action.getBadgeText({tabId})) === "!" ? await chrome.action.getTitle({tabId}) : "";
  } else throw new Error("알 수 없는 작업입니다.");
  if (action !== "status" && tab) await clearError(tabId);
  return {ok: true, message, ...await windowStatus(tab)};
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
    return address === url || (siteAccess ? !address && tab.id === accessTab?.id : address === options);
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
  if (contentTab && (sender.frameId !== 0 || !["restore", "fitAspect", "toggleFullscreen", "tile"].includes(msg.action))) return;
  if (msg.action === "helperStatus") {
    probeHelper(sender.tab?.incognito === true).then(respond, error => respond({installed: null, error: error.message}));
    return true;
  }
  if (["siteStatus", "addSite", "removeSite", "editSite", "setSiteEnabled", "grantFailed"].includes(msg.action)) {
    enqueue(() => manageSite(msg, sender.tab?.incognito)).then(respond, error => respond({ok: false, message: error.message}));
    return true;
  }
  enqueue(async () => {
    if (contentTab) {
      const expected = msg.action === "tile" && typeof msg.expectedBorderless === "boolean"
        ? msg.expectedBorderless : undefined;
      return perform(msg.action, contentTab.id, undefined, undefined, undefined, msg.fromEscape === true, expected);
    }
    if (msg.action === "openManage") return openManage();
    if (msg.action === "openChromeSiteAccess") return openManage(true);
    const id = msg.tabId;
    if (msg.action === "toggle" && msg.origin) {
      if (siteOrigin((await chrome.tabs.get(id)).url) !== msg.origin) throw new Error("탭 주소가 바뀌었습니다.");
      if (await record(id)) return perform("status", id);
    }
    return perform(msg.action, id, msg.area, msg.layout, msg.origin, false, msg.expectedBorderless, msg.mode);
  })
    .then(respond, error => respond({ok: false, message: error.message}));
  return true;
});
async function report(tabId, error) {
  try {
    await chrome.action.setBadgeText({tabId, text: "!"});
    await chrome.action.setTitle({tabId, title: error.message});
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
  if (changes["borderless-cover-taskbar"]) {
    const coverTaskbar = changes["borderless-cover-taskbar"].newValue !== false;
    runNative(async () => {
      if (!borderlessActive) return;
      const incognito = borderlessIncognito;
      try {
        const result = await sendHost({type: "setCoverTaskbar", coverTaskbar});
        if (!result.active) endHostSession(result);
        else if (nativePort) setBorderlessState(true, result.count);
      } catch (error) {
        endHostSession(error.result);
        siteChanges?.postMessage({type: "coverError", incognito, message: error.message});
      }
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
  if (promptWindowId === id) promptWindowId = null;
  for (const item of pendingPrompts.values()) if (item.windowId === id) forgetPrompt(item);
});
chrome.tabs.onReplaced?.addListener((id, oldId) => {
  applyingTabs?.delete(oldId);
  replacing.add(oldId);
  const prompt = pendingPrompts.get(oldId);
  pendingPrompts.delete(oldId);
  return enqueue(() => replaceTab(id, oldId, prompt))
    .catch(error => report(id, error)).finally(() => replacing.delete(oldId));
});
async function replaceTab(id, oldId, prompt) {
  if (accessTab?.id === oldId) await rememberAccessTab(null);
  const tab = await chrome.tabs.get(id).catch(() => null);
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
  try {
    const ready = await inject(id, siteOrigin(tab.url));
    if (!ready.active) await startPlayer(saved, ready.customOrigin);
  } catch (error) {
    // A replacement still loading gets its eligibility check on complete.
    const current = await chrome.tabs.get(id);
    if (current.status === "loading") return;
    await player(id, "stop").catch(() => {});
    await restore(current, saved, true);
    throw error;
  }
}
chrome.tabs.onRemoved.addListener(id => {
  applyingTabs?.delete(id);
  pendingPrompts.delete(id);
  return enqueue(async () => {
    if (accessTab?.id === id) await rememberAccessTab(null);
    await forgetRecord(id);
  });
});
chrome.tabs.onAttached.addListener((id, info) => {
  applyingTabs?.delete(id);
  opening.get(id)?.push(info);
  return enqueue(() => handleAttachment(id, info));
});
async function handleAttachment(id, info) {
  const saved = await record(id);
  if (!saved || saved.popup === info.newWindowId) return;
  const current = await chrome.tabs.get(id).catch(() => null);
  if (!current) return forgetRecord(id);
  if (current.windowId === saved.popup) return;
  await finishPlayer(id);
}
chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.status === "loading" && (accessTab === undefined || accessTab?.id === id)) {
    // On worker wake-up, wait for the session lookup before invalidating the ID.
    return enqueue(async () => {
      if (accessTab?.id === id && accessTab.loaded) await rememberAccessTab(null);
    });
  }
  if (change.status !== "complete") return;
  enqueue(async () => {
    if (accessTab?.id === id && !accessTab.loaded) await rememberAccessTab({id, loaded: true});
    const saved = await record(id);
    if (!saved) return;
    try {
      const ready = await inject(id);
      if (ready.active) return;
      await startPlayer(saved, ready.customOrigin);
    } catch (error) {
      try {
        // Even an unregistered document may have a live receiver. Stop it, but
        // don't reload an unsupported navigation just because there was none.
        const stopped = await player(id, "stop").catch(() => null);
        const remaining = stopped || await player(id, "ready").catch(() => null);
        await restore(await chrome.tabs.get(id), saved, !remaining?.active);
      } catch (restoreError) {
        return report(id, restoreError);
      }
      return report(id, error);
    }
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
async function listRegisteredSites() {
  try {
    const scripts = await chrome.scripting.getRegisteredContentScripts();
    const sites = scripts.filter(script => script.id?.startsWith("site-")).map(script => script.matches?.[0])
      .filter(origin => origin && siteOrigin(origin) === origin)
      .map(origin => ({origin, host: new URL(origin).hostname, display: origin.slice(0, -2)}))
      .sort((a, b) => a.display.localeCompare(b.display));
    registeredCache = new Set(sites.map(site => site.origin));
    return sites;
  } catch {
    registeredCache = null;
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
async function unregisterSite(origin, batch) {
  // Prevent new documents from starting while existing tabs are being cleaned up.
  await chrome.scripting.unregisterContentScripts({ids: [siteId(origin)]});
  registeredCache?.delete(origin);
  if (batch) batch.add(origin);
  else await disableOpenTabs(origin);
}
async function disableOpenTabs(origin) {
  const granted = await chrome.permissions.contains({origins: [origin]});
  return disableMatchingTabs(new Set([origin]), granted ? {url: origin} : {});
}
async function disableMatchingTabs(origins, query = {}) {
  if (!origins.size) return;
  // Revoked URLs may already be hidden. Each top document checks its own
  // exact origin. Keep the scalar shape for an old single-site receiver.
  const tabs = await chrome.tabs.query(query);
  const addresses = [...origins];
  const replies = await Promise.all(tabs.map(tab => {
    const known = addresses.length === 1 ? addresses[0] : siteOrigin(tab.url);
    const origin = origins.has(known) ? known : undefined;
    const message = {action: "disableSite", origin};
    if (addresses.length > 1) message.origins = addresses;
    return chrome.tabs.sendMessage(tab.id, message, {frameId: 0})
      .then(reply => reply?.disabled && origins.has(reply.origin ?? origin), () => false);
  }));
  for (const [i, tab] of tabs.entries()) {
    if (!replies[i]) continue;
    const saved = await record(tab.id);
    if (!saved) continue;
    const current = await chrome.tabs.get(tab.id).catch(() => null);
    if (!current || current.windowId !== saved.popup ||
        (current.url && !origins.has(siteOrigin(current.url)))) continue;
    try {
      await restore(current, saved, true);
    } catch (error) {
      // A closed tab needs no action; other tabs still need cleanup.
      await report(tab.id, error).catch(() => {});
    }
  }
}
async function rollbackGrant(expected, newlyGranted) {
  if (newlyGranted !== true || !expected || siteOrigin(expected) !== expected) return;
  if (await siteRegistered(expected)) return;
  // A second editor can already have approval but not yet have sent its write.
  if (!await restoreGrantIntents(expected)) return;
  if (chrome.permissions.getAll) {
    const actual = await chrome.permissions.getAll();
    if (!actual?.origins?.includes(expected)) return;
  }
  if (await siteRegistered(expected)) return;
  const state = managedGrants.get(expected);
  if (state?.rollback || (state?.pending && !state.tokens.size)) return;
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
    savedSites(), listRegisteredSites(),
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
    await unregisterSite(origin);
    if (await siteRegistered(origin)) throw new Error("다른 창에서 사이트를 다시 켰습니다.");
    return await removeSiteAccess(origin);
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
  try {
    await installPlayer(tabId, origin);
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
const grantTransitions = {
  added(origin) {
    const state = grantState(origin);
    state.generation++;
    state.addedAt = Date.now();
    state.pending = true;
    settleGrant(origin, state);
  },
  cancelAuto(origin) {
    const state = managedGrants.get(origin);
    if (!state) return;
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
async function restoreGrantIntents(onlyOrigin) {
  const saved = await chrome.storage.session?.get(null).catch(() => null);
  if (!saved) return !chrome.storage.session;
  for (const [name, intent] of Object.entries(saved)) {
    if (!name.startsWith("frameon-grant-") || !intent?.token || name !== grantKey(intent.token)) continue;
    if (onlyOrigin && intent.origin !== onlyOrigin) continue;
    if (intent.expiresAt <= Date.now()) {
      await chrome.storage.session.remove(name).catch(() => {});
      onPermissionsAdded({origins: [intent.origin]});
    } else {
      onGrantMessage({data: {...intent, type: "grantStart"}});
    }
  }
  if (!onlyOrigin) {
    for (const [name, origin] of Object.entries(saved)) {
      if (!name.startsWith("frameon-rollback-") || !origin || siteOrigin(origin) !== origin || name !== rollbackKey(origin)) continue;
      const state = grantState(origin);
      state.rollback = true;
      settleGrant(origin, state);
    }
  }
  return true;
}
function grantState(origin) {
  if (!managedGrants.has(origin)) managedGrants.set(origin, {tokens: new Map(), pending: false, generation: 0});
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
    const remaining = data.expiresAt ? Math.max(0, data.expiresAt - Date.now()) : 120000;
    const timeout = setTimeout(() => onGrantMessage({data: {type: "grantAbort", origin, token}}), remaining);
    state.tokens.set(token, timeout);
    settleGrant(origin, state);
  } else if (type === "deferRollback") {
    const state = grantState(origin);
    state.rollback = true;
    settleGrant(origin, state);
  } else if (type === "grantEnd" || type === "grantAbort") {
    chrome.storage.session?.remove(grantKey(token)).catch(() => {});
    const state = managedGrants.get(origin);
    if (!state?.tokens.has(token)) {
      // The worker might have slept through grantStart.
      if (type === "grantAbort") onPermissionsAdded({origins: [origin]});
      return;
    }
    clearTimeout(state.tokens.get(token));
    state.tokens.delete(token);
    if (type === "grantAbort" || data.approved) state.pending = true;
    settleGrant(origin, state);
  }
}
if (grantMessages) grantMessages.onmessage = onGrantMessage;

function onPermissionsAdded({origins = []}) {
  for (const origin of origins) {
    if (!origin || siteOrigin(origin) !== origin) continue;
    grantTransitions.added(origin);
  }
}
chrome.permissions.onAdded?.addListener(onPermissionsAdded);

async function applyToOpenTabs(origin) {
  const tabs = await chrome.tabs.query({url: origin}).catch(() => []);
  const applied = await Promise.all(tabs.map(tab => applySite(tab.id, origin)));
  return !applied.includes(false);
}

async function acceptGrant(origin, batch, valid) {
  if (!origin || siteOrigin(origin) !== origin || !valid()) return;
  if (!batch && !await restoreGrantIntents(origin)) return;
  if (!valid()) return;
  let changed = false;
  try {
    const saved = batch?.saved ?? await savedSites();
    const [script] = await chrome.scripting.getRegisteredContentScripts({ids: [siteId(origin)]});
    // contains() alone also matches a broad grant, including after OFF.
    if (!(await chrome.permissions.getAll()).origins?.includes(origin) || !valid()) return;
    if (!saved.has(origin)) {
      saved.add(origin);
      if (!batch) await saveSites(saved);
      changed = true;
    }
    if (!valid()) return;
    if (script) {
      const js = filesForOrigin(origin);
      if (script.js?.length === js.length && js.every((file, i) => file === script.js[i])) return;
      await chrome.scripting.updateContentScripts([{id: siteId(origin), js}]);
      await disableOpenTabs(origin);
    } else {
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

async function removeRevokedSites(batch) {
  const registered = batch?.registered ?? await listRegisteredSites();
  if (!registered.length) return;
  const saved = batch?.saved ?? await savedSites().catch(() => null);
  const removed = new Set();
  for (const {origin} of registered) {
    try {
      if (await chrome.permissions.contains({origins: [origin]})) continue;
      saved?.add(origin);
      await unregisterSite(origin, removed);
      grantTransitions.cancelAuto(origin);
    } catch (error) {
      console.warn("사이트 권한 해제를 반영하지 못했습니다.", origin, error.message);
    }
  }
  if (!removed.size) return;
  try {
    await disableMatchingTabs(removed);
  } finally {
    if (!batch && saved) await saveSites(saved);
    if (!batch) siteChanges?.postMessage("changed");
  }
}
async function syncGrantedSites() {
  // One snapshot per sync, including abandoned intents from a previous worker.
  if (!await restoreGrantIntents()) return;
  const [registered, saved] = await Promise.all([listRegisteredSites(), savedSites()]);
  for (const {origin} of registered) saved.add(origin);
  const batch = {registered, saved};
  try {
    await removeRevokedSites(batch);
    const grants = await chrome.permissions.getAll?.();
    const required = new Set(chrome.runtime.getManifest().host_permissions);
    for (const origin of new Set(grants?.origins)) {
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
    if (msg.grantToken) await chrome.storage.session?.remove(grantKey(msg.grantToken)).catch(() => {});
    const state = managedGrants.get(target);
    if (state) {
      // The intent cannot own a grant observed before the click.
      if (state.addedAt && msg.grantStartedAt && state.addedAt < msg.grantStartedAt) {
        msg = {...msg, newlyGranted: false};
      }
      if (state.tokens.has(msg.grantToken)) {
        clearTimeout(state.tokens.get(msg.grantToken));
        state.tokens.delete(msg.grantToken);
      }
      grantTransitions.cancelAuto(target);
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
chrome.permissions.onRemoved.addListener(() => enqueue(removeRevokedSites));

enqueue(async () => {
  await restoreGrantIntents();
  const session = await chrome.storage.session?.get(["accessTab", "helperAvailable"]).catch(() => null);
  accessTab = session?.accessTab ?? null;
  // A direct helperStatus request can complete while storage is being read.
  if (helperAvailable === null && typeof session?.helperAvailable === "boolean") helperAvailable = session.helperAvailable;
  if (!chrome.runtime.connectNative) setHelperAvailable(false);
  await listRegisteredSites();
  if (!windowRecords.get) return;
  await popupStore.reconcile(await windowRecords.get(null));
});

chrome.runtime.onInstalled.addListener(() => enqueue(async () => {
  await syncGrantedSites();
  const entries = Object.entries(await windowRecords.get(null)).filter(([name]) => name.startsWith("window-tab-"));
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
  popupWindows.clear();
  await syncGrantedSites();
}));
