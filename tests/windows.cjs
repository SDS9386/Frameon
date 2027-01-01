const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require(process.env.PLAYWRIGHT_PATH || "playwright");

async function clickWithMovement(page, button) {
  await button.hover();
  const box = await button.boundingBox();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 1, box.y + box.height / 2);
  await page.mouse.up();
}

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
    const saved = {};
    const chrome = {
      commands, storage: {local: {async get() { return saved; }, async set(data) { Object.assign(saved, data); }}},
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
        async executeScript() {
          if (scenario === "inject") throw new Error("injection failed");
          return [{documentId: "fixture", result: new URL(tab.url).origin}];
        }
      }
    };
    const worker = vm.runInNewContext(read("background.js") + "\n({manageSite, inject, rollbackGrant, applyBounds, onGrantMessage})",
      {chrome, importScripts() {}, URL, btoa, setTimeout, clearTimeout});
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
    // These failures belong to a known writer, including a disconnected
    // addSite call whose grantFailed is the first message to reach the queue.
    vm.runInNewContext(read("popup.js"), {chrome, document, URL, URLSearchParams, location: {search: ""},
      window: {addEventListener() {}}, crypto: require("node:crypto"),
      BroadcastChannel: class { postMessage(data) { worker.onGrantMessage({data}); } }});
    await new Promise(resolve => setImmediate(resolve));
    const button = nodes.get("#site");
    assert.equal(button.disabled, false);
    await button.click();
    assert.equal(granted, ["existing", "concurrent", "inject", "success"].includes(scenario), scenario);
    assert.equal(registered, ["concurrent", "inject", "success"].includes(scenario), scenario);
    assert.deepEqual([...(saved["saved-sites"] || [])], ["inject", "success"].includes(scenario) ? [origin] : [], scenario);
    if (scenario === "success") {
      assert.equal(badge, "");
      assert.equal(title, chrome.runtime.getManifest().name);
      assert.match(nodes.get("#status").textContent, /영상 창 열기.*Ctrl\+Shift\+M/);
      assert.doesNotMatch(nodes.get("#status").textContent, /전체화면/);
    }
    if (scenario === "inject") assert.deepEqual([badge, title], ["!", "배치 실패"]);
    if (scenario === "existing") {
      await worker.rollbackGrant("https://www.youtube.com/*", false);
      await worker.rollbackGrant("https://*/*", true);
      assert.equal(granted, true);
    }
  }
  console.log("PASS permission rollback preserves existing and registered sites, Korean guidance uses assigned shortcut");
  console.log("PASS cached ready response cannot bypass registration, successful add clears only the matching site error");
}

