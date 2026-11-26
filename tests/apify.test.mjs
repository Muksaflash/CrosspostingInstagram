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

  assert.equal(apify.APIFY_WINDOW_LIMIT, 6);
  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /maxItems=6/);
  assert.match(calls[0].url, /maxTotalChargeUsd=0\.10/);
  assert.equal(calls[0].headers.Authorization, 'Bearer apify_token_test');
  assert.deepEqual(JSON.parse(calls[0].body), {
    directUrls: ['https://www.instagram.com/zhiphotos/'],
    resultsType: 'posts',
    resultsLimit: 6,
  });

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

const defaultTierEvents = {
  FREE: { tieredEventPriceUsd: 0.0027 },
  BRONZE: { tieredEventPriceUsd: 0.0023 },
  SILVER: { tieredEventPriceUsd: 0.0019 },
  GOLD: { tieredEventPriceUsd: 0.0015 },
  PLATINUM: { tieredEventPriceUsd: 0.0009 },
  DIAMOND: { tieredEventPriceUsd: 0.0005 },
};

function makeQuotaFetch({ limits, me, actor }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const urlStr = String(url);
    calls.push({ url: urlStr, method: init.method || 'GET', headers: init.headers });
    if (urlStr.endsWith('/users/me/limits')) {
      return typeof limits === 'function' ? limits() : limits;
    }
    if (urlStr.endsWith('/users/me')) {
      return typeof me === 'function' ? me() : me;
    }
    if (urlStr.includes('/acts/apify~instagram-scraper')) {
      return typeof actor === 'function' ? actor() : actor;
    }
    throw new Error(`Unexpected URL: ${urlStr}`);
  };
  return { fetchImpl, calls };
}

test('getApifyQuota computes Free $5 full credits (~1851 posts, ~308 feed checks with windowLimit=6)', async () => {
  const { fetchImpl, calls } = makeQuotaFetch({
    limits: new Response(
      JSON.stringify({
        data: {
          monthlyUsageCycle: { endAt: '2026-12-01T00:00:00.000Z' },
          limits: { maxMonthlyUsageUsd: 5 },
          current: { monthlyUsageUsd: 0 },
        },
      }),
      { status: 200 }
    ),
    me: new Response(
      JSON.stringify({ data: { plan: { id: 'FREE', monthlyUsageCreditsUsd: 5 } } }),
      { status: 200 }
    ),
    actor: new Response(
      JSON.stringify({
        data: {
          pricingInfos: [
            {
              startedAt: '2025-01-01T00:00:00.000Z',
              pricingPerEvent: { actorChargeEvents: { result: { eventTieredPricingUsd: defaultTierEvents } } },
            },
          ],
        },
      }),
      { status: 200 }
    ),
  });

  const quota = await apify.getApifyQuota('  apify_tok_free  ', { fetchImpl });
  assert.deepEqual(quota, {
    usedUsd: 0,
    limitUsd: 5,
    remainingUsd: 5,
    pricePerPostUsd: 0.0027,
    estimatedPostsRemaining: 1851,
    estimatedFeedChecksRemaining: 308,
    postsPerFeedCheck: 6,
    estimatedRemainingChecks: 308,
    windowLimit: 6,
    planLabel: 'FREE',
    refreshDate: '01.12',
  });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.headers.Authorization === 'Bearer apify_tok_free'));
});

test('getApifyQuota handles partial usage and hard cap lower than plan credits', async () => {
  const partialMock = makeQuotaFetch({
    limits: new Response(
      JSON.stringify({
        data: {
          monthlyUsageCycle: { endAt: '2026-12-05T18:30:00.000Z' },
          limits: { maxMonthlyUsageUsd: 5 },
          current: { monthlyUsageUsd: 0.75 },
        },
      }),
      { status: 200 }
    ),
    me: new Response(
      JSON.stringify({ data: { plan: { id: 'FREE', tier: 'FREE', monthlyUsageCreditsUsd: 5 } } }),
      { status: 200 }
    ),
    actor: new Response(JSON.stringify({ data: { pricingInfos: [] } }), { status: 200 }),
  });

  const partial = await apify.getApifyQuota('tok', { fetchImpl: partialMock.fetchImpl });
  assert.equal(partial.usedUsd, 0.75);
  assert.equal(partial.limitUsd, 5);
  assert.equal(partial.remainingUsd, 4.25);
  assert.equal(partial.estimatedPostsRemaining, 1574);
  assert.equal(partial.estimatedFeedChecksRemaining, 262);
  assert.equal(partial.estimatedRemainingChecks, 262);
  assert.equal(partial.windowLimit, 6);
  assert.equal(partial.postsPerFeedCheck, 6);
  assert.equal(partial.refreshDate, '05.12');

  const cappedMock = makeQuotaFetch({
    limits: new Response(
      JSON.stringify({
        data: {
          limits: { maxMonthlyUsageUsd: 10 },
          current: { monthlyUsageUsd: 2.5 },
        },
      }),
      { status: 200 }
    ),
    me: new Response(
      JSON.stringify({ data: { plan: { id: 'Starter', monthlyUsageCreditsUsd: 39 } } }),
      { status: 200 }
    ),
    actor: new Response('error', { status: 500 }),
  });

  const capped = await apify.getApifyQuota('tok', { fetchImpl: cappedMock.fetchImpl });
  assert.equal(capped.limitUsd, 10);
  assert.equal(capped.remainingUsd, 7.5);
  assert.equal(capped.pricePerPostUsd, 0.0023);
  assert.equal(capped.planLabel, 'Starter');
  assert.equal(capped.refreshDate, null);
});

