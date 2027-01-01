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

// Run in the fixture page. Two distinct URLs for the same playable VP8 clip
// let the source tests distinguish URL identity from media contents.
async function createClipURLs() {
  const canvas = document.createElement("canvas");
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
}

// Keep the additional regressions independent of run()'s long-lived page,
// counters and CDP session. Each scenario owns its page and injected hooks.
async function exerciseSessionEdges() {
  const context = await chromium.launchPersistentContext("", {
    channel: "chrome", headless: true, ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--autoplay-policy=no-user-gesture-required", "--disable-accelerated-video-encode"]
  });
  try {
    context.setDefaultTimeout(5000);
    const {worker, id: extensionId} = await loadPlatforms(context, ["custom.example", "www.youtube.com",
      "play.sooplive.co.kr", "vod.sooplive.co.kr",
      "chzzk.naver.com", "play.sooplive.com", "vod.sooplive.com", "www.twitch.tv", "player.twitch.tv", "clips.twitch.tv"]);
    await exercisePlayerTools(context, worker, extensionId);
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
// Keep the viewport fixed while changing only the site's player geometry.
// A locator click alone can scroll a clipped bar into view and mask the bug.
async function exerciseControlSurfaces(fixture) {
  const css = `<style>
    body{margin:0}article{position:relative;width:480px;height:270px}
    video{display:block;width:100%;height:180px}
    .control-bar{display:flex;align-items:center;gap:3px;height:40px;flex:none}
    .overlay{position:absolute;bottom:0;left:0;width:100%}
  </style>`;
  const mute = '<button aria-label="Mute" onclick="if(event.isTrusted)this.dataset.hit=1">Mute</button>';
  const bar = '<div class="control-bar overlay">' + mute + '<input type=range aria-label="Seek"></div>';
  const open = async player => {
    const result = await player("open");
    assert.ok(result.ok, result.message);
  };
  const clickMute = async page => {
    const control = page.locator('button[aria-label="Mute"]');
    await control.click();
    assert.equal(await control.getAttribute("data-hit"), "1");
  };

  await fixture("custom.example/control-layout", css, async ({page, player}) => {
    await page.setViewportSize({width:800, height:460});
    for (const [mode, display, gap] of [
      ["column", "display:flex;flex-direction:column", 4],
      ["grid", "display:grid;grid-template-rows:auto 1fr auto", 4],
      ["block", "display:block", 0],
      ["absolute", "display:block", 0],
      ["nested", "display:flex;flex-direction:column", 4]
    ]) {
      await page.evaluate(({mode, display, gap}) => {
        const article = document.createElement("article");
        article.className = "video-js";
        document.body.append(article);
        const group = mode === "nested" ? article.appendChild(document.createElement("section")) : article;
        group.style.cssText = display + ";gap:" + gap + "px";
        group.innerHTML = `<div id="top" class="control-bar" style="height:30px"><button id="settings" aria-label="Settings">Settings</button></div>
          <video></video>
          <div id="bottom" class="control-bar" style="position:relative;height:var(--height,40px)">
            <button id="mute" aria-label="Mute">Mute</button>
            <input id="volume" aria-label="Volume" type="range">
            <input id="seek" aria-label="Seek" type="range">
            <button id="speed">Speed</button><button id="subs">Subtitles</button>
            <output hidden id="preview" style="position:absolute;bottom:100%;width:48px;height:22px;transform:translateX(-50%)"></output>
          </div>
          <button id="quality" hidden style="position:absolute;bottom:80px;right:12px">1080p</button>`;
        const video = group.querySelector("video"), track = video.addTextTrack("captions");
        if (mode === "absolute") video.setAttribute("style", "position:absolute;inset:0 0 40px");
        group.querySelector("#seek").onpointermove = event => {
          if (!event.isTrusted || !event.buttons) return;
          const preview = group.querySelector("#preview");
          preview.hidden = false;
          preview.style.left = event.clientX - preview.parentElement.getBoundingClientRect().left + "px";
          preview.value = "1:20";
        };
        track.mode = "disabled";
        for (const element of group.querySelectorAll("button,input")) {
          element.addEventListener(element.type === "range" ? "input" : "click", e => {
            if (!e.isTrusted) return;
            switch (element.id) {
              case "settings": group.querySelector("#quality").hidden = false; break;
              case "quality": video.dataset.quality = element.textContent; break;
              case "mute": video.muted = !video.muted; break;
              case "volume": video.volume = element.value / 100; break;
              case "seek": video.currentTime = Number(element.value); break;
              case "speed": video.playbackRate = 1.5; break;
              case "subs": track.mode = "showing"; break;
            }
          });
        }
      }, {mode, display, gap});
      await open(player);
      const geometry = () => page.evaluate(() => {
        const [top, video, bottom] = ["#top", "video", "#bottom"].map(s => document.querySelector(s).getBoundingClientRect());
        const hit = [...document.querySelectorAll(".control-bar > :is(button,input)")].every(el => {
          const r = el.getBoundingClientRect();
          return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
        });
        return [top.y, video.y, video.width, video.bottom, bottom.bottom, hit,
          document.querySelector("video").style.getPropertyPriority("width")];
      });
      assert.deepEqual(await geometry(), [0, 30 + gap, 800, 420 - gap, 460, true, "important"], mode);
      for (const id of ["settings", "quality", "mute", "speed", "subs"]) await page.locator("#" + id).click();
      for (const id of ["volume", "seek"]) {
        const r = await page.locator("#" + id).boundingBox();
        await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
        await page.mouse.down();
        await page.mouse.move(r.x + r.width * 0.8, r.y + r.height / 2, {steps:4});
        if (id === "seek") {
          const preview = await page.locator("#preview").boundingBox();
          assert.ok(preview && Math.abs(preview.x + preview.width / 2 - (r.x + r.width * .8)) < 1, mode);
          assert.equal(preview.y + preview.height, 420);
          assert.equal(await page.evaluate(() => {
            const el = document.querySelector("#preview"), r = el.getBoundingClientRect();
            return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
          }), true);
        }
        await page.mouse.up();
      }
      assert.deepEqual(await page.locator("video").evaluate(el => [el.dataset.quality, el.muted,
        el.volume > 0.7, el.currentTime > 70, el.playbackRate, el.textTracks[0].mode]),
        ["1080p", true, true, true, 1.5, "showing"], mode);
      await page.locator("#bottom").evaluate(el => {
        el.style.setProperty("--height", "72px");
        el.style.flexWrap = "wrap";
        el.insertAdjacentHTML("beforeend", '<button id=second-row style="flex-basis:100%">Chapters</button>');
      });
      await page.waitForFunction(gap => document.querySelector("video").getBoundingClientRect().bottom === 388 - gap, gap);
      assert.deepEqual(await geometry(), [0, 30 + gap, 800, 388 - gap, 460, true, "important"], mode);
      assert.ok((await page.locator("#second-row").boundingBox()).y > (await page.locator("#seek").boundingBox()).y);
      await player("stop");
      if (mode === "absolute") assert.equal(await page.locator("video").getAttribute("style"), "position:absolute;inset:0 0 40px");
      assert.equal(await page.locator("#bottom").evaluate(el => el.style.getPropertyValue("--height")), "72px");
      await page.locator("article").evaluate(el => el.remove());
    }
  });
  console.log("PASS five layouts preserve both flow bars, gaps, a second row, trusted drags and seek preview coordinates");

  for (const style of ["inset:0;transform:translateZ(0)", "inset:0 0 40px;z-index:22"]) {
    await fixture("www.youtube.com/watch?v=layers", css + '<article id="movie_player">' +
      '<div class="html5-video-container" style="position:absolute;' + style + '">' +
      '<video style="height:100%;position:relative;z-index:900"></video></div>' +
      bar.replace('class="control-bar', 'style="z-index:10" class="control-bar') + "</article>",
      async ({page, player}) => {
        const surface = page.locator(".html5-video-container");
        const original = await surface.getAttribute("style");
        await open(player);
        const reserved = style.includes("40px");
        assert.deepEqual(await page.locator("video").evaluate(el => {
          const r = el.getBoundingClientRect();
          return [r.x, r.y, innerWidth - r.width, innerHeight - r.bottom];
        }), [0, 0, 0, reserved ? 40 : 0]);
        await clickMute(page);
        await player("stop");
        assert.equal(await surface.getAttribute("style"), original);
      });
  }
  console.log("PASS a transformed stacking context and reserved bottom inset keep the overlay above the video");

  for (const [route, outer, inner, controls] of [
    ["www.youtube.com/watch?v=A", 'class="html5-video-player"', 'id="movie_player"', "ytp-chrome-bottom"],
    ["chzzk.naver.com/live/a", 'class="pzp-pc"', 'class="pzp"', "pzp-pc__bottom"],
    ["www.twitch.tv/abc", 'class="video-player"', 'data-a-target="video-player"', "player-controls"],
    ["play.sooplive.com/abc/123", 'class="player_wrap"', 'id="player"', "player_control"]
  ]) {
    await fixture(route, css + '<main><article ' + outer + '><div ' + inner +
      ' data-video-id="source" style="position:relative"><video></video>' + bar +
      '</div></article><aside><button title="Fullscreen chat">Chat</button></aside></main>',
      async ({page, player}) => {
        const shell = page.locator("article");
        for (const outside of [false, true]) {
          if (outside) await shell.evaluate((el, controls) => {
            const row = el.querySelector(".control-bar");
            row.className = "overlay " + controls;
            row.querySelector("input").remove();
            el.firstElementChild.insertAdjacentHTML("beforeend", '<button aria-label="Play" style="position:absolute;top:60px">Play</button>');
            el.append(row);
          }, controls);
          await open(player);
          assert.equal(await page.locator(outside ? "article:popover-open" : "article > div:popover-open").count(), 1, route);
          assert.equal(await page.locator("aside").evaluate(el => el.style.contentVisibility), "hidden");
          await clickMute(page);
          if (outside) {
            // The media identity belongs to the inner player even when the outer shell is displayed.
            await shell.evaluate(el => el.firstElementChild.dataset.videoId = "unrelated");
            await page.locator("article:popover-open").waitFor({state:"detached"});
          }
          await player("stop");
          await shell.evaluate(el => el.querySelector("button").removeAttribute("data-hit"));
        }
      });
  }
  console.log("PASS four platform adapters keep inner identity and enlarge only as far as the sibling controls");

  const play = '<button aria-label="Play" onclick="if(event.isTrusted)this.dataset.hit=1">Play</button>';
  await fixture("custom.example/control-signals", css, async ({page, player}) => {
    const mount = content => page.evaluate(content => {
      const article = document.createElement("article");
      article.innerHTML = content;
      document.body.append(article);
    }, content);
    for (const content of [
      '<video></video><div class="overlay">' + play + mute + "</div>",
      '<video></video><div class="overlay">' + play + '<span role="slider" aria-label="Volume"></span></div>',
      '<video></video><footer class="control-bar overlay">' + mute + "</footer>",
      '<video id="clip"></video>' + play.replace("<button", '<button class="overlay" aria-controls="clip"'),
      '<video controls style="pointer-events:none"></video>' +
        play.replace("<button", '<button style="position:absolute;inset:0;background:transparent"')
    ]) {
      await mount(content);
      assert.ok((await player("probe")).ok, content);
      await open(player);
      assert.equal(await page.locator("article:popover-open").count(), 1, content);
      const control = page.locator("article button").first();
      await control.click();
      assert.equal(await control.getAttribute("data-hit"), "1", content);
      await player("stop");
      await page.locator("article").evaluate(el => el.remove());
    }
    for (const content of [
      "<video></video>" + play, '<video></video><input type="range">',
      '<video></video><button aria-label="Full screen chat preferences">Chat</button>',
      '<video></video><button aria-label="전체화면 시 채팅 보이기">Chat</button>',
      '<video></video><button aria-label="재생 속도">1x</button>' + mute,
      '<video></video><div class="chat"><button title="Show fullscreen chat">Chat</button></div>',
      "<video></video><aside>" + bar + "</aside>",
      '<section><video></video></section><footer><button title="Fullscreen">More</button></footer>',
      '<div class="card"><video></video></div><div class="card"><video></video></div>' + bar
    ]) {
      await mount(content);
      assert.equal((await player("probe")).ok, false, content);
      await page.locator("article").evaluate(el => el.remove());
    }
  });
  console.log("PASS custom media signals, linked controls, player footer and native click layer exclude unrelated page controls");

  await fixture("custom.example/native", css + '<article><video muted controls playsinline></video></article>',
    async ({page, player}) => {
      const video = page.locator("video");
      await video.evaluate(async el => {
        const canvas = document.createElement("canvas");
        el.srcObject = canvas.captureStream(2);
        canvas.getContext("2d").fillRect(0,0,50,40);
        await el.play();
      });
      await open(player);
      assert.equal(await page.locator("video[controls]:popover-open").count(), 1);
      await video.click();
      await page.waitForFunction(() => document.querySelector("video").paused);
      await video.evaluate(el => el.srcObject.getTracks().forEach(track => track.stop()));
    });
  console.log("PASS a trusted click pauses a playing native video without a custom controller");

  for (const mode of ["shadow", "slotted", "nested"]) {
    await fixture("custom.example/control-" + mode, css + "<article></article>", async ({page, player}) => {
      await page.locator("article").evaluate((host, {mode, bar}) => {
        const root = host.attachShadow({mode:"open"});
        const video = '<video width="400" height="220" slot="picture"></video>';
        const controls = bar.replace("<div", '<div slot="tools" style="position:absolute;bottom:0;left:0"');
        if (mode === "slotted") {
          host.innerHTML = video + controls;
          root.innerHTML = '<slot name="picture"></slot><slot name="tools"></slot>';
        } else {
          root.innerHTML = video + (mode === "nested" ? "<x-controls></x-controls>" : controls);
          if (mode === "nested") root.querySelector("x-controls").attachShadow({mode:"open"}).innerHTML = controls;
        }
      }, {mode, bar});
      await open(player);
      assert.equal(await page.locator("article:popover-open").count(), 1, mode);
      await clickMute(page);
    });
  }
  console.log("PASS direct and nested open shadow controls and separate media/control slots stay clickable");

  await fixture("custom.example/shared-slot", css + '<article><video slot=main></video>' +
      '<div slot=main class=control-bar>' + mute + '</div></article>', async ({page, player}) => {
    await page.locator("article").evaluate(el => {
      el.attachShadow({mode:"open"}).innerHTML = "<slot name=main></slot>";
    });
    await open(player);
    assert.deepEqual(await page.locator("video").evaluate(el => [el.getBoundingClientRect().bottom,
      el.nextElementSibling.getBoundingClientRect().top].map(v => innerHeight - v)), [40, 40]);
    await clickMute(page);
  });
  console.log("PASS a projected video and a flow control bar sharing the same slot both fit");

  await fixture("custom.example/late-controls", css + '<article><video controls></video></article>',
    async ({page, player}) => {
      for (const delayedLabel of [false, true]) {
        await open(player);
        assert.equal(await page.locator("video:popover-open").count(), 1);
        await page.locator("video").evaluate(el => { el.controls = false; });
        await page.waitForTimeout(170);
        await page.locator("article").evaluate((el, {bar, delayedLabel}) => {
          el.insertAdjacentHTML("beforeend", delayedLabel
            ? '<div class="overlay"><button></button><span aria-label="Volume"></span></div>' : bar);
        }, {bar, delayedLabel});
        if (delayedLabel) {
          await page.waitForTimeout(170);
          await page.locator("article .overlay").evaluate(el => {
            const button = el.querySelector("button");
            button.setAttribute("aria-label", "Play");
            button.textContent = "Play";
            button.onclick = e => { if (e.isTrusted) button.dataset.hit = "1"; };
            el.querySelector("span").setAttribute("role", "slider");
          });
        }
        await page.locator("article:popover-open").waitFor();
        const control = page.locator("article button");
        await control.click();
        assert.equal(await control.getAttribute("data-hit"), "1");
        await player("stop");
        await page.locator("article").evaluate(el => {
          el.querySelector(".overlay").remove();
          el.querySelector("video").controls = true;
        });
      }
    });
  console.log("PASS active native video adopts inserted controls and late roles and labels without manual reselection");

  await fixture("www.youtube.com/watch?v=width", css +
    '<article id="movie_player"><video></video><div class="ytp-chrome-bottom overlay"></div></article>' +
    '<article class="html5-video-player" style="width:240px"><video></video><div class="ytp-chrome-bottom overlay"></div></article>',
    async ({page, player, evaluate}) => {
      await page.setViewportSize({width:800, height:460});
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      // Model players which cache pixel positions only on window.resize,
      // alongside a controller already reacting to its own ResizeObserver.
      await page.evaluate(() => {
        const players = [...document.querySelectorAll("article")];
        window.widths = [];
        const measure = event => {
          const values = players.map(el => el.clientWidth);
          if (event && !event.isTrusted) widths.push(values);
          players.forEach((el, index) => { el.lastChild.style.width = values[index] + "px"; });
        };
        measure();
        window.addEventListener("resize", measure);
        const observer = new ResizeObserver(entries => {
          for (const {target, contentRect} of entries) target.lastChild.dataset.measured = contentRect.width;
        });
        players.forEach(el => observer.observe(el));
      });
      const settled = () => page.waitForFunction(() => [...document.querySelectorAll("article")].every(el =>
        el.lastChild.clientWidth === el.clientWidth && Number(el.lastChild.dataset.measured) === el.clientWidth));
      await open(player);
      await settled();
      await player("config", {fullscreen:true});
      await page.locator("#movie_player").evaluate(el => {
        el.classList.toggle("controls-visible");
        // A site edit is repaired while active, then becomes the restored width.
        el.style.width = "448px";
      });
      await page.waitForFunction(() => document.querySelector("#movie_player").style.width === "100%");
      await player("reselect");
      await page.locator("article.html5-video-player:popover-open").waitFor();
      await settled();
      assert.deepEqual(await page.evaluate(() => widths), [[800,240], [448,800]]);
      await player("stop");
      assert.deepEqual(await page.evaluate(() => widths), [[800,240], [448,800], [448,240]]);
      await settled();

      await page.locator("article.html5-video-player").evaluate(el => el.remove());
      await page.evaluate(() => { widths.length = 0; });
      await open(player);
      await settled();
      await player("reselect");
      await page.setViewportSize({width:780, height:460});
      await settled();
      await page.waitForTimeout(180);
      assert.equal(await page.evaluate(() => widths.length), 1);
      await player("stop");
      // Repeated synchronous open/stop must not leak an earlier queued event.
      await evaluate("broadcastPlayer.start(true);broadcastPlayer.stop();0");
      const count = await page.evaluate(() => widths.length);
      await page.waitForTimeout(180);
      assert.equal(await page.evaluate(() => widths.length), count);
    });
  console.log("PASS one resize per document updates cached bars on entry, reselect and restore with no repair or delayed echoes");

  await fixture("custom.example/frame-resize", "<main></main>", async ({page, player}) => {
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.srcdoc = '<article class="video-js" style="width:200px"><video></video><div></div></article>';
      document.querySelector("main").append(frame);
    });
    const article = page.frameLocator("iframe").locator("article");
    await article.evaluate(el => {
      window.adjustments = 0;
      window.addEventListener("resize", event => {
        if (!event.isTrusted) window.adjustments++;
        el.lastChild.style.width = el.clientWidth + "px";
      });
      el.lastChild.style.width = "200px";
    });
    await open(player);
    await page.waitForFunction(() => {
      const el = document.querySelector("iframe").contentDocument.querySelector("article");
      return el.clientWidth === innerWidth && el.lastChild.clientWidth === el.clientWidth;
    });
    assert.ok(await article.evaluate(() => window.adjustments <= 1));
    await player("stop");
    await page.waitForFunction(() => {
      const el = document.querySelector("iframe").contentDocument.querySelector("article");
      return el.clientWidth === 200 && el.lastChild.clientWidth === 200;
    });
    assert.ok(await article.evaluate(() => window.adjustments <= 2));
  });
  console.log("PASS a dynamically inserted same-origin frame recalculates its own controls during open and restore");
}

// Exercise the registered content script directly in a real isolated world.
// No service worker mock is needed for incoming player commands.
async function exerciseControlInteraction(fixture) {
  const base = '<article class="video-js" style="position:relative;width:400px;height:220px"><video></video>' +
    '<button id="open" aria-label="Quality" style="position:absolute;bottom:10px;left:15px">Quality</button></article>';
  const fixed = "position:fixed;top:120px;left:130px;width:180px;height:70px";
  await fixture("custom.example/linked-menu", base +
    '<section id="owner"><div id="menu" role="menu" hidden style="' + fixed + '">' +
    '<button id="quality" onclick="if(event.isTrusted)this.dataset.hit=1">HD</button></div></section>' +
    '<aside id="chat">chat</aside><div id="ads" role="menu">ad</div>', async ({page, player, evaluate}) => {
    const menu = page.locator("#menu"), trigger = page.locator("#open");
    const checkOwner = async hidden => {
      await page.waitForFunction(hidden => document.querySelector("#owner").style.contentVisibility ===
        (hidden ? "hidden" : ""), hidden);
    };
    await trigger.evaluate(el => {
      el.setAttribute("aria-controls", "menu");
      el.onclick = () => { document.querySelector("#menu").hidden = false; };
    });
    const raw = await menu.getAttribute("style");
    assert.ok((await player("open")).ok);
    await evaluate('globalThis.commands=[];chrome.runtime.sendMessage=async m=>{commands.push(m);return {ok:true}};0');
    await checkOwner(true);
    for (const link of ["aria-controls", "aria-owns"]) {
      await trigger.evaluate((el, link) => {
        el.removeAttribute("aria-controls");
        el.setAttribute(link, "menu");
      }, link);
      await trigger.click();
      await page.locator("#menu:popover-open").waitFor();
      await checkOwner(false);
      assert.deepEqual(await menu.evaluate(el => {
        const {x,y,width,height} = el.getBoundingClientRect();
        return [x,y,width,height,document.querySelector("#chat").style.contentVisibility,
          document.querySelector("#ads").style.contentVisibility];
      }), [130,120,180,70,"hidden","hidden"]);
      await page.locator("#quality").click();
      assert.equal(await page.locator("#quality").getAttribute("data-hit"), "1");
      await page.keyboard.press("Escape");
      assert.deepEqual(await evaluate("commands"), []);
      await menu.evaluate(el => { el.hidden = true; });
      await checkOwner(true);
      assert.equal(await menu.getAttribute("popover"), null);
      assert.equal(await menu.getAttribute("style"), raw);
    }
    await trigger.click();
    await page.locator("#menu:popover-open").waitFor();
    await player("toggleBgBypass");
    await page.locator("#quality").click();
    await player("toggleBgBypass");
    await menu.evaluate(el => el.style.setProperty("color","red","important"));
    await player("stop");
    assert.deepEqual(await menu.evaluate(el => [el.hasAttribute("popover"),el.style.color,
      el.style.getPropertyPriority("color"),el.parentNode.style.contentVisibility]), [false,"red","important",""]);
    assert.equal(await menu.evaluate(el => el.getAttributeNames().some(k=>k.startsWith("data-broadcast-layout-"))),false);
    console.log("PASS linked fixed menu keeps coordinates, trusted actions, focus, site edits and isolated background suspension");
  });

  await fixture("custom.example/reused-menu", base + '<section id=owner><div id=reused hidden style="' +
    fixed + '"><button id=nested>More</button></div></section><section id=other></section><aside>Chat</aside>',
    async ({page, player}) => {
      await page.evaluate(fixed => {
        const popup = document.querySelector("#reused");
        popup.addEventListener("beforetoggle", event => {
          popup.dataset.cancelled = "yes";
          event.preventDefault();
        }, {once:true});
        document.querySelector("#open").onclick = () => { popup.hidden = false; };
        document.querySelector("#nested").onclick = () => {
          const child = document.createElement("div");
          child.setAttribute("role", "listbox");
          child.id = "child";
          child.style.cssText = fixed + ";top:220px";
          child.innerHTML = "<button>720p</button>";
          child.firstChild.onclick = e => { if (e.isTrusted) child.dataset.hit = "yes"; };
          document.querySelector("#other").append(child);
        };
      }, fixed);
      await player("open");
      await page.locator("#open").click();
      const popup = page.locator("#reused");
      await page.waitForFunction(() => document.querySelector("#reused").dataset.cancelled === "yes");
      assert.equal(await popup.getAttribute("popover"), null);
      assert.equal(await popup.getAttribute("style"), fixed);
      await popup.evaluate(el => { el.hidden = true; });
      await page.locator("#open").click();
      await page.locator("#reused:popover-open").waitFor();
      await page.locator("#nested").click();
      await page.locator("#child:popover-open").waitFor();
      await page.locator("#child button").click();
      assert.equal(await page.locator("#child").getAttribute("data-hit"), "yes");
      await page.locator("#child").evaluate(el => document.querySelector("#owner").append(el));
      await page.waitForFunction(() => document.querySelector("#other").style.contentVisibility === "hidden");
      await popup.evaluate(el => { el.hidden = true; });
      await page.waitForFunction(() => document.querySelector("#owner").style.contentVisibility === "hidden");
      assert.equal(await page.locator("#owner [popover]").count(), 0);
      assert.equal(await page.locator("aside").evaluate(el => el.style.contentVisibility), "hidden");
      console.log("PASS reused unlinked menus recover after cancelled promotion and release moved nested popups");
    });

  await fixture("custom.example/new-menus", base + "<section id=owner></section><aside id=chat></aside>",
    async ({page, player, evaluate}) => {
      await page.evaluate(fixed => {
        const el = document.querySelector("#open");
        window.spawn = role => {
          const popup = document.createElement("div");
          if (role) popup.setAttribute("role", role);
          popup.id = "floating";
          popup.setAttribute("style",fixed);
          popup.innerHTML = "<button id=item>720p</button>";
          popup.firstChild.onclick = e => { if (e.isTrusted) popup.dataset.hit = "yes"; };
          document.querySelector("#owner").append(popup);
        };
        el.onclick = () => spawn(el.dataset.role);
        el.oncontextmenu = e => { e.preventDefault(); spawn("dialog"); };
      }, fixed);
      await player("open");
      await evaluate("globalThis.sent=[];chrome.runtime.sendMessage=async m=>{sent.push(m.action);return {ok:true}};0");
      const trigger = page.locator("#open");
      for (const role of ["", "menu", "listbox", "dialog"]) {
        await trigger.evaluate((el, role) => { el.dataset.role = role; }, role);
        if (role === "listbox") await trigger.press("Enter");
        else await trigger.click({button:role === "dialog" ? "right" : "left"});
        const popup = page.locator("#floating:popover-open");
        await popup.waitFor();
        await page.locator("#item").click();
        assert.equal(await popup.getAttribute("data-hit"), "yes");
        await popup.evaluate(el => { window.removed = el; el.remove(); });
        await page.waitForFunction(() => !removed.hasAttribute("popover") &&
          document.querySelector("#owner").style.contentVisibility === "hidden");
        assert.equal(await page.evaluate(() => removed.getAttribute("style")), fixed);
      }
      // No trigger, no promotion. Closing the native UI belongs to the page.
      await page.mouse.click(450, 200);
      await page.evaluate(() => spawn("menu"));
      assert.equal(await page.locator("#floating").getAttribute("popover"),null);
      await page.locator("#floating").evaluate(el => el.remove());
      await page.evaluate(() => {
        document.querySelector("#owner").innerHTML = '<dialog><button aria-label="Fullscreen">Details</button></dialog>';
        document.querySelector("dialog").showModal();
      });
      await page.locator("dialog button").click();
      await page.keyboard.press("Escape");
      await page.locator("dialog[open]").waitFor({state:"detached"});
      assert.deepEqual(await evaluate("sent"),[]);
      await page.evaluate(() => {
        const d = document.querySelector("dialog");
        d.show();
        d.focus();
      });
      const hit = el => {
        const r = el.getBoundingClientRect();
        return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
      };
      assert.equal(await page.locator("dialog button").evaluate(hit), false);
      await page.keyboard.press("Escape");
      assert.deepEqual(await evaluate("sent.splice(0)"),["restore"]);
      assert.equal(await page.locator("dialog").getAttribute("popover"),null);
      await page.evaluate(() => {
        const d = document.querySelector("dialog");
        d.close();
        document.querySelector("article").append(d);
        d.style.cssText = "position:absolute;top:80px;left:20px";
        d.show();
      });
      assert.equal(await page.locator("dialog button").evaluate(hit), true);
      await page.keyboard.press("Escape");
      assert.deepEqual(await evaluate("sent"),[]);
      console.log("PASS covered non-modal dialogs yield Escape and hit-tested foreground dialogs keep it");
      await page.evaluate(() => document.querySelector("dialog").close());
      await player("stop");
      await page.evaluate(() => {
        document.querySelector("#owner").innerHTML = "<div id=site popover=manual><button>HD</button></div>";
        document.querySelector("#site").showPopover();
      });
      await player("open");
      assert.equal(await page.locator("#site button").evaluate(hit), false);
      await page.keyboard.press("Escape");
      assert.deepEqual(await evaluate("sent.splice(0)"),["restore"]);
      await page.locator("#site").evaluate(el => { el.hidePopover(); el.showPopover(); });
      assert.equal(await page.locator("#site button").evaluate(hit), true);
      await page.keyboard.press("Escape");
      assert.deepEqual(await evaluate("sent"),[]);
      await player("stop");
      assert.equal(await page.locator('#site[popover="manual"]:popover-open').count(),1);
      console.log("PASS trusted click, keyboard and context menus release on removal and preserve site popovers and dialogs");
    });

  for (const [route, playerAttr, buttonAttr, names] of [
    ["www.youtube.com/watch?v=shortcuts", "id=movie_player", "class=ytp-fullscreen-button",
      ["Full screen keyboard shortcut f", "전체 화면 단축키 f", "Watch in fullscreen"]],
    ["chzzk.naver.com/live/a", "class=pzp", "class=pzp-pc-fullscreen-button", ["전체화면으로 보기"]],
    ["www.twitch.tv/abc", "class=video-player", "data-a-target=player-fullscreen-button", ["전체화면 전환"]],
    ["play.sooplive.com/abc/123", "id=player", "class=btn_fullScreen_mode", ["동영상 전체화면으로 보기"]]
  ]) {
    await fixture(route, '<article ' + playerAttr + '><video></video><button ' + buttonAttr +
      ' style="position:absolute;bottom:20px;left:15px">Full</button></article>', async ({page, player, evaluate}) => {
      const button = page.locator("article button");
      await button.evaluate(el => {
        window.hits = [];
        el.onclick = e => { if (e.isTrusted) hits.push(el.ariaLabel); };
      });
      assert.ok((await player("open")).ok);
      await evaluate("globalThis.sent=[];chrome.runtime.sendMessage=async m=>{sent.push(m.action);return {ok:true}};0");
      const click = async label => {
        await button.evaluate((el, label) => { el.ariaLabel = label; }, label);
        await button.click();
      };
      for (const name of names) await click(name);
      const expected = names.map(() => "restore");
      assert.deepEqual(await evaluate("sent"), expected, route);
      assert.deepEqual(await page.evaluate(() => hits), [], route);
      if (route.startsWith("www.youtube.com")) await button.evaluate(el => { el.className = "fullscreen-icon"; });
      const other = ["Mute", "Seek", "Play", "Fullscreen (Settings)", "Full screen chat preferences",
        "전체화면 시 채팅 보이기", "PiP", "Picture-in-Picture", "Theater mode", "극장 모드", "미니 플레이어", "설정"];
      for (const name of other) await click(name);
      assert.deepEqual(await page.evaluate(() => hits), other, route);
      assert.deepEqual(await evaluate("sent"), expected, route);
    });
  }
  console.log("PASS platform fullscreen buttons accept localized labels and shortcuts but pass conflicting actions to the site");

  await fixture("www.youtube.com/watch?v=clicks",
    '<article id=movie_player style="position:relative;width:400px;height:220px"><video></video>' +
    '<div role=toolbar style="position:absolute;top:0;left:0;width:100%;height:36px">' +
    '<button id=top style="position:absolute;top:3px;left:30%;width:40%;height:30px">Share</button>' +
    '</div>' +
    '<button id=action style="position:absolute;bottom:20px;left:15px"><span class=fullscreen-icon>Icon</span></button>' +
    '</article>', async ({page, player, evaluate}) => {
      await page.evaluate(() => {
        window.hits = [];
        for (const button of document.querySelectorAll("button")) button.onclick = e => {
          if (e.isTrusted) hits.push(button.ariaLabel || button.textContent);
        };
      });
      await player("open");
      await evaluate("globalThis.sent=[];chrome.runtime.sendMessage=async m=>{sent.push(m.action);return {ok:true}};0");
      const hint = page.locator("body>div:popover-open");
      const center = page.viewportSize().width / 2;
      await page.mouse.move(2, 49);
      assert.equal(await hint.count(),0);
      await page.mouse.down();
      await page.mouse.move(2, 6);
      assert.equal(await hint.count(),0);
      await page.mouse.up();
      await page.mouse.move(center, 8);
      assert.equal(await hint.count(),0);
      await page.mouse.click(center, 8);
      assert.equal(await hint.count(),0);
      assert.equal(await page.evaluate(() => document.elementFromPoint(5, 8).matches('[role=toolbar]')), true);
      await page.mouse.move(5, 8);
      assert.equal(await hint.count(),1);
      await page.mouse.move(5, 100);
      assert.equal(await hint.count(),0);
      await page.mouse.move(5, 48);
      assert.equal(await hint.count(),1);
      await page.mouse.move(5, 100);
      console.log("PASS the mini bar opens in empty toolbar space through y=48 and stays closed over the toolbar button");
      const labels = ["Mute","Volume","Fullscreen (Settings)","Settings","Theater mode","PiP","자막","화질"];
      for (const label of labels) {
        await page.locator("#action").evaluate((el, label) => { el.ariaLabel = label; }, label);
        await page.locator("#action span").click();
      }
      assert.deepEqual(await page.evaluate(()=>hits),["Share", ...labels]);
      await page.evaluate(()=>window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",isComposing:true})));
      assert.deepEqual(await evaluate("sent"),[]);
      await page.locator("#action").evaluate(el => { el.ariaLabel="Fullscreen (f)"; });
      await page.locator("#action span").click();
      await page.keyboard.press("Escape");
      assert.deepEqual(await evaluate("sent"),["restore","restore"]);
      console.log("PASS the top edge, drag, IME and nested icons preserve site controls and exact fullscreen still restores");
    });

  await fixture("custom.example/slot-cost", '<article class=video-js><video controls slot=media></video></article>',
    async ({page, player, evaluate}) => {
      await page.locator("article").evaluate(el => {
        el.attachShadow({mode:"open"}).innerHTML = '<slot name="media"></slot><slot name="next"></slot>';
      });
      await player("open");
      await page.waitForTimeout(250);
      await evaluate('globalThis.costs={stars:0,width:0};' +
        'for(const proto of [Document.prototype,DocumentFragment.prototype,Element.prototype]){' +
        'const query=proto.querySelectorAll;proto.querySelectorAll=function(s){if(s==="*")costs.stars++;return query.call(this,s)}}' +
        'const get=CSSStyleDeclaration.prototype.getPropertyValue;CSSStyleDeclaration.prototype.getPropertyValue=function(k){' +
        'if(k==="width")costs.width++;return get.call(this,k)};0');
      await page.locator("article").evaluate(el => {
        el.insertAdjacentHTML("beforeend",'<span slot=media class=badge>chat</span>');
      });
      await page.waitForTimeout(230);
      await page.locator(".badge").evaluate(el => el.remove());
      await page.waitForTimeout(230);
      assert.deepEqual(await evaluate("costs"),{stars:0,width:0});
      await page.locator("video").evaluate(el => { el.slot = "next"; });
      await page.waitForTimeout(250);
      assert.ok(await evaluate("costs.stars > 0"));
      assert.equal(await page.locator("article:popover-open").count(),1);
      console.log("PASS same-slot badge insert and removal cost 0 full scans and 0 width reads, actual reassignment rediscovers");
    });
}

async function exerciseAdaptiveLayout(fixture) {
  const css = `<style>
    body{margin:0} article{position:relative;width:480px;height:270px}
    video{display:block;width:100%;height:230px}
    .controls{height:40px;display:flex;align-items:end}
  </style><style id=layout></style>`;
  const markup = css + '<article class=video-js><video muted></video>' +
    '<div class=controls><button id=mute aria-label=Mute>Mute</button></div></article>';
  await fixture("custom.example/geometry", markup, async ({page, player, evaluate}) => {
    await page.setViewportSize({width:800, height:460});
    const sheet = rules => page.locator("#layout").evaluate((el, rules) => { el.textContent = rules; }, rules);
    const video = page.locator("video");
    const geometry = () => video.evaluate(el => {
      const v = el.getBoundingClientRect(), m = document.querySelector("#mute"), r = m.getBoundingClientRect();
      return [v.x, v.y, v.width, v.height, document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) === m];
    });
    await video.evaluate(async el => {
      const canvas = document.createElement("canvas");
      canvas.width = 360;
      canvas.height = 640;
      el.srcObject = canvas.captureStream(1);
      canvas.getContext("2d").fillRect(0,0,360,640);
      await el.play();
    });
    await evaluate(`globalThis.scans = 0;
      const query = document.querySelectorAll;
      document.querySelectorAll = function(s) { if (s === "*") scans++; return query.call(this,s); }; 0`);
    await sheet("article{display:flex;flex-direction:column}");
    await page.locator("article").evaluate(el => el.addEventListener("beforetoggle",
      event => event.preventDefault(), {once: true}));
    assert.equal((await player("open")).ok, false);
    for (const direction of ["row","row-reverse"]) {
      await sheet(`article{display:flex;flex-direction:` + direction + `}
        video{flex:1;min-width:0;height:100%}.controls{width:120px;height:100%;flex:none}`);
      assert.ok((await player("open")).ok);
      await evaluate("scans=0");
      await page.waitForTimeout(480);
      assert.deepEqual(await geometry(), [direction === "row" ? 0 : 120,0,680,460,true]);
      assert.equal(await evaluate("scans"), 0);
      await player("stop");
    }
    await sheet("article{display:grid;grid-template-columns:minmax(0,1fr) 120px}" +
      "video,.controls{height:100%}");
    assert.ok((await player("open")).ok);
    assert.deepEqual(await geometry(), [0,0,680,460,true]);
    assert.equal(await page.locator("article").evaluate(el => el.style.gridTemplateRows),"");
    await player("stop");

    // Force an otherwise valid vertical layout to collapse only on promotion.
    await sheet("article{display:flex;flex-direction:column}article[popover] .controls{height:100%;flex:none}");
    assert.equal((await player("open")).ok, false);
    assert.equal(await page.locator(":popover-open").count(), 0);
    assert.equal(await video.getAttribute("style"), null);
    assert.ok((await player("start")).ok);
    assert.equal((await player("open")).ok, false);
    await evaluate("scans=0");
    await page.waitForTimeout(520);
    assert.equal(await evaluate("scans"),0);
    assert.equal(await page.locator("article:popover-open").count(),0);
    assert.ok((await geometry())[3] > 0);
    await page.mouse.move(30,36);
    assert.equal(await page.locator("body > div:popover-open").count(),1,"layout rollback keeps the bar available");
    await page.mouse.move(30,150);
    await sheet("article{display:flex;flex-direction:column}");
    await page.locator("article:popover-open").waitFor();
    assert.deepEqual(await geometry(), [0,0,800,420,true]);
    await player("stop");
    console.log("PASS A01 fresh geometry after cancelled promotion, both rail directions and self-collapse recovery");

    for (const centered of [false,true]) {
      await sheet("video{position:absolute;" + (centered ? "top:50%;left:50%;transform:translate(-50%,-50%);height:100%" :
        "top:0;bottom:40px;height:calc(100% - 40px)") + "}.controls{position:absolute;bottom:0}");
      const original = await geometry();
      assert.ok((await player("open")).ok);
      assert.deepEqual(await geometry(), [0,0,800,centered ? 460 : 420,true]);
      await player("stop");
      assert.deepEqual(await geometry(), original);
    }
    console.log("PASS A02 portrait video reserves both insets without treating centered transforms as a bottom bar");

    await sheet(`article{display:grid;grid-template-rows:minmax(0,1fr) 40px}
      @media(max-width:600px){article{grid-template-rows:minmax(0,1fr) 84px}.controls{height:84px}}`);
    assert.ok((await player("open")).ok);
    assert.deepEqual(await geometry(), [0,0,800,420,true]);
    await page.setViewportSize({width:540,height:460});
    await page.waitForFunction(() => document.querySelector("video").clientHeight === 376);
    await video.evaluate(el => { el.style.width = "101px"; });
    await page.waitForFunction(() => document.querySelector("video").style.width === "100%");
    assert.deepEqual(await geometry(), [0,0,540,376,true]);
    await sheet("@media(max-width:600px){.controls{position:absolute;bottom:0}}");
    await page.waitForFunction(() => document.querySelector("video").clientHeight === 460);
    await page.setViewportSize({width:800,height:460});
    await page.waitForFunction(() => document.querySelector("video").clientHeight === 420);
    assert.deepEqual(await geometry(), [0,0,800,420,true]);
    await player("stop");
    assert.equal(await video.evaluate(el => el.style.width), "101px");
    console.log("PASS A03 viewport and stylesheet changes remeasure grid and overlay layout, preserving site edits");

    await video.evaluate(el => {
      el.style.removeProperty("width");
      el.insertAdjacentHTML("beforebegin", '<div id=top class=controls><button>Settings</button></div>');
    });
    for (const top of [false,true]) {
      await sheet((top ? "" : "#top{display:none}") + "article{display:grid;grid-template-rows:" +
        (top ? "40px " : "") + "minmax(0,calc(50% + 55px)) auto}");
      assert.ok((await player("open")).ok);
      assert.deepEqual(await geometry(), [0,top ? 40 : 0,800,top ? 380 : 420,true]);
      assert.match(await page.locator("article").evaluate(el => el.style.gridTemplateRows), /1fr/);
      await player("stop");
    }
    console.log("PASS A04 hidden flow siblings and nested calc tracks preserve the visible rows");
    for (const [rows, y, height] of [["repeat(2, 90px)", 0, 370], ["repeat(3, minmax(0, 70px))", 70, 320]]) {
      await sheet((y ? "" : "#top{display:none}") + "article{display:grid;grid-template-rows:" + rows + "}");
      assert.ok((await player("open")).ok);
      assert.deepEqual(await geometry(), [0,y,800,height,true], rows);
      await player("stop");
      assert.equal(await page.locator("article").evaluate(el => el.style.gridTemplateRows), "");
    }
    console.log("PASS repeated grid rows expand only the video track and restore the original template");
  });

  await fixture("custom.example/optional-stage", css + '<section><article class=video-js style="visibility:visible">' +
    '<video></video></article><div class=vjs-control-bar><button>Mute</button></div></section>',
    async ({page, player}) => {
      const outer = page.locator("section");
      for (const popover of [false, true]) {
        await outer.evaluate((el, popover) => {
          el.style.visibility = popover ? "visible" : "hidden";
          if (popover) { el.popover = "manual"; el.showPopover(); }
        }, popover);
        assert.ok((await player("open")).ok);
        assert.equal(await page.locator("article:popover-open").count(), 1);
        assert.equal(await page.locator("video").evaluate(el => el.clientWidth === innerWidth), true);
        await player("stop");
        assert.equal(await outer.evaluate(el => el.matches(":popover-open")), popover);
      }
    });
  console.log("PASS unavailable outer control stages preserve a visible player and leave site popovers intact");

  await fixture("custom.example/cancel-outer", css + '<section><article class=video-js><video></video>' +
    '<div class=controls><button>Mute</button></div></article><div class=vjs-control-bar><button>Play</button></div></section>',
    async ({page, player}) => {
      const outer = page.locator("section");
      await outer.evaluate(el => {
        el.addEventListener("beforetoggle", e => {
          if (e.target !== el || e.newState !== "open") return;
          el.dataset.cancelled = "yes";
          e.preventDefault();
        });
      });
      const result = await player("open");
      assert.ok(result.ok, result.message);
      assert.equal(await outer.getAttribute("data-cancelled"), "yes");
      assert.equal(await outer.getAttribute("popover"), null);
      assert.equal(await outer.getAttribute("style"), null);
      assert.equal(await page.locator("article:popover-open").count(), 1);
      assert.equal(await page.locator("video").evaluate(el => el.clientWidth === innerWidth), true);
      await page.locator("article button").click();
      await player("stop");
      assert.equal(await page.locator("[popover], article[style], video[style]").count(), 0);
      console.log("PASS cancelling only the outer stage keeps the visible inner player and its toolbar usable");
    });

  await fixture("custom.example/shared-geometry", markup, async ({page, player, evaluate}) => {
    await page.setViewportSize({width:720, height:450});
    const sheet = rules => page.locator("#layout").evaluate((el, text) => { el.textContent = text; }, rules);
    const video = page.locator("video");
    const geometry = () => video.evaluate(el => {
      const v = el.getBoundingClientRect(), m = document.querySelector("#mute"), r = m.getBoundingClientRect();
      return [v.x, v.y, v.width, v.height, document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) === m,
        el.style.getPropertyPriority("width")];
    });
    for (const [layout, width, height] of [
      ["article{display:flex;flex-flow:row wrap}.controls{width:100%;flex:none}", 720, 410],
      ["article{display:grid;grid-template-columns:1fr 120px;grid-template-rows:270px}video,.controls{height:100%}",600,450],
      ["article{display:grid;grid-template-columns:1fr 120px;grid-template-rows:270px 30px}video,.controls{height:100%}",600,420]
    ]) {
      await sheet(layout);
      assert.ok((await player("open")).ok, layout);
      assert.deepEqual(await geometry(), [0,0,width,height,true,"important"], layout);
      await player("stop");
    }
    console.log("PASS a wrapped full-width flex bar stays below the picture and only the shared grid row expands");

    const overlay = ".controls{position:absolute;bottom:0;left:0;z-index:2}";
    for (const css of ["transform:scale(1.25)", "left:80px", "top:50%;bottom:0;transform:translateY(-50%)",
      "left:50%;right:0;transform:translateX(-50%)"]) {
      await sheet(overlay + "video{position:absolute;" + css + "}");
      assert.ok((await player("open")).ok, css);
      assert.deepEqual(await geometry(), [0,0,720,450,true,"important"], css);
      await player("stop");
    }
    await sheet(overlay + "video{position:absolute;inset:0 160px 0 0}" +
      "article.expanded video,article:has(.controls[hidden]) video{right:0}");
    await evaluate("globalThis.scans=0; const query=document.querySelectorAll;" +
      "document.querySelectorAll=function(s){if(s==='*')scans++;return query.call(this,s)};0");
    assert.ok((await player("open")).ok);
    assert.deepEqual(await geometry(), [0,0,560,450,true,"important"]);
    await evaluate("scans=0");
    for (const expanded of [true, false]) {
      await page.locator("article").evaluate((el, value) => el.classList.toggle("expanded", value), expanded);
      await page.waitForFunction(width => document.querySelector("video").clientWidth === width, expanded ? 720 : 560);
    }
    for (const hidden of [true, false]) {
      await page.locator(".controls").evaluate((el, value) => { el.hidden = value; }, hidden);
      await page.waitForFunction(width => document.querySelector("video").clientWidth === width, hidden ? 720 : 560);
    }
    await video.evaluate(el => { el.style.right = "0px"; });
    await page.waitForFunction(() => document.querySelector("video").clientWidth === 720);
    assert.equal(await evaluate("scans"), 0);
    await player("stop");
    assert.equal(await video.evaluate(el => el.style.right), "0px");
    await video.evaluate(el => {
      const wrapper = document.createElement("section");
      wrapper.style.cssText = "position:absolute;top:25px;transform:scale(1.25)";
      el.before(wrapper);
      wrapper.append(el);
    });
    await sheet(overlay + "video{position:relative;z-index:100}");
    assert.ok((await player("open")).ok);
    assert.deepEqual(await geometry(), [0,0,720,450,true,"important"]);
    await player("stop");
    assert.equal(await page.locator("section").evaluate(el => el.style.top), "25px");
    console.log("PASS centered, offset and scaled shared surfaces fit; inset repairs preserve stacking and site edits");
  });
}

