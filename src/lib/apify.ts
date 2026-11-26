import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getBestVideoUrl, type InstagramPost } from '@/lib/instagram';

const APIFY_API_BASE = 'https://api.apify.com/v2';
const APIFY_INSTAGRAM_ACTOR = 'apify~instagram-scraper';
/**
 * Maximum recent profile posts fetched per feed check ("Fetch Latest" / hourly autopost).
 * 6 slots cover up to 3 Instagram pinned posts plus 3 fresh slots so older pinned posts never hide new ones.
 */
export const APIFY_WINDOW_LIMIT = 6;
const APIFY_MAX_JSON_BYTES = 4 * 1024 * 1024;
const APIFY_DEFAULT_TIMEOUT_SEC = 90;
const APIFY_MAX_CHARGE_USD = '0.10';
const ACTIVE_RUN_STATUSES = new Set(['READY', 'RUNNING', 'TIMING-OUT', 'ABORTING']);
const FAILED_RUN_STATUSES = new Set(['FAILED', 'TIMED-OUT', 'ABORTED']);
const SHORTCODE_RE = /^[A-Za-z0-9_-]{5,64}$/;
const USERNAME_RE = /^(?!\.)(?!.*\.\.)[A-Za-z0-9._]{1,30}(?<!\.)$/;
const RESERVED_PATHS = new Set(['p', 'reel', 'reels', 'tv', 'stories', 'explore', 'accounts']);
const MEDIA_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const ACTOR_PRICING_CACHE_TTL_MS = 60 * 60 * 1000;
const DEFAULT_APIFY_TIER_PRICES_USD: Record<string, number> = {
  FREE: 0.0027,
  BRONZE: 0.0023,
  SILVER: 0.0019,
  GOLD: 0.0015,
  PLATINUM: 0.0009,
  DIAMOND: 0.0005,
};
const APIFY_PLAN_TIER_MAP: Record<string, string> = {
  free: 'FREE',
  starter: 'BRONZE',
  bronze: 'BRONZE',
  personal: 'BRONZE',
  scale: 'SILVER',
  silver: 'SILVER',
  business: 'GOLD',
  gold: 'GOLD',
  platinum: 'PLATINUM',
  diamond: 'DIAMOND',
};

export interface ApifyClientOptions {
  fetchImpl?: typeof fetch;
  wait?: (ms: number) => Promise<unknown>;
  resolveVideoUrl?: (url: string) => Promise<string>;
  timeoutSec?: number;
}

export interface ApifyQuota {
  usedUsd: number;
  limitUsd: number;
  remainingUsd: number;
  pricePerPostUsd: number;
  estimatedPostsRemaining: number;
  estimatedFeedChecksRemaining: number;
  postsPerFeedCheck: number;
  estimatedRemainingChecks: number | null;
  windowLimit: number;
  planLabel: string;
  refreshDate: string | null;
}

type ActorPricingSnapshot = {
  tierPrices: Record<string, number>;
  minimalMaxTotalChargeUsd?: number;
};

let cachedActorTierPricing: { expiresAt: number; pricing: ActorPricingSnapshot } | null = null;

type ApifyRawItem = {
  id?: string | number | null;
  type?: string | null;
  shortCode?: string | null;
  url?: string | null;
  inputUrl?: string | null;
  ownerUsername?: string | null;
  coauthorProducers?: Array<{ username?: string | null }> | null;
  timestamp?: string | null;
  caption?: string | null;
  isPinned?: boolean | null;
  productType?: string | null;
  displayUrl?: string | null;
  videoUrl?: string | null;
  audioUrl?: string | null;
  childPosts?: ApifyRawItem[] | null;
};

