(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  const livePath = /^\/[\w-]+(?:\/\d+)?(?:\/embed)?\/?$/;
  const vodPath = /^\/player\/\d+(?:\/|$)/;
  platforms.soop = {
    id: "soop",
    hosts: ["play.sooplive.com", "vod.sooplive.com"],
    route: location.hostname === "vod.sooplive.com" ? vodPath : livePath,
    fullscreenButton: "button.btn_fullScreen_mode",
    players: ["#player"],
    adLayers: "#adLayer, #adPlayer, .ad_area",
    mainVideo: "video#livePlayer, video#video",
    controlBars: "#playerControl, #controlLayer, .player_ctrl, .player_control, .ctrl_bar",
    navigationKey(url) { return url.pathname; },
    navigationId(url) {
      const id = url.pathname.match(/^\/(?:player|[\w-]+)\/(\d+)(?:\/|$)/);
      return id ? url.hostname + "/" + id[1] : null;
    },
    matchFrame({hostname, pathname}) {
      if (hostname.endsWith(".co.kr") && !/\/embed\/?$/.test(pathname)) return false;
      if (hostname === "play.sooplive.com" || hostname === "play.sooplive.co.kr") {
        return livePath.test(pathname) && /^\/[_-]*[a-zA-Z0-9]/.test(pathname) &&
          !/^\/(?:login|logout|signup|auth|settings|search|help|chat|ads?|comments?|embed|player)(?:\/|$)/i.test(pathname);
      }
      return (hostname === "vod.sooplive.com" || hostname === "vod.sooplive.co.kr") &&
        /^\/player\/\d+(?:\/embed)?\/?$/.test(pathname);
    },
    surfaces: ["#videoLayer"],
    contentIdFromURL: true,
    contentId(player, media, domId) {
      if (domId) return /^\d+$/.test(domId) ? media.ownerDocument.location.hostname + "/" + domId : domId;
      if (player.id !== "player" || !["livePlayer", "video"].includes(media.id)) return;
      const match = media.ownerDocument.location.pathname.match(/^\/(?:player|[\w-]+)\/(\d+)(?:\/|$)/);
      if (match) return media.ownerDocument.location.hostname + "/" + match[1];
    }
  };
})();