async function exerciseCustomCompatibility(fixture) {
  const css = '<style>article{position:relative;width:480px;height:270px}video{display:block;width:100%;height:220px}' +
    '.row{position:absolute;bottom:0;left:0;height:36px;width:100%}.action{display:inline-block;padding:5px}</style>';
  const video = '<video></video>';
  await fixture("custom.example/light-slot", css + '<article><slot><video controls></video>' +
    '<div class=controls><button onclick="if(event.isTrusted)this.dataset.hit=1">Mute</button></div></slot></article>',
    async ({page, player}) => {
      for (const method of ["probe", "open"]) {
        const result = await player(method);
        assert.ok(result.ok, result.message);
      }
      assert.equal(await page.locator("video").evaluate(el => el.clientWidth === innerWidth), true);
      await page.locator("slot button").click();
      assert.equal(await page.locator("slot button").getAttribute("data-hit"), "1");
      await player("stop");
      assert.equal(await page.locator("slot[popover], slot[style], article[style]").count(), 0);
      console.log("PASS a light DOM slot without a shadow host supports both the video and the local controls");
    });

  await fixture("custom.example/legacy", css + "<article></article>", async ({page, player, evaluate}) => {
    const shell = page.locator("article");
    await evaluate("globalThis.calls=[];chrome.runtime.sendMessage=async m=>{calls.push(m.action);return {ok:true}};0");
    for (const [library, controls, action] of [
      ["", "", '<button aria-label="Watch in fullscreen">Full</button>'],
      ["", "", '<button data-plyr="fullscreen" title="Plein écran">⛶</button>'],
      ["", "", '<div title="전체화면으로 전환">⛶</div>'],
      ["", "", '<span aria-label="Enter fullscreen mode">⛶</span>'],
      ["", "", '<button><span>Fullscreen (Alt+Enter)</span></button>'],
      ...["풀스크린", "화면 확대", "全画面", "フルスクリーン", "全屏"].map(name => ["", "", "<button>" + name + "</button>"]),
      ["", "", '<div class="vjs-fullscreen-control"><span>⛶</span></div>'],
      ["xgplayer", "xgplayer-controls", '<xg-icon class=xgplayer-fullscreen>⛶</xg-icon>'],
      ["ovenplayer", "op-controls-container", '<div class=op-fullscreen-button>⛶</div><div class=playlist-holder></div>'],
      ["", "op-controls", '<div class=op-fullscreen-button>⛶</div>'],
      ["fluid_video_wrapper", "fluid_controls_container",
        '<div class=fluid_control_fullscreen>⛶</div><div class=fluid_controls_ad_markers_holder></div>'],
      ["", "bmpui-ui-controlbar", '<button class=bmpui-ui-fullscreentogglebutton>⛶</button>'],
      ["bpx-player-container", "bpx-player-control-wrap", '<div class=bpx-player-ctrl-full>⛶</div>'],
      ["art-video-player", "art-controls", '<div class="art-control-fullscreen"><i>⛶</i></div>'],
      ["flowplayer", "fp-controls", '<a class="fp-fullscreen">⛶</a>']
    ]) {
      await shell.evaluate((el, {library, controls, action, video}) => {
        el.className = library;
        el.innerHTML = video + '<div class="row ' + controls + '">' + action + "</div>";
        const button = el.lastChild.firstChild;
        button.classList.add("action");
        button.onclick = e => { if (e.isTrusted) button.dataset.native = "yes"; };
      }, {library, controls, action, video});
      const control = shell.locator(".action");
      await control.click();
      assert.equal(await control.getAttribute("data-native"), "yes");
      await control.evaluate(el => delete el.dataset.native);
      assert.ok((await player("probe")).ok, action);
      assert.ok((await player("open")).ok, action);
      assert.equal(await shell.evaluate(el => el.matches(":popover-open")), true, action);
      await control.click();
      assert.deepEqual(await evaluate("calls.splice(0)"), ["restore"], action);
      assert.equal(await control.getAttribute("data-native"), null);
      await player("stop");
    }
    console.log("PASS custom localized, nested, Video.js, Artplayer and Flowplayer fullscreen actions restore only while active");
    console.log("PASS XGPlayer, OvenPlayer, Fluid, Bitmovin and Bilibili keep their bars and localized actions clickable");

    for (const name of ["Share", "Download", "웹 전체화면", "网页全屏", "画中画"]) {
      await shell.evaluate((el, name) => {
        el.className = "";
        el.innerHTML = '<video></video><button class="row vjs-fullscreen-control"></button>';
        const button = el.lastChild;
        button.setAttribute("aria-label", name);
        button.onclick = e => { if (e.isTrusted) button.dataset.hit = "yes"; };
      }, name);
      assert.equal((await player("probe")).ok, false, name);
      await shell.evaluate(el => { el.className = "video-js"; });
      assert.ok((await player("open")).ok);
      await shell.locator("button").click();
      assert.equal(await shell.locator("button").getAttribute("data-hit"), "yes");
      assert.deepEqual(await evaluate("calls.splice(0)"), [], name);
      await player("stop");
    }
    console.log("PASS share, download, web fullscreen and PiP override fullscreen selectors for detection and clicks");

    const fullscreen = '<button class=row title="Fullscreen">Expand</button>';
    for (const content of [
      video + '<iframe hidden></iframe>' + fullscreen,
      video + '<div class=ads><button>Play</button></div>' + fullscreen,
      video + '<div class=op-controls-container><div class=playlist-holder></div><div class=op-fullscreen-button></div></div>',
      video + '<div class=fluid_controls_container><div class=fluid_controls_ad_markers_holder></div></div>',
      "<section>".repeat(7) + video + "</section>".repeat(7) + fullscreen,
      video + '<div>' + "<i></i>".repeat(90) + "</div>" + fullscreen,
      "<section>" + video + '<button class=row>Play</button></section><button class=row>Volume</button>'
    ]) {
      await shell.evaluate((el, content) => { el.className = ""; el.innerHTML = content; }, content);
      assert.ok((await player("open")).ok, content);
      assert.equal(await shell.evaluate(el => el.matches(":popover-open")), true, content);
      await player("stop");
    }
    console.log("PASS hidden embeds, ad siblings, seven wrappers and unrelated badge budgets preserve adjacent control evidence");
  });

  await fixture("custom.example/video-skin", css + "<video-skin></video-skin>", async ({page, player}) => {
    await page.locator("video-skin").evaluate(el => {
      el.style.cssText = "display:block;position:relative;width:480px;height:270px";
      const root = el.attachShadow({mode:"open"});
      root.innerHTML = '<media-container style="display:block"><video width=420 height=220></video></media-container>' +
        '<media-controls style="display:block;position:absolute;bottom:0;left:0">' +
        "<div>" + "<i></i>".repeat(90) + "</div>" + "<div>".repeat(9) +
        '<button>Play</button><button>Volume</button><input type=range aria-label=Seek>' +
        "</div>".repeat(9) + "</media-controls>";
      root.querySelector("button").onclick = e => { if (e.isTrusted) el.dataset.hit = "yes"; };
    });
    assert.ok((await player("open")).ok);
    await page.locator("video-skin:popover-open button").first().click();
    assert.equal(await page.locator("video-skin").getAttribute("data-hit"), "yes");
    console.log("PASS Video.js 10 open shadow skin retains a deeply nested media-controls bar beyond the branch budget");
  });

  await fixture("custom.example/control-upgrade", css + '<article><video controls></video><x-bar class=row></x-bar></article>',
    async ({page, player, evaluate}) => {
      assert.ok((await player("open")).ok);
      await page.locator("video:popover-open").waitFor();
      await evaluate('globalThis.scans=0;for(const p of [Document.prototype,DocumentFragment.prototype,Element.prototype]){' +
        'const q=p.querySelectorAll;p.querySelectorAll=function(s){if(s==="*")scans++;return q.call(this,s)}};0');
      await page.waitForTimeout(210);
      await page.locator("x-bar").evaluate(el => {
        el.attachShadow({mode:"open"}).innerHTML = '<div class=controls><button>Mute</button></div>';
      });
      await page.locator("article:popover-open button").click();
      assert.equal(await evaluate("scans"), 0);
      await player("stop");
      await page.locator("x-bar").evaluate(el => { el.outerHTML = '<div class=row><button>▶</button></div>'; });
      assert.ok((await player("open")).ok);
      await page.locator("video:popover-open").waitFor();
      await evaluate("scans=0");
      await page.locator(".row").evaluate(el => el.classList.add("controls"));
      await page.locator("article:popover-open .controls button").click();
      assert.equal(await page.locator(".controls").evaluate(el => el.style.contentVisibility), "");
      assert.equal(await evaluate("scans"), 0);
      await player("stop");
      await page.locator("article").evaluate(el => {
        el.innerHTML = '<video controls></video><div class=controls><i>▶</i></div>';
        const icon = el.querySelector("i");
        icon.onclick = event => { if (event.isTrusted) icon.dataset.hit = "yes"; };
      });
      assert.ok((await player("open")).ok);
      assert.equal(await page.locator(".controls").evaluate(el => el.style.contentVisibility), "");
      const icon = page.locator(".controls i");
      const box = await icon.boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      assert.equal(await icon.getAttribute("data-hit"), "yes");
      await player("stop");
      console.log("PASS icon-only controls beside native video receive a real click in the expanded player");
      await page.locator("article").evaluate(el => { el.outerHTML = "<x-late></x-late>"; });
      assert.ok((await player("start")).ok);
      await page.locator("x-late").evaluate(el => {
        el.attachShadow({mode:"open"}).innerHTML = "<video controls></video>";
      });
      await page.locator("x-late video:popover-open").waitFor();
      console.log("PASS existing hosts upgrade after start and external native controls recover without active full scans");
    });
}

async function exerciseStreaming(fixture) {
  const trace = 'globalThis.sent=[];chrome.runtime.sendMessage=async m=>{sent.push(m.action);return {ok:true}};' +
    'globalThis.scans=0;for(const p of [Document.prototype,DocumentFragment.prototype,Element.prototype]){' +
    'const q=p.querySelectorAll;p.querySelectorAll=function(s){if(s==="*")scans++;return q.call(this,s)}};0';
  await fixture("custom.example/shared", '<article style="position:relative"></article>', async ({page, player, evaluate}) => {
    const shell = page.locator("body > article");
    const chat = '<section role=log><button>Fullscreen</button></section>';
    for (const html of ["<video></video>" + chat, '<video></video><button class=chat title=Fullscreen></button>',
      '<div class=chat><article><video></video><button>Fullscreen</button></article></div>']) {
      await shell.evaluate((el, html) => { el.innerHTML = html; }, html);
      assert.equal((await player("probe")).ok, false, html);
      assert.equal((await player("open")).ok, false, html);
    }
    await evaluate(trace);
    for (const [attr, cls] of [["",""],["controls",""],["","video-js"]]) {
      await shell.evaluate((el, {attr, cls, chat}) => {
        el.className = cls;
        const controls = chat + '<button id=mute aria-controls=live style="position:absolute;bottom:0;left:0">Mute</button>';
        el.innerHTML = '<video id=live ' + attr + '></video>' + (attr ? "<div>" + controls + "</div>" : controls);
        el.querySelector("#mute").onclick = e => { if (e.isTrusted) el.dataset.hit = "yes"; };
      }, {attr, cls, chat});
      assert.ok((await player("open")).ok);
      await page.locator("article:popover-open #mute").click();
      assert.equal(await shell.getAttribute("data-hit"), "yes");
      assert.equal(await page.locator("[role=log]").isVisible(), false);
      await evaluate("scans=0");
      await page.locator("[role=log]").evaluate(el => { el.innerHTML = "<button>Fullscreen</button>".repeat(80); });
      await page.waitForTimeout(240);
      assert.equal(await evaluate("scans"), 0);
      await player("stop");
      assert.equal(await page.locator("[role=log]").isVisible(), true);
      await shell.evaluate(el => delete el.dataset.hit);
    }
    console.log("PASS linked, native and Video.js controls share a shell with a hidden chat log and restore it without scans");

    await shell.evaluate(el => {
      el.innerHTML = '<video></video><div id=actions style="position:absolute;bottom:0"><button>Fullscreen</button></div>';
      el.querySelector("button").onclick = e => { if (e.isTrusted) el.dataset.hit = "chat"; };
    });
    await player("open");
    await page.locator("#actions").evaluate(el => { el.className = "chat"; });
    await page.locator("#actions button").click();
    assert.equal(await shell.getAttribute("data-hit"), "chat");
    assert.deepEqual(await evaluate("sent"), []);
    await player("stop");
    await shell.evaluate(el => {
      el.innerHTML = '<video></video><span title="Fullscreen">Full</span><div class=vjs-fullscreen-control>⛶</div>';
      for (const [i, el] of [...document.querySelectorAll("article > :not(video)")].entries()) {
        el.style.cssText = "position:absolute;top:0;left:" + (i * 100) + "px;width:96px;height:40px";
      }
    });
    await player("open");
    for (const x of [48,148]) {
      await page.mouse.move(x,150);
      await page.mouse.move(x,20);
      assert.equal(await page.locator("body > div:popover-open").count(), 0);
      await page.mouse.click(x,20);
      assert.deepEqual(await evaluate("sent.splice(0)"), ["restore"]);
    }
    console.log("PASS live chat fullscreen clicks stay native while top-edge span and div controls restore without showing the bar");
  });

  await fixture("custom.example/frame-filters", "", async ({page, player}) => {
    for (const attr of ["", "width=1 height=1", "class=chat", "id=ad-slot", "class=comments",
      "name=chat", "title=Comments", 'aria-label="광고"']) {
      for (const internal of [true, false]) {
        await page.evaluate(({attr, internal}) => {
          const box = document.createElement("div");
          box.innerHTML = "<iframe " + attr + "></iframe>";
          const frame = box.firstChild;
          frame.src = "https://player.kick.com/livefeed";
          if (internal || !attr) frame.srcdoc = internal ? "<video controls></video>" : "";
          return new Promise(resolve => { frame.onload = () => resolve(); document.body.replaceChildren(box); });
        }, {attr, internal});
        const valid = internal && !attr;
        assert.equal((await player("open")).ok, valid, attr);
        if (valid) assert.equal(await page.frameLocator("iframe").locator("video:popover-open").count(), 1);
        await player("stop");
      }
    }
    console.log("PASS srcdoc suppresses URL fallback and tiny, chat, ad and comment frames cannot nominate inner players");
  });

  await fixture("custom.example/live?room=A", "<main><video controls></video></main><aside></aside>",
    async ({page, player, evaluate}) => {
      await player("open");
      await evaluate(trace);
      const options = "?room=A&autoplay=1&muted=1&lang=ko&theme=dark&chat=0&quality=720p";
      await page.evaluate(options => {
        history.replaceState({}, "", options);
        document.querySelector("aside").innerHTML = "<video controls></video>";
      }, options);
      await page.waitForTimeout(260);
      assert.equal(await evaluate("scans"), 0);
      assert.equal(await page.locator("main video:popover-open").count(), 1);
      for (const query of ["?room=B","?channel=C"]) {
        await page.evaluate(query => {
          history.pushState({}, "", query);
          document.querySelector("main").replaceChildren();
        }, query);
        await page.waitForTimeout(260);
        await evaluate("performance.now=()=>Performance.prototype.now.call(performance)+9000;0");
        await page.evaluate(() => history.replaceState({}, "", location.search + "&quality=hd"));
        await page.waitForTimeout(260);
        assert.equal(await page.locator("aside video:popover-open").count(), 0);
        await evaluate("delete performance.now");
        await page.locator("main").evaluate(el => { el.innerHTML = "<video controls></video>"; });
        await page.locator("main video:popover-open").waitFor();
      }
      console.log("PASS live UI parameters cost zero scans and expired room or channel changes wait for the main video");
    });

  const live = '<article class=video-js data-content-id=A><video width=480 height=270></video></article>';
  await fixture("custom.example/live-badges?room=A", "<main>" + live + "</main>" +
    '<div class=badge><div class=video-js><video width=80 height=45></video></div></div>',
    async ({page, player, evaluate}) => {
      assert.ok((await player("open")).ok);
      await evaluate(trace);
      await page.evaluate(() => history.pushState({}, "", "?room=B"));
      await page.waitForFunction(() => !document.querySelector(".badge").style.contentVisibility);
      assert.ok(await evaluate("scans > 0"));
      await evaluate("scans=0");
      const badge = page.locator(".badge .video-js");
      for (const channel of ["one", "two", "three"]) {
        await badge.evaluate((el, channel) => { el.dataset.channel = channel; }, channel);
        await page.waitForTimeout(300);
      }
      assert.equal(await evaluate("scans"), 0);
      await badge.evaluate(el => {
        el.classList.add("active");
        el.id = "effect";
        el.firstChild.dataset.contentId = "B";
        el.firstChild.controls = true;
        el.firstChild.dispatchEvent(new Event("loadedmetadata"));
      });
      await page.waitForTimeout(300);
      assert.equal(await evaluate("scans"), 0);
      assert.equal(await page.locator("main article:popover-open").count(), 1);
      await page.locator(".badge").evaluate(el => {
        el.innerHTML = '<div class=video-js data-channel=A><video width=80 height=45></video></div>'.repeat(3);
      });
      await page.waitForTimeout(300);
      assert.equal(await evaluate("scans"), 0);
      // Mutation records arrive after the removed player has lost its badge ancestor.
      for (let i = 0; i < 3; i++) {
        await badge.first().evaluate(el => { delete el.dataset.channel; el.remove(); });
        await page.waitForTimeout(300);
      }
      assert.equal(await evaluate("scans"), 0);
      assert.equal(await page.locator("main article:popover-open").count(), 1);
      console.log("PASS three same-task badge ID deletions and removals trigger zero scans during live navigation");
      await page.locator("main article").evaluate(el => { el.dataset.contentId = "B"; });
      await page.waitForFunction(() => document.querySelector(".badge").style.contentVisibility === "hidden");
      assert.ok(await evaluate("scans > 0"));
      console.log("PASS pending live navigation ignores badge player and video changes with zero scans but accepts the main ID");
    });

  await fixture("custom.example/live-expiry?room=A", "<main>" + live + "</main><aside>Chat</aside>",
    async ({page, player, evaluate}) => {
      assert.ok((await player("open")).ok);
      const suspended = () => page.locator("aside").evaluate(el => el.style.contentVisibility);
      assert.equal(await suspended(), "hidden");
      await page.evaluate(() => {
        history.pushState({}, "", "?room=B");
        document.querySelector("main").replaceChildren();
      });
      await page.waitForFunction(() => !document.querySelector("aside").style.contentVisibility);
      await evaluate(trace);
      // Advance the isolated clock past the eight-second deadline without changing rooms.
      await evaluate("performance.now=()=>Performance.prototype.now.call(performance)+9000;0");
      await page.evaluate(() => history.replaceState({}, "", "?room=B&quality=hd"));
      await page.waitForTimeout(300);
      assert.ok(await evaluate("scans > 0"));
      await evaluate("delete performance.now");
      await page.locator("main").evaluate((el, html) => { el.innerHTML = html; }, live);
      await page.locator("main article:popover-open").waitFor();
      const restored = await suspended();
      await evaluate("scans=0");
      await page.evaluate(() => document.body.insertAdjacentHTML("beforeend",
        "<video controls width=2400 height=1600></video>"));
      await page.waitForTimeout(300);
      assert.deepEqual([restored, await page.locator("main article:popover-open").count(), await evaluate("scans")],
        ["hidden", 1, 0]);
      console.log("PASS the same live content ID after timeout commits the main player and resumes suspension before a larger video arrives");
    });

  await fixture("custom.example/live-sibling", live, async ({page, player}) => {
    await page.locator("video").evaluate(el => { el.srcObject = document.createElement("canvas").captureStream(); });
    assert.ok((await player("open")).ok);
    await page.locator("video").evaluate(el => {
      const next = document.createElement("video");
      next.srcObject = el.srcObject;
      el.replaceWith(document.createElement("span"), next);
    });
    await page.waitForFunction(() => !document.querySelector("article:popover-open") ||
      document.querySelector("video").style.getPropertyPriority("width") === "important");
    assert.equal(await page.locator("article:popover-open span + video").count(), 1);
    await page.locator("video").evaluate(el => {
      const ad = document.createElement("video");
      ad.className = "ad";
      ad.srcObject = el.srcObject;
      el.replaceWith(ad);
    });
    await page.locator("article:popover-open").waitFor({state:"detached"});
    await page.locator("video").evaluate(el => el.srcObject.getTracks().forEach(track => track.stop()));
    console.log("PASS a sibling insertion preserves the same stream in one player without allowing an ad to inherit it");
  });

  await fixture("custom.example/live-blob-sibling", live, async ({page, player}) => {
    await page.evaluate(createClipURLs);
    const video = page.locator("article video");
    for (const negative of ["ad", "different-url"]) {
      await video.evaluate(async el => {
        el.className = "";
        el.muted = el.loop = true;
        el.src = clipURL;
        await el.play();
      });
      assert.ok((await player("open")).ok);
      for (const mode of ["same-url", negative]) {
        const size = await video.evaluate(async (el, mode) => {
          const next = document.createElement("video");
          if (mode === "ad") next.className = "ad";
          next.muted = next.loop = true;
          next.src = mode === "different-url" ? otherURL : clipURL;
          el.replaceWith(document.createElement("span"), next);
          await next.play();
          return [next.videoWidth, next.videoHeight];
        }, mode);
        assert.deepEqual(size, [160, 90]);
        await page.waitForFunction(() => !document.querySelector("article:popover-open") ||
          document.querySelector("article video").style.getPropertyPriority("width") === "important");
        assert.equal(await page.locator("article:popover-open span + video").count(), Number(mode === "same-url"), mode);
      }
      await player("stop");
    }
    await page.evaluate(() => { URL.revokeObjectURL(clipURL); URL.revokeObjectURL(otherURL); });
    console.log("PASS the same playable blob survives a preceding sibling in one identified player but ads and other URLs cannot inherit it");
  });

  await fixture("custom.example/live-chat-state", "<main></main>", async ({page, player, evaluate}) => {
    await evaluate(trace);
    for (const [body, layout] of [["chat-open",""],["","has-chat"],["has-chatting",""],["","chatting-open"],
      ["no-chatting",""],["","chatting-closed"],["layout_has_chatting","chatting_open no-chatting"]]) {
      await page.evaluate(({body, layout}) => {
        document.body.className = body;
        const main = document.querySelector("main");
        main.className = layout;
        main.innerHTML = '<iframe src="https://www.youtube.com/embed/A"></iframe>';
      }, {body, layout});
      assert.ok((await player("open")).ok, body || layout);
      assert.equal(await page.locator("iframe:popover-open").count(), 1);
      await player("stop");
      await page.locator("main").evaluate(el => {
        el.innerHTML = '<article class=video-js><video></video>' +
          '<button style="position:absolute;bottom:0;left:0">Fullscreen</button></article>';
      });
      assert.ok((await player("open")).ok);
      await page.locator("article button").click();
      assert.deepEqual(await evaluate("sent.splice(0)"), ["restore"], body || layout);
      await player("stop");
      await page.locator("main").evaluate(el => {
        el.classList.add("chat");
        el.innerHTML = '<iframe src="https://www.youtube.com/embed/A"></iframe>';
      });
      assert.equal((await player("probe")).ok, false);
      await page.locator("main").evaluate(el => el.classList.replace("chat", "chatting_zone"));
      assert.equal((await player("probe")).ok, false);
      await page.locator("main").evaluate(el => {
        el.innerHTML = "<article><video></video><button>Fullscreen</button></article>";
      });
      assert.equal((await player("probe")).ok, false);
    }
    console.log("PASS chat-open and has-chat layouts allow the main embed and fullscreen action while actual chat stays excluded");
    console.log("PASS chatting state classes allow embeds and fullscreen while chatting_zone still excludes both");
  });

  await fixture("custom.example/fixed", '<article style="position:relative"></article>', async ({page, player}) => {
    for (const attr of ["data-content-id","data-channel","data-video-id"]) {
      await page.locator("article").evaluate((el, attr) => {
        el.className = attr === "data-video-id" ? "video-js" : "";
        el.setAttribute(attr, "live");
        el.innerHTML = '<video controls></video><button style="position:absolute;bottom:0">Fullscreen</button>';
        el.firstChild.srcObject = document.createElement("canvas").captureStream();
      }, attr);
      assert.ok((await player("open")).ok);
      for (const type of ["stream", "blob", "ad"]) {
        await page.locator("video").evaluate((el, type) => {
          el.srcObject?.getTracks().forEach(t => t.stop());
          if (el.src) URL.revokeObjectURL(el.src);
          const next = document.createElement("video");
          next.controls = true;
          if (type === "stream") next.srcObject = document.createElement("canvas").captureStream();
          else next.src = URL.createObjectURL(new Blob([], {type:"video/webm"}));
          if (type === "ad") next.className = "ad";
          el.replaceWith(next);
        }, type);
        if (type !== "ad") {
          await page.waitForFunction(() => document.querySelector("video").style.getPropertyPriority("width") === "important");
          assert.equal(await page.locator("article:popover-open").count(), 1);
        } else {
          await page.locator("article:popover-open").waitFor({state:"detached"});
          assert.equal(await page.locator("video:popover-open").count(), 0);
        }
      }
      await player("stop");
      await page.locator("article").evaluate((el, attr) => {
        URL.revokeObjectURL(el.firstChild.src);
        el.removeAttribute(attr);
      }, attr);
    }
    console.log("PASS fixed live URLs retain single stream and blob replacements under explicit stage IDs but release ads");
  });
}