function execFileAsync(file: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export function extractInstagramUsername(input: string): string {
  const trimmed = (input || '').trim().replace(/^@+/, '');
  if (!trimmed) {
    throw new Error('Invalid Instagram link: INSTAGRAM_URL is empty');
  }

  let candidate = trimmed;
  if (trimmed.includes('instagram.com') || /^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    } catch {
      throw new Error(`Invalid Instagram link: ${input}`);
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) {
      throw new Error(`Invalid Instagram link: ${input}`);
    }
    const firstSegment = parsed.pathname.split('/').filter(Boolean)[0] || '';
    if (!firstSegment || RESERVED_PATHS.has(firstSegment.toLowerCase())) {
      throw new Error(`Invalid Instagram profile URL: ${input}`);
    }
    candidate = firstSegment;
  } else {
    candidate = trimmed.split(/[/?#]/)[0] || '';
  }

  if (!USERNAME_RE.test(candidate) || candidate.toLowerCase() === 'username') {
    throw new Error(`Invalid Instagram profile username: ${candidate || input}`);
  }

  return candidate;
}

export function extractInstagramPostTarget(linkOrShortcode: string): { shortcode: string; directUrl: string } {
  const trimmed = (linkOrShortcode || '').trim();
  if (!trimmed) {
    throw new Error('Invalid Instagram link: empty link');
  }

  if (SHORTCODE_RE.test(trimmed) && !trimmed.includes('/')) {
    return {
      shortcode: trimmed,
      directUrl: `https://www.instagram.com/p/${trimmed}/`,
    };
  }

  const match = trimmed.match(/instagram\.com\/(?:[A-Za-z0-9._]+\/)?(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/i);
  const kindRaw = match?.[1]?.toLowerCase();
  const shortcode = match?.[2] || '';
  if (!shortcode || !SHORTCODE_RE.test(shortcode)) {
    throw new Error(`Invalid Instagram link: Could not find shortcode in ${linkOrShortcode}`);
  }

  const kind = kindRaw === 'reels' ? 'reel' : (kindRaw || 'p');
  return {
    shortcode,
    directUrl: `https://www.instagram.com/${kind}/${shortcode}/`,
  };
}

function profileMatchesRow(row: ApifyRawItem, expectedProfile?: string): boolean {
  if (!expectedProfile) return true;
  const target = expectedProfile.toLowerCase();
  const owner = typeof row.ownerUsername === 'string' ? row.ownerUsername.toLowerCase() : '';
  if (owner === target) return true;
  if (Array.isArray(row.coauthorProducers)) {
    return row.coauthorProducers.some(
      (producer) => typeof producer?.username === 'string' && producer.username.toLowerCase() === target
    );
  }
  return false;
}

function determineApifyPostType(items: Array<{ kind: 'video' | 'image' }>, productType?: string | null): string {
  const videoCount = items.filter((item) => item.kind === 'video').length;
  const imageCount = items.length - videoCount;
  if (items.length <= 1) {
    if (videoCount > 0) return 'Reels';
    return productType?.toLowerCase() === 'clips' ? 'Reels' : 'Photo';
  }
  if (videoCount > 0 && imageCount > 0) return 'Carousel Mixed';
  if (videoCount > 0) return 'Carousel Video';
  return 'Carousel Photo';
}

async function normalizeApifyRowToPost(
  row: ApifyRawItem,
  resolveVideoUrl: (url: string) => Promise<string>
): Promise<InstagramPost | null> {
  const shortcode = typeof row.shortCode === 'string' ? row.shortCode.trim() : '';
  if (!shortcode || !SHORTCODE_RE.test(shortcode)) return null;

  const timestampMs = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return null;
  const takenAt = Math.floor(timestampMs / 1000);

  const rawChildren =
    row.type === 'Sidecar' && Array.isArray(row.childPosts) && row.childPosts.length > 0
      ? row.childPosts
      : [row];

  const mediaUrls: string[] = [];
  const mediaAudioUrls: Array<string | null> = [];
  const kinds: Array<{ kind: 'video' | 'image' }> = [];

  for (const child of rawChildren) {
    const isVideo = child?.type === 'Video' || Boolean(child?.videoUrl && !child?.type);
    const rawUrl = isVideo ? child?.videoUrl : child?.displayUrl;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;

    if (isVideo) {
      const bestVideoUrl = await resolveVideoUrl(rawUrl.trim());
      mediaUrls.push(bestVideoUrl);
      const audio = typeof child?.audioUrl === 'string' && child.audioUrl.trim() ? child.audioUrl.trim() : null;
      mediaAudioUrls.push(audio);
      kinds.push({ kind: 'video' });
    } else {
      mediaUrls.push(rawUrl.trim());
      mediaAudioUrls.push(null);
      kinds.push({ kind: 'image' });
    }
  }

  if (!mediaUrls.length) return null;

  const username = typeof row.ownerUsername === 'string' ? row.ownerUsername : '';
  const postUrl =
    typeof row.url === 'string' && row.url.startsWith('https://')
      ? row.url
      : `https://www.instagram.com/p/${shortcode}/`;
  const imageUrl =
    (typeof row.displayUrl === 'string' && row.displayUrl) ||
    (typeof rawChildren[0]?.displayUrl === 'string' && rawChildren[0].displayUrl) ||
    mediaUrls[0];
  const rawId = row.id !== undefined && row.id !== null ? String(row.id).trim() : '';
  const hasAnyAudioUrl = mediaAudioUrls.some((u) => Boolean(u));

  const post: InstagramPost = {
    postKey: shortcode,
    shortcode,
    username,
    caption: typeof row.caption === 'string' ? row.caption : '',
    mediaUrls,
    type: determineApifyPostType(kinds, row.productType),
    imageUrl,
    postUrl,
    takenAt,
    ...(rawId ? { instagramMediaId: rawId } : {}),
    ...(hasAnyAudioUrl ? { mediaAudioUrls } : {}),
  };

  return post;
}

async function fetchApifyJson<T>(
  fetchImpl: typeof fetch,
  token: string,
  apiPath: string,
  init: RequestInit,
  timeoutMs = 20_000
): Promise<{ ok: boolean; status: number; data?: T }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${APIFY_API_BASE}${apiPath}`, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers || {}),
      },
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      return { ok: false, status: res.status };
    }
    const contentLength = Number(res.headers?.get?.('content-length') || 0);
    if (contentLength > APIFY_MAX_JSON_BYTES) {
      throw new Error('Apify response exceeded size limit');
    }
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > APIFY_MAX_JSON_BYTES) {
      throw new Error('Apify response exceeded size limit');
    }
    return { ok: true, status: res.status, data: JSON.parse(text) as T };
  } finally {
    clearTimeout(timer);
  }
}

async function runApifyInstagramActor(
  directUrl: string,
  resultsType: 'posts' | 'details',
  limit: number,
  apifyToken: string,
  options: ApifyClientOptions = {}
): Promise<ApifyRawItem[]> {
  const token = (apifyToken || '').trim();
  if (!token) {
    throw new Error('APIFY_TOKEN not configured in settings');
  }

  const fetchImpl = options.fetchImpl || fetch;
  const wait = options.wait || sleep;
  const timeoutSec = options.timeoutSec || APIFY_DEFAULT_TIMEOUT_SEC;
  const deadlineMs = Date.now() + (timeoutSec + 15) * 1000;

  const params = new URLSearchParams({
    timeout: String(timeoutSec),
    maxItems: String(limit),
    maxTotalChargeUsd: APIFY_MAX_CHARGE_USD,
    restartOnError: 'false',
  });

  type RunData = { id?: string; status?: string; defaultDatasetId?: string };
  type RunEnvelope = { data?: RunData };
  const started = await fetchApifyJson<RunEnvelope>(
    fetchImpl,
    token,
    `/acts/${APIFY_INSTAGRAM_ACTOR}/runs?${params.toString()}`,
    {
      method: 'POST',
      body: JSON.stringify({
        directUrls: [directUrl],
        resultsType,
        resultsLimit: limit,
      }),
    },
    25_000
  );

  if (!started.ok) {
    if (started.status === 401 || started.status === 403) {
      throw new Error(`Apify authentication error (${started.status}): check APIFY_TOKEN`);
    }
    if (started.status === 402) {
      throw new Error('Apify quota/billing limit reached (402)');
    }
    throw new Error(`Apify API error: ${started.status}`);
  }

  let run: RunData | undefined = started.data?.data;
  const runId = run?.id;
  if (!runId || !/^[A-Za-z0-9]{1,64}$/.test(runId)) {
    throw new Error('Apify did not return a valid run ID');
  }

  while (run?.status && ACTIVE_RUN_STATUSES.has(run.status)) {
    if (Date.now() + 1_000 >= deadlineMs) {
      throw new Error('Apify actor run timed out');
    }
    await wait(1_000);
    const polled: { ok: boolean; status: number; data?: RunEnvelope } = await fetchApifyJson<RunEnvelope>(
      fetchImpl,
      token,
      `/actor-runs/${runId}?waitForFinish=8`,
      { method: 'GET' },
      20_000
    );
    if (!polled.ok || polled.data?.data?.id !== runId) {
      throw new Error(`Apify run status check failed (${polled.status})`);
    }
    run = polled.data?.data;
  }

  if (!run?.status || FAILED_RUN_STATUSES.has(run.status) || run.status !== 'SUCCEEDED') {
    throw new Error(`Apify actor run finished with status ${run?.status || 'UNKNOWN'}`);
  }

  const datasetId = run.defaultDatasetId;
  if (!datasetId || !/^[A-Za-z0-9]{1,64}$/.test(datasetId)) {
    throw new Error('Apify run finished without dataset ID');
  }

  const fields = [
    'id',
    'type',
    'shortCode',
    'url',
    'inputUrl',
    'ownerUsername',
    'coauthorProducers',
    'timestamp',
    'caption',
    'isPinned',
    'productType',
    'dimensionsWidth',
    'dimensionsHeight',
    'displayUrl',
    'videoUrl',
    'audioUrl',
    'childPosts',
    'carouselImageCount',
  ].join(',');

  const itemsRes = await fetchApifyJson<ApifyRawItem[]>(
    fetchImpl,
    token,
    `/datasets/${datasetId}/items?format=json&limit=${limit}&fields=${fields}`,
    { method: 'GET' },
    20_000
  );

  if (!itemsRes.ok || !Array.isArray(itemsRes.data)) {
    throw new Error(`Apify dataset read failed (${itemsRes.status})`);
  }

  return itemsRes.data;
}

/** Fetches up to APIFY_WINDOW_LIMIT (6: 3 pinned + 3 fresh slots) recent posts from an Instagram profile. */
export async function getRecentInstagramPostsViaApify(
  instagramUrl: string,
  apifyToken: string,
  options: ApifyClientOptions = {}
): Promise<{ posts: InstagramPost[] }> {
  const profile = extractInstagramUsername(instagramUrl);
  const rows = await runApifyInstagramActor(
    `https://www.instagram.com/${profile}/`,
    'posts',
    APIFY_WINDOW_LIMIT,
    apifyToken,
    options
  );

  if (!rows.length) {
    throw new Error('Empty response from Instagram API');
  }

  const resolveVideoUrl = options.resolveVideoUrl || getBestVideoUrl;
  const seen = new Set<string>();
  const posts: InstagramPost[] = [];

  for (const row of rows) {
    if (!row || !profileMatchesRow(row, profile)) continue;
    const post = await normalizeApifyRowToPost(row, resolveVideoUrl);
    if (!post || seen.has(post.shortcode)) continue;
    seen.add(post.shortcode);
    posts.push(post);
  }

  if (!posts.length) {
    throw new Error('Empty response from Instagram API');
  }

  // Sort strictly by takenAt descending so pinned older posts never shadow newer posts.
  posts.sort((a, b) => b.takenAt - a.takenAt || b.shortcode.localeCompare(a.shortcode));
  return { posts };
}

export async function getLatestInstagramPostViaApify(
  instagramUrl: string,
  apifyToken: string,
  options: ApifyClientOptions = {}
): Promise<{ post: InstagramPost }> {
  const { posts } = await getRecentInstagramPostsViaApify(instagramUrl, apifyToken, options);
  return { post: posts[0] };
}

export async function getInstagramPostByLinkViaApify(
  linkOrShortcode: string,
  apifyToken: string,
  options: ApifyClientOptions = {}
): Promise<{ post: InstagramPost }> {
  const { shortcode, directUrl } = extractInstagramPostTarget(linkOrShortcode);
  const rows = await runApifyInstagramActor(directUrl, 'details', 1, apifyToken, options);
  if (!rows.length) {
    throw new Error('Instagram link not found');
  }

  const resolveVideoUrl = options.resolveVideoUrl || getBestVideoUrl;
  const matching = rows.find((row) => row?.shortCode === shortcode) || rows[0];
  const post = await normalizeApifyRowToPost(matching, resolveVideoUrl);
  if (!post) {
    throw new Error('Instagram link not found');
  }

  return { post };
}

async function downloadStreamToFile(url: string, targetPath: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': MEDIA_USER_AGENT },
  });
  if (!res.ok) {
    throw new Error(`Failed to download Instagram stream (${res.status})`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length) {
    throw new Error('Downloaded Instagram stream is empty');
  }
  await fs.writeFile(targetPath, buffer);
}

