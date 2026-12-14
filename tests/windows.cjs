const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require(process.env.PLAYWRIGHT_PATH || "playwright");

// Model failures between a permission grant and a completed registration.
// The Chrome prompt itself requires a separate interactive smoke test.
async function exercisePermissions() {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const read = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
  const origin = "https://custom.test/*";
  for (const scenario of ["reject", "navigate", "existing", "concurrent", "inject", "disconnect", "success"]) {
    const tab = {id: 1, url: "https://custom.test/watch"};
    let granted = scenario === "existing";
    let registered = false;
    let badge = "!", title = "";
    const event = {addListener() {}};
    const commands = {onCommand: event, async getAll() { return [{name: "toggle", shortcut: "Ctrl+Shift+M"}]; }};
    const chrome = {
      commands, storage: {local: {}},
      action: {
        async getBadgeText() { return badge; }, async getTitle() { return title; },
        async setBadgeText(data) { badge = data.text; }, async setTitle(data) { title = data.title; }
      },
      runtime: {onInstalled: event, onStartup: event, onMessage: event, getManifest: () => JSON.parse(read("manifest.json"))},
      tabs: {onRemoved: event, onAttached: event, onUpdated: event,
        async get() { return tab; }, async query() { return [tab]; },
        async sendMessage() {
          if (scenario === "success") return {ok: true, customOrigin: origin};
          throw new Error("no receiver");
        }},
      permissions: {onRemoved: event, async contains() { return granted; },
        async request() {
          granted = true;
          if (scenario === "navigate") tab.url = "https://other.test/";
          return true;
        },
        async remove({origins}) {
          assert.equal(origins[0], origin);
          granted = false;
          return true;
        }},
      scripting: {
        async getRegisteredContentScripts() { return registered ? [{matches: [origin]}] : []; },
        async registerContentScripts() {
          if (scenario === "concurrent") registered = true;
          if (["existing", "concurrent", "reject"].includes(scenario)) throw new Error("registration failed");
          registered = true;
        },
        async executeScript() { if (scenario === "inject") throw new Error("injection failed"); }
      }
    };
    const worker = vm.runInNewContext(read("background.js") + "\n({manageSite, inject, rollbackGrant, applyBounds})",
      {chrome, importScripts() {}, URL, btoa});
    if (scenario === "success") {
      let calls = 0;
      chrome.windows = {async update(id, bounds) {
        return ++calls === 1 ? {...bounds, width: 480, height: 837} : bounds;
      }};
      assert.equal(await worker.applyBounds(1, {left: 2560, top: 135, width: 720, height: 1256}), true);
      assert.equal(calls, 2);
      console.log("PASS mixed-DPI resize re-applies both dimensions once");
    }
    await assert.rejects(worker.inject(1), error => {
      title = error.message;
      return /이 사이트 추가/.test(title);
    });
    if (scenario === "inject") title = "배치 실패";
    const nodes = new Map();
    const document = {addEventListener() {}, createElement() { return {}; }, querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, {disabled: true, addEventListener(name, fn) { this[name] = fn; },
        querySelectorAll() { return []; }, replaceChildren() {}, appendChild(el) { return el; }});
      return nodes.get(selector);
    }};
    chrome.runtime.sendMessage = async msg => {
      if (msg.action === "status") return {ok: true};
      if (msg.action === "addSite" && scenario === "disconnect") throw new Error("port disconnected");
      return worker.manageSite(msg).catch(error => ({ok: false, message: error.message}));
    };
    vm.runInNewContext(read("popup.js"), {chrome, document, URL, URLSearchParams, location: {search: ""}});
    await new Promise(resolve => setImmediate(resolve));
    const button = nodes.get("#site");
    assert.equal(button.disabled, false);
    await button.click();
    assert.equal(granted, ["existing", "concurrent", "inject", "success"].includes(scenario), scenario);
    assert.equal(registered, ["concurrent", "inject", "success"].includes(scenario), scenario);
    if (scenario === "success") {
      assert.equal(badge, "");
      assert.equal(title, chrome.runtime.getManifest().name);
      assert.match(nodes.get("#status").textContent, /영상 창 열기.*Ctrl\+Shift\+M/);
      assert.doesNotMatch(nodes.get("#status").textContent, /전체화면/);
    }
    if (scenario === "inject") assert.deepEqual([badge, title], ["!", "배치 실패"]);
    if (scenario === "existing") {
      await worker.rollbackGrant("https://www.youtube.com/*", true);
      assert.equal(granted, true);
    }
  }
  console.log("PASS permission rollback preserves existing and registered sites, Korean guidance uses assigned shortcut");
  console.log("PASS cached ready response cannot bypass registration, successful add clears only the matching site error");
}

