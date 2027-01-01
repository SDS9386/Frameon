(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  const videoId = id => id && "video:" + id.replace(/^v(?=\d+$)/i, "");
  const channelId = name => name && "channel:" + name.toLowerCase();
  function navigationId(url) {
    const clip = url.searchParams.get("clip") || url.pathname.match(/^\/[^/]+\/clip\/([^/]+)/)?.[1];
    if (clip) return "clip:" + clip;
    if (url.hostname === "clips.twitch.tv") {
      const slug = url.pathname.match(/^\/(?!embed\/?$)([^/]+)\/?$/)?.[1];
      return slug ? "clip:" + slug : null;
    }
    if (url.hostname === "player.twitch.tv") {
      return channelId(url.searchParams.get("channel")) || videoId(url.searchParams.get("video"));
    }
    return videoId(url.pathname.match(/^\/videos\/(\d+)/)?.[1]) ||
      channelId(url.pathname.match(/^\/([\w-]+)\/?$/)?.[1]);
  }
  platforms.twitch = {
    id: "twitch",
    hosts: ["www.twitch.tv", "twitch.tv", "player.twitch.tv", "clips.twitch.tv"],
    route: /^\//,
    fullscreenButton: "[data-a-target=\"player-fullscreen-button\"]",
    players: ['[data-a-target="video-player"]', ".video-player", ".video-player__container"],
    adLayers: '[data-a-target="video-ad-label"], .ad-banner',
    controlBars: '.player-controls, [data-a-target="player-controls"], [data-a-target="player-overlay-click-handler"], [data-test-selector="player-controls"]',
    navigationKey(url) {
      const fields = url.hostname === "player.twitch.tv" ? (url.searchParams.get("channel")
        ? ["channel", "clip"] : ["video", "collection", "clip"])
        : url.hostname === "clips.twitch.tv" && url.pathname.startsWith("/embed") ? ["clip"] : [];
      return url.pathname + fields.map(name => "&" + name + "=" + encodeURIComponent(url.searchParams.get(name) || "")).join("");
    },
    navigationId,
    discoveryAttributes: ["data-a-target"],
    identityAttributes: ["data-channel", "data-clip-id"],
    contentId(player, media, domId) {
      const attr = name => media.getAttribute(name) || player.getAttribute(name);
      const clip = attr("data-clip-id");
      if (clip) return "clip:" + clip;
      const channel = attr("data-channel");
      if (channel && (!domId || (media.ownerDocument.location.hostname === "player.twitch.tv" &&
          new URLSearchParams(media.ownerDocument.location.search).get("channel")))) return channelId(channel);
      if (!domId || /^(video|clip|channel):/.test(domId)) return domId;
      // Numeric VOD IDs can also appear under a live channel. Unqualified
      // slugs belong to the embedded player's current content type.
      if (/^v?\d+$/i.test(domId)) return videoId(domId);
      const route = navigationId(new URL(media.ownerDocument.URL));
      if (route?.startsWith("clip:")) return "clip:" + domId;
      return route?.startsWith("channel:") ? channelId(domId) : videoId(domId);
    },
    allowsIdlessPlayer(player) {
      return !player.closest("aside, nav, [role=complementary]");
    },
    comparableIds(a, b) {
      return a.split(":", 1)[0] === b.split(":", 1)[0];
    },
    matchFrame({hostname, pathname, searchParams}) {
      const slug = /^[_-]*[a-zA-Z0-9][\w-]*$/;
      if (hostname === "clips.twitch.tv" && /^\/embed\/?$/.test(pathname)) {
        return searchParams.getAll("clip").length === 1 && slug.test(searchParams.get("clip"));
      }
      if (hostname !== "player.twitch.tv" || pathname !== "/") return false;
      // A collection may start at a particular video. A live channel stands alone.
      const formats = {channel: /^_*[a-zA-Z0-9]\w*$/, video: /^v?\d+$/, collection: slug};
      const ids = Object.keys(formats).filter(name => searchParams.has(name));
      const validTarget = ids.length === 1 || (ids.length === 2 && !searchParams.has("channel"));
      return validTarget && ids.every(id => searchParams.getAll(id).length === 1 && formats[id].test(searchParams.get(id)));
    },
    surfaces: [".video-player__container", ".video-ref", '[data-a-target="video-ref"]']
  };
})();
