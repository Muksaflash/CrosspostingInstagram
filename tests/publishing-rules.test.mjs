import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import { Module, createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = fileURLToPath(new URL('../', import.meta.url));

function loadTs(relative, mocks = {}) {
  const filename = path.join(root, relative);
  const output = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = new Module(filename);
  mod.filename = filename;
  mod.require = (id) => {
    if (Object.hasOwn(mocks, id)) return mocks[id];
    return require(id);
  };
  mod._compile(output, filename);
  return mod.exports;
}

const platformTextLimits = loadTs('src/lib/platformTextLimits.ts');
const rules = loadTs('src/lib/publishingRules.ts', {
  '@/lib/platformTextLimits': platformTextLimits,
});
const { clampSlideshowDimensions, createSlideshowFile } = loadTs('src/lib/slideshow.ts');

function execFileAsync(file, args, timeout = 30000) {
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

async function hasFfmpegToolchain() {
  try {
    await execFileAsync('ffmpeg', ['-version'], 10000);
    await execFileAsync('ffprobe', ['-version'], 10000);
    return true;
  } catch {
    return false;
  }
}

const mediaSamples = {
  single_image: rules.classifyPostMedia(['https://cdn.example/photo.jpg?size=large']),
  single_video: rules.classifyPostMedia(['https://cdn.example/reel.mp4?token=123']),
  carousel: rules.classifyPostMedia([
    'https://cdn.example/1.jpg',
    'https://cdn.example/2.png?dl=1',
  ]),
  video_carousel: rules.classifyPostMedia([
    'https://cdn.example/1.mp4',
    'https://cdn.example/2.MOV?v=2',
  ]),
  mixed_carousel: rules.classifyPostMedia([
    'https://cdn.example/1.jpg',
    'https://cdn.example/2.webm',
  ]),
};

test('isVideoMediaUrl detects supported video extensions with or without query strings', () => {
  for (const ext of ['mp4', 'mov', 'avi', 'webm', 'MP4']) {
    assert.equal(rules.isVideoMediaUrl(`https://cdn.example/clip.${ext}`), true);
    assert.equal(rules.isVideoMediaUrl(`https://cdn.example/clip.${ext}?dl=1`), true);
  }
  assert.equal(rules.isVideoMediaUrl('https://cdn.example/image.jpg?format=mp4'), false);
  assert.equal(rules.isVideoMediaUrl('https://cdn.example/image.png'), false);
});

test('classifyPostMedia classifies all 5 media shapes and empty input accurately', () => {
  assert.deepEqual(mediaSamples.single_image, {
    hasVideo: false,
    hasImage: true,
    isSingleVideo: false,
    isSingleImage: true,
    isPhotoCarousel: false,
    isVideoCarousel: false,
    isMixed: false,
  });

  assert.deepEqual(mediaSamples.single_video, {
    hasVideo: true,
    hasImage: false,
    isSingleVideo: true,
    isSingleImage: false,
    isPhotoCarousel: false,
    isVideoCarousel: false,
    isMixed: false,
  });

  assert.deepEqual(mediaSamples.carousel, {
    hasVideo: false,
    hasImage: true,
    isSingleVideo: false,
    isSingleImage: false,
    isPhotoCarousel: true,
    isVideoCarousel: false,
    isMixed: false,
  });

  assert.deepEqual(mediaSamples.video_carousel, {
    hasVideo: true,
    hasImage: false,
    isSingleVideo: false,
    isSingleImage: false,
    isPhotoCarousel: false,
    isVideoCarousel: true,
    isMixed: false,
  });

  assert.deepEqual(mediaSamples.mixed_carousel, {
    hasVideo: true,
    hasImage: true,
    isSingleVideo: false,
    isSingleImage: false,
    isPhotoCarousel: false,
    isVideoCarousel: false,
    isMixed: true,
  });

  assert.deepEqual(rules.classifyPostMedia([]), {
    hasVideo: false,
    hasImage: false,
    isSingleVideo: false,
    isSingleImage: false,
    isPhotoCarousel: false,
    isVideoCarousel: false,
    isMixed: false,
  });
});

test('normalizeContentFilters and matchesContentFilter handle all 5 types including video_carousel', () => {
  assert.deepEqual(rules.ALL_CONTENT_FILTERS, [
    'single_image',
    'single_video',
    'carousel',
    'video_carousel',
    'mixed_carousel',
  ]);
  assert.deepEqual(rules.normalizeContentFilters(undefined), [...rules.ALL_CONTENT_FILTERS]);
  assert.deepEqual(rules.normalizeContentFilters('none'), [...rules.ALL_CONTENT_FILTERS]);
  assert.deepEqual(rules.normalizeContentFilters('only_reels'), ['single_video']);
  assert.deepEqual(rules.normalizeContentFilters('exclude_reels'), [
    'single_image',
    'carousel',
    'video_carousel',
    'mixed_carousel',
  ]);

  for (const type of rules.ALL_CONTENT_FILTERS) {
    assert.equal(rules.matchesContentFilter(mediaSamples[type], undefined), true);
    assert.equal(rules.matchesContentFilter(mediaSamples[type], 'none'), true);
    assert.equal(rules.matchesContentFilter(mediaSamples[type], 'only_reels'), type === 'single_video');
    assert.equal(rules.matchesContentFilter(mediaSamples[type], 'exclude_reels'), type !== 'single_video');
    assert.equal(rules.matchesContentFilter(mediaSamples[type], []), false);
  }

  // Carousel Video specific checks
  const withoutVideoCarousel = ['single_image', 'single_video', 'carousel', 'mixed_carousel'];
  assert.equal(rules.matchesContentFilter(mediaSamples.video_carousel, withoutVideoCarousel), false);
  assert.equal(rules.matchesContentFilter(mediaSamples.video_carousel, ['video_carousel']), true);
  assert.equal(rules.matchesContentFilter(mediaSamples.carousel, ['video_carousel']), false);
  assert.equal(rules.matchesContentFilter(mediaSamples.single_video, ['video_carousel']), false);
  assert.equal(rules.matchesContentFilter(mediaSamples.mixed_carousel, ['video_carousel']), false);

  // Empty media never matches
  assert.equal(rules.matchesContentFilter(rules.classifyPostMedia([]), 'none'), false);
});

test('isTikTokNetwork and isPinterestNetwork detect by platform, name, and pmpChannelId', () => {
  assert.equal(rules.isTikTokNetwork({ platform: 'tiktok' }), true);
  assert.equal(rules.isTikTokNetwork({ name: 'My TikTok' }), true);
  assert.equal(rules.isTikTokNetwork({ pmpChannelId: 9, name: 'My Blog' }), true);
  assert.equal(rules.isTikTokNetwork({ pmpChannelId: '9', name: 'Renamed' }), true);
  assert.equal(rules.isTikTokNetwork({ pmpChannelId: 2, name: 'VK Page' }), false);

  assert.equal(rules.isPinterestNetwork({ platform: 'pinterest' }), true);
  assert.equal(rules.isPinterestNetwork({ name: 'Design Pinterest' }), true);
  assert.equal(rules.isPinterestNetwork({ pmpChannelId: 7, name: 'Inspiration' }), true);
  assert.equal(rules.isPinterestNetwork({ pmpChannelId: '7', name: 'Renamed' }), true);
  assert.equal(rules.isPinterestNetwork({ pmpChannelId: 6, name: 'Telegram' }), false);
});

test('shouldUseSlideshow covers auto, always, never, custom arrays, TikTok force, and renamed pmpChannelId accounts', () => {
  const vk = { pmpChannelId: 2, platform: 'vk', name: 'VK Group' };
  const youtube = { pmpChannelId: 16, name: 'Main Channel' };
  const reddit = { pmpChannelId: 14, name: 'Subreddit' };
  const linkedin = { pmpChannelId: 8, name: 'Company Page' };
  const pinterest = { pmpChannelId: 7, name: 'Boards' };
  const renamedTikTok = { pmpChannelId: 9, name: 'My Blog' };

  // auto mode
  for (const net of [youtube, reddit]) {
    assert.equal(rules.shouldUseSlideshow(mediaSamples.single_image, 'auto', net), false);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.single_video, 'auto', net), false);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.carousel, 'auto', net), true);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.video_carousel, 'auto', net), true);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.mixed_carousel, 'auto', net), true);
  }
  for (const net of [linkedin, pinterest]) {
    assert.equal(rules.shouldUseSlideshow(mediaSamples.single_image, undefined, net), false);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.single_video, undefined, net), false);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.carousel, undefined, net), false);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.video_carousel, undefined, net), false);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.mixed_carousel, undefined, net), true);
  }
  for (const type of rules.ALL_CONTENT_FILTERS) {
    assert.equal(rules.shouldUseSlideshow(mediaSamples[type], 'auto', vk), false);
  }

  // always mode
  assert.equal(rules.shouldUseSlideshow(mediaSamples.single_image, 'always', vk), true);
  assert.equal(rules.shouldUseSlideshow(mediaSamples.carousel, 'always', vk), true);
  assert.equal(rules.shouldUseSlideshow(mediaSamples.video_carousel, 'always', vk), true);
  assert.equal(rules.shouldUseSlideshow(mediaSamples.mixed_carousel, 'always', vk), true);
  assert.equal(rules.shouldUseSlideshow(mediaSamples.single_video, 'always', vk), false);

  // never mode on non-TikTok platforms
  for (const type of rules.ALL_CONTENT_FILTERS) {
    assert.equal(rules.shouldUseSlideshow(mediaSamples[type], 'never', youtube), false);
    assert.equal(rules.shouldUseSlideshow(mediaSamples[type], 'never', vk), false);
  }

  // custom array mode including video_carousel
  assert.equal(rules.shouldUseSlideshow(mediaSamples.video_carousel, ['video_carousel'], vk), true);
  assert.equal(rules.shouldUseSlideshow(mediaSamples.carousel, ['video_carousel'], vk), false);
  assert.equal(rules.shouldUseSlideshow(mediaSamples.mixed_carousel, ['video_carousel'], vk), false);
  assert.equal(rules.shouldUseSlideshow(mediaSamples.single_image, ['video_carousel'], vk), false);
  assert.equal(rules.shouldUseSlideshow(mediaSamples.single_image, ['single_image'], vk), true);
  assert.equal(rules.shouldUseSlideshow(mediaSamples.carousel, ['photo_carousel', 'mixed_carousel'], vk), true);
  assert.equal(rules.shouldUseSlideshow(mediaSamples.video_carousel, ['photo_carousel', 'mixed_carousel'], vk), false);

  // TikTok (including renamed pmpChannelId: 9) forces slideshow for everything except single_video, even when 'never'
  for (const net of [{ platform: 'tiktok', name: 'TT' }, renamedTikTok]) {
    assert.equal(rules.shouldUseSlideshow(mediaSamples.single_image, 'never', net), true);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.carousel, 'never', net), true);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.video_carousel, 'never', net), true);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.mixed_carousel, [], net), true);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.single_video, 'never', net), false);
    assert.equal(rules.shouldUseSlideshow(mediaSamples.single_video, 'always', net), false);
  }
});

