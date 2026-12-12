(() => {
  const platforms = globalThis.broadcastPlatforms ??= {};
  platforms.youtube = {
    hosts: ["www.youtube.com", "youtube.com", "m.youtube.com", "www.youtube-nocookie.com"],
    route: /^\/(watch(?:\/|$)|live\/|embed\/|shorts\/)/,
    fullscreenButton: ".ytp-fullscreen-button",
    players: ["#movie_player", ".html5-video-player"],
    navigationKey(url) {
      return /^\/watch\/?$/.test(url.pathname) ? url.pathname + "?v=" + (url.searchParams.get("v") || "") : url.pathname;
    },
    navigationId(url) {
      return /^\/watch\/?$/.test(url.pathname) ? url.searchParams.get("v")
        : url.pathname.match(/^\/(?:live|shorts|embed)\/([^/]+)/)?.[1];
    },
    matchFrame(url) {
      return ["www.youtube.com", "youtube.com", "m.youtube.com", "www.youtube-nocookie.com", "youtube-nocookie.com"]
        .includes(url.hostname) && url.pathname.startsWith("/embed/");
    },
    surfaces: [".html5-video-container"],
    isActiveReel(player) {
      return location.pathname.startsWith("/shorts/") &&
        !!player.closest('ytd-reel-video-renderer[is-active]:not([is-active="false"])');
    },
    contentId(player) {
      const reel = player.closest("ytd-reel-video-renderer");
      if (reel) return reel.getAttribute("video-id") || reel.getAttribute("data-video-id");
      if (player.id === "movie_player") return player.closest("ytd-watch-flexy[video-id]")?.getAttribute("video-id");
    }
  };
})();
