(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  const controls = [
    ".vjs-fullscreen-control", '[data-plyr="fullscreen"]', ".jw-icon-fullscreen",
    ".shaka-fullscreen-button", ".mejs__fullscreen-button", ".dplayer-full-icon"
  ];
  platforms.custom = {
    id: "custom",
    hosts: [location.hostname],
    route: /^\//,
    players: [".video-js", ".plyr", ".jwplayer", ".shaka-video-container", ".mejs__container", ".dplayer"],
    fullscreenButton: controls.join(","),
    controlBars: ".vjs-control-bar, .plyr__controls, .jw-controlbar, .shaka-controls-button-panel, .mejs__controls, .dplayer-controller",
    discoveryAttributes: ["data-plyr", "data-action"],
    navigationKey(url) {
      const params = new URLSearchParams(url.search);
      for (const key of [...params.keys()]) if (/^(?:t|time|start|utm_.*)$/i.test(key)) params.delete(key);
      params.sort();
      return url.pathname + "?" + params;
    },
    matchFrame({hostname, pathname}) {
      switch (hostname) {
        case "www.youtube.com": case "youtube.com": case "m.youtube.com":
        case "www.youtube-nocookie.com": case "youtube-nocookie.com":
          return /^\/embed\/[\w-]+\/?$/.test(pathname);
        case "chzzk.naver.com": case "tv.naver.com":
          return /^\/embed\/(?:[\w-]+\/)*[\w-]+\/?$/.test(pathname);
        case "player.twitch.tv": return pathname === "/";
        case "clips.twitch.tv": return /^\/embed\/?$/.test(pathname);
        case "play.sooplive.com": return /^\/[\w-]+\/\d+\/?$/.test(pathname);
        case "vod.sooplive.com": return /^\/player\/\d+\/?$/.test(pathname);
        case "player.vimeo.com": return /^\/video\/\d+\/?$/.test(pathname);
        default: return false;
      }
    },
    // Shared composed-tree discovery also covers controls rendered in nested slots.
    surfaces: ["video"]
  };
})();
