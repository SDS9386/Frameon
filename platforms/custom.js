(() => {
  if (globalThis.broadcastPlayer) return;
  const platforms = globalThis.broadcastPlatforms ??= {};
  const landmarks = "header, nav, aside, footer";
  const controls = [
    ".vjs-fullscreen-control", '[data-plyr="fullscreen"]', ".jw-icon-fullscreen",
    ".shaka-fullscreen-button", ".mejs__fullscreen-button", ".dplayer-full-icon"
  ];
  // A loose label can identify a player without authorizing click interception.
  const playerHint = [...controls, ...["fullscreen", "full screen", "전체화면", "전체 화면"].map(label =>
    ':is(button,[role="button"]):is([aria-label*="' + label + '" i],[title*="' + label + '" i])')].join(",");
  platforms.custom = {
    id: "custom",
    hosts: [location.hostname],
    route: /^\//,
    players: [".video-js", ".plyr", ".jwplayer", ".shaka-video-container", ".mejs__container", ".dplayer"],
    fullscreenButton: controls.join(","),
    playerHint,
    discoveryAttributes: ["aria-label", "title", "role", "data-plyr"],
    navigationKey(url) {
      const params = new URLSearchParams(url.search);
      for (const key of [...params.keys()]) if (/^(?:t|time|start|utm_.*)$/i.test(key)) params.delete(key);
      params.sort();
      return url.pathname + "?" + params;
    },
    matchFrame({hostname, pathname}) {
      switch (hostname) {
        case "www.youtube.com": case "youtube.com": case "m.youtube.com":
        case "www.youtube-nocookie.com": case "youtube-nocookie.com":
          return /^\/embed\/[\w-]+\/?$/.test(pathname);
        case "chzzk.naver.com": case "tv.naver.com":
          return /^\/embed\/(?:[\w-]+\/)*[\w-]+\/?$/.test(pathname);
        case "player.twitch.tv": return pathname === "/";
        case "clips.twitch.tv": return /^\/embed\/?$/.test(pathname);
        case "play.sooplive.com": return /^\/[\w-]+\/\d+\/?$/.test(pathname);
        case "vod.sooplive.com": return /^\/player\/\d+\/?$/.test(pathname);
        case "player.vimeo.com": return /^\/video\/\d+\/?$/.test(pathname);
        default: return false;
      }
    },
    surfaces: ["video"],
    findPlayer(video) {
      const doc = video.ownerDocument;
      for (let node = video.assignedSlot || video.parentNode; node && node !== doc.body && node !== doc.documentElement;
           node = node.assignedSlot || node.parentNode || node.host) {
        const root = node.getRootNode();
        // A slotted video belongs to the host's light DOM. Look for its
        // controls in the shadow tree and promote the host, never the slot.
        if (root.host && node !== root && !node.contains(video)) continue;
        const player = node === root ? root.host : node;
        if (!player || player === doc.body || player.closest(landmarks) || node.querySelector(landmarks)) break;
        if (player.matches("#app, #root, #__next") && node.querySelector("main")) break;
        const videos = node.querySelectorAll("video");
        if (videos.length > 1 || (videos.length && videos[0] !== video)) break;
        if (node === root && player.querySelectorAll("video").length > 1) break;
        if (node.querySelector(playerHint)) return player;
      }
    }
  };
})();