async function exerciseWindows(worker, context, ids, pages) {
  const op = (id, action = "toggle") => worker.evaluate(([id, action]) => enqueue(() => perform(action, id)), [id, action]);
  const groupTabs = groupIds => worker.evaluate(async ids => {
    const tab = await chrome.tabs.get(ids[0]);
    return chrome.tabs.group({tabIds: ids, createProperties: {windowId: tab.windowId}});
  }, groupIds);
  const state = () => worker.evaluate(async ids => {
    const {windowId} = await chrome.tabs.get(ids[0]);
    return (await chrome.tabs.query({windowId})).filter(t => ids.includes(t.id)).map(t => [t.id, t.groupId]);
  }, ids);
  const [a, b, c, d] = ids;
  await worker.evaluate(id => Promise.all(Array.from({length: 5}, () => enqueue(() => perform("toggle", id)))), b);
  await pages[1].waitForTimeout(300);
  assert.equal((await op(b, "status")).active, true);
  assert.equal(await pages[1].locator("#movie_player:popover-open").count(), 1);
  await op(b, "restore");
  console.log("PASS queued rapid toggles retain the newest popup record");

  const group = await groupTabs([a, b, c]);
  for (const id of [b, c]) {
    await op(id);
    await op(id, "restore");
    assert.deepEqual(await state(), ids.map((id, i) => [id, i < 3 ? group : -1]));
  }
  // Move the group right by putting its former right neighbor before it.
  await op(b);
  await worker.evaluate(async ([a,d]) => chrome.tabs.move(d, {index: (await chrome.tabs.get(a)).index}), [a,d]);
  await op(b, "restore");
  assert.deepEqual((await state()).slice(0, 4), [[d, -1], [a, group], [b, group], [c, group]]);
  await worker.evaluate(async ([c,d]) => chrome.tabs.move(d, {index: (await chrome.tabs.get(c)).index}), [c,d]);
  assert.deepEqual((await state()).map(([id]) => id), ids);
  console.log("PASS moved group keeps internal neighbor order");
  await worker.evaluate(ids => chrome.tabs.ungroup(ids), [a, b, c]);
  await op(b);
  const collision = await groupTabs([a, c]);
  await op(b, "restore");
  const after = await state();
  assert.equal(after.length, ids.length);
  assert.equal(after.find(([id]) => id === b)[1], -1);
  assert.deepEqual(after.filter(([, g]) => g === collision).map(([id]) => id), [a, c]);
  await worker.evaluate(async ([a,b,c]) => {
    await chrome.tabs.ungroup([a, c]);
    await chrome.tabs.move(b, {index: (await chrome.tabs.get(a)).index + 1});
  }, [a,b,c]);
  console.log("PASS group membership, order and new group boundaries during restore");

  for (const closePopup of [true, false]) {
    const temporary = await context.newPage();
    await temporary.goto("https://www.youtube.com/watch?v=extra");
    const extra = await worker.evaluate(async anchor => {
      const tab = (await chrome.tabs.query({active: true, lastFocusedWindow: true}))[0];
      await chrome.tabs.move(tab.id, {index: (await chrome.tabs.get(anchor)).index});
      return tab.id;
    }, closePopup ? b : a);
    const detached = closePopup ? [extra, b, c] : [a, b, c];
    for (const id of detached) await op(id);
    await temporary.close();
    for (const id of [b, c, a]) if (detached.includes(id)) await op(id, "restore");
    assert.deepEqual((await state()).map(([id]) => id), ids);
  }
  console.log("PASS closing a floating tab or an adjacent anchor preserves remaining order");

  let requests = 0;
  await pages[3].route("https://landing.test/**", route => {
    if (route.request().isNavigationRequest()) requests++;
    return route.fulfill({contentType: "text/html", body: "<p>Landing</p>"});
  });
  await op(d);
  await pages[3].goto("https://landing.test/new");
  await pages[3].waitForTimeout(800);
  assert.equal((await op(d, "status")).active, false);
  assert.equal(requests, 1);
  assert.equal(await pages[3].evaluate(() => performance.getEntriesByType("navigation")[0].type), "navigate");
  await pages[3].goto("https://www.youtube.com/watch?v=D");
  console.log("PASS navigation to an unsupported document does not reload it");

  await op(b);
  const result = await worker.evaluate(async id => {
    const win = (await record(id)).popup;
    const bounds = async () => {
      const {left, top, width, height, state} = await chrome.windows.get(win);
      return [left, top, width, height, state];
    };
    const before = await bounds();
    await enqueue(() => perform("tile", id, {left: 0, top: 0, width: 20, height: 20})).catch(e => report(id, e));
    const after = await bounds();
    const status = await perform("status", id);
    return {before, after, status, badge: await chrome.action.getBadgeText({tabId: id})};
  }, b);
  assert.deepEqual(result.after, result.before);
  assert.equal(result.badge, "!");
  assert.match(result.status.message, /배치할 수 없습니다/);
  for (const state of ["maximized", "fullscreen", "minimized"]) {
    const rollback = await worker.evaluate(async ([id, state]) => {
      const win = (await record(id)).popup;
      const bounds = async () => {
        const {left, top, width, height} = await chrome.windows.get(win);
        return [left, top, width, height];
      };
      await chrome.windows.update(win, {left: 75, top: 85, width: 500, height: 312});
      const before = await bounds();
      await chrome.windows.update(win, {state});
      const failed = await enqueue(() => perform("tile", id, {left: 0, top: 0, width: 20, height: 20}))
        .then(() => false, () => true);
      const previous = (await chrome.windows.get(win)).state;
      await chrome.windows.update(win, {state: "normal"});
      return {failed, previous, before, after: await bounds()};
    }, [b, state]);
    assert.ok(rollback.failed);
    assert.equal(rollback.previous, state);
    assert.deepEqual(rollback.after, rollback.before);
  }
  console.log("PASS failed tile preserves normal bounds under maximized, fullscreen and minimized states");
  await op(b, "restore");
  console.log("PASS tile failure restores previous bounds and reports an error");
}

