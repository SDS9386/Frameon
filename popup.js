const $ = selector => document.querySelector(selector);
const toggle = $("#toggle");
const siteButton = $("#site");
const status = $("#status");
const list = $("#site-list");
const registration = $("#registration");
const params = new URLSearchParams(location.search);
const standalone = params.get("prompt") === "register";
let site, tabId, editing;
const addInput = $("#add-input");
let busy = false;
let managing = false;
let shortcut;
let refreshVersion = 0;
let refreshAfterChange = false;

const grantChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("frameon-grants") : null;
let requesting;
if (grantChannel) window.addEventListener("pagehide", () => {
  if (requesting) grantChannel.postMessage({...requesting, type: "grantAbort"});
  requesting = null;
});

// A different popup can grant access while this editor is still open.
function updateGrants({origins = []}, add) {
  if (!site) return;
  const grants = new Set(site.grantedOrigins);
  for (const origin of origins) {
    if (add) grants.add(origin);
    else grants.delete(origin);
    if (origin === site.origin) site.granted = add;
  }
  site.grantedOrigins = [...grants];
  refreshManagement();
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
  if (!["http:", "https:"].includes(url.protocol) || url.hostname === "chromewebstore.google.com" ||
      (url.hostname === "chrome.google.com" && url.pathname.startsWith("/webstore"))) {
    throw new Error("등록할 수 없는 주소입니다.");
  }
  if (url.username || url.password || !url.hostname || /[%*\s]/.test(url.hostname)) {
    throw new Error("올바른 사이트 주소를 입력하세요.");
  }
  return url.protocol + "//" + url.hostname + "/*";
}

function setBusy(value) {
  busy = value;
  if (managing && value) refreshVersion++;
  $("#open-manage").disabled = value;
  $("#add-site").disabled = addInput.disabled = value;
  toggle.disabled = value;
  siteButton.disabled = value || !site?.origin;
  $("#confirm").disabled = $("#cancel").disabled = value;
  for (const control of list.querySelectorAll("button, input")) control.disabled = value;
}

function showSite(result, refresh = false) {
  const previous = site;
  site = result;
  $("#site-count").textContent = site.sites.length;
  if (managing) {
    if (refresh && previous?.sites.length === site.sites.length &&
        site.sites.every((s, i) => s.origin === previous.sites[i].origin && s.enabled === previous.sites[i].enabled)) return;
    if (!refresh) editing = null;
    renderList(refresh);
    return;
  }
  if (site.active !== undefined) toggle.textContent = site.active ? "일반 탭으로 복구" : "영상 창 열기";
  $("#host").textContent = site.host || "현재 페이지";
  siteButton.textContent = !site.origin ? "이 페이지는 등록할 수 없어요" : site.registered ? "이 사이트 끄기"
    : site.sites.some(s => s.origin === site.origin) ? "이 사이트 켜기" : "이 사이트 추가";
}

function needsGrant(origin) {
  const grants = new Set(site.grantedOrigins);
  return site.grantsKnown !== false && !grants.has(origin) && !grants.has(new URL(origin).protocol + "//*/*");
}

function saveAddress(input, oldOrigin) {
  if (busy || !site) return;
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
    status.textContent = error.message;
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
  list.replaceChildren();
  if (!site.sites.length) {
    const empty = list.appendChild(document.createElement("li"));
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
  for (const {origin, display, enabled, optimized} of site.sites) {
    if (draft && editing === origin) {
      list.appendChild(draft);
      continue;
    }
    const row = list.appendChild(document.createElement("li"));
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
        changeSite({action: "setSiteEnabled", origin, enabled: !enabled, newlyGranted: !enabled && needsGrant(origin)});
      });
      const address = row.appendChild(document.createElement("div"));
      address.className = "site-address";
      address.appendChild(document.createElement("p")).textContent = display;
      if (optimized) address.appendChild(document.createElement("span")).textContent = "전용 최적화";
      button("수정", "edit", () => editRow(origin));
      button("삭제", "delete", () => changeSite({action: "removeSite", origin, fromList: true}));
    }
    row.appendChild(actions);
  }
  if (draft && !draft.isConnected) {
    // Keep the address available for copying if another tab deleted the site.
    list.prepend(draft);
    status.textContent = "다른 곳에서 등록을 해제했습니다. 입력한 주소를 복사하거나 편집을 취소하세요.";
  }
  if (focused) focused.focus({preventScroll: true});
}

