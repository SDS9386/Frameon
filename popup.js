const $ = selector => document.querySelector(selector);
const toggle = $("#toggle");
const siteButton = $("#site");
const status = $("#status");
const list = $("#site-list");
const registration = $("#registration");
const swapPicker = $("#swap-picker");
const swapButton = $("#swap-cell");
const params = new URLSearchParams(location.search);
const standalone = params.get("prompt") === "register";
let site, tabId, editing;
const addInput = $("#add-input");
let busy = false;
let mode = standalone ? "confirmation" : "toolbar";
const managing = () => mode === "management";
let shortcut;
let refreshVersion = 0;
let refreshAfterChange = false;
let managementFailed = false;
let deletedDraft = false;
const deletedDraftMessage = "다른 곳에서 등록을 해제했습니다. 입력한 주소를 복사하거나 편집을 취소하세요.";
let targetGone = false;
let tileActive = false;
let tileOpenCount = 0;
let canUndo = false;
let currentPlayer = false;
let loadedPreset = "auto";
let refreshFlight;
let refreshPending = false;

function describeError(error) {
  const message = error?.message || "";
  if (/Receiving end does not exist|Could not establish connection|Extension context invalidated/i.test(message))
    return "확장 프로그램에 연결할 수 없습니다. 메뉴를 다시 열거나 페이지를 새로고침하세요.";
  if (/message (?:port|channel) closed|port disconnected|asynchronous response|before a response/i.test(message))
    return "연결이 끊겨 결과를 확인하지 못했습니다. 다시 불러온 뒤 변경 상태를 확인하세요.";
  return /[가-힣]/.test(message) ? message : "작업을 완료하지 못했습니다. 다시 시도하세요.";
}

const grantChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("frameon-grants") : null;
let requesting;
if (grantChannel) window.addEventListener("pagehide", () => {
  if (requesting) {
    chrome.storage.session?.remove("frameon-grant-" + requesting.token).catch(() => {});
    grantChannel.postMessage({...requesting, type: "grantAbort"});
  }
  requesting = null;
});

// A permission event can precede the very first status reply. Preserve the
// last delta per origin while a snapshot or a write is in flight.
const grantChanges = new Map();
let grantVersion = 0;
function mergeGrants(result) {
  const grants = new Set(result.grantedOrigins);
  for (const [origin, added] of grantChanges) {
    if (added) grants.add(origin);
    else grants.delete(origin);
    if (origin === result.origin) result.granted = added;
  }
  if (result.grantedOrigins) result.grantedOrigins = [...grants];
  return result;
}
function updateGrants({origins = []}, add) {
  grantVersion++;
  for (const origin of origins) grantChanges.set(origin, add);
  if (site) mergeGrants(site);
  if (managing()) refreshManagement();
}
async function readSiteStatus(target) {
  const version = grantVersion;
  const result = await chrome.runtime.sendMessage({action: "siteStatus", ...target});
  if (!result?.ok || version === grantVersion) return result;
  const current = await chrome.permissions.getAll?.().catch(() => null);
  if (result.grantedOrigins && current?.origins) result.grantedOrigins = current.origins;
  if (result.origin) {
    result.granted = await chrome.permissions.contains({origins: [result.origin]}).catch(() => true);
  }
  if (!current) result.grantsKnown = false;
  return mergeGrants(result);
}
chrome.permissions.onAdded?.addListener(change => updateGrants(change, true));
chrome.permissions.onRemoved?.addListener(change => updateGrants(change, false));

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

function updateLayoutButtons() {
  $("#tile-grid").disabled = busy || !tileOpenCount || tileActive;
  $("#layout-preset").disabled = busy || !tileOpenCount;
  $("#apply-preset").disabled = busy || !tileOpenCount || tileActive;
  const canSwap = currentPlayer && (tileActive || tileOpenCount >= 2);
  const undoAvailable = canUndo && !tileActive;
  $("#placement-actions").hidden = !canSwap && !undoAvailable;
  swapButton.hidden = !canSwap;
  swapButton.disabled = busy || !canSwap;
  $("#undo-layout").disabled = busy || !undoAvailable;
  $("#reselect").disabled = $("#bg-bypass").disabled = busy || !currentPlayer;
  $("#tile-action").disabled = busy || (!tileOpenCount && !tileActive);
}
function setBusy(value) {
  busy = value;
  if (value && swapPicker.hidden === false) closeSwapPicker();
  if (managing() && value) {
    if (refreshFlight) refreshAfterChange = true;
    refreshVersion++;
  }
  $("#open-manage").disabled = value;
  $("#add-site").disabled = addInput.disabled = value || managementFailed;
  toggle.disabled = value;
  updateLayoutButtons();
  $("#fit-aspect").disabled = $("#fullscreen").disabled = value;
  siteButton.disabled = value || !site?.origin;
  $("#confirm").disabled = $("#cancel").disabled = value;
  for (const control of list.querySelectorAll("button, input")) control.disabled = value || managementFailed;
}