async function exerciseSiteSync() {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const read = name => fs.readFileSync(path.join(__dirname, "..", name), "utf8");
  const fail = "https://failed.test/*", valid = "https://allowed.test/*", stale = "http://revoked.test/*";
  const ignored = ["<all_urls>", "https://chromewebstore.google.com/*", "https://*/*", "http://*/*", "https://*.test/*", "https://path.test/a"];
  for (const name of ["onInstalled", "onStartup"]) {
    const scripts = new Map(), attempts = [], removed = [];
    const grants = [fail, ...ignored, valid];
    const data = {"window-tab-1": {tabId: 1, popup: 2}, "saved-sites": [stale, stale, "https://*/*", null]};
    data["auto-fit-aspect"] = false;
    data["hide-top-hint"] = true;
    let listener, added, revoked, receive;
    const event = {addListener() {}};
    const chrome = {
      runtime: {onMessage: {addListener(fn) { receive = fn; }}, onInstalled: event, onStartup: event, getManifest: () => JSON.parse(read("manifest.json")),
        [name]: {addListener(fn) { listener = fn; }}},
      commands: {onCommand: event},
      windows: {async getAll() { return []; }},
      tabs: {onAttached: event, onUpdated: event, onRemoved: event, async query() { return []; }},
      storage: {local: {async get() { return data; }, async set(values) { Object.assign(data, values); },
        async remove(keys) {
          for (const key of [keys].flat()) { removed.push(key); delete data[key]; }
        }}},
      permissions: {onRemoved: {addListener(fn) { revoked = fn; }}, onAdded: {addListener(fn) { added = fn; }},
        async getAll() { return {origins: grants}; },
        async contains({origins: [o]}) { return grants.includes(o); }},
      scripting: {
        async getRegisteredContentScripts({ids} = {}) { return [...scripts.values()].filter(s => !ids || ids.includes(s.id)); },
        async registerContentScripts([script]) {
          attempts.push(script.matches[0]);
          if (script.matches[0] === fail) throw new Error("registration failed");
          scripts.set(script.id, script);
        },
        async unregisterContentScripts({ids: [id]}) { scripts.delete(id); }
      }
    };
    const worker = vm.runInNewContext(read("background.js") + "\n({registerSite, siteStatus, enqueue, onGrantMessage})",
      {chrome, importScripts() {}, URL, btoa, setTimeout, clearTimeout});
    await worker.enqueue(() => worker.registerSite(stale));
    await worker.siteStatus({});
    assert.deepEqual(attempts, [stale]); // Reading the list never grants or registers a site.
    await listener();
    assert.deepEqual(attempts, [stale, fail, valid]);
    assert.deepEqual([...scripts.values()].map(s => s.matches[0]), [valid]);
    assert.deepEqual(removed, ["window-tab-1"]);
    assert.deepEqual([data["auto-fit-aspect"], data["hide-top-hint"]], [false, true]);
    console.log("PASS " + name + " preserves display preferences");
    assert.deepEqual([...data["saved-sites"]], [stale, fail, valid].sort());
    assert.deepEqual(Array.from((await worker.siteStatus({})).sites, s => [s.origin, s.enabled]),
      [[stale, false], [valid, true], [fail, false]]);
    console.log("PASS " + name + " syncs individual grants, ignores invalid origins and wildcards, isolates failures and cleans stale windows");
    if (name === "onStartup") {
      const resume = url => new Promise(resolve => receive({action: "resume"},
        {tab: {id: 4}, frameId: 0, url}, response => resolve({...response})));
      assert.deepEqual(await resume(valid), {ok: true});
      assert.deepEqual(await resume("chrome://settings/"), {ok: true, disabled: true});
      grants.length = 0;
      await revoked({origins: [valid]});
      assert.equal(scripts.size, 0);
      assert.deepEqual(await resume(valid), {ok: true, disabled: true});
      console.log("PASS BFCache resume explicitly disables revoked or ineligible top documents");
      grants.push(valid, stale);
      added({origins: [valid, stale]});
      // Delivery can win the race against grantStart. Only the surviving grant is eligible.
      for (const type of ["grantStart", "grantEnd"]) worker.onGrantMessage({data: {type, origin: valid, token: "test"}});
      grants.pop();
      await new Promise(resolve => setTimeout(resolve, 650));
      assert.deepEqual(attempts, [stale, fail, valid, valid]);
      assert.deepEqual([...scripts.values()].map(s => s.matches[0]), [valid]);
      console.log("PASS late grantStart and grantEnd without a write recover only permissions still held after the grace period");
    }
  }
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

  for (const phase of ["move", "group"]) {
    const outcome = await worker.evaluate(async ({id, phase}) => {
      const {windowId, index} = await chrome.tabs.get(id);
      const anchor = await chrome.tabs.create({windowId, active: false});
      const other = await chrome.windows.create({type: "normal", url: ["about:blank", "about:blank"]});
      const move = chrome.tabs.move, group = chrome.tabs.group;
      try {
        await group({createProperties: {windowId}, tabIds: [anchor.id, id]});
        await enqueue(() => perform("toggle", id));
        chrome.tabs[phase] = async (...args) => {
          chrome.tabs[phase] = phase === "move" ? move : group;
          const result = await chrome.tabs[phase](...args);
          await move(id, {windowId: other.id, index: 0});
          return result;
        };
        await enqueue(() => perform("restore", id));
        const current = await chrome.tabs.get(id);
        return [current.windowId === other.id, current.index, current.groupId, !!await record(id)];
      } finally {
        chrome.tabs.move = move;
        chrome.tabs.group = group;
        await chrome.tabs.remove(anchor.id);
        await move(id, {windowId, index});
        await chrome.windows.remove(other.id);
      }
    }, {id, phase});
    assert.deepEqual(outcome, [true, 0, -1, false], phase);
  }
  console.log("PASS external moves after the first restore move or group join keep the chosen window and index");

  const priorDrag = await worker.evaluate(async id => {
    const {windowId, index} = await chrome.tabs.get(id);
    const other = await chrome.windows.create({type: "normal", url: ["about:blank", "about:blank"]});
    const move = chrome.tabs.move;
    try {
      await enqueue(() => perform("toggle", id));
      chrome.tabs.move = async (...args) => {
        chrome.tabs.move = move;
        await move(id, {windowId: other.id, index: 1});
        return move(...args);
      };
      await enqueue(() => perform("restore", id));
      const tab = await chrome.tabs.get(id);
      return [tab.windowId === other.id, tab.index, tab.pinned, !!await record(id)];
    } finally {
      chrome.tabs.move = move;
      await move(id, {windowId, index});
      await chrome.windows.remove(other.id);
    }
  }, id);
  assert.deepEqual(priorDrag, [true, 1, false, false]);
  console.log("PASS X02 복구 이동이 처리되기 직전의 수동 이동도 사용자가 선택한 창과 인덱스를 유지한다");

  for (const [dragIndex, concurrent] of [[-1], [0], [0, true], [1, true], [-1, true], [null]]) {
    const reordered = await worker.evaluate(async ({id, dragIndex, concurrent}) => {
      const {windowId, index} = await chrome.tabs.get(id);
      const move = chrome.tabs.move;
      try {
        const pinned = await chrome.tabs.update(id, {pinned: true});
        await enqueue(() => perform("toggle", id));
        let expected = pinned;
        if (dragIndex !== null) chrome.tabs.move = async (...args) => {
          chrome.tabs.move = move;
          // Submit both requests in one turn, without waiting even for the
          // first result. At zero Chrome can omit onMoved entirely.
          expected = move(id, {windowId, index: dragIndex});
          if (!concurrent) await expected;
          return move(...args);
        };
        await enqueue(() => perform("restore", id));
        expected = await expected;
        const actual = await chrome.tabs.get(id);
        return [expected.index, expected.pinned, actual.windowId === windowId,
          actual.index, actual.pinned, !!await record(id)];
      } finally {
        chrome.tabs.move = move;
        await chrome.tabs.update(id, {pinned: false});
        await move(id, {windowId, index});
      }
    }, {id, dragIndex, concurrent});
    const [position, pinned] = reordered;
    assert.ok(dragIndex === -1 ? position > 0 : position === (dragIndex ?? 0));
    assert.equal(pinned, dragIndex === null);
    assert.deepEqual(reordered, [position, pinned, true, position, pinned, false], "drag index " + dragIndex);
  }
  console.log("PASS X02 원래 창 끝으로 먼저 드래그한 탭은 같은 창 재정렬 후에도 위치와 고정 해제를 유지한다");
  console.log("PASS X02 저장 위치 0으로 먼저 드래그하면 고정 해제를 유지하고 직접 복구할 때만 다시 고정한다");
  console.log("PASS X02 수동 이동과 복귀를 연속 제출해도 위치 0과 중간 및 끝에서 고정 해제를 유지한다");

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
  const optimized = {
    youtube: ["www.youtube.com", "youtube.com", "m.youtube.com", "www.youtube-nocookie.com"],
    chzzk: ["chzzk.naver.com"],
    twitch: ["twitch.tv", "www.twitch.tv", "player.twitch.tv", "clips.twitch.tv"],
    soop: ["play.sooplive.com", "vod.sooplive.com"]
  };
  const origins = Object.values(optimized).flat().map(host => "https://" + host + "/*");
  const idn = "https://" + new URL("https://한글.test").hostname + "/*";
  const long = "https://" + ("a".repeat(60) + ".").repeat(3) + "test/*";
  let context;
  try {
    fs.cpSync(source, fixture, {recursive: true, filter: file => !["tests", ".git"].includes(path.basename(file))});
    const manifest = require(path.join(source, "manifest.json"));
    fs.writeFileSync(path.join(fixture, "manifest.json"), JSON.stringify({...manifest,
      host_permissions: [custom, other, idn, long, "http://custom.test/*", ...origins]}));
    context = await chromium.launchPersistentContext("", {channel: "chrome", headless: true,
      ignoreDefaultArgs: ["--disable-extensions"], args: ["--enable-unsafe-extension-debugging"]});
    context.setDefaultTimeout(5000);
    const browser = await context.browser().newBrowserCDPSession();
    const {id} = await browser.send("Extensions.loadUnpacked", {path: fixture});
    const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
    const popupURL = "chrome-extension://" + id + "/popup.html";
    await context.route(/^https?:/, r => r.fulfill({contentType: "text/html",
      body: r.request().url().includes("empty") ? "<main>Empty</main>"
        : r.request().url().includes("www.youtube.com") ? '<div id="movie_player"><video controls></video></div>'
        : r.request().url().includes("chzzk.naver.com") ? '<div class="pzp"><video controls></video></div>'
        : "<video controls></video>"}));
    const makeTab = async url => {
      const page = await context.newPage();
      await page.goto(url);
      const tab = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url), url);
      return {page, id: tab.id};
    };
    const a = await makeTab("https://custom.test/watch");
    const b = await makeTab("https://other.test/empty");
    const youtube = await makeTab("https://www.youtube.com/watch?v=opt");
    assert.ok(!("content_scripts" in manifest) && !("host_permissions" in manifest));
    assert.deepEqual(await worker.evaluate(async () => {
      await pending;
      return [(await chrome.storage.local.get("saved-sites"))["saved-sites"], await listSites(),
        await chrome.scripting.getRegisteredContentScripts()];
    }), [[], [], []]);
    console.log("PASS fresh install has no static host access, saved sites or dynamic registrations");
    await worker.evaluate(async () => {
      await pending;
      const storage = chrome.storage.session;
      await storage.set({grants: []});
      // Simulate Chrome delivering onAdded before permissions.request resolves.
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "session" || !changes.mockGrant) return;
        const {origin, token} = changes.mockGrant.newValue;
        onPermissionsAdded({origins: [origin]});
        storage.set({delivered: token});
      });
      chrome.permissions.getAll = async () => ({origins: (await storage.get("grants")).grants});
      chrome.permissions.contains = async ({origins: [o]}) => (await chrome.permissions.getAll()).origins.includes(o);
      chrome.permissions.remove = async ({origins: [o]}) => {
        const {grants} = await storage.get("grants");
        await storage.set({grants: grants.filter(g => g !== o)});
        return grants.includes(o);
      };
      const register = chrome.scripting.registerContentScripts.bind(chrome.scripting);
      chrome.scripting.registerContentScripts = async scripts => {
        // Keep the diagnostic labels in these localized fixture messages. The
        // worker tests below cover the same failures without Korean guidance.
        if (globalThis.rejectRegistration) throw new Error("사이트 등록에 실패했습니다. (registration failed)");
        if (globalThis.concurrentRegistration) {
          await register(scripts);
          throw new Error("다른 요청에서 먼저 등록했습니다. (another registration won)");
        }
        return register(scripts);
      };
    });
    const setGrants = grants => worker.evaluate(grants => chrome.storage.session.set({grants}), grants);
    const state = () => worker.evaluate(async () => {
      await pending;
      return {grants: (await chrome.permissions.getAll()).origins.sort(),
        sites: (await listRegisteredSites()).map(s => s.origin).sort(),
        saved: (await chrome.storage.local.get("saved-sites"))["saved-sites"],
        active: [...activeTabsCache], prompt: [...pendingPrompts.values()].at(-1) ?? null, window: promptWindowId};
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
    const popup = async (target, mode = "", management = false) => {
      const p = await context.newPage();
      await p.setViewportSize({width: 288, height: 600});
      await p.addInitScript(({target, mode, management}) => {
        if (!management) {
          // A toolbar popup has no tab of its own. Options pages keep Chrome's real getCurrent.
          chrome.tabs.getCurrent = async () => undefined;
          chrome.tabs.query = async () => [{id: target}];
        }
        if (mode === "shortcut") chrome.commands.getAll = async () => [{name: "toggle", shortcut: "Ctrl+Shift+M"}];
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
          if (mode === "race") {
            window.grantId = crypto.randomUUID();
            await chrome.storage.session.set({mockGrant: {origin: o, token: grantId}});
            await new Promise(resolve => { window.approve = resolve; });
          }
          return true;
        };
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = async msg => {
          const writing = msg.action === "editSite" || msg.action === "addSite" || msg.action === "setSiteEnabled";
          if (writing && mode === "disconnect") throw new Error("port disconnected");
          const result = await send(msg);
          if (writing && mode === "lost-reply") throw new Error("lost reply");
          return result;
        };
      }, {target, mode, management});
      await p.goto(popupURL + (management ? "?page=manage" : "?fixture=toolbar"));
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
    const manage = (target, mode) => popup(target, mode, true);
    const checkToolbar = async (target, label, count) => {
      const toolbar = await popup(target);
      assert.equal(await toolbar.locator("#site").textContent(), label);
      assert.equal(await toolbar.locator("#site-count").textContent(), String(count));
      assert.equal(await toolbar.locator("#manage").isVisible(), false);
      await fits(toolbar);
      await toolbar.close();
    };

    // Pause the actual file injection, not the initial tab lookup. Both test
    // hosts are accessible but only the source has a dynamic registration.
    const moving = await makeTab("https://custom.test/before-injection");
    await setGrants([custom]);
    const crossed = await worker.evaluate(async ({id, origin}) => {
      await enqueue(() => registerSite(origin));
      const execute = chrome.scripting.executeScript;
      chrome.scripting.executeScript = async options => {
        if (options.target.tabId === id && options.files) {
          const loaded = new Promise(resolve => {
            const listener = (tabId, change) => {
              if (tabId !== id || change.status !== "complete") return;
              chrome.tabs.onUpdated.removeListener(listener);
              resolve();
            };
            chrome.tabs.onUpdated.addListener(listener);
          });
          await chrome.tabs.update(id, {url: "https://other.test/during-injection"});
          await loaded;
        }
        return execute(options);
      };
      try {
        const message = await enqueue(() => perform("toggle", id)).then(() => "", e => e.message);
        await pending;
        return [message, !!await record(id), await player(id, "ready").catch(() => null)];
      } finally {
        chrome.scripting.executeScript = execute;
        await enqueue(() => dropSite(origin));
      }
    }, {id: moving.id, origin: custom});
    assert.match(crossed[0], /주소가 바뀌/);
    assert.deepEqual(crossed.slice(1), [false, null]);
    assert.equal(await moving.page.locator(":popover-open").count(), 0);
    await moving.page.close();
    console.log("PASS navigation during file injection cannot leave a receiver or an expanded unregistered document");

    const retry = await context.newPage();
    await retry.addInitScript(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      window.failRead = true;
      chrome.runtime.sendMessage = async msg => {
        if (window.failRead && msg.action === "siteStatus") throw new Error("read failed");
        return send(msg);
      };
    });
    await retry.goto(popupURL + "?page=manage");
    await retry.locator("#retry-load:enabled").waitFor();
    assert.equal(await retry.locator("#add-input").isDisabled(), true);
    await retry.evaluate(() => { window.failRead = false; });
    await retry.locator("#retry-load").click();
    await retry.locator("#add-input:enabled").waitFor();
    assert.equal(await retry.locator("#retry-load").isVisible(), false);
    assert.equal(await text(retry), "");
    await retry.close();
    console.log("PASS management can retry a failed initial read");
    const edit = async (p, value) => {
      await p.locator(".edit").first().click();
      await p.locator("#site-list input[type=text]").fill(value);
      await click(p, ".save");
      await idle(p);
    };

    const launchManage = async () => {
      const toolbar = await popup(a.id);
      assert.equal(await toolbar.locator("details").count(), 0);
      assert.match(await toolbar.locator("#open-manage").textContent(), /사이트 관리 페이지 열기 \(0\)/);
      await fits(toolbar);
      await Promise.all([toolbar.waitForEvent("close"), clickWithMovement(toolbar, toolbar.locator("#open-manage"))]);
    };
    const checkManager = async manager => {
      await manager.locator("body.manage-page #add-site:enabled").waitFor();
      assert.equal(await manager.title(), "프레임온 · 사이트 관리");
      for (const selector of ["#toggle", "#site", "#open-manage", "footer", "#registration"]) {
        assert.equal(await manager.locator(selector).isVisible(), false);
      }
      assert.equal(await manager.locator("#platforms").count(), 0);
      assert.match(await manager.locator(".site-access").innerText(), /YouTube·치지직·Twitch·숲TV.*전용 최적화/);
      assert.equal(await manager.locator("#site-list").getByRole("switch").count(), 0);
      assert.equal(await manager.locator("#display-settings").getByRole("switch").count(), 4);
      assert.equal(await manager.locator('#display-settings [role="switch"]:not(#borderless-cover-taskbar,#suspend-background)').count(), 2);
      assert.equal(await manager.locator("#manage-count").textContent(), "0개");
      assert.match(await manager.locator("#site-list").textContent(), /아직 등록한 사이트/);
      assert.equal(await manager.locator("#site-list kbd").textContent(),
        await worker.evaluate(async () => (await chrome.commands.getAll()).find(c => c.name === "toggle").shortcut));
    };
    const managementTabs = () => worker.evaluate(async url => {
      const focused = (await chrome.windows.getLastFocused()).id;
      return (await chrome.tabs.query({})).filter(t => [url, url + "?page=manage"].includes(t.url))
        .map(t => ({id: t.id, active: t.active, focused: t.windowId === focused}));
    }, popupURL);
    const [manager] = await Promise.all([context.waitForEvent("page", {predicate: page =>
      page.url() === popupURL + "?page=manage"}), launchManage()]);
    await checkManager(manager);
    const firstManager = await managementTabs();
    assert.equal(firstManager.length, 1);
    await launchManage();
    assert.deepEqual(await managementTabs(), [{id: firstManager[0].id, active: true, focused: true}]);
    await manager.close();
    console.log("PASS toolbar opens one dedicated management tab and reuses it without overflowing 288px");

    assert.equal(manifest.options_page, "popup.html");
    const options = await context.newPage();
    await options.goto(popupURL);
    await checkManager(options);
    const [optionTab] = await managementTabs();
    await worker.evaluate(async id => {
      const normal = await chrome.windows.getLastFocused();
      await chrome.windows.create({tabId: id, type: "normal"});
      await chrome.windows.update(normal.id, {focused: true});
    }, optionTab.id);
    await a.page.bringToFront();
    await launchManage();
    assert.deepEqual(await managementTabs(), [{id: optionTab.id, active: true, focused: true}]);
    await options.close();
    console.log("PASS options page explains optional platform optimization and is focused across windows");

    const settings = await manage(a.id);
    const access = settings.getByRole("button", {name: "Chrome 사이트 액세스 설정 열기"});
    await fits(settings);
    const detailsURL = "chrome://extensions/?id=" + id;
    const [details] = await Promise.all([context.waitForEvent("page"), access.click()]);
    await details.waitForURL(detailsURL);
    await details.waitForLoadState("load");
    const detailId = await worker.evaluate(async () => (await chrome.storage.session.get("accessTab")).accessTab.id);
    await settings.bringToFront();
    await access.click();
    await settings.locator("#open-site-access:enabled").waitFor();
    assert.deepEqual(await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
      return [tab.id, accessTab.id];
    }), [detailId, detailId]);
    assert.equal(context.pages().filter(page => page.url() === detailsURL).length, 1);
    await details.goto("chrome://extensions/");
    assert.equal(await worker.evaluate(async () => { await pending; return accessTab; }), null);
    await details.close();
    await settings.close();
    console.log("PASS site access button refocuses its Chrome details tab and forgets the ID on navigation without tabs permission");

    const changes = await manage(a.id);
    const ignored = ["<all_urls>", "https://chromewebstore.google.com/*", "https://*/*", "http://*/*", "https://*.test/*"];
    await setGrants([custom, ...ignored]);
    await worker.evaluate(async ({id, origin, ignored}) => {
      await report(id, new Error(unregisteredMessage(origin)));
      onPermissionsAdded({origins: [origin, ...ignored]});
      for (const o of ignored) if (managedGrants.has(o)) throw new Error(o);
    }, {id: a.id, origin: custom, ignored});
    await changes.locator("#site-list p").waitFor();
    assert.deepEqual(await changes.locator("#site-list p").allTextContents(), ["https://custom.test"]);
    assert.deepEqual(await worker.evaluate(async id => {
      await pending;
      return [(await player(id, "ready")).customOrigin, await chrome.action.getBadgeText({tabId: id}), [...registeredCache]];
    }, a.id), [custom, "", [custom]]);
    console.log("PASS external onAdded injects matching tabs, clears the badge and updates the manager, ignoring restricted origins and wildcards");
    await worker.evaluate(id => enqueue(() => perform("toggle", id)), a.id);
    assert.deepEqual((await state()).active, [a.id]);
    await setGrants([]);
    await worker.evaluate(() => enqueue(removeRevokedSites));
    await changes.locator('#site-list [role="switch"]:not(:checked)').waitFor();
    assert.deepEqual((await state()).saved, [custom]);
    assert.deepEqual((await state()).sites, []);
    assert.deepEqual((await state()).active, []);
    assert.deepEqual(await worker.evaluate(async id =>
      [(await chrome.windows.get((await chrome.tabs.get(id)).windowId)).type, [...registeredCache]], a.id), ["normal", []]);
    await click(changes, ".delete");
    await idle(changes);
    assert.deepEqual((await state()).saved, []);
    await changes.locator("#site-list .empty").waitFor();
    await changes.close();
    console.log("PASS external onRemoved restores an active window, clears the cache and refreshes the open manager");

    const adapterCases = Object.entries(optimized).flatMap(([name, hosts]) =>
      hosts.map(host => ["https://" + host + "/*", name]));
    adapterCases.push([custom, "custom"]);
    await setGrants(adapterCases.map(([origin]) => origin));
    const registration = await worker.evaluate(cases => enqueue(async () => {
      for (const [origin] of cases) await manageSite({action: "addSite", origin, fromManage: true});
      const scripts = await chrome.scripting.getRegisteredContentScripts();
      const sites = await listSites();
      return cases.map(([origin]) => [scripts.find(s => s.id === siteId(origin)).js,
        sites.find(s => s.origin === origin).optimized, filesForOrigin(origin.replace("https:", "http:"))]);
    }), adapterCases);
    assert.deepEqual(registration, adapterCases.map(([, name]) =>
      [["platforms/" + name + ".js", "player.js"], name !== "custom", ["platforms/" + name + ".js", "player.js"]]));
    assert.deepEqual((await state()).saved, adapterCases.map(([origin]) => origin).sort());
    assert.deepEqual(await worker.evaluate(() => filesForOrigin("https://bad-youtube.com/*")), ["platforms/custom.js", "player.js"]);
    console.log("PASS all eleven exact hosts register their dedicated adapter, other hosts use custom, and saved origins are sorted");

    const yt = origins[0], chzzk = "https://chzzk.naver.com/*";
    await worker.evaluate(origin => enqueue(async () => {
      await chrome.scripting.updateContentScripts([{id: siteId(origin), js: ["platforms/custom.js", "player.js"]}]);
      await syncGrantedSites();
    }), yt);
    assert.deepEqual(await worker.evaluate(async origin =>
      (await chrome.scripting.getRegisteredContentScripts({ids: [siteId(origin)]}))[0].js, yt), ["platforms/youtube.js", "player.js"]);
    await worker.evaluate(cases => enqueue(async () => {
      for (const [origin] of cases) await manageSite({action: "removeSite", origin, fromManage: true});
    }), adapterCases);
    assert.deepEqual((await state()).saved, []);
    assert.deepEqual((await state()).grants, []);
    console.log("PASS startup replaces an outdated dynamic adapter and deletion removes all saved addresses and grants");

    const inspect = tabId => worker.evaluate(async id => {
      const [{result}] = await chrome.scripting.executeScript({target: {tabId: id},
        func: () => [!!globalThis.broadcastPlayer, Object.keys(globalThis.broadcastPlatforms || {})]});
      const win = await chrome.windows.get((await chrome.tabs.get(id)).windowId);
      const ready = await player(id, "ready").catch(() => null);
      return [win.type, ...result, ready?.customOrigin ?? null];
    }, tabId);
    const flip = async page => {
      await click(page, '#site-list [role="switch"]');
      await idle(page);
    };
    const confirmShortcut = async target => {
      assert.equal((await shortcut(target)).sync, 1);
      const toolbar = await popup(target);
      assert.equal(await toolbar.locator("#confirm").isVisible(), true);
      await Promise.all([toolbar.waitForEvent("close"), click(toolbar, "#confirm")]);
    };
    const off = ["normal", false, [], null];
    await confirmShortcut(youtube.id);
    assert.deepEqual(await inspect(youtube.id), ["popup", true, ["youtube"], yt]);
    let switches = await manage(youtube.id);
    assert.equal(await switches.locator("#site-list").getByRole("switch").isChecked(), true);
    assert.equal(await switches.getByText("전용 최적화", {exact: true}).count(), 1);
    await fits(switches);
    await worker.evaluate(id => {
      globalThis.beforeDisable = chrome.tabs.sendMessage;
      globalThis.disableAttempts = 0;
      chrome.tabs.sendMessage = async (tabId, msg, ...args) => {
        if (tabId === id && msg.action === "disableSite" && ++disableAttempts === 1) throw Error("message port closed");
        return beforeDisable(tabId, msg, ...args);
      };
    }, youtube.id);
    try {
      await flip(switches);
      assert.equal(await worker.evaluate(() => disableAttempts), 2);
    } finally {
      await worker.evaluate(() => {
        chrome.tabs.sendMessage = beforeDisable;
        delete globalThis.beforeDisable;
        delete globalThis.disableAttempts;
      });
    }
    assert.deepEqual(await inspect(youtube.id), off);
    assert.deepEqual(await switches.evaluate(() => requests), []);
    assert.deepEqual((await state()).saved, [yt]);
    assert.deepEqual((await state()).grants, []);
    console.log("PASS X05 OFF 알림이 한 번 실패해도 플레이어와 권한을 정리하고 원래 탭을 복구한다");
    await checkToolbar(youtube.id, "이 사이트 켜기", 1);
    await confirmShortcut(youtube.id);
    await switches.locator('#site-list [role="switch"]:checked').waitFor();
    assert.deepEqual(await inspect(youtube.id), ["popup", true, ["youtube"], yt]);
    // Simulate the interval before the host detects that its last popup closed.
    await worker.evaluate(() => setBorderlessState(true, 1, false));
    const toolbarOff = await popup(youtube.id);
    assert.equal(await toolbarOff.locator("#site").textContent(), "이 사이트 끄기");
    assert.equal(await toolbarOff.locator("#tile-action").isVisible(), true);
    assert.equal(await toolbarOff.locator("#tile-action").textContent(), "프레임리스 해제");
    await click(toolbarOff, "#site");
    await idle(toolbarOff);
    assert.deepEqual(await toolbarOff.evaluate(() => requests), []);
    assert.deepEqual(await inspect(youtube.id), off);
    assert.equal(await toolbarOff.locator("#tile-action").isVisible(), false);
    assert.equal(await toolbarOff.locator("#layout-actions").isVisible(), false);
    assert.equal(await toolbarOff.locator("#tile-grid").isDisabled(), true);
    assert.equal(await worker.evaluate(() => borderlessIncognito), null);
    console.log("PASS site OFF immediately removes the toolbar layout action after the last popup closes");
    await switches.locator('#site-list [role="switch"]:not(:checked)').waitFor();
    await toolbarOff.close();
    console.log("PASS shortcut enables new and OFF YouTube, both switches restore the video and clear the isolated world");

    const ch = await makeTab("https://chzzk.naver.com/live/test");
    await setGrants([other]);
    await worker.evaluate(origin => onPermissionsAdded({origins: [origin]}), other);
    await edit(switches, "other.test");
    assert.match(await text(switches), /등록이 진행 중|이미 등록된/);
    await switches.locator('input[type=text][aria-label]').press("Escape");
    await switches.locator('#site-list p').filter({hasText: "other.test"}).waitFor();
    assert.deepEqual((await state()).saved, [yt, other].sort());
    assert.deepEqual((await state()).sites, [other]);
    await click(switches, '.delete[aria-label^="https://other.test"]');
    await idle(switches);
    await edit(switches, "chzzk.naver.com/live/test");
    assert.deepEqual(await switches.evaluate(() => requests), []);
    assert.deepEqual((await state()).saved, [chzzk]);
    assert.deepEqual((await state()).grants, []);
    assert.equal(await switches.locator("#site-list").getByRole("switch").isChecked(), false);
    await switches.close();
    console.log("PASS OFF edit rejects a pending Chrome grant and changes only the address without requesting access");
    for (const mode of ["deny", "reject", "existing", "disconnect"]) {
      const before = mode === "existing" ? [chzzk] : [];
      await setGrants(before);
      await worker.evaluate(value => { globalThis.rejectRegistration = value; }, ["reject", "existing"].includes(mode));
      switches = await manage(ch.id, mode);
      await flip(switches);
      assert.deepEqual(await switches.evaluate(() => requests), [{origin: chzzk, sync: true}]);
      assert.equal(await switches.locator("#site-list").getByRole("switch").isChecked(), false);
      assert.deepEqual((await state()).saved, [chzzk]);
      assert.deepEqual((await state()).sites, []);
      assert.deepEqual((await state()).grants, before);
      await switches.close();
    }
    console.log("PASS cancelled, failed and disconnected ON requests stay OFF and roll back only newly acquired access");

    switches = await manage(ch.id);
    await flip(switches);
    assert.deepEqual(await switches.evaluate(() => requests), [{origin: chzzk, sync: true}]);
    assert.deepEqual((await state()).grants, [chzzk]);
    await worker.evaluate(id => enqueue(() => perform("toggle", id)), ch.id);
    assert.deepEqual(await inspect(ch.id), ["popup", true, ["chzzk"], chzzk]);
    const resumePopup = mode => worker.evaluate(async ({id, origin, mode}) => {
      const {get, query, sendMessage} = chrome.tabs;
      const saved = await record(id);
      const original = await player(id, "ready");
      const retry = mode.startsWith("retry");
      const explicit = mode.endsWith("manager") || mode === "add";
      const revokeAt = mode.startsWith("revoke-") && mode.slice(7);
      const stopped = [];
      let secondRemoval;
      const revokeAgain = async () => {
        await chrome.storage.session.set({grants: []});
        // The listener must run before this Chrome call resolves. Its queued
        // work can only run after the caller releases the worker queue.
        secondRemoval = onPermissionsRemoved({origins: [origin]});
      };
      let disabled = false, approved = false, starts = 0, failedLookup = false, write;
      const approve = async () => {
        approved = true;
        if (mode === "abort") {
          onGrantMessage({data: {type: "grantAbort", origin, token: crypto.randomUUID()}});
          return;
        }
        const grant = {origin, token: crypto.randomUUID(), startedAt: Date.now(), expiresAt: Date.now() + 120000};
        if (explicit) {
          await chrome.storage.session.set({[grantKey(grant.token)]: grant});
          onGrantMessage({data: {...grant, type: "grantStart"}});
        }
        await chrome.storage.session.set({grants: [origin]});
        onPermissionsAdded({origins: [origin]});
        if (revokeAt === "return") await revokeAgain();
        if (explicit) {
          const request = mode === "add" ? {action: "addSite", tabId: id} :
            {action: "setSiteEnabled", fromManage: true, enabled: true};
          write = enqueue(() => manageSite({...request, origin, grantToken: grant.token,
            grantStartedAt: grant.startedAt, newlyGranted: true}))
            .finally(() => onGrantMessage({data: {...grant, type: "grantEnd", approved: true}}));
        }
      };
      try {
        chrome.tabs.get = async target => {
          if (retry && target === id && disabled && !failedLookup) {
            failedLookup = true;
            throw Error("temporary tabs.get failure after disableSite");
          }
          return get(target);
        };
        chrome.tabs.sendMessage = async (target, message, options) => {
          const reply = await sendMessage(target, message, options);
          if (target === id && message.action === "disableSite" && reply?.disabled) {
            disabled = true;
            stopped.push(message.instance);
          }
          if (target === id && message.method === "start") starts++;
          if (target === id && approved && revokeAt && !secondRemoval && message.method === revokeAt) {
            await revokeAgain();
          }
          return reply;
        };
        chrome.tabs.query = async options => {
          const result = query(options);
          if (!retry && disabled && !approved && options.windowId === saved.origin) await approve();
          return result;
        };
        await chrome.storage.session.set({grants: []});
        await enqueue(async () => {
          await reconcileRevocations();
          if (retry) {
            const journal = await chrome.storage.session.get(cleanupTabKey(id));
            if (!failedLookup || !journal[cleanupTabKey(id)]?.disabled) throw Error("missing pending return");
            // Reapprove before even a queued manager refresh can retry the move.
            await approve();
          }
        });
        if (explicit && !(await write)?.ok) throw Error("explicit reapproval failed");
        await new Promise(resolve => setTimeout(resolve, 650));
        await secondRemoval;
        await pending;
        const session = await chrome.storage.session.get([cleanupKey, cleanupTabKey(id)]);
        if (Object.keys(session).length) throw Error("stale cleanup after reapproval");
        if (revokeAt || mode === "abort") {
          return [approved, !!secondRemoval, starts, stopped[0] === original.instance,
            !!stopped[1] && stopped[1] !== original.instance, stopped.length,
            (await chrome.tabs.get(id)).windowId === saved.origin, !!await record(id), activeTabsCache.has(id),
            await siteRegistered(origin), !!await player(id, "ready").catch(() => null)];
        }
        const ready = await player(id, "ready");
        return [disabled, approved, await siteRegistered(origin), (await record(id))?.created === saved.created,
          (await chrome.tabs.get(id)).windowId === saved.popup, original.instance !== ready.instance,
          (await perform("status", id)).active, starts, ready.active];
      } finally {
        Object.assign(chrome.tabs, {get, query, sendMessage});
      }
    }, {id: ch.id, origin: chzzk, mode});
    for (const mode of ["automatic", "manager", "add", "retry", "retry-manager"]) {
      assert.deepEqual(await resumePopup(mode), [true, true, true, true, true, true, true, 1, true], mode);
    }
    console.log("PASS X06 중지 후 복귀 대기 중 재승인하면 같은 팝업의 새 플레이어가 한 번 시작해 ready.active가 참이다");
    console.log("PASS X06 관리 화면 켜기와 탭 등록으로 재승인해도 중지된 팝업이 한 번 시작해 ready.active가 참이다");
    console.log("PASS X06 중지 후 탭 조회가 실패해도 미완료 복귀를 취소한 독립 및 명시적 재승인이 실제 플레이어를 다시 시작한다");
    for (const mode of ["revoke-return", "revoke-ready", "revoke-start", "abort"]) {
      const injected = mode === "revoke-ready" || mode === "revoke-start";
      assert.deepEqual(await resumePopup(mode), [true, mode !== "abort", Number(mode === "revoke-start"), true,
        injected, injected ? 2 : 1, true, false, false, false, false], mode);
      assert.deepEqual(await inspect(ch.id), off, mode);
      await setGrants([chzzk]);
      await worker.evaluate(({id, origin}) => enqueue(async () => {
        await manageSite({action: "setSiteEnabled", fromManage: true, enabled: true, origin});
        await perform("toggle", id);
      }), {id: ch.id, origin: chzzk});
    }
    console.log("PASS X06 복귀 조회 중 재승인 직후 다시 회수하면 원래 창으로 돌아가고 팝업과 활성 기록이 사라진다");
    console.log("PASS X06 재주입 후 ready 또는 start 응답 직전 다시 회수하면 새 인스턴스까지 중지하고 복귀한다");
    console.log("PASS X06 복귀 중 grantStart 없이 grantAbort만 도착하고 권한이 없으면 복귀를 완료한다");
    await setGrants([]);
    const originalDocument = await ch.page.evaluate(() => performance.timeOrigin);
    const cleanup = await worker.evaluate(async id => {
      const {get, query, sendMessage} = chrome.tabs;
      const hidden = tab => tab.id === id ? {...tab, url: undefined} : tab;
      let failures = 0, deliveries = 0;
      try {
        chrome.tabs.get = async id => hidden(await get(id));
        chrome.tabs.query = async options => {
          if (!failures && !options.windowId) {
            failures++;
            throw Error("temporary tabs.query failure");
          }
          return (await query(options)).map(hidden);
        };
        chrome.tabs.sendMessage = async (tabId, msg, options) => {
          const reply = await sendMessage(tabId, msg, options);
          if (tabId === id && msg.action === "disableSite" && reply?.disabled) {
            deliveries++;
            throw Error("reply lost after listener removal");
          }
          return reply;
        };
        await enqueue(reconcileRevocations);
        await enqueue(() => {});
        return [failures, deliveries, !!await record(id), activeTabsCache.has(id)];
      } finally {
        Object.assign(chrome.tabs, {get, query, sendMessage});
      }
    }, ch.id);
    assert.deepEqual(cleanup, [1, 1, false, false]);
    await switches.locator('#site-list [role="switch"]:not(:checked)').waitFor();
    assert.deepEqual(await inspect(ch.id), off);
    assert.equal(await ch.page.evaluate(() => performance.timeOrigin), originalDocument);
    console.log("PASS X05/X06 탭 조회 실패와 URL 비공개 문서의 disableSite 응답 유실 뒤에도 새로고침 없이 탭과 기록을 정리한다");
    assert.deepEqual((await state()).saved, [chzzk]);
    await setGrants([chzzk]);
    await worker.evaluate(origin => onPermissionsAdded({origins: [origin]}), chzzk);
    await switches.locator('#site-list [role="switch"]:checked').waitFor();
    assert.deepEqual(await inspect(ch.id), ["normal", true, ["chzzk"], chzzk]);
    await worker.evaluate(id => enqueue(() => perform("toggle", id)), ch.id);
    assert.deepEqual(await inspect(ch.id), ["popup", true, ["chzzk"], chzzk]);
    await click(switches, ".delete");
    await idle(switches);
    assert.deepEqual(await inspect(ch.id), off);
    assert.deepEqual((await state()).saved, []);
    assert.deepEqual((await state()).grants, []);
    await switches.locator("#site-list .empty").waitFor();
    await switches.close();
    await ch.page.close();
    console.log("PASS Chrome site access switches CHZZK off and on in place, live list follows, and delete restores the active tab");

    await setGrants([custom]);
    await worker.evaluate(origin => enqueue(() => manageSite({action: "addSite", fromManage: true, origin})), custom);
    for (const failure of ["save", "revoke"]) {
      await setGrants([custom, yt]);
      const result = await worker.evaluate(({failure, oldOrigin, newOrigin}) => enqueue(async () => {
        const set = chrome.storage.local.set, remove = chrome.permissions.remove;
        chrome.storage.local.set = async data => {
          if (failure === "save" && data["saved-sites"]?.includes(newOrigin)) throw new Error("save");
          return set.call(chrome.storage.local, data);
        };
        chrome.permissions.remove = async data => {
          if (failure === "revoke" && data.origins.includes(oldOrigin)) throw new Error("revoke");
          return remove(data);
        };
        const grantToken = crypto.randomUUID();
        onGrantMessage({data: {type: "grantStart", origin: newOrigin, token: grantToken}});
        try { await manageSite({action: "editSite", oldOrigin, newOrigin, grantToken, newlyGranted: true, enabled: true, fromManage: true}); }
        catch (error) { return error.message; }
        finally { chrome.storage.local.set = set; chrome.permissions.remove = remove; }
      }), {failure, oldOrigin: custom, newOrigin: yt});
      assert.equal(result, failure);
      const now = await state();
      assert.deepEqual([now.saved, now.sites, now.grants], [[custom], [custom], [custom]]);
      assert.deepEqual(await inspect(a.id), ["normal", true, ["custom"], custom]);
    }
    await worker.evaluate(origin => enqueue(() => manageSite({action: "removeSite", fromManage: true, origin})), custom);
    console.log("PASS failed storage write or old grant revocation preserves the enabled site and rolls back the new one");

    const call = await shortcut(a.id);
    assert.equal(call.sync, 1);
    assert.deepEqual(call.calls, [call.windowId]);
    let p = await popup(a.id);
    assert.equal(await p.evaluate(() => document.activeElement.id), "confirm");
    assert.equal(await p.locator("#prompt-host").textContent(), "https://custom.test");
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
    assert.equal((await shortcut(youtube.id)).sync, 1);
    p = await popup(youtube.id);
    assert.equal(await p.locator("#prompt-host").textContent(), "https://www.youtube.com");
    await Promise.all([p.waitForEvent("close"), p.locator("#cancel").click()]);
    await worker.evaluate(async () => {
      const tab = await chrome.tabs.create({url: "chrome://settings/"});
      await onCommand("toggle", {...tab, url: "chrome://settings/"});
      await chrome.tabs.remove(tab.id);
    });
    assert.equal((await state()).window, null);
    assert.equal((await shortcut(a.id, "success", "tile")).sync, 0);
    assert.equal((await state()).prompt, null);
    console.log("PASS rejected, unavailable and cold shortcuts reuse one confirmation window, Escape and restricted routes skip prompts");

    for (const action of ["navigate", "close"]) {
      const target = await makeTab("https://custom.test/prompt-" + action);
      const [confirmation] = await Promise.all([context.waitForEvent("page"), shortcut(target.id, "unsupported")]);
      await confirmation.locator("#confirm").waitFor();
      const original = confirmation.url();
      const notice = await worker.evaluate(async id => {
        await onCommand("toggle", {...await chrome.tabs.get(id), incognito: true});
        const title = await chrome.action.getTitle({tabId: id});
        await clearError(id);
        return title;
      }, b.id);
      assert.match(notice, /시크릿 탭.*확장 메뉴/);
      assert.equal(confirmation.url(), original);
      await Promise.all([confirmation.waitForEvent("close"), action === "close" ?
        target.page.close() : target.page.goto("https://other.test/next")]);
      if (!target.page.isClosed()) await target.page.close();
    }
    console.log("PASS private fallback leaves a regular prompt untouched and target navigation or closure dismisses it");

    await shortcut(a.id);
    await worker.evaluate(() => { [...pendingPrompts.values()].at(-1).expiresAt = Date.now() - 1; });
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
    assert.equal(await p.locator("#manage-count").textContent(), "2개");
    assert.deepEqual(await p.locator("#site-list p").allTextContents(), ["https://custom.test", "https://other.test"]);
    await click(p, '.delete[aria-label^="https://custom.test"]');
    await idle(p);
    assert.deepEqual((await state()).active, []);
    assert.deepEqual((await state()).sites, [other]);
    await checkToolbar(b.id, "이 사이트 끄기", 1);
    await click(p, ".delete");
    await idle(p);
    await checkToolbar(b.id, "이 사이트 추가", 0);
    assert.match(await p.locator("#site-list").textContent(), /아직 등록한 사이트가 없습니다/);
    assert.deepEqual((await state()).grants, []);
    await p.close();
    console.log("PASS list removal restores another site's popup and updates current-site controls and empty state");

    const held = async (page, origin) => {
      await page.waitForFunction(async () => !!window.approve && (await chrome.storage.session.get("delivered")).delivered === grantId);
      await page.waitForTimeout(650); // Exceed the independent grant's grace period.
      assert.equal(await worker.evaluate(o => managedGrants.get(o)?.tokens.size, origin), 1);
      assert.ok(!(await state()).sites.includes(origin));
    };
    const approve = async page => {
      await page.evaluate(() => { window.approve(); delete window.approve; });
      await idle(page);
    };

    for (const button of ["#site", "#confirm"]) {
      await worker.evaluate(o => enqueue(() => saveSites(new Set([o]))), custom);
      if (button === "#confirm") await shortcut(a.id);
      const paused = await popup(a.id, "race");
      assert.match(await paused.locator(button).textContent(), /켜기|켜고/);
      assert.equal(await paused.locator("#host").textContent(), "https://custom.test");
      await click(paused, button);
      await held(paused, custom);
      await worker.evaluate(o => enqueue(() => manageSite({action: "removeSite", fromManage: true, origin: o})), custom);
      await setGrants([custom]); // Chrome finishes approval after the other manager deleted the row.
      await approve(paused);
      assert.match(await text(paused), /이미 삭제/);
      const result = await state();
      assert.deepEqual([result.saved, result.sites, result.grants, result.active], [[], [], [], []]);
      await paused.close();
    }
    console.log("PASS toolbar and shortcut cannot recreate a deleted OFF row after delayed approval");

    for (const commit of [true, false]) {
      await setGrants([other]);
      const heldGrant = await worker.evaluate(async ({origin, missing, commit}) => {
        for (const token of ["first", "second"]) {
          onGrantMessage({data: {type: "grantStart", origin, token}});
        }
        // The owner fails before another already approved request reaches the worker.
        await enqueue(() => manageSite({action: "editSite", enabled: true, oldOrigin: missing, newOrigin: origin,
          grantToken: "first", newlyGranted: true, fromManage: true})).catch(() => {});
        const held = await chrome.permissions.contains({origins: [origin]});
        await enqueue(() => manageSite({action: commit ? "addSite" : "grantFailed", fromManage: true,
          origin, grantToken: "second", newlyGranted: false}));
        await pending;
        return held;
      }, {origin: other, missing: custom, commit});
      assert.equal(heldGrant, true);
      const result = await state();
      assert.deepEqual(result.grants, commit ? [other] : []);
      assert.deepEqual(result.sites, result.grants);
      if (commit) await worker.evaluate(origin => enqueue(() => manageSite({action: "removeSite", fromManage: true, origin})), other);
    }
    console.log("PASS concurrent requests defer rollback until all writers fail and preserve a committed grant");

    await setGrants([custom, "https://*/*"]);
    await worker.evaluate(async origin => {
      await enqueue(() => manageSite({action: "addSite", origin, fromManage: true}));
      await enqueue(() => saveSites(new Set([origin, "https://other.test/*"])));
      globalThis.originalContains = chrome.permissions.contains;
      chrome.permissions.contains = async access => (await originalContains(access)) ||
        (await chrome.permissions.getAll()).origins.includes("https://*/*");
    }, custom);
    const keyboard = await manage(a.id);
    try {
      const current = keyboard.locator("#site-list").getByRole("switch").first();
      await keyboard.bringToFront();
      await current.focus();
      await keyboard.keyboard.press("Space");
      await idle(keyboard);
      assert.match(await text(keyboard), /모든 사이트 접근은 계속 허용/);
      assert.deepEqual((await state()).grants, ["https://*/*"]);
      assert.equal(await current.evaluate(el => document.activeElement === el && !el.checked), true);
      for (const expected of ["https://other.test 사용", "add-input"]) {
        await keyboard.locator(".delete").first().focus();
        await keyboard.keyboard.press("Enter");
        await idle(keyboard);
        assert.equal(await keyboard.evaluate(() => document.activeElement.id || document.activeElement.getAttribute("aria-label")), expected);
      }
    } finally {
      await worker.evaluate(() => { chrome.permissions.contains = originalContains; delete globalThis.originalContains; });
      await keyboard.close();
      await setGrants([]);
    }
    console.log("PASS broad Chrome access stays visible after OFF, keyboard focus follows switches and deletion");

    p = await manage(a.id, "race");
    await p.locator("#add-input").fill("custom.test");
    await click(p, "#add-site");
    await held(p, custom);
    await approve(p);
    assert.match(await text(p), /등록했습니다/);
    await p.locator(".edit").click();
    await p.locator("#site-list input[type=text]").fill("other.test");
    await click(p, ".save");
    await held(p, other);
    const intent = await worker.evaluate(async origin => {
      const saved = await chrome.storage.session.get(null);
      const intent = Object.values(saved).find(item => item?.newOrigin === origin);
      // Drop the in-memory token as on a worker restart, then replay onAdded.
      for (const timer of managedGrants.get(origin).tokens.values()) clearTimeout(timer);
      managedGrants.delete(origin);
      await restoreGrantIntents();
      onPermissionsAdded({origins: [origin]});
      return [intent?.oldOrigin, intent?.newOrigin, managedGrants.get(origin)?.tokens.has(intent?.token)];
    }, other);
    assert.deepEqual(intent, [custom, other, true]);
    await held(p, other);
    await approve(p);
    assert.match(await text(p), /수정했습니다/);
    assert.deepEqual((await state()).sites, [other]);
    assert.deepEqual((await state()).grants, [other]);
    assert.deepEqual(await worker.evaluate(async () => Object.keys(await chrome.storage.session.get(null))
      .filter(k => k.startsWith("frameon-grant-"))), []);
    console.log("PASS recovered session intent prevents onAdded from preempting a delayed edit");
    await click(p, ".delete");
    await idle(p);
    await p.close();
    console.log("PASS grantStart defers early onAdded through both add and atomic edit beyond the grace period");
    for (const mode of ["navigate", "reject"]) {
      p = await popup(a.id, "race");
      await click(p, "#site");
      await held(p, custom);
      if (mode === "navigate") await a.page.goto("https://other.test/moved");
      else await worker.evaluate(() => { globalThis.rejectRegistration = true; });
      await approve(p);
      assert.match(await text(p), mode === "navigate" ? /주소가 바뀌/ : /registration failed/);
      assert.deepEqual((await state()).grants, []);
      assert.deepEqual((await state()).sites, []);
      await p.close();
      if (mode === "navigate") await a.page.goto("https://custom.test/watch");
      else await worker.evaluate(() => { globalThis.rejectRegistration = false; });
    }
    console.log("PASS early onAdded cannot defeat grant rollback after navigation or registration failure");
    const observer = await manage(a.id);
    p = await popup(a.id, "race");
    await click(p, "#site");
    await held(p, custom);
    await p.close();
    await observer.locator("#site-list p").waitFor();
    assert.deepEqual((await state()).sites, [custom]);
    assert.deepEqual((await state()).grants, [custom]);
    assert.equal(await worker.evaluate(() => managedGrants.size), 0);
    await click(observer, ".delete");
    await idle(observer);
    await observer.close();
    console.log("PASS grantAbort recovers approved access when a toolbar page closes before sending addSite");

    const enter = (page, selector, composing = false) => page.locator(selector).evaluate((input, isComposing) => {
      window.inClick = true;
      input.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true, isComposing}));
      window.inClick = false;
    }, composing);
    p = await manage(b.id, "shortcut");
    assert.equal(await p.locator("#site-list kbd").textContent(), "Ctrl+Shift+M");
    for (const [value, expected] of [["bad address", /올바른 사이트/], ["chrome://flags", /등록할 수 없는/],
      ["https://chromewebstore.google.com/", /등록할 수 없는/], ["*.youtube.com", /올바른 사이트/]]) {
      await p.locator("#add-input").fill(value);
      await enter(p, "#add-input");
      assert.match(await text(p), expected);
      const error = await worker.evaluate(async origin => {
        try { await enqueue(() => manageSite({action: "addSite", fromManage: true, origin})); }
        catch (e) { return e.message; }
      }, value);
      assert.match(error, expected);
    }
    await p.locator("#add-input").fill("한글.test");
    await enter(p, "#add-input", true);
    assert.deepEqual(await p.evaluate(() => requests), []);
    await p.close();
    console.log("PASS direct add validates in both contexts, ignores IME Enter and displays the assigned shortcut");

    const typed = " 한글.test:8443/v?id=8#part ";
    for (const mode of ["deny", "reject", "existing", "disconnect"]) {
      const before = mode === "existing" ? [idn] : [];
      await setGrants(before);
      await worker.evaluate(reject => { globalThis.rejectRegistration = reject; }, ["reject", "existing"].includes(mode));
      p = await manage(b.id, mode);
      await p.locator("#add-input").fill(typed);
      await click(p, "#add-site");
      await idle(p);
      assert.deepEqual(await p.evaluate(() => requests), [{origin: idn, sync: true}]);
      assert.deepEqual((await state()).grants, before);
      assert.deepEqual((await state()).sites, []);
      assert.equal(await p.locator("#add-input").inputValue(), typed);
      if (mode === "deny") assert.match(await text(p), /등록을 취소했습니다/);
      await p.close();
    }
    console.log("PASS direct add retains preexisting access and input on denial, registration failure and disconnection");

    await worker.evaluate(() => { globalThis.concurrentRegistration = true; });
    p = await manage(b.id);
    await p.locator("#add-input").fill("custom.test");
    await click(p, "#add-site");
    await idle(p);
    assert.match(await text(p), /another registration won/);
    assert.deepEqual((await state()).grants, [custom]);
    assert.deepEqual((await state()).sites, [custom]);
    await worker.evaluate(async origin => {
      globalThis.concurrentRegistration = false;
      await enqueue(() => dropSite(origin));
    }, custom);
    await p.close();
    console.log("PASS direct addition protects the existing registration and grant when another client registers first");

    const target = await makeTab(idn.slice(0, -1) + "watch");
    const ready = () => worker.evaluate(tabId => player(tabId, "ready").catch(() => null), target.id);
    assert.equal(await ready(), null);
    await worker.evaluate(({id, origin}) => report(id, new Error(unregisteredMessage(origin))), {id: target.id, origin: idn});
    p = await manage(b.id);
    await p.locator("#add-input").fill(typed);
    await enter(p, "#add-input");
    await idle(p);
    assert.deepEqual(await p.evaluate(() => requests), [{origin: idn, sync: true}]);
    assert.deepEqual((await state()).grants, [idn]);
    assert.deepEqual((await state()).sites, [idn]);
    assert.equal((await ready()).customOrigin, idn);
    assert.equal(await worker.evaluate(id => chrome.action.getBadgeText({tabId: id}), target.id), "");
    assert.equal(await p.locator("#add-input").inputValue(), "");
    assert.equal(await p.locator("#site-list p").textContent(), idn.slice(0, -2));
    await p.locator("#add-input").fill(typed);
    await p.locator("#add-input").press("Enter");
    assert.match(await text(p), /이미 등록된 사이트입니다/);
    assert.equal(await p.evaluate(() => requests.length), 1);
    await fits(p);
    console.log("PASS Enter grants synchronously, normalizes an IDN, injects an open tab, clears the badge and rejects duplicates");

    await p.locator(".edit").click();
    const draft = p.locator("#site-list input[type=text]");
    await draft.fill("my-draft.test:123/path");
    const another = await popup(a.id);
    await click(another, "#site");
    await idle(another);
    assert.deepEqual(await another.evaluate(() => requests), [{origin: custom, sync: true}]);
    await p.waitForFunction(() => document.querySelector("#manage-count").textContent === "2개");
    await another.close();
    await p.bringToFront();
    await p.evaluate(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await refreshManagement();
    });
    assert.equal(await draft.inputValue(), "my-draft.test:123/path");
    assert.equal(await p.locator("#add-input").inputValue(), typed);
    assert.equal(await p.locator("#site-list p").textContent(), "https://custom.test");
    await draft.press("Escape");
    assert.equal(await draft.count(), 0);
    assert.equal(await p.locator("#add-input").inputValue(), typed);
    assert.deepEqual(await p.locator("#site-list p").allTextContents(), ["https://custom.test", idn.slice(0, -2)]);
    for (let i = 0; i < 2; i++) {
      await p.locator(".delete").first().click();
      await idle(p);
    }
    assert.deepEqual((await state()).grants, []);
    assert.deepEqual((await state()).sites, []);
    await p.close();
    await target.page.close();
    console.log("PASS toolbar changes refresh a background manager, and focus or visibility refreshes preserve both drafts");

    await setGrants([custom, other]);
    await worker.evaluate(async ({a, b, custom, other}) => {
      for (const [tabId, origin] of [[a, custom], [b, other]]) await enqueue(() => manageSite({action: "addSite", tabId, origin}));
      await enqueue(() => perform("toggle", a));
    }, {a: a.id, b: b.id, custom, other});
    p = await manage(b.id);
    await p.locator(".edit").first().click();
    const input = p.locator("#site-list input[type=text]");
    assert.equal(await input.inputValue(), "https://custom.test");
    for (const [value, message] of [["not a url", "올바른 사이트 주소를 입력하세요."],
      ["chrome://settings", "등록할 수 없는 주소입니다."], ["chromewebstore.google.com", "등록할 수 없는 주소입니다."],
      ["*.youtube.com", "올바른 사이트 주소를 입력하세요."],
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
    console.log("PASS client and worker reject malformed, restricted, wildcard, duplicate and unchanged edits before permission requests");

    p = await manage(b.id);
    await p.bringToFront();
    await p.evaluate(() => {
      chrome.permissions.request = () => {
        window.activation = navigator.userActivation.isActive;
        return new Promise((resolve, reject) => {
          window.answer = fail => fail ? reject(Error("Permissions request failed.")) : resolve(false);
        });
      };
    });
    for (const scenario of ["add", "edit", "other-focus"]) {
      if (scenario === "edit") await p.locator(".edit").first().click();
      const retry = p.locator(scenario === "add" ? "#add-input" : "#site-list input[type=text]");
      await retry.fill("denied.example");
      await retry.press("Enter");
      assert.equal(await retry.isDisabled(), true);
      await p.waitForFunction(() => document.activeElement === document.body);
      if (scenario === "other-focus") await p.locator("#auto-fit-aspect").focus();
      await p.evaluate(s => answer(s === "edit"), scenario);
      await idle(p);
      assert.equal(await p.evaluate(() => activation), true);
      assert.equal(await retry.inputValue(), "denied.example");
      assert.equal(await (scenario === "other-focus" ? p.locator("#auto-fit-aspect") : retry)
        .evaluate(el => el === document.activeElement), true);
      assert.match(await text(p), scenario === "edit" ? /작업을 완료하지 못했습니다/ : /취소했습니다/);
    }
    await p.close();
    console.log("PASS A15 deferred denial and errors restore the address field without stealing focus or exposing English");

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
    await p.locator("#site-list input[type=text]").fill(" 한글.test:8443/v?q=1#x ");
    await enter(p, "#site-list input[type=text]");
    await idle(p);
    assert.deepEqual(await p.evaluate(() => requests), [{origin: idn, sync: true}]);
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
    await p.locator("#site-list input[type=text]").fill("http://custom.test:8080/video");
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
    await checkToolbar(a.id, "이 사이트 끄기", 2);
    assert.equal(await worker.evaluate(id => chrome.action.getBadgeText({tabId: id}), a.id), "");
    assert.deepEqual((await state()).sites, [custom, idn].sort());
    assert.deepEqual((await state()).grants, [custom, idn].sort());
    await p.close();
    console.log("PASS edited origin keeps registration and clears its stale badge when immediate injection fails");

    p = await manage(a.id);
    await p.locator("#add-input").fill("other.test");
    await click(p, "#add-site");
    await idle(p);
    assert.match(await text(p), /등록했습니다.*새로고침/);
    assert.deepEqual((await state()).sites, [custom, other, idn].sort());
    assert.deepEqual((await state()).grants, [custom, other, idn].sort());
    await p.close();
    console.log("PASS direct addition survives immediate injection failure and reports the need to refresh");
  } finally {
    await context?.close();
    fs.rmSync(fixture, {recursive: true, force: true});
  }
}