async function trackPlayerResources(evaluate) {
  await evaluate(`(() => {
    const observers = new Set(), timers = new Set(), listeners = [], stores = new Set();
    globalThis.cost = {scans:0};
    globalThis.styleEntries = () => [...stores].reduce((sum, store) => sum + store.size, 0);
    globalThis.resources = () => [observers.size, timers.size, listeners.length];
    for (const proto of [Document.prototype, DocumentFragment.prototype, Element.prototype]) {
      const query = proto.querySelectorAll;
      proto.querySelectorAll = function(s) { if (s === "*") cost.scans++; return query.call(this, s); };
    }
    function track(proto, key, update) {
      const original = proto[key];
      proto[key] = function(...args) {
        update(this, ...args);
        return original.apply(this, args);
      };
    }
    for (const {prototype} of [MutationObserver, ResizeObserver, IntersectionObserver]) {
      track(prototype, "observe", ob => observers.add(ob));
      track(prototype, "disconnect", ob => observers.delete(ob));
    }
    track(Map.prototype, "set", (store, key, value) => {
      if (typeof key === "string" && /^[0-9]+$/.test(key) && (value instanceof Element || value?.props)) stores.add(store);
    });
    const timeout = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => {
      const id = timeout(() => { timers.delete(id); fn(...args); }, delay);
      timers.add(id);
      return id;
    };
    track(window, "clearTimeout", (_, id) => timers.delete(id));
    track(EventTarget.prototype, "addEventListener", (el, type, fn) => listeners.push({el,type,fn}));
    track(EventTarget.prototype, "removeEventListener", (el, type, fn) => {
      const i = listeners.findIndex(r => r.el === el && r.type === type && r.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    });
  })()`);
}

async function exerciseClosedPlayers(fixture) {
  for (const mode of ["closed", "open"]) {
    await fixture("custom.example/late-clone-" + mode,
      '<video controls style="width: 480px"></video><aside style="color: teal"></aside><x-late></x-late>',
      async ({page, player, evaluate}) => {
        await trackPlayerResources(evaluate);
        assert.ok((await player("open")).ok);
        await evaluate(`globalThis.picture = document.querySelector("video").cloneNode(true);
          globalThis.background = document.querySelector("aside").cloneNode(true);
          document.querySelector("video").remove(); 0`);
        assert.deepEqual(await evaluate("[picture.style.width, background.style.contentVisibility]"), ["100%", "hidden"]);
        await page.waitForFunction(() => !document.querySelector("aside").style.contentVisibility);
        // Stop just after the bounded upgrade check finds the root, before
        // the next scheduled discovery. No dependence on the check interval.
        const result = await evaluate(`(async () => {
          const host = document.querySelector("x-late");
          const root = host.attachShadow({mode:"${mode}"});
          const late = picture.cloneNode(true);
          root.append(picture, background);
          const read = Object.getOwnPropertyDescriptor(Element.prototype, "shadowRoot").get;
          cost.scans = 0;
          await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error("missing upgrade check")), 2500);
            Object.defineProperty(host, "shadowRoot", {configurable:true, get() {
              delete host.shadowRoot;
              clearTimeout(timeout);
              resolve();
              return read.call(this);
            }});
          });
          root.append(late);
          broadcastPlayer.stop();
          return [picture.getAttribute("style"), background.getAttribute("style"), late.getAttribute("style"),
            root.innerHTML.includes("data-broadcast-layout-"), !!root.querySelector("[popover]"),
            cost.scans, ...resources(), styleEntries()];
        })()`);
        assert.deepEqual(result, ["width: 480px", "color: teal", "width: 480px", false, false, 0, 0, 0, 0, 0]);
        console.log("PASS stop before rediscovery cleans a delayed " + mode + " root, including same-task video and background clones");
      });
  }

  for (const mode of ["single", "nested", "delayed"]) {
    await fixture("custom.example/closed-" + mode, '<x-view style="display:block"></x-view><nav></nav>',
      async ({page, player, evaluate, toggle}) => {
        await trackPlayerResources(evaluate);
        await evaluate(`globalThis.rootFor = chrome.dom.openOrClosedShadowRoot.bind(chrome.dom);
          globalThis.panelVisits = 0;
          chrome.dom.openOrClosedShadowRoot = el => {
            if (el.matches("body>div[popover]") || el.getRootNode().host?.matches("body>div[popover]")) panelVisits++;
            return rootFor(el);
          }; 0`);
        if (mode === "delayed") {
          assert.ok((await player("start")).ok);
          await page.waitForTimeout(240);
        }
        await page.evaluate(mode => {
          const shell = document.querySelector("x-view").attachShadow({mode:"closed"});
          let root = shell;
          if (mode !== "single") {
            shell.innerHTML = '<x-viewer style="display:block"></x-viewer><footer></footer>';
            root = shell.firstChild.attachShadow({mode:"closed"});
          }
          root.innerHTML = '<article style="position: relative"><video style="display:block;width:480px;height:270px"></video>' +
            '<div style="position:absolute;bottom:0;left:0"><button title=Play>▷</button>' +
            '<button title=Fullscreen><span>⛶</span></button></div><span class=badge></span></article>' +
            '<aside class=chat style="color: teal"></aside>';
          const [play, full] = root.querySelectorAll("button");
          if (mode === "nested") {
            play.parentElement.style.top = "8px";
            play.parentElement.style.bottom = "auto";
          }
          window.movie = root.querySelector("article");
          window.chat = root.querySelector("aside");
          window.siblings = [chat, shell.querySelector("footer"), document.querySelector("nav")].filter(Boolean);
          window.hits = [];
          window.actions = {play, full};
          for (const [key, button] of Object.entries(actions)) {
            button.onclick = event => { if (event.isTrusted) hits.push(key); };
          }
          window.original = [movie.outerHTML, ...siblings.map(el => el.getAttribute("style"))];
        }, mode);
        const click = async key => {
          const [x, y] = await page.evaluate(key => {
            const r = actions[key].getBoundingClientRect();
            return [r.x + r.width / 2, r.y + r.height / 2];
          }, key);
          await page.mouse.click(x, y);
        };
        if (mode !== "delayed") {
          await click("full");
          assert.deepEqual(await page.evaluate(() => hits.splice(0)), ["full"]);
          await toggle();
        }
        await page.waitForFunction(() => movie.matches(":popover-open"));
        assert.ok(await page.evaluate(() => document.querySelector("x-view").shadowRoot === null &&
          movie.querySelector("video").style.getPropertyPriority("width") === "important" &&
          siblings.every(el => el.style.contentVisibility === "hidden")));
        assert.equal((await player("reselect")).count, 1);
        assert.ok(await evaluate("resources()[0] > 0 && resources()[2] > 0 && styleEntries() > 0"));
        await evaluate("cost.scans = 0");
        await page.evaluate(() => {
          chat.innerHTML = "<span></span>".repeat(250);
          movie.querySelector(".badge").innerHTML = "<i></i>".repeat(100);
          const branch = chat.appendChild(document.createElement("x-copies")).attachShadow({mode:"closed"});
          window.copy = branch.appendChild(movie.cloneNode(true));
        });
        await page.waitForTimeout(300);
        assert.equal(await page.evaluate(() => copy.hasAttribute("popover") || copy.querySelector("video").style.width !== "480px"), false);
        await page.mouse.move(20, 200);
        await click("play");
        assert.deepEqual(await page.evaluate(() => hits), ["play"]);
        assert.ok(await page.locator("body>div[popover]").evaluate(el => el.inert));
        await page.mouse.move(20, 2);
        const [x, y] = await evaluate(`globalThis.more = rootFor(document.querySelector("body>div[popover]")).querySelector("[data-action=more]");
          const r = more.getBoundingClientRect(); [r.x + r.width/2, r.y + r.height/2]`);
        await page.mouse.click(x, y);
        assert.equal(await evaluate("more.getAttribute('aria-expanded')"), "true");
        await page.mouse.move(20, 200);
        assert.deepEqual(await evaluate("[cost.scans, panelVisits]"), [0, 0]);
        if (mode === "delayed") {
          // attachShadow does not itself enqueue a mutation. Race the next
          // upgrade check with stop and inspect both kinds of cloned stamp.
          const result = await evaluate(`(async () => {
            const root = rootFor(rootFor(document.querySelector("x-view")).firstChild);
            const host = root.querySelector("article").appendChild(document.createElement("x-pending"));
            await Promise.resolve();
            const late = host.attachShadow({mode:"closed"});
            late.append(root.querySelector("video").cloneNode(true), root.querySelector("aside").cloneNode(false));
            broadcastPlayer.stop();
            host.remove();
            return [...resources(), styleEntries(), late.firstChild.style.width, late.lastChild.getAttribute("style"),
              late.innerHTML.includes("data-broadcast-layout-"), root.adoptedStyleSheets.length];
          })()`);
          assert.deepEqual(result, [0, 0, 0, 0, "480px", "color: teal", false, 0]);
        } else {
          if (mode === "nested") await click("full");
          else await page.keyboard.press("Escape");
          await page.locator("body>div[popover]").waitFor({state:"detached"});
          assert.deepEqual(await evaluate("[...resources(), styleEntries()]"), [0, 0, 0, 0]);
        }
        assert.deepEqual(await page.evaluate(() => hits), ["play"]);
        assert.ok(await page.evaluate(() => {
          movie.querySelector(".badge").replaceChildren();
          return movie.outerHTML === original[0] && siblings.every((el, i) => el.getAttribute("style") === original[i+1]) &&
            ![movie, copy, ...siblings].some(el => el.outerHTML.includes("data-broadcast-layout-"));
        }));
        await click("full");
        assert.deepEqual(await page.evaluate(() => hits), ["play", "full"]);
        console.log("PASS closed " + mode + " player preserves controls, isolates the mini bar and releases all resources and clones");
      });
  }

  await fixture("custom.example/closed-projection", '<x-view><video slot=movie width=480 height=270></video></x-view>',
    async ({page, player, evaluate}) => {
      await page.locator("x-view").evaluate(host => {
        const root = host.attachShadow({mode:"closed"});
        root.innerHTML = '<section><slot name=movie></slot><button title=Fullscreen></button></section><aside></aside>';
        window.projected = root;
      });
      assert.ok((await player("open")).ok);
      assert.deepEqual(await page.evaluate(() => {
        const video = document.querySelector("video");
        return [projected.firstChild.matches(":popover-open"), projected.lastChild.style.contentVisibility,
          video.style.getPropertyPriority("width"), video.getBoundingClientRect().width > innerWidth * .9];
      }), [true, "hidden", "important", true]);
      await player("stop");
      await page.evaluate(() => {
        const host = document.createElement("x-open");
        document.body.replaceChildren(host);
        host.attachShadow({mode:"open"}).innerHTML = "<video controls></video>";
      });
      for (const api of ["undefined", "()=>{throw new Error('unavailable')}"]) {
        await evaluate("chrome.dom.openOrClosedShadowRoot = " + api + "; 0");
        assert.ok((await player("open")).ok);
        await player("stop");
      }
      console.log("PASS closed slots keep their projected media and open roots work without the Chrome shadow API");
    });
}

async function exerciseIconFallback(fixture) {
  const icon = '<svg width=20 height=20><rect width=20 height=20></rect></svg>';
  const button = "<button>" + icon + "</button>";
  const row = '<div style="display:flex;height:38px">' + button + '<span role=button>' + icon + "</span></div>";
  const movie = '<article><video width=480 height=270 style="display:block"></video>' + row + "</article>";
  const slider = '<span role=slider style="display:block;width:140px;height:24px"></span>';
  const withSlider = movie.replace('<span role=button>' + icon + '</span>', slider);
  const playStream = async el => {
    const canvas = document.createElement("canvas");
    el.srcObject = canvas.captureStream(5);
    canvas.getContext("2d").fillRect(0, 0, 120, 80);
    await el.play();
  };
  await fixture("custom.example/not-media-controls", movie, async ({page, player}) => {
    await page.locator("video").evaluate(playStream);
    const results = [];
    for (const content of [
      "<button>Subscribe</button><button>Login</button>",
      '<div tabindex=0 style="width:40px"></div>'.repeat(2),
      '<button>' + icon + 'Subscribe</button><button>' + icon + 'Login</button>',
      '<button aria-label=Subscribe>' + icon + '</button>' + slider,
      '<button>Login</button>' + slider
    ]) {
      await page.locator("article > div").evaluate((bar, html) => { bar.innerHTML = html; }, content);
      results.push((await player("probe")).ok);
    }
    assert.deepEqual(results, [false, false, false, false, false]);
    console.log("PASS live streams reject text actions, empty focusable divs and unrelated labels beside a slider or SVG");

    const times = "<button>09:00</button><button>10:00</button>";
    for (const content of [
      times,
      '<div tabindex="0">09:00</div><div tabindex="0">10:00</div>',
      "<button>1x</button><button>1.5x</button>",
      times + button.replace("<button", "<button disabled"),
      times + slider.replace("display:block", "opacity:0;display:block")
    ]) {
      await page.locator("article > div").evaluate((bar, html) => {
        bar.innerHTML = '<form style="display:flex">' + html + '</form>';
      }, content);
      const probe = await player("probe");
      const open = await player("open");
      assert.deepEqual([probe.ok, open.ok], [false, false], content);
    }
    console.log("PASS time and speed readouts alone cannot authorize probe or open without a visible icon or slider");
  });

  for (const [name, style] of [["visibility", "visibility:hidden"], ["display", "display:none"]]) {
    await fixture("custom.example/icon-restore-" + name, "<section>" + withSlider + "</section><aside></aside>",
      async ({page, player, evaluate}) => {
        await trackPlayerResources(evaluate);
        await page.locator("video").evaluate(playStream);
        assert.ok((await player("open")).ok);
        const stage = page.locator("article:popover-open");
        await stage.waitFor();
        await page.locator("section").evaluate((el, css) => el.setAttribute("style", css), style);
        await page.waitForFunction(() => !document.querySelector("article").hasAttribute("popover"));
        assert.equal(await page.locator("aside").getAttribute("style"), null);
        await page.locator("section").evaluate(el => el.removeAttribute("style"));
        await stage.waitFor({timeout: 2000});
        assert.equal(await page.locator("video").evaluate(el => el.style.getPropertyPriority("width")), "important");
        assert.equal(await page.locator("aside").evaluate(el => el.style.contentVisibility), "hidden");
        assert.deepEqual(await evaluate("broadcastPlayer.stop(); [...resources(), styleEntries()]"), [0, 0, 0, 0]);
        console.log("PASS icon and slider player automatically returns after an ancestor changes " + name);
      });
  }

  await fixture("custom.example/next-navigation?room=A", '<main><div id=player-portal><video controls></video></div></main>' +
    '<div class=chatting_zone><video></video></div>', async ({page, player, evaluate}) => {
    await trackPlayerResources(evaluate);
    assert.ok((await player("open")).ok);
    await page.evaluate(markup => {
      history.pushState({}, "", "?room=B");
      document.querySelector("#player-portal").innerHTML = markup;
    }, withSlider);
    await page.waitForFunction(() => !document.querySelector(".chatting_zone").style.contentVisibility);
    await page.waitForTimeout(250);
    assert.equal(await page.locator("main :popover-open").count(), 0);
    await evaluate("cost.scans = 0");
    await page.locator(".chatting_zone video").evaluate(el => el.dispatchEvent(new Event("loadedmetadata")));
    await page.waitForTimeout(240);
    assert.equal(await evaluate("cost.scans"), 0);
    await page.locator("#player-portal video").evaluate(playStream);
    await page.locator("article:popover-open").waitFor({timeout: 2000});
    assert.equal(await page.locator(".chatting_zone").evaluate(el => el.style.contentVisibility), "hidden");
    assert.deepEqual(await evaluate("broadcastPlayer.stop(); [cost.scans, ...resources(), styleEntries()]"), [0, 0, 0, 0, 0]);
    console.log("PASS delayed portal metadata after pushState selects the new icon player without a deadline wait or full scan");
  });

  await fixture("custom.example/anonymous-stream", movie + "<aside></aside>", async ({page, player, evaluate}) => {
    await trackPlayerResources(evaluate);
    const original = await page.evaluate(async () => {
      const video = document.querySelector("video");
      const canvas = document.createElement("canvas");
      video.srcObject = canvas.captureStream(5);
      canvas.getContext("2d").fillRect(0, 0, 120, 80);
      await video.play();
      window.hits = [];
      for (const el of document.querySelectorAll("button,[role=button]")) {
        el.onclick = e => { if (e.isTrusted) hits.push(el.localName); };
      }
      return document.body.innerHTML;
    });
    assert.ok((await player("probe")).ok);
    assert.ok((await player("open")).ok);
    await page.locator("article:popover-open").waitFor();
    await evaluate("cost.scans = 0");
    await page.locator("article").evaluate(el => el.insertAdjacentHTML("beforeend", '<span class=badge></span>'));
    await page.waitForTimeout(250);
    assert.ok(await page.evaluate(() => {
      const v = document.querySelector("video"), r = v.getBoundingClientRect();
      const b = document.querySelector("article div").getBoundingClientRect();
      return v.style.getPropertyPriority("width") === "important" && r.width === innerWidth &&
        r.height > innerHeight * .8 && r.bottom <= b.top && b.bottom <= innerHeight;
    }));
    await page.locator("article button").click();
    await page.locator("article [role=button]").click();
    assert.deepEqual(await page.evaluate(() => hits), ["button", "span"]);
    assert.deepEqual(await evaluate("broadcastPlayer.stop(); [cost.scans, ...resources(), styleEntries()]"), [0, 0, 0, 0, 0]);
    await page.locator(".badge").evaluate(el => el.remove());
    assert.equal(await page.evaluate(() => document.body.innerHTML), original);
    console.log("PASS a live video with only anonymous SVG controls keeps its clickable row and stops with zero retained resources");
  });

  await fixture("custom.example/anonymous-filters", "", async ({page, player, evaluate}) => {
    // Override read-only media state in the extension's isolated world. Use
    // real DOM geometry, visibility and control semantics for every case.
    const mount = async (content, overrides = "") => {
      await page.evaluate(html => { document.body.innerHTML = html; }, content);
      await evaluate(`for (const v of document.querySelectorAll("video")) {
        Object.defineProperties(v, {currentSrc:{value:"blob:fixture"}, duration:{value:60}, ${overrides}});
      } 0`);
    };
    for (const [name, markup, overrides] of [
      ["background loop", movie.replace("<video", "<video autoplay muted loop"), "paused:{value:false}"],
      ["five-second promo", movie.replace("<video", "<video muted"), "paused:{value:false}, duration:{value:5}"],
      ["ten seconds", movie, "duration:{value:10}"],
      ["no source", movie, 'currentSrc:{value:""}'],
      ["silent and paused", movie, "volume:{value:0}"],
      ["ended and muted", movie, "muted:{value:true}, paused:{value:false}, ended:{value:true}"],
      ["pending metadata", movie, "duration:{value:NaN}"],
      ["small", movie.replace("480", "210")],
      ["thin banner", movie.replace("270", "159")],
      ["hidden video", movie.replace("display:block", "visibility:hidden")],
      ["decoration", movie.replace(row, "")],
      ["unrelated page buttons", movie.replace(row, '<div style="height:1200px"></div>' + row)],
      ["single nested action", movie.replace(row, button.replace("<svg", "<svg tabindex=0"))],
      ["disabled", movie.replace("<button", "<button disabled")],
      ["invisible", movie.replace("<button", '<button style="opacity:0"')],
      ["hidden", movie.replace("<button", "<button hidden")],
      ["not clickable", movie.replace("<button", '<button style="pointer-events:none"')],
      ["negative tabindex", movie.replace("role=button", "tabindex=-1")],
      ["chat controls", movie.replace("<div", "<div class=chat")],
      ["two videos", movie.replace(row, "<video></video>" + row)],
      ["chat preview inside stage", movie.replace(row, '<div role=log><video></video></div>' + row)],
      ...["class=chat", "role=log", "id=chatting_zone", "class=chatting-panel", "class=aside", "class=sidebar",
        "class=feed", "class=badge", "class=gift",
        "class=ad-slot", "data-ad-id=1"].map(attr => [attr, "<section " + attr + ">" + movie + "</section>"])
    ]) {
      await mount(markup, overrides);
      assert.equal((await player("probe")).ok, false, name);
    }
    console.log("PASS anonymous fallback rejects background loops, short promos, decoration, auxiliary regions and ambiguous controls");
    for (const [markup, overrides] of [
      [movie.replace("480", "180").replace("270", "320")],
      [movie.replace("role=button", "tabindex=0")],
      [movie.replace(row, button + "<input type=range>")],
      [movie.replace(row, button + "<button>1.5x</button>")],
      [movie.replace(row, button + "<button>01:32 / 20:00</button>")],
      [movie.replace(row, "<button>1.5x</button>" + slider)],
      [movie.replace("role=button", 'style="cursor:pointer"')],
      [movie, "paused:{value:false},duration:{value:NaN}"],
      [movie, "muted:{value:true},paused:{value:false},duration:{value:Infinity}"],
      [movie, 'currentSrc:{value:""},readyState:{value:1}']
    ]) {
      await mount(markup, overrides);
      assert.ok((await player("probe")).ok, markup + overrides);
    }
    await mount('<section style="opacity:0">' + movie + '</section><div style="height:2000px"></div>' + movie);
    assert.ok((await player("open")).ok);
    assert.equal(await page.locator("body>article:popover-open").count(), 1);
    assert.equal((await player("reselect")).count, 2);
    await player("stop");
    console.log("PASS anonymous fallback accepts portrait, range and focusable controls and ranks offscreen media above transparent media");

    for (const explicit of ['<video controls width=320 height=180></video>',
      '<section><video></video><button title=Fullscreen></button></section>',
      '<iframe src="https://player.vimeo.com/video/123"></iframe>']) {
      await evaluate("globalThis.durationReads=0");
      await mount(movie + explicit, "paused:{value:false},duration:{get(){durationReads++;return 60}}");
      assert.ok((await player("open")).ok, explicit);
      assert.equal((await player("reselect")).count, 1);
      assert.equal(await page.locator("article:popover-open").count(), 0);
      assert.equal(await evaluate("durationReads"), 0);
      await player("stop");
    }
    console.log("PASS native controls, explicit fullscreen and later allowed embeds each exclude all anonymous candidates");
  });
  for (const route of ["www.youtube.com/watch?v=A", "chzzk.naver.com/live/a", "www.twitch.tv/abc", "play.sooplive.com/abc/123"]) {
    await fixture(route, movie, async ({player, evaluate}) => {
      await evaluate('Object.defineProperties(document.querySelector("video"),{currentSrc:{value:"blob:test"},duration:{value:60}});0');
      assert.equal((await player("probe")).ok, false, route);
    });
  }
  console.log("PASS anonymous controls never enable the fallback for any of the four dedicated adapters");

  const ratio = 'class="relative h-full pb-[56.25%]"';
  await fixture("custom.example/next-portal", `<style>
      .relative {position:relative} .h-full {height:100%} [class~="pb-[56.25%]"] {padding-bottom:56.25%}
      main {position:relative;width:70vw} #player-portal,video {position:absolute;inset:0;width:100%;height:100%}
      #chatting_zone {position:absolute;top:0;right:0;width:25vw} [role=slider] {display:block;width:160px;height:26px}
    </style><div class="has-chat chat-open"><main id="player-area" data-testid="play-player">
      <div id="player-portal"></div><div ${ratio}></div><template id="B:1"></template></main>
      <div id="chatting_zone"><button>채팅</button><button>열혈팬</button></div></div><div hidden id="S:1"></div>`,
    async ({page, player, evaluate}) => {
      await trackPlayerResources(evaluate);
      assert.equal((await player("probe")).ok, false);
      assert.ok((await player("start")).ok);
      // Resolve the streamed boundary, hydrate the portal, then deliver
      // media metadata separately, after the initial discovery has settled.
      await page.evaluate(markup => {
        const chunk = document.getElementById("S:1");
        chunk.innerHTML = markup;
        document.getElementById("B:1").remove();
        document.querySelector("#player-portal").append(...chunk.children);
        chunk.remove();
        window.hits = 0;
        for (const el of document.querySelectorAll("#player-portal button,[role=slider]")) {
          el.onclick = e => { if (e.isTrusted) hits++; };
        }
      }, `<div ${ratio}><video></video></div><div style="position:absolute;bottom:0;display:flex">
        ${button}<span role=slider></span></div>`);
      await page.waitForTimeout(240);
      assert.equal(await page.locator("#player-portal:popover-open").count(), 0);
      const portal = page.locator("#player-portal");
      const initial = await portal.evaluate(el => el.outerHTML);
      await portal.locator("video").evaluate(playStream);
      await page.locator("#player-portal:popover-open").waitFor();
      assert.deepEqual(await page.evaluate(() => {
        const video = document.querySelector("video"), box = video.getBoundingClientRect();
        const slider = document.querySelector("[role=slider]").getBoundingClientRect();
        return [box.left, box.top, box.width - innerWidth, box.height - innerHeight,
          getComputedStyle(video.parentElement).paddingBottom, slider.top >= 0 && slider.bottom <= innerHeight,
          document.querySelector("#chatting_zone").style.contentVisibility];
      }), [0, 0, 0, 0, "0px", true, "hidden"]);
      await portal.locator("button").click();
      await portal.locator("[role=slider]").click();
      assert.equal(await page.evaluate(() => hits), 2);
      await evaluate("cost.scans = 0");
      await page.locator("#chatting_zone").evaluate(async chat => {
        for (let i = 0; i < 20; i++) {
          chat.insertAdjacentHTML("beforeend", "<div><span>message</span><i class=badge></i></div>".repeat(50));
          await Promise.resolve();
        }
      });
      await page.waitForTimeout(300);
      assert.deepEqual(await evaluate("broadcastPlayer.stop(); [cost.scans, ...resources(), styleEntries()]"), [0, 0, 0, 0, 0]);
      assert.equal(await portal.evaluate(el => el.outerHTML), initial);
      assert.equal(await page.locator("#chatting_zone").getAttribute("style"), null);
      console.log("PASS delayed Next.js player-portal hydration fills the 56.25% wrapper, keeps the SVG and slider and suspends 1000 chatting_zone messages with zero scans");
    });
}

async function exerciseShadowUpgrades(fixture) {
  await fixture("custom.example/reassigned-bar", '<article style="position:relative"><video controls></video>' +
    '<section style="position:absolute;bottom:0"><div></div></section></article>', async ({page, player, evaluate}) => {
    assert.ok((await player("open")).ok);
    await page.locator("video:popover-open").waitFor();
    await evaluate('globalThis.scans=0;for(const p of [Document.prototype,DocumentFragment.prototype,Element.prototype]){' +
      'const q=p.querySelectorAll;p.querySelectorAll=function(s){if(s==="*")scans++;return q.call(this,s)}};0');
    await page.locator("section div").evaluate(el => {
      el.innerHTML = "<media-fullscreen-button>⛶</media-fullscreen-button>";
    });
    await page.locator("article:popover-open media-fullscreen-button").waitFor();
    await page.locator("section div").evaluate(el => {
      el.innerHTML = '<x-row><button slot=parked title=Fullscreen>Full</button></x-row>';
      el.firstChild.attachShadow({mode:"open"}).innerHTML = '<div><div><div><slot name=bar></slot></div></div></div>';
    });
    await page.locator("video:popover-open").waitFor();
    await page.locator("x-row button").evaluate(el => { el.slot = "bar"; });
    await page.locator("article:popover-open x-row button").waitFor();
    await page.locator("x-row button").evaluate(el => { el.slot = "parked"; });
    await page.locator("video:popover-open").waitFor();
    assert.equal(await evaluate("scans"), 0);
    console.log("PASS late attribute-free media buttons and deep slot reassignments update only the control scope");
  });

  await fixture("custom.example/late-bar", '<article style="position:relative"><video controls></video></article>',
    async ({page, player, evaluate}) => {
      await trackPlayerResources(evaluate);
      assert.ok((await player("open")).ok);
      await page.locator("video:popover-open").waitFor();
      // Let all checks for hosts present at startup expire first.
      await page.waitForTimeout(1750);
      assert.equal(await evaluate("resources()[1]"), 0);
      await evaluate("cost.scans=0");
      await page.locator("article").evaluate(el => {
        const host = el.appendChild(document.createElement("x-bar"));
        host.style.cssText = "position:absolute;bottom:0;left:0";
      });
      await page.waitForTimeout(1100);
      await page.locator("x-bar").evaluate(el => {
        const root = el.attachShadow({mode:"open"});
        root.innerHTML = '<div class=controls><button>Mute</button></div>';
        root.querySelector("button").onclick = e => { if (e.isTrusted) el.dataset.hit = "yes"; };
      });
      await page.locator("article:popover-open x-bar button").click();
      assert.equal(await page.locator("x-bar").getAttribute("data-hit"), "yes");
      assert.equal(await evaluate("cost.scans"), 0);
      // Stop while a second host has a pending upgrade check.
      await page.locator("article").evaluate(el => el.appendChild(document.createElement("x-pending")));
      await page.waitForTimeout(210);
      assert.ok(await evaluate("resources().every(n => n > 0)"));
      assert.deepEqual(await evaluate("broadcastPlayer.stop(); resources()"), [0, 0, 0]);
      console.log("PASS a bar inserted after startup upgrades in place with zero full scans and stop clears pending checks");
    });

  await fixture("custom.example/skin-fullscreen", '<video-skin style="display:block;position:relative"></video-skin>',
    async ({page, player, evaluate}) => {
      await page.locator("video-skin").evaluate(el => {
        const skin = el.attachShadow({mode:"open"});
        skin.innerHTML = '<video></video><media-controls style="position:absolute;bottom:0;left:0">' +
          '<media-fullscreen-button></media-fullscreen-button></media-controls>';
        const root = skin.querySelector("media-fullscreen-button").attachShadow({mode:"open"});
        root.innerHTML = "<button><span>⛶</span></button>";
        window.hits = 0;
        root.querySelector("button").onclick = e => { if (e.isTrusted) hits++; };
      });
      await evaluate("globalThis.sent=[];chrome.runtime.sendMessage=async m=>{sent.push(m.action);return {ok:true}};0");
      const button = page.locator("media-fullscreen-button button");
      await button.click();
      assert.equal(await page.evaluate(() => hits), 1);
      assert.ok((await player("open")).ok);
      await button.click();
      assert.deepEqual(await evaluate("sent"), ["restore"]);
      assert.equal(await page.evaluate(() => hits), 1);
      await button.evaluate(el => el.setAttribute("aria-label", "Mute"));
      await button.click();
      await player("stop");
      await button.evaluate(el => el.removeAttribute("aria-label"));
      await button.click();
      assert.deepEqual(await evaluate("sent"), ["restore"]);
      assert.equal(await page.evaluate(() => hits), 3);
      console.log("PASS a Video.js shadow button inherits its fullscreen host action only while active and without a conflicting label");
    });
}

