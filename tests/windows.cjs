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
    const event = {addListener() {}};
    const commands = {onCommand: event, async getAll() { return [{name: "toggle", shortcut: "Ctrl+Shift+M"}]; }};
    const chrome = {
      commands, storage: {local: {}},
      runtime: {onInstalled: event, onStartup: event, onMessage: event, getManifest: () => JSON.parse(read("manifest.json"))},
      tabs: {onRemoved: event, onAttached: event, onUpdated: event,
        async get() { return tab; }, async query() { return [tab]; },
        async sendMessage() { throw new Error("no receiver"); }},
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
    await assert.rejects(worker.inject(1), /이 사이트 추가/);
    const nodes = new Map();
    const document = {querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, {disabled: true, addEventListener(name, fn) { this[name] = fn; }});
      return nodes.get(selector);
    }};
    chrome.runtime.sendMessage = async msg => {
      if (msg.action === "status") return {ok: true};
      if (msg.action === "addSite" && scenario === "disconnect") throw new Error("port disconnected");
      return worker.manageSite(msg).catch(error => ({ok: false, message: error.message}));
    };
    vm.runInNewContext(read("popup.js"), {chrome, document, URL});
    await new Promise(resolve => setImmediate(resolve));
    const button = nodes.get("#site");
    assert.equal(button.disabled, false);
    await button.click();
    assert.equal(granted, ["existing", "concurrent", "inject", "success"].includes(scenario), scenario);
    assert.equal(registered, ["concurrent", "inject", "success"].includes(scenario), scenario);
    if (scenario === "success") {
      assert.match(nodes.get("#status").textContent, /영상 창 열기.*Ctrl\+Shift\+M/);
      assert.doesNotMatch(nodes.get("#status").textContent, /전체화면/);
    }
    if (scenario === "existing") {
      await worker.rollbackGrant("https://www.youtube.com/*", true);
      assert.equal(granted, true);
    }
  }
  console.log("PASS permission rollback preserves existing and registered sites, Korean guidance uses assigned shortcut");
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
  await op(b, "restore");
  console.log("PASS tile failure restores previous bounds and reports an error");
}

async function run() {
  await exercisePermissions();
  const context = await chromium.launchPersistentContext("", {
    channel: "chrome", headless: true, ignoreDefaultArgs: ["--disable-extensions"],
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
