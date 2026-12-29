(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  platforms.youtube = {
    id: "youtube",
    hosts: ["www.youtube.com", "youtube.com", "m.youtube.com", "www.youtube-nocookie.com"],
    route: /^\/(watch(?:\/|$)|live\/|embed\/|shorts\/|clip\/)/,
    fullscreenButton: ".ytp-fullscreen-button, .fullscreen-icon",
    players: ["#movie_player", ".html5-video-player"],
    controlBars: ".ytp-chrome-bottom, .ytp-chrome-top, .ytp-chrome-controls, .ytp-progress-bar-container, .player-controls-content",
    identityContainer: "ytd-watch-flexy, ytd-watch-grid, ytd-reel-video-renderer, ytm-reel-video-renderer",
    navigationKey(url) {
      return /^\/watch\/?$/.test(url.pathname) ? url.pathname + "?v=" + (url.searchParams.get("v") || "") : url.pathname;
    },
    navigationId(url) {
      return /^\/watch\/?$/.test(url.pathname) ? url.searchParams.get("v")
        : url.pathname.match(/^\/(?:live|shorts|embed)\/([^/]+)/)?.[1];
    },
    matchFrame(url) {
      return ["www.youtube.com", "youtube.com", "m.youtube.com", "www.youtube-nocookie.com", "youtube-nocookie.com"]
        .includes(url.hostname) && (/^\/embed\/[\w-]+\/?$/.test(url.pathname) ||
          (/^\/embed\/?$/.test(url.pathname) && ["list", "playlist", "v"].some(k => url.searchParams.get(k)?.trim())));
    },
    surfaces: [".html5-video-container"],
    isActiveReel(player) {
      return location.pathname.startsWith("/shorts/") &&
        !!player.closest(':is(ytd-reel-video-renderer, ytm-reel-video-renderer)[is-active]:not([is-active="false"])');
    },
    // Embedded, live and mobile layouts can omit the watch ID altogether.
    allowsIdlessPlayer(player) {
      return (/^\/(?:live|embed)\//.test(location.pathname) ||
        (location.hostname === "m.youtube.com" && /^\/watch\/?$/.test(location.pathname))) &&
        player.matches("#movie_player, .html5-video-player") && !player.closest("aside, ytd-reel-video-renderer, ytm-reel-video-renderer");
    },
    contentId(player) {
      const reel = player.closest("ytd-reel-video-renderer, ytm-reel-video-renderer");
      if (reel) return reel.getAttribute("video-id") || reel.getAttribute("data-video-id");
      if (player.id === "movie_player") {
        return player.closest("ytd-watch-flexy[video-id], ytd-watch-grid[video-id]")?.getAttribute("video-id");
      }
    }
  };
})();
