(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  const controls = [
    ".vjs-fullscreen-control", '[data-plyr="fullscreen"]', ".jw-icon-fullscreen",
    ".shaka-fullscreen-button", ".mejs__fullscreen-button", ".dplayer-full-icon",
    ".art-control-fullscreen", ".fp-fullscreen", "media-fullscreen-button"
  ];
  function contentParams(search) {
    const params = new URLSearchParams(search);
    for (const key of [...params.keys()]) if (/^(?:t|time|start|quality|utm_.*)$/i.test(key)) params.delete(key);
    params.sort();
    return params.toString();
  }
  platforms.custom = {
    id: "custom",
    hosts: [location.hostname],
    route: /^\//,
    players: [".video-js", ".plyr", ".jwplayer", ".shaka-video-container", ".mejs__container", ".dplayer",
      "video-skin", ".art-video-player", ".flowplayer"],
    fullscreenButton: controls.join(","),
    controlBars: ".vjs-control-bar, .plyr__controls, .jw-controlbar, .shaka-controls-button-panel, .mejs__controls, " +
      '.dplayer-controller, media-controls, .media-controls, [part~="media-controls"], .art-controls, .fp-controls',
    discoveryAttributes: ["data-plyr", "data-action"],
    navigationKey(url) {
      // Hash routers navigate without changing the outer pathname. Ordinary
      // anchors, time and quality changes still belong to the selected video.
      const route = url.hash.match(/^#!?(\/[^?#]*)(?:\?([^#]*))?/);
      return url.pathname + "?" + contentParams(url.search) +
        (route ? "#" + route[1] + "?" + contentParams(route[2]) : "");
    },
    matchFrame({hostname, pathname, searchParams}) {
      switch (hostname) {
        case "www.youtube.com": case "youtube.com": case "m.youtube.com":
        case "www.youtube-nocookie.com": case "youtube-nocookie.com":
          return /^\/embed\/[\w-]+\/?$/.test(pathname) ||
            (/^\/embed\/?$/.test(pathname) && ["list", "playlist", "v"].some(k => searchParams.get(k)?.trim()));
        case "chzzk.naver.com": case "tv.naver.com":
          return /^\/embed\/(?:[\w-]+\/)*[\w-]+\/?$/.test(pathname);
        case "player.twitch.tv": return pathname === "/";
        case "clips.twitch.tv": return /^\/embed\/?$/.test(pathname);
        case "play.sooplive.com": return /^\/[\w-]+(?:\/\d+)?(?:\/embed)?\/?$/.test(pathname);
        case "vod.sooplive.com": return /^\/player\/\d+(?:\/embed)?\/?$/.test(pathname);
        case "player.vimeo.com": return /^\/video\/\d+\/?$/.test(pathname);
        case "geo.dailymotion.com":
          return /^\/player\/[\w-]+\.html$/.test(pathname) && !!searchParams.get("video")?.trim();
        case "tv.kakao.com": return /^\/embed\/player\/cliplink\/\d+\/?$/.test(pathname);
        default: return false;
      }
    },
    // Shared composed-tree discovery also covers controls rendered in nested slots.
    surfaces: ["video"]
  };
})();