function showSite(result, refresh = false) {
  const previous = site;
  site = mergeGrants(result);
  grantChanges.clear();
  if (!managing() || previous?.sites.length !== site.sites.length) {
    $("#site-count").textContent = site.siteCount ?? site.sites.length;
  }
  if (managing()) {
    // A permission change usually affects just one row. Keep the other
    // controls (and any unsaved draft) in place while the order is stable.
    if ((refresh || !editing) && previous?.sites.length === site.sites.length &&
        site.sites.every((s, i) => s.origin === previous.sites[i].origin) &&
        (!editing || list.childElementCount === site.sites.length)) {
      for (let i = 0; i < site.sites.length; i++) {
        const next = site.sites[i], old = previous.sites[i];
        if (next.origin !== editing && (next.enabled !== old.enabled || next.display !== old.display ||
            next.optimized !== old.optimized)) list.children[i].replaceWith(siteRow(next));
      }
      return;
    }
    if (!refresh) editing = null;
    renderList(refresh);
    return;
  }
  if (typeof site.canUndoLayout === "boolean") canUndo = site.canUndoLayout;
  if (site.active !== undefined) showWindowActions(site.active, site.fullscreen, site.openCount, site.borderless);
  $("#host").textContent = site.origin?.slice(0, -2) || site.host || "현재 페이지";
  siteButton.textContent = !site.origin ? "이 페이지는 등록할 수 없어요" : site.registered ? "이 사이트 끄기"
    : site.saved ? "이 사이트 켜기" : "이 사이트 추가";
}

function needsGrant(origin) {
  const grants = new Set(site.grantedOrigins);
  return site.grantsKnown && !grants.has(origin) && !grants.has("<all_urls>") &&
    !grants.has(new URL(origin).protocol + "//*/*");
}

function saveAddress(input, oldOrigin) {
  if (busy || managementFailed || !site) return;
  try {
    const origin = normalizeAddress(input.value);
    if (origin === oldOrigin) throw new Error("변경된 내용이 없습니다.");
    if (site.sites.some(s => s.origin === origin)) throw new Error("이미 등록된 사이트입니다.");
    const old = site.sites.find(s => s.origin === oldOrigin);
    if (oldOrigin && !old) throw new Error("수정할 사이트가 더 이상 등록되어 있지 않습니다.");
    const newlyGranted = old?.enabled !== false && needsGrant(origin);
    return changeSite(old ? {action: "editSite", oldOrigin, newOrigin: origin, enabled: old.enabled, newlyGranted}
      : {action: "addSite", origin, newlyGranted});
  } catch (error) {
    status.textContent = describeError(error);
    input.focus();
  }
}

function onEnter(input, save) {
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      save();
    }
  });
}

function renderList(refresh = false) {
  $("#manage-count").textContent = site.sites.length + "개";
  const draft = refresh && editing && list.querySelector('input[type="text"]')?.closest("li");
  const focused = draft && draft.contains(document.activeElement) && document.activeElement;
  const rows = document.createDocumentFragment();
  if (!site.sites.length) {
    const empty = rows.appendChild(document.createElement("li"));
    empty.className = "empty";
    empty.appendChild(document.createElement("strong")).textContent = "아직 등록한 사이트가 없습니다.";
    if (shortcut) {
      empty.append("위 입력창에 주소를 입력하거나, 원하는 사이트에서 ");
      empty.appendChild(document.createElement("kbd")).textContent = shortcut;
      empty.append("를 눌러 바로 추가할 수 있습니다.");
    } else {
      empty.append("위 입력창에 주소를 입력하거나, 원하는 사이트의 확장 메뉴에서 ‘이 사이트 추가’를 누르세요.");
    }
  }
  for (const entry of site.sites) {
    rows.appendChild(draft && editing === entry.origin ? draft : siteRow(entry));
  }
  if (draft && draft.parentNode !== rows) {
    // Keep the address available for copying if another tab deleted the site.
    rows.prepend(draft);
    deletedDraft = true;
    status.textContent = deletedDraftMessage;
  } else if (deletedDraft) {
    deletedDraft = false;
    if (status.textContent === deletedDraftMessage) status.textContent = "";
  }
  list.replaceChildren(rows);
  if (focused) focused.focus({preventScroll: true});
}