async function exerciseEntryWindows(context, worker) {
  for (const change of ["replace", "gap", "sidebar", "removed"]) {
    const page = await context.newPage();
    try {
      const url = "https://www.youtube.com/watch?v=race-" + change;
      await page.route("**/*", r => r.fulfill({contentType:"text/html", body:
        '<article id="movie_player" class="ad-showing" style="width:480px;height:270px">' +
        '<video width="480" height="270"></video><button>Skip</button></article><aside></aside>'}));
      await page.goto(url);
      const tab = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url), url);
      const result = await worker.evaluate(async ({tabId, change}) => {
        const send = chrome.tabs.sendMessage;
        const tokens = [];
        chrome.tabs.sendMessage = async (id, msg, ...args) => {
          if (id === tabId && msg.method === "open") tokens.push(msg.requestId);
          const reply = await send(id, msg, ...args);
          if (id === tabId && msg.method === "probe" && reply.ok) {
            tokens.push(reply.requestId);
            // The page commits a DOM change after probe and before windows.create.
            await chrome.scripting.executeScript({target:{tabId}, args:[change], func: mode => {
              const owner = document.querySelector("article");
              owner.classList.remove("ad-showing");
              owner.innerHTML = mode === "replace" ? "<video id=main></video>" : "";
              if (mode === "removed") owner.remove();
              document.querySelector("aside").innerHTML =
                '<div class="ad-slot"><video controls></video></div>' +
                (mode === "sidebar" || mode === "removed" ? '<video width="800" controls></video>' : "");
            }});
          }
          return reply;
        };
        try {
          await onCommand("toggle", await chrome.tabs.get(tabId));
          const state = await enqueue(() => perform("status", tabId));
          return {tokens, active: state.active, entry: state.entry, message: state.message,
            win: (await chrome.tabs.get(tabId)).windowId};
        } finally { chrome.tabs.sendMessage = send; }
      }, {tabId:tab.id, change});
      assert.equal(result.tokens.length, 2);
      assert.ok(result.tokens[0] && result.tokens[0] === result.tokens[1]);
      assert.equal(await page.locator("aside :popover-open").count(), 0);
      if (change === "removed") {
        assert.equal(result.active, false);
        assert.equal(result.win, tab.windowId);
        assert.match(result.message, /광고 전환/);
      } else {
        assert.equal(result.active, true);
        assert.notEqual(result.win, tab.windowId);
        if (change !== "replace") {
          assert.equal(result.entry, "waiting");
          await page.locator("article:popover-open").evaluate(el => el.innerHTML = '<video id="main"></video>');
        }
        await page.waitForFunction(() => document.querySelector("article:popover-open #main")?.style
          .getPropertyPriority("width") === "important");
        assert.equal(await worker.evaluate(async id => (await chrome.tabs.get(id)).windowId, tab.id), result.win);
        await worker.evaluate(id => enqueue(() => perform("restore", id)), tab.id);
      }
    } finally { await page.close(); }
  }
  console.log("PASS probe and open bind one entry player across replacement, delayed content and competing sidebars");
  console.log("PASS a missing entry owner restores the source tab and reports the transition error on the shortcut");
}

async function exerciseControlWindows(context, worker) {
  // Observe the real open/restore path in addition to the cold-worker fixture.
  await worker.evaluate(() => {
    const {sendMessage, update} = chrome.tabs;
    const opens = [], mutes = [];
    chrome.tabs.sendMessage = (id, message, ...rest) => {
      if (message.method === "open") opens.push(message);
      return sendMessage(id, message, ...rest);
    };
    chrome.tabs.update = (...args) => {
      if (args.some(arg => arg && typeof arg === "object" && "muted" in arg)) mutes.push(args);
      return update(...args);
    };
    globalThis.finishControlTrace = () => {
      Object.assign(chrome.tabs, {sendMessage, update});
      return {opens, mutes};
    };
  });
  for (const dedicated of [true, false]) {
    const page = await context.newPage();
    const url = dedicated ? "https://www.youtube.com/watch?v=controls" : "https://custom.example/watch";
    await page.route("**/*", route => route.fulfill({contentType: "text/html", body: `
      <style>article{width:320px;height:180px;position:relative}video{width:100%;height:100%}
      .control-bar{position:absolute;bottom:0;left:0;z-index:2}</style>
      <article id="${dedicated ? "movie_player" : "media"}"><video></video>
        <div class="control-bar ${dedicated ? "ytp-chrome-bottom" : ""}">
          <button>Play</button><button>Mute</button>
          <button id="settings" onclick="this.nextElementSibling.hidden=false">Settings</button>
          <div role="menu" hidden><button>Quality</button></div>
        </div>
      </article><script>
        const size = () => document.querySelector(".control-bar").style.width =
          document.querySelector("article").clientWidth + "px";
        size();
        addEventListener("resize", size);
      </script>`}));
    await page.goto(url);
    const tab = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url), url);
    const op = action => worker.evaluate(([id, action]) => enqueue(() => perform(action, id)), [tab.id, action]);
    const snapshot = () => worker.evaluate(async id => {
      const saved = await record(id);
      return {saved, bounds: windowBounds(await chrome.windows.get(saved.popup))};
    }, tab.id);
    const checkNormal = async () => {
      await page.waitForFunction(() => document.querySelector(".control-bar").offsetWidth === 320);
      await page.evaluate(dedicated => {
        const full = document.createElement("button");
        if (dedicated) full.className = "ytp-fullscreen-button";
        full.textContent = full.title = "Fullscreen";
        full.onclick = () => full.dataset.clicked = "true";
        document.querySelector(".control-bar").append(full);
      }, dedicated);
      const full = page.locator("[title=Fullscreen]");
      await full.click();
      assert.equal(await full.getAttribute("data-clicked"), "true");
      await full.evaluate(el => el.remove());
    };
    await checkNormal();
    assert.equal((await op("toggle")).active, true); // probe with no fullscreen button or native controls
    await page.waitForFunction(() => document.querySelector("article:popover-open") &&
      innerWidth > 320 && document.querySelector(".control-bar").offsetWidth === innerWidth);
    const before = await snapshot();
    await page.locator("#settings").click();
    await page.locator("[role=menu]").waitFor();
    assert.deepEqual(await snapshot(), before);
    await op("restore");
    await checkNormal();
    if (!dedicated) {
      await page.evaluate(() => {
        document.body.innerHTML = '<section><article><video></video></article>' +
          '<div class="chat"><button title="Fullscreen chat">Chat</button><input type=range></div></section>';
      });
      await assert.rejects(op("toggle"), /플레이어를 찾지 못했습니다/);
    }
    assert.equal(await worker.evaluate(async id => (await chrome.tabs.get(id)).windowId, tab.id), tab.windowId);
    assert.equal((await op("status")).active, false);
    await page.close();
  }
  const {opens, mutes} = await worker.evaluate(() => finishControlTrace());
  assert.equal(opens.length, 2);
  assert.ok(opens.every(m => !("soloAudio" in m || "soloTabId" in m)));
  assert.deepEqual(mutes, []);
  console.log("PASS dedicated and custom controls resize from 320px and restore, site menus preserve popup and tab fullscreen works");
  console.log("PASS real open and restore leave audio alone and custom probe rejects unrelated chat controls before moving tabs");
}

