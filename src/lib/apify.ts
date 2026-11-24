import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getBestVideoUrl, type InstagramPost } from '@/lib/instagram';

const APIFY_API_BASE = 'https://api.apify.com/v2';
const APIFY_INSTAGRAM_ACTOR = 'apify~instagram-scraper';
const APIFY_WINDOW_LIMIT = 12;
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

export interface ApifyClientOptions {
  fetchImpl?: typeof fetch;
  wait?: (ms: number) => Promise<unknown>;
  resolveVideoUrl?: (url: string) => Promise<string>;
  timeoutSec?: number;
}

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
    const contentLength = Number(res.headers.get('content-length') || 0);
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