function siteRow({origin, display, enabled, optimized}) {
  const row = document.createElement("li");
  row.dataset.origin = origin;
  const actions = document.createElement("div");
  const button = (label, name, onClick) => {
    const button = actions.appendChild(document.createElement("button"));
    button.textContent = label;
    button.className = name;
    button.setAttribute("aria-label", display + " " + label);
    button.addEventListener("click", onClick);
  };
  if (editing === origin) {
    const input = row.appendChild(document.createElement("input"));
    input.type = "text";
    input.value = display;
    input.setAttribute("aria-label", display + " 새 사이트 주소");
    input.spellcheck = false;
    const save = () => saveAddress(input, origin);
    onEnter(input, save);
    button("저장", "save", save);
    button("취소", "cancel", () => editRow(null));
  } else {
    const control = row.appendChild(document.createElement("input"));
    control.type = "checkbox";
    control.setAttribute("role", "switch");
    control.setAttribute("aria-label", display + " 사용");
    control.checked = enabled;
    control.addEventListener("change", () => {
      // Keep the committed state until Chrome accepts the change.
      control.checked = enabled;
      changeSite({action: "setSiteEnabled", origin, enabled: !enabled, newlyGranted: !enabled && needsGrant(origin)}, false, control);
    });
    const address = row.appendChild(document.createElement("div"));
    address.className = "site-address";
    address.appendChild(document.createElement("p")).textContent = display;
    if (optimized) address.appendChild(document.createElement("span")).textContent = "전용 최적화";
    button("수정", "edit", () => editRow(origin));
    button("삭제", "delete", event => changeSite({action: "removeSite", origin, fromList: true}, false, event.currentTarget));
  }
  row.appendChild(actions);
  return row;
}

function editRow(origin) {
  if (busy || (managementFailed && origin)) return;
  const previous = editing;
  editing = origin;
  deletedDraft = false;
  if (!managementFailed) status.textContent = "";
  let target;
  for (const key of new Set([previous, origin])) {
    if (!key) continue;
    const row = [...list.children].find(el => el.dataset.origin === key);
    const data = site.sites.find(s => s.origin === key);
    if (!row) continue;
    if (!data) { row.remove(); continue; }
    const next = siteRow(data);
    if (managementFailed) for (const control of next.querySelectorAll("button, input")) control.disabled = true;
    row.replaceWith(next);
    target = next.querySelector(origin ? "input" : ".edit");
  }
  if (!site.sites.length) renderList();
  (target || addInput).focus();
  if (origin) target?.select();
}

function endPrompt(message) {
  registration.hidden = true;
  $("#menu").hidden = standalone;
  status.textContent = message;
  if (standalone) {
    $("#close").hidden = false;
    $("#close").focus();
  }
}

async function sendChange(msg) {
  try {
    const result = await chrome.runtime.sendMessage(managing() ? {...msg, fromManage: true} : {...msg, tabId});
    if (!result) throw new Error("등록 결과를 확인할 수 없습니다. 확장 메뉴를 다시 여세요.");
    return result;
  } catch (error) {
    // The worker may have committed the registration before its reply was lost.
    const origin = msg.newOrigin || msg.origin;
    if (msg.grantToken || msg.newlyGranted) {
      await cancelWrite(origin, msg);
    }
    throw error;
  }
}

async function cancelWrite(origin, {grantToken, grantStartedAt, newlyGranted}) {
  // The worker alone can verify all writers and registration state. If
  // recovery itself disconnects, preserve Chrome access rather than revoke
  // a grant belonging to a different editor or an already committed write.
  await chrome.runtime.sendMessage({action: "grantFailed", origin, grantToken, grantStartedAt, newlyGranted})
    .catch(() => {});
}

function restoreListFocus(origin, index) {
  if (!document.hasFocus() || document.activeElement !== document.body) return;
  const rows = [...list.children].filter(row => row.dataset.origin);
  const row = rows.find(item => item.dataset.origin === origin) || rows[Math.min(index, rows.length - 1)];
  const control = row?.querySelector("input") || addInput;
  control.focus({preventScroll: true});
  control.scrollIntoView({block: "nearest"});
}