export async function muxInstagramVideoAndAudio(
  videoUrl: string,
  audioUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ig-apify-mux-'));
  const cleanup = () => fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);

  try {
    const videoPath = path.join(tmpDir, 'video.mp4');
    const audioPath = path.join(tmpDir, 'audio.mp4');
    const outPath = path.join(tmpDir, 'combined.mp4');

    await Promise.all([
      downloadStreamToFile(videoUrl, videoPath, fetchImpl),
      downloadStreamToFile(audioUrl, audioPath, fetchImpl),
    ]);

    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-nostdin',
          '-y',
          '-v',
          'error',
          '-i',
          videoPath,
          '-i',
          audioPath,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c',
          'copy',
          '-map_metadata',
          '-1',
          '-movflags',
          '+faststart',
          outPath,
        ],
        45_000
      );
    } catch {
      // Fallback to fast H.264/AAC mux if stream copy fails on container mismatch
      await execFileAsync(
        'ffmpeg',
        [
          '-nostdin',
          '-y',
          '-v',
          'error',
          '-i',
          videoPath,
          '-i',
          audioPath,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          outPath,
        ],
        120_000
      );
    }

    const stat = await fs.stat(outPath);
    if (!stat.size) {
      throw new Error('Muxed Instagram MP4 is empty');
    }

    return { filePath: outPath, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

type ApifyLimitsResponse = {
  data?: {
    monthlyUsageCycle?: { endAt?: string | null } | null;
    limits?: { maxMonthlyUsageUsd?: number | null } | null;
    current?: { monthlyUsageUsd?: number | null } | null;
  } | null;
};

type ApifyMeResponse = {
  data?: {
    plan?: {
      id?: string | null;
      tier?: string | null;
      monthlyUsageCreditsUsd?: number | null;
    } | null;
  } | null;
};

type ApifyActorPricingInfo = {
  startedAt?: string | null;
  minimalMaxTotalChargeUsd?: number | null;
  pricingPerEvent?: {
    actorChargeEvents?: {
      result?: {
        minimalMaxTotalChargeUsd?: number | null;
        eventTieredPricingUsd?: Record<string, { tieredEventPriceUsd?: number | null } | null> | null;
      } | null;
    } | null;
  } | null;
};

type ApifyActorResponse = {
  data?: {
    pricingInfos?: ApifyActorPricingInfo[] | null;
  } | null;
};

async function safeFetchApifyJson<T>(
  fetchImpl: typeof fetch,
  token: string,
  apiPath: string
): Promise<{ ok: boolean; status: number; data?: T }> {
  try {
    return await fetchApifyJson<T>(fetchImpl, token, apiPath, { method: 'GET' }, 15_000);
  } catch {
    return { ok: false, status: 0 };
  }
}

function resolveApifyPlanTier(plan?: { id?: string | null; tier?: string | null } | null): string {
  const rawTier = typeof plan?.tier === 'string' ? plan.tier.trim().toLowerCase() : '';
  if (rawTier && APIFY_PLAN_TIER_MAP[rawTier]) {
    return APIFY_PLAN_TIER_MAP[rawTier];
  }
  const rawId = typeof plan?.id === 'string' ? plan.id.trim().toLowerCase() : '';
  if (rawId && APIFY_PLAN_TIER_MAP[rawId]) {
    return APIFY_PLAN_TIER_MAP[rawId];
  }
  return 'FREE';
}

function formatApifyRefreshDate(endAt: unknown): string | null {
  if (typeof endAt !== 'string' || !endAt.trim()) return null;
  const timestampMs = Date.parse(endAt);
  if (!Number.isFinite(timestampMs)) return null;
  const date = new Date(timestampMs);
  const day = String(date.getUTCDate()).padStart(2, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${day}.${month}`;
}

function selectLatestPricingInfo(pricingInfos: ApifyActorPricingInfo[]): ApifyActorPricingInfo | null {
  if (!pricingInfos.length) return null;
  const now = Date.now();
  const active = pricingInfos.filter((info) => {
    if (!info || typeof info !== 'object') return false;
    if (!info.startedAt) return true;
    const startedMs = Date.parse(info.startedAt);
    return Number.isFinite(startedMs) && startedMs <= now;
  });
  if (!active.length) {
    return pricingInfos[pricingInfos.length - 1] ?? null;
  }
  return active.reduce((latest, current) => {
    const latestMs = latest?.startedAt ? Date.parse(latest.startedAt) : -Infinity;
    const currentMs = current?.startedAt ? Date.parse(current.startedAt) : -Infinity;
    return currentMs >= latestMs ? current : latest;
  });
}

function parseActorPricing(actorPayload?: ApifyActorResponse | null): ActorPricingSnapshot | null {
  const pricingInfos = actorPayload?.data?.pricingInfos;
  if (!Array.isArray(pricingInfos) || !pricingInfos.length) return null;

  const selected = selectLatestPricingInfo(pricingInfos);
  if (!selected) return null;

  const resultEvent = selected.pricingPerEvent?.actorChargeEvents?.result;
  const tieredMap = resultEvent?.eventTieredPricingUsd;
  const tierPrices: Record<string, number> = {};

  if (tieredMap && typeof tieredMap === 'object') {
    for (const [tierKey, entry] of Object.entries(tieredMap)) {
      const price = entry?.tieredEventPriceUsd;
      if (typeof price === 'number' && Number.isFinite(price) && price > 0) {
        tierPrices[tierKey.toUpperCase()] = price;
      }
    }
  }

  const rawMinCharge = selected.minimalMaxTotalChargeUsd ?? resultEvent?.minimalMaxTotalChargeUsd;
  const minimalMaxTotalChargeUsd =
    typeof rawMinCharge === 'number' && Number.isFinite(rawMinCharge) && rawMinCharge > 0
      ? rawMinCharge
      : undefined;

  if (!Object.keys(tierPrices).length && minimalMaxTotalChargeUsd === undefined) {
    return null;
  }

  return { tierPrices, minimalMaxTotalChargeUsd };
}

function computeEstimatedRemainingChecks(
  estimatedRemainingPosts: number | null,
  windowLimit: number = APIFY_WINDOW_LIMIT
): number | null {
  if (estimatedRemainingPosts === null || !Number.isFinite(estimatedRemainingPosts)) {
    return null;
  }
  return Math.floor(estimatedRemainingPosts / windowLimit);
}

/** Fetches Apify monthly credit usage and converts remaining USD budget into estimated Instagram posts and feed checks. */
export async function getApifyQuota(
  apifyToken: string,
  options: Pick<ApifyClientOptions, 'fetchImpl'> = {}
): Promise<ApifyQuota | null> {
  const token = (apifyToken || '').trim();
  if (!token) return null;

  const fetchImpl = options.fetchImpl || fetch;
  const usePricingCache = !options.fetchImpl;
  const cachedPricing =
    usePricingCache && cachedActorTierPricing && cachedActorTierPricing.expiresAt > Date.now()
      ? cachedActorTierPricing.pricing
      : null;

  const [limitsRes, meRes, actorRes] = await Promise.all([
    safeFetchApifyJson<ApifyLimitsResponse>(fetchImpl, token, '/users/me/limits'),
    safeFetchApifyJson<ApifyMeResponse>(fetchImpl, token, '/users/me'),
    cachedPricing
      ? Promise.resolve(null)
      : safeFetchApifyJson<ApifyActorResponse>(fetchImpl, token, `/acts/${APIFY_INSTAGRAM_ACTOR}`),
  ]);

  const limitsData = limitsRes.ok ? limitsRes.data?.data : null;
  const maxMonthlyUsageRaw = limitsData?.limits?.maxMonthlyUsageUsd;
  const currentMonthlyUsageRaw = limitsData?.current?.monthlyUsageUsd;

  if (
    !limitsData ||
    typeof maxMonthlyUsageRaw !== 'number' ||
    !Number.isFinite(maxMonthlyUsageRaw) ||
    typeof currentMonthlyUsageRaw !== 'number' ||
    !Number.isFinite(currentMonthlyUsageRaw)
  ) {
    console.warn(`Apify quota unavailable: invalid or missing limits response (status=${limitsRes.status})`);
    return null;
  }

  const plan = meRes.ok ? meRes.data?.data?.plan : null;
  const tier = resolveApifyPlanTier(plan);
  const planLabel =
    (typeof plan?.id === 'string' && plan.id.trim()) ||
    (typeof plan?.tier === 'string' && plan.tier.trim()) ||
    'Free';

  let pricing = cachedPricing;
  if (!pricing && actorRes?.ok) {
    pricing = parseActorPricing(actorRes.data);
    if (pricing && usePricingCache) {
      cachedActorTierPricing = {
        expiresAt: Date.now() + ACTOR_PRICING_CACHE_TTL_MS,
        pricing,
      };
    }
  }

  const pricePerPostUsd =
    pricing?.tierPrices[tier] ??
    pricing?.minimalMaxTotalChargeUsd ??
    DEFAULT_APIFY_TIER_PRICES_USD[tier] ??
    DEFAULT_APIFY_TIER_PRICES_USD.FREE;

  const rawPlanCredits = Number(plan?.monthlyUsageCreditsUsd);
  const planCredits = Number.isFinite(rawPlanCredits) && rawPlanCredits > 0 ? rawPlanCredits : 0;
  const maxCap = maxMonthlyUsageRaw > 0 ? maxMonthlyUsageRaw : 0;
  const limitUsd =
    planCredits > 0 && maxCap > 0
      ? Math.min(planCredits, maxCap)
      : planCredits > 0
        ? planCredits
        : maxCap;

  const usedUsd = Math.max(0, Number(currentMonthlyUsageRaw) || 0);
  const remainingUsd = Math.max(0, Number((limitUsd - usedUsd).toFixed(6)));
  const estimatedPostsRemaining = pricePerPostUsd > 0 ? Math.floor(remainingUsd / pricePerPostUsd) : 0;
  const windowLimit = APIFY_WINDOW_LIMIT;
  const postsPerFeedCheck = windowLimit;
  const estimatedRemainingChecks = computeEstimatedRemainingChecks(estimatedPostsRemaining, windowLimit);
  const estimatedFeedChecksRemaining = estimatedRemainingChecks ?? 0;
  const refreshDate = formatApifyRefreshDate(limitsData.monthlyUsageCycle?.endAt);

  return {
    usedUsd,
    limitUsd,
    remainingUsd,
    pricePerPostUsd,
    estimatedPostsRemaining,
    estimatedFeedChecksRemaining,
    postsPerFeedCheck,
    estimatedRemainingChecks,
    windowLimit,
    planLabel,
    refreshDate,
  };
}
