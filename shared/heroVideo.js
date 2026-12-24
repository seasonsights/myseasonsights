const directVideoExtensions = new Set([
  "3gp",
  "m4v",
  "mkv",
  "mov",
  "mp4",
  "mpeg",
  "mpg",
  "ogv",
  "ogg",
  "webm",
]);

const platformLabels = {
  youtube: "YouTube",
  vimeo: "Vimeo",
  pinterest: "Pinterest",
  dailymotion: "Dailymotion",
  facebook: "Facebook",
  instagram: "Instagram",
  tiktok: "TikTok",
  direct: "direct video",
};

const supportedPlatformsMessage =
  "Use a YouTube, Vimeo, Pinterest, Dailymotion, Facebook, Instagram Reel, TikTok, or direct video URL.";

function invalid(error, platform = null, sourceUrl = "") {
  return { valid: false, error, platform, sourceUrl };
}

function createEmbedResult(platform, sourceUrl, embedUrl, options = {}) {
  return {
    valid: true,
    platform,
    platformLabel: platformLabels[platform],
    sourceUrl,
    embedUrl,
    isEmbed: true,
    requiresInteraction: options.requiresInteraction === true,
  };
}

function extractYoutubeId(url) {
  if (url.hostname === "youtu.be") return url.pathname.split("/").filter(Boolean)[0] || "";
  const pathMatch = url.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/]+)/);
  return url.searchParams.get("v") || pathMatch?.[1] || "";
}

function getYoutubeResult(url, { autoplay = true, loop = false } = {}) {
  const id = extractYoutubeId(url);
  if (!/^[\w-]{11}$/.test(id)) {
    return invalid("Paste a YouTube video, Shorts, or youtu.be link.", "youtube", url.href);
  }
  const embed = new URL(`https://www.youtube-nocookie.com/embed/${id}`);
  embed.searchParams.set("autoplay", autoplay ? "1" : "0");
  embed.searchParams.set("mute", "1");
  embed.searchParams.set("playsinline", "1");
  embed.searchParams.set("controls", "1");
  if (loop) {
    embed.searchParams.set("loop", "1");
    embed.searchParams.set("playlist", id);
  }
  if (url.searchParams.get("list")) embed.searchParams.set("list", url.searchParams.get("list"));
  return createEmbedResult("youtube", url.href, embed.href);
}

function getVimeoResult(url, { autoplay = true, loop = false } = {}) {
  const id = url.pathname.match(/(?:^|\/)(\d{5,15})(?:\/|$)/)?.[1];
  if (!id) return invalid("Paste a Vimeo video link with a video ID.", "vimeo", url.href);
  const embed = new URL(`https://player.vimeo.com/video/${id}`);
  const privacyHash = url.searchParams.get("h");
  if (privacyHash && /^[A-Za-z0-9]+$/.test(privacyHash)) embed.searchParams.set("h", privacyHash);
  embed.searchParams.set("autoplay", autoplay ? "1" : "0");
  embed.searchParams.set("muted", "1");
  embed.searchParams.set("loop", loop ? "1" : "0");
  embed.searchParams.set("title", "0");
  embed.searchParams.set("byline", "0");
  embed.searchParams.set("portrait", "0");
  return createEmbedResult("vimeo", url.href, embed.href);
}

function getPinterestResult(url) {
  const id = url.hostname === "assets.pinterest.com"
    ? url.searchParams.get("id")
    : url.pathname.match(/\/pin\/(\d+)(?:\/|$)/)?.[1];
  if (!id || !/^\d{5,25}$/.test(id)) {
    return invalid("Use the full pinterest.com/pin/<pin-id> link for a public video Pin.", "pinterest", url.href);
  }
  const embed = new URL("https://assets.pinterest.com/ext/embed.html");
  embed.searchParams.set("id", id);
  return createEmbedResult("pinterest", url.href, embed.href, { requiresInteraction: true });
}

function getDailymotionResult(url, { autoplay = true, loop = false } = {}) {
  const id = url.hostname === "dai.ly"
    ? url.pathname.split("/").filter(Boolean)[0]?.split("_")[0]
    : url.pathname.match(/\/(?:embed\/)?video\/([A-Za-z0-9]+)/)?.[1];
  if (!id || !/^[A-Za-z0-9]{2,20}$/.test(id)) {
    return invalid("Paste a Dailymotion video link, such as dailymotion.com/video/<id>.", "dailymotion", url.href);
  }
  const embed = new URL(`https://www.dailymotion.com/embed/video/${id}`);
  embed.searchParams.set("autoplay", autoplay ? "1" : "0");
  embed.searchParams.set("mute", "1");
  embed.searchParams.set("loop", loop ? "1" : "0");
  embed.searchParams.set("queue-enable", "false");
  return createEmbedResult("dailymotion", url.href, embed.href);
}

function getFacebookResult(url, { autoplay = true } = {}) {
  if (url.pathname === "/plugins/video.php") {
    const embeddedUrl = url.searchParams.get("href");
    if (embeddedUrl) {
      const nested = parseHeroVideoUrl(embeddedUrl, { autoplay });
      if (nested.valid && nested.platform === "facebook") return nested;
    }
  }
  const isShortLink = url.hostname === "fb.watch";
  const isWatchLink = /^\/watch\/?$/.test(url.pathname) && /^\d+$/.test(url.searchParams.get("v") || "");
  const isVideoPath = /\/(?:videos|reel)\/[^/?]+/i.test(url.pathname);
  if (!isShortLink && !isWatchLink && !isVideoPath) {
    return invalid("Paste a public Facebook video, Reel, or fb.watch link.", "facebook", url.href);
  }
  const embed = new URL("https://www.facebook.com/plugins/video.php");
  embed.searchParams.set("href", url.href);
  embed.searchParams.set("show_text", "false");
  embed.searchParams.set("autoplay", autoplay ? "true" : "false");
  embed.searchParams.set("allowfullscreen", "true");
  return createEmbedResult("facebook", url.href, embed.href, { requiresInteraction: true });
}