async function changeSite(msg, open = false, source) {
  if (busy || managementFailed) return;
  const focusIndex = source && document.activeElement === source ? site.sites.findIndex(s => s.origin === msg.origin) : -1;
  // Disabling a focused field while Chrome asks for access can blur it.
  let retryInput = managing() && (msg.action === "addSite" ? addInput :
    msg.action === "editSite" ? list.querySelector('input[type="text"]') : null);
  setBusy(true);
  status.textContent = "";
  const origin = msg.newOrigin || msg.origin;
  const requestAccess = msg.action !== "removeSite" && msg.enabled !== false;
  let grant, intent;
  let approved = false;
  let focusEdited = false;
  try {
    // Keep the request in the click/Enter handler's synchronous call stack.
    if (grantChannel && requestAccess) {
      grant = {origin, token: crypto.randomUUID(), startedAt: Date.now(), expiresAt: Date.now() + 120000,
        oldOrigin: msg.oldOrigin, newOrigin: msg.newOrigin};
      requesting = grant;
      msg = {...msg, grantToken: grant.token, grantStartedAt: grant.startedAt};
      // Start persisting synchronously. Waiting here would lose the user gesture.
      intent = chrome.storage.session?.set({["frameon-grant-" + grant.token]: grant}).then(() => true, () => false);
      grantChannel.postMessage({...grant, type: "grantStart"});
    }
    if (requestAccess && !await chrome.permissions.request({origins: [origin]})) {
      status.textContent = msg.action === "editSite" ? "사이트 수정을 취소했습니다." : "사이트 등록을 취소했습니다.";
      if (standalone) {
        endPrompt(status.textContent);
        setTimeout(() => window.close(), 1000);
      }
      return;
    }
    // A missed grantStart and a failed write leave no proof of ownership,
    // including when a lost response is retried with grantFailed.
    if (await intent === false) msg = {...msg, newlyGranted: false};
    requesting = null;
    approved = msg.newlyGranted;
    if (targetGone) {
      await cancelWrite(origin, msg);
      return;
    }
    const result = await sendChange(msg);
    if (!result.ok) throw new Error(result.message);
    retryInput = null;
    showSite(result, managing() && !!editing && msg.action !== "editSite");
    focusEdited = managing() && msg.action === "editSite";
    if (managing() && msg.action === "addSite") addInput.value = "";
    status.textContent = result.message;
    if (open) {
      try {
        const opened = await chrome.runtime.sendMessage({action: "toggle", tabId, origin});
        if (!opened?.active) throw new Error(opened?.message || "영상 창을 열 수 없습니다.");
        window.close();
      } catch (error) {
        endPrompt("사이트를 등록했습니다. " + describeError(error) + " 필요하면 페이지를 새로고침한 뒤 다시 시도하세요.");
      }
    }
  } catch (error) {
    status.textContent = describeError(error);
  } finally {
    requesting = null;
    try {
      if (grant) {
        try {
          await intent;
          chrome.storage.session?.remove(["frameon-grant-" + grant.token, "frameon-invalidated-" + grant.token]).catch(() => {});
        } finally {
          grantChannel.postMessage({...grant, type: "grantEnd", approved});
        }
      }
    } catch {
      // Cleanup is best effort if the extension context was invalidated.
    } finally {
      setBusy(false);
    }
    if (targetGone) window.close();
    if (retryInput?.isConnected && document.activeElement === document.body && document.hasFocus()) {
      retryInput.focus();
    } else if (focusEdited) {
      const row = [...list.children].find(item => item.dataset.origin === origin);
      const button = row?.querySelector(".edit");
      button?.focus({preventScroll: true});
      button?.scrollIntoView({block: "nearest"});
    } else if (focusIndex !== -1) restoreListFocus(origin, focusIndex);
    if (refreshAfterChange) {
      refreshAfterChange = false;
      refreshManagement();
    }
  }
}

function changeCurrentSite(open) {
  const saved = site.saved === true;
  return changeSite({action: saved || site.registered ? "setSiteEnabled" : "addSite", enabled: !site.registered,
    origin: site.origin, newlyGranted: !site.registered && site.granted === false}, open);
}
siteButton.addEventListener("click", () => changeCurrentSite(false));
$("#confirm").addEventListener("click", () => changeCurrentSite(true));
$("#cancel").addEventListener("click", () => window.close());
$("#close").addEventListener("click", () => window.close());
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.isComposing && !swapPicker.hidden) {
    event.preventDefault();
    closeSwapPicker();
    if (!swapButton.disabled) swapButton.focus();
    return;
  }
  if (event.key !== "Escape" || event.isComposing || (!editing && registration.hidden && !standalone)) return;
  event.preventDefault();
  if (busy) return;
  if (editing) editRow(null);
  else window.close();
});