async function exerciseControlUpdates(fixture) {
  const trace = `globalThis.scans=0; globalThis.reads=0;
    const query=Document.prototype.querySelectorAll, read=CSSStyleDeclaration.prototype.getPropertyValue;
    Document.prototype.querySelectorAll=function(s){if(s==="*") scans++;return query.call(this,s)};
    CSSStyleDeclaration.prototype.getPropertyValue=function(s){if(s==="width") reads++;return read.call(this,s)};0`;
  const css = '<style>article{position:relative;width:480px;height:270px}video{display:block;width:100%;height:230px}</style>';
  for (const [route, playerAttr, bar] of [
    ["www.youtube.com/watch?v=budget","id=movie_player","ytp-chrome-bottom"],
    ["chzzk.naver.com/live/budget","class=pzp","pzp-pc__bottom"],
    ["www.twitch.tv/budget","class=video-player","player-controls"],
    ["play.sooplive.com/budget/123","id=player","player_ctrl"],
    ["custom.example/budget","class=video-js","vjs-control-bar"]
  ]) {
    await fixture(route, css + '<section><article ' + playerAttr + '><video id=v></video>' +
      '<button aria-label=Play style="position:absolute;top:0">Play</button><div id=badge></div></article>' +
      '<div class="' + bar + '"><button id=m aria-controls=v aria-label=Mute>Mute</button></div></section>',
      async ({page, player, evaluate}) => {
        assert.ok((await player("open")).ok);
        await page.locator("section:popover-open").waitFor();
        await page.waitForTimeout(200);
        await evaluate(trace);
        await page.evaluate(() => {
          const badge = document.querySelector("#badge");
          badge.innerHTML = "<i></i>".repeat(241) + "<button>Like</button>";
          document.querySelector("#m").parentElement.classList.toggle("hovered");
        });
        await page.waitForTimeout(320);
        assert.equal(await page.locator("section:popover-open").count(),1,route);
        assert.equal(await page.locator("#m").evaluate(el => {
          const r = el.getBoundingClientRect();
          return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) === el;
        }),true,route);
        assert.deepEqual(await evaluate("[scans,reads]"),[0,0],route);
        if (route === "custom.example/budget") {
          // Exhaust the entire budget before the scan can reach the outer
          // layer. A real removal must still win over the cached relationship.
          await page.locator("#badge").evaluate(el => el.after(el.cloneNode(true),el.cloneNode(true)));
          await page.waitForTimeout(320);
          assert.equal(await page.locator("section:popover-open").count(),1);
          assert.deepEqual(await evaluate("[scans,reads]"),[0,0]);
        }
        await page.locator("#m").evaluate(el => el.parentElement.remove());
        await page.locator("article:popover-open").waitFor();
      });
  }
  console.log("PASS A05 A06 bounded badge scans keep five linked outer controls, release actual removals and cost zero width reads");

  await fixture("custom.example/late-outer", css + '<section><article class=video-js><video id=v></video></article>' +
    '<div id=outer><div></div></div></section>', async ({page, player}) => {
    assert.ok((await player("open")).ok);
    await page.locator("article:popover-open").waitFor();
    const outer = page.locator("#outer");
    assert.equal(await outer.evaluate(el => el.style.contentVisibility), "hidden");
    await outer.locator("div").evaluate(el => {
      el.innerHTML = '<div><button aria-controls="v">Mute</button></div>';
    });
    await page.locator("section:popover-open").waitFor();
    await outer.locator("button").click();
    console.log("PASS a nested control arriving under a suspended outer sibling expands the player");
  });

  await fixture("custom.example/explicit", css + '<section><article class=video-js><video id=v></video>' +
    '<button aria-label=Play style="position:absolute;top:0">Play</button></article>' +
    '<div><button aria-controls=v>🔈</button></div></section>', async ({page, player}) => {
      assert.ok((await player("open")).ok);
      await page.locator("section:popover-open button[aria-controls=v]").click();
      await player("stop");
      await page.locator("button[aria-controls=v]").evaluate(el => { el.parentElement.className = "sidebar"; });
      assert.ok((await player("open")).ok);
      assert.equal(await page.locator("article:popover-open").count(),1);
      console.log("PASS A06 explicit video IDs alone identify outer controls without including a sidebar");
    });

  await fixture("custom.example/late-class", css + '<article><video controls></video>' +
    '<div id=late style="position:absolute;bottom:0"><button>🔈</button></div></article>',
    async ({page, player, evaluate}) => {
      assert.ok((await player("open")).ok);
      await page.locator("video:popover-open").waitFor();
      await page.waitForTimeout(200);
      await evaluate(trace);
      const late = page.locator("#late");
      await late.evaluate(el => { el.className = "hovered"; });
      await page.waitForTimeout(240);
      assert.deepEqual(await evaluate("[scans,reads]"),[0,0]);
      await late.evaluate(el => { el.className = "vjs-control-bar"; });
      await page.locator("article:popover-open").waitFor();
      await late.locator("button").click();
      assert.equal(await evaluate("scans"),0);
      console.log("PASS A14 a late adapter class alone recovers controls while cosmetic classes cost zero reads");
    });

  await fixture("custom.example/text", css + '<article><video></video>' +
    '<button id=full style="position:absolute;bottom:0">전체화면</button></article>',
    async ({page, player, evaluate}) => {
      const button = page.locator("#full");
      await button.evaluate(el => { window.hits = 0; el.onclick = () => hits++; });
      await button.click();
      assert.ok((await player("open")).ok);
      await evaluate('globalThis.sent=[];chrome.runtime.sendMessage=async m=>{sent.push(m.action);return {ok:true}};0');
      await button.click();
      await button.evaluate(el => { el.textContent = "Fullscreen"; });
      await button.click();
      await button.evaluate(el => { el.innerHTML = "<span>Fullscreen</span>"; });
      await button.click();
      await button.evaluate(el => { el.innerHTML = '<span class="icon" aria-hidden="true">Fullscreen</span>'; });
      await button.click();
      assert.deepEqual(await evaluate("sent"),["restore","restore","restore"]);
      assert.equal(await page.evaluate(() => hits),2);
      console.log("PASS A11 visible fullscreen captions restore only the active player and nested icons stay native");
    });
}

async function exerciseMenuVisibility(fixture) {
  const base = '<article class=video-js style="position:relative"><video width=420 height=240></video>' +
    '<button id=settings aria-label=Settings style="position:absolute;left:0;bottom:0">Settings</button>';
  const capture = 'globalThis.sent=[];chrome.runtime.sendMessage=async m=>{sent.push(m.action);return {ok:true}};0';
  await fixture("custom.example/esc", base.replace("id=settings","id=settings aria-haspopup=menu aria-expanded=true") +
    '<div id=off role=menu style="position:absolute;left:-3000px;top:64px"><button>SD</button></div>' +
    '<div style="opacity:0"><div role=menu style="position:absolute;top:120px"><button>HD</button></div></div>' +
    '</article><div id=tip role=tooltip popover=manual><button>Close</button></div>',
    async ({page, player, evaluate}) => {
      await evaluate(capture);
      assert.ok((await player("open")).ok);
      await page.evaluate(() => {
        document.querySelector("#tip").showPopover();
        document.querySelector("#settings").focus();
      });
      const escape = async count => {
        await page.keyboard.press("Escape");
        assert.deepEqual(await evaluate("sent"),Array(count).fill("restore"));
      };
      await escape(1);
      await page.locator("#off").evaluate(el => { el.style.left = "20px"; });
      await escape(1);
      await page.locator("#off").evaluate(el => { el.hidden = true; });
      await escape(2);
      console.log("PASS A07 stale ARIA, tooltips, transparent ancestors and offscreen menus yield Esc to restore");
    });

  const menu = '<section id=owner><div id=quality role=menu style="position:fixed;left:120px;top:110px;' +
    'width:150px;height:85px;border-left:5px solid red"><button>HD</button></div></section>';
  await fixture("custom.example/fade", base.replace("id=settings","id=settings aria-controls=quality") +
    '</article><style>#quality,#owner{transition:opacity .15s}</style>' + menu,
    async ({page, player, evaluate}) => {
      await evaluate(capture);
      const geometry = () => page.locator("#quality").evaluate(el => {
        const css = getComputedStyle(el), r = el.getBoundingClientRect();
        return [r.width,r.height,css.borderTopWidth,css.borderRightWidth,css.borderBottomWidth,css.borderLeftWidth,
          css.borderLeftStyle,css.borderLeftColor];
      });
      const original = await geometry();
      assert.deepEqual(original,[155,85,"0px","0px","0px","5px","solid","rgb(255, 0, 0)"]);
      for (const target of ["#quality","#owner"]) {
        assert.ok((await player("open")).ok);
        await page.locator("#quality:popover-open").waitFor();
        assert.deepEqual(await geometry(),original);
        await page.keyboard.press("Escape");
        assert.deepEqual(await evaluate("sent"),[]);
        await page.locator(target).evaluate(el => { el.style.opacity = 0; });
        await page.waitForFunction(() => !document.querySelector("#quality").hasAttribute("popover") &&
          getComputedStyle(document.querySelector("#owner")).contentVisibility === "hidden");
        await page.keyboard.press("Escape");
        assert.deepEqual(await evaluate("sent.splice(0)"),["restore"]);
        await player("stop");
        await page.locator(target).evaluate(async el => {
          el.style.opacity = 1;
          await Promise.all(el.getAnimations().map(a => a.finished));
        });
        assert.deepEqual(await geometry(),original);
      }
      console.log("PASS A08 A12 fading menus and ancestors release their portals, asymmetric borders round trip");
    });

  await fixture("custom.example/notifications", base + "</article><section id=alerts></section><section id=portals></section>",
    async ({page, player}) => {
      assert.ok((await player("open")).ok);
      await page.locator("#settings").evaluate(el => {
        el.onclick = () => {
          document.querySelector("#alerts").innerHTML = ["status","alert","tooltip"].map(role =>
            '<div role="' + role + '" style="position:fixed;left:80px;top:60px"><button>Dismiss</button></div>').join("");
          setTimeout(() => {
            document.querySelector("#portals").innerHTML =
              '<div role=menu style="position:fixed;left:200px;top:120px"><button>HD</button></div>';
          },75);
        };
      });
      await page.locator("#settings").click();
      await page.locator("#portals :popover-open button").click();
      assert.equal(await page.locator("#alerts :popover-open").count(),0);
      assert.equal(await page.locator("#alerts").evaluate(el => getComputedStyle(el).contentVisibility),"hidden");
      console.log("PASS A09 fixed notifications cannot claim input intended for the next unlinked menu");
    });

  await fixture("custom.example/menu-ownership", base +
    '<button id=mute style="position:absolute;left:140px;bottom:0">Mute</button></article>' +
    '<section id=adshelf></section><section id=portal style="position:absolute;left:20px;top:30px"></section>',
    async ({page, player, evaluate}) => {
      await evaluate(capture);
      await page.evaluate(() => {
        const banner = () => {
          document.querySelector("#adshelf").innerHTML =
            '<div style="position:fixed;top:50px;left:60px"><button>Subscribe</button></div>' +
            '<div role=dialog style="position:fixed;top:80px"><button>Sign up</button></div>';
        };
        document.querySelector("#mute").onclick = banner;
        const gear = document.querySelector("#settings");
        gear.onclick = () => {
          banner();
          const mode = gear.dataset.mode;
          setTimeout(() => {
            const menu = document.createElement("div");
            menu.id = "options";
            menu.style.cssText = "top:50px;left:60px;position:" + (mode === "absolute" ? "absolute" : "fixed");
            if (mode !== "absolute") menu.setAttribute("role","listbox");
            if (mode === "large") menu.style.cssText += ";width:90vw;height:85vh";
            document.querySelector("#portal").append(menu);
            const fill = () => {
              menu.innerHTML = "<button>1080p</button>";
              menu.firstChild.onclick = e => { if (e.isTrusted) menu.dataset.hit = "yes"; };
            };
            if (mode === "delayed") setTimeout(fill,850);
            else fill();
          },0);
        };
      });
      assert.ok((await player("open")).ok);
      await page.locator("#mute").click();
      const assertSuspended = async () => {
        assert.equal(await page.locator("#adshelf [popover]").count(),0);
        assert.equal(await page.locator("#adshelf").evaluate(el => el.style.contentVisibility),"hidden");
      };
      await assertSuspended();
      for (const mode of ["absolute","delayed","large"]) {
        await page.locator("#settings").evaluate((el, mode) => { el.dataset.mode = mode; }, mode);
        await page.locator("#settings").click();
        const menu = page.locator("#options:popover-open");
        await menu.waitFor();
        await assertSuspended();
        const {x,y} = await menu.boundingBox();
        assert.deepEqual([x,y],mode === "absolute" ? [80,80] : [60,50]);
        await page.mouse.click(x + 10,y + 10);
        assert.equal(await menu.getAttribute("data-hit"),"yes",mode);
        await page.keyboard.press("Escape");
        assert.deepEqual(await evaluate("sent"),[],mode);
        await menu.evaluate(el => el.remove());
        await page.waitForFunction(() => document.querySelector("#portal").style.contentVisibility === "hidden");
      }
      console.log("PASS Mute and Settings leave subscription banners suspended while absolute, delayed and large menus receive clicks");
    });

  await fixture("custom.example/shadow-menus", base +
    '</article><section id=notice role=status></section><section id=primary></section><section id=secondary></section>',
    async ({page, player, evaluate}) => {
      await evaluate(capture);
      await page.evaluate(() => {
        function popup(host, id, role, left, content) {
          const root = document.querySelector(host).attachShadow({mode:"open"});
          root.innerHTML = '<div id="' + id + '" hidden role="' + role + '" style="position:fixed;top:90px;left:' +
            left + 'px;width:125px;height:48px">' + content + '</div>';
          return root.firstElementChild;
        }
        const notice = popup("#notice", "banner", "menu", 400, "<button>Dismiss</button>");
        const menu = popup("#primary", "options", "menu", 80, "<button aria-haspopup=listbox>Quality</button>");
        const sub = popup("#secondary", "choices", "listbox", 230, "<div></div>");
        sub.firstChild.attachShadow({mode:"open"}).innerHTML = "<button role=option>1080p</button>";
        document.querySelector("#settings").onclick = () => { notice.hidden = false; menu.hidden = false; };
        menu.firstChild.onclick = () => { menu.firstChild.disabled = true; sub.hidden = false; };
        document.addEventListener("keydown", e => {
          if (e.key !== "Escape") return;
          if (!sub.hidden) { sub.hidden = true; menu.firstChild.disabled = false; }
          else menu.hidden = true;
        });
      });
      assert.ok((await player("open")).ok);
      await page.locator("#settings").click();
      await page.locator("#options:popover-open button").click();
      assert.equal(await page.locator("#banner").getAttribute("popover"), null);
      await page.locator("#choices:popover-open [role=option]").click();
      for (const [id, owner] of [["choices","secondary"],["options","primary"]]) {
        await page.keyboard.press("Escape");
        assert.deepEqual(await evaluate("sent"), []);
        await page.waitForFunction(owner => document.getElementById(owner).style.contentVisibility === "hidden", owner);
        assert.equal(await page.locator("#" + id).getAttribute("popover"), null);
      }
      await page.keyboard.press("Escape");
      assert.deepEqual(await evaluate("sent"), ["restore"]);
      console.log("PASS hidden-only shadow menus and nested options receive Escape until both portals close");
    });

  await fixture("custom.example/menu-clip", base +
    '<div id=clipbox style="position:absolute;left:80px;top:100px;width:0;height:0;overflow:hidden">' +
    '<div role=listbox style="width:125px;height:48px"><button role=option>HD</button></div></div></article>',
    async ({page, player, evaluate}) => {
      await evaluate(capture);
      assert.ok((await player("open")).ok);
      await page.keyboard.press("Escape");
      assert.deepEqual(await evaluate("sent.splice(0)"),["restore"]);
      await page.locator("#clipbox").evaluate(el => { el.style.overflow = "visible"; });
      await page.locator("[role=option]").click();
      await page.keyboard.press("Escape");
      assert.deepEqual(await evaluate("sent"),[]);
      console.log("PASS a clipped listbox yields Escape until an item is reachable");
    });

  await fixture("custom.example/quality-overflow",
    '<article class=video-js style="display:flex;flex-direction:column;width:480px;height:270px">' +
    '<section style="position:relative"><video width=400 height=190></video></section>' +
    '<div class=controls style="height:55px;flex:none"><button>Mute</button></div></article>',
    async ({page, player}) => {
      for (const late of [false,true]) {
        if (late) assert.ok((await player("open")).ok);
        await page.locator("section").evaluate(el => el.insertAdjacentHTML("beforeend",
          '<div role=menu style="position:absolute;bottom:-40px;left:150px;z-index:1">' +
          '<button onclick="if(event.isTrusted)this.dataset.hit=1">1080p</button></div>'));
        if (!late) assert.ok((await player("open")).ok);
        const option = page.locator("[role=menu] button");
        await option.click();
        assert.equal(await option.getAttribute("data-hit"),"1");
        assert.ok((await option.boundingBox()).y > (await page.locator(".controls").boundingBox()).y);
        await player("stop");
        await page.locator("[role=menu]").evaluate(el => el.remove());
      }
      console.log("PASS existing and late quality choices can extend out of the media wrapper over a flow bar");
    });

  await fixture("custom.example/dialog-host", '<main role=dialog>' + base +
    '<button id=full aria-label=Fullscreen style="position:absolute;right:8px;bottom:8px">Full</button>' +
    '<section role=dialog hidden style="position:absolute;inset:0"><button aria-label=Fullscreen>Details</button></section>' +
    '</article></main>', async ({page, player, evaluate}) => {
    await evaluate(capture);
    await page.evaluate(() => {
      document.addEventListener("click", e => {
        if (!e.target.closest("article")) e.stopImmediatePropagation();
      }, true);
    });
    assert.ok((await player("open")).ok);
    await page.mouse.move(12,150);
    await page.mouse.move(12,4);
    await page.locator("body>div:popover-open").waitFor();
    const point = await evaluate(`(() => {
      const ui=chrome.dom.openOrClosedShadowRoot(document.querySelector("body>div[popover]"));
      globalThis.fit=ui.querySelector("[data-action=fitAspect]");
      const r=fit.getBoundingClientRect();
      return [r.x+r.width/2,r.y+r.height/2];
    })()`);
    await page.mouse.click(...point);
    await evaluate("fit.focus();0");
    await page.keyboard.press("Enter");
    assert.deepEqual(await evaluate("sent.splice(0)"),["fitAspect","fitAspect"]);
    await page.locator("#full").click();
    await page.keyboard.press("Escape");
    assert.deepEqual(await evaluate("sent.splice(0)"),["restore","restore"]);
    await page.locator("section").evaluate(el => { el.hidden = false; });
    await page.mouse.move(20,4);
    assert.equal(await page.locator("body>div:popover-open").count(),0);
    await page.locator("section button").click();
    await page.keyboard.press("Escape");
    assert.deepEqual(await evaluate("sent"),[]);
    console.log("PASS permanent dialog wrappers allow hover and fullscreen restore, panel capture works once and real dialogs keep input");
  });
}

async function exerciseToolsStability(fixture) {
  const movie = '<article id=movie class=video-js><video id=clip width=420 height=230></video></article>';
  await fixture("custom.example/tools-stability", movie + '<input id=steal><aside>chat</aside>',
    async ({page, player, evaluate, setZoom, tabActive}) => {
      await page.mouse.move(20, 180);
      assert.ok((await player("open")).ok);
      await evaluate(`globalThis.host = document.querySelector("body>div[popover]");
        globalThis.ui = chrome.dom.openOrClosedShadowRoot(host);
        globalThis.control = action => ui.querySelector('[data-action="' + action + '"]');
        globalThis.toolsOpen = () => !host.inert && host.matches(":popover-open") &&
          !ui.getElementById("tools").hidden && control("more").getAttribute("aria-expanded") === "true";
        globalThis.point = (action, edge) => {
          const r = control(action).getBoundingClientRect();
          // Older Chrome returns unzoomed DOMRects for a zoomed document root.
          const scale = innerWidth / document.documentElement.getBoundingClientRect().width;
          return [(edge ? r.left + 1 : r.x + r.width/2) * scale, (r.y + r.height/2) * scale];
        };
        globalThis.commands = [];
        chrome.runtime.sendMessage = async m => {
          commands.push(m.action);
          return {ok:true,targets:[{kind:"self"},{kind:"window",tabId:12},{kind:"window",tabId:13}]};
        };0`);
      const more = async (edge = false) => {
        await page.mouse.move(8, 4);
        const [x, y] = await evaluate('point("more",' + edge + ')');
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 1, y);
        await page.mouse.up();
        assert.equal(await evaluate("toolsOpen()"), true, "tools after moving with buttons=1");
      };
      const exit = async () => {
        await page.mouse.move(8, 300);
        assert.equal(await evaluate('host.inert && ui.getElementById("tools").hidden'), true);
      };
      const cdp = await page.context().newCDPSession(page);
      for (const width of [170, 238, 312, 480, 1280]) {
        await page.setViewportSize({width, height: 320});
        await more(true);
        const gap = await evaluate(`(() => {
          const r = ui.querySelector('[role="group"]').getBoundingClientRect();
          return [r.x + r.width / 2, r.bottom + 1];
        })()`);
        await page.mouse.move(...gap, {steps: 8});
        assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x,y) ===
          document.querySelector("body>div[popover]"), gap), true);
        await page.mouse.click(...gap);
        assert.equal(await evaluate("toolsOpen() && commands.length === 0"), true);
        for (const action of ["toggleBgBypass", "reselect", "swapCell"]) {
          const [x,y] = await evaluate('point("' + action + '")');
          assert.ok(x > 0 && x < width && y > 0 && y < 320, action + " at " + width);
          await page.mouse.move(x, y, {steps: 8});
          await page.mouse.click(x, y);
          assert.equal(await evaluate("toolsOpen()"), true, action + " at " + width);
          if (action === "reselect") assert.equal(await evaluate('ui.querySelector("[role=status]").hasAttribute("data-error")'), true);
        }
        assert.equal(await evaluate('control("toggleBgBypass").textContent'), "이 창 절전 켜기");
        assert.equal(await evaluate('ui.querySelector("[role=status]").hasAttribute("data-error")'), false);
        assert.equal(await evaluate('commands.pop() === "swapTargets" && !ui.getElementById("swap-picker").hidden'), true);
        await player("toggleBgBypass");
        await exit();
      }
      console.log("PASS U01 trusted 1px press movement, edge clicks, gaps and all tools work at 170–1280px");
      await cdp.send("Emulation.setDeviceMetricsOverride", {width: 800, height: 400, deviceScaleFactor: 1.5, mobile: false});
      await page.evaluate(() => { document.documentElement.style.zoom = "1.25"; });
      await page.evaluate(() => {
        window.presses = 0;
        for (const target of [window, document]) for (const type of ["pointerdown", "mousedown"]) {
          target.addEventListener(type, e => {
            presses++;
            document.querySelector("#steal").focus();
            e.preventDefault();
          }, true);
        }
      });
      // The click must not depend on reconstructing a target from rounded coordinates.
      await evaluate("ui.elementFromPoint = () => null; 0");
      await more();
      assert.ok(await page.evaluate(() => presses > 0));
      await exit();
      await page.evaluate(() => { document.documentElement.style.zoom = ""; });
      await cdp.send("Emulation.clearDeviceMetricsOverride");
      const baseDpr = await page.evaluate(() => devicePixelRatio);
      const waitForZoom = factor => page.waitForFunction(({baseDpr, factor}) =>
        Math.abs(devicePixelRatio / baseDpr - factor) < 0.001, {baseDpr, factor});
      try {
        await setZoom(1.25);
        await waitForZoom(1.25);
        await more();
        await exit();
      } finally {
        await setZoom(1);
        await waitForZoom(1);
      }
      console.log("PASS U01 150% DPI, CSS zoom, tab zoom and cancelled focus use the actual closed-root click target");
      const other = await page.context().newPage();
      try {
        await cdp.send("Emulation.setFocusEmulationEnabled", {enabled:false});
        await other.bringToFront();
        // In Chrome 114 headless, hasFocus() can stay true on an inactive tab.
        assert.equal(await tabActive(), false);
        await more();
        await exit();
      } finally {
        await other.close();
        await page.bringToFront();
        await cdp.detach();
      }
      await page.mouse.move(10, 4);
      await evaluate('control("more").focus();0');
      await page.keyboard.press("Enter");
      assert.equal(await evaluate('toolsOpen() && ui.activeElement === control("more")'), true);
      await page.keyboard.press("Space");
      assert.equal(await evaluate('toolsOpen()'), false);
      await evaluate('control("more").blur();0');
      await exit();
      await page.mouse.down();
      await page.mouse.move(10, 4);
      assert.equal(await evaluate("host.inert"), true);
      await page.mouse.up();
      console.log("PASS U01 inactive tab first click, keyboard activation and dragging over a closed panel");
    });

  await fixture("custom.example/linked-bars",
    '<section style="display:flex;flex-direction:column">' + movie + '<div id=outer></div></section>',
    async ({page, player}) => {
      const outer = page.locator("#outer");
      const bar = '<div class=vjs-control-bar><button aria-controls=clip onclick="this.dataset.hit=1">Play</button>' +
        '<button class=chat-toggle>Chat</button><a href="#info" class=playlist-toggle>Queue</a></div>';
      for (const [cls, content] of [["", bar], ["playlist-controls", bar.replace("vjs-control-bar", "plain")],
        ["playlist-controls", bar.replace("aria-controls=clip", "aria-label=Play")]]) {
        await outer.evaluate((el, cls) => { el.className = cls; el.replaceChildren(); }, cls);
        await player("open");
        await outer.evaluate((el, html) => { el.innerHTML = html; }, content);
        await page.locator("section:popover-open").waitFor();
        await outer.locator("button").first().click();
        assert.equal(await outer.locator("button").first().getAttribute("data-hit"), "1");
        await player("stop");
      }
      await outer.evaluate(el => { el.innerHTML = "<button>Play</button><button>Volume</button>"; });
      await player("open");
      assert.equal(await page.locator("article:popover-open").count(), 1, "unlinked playlist buttons");
      await player("stop");
      for (const excluded of ["<aside>chat</aside>", "<div role=log></div>", "<div role=feed></div>",
        "<video></video>", "<div class=chat>comments</div>"]) {
        await outer.evaluate((el, html) => { el.innerHTML = html; }, bar + excluded);
        await player("open");
        assert.equal(await page.locator("article:popover-open").count(), 1, excluded);
        await player("stop");
      }
      console.log("PASS E01 linked playlist controls with chat actions remain clickable and exclude real feeds and videos");
    });

  await fixture("custom.example/shadow-cover", movie, async ({page, player, evaluate}) => {
    await player("open");
    await page.mouse.move(10, 15);
    await evaluate(`globalThis.host = document.querySelector("body>div[popover]");
      globalThis.button = chrome.dom.openOrClosedShadowRoot(host).querySelector("button");
      globalThis.onTop = () => {
        const r = button.getBoundingClientRect();
        return document.elementFromPoint(r.x + r.width/2, r.y + r.height/2) === host;
      };globalThis.opens=0; host.addEventListener("beforetoggle", e => { if(e.newState === "open") opens++; });0`);
    assert.equal(await evaluate("onTop()"), true);
    await page.evaluate(() => {
      const root = document.querySelector("article").appendChild(document.createElement("section")).attachShadow({mode:"open"});
      const el = root.appendChild(document.createElement("div"));
      el.popover = "manual";
      el.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;margin:0";
      el.showPopover();
    });
    assert.equal(await evaluate("onTop()"), false);
    await page.mouse.move(15, 18);
    await page.mouse.move(25, 18);
    assert.deepEqual(await evaluate("[onTop(), opens]"), [true, 1]);
    console.log("PASS E04 a same-task shadow popover yields to the next hover exactly once");
  });
  await fixture("custom.example/scale-frame", movie.replace("</article>",
    '<iframe style="position:absolute;left:0;top:0;border:0;width:800px;height:250px;transform-origin:0 0" ' +
    'srcdoc="<body style=margin:0></body>"></iframe></article>'), async ({page, player}) => {
    await player("open");
    const frame = page.locator("iframe");
    for (const [scale, top, y, visible] of [[0.5,0,40,true], [2,0,65,false], [1,-80,20,true]]) {
      await page.mouse.move(100, 570);
      await frame.evaluate((el, [scale, top]) => {
        el.style.scale = scale;
        el.style.top = top + "px";
      }, [scale, top]);
      await page.mouse.move(100, y);
      assert.equal(await page.locator("body>div[popover]:popover-open").count(), Number(visible));
    }
    console.log("PASS E05 scaled and negatively offset child frame coordinates match the outer hover band");
  });

  await fixture("custom.example/style-cache", movie + '<aside style="content-visibility:auto!important">chat</aside>',
    async ({player, evaluate}) => {
      await evaluate(`globalThis.originalSet=Map.prototype.set;
        Map.prototype.set=function(k,v){
          if (typeof k==="string" && typeof v?.hadStyle === "boolean") globalThis.cache=this;
          return originalSet.call(this,k,v);
        };0`);
      await player("open");
      assert.deepEqual(await evaluate(`(async()=>{
        Map.prototype.set=originalSet;
        const aside=document.querySelector("aside"), copy=aside.cloneNode(true);
        for(let i=0;i<300;i++){
          aside.style.contentVisibility="var(--v-"+i+",auto)";
          await Promise.resolve();
        }
        const host = document.createElement("section");
        host.attachShadow({mode:"open"}).append(copy);
        document.querySelector("article").append(host);
        await Promise.resolve();
        return [cache.size<=64,copy.style.contentVisibility,copy.style.getPropertyPriority("content-visibility"),
          copy.getAttributeNames().some(name=>name.startsWith("data-broadcast-layout-"))];
      })()`), [true, "auto", "important", false]);
      await player("stop");
      assert.equal(await evaluate("cache.size"), 0);
      console.log("PASS E06 bounded suspension cache restores an evicted stamp inside a new shadow and clears on stop");
    });
}

async function exerciseHoverBar(fixture) {
  const css = '<style>article{position:relative;width:480px;height:270px}video{display:block;width:100%;height:100%}' +
    '#surface{position:absolute;inset:0;width:100%;height:100%;padding:0;border:0}' +
    '#title{position:absolute;top:0;left:10%;width:80%;height:34px}' +
    '#share,#close{position:absolute;top:0;width:72px;height:32px}#share{left:0}#close{right:0}</style>';
  const visible = page => page.locator("body>div[popover]").evaluate(el =>
    el.matches(":popover-open") && !el.inert && getComputedStyle(el).opacity === "1");
  for (const [route, attr, surface] of [
    ["www.youtube.com/watch?v=hint","id=movie_player","div role=button"],
    ["chzzk.naver.com/live/hint","class=pzp","button"],
    ["www.twitch.tv/hint","class=video-player","div role=button"],
    ["play.sooplive.com/hint/123","id=player","button"],
    ["custom.example/hint","class=video-js role=button","div role=button"]
  ]) {
    await fixture(route, css + "<article " + attr + "><video></video><" + surface +
      " id=surface aria-label=Play></" + surface.split(" ")[0] + ">" +
      '<a id=title href="#link">방송 제목</a><button id=share><span>Share</span></button>' +
      '<button id=close aria-label="닫기">×</button></article>',
      async ({page, player}) => {
        await page.setViewportSize({width:1280,height:720});
        await page.mouse.move(32,170);
        await page.evaluate(() => {
          window.hits = [];
          for (const id of ["share","title","close"]) document.getElementById(id).onclick = e => {
            e.preventDefault();
            if (e.isTrusted) hits.push(id);
          };
        });
        assert.ok((await player("open",{borderless:true})).ok);
        for (const x of [35,640,1240]) {
          await page.mouse.move(x,160);
          await page.mouse.click(x,20);
          assert.equal(await visible(page),false,route);
        }
        assert.deepEqual(await page.evaluate(() => hits),["share","title","close"]);
        await page.mouse.move(640,6);
        assert.equal(await visible(page),true,route);
        await page.mouse.move(180,12);
        await page.mouse.move(36,9);
        assert.equal(await visible(page),true,route);
        await page.mouse.move(24,200);
        assert.equal(await visible(page),false);
        assert.equal(await page.evaluate(() => document.elementFromPoint(16,44).id),"surface");
        await page.mouse.move(16,44);
        assert.equal(await visible(page),true,route);
        await page.mouse.move(16,150);
        await page.mouse.move(1200,28);
        assert.equal(await visible(page),true,route);
      });
  }
  console.log("PASS hover over full-size play layers works across five adapters, protects direct site clicks and crosses wide titles");

  const base = css + '<article class=video-js><video controls></video></article>';
  await fixture("custom.example/shadow-hover", css +
    '<article class=video-js><video controls></video><section style="position:absolute;inset:0"></section></article>',
    async ({page,player}) => {
      const host = page.locator("section");
      await host.evaluate(el => {
        el.attachShadow({mode:"open"}).innerHTML = '<div role=button style="position:absolute;inset:0">' +
          '<button style="position:absolute;top:0;left:40%;width:20%;height:38px"><span>Share</span></button></div>';
        el.shadowRoot.querySelector("button").onclick = () => { window.hit = true; };
      });
      await page.mouse.move(20,150);
      await player("open");
      await page.mouse.move(-5,-5);
      await page.mouse.click(640,20);
      assert.equal(await page.evaluate(()=>window.hit),true);
      assert.equal(await visible(page),false);
      // A non-composed pointerenter on the host may be the only entry signal.
      const enter = x => host.evaluate((el,x) => el.dispatchEvent(new PointerEvent("pointerenter",
        {view:window,clientX:x,clientY:30,pointerType:"mouse"})),x);
      const other = await page.context().newPage();
      try {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Emulation.setFocusEmulationEnabled",{enabled:false});
        await other.bringToFront();
        assert.equal(await page.evaluate(()=>document.hasFocus()),false);
        await enter(640);
        assert.equal(await visible(page),false);
        await enter(20);
        assert.equal(await visible(page),true);
        assert.equal(await page.evaluate(()=>document.hasFocus()),false);
      } finally { await other.close(); }
      console.log("PASS lone shadow host entry in an unfocused window distinguishes Share from the play surface");
    });

  await fixture("custom.example/entry", base, async ({page, player, evaluate}) => {
    await page.mouse.move(20,120);
    await player("open");
    await page.waitForTimeout(220);
    await evaluate(`globalThis.host=document.querySelector("body>div[popover]");
      globalThis.fire=(type,y,extra={})=>document.querySelector("video").dispatchEvent(
        new PointerEvent(type,{view:window,clientX:15,clientY:y,pointerType:"mouse",...extra}));
      globalThis.opened=()=>host.isConnected && !host.inert && host.style.opacity==="1" && host.matches(":popover-open");0`);
    assert.deepEqual(await evaluate(`(() => {
      const height = Object.getOwnPropertyDescriptor(window, "innerHeight");
      const rect = Element.prototype.getBoundingClientRect, path = Event.prototype.composedPath;
      let views = 0, boxes = 0, paths = 0;
      try {
        Object.defineProperty(window, "innerHeight", {...height, get(){views++;return height.get.call(this)}});
        Element.prototype.getBoundingClientRect = function(){boxes++;return rect.call(this)};
        Event.prototype.composedPath = function(){paths++;return path.call(this)};
        for (let i = 0; i < 1000; i++) fire("pointermove", 49 + i % 480);
        return [host.inert, views, boxes, paths];
      } finally {
        Object.defineProperty(window, "innerHeight", height);
        Element.prototype.getBoundingClientRect = rect;
        Event.prototype.composedPath = path;
      }
    })()`), [true, 0, 0, 0]);
    console.log("PASS 1000 moves below the inactive hint skip viewport, box and event path reads");
    for (const type of ["pointerenter","pointerover","mouseover"]) {
      assert.equal(await evaluate('fire("pointermove",150); fire("'+type+'",32);opened()'),true,type);
      assert.equal(await evaluate('fire("pointercancel",32); fire("pointerout",32);opened()'),true);
    }
    await page.mouse.move(10,-1);
    assert.equal(await visible(page),false);
    await page.mouse.move(15,28);
    assert.equal(await visible(page),true);
    assert.equal(await evaluate('fire("pointermove",120); fire("pointermove",4,{pointerType:"touch"});opened()'),false);
    assert.equal(await evaluate('fire("pointermove",42,{buttons:1});opened()'),false);
    await page.setViewportSize({width:200,height:120});
    await page.mouse.move(15,40);
    assert.equal(await visible(page),false);
    await page.mouse.move(15,30);
    assert.equal(await visible(page),true);
    await page.setViewportSize({width:1280,height:720});
    await page.waitForTimeout(260);
    const costs = await evaluate(`(() => {
      const proto=Element.prototype, style=CSSStyleDeclaration.prototype;
      const rect=proto.getBoundingClientRect, get=style.getPropertyValue, query=document.querySelectorAll;
      let boxes=0, reads=0, scans=0, toggles=0;
      host.addEventListener("beforetoggle",()=>toggles++);
      proto.getBoundingClientRect=function(){boxes++;return rect.call(this)};
      style.getPropertyValue=function(name){if(name==="width")reads++;return get.call(this,name)};
      document.querySelectorAll=function(s){if(s==="*")scans++;return query.call(this,s)};
      try {
        for(let i=0;i<120;i++)fire("pointermove",20+i%25);
        return [opened(),boxes,reads,scans,toggles];
      } finally {
        proto.getBoundingClientRect=rect;style.getPropertyValue=get;delete document.querySelectorAll;
      }
    })()`);
    assert.deepEqual(costs,[true,0,0,0,0]);
    console.log("PASS fast entry, in-document pointer loss, touch, drag and 120px windows respect the hover band");
    console.log("PASS 120 moves in the empty hover band cause zero geometry reads, width reads, full scans or popover toggles");
  });

  await fixture("custom.example/layers", base +
    '<section id=layer popover=manual style="position:fixed;inset:0;margin:0;width:100%;height:65px"></section>' +
    '<dialog><button>OK</button></dialog>', async ({page, player, evaluate}) => {
      await page.mouse.move(20,160);
      await player("open");
      await page.mouse.move(20,30);
      await evaluate(`globalThis.host=document.querySelector("body>div[popover]");
        globalThis.ui=chrome.dom.openOrClosedShadowRoot(host);
        globalThis.onTop=()=>{
          const b=ui.querySelector("button"),r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
          return host.isConnected && !host.inert && host.style.opacity==="1" && host.matches(":popover-open") &&
            document.elementFromPoint(x,y)===host && ui.elementFromPoint(x,y)===b;
        };0`);
      assert.equal(await evaluate("onTop()"),true);
      for (const damage of ["host.remove()", "host.hidePopover()", "host.removeAttribute('popover')",
        "host.inert=true", "host.style.opacity='0'"]) {
        // Same task: a delayed layout refresh cannot mask a broken hover.
        assert.equal(await evaluate(damage + ';document.querySelector("video").dispatchEvent(' +
          'new PointerEvent("pointermove",{view:window,clientX:20,clientY:34}));onTop()'),true,damage);
      }
      const layer = page.locator("#layer");
      await layer.evaluate(el=>el.showPopover());
      assert.equal(await evaluate("onTop()"),false);
      await page.mouse.move(40,30);
      assert.equal(await evaluate("onTop()"),true);
      await layer.evaluate(el=>el.hidePopover());
      await page.locator("article").evaluate(el=>el.hidePopover());
      await page.locator("article:popover-open").waitFor();
      assert.equal(await evaluate("onTop()"),true);
      for (const role of ["menu","listbox","dialog"]) {
        await page.mouse.move(20,140);
        await layer.evaluate((el,role)=>{el.setAttribute("role",role);el.showPopover()},role);
        await page.mouse.move(20,6);
        assert.equal(await visible(page),false,role);
        await layer.evaluate(el=>el.hidePopover());
      }
      await page.locator("dialog").evaluate(el=>el.showModal());
      await page.mouse.move(25,4);
      assert.equal(await visible(page),false);
      await page.locator("dialog").evaluate(el=>el.close());
      await page.mouse.move(30,4);
      assert.equal(await evaluate("onTop()"),true);
      console.log("PASS immediate host repair and one-shot top-layer recovery respect menus, modal dialogs and player re-promotion");
    });

  await fixture("custom.example/scaling",base, async ({page,player}) => {
    const cdp = await page.context().newCDPSession(page);
    await player("open",{borderless:true,fullscreen:true});
    for (const [width,height,deviceScaleFactor] of [[2560,1440,1.5],[1280,720,1.5],[1280,720,1]]) {
      await cdp.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor,mobile:false});
      assert.deepEqual(await page.evaluate(()=>[innerWidth,innerHeight,devicePixelRatio]),[width,height,deviceScaleFactor]);
      await page.mouse.move(95,100);
      await page.mouse.move(95,49);
      assert.equal(await visible(page),false);
      await page.mouse.move(95,44);
      assert.equal(await visible(page),true);
    }
    console.log("PASS the hover band uses CSS pixels at 4K 150% and in scaled and unscaled split windows");
  });

  const frameHTML = '<iframe srcdoc="<style>body{margin:0}button{position:absolute;left:40%;top:0;width:20%;height:38px}</style>' +
    '<article class=video-js><video width=480 height=270></video><button>Share</button></article>"></iframe>';
  for (const html of [frameHTML, '<section><template shadowrootmode=open>' + frameHTML + '</template></section>']) {
    await fixture("custom.example/frame-hover", html, async ({page,player,evaluate}) => {
      const frame = page.frameLocator("iframe");
      await frame.locator("button").waitFor();
      await frame.locator("button").evaluate(el => { el.onclick = () => { el.textContent = "Clicked"; }; });
      await player("open");
      await frame.locator("article:popover-open").waitFor();
      await page.mouse.move(-5,-5);
      await page.mouse.click(640,20);
      assert.equal(await visible(page),false,"first frame action");
      assert.equal(await frame.locator("button").textContent(),"Clicked");
      await page.mouse.move(20,160);
      await page.mouse.move(20,38);
      assert.equal(await visible(page),true,"frame");
      const [x,y] = await evaluate(`(() => {
        const h=document.querySelector("body>div[popover]"),ui=chrome.dom.openOrClosedShadowRoot(h);
        const r=ui.querySelector("[data-action=more]").getBoundingClientRect();
        return [r.x+r.width/2,r.y+r.height/2];
      })()`);
      await page.mouse.move(x,y);
      assert.equal(await visible(page),true,"crossing out of frame to panel");
      await page.mouse.click(x,y);
      assert.equal(await evaluate('chrome.dom.openOrClosedShadowRoot(document.querySelector("body>div[popover]")).querySelector("#tools").hidden'),false);
      await page.mouse.move(25,180);
      assert.equal(await visible(page),false,"back to frame");
    });
  }
  console.log("PASS same-origin frames in light and shadow DOM protect Share and allow crossing to the bar");

  await fixture("custom.example/linked-top", css +
    '<article class=video-js><video width=480 height=270></video><button aria-controls=menu ' +
    'style="position:absolute;bottom:0">Settings</button></article>' +
    '<section id=menu hidden role=menu style="position:fixed;top:0;left:25%;width:50%;height:80px">' +
    '<button>720p</button></section>', async ({page,player,evaluate}) => {
      await player("open");
      await page.mouse.move(10,30);
      const top = () => evaluate(`(() => {
        const h=document.querySelector("body>div[popover]");
        const b=chrome.dom.openOrClosedShadowRoot(h).querySelector("button").getBoundingClientRect();
        return document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)===h;
      })()`);
      assert.equal(await top(),true);
      await page.locator("#menu").evaluate(el=>{ el.hidden=false; });
      await page.locator("#menu:popover-open").waitFor();
      assert.equal(await top(),false);
      await page.mouse.move(15,32);
      assert.equal(await top(),true);
      await page.mouse.move(640,3);
      assert.equal(await visible(page),false);
      assert.equal(await page.locator("#menu:popover-open").count(),1);
      console.log("PASS a raised player portal yields the top layer on hover outside it, keeps the edge inside its menu");
    });
}

