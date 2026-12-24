import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeHeroVideoSlide, parseHeroVideoUrl } from "./heroVideo.js";

test("generates official embed URLs for supported video platforms", () => {
  const examples = [
    ["https://youtu.be/dQw4w9WgXcQ", "youtube", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"],
    ["https://vimeo.com/123456789?h=abc123", "vimeo", "https://player.vimeo.com/video/123456789"],
    ["https://www.pinterest.com/pin/123456789012345678/", "pinterest", "https://assets.pinterest.com/ext/embed.html"],
    ["https://www.dailymotion.com/video/x8abcde", "dailymotion", "https://www.dailymotion.com/embed/video/x8abcde"],
    ["https://www.facebook.com/facebook/videos/10153231379946729/", "facebook", "https://www.facebook.com/plugins/video.php"],
    ["https://www.facebook.com/watch/?v=10153231379946729", "facebook", "https://www.facebook.com/plugins/video.php"],
    ["https://www.instagram.com/reel/C0abc_-d/", "instagram", "https://www.instagram.com/reel/C0abc_-d/embed/"],
    ["https://www.tiktok.com/@travel/video/1234567890123456789", "tiktok", "https://www.tiktok.com/player/v1/1234567890123456789"],
  ];

  for (const [source, platform, expectedEmbedPrefix] of examples) {
    const result = parseHeroVideoUrl(source);
    assert.equal(result.valid, true, source);
    assert.equal(result.platform, platform, source);
    assert.ok(result.embedUrl.startsWith(expectedEmbedPrefix), result.embedUrl);
  }
});

test("keeps direct video URLs as video sources instead of iframe URLs", () => {
  for (const source of [
    "https://media.example/video.mp4?signature=abc",
    "https://media.example/clip.webm",
    "/uploads/hero-video.mp4",
  ]) {
    const result = parseHeroVideoUrl(source);
    assert.equal(result.valid, true, source);
    assert.equal(result.platform, "direct", source);
    assert.equal(result.embedUrl, null, source);
  }
});

test("validates malformed, insecure, unsupported, and non-video links", () => {
  assert.match(parseHeroVideoUrl("javascript:alert(1)").error, /HTTPS/);
  assert.match(parseHeroVideoUrl("http://media.example/video.mp4").error, /HTTPS/);
  assert.match(parseHeroVideoUrl("https://media.example/landing-page").error, /Unsupported video link/);
  assert.match(parseHeroVideoUrl("https://youtube.com.evil.example/embed/dQw4w9WgXcQ").error, /Unsupported video link/);
  assert.match(parseHeroVideoUrl("https://127.0.0.1/video.mp4").error, /public host/);
  assert.match(parseHeroVideoUrl("https://192.168.1.20/video.mp4").error, /public host/);
  assert.match(parseHeroVideoUrl("https://www.youtube.com/channel/example").error, /YouTube video/);
  assert.match(parseHeroVideoUrl("https://vm.tiktok.com/short-share-code/").error, /full TikTok link/);
});

test("normalizes platform metadata and only enables looping when requested", () => {
  const slide = normalizeHeroVideoSlide({
    mediaType: "video",
    src: "https://youtu.be/dQw4w9WgXcQ",
    videoLoop: true,
  });
  const result = parseHeroVideoUrl(slide.src, { loop: slide.videoLoop });
  const embed = new URL(slide.videoEmbedUrl);

  assert.equal(slide.videoPlatform, "youtube");
  assert.equal(embed.searchParams.get("loop"), "1");
  assert.equal(embed.searchParams.get("playlist"), "dQw4w9WgXcQ");
  assert.equal(result.platform, "youtube");
});