function editRow(origin) {
  if (busy) return;
  const index = site.sites.findIndex(s => s.origin === (origin || editing));
  editing = origin;
  status.textContent = "";
  renderList();
  const target = list.children[index]?.querySelector(origin ? "input" : ".edit") || addInput;
  target.focus();
  if (origin) target.select();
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
    const result = await chrome.runtime.sendMessage(managing ? {...msg, fromManage: true} : {...msg, tabId});
    if (!result) throw new Error("등록 결과를 확인할 수 없습니다. 확장 메뉴를 다시 여세요.");
    return result;
  } catch (error) {
    // The worker may have committed the registration before its reply was lost.
    const origin = msg.newOrigin || msg.origin;
    if (msg.newlyGranted && origin) {
      const scripts = await chrome.scripting.getRegisteredContentScripts().catch(() => null);
      if (scripts && !scripts.some(script => script.matches?.includes(origin))) {
        await chrome.permissions.remove({origins: [origin]}).catch(() => {});
      }
    }
    throw error;
  }
}

async function changeSite(msg, open = false) {
  if (busy) return;
  setBusy(true);
  status.textContent = "";
  const origin = msg.newOrigin || msg.origin;
  const requestAccess = msg.action !== "removeSite" && msg.enabled !== false;
  const grant = grantChannel && requestAccess ? {origin, token: crypto.randomUUID()} : null;
  let approved = false;
  try {
    // Keep the request in the click/Enter handler's synchronous call stack.
    if (grant) {
      requesting = grant;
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
    requesting = null;
    approved = msg.newlyGranted;
    const result = await sendChange(grant ? {...msg, grantToken: grant.token} : msg);
    if (!result.ok) throw new Error(result.message);
    showSite(result, managing && !!editing && msg.action !== "editSite");
    if (managing && msg.action === "addSite") addInput.value = "";
    status.textContent = result.message;
    if (open) {
      try {
        const opened = await chrome.runtime.sendMessage({action: "toggle", tabId, origin});
        if (!opened?.active) throw new Error(opened?.message || "영상 창을 열 수 없습니다.");
        window.close();
      } catch (error) {
        endPrompt("사이트를 등록했습니다. " + error.message + " 필요하면 페이지를 새로고침한 뒤 다시 시도하세요.");
      }
    }
  } catch (error) {
    status.textContent = error.message;
  } finally {
    requesting = null;
    if (grant) grantChannel.postMessage({...grant, type: "grantEnd", approved});
    setBusy(false);
    if (refreshAfterChange) {
      refreshAfterChange = false;
      refreshManagement();
    }
  }
}

siteButton.addEventListener("click", () => changeSite({action: site.registered ? "setSiteEnabled" : "addSite", enabled: !site.registered,
  origin: site.origin, newlyGranted: !site.registered && !site.granted}));
$("#confirm").addEventListener("click", () => changeSite({action: "addSite", origin: site.origin, newlyGranted: !site.granted}, true));
$("#cancel").addEventListener("click", () => window.close());
$("#close").addEventListener("click", () => window.close());
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.isComposing || (!editing && registration.hidden && !standalone)) return;
  event.preventDefault();
  if (busy) return;
  if (editing) editRow(null);
  else window.close();
});

function showToggle(result) {
  if (!result.ok) throw new Error(result.message);
  toggle.textContent = result.active ? "일반 탭으로 복구" : "영상 창 열기";
  status.textContent = result.message || "";
}
toggle.addEventListener("click", async () => {
  if (busy) return;
  setBusy(true);
  try {
    showToggle(await chrome.runtime.sendMessage({action: "toggle", tabId}));
  } catch (error) {
    status.textContent = error.message;
  } finally {
    setBusy(false);
  }
});

