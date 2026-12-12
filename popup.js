const toggle = document.querySelector("#toggle");
const status = document.querySelector("#status");

async function run(action) {
  toggle.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    if (!tab?.id) throw new Error("현재 탭을 찾을 수 없습니다.");
    const result = await chrome.runtime.sendMessage({action, tabId: tab.id});
    if (!result.ok) throw new Error(result.message);
    toggle.textContent = result.active ? "일반 탭으로 복구" : "영상 창 열기";
    status.textContent = result.message || "";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    toggle.disabled = false;
  }
}

toggle.addEventListener("click", () => run("toggle"));
chrome.commands.getAll().then(commands => {
  const shortcut = commands.find(command => command.name === "toggle")?.shortcut;
  if (shortcut) {
    document.querySelector("#shortcut").textContent = shortcut.split("+").join(" + ");
    document.querySelector("footer").hidden = false;
  }
});
run("status");

const siteButton = document.querySelector("#site");
let site;
let siteTabId;

function showSite(result) {
  site = result;
  document.querySelector("#host").textContent = site.host || (site.origin && new URL(site.origin).hostname) || "현재 페이지";
  siteButton.disabled = !site.origin;
  siteButton.textContent = site.origin ? (site.registered ? "사이트 등록 해제" : "이 사이트 추가")
    : site.builtIn ? "기본 지원 사이트" : "이 페이지는 등록할 수 없어요";
}

siteButton.addEventListener("click", async () => {
  siteButton.disabled = true;
  try {
    if (!site.registered && !await chrome.permissions.request({origins: [site.origin]})) {
      status.textContent = "사이트 등록을 취소했습니다.";
      return;
    }
    const newlyGranted = !site.registered && !site.granted;
    const result = await chrome.runtime.sendMessage({action: site.registered ? "removeSite" : "addSite",
      tabId: siteTabId, origin: site.origin, newlyGranted}).catch(async error => {
      // The worker may have registered the script before its reply was lost.
      if (newlyGranted && site.origin && !site.builtIn) {
        const scripts = await chrome.scripting.getRegisteredContentScripts().catch(() => null);
        if (scripts && !scripts.some(script => script.matches?.includes(site.origin))) {
          await chrome.permissions.remove({origins: [site.origin]}).catch(() => {});
        }
      }
      throw error;
    });
    if (!result.ok) throw new Error(result.message);
    showSite(result);
    status.textContent = result.message;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    siteButton.disabled = false;
  }
});

async function loadSite() {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  if (!tab?.id) throw new Error("현재 탭을 찾을 수 없습니다.");
  siteTabId = tab.id;
  const result = await chrome.runtime.sendMessage({action: "siteStatus", tabId: tab.id});
  if (!result.ok) throw new Error(result.message);
  showSite(result);
}
loadSite().catch(error => {
  siteButton.textContent = "사이트를 확인할 수 없어요";
  status.textContent = error.message;
});
