import crypto from "crypto";
import type { InstagramPost } from "@/lib/instagram";

export const TRIAL_RELEASE_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const AUTOPOST_ENABLE_BOUNDARY_GRACE_MS = 10 * 60 * 1000;
export const STALE_PENDING_LOCK_MS = 15 * 60 * 1000;

export type PublicationLockLike = {
  status?: unknown;
  updatedAt?: unknown;
  createdAt?: unknown;
  updatedAtMs?: unknown;
  claimedAtMs?: unknown;
} | null | undefined;

function parseLockTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "object" && value !== null) {
    const maybeTs = value as {
      toMillis?: unknown;
      _seconds?: unknown;
      _nanoseconds?: unknown;
      seconds?: unknown;
      nanoseconds?: unknown;
    };
    if (typeof maybeTs.toMillis === "function") {
      const ms = (maybeTs as { toMillis: () => unknown }).toMillis();
      return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
    }
    const rawSeconds =
      typeof maybeTs._seconds === "number"
        ? maybeTs._seconds
        : typeof maybeTs.seconds === "number"
          ? maybeTs.seconds
          : null;
    if (rawSeconds !== null && Number.isFinite(rawSeconds)) {
      const rawNanos =
        typeof maybeTs._nanoseconds === "number"
          ? maybeTs._nanoseconds
          : typeof maybeTs.nanoseconds === "number"
            ? maybeTs.nanoseconds
            : 0;
      const nanos = Number.isFinite(rawNanos) ? rawNanos : 0;
      return rawSeconds * 1000 + Math.floor(nanos / 1_000_000);
    }
  }
  return null;
}

/**
 * Returns true if an existing publicationLock should block another publish attempt.
 * Published locks stay active permanently; pending locks expire after STALE_PENDING_LOCK_MS
 * so crashed or OOM-killed containers can be reclaimed cleanly.
 */
export function isPublicationLockActive(
  lockData: PublicationLockLike,
  nowMs = Date.now()
): boolean {
  if (!lockData) return false;
  const status = typeof lockData.status === "string" ? lockData.status : "";
  if (status === "published") return true;
  if (status !== "pending") return false;

  const tsMs =
    parseLockTimestampMs(lockData.updatedAt) ??
    parseLockTimestampMs(lockData.updatedAtMs) ??
    parseLockTimestampMs(lockData.claimedAtMs) ??
    parseLockTimestampMs(lockData.createdAt);

  if (tsMs === null) {
    return true;
  }

  return nowMs - tsMs < STALE_PENDING_LOCK_MS;
}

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