test('getApifyQuota picks latest active pricingInfo for Bronze/Starter and falls back cleanly', async () => {
  const dynamicMock = makeQuotaFetch({
    limits: new Response(
      JSON.stringify({
        data: { limits: { maxMonthlyUsageUsd: 39 }, current: { monthlyUsageUsd: 0 } },
      }),
      { status: 200 }
    ),
    me: new Response(
      JSON.stringify({ data: { plan: { id: 'Starter', monthlyUsageCreditsUsd: 39 } } }),
      { status: 200 }
    ),
    actor: new Response(
      JSON.stringify({
        data: {
          pricingInfos: [
            {
              startedAt: '2024-01-01T00:00:00.000Z',
              pricingPerEvent: {
                actorChargeEvents: { result: { eventTieredPricingUsd: { BRONZE: { tieredEventPriceUsd: 0.003 } } } },
              },
            },
            {
              startedAt: '2025-06-01T00:00:00.000Z',
              pricingPerEvent: {
                actorChargeEvents: { result: { eventTieredPricingUsd: { BRONZE: { tieredEventPriceUsd: 0.0021 } } } },
              },
            },
            {
              startedAt: '2099-01-01T00:00:00.000Z',
              pricingPerEvent: {
                actorChargeEvents: { result: { eventTieredPricingUsd: { BRONZE: { tieredEventPriceUsd: 0.0099 } } } },
              },
            },
          ],
        },
      }),
      { status: 200 }
    ),
  });

  const dynamicQuota = await apify.getApifyQuota('tok', { fetchImpl: dynamicMock.fetchImpl });
  assert.equal(dynamicQuota.pricePerPostUsd, 0.0021);
  assert.equal(dynamicQuota.estimatedPostsRemaining, Math.floor(39 / 0.0021));

  const minChargeMock = makeQuotaFetch({
    limits: new Response(
      JSON.stringify({
        data: { limits: { maxMonthlyUsageUsd: 10 }, current: { monthlyUsageUsd: 0 } },
      }),
      { status: 200 }
    ),
    me: new Response(JSON.stringify({ data: { plan: { id: 'Personal' } } }), { status: 200 }),
    actor: new Response(
      JSON.stringify({
        data: {
          pricingInfos: [
            {
              startedAt: '2099-01-01T00:00:00.000Z',
              minimalMaxTotalChargeUsd: 0.004,
            },
          ],
        },
      }),
      { status: 200 }
    ),
  });

  const minChargeQuota = await apify.getApifyQuota('tok', { fetchImpl: minChargeMock.fetchImpl });
  assert.equal(minChargeQuota.pricePerPostUsd, 0.004);
  assert.equal(minChargeQuota.estimatedPostsRemaining, 2500);
});

test('getApifyQuota handles exhausted credits and soft fallbacks when /users/me or /acts fails', async () => {
  const { fetchImpl } = makeQuotaFetch({
    limits: new Response(
      JSON.stringify({
        data: {
          monthlyUsageCycle: { endAt: 'invalid-date' },
          limits: { maxMonthlyUsageUsd: 5 },
          current: { monthlyUsageUsd: 5.4 },
        },
      }),
      { status: 200 }
    ),
    me: () => {
      throw new Error('network error');
    },
    actor: new Response('bad gateway', { status: 502 }),
  });

  const quota = await apify.getApifyQuota('tok', { fetchImpl });
  assert.deepEqual(quota, {
    usedUsd: 5.4,
    limitUsd: 5,
    remainingUsd: 0,
    pricePerPostUsd: 0.0027,
    estimatedPostsRemaining: 0,
    estimatedFeedChecksRemaining: 0,
    postsPerFeedCheck: 6,
    estimatedRemainingChecks: 0,
    windowLimit: 6,
    planLabel: 'Free',
    refreshDate: null,
  });
});

test('getApifyQuota returns null when token is empty or /users/me/limits fails or lacks numeric fields', async (t) => {
  let called = 0;
  assert.equal(
    await apify.getApifyQuota('   ', {
      fetchImpl: async () => {
        called++;
        return new Response('{}', { status: 200 });
      },
    }),
    null
  );
  assert.equal(called, 0);

  t.mock.method(console, 'warn', () => {});

  const nonOkMock = makeQuotaFetch({
    limits: new Response('Unauthorized', { status: 401 }),
    me: new Response('{}', { status: 200 }),
    actor: new Response('{}', { status: 200 }),
  });
  assert.equal(await apify.getApifyQuota('tok', { fetchImpl: nonOkMock.fetchImpl }), null);

  const throwsMock = makeQuotaFetch({
    limits: () => {
      throw new Error('timeout');
    },
    me: new Response('{}', { status: 200 }),
    actor: new Response('{}', { status: 200 }),
  });
  assert.equal(await apify.getApifyQuota('tok', { fetchImpl: throwsMock.fetchImpl }), null);

  const invalidPayloadMock = makeQuotaFetch({
    limits: new Response(
      JSON.stringify({ data: { limits: {}, current: { monthlyUsageUsd: 0 } } }),
      { status: 200 }
    ),
    me: new Response(JSON.stringify({ data: { plan: { id: 'FREE', monthlyUsageCreditsUsd: 5 } } }), { status: 200 }),
    actor: new Response('{}', { status: 200 }),
  });
  assert.equal(await apify.getApifyQuota('tok', { fetchImpl: invalidPayloadMock.fetchImpl }), null);
});