function showWindowActions(active, fullscreen, openCount, borderless) {
  currentPlayer = active === true;
  if (swapPicker.hidden === false && (!active || tileActive !== borderless || openCount !== tileOpenCount)) closeSwapPicker();
  $("#player-actions").hidden = !active;
  if (openCount !== undefined) {
    const tile = $("#tile-action");
    tileOpenCount = openCount;
    tileActive = borderless === true;
    $("#layout-actions").hidden = !openCount && !tileActive;
    $("#preset-actions").hidden = !openCount;
    $("#screen-scope").hidden = !openCount || tileActive;
    tile.textContent = tileActive ? "프레임리스 해제" : "프레임리스";
    tile.classList.toggle("active", tileActive);
  }
  updateLayoutButtons();
  toggle.textContent = active ? "일반 탭으로 복구" : "영상 창 열기";
  $("#window-actions").hidden = !active;
  if (fullscreen !== undefined) $("#fullscreen").textContent = fullscreen ? "전체화면 해제" : "전체화면 (상단 바 숨김)";
}
function showToggle(result) {
  if (!result?.ok) throw new Error(result?.message || "창 상태를 확인하지 못했습니다.");
  canUndo = !!result.canUndoLayout;
  $("#tile-action").title = ({
    missing: "도우미를 설치하면 프레임리스를 사용할 수 있습니다.",
    forbidden: "확장 ID를 확인하고 도우미를 다시 설치하세요.",
    disconnected: "도우미 연결이 끊겼습니다. 사이트 관리에서 다시 확인하세요.",
    timeout: "도우미 응답이 늦습니다. 사이트 관리에서 다시 확인하세요."
  })[result.helperReason] || (result.helperOutdated ? "도우미를 최신 버전으로 업데이트하세요." : "");
  if (result.layoutPreset) setPreset(result.layoutPreset);
  if (typeof result.bgBypass === "boolean")
    $("#bg-bypass").textContent = result.bgBypass ? "이 창 절전 복원" : "이 창 절전 해제";
  showWindowActions(result.active, result.fullscreen, result.openCount, result.borderless);
  const entryMessage = result.entry === "waiting" ? "광고가 끝나 본영상을 기다리고 있습니다." :
    result.entry === "lost" ? "광고 후 본영상을 찾지 못했습니다. 본영상을 다시 선택하세요." : "";
  status.textContent = result.message || entryMessage || (result.count != null ?
    (result.selected ? "본영상을 다시 선택했습니다. 후보 " + result.count + "개" : "재생할 영상을 찾지 못했습니다.") : "");
}
function closeSwapPicker() {
  swapPicker.hidden = true;
  swapPicker.replaceChildren();
  swapButton.setAttribute("aria-expanded", "false");
}
function chooseSwapTarget({targets, otherTargets = [], cols, focus, borderless}) {
  const choices = targets.filter(t => t.kind !== "self").concat(otherTargets);
  if (!choices.length) throw new Error("교환할 다른 영상 창이 없습니다.");
  const selection = t => ({targetTabId: t.tabId, targetSlot: t.slot, expectedBorderless: borderless});
  if (choices.length === 1 && choices[0].kind === "window") return selection(choices[0]);
  const group = (heading, entries, columns, remote) => {
    const label = document.createElement("p");
    label.textContent = heading;
    const grid = document.createElement("div");
    grid.className = "swap-grid";
    grid.style.setProperty("--cols", String(Math.max(1, columns || 1)));
    if (!remote && focus) grid.dataset.focus = focus;
    for (const target of entries) {
      const button = document.createElement("button");
      const position = document.createElement("span"), name = document.createElement("span");
      const current = target.kind === "self";
      const where = remote && target.monitorIndex != null ? "모니터 " + target.monitorIndex : target.position;
      position.textContent = where + (current ? " · 현재" : "");
      name.textContent = target.kind === "empty" ? "빈 칸으로 이동" : target.title;
      button.title = position.textContent + " · " + name.textContent;
      button.append(position, name);
      if (current) {
        button.disabled = true;
        button.setAttribute("aria-current", "true");
      } else {
        if (target.kind === "empty") button.dataset.slot = target.slot;
        else button.dataset.tabId = target.tabId;
        button.addEventListener("click", () => windowAction("swapCell", undefined, selection(target)));
      }
      grid.append(button);
    }
    swapPicker.append(label, grid);
  };
  group(choices.some(t => t.kind === "empty") ? "교환할 창 또는 빈 칸 선택" : "교환할 창 선택", targets, focus ? 2 : cols, false);
  if (otherTargets.length) group("다른 모니터", otherTargets, Math.min(2, otherTargets.length), true);
  swapPicker.hidden = false;
  swapButton.setAttribute("aria-expanded", "true");
  status.textContent = "";
  swapPicker.querySelector("button:enabled")?.focus();
}
async function windowAction(action, layoutMode, selection) {
  if (busy) return;
  if (action === "swapCell" && !selection && !swapPicker.hidden) {
    closeSwapPicker();
    return;
  }
  setBusy(true);
  try {
    const message = {action, tabId};
    if (action === "swapCell") {
      if (!selection) {
        const result = await chrome.runtime.sendMessage({action: "swapTargets", tabId});
        if (!result?.ok) throw new Error(result?.message || "교환할 창을 확인하지 못했습니다.");
        selection = chooseSwapTarget(result);
        if (!selection) return;
      }
      Object.assign(message, selection);
    }
    if (action === "tile") {
      message.mode = layoutMode;
      if (layoutMode === "borderless") message.expectedBorderless = tileActive;
    }
    showToggle(await chrome.runtime.sendMessage(message));
  } catch (error) {
    try { showToggle(await chrome.runtime.sendMessage({action: "status", tabId})); }
    catch { /* Keep the original action error if its tab also disappeared. */ }
    status.textContent = describeError(error);
  } finally {
    setBusy(false);
    if (action === "swapCell" && swapPicker.hidden && !swapButton.disabled) swapButton.focus();
  }
}
toggle.addEventListener("click", () => windowAction("toggle"));
$("#fit-aspect").addEventListener("click", () => windowAction("fitAspect"));
$("#fullscreen").addEventListener("click", () => windowAction("toggleFullscreen"));
$("#tile-grid").addEventListener("click", () => windowAction("tile", "grid"));
$("#apply-preset").addEventListener("click", () =>
  windowAction("tile", $("#current-monitor").checked ? "preset-current" : "preset"));