async function exerciseDisplay() {
  // Use native window geometry. An emulated viewport would mask Chrome's popup frame.
  const context = await chromium.launchPersistentContext("", {
    channel: "chrome", headless: true, viewport: null, ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--screen-info={1600x900}"]
  });
  try {
    context.setDefaultTimeout(5000);
    const {worker, id} = await require("./player.cjs")(context, ["www.youtube.com", "custom.example"]);
    await context.route("https://www.youtube.com/**", route => route.fulfill({
      contentType: "text/html", body: '<div id="movie_player"><video muted controls></video>' +
        '<button class="ytp-fullscreen-button" style="position:absolute;bottom:10px;z-index:2">Full</button></div><aside>chat</aside>'
    }));
    await context.route("https://www.youtube-nocookie.com/**", route => route.fulfill({body: "embed"}));
    const play = (page, width, height) => page.evaluate(async ([width, height]) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const video = document.querySelector("video");
      video.srcObject = canvas.captureStream(10);
      canvas.getContext("2d").fillRect(0, 0, width, height);
      await video.play();
    }, [width, height]);
    const makeVideo = async (width, height) => {
      const page = await context.newPage();
      await page.goto("https://www.youtube.com/watch?v=" + width);
      const tab = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url), page.url());
      await play(page, width, height);
      return {page, tab};
    };
    const {page, tab} = await makeVideo(320, 180);
    const portrait = await makeVideo(180, 320);
    const op = (action, target = tab) => worker.evaluate(([action, id]) =>
      enqueue(() => perform(action, id)), [action, target.id]);
    const win = (target = tab) => worker.evaluate(async id =>
      chrome.windows.get((await chrome.tabs.get(id)).windowId), target.id);
    const miniLabel = target => worker.evaluate(async tabId => {
      const [{result}] = await chrome.scripting.executeScript({target: {tabId}, func: () => {
        const panel = document.querySelector("body > div[popover]:not(#movie_player)");
        return chrome.dom.openOrClosedShadowRoot(panel).querySelector('[data-action="toggleFullscreen"]').textContent;
      }});
      return result;
    }, target.id);
    const assertRatio = async (p, target) => {
      const w = await win(target);
      const {width, height} = await worker.evaluate(id => chrome.tabs.get(id), target.id);
      await p.waitForFunction(({width, height}) => {
        const v = document.querySelector("video");
        return innerWidth === width && innerHeight === height &&
          v.videoWidth && innerWidth * v.videoHeight === innerHeight * v.videoWidth;
      }, {width, height});
      const {area, frameWidth, frameHeight} = await worker.evaluate(async id => (await player(id, "metrics")).metrics, target.id);
      assert.ok(w.left >= area.left && w.top >= area.top && w.left + w.width <= area.left + area.width &&
        w.top + w.height <= area.top + area.height);
      assert.deepEqual(await p.evaluate(() => [innerWidth, innerHeight]), [w.width - frameWidth, w.height - frameHeight]);
    };
    const checkBounds = await worker.evaluate(() => {
      const win = {width: 960, height: 600, left: 800, top: -3000};
      const area = {left: -1280, top: -720, width: 1280, height: 720};
      return [null, 0, 0.24, 4.51, Infinity, 9 / 16].map(ratio =>
        fitAspectBounds(win, {ratio, frameWidth: 16, frameHeight: 40, area}));
    });
    assert.deepEqual(checkBounds, [null, null, null, null, null, {width: 394, height: 712, left: -394, top: -720}]);
    await assert.rejects(op("toggleFullscreen"), /영상 창에서만/);
    await assert.rejects(op("fitAspect"), /영상 창에서만/);
    await op("toggle");
    await assertRatio(page, tab);
    await op("toggle", portrait.tab);
    await assertRatio(portrait.page, portrait.tab);
    assert.ok((await win(portrait.tab)).height > 850);
    console.log("PASS native 16:9 and 9:16 viewports fit the work area without bars, invalid ratios leave bounds alone");

    const url = "chrome-extension://" + id + "/popup.html";
    const manager = await context.newPage();
    await manager.goto(url + "?page=manage");
    const fit = manager.getByRole("switch", {name: "열 때 영상 비율에 창 자동 맞춤", exact: true});
    const hide = manager.getByRole("switch", {name: "상단 호버 안내 바 숨기기", exact: true});
    const suspend = manager.getByRole("switch", {name: "숨겨진 채팅·주변 영역 렌더링 절전", exact: true});
    await manager.locator("#auto-fit-aspect:enabled").waitFor();
    assert.equal(await fit.isChecked(), true);
    assert.equal(await hide.isChecked(), false);
    assert.equal(await suspend.isChecked(), true);
    const checkBackground = async enabled => {
      for (const p of [page, portrait.page]) await p.waitForFunction(enabled => {
        const chat = document.querySelector("aside");
        return enabled ? chat.style.contentVisibility === "hidden" &&
          chat.style.getPropertyPriority("content-visibility") === "important" : !chat.hasAttribute("style");
      }, enabled);
    };
    await checkBackground(true);
    await worker.evaluate(() => {
      const original = chrome.tabs.sendMessage;
      globalThis.configs = [];
      globalThis.resetConfigProbe = () => {
        chrome.tabs.sendMessage = original;
        delete globalThis.configs;
        delete globalThis.resetConfigProbe;
      };
      chrome.tabs.sendMessage = (id, msg, ...args) => {
        if (msg.method === "config" && "suspend" in msg) configs.push([id, msg.suspend, "hideHint" in msg]);
        return original(id, msg, ...args);
      };
    });
    try {
      for (const enabled of [false, true]) {
        await suspend.setChecked(enabled);
        await checkBackground(enabled);
        assert.equal(await manager.evaluate(async () =>
          (await chrome.storage.local.get("suspend-background"))["suspend-background"]), enabled);
        const sent = await worker.evaluate(() => configs.splice(0));
        assert.deepEqual(sent.sort(), [tab.id, portrait.tab.id].map(id => [id, enabled, false]).sort());
      }
    } finally {
      await worker.evaluate(() => resetConfigProbe());
    }
    console.log("PASS suspend-background defaults on and both live popups receive independent OFF and ON configurations");
    for (const width of [400, 800]) {
      await manager.setViewportSize({width, height: 720});
      assert.ok(await manager.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await fit.uncheck();
    await suspend.uncheck();
    await checkBackground(false);
    await hide.check();
    const hint = p => p.locator("body > div[popover]:not(#movie_player):popover-open");
    for (const p of [page, portrait.page]) {
      await hint(p).waitFor({state: "detached"});
      await p.mouse.move(30, 12);
      assert.equal(await hint(p).count(), 0);
    }
    await manager.reload();
    await manager.locator("#hide-top-hint:enabled").waitFor();
    assert.equal(await fit.isChecked(), false);
    assert.equal(await hide.isChecked(), true);
    assert.equal(await suspend.isChecked(), false);
    await op("restore", portrait.tab);
    await op("restore");
    await op("toggle");
    const initial = await win();
    assert.deepEqual([initial.width, initial.height], [960, 600]);
    assert.equal(await page.locator("aside").getAttribute("style"), null);
    assert.equal(await hint(page).count(), 0);
    await op("toggleFullscreen");
    await page.mouse.move(30, 10);
    assert.equal(await hint(page).count(), 0);
    await page.reload();
    await page.locator("#movie_player:popover-open").waitFor();
    assert.equal(await hint(page).count(), 0);
    assert.equal(await page.locator("aside").getAttribute("style"), null);
    await suspend.check();
    await page.waitForFunction(() => document.querySelector("aside").style.contentVisibility === "hidden");
    assert.equal(await hint(page).count(), 0);
    console.log("PASS background preference survives a popup reopen and document restart without changing the hidden hint");
    await hide.uncheck();
    await worker.evaluate(() => pending);
    await page.mouse.move(30, 180);
    assert.equal(await hint(page).count(), 0);
    await page.mouse.move(30, 40);
    await hint(page).waitFor({state: "attached"});
    assert.equal(await miniLabel(tab), "전체화면 해제");
    await op("toggleFullscreen");
    assert.equal(await miniLabel(tab), "전체화면");
    console.log("PASS fullscreen and hidden hint preferences survive independent config changes and popup reload");
    await op("restore");
    console.log("PASS 400/800px management settings persist, hide both open hints, survive navigation and skip auto-fit");

    await portrait.page.close();
    const next = await makeVideo(640, 360);
    const target = next.tab, video = next.page;
    const act = name => op(name, target);
    const previousState = () => worker.evaluate(async id => {
      const saved = await record(id);
      return Object.hasOwn(saved, "preFullscreenState") ? saved.preFullscreenState : null;
    }, target.id);
    await act("toggle");
    const popup = await win(target);
    await worker.evaluate(id => chrome.windows.update(id, {width: 812, height: 600}), popup.id);
    const toolbar = await context.newPage();
    await toolbar.setViewportSize({width: 288, height: 600});
    await toolbar.addInitScript(id => {
      chrome.tabs.getCurrent = async () => undefined;
      chrome.tabs.query = async () => [{id}];
    }, target.id);
    await toolbar.goto(url + "?fixture=toolbar");
    const button = toolbar.locator("#fullscreen");
    const click = async selector => {
      await toolbar.locator(selector).click();
      await toolbar.locator("#toggle:enabled").waitFor();
      assert.ok(await toolbar.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    };
    await click("#fit-aspect");
    await assertRatio(video, target);
    await click("#fullscreen");
    assert.equal(await button.textContent(), "전체화면 해제");
    assert.equal(await miniLabel(target), "전체화면 해제");
    assert.equal(await previousState(), "normal");
    assert.equal((await act("status")).fullscreen, true);
    await video.waitForFunction(() => outerWidth === innerWidth && outerHeight === innerHeight);
    await toolbar.reload();
    await toolbar.locator("#fullscreen:enabled").waitFor();
    assert.equal(await button.textContent(), "전체화면 해제");
    await click("#fullscreen");
    assert.equal((await win(target)).state, "normal");
    assert.equal(await miniLabel(target), "전체화면");
    assert.equal(await previousState(), null);
    await worker.evaluate(id => chrome.windows.update(id, {state: "maximized"}), popup.id);
    await act("toggleFullscreen");
    await act("toggleFullscreen");
    assert.equal((await win(target)).state, "maximized");
    assert.equal(await previousState(), null);
    await click("#fullscreen");
    await video.waitForFunction(() => outerHeight === innerHeight);
    assert.equal(await previousState(), "maximized");
    assert.equal(await miniLabel(target), "전체화면 해제");
    await video.keyboard.press("Escape");
    await video.waitForFunction(() => outerHeight > innerHeight);
    assert.equal((await win(target)).state, "maximized");
    assert.equal((await act("status")).active, true);
    assert.equal(await previousState(), null);
    assert.equal(await miniLabel(target), "전체화면");
    console.log("PASS toolbar and Escape synchronize the mini label, restore maximized state and clear the saved preference");
    // Reproduce a renderer that still thinks it is borderless after restoration.
    await worker.evaluate(async id => {
      const send = chrome.tabs.sendMessage;
      chrome.tabs.sendMessage = async (...args) => {
        const response = await send(...args);
        if (args[1].method === "metrics") Object.assign(response.metrics, {frameWidth: 0, frameHeight: 0});
        return response;
      };
      try { await enqueue(() => perform("fitAspect", id)); }
      finally { chrome.tabs.sendMessage = send; }
    }, target.id);
    await assertRatio(video, target);
    console.log("PASS 288px toolbar refits a resized video and toggles a zero-frame fullscreen window back to its prior state");

    await worker.evaluate(id => chrome.windows.update(id, {state: "maximized"}), popup.id);
    await act("toggleFullscreen");
    assert.equal(await previousState(), "maximized");
    await click("#fit-aspect");
    await assertRatio(video, target);
    assert.equal((await win(target)).state, "normal");
    assert.equal(await miniLabel(target), "전체화면");
    assert.equal(await previousState(), null);
    // Enter fullscreen outside Frameon, as with F11. No previous state applies.
    await worker.evaluate(id => chrome.windows.update(id, {state: "fullscreen"}), popup.id);
    await video.waitForFunction(() => outerHeight === innerHeight);
    await video.keyboard.press("Escape");
    await video.waitForFunction(() => outerHeight > innerHeight);
    assert.equal((await win(target)).state, "normal");
    assert.equal(await previousState(), null);
    console.log("PASS fitAspect clears the fullscreen label and cannot leak maximization into an external fullscreen cycle");

    await act("toggleFullscreen");
    await worker.evaluate(id => enqueue(() => perform("tile", id, undefined, undefined, undefined, false, undefined, "grid")), target.id);
    assert.equal((await win(target)).state, "normal");
    assert.equal(await previousState(), null);
    assert.equal(await miniLabel(target), "전체화면");
    console.log("PASS successful tiling also clears fullscreen state and label");

    await act("toggleFullscreen");
    await video.waitForFunction(() => outerHeight === innerHeight);
    await video.keyboard.press("Escape");
    await video.waitForFunction(() => outerHeight > innerHeight);
    assert.equal((await win(target)).state, "normal");
    assert.equal((await act("status")).active, true);
    assert.equal(await video.locator("#movie_player:popover-open").count(), 1);
    await video.keyboard.press("Escape");
    await video.locator("#movie_player:popover-open").waitFor({state: "detached"});
    assert.equal((await win(target)).id, target.windowId);
    for (const exit of ["shortcut", "toolbar", "site"]) {
      await act("toggle");
      await act("toggleFullscreen");
      if (exit === "shortcut") await worker.evaluate(async id => onCommand("toggle", await chrome.tabs.get(id)), target.id);
      else if (exit === "toolbar") await click("#toggle");
      else {
        await video.locator(".ytp-fullscreen-button").click();
        await video.locator("#movie_player:popover-open").waitFor({state: "detached"});
      }
      assert.equal((await win(target)).id, target.windowId);
      assert.equal((await act("status")).active, false);
    }
    console.log("PASS Escape only exits fullscreen first, toolbar, site button and toggle shortcut go straight to the tab");

    await video.evaluate(() => {
      document.body.innerHTML = '<iframe src="https://www.youtube-nocookie.com/embed/unknown"></iframe>';
    });
    await act("toggle");
    const embedded = await win(target);
    await assert.rejects(act("fitAspect"), /영상 비율 정보를 읽을 수 없습니다/);
    assert.equal((await win(target)).width, embedded.width);
    await act("restore");
    console.log("PASS unknown cross-origin iframe ratio reports the reason and preserves the window");
    await fit.check();
    await video.reload();
    await play(video, 320, 180);
    const failed = await worker.evaluate(async id => {
      const original = chrome.windows.update;
      let attempts = 0;
      chrome.windows.update = async (id, options) => {
        if (options.width) { attempts++; throw new Error("resize denied"); }
        return original(id, options);
      };
      try {
        const {active} = await enqueue(() => perform("toggle", id));
        return {active, attempts};
      } finally { chrome.windows.update = original; }
    }, target.id);
    assert.deepEqual(failed, {active: true, attempts: 1});
    await act("restore");
    console.log("PASS failed auto-fit never rolls back a successfully opened video");
    await exerciseControlWindows(context, worker);
    await exerciseEntryWindows(context, worker);
  } finally {
    await context.close();
  }
}

async function exerciseNative() {
  const context = await chromium.launchPersistentContext("", {
    channel: "chrome", headless: true, viewport: null, ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--screen-info={1600x900}"]
  });
  try {
    context.setDefaultTimeout(5000);
    const {worker, id} = await require("./player.cjs")(context, ["www.youtube.com"]);
    await context.route("https://www.youtube.com/**", r => r.fulfill({
      contentType: "text/html", body: '<title>Live</title><div id="movie_player"><video controls></video></div>'
    }));
    await worker.evaluate(() => {
      const h = globalThis.helper = {calls: [], configs: [], closed: 0, mode: "slow"};
      const send = chrome.tabs.sendMessage;
      chrome.tabs.sendMessage = async (tabId, msg, ...args) => {
        if (msg.method === "mark") await h.beforeMark?.(tabId);
        if (["mark", "unmark"].includes(msg.method)) h.calls.push({type: msg.method, tabId, token: msg.token});
        if (msg.method === "config" && "borderless" in msg) h.configs.push({tabId, msg});
        return send(tabId, msg, ...args);
      };
      chrome.runtime.connectNative = name => {
        h.name = name;
        let receive, closed;
        const port = {
          onDisconnect: {addListener(fn) { h.drop = closed = fn; }},
          onMessage: {addListener(fn) { h.receive = receive = fn; }},
          disconnect() { h.closed++; },
          postMessage(msg) {
            h.calls.push(msg);
            if (h.mode === "missing") {
              if (msg.type === "ping") throw Error("Specified native messaging host not found.");
              closed();
              return;
            }
            if (h.mode === "slow" && msg.type === "ping") return;
            if (h.mode === "drop" && msg.type === "apply") { closed(); return; }
            if (h.mode === "rejectCover" && msg.type === "setCoverTaskbar") {
              receive({id: msg.id, ok: false, message: "영역 변경 실패"});
              return;
            }
            if (h.mode === "keepCover" && msg.type === "setCoverTaskbar") {
              receive({id: msg.id, ok: false, active: true, count: 2, message: "기존 배치 유지"});
              return;
            }
            if (h.mode === "fail" && msg.type === "apply") {
              receive({id: msg.id, ok: false, message: "배치 실패"});
              return;
            }
            const active = msg.type === "apply" || (msg.type !== "restore" && borderlessActive);
            const count = ["partial", "isolated"].includes(h.mode) ? 1 : 2;
            receive({id: msg.id, ok: true, version: "1.9.0", active, count: active ? count : 0});
          }
        };
        return port;
      };
    });
    const pages = [], ids = [];
    for (const name of ["a", "b"]) {
      const page = await context.newPage();
      await page.goto("https://www.youtube.com/watch?v=" + name);
      const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, page.url());
      await worker.evaluate(id => enqueue(() => perform("toggle", id)), tabId);
      pages.push(page);
      ids.push(tabId);
    }
    const shortcut = () => worker.evaluate(async id => onCommand("tile", await chrome.tabs.get(id)), ids[0]);
    const checkLabels = async (text, targets = ids) => {
      const labels = await worker.evaluate(async targets => {
        await pending;
        return Promise.all(targets.map(async tabId => {
          const [{result}] = await chrome.scripting.executeScript({target: {tabId}, func: () => {
            const panel = document.querySelector("body > div[popover]:not(#movie_player)");
            return chrome.dom.openOrClosedShadowRoot(panel).querySelector('[data-action="tile"]').textContent;
          }});
          return result;
        }));
      }, targets);
      assert.deepEqual(labels, targets.map(() => text));
    };
    const state = () => worker.evaluate(() => ({
      active: borderlessActive, count: borderlessCount, connected: !!nativePort, closed: helper.closed,
      name: helper.name, calls: helper.calls, requests: hostRequests.size
    }));
    const clean = async () => {
      assert.deepEqual(await Promise.all(pages.map(page => page.title())), ["Live", "Live"]);
      const s = await state();
      assert.deepEqual([s.connected, s.active, s.count, s.requests], [false, false, 0, 0]);
    };
    // Both windows must open before the single, deliberately stalled ping replies.
    await checkLabels("분할");
    const probing = await state();
    assert.deepEqual(probing.calls.map(m => m.type), ["ping"]);
    assert.equal(probing.requests, 1);
    const cachedHelper = () => worker.evaluate(async () => (await chrome.storage.session.get("helperAvailable")).helperAvailable);
    await worker.evaluate(async () => {
      helper.mode = "normal";
      helper.receive({id: helper.calls[0].id, ok: true, version: "1.9.0", active: false});
      await helperProbe;
    });
    await checkLabels("프레임리스");
    await clean();
    assert.equal(await cachedHelper(), true);
    assert.equal((await state()).closed, 1);
    await worker.evaluate(() => { helper.calls = []; helper.configs = []; helper.closed = 0; });
    console.log("PASS two windows open without waiting for one shared ping and both receive the cached helper label");
    await shortcut();
    let result = await state();
    assert.equal(result.name, "com.frameon.borderless");
    assert.deepEqual(result.calls.map(m => m.type), ["ping", "mark", "mark", "apply", "unmark", "unmark"]);
    assert.deepEqual(result.calls.slice(1, 3).map(m => m.tabId), ids);
    const apply = result.calls[3];
    assert.equal(apply.coverTaskbar, true);
    assert.deepEqual(apply.tokens, result.calls.slice(1, 3).map(m => m.token));
    assert.equal(new Set(apply.tokens).size, 2);
    for (const token of apply.tokens) assert.match(token, /^FrameonMark-[0-9a-f]{16}$/);
    assert.deepEqual([result.connected, result.active, result.count], [true, true, 2]);
    await checkLabels("프레임리스 해제");
    assert.deepEqual(await Promise.all(pages.map(page => page.title())), ["Live", "Live"]);
    await worker.evaluate(() => onCommand("tile", undefined));
    await clean();
    assert.equal((await state()).calls.at(-1).type, "restore");
    assert.equal((await state()).closed, 1);
    console.log("PASS native shortcut marks two popups, applies distinct tokens, unmarks and releases without a tab");
    await checkLabels("프레임리스");
    const configs = await worker.evaluate(() => helper.configs);
    assert.deepEqual(configs, [true, false].flatMap(borderless => ids.map(tabId => ({
      tabId, msg: {action: "player", method: "config", borderless, helper: true}
    }))));
    console.log("PASS shortcut ON and OFF send the split label once to both live video popups");

    // Dispatch from both real Chrome frames. Observe the inputs at the action boundary,
    // since the native host does not itself consume expectedOrigin.
    await pages[0].evaluate(() => new Promise(resolve => {
      const frame = document.createElement("iframe");
      frame.hidden = true;
      frame.onload = () => resolve();
      frame.src = "/embed/child";
      document.body.append(frame);
    }));
    const contentTile = child => worker.evaluate(async ({tabId, child}) => {
      const original = perform;
      let received = null;
      perform = (...args) => {
        if (args[0] === "tile") received = [args[1], ...args.slice(2, 5).map(value => value === undefined)];
        return original(...args);
      };
      try {
        const frames = await chrome.scripting.executeScript({target: {tabId, allFrames: true}, args: [child], func: async child => {
          if ((self !== top) !== child) return;
          const response = await chrome.runtime.sendMessage({action: "tile", mode: "grid", tabId: -1,
            area: {left: 1, top: 1, width: 100, height: 200}, layout: {mode: "column"}, origin: "https://other.test/*"})
            .catch(() => null);
          return response?.borderless ?? null;
        }});
        const frame = frames.find(f => (f.frameId !== 0) === child);
        return {frame: frame.frameId, value: frame.result, received};
      } finally { perform = original; }
    }, {tabId: ids[0], child});
    const denied = await contentTile(true);
    assert.ok(denied.frame > 0);
    assert.equal(denied.value, null);
    assert.equal(denied.received, null);
    await clean();
    assert.deepEqual(await contentTile(false), {frame: 0, value: true, received: [ids[0], true, true, true]});
    await checkLabels("프레임리스 해제");
    console.log("PASS only top-frame tile is accepted and sender-supplied tab, area, layout and origin are ignored");
    await pages[1].reload();
    await pages[1].locator("#movie_player:popover-open").waitFor();
    await checkLabels("프레임리스 해제");
    const extra = await context.newPage();
    await extra.goto("https://www.youtube.com/watch?v=new");
    const extraId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, extra.url());
    await worker.evaluate(id => enqueue(() => perform("toggle", id)), extraId);
    await checkLabels("프레임리스 해제", [...ids, extraId]);
    console.log("PASS reload and newly opened players inherit the active split label");
    await worker.evaluate(() => helper.drop());
    await checkLabels("프레임리스", [...ids, extraId]);
    await clean();
    await worker.evaluate(id => enqueue(() => perform("restore", id)), extraId);
    await extra.close();
    console.log("PASS unexpected native disconnection resets every open mini bar");
    // Use the real capture listener and message route for both directions.
    for (const [index, text] of [[0, "프레임리스 해제"], [1, "프레임리스"]]) {
      const page = pages[index];
      await page.bringToFront();
      await page.mouse.move(25, 10);
      const [x, y] = await worker.evaluate(async tabId => {
        const [{result}] = await chrome.scripting.executeScript({target: {tabId}, func: () => {
          const panel = document.querySelector("body > div[popover]:not(#movie_player)");
          const r = chrome.dom.openOrClosedShadowRoot(panel).querySelector('[data-action="tile"]').getBoundingClientRect();
          return [r.x + r.width / 2, r.y + r.height / 2];
        }});
        return result;
      }, ids[index]);
      await page.mouse.click(x, y);
      await worker.evaluate(async active => {
        const limit = Date.now() + 3000;
        while (borderlessActive !== active) {
          if (Date.now() > limit) throw new Error("mini bar did not toggle");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }, index === 0);
      await checkLabels(text);
    }
    await clean();
    console.log("PASS clicking split in one actual mini bar and releasing from another updates both players");
    await worker.evaluate(() => { helper.mode = "fail"; });
    await assert.rejects(worker.evaluate(id => enqueue(() => perform("tile", id)), ids[0]), /배치 실패/);
    await clean();
    assert.deepEqual((await state()).calls.slice(-2).map(m => m.type), ["unmark", "unmark"]);
    console.log("PASS native layout failure clears every title and closes the port");
    await worker.evaluate(() => { helper.mode = "missing"; });
    await shortcut();
    await clean();
    await checkLabels("4분할");
    assert.equal(await cachedHelper(), false);
    const fallback = await worker.evaluate(async ids => Promise.all(ids.map(async id => {
      const w = await chrome.windows.get((await record(id)).popup);
      return [w.left, w.top, w.width, w.height];
    })), ids);
    assert.equal(fallback[0][0], 0);
    assert.equal(fallback[1][0], 800);
    assert.equal(fallback[0][2], 800);
    assert.equal(fallback[1][2], 800);
    console.log("PASS a missing native host falls back to the existing four-cell layout");
    const manager = await context.newPage();
    const url = "chrome-extension://" + id + "/popup.html";
    await manager.goto(url + "?page=manage");
    await manager.locator("#check-helper:enabled").waitFor();
    assert.equal(await manager.locator("#helper h3").textContent(), "프레임리스 분할 도우미 연동");
    assert.equal(await manager.locator("#cover-label").textContent(), "작업 표시줄까지 채우기 (프레임리스 풀스크린 분할)");
    assert.equal(await manager.locator("#helper-status").textContent(), "미설치 — 기본 4분할로 동작");
    assert.equal(await manager.locator("#extension-id").textContent(), "확장 ID: " + id);
    await worker.evaluate(() => { helper.mode = "normal"; });
    await manager.locator("#check-helper").click();
    await manager.getByText("연결됨 (v1.9.0)").waitFor();
    await clean();
    await checkLabels("프레임리스");
    assert.equal(await cachedHelper(), true);
    console.log("PASS shortcut fallback and management recheck synchronize missing and installed helper labels");
    const cover = manager.locator("#borderless-cover-taskbar");
    assert.equal(await cover.isChecked(), true);
    await shortcut();
    await cover.uncheck();
    await worker.evaluate(async () => {
      const limit = Date.now() + 3000;
      while (helper.calls.at(-1)?.type !== "setCoverTaskbar") {
        if (Date.now() > limit) throw new Error("missing cover change");
        if (!borderlessActive) throw new Error("lost native connection");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    });
    assert.equal((await state()).calls.at(-1).coverTaskbar, false);
    await manager.reload();
    await manager.locator("#borderless-cover-taskbar:enabled").waitFor();
    await manager.getByText("연결됨 (v1.9.0)").waitFor();
    assert.equal(await cover.isChecked(), false);
    assert.equal((await state()).connected, true);
    console.log("PASS helper probes close idle ports, preserve active ports, and synchronize taskbar settings live");
    const held = await worker.evaluate(() => {
      helper.mode = "slow";
      helper.held = nativePort;
      return [...nativeTokens];
    });
    assert.equal(held.length, 2);
    const delayed = await manager.evaluate(() => chrome.runtime.sendMessage({action: "helperStatus"}));
    assert.deepEqual([delayed.reason, delayed.installed, delayed.version, delayed.active, delayed.count],
      ["timeout", null, "1.9.0", true, 2]);
    assert.match(delayed.error, /응답하지 않습니다/);
    assert.equal(await cachedHelper(), true);
    assert.deepEqual(await worker.evaluate(() => {
      const ping = helper.calls.at(-1);
      helper.receive({id: ping.id, ok: true, active: false, count: 0, pendingRestore: 3, version: "stale"});
      helper.mode = "normal";
      return [ping.type, nativePort === helper.held, hostRequests.size, borderlessActive, borderlessCount,
        [...nativeTokens], diagnostics(false).pendingRestore, hostVersion];
    }), ["ping", true, 0, true, 2, held, 0, "1.9.0"]);
    await checkLabels("프레임리스 해제");
    const rechecked = await manager.evaluate(() => chrome.runtime.sendMessage({action: "helperStatus"}));
    assert.deepEqual([rechecked.installed, rechecked.version, rechecked.reason, rechecked.active], [true, "1.9.0", null, true]);
    assert.equal(await worker.evaluate(() => nativePort === helper.held), true);
    console.log("PASS E-1 a 3000ms active helperStatus timeout expires only its ping and ignores a late reply");
    await worker.evaluate(() => helper.receive({event: "state", active: true, count: 1}));
    assert.equal((await state()).count, 1);
    assert.equal((await state()).connected, true);
    await checkLabels("프레임리스 해제");
    await worker.evaluate(() => helper.receive({event: "state", active: false, count: 0}));
    await clean();
    await checkLabels("프레임리스");
    console.log("PASS host state changes leave split labels active until the last popup is released");
    console.log("PASS unsolicited zero-count state releases the last native connection");
    const toolbar = await context.newPage();
    await toolbar.setViewportSize({width: 288, height: 580});
    await toolbar.addInitScript(id => {
      chrome.tabs.getCurrent = async () => undefined;
      chrome.tabs.query = async () => [{id}];
    }, ids[0]);
    await toolbar.goto(url + "?toolbar");
    const tile = toolbar.locator("#tile-action:enabled");
    await tile.waitFor();
    assert.equal(await tile.textContent(), "프레임리스");
    assert.equal(await toolbar.locator("#shortcut").textContent(), "Alt + Shift + V");
    assert.equal(await toolbar.locator("#tile-keys span").textContent(), "분할·프레임리스 단축키");
    assert.equal(await toolbar.locator("#tile-shortcut").textContent(), "Alt + Shift + G");
    const grid = toolbar.locator("#tile-grid");
    const checkRow = async active => {
      assert.equal(await grid.textContent(), "기본 4분할");
      assert.equal(await grid.isDisabled(), active);
      assert.equal(await tile.evaluate(el => el.classList.contains("active")), active);
      const row = await toolbar.locator("#layout-actions").evaluate(el => {
        const [a, b] = Array.from(el.children, button => button.getBoundingClientRect());
        return [innerWidth, document.documentElement.scrollWidth - innerWidth, a.top === b.top,
          a.width === b.width, b.left - a.right, el.scrollWidth - el.clientWidth,
          [...el.children].every(button => button.scrollWidth <= button.clientWidth)];
      });
      assert.deepEqual(row, [288, 0, true, true, 6, 0, true]);
    };
    const bounds = () => worker.evaluate(async ids => Promise.all(ids.map(async id => {
      const {left, top, width, height} = await chrome.windows.get((await record(id)).popup);
      return [left, top, width, height];
    })), ids);
    const offsetFirst = () => worker.evaluate(async id => {
      await chrome.windows.update((await record(id)).popup, {left: 120, top: 80, width: 650, height: 420});
    }, ids[0]);
    await checkRow(false);
    await offsetFirst();
    const beforeGrid = (await state()).calls.length;
    await grid.click();
    await toolbar.locator("#status").filter({hasText: "2개 중 2개 창을 배치했습니다."}).waitFor();
    assert.deepEqual(await bounds(), fallback);
    assert.equal((await state()).calls.length, beforeGrid);
    await checkLabels("프레임리스");
    console.log("PASS explicit toolbar grid uses four cells without touching an installed native host");
    await tile.click();
    await toolbar.getByText("프레임리스 해제", {exact: true}).waitFor();
    await checkLabels("프레임리스 해제");
    await checkRow(true);
    const blocked = await toolbar.evaluate(tabId =>
      chrome.runtime.sendMessage({action: "tile", mode: "grid", tabId}), ids[0]);
    assert.deepEqual(blocked, {ok: false, message: "먼저 프레임리스 분할을 해제하세요."});
    assert.equal((await state()).active, true);
    console.log("PASS borderless ownership highlights its button, disables grid and rejects a stale grid request");
    assert.equal((await state()).calls.findLast(m => m.type === "apply").coverTaskbar, false);
    assert.ok(await toolbar.evaluate(() => innerWidth === 288 && document.documentElement.scrollWidth <= innerWidth));
    await tile.click();
    await toolbar.getByText("프레임리스", {exact: true}).waitFor();
    await checkLabels("프레임리스");
    await checkRow(false);
    await clean();
    console.log("PASS 288px toolbar shows both shortcuts and toggles borderless layout without overflow");
    await worker.evaluate(() => { helper.mode = "missing"; });
    await offsetFirst();
    const originalBounds = await bounds();
    assert.notDeepEqual(originalBounds, fallback);
    await tile.click();
    await toolbar.locator("#status").filter({hasText: "배포 폴더에서 보더리스 도우미 설치.bat를 실행하세요."}).waitFor();
    assert.deepEqual(await bounds(), originalBounds);
    await checkRow(false);
    await checkLabels("4분할");
    await clean();
    await worker.evaluate(() => { helper.mode = "normal"; });
    await tile.click();
    await toolbar.getByText("프레임리스 해제", {exact: true}).waitFor();
    await checkLabels("프레임리스 해제");
    await tile.click();
    await toolbar.getByText("프레임리스", {exact: true}).waitFor();
    await checkLabels("프레임리스");
    console.log("PASS a missing explicit helper shows installation guidance without moving windows and retries after installation");
    for (const target of ids) await worker.evaluate(id => enqueue(() => perform("restore", id)), target);
    await toolbar.reload();
    await toolbar.locator("#toggle:enabled").waitFor();
    assert.equal(await toolbar.locator("#tile-action").isVisible(), false);
    assert.equal(await toolbar.locator("#layout-actions").isVisible(), false);
    assert.equal(await grid.isVisible(), false);
    await assert.rejects(worker.evaluate(id => enqueue(() => perform("tile", id)), ids[0]), /먼저 방송을 영상 창으로 여세요/);
    await clean();
    console.log("PASS zero open windows hide the toolbar action and reject native layout without opening a port");

    const act = (action, tabId = ids[0]) => worker.evaluate(({action, tabId}) =>
      enqueue(() => perform(action, tabId)), {action, tabId});
    const mode = value => worker.evaluate(m => { helper.mode = m; }, value);
    for (const target of ids) await act("toggle", target);
    const windows = await worker.evaluate(async ids => Promise.all(ids.map(async id => (await record(id)).popup)), ids);
    const resize = (index, state) => worker.evaluate(([id, state]) => chrome.windows.update(id, {state}), [windows[index], state]);

    // Use Chrome's actual tabs and message receivers; vary only the API's incognito bit.
    await worker.evaluate(([tabId, winId]) => {
      const get = chrome.tabs.get, all = chrome.windows.getAll;
      chrome.tabs.get = async id => ({...await get(id), incognito: id === tabId});
      chrome.windows.getAll = async args => (await all(args)).map(win => ({...win, incognito: win.id === winId}));
      helper.resetModes = () => { chrome.tabs.get = get; chrome.windows.getAll = all; };
    }, [ids[1], windows[1]]);
    await mode("isolated");
    for (const i of [1, 0]) {
      const owner = ids[i], other = ids[1 - i];
      const start = await act("tile", owner);
      assert.deepEqual([start.openCount, start.borderless], [1, true]);
      await checkLabels("프레임리스 해제", [owner]);
      await checkLabels("프레임리스", [other]);
      assert.equal((await act("status", other)).borderless, false);
      const beforeProbe = (await state()).calls.length;
      const info = await act("helperStatus", other);
      assert.deepEqual([info.active, info.count], [false, 0]);
      assert.equal((await state()).calls.length, beforeProbe, "other mode must not touch the live port");
      await assert.rejects(act("tile", other), /다른 창 모드/);
      if (i) await worker.evaluate(() => onCommand("tile", undefined));
      assert.equal((await act("status", owner)).borderless, true);
      await act("tile", owner);
      await checkLabels("프레임리스");
      await clean();
    }
    await worker.evaluate(() => helper.resetModes());
    console.log("PASS split ownership isolates regular and private status, probes, releases and tabless commands");

    await resize(0, "maximized");
    await act("toggleFullscreen");
    await resize(1, "minimized");
    const states = () => worker.evaluate(async ids => Promise.all(ids.map(async id => {
      const saved = await record(id);
      const [{result}] = await chrome.scripting.executeScript({target: {tabId: id}, func: () =>
        chrome.dom.openOrClosedShadowRoot(document.querySelector("body > div[popover]:not(#movie_player)"))
          .querySelector('[data-action="toggleFullscreen"]').textContent});
      return [(await chrome.windows.get(saved.popup)).state, saved.preFullscreenState || null, result];
    })), ids);
    const original = [["fullscreen", "maximized", "전체화면 해제"], ["minimized", null, "전체화면"]];
    assert.deepEqual(await states(), original);
    for (const failure of ["fail", "partial", "drop"]) {
      await mode(failure);
      await worker.evaluate(() => { helper.configs = []; });
      await assert.rejects(act("tile"), /실패|배치할 수 없습니다|연결이 종료/);
      await clean();
      await checkLabels("프레임리스");
      assert.deepEqual(await states(), original);
      assert.equal(await worker.evaluate(() => helper.configs.length), 0);
    }
    console.log("PASS apply rejection, partial reply and disconnection roll back states without transient split labels");
    await act("toggleFullscreen");
    assert.equal((await states())[0][0], "maximized");
    await resize(1, "normal");
    await mode("normal");
    await act("tile");
    await act("toggleFullscreen");
    await worker.evaluate(() => helper.receive({event: "state", active: true, count: 1}));
    assert.equal((await act("tile")).fullscreen, true);
    assert.equal((await states())[0][2], "전체화면 해제");
    await act("toggleFullscreen");
    await clean();
    console.log("PASS releasing the remaining split reports the caller's actual fullscreen state");

    const reads = await worker.evaluate(async id => {
      const storage = chrome.storage.local;
      const get = storage.get;
      const keys = [];
      storage.get = async k => { keys.push(k); return get.call(storage, k); };
      try {
        for (const action of ["status", "tile", "tile"]) {
          await enqueue(() => perform(action, id));
          await pending;
        }
        return keys;
      } finally { storage.get = get; }
    }, ids[0]);
    assert.deepEqual(reads[0].sort(), ids.map(id => "window-tab-" + id).sort());
    assert.ok(reads.every(k => k === "borderless-cover-taskbar" || (Array.isArray(k) &&
      k.length === 2 && k.every(name => name.startsWith("window-tab-")))));
    console.log("PASS status and native layout read only cached window keys and the taskbar preference");

    await toolbar.reload();
    await tile.waitFor();
    await shortcut();
    const calls = (await state()).calls.length;
    await tile.click();
    await toolbar.getByText("프레임리스 해제", {exact: true}).waitFor();
    assert.equal((await state()).calls.length, calls);
    await mode("missing");
    await tile.click();
    await toolbar.getByText("프레임리스", {exact: true}).waitFor();
    assert.match(await toolbar.locator("#status").textContent(), /연결이 종료/);
    await clean();
    await mode("normal");
    await shortcut();
    await toolbar.reload();
    await toolbar.getByText("프레임리스 해제", {exact: true}).waitFor();
    await worker.evaluate(() => helper.drop());
    const dropped = (await state()).calls.length;
    await tile.click();
    await toolbar.getByText("프레임리스", {exact: true}).waitFor();
    assert.equal((await state()).calls.length, dropped);
    await clean();
    console.log("PASS stale toolbar actions refresh instead of reversing intent and preserve disconnection errors");

    await shortcut();
    await mode("keepCover");
    await cover.check();
    await manager.locator("#helper-status").filter({hasText: "기존 배치 유지"}).waitFor();
    const sessionLabel = manager.locator("#helper-session");
    assert.equal(await sessionLabel.textContent(), "프레임리스 적용 중 · 2개");
    await mode("normal");
    await cover.uncheck();
    await worker.evaluate(async () => {
      await nativePending;
      helper.receive({event: "state", active: true, count: 1, pendingRestore: 1, message: "일부 창 제외"});
    });
    await manager.locator("#helper-status").filter({hasText: "일부 창 제외"}).waitFor();
    assert.equal(await sessionLabel.textContent(), "프레임리스 적용 중 · 1개 · 복원 대기 1개");
    console.log("PASS X13 관리 화면은 설정 변경 실패와 일부 창 탈락 후에도 생존 창과 대기 수를 표시한다");
    await mode("rejectCover");
    await cover.check();
    await manager.locator("#helper-status").filter({hasText: "분할 설정을 적용하지 못했습니다"}).waitFor();
    await clean();
    await mode("slow");
    const pings = async () => (await state()).calls.filter(c => c.type === "ping").length;
    const initialPings = await pings();
    await manager.locator("#check-helper").click();
    await manager.getByText("연결 확인 중…").waitFor();
    const duplicate = manager.evaluate(() => chrome.runtime.sendMessage({action: "helperStatus"}));
    await act("restore", ids[1]);
    assert.equal(await manager.locator("#check-helper").isDisabled(), true);
    const timeout = await duplicate;
    assert.equal(timeout.installed, null);
    assert.match(timeout.error, /응답하지 않습니다/);
    assert.equal(await pings(), initialPings + 1);
    await manager.locator("#helper-status").filter({hasText: "응답하지 않습니다"}).waitFor();
    await clean();
    console.log("PASS cover errors are visible, concurrent probes share one timeout and ordinary restore stays responsive");

    await mode("normal");
    await act("toggle", ids[1]);
    for (const kind of ["move", "close"]) {
      await worker.evaluate(([first, second, kind]) => {
        helper.calls = [];
        helper.beforeMark = async id => {
          if (id !== second) return;
          helper.beforeMark = null;
          if (kind === "close") return chrome.tabs.remove(first);
          await chrome.tabs.move(first, {windowId: (await record(first)).origin, index: -1});
        };
      }, [ids[0], ids[1], kind]);
      await assert.rejects(act("tile", ids[1]));
      await worker.evaluate(() => pending);
      assert.equal((await state()).calls.some(m => m.type === "apply"), false);
      assert.equal((await state()).connected, false);
      assert.equal(await pages[1].title(), "Live");
      if (kind === "move") {
        assert.equal(await pages[0].title(), "Live");
        assert.equal((await act("status")).active, false);
        // Reopen in the same order so the moved tab is marked first again.
        await act("restore", ids[1]);
        for (const id of ids) await act("toggle", id);
      }
    }
    console.log("PASS moving or closing an earlier marked tab cancels apply and removes surviving tokens");
  } finally {
    await context.close();
  }
}

// Deterministic event delivery for interleavings that real Chrome cannot
// guarantee (in particular onReplaced and the native retry deadline).
async function withWorkerFixture(test, {popup = true, session = {}, connectNative, suspend, beforeStartup} = {}) {
  const fs = require("node:fs"), vm = require("node:vm");
  const read = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
  const events = {}, timers = new Map(), messages = [], removed = [], scripts = new Map();
  const event = name => ({addListener(fn) { events[name] = fn; }});
  const origin = "https://video.test/*", grants = new Set();
  const tab = {id: 7, windowId: 2, url: "https://video.test/watch", incognito: false,
    active: true, status: "complete", width: 784, height: 481};
  const win = {id: 2, type: "popup", state: "normal", incognito: false, left: -1600, top: 40, width: 800, height: 520};
  const local = {"saved-sites": [origin]};
  if (typeof suspend === "boolean") local["suspend-background"] = suspend;
  if (popup) local["window-tab-7"] = {tabId: 7, popup: 2, origin: 1, incognito: false, created: 1};
  const sibling = [coldReplacement, nativeStateChanges].includes(test) ? {...tab, id: 9, windowId: 3} : null;
  if (sibling) local["window-tab-9"] = {tabId: 9, popup: 3, origin: 1, beforeIds: [7], after: 7};
  const store = data => ({
    async get(keys) {
      return structuredClone(keys == null ? data :
        Object.fromEntries([keys].flat().filter(k => k in data).map(k => [k, data[k]])));
    },
    async set(values) { Object.assign(data, structuredClone(values)); },
    async remove(keys) { for (const k of [keys].flat()) delete data[k]; }
  });
  const chrome = {
    runtime: {id: "fixture", connectNative, getManifest: () => JSON.parse(read("manifest.json")), getURL: f => "extension://" + f,
      onMessage: event("receive"), onStartup: event("startup"), onInstalled: event("install")},
    storage: {local: store(local), session: store(session), onChanged: event("storage")},
    commands: {onCommand: event("shortcut"), async getAll() { return []; }},
    action: {async openPopup() {}, async getBadgeText() { return ""; }, async setBadgeText() {}, async setTitle() {}},
    windows: {onBoundsChanged: event("bounds"), async getAll() {
        const windows = [{...win, tabs: [{...tab}]}];
        if (sibling) windows.push({...win, id: 3, tabs: [sibling]});
        return windows;
      },
      async get(id, options) { return {...win, tabs: options?.populate && [{...tab}]}; },
      async update(id, patch) { Object.assign(win, patch); return {...win}; }},
    tabs: {onUpdated: event("update"), onRemoved: event("remove"), onAttached: event("attach"), onReplaced: event("replace"),
      async get(id) {
        if (id === sibling?.id) return {...sibling};
        if (id !== tab.id) throw Error("closed");
        return {...tab};
      },
      async query() { return []; }, async sendMessage(id, msg) {
        messages.push({...msg, id});
        return {ok: true, customOrigin: origin, active: true, metrics: {ratio: 16 / 9,
          area: {left: -1920, top: 0, width: 1920, height: 1080}, frameWidth: 16, frameHeight: 39}};
      }},
    permissions: {onAdded: event("add"), onRemoved: event("revoke"),
      async contains({origins: [o]}) { return grants.has(o) || grants.has("https://*/*"); },
      async getAll() { return {origins: [...grants]}; },
      async remove({origins: [o]}) { removed.push(o); return grants.delete(o); }},
    scripting: {
      async getRegisteredContentScripts({ids} = {}) { return [...scripts.values()].filter(s => !ids || ids.includes(s.id)); },
      async registerContentScripts([s]) { scripts.set(s.id, s); },
      async unregisterContentScripts({ids}) { for (const id of ids) scripts.delete(id); }
    }
  };
  beforeStartup?.({chrome, tab, win, local, events, origin, grants, scripts});
  const notices = [];
  class BroadcastChannel {
    constructor(name) { this.name = name; }
    postMessage(value) { if (this.name === "frameon-sites") notices.push(structuredClone(value)); }
  }
  const api = vm.runInNewContext(read("layout.js") + "\n" + read("background.js") +
    "\n({manageSite, perform, registerSite, siteStatus, normalizeAddress, enqueue, onGrantMessage, popupStore," +
    "activeNative: () => borderlessActive, wait: () => pending," +
    "active: () => activeTabsCache && [...activeTabsCache], connected: () => !!nativePort, draining: () => !!restoringHost," +
    "waitNative: () => nativePending, tokens: () => [...nativeTokens], nativeCount: () => borderlessCount})",
    {chrome, importScripts() {}, URL, URLSearchParams, btoa, crypto, BroadcastChannel,
      setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); }});
  const advance = async ms => {
    for (const [fn, delay] of [...timers]) if (delay <= ms && timers.delete(fn)) await fn();
    await api.wait();
  };
  try {
    await api.wait();
    await test({chrome, api, tab, win, local, origin, grants, events, messages, notices, scripts, removed, advance, read});
  } finally {
    timers.clear();
  }
}

