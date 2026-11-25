import crypto from "crypto";
import type { InstagramPost } from "@/lib/instagram";

export const TRIAL_RELEASE_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const AUTOPOST_ENABLE_BOUNDARY_GRACE_MS = 10 * 60 * 1000;

function sha256(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function getPostIdentityKeys(
  post: Pick<InstagramPost, "postKey" | "shortcode" | "instagramMediaId">
): string[] {
  return [post.postKey, post.shortcode, post.instagramMediaId].filter(
    (val): val is string => typeof val === "string" && val.length > 0
  );
}

/**
 * Checks if a post is eligible for auto-posting.
 */
export function isPostEligible(
  post: InstagramPost,
  enabledAtTime: number,
  trackers: readonly string[],
  baselinePostKeys: ReadonlySet<string>
): boolean {
  const postTimeMs = post.takenAt * 1000;
  const identityKeys = getPostIdentityKeys(post);
  if (identityKeys.some((key) => trackers.includes(key))) return false;
  if (postTimeMs >= enabledAtTime) return true;

  // Instagram Trial Reels can become visible on the public profile after their
  // original takenAt time. If they were not visible when auto-posting was
  // initialized, allow a pre-enable lookback window to catch that release.
  if (postTimeMs < enabledAtTime - TRIAL_RELEASE_LOOKBACK_MS) return false;
  if (identityKeys.some((key) => baselinePostKeys.has(key))) return false;

  return true;
}

/**
 * Computes baseline post keys for posts strictly older than enabledAt - 10m grace.
 */
export function computeBaselinePostKeys(
  fetchedPosts: readonly InstagramPost[],
  enabledAtTime: number
): string[] {
  const baselineKeys = fetchedPosts
    .filter((post) => post.takenAt * 1000 < enabledAtTime - AUTOPOST_ENABLE_BOUNDARY_GRACE_MS)
    .map((post) => post.postKey)
    .filter((key): key is string => typeof key === "string" && key.length > 0);

  return Array.from(new Set(baselineKeys));
}

/**
 * Comparator to sort posts deterministically from oldest to newest.
 */
export function comparePostsByTakenAt(a: InstagramPost, b: InstagramPost): number {
  if (a.takenAt !== b.takenAt) {
    return a.takenAt - b.takenAt;
  }
  const byShortcode = (a.shortcode || "").localeCompare(b.shortcode || "");
  if (byShortcode !== 0) {
    return byShortcode;
  }
  return (a.postKey || "").localeCompare(b.postKey || "");
}

/**
 * Normalizes post identity to match /api/postmypost/publish lock calculation.
 */
export function normalizeAutopostIdentity(
  post: Pick<InstagramPost, "postKey" | "postUrl" | "mediaUrls">
): string {
  const key = typeof post.postKey === "string" ? post.postKey.trim() : "";
  if (key) return `postKey:${key}`;

  const url = typeof post.postUrl === "string" ? post.postUrl.trim() : "";
  if (url) return `postUrl:${url}`;

  return `media:${sha256(JSON.stringify(post.mediaUrls || []))}`;
}

/**
 * Builds the Firestore publicationLock document ID using the exact formula
 * shared with /api/postmypost/publish.
 */
export function buildPublicationLockId(
  userDataKey: string,
  projectId: number,
  accountId: string,
  postIdentity: string
): string {
  return sha256(JSON.stringify([userDataKey, projectId, accountId.trim(), postIdentity]));
}
