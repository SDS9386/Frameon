(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  const controls = [
    ".vjs-fullscreen-control", '[data-plyr="fullscreen"]', ".jw-icon-fullscreen",
    ".shaka-fullscreen-button", ".mejs__fullscreen-button", ".dplayer-full-icon",
    ".art-control-fullscreen", ".fp-fullscreen", "media-fullscreen-button",
    ".xgplayer-fullscreen", ".op-fullscreen-button", ".fluid_control_fullscreen",
    ".bmpui-ui-fullscreentogglebutton", ".bpx-player-ctrl-full"
  ];
  function contentParams(search) {
    const params = new URLSearchParams(search);
    for (const key of [...params.keys()]) {
      if (/^(?:t|time|start|quality|autoplay|muted?|volume|lang|language|theme|chat|controls|utm_.*)$/i.test(key)) params.delete(key);
    }
    params.sort();
    return params.toString();
  }
  // Read all occurrences. A blank or conflicting second ID must not be hidden
  // by URLSearchParams.get(). Playback options (including repeated parent) are independent.
  function singleId(params, formats) {
    let found = false;
    for (const [key, format] of Object.entries(formats)) {
      const values = params.getAll(key);
      if (!values.length) continue;
      if (found || values.length !== 1 || !format.test(values[0])) return false;
      found = true;
    }
    return found;
  }
  const slug = /^[_-]*[a-zA-Z0-9][\w-]*$/;
  const numeric = /^\d+$/;
  const brightcoveId = /^(?:\d+|ref:[\w.-]+)$/;
  const reservedRoute = /^\/(?:login|logout|signup|auth|settings|search|help|chat|ads?|comments?|embed|player)(?:\/|$)/i;
  const koreanSoop = ["play.sooplive.co.kr", "vod.sooplive.co.kr"].includes(location.hostname);
  const soopBars = "#playerControl, #controlLayer, .player_ctrl, .player_control, .ctrl_bar";
  const soopShell = "#player:has(video)";
  if (koreanSoop) controls.push(soopShell + " button.btn_fullScreen_mode");
  // These providers take exactly one ID in the path. Never accept a second
  // target through a query parameter, even if it repeats the path ID.
  const embeds = new Map([
    ["fast.wistia.net", /^\/embed\/iframe\/[a-z0-9]{10}\/?$/],
    ["fast.wistia.com", /^\/embed\/iframe\/[a-z0-9]{10}\/?$/],
    ["play.vidyard.com", /^\/[a-zA-Z0-9]{22}\.html$/],
    ["www.loom.com", /^\/embed\/[a-fA-F0-9]{32}\/?$/],
    ["play.gumlet.io", /^\/embed\/[a-fA-F0-9]{24}\/?$/]
  ]);
  const targetParam = /^(?:id|uuid|v|channel|list|(?:w?video|media|hashed|asset|playlist|player|embed|wistia|clip)(?:[_-]?(?:hashed[_-]?)?(?:id|uuid))?)$/i;
  platforms.custom = {
    id: "custom",
    hosts: [location.hostname],
    route: /^\//,
    adState: ".video-js:is(.vjs-ad-playing,.vjs-ad-loading), .jwplayer.jw-flag-ads",
    adLayers: ".vjs-ima3-ad-container, .ima-ad-container, .jw-ads, .jw-ad-container",
    mainVideo: "video.vjs-tech, video.jw-video",
    vime: {player: "vm-player", provider: "vm-video", ui: "vm-default-ui", fullscreen: "vm-fullscreen-control"},
    embeds,
    players: [".video-js", ".plyr", ".jwplayer", ".shaka-video-container", ".mejs__container", ".dplayer",
      "video-skin", ".art-video-player", ".flowplayer", ".xgplayer", ".ovenplayer", ".fluid_video_wrapper",
      ".bitmovinplayer-container", ".bpx-player-container",
      ...(koreanSoop ? [soopShell + ":has(" + soopBars + ", button.btn_fullScreen_mode)"] : [])],
    fullscreenButton: controls.join(","),
    controlBars: ".vjs-control-bar, .plyr__controls, .jw-controlbar, .shaka-controls-button-panel, .mejs__controls, " +
      '.dplayer-controller, media-controls, .media-controls, [part~="media-controls"], .art-controls, .fp-controls, ' +
      ".xgplayer-controls, .op-controls-container, .op-controls, .fluid_controls_container, " +
      ".bmpui-ui-controlbar, .bpx-player-control-wrap" +
      (koreanSoop ? ", " + soopShell + " :is(" + soopBars + ")" : ""),
    controlDecorations: ".playlist-holder:not(:has(*)), .fluid_controls_container .fluid_controls_ad_markers_holder",
    identityAttributes: ["data-channel"],
    discoveryAttributes: ["data-plyr", "data-action"],
    navigationKey(url) {
      // Hash routers navigate without changing the outer pathname. Ordinary
      // anchors, time and quality changes still belong to the selected video.
      const route = url.hash.match(/^#!?(\/[^?#]*)(?:\?([^#]*))?/);
      return url.pathname + "?" + contentParams(url.search) +
        (route ? "#" + route[1] + "?" + contentParams(route[2]) : "");
    },
    matchFrame({protocol, hostname, port, username, password, pathname, searchParams}) {
      if (protocol !== "https:" || port || username || password) return false;
      const pattern = embeds.get(hostname);
      if (pattern) return pattern.test(pathname) && ![...searchParams.keys()].some(k => targetParam.test(k));
      switch (hostname) {
        case "www.youtube.com": case "youtube.com": case "m.youtube.com":
        case "www.youtube-nocookie.com": case "youtube-nocookie.com": {
          if (/^\/embed(?:\/videoseries)?\/?$/.test(pathname)) {
            return singleId(searchParams, {list: slug, playlist: /^[\w-]+(?:,[\w-]+)*$/, v: slug});
          }
          if (/^\/embed\/live_stream\/?$/.test(pathname)) return singleId(searchParams, {channel: slug});
          const id = pathname.match(/^\/embed\/([^/]+)\/?$/)?.[1];
          return !!id && slug.test(id) && !/^(?:chat|live_chat(?:_replay)?|ads?|comments?|videoseries|live_stream)$/i.test(id);
        }
        case "chzzk.naver.com":
          return /^\/embed\/(?:(?:live|clips?)\/[\w-]+|video\/\d+)\/?$/.test(pathname);
        case "tv.naver.com": return /^\/embed\/\d+\/?$/.test(pathname);
        case "player.twitch.tv": {
          if (pathname !== "/") return false;
          // A collection may start at a particular video. A live channel stands alone.
          const formats = {channel: /^_*[a-zA-Z0-9]\w*$/, video: /^v?\d+$/, collection: slug};
          const ids = Object.keys(formats).filter(name => searchParams.has(name));
          const validTarget = ids.length === 1 || (ids.length === 2 && !searchParams.has("channel"));
          return validTarget && ids.every(id => searchParams.getAll(id).length === 1 && formats[id].test(searchParams.get(id)));
        }
        case "clips.twitch.tv":
          return /^\/embed\/?$/.test(pathname) && singleId(searchParams, {clip: slug});
        case "play.sooplive.com": case "play.sooplive.co.kr":
          return !reservedRoute.test(pathname) && /^\/[_-]*[a-zA-Z0-9][\w-]*(?:\/\d+)?(?:\/embed)?\/?$/.test(pathname) &&
            (hostname === "play.sooplive.com" || /\/embed\/?$/.test(pathname));
        case "vod.sooplive.com": case "vod.sooplive.co.kr":
          return /^\/player\/\d+(?:\/embed)?\/?$/.test(pathname) &&
            (hostname === "vod.sooplive.com" || /\/embed\/?$/.test(pathname));
        case "player.kick.com":
          return !reservedRoute.test(pathname) && /^\/[a-zA-Z0-9][\w-]*\/?$/.test(pathname);
        case "rumble.com": return /^\/embed\/v[a-zA-Z0-9]+\/?$/.test(pathname);
        case "player.bilibili.com":
          return pathname === "/player.html" &&
            singleId(searchParams, {aid: numeric, bvid: /^BV[a-zA-Z0-9]{10}$/, episodeId: numeric});
        case "www.bilibili.com":
          return pathname === "/blackboard/live/live-activity-player.html" && singleId(searchParams, {cid: numeric});
        case "embed.nicovideo.jp": return /^\/watch\/(?:sm|so|nm)\d+\/?$/.test(pathname);
        case "player.vimeo.com": return /^\/video\/\d+\/?$/.test(pathname);
        case "vimeo.com": return /^\/event\/\d+\/embed\/?$/.test(pathname);
        case "iframe.cloudflarestream.com": return /^\/[a-f0-9]{32}\/?$/i.test(pathname);
        case "iframe.mediadelivery.net": case "player.mediadelivery.net":
          return /^\/(?:embed|play)\/\d+\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\/?$/i.test(pathname);
        case "streamable.com": return /^\/e\/[a-zA-Z0-9]+\/?$/.test(pathname);
        case "odysee.com": {
          const name = pathname.match(/^\/\$\/embed\/([^/]+)\/[a-fA-F\d]{40}\/?$/)?.[1];
          if (!name) return false;
          try { return /^[\p{L}\p{M}\p{N}_.-]+$/u.test(decodeURIComponent(name)); } catch { return false; }
        }
        case "player.mux.com": return /^\/[a-zA-Z0-9]{10,}\/?$/.test(pathname);
        case "content.jwplatform.com": return /^\/players\/[a-zA-Z0-9]+-[a-zA-Z0-9]+\.html$/.test(pathname);
        case "players.brightcove.net":
          return /^\/\d+\/[\w-]+\/index\.html$/.test(pathname) &&
            singleId(searchParams, {videoId: brightcoveId, playlistId: brightcoveId});
        case "cdnapisec.kaltura.com":
          return /^\/p\/\d+(?:\/sp\/\d+)?\/(?:embedPlaykitJs|embedIframeJs)\/uiconf_id\/\d+(?:\/partner_id\/\d+)?\/?$/.test(pathname) &&
            singleId(searchParams, {iframeembed: /^true$/}) && singleId(searchParams, {entry_id: slug});
        case "geo.dailymotion.com":
          return /^\/player\/[\w-]+\.html$/.test(pathname) && singleId(searchParams, {video: slug, playlist: slug});
        case "tv.kakao.com": case "play-tv.kakao.com":
          return /^\/embed\/player\/(?:cliplink|livelink)\/\d+\/?$/.test(pathname);
        default:
          return /^customer-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflarestream\.com$/.test(hostname) &&
            /^\/[a-f0-9]{32}\/iframe\/?$/i.test(pathname);
      }
    },
    // Shared composed-tree discovery also covers controls rendered in nested slots.
    surfaces: ["video"]
  };
})();