test('resolveEffectivePublicationType falls back to regular post (1) when Clips/Shorts/Reels (4) receives non-single-video payload', () => {
  // Non-video or multi-item payloads without slideshow must downgrade 4 -> 1
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_image, false, 4), 1);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.carousel, false, 4), 1);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.video_carousel, false, 4), 1);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.mixed_carousel, false, 4), 1);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_image, false, '4'), 1);

  // Slideshow converts non-single-video payloads into a single video file, keeping 4
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_image, true, 4), 4);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.carousel, true, 4), 4);

  // Single video keeps requested type (4 or 1)
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_video, false, 4), 4);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_video, false, '4'), 4);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_video, false, 1), 1);

  // Undefined, null, zero, or invalid values default to 1
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_video, false, undefined), 1);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_video, false, null), 1);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_video, false, 0), 1);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_video, false, -1), 1);
  assert.equal(rules.resolveEffectivePublicationType(mediaSamples.single_video, false, 'abc'), 1);
});

test('clampSlideshowDimensions caps oversized dimensions within 1080x1920 with even >= 2 dims', () => {
  assert.deepEqual(clampSlideshowDimensions(2160, 2700), { width: 1080, height: 1350 });
  assert.deepEqual(clampSlideshowDimensions(1080, 1920), { width: 1080, height: 1920 });
  assert.deepEqual(clampSlideshowDimensions(3000, 1000), { width: 1080, height: 360 });
  assert.deepEqual(clampSlideshowDimensions(1000, 3000), { width: 640, height: 1920 });
  assert.deepEqual(clampSlideshowDimensions(1079, 1919), { width: 1078, height: 1918 });
  assert.deepEqual(clampSlideshowDimensions(320, 240), { width: 320, height: 240 });
  assert.deepEqual(clampSlideshowDimensions(1, 1), { width: 2, height: 2 });
});