for (const [id, action] of [["swap-cell", "swapCell"],
    ["undo-layout", "undoLayout"], ["reselect", "reselect"], ["bg-bypass", "toggleBgBypass"]]) {
  $("#" + id).addEventListener("click", () => windowAction(action));
}
function setPreset(value) {
  loadedPreset = value || "auto";
  $("#layout-preset").value = $("#default-preset").value = loadedPreset;
}
for (const id of ["layout-preset", "default-preset"]) {
  const select = $("#" + id);
  select.addEventListener("change", async () => {
    select.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({action: "setLayoutPreset", preset: select.value});
      if (!result?.ok) throw new Error(result?.message || "배치 형식을 저장하지 못했습니다.");
      setPreset(result.layoutPreset);
      status.textContent = "";
    } catch (error) {
      setPreset(loadedPreset);
      status.textContent = describeError(error);
    } finally { select.disabled = false; }
  });
}
$("#tile-action").addEventListener("click", () => windowAction("tile", "borderless"));

$("#open-manage").addEventListener("click", async () => {
  if (busy) return;
  setBusy(true);
  try {
    const result = await chrome.runtime.sendMessage({action: "openManage"});
    if (!result?.ok) throw new Error(result?.message || "사이트 관리 페이지를 열 수 없습니다.");
    window.close();
  } catch (error) {
    status.textContent = describeError(error);
    setBusy(false);
  }
});

function refreshManagement() {
  if (refreshFlight) {
    refreshPending = true;
    return refreshFlight;
  }
  refreshFlight = Promise.resolve().then(async () => {
    do {
      refreshPending = false;
      await readManagement();
    } while (refreshPending);
  }).finally(() => { refreshFlight = null; });
  return refreshFlight;
}

async function readManagement() {
  if (!managing()) return;
  if (busy) {
    refreshAfterChange = true;
    return;
  }
  const version = ++refreshVersion;
  const retry = $("#retry-load");
  retry.disabled = true;
  try {
    const result = await readSiteStatus({fromManage: true});
    if (version !== refreshVersion) return;
    if (!result.ok) throw new Error(result.message);
    if (managementFailed) status.textContent = "";
    managementFailed = false;
    retry.hidden = true;
    showSite(result, true);
    // Only the initial load and error recovery need to enable the whole list.
    if (addInput.disabled) setBusy(false);
  } catch (error) {
    if (version === refreshVersion) {
      managementFailed = true;
      status.textContent = describeError(error);
      retry.hidden = retry.disabled = false;
      $("#add-site").disabled = addInput.disabled = true;
      for (const input of list.querySelectorAll("button,input")) input.disabled = true;
    }
  }
}

