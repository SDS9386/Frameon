// Run with Node and Playwright. The unpacked extension uses a fresh Chrome profile.
const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require(process.env.PLAYWRIGHT_PATH || "playwright");

const article = (id, videoId, width = 320) =>
  `<article id="${id}" class="html5-video-player" data-video-id="${videoId}">
    <video width="${width}" height="160"></video>
    <button class="ytp-fullscreen-button" onclick="this.parentElement.requestFullscreen()">Full</button>
  </article>`;
const markup = article("large", "video-a", 480) + '<section id="slot">' + article("small", "video-b", 200) + "</section>";

// Grant only fixture hosts in a disposable copy. Exercise the production
// dynamic registration path before navigating, including document_start.
async function loadPlatforms(context, hosts) {
  const fs = require("node:fs");
  const source = path.resolve(__dirname, "..");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "frameon-platforms-"));
  context.once("close", () => fs.rmSync(dir, {recursive: true, force: true}));
  fs.cpSync(source, dir, {recursive: true, filter: file => !["tests", ".git"].includes(path.basename(file))});
  const manifest = require(path.join(source, "manifest.json"));
  assert.ok(!("content_scripts" in manifest) && !("host_permissions" in manifest));
  const origins = hosts.map(host => "https://" + host + "/*");
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({...manifest, host_permissions: origins}));
  const browser = await context.browser().newBrowserCDPSession();
  const {id} = await browser.send("Extensions.loadUnpacked", {path: dir});
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  await worker.evaluate(origins => enqueue(async () => {
    for (const origin of origins) await manageSite({action: "addSite", fromManage: true, origin});
  }), origins);
  return {id, worker};
}
module.exports = loadPlatforms;

// Keep the additional regressions independent of run()'s long-lived page,
// counters and CDP session. Each scenario owns its page and injected hooks.
async function exerciseSessionEdges() {
  const context = await chromium.launchPersistentContext("", {
    channel: "chrome", headless: true, ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--autoplay-policy=no-user-gesture-required"]
  });
  try {
    context.setDefaultTimeout(5000);
    const {worker} = await loadPlatforms(context, ["custom.example", "www.youtube.com"]);
    for (const scenario of [backgroundRoundTrip, shadowBackground, backgroundNavigation, measureBackground,
      shorthandCache, visibilityAndCopies, layoutRoundTrip, audioCandidate, pendingChat, narrowBar]) {
      const page = await context.newPage();
      try {
        const watch = scenario === pendingChat || scenario === backgroundNavigation;
        const url = watch ? "https://www.youtube.com/watch?v=A" : "https://custom.example/" + scenario.name;
        const article = '<article class="video-js" id="movie_player"><section><video controls width="400" height="220"></video></section></article>';
        await page.route("**/*", r => r.fulfill({contentType: "text/html", body:
          '<!doctype html><meta charset="utf-8"><body><ytd-watch-flexy video-id="A">' + article +
          '</ytd-watch-flexy><aside><span></span></aside>'}));
        await page.goto(url);
        const id = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, url);
        const toggle = () => worker.evaluate(id => enqueue(() => perform("toggle", id)), id);
        const suspend = enabled => worker.evaluate(({id, enabled}) =>
          player(id, "config", undefined, undefined, undefined, undefined, undefined, undefined, undefined, enabled),
          {id, enabled});
        await scenario({page, id, worker, toggle, suspend});
      } finally {
        await page.close();
      }
    }
  } finally {
    await context.close();
  }
}
async function backgroundRoundTrip({page, toggle, suspend}) {
  const original = "color: teal; margin-inline-start: 1px; margin: var(--gap, 4px); content-visibility:auto !important; padding: 9px";
  await page.evaluate(raw => {
    document.querySelector("aside").setAttribute("style", raw);
    document.querySelector("article").insertAdjacentHTML("afterend", '<nav>recommendations</nav>');
    document.body.insertAdjacentHTML("beforeend", '<audio></audio><iframe></iframe><video></video>' +
      '<script></script><style></style><link><meta><title>Test</title><template></template><div class="video-js"></div>');
  }, original);
  const raw = () => page.evaluate(() => ["aside", "nav"].map(s => document.querySelector(s).getAttribute("style")));
  const check = () => page.evaluate(() => {
    const protectedNodes = document.querySelectorAll("body, ytd-watch-flexy, article, article *, body > div[popover]," +
      "body > audio, body > iframe, body > video, body > script, body > style, body > link, body > meta," +
      "body > title, body > template, body > .video-js");
    return document.querySelector("body > div[popover]") &&
      [...protectedNodes].every(el => getComputedStyle(el).contentVisibility === "visible") &&
      ["aside", "nav"].every(s => {
        const el = document.querySelector(s);
        return el.style.contentVisibility === "hidden" && el.style.getPropertyPriority("content-visibility") === "important";
      });
  });
  await toggle();
  assert.ok(await check());
  await page.evaluate(() => {
    globalThis.latePanel = document.body.appendChild(document.createElement("footer"));
  });
  assert.equal(await page.evaluate(() => latePanel.style.contentVisibility), "hidden");
  await page.evaluate(() => latePanel.remove());
  assert.equal(await page.evaluate(() => latePanel.getAttribute("style")), null);
  await suspend(false);
  assert.deepEqual(await raw(), [original, null]);
  await suspend(true);
  assert.ok(await check());
  // Keep later site edits, even when the site replaces the entire inline
  // style and a new sibling causes the suspension to be reapplied.
  await page.evaluate(() => {
    const nav = document.querySelector("nav");
    nav.setAttribute("style", "color: blue; content-visibility: auto;");
    document.body.appendChild(document.createElement("aside"));
  });
  assert.ok(await check());
  await toggle();
  assert.deepEqual(await raw(), [original, "color: blue; content-visibility: auto;"]);
  assert.equal(await page.locator("aside").last().getAttribute("style"), null);
  assert.ok(await page.locator("aside, nav").evaluateAll(nodes =>
    nodes.every(el => !el.getAttributeNames().some(name => name.startsWith("data-broadcast-layout-")))));
  console.log("PASS background siblings suspend with important, protect media and restore original declarations and absent style");
}

async function shadowBackground({page, toggle}) {
  await page.evaluate(() => {
    document.body.innerHTML = '<main><iframe></iframe><aside></aside></main><nav></nav>';
    const doc = document.querySelector("iframe").contentDocument;
    doc.body.innerHTML = "<x-player></x-player><footer></footer>";
    doc.querySelector("x-player").attachShadow({mode: "open"}).innerHTML =
      '<section class="video-js"><video controls></video></section><aside></aside>';
  });
  const state = () => page.evaluate(() => {
    const frame = document.querySelector("iframe");
    const doc = frame.contentDocument;
    const host = doc.querySelector("x-player");
    const shadow = host.shadowRoot;
    return [document.querySelector("nav"), document.querySelector("aside"), doc.querySelector("footer"),
      shadow.querySelector("aside"), frame, host, shadow.querySelector("section")].map(el => el.style.contentVisibility);
  });
  await toggle();
  assert.deepEqual(await state(), ["hidden", "hidden", "hidden", "hidden", "", "", ""]);
  await toggle();
  assert.deepEqual(await state(), ["", "", "", "", "", "", ""]);
  console.log("PASS background suspension crosses an open shadow and enclosing frame without hiding their hosts");
}

async function backgroundNavigation({page, toggle}) {
  const original = "margin-left: 8px; margin: 3px; color: red";
  await page.evaluate(style => {
    document.querySelector("aside").setAttribute("style", style);
    document.body.insertAdjacentHTML("beforeend", '<div id="preload" class="html5-video-player"></div>' +
      '<ytd-reel-video-renderer></ytd-reel-video-renderer><footer style="content-visibility:hidden"></footer>');
  }, original);
  await toggle();
  assert.equal(await page.locator("aside").evaluate(el => el.style.contentVisibility), "hidden");
  assert.equal(await page.locator("#preload").getAttribute("style"), null);
  assert.equal(await page.locator("ytd-reel-video-renderer").getAttribute("style"), null);
  await page.evaluate(() => history.pushState({}, "", "/watch?v=B"));
  await page.waitForFunction(style => document.querySelector("aside").getAttribute("style") === style, original);
  await page.evaluate(() => {
    const markup = '<article class="html5-video-player"><video data-video-id="B" width="400" height="220"></video></article>';
    document.querySelector("footer").innerHTML = markup.replace('width="400"', 'width="900"');
    document.querySelector("aside").innerHTML = '<section id="slot">' + markup + '</section>';
  });
  await page.locator("aside article:popover-open").waitFor();
  assert.equal(await page.locator("footer article:popover-open").count(), 0);
  // Move the same container inside an occluded sibling and replace its player
  // before the next scan. The new player still occupies the same container slot.
  await page.evaluate(() => document.body.appendChild(document.createElement("nav")));
  assert.equal(await page.locator("nav").evaluate(el => el.style.contentVisibility), "hidden");
  await page.evaluate(() => {
    const slot = document.querySelector("#slot");
    document.querySelector("nav").append(slot);
    const next = slot.firstElementChild.cloneNode(true);
    next.id = "replacement";
    slot.firstElementChild.replaceWith(next);
  });
  await page.locator("nav #replacement:popover-open").waitFor();
  assert.equal(await page.locator("nav").getAttribute("style"), null);
  assert.equal(await page.locator("aside").evaluate(el => el.style.contentVisibility), "hidden");
  await page.locator("#replacement").evaluate(el => { el.style.visibility = "hidden"; });
  await page.locator("#replacement:popover-open").waitFor({state: "detached"});
  assert.equal(await page.locator("aside").getAttribute("style"), original);
  assert.equal(await page.locator("footer").getAttribute("style"), "content-visibility:hidden");
  await toggle();
  console.log("PASS pending navigation and replacement scans reveal occluded candidates but respect site-hidden subtrees");
}

async function measureBackground({page, toggle, suspend}) {
  // A deterministic chat workload with composited cards. No JS timer or
  // polling in the measured page. Only the extension setting changes.
  await page.addStyleTag({content: `
    @keyframes expand { from { width:55px } to { width:188px } }
    aside { width:800px; height:500px; display:grid; grid-template-columns:repeat(4,190px); position:fixed; inset:0 }
    aside div { height:38px; will-change:transform; background:blue; animation:expand .6s infinite alternate }
  `});
  await page.locator("aside").evaluate(el => { el.innerHTML = "<div>chat</div>".repeat(40); });
  await toggle();
  await page.bringToFront();
  const cdp = await page.context().newCDPSession(page);
  try {
    let layerCount;
    cdp.on("LayerTree.layerTreeDidChange", ({layers}) => { if (layers) layerCount = layers.length; });
    await cdp.send("LayerTree.enable");
    await cdp.send("Performance.enable");
    const counters = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics
      .map(({name, value}) => [name, value]));
    const sample = async enabled => {
      await suspend(enabled);
      await page.waitForTimeout(350);
      const before = await counters();
      await page.waitForTimeout(2000);
      const after = await counters();
      return {layers: layerCount, layout: after.LayoutCount - before.LayoutCount,
        recalc: after.RecalcStyleCount - before.RecalcStyleCount,
        layoutMs: Math.round((after.LayoutDuration - before.LayoutDuration) * 1000),
        recalcMs: Math.round((after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000)};
    };
    const off = await sample(false), on = await sample(true);
    console.log("CDP background 2000ms", JSON.stringify({off, on}));
    assert.ok(on.layers > 0 && on.layers < off.layers);
    assert.ok(on.layout < off.layout && on.recalc < off.recalc);
    console.log("PASS Chrome reports fewer composited layers, layouts and style recalculations behind the video");
  } finally {
    await cdp.detach();
    await toggle();
  }
}