async function earlyGrant({chrome, api, origin, grants, removed, events, read}) {
  const vm = require("node:vm");
  const nodes = new Map();
  const document = {addEventListener() {}, querySelector(name) {
    if (!nodes.has(name)) nodes.set(name, {addEventListener(k, fn) { this[k] = fn; }, querySelectorAll() { return []; }});
    return nodes.get(name);
  }};
  chrome.tabs.query = async () => [{id: 7}];
  chrome.permissions.request = async () => true;
  chrome.scripting.registerContentScripts = async () => { throw Error("fixture reject"); };
  let resume;
  chrome.runtime.sendMessage = async msg => {
    if (msg.action === "status") return {ok: true};
    const result = await api.manageSite(msg).catch(e => ({ok: false, message: e.message}));
    if (msg.action === "siteStatus") await new Promise(resolve => { resume = resolve; });
    return result;
  };
  const workerAdded = events.add;
  const popup = vm.runInNewContext(read("popup.js") + "\n({normalizeAddress})",
    {chrome, document, URL, URLSearchParams, location: {search: ""}});
  const turn = () => new Promise(resolve => setImmediate(resolve));
  await turn();
  grants.add(origin);
  workerAdded({origins: [origin]});
  events.add({origins: [origin]});
  resume();
  await turn();
  await nodes.get("#site").click();
  assert.equal(nodes.get("#status").textContent, "작업을 완료하지 못했습니다. 다시 시도하세요.");
  assert.ok(grants.has(origin));
  assert.deepEqual(removed, []);
  console.log("PASS D-EXT-01 a permission event before the first toolbar reply protects the existing grant");
  for (const [url, expected] of [["한글.test:8080/a#x", "https://xn--bj0bj06e.test/*"],
      ["http://localhost:8123/#a", "http://localhost/*"], ["[::1]:8443", "https://[::1]/*"],
      ["video.test.:8080", "https://video.test./*"], ["https://chromewebstore.google.com./x"],
      ["https://chrome.google.com./webstore/detail/x"], ["https://*/*"], ["chrome://settings"]]) {
    for (const parse of [api.normalizeAddress, popup.normalizeAddress]) {
      if (expected) assert.equal(parse(url), expected);
      else assert.throws(() => parse(url));
    }
  }
  console.log("PASS shared URL policy rejects restricted DNS aliases and preserves the actual request hostname");
}
async function grantGeneration({api, origin, grants, events, scripts, advance, local, removed}) {
  for (const action of ["setSiteEnabled", "removeSite"]) {
    grants.add(origin);
    grants.add("https://*/*");
    events.add({origins: [origin]});
    await api.enqueue(() => api.manageSite({action, enabled: false, fromManage: true, origin}));
    await advance(500);
    assert.deepEqual([...grants], ["https://*/*"]);
    assert.equal(scripts.size, 0);
    assert.equal(local["saved-sites"].includes(origin), action !== "removeSite");
  }
  assert.deepEqual(removed, [origin, origin]);
  grants.add(origin);
  events.add({origins: [origin]});
  await advance(500);
  assert.equal(scripts.size, 1);
  console.log("PASS D-EXT-02 OFF and deletion cancel only older onAdded jobs even with a broad grant");
}
async function coldReplacement({api, tab, origin, grants, local, events, messages}) {
  for (const id of [7, 9]) {
    assert.deepEqual(messages.filter(m => m.id === id).map(m => m.method), ["ready", "unmark", "config"]);
    assert.equal(messages.find(m => m.id === id && m.method === "config").suspend, true);
  }
  assert.deepEqual([messages.at(-1).fullscreen, messages.at(-1).borderless], [false, false]);
  console.log("PASS D-EXT-03 cold startup reconciles a surviving player before any queued command");
  grants.add(origin);
  await api.registerSite(origin);
  const previous = tab.id;
  tab.id = 11;
  await events.replace(tab.id, previous);
  assert.equal(local["window-tab-11"].tabId, 11);
  assert.ok(!local["window-tab-7"]);
  assert.deepEqual([...api.active()], [9, 11]);
  assert.deepEqual(local["window-tab-9"].beforeIds, [11]);
  assert.equal(local["window-tab-9"].after, 11);
  assert.equal((await api.perform("status", 11)).active, true);
  tab.windowId = 4;
  tab.id = 12;
  await events.replace(12, 11);
  assert.deepEqual([...api.active()], [9]);
  assert.ok(!local["window-tab-12"]);
  console.log("PASS D-EXT-12 tab replacement migrates only within its actual popup and invalidates the old key");
}
async function promptWindows({api, tab, events}) {
  const other = {...tab, id: 8, windowId: 3, url: "https://second.test/watch"};
  await Promise.all([tab, other].map(t => events.shortcut("toggle", t)));
  for (const current of [tab, other]) {
    const status = await api.siteStatus(current);
    assert.equal(status.prompt.tabId, current.id);
    assert.equal((await api.siteStatus(current)).prompt, undefined);
    assert.equal("sites" in status, false);
    assert.equal(status.siteCount, 1);
  }
  console.log("PASS D-EXT-13 concurrent confirmations stay independent and compact toolbar status is one-shot");
}
async function failedFit({chrome, api, win, tab, events, messages, local}) {
  const update = chrome.windows.update;
  for (const manual of [false, true]) {
    Object.assign(win, {state: "maximized", width: 800, height: 520});
    let first = true;
    chrome.windows.update = async (id, patch) => {
      if (!first || !patch.width) return update(id, patch);
      first = false;
      const result = await update(id, {...patch, height: patch.height + 12});
      if (manual) Object.assign(win, {width: 990, height: 610});
      return result;
    };
    await assert.rejects(api.perform("fitAspect", tab.id), /변경할 수 없습니다/);
    assert.deepEqual([win.state, win.width, win.height], manual ? ["normal", 990, 610] : ["maximized", 800, 520]);
  }
  console.log("PASS D-EXT-11 a failed fit restores the snapshot but leaves intervening manual bounds alone");
  await api.enqueue(() => api.perform("toggleFullscreen", tab.id));
  assert.equal(messages.at(-1).fullscreen, true);
  win.state = "normal";
  await events.bounds({...win});
  assert.equal(messages.at(-1).fullscreen, false);
  assert.ok(!("preFullscreenState" in local["window-tab-7"]));
  console.log("PASS D-EXT-14 external fullscreen exit synchronizes the player and previous state");
}
async function exerciseHelperCache() {
  for (const [cached, apiPresent, hidden] of [[true, true, false], [false, true, true], [true, false, false]]) {
    let connections = 0;
    const connectNative = apiPresent ? () => { connections++; throw Error("unexpected native probe"); } : undefined;
    const session = {helperAvailable: cached};
    await withWorkerFixture(async ({api, events, tab, origin, messages}) => {
      const expected = apiPresent && cached;
      const initial = messages.filter(m => m.method === "config");
      assert.deepEqual(initial.map(m => [m.helper, m.borderless]), [[expected, false]]);
      assert.equal(initial[0].hideHint, hidden);
      assert.equal(initial[0].suspend, false);
      await api.registerSite(origin);
      const reply = await new Promise(resolve => events.receive({action: "resume"},
        {tab, frameId: 0, url: tab.url, documentId: "restored"}, resolve));
      assert.equal(reply.ok, true);
      await api.waitNative();
      assert.equal(messages.at(-1).method, "start");
      assert.equal(messages.at(-1).helper, expected);
      assert.equal(messages.at(-1).hideHint, hidden);
      assert.equal(messages.at(-1).suspend, false);
      assert.equal(connections, 0);
      assert.equal(session.helperAvailable, expected);
      if (!apiPresent) {
        const response = await new Promise(resolve => events.receive(
          {action: "tile", mode: "borderless", tabId: tab.id}, {}, resolve));
        assert.equal(response.ok, false);
        assert.equal(response.message, "배포 폴더에서 보더리스 도우미 설치.bat를 실행하세요.");
      }
    }, {session, connectNative, suspend: false, beforeStartup({local}) {
      if (hidden) local["hide-top-hint"] = true;
    }});
  }
  console.log("PASS worker restart and document resume reuse session availability unless the native API is missing");
  console.log("PASS worker reconciliation and document resume restore both visible and hidden hover preferences");
}
async function pendingNative({chrome, api, events, tab, advance}) {
  const calls = [];
  let receive, disconnected = 0;
  chrome.runtime.connectNative = () => ({
    onMessage: {addListener(fn) { receive = fn; }}, onDisconnect: {addListener() {}},
    postMessage(msg) {
      calls.push(msg.type);
      receive({id: msg.id, ok: true, active: msg.type === "apply", count: 1,
        pendingRestore: msg.type === "restore" ? 1 : 0});
    },
    disconnect() { disconnected++; }
  });
  const tile = expectedBorderless => new Promise(resolve => events.receive({action: "tile", expectedBorderless},
    {tab, frameId: 0, url: tab.url}, resolve));
  const result = await Promise.all([tile(false), tile(false)]);
  assert.deepEqual(result.map(r => r.borderless), [true, true]);
  assert.deepEqual(calls, ["ping", "apply"]);
  console.log("PASS D-EXT-04 two mini bars requesting a split cannot toggle each other off");
  assert.equal((await tile(true)).borderless, false);
  assert.equal(api.draining(), true);
  assert.equal(disconnected, 0);
  const next = tile(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["ping", "apply", "restore"]);
  receive({event: "state", active: false, pendingRestore: 0});
  assert.equal((await next).borderless, true);
  assert.equal(disconnected, 1);
  receive({event: "state", active: false, pendingRestore: 2});
  await advance(2499);
  assert.equal(api.connected(), true);
  await advance(2500);
  assert.equal(api.connected(), false);
  assert.equal(disconnected, 2);
  console.log("PASS native restore retries keep the inactive port exclusive until completion or the 2500ms deadline");
}

async function nativeStateChanges({chrome, api, tab, events, advance, notices}) {
  const calls = [];
  let receive, drop, tokens, coverResult, delaySlots, lateId, closed = 0;
  chrome.runtime.connectNative = () => ({
    onMessage: {addListener(fn) { receive = fn; }},
    onDisconnect: {addListener(fn) { drop = fn; }},
    disconnect() { closed++; },
    postMessage({id, type, ...payload}) {
      calls.push({type, ...payload});
      if (type === "apply") tokens = [...payload.tokens];
      if (type === "setCoverTaskbar") return receive({id, ...coverResult});
      if (type === "slots") {
        if (delaySlots) { lateId = id; return; }
        if (payload.fromToken === tokens[0]) return receive({id, ok: false, active: true, count: 1});
        return receive({id, ok: true, active: true, count: 1, cols: 2, rows: 1,
          slots: [{slot: 0, token: null}, {slot: 1, token: tokens[1]}]});
      }
      const active = type === "apply";
      receive({id, ok: true, active, version: "2.2.1", count: active ? tokens.length : 0});
    }
  });
  const tile = () => api.perform("tile", tab.id);
  const snapshot = () => [api.activeNative(), api.connected(), api.nativeCount(), structuredClone(api.tokens()), closed];
  const changeCover = async (newValue, result) => {
    coverResult = result;
    events.storage({"borderless-cover-taskbar": {oldValue: !newValue, newValue}}, "local");
    await api.waitNative();
    assert.equal(calls.at(-1).type, "setCoverTaskbar");
    assert.equal(calls.at(-1).coverTaskbar, newValue);
  };
  assert.equal((await tile()).borderless, true);
  const original = snapshot();
  assert.deepEqual(original, [true, true, 2, [[2, tokens[0]], [3, tokens[1]]], 0]);
  const message = "작업 표시줄 영역을 변경할 수 없습니다.";
  await changeCover(false, {ok: false, active: true, count: 2, message});
  assert.deepEqual(snapshot(), original);
  assert.deepEqual(notices.splice(0), [{type: "coverError", incognito: false, message, active: true, count: 2, pendingRestore: 0}]);
  await changeCover(true, {ok: false, active: false, count: 0, message});
  assert.deepEqual(snapshot(), [false, false, 0, [], 1]);
  assert.deepEqual(notices.splice(0), [{type: "coverError", incognito: false, message, active: false, count: 0, pendingRestore: 0}]);
  console.log("PASS E-3 coverError preserves a live session and releases an inactive one");

  await tile();
  const partial = "한 창을 프레임리스 분할에서 제외했습니다.";
  receive({event: "state", active: true, count: 1, pendingRestore: 1, message: partial});
  await api.waitNative();
  await api.wait();
  assert.deepEqual(calls.slice(-2), tokens.map(fromToken => ({type: "slots", fromToken})));
  assert.deepEqual(snapshot(), [true, true, 1, [[3, tokens[1]]], 1]);
  assert.deepEqual(notices.splice(0), [{type: "hostError", incognito: false, message: partial, active: true, count: 1, pendingRestore: 1}]);
  await assert.rejects(api.perform("swapTargets", tab.id), /분할을 다시 적용/);
  const other = await new Promise(resolve => events.receive({action: "helperStatus"},
    {tab: {incognito: true}, frameId: 0, url: chrome.runtime.getURL("popup.html")}, resolve));
  assert.deepEqual([other.active, other.count, other.pendingRestore], [false, 0, 0]);
  assert.equal((await api.perform("status", tab.id)).pendingRestore, 1);
  const failure = "창 순서를 유지하지 못했습니다.";
  receive({event: "state", active: false, count: 0, pendingRestore: 1, message: failure});
  await advance(2499);
  assert.deepEqual(snapshot(), [false, true, 0, [], 1]);
  assert.deepEqual(notices.splice(0), [{type: "hostError", incognito: false, message: failure, active: false, count: 0, pendingRestore: 1}]);
  receive({event: "state", active: false, count: 0, pendingRestore: 0});
  assert.deepEqual(snapshot(), [false, false, 0, [], 2]);
  console.log("PASS E-2 count-only state retains the surviving token and isolates failure and restore diagnostics");

  const staleDrop = drop, staleReply = receive;
  await tile();
  staleDrop();
  staleReply({event: "state", active: false, count: 0, message: failure});
  const before = calls.length;
  receive({event: "state", active: true, count: 1, tokens: [tokens[0]]});
  await api.waitNative();
  assert.deepEqual(snapshot(), [true, true, 1, [[2, tokens[0]]], 2]);
  assert.equal(calls.length, before);
  await tile();
  await api.wait();
  assert.deepEqual(snapshot(), [false, false, 0, [], 3]);
  assert.deepEqual(notices, []);
  await tile();
  delaySlots = true;
  receive({event: "state", active: true, count: 1});
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(lateId);
  await advance(3000);
  await api.waitNative();
  receive({id: lateId, ok: true, active: false, pendingRestore: 2});
  assert.deepEqual(snapshot(), [true, true, 1, [[2, tokens[0]], [3, tokens[1]]], 3]);
  delaySlots = false;
  assert.equal((await api.perform("swapTargets", 9)).targets[1].kind, "self");
  assert.deepEqual(snapshot(), [true, true, 1, [[3, tokens[1]]], 3]);
  assert.equal((await api.perform("status", 9)).pendingRestore, 0);
  console.log("PASS E-2 a delayed slots reply cannot tear down the port and a fresh picker reconciles surviving tokens");
  drop();
  await api.wait();
  assert.deepEqual(snapshot(), [false, false, 0, [], 4]);
  assert.deepEqual(notices.map(n => [n.type, n.incognito]), [["hostError", false]]);
  assert.match(notices[0].message, /연결이 종료/);
  console.log("PASS E-2 token snapshots and intentional release stay silent, only the live port reports a disconnect");
}

async function failedNativeRestore({chrome, api, tab, events, advance}) {
  for (const scenario of ["restore", "apply", "rollback", "setCoverTaskbar"]) {
    const failed = scenario === "rollback" ? "restore" : scenario;
    const message = failed + " 복원 미완료";
    const calls = [];
    let receive, disconnected = 0;
    chrome.runtime.connectNative = () => ({
      onMessage: {addListener(fn) { receive = fn; }}, onDisconnect: {addListener() {}},
      postMessage({type, id}) {
        calls.push(type);
        if (type === failed) {
          const result = {id, ok: false, message, pendingRestore: 1};
          // The host's exception response can also omit active.
          if (scenario !== "rollback") result.active = false;
          receive(result);
        } else {
          receive({id, ok: true, active: type === "apply", count: scenario === "rollback" ? 2 : 1});
        }
      },
      disconnect() { disconnected++; }
    });
    const tile = () => api.perform("tile", tab.id);
    if (scenario === "restore" || scenario === "setCoverTaskbar") {
      assert.equal((await tile()).borderless, true);
    }
    if (scenario === "setCoverTaskbar") {
      events.storage({"borderless-cover-taskbar": {newValue: false}}, "local");
      await api.waitNative();
    } else if (scenario === "rollback") {
      await assert.rejects(tile(), /모든 영상 창을 배치할 수 없습니다/);
    } else {
      await assert.rejects(tile(), error => error.message === message && error.result?.pendingRestore === 1);
    }
    assert.deepEqual(calls, failed === "apply" ? ["ping", "apply"] : ["ping", "apply", failed]);
    assert.equal((await api.perform("status", tab.id)).borderless, false);
    await advance(2499);
    assert.equal(api.draining(), true);
    assert.equal(api.connected(), true);
    assert.equal(disconnected, 0);
    receive({event: "state", active: false, pendingRestore: 0});
    assert.equal(api.connected(), false);
    assert.equal(api.draining(), false);
    assert.equal(disconnected, 1);
    console.log("PASS native " + scenario + " failure keeps the inactive port until the final restore event");
  }
}

async function exerciseInactiveTools(worker, page, tabId) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setFocusEmulationEnabled", {enabled: false});
  const other = await worker.evaluate(async () => (await chrome.windows.create({url: "about:blank", focused: true})).id);
  try {
    await worker.evaluate(async id => chrome.windows.update((await chrome.tabs.get(id)).windowId, {focused: false}), tabId);
    await page.waitForFunction(() => !document.hasFocus());
    await page.mouse.move(20, 4);
    const inspect = () => worker.evaluate(async tabId => {
      const win = await chrome.windows.get((await chrome.tabs.get(tabId)).windowId);
      const [{result}] = await chrome.scripting.executeScript({target: {tabId}, func: () => {
        const host = document.querySelector("body > div[popover]:not(#movie_player)");
        const root = chrome.dom.openOrClosedShadowRoot(host);
        const button = root.querySelector('[data-action="more"]');
        const rect = button.getBoundingClientRect();
        return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
          open: !host.inert && !root.getElementById("tools").hidden && button.getAttribute("aria-expanded") === "true"};
      }});
      return {...result, type: win.type, focused: win.focused};
    }, tabId);
    const {x, y, open, type, focused} = await inspect();
    assert.deepEqual([type, focused, open], ["popup", false, false]);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 1, y);
    await page.mouse.up();
    assert.equal((await inspect()).open, true);
    await page.mouse.move(30, 300);
    console.log("PASS U01 the first click in an unfocused Chrome popup opens tools even with 1px press movement");
  } finally {
    await worker.evaluate(id => chrome.windows.remove(id), other);
    await cdp.detach();
  }
}

async function exercisePopupRecovery() {
  for (const scenario of ["during", "retry", "other-mode", "empty"]) {
    let snapshots = 0, reads = 0;
    await withWorkerFixture(async ({api, tab, events, messages, chrome}) => {
      if (scenario === "retry") assert.equal(api.active(), null);
      if (scenario === "empty") {
        const get = chrome.storage.local.get;
        chrome.storage.local.get = keys => { reads++; return get(keys); };
      }
      if (scenario !== "during") events.update(tab.id, {status: "complete"});
      await api.wait();
      const live = scenario === "during" || scenario === "retry";
      assert.deepEqual(Array.from(api.active()), live ? [7] : []);
      assert.equal(messages.filter(m => m.method === "start").length, Number(live));
      assert.equal(snapshots, scenario === "retry" ? 2 : scenario === "empty" ? 0 : 1);
      assert.equal(reads, 0);
    }, {popup: scenario !== "empty", beforeStartup({chrome, tab, events, origin, local}) {
      if (scenario === "other-mode") local["window-tab-7"].incognito = true;
      chrome.scripting.getRegisteredContentScripts = async () => [{id:"site-test", matches:[origin]}];
      const send = chrome.tabs.sendMessage, getAll = chrome.windows.getAll;
      chrome.tabs.sendMessage = async (id, msg) => ({...await send(id, msg), active: false});
      chrome.windows.getAll = async options => {
        snapshots++;
        if (scenario === "retry" && snapshots === 1) throw Error("temporary failure");
        if (scenario === "during" && snapshots === 1) events.update(tab.id, {status: "complete"});
        return getAll(options);
      };
    }});
  }
  console.log("PASS E02 a cold completion queues behind the snapshot, retries a failed read and skips known empty and other-mode tabs");

  for (const incognito of [false, true]) for (const moved of [false, true]) {
    const key = incognito ? "layout-undo-private" : "layout-undo-regular";
    const other = incognito ? "layout-undo-regular" : "layout-undo-private";
    const session = {[other]: [{saved: {tabId: 7, popup: 2}}]};
    await withWorkerFixture(async ({api, tab, win, events, grants, origin}) => {
      grants.add(origin);
      await api.registerSite(origin);
      const before = {...win};
      await api.perform("tile", tab.id, {left: -1920, top: 0, width: 1920, height: 1080});
      assert.equal(session[key][0].saved.tabId, 7);
      tab.id = 11;
      await events.replace(11, 7);
      assert.equal(session[key][0].saved.tabId, 11);
      assert.equal(session[other][0].saved.tabId, 7);
      if (moved) win.left++;
      const expected = moved ? {...win} : before;
      await api.perform("undoLayout", tab.id);
      assert.deepEqual(win, expected);
      assert.equal(session[key], undefined);
    }, {session, beforeStartup({tab, win, local}) {
      tab.incognito = win.incognito = local["window-tab-7"].incognito = incognito;
    }});
  }
  console.log("PASS E03 replacement migrates matching layout undo in memory and session, respecting mode and manual movement");
}

async function exerciseStaleCompletions() {
  await withWorkerFixture(async ({api, tab, win, events, messages, local}) => {
    tab.windowId = 1;
    // The old document completes before the queued toggle has saved its popup.
    api.enqueue(async () => {
      tab.windowId = win.id;
      await api.popupStore.save({tabId: tab.id, popup: win.id, origin: 1, incognito: false}, false);
      tab.url = "https://slow.test/toggle";
      tab.status = "loading";
    });
    const queued = api.wait();
    events.update(tab.id, {status: "complete"});
    assert.ok(api.wait() === queued, "a normal tab completion must not enqueue work behind toggle");
    await api.wait();
    assert.equal(local["window-tab-7"].popup, win.id);
    assert.deepEqual(messages, []);
  }, {popup: false});

  for (const phase of ["queued", "ready", "stop"]) {
    await withWorkerFixture(async ({api, tab, win, chrome, events, messages, local, grants, origin}) => {
      messages.length = 0;
      const navigate = () => {
        tab.url = "https://slow.test/toggle";
        tab.status = "loading";
      };
      const send = chrome.tabs.sendMessage;
      chrome.tabs.sendMessage = (id, msg) => {
        if (msg.method === phase) navigate();
        return send(id, msg);
      };
      let restores = 0;
      const getWindow = chrome.windows.get;
      chrome.windows.get = (id, options) => {
        if (id === 1) restores++;
        return getWindow(id, options);
      };
      events.update(tab.id, {status: "complete"});
      if (phase === "queued") navigate();
      await api.wait();
      assert.deepEqual(messages.map(m => m.method), {queued: [], ready: ["ready"], stop: ["ready", "stop"]}[phase]);
      assert.equal(restores, 0);
      assert.equal(local["window-tab-7"].popup, win.id);

      // A later completion for a supported document still reaches the player.
      chrome.tabs.sendMessage = send;
      messages.length = 0;
      grants.add(origin);
      await api.registerSite(origin);
      tab.url = "https://video.test/next";
      tab.status = "complete";
      events.update(tab.id, {status: "complete"});
      await api.wait();
      assert.deepEqual(messages.map(m => m.method), ["ready"]);
    });
  }
  console.log("PASS stale tab completions cannot inject or restore over a new popup navigation");
}

async function exerciseOrdinarySwap() {
  await withWorkerFixture(async ({api, chrome, tab, win, events}) => {
    const main = {left: 0, top: 0, width: 1920, height: 1040};
    const other = {left: -1600, top: -240, width: 1600, height: 900};
    const right = {left: 960, top: 0, width: 960, height: 1040};
    const remote = {left: -1460, top: -160, width: 720, height: 540};
    const snapped = {left: -7, top: 0, width: 967, height: 1047};
    const visible = {left: 0, top: 0, width: 960, height: 1040};
    const tabs = [tab, {...tab, id: 8, windowId: 3}, {...tab, id: 9, windowId: 4}];
    const windows = [right, remote, snapped].map((bounds, i) => ({...win, ...bounds, id: tabs[i].windowId}));
    for (const t of tabs) await api.popupStore.save({tabId: t.id, popup: t.windowId, created: t.id, incognito: false}, false);
    chrome.tabs.get = async id => ({...tabs.find(t => t.id === id)});
    chrome.windows.getAll = async () => windows.map((w, i) => ({...w, tabs: [tabs[i]]}));
    chrome.windows.get = async id => ({...windows.find(w => w.id === id)});
    chrome.scripting.executeScript = async ({target}) => [{result: target.tabId === 8 ? other : main}];
    const bounds = () => windows.map(({left, top, width, height}) => ({left, top, width, height}));
    const swap = tabId => new Promise(resolve => events.receive({action: "swapCell", tabId}, {}, resolve));
    const writes = [];
    chrome.windows.update = async (id, patch) => {
      writes.push(id);
      const target = windows.find(w => w.id === id);
      if (patch.left === -7) throw Error("Invalid value for bounds. Bounds must be at least 50% within visible screen space.");
      return {...Object.assign(target, patch)};
    };
    assert.equal((await swap(7)).ok, true);
    assert.deepEqual(writes, [2, 4]);
    assert.deepEqual(bounds(), [visible, remote, right]);
    assert.equal((await api.perform("undoLayout", 7)).message, "2개 중 2개 창을 되돌렸습니다.");
    assert.deepEqual(bounds(), [right, remote, visible]);

    // A substantial resize on the second write must roll back both windows.
    // Chrome clips the original Snap frame while restoring the second window.
    Object.assign(windows[2], snapped);
    const update = chrome.windows.update;
    chrome.windows.update = async (id, patch) => {
      if (id === 4 && patch.left === right.left) return update(id, {...patch, width: 700});
      if (id === 4 && patch.left === -7) return update(id, visible);
      return update(id, patch);
    };
    assert.equal((await swap(7)).ok, false);
    assert.deepEqual(bounds(), [right, remote, visible]);
    assert.equal((await api.perform("status", 7)).canUndoLayout, false);
    chrome.windows.update = update;

    // Wrap around in creation order, then protect even a one-pixel manual move.
    assert.equal((await swap(9)).ok, true);
    windows[0].left++;
    assert.equal((await api.perform("undoLayout", 9)).message, "2개 중 1개 창을 되돌렸습니다.");
    assert.deepEqual(bounds(), [{...visible, left: 1}, remote, visible]);
    Object.assign(windows[0], right);
    assert.equal((await swap(8)).ok, true);
    assert.deepEqual(bounds(), [right, visible, remote]);
    await api.perform("undoLayout", 8);
    chrome.scripting.executeScript = async () => { throw Error("Cannot access page"); };
    assert.equal((await swap(7)).ok, true);
    assert.deepEqual(bounds(), [remote, right, visible]);
  });
  console.log("PASS ordinary swap prefers the same monitor, clips Snap edges, protects manual moves and falls back in order");

  await withWorkerFixture(async ({chrome, events, tab}) => {
    const request = () => new Promise(resolve => events.receive({action: "status", tabId: tab.id}, {}, resolve));
    for (const [raw, expected] of [
      ["Invalid value for bounds.", /창.*위치/], ["No tab with id: 7.", /탭/], ["No window with id: 3.", /창/],
      ["Tabs cannot be edited right now (user may be dragging a tab).", /드래그/],
      ["Cannot read properties of undefined (reading 'id')", /상태/], ["Unexpected API failure", /다시 시도/]
    ]) {
      chrome.tabs.get = async () => { throw Error(raw); };
      const result = await request();
      assert.equal(result.ok, false);
      assert.match(result.message, expected);
      assert.doesNotMatch(result.message, /[a-z]/i);
    }
    const korean = "Chrome에서 탭 주소가 바뀌었습니다.";
    chrome.tabs.get = async () => { throw Error(korean); };
    assert.equal((await request()).message, korean);
  });
  for (const raw of ["registration failed", "another registration won"]) {
    await withWorkerFixture(async ({chrome, events, tab, origin, grants, scripts}) => {
      grants.add(origin);
      const register = chrome.scripting.registerContentScripts;
      chrome.scripting.registerContentScripts = async entries => {
        if (raw === "another registration won") await register(entries);
        throw Error(raw);
      };
      const result = await new Promise(resolve => events.receive({action: "addSite", tabId: tab.id, origin}, {}, resolve));
      assert.equal(result.ok, false);
      assert.match(result.message, /[가-힣]/);
      assert.doesNotMatch(result.message, /[a-z]/i);
      assert.equal(scripts.size, raw === "another registration won" ? 1 : 0);
      assert.ok(grants.has(origin));
    });
  }
  console.log("PASS worker replies translate Chrome and JavaScript failures and preserve existing Korean messages");
}