async function exerciseRaces(worker, context, id, page) {
  const op = action => worker.evaluate(([action,id]) => enqueue(() => perform(action,id)), [action,id]);
  for (const stayInPopup of [false, true]) {
    await page.goto("https://www.youtube.com/watch?v=cached" + stayInPopup);
    await page.evaluate(() => {
      window.addEventListener("pageshow", e => { window.restored = e.persisted; });
      const button = document.querySelector("#movie_player").appendChild(document.createElement("button"));
      button.className = "ytp-fullscreen-button";
      button.textContent = "Full";
      button.onclick = () => { window.clicked = true; };
    });
    await op("toggle");
    await page.goto("https://www.youtube.com/watch?v=next");
    await page.locator("#movie_player:popover-open").waitFor({timeout: 3000});
    if (!stayInPopup) await op("restore");
    await page.evaluate(() => history.back());
    await page.waitForFunction(() => window.restored, null, {timeout: 4000});
    if (stayInPopup) {
      await page.locator("#movie_player:popover-open").waitFor({timeout: 3000});
      await op("restore");
    }
    assert.equal(await page.locator(":popover-open").count(), 0);
    await page.locator("button").click();
    assert.equal(await page.evaluate(() => window.clicked), true);
  }
  console.log("PASS BFCache resumes in a popup only and releases normal-tab fullscreen controls");

  let requests = 0;
  await page.route("https://slow.test/**", route => {
    if (route.request().isNavigationRequest()) {
      requests++;
      return route.fulfill({contentType: "text/html", body: '<img src="/slow.png">'});
    }
    return page.waitForTimeout(600).then(() => route.abort()).catch(() => {});
  });
  for (const action of ["restore", "toggle"]) {
    await op("toggle");
    await page.goto("https://slow.test/" + action, {waitUntil: "domcontentloaded"});
    assert.equal(await worker.evaluate(async id => (await chrome.tabs.get(id)).status, id), "loading");
    await op(action);
    await page.waitForLoadState("load");
    assert.equal(await page.evaluate(() => performance.getEntriesByType("navigation")[0].type), "navigate");
    await page.goto("https://www.youtube.com/watch?v=loaded");
  }
  assert.equal(requests, 2);
  console.log("PASS direct restore and toggle do not reload an unsupported document in flight");

  await op("toggle");
  const time = await page.evaluate(() => performance.timeOrigin);
  await worker.evaluate(async id => {
    const send = chrome.tabs.sendMessage;
    chrome.tabs.sendMessage = async (tabId, msg, options) => {
      if (tabId === id && msg.method === "stop") throw new Error("content script unloaded");
      return send(tabId, msg, options);
    };
    try { await enqueue(() => perform("restore", id)); }
    finally { chrome.tabs.sendMessage = send; }
  }, id);
  await page.waitForFunction(t => performance.timeOrigin !== t, time, {timeout:4000});
  await page.waitForLoadState("load");
  assert.equal(await page.locator(":popover-open").count(), 0);
  console.log("PASS loss of the active script in a loaded document still triggers cleanup by reload");

  const manual = await worker.evaluate(async id => {
    const {windowId,index} = await chrome.tabs.get(id);
    await chrome.tabs.update(id, {pinned: true});
    await enqueue(() => perform("toggle",id));
    const moved = chrome.tabs.move(id, {windowId,index: -1});
    const restoring = enqueue(() => perform("restore",id));
    const before = await moved;
    await restoring;
    const after = await chrome.tabs.get(id);
    await chrome.tabs.update(id, {pinned:false});
    await chrome.tabs.move(id, {index});
    return [[before.index,before.pinned],[after.index,after.pinned]];
  }, id);
  assert.equal(manual[0][1], false);
  assert.deepEqual(manual[1], manual[0]);
  console.log("PASS manual attach racing a restore preserves the chosen position and pin");

  const transfer = await worker.evaluate(async id => {
    const {windowId,index} = await chrome.tabs.get(id);
    const other = await chrome.windows.create({type:"normal",url:"about:blank"});
    const create = chrome.windows.create;
    chrome.windows.create = async options => {
      await chrome.tabs.move(id, {windowId:other.id,index:-1});
      return create(options);
    };
    try {
      const error = await enqueue(() => perform("toggle",id)).then(() => "", e => e.message);
      return {error, inOther:(await chrome.tabs.get(id)).windowId === other.id, active:!!await record(id)};
    } finally {
      chrome.windows.create = create;
      await chrome.tabs.move(id, {windowId,index});
      await chrome.windows.remove(other.id);
    }
  }, id);
  assert.match(transfer.error, /다른 창/);
  assert.ok(transfer.inOther && !transfer.active);
  console.log("PASS an external attach during popup creation wins over the stale source");

  const anchor = await context.newPage();
  await anchor.goto("https://www.youtube.com/watch?v=origin");
  const anchorId = await worker.evaluate(async () => (await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0].id);
  const tmp = await context.newPage();
  await tmp.goto("https://www.youtube.com/watch?v=close");
  const outcome = await worker.evaluate(async anchorId => {
    const [tab] = await chrome.tabs.query({active:true,lastFocusedWindow:true});
    const origin = await chrome.windows.create({type:"normal",tabId:anchorId});
    await chrome.tabs.move(tab.id, {windowId:origin.id,index:-1});
    await enqueue(() => perform("toggle",tab.id));
    const move = chrome.tabs.move;
    chrome.tabs.move = async (id, options) => {
      chrome.tabs.move = move;
      await chrome.windows.remove(origin.id);
      return move(id, options);
    };
    try {
      const result = await enqueue(() => perform("restore", tab.id));
      const current = await chrome.tabs.get(tab.id);
      return [result.active, current.windowId !== origin.id, (await chrome.windows.get(current.windowId)).type];
    } finally { chrome.tabs.move = move; }
  }, anchorId);
  assert.deepEqual(outcome, [false,true,"normal"]);
  await tmp.close();
  console.log("PASS losing the origin during tabs.move falls back to a new normal window");
}

