import { NextResponse } from "next/server";
import { FieldValue, type DocumentReference, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import { firestore } from "@/lib/firebase-admin";
import { safeCompare } from "@/lib/security";
import {
  getRecentInstagramPosts,
  prepareInstagramMediaForPublish,
  type InstagramPost,
  type PreparedInstagramMedia,
} from "@/lib/instagram";
import { getRecentInstagramPostsViaApify } from "@/lib/apify";
import { type SocialNetwork } from "@/lib/types";
import { adaptText } from "@/lib/openai";
import { DEFAULT_OPENAI_MODEL } from "@/lib/openaiModels";
import {
  uploadMediaUrlsToPostMyPost,
  uploadFileToPostMyPost,
  createPublication,
  getPostMyPostAccounts,
  type PostMyPostFileId,
} from "@/lib/postmypost";
import { createSlideshowFile, type SlideshowFile } from "@/lib/slideshow";
import { ensurePublicationTextLimits } from "@/lib/publishingText";
import {
  classifyPostMedia,
  isPinterestNetwork,
  isTikTokNetwork,
  matchesContentFilter,
  resolveEffectivePublicationType,
  shouldUseSlideshow,
} from "@/lib/publishingRules";
import {
  buildPublicationLockId,
  comparePostsByTakenAt,
  computeBaselinePostKeys,
  getPostIdentityKeys,
  isPostEligible,
  isPublicationLockActive,
  normalizeAutopostIdentity,
} from "@/lib/autopostLogic";
import { getAutoPostedTracker, addPostToTracker } from "@/app/actions";

export const runtime = "nodejs";
export const maxDuration = 300; // Allow 5 mins for cron execution if on Vercel Pro
export const dynamic = "force-dynamic"; // Ensure it's not cached

type AutoPostBaseline = {
  postKeys: Set<string>;
  created: boolean;
};

type AutopostCandidate = {
  net: SocialNetwork;
  accountId: string;
  accountIdValue: string | number;
  lockId: string;
  lockRef: DocumentReference;
};

type NetworkUiUpdate = {
  docId: string;
  data: {
    adaptedText?: string;
    adaptedTitle?: string;
    textLimitAdjusted?: boolean;
    textLimitPlatform?: string;
    status: "success" | "error";
    errorMsg: string;
  };
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isExpectedInstagramFetchMiss(error: unknown): boolean {
  const lower = getErrorMessage(error).toLowerCase();
  return (
    lower.includes("link not found") ||
    lower.includes("download link not found") ||
    lower.includes("empty response") ||
    lower.includes("empty array response")
  );
}

/**
 * Maps a Firestore document to a SocialNetwork object.
 */
function mapDocToSocialNetwork(doc: QueryDocumentSnapshot): SocialNetwork {
  return {
    _docId: doc.id,
    ...doc.data(),
  } as SocialNetwork;
}

function isAutoPostEnabled(settings: Record<string, string>): boolean {
  const explicitFlag = settings["AUTO_POST_ENABLED"];
  if (explicitFlag !== undefined && explicitFlag !== "") {
    return explicitFlag === "true";
  }

  return !!settings["AUTO_POST_ENABLED_AT"];
}

function getAutoPostWatermark(settings: Record<string, string>): number | null {
  const raw =
    settings["AUTO_POST_WATERMARK_AT"] ||
    settings["AUTO_POST_ENABLED_AT"] ||
    settings["AUTO_POST_ENABLED_SINCE"];
  const value = parseInt(raw || "", 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

const INSTAGRAM_RESERVED_PATHS = new Set([
  "p",
  "reel",
  "reels",
  "tv",
  "stories",
  "explore",
]);

function normalizeInstagramSource(instagramUrl: string): string {
  const trimmed = String(instagramUrl || "").trim().toLowerCase();
  if (!trimmed) return "";

  const withoutAt = trimmed.replace(/^@+/, "");
  if (withoutAt.includes("instagram.com") || /^https?:\/\//i.test(withoutAt)) {
    try {
      const parsed = new URL(
        /^https?:\/\//i.test(withoutAt) ? withoutAt : `https://${withoutAt}`
      );
      const host = parsed.hostname.toLowerCase();
      if (host === "instagram.com" || host.endsWith(".instagram.com")) {
        const firstSegment = parsed.pathname.split("/").filter(Boolean)[0] || "";
        if (firstSegment && !INSTAGRAM_RESERVED_PATHS.has(firstSegment)) {
          return firstSegment;
        }
      }
    } catch {
      // Fall back to trimmed lowercased URL below.
    }
  } else if (/^[a-z0-9._]+$/i.test(withoutAt)) {
    return withoutAt;
  }

  return trimmed;
}

async function getOrCreateAutoPostBaseline(
  email: string,
  enabledAtTime: number,
  fetchedPosts: InstagramPost[],
  instagramSource: string
): Promise<AutoPostBaseline> {
  const docRef = firestore
    .collection("users")
    .doc(email)
    .collection("cache")
    .doc("autoPostBaseline");

  try {
    const doc = await docRef.get();
    const data = doc.exists ? doc.data() : null;
    const storedEnabledAt = Number(data?.enabledAt || 0);
    const storedInstagramSource =
      typeof data?.instagramSource === "string"
        ? normalizeInstagramSource(data.instagramSource)
        : "";
    const storedPostKeys = Array.isArray(data?.postKeys) ? data.postKeys : [];
    const sourceMatches =
      !storedInstagramSource || storedInstagramSource === instagramSource;

    if (doc.exists && storedEnabledAt === enabledAtTime && sourceMatches) {
      return { postKeys: new Set(storedPostKeys.map(String)), created: false };
    }

    const baselineKeys = computeBaselinePostKeys(fetchedPosts, enabledAtTime);
    const now = Date.now();

    await docRef.set({
      enabledAt: enabledAtTime,
      instagramSource,
      postKeys: baselineKeys.slice(0, 100),
      createdAt: now,
      updatedAt: now,
    });

    return { postKeys: new Set(baselineKeys), created: true };
  } catch (e) {
    console.error(`Failed to read/write auto-post baseline for ${email}:`, e);
    const fallbackKeys = computeBaselinePostKeys(fetchedPosts, enabledAtTime);
    return { postKeys: new Set(fallbackKeys), created: false };
  }
}

async function claimPublicationLocks(candidates: AutopostCandidate[]) {
  return firestore.runTransaction(async (tx) => {
    const nowMs = Date.now();
    const claimed: AutopostCandidate[] = [];
    const skippedDuplicates: Array<{
      accountId: string;
      networkName: string;
      status: string;
    }> = [];

    const snapshots = await Promise.all(
      candidates.map((candidate) => tx.get(candidate.lockRef))
    );

    snapshots.forEach((snapshot, index) => {
      const candidate = candidates[index];
      const data = snapshot.exists ? snapshot.data() : null;
      const status = typeof data?.status === "string" ? data.status : "";

      if (isPublicationLockActive(data, nowMs)) {
        skippedDuplicates.push({
          accountId: candidate.accountId,
          networkName: candidate.net.name || candidate.accountId,
          status,
        });
        return;
      }

      tx.set(candidate.lockRef, {
        accountId: candidate.accountId,
        networkName: candidate.net.name || "",
        status: "pending",
        source: "autopost",
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        updatedAtMs: nowMs,
      });
      claimed.push(candidate);
    });

    return { claimed, skippedDuplicates };
  });
}

async function markPublicationLock(
  lockRef: DocumentReference,
  status: "published" | "failed",
  extra: Record<string, unknown> = {}
) {
  await lockRef.set(
    {
      status,
      updatedAt: FieldValue.serverTimestamp(),
      updatedAtMs: Date.now(),
      ...extra,
    },
    { merge: true }
  );
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const secret = url.searchParams.get("secret");

    // Secure the endpoint so only we can trigger it
    if (!safeCompare(secret, process.env.CRON_SECRET)) {
      return new NextResponse("Unauthorized", { status: 401 });
    }

    const usersSnapshot = await firestore.collection("users").get();

    // Optimization: Fetch all settings at once to avoid N+1 queries
    const allSettingsSnapshot = await firestore.collectionGroup("settings").get();
    const settingsByEmail: Record<string, Record<string, string>> = {};

    allSettingsSnapshot.docs.forEach((doc) => {
      // The path is users/{email}/settings/{settingId}
      // doc.ref.parent is the 'settings' collection
      // doc.ref.parent.parent is the user document
      const userDocRef = doc.ref.parent.parent;
      if (userDocRef && userDocRef.parent.id === "users") {
        const email = userDocRef.id;
        if (email && email.includes("@")) {
          if (!settingsByEmail[email]) {
            settingsByEmail[email] = {};
          }
          settingsByEmail[email][doc.id] = doc.data().value;
        }
      }
    });

    let totalProcessed = 0;
    let totalPublished = 0;
    let publishedAccountsCount = 0;
    let failedAccountsCount = 0;
    let skippedDuplicatesCount = 0;
    const processedEmails = new Set<string>();

    for (const userDoc of usersSnapshot.docs) {
      // NextAuth stores users with auto-generated doc IDs, but the dashboard
      // saves settings/socialNetworks under users/{email}. We need to read the
      // email from the user document data and use it to look up everything.
      const userData = userDoc.data();
      const email = userData?.email || userDoc.id;
      if (!email || !email.includes("@")) {
        continue; // Skip documents that aren't real user records
      }
      if (processedEmails.has(email)) continue; // Avoid processing same user twice
      processedEmails.add(email);

      // Settings are retrieved from the pre-fetched map
      const settings = settingsByEmail[email] || {};

      // Check if auto-posting is actually enabled for this user
      if (!isAutoPostEnabled(settings)) {
        continue; // Auto-posting is turned off
      }

      const enabledAtTime = getAutoPostWatermark(settings);
      if (!enabledAtTime) {
        console.warn(`Auto-posting is enabled for ${email}, but watermark is missing.`);
        continue;
      }

      const instagramUrl = settings["INSTAGRAM_URL"];
      const apifyToken = settings["APIFY_TOKEN"]?.trim() || "";
      const rapidApiKey = settings["RAPIDAPI_KEY"]?.trim() || "";
      const postMyPostToken = settings["POSTMYPOST_TOKEN"];
      const ppmProjectId = Number(settings["POSTMYPOST_PROJECT_ID"]);
      const openAiKey = settings["OPENAI_API_KEY"];
      const openAiModel = settings["OPENAI_MODEL"] || DEFAULT_OPENAI_MODEL;
      const mainPrompt = settings["MAIN_PROMPT"] || "";

      if (
        !instagramUrl ||
        (!apifyToken && !rapidApiKey) ||
        !postMyPostToken ||
        !ppmProjectId ||
        !openAiKey
      ) {
        console.warn(`User ${email} is missing required API keys for auto-posting.`);
        continue;
      }

      totalProcessed++;

      // Fetch recent posts
      let fetchedPosts: InstagramPost[] = [];
      let fetchedQuota: { limit: number; remaining: number; resetSeconds: number } | null = null;
      try {
        if (apifyToken) {
          const apifyRes = await getRecentInstagramPostsViaApify(instagramUrl, apifyToken);
          fetchedPosts = apifyRes.posts;
        } else {
          const rapidRes = await getRecentInstagramPosts(instagramUrl, rapidApiKey);
          fetchedPosts = rapidRes.posts;
          fetchedQuota = rapidRes.quota;
        }
      } catch (err: unknown) {
        const message = getErrorMessage(err);
        if (isExpectedInstagramFetchMiss(err)) {
          console.log(`Auto-post Instagram fetch skipped for ${email}: ${message}`);
        } else {
          console.error(`Error fetching Instagram for ${email}:`, message);
        }
        continue;
      }

      // Save RapidAPI quota when using RapidAPI
      if (fetchedQuota) {
        try {
          const lastUpdated = Date.now();
          const resetEpochMs =
            fetchedQuota.resetSeconds > 0
              ? lastUpdated + fetchedQuota.resetSeconds * 1000
              : 0;
          await firestore
            .collection("users")
            .doc(email)
            .collection("cache")
            .doc("instagramQuota")
            .set({
              limit: fetchedQuota.limit,
              remaining: fetchedQuota.remaining,
              resetEpochMs,
              lastUpdated,
              resetSeconds: fetchedQuota.resetSeconds,
            });
        } catch (e) {
          console.error(`Failed to cache quota for ${email}:`, e);
        }
      }

      if (fetchedPosts.length === 0) {
        console.log(
          `Auto-post Instagram fetch returned empty post list for ${email}; skipping baseline and tracker updates.`
        );
        continue;
      }

      // Filter eligible posts
      const trackers = await getAutoPostedTracker(email);
      const instagramSource = normalizeInstagramSource(instagramUrl);
      const baseline = await getOrCreateAutoPostBaseline(
        email,
        enabledAtTime,
        fetchedPosts,
        instagramSource
      );
      const eligiblePosts = fetchedPosts.filter((post: InstagramPost) =>
        isPostEligible(post, enabledAtTime, trackers, baseline.postKeys)
      );

      if (eligiblePosts.length === 0) {
        const newest = fetchedPosts[0];
        if (newest) {
          const newestTimeMs = newest.takenAt * 1000;
          const newestKeys = getPostIdentityKeys(newest);
          const reason = newestKeys.some((k) => trackers.includes(k))
            ? "newest_tracked"
            : newestTimeMs < enabledAtTime
              ? newestKeys.some((k) => baseline.postKeys.has(k))
                ? "newest_before_enable_baseline"
                : "newest_before_enable_outside_rules"
              : "no_untracked_posts";
          console.log(
            `No eligible auto-posts for ${email}: fetched=${fetchedPosts.length}, ` +
              `newest=${newest.postKey}/${new Date(newestTimeMs).toISOString()}, ` +
              `enabledAt=${new Date(enabledAtTime).toISOString()}, tracker=${trackers.length}, ` +
              `baseline=${baseline.postKeys.size}${baseline.created ? " created" : ""}, reason=${reason}`
          );
        }
        continue;
      }

      // Post from oldest to newest (deterministic tie-break by shortcode)
      eligiblePosts.sort(comparePostsByTakenAt);

      // Get user's social networks (also stored under users/{email})
      const networksSnapshot = await firestore
        .collection("users")
        .doc(email)
        .collection("socialNetworks")
        .get();
      const userNetworks = networksSnapshot.docs.map(mapDocToSocialNetwork);

      let activeNetworks = userNetworks.filter(
        (n) => n.enabled && n.prompt && n.name.toLowerCase() !== "instagram"
      );
      if (activeNetworks.length === 0) continue;

      try {
        const pmpAccounts = await getPostMyPostAccounts(postMyPostToken, ppmProjectId);
        const pmpAccountsById = new Map(
          pmpAccounts.map((account) => [String(account.id), account])
        );
        const validAccountIds = new Set(pmpAccountsById.keys());
        const beforeCount = activeNetworks.length;
        activeNetworks = activeNetworks
          .map((network) => {
            const accountId =
              network.accountId === undefined || network.accountId === null
                ? ""
                : String(network.accountId).trim();
            const account = accountId ? pmpAccountsById.get(accountId) : null;
            if (account) {
              return {
                ...network,
                pmpChannelId: account.channel_id ?? account.chanel_id,
              };
            }
            return network;
          })
          .filter((network) => {
            const accountId =
              network.accountId === undefined || network.accountId === null
                ? ""
                : String(network.accountId).trim();
            if (!accountId || validAccountIds.has(accountId)) return true;

            console.log(
              `Skipping unavailable PMP account ${accountId} (${network.name}) for ${email}`
            );
            return false;
          });

        if (beforeCount > 0 && activeNetworks.length === 0) {
          console.warn(
            `All active PMP accounts are unavailable for ${email}; skipping auto-post.`
          );
          continue;
        }
      } catch (accountErr: unknown) {
        console.error(
          `Failed to validate PMP accounts for ${email}:`,
          getErrorMessage(accountErr)
        );
      }

      for (const post of eligiblePosts) {
        console.log(`Auto-posting postKey ${post.postKey} for user ${email}`);
        let mediaUrls = post.mediaUrls;
        let preparedMedia: PreparedInstagramMedia | null = null;

        try {
          try {
            preparedMedia = await prepareInstagramMediaForPublish({
              mediaUrls,
              mediaAudioUrls: post.mediaAudioUrls,
              apifyToken: apifyToken || undefined,
              rapidApiKey: apifyToken ? undefined : rapidApiKey,
              postKey: post.shortcode || post.postKey,
              postUrl: post.postUrl,
              retryShortcode: false,
            });
            mediaUrls = preparedMedia.mediaUrls;
          } catch (mediaErr: unknown) {
            console.error(
              `Skipping auto-post ${post.postKey} for ${email}: ${getErrorMessage(mediaErr)}`
            );
            continue;
          }

          const media = classifyPostMedia(mediaUrls);
          const postIdentity = normalizeAutopostIdentity({
            postKey: post.postKey,
            postUrl: post.postUrl,
            mediaUrls,
          });

          const candidates: AutopostCandidate[] = [];
          const seenAccountIds = new Set<string>();
          let accountNetworksCount = 0;

          for (const net of activeNetworks) {
            const rawAccountId = net.accountId as string | number | undefined | null;
            const accountId =
              rawAccountId === undefined || rawAccountId === null
                ? ""
                : String(rawAccountId).trim();
            if (!accountId) continue;

            if (seenAccountIds.has(accountId)) continue;
            seenAccountIds.add(accountId);
            accountNetworksCount++;

            const pubSettings = net.publishingSettings || {};
            if (!matchesContentFilter(media, pubSettings.contentFilter)) {
              continue;
            }

            const accountIdValue =
              rawAccountId === undefined || rawAccountId === null ? accountId : rawAccountId;
            const lockId = buildPublicationLockId(email, ppmProjectId, accountId, postIdentity);
            const lockRef = firestore
              .collection("users")
              .doc(email)
              .collection("publicationLocks")
              .doc(lockId);

            candidates.push({
              net,
              accountId,
              accountIdValue,
              lockId,
              lockRef,
            });
          }

          if (candidates.length === 0) {
            if (accountNetworksCount > 0) {
              await addPostToTracker(email, post.postKey);
              console.log(
                `All active networks filtered out ${post.postKey} for ${email}. Tracker updated.`
              );
            }
            continue;
          }

          let claimed: AutopostCandidate[] = [];
          let skippedDuplicates: Array<{
            accountId: string;
            networkName: string;
            status: string;
          }> = [];
          try {
            const lockResult = await claimPublicationLocks(candidates);
            claimed = lockResult.claimed;
            skippedDuplicates = lockResult.skippedDuplicates;
          } catch (lockErr: unknown) {
            console.error(
              `Failed to claim publication locks for ${post.postKey} (${email}):`,
              getErrorMessage(lockErr)
            );
            continue;
          }

          skippedDuplicatesCount += skippedDuplicates.length;
          const pendingDuplicateCount = skippedDuplicates.filter(
            (item) => item.status === "pending"
          ).length;

          if (claimed.length === 0) {
            if (pendingDuplicateCount === 0) {
              await addPostToTracker(email, post.postKey);
              console.log(
                `All eligible accounts already published ${post.postKey} for ${email}. Tracker updated.`
              );
            } else {
              console.log(
                `Skipping ${post.postKey} for ${email}: ${pendingDuplicateCount} account lock(s) currently pending.`
              );
            }
            continue;
          }

          let fileIdsOriginal: PostMyPostFileId[] | null = null;
          let fileIdsSlideshow: PostMyPostFileId[] | null = null;
          let postSucceededCount = 0;
          let postFailedCount = 0;
          const networkUiUpdates: NetworkUiUpdate[] = [];

          for (const candidate of claimed) {
            const net = candidate.net;
            const pubSettings = net.publishingSettings || {};
            const networkIdentity = {
              name: net.name,
              platform: net.platform,
              pmpChannelId: net.pmpChannelId,
            };

            let adaptedTitle = "";
            let adaptedText = "";
            let textLimitAdjusted = false;
            let textLimitPlatform = "";
            let hasAdaptedContent = false;

            try {
              const adapted = await adaptText(
                post.caption,
                net.prompt,
                mainPrompt,
                openAiModel,
                openAiKey
              );
              const limited = await ensurePublicationTextLimits({
                network: networkIdentity,
                title: adapted.title,
                content: adapted.text || post.caption || "",
                openAiKey,
                model: openAiModel,
                logContext: `${email} ${net.name || candidate.accountId}`,
              });

              adaptedTitle = limited.title || "";
              adaptedText = limited.content || "";
              textLimitAdjusted = Boolean(limited.shortened);
              textLimitPlatform = limited.platformLabel || limited.platform || "";
              hasAdaptedContent = true;

              const isTikTok = isTikTokNetwork(networkIdentity);
              const useSlideshow = shouldUseSlideshow(
                media,
                pubSettings.slideshowMode,
                networkIdentity
              );

              let currentFileIds: PostMyPostFileId[] = [];
              if (useSlideshow) {
                if (!fileIdsSlideshow) {
                  let slideshowFile: SlideshowFile | null = null;
                  try {
                    slideshowFile = await createSlideshowFile(
                      mediaUrls,
                      preparedMedia?.localFilesByIndex
                    );
                    const fileId = await uploadFileToPostMyPost(
                      slideshowFile.filePath,
                      postMyPostToken,
                      ppmProjectId,
                      slideshowFile.fileName
                    );
                    fileIdsSlideshow = [fileId];
                  } finally {
                    await slideshowFile?.cleanup();
                  }
                }
                currentFileIds = fileIdsSlideshow;
              } else {
                if (!fileIdsOriginal) {
                  fileIdsOriginal = await uploadMediaUrlsToPostMyPost(
                    mediaUrls,
                    postMyPostToken,
                    ppmProjectId,
                    preparedMedia?.localFilesByIndex
                  );
                }
                currentFileIds = fileIdsOriginal;
              }

              if (isTikTok && currentFileIds.length !== 1) {
                throw new Error(
                  `TikTok publication requires exactly one video file, got ${currentFileIds.length}.`
                );
              }

              const pubType = resolveEffectivePublicationType(
                media,
                useSlideshow,
                pubSettings.publicationType
              );
              const detail: Record<string, unknown> = {
                account_id: candidate.accountIdValue,
                publication_type: pubType,
                content: adaptedText,
                file_ids: currentFileIds,
              };

              if (adaptedTitle) detail.title = adaptedTitle;

              const effectivePinLink =
                pubSettings.pinterestLink || settings["PINTEREST_LINK"] || "";
              if (effectivePinLink && isPinterestNetwork(networkIdentity)) {
                detail.link = effectivePinLink;
              }

              if (isTikTok) {
                detail.tiktok_privacy_status = pubSettings.tiktokPrivacyStatus ?? 1;
                detail.tiktok_comment = pubSettings.tiktokComment ?? true;
                detail.tiktok_duet = pubSettings.tiktokDuet ?? true;
                detail.tiktok_stitch = pubSettings.tiktokStitch ?? true;
              }

              const payload: Record<string, unknown> = {
                project_id: ppmProjectId,
                account_ids: [candidate.accountIdValue],
                publication_status: 5,
                post_at: new Date().toISOString(),
                details: [detail],
              };

              const pubRes = await createPublication(payload, postMyPostToken);

              try {
                await markPublicationLock(candidate.lockRef, "published", {
                  postIdentity,
                  postKey: post.postKey || "",
                  postUrl: post.postUrl || "",
                  publicationId: pubRes?.id || pubRes?.data?.id || "",
                });
              } catch (lockErr: unknown) {
                console.error(
                  `Published ${post.postKey} to ${candidate.accountId} (${email}), but failed to update lock:`,
                  getErrorMessage(lockErr)
                );
              }

              postSucceededCount++;
              publishedAccountsCount++;

              if (net._docId) {
                networkUiUpdates.push({
                  docId: net._docId,
                  data: {
                    adaptedText,
                    adaptedTitle,
                    textLimitAdjusted,
                    textLimitPlatform,
                    status: "success",
                    errorMsg: "",
                  },
                });
              }
            } catch (netErr: unknown) {
              const message = getErrorMessage(netErr);
              console.error(
                `Failed auto-post ${post.postKey} for ${net.name || candidate.accountId} (${email}):`,
                message
              );

              await markPublicationLock(candidate.lockRef, "failed", {
                postIdentity,
                postKey: post.postKey || "",
                postUrl: post.postUrl || "",
                failureReason: message,
              }).catch((lockErr: unknown) => {
                console.error(
                  `Failed to mark lock failed for ${candidate.accountId} (${email}):`,
                  getErrorMessage(lockErr)
                );
              });

              postFailedCount++;
              failedAccountsCount++;

              if (net._docId) {
                const errorUpdate: NetworkUiUpdate["data"] = {
                  status: "error",
                  errorMsg: message,
                };
                if (hasAdaptedContent) {
                  errorUpdate.adaptedText = adaptedText;
                  errorUpdate.adaptedTitle = adaptedTitle;
                  errorUpdate.textLimitAdjusted = textLimitAdjusted;
                  errorUpdate.textLimitPlatform = textLimitPlatform;
                }
                networkUiUpdates.push({
                  docId: net._docId,
                  data: errorUpdate,
                });
              }
            }
          }

          if (postSucceededCount > 0) {
            totalPublished++;
          }

          if (postFailedCount === 0 && pendingDuplicateCount === 0) {
            await addPostToTracker(email, post.postKey);
            console.log(
              `Successfully auto-posted ${post.postKey} to ${postSucceededCount} account(s) for ${email}. Tracker updated.`
            );
          } else {
            console.warn(
              `Post ${post.postKey} for ${email} was not added to tracker ` +
                `(succeeded=${postSucceededCount}, failed=${postFailedCount}, pendingDuplicates=${pendingDuplicateCount}).`
            );
          }

          // Update UI state so the dashboard reflects both successes and failures
          if (postSucceededCount > 0 || networkUiUpdates.length > 0) {
            try {
              await firestore
                .collection("users")
                .doc(email)
                .collection("cache")
                .doc("lastPost")
                .set(post);

              if (networkUiUpdates.length > 0) {
                const batch = firestore.batch();
                for (const update of networkUiUpdates) {
                  const netRef = firestore
                    .collection("users")
                    .doc(email)
                    .collection("socialNetworks")
                    .doc(update.docId);
                  batch.update(netRef, update.data);
                }
                await batch.commit();
              }
              console.log(`Updated UI state for auto-posted post ${post.postKey}`);
            } catch (uiErr: unknown) {
              console.error(
                `Failed to update UI state for ${post.postKey}:`,
                getErrorMessage(uiErr)
              );
            }
          }
        } finally {
          await preparedMedia?.cleanup();
        }
      }
    }

    return NextResponse.json({
      status: "success",
      message: `Processed ${totalProcessed} users. Published ${totalPublished} posts.`,
      publishedPosts: totalPublished,
      publishedAccounts: publishedAccountsCount,
      failedAccounts: failedAccountsCount,
      skippedDuplicates: skippedDuplicatesCount,
    });
  } catch (error: unknown) {
    console.error("Cron Auto-Post Root Error:", error);
    return new NextResponse("Internal Server Error", { status: 500 });
  }
}