async function exerciseSwapTargets() {
  await withWorkerFixture(async ({api, chrome, tab, win, events}) => {
    const main = {left: 0, top: 0, width: 1600, height: 900};
    const remote = {left: -1280, top: -60, width: 1280, height: 720};
    const titles = ["  첫   방송 - YouTube - Chrome", "둘째 - SOOP", "셋째 - Twitch",
      "넷째 : 치지직", "0123456789abcdefghijk - CHZZK", "시크릿"];
    const tabs = titles.map((title, i) => ({...tab, id: 7 + i, windowId: 2 + i, title, incognito: i === 5}));
    const windows = [[800, 451], [0, 0], [800, 0], [0, 450], [-1200, 0], [0, 0]].map(([left, top], i) =>
      ({...win, left, top, width: 800, height: 450, id: tabs[i].windowId, incognito: tabs[i].incognito}));
    const save = t => api.popupStore.save({tabId: t.id, popup: t.windowId, created: t.id, incognito: t.incognito}, false);
    for (const t of tabs) await save(t);
    chrome.tabs.get = async id => ({...tabs.find(t => t.id === id)});
    chrome.windows.getAll = async () => windows.map((w, i) => ({...w, tabs: [{...tabs[i]}]}));
    chrome.windows.get = async id => ({...windows.find(w => w.id === id)});
    chrome.scripting.executeScript = async ({target}) => [{result: windows[target.tabId - 7].left < -100 ? remote : main}];
    const update = chrome.windows.update = async (id, patch) => ({...Object.assign(windows[id - 2], patch)});
    const request = (action, fields = {}, content = false) => new Promise(resolve => {
      const sender = content ? {tab: tabs[0], frameId: 0, url: tab.url} : {};
      assert.equal(events.receive({action, tabId: content ? 12 : 7, ...fields}, sender, v => resolve(structuredClone(v))), true);
    });
    const list = (content = false) => request("swapTargets", {}, content);
    const exchange = (fields, content) => request("swapCell", fields, content);
    const initial = structuredClone(windows);
    const ordinary = await list(true);
    assert.deepEqual([ordinary.ok, ordinary.borderless, ordinary.cols, ordinary.rows], [true, false, 2, 2]);
    assert.deepEqual(ordinary.targets.map(t => [t.tabId, t.kind, t.position, t.title]), [
      [8, "window", "좌상", "둘째"], [9, "window", "우상", "셋째"], [10, "window", "좌하", "넷째"],
      [7, "self", "우하", "첫 방송"]
    ]);
    assert.deepEqual(ordinary.otherTargets.map(t => [t.tabId, t.title]), [[11, "0123456789abc…"]]);
    tabs[1].title = "";
    assert.equal((await list()).targets[0].title, "video.test");
    delete tabs[1].url;
    assert.equal((await list()).targets[0].title, "영상 창");
    Object.assign(tabs[1], {url: tab.url, title: titles[1]});
    for (const targetTabId of [7, 12, 99]) assert.equal((await exchange({targetTabId})).ok, false);
    assert.equal((await exchange({targetSlot: 0})).ok, false);
    assert.deepEqual(windows, initial);
    assert.equal((await exchange({targetTabId: 11}, true)).message, "0123456789abc… 창과 위치를 교환했습니다.");
    assert.deepEqual(windows.map(w => w.left), [-1200, 0, 800, 0, 800, 0]);
    await api.perform("undoLayout", 7);
    assert.deepEqual(windows, initial);
    console.log("PASS swapTargets orders a grid, shortens titles, isolates private tabs and honors an explicit remote target");

    // A large displacement is not DWM rounding. A manual move between the
    // two writes must survive, while the other window rolls back.
    chrome.windows.update = async (id, patch) =>
      update(id, id === 2 && patch.left === 0 ? {...patch, left: 13} : patch);
    assert.equal((await exchange({targetTabId: 8})).ok, false);
    assert.deepEqual(windows, initial);
    chrome.windows.update = async (id, patch) => {
      if (id === 3) windows[0].left = 240;
      return update(id, patch);
    };
    assert.equal((await exchange({targetTabId: 8})).ok, false);
    assert.equal(windows[0].left, 240);
    assert.deepEqual(windows[1], initial[1]);
    Object.assign(windows[0], initial[0]);

    // Chrome reports the DWM frame first, then settles a few pixels farther.
    for (const delta of [-8, 8, 12]) {
      chrome.windows.update = async (id, patch) => {
        const result = await update(id, {...patch, left: patch.left + delta, width: patch.width - delta});
        windows[id - 2].top += 4;
        return result;
      };
      assert.equal((await exchange({targetTabId: 8})).ok, true);
      assert.deepEqual(windows.slice(0, 2).map(w => w.left), [delta, 800 + delta]);
      chrome.windows.update = update;
      assert.equal((await api.perform("undoLayout", 7)).message, "2개 중 2개 창을 되돌렸습니다.");
      assert.deepEqual(windows, initial);
    }
    for (const state of ["maximized", "fullscreen"]) {
      windows[0].state = state;
      assert.equal((await exchange({targetTabId: 8})).ok, true);
      assert.equal(windows[0].state, "normal");
      await api.perform("undoLayout", 7);
      assert.equal(windows[0].state, state);
      chrome.windows.update = async (id, patch) => {
        if (id === 3) throw Error("Invalid value for bounds");
        return update(id, patch);
      };
      assert.equal((await exchange({targetTabId: 8})).ok, false);
      assert.deepEqual(windows[0], {...initial[0], state});
      chrome.windows.update = update;
    }
    windows[0].state = "normal";
    windows[1].state = "minimized";
    assert.equal((await exchange({targetTabId: 8})).message, "최소화된 창은 복원한 뒤 교환하세요.");
    windows[1].state = "normal";
    assert.deepEqual(windows, initial);
    console.log("PASS swaps accept 8–12px DWM insets and 4px settling, undo and rollback restore maximized/fullscreen states");

    const calls = [];
    let version = "2.1.0", tokens, layout;
    chrome.runtime.connectNative = () => {
      let reply;
      return {onMessage: {addListener(fn) { reply = fn; }}, onDisconnect: {addListener() {}}, disconnect() {},
        postMessage(msg) {
          calls.push(structuredClone(msg));
          if (msg.type === "apply") tokens = msg.tokens;
          if (msg.type === "restore") tokens = null;
          reply({id: msg.id, ok: true, active: !!tokens, count: tokens?.length || 0, version,
            ...(msg.type === "slots" ? layout : {})});
        }};
    };
    await events.remove(10);
    const split = () => request("tile", {mode: "borderless"});
    assert.equal((await split()).ok, true);
    await save(tabs[3]); // Opened outside the native session.
    layout = {cols: 2, rows: 2, preset: "grid",
      slots: [tokens[0], null, tokens[1], tokens[2]].map((token, slot) =>
        ({token, slot, current: !slot, sameMonitor: true, left: slot % 2 * 800, top: Math.floor(slot / 2) * 450,
          width: 800, height: 450})),
      otherMonitors: [{...remote, token: tokens[3], monitorIndex: 2}]};
    const native = await list(true);
    assert.deepEqual([native.borderless, native.cols, native.rows, native.preset], [true, 2, 2, "grid"]);
    assert.deepEqual(native.targets.map(t => [t.slot, t.kind, t.position, t.tabId]), [
      [0, "self", "좌상", 7], [1, "empty", "우상", null], [2, "window", "좌하", 8], [3, "window", "우하", 9]
    ]);
    assert.deepEqual(native.otherTargets.map(t => [t.monitorIndex, t.tabId]), [[2, 11]]);
    assert.ok(!JSON.stringify(native).includes("FrameonMark-"));
    assert.equal(calls.at(-1).fromToken, tokens[0]);
    assert.equal((await exchange({targetSlot: 1}, true)).message, "선택한 빈 칸으로 이동했습니다.");
    assert.deepEqual(calls.at(-1), {id: calls.at(-1).id, type: "swap", fromToken: tokens[0], toSlot: 1});
    for (const [targetTabId, index] of [[8, 1], [11, 3]]) {
      assert.equal((await exchange({targetTabId, targetSlot: 2}, targetTabId === 11)).ok, true);
      assert.deepEqual(calls.at(-1), {id: calls.at(-1).id, type: "swap", fromToken: tokens[0], toToken: tokens[index]});
    }
    const count = calls.length;
    assert.match((await exchange({targetTabId: 10})).message, /포함되어 있지 않습니다/);
    assert.equal((await exchange({targetSlot: -1})).ok, false);
    const get = chrome.tabs.get;
    chrome.tabs.get = async id => id === 8 ? {...await get(id), windowId: 123} : get(id);
    assert.equal((await exchange({targetTabId: 8})).ok, false);
    chrome.tabs.get = get;
    assert.equal(calls.length, count);
    layout.preset = "focus3";
    layout.slots.pop();
    assert.deepEqual((await list()).targets.map(t => t.position), ["주 화면", "우상", "우하"]);
    Object.assign(layout.slots[0], {width: 1000});
    Object.assign(layout.slots[1], {top: 500, left: 0, width: 500});
    assert.deepEqual((await list()).targets.map(t => t.position), ["주 화면", "좌하", "우하"]);
    await split();
    version = "2.0.2";
    await events.remove(10);
    await split();
    await save(tabs[3]);
    const legacy = await list();
    assert.equal(legacy.borderless, true);
    assert.deepEqual(legacy.targets.concat(legacy.otherTargets).map(t => t.tabId).sort((a,b) => a-b), [7, 8, 9, 11]);
    await split();
    console.log("PASS native slots, focus3 labels, empty moves, cross-monitor swaps and legacy token-only fallback");
  });
}

// A service worker update may encounter old session data and already injected
// pages. They must not be able to change tab audio or restore an old mute state.
async function exerciseRetiredAudio() {
  const oldKeys = ["solo-regular", "solo-private"];
  const oldData = Object.fromEntries(oldKeys.map(key => [key, {target: 7,
    entries: {7: {original: true, expected: false}}}]));
  const session = structuredClone(oldData);
  const accesses = [], writes = [];
  function beforeStartup({chrome, tab, win, local}, incognito) {
    tab.incognito = win.incognito = local["window-tab-7"].incognito = incognito;
    for (const method of ["get", "set", "remove"]) {
      const original = chrome.storage.session[method];
      chrome.storage.session[method] = async arg => {
        // get(null) enumerates pending grant intents, even on Chrome 114.
        const keys = method === "set" ? Object.keys(arg) : [arg].flat();
        for (const key of keys) if (oldKeys.includes(key)) accesses.push([method, key]);
        return original(arg);
      };
    }
    chrome.tabs.update = async (...args) => {
      if (args.some(arg => arg && typeof arg === "object" && "muted" in arg)) writes.push(args);
    };
  }
  for (const incognito of [false, true]) {
    await withWorkerFixture(async ({api, tab, grants, origin, events, messages, local}) => {
      grants.add(origin);
      await api.registerSite(origin);
      const sender = {tab, frameId: 0, url: tab.url};
      const legacy = {action: "soloAudio", tabId: tab.id};
      assert.equal(events.receive(legacy, sender, () => assert.fail("unexpected content reply")), undefined);
      const reply = await new Promise(resolve => events.receive(legacy, {}, resolve));
      assert.equal(reply.ok, false);
      assert.match(reply.message, /알 수 없는 작업/);
      assert.equal((await new Promise(resolve => events.receive({action: "resume"}, sender, resolve))).ok, true);
      const status = await api.perform("status", tab.id);
      assert.equal(status.active, true);
      for (const method of ["config", "start"]) assert.ok(messages.some(m => m.method === method));
      for (const obj of [status, ...messages]) {
        assert.equal("soloAudio" in obj || "soloTabId" in obj, false);
      }
      events.update(tab.id, {mutedInfo: {muted: true, reason: "user"}});
      tab.id = 11;
      await events.replace(tab.id, 7);
      assert.ok(local["window-tab-11"]);
      if (incognito) await events.remove(tab.id);
      else {
        tab.windowId = 4;
        await events.attach(tab.id, {newWindowId: 4});
      }
      assert.equal(local["window-tab-11"], undefined);
    }, {session, beforeStartup: fixture => beforeStartup(fixture, incognito)});
  }
  assert.deepEqual(accesses, []);
  assert.deepEqual(writes, []);
  for (const key of oldKeys) assert.deepEqual(session[key], oldData[key]);
  console.log("PASS retired audio requests from old pages and toolbar are rejected without tab writes or session key access");
  console.log("PASS regular and incognito restart, resume, replacement, drag and removal leave mute state untouched");
}

async function exerciseDelayedRestore() {
  await withWorkerFixture(async ({api, chrome, tab, advance}) => {
    let receive, closed = 0;
    chrome.runtime.connectNative = () => ({
      onMessage: {addListener(fn) { receive = fn; }}, onDisconnect: {addListener() {}},
      postMessage({id, type}) {
        assert.equal(type, "recover");
        receive({id, ok: true, active: false, count: 0, recovered: 0, remaining: 3, pendingRestore: 1});
      },
      disconnect() { closed++; }
    });
    for (const finish of ["event", "timeout"]) {
      const result = await api.perform("recoverWindows", tab.id);
      assert.deepEqual([result.remaining, result.pendingRestore], [3, 1]);
      assert.equal((await api.perform("status", tab.id)).pendingRestore, 1);
      await advance(2499);
      assert.ok(api.draining() && api.connected());
      if (finish === "event") receive({event: "state", active: false, count: 0, pendingRestore: 0});
      else await advance(2500);
      assert.ok(!api.draining() && !api.connected());
    }
    assert.equal(closed, 2);
  });
  console.log("PASS X08 미복구 창 정리에서 시작된 호스트 재시도는 완료 이벤트 또는 단일 기한까지 포트를 유지한다");

  for (const scenario of ["restored", "moved", "queued"]) {
    const manual = scenario === "moved";
    await withWorkerFixture(async ({chrome, api, tab, win, local}) => {
      const saved = local["window-tab-7"];
      const original = {...win};
      let receive;
      chrome.runtime.connectNative = () => ({
        onMessage: {addListener(fn) { receive = fn; }}, onDisconnect: {addListener() {}}, disconnect() {},
        postMessage({id, type}) {
          if (type === "apply") {
            Object.assign(win, {left: 0, top: 0, width: 1920, height: 1080});
            receive({id, ok: false, count: 0, pendingRestore: 1, message: "복원 미완료"});
          } else receive({id, ok: true, active: false, count: 0, pendingRestore: 0});
        }
      });
      await assert.rejects(api.perform("tile", tab.id), /복원 미완료/);
      assert.equal(win.state, "normal");
      let next;
      if (scenario === "queued") {
        chrome.scripting.executeScript = async () => [{result: {left: 0, top: 0, width: 1920, height: 1080}}];
        next = api.enqueue(() => api.perform("tile", tab.id, undefined, undefined, undefined, false, undefined, "grid"));
        await new Promise(resolve => setImmediate(resolve));
      }
      Object.assign(win, original, {state: "normal", left: original.left + Number(manual)});
      receive({event: "state", active: false, count: 0, pendingRestore: 0});
      if (next) {
        assert.equal((await next).canUndoLayout, true);
        await api.enqueue(() => api.perform("undoLayout", tab.id));
      }
      await api.wait();
      assert.equal(win.state, manual ? "normal" : "fullscreen");
      assert.equal(local["window-tab-7"].preFullscreenState, manual ? undefined : saved.preFullscreenState);
      if (!manual) {
        await api.perform("toggleFullscreen", tab.id);
        assert.equal(win.state, "maximized");
      }
    }, {beforeStartup({win, local}) {
      win.state = "fullscreen";
      local["window-tab-7"].preFullscreenState = "maximized";
    }});
  }
  console.log("PASS X09 적용 실패 후 늦게 복구된 창의 전체화면과 이전 최대화 상태를 되살리고 수동 이동은 유지한다");
}