$("#open-manage").addEventListener("click", async () => {
  if (busy) return;
  setBusy(true);
  try {
    const result = await chrome.runtime.sendMessage({action: "openManage"});
    if (!result?.ok) throw new Error(result?.message || "사이트 관리 페이지를 열 수 없습니다.");
    window.close();
  } catch (error) {
    status.textContent = error.message;
    setBusy(false);
  }
});

async function refreshManagement() {
  if (!managing) return;
  if (busy) {
    refreshAfterChange = true;
    return;
  }
  const version = ++refreshVersion;
  try {
    const result = await chrome.runtime.sendMessage({action: "siteStatus", fromManage: true});
    if (version !== refreshVersion) return;
    if (!result.ok) throw new Error(result.message);
    showSite(result, true);
    setBusy(false);
  } catch (error) {
    if (version === refreshVersion) status.textContent = error.message;
  }
}

async function loadManagement() {
  managing = true;
  document.title = "프레임온 · 사이트 관리";
  document.body.classList.add("manage-page");
  $("h1").appendChild(document.createElement("span")).textContent = "사이트 관리";
  $("#manage").hidden = false;
  const access = $("#open-site-access");
  access.addEventListener("click", async () => {
    access.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({action: "openChromeSiteAccess"});
      if (!result?.ok) throw new Error(result?.message || "Chrome 설정을 열 수 없습니다.");
    } catch (error) {
      status.textContent = error.message;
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
  changes.onmessage = refreshManagement;
  await refreshManagement();
}

async function load() {
  if (standalone) {
    document.body.classList.add("prompt-window");
    $("#menu").hidden = true;
    tabId = Number(params.get("tabId"));
  } else if (params.get("page") === "manage" || await chrome.tabs.getCurrent?.()) {
    return loadManagement();
  } else {
    $("#menu").hidden = false;
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    tabId = tab?.id;
    chrome.commands.getAll().then(commands => {
      const shortcut = commands.find(command => command.name === "toggle")?.shortcut;
      if (shortcut) {
        $("#shortcut").textContent = shortcut.split("+").join(" + ");
        $("footer").hidden = false;
      }
    });
  }
  if (!Number.isInteger(tabId) || tabId <= 0) throw new Error("현재 탭을 찾을 수 없습니다.");
  const [state, result] = await Promise.all([
    !standalone && chrome.runtime.sendMessage({action: "status", tabId}),
    chrome.runtime.sendMessage({action: "siteStatus", tabId})
  ]);
  if (state) showToggle(state);
  if (!result.ok) throw new Error(result.message);
  showSite(result);
  setBusy(false);
  if (standalone) {
    if (!site.origin || site.origin !== params.get("origin")) return endPrompt("탭 주소가 바뀌었습니다. 대상 탭에서 다시 시도하세요.");
    if (site.registered) return endPrompt("이미 등록된 사이트입니다. 대상 탭에서 영상 창을 여세요.");
  }
  if (standalone || (!site.registered && site.prompt?.tabId === tabId && site.prompt.origin === site.origin)) {
    $("#menu").hidden = true;
    status.textContent = "";
    $("#prompt-host").textContent = site.host;
    if (site.sites.some(s => s.origin === site.origin && !s.enabled)) {
      $("#question").replaceChildren($("#prompt-host"), "의 영상 창 기능이 꺼져 있습니다. 다시 켜고 영상 창을 열까요?");
      $("#confirm").textContent = "켜고 영상 창 열기";
    }
    registration.hidden = false;
    $("#confirm").focus();
  }
}
load().catch(error => {
  siteButton.textContent = "사이트를 확인할 수 없어요";
  if (managing) status.textContent = error.message;
  else endPrompt(error.message);
});
