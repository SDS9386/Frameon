(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  const videoRoute = /^\/(watch(?:\/|$)|live\/|embed(?:\/|$)|shorts\/|clip\/)/;
  function channelLive(path) {
    if (!path.endsWith("/live") && !path.endsWith("/live/")) return false;
    // Decode international names only after checking the raw path separators.
    if (!/^\/(?:@|channel\/UC|user\/|c\/)[^/]+\/live\/?$/.test(path)) return false;
    try {
      return /^\/(?:channel\/UC[\w-]+|(?:@|user\/|c\/)[\p{L}\p{N}][\p{L}\p{N}\p{M}_.-]*)\/live\/?$/u
        .test(decodeURIComponent(path));
    } catch { return false; }
  }
  platforms.youtube = {
    id: "youtube",
    hosts: ["www.youtube.com", "youtube.com", "m.youtube.com", "www.youtube-nocookie.com"],
    route: {test: path => videoRoute.test(path) || channelLive(path)},
    channelLive,
    fullscreenButton: ".ytp-fullscreen-button, .fullscreen-icon",
    players: ["#movie_player", ".html5-video-player"],
    adState: ".ad-showing, .ad-interrupting",
    adLayers: ".ytp-ad-module, .ytp-ad-player-overlay, .ytp-ad-skip-button-container",
    mainVideo: "video.html5-main-video",
    preview: "#inline-preview-player",
    controlBars: ".ytp-chrome-bottom, .ytp-chrome-top, .ytp-chrome-controls, .ytp-progress-bar-container, .player-controls-content",
    identityContainer: "ytd-watch-flexy, ytd-watch-grid, ytd-reel-video-renderer, ytm-reel-video-renderer",
    navigationKey(url) {
      if (channelLive(url.pathname)) return url.pathname.replace(/\/$/, "");
      if (/^\/watch\/?$/.test(url.pathname)) return url.pathname + "?v=" + (url.searchParams.get("v") || "");
      if (/^\/embed(?:\/videoseries)?\/?$/.test(url.pathname)) {
        return url.pathname + "?" + ["v", "list", "playlist"].map(name =>
          name + "=" + encodeURIComponent(url.searchParams.get(name) || "")).join("&");
      }
      return url.pathname;
    },
    navigationId(url) {
      // A channel can go live repeatedly. Its handle is not a broadcast ID.
      if (channelLive(url.pathname)) return null;
      return /^\/(?:watch|embed(?:\/videoseries)?)\/?$/.test(url.pathname) ? url.searchParams.get("v")
        : url.pathname.match(/^\/(?:live|shorts|embed)\/([^/]+)/)?.[1];
    },
    matchFrame({hostname, pathname, searchParams}) {
      if (!["www.youtube.com", "youtube.com", "m.youtube.com", "www.youtube-nocookie.com", "youtube-nocookie.com"]
        .includes(hostname)) return false;
      const slug = /^[_-]*[a-zA-Z0-9][\w-]*$/;
      if (/^\/embed(?:\/videoseries)?\/?$/.test(pathname)) {
        const ids = ["list", "playlist", "v"].filter(name => searchParams.has(name));
        return ids.length === 1 && searchParams.getAll(ids[0]).length === 1 &&
          (ids[0] === "playlist" ? /^[\w-]+(?:,[\w-]+)*$/ : slug).test(searchParams.get(ids[0]));
      }
      if (/^\/embed\/live_stream\/?$/.test(pathname)) {
        return searchParams.getAll("channel").length === 1 && slug.test(searchParams.get("channel"));
      }
      const id = pathname.match(/^\/embed\/([^/]+)\/?$/)?.[1];
      return !!id && slug.test(id) && !/^(?:chat|live_chat(?:_replay)?|ads?|comments?|videoseries|live_stream)$/i.test(id);
    },
    surfaces: [".html5-video-container"],
    isActiveReel(player) {
      return location.pathname.startsWith("/shorts/") &&
        !!player.closest(':is(ytd-reel-video-renderer, ytm-reel-video-renderer)[is-active]:not([is-active="false"])');
    },
    // A rebuilt desktop player can appear before the new watch ID does.
    allowsIdlessPlayer(player) {
      const path = player.ownerDocument.location.pathname;
      return (channelLive(path) || /^\/(?:live\/|embed(?:\/|$)|watch\/?$)/.test(path)) &&
        player.matches("#movie_player, .html5-video-player") &&
        !player.closest("aside, #inline-preview-player, ytd-video-preview, ytd-reel-video-renderer, ytm-reel-video-renderer");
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