async function exerciseWorkerRecovery() {
  const request = (events, msg) => new Promise(resolve => events.receive(msg, {}, resolve));
  const origin = "https://video.test/*", token = "cold-request", grantStartedAt = Date.now() - 100;
  for (const scenario of ["normal", "no-intent", "no-token", "retry", "two-failures", "three-failures"]) {
    const failures = scenario === "two-failures" ? 2 : scenario === "three-failures" ? 3 : 0;
    const session = ["no-intent", "no-token"].includes(scenario) ? {} :
      {["frameon-grant-" + token]: {origin, token, startedAt: grantStartedAt, expiresAt: Date.now() + 120000}};
    const claim = {origin, grantToken: token, grantStartedAt, newlyGranted: true};
    if (scenario === "no-token") delete claim.grantToken;
    await withWorkerFixture(async ({api, tab, events, grants, scripts, removed, advance}) => {
      grants.add(origin);
      events.add({origins: [origin]});
      tab.url = "https://elsewhere.test/moved";
      const reply = await request(events, {action: "addSite", tabId: tab.id, ...claim});
      assert.equal(reply.ok, false);
      assert.match(reply.message, /주소가 바뀌/);
      assert.deepEqual(removed, [], scenario);
      // A lost reply leaves the popup waiting to send grantFailed. No
      // grantEnd and no 500ms auto-registration before replacing the worker.
      if (scenario === "retry") return;
      api.onGrantMessage({data: {type: "grantEnd", origin, token, approved: true}});
      await advance(500);
      assert.deepEqual([removed, [...grants], scripts.size], [[], [origin], 1], scenario);
      assert.ok(!Object.keys(session).some(key => key.startsWith("frameon-")));
    }, {popup: false, session, beforeStartup({chrome, events, local}) {
      local["saved-sites"] = [];
      const get = chrome.storage.session.get;
      let reads = 0;
      chrome.storage.session.get = async keys => {
        if (++reads === 1) events.revoke({origins: [origin]});
        if (reads <= failures) throw Error("temporary session read failure");
        return get(keys);
      };
    }});
    if (scenario === "retry") {
      assert.equal(session["frameon-invalidated-" + token]?.origin, origin);
      assert.equal(session["frameon-grant-" + token], undefined);
      await withWorkerFixture(async ({events, grants, scripts, removed, advance}) => {
        grants.add(origin);
        assert.equal((await request(events, {action: "grantFailed", ...claim})).ok, true);
        await advance(500);
        assert.deepEqual([removed, [...grants], scripts.size], [[], [origin], 1]);
        assert.ok(!Object.keys(session).some(key => key.startsWith("frameon-")));
      }, {popup: false, session});
    }
  }
  console.log("PASS X01 세션을 읽는 동안 회수한 권한의 독립 재승인을 이전 요청의 실패가 취소하지 않는다");
  console.log("PASS X01 콜드 시작 세션 조회가 연속 실패해도 독립 재승인을 회수하지 않고 등록한다");
  console.log("PASS X01 grantStart와 세션 토큰이 모두 없어도 이전 요청이 독립 재승인을 회수하지 않는다");
  console.log("PASS X01 응답 유실과 워커 재시작 뒤 같은 토큰의 grantFailed가 재승인을 보존한다");

  for (const scenario of ["late", "early", "missed", "read-failed", "grantFailed", "restart", "fresh",
    "restart-read-failed", "restart-offline", "restart-write-failed", "restart-marker-failed", "restart-fresh"]) {
    const session = {}, token = "warm-request";
    const restart = scenario.startsWith("restart");
    const fresh = scenario.endsWith("fresh");
    const intent = {origin, token, startedAt: Date.now() - 100, expiresAt: Date.now() + 120000};
    const start = api => api.onGrantMessage({data: {type: "grantStart", ...intent}});
    const finish = async ({api, chrome, events, tab, grants, scripts, removed, advance}) => {
      if (fresh) {
        // A click strictly after the removal may own its own grant.
        await new Promise(resolve => setTimeout(resolve, 10));
        intent.startedAt = Date.now();
        await chrome.storage.session.set({["frameon-grant-" + token]: intent});
      }
      if (fresh || ["late", "read-failed", "grantFailed", "restart"].includes(scenario)) start(api);
      grants.add(origin);
      events.add({origins: [origin]});
      tab.url = "https://elsewhere.test/moved";
      const action = scenario === "grantFailed" ? "grantFailed" : "addSite";
      const reply = await request(events, {action, tabId: tab.id, origin,
        grantToken: token, grantStartedAt: intent.startedAt, newlyGranted: true});
      assert.equal(reply.ok, action === "grantFailed");
      if (!reply.ok) assert.match(reply.message, /주소가 바뀌/);
      api.onGrantMessage({data: {type: "grantEnd", origin, token, approved: true}});
      await advance(500);
      assert.deepEqual([removed, [...grants], scripts.size], fresh ? [[origin], [], 0] : [[], [origin], 1], scenario);
      assert.ok(!Object.keys(session).some(key => key.startsWith("frameon-")), scenario);
    };
    await withWorkerFixture(async fixture => {
      const {api, chrome, events, grants} = fixture;
      if (!fresh) await chrome.storage.session.set({["frameon-grant-" + token]: intent});
      if (scenario === "early") start(api);
      grants.add(origin);
      events.add({origins: [origin]});
      grants.delete(origin);
      const read = chrome.storage.session.get;
      let failures = 0;
      if (["read-failed", "restart-read-failed", "restart-offline", "restart-write-failed", "restart-fresh"].includes(scenario)) {
        chrome.storage.session.get = async () => {
          if (scenario === "restart-read-failed") chrome.storage.session.get = read;
          failures++;
          throw Error("offline");
        };
        if (scenario === "restart-write-failed") {
          const write = chrome.storage.session.set;
          chrome.storage.session.set = async () => {
            chrome.storage.session.set = write;
            failures++;
            throw Error("temporary cutoff write failure");
          };
        }
      } else if (scenario === "restart-marker-failed") {
        const write = chrome.storage.session.set;
        chrome.storage.session.set = async items => {
          if (!items["frameon-invalidated-" + token]) return write(items);
          failures++;
          throw Error("token marker unavailable");
        };
      }
      await events.revoke({origins: scenario === "restart-offline" ? ["https://second.test/*", origin] : [origin]});
      if (scenario === "restart-read-failed" || scenario === "restart-marker-failed") assert.equal(failures, 1);
      if (scenario === "restart-write-failed") assert.equal(failures, 2);
      chrome.storage.session.get = read;
      if (!restart) await finish(fixture);
    }, {popup: false, session});
    if (restart) await withWorkerFixture(finish, {popup: false, session});
  }
  console.log("PASS X01 초기화 후 회수보다 늦은 grantStart와 grantFailed는 독립 재승인을 보존하고 새 요청만 롤백한다");
  console.log("PASS X01 회수 중 세션 조회 실패와 워커 재시작이 겹쳐도 이전 요청이 독립 재승인을 회수하지 않는다");

  for (const scenario of ["immediate", "queued", "reapproved"]) {
    const reapproved = scenario === "reapproved";
    await withWorkerFixture(async ({api, chrome, events, grants, scripts}) => {
      await api.registerSite(origin);
      const get = chrome.scripting.getRegisteredContentScripts;
      let failures = scenario === "immediate" ? 1 : 2;
      chrome.scripting.getRegisteredContentScripts = async () => {
        if (--failures === 0) chrome.scripting.getRegisteredContentScripts = get;
        throw Error("temporary script snapshot failure");
      };
      await events.revoke({origins: [origin]});
      if (scenario === "immediate") assert.equal(scripts.size, 0);
      if (reapproved) grants.add(origin);
      const result = await request(events, {action: "siteStatus", fromManage: true});
      assert.equal(result.sites[0].enabled, reapproved);
      assert.equal(scripts.size, Number(reapproved));
    }, {popup: false});
  }
  console.log("PASS X06 회수 처리 중 등록 목록 조회가 실패하면 다시 읽고 이후 재승인된 사이트는 유지한다");

  await withWorkerFixture(async ({api, chrome, events, grants, scripts, removed, advance, tab, messages}) => {
    await api.registerSite(origin);
    chrome.tabs.query = async () => [{...tab}];
    const unregister = chrome.scripting.unregisterContentScripts;
    chrome.scripting.unregisterContentScripts = async options => {
      grants.add(origin);
      events.add({origins: [origin]});
      return unregister(options);
    };
    await events.revoke({origins: [origin]});
    await advance(500);
    assert.deepEqual([[...grants], [...scripts.values()].map(s => s.matches[0]), removed], [[origin], [origin], []]);
    assert.equal(messages.some(m => m.action === "disableSite"), false);
  }, {popup: false});
  console.log("PASS X06 등록 해제 대기 중 도착한 새 승인은 500ms 뒤 콘텐츠 스크립트를 등록한다");

  for (const phase of ["query", "ready", "return", "navigation", "new-popup"]) {
    await withWorkerFixture(async ({api, chrome, events, grants, scripts, removed, advance, tab, local}) => {
      await api.registerSite(origin);
      let deliveries = 0, moves = 0, active = true;
      const starts = [];
      const replaced = phase === "navigation" || phase === "new-popup";
      const approve = stage => {
        if ((replaced ? "return" : phase) !== stage || grants.has(origin)) return;
        grants.add(origin);
        events.add({origins: [origin]});
      };
      chrome.tabs.query = async ({windowId, url}) => {
        if (url) return [{...tab}];
        approve(windowId ? "return" : "query");
        return windowId ? [] : [{...tab}, {...tab, id: 12, windowId: 1}];
      };
      chrome.scripting.executeScript = async () => [{documentId: "top", result: "https://video.test"}];
      chrome.tabs.sendMessage = async (id, msg, target) => {
        if (msg.method === "ready") {
          approve("ready");
          return {ok: true, active, customOrigin: origin, instance: deliveries ? "new" : "old"};
        }
        if (msg.action === "disableSite") {
          if (id === tab.id || phase === "query") deliveries++;
          if (id === tab.id) active = false;
          return {disabled: true, origin};
        }
        if (msg.method === "start") {
          starts.push(target.documentId);
          active = true;
          return {ok: true, active, customOrigin: origin};
        }
      };
      chrome.windows.get = async id => ({id, type: id === 1 ? "normal" : "popup", incognito: false});
      chrome.tabs.move = async (id, patch) => { moves++; Object.assign(tab, patch); return {...tab}; };
      chrome.tabs.update = async () => ({...tab});
      await events.revoke({origins: [origin]});
      if (phase === "navigation") events.update(tab.id, {status: "loading"});
      if (phase === "new-popup") local["window-tab-7"].created++;
      await advance(500);
      assert.deepEqual([deliveries, moves, tab.windowId, !!local["window-tab-7"], scripts.size, [...grants], removed],
        [Number(phase === "return" || replaced), 0, 2, true, 1, [origin], []], phase);
      assert.deepEqual([starts, active], [phase === "return" ? ["top"] : [], !replaced], phase);
    });
  }
  console.log("PASS X06 tabs.query와 ready 또는 복귀 직전 재승인은 남은 중지와 탭 이동을 취소한다");
  console.log("PASS X06 재승인 복구는 중지한 문서만 다시 시작하고 탐색 후 문서나 새 팝업에는 적용하지 않는다");

  // Stop the worker on either side of the handoff. A persisted registration
  // alone does not prove that the new player has been started.
  for (const phase of ["return", "restart", "registered", "lost-reply", "query-failed", "revoke", "navigate"]) {
    const entry = {tabId: 7, popup: 2, created: 1, origin, instance: "old", persisted: true, disabled: true};
    const session = {"pending-site-tab-7": entry};
    if (phase === "lost-reply") {
      delete entry.disabled;
      entry.wasActive = true;
    }
    if (phase === "return" || phase === "lost-reply") session["pending-site-cleanup"] = [origin];
    else entry.restart = true;
    let active = false, injected = false, starts = 0, moves = 0;
    await withWorkerFixture(async ({api, tab, grants, events, advance, scripts, local}) => {
      if (phase === "revoke") {
        grants.delete(origin);
        await events.revoke({origins: [origin]});
      }
      if (phase === "navigate") events.update(tab.id, {status: "loading"});
      await advance(500);
      const retained = phase !== "revoke", resumed = retained && phase !== "navigate";
      assert.deepEqual([scripts.size, starts, active, moves, tab.windowId, [...api.active()], !!local["window-tab-7"]],
        [Number(retained), Number(resumed), resumed, Number(!retained), retained ? 2 : 1, retained ? [7] : [], retained], phase);
      assert.ok(!Object.keys(session).some(name => name.startsWith("pending-site-")), phase);
    }, {session, beforeStartup({chrome, tab, grants, scripts}) {
      grants.add(origin);
      if (phase === "registered") {
        const id = "site-" + Buffer.from(origin).toString("base64url");
        scripts.set(id, {id, matches: [origin], js: ["platforms/custom.js", "player.js"]});
      }
      chrome.tabs.query = async ({windowId, url}) => {
        if (phase === "query-failed" && url) throw Error("temporary lookup failure");
        return windowId ? [] : [{...tab}];
      };
      chrome.scripting.executeScript = async ({files}) => {
        if (files) injected = true;
        return [{documentId: "top", result: "https://video.test"}];
      };
      chrome.tabs.sendMessage = async (id, msg, target) => {
        if (!injected) throw Error("receiver removed");
        if (msg.method === "start" && target.documentId === "top") { starts++; active = true; }
        return {ok: true, active, customOrigin: origin, instance: "new"};
      };
      chrome.windows.get = async id => ({id, type: id === 1 ? "normal" : "popup", incognito: false});
      chrome.tabs.move = async (id, patch) => { moves++; Object.assign(tab, patch); return {...tab}; };
      chrome.tabs.update = async () => ({...tab});
    }});
  }
  console.log("PASS X06 워커 재시작 뒤 미완료 복귀와 재시작을 인계하고 다시 회수되거나 탐색하면 시작하지 않는다");

  for (const recovery of ["queue", "restart", "reapprove"]) {
    const session = {};
    let deliveries = 0;
    const receiver = ({chrome, tab}) => {
      chrome.tabs.query = async () => [{...tab}];
      chrome.tabs.sendMessage = async (id, msg) => {
        assert.equal(id, tab.id);
        assert.deepEqual([msg.action, msg.origin], ["disableSite", origin]);
        deliveries++;
        return {disabled: true, origin};
      };
    };
    await withWorkerFixture(async ({api, chrome, events, scripts, tab, grants}) => {
      await api.registerSite(origin);
      chrome.tabs.query = async () => { throw Error("tabs unavailable"); };
      await events.revoke({origins: [origin]});
      assert.equal(scripts.size, 0);
      assert.deepEqual(session["pending-site-cleanup"], [origin]);
      if (recovery === "restart") return;
      receiver({chrome, tab});
      if (recovery === "reapprove") {
        grants.add(origin);
        events.add({origins: [origin]});
      }
      await api.enqueue(() => {});
    }, {session, popup: false});
    if (recovery === "restart") await withWorkerFixture(async () => {}, {session, popup: false, beforeStartup: receiver});
    assert.equal(deliveries, Number(recovery !== "reapprove"));
    assert.equal(session["pending-site-cleanup"], undefined);
  }
  console.log("PASS X06 탭 조회가 계속 실패해도 다음 큐나 워커 재시작 후 미정리 주소만 처리하고 재승인은 보존한다");

  for (const navigate of [false, true]) await withWorkerFixture(async ({api, chrome, events, grants, tab, local}) => {
    const other = "https://second.test/*";
    grants.add(other);
    await api.registerSite(origin);
    await api.registerSite(other);
    delete tab.url;
    let receiver = origin, deliveries = 0, moves = 0, lookups = 0;
    const get = chrome.tabs.get;
    chrome.tabs.get = async id => {
      if (!receiver && !lookups++) throw Error("transient lookup failure after disable");
      return get(id);
    };
    chrome.tabs.query = async ({windowId}) => windowId ? [] : [{...tab}];
    chrome.tabs.sendMessage = async (id, msg) => {
      if (!receiver) throw Error("receiver removed");
      if (msg.method === "ready") return {ok: true, customOrigin: receiver, instance: "original", active: true};
      if (msg.action !== "disableSite" || msg.instance !== "original" || receiver !== origin) {
        throw Error("unexpected delivery");
      }
      deliveries++;
      receiver = null;
      if (navigate) {
        events.update(id, {status: "loading"});
        receiver = other;
        tab.url = "https://second.test/next";
        events.update(id, {status: "complete"});
      }
      throw Error("reply lost");
    };
    chrome.windows.get = async id => ({id, type: id === 1 ? "normal" : "popup", incognito: false});
    chrome.tabs.move = async (id, patch) => { moves++; Object.assign(tab, patch); return {...tab}; };
    chrome.tabs.update = async () => ({...tab});
    await events.revoke({origins: [origin]});
    await api.enqueue(() => {});
    assert.deepEqual([deliveries, moves, tab.windowId, !!local["window-tab-7"]],
      navigate ? [1, 0, 2, true] : [1, 1, 1, false]);
  });
  console.log("PASS X05 응답 유실 후 복구를 재시도하되 새 문서로 전환된 팝업은 이동하지 않는다");

  for (const scenario of ["same", "retry-save", "navigate", "new-popup", "other-receiver", "new-instance"]) {
    const session = {};
    let receiver = true, moves = 0, deliveries = 0, failLookup = true;
    const prepare = ({chrome, tab, local, events}) => {
      const restarted = !receiver;
      delete tab.url;
      if (!restarted && scenario === "retry-save") {
        const set = chrome.storage.session.set;
        chrome.storage.session.set = async items => {
          if (!items["pending-site-tab-7"]) return set(items);
          chrome.storage.session.set = set;
          throw Error("temporary session write failure");
        };
      }
      if (!receiver && scenario === "new-popup") local["window-tab-7"].created++;
      const get = chrome.tabs.get;
      chrome.tabs.get = async id => {
        if (!receiver && failLookup) {
          failLookup = false;
          throw Error("lost lookup");
        }
        return get(id);
      };
      chrome.tabs.query = async ({windowId}) => windowId ? [] : [{...tab}];
      chrome.tabs.sendMessage = async (id, msg) => {
        if (!receiver) {
          if (restarted && ["other-receiver", "new-instance"].includes(scenario) && msg.method === "ready") {
            return {ok: true, active: true, customOrigin: scenario === "new-instance" ? origin : "https://second.test/*", instance: "new"};
          }
          throw Error("receiver removed");
        }
        if (msg.action === "disableSite") {
          deliveries++;
          receiver = false;
          throw Error("reply lost");
        }
        return {ok: true, customOrigin: origin, instance: "original", active: true};
      };
      chrome.windows.get = async id => ({id, type: id === 1 ? "normal" : "popup", incognito: false});
      chrome.tabs.move = async (id, patch) => { moves++; Object.assign(tab, patch); return {...tab}; };
      chrome.tabs.update = async () => ({...tab});
      if (!receiver && scenario === "navigate") {
        const read = chrome.storage.session.get;
        chrome.storage.session.get = async keys => {
          chrome.storage.session.get = read;
          events.update(tab.id, {status: "loading"});
          return read(keys);
        };
      }
    };
    await withWorkerFixture(async ({api, events, local}) => {
      await api.registerSite(origin);
      await events.revoke({origins: [origin]});
      assert.deepEqual([deliveries, moves, failLookup, !!local["window-tab-7"]], [1, 0, false, true]);
    }, {session, beforeStartup: prepare});
    await withWorkerFixture(async ({api, local, tab}) => {
      const same = scenario === "same" || scenario === "retry-save";
      assert.deepEqual([deliveries, moves, tab.windowId, [...api.active()], !!local["window-tab-7"]],
        [1, Number(same), same ? 1 : 2, same ? [] : [7], !same], scenario);
      assert.ok(!Object.keys(session).some(key => key.startsWith("pending-site-")));
    }, {session, beforeStartup: prepare});
  }
  console.log("PASS X05/X06 워커 재시작 후 수신기가 사라진 비공개 문서의 원래 팝업만 복귀한다");

  // The worker persisted the intended recipient but died before dispatch.
  // Reconciliation sees the live instance. Only the cleanup read is lost.
  {
    const session = {"pending-site-cleanup": [origin], "pending-site-tab-7": {
      tabId: 7, popup: 2, created: 1, origin, instance: "original", persisted: true
    }};
    let active = true, reads = 0, moves = 0;
    const deliveries = [];
    await withWorkerFixture(async ({api, tab, local}) => {
      assert.deepEqual([reads, deliveries, active, moves, tab.windowId, [...api.active()], !!local["window-tab-7"]],
        [2, [["original", origin]], false, 1, 1, [], false]);
      assert.ok(!Object.keys(session).some(key => key.startsWith("pending-site-")));
    }, {session, beforeStartup({chrome, tab}) {
      delete tab.url;
      chrome.tabs.query = async ({windowId}) => windowId ? [] : [{...tab}];
      chrome.tabs.sendMessage = async (id, msg) => {
        if (msg.method === "ready" && ++reads === 2) throw Error("temporary ready failure");
        if (msg.action === "disableSite") {
          deliveries.push([msg.instance, msg.origin]);
          if (msg.instance === "original" && msg.origin === origin) active = false;
          return {disabled: !active, origin};
        }
        return {ok: true, customOrigin: origin, instance: "original", active};
      };
      chrome.windows.get = async id => ({id, type: id === 1 ? "normal" : "popup", incognito: false});
      chrome.tabs.move = async (id, patch) => { moves++; Object.assign(tab, patch); return {...tab}; };
      chrome.tabs.update = async () => ({...tab});
    }});
  }
  console.log("PASS X05/X06 전송 전 재시작 뒤 정리용 ready가 실패해도 저장된 인스턴스를 중지하고 복귀한다");

  for (const loading of [true, false]) {
    await withWorkerFixture(async ({messages, api, tab, local}) => {
      const starts = messages.filter(m => m.method === "start");
      assert.equal(starts.length, Number(!loading));
      if (!loading) assert.equal(starts[0].origin, origin);
      assert.ok(local["window-tab-7"]);
      assert.equal((await api.perform("status", tab.id)).active, true);
    }, {beforeStartup({chrome, tab}) {
      if (loading) tab.status = "loading";
      chrome.scripting.getRegisteredContentScripts = async () => [{id: "site-test", matches: [origin]}];
      const send = chrome.tabs.sendMessage;
      let active = false;
      chrome.tabs.sendMessage = async (id, msg) => {
        if (msg.method === "start") active = true;
        return {...await send(id, msg), active};
      };
    }});
  }
  console.log("PASS X04 워커 재시작 시 저장 뒤 열기가 중단된 완료 문서만 한 번 시작한다");

  for (const replaced of [false, true]) await withWorkerFixture(async ({api, chrome, events, tab, messages, local}) => {
    const other = "https://second.test/*";
    await api.registerSite(origin);
    await api.registerSite(other);
    messages.length = 0;
    const send = chrome.tabs.sendMessage;
    let first = true;
    chrome.tabs.sendMessage = async (id, msg) => {
      const response = await send(id, msg);
      if (first && msg.method === "ready") {
        first = false;
        events.update(id, {status: "loading"});
        tab.url = "https://second.test/video";
        events.update(id, {status: "complete"});
        return response;
      }
      return {...response, customOrigin: other, active: msg.method === "start"};
    };
    if (replaced) {
      tab.id = 11;
      await events.replace(tab.id, 7);
      assert.equal(local["window-tab-7"], undefined);
    } else events.update(tab.id, {status: "complete"});
    await api.wait();
    await api.wait();
    assert.deepEqual(messages.map(m => m.method), ["ready", "ready", "start"]);
    assert.equal(messages.at(-1).origin, other);
    assert.equal(local["window-tab-" + tab.id].popup, tab.windowId);
  });
  console.log("PASS X03 이전 ready 응답보다 먼저 완료된 새 등록 문서를 중지하거나 복구하지 않는다");
  console.log("PASS X03 onReplaced의 ready 대기 중 완료된 새 등록 문서와 팝업 기록을 유지한다");

  const written = {left: -1600, top: 40, width: 800, height: 520};
  const undo = {saved: {tabId: 7, popup: 2}, normal: {...written, left: -1400}, before: {state: "normal"}, written};
  await withWorkerFixture(async ({api, events, messages, win}) => {
    const state = await request(events, {action: "status", tabId: 7});
    assert.deepEqual([state.layoutPreset, state.canUndoLayout, [...api.active()]], ["vertical", true, [7]]);
    win.state = "fullscreen";
    await events.bounds({...win});
    assert.deepEqual(messages.filter(m => m.method === "config").map(m => m.fullscreen), [false, true]);
  }, {session: {"layout-undo-regular": [undo]}, beforeStartup({chrome, local}) {
    local["layout-preset"] = "vertical";
    const get = chrome.storage.local.get;
    chrome.storage.local.get = async () => {
      chrome.storage.local.get = get;
      throw Error("temporary local storage failure");
    };
  }});
  console.log("PASS X07 초기 로컬 조회가 한 번 실패해도 세션 되돌리기와 프리셋 및 전체화면 동기화를 복구한다");

  await withWorkerFixture(async ({api, chrome, tab, win}) => {
    const before = {...win};
    const getAll = chrome.windows.getAll;
    let reads = 0;
    chrome.windows.getAll = async options => {
      if (++reads === 2) throw Error("last snapshot failed");
      return getAll(options);
    };
    await assert.rejects(api.perform("tile", tab.id, {left: 0, top: 0, width: 1920, height: 1080}), /last snapshot/);
    assert.notDeepEqual(win, before);
    assert.equal((await api.perform("status", tab.id)).canUndoLayout, true);
    await api.perform("undoLayout", tab.id);
    assert.deepEqual(win, before);
  });
  console.log("PASS X10 배치 직후 최종 조회가 실패해도 실제 이동한 창을 되돌릴 수 있다");

  await withWorkerFixture(async ({api, tab, win}) => {
    assert.equal((await api.perform("status", tab.id)).canUndoLayout, true);
    await api.popupStore.close(tab.id);
    tab.windowId = win.id = 12;
    await api.popupStore.save({tabId: tab.id, popup: win.id, incognito: false}, false);
    assert.equal((await api.perform("status", tab.id)).canUndoLayout, false);
  }, {session: {"layout-undo-regular": [undo]}});
  console.log("PASS X11 같은 탭이 같은 위치의 새 팝업으로 열려도 닫힌 팝업의 되돌리기는 표시하지 않는다");
}

async function exerciseV2Worker() {
  await exerciseWorkerRecovery();
  await exerciseDelayedRestore();
  await exerciseRetiredAudio();
  await exerciseSwapTargets();
  await exerciseOrdinarySwap();
  await exercisePopupRecovery();
  await exerciseStaleCompletions();
  const receive = (events, msg) => new Promise(resolve => events.receive(msg, {}, resolve));
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const count = (object, method) => {
    const original = object[method];
    let calls = 0;
    object[method] = (...args) => { calls++; return original.apply(object, args); };
    return () => calls;
  };
  for (const registered of [true, false]) {
    await withWorkerFixture(async ({api, chrome, tab, grants, origin, scripts, events}) => {
      grants.add(origin);
      await api.registerSite(origin);
      if (!registered) tab.url = "https://elsewhere.test/watch";
      const status = await receive(events, {action: "siteStatus", tabId: tab.id});
      assert.equal(status.registered, registered);
      grants.clear();
      const checked = count(chrome.permissions, "contains");
      await events.revoke({origins: [origin]});
      assert.deepEqual([checked(), scripts.size], [1, 0]);
    }, {popup: false});
  }
  console.log("PASS BG-01 a toolbar reply cannot be consumed as permission sync state");
  for (const prior of [true, false]) {
    await withWorkerFixture(async ({api, tab, grants, origin, events, removed, scripts, advance}) => {
      const token = "pending";
      const add = () => { grants.add(origin); events.add({origins: [origin]}); };
      if (prior) add();
      const grantStartedAt = Date.now();
      api.onGrantMessage({data: {type: "grantStart", origin, token}});
      if (!prior) {
        add();
        grants.clear();
        await events.revoke({origins: [origin]});
        add();
      }
      tab.url = "https://elsewhere.test/";
      const failed = await receive(events, {action: "addSite", tabId: tab.id, origin,
        grantToken: token, grantStartedAt, newlyGranted: !prior});
      assert.equal(failed.ok, false);
      api.onGrantMessage({data: {type: "grantEnd", origin, token, approved: !prior}});
      await advance(500);
      assert.deepEqual([removed.length, grants.has(origin), scripts.size], [0, true, 1]);
    }, {popup: false});
  }
  console.log("PASS BG-03/04 reapproval and a prior independent grant survive delayed failure and auto-register");
  await withWorkerFixture(async ({api, tab, chrome, origin, grants, local, events}) => {
    grants.add(origin);
    await api.registerSite(origin);
    const sibling = {...tab, id: 9, windowId: 3};
    const get = chrome.tabs.get;
    chrome.tabs.get = async id => id === 9 ? sibling : get(id);
    await api.popupStore.save({tabId: 9, popup: 3, beforeIds: [7], after: 7}, false);
    tab.id = 12;
    await Promise.all([events.replace(11, 7), events.replace(12, 11)]);
    assert.ok(local["window-tab-12"] && !local["window-tab-7"] && !local["window-tab-11"]);
    assert.deepEqual(local["window-tab-9"].beforeIds, [12]);
    assert.equal(local["window-tab-9"].after, 12);
    assert.equal((await api.perform("status", 12)).active, true);
  });
  console.log("PASS BG-07 chained replacements migrate popup ownership and neighbor IDs to the final tab");
  await withWorkerFixture(async ({api, chrome, tab, events}) => {
    const original = chrome.scripting.getRegisteredContentScripts;
    chrome.scripting.getRegisteredContentScripts = async () => { throw Error("offline"); };
    for (const fromManage of [true, false]) {
      const reply = await receive(events, {action: "siteStatus", fromManage, tabId: tab.id});
      assert.equal(reply.ok, false);
      assert.match(reply.message, /상태를 확인하지 못/);
    }
    chrome.scripting.getRegisteredContentScripts = original;
    assert.equal((await api.siteStatus(tab)).ok, true);
  });
  console.log("PASS BG-08 unavailable script snapshots cannot fabricate an OFF result");
  let sessionReads;
  await withWorkerFixture(async ({chrome, events, api, tab}) => {
    assert.equal(sessionReads(), 1);
    const windows = count(chrome.windows, "getAll");
    await events.install();
    const reads = count(chrome.storage.local, "get"), tabs = count(chrome.tabs, "get");
    await events.storage({"suspend-background": {newValue: false}}, "local");
    await events.storage({"hide-top-hint": {newValue: true}}, "local");
    await assert.rejects(api.perform("undoLayout", tab.id), /되돌릴/);
    assert.deepEqual([windows(), reads(), tabs()], [0, 0, 1]);
  }, {popup: false, beforeStartup({chrome}) { sessionReads = count(chrome.storage.session, "get"); }});
  console.log("PASS one cold session read and no empty popup lookups for install, settings or undo");
  await withWorkerFixture(async ({api, events, grants, local, chrome}) => {
    local["saved-sites"] = [];
    for (let i = 0; i < 40; ++i) {
      const origin = "https://site" + i + ".test/*";
      grants.add(origin);
      local["saved-sites"].push(origin);
      await api.registerSite(origin);
    }
    const permissions = count(chrome.permissions, "getAll"), scripts = count(chrome.scripting, "getRegisteredContentScripts");
    const contains = count(chrome.permissions, "contains");
    local["layout-preset"] = "focus3";
    for (const phase of ["startup", "install"]) {
      await events[phase]();
      assert.deepEqual([local["layout-preset"], local["suspend-background"]], ["focus3", false]);
      assert.equal(local["saved-sites"].length, 40);
    }
    assert.deepEqual([permissions(), scripts(), contains()], [2, 2, 0]);
    const reads = count(chrome.storage.local, "get"), deletes = count(chrome.storage.local, "remove");
    for (let id = 100; id < 200; ++id) {
      events.update(id, {status: "complete"});
      events.attach(id, {newWindowId: 4});
      events.remove(id);
    }
    await api.wait();
    assert.deepEqual([reads(), deletes()], [0, 0]);
  }, {popup: false, suspend: false});
  console.log("PASS OPT-01/02 one snapshot per sync for 40 hosts, zero storage operations for 300 unrelated events");
  await withWorkerFixture(async ({api, chrome, tab, win}) => {
    const area = {left: 0, top: 0, width: 320, height: 180};
    const writes = [], chosen = {left: -999, top: 101, width: 460, height: 311};
    const update = chrome.windows.update;
    chrome.windows.update = async (id, patch) => {
      writes.push(patch);
      const result = await update(id, {...patch, width: 178});
      Object.assign(win, chosen);
      return result;
    };
    await assert.rejects(api.perform("tile", tab.id, area), /배치할 수 없/);
    assert.equal(writes.length, 1);
    for (const k of Object.keys(chosen)) assert.equal(win[k], chosen[k]);
    chrome.windows.update = update;
    const all = count(chrome.windows, "getAll");
    const placed = await api.perform("tile", tab.id, {...area, width: 1200, height: 800});
    assert.equal(placed.canUndoLayout, true);
    assert.equal(all(), 2);
    await api.perform("undoLayout", tab.id);
    for (const k of Object.keys(chosen)) assert.equal(win[k], chosen[k]);
    await assert.rejects(api.perform("undoLayout", tab.id), /되돌릴/);
  });
  console.log("PASS BG-05/OPT-03 placement respects manual bounds, reuses the final snapshot and undoes once");
  for (const reason of ["missing", "forbidden", "timeout", "disconnected", "error"]) {
    const session = {helperAvailable: true};
    await withWorkerFixture(async ({api, chrome, tab, advance}) => {
      const updates = count(chrome.windows, "update");
      chrome.scripting.executeScript = async () => [{result: {left: 0, top: 0, width: 800, height: 600}}];
      chrome.runtime.connectNative = () => {
        let drop;
        return {onMessage: {addListener() {}}, onDisconnect: {addListener(fn) { drop = fn; }}, disconnect() {},
          postMessage() {
            if (reason === "timeout") return;
            if (reason === "disconnected") return drop();
            throw Error(({missing: "Specified native messaging host not found.", forbidden: "Access forbidden"})[reason] || "unknown");
          }};
      };
      const job = api.perform("tile", tab.id).catch(error => error);
      await tick();
      if (reason === "timeout") await advance(3000);
      const result = await job;
      assert.equal((await api.perform("status", tab.id)).helperReason, reason);
      assert.equal(session.helperInfo.reason, reason);
      assert.equal(api.connected(), false);
      if (reason === "missing") assert.ok(result.ok && updates() > 0);
      else assert.deepEqual([result.reason, updates()], [reason, 0]);
    }, {session, connectNative: () => { throw Error("unexpected probe"); }});
  }
  console.log("PASS BG-09 native failures have distinct reasons and only a missing host falls back to grid");
  await withWorkerFixture(async ({api, chrome, tab, win, events}) => {
    const calls = [], titles = [];
    let receiveHost, manual = true;
    chrome.action.setTitle = async arg => titles.push(arg);
    chrome.runtime.connectNative = () => ({
      onMessage: {addListener(fn) { receiveHost = fn; }}, onDisconnect: {addListener() {}}, disconnect() {},
      postMessage(msg) {
        calls.push(msg);
        if (manual) win.state = "minimized";
        receiveHost({id: msg.id, ok: true, active: msg.type === "apply" || msg.type === "recover" && api.activeNative(),
          count: 1, recovered: 2, remaining: 0, version: "1.9.6"});
      }
    });
    win.state = "maximized";
    await assert.rejects(api.perform("tile", tab.id), /상태가 바뀌/);
    assert.equal(win.state, "minimized");
    assert.deepEqual(calls.map(c => c.type), ["ping"]);
    manual = false;
    win.state = "normal";
    const probe = await api.perform("helperStatus", tab.id);
    assert.equal(probe.outdated, true);
    assert.equal(api.connected(), false);
    const recover = () => receive(events, {action: "recoverWindows"});
    assert.equal((await recover()).recovered, 2);
    assert.equal(api.connected(), false);
    assert.equal((await receive(events, {action: "setLayoutPreset", preset: "invalid"})).ok, false);
    assert.equal((await receive(events, {action: "setLayoutPreset", preset: "vertical"})).layoutPreset, "vertical");
    const applied = await api.perform("tile", tab.id);
    assert.equal(applied.layoutPreset, "vertical");
    assert.equal(calls.at(-1).preset, "vertical");
    assert.equal((await recover()).remaining, 0);
    assert.ok(api.activeNative() && api.connected());
    assert.equal(calls.filter(c => c.type === "recover").length, 2);
    receiveHost({event: "state", active: false, count: 0, message: "창 순서 복구 실패"});
    await api.wait();
    assert.ok(titles.some(t => t.tabId === tab.id && t.title === "창 순서 복구 실패"));
    assert.equal(api.connected(), false);
  });
  console.log("PASS BG-06/10 manual state, owner failure notice, preset and active/idle recovery lifetime");
  await withWorkerFixture(async ({api, chrome, events, tab, win, local}) => {
    const tabs = [tab, {...tab, id: 8, windowId: 3}, {...tab, id: 9, windowId: 4, incognito: true}];
    const windows = [win, {...win, id: 3, left: 0}, {...win, id: 4, incognito: true}];
    for (const t of tabs) {
      await api.popupStore.save({tabId: t.id, popup: t.windowId, incognito: t.incognito, created: t.id}, false);
    }
    chrome.tabs.get = async id => structuredClone(tabs.find(t => t.id === id));
    chrome.windows.getAll = async () => windows.map((w, i) => ({...w, tabs: [tabs[i]]}));
    chrome.windows.get = async id => ({...windows.find(w => w.id === id)});
    chrome.scripting.executeScript = async () => [{result: {left: -1920, top: 0, width: 1920, height: 1080}}];
    const outside = {...windows[1]};
    const placed = await api.perform("tile", 7, undefined, undefined, undefined, false, undefined, "preset-current");
    assert.match(placed.message, /1개 중 1개/);
    assert.deepEqual(windows[1], outside);
    assert.equal(placed.openCount, 2);
    assert.equal((await api.perform("status", 9)).canUndoLayout, false);
    await events.remove(8);
    assert.equal(local["window-tab-8"], undefined);
    assert.deepEqual([...api.active()], [7, 9]);
  });
  console.log("PASS current-monitor placement, tab removal and undo remain isolated by mode");
  const origin = "https://video.test/*", token = "survivor";
  const session = {["frameon-grant-" + token]: {token, origin, expiresAt: Date.now() + 120000}};
  await withWorkerFixture(async ({events}) => {
    await events.revoke({origins: [origin]});
  }, {session, popup: false});
  await withWorkerFixture(async ({events, grants, scripts, removed, advance}) => {
    grants.add(origin);
    await receive(events, {action: "grantFailed", origin, grantToken: token, newlyGranted: true});
    await advance(500);
    assert.deepEqual([removed.length, scripts.size], [0, 1]);
    assert.equal(Object.keys(session).some(name => name.startsWith("frameon-")), false);
  }, {session, popup: false});
  console.log("PASS BG-03 a removal during a pending approval survives service worker replacement");
}