function showHelperSession({active, count, pendingRestore}) {
  const labels = [];
  if (active) labels.push("프레임리스 적용 중" + (count ? " · " + count + "개" : ""));
  if (pendingRestore) labels.push("복원 대기 " + pendingRestore + "개");
  $("#helper-session").textContent = labels.join(" · ") || "분할 해제";
}
async function checkHelper() {
  const button = $("#check-helper");
  const recover = $("#recover-windows");
  button.disabled = recover.disabled = true;
  const message = $("#helper-status");
  message.textContent = "연결 확인 중…";
  $("#extension-id").textContent = "확장 ID: " + chrome.runtime.id;
  try {
    const result = await chrome.runtime.sendMessage({action: "helperStatus"});
    let version;
    try { version = chrome.runtime.getManifest?.()?.version; } catch {}
    const installed = result.version ? "v" + result.version : "확인 불가";
    $("#helper-version").textContent = installed + " / " + (version ? "v" + version : "확인 불가") +
      (result.outdated ? " · 새 배포본에서 도우미를 다시 설치하세요." : "");
    showHelperSession(result);
    $("#helper-checked").textContent = new Date(result.checkedAt || Date.now()).toLocaleString("ko-KR");
    message.textContent = result.installed === true ? "연결됨 (v" + result.version + ")"
      : result.installed === false ? "미설치 — 기본 4분할로 동작"
      : result.error || "연결을 확인할 수 없습니다. 다시 시도하세요.";
  } catch {
    message.textContent = "연결을 확인할 수 없습니다. 다시 시도하세요.";
  } finally { button.disabled = recover.disabled = false; }
}

async function recoverWindows() {
  const button = $("#recover-windows");
  const output = $("#recovery-status");
  button.disabled = $("#check-helper").disabled = true;
  output.textContent = "이전 창을 확인하고 있습니다…";
  try {
    const result = await chrome.runtime.sendMessage({action: "recoverWindows"});
    if (!result?.ok) throw new Error(result?.message || "도우미 복구 결과를 확인하지 못했습니다.");
    output.textContent = result.message || "복구 " + result.recovered + "개 · 남은 창 " + result.remaining + "개";
    showHelperSession(result);
    $("#helper-checked").textContent = new Date().toLocaleString("ko-KR");
  } catch (error) {
    output.textContent = describeError(error);
  } finally { button.disabled = $("#check-helper").disabled = false; }
}

async function loadDisplaySettings() {
  const defaults = {"auto-fit-aspect": true, "hide-top-hint": false,
    "suspend-background": true, "borderless-cover-taskbar": true};
  const keys = Object.keys(defaults);
  const changed = new Set();
  const update = (key, value) => {
    $("#" + key).checked = typeof value === "boolean" ? value : defaults[key];
  };
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes["layout-preset"]) {
      changed.add("layout-preset");
      setPreset(changes["layout-preset"].newValue);
    }
    for (const key of keys) if (changes[key]) {
      changed.add(key);
      update(key, changes[key].newValue);
    }
  });
  const saved = await chrome.storage.local.get({...defaults, "layout-preset": "auto"});
  if (!changed.has("layout-preset")) setPreset(saved["layout-preset"]);
  $("#default-preset").disabled = false;
  for (const key of keys) {
    const input = $("#" + key);
    if (!changed.has(key)) update(key, saved[key]);
    input.disabled = false;
    input.addEventListener("change", async () => {
      const value = input.checked;
      try {
        await chrome.storage.local.set({[key]: value});
      } catch {
        const current = await chrome.storage.local.get(key).catch(() => ({[key]: !value}));
        update(key, current[key]);
        status.textContent = "영상 창 표시 설정을 저장할 수 없습니다.";
      }
    });
  }
}

