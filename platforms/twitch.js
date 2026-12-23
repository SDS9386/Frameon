(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  platforms.twitch = {
    id: "twitch",
    hosts: ["www.twitch.tv", "twitch.tv", "player.twitch.tv", "clips.twitch.tv"],
    route: /^\//,
    fullscreenButton: "[data-a-target=\"player-fullscreen-button\"]",
    players: ['[data-a-target="video-player"]', ".video-player", ".video-player__container"],
    navigationKey(url) {
      const fields = url.hostname === "player.twitch.tv" ? ["channel", "video", "clip"]
        : url.hostname === "clips.twitch.tv" && url.pathname.startsWith("/embed") ? ["clip"] : [];
      return url.pathname + fields.map(name => "&" + name + "=" + encodeURIComponent(url.searchParams.get(name) || "")).join("");
    },
    navigationId(url) {
      if (url.hostname === "player.twitch.tv" || url.hostname === "clips.twitch.tv") {
        return url.searchParams.get("clip") || url.searchParams.get("video") || url.searchParams.get("channel");
      }
      return url.pathname.match(/^\/videos\/(\d+)/)?.[1];
    },
    matchFrame(url) {
      return (url.hostname === "player.twitch.tv" && url.pathname === "/") ||
        (url.hostname === "clips.twitch.tv" && /^\/embed\/?$/.test(url.pathname));
    },
    surfaces: [".video-player__container", ".video-ref", '[data-a-target="video-ref"]']
  };
})();
