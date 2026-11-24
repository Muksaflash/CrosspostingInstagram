import { NextResponse } from "next/server";
import { firestore } from "@/lib/firebase-admin";
import { safeCompare } from "@/lib/security";
import { getRecentInstagramPosts, prepareInstagramMediaForPublish, type InstagramPost, type PreparedInstagramMedia } from "@/lib/instagram";
import { getRecentInstagramPostsViaApify } from "@/lib/apify";
import { type SocialNetwork } from "@/lib/types";
import { adaptText } from "@/lib/openai";
import { DEFAULT_OPENAI_MODEL } from "@/lib/openaiModels";
import { uploadMediaUrlsToPostMyPost, uploadFileToPostMyPost, createPublication, getPostMyPostAccounts, type PostMyPostFileId } from "@/lib/postmypost";
import { createSlideshowFile, type SlideshowFile } from "@/lib/slideshow";
import { ensurePublicationTextLimits } from "@/lib/publishingText";
import { getAutoPostedTracker, addPostToTracker } from "@/app/actions";

export const runtime = "nodejs";
export const maxDuration = 300; // Allow 5 mins for cron execution if on Vercel Pro
export const dynamic = 'force-dynamic'; // Ensure it's not cached

const TRIAL_RELEASE_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const AUTOPOST_ENABLE_BOUNDARY_GRACE_MS = 10 * 60 * 1000;

type AutoPostBaseline = {
  postKeys: Set<string>;
  created: boolean;
};

function getPostIdentityKeys(post: InstagramPost): string[] {
  return [post.postKey, post.shortcode, post.instagramMediaId].filter(
    (val): val is string => typeof val === "string" && val.length > 0
  );
}

/**
 * Checks if a post is eligible for auto-posting.
 */
function isPostEligible(
  post: InstagramPost,
  enabledAtTime: number,
  trackers: string[],
  baselinePostKeys: Set<string>
): boolean {
  const postTimeMs = post.takenAt * 1000;
  const identityKeys = getPostIdentityKeys(post);
  if (identityKeys.some((key) => trackers.includes(key))) return false;
  if (postTimeMs >= enabledAtTime) return true;

  // Instagram Trial Reels can become visible on the public profile after their
  // original takenAt time. If they were not visible when auto-posting was
  // initialized, allow a small pre-enable window to catch that release.
  if (postTimeMs < enabledAtTime - TRIAL_RELEASE_LOOKBACK_MS) return false;
  if (identityKeys.some((key) => baselinePostKeys.has(key))) return false;

  return true;
}

/**
 * Comparator to sort posts from oldest to newest.
 */
function comparePostsByTakenAt(a: InstagramPost, b: InstagramPost): number {
  return a.takenAt - b.takenAt;
}

