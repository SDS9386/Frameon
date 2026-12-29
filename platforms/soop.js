(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  platforms.soop = {
    id: "soop",
    hosts: ["play.sooplive.com", "vod.sooplive.com"],
    route: location.hostname === "vod.sooplive.com" ? /^\/player\/\d+(?:\/|$)/ : /^\/[\w-]+(?:\/\d+)?\/?$/,
    fullscreenButton: "button.btn_fullScreen_mode",
    players: ["#player"],
    controlBars: "#playerControl, #controlLayer, .player_ctrl, .player_control, .ctrl_bar",
    navigationKey(url) { return url.pathname; },
    navigationId(url) {
      const id = url.pathname.match(/^\/(?:player|[\w-]+)\/(\d+)(?:\/|$)/);
      return id ? url.hostname + "/" + id[1] : null;
    },
    matchFrame(url) {
      return (url.hostname === "play.sooplive.com" && /^\/[\w-]+\/\d+(?:\/|$)/.test(url.pathname)) ||
        (url.hostname === "vod.sooplive.com" && /^\/player\/\d+(?:\/|$)/.test(url.pathname));
    },
    surfaces: ["#videoLayer"],
    contentIdFromURL: true,
    contentId(player, media) {
      if (player.id !== "player" || !["livePlayer", "video"].includes(media.id)) return;
      const match = media.ownerDocument.location.pathname.match(/^\/(?:player|[\w-]+)\/(\d+)(?:\/|$)/);
      if (match) return media.ownerDocument.location.hostname + "/" + match[1];
    }
  };
})();
