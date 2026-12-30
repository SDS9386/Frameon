(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  platforms.youtube = {
    id: "youtube",
    hosts: ["www.youtube.com", "youtube.com", "m.youtube.com", "www.youtube-nocookie.com"],
    route: /^\/(watch(?:\/|$)|live\/|embed(?:\/|$)|shorts\/|clip\/)/,
    fullscreenButton: ".ytp-fullscreen-button, .fullscreen-icon",
    players: ["#movie_player", ".html5-video-player"],
    preview: "#inline-preview-player",
    controlBars: ".ytp-chrome-bottom, .ytp-chrome-top, .ytp-chrome-controls, .ytp-progress-bar-container, .player-controls-content",
    identityContainer: "ytd-watch-flexy, ytd-watch-grid, ytd-reel-video-renderer, ytm-reel-video-renderer",
    navigationKey(url) {
      if (/^\/watch\/?$/.test(url.pathname)) return url.pathname + "?v=" + (url.searchParams.get("v") || "");
      if (/^\/embed(?:\/videoseries)?\/?$/.test(url.pathname)) {
        return url.pathname + "?" + ["v", "list", "playlist"].map(name =>
          name + "=" + encodeURIComponent(url.searchParams.get(name) || "")).join("&");
      }
      return url.pathname;
    },
    navigationId(url) {
      return /^\/(?:watch|embed(?:\/videoseries)?)\/?$/.test(url.pathname) ? url.searchParams.get("v")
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
    // A rebuilt desktop player can appear before the new watch ID does.
    allowsIdlessPlayer(player) {
      return /^\/(?:live\/|embed(?:\/|$)|watch\/?$)/.test(player.ownerDocument.location.pathname) &&
        player.matches("#movie_player, .html5-video-player") && !player.closest("aside, ytd-reel-video-renderer, ytm-reel-video-renderer");
    },
    contentId(player, media, domId) {
      if (domId) return domId;
      const reel = player.closest("ytd-reel-video-renderer, ytm-reel-video-renderer");
      if (reel) return reel.getAttribute("video-id") || reel.getAttribute("data-video-id");
      if (player.id === "movie_player") {
        return player.closest("ytd-watch-flexy[video-id], ytd-watch-grid[video-id]")?.getAttribute("video-id");
      }
    }
  };
})();
