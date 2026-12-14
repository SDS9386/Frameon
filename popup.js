const $ = selector => document.querySelector(selector);
const toggle = $("#toggle");
const siteButton = $("#site");
const status = $("#status");
const list = $("#site-list");
const registration = $("#registration");
const params = new URLSearchParams(location.search);
const standalone = params.get("prompt") === "register";
let site, tabId, editing;
let busy = false;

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
}
chrome.permissions.onAdded?.addListener(change => updateGrants(change, true));
chrome.permissions.onRemoved?.addListener(change => updateGrants(change, false));

function normalizeAddress(input, builtIn) {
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
  if (builtIn.has(url.hostname)) throw new Error("기본 지원 사이트는 별도로 등록할 필요가 없습니다.");
  return url.protocol + "//" + url.hostname + "/*";
}

function setBusy(value) {
  busy = value;
  toggle.disabled = value;
  siteButton.disabled = value || !site?.origin;
  $("#confirm").disabled = $("#cancel").disabled = value;
  for (const control of list.querySelectorAll("button, input")) control.disabled = value;
}

function showSite(result) {
  site = result;
  if (site.active !== undefined) toggle.textContent = site.active ? "일반 탭으로 복구" : "영상 창 열기";
  $("#host").textContent = site.host || "현재 페이지";
  siteButton.textContent = site.origin ? (site.registered ? "사이트 등록 해제" : "이 사이트 추가")
    : site.builtIn ? "기본 지원 사이트" : "이 페이지는 등록할 수 없어요";
  editing = null;
  renderList();
}

function renderList() {
  $("#site-count").textContent = site.sites.length;
  list.replaceChildren();
  if (!site.sites.length) {
    list.appendChild(document.createElement("li")).textContent = "등록된 사이트가 없습니다.";
    return;
  }
  for (const {origin, display} of site.sites) {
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
      const save = () => {
        if (busy) return;
        try {
          const newOrigin = normalizeAddress(input.value, new Set(site.builtInHosts));
          if (newOrigin === origin) throw new Error("변경된 내용이 없습니다.");
          if (site.sites.some(s => s.origin === newOrigin)) throw new Error("이미 등록된 사이트입니다.");
          const grantedOrigins = new Set(site.grantedOrigins);
          const newlyGranted = site.grantsKnown !== false && !grantedOrigins.has(newOrigin) &&
            !grantedOrigins.has(new URL(newOrigin).protocol + "//*/*");
          return changeSite({action: "editSite", oldOrigin: origin, newOrigin, newlyGranted});
        } catch (error) {
          status.textContent = error.message;
          input.focus();
        }
      };
      input.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.isComposing) {
          event.preventDefault();
          save();
        }
      });
      button("저장", "save", save);
      button("취소", "cancel", () => editRow(null));
    } else {
      row.appendChild(document.createElement("p")).textContent = display;
      button("수정", "edit", () => editRow(origin));
      button("삭제", "delete", () => changeSite({action: "removeSite", origin, fromList: true}));
    }
    row.appendChild(actions);
  }
}

function editRow(origin) {
  if (busy) return;
  const index = site.sites.findIndex(s => s.origin === (origin || editing));
  editing = origin;
  status.textContent = "";
  renderList();
  const target = list.children[index].querySelector(origin ? "input" : ".edit");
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
    const result = await chrome.runtime.sendMessage({...msg, tabId});
    if (!result) throw new Error("등록 결과를 확인할 수 없습니다. 확장 메뉴를 다시 여세요.");
    return result;
  } catch (error) {
    // The worker may have committed the registration before its reply was lost.
    const origin = msg.newOrigin || msg.origin;
    if (msg.newlyGranted && origin && !site.builtInHosts.includes(new URL(origin).hostname)) {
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
  try {
    // Keep the request in the click/Enter handler's synchronous call stack.
    if (msg.action !== "removeSite" && !await chrome.permissions.request({origins: [origin]})) {
      status.textContent = msg.action === "editSite" ? "사이트 수정을 취소했습니다." : "사이트 등록을 취소했습니다.";
      if (standalone) {
        endPrompt(status.textContent);
        setTimeout(() => window.close(), 1000);
      }
      return;
    }
    const result = await sendChange(msg);
    if (!result.ok) throw new Error(result.message);
    showSite(result);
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
    setBusy(false);
  }
}

siteButton.addEventListener("click", () => changeSite({action: site.registered ? "removeSite" : "addSite",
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

async function load() {
  if (standalone) {
    document.body.classList.add("prompt-window");
    $("#menu").hidden = true;
    tabId = Number(params.get("tabId"));
  } else {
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
    registration.hidden = false;
    $("#confirm").focus();
  }
}
load().catch(error => {
  siteButton.textContent = "사이트를 확인할 수 없어요";
  endPrompt(error.message);
});
