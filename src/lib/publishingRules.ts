import { normalizePlatformKey, type PlatformTextNetwork } from "@/lib/platformTextLimits";

export const ALL_CONTENT_FILTERS = [
  "single_image",
  "single_video",
  "carousel",
  "video_carousel",
  "mixed_carousel",
] as const;

export type ContentFilterType = (typeof ALL_CONTENT_FILTERS)[number];

export interface PostMediaClassification {
  hasVideo: boolean;
  hasImage: boolean;
  isSingleVideo: boolean;
  isSingleImage: boolean;
  isPhotoCarousel: boolean;
  isVideoCarousel: boolean;
  isMixed: boolean;
}

const VIDEO_URL_PATTERN = /\.(mp4|mov|avi|webm)(?:\?|$)/i;
const AUTO_SLIDESHOW_CAROUSEL_PLATFORMS = ["reddit", "tiktok", "reels", "youtube"] as const;
const AUTO_SLIDESHOW_MIXED_PLATFORMS = ["linkedin", "pinterest"] as const;
const ALWAYS_SLIDESHOW_MODES = [
  "mixed_carousel",
  "photo_carousel",
  "video_carousel",
  "single_image",
] as const;

export function isVideoMediaUrl(url: string): boolean {
  return VIDEO_URL_PATTERN.test(url);
}

export function classifyPostMedia(mediaUrls: string[]): PostMediaClassification {
  const hasVideo = mediaUrls.some((url) => isVideoMediaUrl(url));
  const hasImage = mediaUrls.some((url) => !isVideoMediaUrl(url));

  return {
    hasVideo,
    hasImage,
    isSingleVideo: mediaUrls.length === 1 && hasVideo,
    isSingleImage: mediaUrls.length === 1 && !hasVideo && hasImage,
    isPhotoCarousel: mediaUrls.length > 1 && !hasVideo && hasImage,
    isVideoCarousel: mediaUrls.length > 1 && hasVideo && !hasImage,
    isMixed: mediaUrls.length > 1 && hasVideo && hasImage,
  };
}

export function normalizeContentFilters(contentFilter?: string | string[]): string[] {
  if (Array.isArray(contentFilter)) {
    return contentFilter;
  }
  if (contentFilter === "only_reels") {
    return ["single_video"];
  }
  if (contentFilter === "exclude_reels") {
    return ["single_image", "carousel", "video_carousel", "mixed_carousel"];
  }
  return [...ALL_CONTENT_FILTERS];
}

export function matchesContentFilter(
  media: PostMediaClassification,
  contentFilter?: string | string[]
): boolean {
  const filters = normalizeContentFilters(contentFilter);

  if (media.isSingleVideo) return filters.includes("single_video");
  if (media.isSingleImage) return filters.includes("single_image");
  if (media.isPhotoCarousel) return filters.includes("carousel");
  if (media.isVideoCarousel) return filters.includes("video_carousel");
  if (media.isMixed) return filters.includes("mixed_carousel");

  return false;
}

export function isTikTokNetwork(network: PlatformTextNetwork): boolean {
  return (
    normalizePlatformKey(network) === "tiktok" ||
    (network.platform || network.name || "").toLowerCase().includes("tiktok")
  );
}

export function isPinterestNetwork(network: PlatformTextNetwork): boolean {
  return (
    normalizePlatformKey(network) === "pinterest" ||
    (network.platform || network.name || "").toLowerCase().includes("pinterest")
  );
}

export function shouldUseSlideshow(
  media: PostMediaClassification,
  slideshowMode: string | string[] | undefined,
  network: PlatformTextNetwork
): boolean {
  // TikTok requires a single video; non-single-video posts must be converted into a slideshow.
  if (isTikTokNetwork(network) && !media.isSingleVideo) {
    return true;
  }

  const resolved = normalizePlatformKey(network);
  const platform = `${resolved} ${network.platform || ""} ${network.name || ""}`.toLowerCase();
  const mode = slideshowMode ?? "auto";
  const isAuto = !Array.isArray(mode) && mode !== "never" && mode !== "always";

  if (isAuto) {
    if (AUTO_SLIDESHOW_CAROUSEL_PLATFORMS.some((p) => platform.includes(p))) {
      return media.isPhotoCarousel || media.isVideoCarousel || media.isMixed;
    }
    if (AUTO_SLIDESHOW_MIXED_PLATFORMS.some((p) => platform.includes(p))) {
      return media.isMixed;
    }
    return false;
  }

  const modes: readonly string[] = Array.isArray(mode)
    ? mode
    : mode === "always"
      ? ALWAYS_SLIDESHOW_MODES
      : [];

  return (
    (media.isMixed && modes.includes("mixed_carousel")) ||
    (media.isPhotoCarousel && modes.includes("photo_carousel")) ||
    (media.isVideoCarousel && modes.includes("video_carousel")) ||
    (media.isSingleImage && modes.includes("single_image"))
  );
}

export function resolveEffectivePublicationType(
  media: PostMediaClassification,
  useSlideshow: boolean,
  rawPublicationType?: number | string | null
): number {
  const parsed = Number(rawPublicationType || 1);
  const requested = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  const isSingleVideoPayload = useSlideshow || media.isSingleVideo;

  if (requested === 4 && !isSingleVideoPayload) {
    return 1;
  }

  return requested;
}