async function exercisePlatformNavigation(fixture) {
  const soop = [
    ["vod.sooplive.com/player/12/embed", true], ["play.sooplive.com/channel/embed", true],
    ["play.sooplive.com/channel/12/embed", true], ["play.sooplive.com/channel", true],
    ["play.sooplive.co.kr/channel/12/embed", true], ["play.sooplive.co.kr/channel/embed", true],
    ["vod.sooplive.co.kr/player/12/embed", true], ["vod.sooplive.co.kr/player/12", false],
    ["play.sooplive.co.kr/channel", false], ["play.sooplive.com/login", false],
    ["play.sooplive.com/login/callback", false], ["vod.sooplive.com/player/not-a-number/embed", false],
    ["vod.sooplive.com/player/12/comments", false]
  ];
  const twitch = [
    ["player.twitch.tv/?channel=abc", true], ["player.twitch.tv/?video=v123&parent=a&parent=b", true],
    ["player.twitch.tv/?video=v40464143&collection=abcDeF1ghIJ2kL&parent=custom.example", true],
    ["player.twitch.tv/?collection=abc&video=123", true], ["player.twitch.tv/?collection=abc", true],
    ["player.twitch.tv/?channel=a&collection=abc", false], ["player.twitch.tv/?channel=a&video=123&collection=abc", false],
    ["player.twitch.tv/?video=&collection=abc", false], ["player.twitch.tv/?video=v1&collection=%20", false],
    ["player.twitch.tv/?video=v1&video=v2&collection=abc", false], ["player.twitch.tv/?video=v1&collection=a&collection=b", false],
    ["player.twitch.tv/?video=vabc&collection=abc", false], ["player.twitch.tv/?video=v1&collection=x%2Fy", false],
    ["clips.twitch.tv/embed?clip=Clip_1-x", true], ["player.twitch.tv/", false],
    ["player.twitch.tv/?parent=abc&channel=", false], ["player.twitch.tv/?video=abc", false],
    ["player.twitch.tv/?channel=a&channel=b", false], ["player.twitch.tv/?channel=a&video=123", false],
    ["clips.twitch.tv/embed", false], ["clips.twitch.tv/embed?clip=%20", false],
    ["clips.twitch.tv/embed?clip=a&clip=", false], ["player.twitch.tv:8443/?channel=abc", false]
  ];
  const youtube = [
    ["www.youtube.com:443/embed/A", true], ["www.youtube-nocookie.com/embed/videoseries?list=L", true],
    ["www.youtube.com/embed/chat", false], ["www.youtube.com/embed/videoseries", false],
    ["www.youtube.com/embed/videoseries?list=a&list=b", false], ["youtube.com/embed?playlist=A,,B", false],
    ["http://www.youtube.com/embed/A", false], ["user@www.youtube.com/embed/A", false]
  ];
  const naver = [
    ["chzzk.naver.com/embed/live/abc", true], ["chzzk.naver.com/embed/clip/abc", true],
    ["tv.naver.com/embed/123", true], ["chzzk.naver.com/embed/chat/abc", false],
    ["chzzk.naver.com/embed/live/abc/chat", false], ["tv.naver.com/embed/comments/123", false]
  ];
  const uid = "0123456789abcdef0123456789abcdef";
  const guid = "12345678-90ab-cdef-1234-567890abcdef";
  const kaltura = "cdnapisec.kaltura.com/p/123/embedPlaykitJs/uiconf_id/456?";
  const external = [
    ["player.kick.com/my-channel", true], ["player.kick.com/chat", false], ["player.kick.com/abc/chat", false],
    ["rumble.com/embed/v123x/?pub=abc", true], ["rumble.com/embed/v", false],
    ["player.bilibili.com/player.html?bvid=BV1B7411m7LV", true], ["player.bilibili.com/player.html?aid=123", true],
    ["player.bilibili.com/player.html?episodeId=456", true], ["player.bilibili.com/player.html?aid=abc", false],
    ["player.bilibili.com/player.html?bvid=abc", false], ["player.bilibili.com/player.html?cid=123", false],
    ["www.bilibili.com/blackboard/live/live-activity-player.html?cid=123", true],
    ["www.bilibili.com/blackboard/live/live-activity-player.html?cid=123&cid=456", false],
    ["embed.nicovideo.jp/watch/sm1234", true], ["embed.nicovideo.jp/watch/1234", false],
    ["vimeo.com/event/123/embed", true], ["vimeo.com/event/123/chat", false],
    ["iframe.cloudflarestream.com/" + uid, true], ["customer-demo.cloudflarestream.com/" + uid + "/iframe", true],
    ["customer-demo.cloudflarestream.com.evil.test/" + uid + "/iframe", false], ["iframe.cloudflarestream.com/abc", false],
    ["iframe.mediadelivery.net/embed/12/" + guid, true], ["player.mediadelivery.net/play/12/" + guid, true],
    ["iframe.mediadelivery.net/embed/12/abc", false], ["streamable.com/e/abc123", true], ["streamable.com/abc123", false],
    ["odysee.com/$/embed/my-video/" + uid + "12345678", true], ["odysee.com/$/embed/my-video/" + uid, false],
    ["odysee.com/$/embed/영상/" + uid + "12345678", true], ["odysee.com/$/embed/foo%2Fbar/" + uid + "12345678", false],
    ["player.mux.com/abc123XYZ456abc123XYZ456", true], ["player.mux.com/abc123XYZ456/settings", false],
    ["content.jwplatform.com/players/abcd1234-efgh5678.html", true], ["content.jwplatform.com/players/abc.html", false],
    ["players.brightcove.net/123/default_default/index.html?videoId=456", true],
    ["players.brightcove.net/123/default_default/index.html?playlistId=456", true],
    ["players.brightcove.net/123/default_default/index.html?videoId=", false],
    [kaltura + "iframeembed=true&entry_id=1_abc", true], [kaltura + "entry_id=1_abc", false],
    [kaltura + "iframeembed=true", false], [kaltura + "iframeembed=false&entry_id=1_abc", false],
    ["cdnapisec.kaltura.com/p/1/sp/100/embedIframeJs/uiconf_id/2/partner_id/1?entry_id=1_abc&iframeembed=true", true],
    ["geo.dailymotion.com/player/X1.html?video=x1234", true], ["geo.dailymotion.com/player/X1.html?video=%20", false],
    ["geo.dailymotion.com/player/X1.html?playlist=x1234", true], ["geo.dailymotion.com/player/X1.html?playlist=x&playlist=y", false],
    ["tv.kakao.com/embed/player/cliplink/12345", true], ["tv.kakao.com/embed/player/cliplink/abc", false],
    ["play-tv.kakao.com/embed/player/livelink/123", true], ["play-tv.kakao.com/embed/player/livelink/abc", false]
  ];
  for (const [route, cases] of [
    ["custom.example/embeds", [...soop, ...twitch, ...youtube, ...naver, ...external]],
    ["play.sooplive.com/channel/embed", soop], ["play.sooplive.com/channel/12/embed", soop],
    ["www.youtube.com/watch?v=A", youtube], ["www.twitch.tv/channel", twitch], ["chzzk.naver.com/live/a", naver]
  ]) {
    await fixture(route, "", async ({page, player}) => {
      for (const [src, expected] of cases) {
        await page.evaluate(src => {
          const frame = document.createElement("iframe");
          frame.src = src.includes("://") ? src : "https://" + src;
          document.body.replaceChildren(frame);
        }, src);
        assert.equal((await player("open")).ok, expected, route + " -> " + src);
        assert.equal(await page.locator("iframe:popover-open").count(), Number(expected), route + " -> " + src);
        await player("stop");
      }
    });
  }
  console.log("PASS SOOP live and VOD paths, Dailymotion and KakaoTV embeds accept only valid player URLs");
  console.log("PASS custom and dedicated embeds reject chat, login, insecure origins and missing or ambiguous IDs");
  console.log("PASS Twitch collections can start at a single valid video in custom and dedicated embeds");
  console.log("PASS external live and on-demand embeds enforce provider-specific hosts, paths and content IDs");

  for (const [route, attr] of [
    ["chzzk.naver.com/video/", "class=pzp"], ["play.sooplive.com/channel/", "id=player"],
    ["vod.sooplive.com/player/", "id=player"]
  ]) {
    const main = '<main><article ' + attr + '><video data-video-id=111 width=400 height=240></video></article></main>';
    await fixture(route + "111", main + '<video controls data-video-id=333 width=720 height=405></video>',
      async ({page, player}) => {
        assert.ok((await player("open")).ok);
        assert.equal(await page.locator("main article:popover-open").count(), 1, route);
        await page.evaluate(() => {
          history.pushState({}, "", location.pathname.replace("111", "222"));
          document.querySelector("main video").outerHTML = "<video data-video-id=222></video>";
        });
        await page.waitForFunction(() => document.querySelector("main video").style.width === "100%");
        assert.equal(await page.locator("main article:popover-open").count(), 1, route);
      });
  }
  console.log("PASS numeric CHZZK and SOOP DOM IDs agree with route IDs on open and SPA replacement");

  for (const [route, query, attr] of [
    ["www.youtube.com/embed?list=A", "?list=B", "class=html5-video-player"],
    ["www.youtube.com/embed/videoseries?list=A", "?list=B", "class=html5-video-player"],
    ["player.twitch.tv/?collection=A", "?collection=B", "class=video-player"]
  ]) {
    await fixture(route, '<article ' + attr + ' data-video-id=A><video></video></article>', async ({page, player}) => {
      assert.ok((await player("open")).ok, route);
      await page.evaluate(({query, attr}) => {
        history.pushState({}, "", query);
        document.querySelector("article").outerHTML = '<article ' + attr + ' data-video-id=B><video></video></article>';
      }, {query, attr});
      await page.locator("article[data-video-id=B]:popover-open").waitFor();
    });
  }
  await fixture("player.twitch.tv/?channel=live&video=v111",
    '<article class=video-player data-video-id=111><video width=640></video></article>' +
    '<article class=video-player data-channel=live data-video-id=222><video width=320></video></article>',
    async ({page, player}) => {
      assert.ok((await player("open")).ok);
      assert.equal(await page.locator("[data-channel]:popover-open").count(), 1);
    });
  console.log("PASS YouTube playlist and Twitch collection changes select replacements and Twitch channel takes priority");

  await fixture("www.youtube.com/watch?v=A",
    '<main><article id=movie_player data-video-id=A><video></video></article></main><aside></aside>',
    async ({page, player, evaluate}) => {
      assert.ok((await player("open")).ok);
      await page.evaluate(() => {
        history.pushState({}, "", "/watch?v=B");
        document.querySelector("main").replaceChildren();
        document.querySelector("aside").innerHTML = '<div class=html5-video-player><video width=120 height=68></video></div>';
      });
      await page.waitForTimeout(260);
      await evaluate("performance.now = () => Performance.prototype.now.call(performance) + 9000; 0");
      await page.evaluate(() => history.replaceState({}, "", "/watch?v=B&t=1"));
      await page.waitForTimeout(260);
      assert.equal(await page.locator("aside :popover-open").count(), 0);
      await page.locator("main").evaluate(el => { el.innerHTML = '<article id=movie_player><video></video></article>'; });
      await page.locator("#movie_player:popover-open").waitFor();
      await evaluate("delete performance.now");
      await page.evaluate(() => {
        history.pushState({}, "", "/watch?v=C");
        document.querySelector("main").innerHTML = '<video controls width=640 height=360></video>';
      });
      await page.waitForTimeout(260);
      await evaluate("performance.now = () => Performance.prototype.now.call(performance) + 9000; 0");
      await page.evaluate(() => history.replaceState({}, "", "/watch?v=C&t=1"));
      await page.locator("main video:popover-open").waitFor();
      assert.equal(await page.locator("aside :popover-open").count(), 0);
      await evaluate("delete performance.now");
    });
  console.log("PASS desktop watch timeout skips an ID-less sidebar and accepts the delayed main player");

  await fixture("custom.example/app#/watch/A", '<article class=video-js data-video-id=A><video></video></article>',
    async ({page, player}) => {
      assert.ok((await player("open")).ok);
      await page.evaluate(() => {
        history.replaceState({}, "", "#/watch/A?quality=hd");
        document.querySelector("article").outerHTML = '<article class=video-js data-video-id=other><video></video></article>';
      });
      await page.waitForTimeout(260);
      assert.equal(await page.locator("article:popover-open").count(), 0);
      await page.locator("article").evaluate(el => { el.dataset.videoId = "A"; });
      await page.locator("article:popover-open").waitFor();
    });
  console.log("PASS hash quality changes preserve the selected video identity across an ad");

  async function trackFrame(evaluate) {
    await evaluate('(' + (() => {
      const nav = document.querySelector("iframe").contentWindow.navigation;
      globalThis.frameListeners = globalThis.frameScans = globalThis.innerScans = 0;
      globalThis.frameObservers = new Set();
      for (const {prototype} of [MutationObserver, ResizeObserver, IntersectionObserver]) {
        const {observe, disconnect} = prototype;
        prototype.observe = function(...args) { frameObservers.add(this); return observe.apply(this, args); };
        prototype.disconnect = function() { frameObservers.delete(this); return disconnect.call(this); };
      }
      for (const method of ["addEventListener", "removeEventListener"]) {
        const original = nav[method];
        nav[method] = function(type, ...args) {
          if (type === "currententrychange") frameListeners += method === "addEventListener" ? 1 : -1;
          return original.call(this, type, ...args);
        };
      }
      for (const doc of [document, document.querySelector("iframe").contentDocument]) {
        const query = doc.querySelectorAll;
        doc.querySelectorAll = function(selector) {
          if (selector === "*") {
            if (doc === document) frameScans++;
            else innerScans++;
          }
          return query.call(this, selector);
        };
      }
    }) + ')()');
  }

  await fixture("custom.example/outer", "", async ({page, player, evaluate}) => {
    await page.route("https://custom.example/watch/**", r => r.fulfill({contentType: "text/html",
      body: '<article class=video-js data-video-id=A><video></video></article>'}));
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.src = "/watch/A";
      document.body.append(frame);
    });
    const frame = page.frameLocator("iframe");
    await frame.locator("video").waitFor();
    await trackFrame(evaluate);
    assert.ok((await player("open")).ok);
    const before = await evaluate("frameScans");
    await frame.locator("article").evaluate(() => history.pushState({}, "", "/watch/B"));
    await page.waitForTimeout(260);
    assert.deepEqual(await evaluate("[frameListeners, frameScans]"), [1, before + 1]);
    await frame.locator("article").evaluate(el => {
      el.outerHTML = '<article class=video-js data-video-id=B><video></video></article>';
    });
    await frame.locator("article[data-video-id=B]:popover-open").waitFor();
    assert.equal(await page.locator("iframe:popover-open").count(), 1);
    await player("stop");
    assert.deepEqual(await evaluate("[frameListeners, frameObservers.size]"), [0, 0]);
    assert.equal(await frame.locator("article:popover-open").count(), 0);
  });
  console.log("PASS same-origin iframe history replacement keeps both enclosing frame and video enlarged");

  await fixture("www.youtube.com/watch?v=outer", "", async ({page, player}) => {
    await page.setViewportSize({width:900, height:510});
    await page.route("https://www.youtube.com/embed/A", r => r.fulfill({contentType:"text/html",
      body: '<article id=movie_player data-video-id=A><video width=480 height=270></video></article>'}));
    await page.evaluate(() => {
      document.body.innerHTML = '<iframe width=900 height=510 src="/embed/A"></iframe>';
    });
    const frame = page.frameLocator("iframe");
    await frame.locator("video").waitFor();
    assert.ok((await player("open")).ok);
    assert.deepEqual(await frame.locator("video").evaluate(el => [el.getBoundingClientRect().width,
      el.style.getPropertyPriority("width")]), [900, "important"]);
    await frame.locator("article").evaluate(el => {
      history.pushState({}, "", "/embed/B");
      el.outerHTML = '<article id=movie_player data-video-id=B><video width=480 height=270></video></article>';
    });
    await frame.locator("article[data-video-id=B]:popover-open").waitFor();
    assert.equal(await page.locator("iframe:popover-open").count(), 1);
    assert.equal(await frame.locator("video").evaluate(el => el.getBoundingClientRect().width), 900);
  });
  console.log("PASS a same-origin YouTube embed selects its smaller video and tracks the embedded history");

  for (const order of ["insert-first", "same-task", "history-first"]) {
    await fixture("www.youtube.com/watch?v=outer", "", async ({page, player, evaluate}) => {
      await page.setViewportSize({width:900, height:510});
      await page.route("https://www.youtube.com/embed/A", r => r.fulfill({contentType:"text/html",
        body: '<main></main><div class=chat></div>'}));
      await page.evaluate(() => {
        document.body.innerHTML = '<iframe width=900 height=510 src="/embed/A"></iframe>';
      });
      const frame = page.frameLocator("iframe");
      const main = frame.locator("main");
      await main.waitFor({state:"attached"});
      await trackFrame(evaluate);
      assert.ok((await player("open")).ok);
      assert.equal(await page.locator("iframe:popover-open").count(), 1);
      const before = await evaluate("[frameScans, innerScans]");
      await frame.locator(".chat").evaluate(el => {
        el.innerHTML = '<article class=html5-video-player><video controls></video></article>';
        el.firstChild.dataset.videoId = "B";
      });
      await page.waitForTimeout(230);
      assert.deepEqual(await evaluate("[frameScans, innerScans]"), before);
      if (order === "history-first") {
        await main.evaluate(() => history.pushState({}, "", "/embed/B"));
        await page.waitForTimeout(230);
        assert.equal(await evaluate("frameScans"), before[0] + 1);
        assert.equal(await page.locator("iframe:popover-open").count(), 1);
        assert.equal(await frame.locator(".chat :popover-open").count(), 0);
      }
      await main.evaluate(async (el, order) => {
        const id = order === "insert-first" ? "A" : "B";
        el.innerHTML = '<article id=movie_player data-video-id=' + id + '><video width=480 height=270></video></article>';
        if (order === "insert-first") {
          const video = el.querySelector("video"), canvas = document.createElement("canvas");
          video.muted = true;
          video.srcObject = canvas.captureStream(4);
          canvas.getContext("2d").fillRect(0, 0, 40, 40);
          await video.play();
        }
        if (order === "same-task") history.pushState({}, "", "/embed/B");
      }, order);
      const size = () => frame.locator("main video").evaluate(el => [el.getBoundingClientRect().width,
        el.style.getPropertyPriority("width")]);
      await frame.locator("main article:popover-open").waitFor();
      assert.deepEqual(await size(), [900, "important"], order);
      if (order === "insert-first") {
        await main.evaluate(() => history.pushState({}, "", "/embed/B"));
        await page.waitForTimeout(230);
        assert.deepEqual(await size(), [900, "important"]);
        await main.evaluate(el => {
          for (const track of el.querySelector("video").srcObject.getTracks()) track.stop();
          el.innerHTML = '<article id=movie_player data-video-id=B><video width=480 height=270></video></article>';
        });
      }
      await frame.locator("article[data-video-id=B]:popover-open").waitFor();
      assert.deepEqual(await size(), [900, "important"]);
      assert.equal(await evaluate("frameListeners"), 1);
      await player("stop");
      assert.deepEqual(await evaluate("[frameListeners, frameObservers.size]"), [0, 0]);
      assert.deepEqual(await size(), [480, ""]);
    });
  }
  console.log("PASS an initially empty same-origin embed promotes its video before, during or after pushState without scanning chat");

  for (const delay of [0, 260]) {
    await fixture("custom.example/frame-reload", "", async ({page, player, evaluate}) => {
      await page.route("https://custom.example/watch/**", r => r.fulfill({contentType:"text/html",
        body: '<article class=video-js data-video-id=' + r.request().url().split("/").pop() + '><video></video></article>'}));
      await page.evaluate(() => { document.body.innerHTML = '<iframe src="/watch/A"></iframe>'; });
      const frame = page.frameLocator("iframe");
      await frame.locator("article[data-video-id=A]").waitFor();
      assert.ok((await player("open")).ok);
      await frame.locator("article").evaluate(delay => {
        history.pushState({}, "", "/watch/B");
        setTimeout(() => location.reload(), delay);
      }, delay);
      await frame.locator("article[data-video-id=B]").waitFor();
      await frame.locator("article[data-video-id=B]:popover-open").waitFor();
      await evaluate("performance.now=()=>Performance.prototype.now.call(performance)+9000;0");
      await page.evaluate(() => history.replaceState({}, "", "#time"));
      await page.waitForTimeout(260);
      assert.equal(await frame.locator("article:popover-open").count(), 1);
      await evaluate("delete performance.now");
      await frame.locator("article").evaluate(el => {
        history.pushState({}, "", "/watch/C");
        el.outerHTML = '<article class=video-js data-video-id=C><video></video></article>';
      });
      await frame.locator("article[data-video-id=C]:popover-open").waitFor();
      assert.equal(await page.locator("iframe:popover-open").count(), 1);
    });
  }
  console.log("PASS an iframe reload before or after a pending history update rebinds the new document and follows the next video");
}

async function exerciseVisibilityTransitions(fixture) {
  await fixture("custom.example/opacity-transition",
    '<style>video{opacity:.75;transition:opacity .25s ease-in 40ms, transform .1s linear}</style>' +
    '<article class=video-js><video></video></article>', async ({page, player, evaluate}) => {
      const video = page.locator("video"), stage = page.locator("article:popover-open");
      for (const mode of ["rule", "priority", "inline", "inline-priority"]) {
        const raw = await video.evaluate((el, mode) => {
          const style = document.styleSheets[0].cssRules[0].style;
          style.setProperty("transition", "opacity .25s ease-in 40ms, transform .1s linear", mode === "priority" ? "important" : "");
          if (mode.startsWith("inline")) el.style.setProperty("transition", "opacity .35s ease-out",
            mode === "inline-priority" ? "important" : "");
          return el.getAttribute("style");
        }, mode);
        const transition = () => video.evaluate(el => getComputedStyle(el).transition);
        const original = await transition();
        assert.ok((await player("open")).ok);
        await stage.waitFor();
        await page.waitForTimeout(350);
        await evaluate('globalThis.widthReads=0; if(!globalThis.savedRead){' +
          'globalThis.savedRead=CSSStyleDeclaration.prototype.getPropertyValue;' +
          'CSSStyleDeclaration.prototype.getPropertyValue=function(k){if(k==="width")widthReads++;return savedRead.call(this,k)}};0');
        await video.evaluate(el => el.classList.toggle("hover"));
        await page.waitForTimeout(240);
        assert.equal(await evaluate("widthReads"), 0);
        assert.ok((await transition()).includes(original), original);
        // No playback or interaction to rescue a missed CSSOM notification.
        await page.evaluate(() => document.styleSheets[0].insertRule("video{visibility:hidden!important}", 0));
        await stage.waitFor({state:"detached", timeout:1500});
        await page.evaluate(() => document.styleSheets[0].deleteRule(0));
        await stage.waitFor({timeout:1500});
        await player("stop");
        assert.equal(await transition(), original);
        assert.equal(await video.getAttribute("style"), raw);
        assert.equal(await page.evaluate(() => document.adoptedStyleSheets.length), 0);
      }
      console.log("PASS CSSOM visibility releases idle translucent video without replacing site opacity and transform transitions");
    });
}

async function exerciseDynamicVisibility(fixture) {
  for (const mode of ["dynamic", "zero"]) {
    await fixture("custom.example/visibility-" + mode,
      '<style>video{opacity:.75}.fade{transition:opacity 200ms}.zero{transition:all 0s}</style>' +
      '<article class=video-js><video class="' + mode + '"></video></article>', async ({page, player, evaluate}) => {
        const video = page.locator("video"), stage = page.locator("article:popover-open");
        assert.ok((await player("open")).ok);
        await stage.waitFor();
        await page.waitForTimeout(350);
        await evaluate('globalThis.reads=0;const get=CSSStyleDeclaration.prototype.getPropertyValue;' +
          'CSSStyleDeclaration.prototype.getPropertyValue=function(k){if(k==="width")reads++;return get.call(this,k)};0');
        if (mode === "dynamic") {
          await video.evaluate(el => el.classList.add("fade"));
          await page.waitForTimeout(250);
          assert.match(await video.evaluate(el => getComputedStyle(el).transition), /opacity 0\.2s/);
        }
        assert.equal(await evaluate("reads"), 0);
        await page.evaluate(() => document.styleSheets[0].insertRule("video{visibility:hidden!important}", 0));
        await stage.waitFor({state:"detached", timeout:1500});
        await page.evaluate(() => document.styleSheets[0].deleteRule(0));
        await stage.waitFor({timeout:1500});
        await player("stop");
        assert.equal(await page.evaluate(() => document.adoptedStyleSheets.length), 0);
        assert.equal(await video.getAttribute("style"), null);
        console.log("PASS CSSOM visibility releases and restores idle translucent video with " +
          (mode === "dynamic" ? "a late opacity transition" : "an initial zero-duration all transition"));
      });
  }
}

async function exerciseVisibilitySignals(fixture) {
  await fixture("custom.example/visibility-signals", '<style>article{position:relative;width:500px;height:260px}' +
    '.vjs-control-bar{position:absolute;bottom:0;left:0;width:100%;height:90px;background:#fff}' +
    'article:has(.off) video{visibility:hidden!important}</style>' +
    '<article><div class=video-js><video></video></div><div class=vjs-control-bar><button>Mute</button></div><i></i></article>',
    async ({page, player, evaluate}) => {
      const stage = page.locator("article:popover-open");
      assert.ok((await player("open")).ok);
      await stage.waitFor();
      await page.waitForTimeout(350);
      await evaluate('globalThis.reads=0;const get=CSSStyleDeclaration.prototype.getPropertyValue;' +
        'CSSStyleDeclaration.prototype.getPropertyValue=function(s){if(s==="width")reads++;return get.call(this,s)};0');
      await page.locator("i").evaluate(el => el.classList.add("hover"));
      await page.waitForTimeout(250);
      assert.equal(await evaluate("reads"), 0);
      await page.locator("i").evaluate(el => el.classList.add("off"));
      await stage.waitFor({state:"detached"});
      await page.locator("i").evaluate(el => el.classList.remove("off"));
      await stage.waitFor();
      console.log("PASS a sibling :has() rule releases and reselects covered media while unrelated class changes read no widths");
      for (const [selector, event] of [["video", null], ["video", "timeupdate"], [".video-js", "playing"], ["article", "keydown"]]) {
        await page.waitForTimeout(320);
        await page.evaluate(({selector, event}) => {
          document.styleSheets[0].insertRule(selector + "{visibility:hidden!important}", 0);
          if (event) document.querySelector("video").dispatchEvent(new Event(event));
        }, {selector, event});
        await stage.waitFor({state:"detached"});
        await page.evaluate(event => {
          document.styleSheets[0].deleteRule(0);
          if (event) document.querySelector("video").dispatchEvent(new Event("play"));
        }, event);
        await stage.waitFor();
      }
      console.log("PASS covered video, player and stage respond to CSSOM visibility while idle and on playback and input");
    });
  await fixture("custom.example/translucent", '<style></style><iframe style="opacity:.85" ' +
    'srcdoc="<article class=video-js><video></video></article>"></iframe><i></i>', async ({page, player}) => {
      const active = page.locator("iframe:popover-open");
      await page.frameLocator("iframe").locator("video").waitFor();
      assert.ok((await player("open")).ok);
      await active.waitFor();
      await page.waitForTimeout(350);
      await page.evaluate(() => document.styleSheets[0].insertRule("iframe{visibility:hidden!important}", 0));
      await active.waitFor({state:"detached"});
      await page.evaluate(() => document.styleSheets[0].deleteRule(0));
      await active.waitFor();
      await player("stop");
      assert.deepEqual(await page.locator("iframe").evaluate(el => [document.adoptedStyleSheets.length,
        el.contentDocument.adoptedStyleSheets.length, el.getAttributeNames().some(k => k.startsWith("data-broadcast-layout-"))]),
        [0, 0, false]);
      console.log("PASS a translucent frame releases and recovers on CSSOM alone and stop removes all visibility observers and rules");
    });
}

async function exerciseFeedNavigation(fixture) {
  await fixture("www.youtube.com/watch?v=A", '<main><article id=movie_player data-video-id=A><video></video></article></main>' +
    '<section class=feed></section><div role=feed></div><section class=playlist></section>', async ({page, player, evaluate}) => {
      assert.ok((await player("open")).ok);
      await page.evaluate(() => history.pushState({}, "", "/watch?v=B"));
      await page.waitForTimeout(300);
      await evaluate('globalThis.stars=0;for(const proto of [Document.prototype,DocumentFragment.prototype,Element.prototype]){' +
        'const q=proto.querySelectorAll;proto.querySelectorAll=function(s){if(s==="*")stars++;return q.call(this,s)}};0');
      await page.locator(".feed").evaluate(el => { el.innerHTML = "<video controls width=120 height=68></video>"; });
      await page.waitForTimeout(240);
      const added = await evaluate("stars");
      await page.locator(".feed video").evaluate(el => { el.dataset.videoId = "other"; });
      await page.waitForTimeout(240);
      assert.deepEqual([added, await evaluate("stars")], [0, 0]);
      await page.locator("[role=feed]").evaluate(el => {
        const badge = document.body.appendChild(document.createElement("section"));
        badge.className = "badge";
        for (const container of [el, badge]) {
          container.innerHTML = '<article class=html5-video-player><video controls></video></article>';
          container.firstChild.dataset.videoId = "B";
          container.querySelector("video").dispatchEvent(new Event("loadedmetadata"));
        }
      });
      await page.waitForTimeout(240);
      assert.equal(await evaluate("stars"), 0);
      assert.equal(await page.locator("#movie_player:popover-open").count(), 1);
      await page.locator(".playlist").evaluate(el => { el.innerHTML = "<video data-video-id=B controls></video>"; });
      await page.locator(".playlist video:popover-open").waitFor();
      console.log("PASS feed video insertion, identity and metadata updates trigger zero scans while a playlist can finish navigation");
    });
}