function getInstagramResult(url) {
  const match = url.pathname.match(/^\/(reel|p|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/i);
  if (!match) {
    return invalid("Paste a public Instagram Reel or post link that allows embedding.", "instagram", url.href);
  }
  const embed = new URL(`https://www.instagram.com/${match[1].toLowerCase()}/${match[2]}/embed/`);
  return createEmbedResult("instagram", url.href, embed.href, { requiresInteraction: true });
}

function getTikTokResult(url, { autoplay = true, loop = false } = {}) {
  const canonicalId = url.pathname.match(/\/@[^/]+\/video\/(\d+)/)?.[1];
  const playerId = url.pathname.match(/^\/player\/v1\/(\d+)/)?.[1];
  const id = canonicalId || playerId;
  if (!id) {
    return invalid(
      "Paste the full TikTok link (tiktok.com/@name/video/<id>); shortened share links cannot be resolved safely.",
      "tiktok",
      url.href,
    );
  }
  const embed = new URL(`https://www.tiktok.com/player/v1/${id}`);
  embed.searchParams.set("autoplay", autoplay ? "1" : "0");
  embed.searchParams.set("controls", "1");
  if (loop) embed.searchParams.set("loop", "1");
  return createEmbedResult("tiktok", url.href, embed.href, { requiresInteraction: true });
}

function parseDirectVideoUrl(value, url = null) {
  const extension = url
    ? url.pathname.split(".").pop()?.toLowerCase()
    : value.split(/[?#]/, 1)[0].split(".").pop()?.toLowerCase();
  if (!directVideoExtensions.has(extension)) return null;
  return {
    valid: true,
    platform: "direct",
    platformLabel: platformLabels.direct,
    sourceUrl: url ? url.href : value,
    embedUrl: null,
    isEmbed: false,
    requiresInteraction: false,
  };
}

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.includes(":")) {
    return true;
  }
  const octets = host.split(".");
  if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/.test(octet) || Number(octet) > 255)) {
    return false;
  }
  const [first, second] = octets.map(Number);
  return first === 0
    || first === 10
    || first === 127
    || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 100 && second >= 64 && second <= 127)
    || first >= 224;
}

export function parseHeroVideoUrl(value, options = {}) {
  if (typeof value !== "string" || !value.trim()) {
    return invalid("Paste a video URL or upload a video file.");
  }
  const rawUrl = value.trim();
  if (rawUrl.length > 2048) return invalid("Video URLs must be 2048 characters or fewer.");

  if (rawUrl.startsWith("/uploads/") && !rawUrl.includes("\\") && !rawUrl.split("/").includes("..")) {
    const directResult = parseDirectVideoUrl(rawUrl);
    return directResult || invalid("Uploaded videos must use a supported browser video file type.", "direct", rawUrl);
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return invalid("Enter a complete HTTPS video URL.");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    return invalid("Video links must use HTTPS and cannot contain embedded credentials.");
  }

  const host = url.hostname.toLowerCase();
  if (isPrivateHost(host)) {
    return invalid("Video URLs must use a public host; local and private network addresses are not allowed.");
  }
  const isHost = (domain) => host === domain || host.endsWith(`.${domain}`);
  if (host === "youtu.be" || isHost("youtube.com") || isHost("youtube-nocookie.com")) {
    return getYoutubeResult(url, options);
  }
  if (isHost("vimeo.com")) return getVimeoResult(url, options);
  if (isHost("pinterest.com")) return getPinterestResult(url);
  if (host === "pin.it") {
    return invalid("Open the Pin and copy its full pinterest.com/pin/<pin-id> URL.", "pinterest", url.href);
  }
  if (host === "assets.pinterest.com") return getPinterestResult(url);
  if (host === "dai.ly" || isHost("dailymotion.com")) return getDailymotionResult(url, options);
  if (host === "fb.watch" || isHost("facebook.com")) return getFacebookResult(url, options);
  if (isHost("instagram.com")) return getInstagramResult(url);
  if (isHost("tiktok.com") || host === "vm.tiktok.com" || host === "vt.tiktok.com") {
    return getTikTokResult(url, options);
  }

  return parseDirectVideoUrl(rawUrl, url) ||
    invalid(`Unsupported video link. ${supportedPlatformsMessage}`, null, url.href);
}

export function getHeroVideoPlatformLabel(platform) {
  return platformLabels[platform] || "video platform";
}

export function normalizeHeroVideoSlide(slide) {
  const result = parseHeroVideoUrl(slide.src, { loop: slide.videoLoop === true });
  if (!result.valid) {
    const error = new Error(result.error);
    error.code = "INVALID_HERO_VIDEO_URL";
    error.status = 400;
    throw error;
  }
  slide.src = result.sourceUrl;
  slide.videoPlatform = result.platform;
  slide.videoEmbedUrl = result.embedUrl || "";
  slide.videoLoop = slide.videoLoop === true;
  return slide;
}
