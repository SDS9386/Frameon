(() => {
  const platforms = globalThis.broadcastPlatforms ??= {};
  platforms.custom = {
    hosts: [location.hostname],
    route: /^\//,
    players: [".video-js", ".plyr", ".jwplayer", ".shaka-video-container", ".mejs__container", ".dplayer"],
    fullscreenButton: [
      ".vjs-fullscreen-control", '[data-plyr="fullscreen"]', ".jw-icon-fullscreen",
      ".shaka-fullscreen-button", ".mejs__fullscreen-button", ".dplayer-full-icon",
      'button[aria-label*="fullscreen" i]', 'button[title*="fullscreen" i]',
      '[role="button"][aria-label*="fullscreen" i]', 'button[aria-label*="전체화면"]',
      'button[title*="전체화면"]', 'button[aria-label*="전체 화면"]', 'button[title*="전체 화면"]'
    ].join(","),
    navigationKey(url) {
      const params = new URLSearchParams(url.search);
      for (const key of [...params.keys()]) if (/^(?:t|time|start|utm_.*)$/i.test(key)) params.delete(key);
      params.sort();
      return url.pathname + "?" + params;
    },
    matchFrame() { return false; },
    surfaces: ["video"],
    findPlayer(video) {
      for (let node = video.parentElement; node && node !== video.ownerDocument.body; node = node.parentElement) {
        if (node.querySelectorAll("video").length !== 1) break;
        if (node.querySelector(this.fullscreenButton)) return node;
      }
    }
  };
})();
