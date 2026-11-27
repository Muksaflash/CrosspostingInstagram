import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

type DownloadedMedia = {
  filePath: string;
  type: 'video' | 'image';
  index: number;
  isTempFile: boolean;
};

type MediaInfo = {
  width: number;
  height: number;
  duration: number;
  hasAudio: boolean;
};

export type SlideshowDimensions = {
  width: number;
  height: number;
};

export type SlideshowFile = {
  filePath: string;
  fileName: string;
  cleanup: () => Promise<void>;
};

const MEDIA_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const IMAGE_SLIDE_DURATION_SECONDS = 3.5;
const SLIDESHOW_FPS = '30';
const SLIDESHOW_VIDEO_TIMESCALE = '30000';
const SLIDESHOW_FFMPEG_THREADS = '2';
const SLIDESHOW_VIDEO_PRESET = 'superfast';
const AUDIO_SOURCE = 'anullsrc=channel_layout=stereo:sample_rate=44100';
export const MAX_SLIDESHOW_WIDTH = 1080;
export const MAX_SLIDESHOW_HEIGHT = 1920;

function execFileAsync(file: string, args: string[], timeout: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function isVideoUrl(url: string): boolean {
  const lower = url.toLowerCase().split('?')[0] || '';
  return /\.(mp4|mov|avi|webm)$/i.test(lower);
}

function getDownloadedMediaType(url: string, contentType: string): 'video' | 'image' {
  if (contentType.toLowerCase().startsWith('video/')) return 'video';
  if (isVideoUrl(url)) return 'video';
  return 'image';
}

function getMediaExtension(type: 'video' | 'image', contentType: string): string {
  if (type === 'video') return '.mp4';
  const lower = contentType.toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('webp')) return '.webp';
  return '.jpg';
}

function toEvenDimension(value: number): number {
  const rounded = Math.max(2, Math.floor(value || 2));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

/**
 * Clamps target slideshow dimensions to 1080x1920 while preserving aspect ratio
 * and ensuring both dimensions are even integers >= 2 for libx264 yuv420p.
 */
export function clampSlideshowDimensions(width: number, height: number): SlideshowDimensions {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 2;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 2;
  const scale = Math.min(1, MAX_SLIDESHOW_WIDTH / safeWidth, MAX_SLIDESHOW_HEIGHT / safeHeight);

  return {
    width: Math.min(MAX_SLIDESHOW_WIDTH, toEvenDimension(Math.round(safeWidth * scale))),
    height: Math.min(MAX_SLIDESHOW_HEIGHT, toEvenDimension(Math.round(safeHeight * scale))),
  };
}

function normalizeConcatPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
}

async function downloadMediaToTemp(url: string, dir: string, index: number): Promise<DownloadedMedia> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': MEDIA_USER_AGENT,
    },
  });

  if (!res.ok) {
    throw new Error(`Failed to download media ${index} (${res.status})`);
  }

  const contentType = res.headers.get('content-type') || '';
  const type = getDownloadedMediaType(url, contentType);
  const ext = getMediaExtension(type, contentType);
  const filePath = path.join(dir, `source_${String(index).padStart(3, '0')}${ext}`);
  await fs.writeFile(filePath, Buffer.from(await res.arrayBuffer()));

  return { filePath, type, index, isTempFile: true };
}

async function probeMediaInfo(filePath: string): Promise<MediaInfo> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=width,height,codec_type:format=duration',
    '-of', 'json',
    filePath,
  ], 20000);

  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ width?: number; height?: number; codec_type?: string }>;
    format?: { duration?: string };
  };
  const videoStream = parsed.streams?.find((stream) => stream.width && stream.height);
  if (!videoStream?.width || !videoStream?.height) {
    throw new Error(`Could not detect media dimensions for ${path.basename(filePath)}`);
  }

  return {
    width: videoStream.width,
    height: videoStream.height,
    duration: Math.max(0.1, Number(parsed.format?.duration || 0)),
    hasAudio: Boolean(parsed.streams?.some((stream) => stream.codec_type === 'audio')),
  };
}

function buildVideoFilter(dimensions: SlideshowDimensions): string {
  return [
    `scale=${dimensions.width}:${dimensions.height}:force_original_aspect_ratio=decrease`,
    `pad=${dimensions.width}:${dimensions.height}:(ow-iw)/2:(oh-ih)/2:black`,
    'setsar=1',
    'format=yuv420p',
  ].join(',');
}

function buildEncodingArgs(options?: {
  tuneStillImage?: boolean;
  enforceSegmentTiming?: boolean;
}): string[] {
  const args: string[] = [];
  if (options?.enforceSegmentTiming) {
    args.push('-r', SLIDESHOW_FPS);
  }
  args.push('-c:v', 'libx264', '-preset', SLIDESHOW_VIDEO_PRESET);
  if (options?.tuneStillImage) {
    args.push('-tune', 'stillimage');
  }
  args.push('-crf', '23', '-pix_fmt', 'yuv420p');
  if (options?.enforceSegmentTiming) {
    args.push('-video_track_timescale', SLIDESHOW_VIDEO_TIMESCALE);
  }
  args.push(
    '-threads', SLIDESHOW_FFMPEG_THREADS,
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '2'
  );
  return args;
}