async function exerciseInlinePreview(fixture) {
  await fixture("www.youtube.com/watch?v=A", '<main><article id=movie_player data-video-id=A><video></video></article></main>' +
    '<section></section>', async ({page, player}) => {
      assert.ok((await player("open")).ok);
      await page.evaluate(() => {
        history.pushState({}, "", "/watch?v=B");
        document.querySelector("main").replaceChildren();
        document.querySelector("section").innerHTML =
          '<div id=inline-preview-player class=html5-video-player><video width=900 height=500></video></div>';
      });
      await page.waitForTimeout(320);
      assert.equal(await page.locator("#inline-preview-player:popover-open").count(), 0);
      await page.locator("main").evaluate(el => { el.innerHTML = '<article id=movie_player data-video-id=B><video></video></article>'; });
      await page.locator("#movie_player:popover-open").waitFor();
      await player("stop");
      await page.locator("main").evaluate(el => el.remove());
      assert.equal((await player("probe")).ok, false);
      await page.locator("#inline-preview-player").evaluate(el => {
        el.innerHTML = '<div id=movie_player><video controls></video></div>';
      });
      assert.equal((await player("probe")).ok, false);
      console.log("PASS YouTube inline preview and its nested player cannot claim open or a pending watch destination");
    });
}

async function exerciseSelectionSafety(fixture) {
  await fixture("custom.example/preview", '<main><article class=video-js><video width=640 height=360></video></article></main>',
    async ({page, player}) => {
      for (const extra of [
        '<div class=gift><video width=120 height=68 controls muted></video></div>',
        '<div class=badge><video width=120 height=68 controls muted></video></div>',
        '<aside><video width=120 height=68 controls muted></video></aside>',
        '<div class=aside><video width=120 height=68 controls muted></video></div>',
        '<div><video width=900 height=500 controls></video></div>',
        '<div class=chat><article><video width=120 height=68 muted></video><button>Fullscreen</button></article></div>',
        '<article><video width=900 height=500></video><button class=btn>Fullscreen</button></article>',
        '<article><video width=900 height=500 id=demo></video><button aria-controls=demo>Expand</button></article>'
      ]) {
        await page.evaluate(async extra => {
          document.querySelector("main").insertAdjacentHTML("afterend", extra);
          const clip = document.querySelector("main + * video");
          if (!clip.muted) return;
          const source = document.createElement("canvas");
          clip.srcObject = source.captureStream(4);
          source.getContext("2d").fillRect(0,0,45,40);
          await clip.play();
        }, extra);
        assert.ok((await player("open")).ok);
        assert.equal(await page.locator("main article:popover-open").count(), 1, extra);
        assert.equal((await player("reselect")).count, 2);
        assert.equal(await page.locator("main article:popover-open").count(), 0, extra);
        assert.equal(await page.locator("main + * :popover-open, main + :popover-open").count(), 1, extra);
        await player("stop");
        await page.locator("main + *").evaluate(el => {
          el.querySelector("video").srcObject?.getTracks().forEach(track => track.stop());
          el.remove();
        });
      }
      console.log("PASS automatic selection rejects playing sidebar and chat clips and large source-less hints while cycling keeps them");
    });

  await fixture("custom.example/native-placeholder", '<video width=900 height=500 controls></video>' +
    '<main><video width=480 height=270 controls></video></main>', async ({page, player}) => {
      await page.locator("main video").evaluate(el => { el.srcObject = document.createElement("canvas").captureStream(); });
      assert.ok((await player("open")).ok);
      assert.equal(await page.locator("main video:popover-open").count(), 1);
      assert.equal((await player("reselect")).count, 2);
      assert.equal(await page.locator("body > video:popover-open").count(), 1);
      console.log("PASS a paused native stream outranks a larger source-less video with controls and both remain selectable");
    });

  await fixture("custom.example/embed-previews", '<video width=90 height=60 controls></video>', async ({page, player}) => {
    for (const src of ["https://player.vimeo.com/video/123", "https://www.youtube.com/embed/B"]) {
      await page.route(src, route => route.fulfill({contentType:"text/html",body:"<main>Video</main>"}));
      await page.evaluate(src => {
        const frame = document.createElement("iframe");
        frame.width = 700;
        frame.height = 400;
        frame.src = src;
        document.body.append(frame);
      }, src);
      await page.frameLocator("iframe").locator("main").waitFor();
      for (const [width, height] of [[90, 60], [900, 500]]) {
        await page.locator("video").evaluate((el, size) => Object.assign(el, size), {width, height});
        assert.ok((await player("open")).ok);
        assert.equal(await page.locator("iframe:popover-open").count(), 1);
        assert.equal((await player("reselect")).count, 2);
        assert.equal(await page.locator("video:popover-open").count(), 1);
        await player("stop");
      }
      await page.locator("iframe").evaluate(el => el.remove());
    }
    console.log("PASS a supported embed outranks small and oversized source-less previews without preventing manual selection");
  });

  await fixture("www.youtube.com/watch?v=A", '<article id=movie_player data-video-id=A><video></video></article>' +
    '<div class=chat></div><section class=playlist></section>', async ({page, player, evaluate}) => {
      assert.ok((await player("open")).ok);
      await page.evaluate(() => history.pushState({}, "", "/watch?v=B"));
      await page.waitForTimeout(300);
      await evaluate('globalThis.scans=0;const q=Document.prototype.querySelectorAll;' +
        'Document.prototype.querySelectorAll=function(s){if(s==="*")scans++;return q.call(this,s)};0');
      await page.locator(".chat").evaluate(el => {
        el.innerHTML = '<article><video data-video-id=B width=120 height=68></video><button>Fullscreen</button></article>';
        el.querySelector("video").dispatchEvent(new Event("loadedmetadata"));
      });
      await page.waitForTimeout(300);
      assert.equal(await evaluate("scans"), 0);
      assert.equal(await page.locator("#movie_player:popover-open").count(), 1);
      await page.locator(".playlist").evaluate(el => { el.innerHTML = "<video data-video-id=B controls></video>"; });
      await page.locator(".playlist video:popover-open").waitFor();
      assert.equal(await page.locator(".chat :popover-open").count(), 0);
      console.log("PASS pending watch navigation ignores an inferred chat player without a scan and accepts the playlist destination");
    });

  await fixture("custom.example/quality-switch", '<article data-video-id=A><video controls></video>' +
    '<button style="position:absolute;bottom:0">Fullscreen</button></article>', async ({page, player}) => {
      const replace = mode => page.locator("video").first().evaluate((el, mode) => {
        const next = document.createElement("video");
        next.controls = true;
        next.srcObject = document.createElement("canvas").captureStream();
        next.id = mode;
        if (mode === "ad") next.className = "ad";
        if (mode === "duplicates") el.before(next.cloneNode());
        el.replaceWith(next);
      }, mode);
      await replace("before");
      assert.ok((await player("open")).ok);
      await replace("after");
      await page.waitForFunction(() => document.querySelector("#after").style.getPropertyPriority("width") === "important");
      assert.equal(await page.locator("article:popover-open").count(), 1);
      for (const mode of ["ad", "duplicates"]) {
        await replace(mode);
        await page.locator("article:popover-open").waitFor({state:"detached"});
        assert.equal(await page.locator("video:popover-open").count(), 0);
        await player("stop");
        if (mode === "ad") {
          await replace("before");
          assert.ok((await player("open")).ok);
        }
      }
      console.log("PASS a stable native control stage survives a stream switch but rejects replacement ads and duplicate videos");
    });
}

async function exercisePlayerSelection(fixture) {
  const video = '<video width=640 height=360></video>';
  for (const [route, primary] of [
    ["www.youtube.com/watch?v=A", '<ytd-watch-flexy video-id=A><article id=movie_player>' + video + '</article></ytd-watch-flexy>'],
    ["www.twitch.tv/videos/123", '<article class=video-player data-video-id=123>' + video + '</article>'],
    ["chzzk.naver.com/video/123", '<article class="pzp-pc pzp-pc--vod">' +
      video.replace("<video", "<video class=webplayer-internal-video") + '</article>'],
    ["play.sooplive.com/channel/123", '<article id=player>' + video.replace("<video", "<video id=video") + '</article>']
  ]) {
    await fixture(route, primary + '<aside><video id=preview data-video-id=other width=160 height=90 controls muted></video></aside>',
      async ({page, player}) => {
        await page.evaluate(async () => {
          const canvas = document.createElement("canvas"), preview = document.querySelector("#preview");
          const context = canvas.getContext("2d");
          preview.srcObject = canvas.captureStream(15);
          context.fillRect(0, 0, 40, 40);
          await preview.play();
        });
        assert.ok((await player("open")).ok);
        assert.equal(await page.locator("article:popover-open").count(), 1, route);
        assert.ok((await player("reselect")).selected);
        assert.equal(await page.locator("#preview:popover-open").count(), 1, route);
        await player("stop");
        await page.locator("article").evaluate(el => { el.style.opacity = "0"; });
        assert.ok((await player("open")).ok);
        assert.equal(await page.locator("#preview:popover-open").count(), 1, route);
      });
  }
  console.log("PASS PL-01 four route IDs beat playing previews on open and respect visibility and manual cycling");

  await fixture("custom.example/app#/watch/1", '<article class=video-js data-video-id=1>' + video + '</article>',
    async ({page, player, evaluate}) => {
      assert.ok((await player("open")).ok);
      await evaluate(`globalThis.scans=0;const query=Document.prototype.querySelectorAll;
        Document.prototype.querySelectorAll=function(s){if(s==="*")scans++;return query.call(this,s)};0`);
      for (const [hash, id] of [["#/watch/2", 2], ["#!/watch/3", 3]]) {
        await page.evaluate(({hash, id}) => {
          history.pushState({}, "", hash);
          const next = document.createElement("article");
          next.className = "video-js";
          next.dataset.videoId = id;
          next.innerHTML = "<video></video>";
          document.querySelector("article").replaceWith(next);
        }, {hash, id});
        await page.locator("article:popover-open").waitFor();
        const before = await evaluate("scans");
        await page.evaluate(hash => history.replaceState({}, "", hash + "?t=30&utm_source=player"), hash);
        // A site width repair runs through the same coalesced refresh.
        await page.locator("video").evaluate(el => { el.style.width = "42px"; });
        await page.waitForFunction(() => document.querySelector("video").style.width === "100%");
        assert.equal(await evaluate("scans"), before);
      }
    });
  console.log("PASS PL-11 hash router replacements select the new video and ignore time-only changes");

  await fixture("custom.example/playlist", "", async ({page, player}) => {
    await page.route("https://www.youtube-nocookie.com/**", route =>
      route.fulfill({contentType: "text/html", body: "<main></main>"}));
    for (const [src, accepted] of [["/embed/?list=PL123", true], ["/embed?playlist=A,B", true],
      ["/embed/?v=abc", true], ["/embed/", false], ["/embed/?list=%20", false], ["/other/?v=abc", false]]) {
      await page.evaluate(src => {
        const frame = document.createElement("iframe");
        frame.src = "https://www.youtube-nocookie.com" + src;
        document.body.replaceChildren(frame);
      }, src);
      assert.equal((await player("open")).ok, accepted, src);
      assert.equal(await page.locator("iframe:popover-open").count(), Number(accepted));
      await player("stop");
    }
  });
  console.log("PASS PL-12 custom YouTube query embeds enforce host, path and nonempty player parameters");

  await fixture("custom.example/caption", '<article><video></video><button class=btn>Fullscreen</button></article>',
    async ({page, player, evaluate}) => {
      await evaluate("globalThis.actions=[];chrome.runtime.sendMessage=async m=>{actions.push(m.action);return {ok:true}};0");
      const button = page.locator("button");
      await button.evaluate(el => { el.onclick = () => { el.dataset.native = "yes"; }; });
      await button.click();
      assert.equal(await button.getAttribute("data-native"), "yes");
      assert.ok((await player("open")).ok);
      await button.click();
      assert.deepEqual(await evaluate("actions"), ["restore"]);
      await player("stop");
      await button.evaluate(el => el.setAttribute("aria-label", "Fullscreen chat preferences"));
      assert.equal((await player("open")).ok, false);
      await button.evaluate(el => { el.removeAttribute("aria-label"); el.innerHTML = "<span>Fullscreen</span>"; });
      assert.ok((await player("open")).ok);
      await player("stop");
      await button.evaluate(el => { el.firstChild.setAttribute("aria-hidden", "true"); });
      assert.equal((await player("open")).ok, false);
    });
  console.log("PASS PL-13 styled fullscreen captions identify the player without accepting conflicts or icons");
}

async function exercisePlayerLayers(fixture) {
  const css = '<style>body{margin:0}article{width:480px;height:270px;position:relative}' +
    'video{display:block;width:100%;height:230px}.controls{height:40px}.off{display:none}button{height:36px}</style>';
  await fixture("custom.example/hidden-bar", css + '<article class=video-js><video></video>' +
    '<div class=controls hidden><button>Play</button><button>Mute</button></div></article>',
    async ({page, player}) => {
      await page.setViewportSize({width:800, height:460});
      assert.ok((await player("open")).ok);
      const bar = page.locator(".controls");
      const height = expected => page.waitForFunction(h => document.querySelector("video").clientHeight === h, expected);
      await height(460);
      await bar.evaluate(el => { el.hidden = false; });
      await height(420);
      assert.ok(await bar.evaluate(el => Array.from(el.children).every(button => {
        const r = button.getBoundingClientRect();
        return r.top === 420 && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === button;
      })));
      await bar.evaluate(el => el.classList.add("off"));
      await height(460);
      await bar.evaluate(el => el.classList.remove("off"));
      await height(420);
      await bar.evaluate(el => { el.style.position = "absolute"; });
      await height(460);
    });
  console.log("PASS PL-02 revealing an existing bar reserves its row and hides or overlays release it");

  const menu = '<section id=owner style="position:absolute;top:30px;left:20px">' +
    '<div id=quality role=menu hidden style="position:fixed;top:120px;left:70px;width:120px;height:100px">' +
    '<button id=hd onclick="if(event.isTrusted)this.dataset.hit=1">1080p</button></div></section>';
  const settings = '<button id=gear aria-label=Settings aria-haspopup=menu aria-expanded=false aria-controls=quality>Settings</button>';
  const spare = '<button id=small hidden aria-controls=quality aria-expanded=false>Compact</button>';
  for (const mode of ["shared", "reverse", "absolute", "hover"]) {
    const buttons = mode === "shared" ? settings + spare : mode === "reverse" ? spare + settings :
      mode === "hover" ? settings.replace(" aria-controls=quality", "") : settings;
    const html = css + '<article class=video-js><video></video><div class=controls>' + buttons + '</div></article>' +
      (mode === "absolute" ? menu.replace("position:fixed", "position:absolute") : menu);
    await fixture("custom.example/quality-" + mode, html, async ({page, player, evaluate}) => {
      const popup = page.locator("#quality"), gear = page.locator("#gear");
      const raw = await popup.getAttribute("style");
      await evaluate("globalThis.actions=[];chrome.runtime.sendMessage=async m=>{actions.push(m.action);return {ok:true}};0");
      await gear.evaluate((el, hover) => {
        el.addEventListener(hover ? "pointerenter" : "click", e => {
          if (!e.isTrusted) return;
          if (hover) el.setAttribute("aria-controls", "quality");
          el.setAttribute("aria-expanded", "true");
          document.querySelector("#quality").hidden = false;
        });
      }, mode === "hover");
      assert.ok((await player("open")).ok);
      if (mode === "hover") await gear.hover();
      else await gear.click();
      await page.locator("#quality:popover-open").waitFor();
      const {x,y} = await popup.boundingBox();
      assert.deepEqual([x,y], mode === "absolute" ? [90,150] : [70,120]);
      await page.mouse.click(x + 15, y + 15);
      assert.equal(await page.locator("#hd").getAttribute("data-hit"), "1");
      await page.keyboard.press("Escape");
      assert.deepEqual(await evaluate("actions"), []);
      await popup.evaluate(el => { el.hidden = true; });
      await page.waitForFunction(() => document.querySelector("#owner").style.contentVisibility === "hidden");
      assert.equal(await popup.getAttribute("style"), raw);
      if (mode === "absolute") {
        // A non-promotable external role covered by the video must yield Esc.
        await popup.evaluate(el => { el.style.position = "relative"; el.hidden = false; });
        await page.keyboard.press("Escape");
        assert.deepEqual(await evaluate("actions"), ["restore"]);
      }
    });
  }
  console.log("PASS PL-03 an expanded menu trigger wins over a hidden duplicate in either DOM order");
  console.log("PASS PL-04 absolute menus retain positioned coordinates and covered roles yield Escape");
  console.log("PASS PL-05 a trusted hover adding aria-controls revives a pre-existing suspended portal");

  await fixture("custom.example/side-rail", css + '<article class=video-js>' +
    '<video style="position:absolute;inset:0 0 0 60px;width:calc(100% - 60px);height:100%"></video>' +
    '<div class=controls style="position:absolute;left:0;top:0;width:60px"><button>Play</button></div></article>',
    async ({page, player}) => {
      await page.setViewportSize({width:800,height:460});
      const video = page.locator("video"), original = await video.getAttribute("style");
      assert.ok((await player("open")).ok);
      assert.deepEqual(await video.boundingBox(), {x:60,y:0,width:740,height:460});
      assert.equal(await video.evaluate(el => el.style.getPropertyPriority("width")), "important");
      await player("stop");
      assert.equal(await video.getAttribute("style"), original);
    });
  console.log("PASS PL-08 horizontal absolute insets reserve a side rail without clipping the video");

  await fixture("custom.example/resized-shadow-copy", css +
    '<style id=rail>video{position:absolute;inset:0 0 0 60px}.controls{position:absolute;left:0;top:0}</style>' +
    '<article class=video-js><video style="width: 322px"></video><div class=controls><button>Play</button></div></article>',
    async ({page, player}) => {
      assert.ok((await player("open")).ok);
      await page.evaluate(() => {
        const video = document.querySelector("video");
        window.copy = video.cloneNode(true);
        const rail = document.querySelector("#rail");
        rail.textContent = rail.textContent.replace("60px", "120px");
      });
      await page.waitForFunction(() => document.querySelector("video").style.width === "calc(100% - 120px)");
      const state = () => page.evaluate(() => [copy.style.width, copy.style.getPropertyPriority("width"),
        copy.getAttributeNames().some(k => k.startsWith("data-broadcast-layout-")), copy.style.color]);
      assert.deepEqual(await state(), ["calc(100% - 60px)", "important", true, ""]);
      await page.evaluate(() => {
        copy.style.color = "red";
        const host = document.body.appendChild(document.createElement("section"));
        host.attachShadow({mode:"open"}).append(copy);
      });
      const restored = ["322px", "", false, "red"];
      assert.deepEqual(await state(), restored);
      await player("stop");
      assert.deepEqual(await state(), restored);
    });
  console.log("PASS PL-10 a shadow clone restores its own width after the original side rail changes");

  await fixture("custom.example/delayed-shadow-copy", '<article class=video-js style="margin: 7px">' +
    '<video style="width: 322px"></video></article>', async ({page, player, evaluate}) => {
    assert.ok((await player("open")).ok);
    await page.evaluate(() => { window.copy = document.querySelector("article").cloneNode(true); });
    await player("reselect");
    // Advance the isolated world's clock beyond the released snapshot TTL.
    await evaluate("const now=performance.now.bind(performance);performance.now=()=>now()+3000;0");
    await player("reselect");
    await page.evaluate(() => {
      const host = document.body.appendChild(document.createElement("section"));
      copy.style.color = "red";
      host.attachShadow({mode:"open"}).append(copy);
    });
    const state = () => page.evaluate(() => [copy.style.margin, copy.style.color, copy.style.position,
      copy.hasAttribute("popover"), copy.querySelector("video").style.width,
      [copy, copy.querySelector("video")].some(el => el.getAttributeNames().some(k => k.startsWith("data-broadcast-layout-")))]);
    const restored = ["7px", "red", "", false, "322px", false];
    assert.deepEqual(await state(), restored);
    await player("stop");
    assert.deepEqual(await state(), restored);
  });
  console.log("PASS PL-10 a stamped clone inserted into a new shadow after cache expiry restores before stop");
}

async function exercisePlayerZoom(fixture) {
  const movie = '<article class=video-js><video width=400 height=225></video></article>';
  await fixture("custom.example/zoom-picker", movie, async ({page, player, evaluate}) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride", {width:441, height:260, deviceScaleFactor:1.5, mobile:false});
    await page.evaluate(() => { document.body.style.zoom = "1.5"; });
    assert.ok((await player("open", {borderless:true})).ok);
    await evaluate(`globalThis.ui=chrome.dom.openOrClosedShadowRoot(document.querySelector("body>div[popover]"));
      globalThis.point = selector => {
        const r=ui.querySelector(selector).getBoundingClientRect();
        return [r.x+r.width/2,r.y+r.height/2];
      };
      globalThis.messages=[];
      chrome.runtime.sendMessage=async msg=>{
        messages.push(msg);
        return {ok:true,borderless:true,cols:2,targets:[
          {kind:"self",position:"1",title:"One"},{kind:"window",position:"2",title:"Two",tabId:2},
          {kind:"empty",position:"3",slot:2},{kind:"window",position:"4",title:"Four",tabId:4}],
          otherTargets:Array.from({length:5},(_,i)=>({kind:"window",title:"Remote "+i,tabId:95+i}))};
      };0`);
    await page.mouse.move(20, 4);
    for (const action of ["more", "swapCell"]) {
      await page.mouse.click(...await evaluate('point("[data-action=' + action + ']")'));
    }
    const [x,y] = await evaluate(`(() => {
      const picker=ui.getElementById("swap-picker");
      picker.scrollTop=picker.scrollHeight;
      return point("#swap-picker > button:last-child");
    })()`);
    assert.ok(x > 0 && x < 441 && y > 0 && y < 260, "remote target inside zoomed viewport");
    await page.mouse.click(x,y);
    assert.deepEqual(await evaluate("messages"), [{action:"swapTargets"},
      {action:"swapCell",targetTabId:99,expectedBorderless:true}]);
    await cdp.detach();
  });
  console.log("PASS PL-06 the last remote picker target scrolls into view and receives a trusted click at 150% CSS zoom and DPI");

  for (const zoom of [1.5, 0.75]) {
    await fixture("custom.example/promoted-frame-" + zoom,
      '<iframe style="zoom:' + zoom + '" srcdoc="<video controls></video>"></iframe>',
      async ({page, player}) => {
        await page.setViewportSize({width:800,height:460});
        assert.ok((await player("open")).ok);
        assert.equal(await page.locator("iframe:popover-open").count(), 1);
        for (const y of [47, 70]) {
          await page.mouse.move(30, 350);
          await page.mouse.move(30, y);
          assert.equal(await page.locator("body>div[popover]:popover-open").count(), Number(y <= 48), zoom + " at " + y);
        }
      });
  }
  console.log("PASS PL-07 promoted frames use the outer hover band at 75% and 150% CSS zoom");
}

async function exerciseEntryAds(fixture) {
  const css = '<style>article{position:relative;width:640px;height:360px}' +
    'video,iframe,.ad-overlay{width:480px;height:270px} .ad-overlay,iframe{position:absolute;inset:0;z-index:5}' +
    '#skip{position:absolute;left:80px;top:130px;z-index:9}</style>';
  const skip = '<button id="skip" onclick="window.skips=(window.skips||0)+1">Skip</button>';
  const ima = '<iframe src="https://imasdk.googleapis.com/js/core/bridge.html"></iframe>';
  const main = '<video id="main" class="webplayer-internal-video"></video>';
  const stream = async el => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    el.muted = true;
    el.srcObject = canvas.captureStream(5);
    canvas.getContext("2d").fillRect(0, 0, 320, 180);
    await el.play();
  };
  const enlarged = page => page.waitForFunction(() => {
    const video = document.querySelector("article:popover-open video:not(.ad-video)");
    return video && video.style.getPropertyPriority("width") === "important" && video.offsetWidth > 640;
  });
  for (const [route, attrs, state, overlay] of [
    ["www.youtube.com/watch?v=main", 'id="movie_player"', "ad-showing", '<div class="ytp-ad-module"></div>'],
    ["www.youtube.com/watch?v=interrupt", 'id="movie_player"', "ad-interrupting", ""],
    ["www.twitch.tv/main", 'data-a-target="video-player"', "", '<div class="ad-banner" data-a-target="video-ad-label">Ad</div>'],
    ["custom.example/vjs", 'class="video-js"', "vjs-ad-playing", ""],
    ["custom.example/loading", 'class="video-js"', "vjs-ad-loading", ""],
    ["custom.example/jw", 'class="jwplayer"', "jw-flag-ads", ""],
    ["custom.example/bitmovin", 'class="bitmovinplayer-container"', "ad-showing", ""],
    ["custom.example/oven", 'class="ovenplayer"', "ad-playing", ""],
    ["custom.example/fluid", 'class="fluid_video_wrapper"', "has-ad", ""]
  ]) {
    await fixture(route, css + '<article ' + attrs + '><video id="spot" muted></video>' + overlay + skip +
      '</article><video controls width=700></video>', async ({page, player, toggle}) => {
      if (state) await page.locator("article").evaluate((el, state) => el.classList.add(state), state);
      await page.locator("#spot").evaluate(stream);
      assert.equal((await player("probe")).ok, true);
      assert.equal((await toggle()).active, true);
      await page.locator("article:popover-open #skip").click();
      assert.equal(await page.evaluate(() => window.skips), 1);
      await page.locator("article").evaluate((el, {state, main}) => {
        if (state) el.classList.remove(state);
        el.querySelector("video").srcObject.getTracks().forEach(t => t.stop());
        el.innerHTML = main;
      }, {state, main});
      await page.locator("#main").evaluate(stream);
      await enlarged(page);
      assert.equal((await player("ready")).entry, undefined);
      assert.equal((await toggle()).active, false);
      console.log("PASS entry ad keeps the real popup, skip click and replacement broadcast on " + route);
    });
  }

  await fixture("www.youtube.com/watch?v=main", css + '<article id="movie_player" class="ad-showing">' +
    '<video id="spot" data-video-id="main"></video><video id="main" data-video-id="main"></video>' +
    '<div class="ytp-ad-module"><div class="ytp-ad-player-overlay">' + skip + '</div></div></article>',
    async ({page, player, evaluate}) => {
      await trackPlayerResources(evaluate);
      await page.locator("#spot").evaluate(stream);
      assert.equal((await player("open")).ok, true);
      assert.deepEqual(await player("reselect"), {ok:true, selected:true, count:1});
      assert.equal((await player("ready")).entry, "playing");
      assert.equal(await page.locator("#spot").evaluate(el => el.style.width), "");
      await page.locator("article:popover-open #skip").click();
      await evaluate("cost.scans=0");
      await page.locator("article").evaluate(el => {
        el.classList.remove("ad-showing");
        el.querySelector(".ytp-ad-module").replaceChildren();
        el.querySelector("#spot").remove();
      });
      await page.locator("#main").evaluate(stream);
      await enlarged(page);
      assert.equal((await player("ready")).entry, undefined);
      assert.equal(await evaluate("cost.scans"), 0);
      assert.deepEqual(await evaluate("broadcastPlayer.stop(); [...resources(), styleEntries()]"), [0, 0, 0, 0]);
      console.log("PASS two YouTube videos sharing a watch ID form one provisional candidate and an empty module releases it");
    });

  for (const [route, shell, layer, original, style] of [
    ["chzzk.naver.com/live/entry", 'class="pzp pzp-pc"', "pzp-pc__ad", main, "display:none"],
    ["play.sooplive.com/main/123", 'id="player"', "ad_area", '<div id="videoLayer"><video id="livePlayer"></video></div>', "visibility:hidden"],
    ["vod.sooplive.com/player/123", 'id="player"', "", '<div id="videoLayer"><video id="livePlayer"></video></div>', "width:0;height:0"]
  ]) {
    await fixture(route, css + '<article ' + shell + '>' + original +
      '<div id="adLayer" class="' + layer + '"><video class="ad-video" id="adPlayer"></video>' + skip + '</div></article>',
      async ({page, player, evaluate}) => {
        await trackPlayerResources(evaluate);
        const content = page.locator("article video").first();
        await content.evaluate((el, style) => el.style.cssText = style, style);
        await page.locator("#adPlayer").evaluate(stream);
        const open = await player("open");
        assert.ok(open.ok, open.message);
        assert.equal(open.metrics.ratio, null);
        assert.equal(await content.evaluate(el => el.style.getPropertyPriority("width")), "");
        await page.locator("article:popover-open #skip").click();
        assert.equal(await page.evaluate(() => window.skips), 1);
        await evaluate("cost.scans=0");
        await page.locator("#adLayer").evaluate(el => el.remove());
        await page.waitForTimeout(320);
        assert.equal((await player("ready")).entry, "waiting");
        await content.evaluate(el => el.removeAttribute("style"));
        await enlarged(page);
        assert.equal(await evaluate("cost.scans"), 0);
        assert.deepEqual(await evaluate("broadcastPlayer.stop(); [...resources(), styleEntries()]"), [0, 0, 0, 0]);
        console.log("PASS entry ad shell and delayed " + style + " broadcast recover locally on " + route);
      });
  }

  for (const [surface, description] of [[ima, "cross-origin IMA"], ['<div class="ad-overlay"></div>', "HTML"]]) {
    await fixture("chzzk.naver.com/live/overlay", css + '<article class="pzp">' + surface + skip + '</article>',
      async ({page, player}) => {
        const opened = await player("open");
        assert.ok(opened.ok, opened.message);
        assert.equal(opened.metrics.ratio, null);
        await page.locator("article:popover-open #skip").click();
        assert.equal(await page.evaluate(() => window.skips), 1);
        await page.locator("article").evaluate((el, main) => el.innerHTML = main, main);
        await enlarged(page);
        console.log("PASS trusted " + description + " entry surface hands off without an attached initial video");
      });
  }

  await fixture("chzzk.naver.com/live/ended", css + '<article class="pzp">' +
    '<video hidden id="main" class="webplayer-internal-video"></video><div class="pzp-pc__ad">' +
    '<video class="ad-video" muted></video></div></article>', async ({page, player, evaluate}) => {
    await page.evaluate(createClipURLs);
    await trackPlayerResources(evaluate);
    await page.evaluate(async () => {
      const spot = document.querySelector(".ad-video");
      const main = document.querySelector("#main");
      spot.onended = () => {
        spot.parentElement.style.opacity = "0";
        main.hidden = false;
        main.muted = true;
        main.src = otherURL;
        main.play();
      };
      spot.playbackRate = .5;
      spot.src = clipURL;
      await spot.play();
    });
    const opened = await player("open");
    assert.ok(opened.ok, opened.message);
    assert.equal(opened.metrics.ratio, null);
    await evaluate("cost.scans=0");
    await page.waitForFunction(() => document.querySelector(".ad-video").ended);
    await enlarged(page);
    assert.equal((await player("ready")).entry, undefined);
    assert.equal(await evaluate("cost.scans"), 0);
    assert.deepEqual(await evaluate("broadcastPlayer.stop(); [...resources(), styleEntries()]"), [0, 0, 0, 0]);
    console.log("PASS natural VP8 ad ending with a retained transparent layer enlarges the new blob without scanning");
  });

  await fixture("chzzk.naver.com/live/identity", css + '<article class="pzp" data-content-id="A">' + ima +
    '</article><aside><video controls></video></aside>', async ({page, player, evaluate}) => {
    await trackPlayerResources(evaluate);
    assert.equal((await player("open")).ok, true);
    await evaluate("cost.scans=0");
    const article = page.locator("article");
    for (const html of [main.replace("<video", '<video data-video-id="B"'), main + main]) {
      await article.evaluate((el, html) => el.innerHTML = html, html);
      await page.waitForTimeout(320);
      assert.equal((await player("ready")).entry, "waiting");
      assert.equal(await article.locator("video").evaluateAll(nodes =>
        nodes.some(v => v.style.getPropertyPriority("width"))), false);
      assert.equal(await page.locator("aside :popover-open").count(), 0);
    }
    await article.locator("video").last().evaluate(el => el.remove());
    await enlarged(page);
    assert.equal((await player("ready")).entry, undefined);
    assert.equal(await evaluate("cost.scans"), 0);
    await article.evaluate(el => el.innerHTML = '<video data-video-id="B"></video>');
    await page.waitForFunction(() => !document.querySelector("article:popover-open"));
    assert.equal(await page.locator("aside :popover-open").count(), 0);
    console.log("PASS conflicting and duplicate entry candidates wait, a unique broadcast inherits only once");
  });

  await fixture("custom.example/ima", css + '<article class="video-js" data-content-id="M">' + ima + skip +
    '</article>', async ({page, player}) => {
    const request = await player("probe");
    assert.ok(request.requestId);
    const opened = await player("open", {requestId: request.requestId});
    assert.equal(opened.ok, true);
    assert.equal(opened.metrics.ratio, null);
    await page.locator("article:popover-open #skip").click();
    await page.locator("article").evaluate((el, main) => el.innerHTML = main, main);
    await enlarged(page);
    assert.equal((await player("ready")).entry, undefined);
    console.log("PASS an identified Custom shell owns IMA without an attached original");
  });

  await fixture("chzzk.naver.com/live/visible", css + '<article class="pzp">' + main + ima + skip +
    '</article>', async ({page, player, evaluate}) => {
    await trackPlayerResources(evaluate);
    assert.equal((await player("open")).ok, true);
    await enlarged(page);
    assert.equal((await player("ready")).entry, "playing");
    assert.equal(await page.locator("#main").evaluate(el => el.paused && !el.currentSrc), true);
    await page.locator("#skip").click();
    assert.equal(await page.evaluate(() => window.skips), 1);
    await page.locator("article").evaluate(el => el.replaceChildren());
    await page.waitForTimeout(320);
    assert.equal((await player("ready")).entry, "waiting");
    assert.deepEqual(await evaluate("broadcastPlayer.stop(); [...resources(), styleEntries()]"), [0, 0, 0, 0]);
    console.log("PASS an unloaded original stays enlarged under IMA and stopping in the gap releases all resources");
  });

  await fixture("chzzk.naver.com/live/retained", css + '<style>#main{visibility:hidden}</style>' +
    '<article class="pzp">' + main + '<video class="ad-video"></video></article>', async ({page, player, evaluate}) => {
    await trackPlayerResources(evaluate);
    await page.locator(".ad-video").evaluate(stream);
    assert.equal((await player("open")).ok, true);
    await evaluate("cost.scans=0");
    await page.locator("#main").evaluate(stream);
    await page.waitForTimeout(350);
    assert.equal(await page.locator("#main").evaluate(el => el.style.width), "");
    await page.evaluate(() => {
      document.querySelector(".ad-video").style.opacity = "0";
      document.styleSheets[1].deleteRule(0);
    });
    await enlarged(page);
    assert.equal((await player("ready")).entry, undefined);
    assert.equal(await evaluate("cost.scans"), 0);
    assert.deepEqual(await evaluate("broadcastPlayer.stop(); [...resources(), styleEntries()]"), [0, 0, 0, 0]);
    console.log("PASS a still playing ad cannot pin the broadcast after CSS visibility recovery");
  });

  await fixture("custom.example/standalone", css + '<main></main>', async ({page, player}) => {
    const tests = [
      '<aside class="ad-slot"><video controls></video></aside>',
      '<article data-ad-id="A"><div class="video-js"><video></video></div></article>',
      '<div class="ad-banner"><video controls></video></div>',
      '<div class="video-js ad-slot vjs-ad-playing"><video controls></video></div>',
      '<div class="sidebar"><div class="video-js vjs-ad-playing"><video controls></video></div></div>',
      '<div class="video-js"><div class="ad-banner"><video controls></video></div></div>',
      '<div class="ad-slot"><iframe srcdoc="&lt;video controls&gt;&lt;/video&gt;"></iframe></div>',
      '<iframe class="ad-banner" src="https://www.youtube.com/embed/main"></iframe>',
      '<div class="video-js"><article data-ad-id="A"><video controls></video></article></div>',
      '<div class="video-js">' + ima + '</div>',
      '<dialog open class="advertisement"><div class="jwplayer"><video></video></div></dialog>',
      '<div data-ad><video></video><button title="Fullscreen"></button></div>',
      '<section id="adPlayer"><video controls></video></section>', ima
    ];
    for (const html of tests) {
      await page.locator("main").evaluate((el, html) => el.innerHTML = html, html);
      assert.equal((await player("probe")).ok, false, html);
      assert.equal((await player("open")).ok, false, html);
    }
    await page.locator("main").evaluate((el, html) => el.innerHTML = html,
      '<article class="video-js">' + main + '</article>' + tests.join(""));
    assert.equal((await player("open")).ok, true);
    assert.deepEqual(await player("reselect"), {ok:true, selected:true, count:1});
    await enlarged(page);
    console.log("PASS standalone sidebar, article, banner, dialog, native and IMA ads cannot open or enter cycling");
  });

  await fixture("custom.example/midroll", css + '<article class="video-js">' + main + '</article><aside></aside>',
    async ({page, player, evaluate}) => {
      await trackPlayerResources(evaluate);
      await page.evaluate(createClipURLs);
      await page.locator("#main").evaluate(el => { el.src = clipURL; });
      assert.equal((await player("open")).ok, true);
      await page.locator("article").evaluate(el => {
        el.classList.add("vjs-ad-playing");
        el.querySelector("video").hidden = true;
        el.insertAdjacentHTML("beforeend", '<div class="ad-overlay"></div>');
      });
      await page.waitForTimeout(300);
      assert.equal((await player("ready")).entry, "playing");
      await evaluate('cost.scans=cost.width=cost.polls=0;' +
        'const read=CSSStyleDeclaration.prototype.getPropertyValue;' +
        'CSSStyleDeclaration.prototype.getPropertyValue=function(k){if(k==="width")cost.width++;return read.call(this,k)};' +
        'const interval=setInterval; window.setInterval=(...args)=>{cost.polls++;return interval(...args)};0');
      await page.evaluate(async () => {
        for (let i=0;i<5;i++) {
          document.querySelector("aside").append(document.createElement("span"));
          const badge = document.createElement("span");
          badge.className = "badge";
          document.querySelector(".ad-overlay").append(badge);
          document.querySelector("article").classList.toggle("controls-visible");
          document.querySelector(".ad-overlay").classList.toggle("controls-visible");
          document.querySelector("#main").classList.toggle("controls-visible");
          await new Promise(ok => setTimeout(ok, 155));
        }
      });
      assert.deepEqual(await evaluate("[cost.scans,cost.width,cost.polls]"), [0,0,0]);
      await page.locator("article").evaluate(async el => {
        for (let i=0;i<40;i++) {
          el.style.setProperty("--playback-tick", String(i));
          await new Promise(ok => setTimeout(ok, 10));
        }
      });
      await page.waitForTimeout(200);
      const reads = await evaluate("cost.width");
      assert.ok(reads > 0 && reads < 20, "entry style reads " + reads);
      await page.locator("article").evaluate(el => {
        el.classList.remove("vjs-ad-playing");
        el.querySelector(".ad-overlay").remove();
        el.querySelector("video").hidden = false;
      });
      await enlarged(page);
      assert.equal((await player("ready")).entry, undefined);
      assert.equal(await evaluate("cost.scans"), 0);
      assert.deepEqual(await evaluate("broadcastPlayer.stop(); [...resources(), styleEntries()]"), [0, 0, 0, 0]);
      console.log("PASS midroll preserves original selection, zero scans, UI reads, polling or retained resources, playback width reads " + reads);
    });
}