async function loadManagement() {
  mode = "management";
  document.title = "프레임온 · 사이트 관리";
  document.body.classList.add("manage-page");
  $("h1").appendChild(document.createElement("span")).textContent = "사이트 관리";
  $("#manage").hidden = false;
  $("#check-helper").addEventListener("click", checkHelper);
  $("#recover-windows").addEventListener("click", recoverWindows);
  checkHelper();
  loadDisplaySettings().catch(() => { status.textContent = "영상 창 표시 설정을 불러올 수 없습니다."; });
  $("#retry-load").addEventListener("click", refreshManagement);
  const access = $("#open-site-access");
  access.addEventListener("click", async () => {
    access.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({action: "openChromeSiteAccess"});
      if (!result?.ok) throw new Error(result?.message || "Chrome 설정을 열 수 없습니다.");
    } catch (error) {
      status.textContent = describeError(error);
    } finally {
      access.disabled = false;
    }
  });
  const add = () => saveAddress(addInput);
  $("#add-site").addEventListener("click", add);
  onEnter(addInput, add);
  const commands = await chrome.commands.getAll().catch(() => []);
  shortcut = commands.find(command => command.name === "toggle")?.shortcut;
  window.addEventListener("focus", refreshManagement);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshManagement();
  });
  const changes = new BroadcastChannel("frameon-sites");
  changes.onmessage = async ({data}) => {
    if (data?.type !== "coverError" && data?.type !== "hostError") return refreshManagement();
    const current = await chrome.tabs.getCurrent?.().catch(() => null);
    if (data.incognito !== !!current?.incognito) return;
    $("#helper-status").textContent = (data.type === "coverError" ? "분할 설정을 적용하지 못했습니다. " : "") + data.message;
    if (typeof data.active === "boolean") showHelperSession(data);
  };
  await refreshManagement();
}

// The standalone prompt may outlive both its target and the service worker.
async function watchPromptTarget() {
  let address;
  const dismiss = () => {
    targetGone = true;
    registration.hidden = true;
    if (!busy) window.close();
  };
  const check = async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.url || tab.incognito || (address && tab.url !== address)) return dismiss();
    try {
      if (normalizeAddress(tab.url) !== site.origin) return dismiss();
    } catch { return dismiss(); }
    address = tab.url;
  };
  chrome.tabs.onRemoved.addListener(id => { if (id === tabId) dismiss(); });
  chrome.tabs.onUpdated.addListener((id, change) => {
    if (id === tabId && (change.url || change.status === "complete")) check();
  });
  window.addEventListener("focus", check);
  await check();
}

async function load() {
  if (standalone) {
    document.body.classList.add("prompt-window");
    $("#menu").hidden = true;
    tabId = Number(params.get("tabId"));
  } else if (params.get("page") === "manage" || params.get("view") === "manage" || await chrome.tabs.getCurrent?.()) {
    return loadManagement();
  } else {
    $("#menu").hidden = false;
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    tabId = tab?.id;
    chrome.commands.getAll().then(commands => {
      for (const [name, selector] of [["toggle", "#shortcut"], ["tile", "#tile-shortcut"]]) {
        const shortcut = commands.find(command => command.name === name)?.shortcut;
        if (!shortcut) continue;
        $(selector).textContent = shortcut.split("+").join(" + ");
        $("#" + name + "-keys").hidden = false;
        $("footer").hidden = false;
      }
    });
  }
  if (!Number.isInteger(tabId) || tabId <= 0) throw new Error("현재 탭을 찾을 수 없습니다.");
  const [state, result] = await Promise.all([
    !standalone && chrome.runtime.sendMessage({action: "status", tabId}),
    readSiteStatus({tabId})
  ]);
  if (state) showToggle(state);
  if (!result.ok) throw new Error(result.message);
  showSite(result);
  setBusy(false);
  if (standalone) {
    if (!site.origin || site.origin !== params.get("origin")) return endPrompt("탭 주소가 바뀌었습니다. 대상 탭에서 다시 시도하세요.");
    if (site.registered) return endPrompt("이미 등록된 사이트입니다. 대상 탭에서 영상 창을 여세요.");
    await watchPromptTarget();
    if (targetGone) return;
  }
  if (standalone || (!site.registered && site.prompt?.tabId === tabId && site.prompt.origin === site.origin)) {
    $("#menu").hidden = true;
    status.textContent = "";
    $("#prompt-host").textContent = site.origin.slice(0, -2);
    if (site.saved && !site.registered) {
      $("#question").replaceChildren($("#prompt-host"), "의 영상 창 기능이 꺼져 있습니다. 다시 켜고 영상 창을 열까요?");
      $("#confirm").textContent = "켜고 영상 창 열기";
    }
    registration.hidden = false;
    $("#confirm").focus();
  }
}
$("#retry-toolbar").addEventListener("click", () => location.reload());
load().catch(error => {
  if (!standalone && !managing()) $("#retry-toolbar").hidden = false;
  siteButton.textContent = "사이트를 확인할 수 없어요";
  if (managing()) status.textContent = describeError(error);
  else endPrompt(describeError(error));
});