// Run real extension pages, script registration and tab moves in a disposable profile.
// Only the native permission decisions and toolbar-opening result are simulated.
async function exerciseSites() {
  const fs = require("node:fs");
  const source = path.resolve(__dirname, "..");
  const fixture = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "frameon-sites-"));
  const custom = "https://custom.test/*", other = "https://other.test/*";
  const idn = "https://" + new URL("https://한글.test").hostname + "/*";
  const long = "https://" + ("a".repeat(60) + ".").repeat(3) + "test/*";
  let context;
  try {
    fs.cpSync(source, fixture, {recursive: true, filter: file => !["tests", ".git"].includes(path.basename(file))});
    const manifest = require(path.join(source, "manifest.json"));
    fs.writeFileSync(path.join(fixture, "manifest.json"), JSON.stringify({...manifest,
      host_permissions: [custom, other, idn, long, "http://custom.test/*", "https://www.youtube.com/*"]}));
    context = await chromium.launchPersistentContext("", {channel: "chrome", headless: true,
      ignoreDefaultArgs: ["--disable-extensions"], args: ["--enable-unsafe-extension-debugging"]});
    context.setDefaultTimeout(5000);
    const browser = await context.browser().newBrowserCDPSession();
    const {id} = await browser.send("Extensions.loadUnpacked", {path: fixture});
    const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
    const popupURL = "chrome-extension://" + id + "/popup.html";
    await context.route(/^https?:/, r => r.fulfill({contentType: "text/html",
      body: r.request().url().includes("empty") ? "<main>Empty</main>" : "<video controls></video>"}));
    const makeTab = async url => {
      const page = await context.newPage();
      await page.goto(url);
      const tab = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url), url);
      return {page, id: tab.id};
    };
    const a = await makeTab("https://custom.test/watch");
    const b = await makeTab("https://other.test/empty");
    const builtIn = await makeTab("https://www.youtube.com/watch?v=builtin");
    await worker.evaluate(async () => {
      await pending;
      const storage = chrome.storage.session;
      await storage.set({grants: []});
      chrome.permissions.getAll = async () => ({origins: (await storage.get("grants")).grants});
      chrome.permissions.contains = async ({origins: [o]}) => (await chrome.permissions.getAll()).origins.includes(o);
      chrome.permissions.remove = async ({origins: [o]}) => {
        const {grants} = await storage.get("grants");
        await storage.set({grants: grants.filter(g => g !== o)});
        return grants.includes(o);
      };
      const register = chrome.scripting.registerContentScripts.bind(chrome.scripting);
      chrome.scripting.registerContentScripts = async scripts => {
        if (globalThis.rejectRegistration) throw new Error("registration failed");
        return register(scripts);
      };
    });
    const setGrants = grants => worker.evaluate(grants => chrome.storage.session.set({grants}), grants);
    const state = () => worker.evaluate(async () => {
      await pending;
      return {grants: (await chrome.permissions.getAll()).origins.sort(),
        sites: (await listRegisteredSites()).map(s => s.origin).sort(),
        active: [...activeTabsCache], prompt: pendingPrompt, window: promptWindowId};
    });
    const shortcut = (target, mode = "success", command = "toggle") => worker.evaluate(async ({target, mode, command}) => {
      const tab = await chrome.tabs.get(target);
      const calls = [];
      chrome.action.openPopup = mode === "unsupported" ? undefined : async options => {
        calls.push(options.windowId);
        if (mode === "reject") throw new Error("denied");
      };
      if (mode === "cold") registeredCache = null;
      const done = onCommand(command, tab);
      const sync = calls.length;
      await done;
      return {sync, calls, windowId: tab.windowId, promptWindowId};
    }, {target, mode, command});
    const popup = async (target, mode = "") => {
      const p = await context.newPage();
      await p.setViewportSize({width: 288, height: 600});
      await p.addInitScript(({target, mode}) => {
        chrome.tabs.query = async () => [{id: target}];
        window.requests = [];
        chrome.permissions.remove = async ({origins: [o]}) => {
          const {grants} = await chrome.storage.session.get("grants");
          await chrome.storage.session.set({grants: grants.filter(g => g !== o)});
          return grants.includes(o);
        };
        chrome.permissions.request = async ({origins: [o]}) => {
          requests.push({origin: o, sync: !!window.inClick});
          if (mode === "deny") return false;
          const {grants} = await chrome.storage.session.get("grants");
          await chrome.storage.session.set({grants: [...new Set([...grants, o])]});
          return true;
        };
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = async msg => {
          if (msg.action === "editSite" && mode === "disconnect") throw new Error("port disconnected");
          const result = await send(msg);
          if (msg.action === "editSite" && mode === "lost-reply") throw new Error("lost reply");
          return result;
        };
      }, {target, mode});
      await p.goto(popupURL);
      await p.waitForFunction(() => !document.querySelector("#toggle").disabled);
      assert.equal(await p.evaluate(() => Array.isArray(window.requests)), true);
      return p;
    };
    const click = async (p, selector) => p.locator(selector).evaluate(el => {
      window.inClick = true;
      el.click();
      el.click();
      window.inClick = false;
    });
    const idle = p => p.waitForFunction(() => !document.querySelector("#toggle").disabled);
    const text = p => p.locator("#status").textContent();
    const fits = async p => assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= 288));
    const manage = async (target, mode) => {
      const p = await popup(target, mode);
      assert.equal(await p.locator("#manage").evaluate(el => el.open), false);
      await p.locator("summary").click();
      return p;
    };
    const edit = async (p, value) => {
      await p.locator(".edit").first().click();
      await p.locator("#site-list input").fill(value);
      await click(p, ".save");
      await idle(p);
    };

    const call = await shortcut(a.id);
    assert.equal(call.sync, 1);
    assert.deepEqual(call.calls, [call.windowId]);
    let p = await popup(a.id);
    assert.equal(await p.evaluate(() => document.activeElement.id), "confirm");
    assert.equal(await p.locator("#prompt-host").textContent(), "custom.test");
    await fits(p);
    assert.equal((await state()).prompt, null);
    await Promise.all([p.waitForEvent("close"), p.locator("#cancel").click()]);
    assert.deepEqual((await state()).grants, []);
    assert.equal(await worker.evaluate(id => chrome.action.getBadgeText({tabId: id}), a.id), "");
    console.log("PASS synchronous toolbar shortcut, one-shot confirmation, focus and cancellation without a grant or badge");

    const first = await shortcut(a.id, "reject");
    assert.ok(first.promptWindowId);
    const second = await shortcut(b.id, "unsupported");
    assert.equal(second.promptWindowId, first.promptWindowId);
    const cold = await shortcut(a.id, "cold");
    assert.equal(cold.sync, 0);
    assert.equal(cold.promptWindowId, first.promptWindowId);
    const standalone = context.pages().find(page => page.url().startsWith(popupURL + "?"));
    await standalone.waitForURL("**/popup.html?prompt=register&tabId=" + a.id + "&**");
    await standalone.locator("#confirm").waitFor();
    assert.equal(await standalone.locator("#menu").isVisible(), false);
    await Promise.all([standalone.waitForEvent("close"), standalone.keyboard.down("Escape")]);
    assert.equal((await state()).window, null);
    assert.deepEqual((await state()).grants, []);
    assert.equal((await shortcut(builtIn.id)).sync, 0);
    await shortcut(builtIn.id);
    await worker.evaluate(async () => {
      const tab = await chrome.tabs.create({url: "chrome://settings/"});
      await onCommand("toggle", {...tab, url: "chrome://settings/"});
      await chrome.tabs.remove(tab.id);
    });
    assert.equal((await state()).window, null);
    assert.equal((await shortcut(a.id, "success", "tile")).sync, 0);
    assert.equal((await state()).prompt, null);
    console.log("PASS rejected, unavailable and cold shortcuts reuse one confirmation window, Escape and restricted routes skip prompts");

    await shortcut(a.id);
    await worker.evaluate(() => { pendingPrompt.expiresAt = Date.now() - 1; });
    p = await popup(a.id);
    assert.equal(await p.locator("#registration").isVisible(), false);
    await p.close();
    const stale = async (tabId, origin, message) => {
      const page = await context.newPage();
      await page.goto(popupURL + "?prompt=register&tabId=" + tabId + "&origin=" + encodeURIComponent(origin));
      await page.locator("#close").waitFor();
      assert.match(await text(page), message);
      assert.equal(await page.locator("#confirm").isVisible(), false);
      await page.close();
    };
    await stale(a.id, other, /주소가 바뀌었습니다/);
    const closed = await makeTab("https://custom.test/closed");
    await closed.page.close();
    await stale(closed.id, custom, /탭이 닫혔습니다/);
    const badge = await worker.evaluate(async id => {
      const create = chrome.windows.create;
      chrome.action.openPopup = async () => { throw new Error("unavailable"); };
      chrome.windows.create = async () => { throw new Error("unavailable"); };
      try {
        await onCommand("toggle", await chrome.tabs.get(id));
        return [await chrome.action.getBadgeText({tabId: id}), await chrome.action.getTitle({tabId: id})];
      } finally {
        chrome.windows.create = create;
      }
    }, a.id);
    assert.equal(badge[0], "!");
    assert.match(badge[1], /이 사이트 추가/);
    console.log("PASS expired, navigated and closed targets cannot register, and failure of both prompt paths reports an error");

    for (const mode of ["deny", "reject", "success"]) {
      await shortcut(a.id);
      p = await popup(a.id, mode);
      await worker.evaluate(reject => { globalThis.rejectRegistration = reject; }, mode === "reject");
      if (mode === "success") {
        await Promise.all([p.waitForEvent("close"), click(p, "#confirm")]);
        await a.page.locator("video:popover-open").waitFor();
        assert.deepEqual((await state()).active, [a.id]);
        assert.deepEqual((await state()).sites, [custom]);
      } else {
        await click(p, "#confirm");
        await idle(p);
        assert.deepEqual(await p.evaluate(() => requests), [{origin: custom, sync: true}]);
        assert.deepEqual((await state()).grants, []);
        assert.deepEqual((await state()).sites, []);
        await p.close();
      }
    }
    await stale(a.id, custom, /이미 등록된 사이트입니다/);
    assert.equal(await worker.evaluate(id => chrome.action.getBadgeText({tabId: id}), a.id), "");
    assert.equal((await shortcut(a.id)).sync, 0);
    assert.deepEqual((await state()).active, []);
    assert.equal((await shortcut(a.id)).sync, 0);
    await shortcut(b.id);
    p = await popup(b.id);
    await click(p, "#confirm");
    await idle(p);
    assert.match(await text(p), /등록했습니다.*새로고침/);
    assert.equal(await p.locator("#registration").isVisible(), false);
    assert.deepEqual((await state()).grants, [custom, other]);
    assert.deepEqual((await state()).sites, [custom, other]);
    await p.close();
    console.log("PASS confirmation requests synchronously once, rolls back failure, opens a video and retains registration without video");

    p = await manage(b.id);
    assert.equal(await p.locator("#site-count").textContent(), "2");
    assert.deepEqual(await p.locator("#site-list p").allTextContents(), ["https://custom.test", "https://other.test"]);
    await click(p, '.delete[aria-label^="https://custom.test"]');
    await idle(p);
    assert.deepEqual((await state()).active, []);
    assert.deepEqual((await state()).sites, [other]);
    assert.equal(await p.locator("#site").textContent(), "사이트 등록 해제");
    await click(p, ".delete");
    await idle(p);
    assert.equal(await p.locator("#site").textContent(), "이 사이트 추가");
    assert.equal(await p.locator("#site-list").textContent(), "등록된 사이트가 없습니다.");
    assert.deepEqual((await state()).grants, []);
    await p.close();
    console.log("PASS list removal restores another site's popup and updates current-site controls and empty state");

    await setGrants([custom, other]);
    await worker.evaluate(async ({a, b, custom, other}) => {
      for (const [tabId, origin] of [[a, custom], [b, other]]) await enqueue(() => manageSite({action: "addSite", tabId, origin}));
      await enqueue(() => perform("toggle", a));
    }, {a: a.id, b: b.id, custom, other});
    p = await manage(b.id);
    await p.locator(".edit").first().click();
    const input = p.locator("#site-list input");
    assert.equal(await input.inputValue(), "https://custom.test");
    for (const [value, message] of [["not a url", "올바른 사이트 주소를 입력하세요."],
      ["chrome://settings", "등록할 수 없는 주소입니다."], ["chromewebstore.google.com", "등록할 수 없는 주소입니다."],
      ["www.youtube.com", "기본 지원 사이트는 별도로 등록할 필요가 없습니다."],
      ["custom.test:8443/watch", "변경된 내용이 없습니다."], ["other.test", "이미 등록된 사이트입니다."]]) {
      await input.fill(value);
      await input.press("Enter");
      assert.equal(await text(p), message);
      const response = await worker.evaluate(async ({oldOrigin, newOrigin}) => {
        try { await enqueue(() => editSite({oldOrigin, newOrigin})); } catch (error) { return error.message; }
      }, {oldOrigin: custom, newOrigin: value});
      assert.equal(response, message);
    }
    assert.deepEqual(await p.evaluate(() => requests), []);
    await input.press("Escape");
    assert.equal(await input.count(), 0);
    await p.close();
    console.log("PASS client and worker reject malformed, restricted, built-in, duplicate and unchanged edits before permission requests");

    for (const mode of ["deny", "reject", "existing", "late-grant", "disconnect"]) {
      const before = ["existing", "late-grant"].includes(mode) ? [custom, idn, other].sort() : [custom, other];
      await setGrants(mode === "late-grant" ? [custom, other] : before);
      await worker.evaluate(reject => { globalThis.rejectRegistration = reject; }, ["reject", "existing", "late-grant"].includes(mode));
      p = await manage(b.id, mode);
      if (mode === "late-grant") {
        await setGrants(before);
        await p.evaluate(origin => updateGrants({origins: [origin]}, true), idn);
      }
      await edit(p, " 한글.test:8443/v?q=1#x ");
      assert.deepEqual(await p.evaluate(() => requests), [{origin: idn, sync: true}]);
      assert.deepEqual((await state()).grants, before);
      assert.deepEqual((await state()).sites, [custom, other]);
      assert.deepEqual((await state()).active, [a.id]);
      if (mode === "deny") assert.equal(await text(p), "사이트 수정을 취소했습니다.");
      await p.close();
    }
    console.log("PASS denied, failed and disconnected edits preserve the old active site and roll back only new grants");

    p = await manage(b.id);
    await p.locator(".edit").first().click();
    await p.locator("#site-list input").fill(" 한글.test:8443/v?q=1#x ");
    await p.locator("#site-list input").press("Enter");
    await idle(p);
    assert.deepEqual((await state()).grants, [idn, other].sort());
    assert.deepEqual((await state()).sites, [idn, other].sort());
    assert.deepEqual((await state()).active, []);
    await p.close();
    p = await manage(b.id, "lost-reply");
    await edit(p, long);
    assert.deepEqual((await state()).grants, [idn, long].sort());
    assert.deepEqual((await state()).sites, [idn, long].sort());
    await p.close();
    p = await manage(b.id);
    await fits(p);
    await p.locator(".edit").first().click();
    await fits(p);
    await p.locator("input").fill("http://custom.test:8080/video");
    await click(p, ".save");
    await idle(p);
    await fits(p);
    assert.deepEqual(await p.locator("#site-list p").allTextContents(), ["http://custom.test", idn.slice(0, -2)]);
    await p.close();
    console.log("PASS atomic edit restores the old popup, normalizes IDN and ports, retains committed grants and fits 288px");

    await worker.evaluate(async ({id, origin}) => {
      await report(id, new Error(unregisteredMessage(origin)));
      chrome.scripting.executeScript = async () => { throw new Error("injection failed"); };
    }, {id: a.id, origin: custom});
    p = await manage(a.id);
    await edit(p, custom);
    assert.match(await text(p), /새로고침/);
    assert.equal(await p.locator("#site").textContent(), "사이트 등록 해제");
    assert.equal(await worker.evaluate(id => chrome.action.getBadgeText({tabId: id}), a.id), "");
    assert.deepEqual((await state()).sites, [custom, idn].sort());
    assert.deepEqual((await state()).grants, [custom, idn].sort());
    await p.close();
    console.log("PASS edited origin keeps registration and clears its stale badge when immediate injection fails");
  } finally {
    await context?.close();
    fs.rmSync(fixture, {recursive: true, force: true});
  }
}