async function exerciseDualVideoLive(fixture, stream) {
  const html = '<style>body{margin:0}.relative{position:relative;width:1398px;height:786px}' +
    '.hidden{display:none}.opacity-0{position:absolute;bottom:0;opacity:0;display:flex;pointer-events:none}' +
    '.relative:hover .opacity-0{opacity:1;pointer-events:auto}button{height:40px}svg{width:12px;height:12px}</style>' +
    '<div class="relative bg-black"><div><div><video id="amazon-ivs-videojs" width="1398" height="786" muted playsinline></video></div></div>' +
    '<div class="hidden"><video autoplay muted playsinline></video></div>' +
    '<div class="opacity-0"><button aria-label="정지"><svg></svg><span>일시정지 (k)</span></button>' +
    '<button aria-label="음소거 해제"><svg></svg><span>음소거 해제 (m)</span></button>' +
    '<div aria-label="볼륨"><input id="player-volume-range-input" type="range"></div>' +
    '<button aria-label="설정"><span>자동/1080p화질설정</span></button><button><span>스크린모드 (s)</span></button>' +
    '<span></span>'.repeat(33) + '</div></div>';
  await fixture("custom.example/dual-live", html, async ({page, player, evaluate}) => {
    await trackPlayerResources(evaluate);
    await page.setViewportSize({width:1600, height:900});
    await page.mouse.move(1550, 850);
    const main = page.locator("#amazon-ivs-videojs"), standby = page.locator(".hidden video");
    const row = page.locator(".opacity-0");
    await main.evaluate(stream, false);
    assert.deepEqual(await main.evaluate(v => [v.offsetWidth, v.offsetHeight, v.paused, v.muted,
      v.readyState, v.duration, !!v.srcObject, v.controls]), [1398,786,false,true,4,Infinity,true,false]);
    assert.deepEqual(await standby.evaluate(v => [v.offsetWidth, v.offsetHeight, v.paused, v.autoplay,
      v.readyState, Number.isNaN(v.duration), !!v.srcObject || !!v.src || !!v.currentSrc]), [0,0,true,true,0,true,false]);
    assert.equal(await row.evaluate(bar => getComputedStyle(bar).opacity), "0");
    await row.evaluate(bar => {
      const video = document.querySelector("#amazon-ivs-videojs");
      bar.children[0].onclick = e => { if (e.isTrusted) video.pause(); };
      bar.children[1].onclick = e => { if (e.isTrusted) video.muted = false; };
    });
    const probe = await player("probe");
    assert.ok(probe.ok, probe.message);
    const opened = await player("open", {requestId: probe.requestId});
    assert.ok(opened.ok, opened.message);
    assert.equal(await page.locator(".relative:popover-open").count(), 1);
    assert.deepEqual(await main.evaluate(v => [v.style.getPropertyPriority("width"), v.offsetWidth > 1398]), ["important",true]);
    assert.equal(await standby.evaluate(v => v.offsetWidth), 0);
    await page.mouse.move(400, 350);
    await row.locator('[aria-label="음소거 해제"]').click();
    await row.locator('[aria-label="정지"]').click();
    assert.deepEqual(await main.evaluate(v => [v.muted,v.paused]), [false,true]);
    assert.ok((await player("stop")).ok);
    assert.deepEqual(await main.evaluate(v => [v.offsetWidth,v.offsetHeight,v.style.width]), [1398,786,""]);
    assert.deepEqual(await evaluate("[...resources(),styleEntries()]"), [0,0,0,0]);
    console.log("PASS PandaTV dual-video live player opens with a sourceless hidden autoplay standby and clickable Korean controls");

    await page.mouse.move(1550, 850);
    await main.evaluate(v => { v.muted = true; return v.play(); });
    const first = row.locator("button").first();
    for (const [label, expected] of [["정지", true], ["정지 (k)", true], ["일시 정지（K）", true],
      ["계정 정지", false], ["이용 정지", false], ["결제 정지", false], ["구독 정지", false]]) {
      for (const field of ["aria-label", "title", "caption"]) {
        await first.evaluate((button, [field, label]) => {
          button.removeAttribute("aria-label");
          button.removeAttribute("title");
          button.innerHTML = field === "caption" ? "<span>" + label + "</span>" : "<svg></svg>";
          if (field !== "caption") button.setAttribute(field, label);
        }, [field, label]);
        assert.equal((await player("probe")).ok, expected, field + " " + label);
      }
    }
    console.log("PASS Korean stop labels and captions accept shortcuts but reject account, usage, payment and subscription actions");

    await first.evaluate(button => {
      button.replaceChildren();
      button.setAttribute("aria-label", "Play");
    });
    for (const source of ["src", "source", "srcObject"]) {
      await standby.evaluate((v, source) => {
        if (source === "srcObject") v.srcObject = new MediaStream();
        else if (source === "source") v.innerHTML = '<source src="data:,standby" type="video/unsupported">';
        else v.src = "data:,standby";
        v.pause();
      }, source);
      assert.equal((await player("probe")).ok, false, source);
      await standby.evaluate(v => {
        const empty = v.cloneNode(false);
        empty.removeAttribute("src");
        v.replaceWith(empty);
      });
    }
    // One sibling exhausts its allowance before the final video can be inspected.
    await page.locator(".relative").evaluate(root => {
      const badges = document.createElement("div");
      badges.innerHTML = "<span></span>".repeat(90);
      root.append(badges);
    });
    assert.ok((await player("probe")).ok);
    assert.ok((await player("open")).ok);
    assert.ok((await player("stop")).ok);
    await page.locator(".relative > div:last-child").evaluate(el => el.append(document.createElement("video")));
    assert.equal((await player("probe")).ok, false);
    // The composed walk still sees the standby, but querySelectorAll now
    // counts only the main video and the uninspected competing video.
    await standby.evaluate(v => v.parentElement.attachShadow({mode:"open"}).append(v));
    assert.equal((await player("probe")).ok, false);
    assert.deepEqual(await evaluate("[...resources(),styleEntries()]"), [0,0,0,0]);
    console.log("PASS Hidden autoplay with a source stays ambiguous and truncated controls ignore only inspected companions");
  });
}

async function exerciseSpecialPlayers(fixture) {
  const css = '<style>article,vm-player{display:block;position:relative;width:640px;height:360px}' +
    'video{display:block;width:100%;height:100%}video[hidden]{display:none} #aux{position:absolute;inset:0;pointer-events:none}' +
    '.row{position:absolute;bottom:0;left:0;display:flex;z-index:2}button{width:46px;height:36px}</style>';
  const video = '<video id=main></video>';
  const icon = '<svg width=20 height=20><circle cx=10 cy=10 r=8></circle></svg>';
  const icons = '<div class=row><button>' + icon + '</button><button id=mute ' +
    'onclick="if(event.isTrusted)window.hits++">' + icon + '</button></div>';
  const named = icons.replace("<button>", "<button aria-label=Play>").replace("id=mute", "id=mute aria-label=Mute");
  const stream = async (el, portrait) => {
    const canvas = document.createElement("canvas");
    canvas.width = portrait ? 180 : 320;
    canvas.height = portrait ? 320 : 180;
    el.muted = true;
    el.srcObject = canvas.captureStream(5);
    canvas.getContext("2d").fillRect(0, 0, canvas.width, canvas.height);
    await el.play();
  };
  await exerciseDualVideoLive(fixture, stream);
  await fixture("custom.example/companions", css + '<article>' + video + '<section></section></article>',
    async ({page, player, evaluate}) => {
      await trackPlayerResources(evaluate);
      await page.locator("#main").evaluate(stream, false);
      const mount = async html => page.locator("article").evaluate((el, html) => {
        window.hits = 0;
        el.replaceChildren(el.querySelector("#main"));
        el.insertAdjacentHTML("beforeend", html);
      }, html);
      for (const row of [named, icons]) {
        for (const style of ["display:none", "visibility:hidden", "width:0;height:0", "opacity:0",
          "opacity:.3;filter:blur(8px)", "width:48px;height:27px"]) {
          await mount('<video muted id=aux style="' + style + '"></video>' + row);
          assert.ok((await player("probe")).ok, style);
          const opened = await player("open");
          assert.ok(opened.ok, opened.message);
          assert.equal(opened.metrics.ratio, 16 / 9);
          assert.equal(await page.locator("article:popover-open #main").evaluate(v =>
            v.style.getPropertyPriority("width")), "important");
          await page.locator("#mute").click();
          assert.equal(await page.evaluate(() => hits), 1);
          await player("stop");
        }
      }
      console.log("PASS 12 dormant, ambient and tiny companion layouts preserve the main video and clickable named or icon controls");
      for (const other of ['<video hidden controls></video>', '<video hidden data-video-id=other></video>',
        '<video id=aux hidden></video><button aria-controls=aux></button>',
        '<div class=video-js><video hidden></video></div>', '<div role=log><video hidden></video></div>',
        '<video muted style="opacity:0"></video>', '<video muted></video>']) {
        await mount(other + icons);
        assert.equal((await player("probe")).ok, false, other);
      }
      await mount('<video id=aux style="visibility:hidden"></video>' + icons);
      await page.locator("#aux").evaluate(stream, true);
      assert.equal((await player("probe")).ok, false);
      await page.locator("#aux").evaluate(v => v.style.visibility = "visible");
      assert.equal((await player("probe")).ok, false);
      await page.locator("#aux").evaluate(v => v.style.cssText = "width:48px;height:27px");
      assert.equal((await player("probe")).ok, false);
      assert.deepEqual(await evaluate("[...resources(), styleEntries()]"), [0,0,0,0]);
      console.log("PASS independent players, linked, native, playing, chat and opaque or transparent second videos remain ambiguous");
    });
  await fixture("custom.example/ambient", css + '<article class=video-js><video id=aux></video>' + video + named + '</article>',
    async ({page, player}) => {
      await page.locator("#main").evaluate(stream, false);
      await page.locator("#aux").evaluate(stream, true);
      for (const style of ["filter:blur(12px);opacity:.25", "width:48px;height:27px"]) {
        await page.locator("#aux").evaluate((v, style) => v.style.cssText = style, style);
        if (style.startsWith("width")) await page.locator("#main").evaluate(v => v.pause());
        const probe = await player("probe");
        const opened = await player("open", {requestId: probe.requestId});
        assert.ok(opened.ok, opened.message);
        assert.equal(opened.metrics.ratio, 16 / 9);
        assert.deepEqual(await page.locator("video").evaluateAll(videos =>
          videos.map(v => v.style.getPropertyPriority("width"))), ["", "important"]);
        await player("stop");
      }
      await page.locator("article").evaluate(el => el.insertAdjacentHTML("beforeend",
        '<video muted style="position:absolute;pointer-events:none;opacity:.3;filter:blur(10px)"></video>'));
      assert.equal((await player("open")).metrics.ratio, 16 / 9);
      await player("stop");
      await page.locator("article video:last-child").evaluate(v => v.remove());
      await page.locator("#aux").evaluate(v => v.style.pointerEvents = "auto");
      assert.equal((await player("open")).metrics.ratio, 9 / 16);
      console.log("PASS known player prefers main over muted passive blur or thumbnail but retains independent playback priority");
    });
  await fixture("custom.example/idle", css + '<article>' + video + icons + '</article>', async ({page, player, evaluate}) => {
    await trackPlayerResources(evaluate);
    const hint = "영상 위에 마우스를 올려 재생 조작부가 표시된 뒤 다시 시도하세요.";
    const absent = "조작 가능한 플레이어를 찾지 못했습니다. 본영상이나 플레이어가 표시된 뒤 다시 시도하세요.";
    assert.equal((await player("probe")).message, absent);
    await page.locator("#main").evaluate(stream, false);
    await page.locator("#main").evaluate(v => v.pause());
    assert.equal((await player("probe")).message, absent);
    await page.locator("#main").evaluate(v => v.play());
    for (const style of ["opacity:0", "pointer-events:none", "visibility:hidden", "display:none"]) {
      await page.locator(".row").evaluate((bar, style) => bar.style.cssText = style, style);
      assert.deepEqual(await player("probe"), {ok:false, message:hint});
    }
    await page.locator(".row").evaluate(bar => bar.remove());
    assert.equal((await player("probe")).message, hint);
    for (const attr of ["class=ad-slot", "class=chat", "class=preview", "role=feed", "data-ad=true",
      "style=visibility:hidden", "style=opacity:0", "style=width:90px"]) {
      await page.locator("article").evaluate((el, attr) => {
        const [key,value] = attr.split("=");
        el.setAttribute(key,value);
      }, attr);
      assert.equal((await player("probe")).message, absent, attr);
      await page.locator("article").evaluate((el, key) => el.removeAttribute(key), attr.split("=")[0]);
    }
    await page.locator("article").evaluate((el, row) => el.insertAdjacentHTML("beforeend", row), named);
    await page.locator(".row").evaluate(bar => bar.style.visibility = "hidden");
    assert.ok((await player("probe")).ok);
    assert.deepEqual(await evaluate("[...resources(),styleEntries()]"), [0,0,0,0]);
    console.log("PASS hover guidance only for ready main video without controls, no ad, auxiliary, hidden, empty or idle-page resources");
  });
  await exerciseComponentPlayers(fixture, css, video);
  await exerciseSpecialRoutes(fixture, css, video);
}

async function exerciseComponentPlayers(fixture, css, video) {
  for (const mode of ["open", "closed"]) {
    await fixture("custom.example/vime-" + mode, css + '<vm-player></vm-player>', async ({page, player, evaluate, toggle}) => {
      await trackPlayerResources(evaluate);
      await page.locator("vm-player").evaluate((el, mode) => {
        const shell = el.attachShadow({mode});
        shell.innerHTML = '<vm-video style="display:block;width:100%;height:100%"></vm-video><x-ui></x-ui>';
        const provider = shell.querySelector("vm-video").attachShadow({mode});
        provider.innerHTML = '<video style="width:100%;height:100%"></video>';
        window.clip = provider.querySelector("video");
        const ui = shell.querySelector("x-ui").attachShadow({mode});
        ui.innerHTML = '<vm-default-ui style="display:block;position:absolute;bottom:0;left:0">' +
          '<div>'.repeat(13) + '<button aria-label=Mute>Mute</button>' +
          '<vm-fullscreen-control><button><svg width=20 height=20></svg></button></vm-fullscreen-control>' +
          '</div>'.repeat(13) + '</vm-default-ui>';
        window.actions = Array.from(ui.querySelectorAll("button"));
        window.hits = [];
        actions.forEach((button, i) => button.onclick = event => {
          if (event.isTrusted) hits.push(i);
        });
      }, mode);
      async function click(i) {
        const xy = await page.evaluate(i => {
          const box = actions[i].getBoundingClientRect();
          return [box.left + box.width / 2, box.top + box.height / 2];
        }, i);
        await page.mouse.click(...xy);
      }
      await click(1);
      assert.deepEqual(await page.evaluate(() => hits.splice(0)), [1]);
      assert.ok((await player("probe")).ok);
      for (const exit of ["fullscreen", "escape"]) {
        assert.ok((await toggle()).active);
        await page.locator("vm-player:popover-open").waitFor();
        assert.ok(await page.evaluate(() => clip.style.getPropertyPriority("width") === "important" &&
          clip.getBoundingClientRect().width === innerWidth));
        await click(0);
        if (exit === "escape") await page.keyboard.press("Escape");
        else await click(1);
        await page.locator("body>div[popover]").waitFor({state:"detached"});
        assert.deepEqual(await page.evaluate(() => hits.splice(0)), [0]);
        assert.equal(await page.evaluate(() => clip.style.width), "100%");
        assert.deepEqual(await evaluate("[...resources(),styleEntries()]"), [0,0,0,0]);
      }
      console.log("PASS Vime " + mode + " shadow provider and deep UI keep trusted clicks, fullscreen, Escape and cleanup");
    });
  }
  await fixture("custom.example/vime-guards", css + "<main></main>", async ({page, player, evaluate}) => {
    const source = '<vm-video>' + video + '</vm-video>';
    const ui = '<vm-default-ui><button aria-label=Play></button><button aria-label=Mute></button></vm-default-ui>';
    const shell = content => '<vm-player>' + content + '</vm-player>';
    for (const bad of [shell(""), shell(source), shell(source + '<vm-default-ui></vm-default-ui>'),
      shell(video + ui), shell(source + shell(ui)), shell(source + video + ui), shell(source + '<video hidden></video>' + ui),
      '<vm-player audio>' + source + ui + '</vm-player>',
      '<div role=feed>' + shell(source + ui) + '</div>', '<section class=preview>' + shell(source + ui) + '</section>',
      shell(source + ui).replace("<vm-player>", '<vm-player style="visibility:hidden">'),
      shell(source + ui).replace("<video", '<video style="visibility:hidden"')]) {
      await page.locator("main").evaluate((el, html) => el.innerHTML = html, bad);
      assert.equal((await player("probe")).ok, false, bad);
    }
    await page.locator("main").evaluate((el, html) => el.innerHTML = html, shell(source + ui));
    assert.ok((await player("probe")).ok);
    await evaluate('Object.defineProperties(document.querySelector("video"), {readyState:{value:2},' +
      'srcObject:{value:{getAudioTracks:()=>[{}],getVideoTracks:()=>[]}}});0');
    assert.equal((await player("probe")).ok, false);
    console.log("PASS Vime requires a single owned video, initialized UI and non-preview visible non-audio player");
  });
}

async function exerciseSpecialRoutes(fixture, css, video) {
  await fixture("www.youtube.com/@caster/live", css + '<main></main>', async ({page, player, evaluate}) => {
    const shell = '<article id=movie_player>' + video + '</article>';
    const preview = '<aside><video controls></video></aside><div id=inline-preview-player>' + shell + '</div>';
    const route = (path, body) => page.evaluate(([url, html]) => {
      history.replaceState(null, "", url);
      document.querySelector("main").innerHTML = html;
    }, [path, body]);
    for (const url of ["/@caster/live", "/@채널/live/", "/channel/UCabc_123/live", "/user/test/live", "/c/demo/live?time=30"]) {
      await route(url, preview + shell);
      assert.ok((await player("probe")).ok, url);
      assert.ok(await evaluate('broadcastPlatforms.youtube.navigationId(new URL(location.href)) == null && ' +
        'broadcastPlatforms.youtube.allowsIdlessPlayer(document.querySelector("main > article"))'));
      assert.equal(await evaluate("broadcastPlatforms.youtube.navigationKey(new URL(location.href))"),
        new URL(url, "https://www.youtube.com").pathname.replace(/\/$/, ""));
      assert.ok((await player("open")).ok);
      assert.equal(await page.locator("main > article:popover-open").count(), 1);
      await player("stop");
    }
    for (const path of ["/@caster", "/channel/UCabc", "/playlist?list=X", "/channel/notUC/live",
      "/@a/live/chat", "/user//live", "/user%2Fdemo/live", "/@a%2Fb/live", "/@%ef/live"]) {
      await route(path, shell);
      assert.equal((await player("probe")).ok, false, path);
    }
    for (const body of [preview, shell + shell, '<div role=feed>' + shell + '</div>',
      '<div class=preview>' + shell + '</div>', '<ytd-video-preview>' + shell + '</ytd-video-preview>']) {
      await route("/@caster/live", body);
      assert.equal((await player("probe")).ok, false, body);
    }
    await route("/@first/live", shell);
    assert.ok((await player("open")).ok);
    await route("/channel/UCsecond/live", shell.replace("id=movie_player", "id=movie_player data-video-id=other"));
    await page.locator('article[data-video-id=other]:popover-open').waitFor();
    await player("stop");
    console.log("PASS exact YouTube channel-live paths select one main player only, without inventing a broadcast ID");
  });
  for (const route of ["play.sooplive.co.kr/demo/123", "vod.sooplive.co.kr/player/123", "custom.example/soop"]) {
    await fixture(route, css + '<article id=player>' + video + '</article>', async ({page, player, toggle}) => {
      assert.equal((await player("probe")).ok, false);
      await page.locator("article").evaluate(el => el.insertAdjacentHTML("beforeend",
        '<div id=playerControl class=row><button class=btn_fullScreen_mode>⛶</button></div>'));
      const expected = route.includes(".co.kr");
      assert.equal((await player("probe")).ok, expected);
      if (expected) {
        await toggle();
        await page.locator("article:popover-open button").click();
        await page.locator("body>div[popover]").waitFor({state:"detached"});
        await page.locator("article").evaluate(el => el.id = "other");
        assert.equal((await player("probe")).ok, false);
      }
    });
  }
  console.log("PASS only the two Korean SOOP hosts recognize the combined player, controls and popup fullscreen action");
  await fixture("custom.example/provider-embeds", "", async ({page, player}) => {
    const providers = ["fast.wistia.net/embed/iframe/26sk4lmiix", "fast.wistia.com/embed/iframe/26sk4lmiix",
      "play.vidyard.com/39iBuu1GAK3yVXVecgso1d.html", "www.loom.com/embed/0123456789abcdef0123456789abcdef",
      "play.gumlet.io/embed/64be6a1705ab8a164db198a5"];
    const mount = async (url, title = "") => page.evaluate(([url, title]) => {
      const frame = document.createElement("iframe");
      frame.width = 640; frame.height = 360;
      frame.allowFullscreen = true;
      frame.title = title;
      frame.src = url;
      document.body.replaceChildren(frame);
    }, [url, title]);
    for (const src of providers) {
      const url = "https://" + src;
      await mount(url + "?autoplay=1&muted=1");
      assert.ok((await player("open")).ok, src);
      assert.equal(await page.locator("iframe:popover-open").count(), 1);
      await player("stop");
      for (const bad of ["http://" + src, "https://" + src.replace("/", ":8443/"),
        "https://" + src.replace("/", ".example/"), "https://user@" + src, url + "/more", url.slice(0,-1),
        url.replace(/\/([^/])([^/]+)$/, "/!$2"), url + "?id=A&id=A", url + "?videoId=other",
        url + "?asset_id=", url + "?uuid=X&mediaId=Y", url + "?wvideo=X"]) {
        await mount(bad);
        assert.equal((await player("probe")).ok, false, bad);
      }
    }
    for (const label of ["ad", "chat", "map", "payment", "CAPTCHA", "login"]) {
      await mount("https://" + providers[0], label);
      assert.equal((await player("probe")).ok, false, label);
    }
    await mount("https://player.example.com/embed/123");
    assert.equal((await player("probe")).ok, false);
    console.log("PASS Wistia, Vidyard, Loom and Gumlet enforce HTTPS, exact host, path, single target and non-widget context");
  });
}