async function shorthandCache({page, id, worker, toggle}) {
  await toggle();
  const count = await worker.evaluate(async tabId => (await chrome.scripting.executeScript({target: {tabId}, func: async () => {
    const create = document.createElement;
    let divs = 0;
    document.createElement = function(name, ...args) {
      if (name === "div") divs++;
      return create.call(this, name, ...args);
    };
    try {
      const el = document.querySelector("article");
      for (let i = 1; i <= 3; i++) {
        el.style.padding = "var(--gap, " + i + "px)";
        const end = performance.now() + 3000;
        while (el.style.padding !== "0px" && performance.now() < end) await new Promise(r => setTimeout(r, 25));
        if (el.style.padding !== "0px") throw Error("padding was not repaired");
      }
      return divs;
    } finally {
      delete document.createElement;
    }
  }}))[0].result, id);
  assert.equal(count, 1);
  await toggle();
  assert.equal(await page.locator("article").evaluate(el => el.style.padding), "var(--gap, 3px)");
  console.log("PASS shorthand cache expands three live padding changes with just one temporary element");
}
async function visibilityAndCopies({page, toggle}) {
  const player = page.locator("article:popover-open");
  await page.addStyleTag({content: 'article[data-mode="gone"]{visibility:hidden}'});
  await toggle();
  await player.waitFor();
  await player.evaluate(el => {
    const host = document.createElement("x-outer");
    const inner = document.createElement("x-inner");
    inner.attachShadow({mode: "open"}).append(el.cloneNode(true));
    host.attachShadow({mode: "open"}).append(inner);
    document.querySelector("aside").append(host);
  });
  const clean = () => page.locator("aside article").evaluate(el => !el.popover &&
    !el.style.width && !el.getAttributeNames().some(name => name.startsWith("data-broadcast-layout-")));
  assert.ok(await clean());
  await player.evaluate(el => { el.dataset.mode = "gone"; });
  await player.waitFor({state: "detached"});
  await page.locator("body > ytd-watch-flexy > article").evaluate(el => { delete el.dataset.mode; });
  await player.waitFor();
  await page.evaluate(() => {
    const style = document.createElement("style");
    style.id = "visibility-test";
    style.textContent = "article{visibility:hidden}";
    document.head.append(style);
  });
  await player.waitFor({state: "detached"});
  await page.locator("#visibility-test").evaluate(el => { el.firstChild.data = "article{visibility:visible}"; });
  await player.waitFor();
  await page.evaluate(() => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.id = "test-sheet";
    link.href = "data:text/css,article%7Bvisibility%3Ahidden!important%7D";
    document.head.append(link);
  });
  await player.waitFor({state: "detached"});
  await page.locator("#test-sheet").evaluate(el => el.remove());
  await player.waitFor();
  await toggle();
  assert.ok(await clean());
  console.log("PASS D-EXT-05 custom visibility and live style, text and link changes release and reselect");
  console.log("PASS D-EXT-06 external nested open shadows shed cloned styles before and after restore");
}
async function layoutRoundTrip({page, toggle}) {
  await page.evaluate(() => {
    const a = document.querySelector("article");
    a.setAttribute("style", "margin:var(--gap,9px);margin-left:20px;padding:env(safe-area-inset-top,12px) 3px;" +
      "background:var(--surface,red);background-position-x:30px;scale:.6;translate:40px;rotate:5deg");
    a.querySelector("section").style.cssText = "position:absolute;top:25%;left:30%;transform:scale(.6)";
    a.querySelector("video").style.cssText = "margin:4px;margin-inline-start:39px;scale:.8";
  });
  const values = () => page.evaluate(() => {
    const a = getComputedStyle(document.querySelector("article"));
    const v = getComputedStyle(document.querySelector("video"));
    return [a.marginLeft, a.marginRight, a.paddingRight, a.backgroundColor, a.scale, v.marginLeft, v.scale];
  });
  const before = await values();
  await toggle();
  assert.ok(await page.locator("video").evaluate(el => {
    const r = el.getBoundingClientRect();
    return !r.x && !r.y && r.width === innerWidth && r.height === innerHeight &&
      el.style.getPropertyPriority("width") === "important";
  }));
  await page.locator("article").evaluate(el => {
    el.style.setProperty("color", "blue", "important");
    el.style.width = "222px";
  });
  await page.waitForFunction(() => document.querySelector("article").style.width === "100%");
  await toggle();
  assert.deepEqual(await values(), before);
  assert.deepEqual(await page.locator("article").evaluate(el => [el.style.width, el.style.color,
    el.style.getPropertyPriority("color"), el.querySelector("section").style.left]), ["222px", "blue", "important", "30%"]);
  await page.locator("article").evaluate(el => el.style.setProperty("--gap", "15px"));
  assert.equal((await values())[1], "15px");
  console.log("PASS D-EXT-07 mixed shorthands and logical order survive repair and later site edits");
  console.log("PASS D-EXT-08 individual transforms and inner wrapper offsets fill and restore");
}
async function audioCandidate({page, toggle}) {
  await page.evaluate(async () => {
    const audio = document.createElement("video");
    audio.controls = audio.muted = true;
    document.body.prepend(audio);
    const ctx = new AudioContext(), dest = ctx.createMediaStreamDestination(), oscillator = ctx.createOscillator();
    oscillator.connect(dest);
    oscillator.start();
    audio.srcObject = dest.stream;
    await audio.play();
    const video = document.querySelector("article video");
    const canvas = document.createElement("canvas");
    canvas.getContext("2d").fillRect(0, 0, 5, 5);
    video.srcObject = canvas.captureStream(5);
    video.muted = true;
    await video.play();
    video.pause();
  });
  await toggle();
  assert.equal(await page.locator("article:popover-open").count(), 1);
  await toggle();
  console.log("PASS D-EXT-09 a playing audio-only stream ranks below paused video");
}
async function pendingChat({page, id, worker, toggle}) {
  await worker.evaluate(tabId => chrome.scripting.executeScript({target: {tabId}, func: () => {
    const query = Document.prototype.querySelectorAll, observe = MutationObserver.prototype.observe;
    globalThis.audit = {scans: 0};
    Document.prototype.querySelectorAll = function(selector) {
      if (selector === "*") audit.scans++;
      return query.call(this, selector);
    };
    MutationObserver.prototype.observe = function(target, options) {
      if (target === document) audit.broad = !!options.attributes;
      return observe.call(this, target, options);
    };
  }}), id);
  const read = () => worker.evaluate(async tabId => (await chrome.scripting.executeScript({
    target: {tabId}, func: () => ({...audit})
  }))[0].result, id);
  await toggle();
  const chatVisibility = () => page.locator("aside").evaluate(el => el.style.contentVisibility);
  assert.equal(await chatVisibility(), "hidden");
  await page.evaluate(() => history.pushState({}, "", "/watch?v=B"));
  await page.waitForTimeout(300);
  const before = await read();
  assert.equal(before.broad, true);
  assert.equal(await chatVisibility(), "");
  for (const name of ["data-content-id", "data-video-id", "video-id", "is-active"]) {
    await page.locator("aside span").evaluate((el, name) => el.setAttribute(name, "chat"), name);
    await page.waitForTimeout(160);
  }
  assert.equal((await read()).scans, before.scans);
  await page.waitForTimeout(7500);
  assert.deepEqual(await read(), {scans: before.scans, broad: false});
  assert.equal(await chatVisibility(), "hidden");
  await toggle();
  console.log("PASS D-EXT-10 chat identifiers do not scan and the navigation deadline narrows observation");
}
async function narrowBar({page, id, worker, toggle}) {
  await toggle();
  const layout = () => worker.evaluate(async tabId => (await chrome.scripting.executeScript({target: {tabId}, func: () => {
    const root = chrome.dom.openOrClosedShadowRoot(document.querySelector("body > div[popover]"));
    const tile = root.querySelector('[data-action="tile"]');
    const hit = Array.from(root.querySelectorAll("button"), button => {
      const r = button.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight &&
        root.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === button;
    });
    const bar = root.querySelector("[role=group]");
    return {hit, text: tile.innerText, active: tile.dataset.active === "true", aria: tile.getAttribute("aria-label"),
      fits: bar.scrollWidth <= bar.clientWidth && tile.scrollWidth <= tile.clientWidth,
      line: [...bar.children].every(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.top < tile.getBoundingClientRect().bottom &&
          rect.bottom > tile.getBoundingClientRect().top;
      })};
  }}))[0].result, id);
  for (const [helper, active, text] of [[true, true, "프레임리스 해제"], [true, false, "프레임리스"], [false, false, "4분할"]]) {
    await worker.evaluate(({id, active, helper}) =>
      player(id, "config", undefined, undefined, false, true, undefined, active, helper), {id, active, helper});
    for (const width of [260, 250, 195, 133]) {
      await page.setViewportSize({width, height: 260});
      for (const direction of ["rtl", "ltr"]) {
        await page.evaluate(value => { document.documentElement.dir = value; }, direction);
        await page.mouse.move(20, 10);
        const result = await layout();
        assert.deepEqual(result.hit, [true, true, true, true]);
        assert.equal(result.active, active);
        assert.equal(result.text, active && width < 260 ? "해제" : text);
        assert.equal(result.aria, active ? "프레임리스 해제" : null);
        assert.ok(result.fits, width + " " + direction + " " + text);
        if (width >= 260) assert.equal(result.line, true);
      }
    }
  }
  await toggle();
  console.log("PASS D-EXT-15 all controls remain clickable at narrow LTR and RTL widths");
  console.log("PASS helper labels fit at 260px and collapse only the active release text on narrower bars");
}