async function run() {
  await exercisePermissions();
  await exerciseSites();
  const context = await chromium.launchPersistentContext("", {
    channel: "chrome", headless: true, ignoreDefaultArgs: ["--disable-extensions", "--disable-back-forward-cache"],
    args: ["--enable-unsafe-extension-debugging"]
  });
  try {
    const manager = await context.newPage();
    await manager.goto("chrome://extensions");
    const developer = manager.locator("#devMode");
    if (!await developer.evaluate(el => el.checked)) await developer.click();
    const browser = await context.browser().newBrowserCDPSession();
    const {id} = await browser.send("Extensions.loadUnpacked", {path: path.resolve(__dirname, "..")});
    const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
    const badge = await worker.evaluate(async () => {
      const [open] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
      await report(open.id, new Error("test"));
      const badge = await chrome.action.getBadgeText({tabId: open.id});
      const tab = await chrome.tabs.create({active: false});
      await chrome.tabs.remove(tab.id);
      await report(tab.id, new Error("closed"));
      return badge;
    });
    assert.equal(badge, "!");
    console.log("PASS badge reporting on open and already closed tabs");
    await context.route("https://www.youtube.com/**", r => r.fulfill({
      contentType: "text/html", body: '<div id="movie_player"><video controls></video></div>'
    }));

    const ids = [], pages = [];
    for (const name of "ABCDE") {
      const previous = await worker.evaluate(async () => (await chrome.tabs.query({})).map(t => t.id));
      const page = await context.newPage();
      await page.goto("https://www.youtube.com/watch?v=" + name);
      const tab = await worker.evaluate(async old => (await chrome.tabs.query({})).find(t => !old.includes(t.id)), previous);
      ids.push(tab.id);
      pages.push(page);
    }
    const orders = [[1, 2, 3], [1, 3, 2], [2, 1, 3], [2, 3, 1], [3, 1, 2], [3, 2, 1]];
    for (const opened of orders) {
      for (const closed of orders) {
        const restored = await worker.evaluate(async ({ids, opened, closed}) => {
          const original = await chrome.tabs.get(ids[0]);
          for (const i of opened) await enqueue(() => perform("toggle", ids[i]));
          for (const i of closed) await enqueue(() => perform("restore", ids[i]));
          return (await chrome.tabs.query({windowId: original.windowId})).map(t => t.id).filter(id => ids.includes(id));
        }, {ids, opened, closed});
        assert.deepEqual(restored, ids, "open order " + opened + ", restore order " + closed);
      }
    }
    console.log("PASS all 36 three-window detach/restore order combinations");

    await exerciseWindows(worker, context, ids, pages);
    await exerciseRaces(worker, context, ids[3], pages[3]);

    const pinned = await worker.evaluate(async ids => {
      for (const i of [0, 1, 2]) await chrome.tabs.update(ids[i], {pinned: true});
      for (const i of [1, 2, 3]) await enqueue(() => perform("toggle", ids[i]));
      for (const i of [2, 1, 3]) await enqueue(() => perform("restore", ids[i]));
      const tab = await chrome.tabs.get(ids[0]);
      return (await chrome.tabs.query({windowId: tab.windowId})).filter(t => ids.includes(t.id)).map(t => [t.id, t.pinned]);
    }, ids);
    assert.deepEqual(pinned, ids.map((id, index) => [id, index < 3]));
    console.log("PASS pinned and unpinned tabs restore in order");

    const [origin, solo] = await worker.evaluate(async ids => {
      const solo = await chrome.windows.create({tabId: ids[4], type: "normal"});
      const origin = await chrome.tabs.get(ids[0]);
      for (const id of [ids[0], ids[4]]) await enqueue(() => perform("toggle", id));
      return [origin, solo.id];
    }, ids);
    const testIndices = [0, 4];
    const times = await Promise.all(testIndices.map(i => pages[i].evaluate(() => performance.timeOrigin)));
    await manager.locator("extensions-item").filter({hasText: "프레임온"}).locator("#dev-reload-button").click();
    for (const [index, time] of times.entries()) {
      const page = pages[testIndices[index]];
      await page.waitForFunction(old => performance.timeOrigin !== old, time);
      await page.locator("#movie_player:popover-open").waitFor();
    }
    await pages[0].keyboard.press("Escape");
    const hint = pages[4].locator("body > div[popover]:popover-open:not(#movie_player)");
    const opacity = () => hint.evaluate(el => getComputedStyle(el).opacity);
    await pages[4].mouse.move(100, 180);
    assert.equal(await opacity(), "0");
    await pages[4].mouse.move(100, 15);
    assert.equal(await opacity(), "1");
    assert.equal(await hint.evaluate(el => getComputedStyle(el).pointerEvents), "none");
    await pages[4].mouse.move(100, 180);
    assert.equal(await opacity(), "0");
    await pages[4].keyboard.press("Escape");
    for (const i of testIndices) await pages[i].waitForFunction(() => !document.querySelector("body > div[popover]"));
    const inspect = await context.newPage();
    await inspect.goto("chrome-extension://" + id + "/popup.html");
    const results = await inspect.evaluate(async ids => Promise.all(ids.map(async id => {
      const tab = await chrome.tabs.get(id);
      return {windowId: tab.windowId, index: tab.index, type: (await chrome.windows.get(tab.windowId)).type};
    })), testIndices.map(i => ids[i]));
    assert.equal(results[0].windowId, origin.windowId);
    assert.equal(results[0].index, origin.index);
    assert.equal(results[1].type, "normal");
    assert.notEqual(results[1].windowId, solo);
    assert.equal(await inspect.evaluate(async () => Object.keys(await chrome.storage.local.get(null))
      .filter(k => k.startsWith("window-tab-")).length), 0);
    console.log("PASS real extension reload, Esc, top-edge hint, closed origin and record cleanup");
  } finally {
    await context.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
