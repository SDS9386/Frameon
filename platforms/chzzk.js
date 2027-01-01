(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  platforms.chzzk = {
    id: "chzzk",
    hosts: ["chzzk.naver.com"],
    route: /^\/(live|video|clips|embed)\//,
    fullscreenButton: ".pzp-pc-fullscreen-button, .fullscreen-button, .fullscreen_button",
    adLayers: ".pzp-pc__ad, .pzp-pc__ad-layer, .pzp-ad, .pzp-pc__ad-container",
    mainVideo: "video.webplayer-internal-video",
    players: [".pzp", ".pzp-pc", ".chzzk_player", "#live_player_layout", '[class*="player_container"]', '[class*="player_wrap"]'],
    controlBars: ".pzp-pc__bottom, .pzp-pc__top, .pzp-pc__controls, .pzp-pc__control-bar, .pzp-pc__progress",
    navigationKey(url) { return url.pathname; },
    navigationId(url) {
      const vod = url.pathname.match(/^\/video\/(\d+)\/?$/);
      return vod ? "chzzk-vod-" + vod[1] : null;
    },
    matchFrame({hostname, pathname}) {
      return (hostname === "chzzk.naver.com" && /^\/embed\/(?:(?:live|clips?)\/[\w-]+|video\/\d+)\/?$/.test(pathname)) ||
        (hostname === "tv.naver.com" && /^\/embed\/\d+\/?$/.test(pathname));
    },
    surfaces: [".pzp-pc__video", ".webplayer-internal-video"],
    contentIdFromURL: true,
    contentId(player, media, domId) {
      if (domId) return /^\d+$/.test(domId) ? "chzzk-vod-" + domId : domId;
      // CHZZK can rebuild its source at another resolution. Only use the VOD
      // route for the single primary content video, never an ad or a preview.
      const doc = media.ownerDocument;
      const vod = doc.location.pathname.match(/^\/video\/(\d+)\/?$/);
      if (!vod || !player.matches(".pzp-pc--vod") || !media.matches("video.webplayer-internal-video")) return;
      const primary = doc.querySelectorAll(".pzp-pc--vod video.webplayer-internal-video");
      if (primary.length === 1 && primary[0] === media) return "chzzk-vod-" + vod[1];
    }
  };
})();