async function run() {
  await exerciseSessionEdges();
  const context = await chromium.launchPersistentContext("", {
    channel: "chrome", headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    // Headless hardware encoders can emit a WebM header without any VP8 frames.
    args: ["--enable-unsafe-extension-debugging", "--disable-accelerated-video-encode"]
  });
  try {
    const {id, worker} = await loadPlatforms(context, [
      "www.youtube.com", "chzzk.naver.com", "vod.sooplive.com", "play.sooplive.com",
      "m.youtube.com", "www.twitch.tv", "custom.example"
    ]);
    const page = await context.newPage();
    const devtools = await context.newCDPSession(page);
    const worlds = new Map();
    devtools.on("Runtime.executionContextCreated", ({context}) => worlds.set(context.id, context));
    devtools.on("Runtime.executionContextDestroyed", ({executionContextId}) => worlds.delete(executionContextId));
    devtools.on("Runtime.executionContextsCleared", () => worlds.clear());
    await devtools.send("Runtime.enable");
    await context.route("https://www.youtube.com/**", route => {
      const url = new URL(route.request().url());
      let body = markup + '<aside id="chat">' + "<span></span>".repeat(4000) + "</aside>";
      if (url.searchParams.has("frames")) body = '<iframe src="/embed/outer"></iframe>';
      if (url.pathname === "/embed/outer") body = '<iframe src="/embed/inner"></iframe>';
      if (url.pathname === "/embed/inner") body = article("inside", "video-frame");
      return route.fulfill({contentType: "text/html", body});
    });

    await page.goto("https://www.youtube.com/watch?frames");
    const framePlayer = page.frameLocator("iframe").frameLocator("iframe").locator("article");
    await framePlayer.waitFor();
    const tab = await worker.evaluate(async () => (await chrome.tabs.query({active: true, lastFocusedWindow: true}))[0]);
    await worker.evaluate(id => perform("toggle", id), tab.id);
    await framePlayer.waitFor();
    const inner = page.frames().find(frame => frame.url().endsWith("/embed/inner"));
    await Promise.all([inner.waitForNavigation(), inner.evaluate(() => location.reload())]);
    await framePlayer.evaluate(el => { el.dataset.afterReload = "true"; });
    await page.frameLocator("iframe").frameLocator("iframe").locator("article:popover-open").waitFor({timeout: 3000});
    await framePlayer.locator("button").focus();
    await page.keyboard.press("Escape");
    await page.locator("body > div[popover]").waitFor({state: "detached", timeout: 5000});
    const restored = await worker.evaluate(id => chrome.tabs.get(id), tab.id);
    assert.equal(restored.windowId, tab.windowId);
    assert.equal(restored.index, tab.index);
    console.log("PASS nested same-origin iframe reload and Escape restore original tab");

    await page.goto("https://www.youtube.com/watch?v=multi");
    await page.locator("#small button").click();
    await page.waitForFunction(() => document.fullscreenElement?.id === "small");
    assert.equal(await page.locator(":popover-open").count(), 0);
    await page.evaluate(() => document.exitFullscreen());
    const toggle = () => worker.evaluate(id => perform("toggle", id), tab.id);
    const exitPopup = async () => {
      await page.keyboard.press("Escape");
      await page.locator("body > div[popover]").waitFor({state: "detached"});
    };
    // Make the fixture target the preferred visible player for the popup shortcut.
    await page.locator("#large video").evaluate(el => { el.width = 100; });
    await toggle();
    await page.locator("#small button").click();
    await page.locator("body > div[popover]").waitFor({state: "detached"});
    await page.locator("#small button").click();
    await page.waitForFunction(() => document.fullscreenElement?.id === "small");
    await page.evaluate(() => document.exitFullscreen());
    console.log("PASS native fullscreen in normal and restored tabs");
    await toggle();
    await page.locator("#small:popover-open").waitFor();
    const world = [...worlds.values()].find(w => w.origin === "chrome-extension://" + id || w.name === id);
    assert.ok(world, "extension isolated world");
    const evaluate = async expression => {
      const result = await devtools.send("Runtime.evaluate", {contextId: world.id, expression, returnByValue: true, awaitPromise: true});
      assert.ok(!result.exceptionDetails);
      return result.result.value;
    };
    await evaluate(`globalThis.fullScans = 0;
      globalThis.metricReads = 0;
      globalThis.stampQueries = 0;
      const widthGetter = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, "videoWidth");
      Object.defineProperty(HTMLVideoElement.prototype, "videoWidth", {...widthGetter, get() {
        globalThis.metricReads++;
        return widthGetter.get.call(this);
      }});
      for (const prototype of [Document.prototype, Element.prototype, DocumentFragment.prototype]) {
        const original = prototype.querySelectorAll;
        prototype.querySelectorAll = function(selector) {
          if (selector === "*") globalThis.fullScans++;
          if (selector.startsWith("[data-broadcast-layout-")) globalThis.stampQueries++;
          return original.call(this, selector);
        };
      }`);
    const mark = token => worker.evaluate(({id, token}) =>
      player(id, "mark", undefined, undefined, undefined, undefined, token), {id: tab.id, token});
    const unmark = () => worker.evaluate(id => player(id, "unmark"), tab.id);
    const token = "FrameonMark-0123456789abcdef";
    await page.evaluate(() => { document.title = "Frameon test"; });
    await mark(token);
    await mark(token);
    assert.equal(await page.title(), token + " Frameon test");
    for (const bad of [null, 42, token + "x", token.toUpperCase(), token.slice(0, -1)]) {
      await assert.rejects(mark(bad), /식별자/);
    }
    assert.equal(await page.title(), token + " Frameon test");
    await unmark();
    assert.equal(await page.title(), "Frameon test");
    console.log("PASS marking is idempotent, rejects malformed tokens and restores the original title");
    await mark(token);
    await page.evaluate(() => { document.title = "New SPA title"; });
    await unmark();
    assert.equal(await page.title(), "New SPA title");
    await page.evaluate(() => { document.title = ""; });
    await mark(token);
    await unmark();
    assert.equal(await page.title(), "");
    console.log("PASS unmark preserves a new SPA title and restores empty titles");
    for (const raw of ["", " \t ", "  live   one \n two "]) {
      await page.evaluate(raw => { document.head.querySelector("title").textContent = raw; }, raw);
      await mark(token);
      await mark(token);
      assert.equal((await page.title()).split(token).length, 2);
      await unmark();
      assert.equal(await page.locator("head title").textContent(), raw);
    }
    await page.evaluate(() => { document.title = "Live"; });
    await mark(token);
    await page.evaluate(() => { document.title = "(2) " + document.title + " updated"; });
    await unmark();
    assert.equal(await page.title(), "(2) Live updated");
    await page.locator("head title").evaluate(el => el.remove());
    await mark(token);
    await unmark();
    assert.equal(await page.locator("head title").count(), 0);
    console.log("PASS shifted title marks, empty duplicates, original whitespace and absent title nodes restore exactly");
    await evaluate("stampQueries = 0");
    await evaluate(`globalThis.widthReads = 0;
      const originalRead = CSSStyleDeclaration.prototype.getPropertyValue;
      CSSStyleDeclaration.prototype.getPropertyValue = function(name) {
        if (name === "width") globalThis.widthReads++;
        return originalRead.call(this, name);
      };`);
    await page.evaluate(() => {
      for (let row = 0; row < 20; row++) {
        let el = document.querySelector("#chat").appendChild(document.createElement("div"));
        for (let i = 0; i < 20; i++) el = el.appendChild(document.createElement("span"));
      }
    });
    assert.equal(await evaluate("stampQueries"), 20);
    console.log("PASS 400 nested live chat additions inspect only 20 outer branches for copied layout stamps");
    await page.evaluate(async () => {
      const chat = document.querySelector("#chat");
      for (let i = 0; i < 20; i++) {
        const message = chat.appendChild(document.createElement("div"));
        message.append(document.createElement("span"));
        if (i === 5) message.attachShadow({mode: "open"}).innerHTML = "<span>badge</span>";
        if (i === 12) message.append(document.createElement("iframe"));
        message.className = "new-message";
        const overlay = document.createElement("div");
        const badge = document.createElement("div");
        overlay.append(badge);
        badge.attachShadow({mode: "open"}).innerHTML = "<span>badge</span>";
        const player = document.querySelector("#small");
        player.append(i % 2 ? overlay : badge);
        if (i > 1) player.querySelector("[data-badge]")?.remove();
        (i % 2 ? overlay : badge).dataset.badge = "";
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    });
    await page.waitForTimeout(200);
    assert.equal(await evaluate("fullScans"), 0, "chat must not rescan the page");
    assert.equal(await evaluate("widthReads"), 0, "suspended chat must not trigger layout reapplication");
    console.log("PASS 20 chat and nested shadow overlay updates trigger zero full scans");

    await page.locator("#small").evaluate(async el => {
      for (let n = 0; n < 5; n++) {
        el.classList.toggle("controls-visible");
        await new Promise(resolve => setTimeout(resolve, 170));
      }
    });
    assert.equal(await evaluate("widthReads"), 0, "player UI classes must not trigger layout reapplication");
    await page.locator("#small").evaluate(async el => {
      for (let n = 0; n < 40; n++) {
        el.style.setProperty("--playback-tick", String(n));
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    });
    await page.waitForTimeout(200);
    const reads = await evaluate("widthReads");
    console.log("Width reads for 40 playback style updates:", reads);
    assert.ok(reads > 0 && reads < 20, "style checks should be batched across playback updates");
    assert.equal(await evaluate("metricReads"), 0);
    await evaluate('Object.defineProperty(HTMLVideoElement.prototype, "videoWidth", widthGetter); 0');
    console.log("PASS chat and playback updates never request video dimensions");
    await page.locator("#small").evaluate(el => el.style.setProperty("width", "17px"));
    await page.waitForFunction(() => {
      const style = document.querySelector("#small").style;
      return style.width !== "17px" && style.getPropertyPriority("width") === "important";
    });
    await page.locator("#small").evaluate(el => el.removeAttribute("popover"));
    await page.locator("#small:popover-open").waitFor({timeout: 2000});
    await page.locator("#small").evaluate(el => el.hidePopover());
    await page.locator("#small:popover-open").waitFor({timeout: 2000});
    console.log("PASS no CSS layout reapplication on UI classes; selected player recovers its popover");

    await page.locator("#slot").evaluate((el, html) => { el.innerHTML = html; }, article("replacement", "video-b"));
    await page.locator("#replacement:popover-open").waitFor({timeout: 3000});
    assert.equal(await page.locator("#large:popover-open").count(), 0);
    await page.locator("#slot").evaluate((el, html) => { el.innerHTML = html; }, article("other", "video-c"));
    await page.locator("article:popover-open, .pzp:popover-open").waitFor({state: "detached", timeout: 4000});
    await exitPopup();
    assert.equal(await page.locator("article:popover-open").count(), 0);
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
    console.log("PASS same video resumes, different video never expands");

    // Frameworks may clone the live DOM, including this extension's temporary styles.
    await page.locator("#slot").evaluate((el, html) => { el.innerHTML = html; }, article("clone", "video-d"));
    await page.locator("#clone").evaluate(el => {
      el.style.marginLeft = "13px";
      el.style.paddingTop = "7px";
      el.style.borderBottom = "3px solid green";
    });
    const dimensions = () => page.locator("#clone").evaluate(el => {
      const {width, height, x, y} = el.getBoundingClientRect();
      return [width, height, x, y, el.style.marginLeft, el.style.paddingTop, el.style.borderBottom];
    });
    const before = await dimensions();
    await toggle();
    await page.locator("#clone").evaluate(el => el.replaceWith(el.cloneNode(true)));
    await page.locator("#clone:popover-open").waitFor({timeout: 3000});
    await exitPopup();
    assert.deepEqual(await dimensions(), before);
    assert.equal(await page.locator("article[popover]").count(), 0);
    console.log("PASS cloned player fully restores site layout");

    await toggle();
    await page.locator("#slot").evaluate((el, html) => { el.innerHTML = html; },
      article("maybe-a", "video-d") + article("maybe-b", "video-d"));
    await page.locator("article:popover-open, .pzp:popover-open").waitFor({state: "detached", timeout: 4000});
    await exitPopup();
    assert.equal(await page.locator("article:popover-open").count(), 0);
    console.log("PASS ambiguous replacements stay unexpanded");

    await page.locator("#slot").evaluate((el, html) => { el.innerHTML = html; }, article("delayed", "video-e"));
    await toggle();
    await page.locator("#delayed").evaluate(el => {
      const clone = el.cloneNode(true), parent = el.parentNode;
      el.remove();
      setTimeout(() => parent.append(clone), 450);
    });
    await page.locator("#delayed:popover-open").waitFor({timeout: 3000});
    await exitPopup();
    assert.equal(await page.locator("article[popover]").count(), 0);
    console.log("PASS delayed clone resumes and cleans up");

    await toggle();
    await page.locator("#slot").evaluate((el, html) => {
      el.outerHTML = '<section id="slot">' + html + "</section>";
    }, article("new-wrapper", "video-e"));
    await page.locator("#new-wrapper:popover-open").waitFor({timeout: 3000});
    await exitPopup();
    console.log("PASS replacement wrapper with matching identity and DOM position");

    // A generic player may not expose a video ID. Use an actual playable local
    // clip to verify source matching without network or camera permissions.
    await page.locator("#slot").evaluate(async (slot, html) => {
      const canvas = slot.appendChild(document.createElement("canvas"));
      canvas.width = 160; canvas.height = 90;
      const paint = canvas.getContext("2d");
      paint.fillRect(0, 0, 160, 90);
      const stream = canvas.captureStream(12);
      const recorder = new MediaRecorder(stream, {mimeType: "video/webm;codecs=vp8"});
      const chunks = [];
      recorder.ondataavailable = event => chunks.push(event.data);
      const finished = new Promise(resolve => recorder.onstop = resolve);
      recorder.start();
      for (const color of ["green", "blue", "red", "green", "blue", "red"]) {
        paint.fillStyle = color; paint.fillRect(0, 0, 160, 90);
        await new Promise(resolve => setTimeout(resolve, 180));
      }
      recorder.stop();
      await finished;
      stream.getTracks().forEach(track => track.stop());
      const blob = new Blob(chunks, {type: recorder.mimeType});
      globalThis.clipURL = URL.createObjectURL(blob);
      globalThis.otherURL = URL.createObjectURL(blob);
      const competitor = document.querySelector("#large video");
      competitor.muted = true;
      competitor.loop = true;
      competitor.src = clipURL;
      await competitor.play();
      slot.innerHTML = html;
      const video = slot.querySelector("video");
      video.muted = true;
      video.loop = true;
      video.src = clipURL;
      await video.play();
    }, article("source-test", "").replace('data-video-id=""', ""));
    await toggle();
    const sendPlayer = (method, hideHint, fullscreen, borderless, helper) =>
      worker.evaluate(({id, method, hideHint, fullscreen, borderless, helper}) =>
        player(id, method, undefined, "https://www.youtube.com/*", hideHint, fullscreen, undefined, borderless, helper),
      {id: tab.id, method, hideHint, fullscreen, borderless, helper});
    const expectedMetrics = await page.evaluate(() => ({
      ratio: 16 / 9, frameWidth: Math.max(0, outerWidth - innerWidth), frameHeight: Math.max(0, outerHeight - innerHeight),
      area: {left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight}
    }));
    for (const method of ["metrics", "open", "start"]) {
      assert.deepEqual((await sendPlayer(method, true)).metrics, expectedMetrics);
    }
    await page.mouse.move(20, 10);
    const hint = page.locator("body > div[popover]:popover-open");
    const panelRoot = 'chrome.dom.openOrClosedShadowRoot(document.querySelector("body > div[popover]"))';
    const fullscreenControl = panelRoot + '.querySelector(\'[data-action="toggleFullscreen"]\')';
    const fullscreenText = () => evaluate(fullscreenControl + ".textContent");
    assert.equal(await hint.count(), 0);
    await sendPlayer("config", false);
    await page.mouse.move(30, 10);
    assert.equal(await hint.evaluate(el => getComputedStyle(el).opacity), "1");
    await sendPlayer("config", true);
    assert.equal(await hint.count(), 0);
    await sendPlayer("config", undefined, true);
    await page.mouse.move(40, 10);
    assert.equal(await hint.count(), 0);
    assert.equal(await fullscreenText(), "전체화면 해제");
    await sendPlayer("open", true, false, undefined, false);
    assert.equal(await fullscreenText(), "전체화면");
    await sendPlayer("start", true, true);
    assert.equal(await fullscreenText(), "전체화면 해제");
    await sendPlayer("config", undefined, false);
    assert.equal(await fullscreenText(), "전체화면");
    console.log("PASS open, start and partial config update the fullscreen label without enabling a hidden bar");
    const tileControl = panelRoot + '.querySelector(\'[data-action="tile"]\')';
    const tileText = () => evaluate(tileControl + ".textContent");
    assert.equal(await tileText(), "4분할");
    assert.equal(await evaluate(tileControl + ".title"), "영상 창 분할 배치 또는 프레임리스 해제");
    await sendPlayer("open", true, true, true);
    assert.equal(await tileText(), "프레임리스 해제");
    await sendPlayer("start", true, true, false);
    assert.equal(await tileText(), "4분할");
    await sendPlayer("config", undefined, undefined, true);
    await page.mouse.move(42, 10);
    assert.equal(await hint.count(), 0);
    assert.equal(await tileText(), "프레임리스 해제");
    assert.equal(await fullscreenText(), "전체화면 해제");
    await sendPlayer("config", undefined, false);
    assert.equal(await tileText(), "프레임리스 해제");
    await sendPlayer("config", undefined, undefined, false);
    assert.equal(await tileText(), "4분할");
    assert.equal(await fullscreenText(), "전체화면");
    console.log("PASS tile labels follow open, start and partial config independently of fullscreen and hidden hints");
    await sendPlayer("start", true, false, false, true);
    assert.equal(await tileText(), "프레임리스");
    await sendPlayer("config", undefined, undefined, true);
    assert.equal(await tileText(), "프레임리스 해제");
    assert.equal(await evaluate(tileControl + ".dataset.active"), "true");
    await sendPlayer("config", undefined, undefined, false);
    assert.equal(await tileText(), "프레임리스");
    assert.equal(await evaluate(tileControl + ".hasAttribute('data-active')"), false);
    await sendPlayer("config", undefined, undefined, undefined, false);
    assert.equal(await tileText(), "4분할");
    assert.equal(await hint.count(), 0);
    console.log("PASS helper availability, active styling and hidden hint update independently on partial config");

    // Reject a real Escape request once. The normally hidden panel may show
    // the error, but leaving the top edge must also remove it from the top layer.
    await evaluate(`(() => {
      const send = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async msg => {
        chrome.runtime.sendMessage = send;
        return {ok: false, message: "복구 실패"};
      };
    })()`);
    await page.keyboard.press("Escape");
    await hint.waitFor({state: "attached", timeout: 3000});
    assert.equal(await evaluate(panelRoot + '.querySelector("[role=status]").textContent'), "복구 실패");
    await page.mouse.move(40, 160);
    assert.equal(await hint.count(), 0);
    await page.mouse.move(40, 10);
    assert.equal(await hint.count(), 0);
    assert.equal(await page.locator("#source-test:popover-open").count(), 1);
    console.log("PASS leaving the top edge closes a forced error popover and keeps a disabled hint hidden");
    await sendPlayer("config", false);
    console.log("PASS open, start and metrics return real VP8 dimensions and config suppresses or restores the hint");

    // Check both longest labels together, including the Esc hint and the panel edges.
    const originalViewport = page.viewportSize();
    await sendPlayer("config", undefined, true, true);
    for (const width of [260, 279, 280, 291, 300, 310, 311, 320, 329, 330, 360, 361]) {
      await page.setViewportSize({width, height: 450});
      await page.mouse.move(30, 10);
      const layout = await evaluate(`(() => {
        const bar = ${panelRoot}.querySelector("[role=group]");
        const items = [...bar.children];
        const rects = items.map(el => el.getBoundingClientRect());
        return [innerWidth, ...items.map(el => el.textContent), bar.scrollWidth <= bar.clientWidth,
          rects.every((r, i) => r.left >= 0 && r.right <= innerWidth && (!i || r.left >= rects[i - 1].right)),
          rects[0].height <= rects[1].height && rects.slice(1).every(r => r.top === rects[1].top)];
      })()`);
      assert.deepEqual(layout, [width, "Esc", "비율 맞춤", "프레임리스 해제", "전체화면 해제", "복구", true, true, true]);
    }
    await page.setViewportSize(originalViewport);
    console.log("PASS five mini bar items fit on one line from 260px through both responsive breakpoints");

    // Isolate the button's own response from broadcast config messages.
    await sendPlayer("config", undefined, undefined, false);
    await evaluate(`globalThis.tileClicks = [];
      globalThis.tileExpectations = [];
      globalThis.originalSend = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async msg => {
        tileClicks.push(msg.action);
        tileExpectations.push(msg.expectedBorderless);
        return {ok: true, borderless: tileClicks.length === 1};
      }; 0`);
    try {
      for (const text of ["프레임리스 해제", "4분할"]) {
        await page.mouse.move(25, 10);
        const [x, y] = await evaluate(`(() => {
          const r = ${tileControl}.getBoundingClientRect();
          return [r.x + r.width / 2, r.y + r.height / 2];
        })()`);
        await page.mouse.click(x, y);
        assert.equal(await tileText(), text);
        assert.equal(await fullscreenText(), "전체화면 해제");
        assert.equal(await evaluate(panelRoot + ".activeElement === null"), true);
        await page.keyboard.press("Space");
        assert.equal(await tileText(), text);
      }
      assert.deepEqual(await evaluate("tileClicks"), ["tile", "tile"]);
      assert.deepEqual(await evaluate("tileExpectations"), [false, true]);
    } finally {
      await evaluate("chrome.runtime.sendMessage = originalSend; delete globalThis.originalSend; delete globalThis.tileClicks; delete globalThis.tileExpectations");
    }
    await sendPlayer("config", undefined, false);
    console.log("PASS tile mouse clicks blur, Space does not repeat and the action response updates the label");

    // Hit the actual buttons in the closed shadow tree, using trusted clicks.
    const clickHint = async (action, keyboard = false) => {
      // A windows.update reply can precede the renderer's next resize and paint.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.mouse.move(20, 150);
      await page.mouse.move(20, 10);
      const {root} = await devtools.send("DOM.getDocument", {depth: -1, pierce: true});
      const find = node => {
        if (node.nodeName === "BUTTON" && node.attributes.includes(action)) return node;
        for (const child of [...node.children || [], ...node.shadowRoots || []]) {
          const found = find(child);
          if (found) return found;
        }
      };
      const {nodeId} = find(root);
      const {model: {content}} = await devtools.send("DOM.getBoxModel", {nodeId});
      // Wait for the real message before querying the worker. CDP can reach it
      // before the click has crossed the renderer/service worker boundary.
      await worker.evaluate(({id, action}) => {
        globalThis.hintCommand = new Promise(resolve => {
          const listener = (msg, sender) => {
            if (sender.tab?.id !== id || msg.action !== action) return;
            chrome.runtime.onMessage.removeListener(listener);
            clearTimeout(timeout);
            resolve(true);
          };
          const timeout = setTimeout(() => {
            chrome.runtime.onMessage.removeListener(listener);
            resolve(false);
          }, 3000);
          chrome.runtime.onMessage.addListener(listener);
        });
      }, {id: tab.id, action});
      if (keyboard) {
        await devtools.send("DOM.focus", {nodeId});
        await page.keyboard.press("Space");
      } else await page.mouse.click((content[0] + content[4]) / 2, (content[1] + content[5]) / 2);
      assert.equal(await worker.evaluate(() => hintCommand), true, action);
      return worker.evaluate(id => enqueue(() => perform("status", id)), tab.id);
    };
    assert.equal((await clickHint("toggleFullscreen")).fullscreen, true);
    assert.equal(await fullscreenText(), "전체화면 해제");
    assert.equal(await evaluate(panelRoot + ".activeElement === null"), true);
    await page.keyboard.press("Space");
    assert.equal(await worker.evaluate(id => enqueue(async () => (await perform("status", id)).fullscreen), tab.id), true);
    assert.equal(await fullscreenText(), "전체화면 해제");
    console.log("PASS mouse activation releases mini bar focus and Space does not repeat the fullscreen action");
    const fitted = await clickHint("fitAspect");
    assert.deepEqual([fitted.active, fitted.fullscreen], [true, false]);
    assert.equal(await fullscreenText(), "전체화면");
    assert.equal(await evaluate(panelRoot + ".activeElement === null"), true);
    assert.equal((await clickHint("toggleFullscreen", true)).fullscreen, true);
    assert.equal(await evaluate(panelRoot + ".activeElement === " + fullscreenControl), true);
    assert.equal((await clickHint("toggleFullscreen", true)).fullscreen, false);
    assert.equal(await fullscreenText(), "전체화면");
    console.log("PASS keyboard activation preserves button focus and tracks both fullscreen labels");
    assert.equal((await clickHint("toggleFullscreen")).fullscreen, true);
    assert.equal(await fullscreenText(), "전체화면 해제");
    assert.equal((await clickHint("restore")).active, false);
    assert.equal(await page.locator(":popover-open").count(), 0);
    console.log("PASS mini bar toggles fullscreen, fits a playing video and restores a fullscreen popup in one click");

    await toggle();
    await page.locator("#slot").evaluate((slot, html) => {
      slot.innerHTML = html;
      slot.querySelector("video").src = clipURL;
    }, article("same-source", ""));
    await page.locator("#same-source:popover-open").waitFor({timeout: 3000});
    assert.equal(await page.locator("#large:popover-open").count(), 0);
    await page.locator("#slot").evaluate((slot, html) => {
      slot.innerHTML = html;
      slot.querySelector("video").src = otherURL;
    }, article("different-source", ""));
    await page.locator("article:popover-open, .pzp:popover-open").waitFor({state: "detached", timeout: 4000});
    await exitPopup();
    assert.equal(await page.locator("article:popover-open").count(), 0);
    await page.evaluate(() => { document.querySelector("#large video").pause(); URL.revokeObjectURL(clipURL); URL.revokeObjectURL(otherURL); });
    console.log("PASS playable media without IDs follows only the same source");

    // Adding an iframe and changing a tracked style in the same mutation batch
    // should still install the key listener for the new document.
    await toggle();
    await page.locator("#different-source").evaluate(el => {
      const shell = document.createElement("div");
      shell.id = "control-shell";
      shell.attachShadow({mode: "open"});
      el.append(shell);
    });
    await page.waitForTimeout(160);
    await page.locator("#different-source").evaluate(el => {
      el.style.width = "300px";
      const frame = document.createElement("iframe");
      frame.srcdoc = "<button>Volume</button>";
      el.querySelector("#control-shell").shadowRoot.append(frame);
    });
    const addedFrame = page.frameLocator("#different-source iframe");
    await addedFrame.locator("button").focus();
    await page.waitForTimeout(240);
    await exitPopup();
    await page.locator("article:popover-open").waitFor({state: "detached", timeout: 3000});
    console.log("PASS Esc from a dynamically inserted control iframe");

    await page.locator("#slot").evaluate(el => {
      el.innerHTML = '<div id="shell"><video slot="media" data-video-id="slotted"></video></div>';
      const root = el.firstChild.attachShadow({mode: "open"});
      root.innerHTML = '<article class="html5-video-player"><slot name="media"></slot>' +
        '<button class="ytp-fullscreen-button">Full</button></article>';
    });
    const slotted = page.locator("#shell article");
    await toggle();
    await page.locator("#shell article:popover-open").waitFor({timeout: 3000});
    await slotted.evaluate(el => el.replaceWith(el.cloneNode(true)));
    await page.locator("#shell article:popover-open").waitFor({timeout: 3000});
    await exitPopup();
    await page.locator("#shell article[popover]").waitFor({state: "detached", timeout: 3000});
    assert.equal(await page.locator("#large:popover-open").count(), 0);
    console.log("PASS slotted video in an open shadow root survives player replacement");

    await context.route("https://www.youtube-nocookie.com/**", r =>
      r.fulfill({contentType: "text/html", body: "<p>Embedded player</p>"}));
    await page.evaluate(() => {
      document.body.innerHTML = '<iframe src="https://www.youtube-nocookie.com/embed/first"></iframe>';
    });
    await page.frameLocator("iframe").getByText("Embedded player").waitFor();
    await worker.evaluate(id => perform("toggle", id), tab.id);
    await page.locator("iframe:popover-open").waitFor();
    await page.locator("iframe").evaluate(frame => {
      frame.src = "https://www.youtube-nocookie.com/embed/second";
    });
    await page.locator("iframe:popover-open").waitFor({state: "detached", timeout: 4000});
    await exitPopup();
    await page.locator("body > div[popover]").waitFor({state: "detached", timeout: 4000});
    assert.equal((await worker.evaluate(id => chrome.tabs.get(id), tab.id)).windowId, tab.windowId);
    console.log("PASS reused cross-origin embed never expands a different broadcast");

    // Keep the same document and isolated world for the remaining YouTube checks.
    const setBody = html => page.evaluate(markup => { document.body.innerHTML = markup; }, html);
    const opened = selector => page.locator(selector + ":popover-open").waitFor({timeout: 3000});
    const settle = () => page.waitForTimeout(350);
    await setBody(article("first", "one") + article("preview", "side", 120));
    await toggle();
    await page.evaluate(() => history.pushState({}, "", "/watch?v=two"));
    await settle();
    await evaluate("fullScans = widthReads = 0");
    await page.evaluate(async () => {
      const chat = document.body.appendChild(document.createElement("aside"));
      for (let i = 0; i < 5; ++i) {
        const video = chat.appendChild(document.createElement("video"));
        video.width = 45;
        video.height = 20;
        video.appendChild(document.createElement("source"));
        await new Promise(resolve => setTimeout(resolve, 160));
        video.remove();
      }
      chat.remove();
    });
    await settle();
    assert.deepEqual(await evaluate("[fullScans, widthReads]"), [0, 0]);
    await page.locator("#first").evaluate((el, html) => { el.outerHTML = html; }, article("second", "two"));
    await opened("#second");
    console.log("PASS pending SPA navigation skips ineligible chat media but still finds the delayed main player");
    await page.evaluate(() => {
      document.querySelector("#second").remove();
      history.replaceState({}, "", "/watch?v=two&t=3");
    });
    await settle();
    assert.equal(await page.locator("article:popover-open").count(), 0);
    await exitPopup();
    await setBody('<ytd-watch-flexy video-id="two"><div id="movie_player"><video></video></div></ytd-watch-flexy>');
    await toggle();
    await page.evaluate(() => history.pushState({}, "", "/watch?v=three"));
    await settle();
    await page.evaluate(() => document.querySelector("ytd-watch-flexy").setAttribute("video-id", "three"));
    await settle();
    await opened("#movie_player");
    await exitPopup();
    console.log("PASS delayed SPA replacements and watch IDs, no preview on time-only updates");

    const frameBody = article("nested", "nested", 800);
    await setBody('<div style="visibility:hidden"><iframe srcdoc=\'' + frameBody + '\'></iframe>' +
      article("hidden", "h", 700) + '</div><div style="opacity:0">' + article("fading", "f", 600) +
      '</div><div style="position:absolute;left:-3000px">' + article("scrolled", "s", 500) +
      "</div>" + article("preview", "p", 100));
    await page.frameLocator("iframe").locator("video").waitFor({state: "attached"});
    await toggle();
    await opened("#scrolled");
    await exitPopup();
    await setBody('<div style="opacity:0">' + article("fading", "f") + "</div>");
    await toggle();
    await opened("#fading");
    await exitPopup();
    console.log("PASS hidden frame and media excluded, opacity ranked, scrolled player retained");

    await setBody('<article class="html5-video-player"><video data-video-id="same"></video></article>');
    await toggle();
    await page.evaluate(() => {
      const old = document.querySelector("video");
      const next = document.createElement("video");
      next.id = "next";
      next.dataset.videoId = "same";
      old.after(next);
      old.hidden = true;
    });
    await page.waitForFunction(() => document.querySelector("#next").style.objectFit === "contain");
    await exitPopup();
    console.log("PASS collapsed selected video hands off to matching visible replacement");

    await setBody('<main><video data-video-id="matched" controls></video></main>');
    await toggle();
    await page.evaluate(() => { document.querySelector("main").innerHTML = '<video data-video-id="matched">'; });
    await settle();
    await page.evaluate(() => { document.querySelector("video").controls = true; });
    await opened("video");
    await exitPopup();
    await setBody("<main>" + article("target", "matched") + "</main>");
    await toggle();
    await page.evaluate(() => { document.querySelector("article").outerHTML = '<article data-video-id="matched"><video></video></article>'; });
    await settle();
    await page.evaluate(() => { document.querySelector("article").className = "html5-video-player"; });
    await opened("article");
    await exitPopup();
    console.log("PASS delayed controls and player container class are discovered");

    await page.evaluate(() => document.querySelector("article").addEventListener("beforetoggle", e => e.preventDefault(), {once: true}));
    await assert.rejects(toggle, /팝오버 열기를 차단/);
    assert.equal(await page.locator("[popover]").count(), 0);
    assert.equal((await worker.evaluate(id => chrome.tabs.get(id), tab.id)).windowId, tab.windowId);
    console.log("PASS canceled beforetoggle rolls the window and attributes back");

    await toggle();
    await page.evaluate(() => {
      const target = document.querySelector("article");
      const copy = target.cloneNode(true);
      target.remove();
      setTimeout(() => document.querySelector("main").attachShadow({mode: "open"}).append(copy), 350);
    });
    await page.waitForFunction(() => {
      const copy = document.querySelector("main").shadowRoot?.querySelector("article");
      return copy && !copy.hasAttribute("popover") && !copy.style.position &&
        !copy.getAttributeNames().some(name => name.startsWith("data-broadcast-layout-"));
    }, null, {timeout: 3000});
    await exitPopup();
    console.log("PASS delayed open shadow root cleans a cloned player during discovery");

    await setBody(article("collect", "gc") + "<aside>chat</aside>");
    // Inspect the instant stop returns, before a task or GC could mask a leak.
    await page.evaluate(() => { document.title = "Cleanup"; });
    const cleanup = evaluate(`(async () => {
      const observers = new Set(), timers = new Set(), listeners = [], stores = new Set(), reset = [];
      function trace(object, key, inspect) {
        const original = object[key];
        object[key] = function(...args) {
          const result = original.apply(this, args);
          inspect(this, args, result);
          return result;
        };
        reset.push(() => { object[key] = original; });
      }
      try {
        for (const type of [MutationObserver, ResizeObserver]) {
          trace(type.prototype, "observe", target => observers.add(target));
          trace(type.prototype, "disconnect", target => observers.delete(target));
        }
        const timeout = window.setTimeout;
        window.setTimeout = (fn, ms, ...args) => {
          const id = timeout(() => { timers.delete(id); fn(...args); }, ms);
          timers.add(id);
          return id;
        };
        reset.push(() => { window.setTimeout = timeout; });
        trace(window, "clearTimeout", (_, [timer]) => timers.delete(timer));
        trace(EventTarget.prototype, "addEventListener", (target, [key, fn]) => listeners.push({target, key, fn}));
        trace(EventTarget.prototype, "removeEventListener", (target, [key, fn]) => {
          const index = listeners.findIndex(v => v.target === target && v.key === key && v.fn === fn);
          if (index >= 0) listeners.splice(index, 1);
        });
        trace(Map.prototype, "set", (store, [key, value]) => {
          if (typeof key === "string" && /^[0-9]+$/.test(key) && (value instanceof Element || value?.props)) stores.add(store);
        });
        broadcastPlayer.start(true);
        await new Promise(resolve => { globalThis.markReady = resolve; });
        const started = observers.size > 0 && listeners.length > 0;
        const article = document.querySelector("article");
        article.replaceWith(article.cloneNode(true));
        await new Promise(resolve => timeout(resolve, 350));
        broadcastPlayer.stop();
        return [started, observers.size, timers.size, listeners.length, stores.size, ...[...stores].map(s => s.size)];
      } finally {
        for (const restore of reset) restore();
      }
    })()`);
    assert.equal(await evaluate("typeof markReady === 'function'"), true);
    try {
      await sendPlayer("config", undefined, undefined, true);
      assert.equal(await tileText(), "프레임리스 해제");
      await evaluate("globalThis.tileRef = new WeakRef(" + tileControl + "); 0");
      await mark(token);
      assert.equal(await page.title(), token + " Cleanup");
    } finally { await evaluate("markReady(); delete globalThis.markReady"); }
    assert.deepEqual(await cleanup, [true, 0, 0, 0, 2, 0, 0]);
    assert.equal(await page.locator("aside").getAttribute("style"), null);
    assert.equal(await page.locator("body > div[popover]").count(), 0);
    await devtools.send("HeapProfiler.collectGarbage");
    assert.equal(await evaluate("tileRef.deref() === undefined"), true);
    console.log("PASS stop releases the split button and its closed shadow tree");
    assert.equal(await page.title(), "Cleanup");
    console.log("PASS stop removes a pending mark before returning");
    console.log("PASS stop synchronously releases observers, timers, dynamic listeners and both style maps");
    await toggle();
    assert.equal(await page.locator("aside").evaluate(el => el.style.contentVisibility), "hidden");
    await evaluate('globalThis.refs = [...document.querySelectorAll("article,video,aside")].map(e => new WeakRef(e)); 0');
    await page.evaluate(() => {
      for (const el of document.querySelectorAll("article,video,aside")) {
        for (const name of el.getAttributeNames()) if (name.startsWith("data-broadcast-layout-")) el.removeAttribute(name);
      }
    });
    await exitPopup();
    await setBody("");
    for (let i = 0; i < 3; i++) await devtools.send("HeapProfiler.collectGarbage");
    assert.equal(await evaluate("refs.filter(ref => ref.deref()).length"), 0);
    console.log("PASS removing layout stamps does not retain detached media after stop");

    await setBody('<iframe src="https://www.youtube-nocookie.com/static?next=https://youtube.com/embed/123"></iframe>');
    await assert.rejects(toggle, /플레이어를 찾지 못했습니다/);
    await setBody('<iframe src="//www.youtube-nocookie.com/embed/123"></iframe>');
    await toggle();
    await opened("iframe");
    await exitPopup();
    console.log("PASS embed matching checks parsed hosts and paths, not query strings");

    await setBody('<iframe srcdoc=\'' + frameBody + '\'></iframe>');
    const inside = page.frameLocator("iframe").locator("button");
    await inside.waitFor();
    await toggle();
    await inside.click();
    await page.locator("body > div[popover]").waitFor({state: "detached", timeout: 3000});
    assert.equal((await worker.evaluate(id => chrome.tabs.get(id), tab.id)).windowId, tab.windowId);
    console.log("PASS same-origin iframe fullscreen control restores the original window");

    await setBody(article("hint", "hint"));
    await toggle();
    const hintOpen = () => page.locator("body > div[popover]").evaluate(el => el.matches(":popover-open"));
    await page.mouse.move(120, 200);
    assert.equal(await hintOpen(), false);
    await page.mouse.move(120, 15);
    assert.equal(await hintOpen(), true);
    await page.mouse.move(120, 200);
    assert.equal(await hintOpen(), false);
    console.log("PASS idle hint releases the top layer immediately on pointer exit and reopens on hover");
    for (const test of ["close", "attribute"]) {
      await page.mouse.move(120, 200);
      await page.mouse.move(120, 10);
      assert.equal(await hintOpen(), true);
      await page.locator("body > div[popover]").evaluate((el, method) => {
        if (method === "close") el.hidePopover();
        else el.removeAttribute("popover");
      }, test);
      await page.mouse.move(120, 15);
      await opened("body > div");
    }
    await exitPopup();
    console.log("PASS pointer at top repairs a hidden or stripped hint popover");

    await setBody('<div style="content-visibility:hidden">' + article("skipped", "x", 900) +
      '</div><main style="content-visibility:auto;position:absolute;top:4000px">' +
      article("offscreen", "v", 550) + "</main>" + article("other", "o", 120));
    await toggle();
    await opened("#offscreen");
    await exitPopup();
    console.log("PASS content-visibility hidden is excluded while auto and offscreen remain eligible");

    await setBody('<article id="contents" class="html5-video-player" style="display:contents"><video></video></article>');
    await toggle();
    await opened("#contents");
    await exitPopup();
    assert.equal(await page.locator("#contents").evaluate(el => el.style.display), "contents");
    console.log("PASS display:contents player expands and restores its original display");

    await setBody('<style>.gone {visibility:hidden}</style><main><article class="html5-video-player">' +
      '<video id="first" data-video-id="v"></video><video id="second" data-video-id="v"></video></article></main>');
    await toggle();
    await page.locator("#first").evaluate(v => v.classList.add("gone"));
    await page.waitForFunction(() => document.querySelector("#second").style.objectFit === "contain", null, {timeout: 3000});
    await page.locator("main").evaluate(el => { el.style.visibility = "hidden"; });
    await page.locator("article:popover-open").waitFor({state:"detached",timeout:3000});
    await exitPopup();
    console.log("PASS active visibility changes hand off hidden video and release a hidden ancestor");
    await setBody('<style>video[hidden], main[aria-hidden=true] video, video[data-state=true] {display:block!important;visibility:hidden!important}</style>' +
      '<main>' + article("visible", "v") + '</main>');
    await toggle();
    for (const [selector, attr] of [["video", "hidden"], ["main", "aria-hidden"], ["video", "data-state"]]) {
      const node = page.locator(selector);
      await node.evaluate((el, name) => el.setAttribute(name, "true"), attr);
      await page.locator("#visible:popover-open").waitFor({state: "detached", timeout: 2500});
      assert.equal(await page.evaluate(() => document.documentElement.style.overflow), "");
      await node.evaluate((el, name) => el.removeAttribute(name), attr);
      await opened("#visible");
    }
    await exitPopup();
    console.log("PASS hidden and aria-hidden release and reselect a video that never collapses");

    for (const mode of ["replace", "late", "nested", "wrapped"]) {
      await setBody("<main>" + article("copy", "shadow") + "</main>");
      await toggle();
      await page.evaluate(mode => {
        const target = document.querySelector("article"), copy = target.cloneNode(true);
        const host = document.createElement("div");
        const attach = h => h.attachShadow({mode:"open"}).append(copy);
        if (mode === "wrapped") {
          const wrapper = document.createElement("section");
          wrapper.append(host);
          target.replaceWith(wrapper);
          setTimeout(() => attach(host), 300);
        } else if (mode === "late") {
          target.remove();
          setTimeout(() => {
            document.querySelector("main").append(host);
            setTimeout(() => attach(host), 300);
          }, 700);
        } else {
          target.replaceWith(host);
          setTimeout(() => {
            if (mode === "replace") return attach(host);
            const inner = host.attachShadow({mode:"open"}).appendChild(document.createElement("div"));
            setTimeout(() => attach(inner), 400);
          }, 350);
        }
        window.pendingCopy = copy;
      }, mode);
      await page.waitForFunction(() => pendingCopy.isConnected && !pendingCopy.hasAttribute("popover") &&
        !pendingCopy.style.position && !pendingCopy.getAttributeNames().some(n => n.startsWith("data-broadcast-layout-")),
        null, {timeout:3500});
      await page.evaluate(() => { delete window.pendingCopy; });
      await exitPopup();
    }
    console.log("PASS replacement, late and nested shadow hosts each get a bounded discovery interval");

    await setBody(article("styled","style"));
    const styled = page.locator("#styled");
    await styled.evaluate(el => {
      el.style.cssText = "--gap:12px;--bg:rgb(10,20,30);--edge:2px solid red;--crop:hidden;" +
        "margin:var(--gap)!important;padding:var(--gap);border:var(--edge);" +
        "inset:var(--gap);background:var(--bg);overflow:var(--crop)";
    });
    const declarations = () => styled.evaluate(el => ["margin","padding","border","inset","background","overflow"]
      .map(name => [el.style.getPropertyValue(name),el.style.getPropertyPriority(name)]));
    const originals = await declarations();
    await toggle();
    assert.equal(await styled.evaluate(el => el.style.getPropertyPriority("width")), "important");
    await exitPopup();
    assert.deepEqual(await declarations(), originals);
    console.log("PASS variable shorthands and their priorities survive important inline layout");
    for (const before of ["12px", "var(--gap)"]) {
      await styled.evaluate((el, value) => { el.style.padding = value; }, before);
      await toggle();
      await styled.evaluate(el => {
        el.style.setProperty("--next", "34px");
        el.style.setProperty("padding", "var(--next)", "important");
      });
      await page.waitForFunction(() => document.querySelector("#styled").style.paddingTop === "0px");
      await exitPopup();
      assert.deepEqual(await styled.evaluate(el => [el.style.padding, el.style.getPropertyPriority("padding"),
        getComputedStyle(el).paddingTop]), ["var(--next)", "important", "34px"]);
    }
    console.log("PASS later var() padding and priority replace both constant and variable originals after repair");

    for (const names of [["border-top", "border-right", "border-bottom", "border-left"],
                         ["border-width", "border-style", "border-color"]]) {
      await styled.evaluate((el, names) => {
        el.style.cssText = "";
        names.forEach((name, i) => el.style.setProperty(name, "var(--" + name + ")", i % 2 ? "" : "important"));
      }, names);
      await toggle();
      await exitPopup();
      assert.deepEqual(await styled.evaluate((el, names) => names.map(name =>
        [el.style.getPropertyValue(name), el.style.getPropertyPriority(name)]), names),
        names.map((name, i) => ["var(--" + name + ")", i % 2 ? "" : "important"]));
    }
    console.log("PASS individual border var() shorthands retain their values and priorities");

    await page.evaluate(() => history.replaceState({}, "", "/shorts/A"));
    await setBody('<main><ytd-reel-video-renderer is-active>' + article("oldReel","") +
      '</ytd-reel-video-renderer><ytd-reel-video-renderer>' + article("adjacent","") + "</ytd-reel-video-renderer></main>");
    await toggle();
    await opened("#oldReel");
    await page.evaluate(() => {
      const [a,b] = document.querySelectorAll("ytd-reel-video-renderer");
      a.removeAttribute("is-active");
      b.setAttribute("is-active", "");
      history.pushState({}, "", "/shorts/B");
    });
    await opened("#adjacent");
    await page.evaluate(() => history.pushState({}, "", "/shorts/C"));
    await settle();
    await page.evaluate(html => {
      document.querySelector("[is-active]").removeAttribute("is-active");
      const reel = document.querySelector("main").appendChild(document.createElement("ytd-reel-video-renderer"));
      reel.setAttribute("is-active","");
      reel.innerHTML = html;
    }, article("inserted",""));
    await opened("#inserted");
    await exitPopup();
    console.log("PASS active Shorts reel switches across preloaded and delayed players");

    await page.evaluate(() => history.replaceState({}, "", "/watch?v=A"));
    await setBody('<ytd-watch-flexy video-id="A"><div id="movie_player"><video></video></div></ytd-watch-flexy><aside></aside>');
    await toggle();
    await page.evaluate(async html => {
      history.pushState({}, "", "/watch?v=B");
      document.querySelector("aside").innerHTML = html;
      const preview = document.querySelector("aside video");
      const canvas = document.createElement("canvas");
      preview.muted = true;
      preview.srcObject = canvas.captureStream(10);
      canvas.getContext("2d").fillRect(0,0,20,20);
      await preview.play();
    }, article("preview",""));
    await settle();
    assert.equal(await page.locator("#preview:popover-open").count(), 0);
    await page.locator("ytd-watch-flexy").evaluate(el => el.setAttribute("video-id","B"));
    await settle();
    await opened("#movie_player");
    await page.evaluate(() => document.querySelector("aside video").srcObject.getTracks().forEach(t => t.stop()));
    await exitPopup();
    console.log("PASS delayed expected watch ID wins over a playing preview");

    for (const destination of ["/results?search_query=next", "/watch?v=C"]) {
      await setBody(article("returned","B"));
      await toggle();
      await page.evaluate(url => history.pushState({}, "", url), destination);
      await settle();
      await page.evaluate(() => history.back());
      await page.waitForURL("**/watch?v=B");
      await settle();
      await opened("#returned");
      await page.locator("#returned").evaluate((el,html) => { el.outerHTML = html; }, article("unrelated","D"));
      await settle();
      assert.equal(await page.locator("article:popover-open").count(), 0);
      await exitPopup();
    }
    console.log("PASS cancelled navigation restores selection before unrelated media replaces the player");

    const watchPlayer = videoId => `<ytd-watch-flexy video-id="${videoId}"><div id="movie_player"><video></video></div></ytd-watch-flexy>`;
    const startWatch = async () => {
      await page.evaluate(() => history.replaceState({}, "", "/watch?v=A"));
      await setBody(watchPlayer("A"));
      await toggle();
      await opened("#movie_player");
    };
    const afterTimeout = async check => {
      // Advance only the content script's clock, without forcing a refresh.
      await evaluate("performance.now = () => Performance.prototype.now.call(performance) + 9000; 0");
      try { await check(); }
      finally { await evaluate("delete performance.now"); }
    };

    await startWatch();
    await page.evaluate(() => {
      history.pushState({}, "", "/shorts/shortS1");
      document.querySelector("ytd-watch-flexy").outerHTML = '<ytd-reel-video-renderer is-active>' +
        '<article id="shortsPlayer" class="html5-video-player"><video></video></article></ytd-reel-video-renderer>';
    });
    await opened("#shortsPlayer");
    await afterTimeout(async () => {
      await page.evaluate(() => history.replaceState({}, "", "/shorts/shortS1?t=9"));
      await settle();
      await opened("#shortsPlayer");
    });
    await exitPopup();
    console.log("PASS watch to ID-less active Shorts reel stays selected past the navigation timeout");

    for (const id of ["D", "A"]) {
      await startWatch();
      await page.evaluate(() => {
        history.pushState({}, "", "/results?search_query=slow");
        document.querySelector("ytd-watch-flexy").outerHTML = "<main>Results</main>";
      });
      await settle();
      await afterTimeout(async () => {
        await page.evaluate(({id, html}) => {
          history.pushState({}, "", "/watch?v=" + id);
          document.querySelector("main").outerHTML = html;
        }, {id, html: watchPlayer(id)});
        await opened("#movie_player");
        await page.locator("ytd-watch-flexy").evaluate((el, html) => { el.outerHTML = html; }, watchPlayer("C"));
        await settle();
        assert.equal(await page.locator("#movie_player:popover-open").count(), 0);
      });
      await exitPopup();
    }
    console.log("PASS expired results navigation selects either a new or returning video and rejects unrelated replacements");

    await startWatch();
    await page.evaluate(() => history.pushState({}, "", "/watch?v=B"));
    await settle();
    await afterTimeout(async () => {
      const player = page.locator("ytd-watch-flexy");
      await player.evaluate(el => el.setAttribute("video-id", "C"));
      await settle();
      assert.equal(await page.locator("#movie_player:popover-open").count(), 0);
      await player.evaluate(el => el.setAttribute("video-id", "A"));
      await opened("#movie_player");
    });
    await exitPopup();
    console.log("PASS timeout on an unchanged watch route restores the previous video selection");

    await startWatch();
    await page.evaluate(() => {
      history.pushState({}, "", "/watch?v=B");
      document.querySelector("ytd-watch-flexy").remove();
    });
    await settle();
    await afterTimeout(async () => {
      await setBody(watchPlayer("B"));
      await opened("#movie_player");
    });
    await page.evaluate(() => {
      history.pushState({}, "", "/live/live1");
      document.querySelector("ytd-watch-flexy").outerHTML =
        '<ytd-watch-grid><div id="movie_player"><video></video></div></ytd-watch-grid>';
    });
    await opened("ytd-watch-grid #movie_player");
    await exitPopup();
    console.log("PASS slow destination after timeout and ID-less YouTube live layout remain eligible");

    const waitForMainVideo = async (url, preview, main, selector) => {
      await toggle();
      await page.evaluate(async ({url, preview}) => {
        history.pushState({}, "", url);
        document.querySelector("main").replaceChildren();
        document.querySelector("aside").innerHTML = preview;
        const video = document.querySelector("aside video");
        const canvas = document.createElement("canvas");
        video.muted = true;
        video.srcObject = canvas.captureStream(10);
        canvas.getContext("2d").fillRect(0, 0, 20, 20);
        await video.play();
      }, {url, preview});
      await settle();
      assert.equal(await page.locator("aside :popover-open").count(), 0);
      await page.locator("main").evaluate((el, html) => { el.innerHTML = html; }, main);
      await opened(selector);
      await page.evaluate(() => document.querySelector("aside video").srcObject.getTracks().forEach(t => t.stop()));
      await exitPopup();
    };
    await page.evaluate(() => history.replaceState({}, "", "/shorts/S1"));
    await setBody('<main><ytd-reel-video-renderer is-active>' + article("short", "") +
      '</ytd-reel-video-renderer></main><aside></aside>');
    await waitForMainVideo("/watch?v=W2", article("preview", ""),
      watchPlayer("W2").replaceAll("ytd-watch-flexy", "ytd-watch-grid"), "#movie_player");
    console.log("PASS ID-less Shorts to watch waits for the grid video ID over a playing preview");

    await page.evaluate(() => history.replaceState({}, "", "/clip/clip-id"));
    await setBody(watchPlayer("source-id"));
    await page.locator("video").evaluate(el => { el.srcObject = new MediaStream(); });
    await toggle();
    await opened("#movie_player");
    assert.equal(await evaluate("broadcastPlatforms.youtube.navigationId(new URL(location.href)) == null"), true);
    const rejected = await worker.evaluate(id => chrome.tabs.sendMessage(id,
      {action: "player", method: "stop", origin: "https://other.example/*"}), tab.id);
    assert.deepEqual(rejected, {ok: false, message: "탭 주소가 바뀌었습니다. 다시 시도하세요."});
    await opened("#movie_player");
    await evaluate("globalThis.originalAdapter = broadcastPlatforms.youtube; 0");
    await worker.evaluate(tabId => chrome.scripting.executeScript({
      target: {tabId}, files: ["platforms/youtube.js", "player.js"]
    }), tab.id);
    assert.equal(await evaluate('originalAdapter === broadcastPlatforms.youtube && originalAdapter.id === "youtube"'), true);
    await page.locator("video").evaluate(el => {
      const ad = document.createElement("video");
      ad.srcObject = new MediaStream();
      el.replaceWith(ad);
    });
    await page.locator("#movie_player:popover-open").waitFor({state: "detached", timeout: 3000});
    await exitPopup();
    console.log("PASS clips use the source video ID, reject stale origins and isolate ads after reinjection");

    // Simulate a frozen document that missed disableSite. Exercise the real
    // resume reply without depending on Chrome's BFCache eviction policy.
    await worker.evaluate(() => chrome.scripting.unregisterContentScripts({ids: [siteId("https://www.youtube.com/*")]}));
    assert.equal(await evaluate("!!globalThis.broadcastPlayer"), true);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: true})));
    await settle();
    assert.equal(await evaluate("!!(globalThis.broadcastPlayer || globalThis.broadcastPlatforms)"), false);
    await assert.rejects(worker.evaluate(id => chrome.tabs.sendMessage(id, {action: "player", method: "ready"}), tab.id));
    console.log("PASS disabled site removes its globals and message listeners on persisted pageshow");

    const vod = '<div class="pzp pzp-pc--vod"><video class="webplayer-internal-video"></video>' +
      '<button class="pzp-pc-fullscreen-button">Full</button></div>';
    await context.route("https://chzzk.naver.com/**", r => r.fulfill({contentType: "text/html", body: "<main>" + vod + "</main>"}));
    await page.goto("https://chzzk.naver.com/video/12345");
    await page.locator("video").evaluate(el => { el.srcObject = new MediaStream(); });
    await toggle();
    await page.locator(".pzp:popover-open").waitFor();
    await page.locator("main").evaluate((main, html) => {
      main.innerHTML = html;
      main.querySelector("video").srcObject = new MediaStream();
    }, vod);
    await page.locator(".pzp:popover-open").waitFor({timeout: 3000});
    await page.locator("main").evaluate((main, html) => { main.innerHTML = html + html; }, vod);
    await page.locator("article:popover-open, .pzp:popover-open").waitFor({state: "detached", timeout: 4000});
    await exitPopup();
    assert.equal(await page.locator(".pzp:popover-open").count(), 0);
    console.log("PASS CHZZK VOD quality source replacement and ambiguous primary players");

    await page.evaluate(() => history.replaceState({}, "", "/live/ch1"));
    await setBody('<main><div class="pzp"><video></video></div></main><aside></aside>');
    await waitForMainVideo("/video/222", '<div class="pzp"><video></video></div>', vod, "main .pzp-pc--vod");
    console.log("PASS CHZZK live to VOD waits for the primary video over a playing ad");

    const soop = '<article id="player"><video id="video"></video></article>';
    await context.route("https://*.sooplive.com/**", r => r.fulfill({contentType:"text/html",body:"<main>" + soop + "</main>"}));
    for (const [path,html] of [["https://chzzk.naver.com/video/",vod],["https://vod.sooplive.com/player/",soop]]) {
      await page.goto(path + "111");
      await toggle();
      await page.evaluate(url => history.pushState({}, "", url), path + "222");
      await settle();
      await page.evaluate(html => {
        document.querySelector("main").replaceChildren();
        document.body.appendChild(document.createElement("section")).innerHTML = html;
      },html);
      await opened("section > :first-child");
      await exitPopup();
    }
    console.log("PASS CHZZK and SOOP route IDs wait for delayed VOD container replacement");

    await page.goto("https://vod.sooplive.com/player/12345/catch");
    await page.locator("video").evaluate(el => { el.srcObject = new MediaStream(); });
    await toggle();
    await page.locator("main").evaluate((el,html) => {
      el.innerHTML = html;
      el.querySelector("video").srcObject = new MediaStream();
    },soop);
    await opened("#player");
    await exitPopup();
    await page.goto("https://play.sooplive.com/channel/12345");
    for (const path of ["/login/callback","/","/channel/12345"]) {
      await setBody('<iframe src="https://play.sooplive.com' + path + '"></iframe>');
      await page.frameLocator("iframe").locator("video").waitFor();
      await page.frameLocator("iframe").locator("main").evaluate(el => el.remove());
      if (path === "/channel/12345") {
        await toggle();
        await opened("iframe");
        await exitPopup();
      } else await assert.rejects(toggle, /플레이어를 찾지 못했습니다/);
    }
    console.log("PASS SOOP VOD subpath keeps its quality identity and only broadcast frames expand");

    await context.route("https://**/*", r => r.fulfill({contentType: "text/html", body: "<main></main>"}));
    for (const [host, good, bad] of [
      ["m.youtube.com/watch?v=x", ["www.youtube.com/embed/v1", "www.youtube.com/embed/?list=PL123",
        "www.youtube.com/embed/videoseries?list=PL123"], ["www.youtube.com/embed/"]],
      ["www.twitch.tv/channel", ["player.twitch.tv/?video=123", "clips.twitch.tv/embed?clip=x"],
        ["player.twitch.tv/settings", "clips.twitch.tv/embedded-chat"]],
      ["chzzk.naver.com/live/a", ["tv.naver.com/embed/123", "chzzk.naver.com/embed/live/abc?autoplay=1"],
        ["tv.naver.com/embed/"]]
    ]) {
      await page.goto("https://" + host);
      await setBody(bad.map(src => '<iframe src="https://' + src + '"></iframe>').join(""));
      await assert.rejects(toggle, /플레이어를 찾지 못했습니다/);
      for (const src of good) {
        await setBody('<iframe src="https://' + src + '"></iframe>');
        await toggle();
        await opened("iframe");
        await exitPopup();
      }
    }
    console.log("PASS dedicated Twitch, YouTube and CHZZK frames enforce player paths and retain query playlists");
    await page.goto("https://m.youtube.com/shorts/active");
    await setBody('<ytm-reel-video-renderer is-active="false">' + article("inactive", "other", 720) +
      '</ytm-reel-video-renderer><ytm-reel-video-renderer is-active>' + article("mobile", "active", 180) +
      '</ytm-reel-video-renderer>');
    await toggle();
    await opened("#mobile");
    await exitPopup();
    await page.evaluate(() => history.replaceState({}, "", "/watch?v=mobile"));
    for (const attr of ['class="fullscreen-icon"', 'aria-label="Enter full screen"',
                        'title="Exit fullscreen"', 'aria-label="Toggle fullscreen"', 'title="전체 화면 종료"']) {
      await setBody('<article class="html5-video-player"><video></video><button ' + attr + '>Full</button></article>');
      await toggle();
      await page.locator("button").click();
      await page.locator("body > div[popover]").waitFor({state: "detached", timeout: 3000});
    }
    console.log("PASS mobile Shorts prefer the active reel and mobile fullscreen controls restore the tab");

    await page.goto("https://www.twitch.tv/videos/111");
    await setBody('<main><div class="video-player"><video></video></div></main>');
    await toggle();
    await page.evaluate(() => {
      history.pushState({}, "", "/videos/222");
      document.querySelector(".video-player").outerHTML = '<div id="next" class="video-player"><video></video></div>';
    });
    await opened("#next");
    await exitPopup();
    console.log("PASS Twitch VOD replacement without DOM IDs remains eligible");

    await page.goto("https://custom.example/lesson");
    for (const label of ["전체화면", "전체 화면 모드", "Full screen (f)", "Exit full screen"]) {
      await setBody('<section><video></video><button style="position:absolute;top:80px;left:40px" ' +
        'onclick="this.dataset.clicked=1">Settings</button></section>');
      const button = page.locator("button");
      const setLabel = text => button.evaluate((el, text) => {
        el.setAttribute("aria-label", text);
        delete el.dataset.clicked;
      }, text);
      await setLabel("전체화면 시 채팅 보이기");
      await toggle();
      await opened("section");
      for (const pref of ["전체화면 시 채팅 보이기", "Full screen chat preferences"]) {
        await setLabel(pref);
        await button.click();
        assert.equal(await button.getAttribute("data-clicked"), "1");
        assert.equal(await page.locator("section:popover-open").count(), 1);
      }
      await setLabel(label);
      await button.click();
      await page.locator("body > div[popover]").waitFor({state: "detached", timeout: 3000});
      assert.equal(await button.getAttribute("data-clicked"), null);
    }
    console.log("PASS custom fullscreen chat settings pass through while exact localized fullscreen actions restore");
    for (const attr of ['aria-label="Enter full screen"', 'role="button" title="Full screen"',
                        'role="button" aria-label="전체화면"', 'role="button" title="전체 화면"']) {
      const tag = attr.startsWith("role") ? "span" : "button";
      await setBody('<section><video></video><' + tag + ' ' + attr +
        ' onclick="this.dataset.clicked = 1">Full</' + tag + '></section>');
      const button = page.locator(tag);
      await button.click();
      assert.equal(await button.getAttribute("data-clicked"), "1");
      await toggle();
      await opened("section");
      await exitPopup();
    }
    for (const slotted of [false, true]) {
      await setBody('<main><div id="host"></div></main>');
      await page.locator("#host").evaluate((host, slotted) => {
        if (slotted) host.innerHTML = '<video slot="media"></video>';
        host.attachShadow({mode: "open"}).innerHTML =
          (slotted ? '<div><slot name="media"></slot></div>' : "<video></video>") +
          '<button title="Full screen">Full</button>';
      }, slotted);
      await toggle();
      await opened("#host");
      await exitPopup();
    }
    for (const tag of ["header", "nav", "aside", "footer"]) {
      await setBody('<div id="app"><article><video></video></article><' + tag +
        '><button aria-label="Toggle fullscreen navigation"></button></' + tag + '></div>');
      await assert.rejects(toggle, /플레이어를 찾지 못했습니다/);
    }
    console.log("PASS custom button labels, normal tab clicks, direct and slotted shadow media and app landmarks");

    for (const url of ["youtube.com/embed/v1", "www.youtube-nocookie.com/embed/v2", "chzzk.naver.com/embed/live/abc",
      "tv.naver.com/embed/123", "player.twitch.tv/?channel=abc", "clips.twitch.tv/embed?clip=abc",
      "play.sooplive.com/channel/123", "vod.sooplive.com/player/123", "player.vimeo.com/video/123"]) {
      await setBody('<iframe src="https://' + url + '"></iframe>');
      await toggle();
      await opened("iframe");
      await exitPopup();
    }
    const unrelated = ["youtube.com.evil.example/embed/v", "example.test/?to=https://youtube.com/embed/v",
      "www.youtube.com/watch?v=v", "tv.naver.com/static?next=/embed/v", "player.twitch.tv/login",
      "clips.twitch.tv/embedded", "play.sooplive.com/login/callback", "vod.sooplive.com/player/text",
      "player.vimeo.com/video/123/settings"];
    await setBody(unrelated.map(url => '<iframe src="https://' + url + '"></iframe>').join(""));
    await assert.rejects(toggle, /플레이어를 찾지 못했습니다/);
    console.log("PASS custom embeds require a supported player hostname and path");

    await setBody('<iframe data-video-id="container" src="https://player.vimeo.com/video/123"></iframe>');
    await toggle();
    await opened("iframe");
    await page.locator("iframe").evaluate(el => { el.src = "https://player.vimeo.com/video/456"; });
    await page.locator("iframe:popover-open").waitFor({state: "detached", timeout: 3000});
    await exitPopup();
    console.log("PASS reused custom iframe releases a changed src even with a stable container ID");
  } finally {
    await context.close();
  }
}

if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
