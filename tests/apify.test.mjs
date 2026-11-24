import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { Module, createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = fileURLToPath(new URL('../', import.meta.url));

function loadTs(relative, mocks = {}) {
  const filename = path.join(root, relative);
  const output = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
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

const apify = loadTs('src/lib/apify.ts', {
  '@/lib/instagram': {
    getBestVideoUrl: async (url) => url,
  },
});

test('extractInstagramUsername handles URLs, @handles, and rejects post links or placeholders', () => {
  assert.equal(apify.extractInstagramUsername('https://www.instagram.com/zhiphotos/?igsh=abc'), 'zhiphotos');
  assert.equal(apify.extractInstagramUsername('instagram.com/dr.getsman/'), 'dr.getsman');
  assert.equal(apify.extractInstagramUsername('@muksa_flash'), 'muksa_flash');
  assert.throws(() => apify.extractInstagramUsername('https://instagram.com/username'));
  assert.throws(() => apify.extractInstagramUsername('https://www.instagram.com/reel/DeP9Q54oQH8/'));
});

test('extractInstagramPostTarget parses reel, post, user-prefixed URLs, and bare shortcodes', () => {
  assert.deepEqual(apify.extractInstagramPostTarget('https://www.instagram.com/reel/DeP9Q54oQH8/?utm=1'), {
    shortcode: 'DeP9Q54oQH8',
    directUrl: 'https://www.instagram.com/reel/DeP9Q54oQH8/',
  });
  assert.deepEqual(apify.extractInstagramPostTarget('https://www.instagram.com/zhiphotos/p/AbC123_xy/'), {
    shortcode: 'AbC123_xy',
    directUrl: 'https://www.instagram.com/p/AbC123_xy/',
  });
  assert.deepEqual(apify.extractInstagramPostTarget('DeP9Q54oQH8'), {
    shortcode: 'DeP9Q54oQH8',
    directUrl: 'https://www.instagram.com/p/DeP9Q54oQH8/',
  });
});

test('getLatestInstagramPostViaApify polls run, ignores older pinned post, and maps Reel audio + Sidecar', async () => {
  const calls = [];
  const datasetRows = [
    {
      id: '1111111111',
      type: 'Image',
      shortCode: 'PinnedOld01',
      url: 'https://www.instagram.com/p/PinnedOld01/',
      ownerUsername: 'zhiphotos',
      timestamp: '2026-01-10T10:00:00.000Z',
      caption: 'Pinned old post',
      isPinned: true,
      displayUrl: 'https://cdn.example/old.jpg',
    },
    {
      id: '2222222222',
      type: 'Video',
      shortCode: 'DeP9Q54oQH8',
      url: 'https://www.instagram.com/reel/DeP9Q54oQH8/',
      ownerUsername: 'zhiphotos',
      timestamp: '2026-11-20T15:30:00.000Z',
      caption: 'Newest reel caption',
      productType: 'clips',
      displayUrl: 'https://cdn.example/thumb.jpg',
      videoUrl: 'https://cdn.example/video.mp4?strext=1',
      audioUrl: 'https://cdn.example/audio.mp4',
    },
    {
      id: '3333333333',
      type: 'Sidecar',
      shortCode: 'CarouselMid2',
      url: 'https://www.instagram.com/p/CarouselMid2/',
      ownerUsername: 'zhiphotos',
      timestamp: '2026-11-15T12:00:00.000Z',
      caption: 'Carousel post',
      childPosts: [
        { type: 'Image', displayUrl: 'https://cdn.example/slide1.jpg' },
        { type: 'Video', videoUrl: 'https://cdn.example/slide2.mp4', audioUrl: 'https://cdn.example/slide2_audio.mp4' },
      ],
    },
  ];

  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers, body: init.body });
    if (String(url).includes('/acts/apify~instagram-scraper/runs')) {
      return new Response(JSON.stringify({ data: { id: 'run123', status: 'RUNNING' } }), { status: 201 });
    }
    if (String(url).includes('/actor-runs/run123')) {
      return new Response(
        JSON.stringify({ data: { id: 'run123', status: 'SUCCEEDED', defaultDatasetId: 'ds456' } }),
        { status: 200 }
      );
    }
    if (String(url).includes('/datasets/ds456/items')) {
      return new Response(JSON.stringify(datasetRows), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const { posts } = await apify.getRecentInstagramPostsViaApify('https://instagram.com/zhiphotos', 'apify_token_test', {
    fetchImpl: mockFetch,
    wait: async () => {},
  });

  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /maxTotalChargeUsd=0\.10/);
  assert.equal(calls[0].headers.Authorization, 'Bearer apify_token_test');

  assert.equal(posts.length, 3);
  assert.equal(posts[0].shortcode, 'DeP9Q54oQH8');
  assert.equal(posts[0].instagramMediaId, '2222222222');
  assert.equal(posts[0].type, 'Reels');
  assert.deepEqual(posts[0].mediaUrls, ['https://cdn.example/video.mp4?strext=1']);
  assert.deepEqual(posts[0].mediaAudioUrls, ['https://cdn.example/audio.mp4']);

  assert.equal(posts[1].shortcode, 'CarouselMid2');
  assert.equal(posts[1].type, 'Carousel Mixed');
  assert.deepEqual(posts[1].mediaAudioUrls, [null, 'https://cdn.example/slide2_audio.mp4']);
});

test('Apify 401 authentication failure does not retry billable run start', async () => {
  let count = 0;
  const mockFetch = async () => {
    count++;
    return new Response('Unauthorized', { status: 401 });
  };

  await assert.rejects(
    () =>
      apify.getInstagramPostByLinkViaApify('https://www.instagram.com/reel/DeP9Q54oQH8/', 'bad_token', {
        fetchImpl: mockFetch,
        wait: async () => {},
      }),
    /Apify authentication error \(401\)/
  );
  assert.equal(count, 1);
});
