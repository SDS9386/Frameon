(() => {
  const platforms = globalThis.broadcastPlatforms ??= {};
  platforms.soop = {
    hosts: ["play.sooplive.com", "vod.sooplive.com"],
    route: location.hostname === "vod.sooplive.com" ? /^\/player\/\d+(?:\/|$)/ : /^\/[\w-]+(?:\/\d+)?\/?$/,
    fullscreenButton: "button.btn_fullScreen_mode",
    players: ["#player"],
    navigationKey(url) { return url.pathname; },
    navigationId(url) {
      const id = url.pathname.match(/^\/(?:player|[\w-]+)\/(\d+)\/?$/);
      return id ? url.hostname + "/" + id[1] : null;
    },
    matchFrame(url) {
      return url.hostname === "play.sooplive.com" || (url.hostname === "vod.sooplive.com" && url.pathname.startsWith("/player/"));
    },
    surfaces: ["#videoLayer"],
    contentId(player, media) {
      if (player.id !== "player" || !["livePlayer", "video"].includes(media.id)) return;
      const match = media.ownerDocument.location.pathname.match(/^\/(?:player|[\w-]+)\/(\d+)\/?$/);
      if (match) return media.ownerDocument.location.hostname + "/" + match[1];
    }
  };
})();