test('createSlideshowFile merges mixed PNG + MP4 (with 440Hz audio) + PNG via ffmpeg', async (t) => {
  if (!(await hasFfmpegToolchain())) {
    t.skip('ffmpeg or ffprobe is not available on this machine');
    return;
  }

  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-slideshow-media-'));
  let server;
  let slideshow;

  try {
    const img1Path = path.join(mediaDir, 'slide1.png');
    const vid2Path = path.join(mediaDir, 'clip2.mp4');
    const img3Path = path.join(mediaDir, 'slide3.png');

    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x240:d=0.1', '-frames:v', '1', img1Path,
    ]);
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1.2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '44100', '-ac', '2',
      '-shortest', vid2Path,
    ]);
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x240:d=0.1', '-frames:v', '1', img3Path,
    ]);

    const files = new Map([
      ['/slide1.png', { body: await fs.readFile(img1Path), contentType: 'image/png' }],
      ['/clip2.mp4', { body: await fs.readFile(vid2Path), contentType: 'video/mp4' }],
      ['/slide3.png', { body: await fs.readFile(img3Path), contentType: 'image/png' }],
    ]);

    server = http.createServer((req, res) => {
      const entry = files.get(req.url || '');
      if (!entry) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'Content-Type': entry.contentType });
      res.end(entry.body);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    slideshow = await createSlideshowFile([
      `${baseUrl}/slide1.png`,
      `${baseUrl}/clip2.mp4`,
      `${baseUrl}/slide3.png`,
    ]);

    const stat = await fs.stat(slideshow.filePath);
    assert.ok(stat.size > 0);
    assert.match(slideshow.fileName, /^slideshow_\d+\.mp4$/);
    assert.deepEqual(await fs.readdir(path.dirname(slideshow.filePath)), ['slideshow.mp4']);

    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,width,height:format=duration',
      '-of', 'json',
      slideshow.filePath,
    ]);
    const probed = JSON.parse(stdout);
    const videoStream = probed.streams?.find((s) => s.codec_type === 'video');
    const audioStream = probed.streams?.find((s) => s.codec_type === 'audio');

    assert.ok(videoStream, 'Expected video stream in output slideshow');
    assert.equal(videoStream.width, 320);
    assert.equal(videoStream.height, 240);
    assert.ok(audioStream, 'Expected audio stream in output slideshow');
    assert.ok(Number(probed.format?.duration) >= 7.0, `Expected duration >= 7s, got ${probed.format?.duration}`);

    const createdPath = slideshow.filePath;
    await slideshow.cleanup();
    slideshow = null;
    await assert.rejects(() => fs.stat(createdPath));

    // Verify oversized image clamping (2160x2700 -> 1080x1350), temp cleanup, and preservation of localFilesByIndex
    const bigImgPath = path.join(mediaDir, 'big-slide.png');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=yellow:s=2160x2700:d=0.1', '-frames:v', '1', bigImgPath,
    ]);
    files.set('/big-slide.png', { body: await fs.readFile(bigImgPath), contentType: 'image/png' });

    slideshow = await createSlideshowFile([`${baseUrl}/big-slide.png`]);
    assert.deepEqual(await fs.readdir(path.dirname(slideshow.filePath)), ['slideshow.mp4']);
    const { stdout: bigStdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,width,height',
      '-of', 'json',
      slideshow.filePath,
    ]);
    const bigProbed = JSON.parse(bigStdout);
    const bigVideo = bigProbed.streams?.find((s) => s.codec_type === 'video');
    assert.equal(bigVideo?.width, 1080);
    assert.equal(bigVideo?.height, 1350);
    await slideshow.cleanup();
    slideshow = null;

    slideshow = await createSlideshowFile(
      [`${baseUrl}/slide1.png`, `${baseUrl}/clip2.mp4`],
      new Map([[1, vid2Path]])
    );
    assert.deepEqual(await fs.readdir(path.dirname(slideshow.filePath)), ['slideshow.mp4']);
    const localStat = await fs.stat(vid2Path);
    assert.ok(localStat.size > 0, 'External localFilesByIndex file must not be unlinked');
    await slideshow.cleanup();
    slideshow = null;
  } finally {
    await slideshow?.cleanup();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await fs.rm(mediaDir, { recursive: true, force: true });
  }
});