function isExpectedInstagramFetchMiss(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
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
function mapDocToSocialNetwork(doc: any): SocialNetwork {
  return {
    _docId: doc.id,
    ...doc.data()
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

async function getOrCreateAutoPostBaseline(
  email: string,
  enabledAtTime: number,
  fetchedPosts: InstagramPost[]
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
    const storedPostKeys = Array.isArray(data?.postKeys) ? data.postKeys : [];

    if (doc.exists && storedEnabledAt === enabledAtTime) {
      return { postKeys: new Set(storedPostKeys.map(String)), created: false };
    }

    const baselineKeys = fetchedPosts
      .filter((post) => post.takenAt * 1000 < enabledAtTime - AUTOPOST_ENABLE_BOUNDARY_GRACE_MS)
      .map((post) => post.postKey)
      .filter(Boolean);

    await docRef.set({
      enabledAt: enabledAtTime,
      postKeys: Array.from(new Set(baselineKeys)).slice(0, 100),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    return { postKeys: new Set(baselineKeys), created: true };
  } catch (e) {
    console.error(`Failed to read/write auto-post baseline for ${email}:`, e);
    const fallbackKeys = fetchedPosts
      .filter((post) => post.takenAt * 1000 < enabledAtTime - AUTOPOST_ENABLE_BOUNDARY_GRACE_MS)
      .map((post) => post.postKey)
      .filter(Boolean);
    return { postKeys: new Set(fallbackKeys), created: false };
  }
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

    allSettingsSnapshot.docs.forEach(doc => {
      // The path is users/{email}/settings/{settingId}
      // doc.ref.parent is the 'settings' collection
      // doc.ref.parent.parent is the user document
      const userDocRef = doc.ref.parent.parent;
      if (userDocRef && userDocRef.parent.id === "users") {
        const email = userDocRef.id;
        if (email && email.includes('@')) {
          if (!settingsByEmail[email]) {
            settingsByEmail[email] = {};
          }
          settingsByEmail[email][doc.id] = doc.data().value;
        }
      }
    });

    let totalProcessed = 0;
    let totalPublished = 0;
    const processedEmails = new Set<string>();

    for (const userDoc of usersSnapshot.docs) {
      // NextAuth stores users with auto-generated doc IDs, but the dashboard
      // saves settings/socialNetworks under users/{email}. We need to read the
      // email from the user document data and use it to look up everything.
      const userData = userDoc.data();
      const email = userData?.email || userDoc.id;
      if (!email || !email.includes('@')) {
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

      if (!instagramUrl || (!apifyToken && !rapidApiKey) || !postMyPostToken || !ppmProjectId || !openAiKey) {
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
      } catch (err: any) {
        const message = err instanceof Error ? err.message : String(err);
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
          const resetEpochMs = fetchedQuota.resetSeconds > 0 ? (lastUpdated + fetchedQuota.resetSeconds * 1000) : 0;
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
              resetSeconds: fetchedQuota.resetSeconds
            });
        } catch (e) {
          console.error(`Failed to cache quota for ${email}:`, e);
        }
      }

      // Filter eligible posts
      const trackers = await getAutoPostedTracker(email);
      const baseline = await getOrCreateAutoPostBaseline(email, enabledAtTime, fetchedPosts);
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
              ? (newestKeys.some((k) => baseline.postKeys.has(k)) ? "newest_before_enable_baseline" : "newest_before_enable_outside_rules")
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

      // We should post them from oldest to newest (to preserve chronological order if multiple are missed)
      eligiblePosts.sort(comparePostsByTakenAt);

      // Get user's social networks (also stored under users/{email})
      const networksSnapshot = await firestore.collection("users").doc(email).collection("socialNetworks").get();
      const userNetworks = networksSnapshot.docs.map(mapDocToSocialNetwork);

      let activeNetworks = userNetworks.filter(n => n.enabled && n.prompt && n.name.toLowerCase() !== "instagram");
      if (activeNetworks.length === 0) continue;

      try {
        const pmpAccounts = await getPostMyPostAccounts(postMyPostToken, ppmProjectId);
        const pmpAccountsById = new Map(pmpAccounts.map((account) => [String(account.id), account]));
        const validAccountIds = new Set(pmpAccountsById.keys());
        const beforeCount = activeNetworks.length;
        activeNetworks = activeNetworks.map((network) => {
          const accountId = network.accountId === undefined || network.accountId === null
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
        }).filter((network) => {
          const accountId = network.accountId === undefined || network.accountId === null
            ? ""
            : String(network.accountId).trim();
          if (!accountId || validAccountIds.has(accountId)) return true;

          console.log(`Skipping unavailable PMP account ${accountId} (${network.name}) for ${email}`);
          return false;
        });

        if (beforeCount > 0 && activeNetworks.length === 0) {
          console.warn(`All active PMP accounts are unavailable for ${email}; skipping auto-post.`);
          continue;
        }
      } catch (accountErr: any) {
        console.error(`Failed to validate PMP accounts for ${email}:`, accountErr.message);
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
            const message = mediaErr instanceof Error ? mediaErr.message : String(mediaErr);
            console.error(`Skipping auto-post ${post.postKey} for ${email}: ${message}`);
            continue;
          }
        
        // --- 1. Adapt text for each active network --- //
        const adaptedNetworks = [];
        for (const net of activeNetworks) {
          try {
            const adapted = await adaptText(post.caption, net.prompt, mainPrompt, openAiModel, openAiKey);
            const limited = await ensurePublicationTextLimits({
              network: {
                name: net.name,
                platform: net.platform,
                pmpChannelId: net.pmpChannelId,
              },
              title: adapted.title,
              content: adapted.text,
              openAiKey,
              model: openAiModel,
              logContext: `${email} ${net.name || net.accountId} after adaptation`,
            });
            adaptedNetworks.push({
              ...net,
              adaptedTitle: limited.title,
              adaptedText: limited.content,
              textLimitAdjusted: limited.shortened,
              textLimitPlatform: limited.platformLabel || limited.platform || "",
            });
          } catch (e: any) {
            console.error(`Error adapting text for ${net.name} (${email}):`, e.message);
          }
        }

        if (adaptedNetworks.length === 0) continue;
        totalPublished++;

        // --- 2. Publish to PostMyPost logic (similar to route.ts) --- //
        const hasVideo = mediaUrls.some((u: string) => /\.(mp4|mov|avi|webm)(?:\?|$)/i.test(u));
        const hasImage = mediaUrls.some((u: string) => !/\.(mp4|mov|avi|webm)(?:\?|$)/i.test(u));
        const isSingleVideo = mediaUrls.length === 1 && hasVideo;
        const isMixed = hasVideo && hasImage;

        let fileIdsOriginal: PostMyPostFileId[] | null = null;
        let fileIdsSlideshow: PostMyPostFileId[] | null = null;
        const accountIds: string[] = [];
        const details: any[] = [];

        for (const net of adaptedNetworks) {
          const pubSettings = net.publishingSettings || {};
          const platform = (net.platform || net.name || '').toLowerCase();
          const isTikTok = platform.includes('tiktok');

          const isSingleImage = !hasVideo && mediaUrls.length === 1;
          const isPhotoCarousel = !hasVideo && mediaUrls.length > 1;

          let filters = pubSettings.contentFilter || 'none';
          if (!Array.isArray(filters)) {
            if (filters === 'only_reels') filters = ['single_video'];
            else if (filters === 'exclude_reels') filters = ['single_image', 'carousel', 'mixed_carousel'];
            else filters = ['single_image', 'single_video', 'carousel', 'mixed_carousel'];
          }

          if (isSingleVideo && !filters.includes('single_video')) continue;
          if (isSingleImage && !filters.includes('single_image')) continue;
          if (isPhotoCarousel && !filters.includes('carousel')) continue;
          if (isMixed && !filters.includes('mixed_carousel')) continue;

          let useSlideshow = false;
          let mode = pubSettings.slideshowMode || 'auto';

          const isAuto = !Array.isArray(mode) && mode !== 'never' && mode !== 'always';

          if (isAuto) {
            if (['reddit', 'tiktok', 'reels', 'youtube'].some(p => platform.includes(p))) {
              if (mediaUrls.length > 1) useSlideshow = true;
            } else if (['linkedin', 'pinterest'].some(p => platform.includes(p))) {
              if (isMixed && mediaUrls.length > 1) useSlideshow = true;
            }
          } else {
            if (!Array.isArray(mode)) {
              if (mode === 'always') mode = ['mixed_carousel', 'photo_carousel', 'single_image'];
              else mode = []; // never
            }

            if (isMixed && mode.includes('mixed_carousel')) useSlideshow = true;
            if (isPhotoCarousel && mode.includes('photo_carousel')) useSlideshow = true;
            if (isSingleImage && mode.includes('single_image')) useSlideshow = true;
          }

          // TikTok must receive exactly one video. Never send image/carousel file_ids to it.
          if (isTikTok && !isSingleVideo) {
            useSlideshow = true;
          }

          let currentFileIds: PostMyPostFileId[] = [];
          if (useSlideshow) {
             if (!fileIdsSlideshow) {
                let slideshowFile: SlideshowFile | null = null;
               try {
                  slideshowFile = await createSlideshowFile(mediaUrls, preparedMedia?.localFilesByIndex);
                  const fileId = await uploadFileToPostMyPost(slideshowFile.filePath, postMyPostToken, ppmProjectId, slideshowFile.fileName);
                  fileIdsSlideshow = [fileId];
                } catch (slideErr: unknown) {
                  const message = slideErr instanceof Error ? slideErr.message : String(slideErr);
                  console.error(`Slideshow creation failed for ${net.name} (${email}):`, message);
                  continue;
                } finally {
                  await slideshowFile?.cleanup();
                }
            }
            if (fileIdsSlideshow) currentFileIds = fileIdsSlideshow;
            else if (!currentFileIds.length) {
              console.error(`Slideshow file IDs are missing for ${net.name} (${email}); skipping network.`);
              continue;
            }
          } else {
             if (!fileIdsOriginal) {
                fileIdsOriginal = await uploadMediaUrlsToPostMyPost(mediaUrls, postMyPostToken, ppmProjectId, preparedMedia?.localFilesByIndex);
             }
             currentFileIds = fileIdsOriginal;
          }

          if (isTikTok && currentFileIds.length !== 1) {
            console.error(
              `Skipping TikTok ${net.name || net.accountId || 'account'} (${email}): expected exactly one video file, got ${currentFileIds.length}.`
            );
            continue;
          }

          const accountId = net.accountId;
          if (!accountId) continue;

          accountIds.push(accountId);
          const pubType = Number(pubSettings.publicationType || 1);
          const limitedText = await ensurePublicationTextLimits({
            network: {
              name: net.name,
              platform: net.platform,
              pmpChannelId: net.pmpChannelId,
            },
            title: net.adaptedTitle || "",
            content: net.adaptedText || post.caption || "",
            openAiKey,
            model: openAiModel,
            logContext: `${email} ${net.name || accountId}`,
          });
          net.adaptedTitle = limitedText.title;
          net.adaptedText = limitedText.content;
          net.textLimitAdjusted = Boolean(net.textLimitAdjusted || limitedText.shortened);
          net.textLimitPlatform = limitedText.platformLabel || limitedText.platform || net.textLimitPlatform || "";
          
          const detail: any = {
            account_id: accountId,
            publication_type: pubType,
            content: limitedText.content,
            file_ids: currentFileIds
          };

          if (limitedText.title) detail.title = limitedText.title;
          const effectivePinLink = pubSettings.pinterestLink || settings["PINTEREST_LINK"] || '';
          if (effectivePinLink && (net.platform || net.name).toLowerCase().includes('pinterest')) {
            detail.link = effectivePinLink;
          }
          if (isTikTok) {
            detail.tiktok_privacy_status = pubSettings.tiktokPrivacyStatus ?? 1;
            detail.tiktok_comment = pubSettings.tiktokComment ?? true;
            detail.tiktok_duet = pubSettings.tiktokDuet ?? true;
            detail.tiktok_stitch = pubSettings.tiktokStitch ?? true;
          }

          details.push(detail);
        }

        if (details.length === 0) continue;

        // Post to PostMyPost
        const payload: any = {
          project_id: ppmProjectId,
          account_ids: accountIds,
          publication_status: 5,
          post_at: new Date().toISOString(),
          details: details
        };

        try {
          await createPublication(payload, postMyPostToken);
          // Mark as posted permanently
          await addPostToTracker(email, post.postKey);
          console.log(`Successfully auto-posted ${post.postKey} to PMP. Tracker updated.`);

          // Update UI state so the user can see what was auto-posted
          try {
            // Update lastPost
            await firestore
              .collection("users")
              .doc(email)
              .collection("cache")
              .doc("lastPost")
              .set(post);

            // Update social networks with the adapted text
            const batch = firestore.batch();
            for (const net of adaptedNetworks) {
              if (net._docId) {
                const netRef = firestore
                  .collection("users")
                  .doc(email)
                  .collection("socialNetworks")
                  .doc(net._docId);
                batch.update(netRef, {
                  adaptedText: net.adaptedText || "",
                  adaptedTitle: net.adaptedTitle || "",
                  textLimitAdjusted: Boolean(net.textLimitAdjusted),
                  textLimitPlatform: net.textLimitPlatform || "",
                });
              }
            }
            await batch.commit();
            console.log(`Successfully updated UI state for auto-posted post ${post.postKey}`);
          } catch (uiErr: any) {
            console.error(`Failed to update UI state for ${post.postKey}:`, uiErr.message);
          }
        } catch (err: any) {
             const detailSummary = details.map((detail: any) => `${detail.account_id}:${detail.publication_type}`).join(",");
             console.error(`Failed to publish ${post.postKey} to PMP (details ${detailSummary}):`, err.message);
        }
        } finally {
          await preparedMedia?.cleanup();
        }
      }
    }

    return NextResponse.json({ 
      status: "success", 
      message: `Processed ${totalProcessed} users. Published ${totalPublished} posts.` 
    });

  } catch (error: any) {
    console.error("Cron Auto-Post Root Error:", error);
    return new NextResponse("Internal Server Error", { status: 500 });
  }
}