async function exercisePlayerTools(context, worker, extensionId) {
  const base = '<main><article class="video-js"><video width="420" height="240"></video>' +
    '<button id="play">Play</button></article></main><aside>chat</aside>';
  async function fixture(route, html, test) {
    const page = await context.newPage();
    try {
      const cdp = await context.newCDPSession(page);
      let contextId;
      cdp.on("Runtime.executionContextCreated", ({context: world}) => {
        if (world.origin === "chrome-extension://" + extensionId || world.name === extensionId) contextId ??= world.id;
      });
      await cdp.send("Runtime.enable");
      const url = "https://" + route;
      await page.route("**/*", r => r.fulfill({contentType: "text/html",
        body: new URL(r.request().url()).hostname === "imasdk.googleapis.com" ?
          "<button>Skip</button>" : '<!doctype html><meta charset="utf-8"><body>' + html}));
      await page.goto(url);
      const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, url);
      const send = message => worker.evaluate(({tabId, message}) =>
        chrome.tabs.sendMessage(tabId, message, {frameId: 0}), {tabId, message});
      const player = (method, options) => send({action: "player", method, ...options});
      const evaluate = async expression => {
        const result = await cdp.send("Runtime.evaluate", {contextId, expression, returnByValue: true, awaitPromise: true});
        assert.ok(!result.exceptionDetails, result.exceptionDetails?.exception?.description);
        return result.result.value;
      };
      const setZoom = factor => worker.evaluate(({tabId, factor}) => chrome.tabs.setZoom(tabId, factor), {tabId, factor});
      const tabActive = () => worker.evaluate(async tabId => (await chrome.tabs.get(tabId)).active, tabId);
      const toggle = () => worker.evaluate(id => enqueue(() => perform("toggle", id)), tabId);
      await test({page, player, send, evaluate, setZoom, tabActive, toggle});
      assert.equal((await player("stop")).ok, true);
    } finally {
      await page.close();
    }
  }
  await exerciseSpecialPlayers(fixture);
  await exerciseEntryAds(fixture);
  await exercisePlatformNavigation(fixture);
  await exercisePlayerSelection(fixture);
  await exerciseFeedNavigation(fixture);
  await exerciseInlinePreview(fixture);
  await exerciseSelectionSafety(fixture);
  await exerciseVisibilityTransitions(fixture);
  await exerciseDynamicVisibility(fixture);
  await exerciseVisibilitySignals(fixture);
  await exercisePlayerLayers(fixture);
  await exercisePlayerZoom(fixture);
  await exerciseControlSurfaces(fixture);
  await exerciseAdaptiveLayout(fixture);
  await exerciseControlUpdates(fixture);
  await exerciseShadowUpgrades(fixture);
  await exerciseClosedPlayers(fixture);
  await exerciseIconFallback(fixture);
  await exerciseStreaming(fixture);
  await exerciseCustomCompatibility(fixture);
  await exerciseMenuVisibility(fixture);
  await exerciseHoverBar(fixture);
  await exerciseToolsStability(fixture);
  await exerciseControlInteraction(fixture);
  for (const [route, attr] of [
    ["www.youtube.com/watch?v=A", 'id="movie_player"'], ["chzzk.naver.com/live/a", 'class="pzp"'],
    ["www.twitch.tv/abc", 'class="video-player"'], ["play.sooplive.com/abc/123", 'id="player"'],
    ["custom.example/portal", 'class="video-js"']
  ]) {
    await fixture(route, base.replace('class="video-js"', attr), async ({page, player}) => {
      assert.ok((await player("open")).ok);
      for (const dialog of [true, false]) {
        await page.evaluate(dialog => {
          const el = document.body.appendChild(document.createElement(dialog ? "dialog" : "div"));
          el.id = "portal";
          el.innerHTML = '<button id="quality">1080p</button>';
          el.firstChild.onclick = () => { el.dataset.hit = "yes"; };
          if (dialog) el.showModal();
          else { el.popover = "manual"; el.showPopover(); }
        }, dialog);
        await page.locator("#quality").click();
        assert.equal(await page.locator("#portal").getAttribute("data-hit"), "yes", route);
        await page.locator("#portal").evaluate(el => el.remove());
      }
      if (route.startsWith("chzzk")) {
        for (const cls of ["hide-fullscreen-button-toggle", "open_fullscreen_button_settings"]) {
          await page.locator("#play").evaluate((el, cls) => {
            el.className = cls;
            el.style.cssText = "position:absolute;top:130px;left:10px";
            el.onclick = () => { el.dataset.hit = cls; };
          }, cls);
          await page.locator("#play").click();
          assert.equal(await page.locator("#play").getAttribute("data-hit"), cls);
          assert.equal(await page.locator("article:popover-open").count(), 1);
        }
        console.log("PASS B12 CHZZK fullscreen setting buttons keep their original actions");
      }
    });
  }
  console.log("PASS B01 all 10 dialog and popover controls receive trusted clicks with suspension enabled");

  await fixture("custom.example/portals", base + '<section></section><iframe srcdoc="<dialog><button>OK</button></dialog>"></iframe>',
    async ({page, player}) => {
      await page.evaluate(() => {
        document.querySelector("aside").attachShadow({mode: "open"}).innerHTML = "<dialog><button>OK</button></dialog>";
        document.querySelector("section").innerHTML = "<div popover=manual><button>Quality</button></div>";
      });
      assert.ok((await player("open")).ok);
      for (const selector of ["aside", "section"]) {
        const owner = page.locator(selector);
        assert.equal(await owner.evaluate(el => el.style.contentVisibility), "hidden");
        const popup = owner.locator("dialog, [popover]");
        await popup.evaluate(el => el.localName === "dialog" ? el.showModal() : el.showPopover());
        await owner.locator("button").click();
        assert.equal(await owner.evaluate(el => el.style.contentVisibility), "");
        await popup.evaluate(el => el.localName === "dialog" ? el.close() : el.hidePopover());
        await page.waitForFunction(s => document.querySelector(s).style.contentVisibility === "hidden", selector);
      }
      console.log("PASS B01 existing shadow and light portal ancestors resume on open and suspend on close");
    });

  await fixture("custom.example/resize", base, async ({page, player}) => {
    for (const target of ["article", "video", "iframe"]) {
      await page.setViewportSize({width: 840, height: 520});
      await page.evaluate(({target, base}) => {
        document.body.innerHTML = '<style>@media(max-width:550px){' + target + '{visibility:hidden!important}}</style>' +
          (target === "iframe" ? '<iframe srcdoc="<article class=video-js><video></video></article>"></iframe>' : base);
      }, {target, base});
      if (target === "iframe") await page.frameLocator("iframe").locator("video").waitFor({state: "attached"});
      assert.ok((await player("open")).ok);
      const active = page.locator("article:popover-open, iframe:popover-open");
      await active.waitFor();
      await page.setViewportSize({width: 500, height: 400});
      await active.waitFor({state: "detached"});
      await page.setViewportSize({width: 840, height: 520});
      await active.waitFor();
      if (target === "iframe") {
        const frame = page.frameLocator("iframe");
        await frame.locator("body").evaluate(el => {
          el.insertAdjacentHTML("beforeend", "<section><dialog><button>OK</button></dialog></section>");
        });
        await frame.locator("dialog").evaluate(el => el.showModal());
        await frame.locator("button").click();
        await frame.locator("dialog").evaluate(el => el.close());
      }
      await player("stop");
    }
    await page.evaluate(base => {
      document.body.innerHTML = base + '<style>.gone{visibility:hidden;transition:visibility 0s linear .35s}</style>';
    }, base);
    assert.ok((await player("open")).ok);
    await page.locator("video").evaluate(el => el.classList.add("gone"));
    await page.locator("article:popover-open").waitFor({state: "detached"});
    await page.locator("video").evaluate(el => el.classList.remove("gone"));
    await page.locator("article:popover-open").waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => document.styleSheets[0].insertRule("video{visibility:hidden!important}", 0));
    await page.locator("article:popover-open").waitFor({state: "detached"});
    await page.evaluate(() => document.styleSheets[0].deleteRule(0));
    await page.locator("article:popover-open").waitFor();
    console.log("PASS B02 resize and delayed CSS transition release invisible video, player and enclosing frame and reselect");
  });

  await fixture("custom.example/styles", base, async ({page, player, evaluate}) => {
    await page.evaluate(() => {
      document.querySelector("aside").style.cssText = "display:grid; margin:var(--old,7px)";
      document.querySelector("article").style.color = "teal";
      document.body.appendChild(document.createElement("section")).attachShadow({mode: "open"});
    });
    assert.ok((await player("open")).ok);
    await page.evaluate(() => {
      for (const el of document.querySelectorAll("article, aside")) {
        el.style.setProperty("gap", "var(--g, 8px 13px)", "important");
        el.style.font = "var(--f, 17px serif)";
        el.style.marginInline = "var(--space, 12px)";
        el.style.padding = "var(--p, 4px 5px)";
      }
      const aside = document.querySelector("aside");
      aside.style.setProperty("content-visibility", "auto", "important");
    });
    await page.waitForFunction(() => document.querySelector("article").style.padding === "0px" &&
      document.querySelector("aside").style.contentVisibility === "hidden");
    await player("config", {suspend: false});
    assert.deepEqual(await page.locator("aside").evaluate(el => [el.style.contentVisibility,
      el.style.getPropertyPriority("content-visibility")]), ["auto", "important"]);
    await player("stop");
    for (const selector of ["article", "aside"]) {
      assert.deepEqual(await page.locator(selector).evaluate(el => [el.style.gap, el.style.getPropertyPriority("gap"),
        el.style.font, el.style.marginInline, el.style.padding]),
        ["var(--g, 8px 13px)", "important", "var(--f, 17px serif)", "var(--space, 12px)", "var(--p, 4px 5px)"]);
    }
    console.log("PASS B03 owned and unowned variable shorthands survive repair and suspension");
    await player("open");
    await page.evaluate(() => {
      const el = document.querySelector("aside");
      window.copy = el.cloneNode(true);
      document.querySelector("section").shadowRoot.append(el.cloneNode(true));
      el.remove();
    });
    // Advance the content script past the former two-second retention window.
    await evaluate("performance.now = () => Performance.prototype.now.call(performance) + 3000; 0");
    await player("probe");
    await page.evaluate(() => document.querySelector("main").append(copy));
    await page.waitForFunction(() => window.copy.style.contentVisibility === "hidden");
    await player("stop");
    assert.deepEqual(await page.locator("aside").evaluateAll(nodes => nodes.map(el => [
      el.style.contentVisibility, el.getAttributeNames().some(name => name.startsWith("data-broadcast-layout-"))])),
      [["auto", false], ["auto", false]]);
    await player("open");
    assert.deepEqual(await evaluate(`(() => {
      const host = document.createElement("section");
      const copy = document.querySelector("main aside").cloneNode(true);
      host.attachShadow({mode:"open"}).append(copy);
      document.body.append(host);
      broadcastPlayer.stop();
      return [copy.style.contentVisibility, copy.getAttributeNames().some(k=>k.startsWith("data-broadcast-layout-"))];
    })()`), ["auto", false]);
    console.log("PASS B04 B05 delayed active-session, external shadow and same-task clones recover original visibility");
  });

  await fixture("custom.example/workload", base, async ({page, player, evaluate}) => {
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", '<section style="position:relative;margin:5px 10px;color:red;font:12px serif"></section>'.repeat(1000));
    });
    await evaluate(`(() => {
      const get = CSSStyleDeclaration.prototype.getPropertyValue;
      const query = Document.prototype.querySelectorAll;
      const walk = document.createTreeWalker, set = Map.prototype.set;
      globalThis.counters = {reads:0, stars:0, sheets:0, walks:0, backgroundDeclarations:0};
      globalThis.bgMaps = new Set();
      CSSStyleDeclaration.prototype.getPropertyValue = function(name) {
        if (name === "content-visibility") counters.reads++;
        return get.call(this, name);
      };
      Document.prototype.querySelectorAll = function(selector) {
        if (selector === "*") counters.stars++;
        if (selector.startsWith("style,link")) counters.sheets++;
        return query.call(this, selector);
      };
      document.createTreeWalker = function(...args) { counters.walks++; return walk.apply(this, args); };
      Map.prototype.set = function(k,v) {
        if (k?.localName === "section" && v && typeof v === "object") {
          if ("hadStyle" in v) bgMaps.add(this);
          if ("props" in v) counters.backgroundDeclarations++;
        }
        return set.call(this,k,v);
      };
    })()`);
    await player("open");
    assert.deepEqual(await evaluate("[counters.backgroundDeclarations, ...Array.from(bgMaps,m=>m.size)]"), [0, 1001]);
    await evaluate("counters.reads = counters.walks = counters.stars = counters.sheets = 0");
    await page.evaluate(async () => {
      let old;
      for (let i = 0; i < 80; i++) {
        const node = document.createElement("div");
        node.innerHTML = "<span>chat</span><span>badge</span>";
        if (old) old.replaceWith(node);
        else document.body.append(node);
        old = node;
        await Promise.resolve();
      }
      old.remove();
      for (let i = 0; i < 10; i++) {
        const sheet = document.createElement("style");
        sheet.textContent = ".badge{color:red}";
        document.head.append(sheet);
        await Promise.resolve();
        sheet.remove();
      }
    });
    const costs = await evaluate("({...counters})");
    assert.ok(costs.reads >= 80 && costs.reads <= 320, JSON.stringify(costs));
    assert.deepEqual([costs.walks, costs.stars, costs.sheets], [80, 0, 0]);
    await player("stop");
    assert.deepEqual(await evaluate("Array.from(bgMaps,m=>m.size)"), [0]);
    console.log("PASS OPT-1/2/3 1000 siblings use lightweight records and 80 replacements cost", costs.reads,
      "visibility reads, one walk per branch and zero document sheet queries");
  });

  for (const [route, target, targetId] of [
    ["www.twitch.tv/videos/111", "/videos/222", "222"],
    ["player.twitch.tv/?channel=first", "/?channel=second", "second"],
    ["clips.twitch.tv/embed?clip=first", "/embed?clip=second", "second"]
  ]) {
    await fixture(route, '<main><article class="video-player"><video></video></article></main><aside></aside>',
      async ({page, player}) => {
        await player("open");
        await page.evaluate(url => {
          history.pushState({}, "", url);
          document.querySelector("main").replaceChildren();
          document.querySelector("aside").innerHTML = '<article class="video-player" data-video-id="AD"><video></video></article>';
        }, target);
        await page.waitForTimeout(260);
        assert.equal(await page.locator("aside :popover-open").count(), 0);
        await page.locator("main").evaluate((main, id) => {
          main.innerHTML = '<article class="video-player" data-video-id="' + id + '"><video></video></article>';
        }, targetId);
        await page.locator("main article:popover-open").waitFor();
      });
  }
  console.log("PASS B06 Twitch VOD, channel and clip transitions do not commit a conflicting preview");
  for (const mode of ["target", "button", "label", "slot"]) {
    const route = mode === "target" ? "www.twitch.tv/test" : "custom.example/" + mode;
    await fixture(route, '<article><video></video><button></button></article>', async ({page, player}) => {
      assert.ok((await player("start")).ok);
      assert.equal(await page.locator("article:popover-open").count(), 0);
      await page.locator("article").evaluate((el, type) => {
        if (type === "target") el.setAttribute("data-a-target", "video-player");
        if (type === "label") el.querySelector("button").setAttribute("aria-label", "Fullscreen");
        if (type === "button") el.insertAdjacentHTML("beforeend", "<button title='Full screen'>F</button>");
        if (type === "slot") el.attachShadow({mode: "open"}).innerHTML = "<slot></slot><button title='Full screen'>F</button>";
      }, mode);
      await page.locator("article:popover-open").waitFor();
    });
  }
  console.log("PASS B07 late Twitch identity, custom labels, control insertion and slotted hosts trigger discovery");

  async function barControls(page, evaluate) {
    await evaluate(`globalThis.panelHost = document.querySelector("body > div[popover]");
      globalThis.barRoot = chrome.dom.openOrClosedShadowRoot(panelHost);
      globalThis.control = (action, filter = "") => barRoot.querySelector('[data-action="' + action + '"]' + filter);
      globalThis.sent = []; 0`);
    return async (name, filter = "") => {
      const point = await evaluate(`(() => {
        const button = control("${name}", ${JSON.stringify(filter)}), r = button.getBoundingClientRect();
        const x = r.left + r.width/2, y = r.top + r.height/2;
        return [x,y,barRoot.elementFromPoint(x,y) === button];
      })()`);
      assert.ok(point[2], name + filter);
      await page.mouse.click(point[0], point[1]);
    };
  }
  await fixture("custom.example/tools", base, async ({page, player, send, evaluate}) => {
    assert.deepEqual(await send({action: "reselect"}), {ok: false, message: "영상 창이 열려 있지 않습니다."});
    await player("open", {helper: true, borderless: true, fullscreen: true});
    const click = await barControls(page, evaluate);
    await evaluate(`chrome.runtime.sendMessage = async message => {
      if (message.action === "swapTargets") return {ok:true, targets:[{kind:"self"}, {kind:"window", tabId:12}]};
      sent.push(message);
      if (message.action === "fitAspect") return {ok:true};
      return {ok:false, message:"배치할 모니터의 영상 창에서 배치 단축키를 다시 누르세요."};
    }; 0`);
    await player("config", {hideHint: false});
    await page.mouse.move(20, 10);
    assert.deepEqual(await evaluate('[...barRoot.querySelector("[role=group]").querySelectorAll("button")].map(b=>b.dataset.action)'),
      ["fitAspect", "tile", "toggleFullscreen", "restore", "more"]);
    for (const width of [260, 279, 280, 329, 330, 361, 380, 381, 440, 441, 500]) {
      await page.setViewportSize({width, height: 300});
      const fits = await evaluate(`(() => {
        const bar = barRoot.querySelector("[role=group]"), first = control("fitAspect").getBoundingClientRect();
        return bar.scrollWidth <= bar.clientWidth && [...bar.querySelectorAll("button")].every(b => {
          const r = b.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && r.y === first.y;
        });
      })()`);
      assert.ok(fits, "longest labels at " + width);
    }
    await click("fitAspect");
    assert.deepEqual(await evaluate('[sent,control("fitAspect").ariaLabel,!!barRoot.activeElement]'),
      [[{action: "fitAspect", fromEscape:false}], "비율 맞춤", false]);
    assert.equal(await evaluate('control("more").getAttribute("aria-expanded")'), "false");
    await click("more");
    assert.equal(await evaluate('control("more").getAttribute("aria-expanded")'), "true");
    const reload = "확장 프로그램이 새로고침되었습니다. 이 페이지를 새로고침한 뒤 다시 시도하세요.";
    const disconnected = "응답을 받지 못했습니다. 잠시 후 다시 시도하세요.";
    const bounds = "창 위치를 바꿀 수 없습니다. 창 크기나 화면 경계를 확인한 뒤 다시 시도하세요.";
    const fallback = "작업을 완료하지 못했습니다. 확장 메뉴에서 다시 시도하세요.";
    const korean = "같은 모드의 영상 창이 두 개 이상 필요합니다.";
    for (const [failure, expected] of [
      ["Extension context invalidated.", reload],
      ["The message port closed before a response was received.", disconnected],
      [undefined, "작업을 완료하지 못했습니다."],
      [{ok:false, message:"Invalid value for bounds"}, bounds],
      ["Cannot read properties of undefined (reading 'ok')", fallback],
      ["Receiving end does not exist.", reload],
      ["The message channel closed.", disconnected],
      [{ok:false, message:"No window with id: 123."}, fallback],
      ["Could not establish connection.", reload],
      ["Port disconnected", disconnected],
      [{ok:false, message:korean}, korean]
    ]) {
      // Replace exactly one outbound call and leave the normal button mock intact.
      await evaluate(`(() => {
        const send = chrome.runtime.sendMessage;
        chrome.runtime.sendMessage = message => {
          if (message.action === "swapTargets") return send(message);
          chrome.runtime.sendMessage = send;
          const failure = ${JSON.stringify(failure)};
          if (typeof failure === "string") throw new Error(failure);
          return failure;
        };
      })()`);
      await click("swapCell");
      assert.deepEqual(await evaluate(`(() => {
        const notice = barRoot.querySelector("[role=status]");
        return [panelHost.matches(":popover-open"), notice.hasAttribute("data-error"), notice.textContent];
      })()`), [true, true, expected]);
    }
    console.log("PASS swapCell localizes Chrome errors, safely handles missing replies and preserves Korean notices");
    await click("swapCell");
    assert.deepEqual(await evaluate("sent.at(-1)"), {action: "swapCell", targetTabId: 12});
    assert.equal(await evaluate('barRoot.querySelector("[role=status]").hasAttribute("data-error")'), true);
    console.log("PASS five mini bar buttons, partial config, longest labels, trusted clicks and swapCell errors");
    for (const width of [260, 280, 330, 361]) {
      await page.setViewportSize({width, height: 300});
      await page.mouse.move(25, 10);
      const y = await evaluate("panelHost.getBoundingClientRect().bottom - 1");
      assert.ok(y > 64);
      await page.mouse.move(25, y);
      assert.ok(await evaluate('panelHost.matches(":popover-open")'));
      await click("toggleBgBypass");
      assert.equal(await page.locator("aside").evaluate(el => el.style.contentVisibility), "");
      assert.equal(await evaluate('control("toggleBgBypass").textContent'), "이 창 절전 켜기");
      assert.deepEqual(await send({action:"toggleBgBypass"}), {ok: true, bgBypass: false});
      assert.equal(await page.locator("aside").evaluate(el => el.style.contentVisibility), "hidden");
    }
    await click("reselect");
    assert.equal(await evaluate('barRoot.querySelector("[role=status]").textContent'), "선택할 수 있는 영상이 하나입니다.");
    assert.equal(await evaluate("sent.length"), 2);
    await page.mouse.move(20, 260);
    assert.deepEqual(await evaluate('[panelHost.inert, control("more").getAttribute("aria-expanded")]'), [true, "false"]);
    console.log("PASS B09 expanded tools and errors stay clickable through actual panel bottom and fold on exit");
    await page.mouse.move(10, 12);
    await page.locator("#play").focus();
    await page.keyboard.press("Tab");
    assert.equal(await evaluate("barRoot.activeElement?.dataset.action"), "fitAspect");
    await page.mouse.move(20, 160);
    await page.keyboard.press("Space");
    assert.deepEqual(await evaluate('[barRoot.activeElement?.dataset.action,sent.length]'), ["fitAspect", 3]);
    await page.locator("#play").focus();
    assert.equal(await evaluate("panelHost.inert"), true);
    console.log("PASS B10 keyboard focus survives pointer exit until focus leaves the panel");
    await page.mouse.move(30, 12);
    await page.evaluate(() => document.documentElement.requestFullscreen());
    await page.mouse.move(12, 10);
    assert.equal(await evaluate('panelHost.matches(":popover-open")'), false);
    await page.evaluate(() => document.exitFullscreen());
    await page.mouse.move(22, 11);
    assert.equal(await evaluate('panelHost.matches(":popover-open")'), true);
    console.log("PASS B08 DOM fullscreen suppresses the panel until fullscreen exit");
    await evaluate("chrome.runtime.sendMessage = () => new Promise(resolve => { globalThis.oldReply = resolve }); 0");
    await page.keyboard.press("Escape");
    assert.deepEqual(await player("toggleBgBypass"), {ok:true, bgBypass:true});
    await player("stop");
    await player("open", {hideHint:true});
    await evaluate('oldReply({ok:false,message:"old error"}); 0');
    assert.equal(await page.locator("body > div[popover]:popover-open").count(), 0);
    assert.equal(await page.locator("aside").evaluate(el => el.style.contentVisibility), "hidden");
    console.log("PASS B11 delayed replies and temporary suspension bypass do not cross sessions");
  });
  await fixture("custom.example/swap", base, async ({page, player, evaluate}) => {
    await player("open");
    const click = await barControls(page, evaluate);
    await evaluate(`globalThis.picker = barRoot.getElementById("swap-picker");
      globalThis.grid = {ok:true, borderless:true, cols:2, rows:2, preset:"grid", targets:[
        {kind:"self", tabId:11, slot:0, position:"좌상", title:"내 방송"},
        {kind:"empty", tabId:null, slot:1, position:"우상", title:"빈 칸"},
        {kind:"window", tabId:33, slot:2, position:"좌하", title:"<b>세 번째</b>"},
        {kind:"window", tabId:44, slot:3, position:"우하", title:"네 번째 방송"}
      ], otherTargets:[{kind:"window", tabId:55, slot:null, position:"다른 모니터", title:"다섯 번째 방송"}]};
      globalThis.pair = {ok:true, targets:[grid.targets[0],grid.targets[2]]};
      globalThis.list = grid;
      globalThis.pause = "";
      chrome.runtime.sendMessage = async message => {
        sent.push(message);
        if (message.action === pause) return new Promise(resolve => { globalThis.reply = resolve; });
        return message.action === "swapTargets" ? list : {ok:true};
      }; 0`);
    const open = async () => {
      await page.mouse.move(10, 9);
      await click("more");
      await click("swapCell");
    };
    const closed = async (folded = true) => {
      assert.deepEqual(await evaluate(`[picker.hidden, picker.childNodes.length, control("swapCell").getAttribute("aria-expanded"),
        barRoot.getElementById("tools").hidden, panelHost.inert]`), [true, 0, "false", folded, folded]);
    };
    const exchanged = async target => {
      assert.deepEqual(await evaluate("sent.slice(-2)"), [{action:"swapTargets"}, {action:"swapCell", ...target}]);
      await closed();
    };
    await closed();
    await page.setViewportSize({width:260, height:300});
    await open();
    await page.keyboard.press("Escape");
    await closed(false);
    assert.equal(await evaluate("barRoot.activeElement?.dataset.action"), "swapCell");
    assert.deepEqual(await evaluate("sent"), [{action:"swapTargets"}]);
    await click("swapCell");
    console.log("PASS Esc closes the mini swap picker first and restores swap button focus");
    assert.deepEqual(await evaluate(`(() => {
      const buttons = [...picker.querySelectorAll("button")];
      const [a,b,c,d] = buttons.map(button => button.getBoundingClientRect());
      return [picker.hidden, control("swapCell").getAttribute("aria-expanded"), !!barRoot.activeElement,
        buttons.length, buttons[0].disabled, buttons[0].dataset.current, buttons[0].innerText,
        buttons[1].textContent, getComputedStyle(buttons[1]).borderStyle, buttons[2].title, !!picker.querySelector("b"),
        a.top === b.top && a.left === c.left && b.left === d.left && c.top === d.top && a.right < b.left && a.bottom < c.top,
        picker.innerText.includes("다른 모니터"), buttons[4].textContent];
    })()`), [false,"true",false,5,true,"true","좌상 · 현재\n내 방송","우상 · 빈 칸으로 이동","dashed",
      "<b>세 번째</b>",false,true,true,"다섯 번째 방송"]);
    for (const width of [150, 220, 260]) {
      await page.setViewportSize({width, height:300});
      assert.deepEqual(await evaluate(`[picker.scrollWidth <= picker.clientWidth,
        getComputedStyle(picker.firstChild).gridTemplateColumns.split(" ").length,
        panelHost.getBoundingClientRect().bottom <= innerHeight]`), [true, width < 190 ? 1 : 2, true], "width " + width);
    }
    await page.mouse.move(80, await evaluate("picker.getBoundingClientRect().bottom - 1"));
    assert.deepEqual(await evaluate('[panelHost.matches(":popover-open"), picker.hidden]'), [true,false]);
    await click("swapTarget", '[data-slot="1"]');
    await exchanged({targetSlot:1, expectedBorderless:true});
    await open();
    await click("swapTarget", '[data-tab-id="44"]');
    await exchanged({targetTabId:44, expectedBorderless:true});
    await open();
    await click("swapTarget", '[data-tab-id="55"]');
    await exchanged({targetTabId:55, expectedBorderless:true});
    console.log("PASS 2x2 swap picker shows current, empty and remote cells, stays open to its bottom and sends explicit targets");

    await player("config", {borderless:true});
    await open();
    assert.equal(await evaluate("picker.hidden"),false);
    await player("config", {borderless:false});
    await closed(false);
    assert.equal(await evaluate("barRoot.activeElement?.dataset.action"),"swapCell");
    await evaluate('pause = "swapTargets"; sent.length = 0');
    await click("swapCell");
    await player("config", {borderless:true});
    await evaluate('reply({...pair,borderless:false}); pause = ""; 0');
    await closed(false);
    assert.equal(await evaluate("barRoot.activeElement?.dataset.action"),"swapCell");
    assert.deepEqual(await evaluate("sent"),[{action:"swapTargets"}]);
    await player("config", {borderless:false});
    await evaluate('list = {...pair,borderless:false}; 0');
    await click("swapCell");
    await exchanged({targetTabId:33, expectedBorderless:false});
    console.log("PASS A10 mode changes cancel an open picker and late lookups, automatic swaps bind to their mode");

    await page.setViewportSize({width:200,height:120});
    await player("config", {borderless:true, fullscreen:true});
    await evaluate('list = {...grid,otherTargets:[]}; 0');
    await page.mouse.move(2,25);
    await open();
    assert.deepEqual(await evaluate(`[picker.hidden,picker.getBoundingClientRect().top >= 0,
      picker.clientHeight > 0 && picker.scrollHeight > picker.clientHeight,
      panelHost.getBoundingClientRect().bottom <= innerHeight]`),[false,true,true,true]);
    await page.mouse.move(80,await evaluate("picker.getBoundingClientRect().bottom - 4"));
    await page.mouse.wheel(0,300);
    await page.waitForTimeout(200);
    assert.equal(await evaluate("picker.scrollTop > 0"),true);
    await click("swapTarget",'[data-tab-id="44"]');
    await exchanged({targetTabId:44, expectedBorderless:true});
    await page.setViewportSize({width:260,height:300});
    await player("config", {borderless:false, fullscreen:false});
    console.log("PASS A13 a 200x120 window exposes scrollable tools and clickable lower swap targets");

    await evaluate('list = pair; sent.length = 0');
    await open();
    assert.equal(await evaluate("sent.length"), 2);
    await exchanged({targetTabId:33});
    await evaluate('list = {ok:true, targets:[grid.targets[0]]}; 0');
    await open();
    await closed(false);
    assert.equal(await evaluate('barRoot.querySelector("[role=status]").textContent'), "교환할 다른 영상 창이 없습니다.");
    await evaluate('list = {ok:true, targets:[{kind:"window", tabId:null}]}; sent.length = 0');
    await click("swapCell");
    assert.deepEqual(await evaluate("sent"), [{action:"swapTargets"}]);
    assert.equal(await evaluate('barRoot.querySelector("[role=status]").textContent'),
      "교환할 창 정보를 확인할 수 없습니다. 다시 시도하세요.");
    await evaluate('list = {ok:true, targets:grid.targets.slice(0,2)}; control("swapCell").focus()');
    await page.keyboard.press("Enter");
    assert.deepEqual(await evaluate('[picker.hidden, sent.at(-1), barRoot.activeElement.dataset.action]'),
      [false,{action:"swapTargets"},"swapCell"]);
    await page.mouse.move(20, 290);
    for (const action of ["reselect", "toggleBgBypass", "swapTarget"]) {
      await page.keyboard.press("Tab");
      assert.equal(await evaluate("barRoot.activeElement?.dataset.action ?? (panelHost.inert ? 'hidden' : 'none')"), action);
    }
    assert.equal(await evaluate("barRoot.activeElement?.dataset.slot"), "1");
    await page.keyboard.press("Space");
    await exchanged({targetSlot:1});
    console.log("PASS single peer swaps immediately, no peer shows notice and a lone empty slot requires keyboard confirmation");

    for (const focus of ["horizontal", "vertical"]) {
      await evaluate(`list = {ok:true, preset:"focus3", focus:"${focus}", targets:[0,2,3].map(i => {
        const {kind,...target} = grid.targets[i];
        return {...target, current:i === 0, empty:false};
      })}; 0`);
      await open();
      assert.deepEqual(await evaluate(`(() => {
        const [a,b,c] = [...picker.querySelectorAll("button")].map(el => el.getBoundingClientRect());
        return [picker.querySelector("button").disabled, a.height > b.height && b.left === c.left,
          a.width > b.width && b.top === c.top];
      })()`), [true, focus === "horizontal", focus === "vertical"]);
      await click("swapCell");
      await closed(false);
      await click("swapCell");
      await click("more");
      assert.deepEqual(await evaluate('[picker.hidden, picker.childNodes.length]'), [true,0]);
      await click("more");
      await click("swapCell");
      await page.mouse.move(20, 290);
      await closed();
    }
    console.log("PASS focus3 orientation, picker toggle, tools collapse and pointer exit release all choices");

    await evaluate('pause = "swapTargets"; sent.length = 0');
    await open();
    await click("swapCell");
    assert.deepEqual(await evaluate("sent"), [{action:"swapTargets"}]);
    await page.mouse.move(20, 290);
    await closed();
    await evaluate('reply(pair); pause = "swapCell"; list = grid; 0');
    await open();
    await click("swapTarget", '[data-tab-id="33"]');
    await click("swapTarget", '[data-tab-id="44"]');
    assert.deepEqual(await evaluate("sent"), [{action:"swapTargets"}, {action:"swapTargets"},
      {action:"swapCell",targetTabId:33,expectedBorderless:true}]);
    await evaluate('reply({ok:false,message:"선택한 창이 닫혔습니다."}); pause = ""; 0');
    await closed(false);
    assert.equal(await evaluate('barRoot.querySelector("[role=status]").textContent'), "선택한 창이 닫혔습니다.");
    await click("swapCell");
    assert.equal(await evaluate("picker.childElementCount > 0"), true);
    await player("stop");
    await closed();
    assert.equal(await evaluate("picker.isConnected"), false);
    console.log("PASS duplicate swaps and late automatic swaps are suppressed, errors surface and stop empties the picker");

    await player("open");
    await barControls(page, evaluate);
    await evaluate('pause = "swapTargets"; 0');
    await open();
    assert.deepEqual(await evaluate("sent"), [{action:"swapTargets"}]);
    await player("stop");
    await player("open", {hideHint:true});
    await evaluate("reply(pair); 0");
    assert.deepEqual(await evaluate("sent"), [{action:"swapTargets"}]);
    assert.equal(await page.locator("body > div[popover]:popover-open").count(), 0);
    console.log("PASS a stale two-window lookup cannot swap or reopen the bar in the next session");
  });
  await fixture("custom.example/choose", base +
    '<section class="video-js"><video width=160 height=90></video></section>' +
    '<aside class="video-js" style="visibility:hidden"><video width=800 height=600></video></aside>',
    async ({page, player, send}) => {
      await player("open");
      await page.locator("article:popover-open").waitFor();
      assert.deepEqual(await send({action:"reselect"}), {ok:true, selected:true, count:2});
      await page.locator("section:popover-open").waitFor();
      await page.locator("article video").evaluate(async el => {
        const canvas = document.createElement("canvas");
        el.muted = true;
        el.srcObject = canvas.captureStream(5);
        canvas.getContext("2d").fillRect(0,0,20,20);
        await el.play();
      });
      assert.deepEqual(await player("reselect"), {ok:true, selected:true, count:2});
      await page.locator("article:popover-open").waitFor();
      await page.locator("main").evaluate(el => el.insertAdjacentHTML("beforeend",
        '<div id="third" class="video-js"><video width=100 height=60></video></div>'));
      for (const selector of ["section", "#third", "article"]) {
        assert.deepEqual(await player("reselect"), {ok:true, selected:true, count:3});
        await page.locator(selector + ":popover-open").waitFor();
      }
      await page.evaluate(() => {
        document.querySelector("article video").srcObject.getTracks().forEach(t=>t.stop());
        for (const el of document.querySelectorAll("video")) el.remove();
      });
      assert.deepEqual(await send({action:"reselect"}), {ok:true, selected:false, count:0});
      console.log("PASS reselect cycles eligible videos, prefers a larger playing video and reports no candidates");
    });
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
  await page.locator("aside").evaluate(el => {
    const frame = document.createElement("iframe");
    frame.srcdoc = "<video width=60 height=30 muted controls></video>";
    el.append(frame);
  });
  const framedClip = page.frameLocator("aside iframe").locator("video[controls]");
  await framedClip.waitFor();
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
  await page.locator("aside").evaluate(el => {
    el.insertAdjacentHTML("beforeend", '<video width=60 height=30 muted></video>');
  });
  for (const name of ["data-content-id", "data-video-id", "video-id", "is-active"]) {
    await page.locator("aside span").evaluate((el, name) => el.setAttribute(name, "chat"), name);
    await page.locator("aside video").evaluate((el, name) => el.setAttribute(name, "emote"), name);
    await page.waitForTimeout(160);
  }
  assert.equal((await read()).scans, before.scans);
  console.log("PASS PL-09 non-player chat video identity changes during navigation trigger zero full scans");
  await page.locator("aside").evaluate(el => {
    el.insertAdjacentHTML("beforeend", '<video width=60 height=30 muted controls></video>');
  });
  const clip = page.locator("aside video[controls]");
  await clip.evaluate(el => {
    el.controls = false;
    el.controls = true;
    el.dispatchEvent(new Event("loadedmetadata"));
  });
  await page.waitForTimeout(160);
  assert.deepEqual(await read(), before);
  for (const name of ["data-content-id", "data-video-id", "video-id"]) {
    await clip.evaluate((el, name) => el.setAttribute(name, "emote"), name);
    await page.waitForTimeout(160);
  }
  assert.equal(await page.locator("#movie_player:popover-open").count(), 1);
  assert.deepEqual(await read(), before);
  console.log("PASS PL-09 native controls on a chat video trigger zero full scans during watch navigation");
  for (const name of ["data-content-id", "data-video-id", "video-id"]) {
    await framedClip.evaluate((el, name) => el.setAttribute(name, "emote"), name);
    await page.waitForTimeout(180);
  }
  assert.equal(await page.locator("#movie_player:popover-open").count(), 1);
  assert.deepEqual(await read(), before);
  console.log("PASS PL-09 same-origin chat iframe video identity changes trigger zero full scans during watch navigation");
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
    const hit = Array.from(root.querySelectorAll("[role=group]:first-of-type button"), button => {
      const r = button.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight &&
        root.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === button;
    });
    const bar = root.querySelector("[role=group]");
    const more = root.querySelector('[data-action="more"]');
    return {hit, text: tile.innerText, active: tile.dataset.active === "true", aria: tile.getAttribute("aria-label"),
      wide: more.clientWidth >= (innerWidth < 260 ? bar.clientWidth - 6 : 24),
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
    for (const width of [260, 259, 250, 195, 190, 189, 133]) {
      await page.setViewportSize({width, height: 260});
      for (const direction of ["rtl", "ltr"]) {
        await page.evaluate(value => { document.documentElement.dir = value; }, direction);
        await page.mouse.move(20, 10);
        const result = await layout();
        assert.deepEqual(result.hit, [true, true, true, true, true]);
        assert.ok(result.wide);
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
    await evaluate(`stampQueries = 0;
      globalThis.walks = 0;
      const walk = document.createTreeWalker;
      document.createTreeWalker = function(...args) { walks++; return walk.apply(this,args); };
      0`);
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
    assert.deepEqual(await evaluate("[stampQueries, walks]"), [0, 20]);
    await evaluate("delete document.createTreeWalker");
    console.log("PASS 400 nested live chat additions inspect only 20 outer branches for copied layout stamps");
    assert.deepEqual(await evaluate(`(async () => {
      const chat = document.querySelector("#chat"), matches = Element.prototype.matches;
      const batch = document.createDocumentFragment();
      for (let i = 0; i < 500; i++) {
        const row = document.createElement("div");
        row.className = "message";
        row.append(document.createElement("span"), document.createElement("img"), document.createElement("span"));
        batch.append(row);
      }
      let calls = 0;
      Element.prototype.matches = function(s) { calls++; return matches.call(this, s); };
      try {
        chat.append(batch);
        await Promise.resolve();
        return [chat.style.contentVisibility, calls, fullScans];
      } finally { Element.prototype.matches = matches; }
    })()`), ["hidden", 0, 0]);
    console.log("PASS 2000 suspended chat elements cost zero selector matches or full scans");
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
    await page.evaluate(createClipURLs);
    await page.locator("#slot").evaluate(async (slot, html) => {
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
      assert.deepEqual(layout, [width, "Esc", "비율 맞춤", "프레임리스 해제", "전체화면 해제", "복구", "⋯", true, true, true]);
    }
    await page.setViewportSize(originalViewport);
    console.log("PASS Esc and five mini bar buttons fit one line from 260px through responsive breakpoints");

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
    await page.mouse.move(20,150);
    await page.mouse.move(20,42);
    assert.equal(await hint.count(),1,"the bar remains available during navigation");
    await page.mouse.move(20,150);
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

    await setBody(article("collect", "gc").replace("<button", '<button aria-controls="release-portal"') +
      '<section><div id="release-portal" role="menu" style="position:fixed;left:120px;top:80px;width:110px;height:50px">' +
      '<button>Quality</button></div></section><aside>chat</aside>');
    // Inspect the instant stop returns, before a task or GC could mask a leak.
    await page.evaluate(() => { document.title = "Cleanup"; });
    const cleanup = evaluate(`(async () => {
      const observers = new Set(), timers = new Set(), frames = new Set(), listeners = [], stores = new Set(), reset = [];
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
        for (const type of [MutationObserver, ResizeObserver, IntersectionObserver]) {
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
        const frame = window.requestAnimationFrame;
        window.requestAnimationFrame = fn => {
          const id = frame(t => { frames.delete(id); fn(t); });
          frames.add(id);
          return id;
        };
        reset.push(() => { window.requestAnimationFrame = frame; });
        trace(window, "cancelAnimationFrame", (_, [id]) => frames.delete(id));
        trace(EventTarget.prototype, "addEventListener", (target, [key, fn]) => listeners.push({target, key, fn}));
        trace(EventTarget.prototype, "removeEventListener", (target, [key, fn]) => {
          const index = listeners.findIndex(v => v.target === target && v.key === key && v.fn === fn);
          if (index >= 0) listeners.splice(index, 1);
        });
        const menuStores = new Set();
        trace(Map.prototype, "set", (store, [key, value]) => {
          if (typeof key === "string" && /^[0-9]+$/.test(key) && (value instanceof Element || value?.props)) stores.add(store);
          if (key?.id === "release-portal" && value?.trigger) menuStores.add(store);
        });
        broadcastPlayer.start(true);
        await new Promise(resolve => { globalThis.markReady = resolve; });
        const popup = document.querySelector("#release-portal");
        const started = observers.size > 0 && listeners.length > 0 && popup.matches(":popover-open");
        const article = document.querySelector("article");
        article.replaceWith(article.cloneNode(true));
        await new Promise(resolve => timeout(resolve, 350));
        broadcastPlayer.stop();
        const stats = () => [observers.size, timers.size, frames.size, listeners.length, stores.size,
          ...[...stores].map(s => s.size), menuStores.size, ...[...menuStores].map(s => s.size), popup.hasAttribute("popover")];
        const afterReplacement = stats();
        broadcastPlayer.start(true);
        const queued = frames.size > 0;
        broadcastPlayer.stop();
        return [started, afterReplacement, queued, stats()];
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
    const released = [0, 0, 0, 0, 2, 0, 0, 1, 0, false];
    assert.deepEqual(await cleanup, [true, released, true, released]);
    assert.equal(await page.locator("aside").getAttribute("style"), null);
    assert.equal(await page.locator("body > div[popover]").count(), 0);
    await devtools.send("HeapProfiler.collectGarbage");
    assert.equal(await evaluate("tileRef.deref() === undefined"), true);
    console.log("PASS stop releases the split button and its closed shadow tree");
    assert.equal(await page.title(), "Cleanup");
    console.log("PASS stop removes a pending mark before returning");
    console.log("PASS stop synchronously releases observers, timers, queued frames, dynamic listeners, both style maps and portal records");
    await toggle();
    assert.equal(await page.locator("aside").evaluate(el => el.style.contentVisibility), "hidden");
    await evaluate('globalThis.refs = [...document.querySelectorAll("article,video,aside,#release-portal")].map(e => new WeakRef(e)); 0');
    await page.evaluate(() => {
      for (const el of document.querySelectorAll("article,video,aside")) {
        for (const name of el.getAttributeNames()) if (name.startsWith("data-broadcast-layout-")) el.removeAttribute(name);
      }
    });
    // The earlier portal is visible again after the stop/start round trip.
    // Esc belongs to that menu. Restore via the shortcut with the menu open
    // so the leak check still covers a live portal whose stamps were removed.
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#release-portal:popover-open").count(), 1);
    await toggle();
    assert.equal(await page.locator("body > div[popover]").count(), 0);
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
                        'class="ytp-fullscreen-button" aria-label="Full screen keyboard shortcut f"',
                        'class="ytp-fullscreen-button" aria-label="전체 화면 단축키 f"',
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
    for (const label of ["전체화면", "전체 화면 모드", "Full screen (f)", "Exit full screen",
      "Full screen keyboard shortcut f", "전체 화면 단축키 f"]) {
      await setBody('<section><video></video><button style="position:absolute;top:80px;left:40px" ' +
        'onclick="this.dataset.clicked=1">Settings</button></section>');
      const button = page.locator("button");
      const setLabel = text => button.evaluate((el, text) => {
        el.setAttribute("aria-label", text);
        delete el.dataset.clicked;
      }, text);
      await setLabel(label);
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

if (require.main === module) run().then(() => {
  console.log("DONE tests/player.cjs");
}).catch(error => { console.error(error); process.exitCode = 1; });