async function exercisePlacementRow(toolbar) {
  const row = toolbar.locator("#placement-actions");
  assert.deepEqual(await row.locator("button").allTextContents(), ["칸 교환", "배치 되돌리기"]);
  assert.equal(await toolbar.locator("#solo-audio, #listening-actions, #menu [aria-pressed]").count(), 0);
  const states = await toolbar.evaluate(() => {
    const row = document.querySelector("#placement-actions");
    const [swap, undo] = row.children;
    const state = (active, openCount, canUndoLayout, borderless = false, waiting = false) => {
      showToggle({ok: true, active, openCount, canUndoLayout, borderless});
      setBusy(waiting);
      return [row.offsetWidth, swap.offsetWidth, undo.offsetWidth, swap.disabled, undo.disabled];
    };
    const results = [state(true, 1, false), state(false, 2, false), state(false, 2, true),
      state(true, 1, true), state(true, 1, false, true), state(true, 3, true, false, true),
      state(true, 3, true), state(true, 3, false)];
    return results;
  });
  const hidden = [0, 0, 0, true, true], undoOnly = [248, 0, 248, true, false];
  const swapOnly = [248, 121, 121, false, true];
  assert.deepEqual(states, [hidden, hidden, undoOnly, undoOnly, swapOnly,
    [248, 121, 121, true, true], [248, 121, 121, false, false], swapOnly]);
  console.log("PASS 288px placement row hides when empty, stretches undo and preserves equal widths while busy");

  assert.deepEqual(await toolbar.evaluate(() => {
    const original = site;
    const row = document.querySelector("#placement-actions");
    const undo = document.querySelector("#undo-layout");
    showToggle({ok: true, active: false, openCount: 1, canUndoLayout: true});
    showSite({...original, active: false});
    const before = [row.hidden, undo.disabled];
    showSite({...original, registered: false, active: false, openCount: 0, canUndoLayout: false});
    const after = [row.hidden, undo.disabled];
    showSite(original);
    showToggle({ok: true, active: true, openCount: 3, canUndoLayout: false});
    return [before, after];
  }), [[false, false], [true, true]]);
  console.log("PASS X12 사이트 상태만 읽으면 되돌리기를 보존하고 마지막 창 OFF 응답에서는 즉시 숨긴다");

  const many = await toolbar.evaluate(async () => {
    const targets = Array.from({length: 12}, (_, i) => ({
      tabId: i + 1, slot: i, kind: i ? "window" : "self", position: (i + 1) + "번", title: "방송 채널 " + (i + 1)
    }));
    chooseSwapTarget({targets, cols: 12, borderless: false});
    const grid = document.querySelector(".swap-grid");
    const button = grid.lastElementChild;
    button.focus();
    await new Promise(requestAnimationFrame);
    const title = button.lastElementChild;
    const visible = button.getBoundingClientRect().right <= grid.getBoundingClientRect().right + 1;
    const result = [innerWidth, document.documentElement.scrollWidth, title.clientWidth >= title.scrollWidth,
      grid.scrollWidth > grid.clientWidth, grid.scrollLeft > 0 && visible, document.activeElement === button];
    closeSwapPicker();
    return result;
  });
  assert.deepEqual(many, [288, 288, true, true, true, true]);
  console.log("PASS X14 288px 툴바에서 좌우 12창의 제목과 마지막 칸 키보드 포커스가 피커 내부에 표시된다");
}

async function exerciseV2Chrome() {
  const context = await chromium.launchPersistentContext("", {
    channel: "chrome", headless: true, viewport: null, ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--screen-info={1600x900}{-1024,0 1024x768}"]
  });
  context.setDefaultTimeout(6000);
  try {
    const {id, worker} = await require("./player.cjs")(context, ["www.youtube.com"]);
    const url = "chrome-extension://" + id + "/popup.html";
    await worker.evaluate(() => {
      const native = globalThis.nativeV2 = {calls: [], active: false};
      chrome.runtime.connectNative = () => {
        let receive;
        return {
          onDisconnect: {addListener() {}}, onMessage: {addListener(fn) { receive = fn; }},
          postMessage(msg) {
            native.calls.push(msg);
            if (msg.type === "apply") {
              native.active = true;
              native.tokens = msg.tokens;
            }
            if (msg.type === "restore") native.active = false;
            if (msg.type === "slots") {
              const [a, b, c] = native.tokens;
              return receive({id: msg.id, ok: true, active: true, version: "2.1.0", count: native.tokens.length,
                preset: "grid", cols: 2, rows: b ? 2 : 1,
                slots: (b ? [a, null, b, null] : [null, a]).map((token, slot) => ({slot, token, current: token === a, sameMonitor: true,
                  left: slot % 2 * 800, top: Math.floor(slot / 2) * 450, width: 800, height: 450})),
                otherMonitors: c ? [{token: c, monitorIndex: 2, left: -1024, top: 0, width: 1024, height: 768}] : []});
            }
            receive({id: msg.id, ok: true, active: native.active, count: native.active ? native.tokens.length : 0,
              version: "2.1.0", recovered: 2, remaining: 0});
          }, disconnect() {}
        };
      };
    });
    await context.route("https://www.youtube.com/**", route => route.fulfill({
      contentType: "text/html", body: '<div id="movie_player"><video controls></video></div><aside>chat</aside>'
    }));
    const ids = [];
    for (const name of "ABC") {
      const page = await context.newPage();
      await page.goto("https://www.youtube.com/watch?v=" + name);
      await page.evaluate(name => { document.title = name + " 아주 긴 방송 제목입니다".repeat(5) + " - YouTube"; }, name);
      ids.push(await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, page.url()));
    }
    for (const phase of ["before", "after"]) {
      const outcome = await worker.evaluate(async ({ids: [id, next], phase}) => {
        const {index, windowId} = await chrome.tabs.get(id);
        const other = await chrome.windows.create({type: "normal", url: ["about:blank", "about:blank", "about:blank"]});
        const update = chrome.tabs.update;
        const manual = () => chrome.tabs.move(id, {windowId: other.id, index: -1});
        try {
          await update(id, {pinned: true});
          await update(next, {pinned: true});
          await chrome.tabs.move(id, {index: 0});
          await enqueue(() => perform("toggle", id));
          chrome.tabs.update = async (target, options) => {
            if (target !== id || !options.pinned) return update(target, options);
            if (phase === "before") await manual();
            const written = await update(target, options);
            if (phase === "after") await manual();
            return written;
          };
          await enqueue(() => perform("restore", id));
          const actual = await chrome.tabs.get(id);
          return [actual.windowId === other.id, actual.index, actual.pinned, !!await record(id)];
        } finally {
          chrome.tabs.update = update;
          await update(next, {pinned: false});
          await update(id, {pinned: false});
          await chrome.tabs.move(id, {windowId, index});
          await chrome.windows.remove(other.id);
        }
      }, {ids, phase});
      assert.deepEqual(outcome, [true, 3, false, false], phase);
    }
    console.log("PASS BG-02 a manual cross-window drag immediately before or after pin wins");
    const op = (action, tabId = ids[0], mode) => worker.evaluate(([a, id, mode]) =>
      enqueue(() => perform(a, id, undefined, undefined, undefined, false, undefined, mode)), [action, tabId, mode]);
    for (const tabId of ids) await op("toggle", tabId);
    const bounds = (selected = ids) => worker.evaluate(ids => Promise.all(ids.map(async id =>
      windowBounds(await chrome.windows.get((await record(id)).popup)))), selected);
    const toolbar = await context.newPage();
    await toolbar.setViewportSize({width: 288, height: 600});
    await toolbar.addInitScript(id => {
      chrome.tabs.getCurrent = async () => undefined;
      chrome.tabs.query = async () => [{id}];
    }, ids[0]);
    await toolbar.goto(url);
    await toolbar.locator("#reselect:enabled").waitFor();
    await exercisePlacementRow(toolbar);
    const overflow = page => page.evaluate(() => ({
      page: document.documentElement.scrollWidth - innerWidth,
      controls: [...document.querySelectorAll("button,select,main,section,output,dd")]
        .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
        .map(node => node.id || node.className || node.tagName)
    }));
    assert.deepEqual(await overflow(toolbar), {page: 0, controls: []});
    await toolbar.locator("#layout-preset").selectOption("focus3");
    await toolbar.waitForFunction(() => loadedPreset === "focus3");
    await toolbar.locator("#apply-preset").click();
    await toolbar.locator("#undo-layout:enabled").waitFor();
    const arranged = await bounds();
    assert.deepEqual(arranged.map(w => [w.width, w.height]), [[1040, 900], [560, 450], [560, 450]]);
    const swapButton = toolbar.locator("#swap-cell"), picker = toolbar.locator("#swap-picker");
    const pickTab = id => picker.locator('[data-tab-id="' + id + '"]').click();
    await clickWithMovement(toolbar, swapButton);
    await picker.waitFor();
    assert.equal(await picker.locator("button:enabled").count(), 2);
    assert.equal(await picker.locator('[aria-current="true"]:disabled').count(), 1);
    assert.deepEqual(await overflow(toolbar), {page: 0, controls: []});
    assert.equal(await swapButton.getAttribute("aria-expanded"), "true");
    await swapButton.click();
    assert.equal(await picker.isVisible(), false);
    await swapButton.click();
    await picker.waitFor();
    assert.equal(await picker.locator("button:enabled:focus").count(), 1);
    await toolbar.keyboard.press("Escape");
    assert.equal(await picker.isVisible(), false);
    assert.equal(await toolbar.evaluate(() => document.activeElement.id), "swap-cell");
    await toolbar.keyboard.press("Tab");
    assert.equal(await toolbar.evaluate(() => document.activeElement.id), "undo-layout");
    await toolbar.keyboard.press("Shift+Tab");
    assert.equal(await toolbar.evaluate(() => document.activeElement.id), "swap-cell");
    await toolbar.keyboard.press("Enter");
    await pickTab(ids[1]);
    await toolbar.waitForFunction(() => !busy);
    assert.equal(await picker.isVisible(), false);
    assert.equal(await toolbar.evaluate(() => document.activeElement.id), "swap-cell");
    assert.deepEqual(await bounds(), [arranged[1], arranged[0], arranged[2]]);
    await toolbar.locator("#undo-layout").click();
    await toolbar.waitForFunction(() => !busy);
    assert.deepEqual(await bounds(), arranged);
    assert.equal(await toolbar.locator("#undo-layout").isDisabled(), true);
    await worker.evaluate(async id => {
      const update = chrome.windows.update;
      const first = (await record(id)).popup;
      chrome.windows.update = async (windowId, patch) => {
        if (windowId !== first) return update(windowId, patch);
        chrome.windows.update = update;
        throw Error("Invalid value for bounds. Bounds must be at least 50% within visible screen space.");
      };
    }, ids[0]);
    await swapButton.click();
    await pickTab(ids[1]);
    await toolbar.waitForFunction(() => !busy);
    assert.equal(await toolbar.locator("#status").textContent(), "첫 번째 창을 옮기지 못했습니다.");
    assert.equal(await toolbar.evaluate(() => document.activeElement.id), "swap-cell");
    assert.deepEqual(await bounds(), arranged);
    assert.equal(await toolbar.locator("#undo-layout").isDisabled(), true);
    console.log("PASS first swap update rejection shows Korean feedback and leaves both windows and undo history intact");
    const moveSecond = bounds => worker.evaluate(async ([id, bounds]) =>
      chrome.windows.update((await record(id)).popup, bounds), [ids[1], bounds]);
    await moveSecond({...arranged[1], left: -1000});
    const monitors = await bounds();
    assert.equal(monitors[1].left, -1000);
    await swapButton.click();
    await picker.getByText("다른 모니터").waitFor();
    await pickTab(ids[1]);
    await toolbar.waitForFunction(() => !busy);
    assert.deepEqual(await bounds(), [monitors[1], monitors[0], monitors[2]]);
    await op("undoLayout");
    await op("swapCell");
    assert.deepEqual(await bounds(), [monitors[2], monitors[1], monitors[0]]);
    await op("undoLayout");
    assert.deepEqual(await bounds(), monitors);
    await moveSecond(arranged[1]);
    console.log("PASS Chrome swap and undo skip a window on the negative-coordinate monitor");
    const portrait = await worker.evaluate(() => gridCells({left: -1000, top: -100, width: 1000, height: 1600}, {mode: "focus3"}, 3));
    assert.deepEqual(portrait, [
      {left: -1000, top: -100, width: 1000, height: 1040},
      {left: -1000, top: 940, width: 500, height: 560},
      {left: -500, top: 940, width: 500, height: 560}
    ]);
    for (const n of [1, 2, 4, 5]) {
      assert.equal(await worker.evaluate(n => gridCells({left: 0, top: 0, width: 800, height: 600}, {mode: "focus3"}, n).length, n), n);
    }
    console.log("PASS 288px toolbar fits, focus3 matches both orientations and ordinary swap undoes once");
    await op("swapCell");
    const manual = await worker.evaluate(async id => windowBounds(await chrome.windows.update((await record(id)).popup,
      {left: 51, top: 63, width: 560, height: 390})), ids[1]);
    await op("undoLayout");
    assert.deepEqual((await bounds())[1], manual);
    const beforeFailure = await bounds();
    const failed = await worker.evaluate(async ([a, b]) => {
      const update = chrome.windows.update;
      const second = (await record(b)).popup;
      chrome.windows.update = async (id, patch) => {
        if (id === second) throw Error("blocked");
        return update(id, patch);
      };
      try { return await enqueue(() => perform("swapCell", a)).catch(e => e.message); }
      finally { chrome.windows.update = update; }
    }, ids);
    assert.match(failed, /교환하지 못/);
    assert.deepEqual(await bounds(), beforeFailure);
    console.log("PASS ordinary swap failure rolls back the first window and undo skips a manual move");
    await toolbar.locator("#reselect").click();
    await toolbar.waitForFunction(() => !busy);
    assert.match(await toolbar.locator("#status").textContent(), /본영상/);
    await toolbar.locator("#bg-bypass").click();
    await toolbar.getByText("이 창 절전 복원", {exact: true}).waitFor();
    assert.equal((await op("status")).bgBypass, true);
    assert.equal((await op("toggleBgBypass")).bgBypass, false);
    console.log("PASS toolbar reselect and suspension bypass reach a real player");
    await op("tile", ids[0], "borderless");
    await op("swapCell");
    const commands = await worker.evaluate(() => nativeV2.calls);
    const apply = commands.findLast(c => c.type === "apply");
    assert.equal(apply.preset, "focus3");
    assert.equal(commands.at(-1).type, "swap");
    assert.equal(commands.at(-1).fromToken, apply.tokens[0]);
    await swapButton.click();
    await picker.locator('[data-slot="1"]').waitFor();
    assert.deepEqual(await overflow(toolbar), {page: 0, controls: []});
    assert.equal(await picker.locator(".swap-grid").first().evaluate(grid =>
      getComputedStyle(grid).gridTemplateColumns.split(" ").length), 2);
    assert.equal(await picker.locator('button[data-tab-id] span:last-child').first().evaluate(el =>
      el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === "ellipsis"), true);
    await picker.locator('[data-slot="1"]').click();
    await toolbar.waitForFunction(() => !busy);
    assert.equal(await worker.evaluate(() => nativeV2.calls.at(-1).toSlot), 1);
    await swapButton.click();
    await pickTab(ids[2]);
    await toolbar.waitForFunction(() => !busy);
    assert.equal(await worker.evaluate(() => nativeV2.calls.at(-1).toToken), apply.tokens[2]);
    await op("tile", ids[0], "borderless");
    console.log("PASS frameless picker at 288px renders clipped titles, empty cells and remote monitors and routes tokens");
    await op("restore", ids[2]);
    const pairIds = ids.slice(0, 2);
    const pair = await bounds(pairIds);
    await swapButton.click();
    await toolbar.waitForFunction(() => !busy);
    assert.equal(await picker.isVisible(), false);
    assert.deepEqual(await bounds(pairIds), pair.reverse());
    console.log("PASS a lone nonempty swap target is selected immediately");
    await op("restore", ids[1]);
    await op("tile", ids[0], "borderless");
    await toolbar.reload();
    await swapButton.click();
    await picker.locator('[data-slot="0"]').waitFor();
    assert.equal(await picker.locator("button:enabled").count(), 1);
    assert.deepEqual(await overflow(toolbar), {page: 0, controls: []});
    await picker.locator('[data-slot="0"]').click();
    await toolbar.waitForFunction(() => !busy);
    assert.equal(await worker.evaluate(() => nativeV2.calls.at(-1).toSlot), 0);
    await op("tile", ids[0], "borderless");
    console.log("PASS a lone frameless window can explicitly move into empty slot zero");
    await toolbar.close();
    await op("restore", ids[0]);
    await exerciseV2Manager(context, worker, url);
  } finally {
    await context.close();
  }
}

async function exerciseManagerRecovery(manager) {
  await manager.evaluate(async () => {
    window.savedSend = chrome.runtime.sendMessage.bind(chrome.runtime);
    window.savedRows = [...list.children];
    list.children[14].querySelector(".edit").click();
    chrome.runtime.sendMessage = async () => { throw Error("목록 조회 실패"); };
    await refreshManagement();
  });
  await manager.keyboard.press("Escape");
  assert.deepEqual(await manager.evaluate(() => [
    editing, $("#status").textContent, $("#retry-load").hidden, $("#retry-load").disabled,
    addInput.disabled, list.querySelectorAll(":enabled").length, savedRows.filter(el => el.isConnected).length
  ]), [null, "목록 조회 실패", false, false, true, 0, 500]);
  await manager.evaluate(async () => {
    chrome.runtime.sendMessage = savedSend;
    await refreshManagement();
    delete window.savedSend;
    delete window.savedRows;
  });
  assert.equal(await manager.locator("#site-list :disabled, #add-input:disabled").count(), 0);
  console.log("PASS E07 Escape after a failed read keeps the replacement row disabled and preserves retry and 500 neighbors");

  assert.deepEqual(await manager.evaluate(async () => {
    const original = chrome.runtime.sendMessage, request = chrome.permissions.request;
    const saved = site, rows = [...list.children];
    const sites = saved.sites.map((entry, i) => i === 12 ? {...entry, enabled: !entry.enabled} : entry);
    let release, signal, reads = 0, sync = false;
    const started = new Promise(resolve => { signal = resolve; });
    const waiting = new Promise(resolve => { release = resolve; });
    try {
      chrome.runtime.sendMessage = async () => {
        if (++reads === 1) { signal(); await waiting; return saved; }
        return {...saved, sites};
      };
      chrome.permissions.request = async () => { sync = true; return false; };
      const pending = refreshManagement();
      await started;
      const cancelled = changeSite({action: "addSite", origin: "https://denied.test/*"});
      const immediate = sync;
      await cancelled;
      release();
      await pending;
      return [reads, immediate, list.children[12].querySelector("input").checked === sites[12].enabled,
        rows.filter(row => row.isConnected).length, $("#status").textContent];
    } finally {
      release();
      chrome.runtime.sendMessage = original;
      chrome.permissions.request = request;
      showSite(saved, true);
    }
  }), [2, true, true, 500, "사이트 등록을 취소했습니다."]);
  console.log("PASS E08 permission denial replays an invalidated management read once and keeps the synchronous gesture");

  assert.deepEqual(await manager.evaluate(() => {
    const saved = site, origin = site.sites[14].origin;
    editRow(origin);
    const input = list.querySelector('input[type="text"]');
    input.value = "my-draft.test";
    const missing = {...saved, sites: saved.sites.filter(entry => entry.origin !== origin)};
    showSite(missing, true);
    const warned = $("#status").textContent.includes("다른 곳에서 등록을 해제");
    showSite(saved, true);
    const cleared = $("#status").textContent;
    showSite(missing, true);
    $("#status").textContent = "다른 오류";
    showSite(saved, true);
    const result = [warned, cleared, $("#status").textContent, input.isConnected, input.value,
      input.closest("li") === list.children[14]];
    editRow(null);
    return result;
  }), [true, "", "다른 오류", true, "my-draft.test", true]);
  console.log("PASS E09 re-registering the edited address clears only the deletion warning and preserves the draft");

  assert.deepEqual(await manager.evaluate(async () => {
    const randomUUID = crypto.randomUUID, request = chrome.permissions.request;
    const session = chrome.storage.session, set = session.set, remove = session.remove;
    const post = grantChannel.postMessage, results = [];
    let requests = 0;
    try {
      chrome.permissions.request = async () => { requests++; return false; };
      const fail = () => { throw Error("테스트 예외"); };
      for (const stage of ["token", "storage", "channel"]) {
        crypto.randomUUID = stage === "token" ? fail : randomUUID;
        session.set = async () => {};
        session.remove = stage === "storage" ? fail : async () => {};
        grantChannel.postMessage = message => { if (stage === "channel" && message.type === "grantEnd") fail(); };
        await changeSite({action: "addSite", origin: "https://test.invalid/*"});
        results.push(!busy && !requesting && !addInput.disabled && !list.querySelector(":disabled"));
      }
      return [...results, requests];
    } finally {
      crypto.randomUUID = randomUUID;
      session.set = set;
      session.remove = remove;
      grantChannel.postMessage = post;
      chrome.permissions.request = request;
    }
  }), [true, true, true, 2]);
  console.log("PASS H01 token setup, session cleanup and grant channel exceptions always release the site controls");

  assert.deepEqual(await manager.evaluate(async () => {
    const storage = chrome.storage.session, set = storage.set, send = chrome.runtime.sendMessage;
    const post = grantChannel.postMessage, request = chrome.permissions.request, calls = [];
    let synchronous = true;
    try {
      storage.set = async () => { throw Error("session unavailable"); };
      grantChannel.postMessage = () => {};
      chrome.permissions.request = async () => { calls.push(synchronous); return true; };
      chrome.runtime.sendMessage = async msg => {
        calls.push([msg.action, msg.newlyGranted]);
        if (msg.action === "addSite") throw Error("lost reply");
        return {ok: true};
      };
      const writing = changeSite({action: "addSite", origin: "https://test.invalid/*", newlyGranted: true});
      synchronous = false;
      await writing;
      return calls;
    } finally {
      storage.set = set;
      grantChannel.postMessage = post;
      chrome.permissions.request = request;
      chrome.runtime.sendMessage = send;
    }
  }), [true, ["addSite", false], ["grantFailed", false]]);
  console.log("PASS X01 팝업 세션 쓰기 실패 시 동기 승인 요청을 유지하고 최초 등록과 재시도 모두 롤백을 금지한다");

  assert.deepEqual(await manager.evaluate(async () => {
    const manifest = chrome.runtime.getManifest, send = chrome.runtime.sendMessage, versions = [];
    try {
      chrome.runtime.sendMessage = async () => ({installed: true, version: "1.2.3"});
      for (const read of [undefined, () => ({}), () => { throw Error("no context"); }]) {
        chrome.runtime.getManifest = read;
        await checkHelper();
        versions.push($("#helper-version").textContent);
      }
      return versions;
    } finally {
      chrome.runtime.getManifest = manifest;
      chrome.runtime.sendMessage = send;
      await checkHelper();
    }
  }), Array(3).fill("v1.2.3 / 확인 불가"));
  console.log("PASS missing or unreadable manifest shows an unknown recommended version without changing the installed version");
}

async function exerciseV2Manager(context, worker, url) {
  await worker.evaluate(async () => {
    const saved = Array.from({length: 500}, (_, i) => "https://s" + String(i).padStart(3, "0") + ".test/*");
    await saveSites(new Set(saved));
  });
  const manager = await context.newPage();
  await manager.addInitScript(() => {
    const read = chrome.storage.local.get.bind(chrome.storage.local);
    chrome.storage.local.get = async keys => {
      const value = await read(keys);
      if (keys?.["suspend-background"] === true) await new Promise(resolve => { window.releaseSettings = resolve; });
      return value;
    };
  });
  await manager.goto(url + "?view=manage");
  await manager.locator("#add-input:enabled").waitFor();
  await manager.waitForFunction(() => !!window.releaseSettings);
  await worker.evaluate(() => chrome.storage.local.set({"suspend-background": false, "layout-preset": "horizontal"}));
  await manager.waitForFunction(() => loadedPreset === "horizontal");
  await manager.evaluate(() => releaseSettings());
  await manager.locator("#suspend-background:enabled").waitFor();
  assert.equal(await manager.locator("#suspend-background").isChecked(), false);
  assert.equal(await manager.locator("#default-preset").inputValue(), "horizontal");
  assert.equal(await manager.evaluate(async () => {
    await chrome.runtime.sendMessage({action: "openManage"});
    return (await chrome.tabs.query({})).filter(t => t.url?.startsWith(chrome.runtime.getURL("popup.html"))).length;
  }), 1);
  assert.match(await manager.locator("#helper-status").textContent(), /연결됨/);
  await manager.locator("#recover-windows").click();
  await manager.locator("#recovery-status").filter({hasText: "복구 2개"}).waitFor();
  assert.equal(await manager.locator("#bandwidth").count(), 0);
  for (const width of [288, 320, 400, 520, 521, 680, 800]) {
    await manager.setViewportSize({width, height: 600});
    assert.deepEqual(await manager.evaluate(() => [document.documentElement.scrollWidth - innerWidth,
      ...["#manage", "#helper", "#site-list"].map(s => {
        const el = document.querySelector(s);
        return el.scrollWidth - el.clientWidth;
      })]), [0, 0, 0, 0], String(width));
  }
  console.log("PASS UI-03/05 manager alias, raced settings, diagnostics, no bandwidth panel and 288–800px overflow");
  await manager.setViewportSize({width: 400, height: 480});
  await manager.locator("#add-input").fill("chrome://settings");
  await manager.keyboard.press("Enter");
  for (let i = 0; i < 16; i++) {
    await manager.keyboard.press("Tab");
    assert.equal(await manager.evaluate(() => {
      const focus = document.activeElement, rect = focus.getBoundingClientRect();
      return rect.bottom <= document.querySelector("#status").getBoundingClientRect().top &&
        document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === focus;
    }), true, "focus step " + i);
  }
  const reused = await manager.evaluate(() => {
    const rows = [...list.children];
    rows[14].querySelector(".edit").click();
    const before = rows.filter(r => r.isConnected).length;
    list.querySelector(".cancel").click();
    return [rows.length, before, rows.filter(r => r.isConnected).length];
  });
  assert.deepEqual(reused, [501, 500, 500]);
  assert.deepEqual(await manager.evaluate(() => {
    const saved = site;
    const rows = [...list.children];
    const sites = saved.sites.map((s, i) => i === 12 ? {...s, enabled: !s.enabled} : s);
    showSite({...saved, sites}, true);
    const reused = rows.filter(row => row.isConnected).length;
    const changed = list.children[12].querySelector("input").checked === sites[12].enabled;
    showSite(saved, true);
    return [reused, changed];
  }), [500, true]);
  console.log("PASS one site state change preserves all 500 unaffected rows");
  for (const key of ["Enter", "click"]) {
    const row = manager.locator("#site-list li").nth(14);
    await row.locator(".edit").click();
    const input = row.locator("input");
    const value = "https://s014" + key.toLowerCase() + ".test";
    await input.fill(value);
    if (key === "Enter") await input.press("Enter");
    else await row.locator(".save").click();
    await manager.waitForFunction(value => document.activeElement.getAttribute("aria-label") === value + " 수정", value);
  }
  console.log("PASS UI-01/02 OPT-05 status never covers focus, edit reuses 500 neighbors and restores keyboard focus");
  assert.deepEqual(await manager.evaluate(async () => {
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    let reads = 0, active = 0, peak = 0;
    chrome.runtime.sendMessage = async msg => {
      if (msg.action !== "siteStatus") return original(msg);
      reads++;
      peak = Math.max(++active, peak);
      try { return await original(msg); }
      finally { active--; }
    };
    await Promise.all([refreshManagement(), refreshManagement(), refreshManagement()]);
    return [reads, peak];
  }), [1, 1]);
  await exerciseManagerRecovery(manager);
  await manager.evaluate(async () => {
    chrome.runtime.sendMessage = async () => { throw Error("Could not establish connection. Receiving end does not exist."); };
    await refreshManagement();
  });
  assert.match(await manager.locator("#status").textContent(), /연결할 수 없/);
  assert.equal(await manager.locator("#retry-load").isVisible(), true);
  assert.match(await manager.evaluate(() => describeError(Error("The message port closed before a response was received."))), /결과를 확인/);
  console.log("PASS UI-04 OPT-04 local messaging errors are actionable and concurrent management reads coalesce");
}

async function run() {
  await exerciseV2Worker();
  await exerciseV2Chrome();
  for (const test of [earlyGrant, grantGeneration, promptWindows]) await withWorkerFixture(test, {popup: false});
  for (const test of [coldReplacement, failedFit, pendingNative, failedNativeRestore, nativeStateChanges]) await withWorkerFixture(test);
  await exerciseHelperCache();
  await exerciseNative();
  await exerciseDisplay();
  await exercisePermissions();
  await exerciseSiteSync();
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
    const {id, worker} = await require("./player.cjs")(context, ["www.youtube.com"]);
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
    await exerciseInactiveTools(worker, pages[4], ids[4]);
    const times = await Promise.all(testIndices.map(i => pages[i].evaluate(() => performance.timeOrigin)));
    await manager.locator("extensions-item").filter({hasText: "프레임온"}).locator("#dev-reload-button").click();
    for (const [index, time] of times.entries()) {
      const page = pages[testIndices[index]];
      await page.waitForFunction(old => performance.timeOrigin !== old, time);
      await page.locator("#movie_player:popover-open").waitFor();
    }
    await pages[0].keyboard.press("Escape");
    const hint = pages[4].locator("body > div[popover]:not(#movie_player)");
    const open = () => hint.evaluate(el => el.matches(":popover-open"));
    const opacity = () => hint.evaluate(el => getComputedStyle(el).opacity);
    await pages[4].mouse.move(100, 180);
    assert.equal(await opacity(), "0");
    assert.equal(await open(), false);
    await pages[4].mouse.move(100, 15);
    assert.equal(await opacity(), "1");
    assert.equal(await open(), true);
    assert.equal(await hint.evaluate(el => getComputedStyle(el).pointerEvents), "none");
    await pages[4].mouse.move(100, 180);
    assert.equal(await opacity(), "0");
    assert.equal(await open(), false);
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

run().then(() => {
  console.log("DONE tests/windows.cjs");
}).catch(error => { console.error(error); process.exitCode = 1; });