async function createImageSegment(media: DownloadedMedia, dir: string, dimensions: SlideshowDimensions): Promise<string> {
  const segmentPath = path.join(dir, `segment_${String(media.index).padStart(3, '0')}.mp4`);

  await execFileAsync('ffmpeg', [
    '-y',
    '-loop', '1',
    '-t', String(IMAGE_SLIDE_DURATION_SECONDS),
    '-i', media.filePath,
    '-f', 'lavfi',
    '-t', String(IMAGE_SLIDE_DURATION_SECONDS),
    '-i', AUDIO_SOURCE,
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-vf', buildVideoFilter(dimensions),
    ...buildEncodingArgs({ tuneStillImage: true, enforceSegmentTiming: true }),
    '-shortest',
    segmentPath,
  ], 180000);

  return segmentPath;
}

async function createVideoSegment(media: DownloadedMedia, dir: string, dimensions: SlideshowDimensions): Promise<string> {
  const segmentPath = path.join(dir, `segment_${String(media.index).padStart(3, '0')}.mp4`);
  const info = await probeMediaInfo(media.filePath);
  const args = [
    '-y',
    '-i', media.filePath,
  ];

  if (!info.hasAudio) {
    args.push('-f', 'lavfi', '-t', String(info.duration), '-i', AUDIO_SOURCE);
  }

  args.push(
    '-map', '0:v:0',
    '-map', info.hasAudio ? '0:a:0' : '1:a:0',
    '-vf', buildVideoFilter(dimensions),
    ...buildEncodingArgs({ enforceSegmentTiming: true }),
    '-shortest',
    segmentPath
  );

  await execFileAsync('ffmpeg', args, 240000);
  return segmentPath;
}

async function createSegment(media: DownloadedMedia, dir: string, dimensions: SlideshowDimensions): Promise<string> {
  if (media.type === 'image') {
    return createImageSegment(media, dir, dimensions);
  }
  return createVideoSegment(media, dir, dimensions);
}

async function concatenateSegments(segmentPaths: string[], dir: string): Promise<string> {
  const listPath = path.join(dir, 'segments.txt');
  const outputPath = path.join(dir, 'slideshow.mp4');
  const listContent = segmentPaths
    .map((segmentPath) => `file '${normalizeConcatPath(segmentPath)}'`)
    .join('\n');
  await fs.writeFile(listPath, listContent);

  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listPath,
      '-c', 'copy',
      '-movflags', '+faststart',
      outputPath,
    ], 120000);
  } catch (copyError) {
    console.warn('Slideshow concat stream copy failed, falling back to re-encode:', copyError);
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listPath,
      ...buildEncodingArgs(),
      '-movflags', '+faststart',
      outputPath,
    ], 240000);
  }

  return outputPath;
}

export async function createSlideshowFile(
  urls: string[],
  localFilesByIndex?: Map<number, string>
): Promise<SlideshowFile> {
  if (!urls || !urls.length) throw new Error('No URLs for slideshow');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crosspost-slideshow-'));

  try {
    const downloaded = (await Promise.all(
      urls.map(async (url, index): Promise<DownloadedMedia | null> => {
        if (!url) return null;
        const localFile = localFilesByIndex?.get(index);
        if (localFile) {
          return { filePath: localFile, type: 'video', index, isTempFile: false };
        }
        return downloadMediaToTemp(url, tmpDir, index);
      })
    )).filter((media): media is DownloadedMedia => Boolean(media));

    if (!downloaded.length) throw new Error('No media downloaded');

    const baseMedia = downloaded.find((media) => media.type === 'video') || downloaded[0];
    const baseInfo = await probeMediaInfo(baseMedia.filePath);
    const dimensions = clampSlideshowDimensions(baseInfo.width, baseInfo.height);
    const resolvedTmpDir = path.resolve(tmpDir);
    const segmentPaths: string[] = [];

    for (const media of downloaded.sort((a, b) => a.index - b.index)) {
      segmentPaths.push(await createSegment(media, tmpDir, dimensions));
      if (media.isTempFile && path.resolve(path.dirname(media.filePath)) === resolvedTmpDir) {
        await fs.unlink(media.filePath).catch(() => undefined);
      }
    }

    const filePath = await concatenateSegments(segmentPaths, tmpDir);
    await Promise.all([
      ...segmentPaths.map((segmentPath) => fs.unlink(segmentPath).catch(() => undefined)),
      fs.unlink(path.join(tmpDir, 'segments.txt')).catch(() => undefined),
    ]);

    return {
      filePath,
      fileName: `slideshow_${Date.now()}.mp4`,
      cleanup: () => fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined),
    };
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
