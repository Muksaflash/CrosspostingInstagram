import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Module, createRequire } from 'node:module';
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
const publishingRules = loadTs('src/lib/publishingRules.ts', {
  '@/lib/platformTextLimits': platformTextLimits,
});
const autopostLogic = loadTs('src/lib/autopostLogic.ts');
const security = loadTs('src/lib/security.ts');

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function makePost(overrides = {}) {
  const shortcode = overrides.shortcode ?? 'SC_DEFAULT';
  return {
    postKey: overrides.postKey ?? shortcode,
    shortcode,
    username: overrides.username ?? 'test_creator',
    caption: overrides.caption ?? `Caption for ${shortcode}`,
    mediaUrls: overrides.mediaUrls ?? ['https://cdn.example.com/photo.jpg'],
    type: overrides.type ?? 'image',
    imageUrl: overrides.imageUrl ?? 'https://cdn.example.com/photo.jpg',
    postUrl: overrides.postUrl ?? `https://www.instagram.com/p/${shortcode}/`,
    takenAt: overrides.takenAt ?? Math.floor(Date.now() / 1000),
    instagramMediaId: overrides.instagramMediaId,
    mediaAudioUrls: overrides.mediaAudioUrls,
  };
}

/**
 * In-memory Firestore harness supporting collections, subcollections,
 * collectionGroup('settings'), batches, and serialized runTransaction.
 */
function createMockFirestore() {
  const store = new Map();
  let txQueue = Promise.resolve();

  function clone(value) {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (value instanceof Date) return new Date(value.getTime());
    if (Array.isArray(value)) return value.map(clone);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = clone(v);
    }
    return out;
  }

  function makeDocSnapshot(docRef, data) {
    return {
      id: docRef.id,
      ref: docRef,
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : clone(data)),
    };
  }

  function makeCollectionRef(pathSegments) {
    const colId = pathSegments[pathSegments.length - 1];
    const colPath = pathSegments.join('/');
    return {
      id: colId,
      path: colPath,
      parent: pathSegments.length > 1 ? makeDocRef(pathSegments.slice(0, -1)) : null,
      doc(docId) {
        return makeDocRef([...pathSegments, String(docId)]);
      },
      async get() {
        const prefix = `${colPath}/`;
        const docs = [];
        for (const [key, val] of store.entries()) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          if (rest.includes('/')) continue; // direct children only
          docs.push(makeDocSnapshot(makeDocRef([...pathSegments, rest]), val));
        }
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
  }

  function makeDocRef(pathSegments) {
    const docId = pathSegments[pathSegments.length - 1];
    const docPath = pathSegments.join('/');
    return {
      id: docId,
      path: docPath,
      parent: makeCollectionRef(pathSegments.slice(0, -1)),
      collection(subId) {
        return makeCollectionRef([...pathSegments, String(subId)]);
      },
      async get() {
        return makeDocSnapshot(this, store.get(docPath));
      },
      async set(data, options = {}) {
        if (options?.merge && store.has(docPath)) {
          store.set(docPath, { ...clone(store.get(docPath)), ...clone(data) });
        } else {
          store.set(docPath, clone(data));
        }
      },
      async update(data) {
        const existing = store.get(docPath);
        if (!existing) {
          throw new Error(`Document does not exist: ${docPath}`);
        }
        store.set(docPath, { ...clone(existing), ...clone(data) });
      },
    };
  }

  const firestore = {
    _store: store,
    getRaw(docPath) {
      const val = store.get(docPath);
      return val === undefined ? undefined : clone(val);
    },
    setRaw(docPath, data) {
      store.set(docPath, clone(data));
    },
    collection(colId) {
      return makeCollectionRef([String(colId)]);
    },
    collectionGroup(groupId) {
      return {
        async get() {
          const docs = [];
          for (const [key, val] of store.entries()) {
            const segments = key.split('/');
            // path shape: .../groupId/docId
            if (segments.length >= 2 && segments[segments.length - 2] === groupId) {
              docs.push(makeDocSnapshot(makeDocRef(segments), val));
            }
          }
          return { docs, empty: docs.length === 0, size: docs.length };
        },
      };
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, options = {}) {
          ops.push(() => ref.set(data, options));
        },
        update(ref, data) {
          ops.push(() => ref.update(data));
        },
        async commit() {
          for (const op of ops) {
            await op();
          }
        },
      };
    },
    async runTransaction(fn) {
      let release;
      const prev = txQueue;
      txQueue = new Promise((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        const stagedWrites = [];
        const tx = {
          async get(ref) {
            return makeDocSnapshot(ref, store.get(ref.path));
          },
          set(ref, data, options = {}) {
            stagedWrites.push({ ref, data: clone(data), options });
          },
        };
        const result = await fn(tx);
        for (const write of stagedWrites) {
          await write.ref.set(write.data, write.options);
        }
        return result;
      } finally {
        release();
      }
    },
  };

  return firestore;
}

class MockNextResponse {
  constructor(body, init = {}) {
    this._body = body;
    this.status = init.status ?? 200;
  }

  static json(data, init = {}) {
    return new MockNextResponse(JSON.stringify(data), { status: init.status ?? 200 });
  }

  async json() {
    return JSON.parse(this._body);
  }

  async text() {
    return String(this._body ?? '');
  }
}

function setupAutopostHarness(options = {}) {
  const email = options.email ?? 'owner@example.com';
  const projectId = options.projectId ?? 101;
  const cronSecret = options.cronSecret ?? 'test-secret-123';
  process.env.CRON_SECRET = cronSecret;

  const firestore = createMockFirestore();
  firestore.setRaw(`users/${email}`, { email });

  const defaultSettings = {
    AUTO_POST_ENABLED: 'true',
    AUTO_POST_WATERMARK_AT: String(options.enabledAt ?? Date.UTC(2026, 4, 10, 12, 0, 0)),
    INSTAGRAM_URL: 'https://www.instagram.com/test_creator/',
    APIFY_TOKEN: 'apify-token',
    POSTMYPOST_TOKEN: 'pmp-token',
    POSTMYPOST_PROJECT_ID: String(projectId),
    OPENAI_API_KEY: 'openai-key',
    MAIN_PROMPT: 'Main system prompt',
    ...options.settings,
  };

  for (const [key, value] of Object.entries(defaultSettings)) {
    if (value !== undefined) {
      firestore.setRaw(`users/${email}/settings/${key}`, { value });
    }
  }

  const defaultNetworks = options.networks ?? [
    {
      _docId: 'net-tg',
      name: 'Telegram',
      platform: 'telegram',
      accountId: 'acc-tg',
      enabled: true,
      model: 'gpt-4o-mini',
      prompt: 'Adapt for Telegram',
      status: 'idle',
      errorMsg: '',
    },
    {
      _docId: 'net-vk',
      name: 'VK',
      platform: 'vkontakte',
      accountId: 'acc-vk',
      enabled: true,
      model: 'gpt-4o-mini',
      prompt: 'Adapt for VK',
      status: 'idle',
      errorMsg: '',
    },
  ];

  for (const net of defaultNetworks) {
    const { _docId, ...rest } = net;
    firestore.setRaw(`users/${email}/socialNetworks/${_docId}`, rest);
  }

  const trackerSet = new Set(options.initialTrackers ?? []);
  const state = {
    apifyCalls: 0,
    adaptCalls: [],
    uploadOriginalCalls: 0,
    uploadSlideshowCalls: 0,
    slideshowCreateCalls: 0,
    createPublicationCalls: [],
    pmpAccounts: options.pmpAccounts ?? [
      { id: 'acc-tg', name: 'Telegram', channel_id: 6 },
      { id: 'acc-vk', name: 'VK', channel_id: 2 },
    ],
    apifyHandler: options.apifyHandler ?? (async () => ({ posts: [] })),
    createPublicationHandler:
      options.createPublicationHandler ??
      (async (payload) => ({ id: `pub-${state.createPublicationCalls.length}` })),
    adaptHandler:
      options.adaptHandler ??
      (async (caption, prompt) => ({ title: '', text: `${caption} [${prompt}]` })),
  };

  const mocks = {
    'next/server': { NextResponse: MockNextResponse },
    'firebase-admin/firestore': {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
    },
    '@/lib/firebase-admin': { firestore },
    '@/lib/security': security,
    '@/lib/autopostLogic': autopostLogic,
    '@/lib/publishingRules': publishingRules,
    '@/lib/openaiModels': { DEFAULT_OPENAI_MODEL: 'gpt-4o-mini' },
    '@/lib/apify': {
      getRecentInstagramPostsViaApify: async (url, token) => {
        state.apifyCalls++;
        return state.apifyHandler(url, token);
      },
    },
    '@/lib/instagram': {
      getRecentInstagramPosts: async () => ({ posts: [], quota: null }),
      prepareInstagramMediaForPublish: async ({ mediaUrls }) => ({
        mediaUrls: [...mediaUrls],
        localFilesByIndex: new Map(),
        cleanup: async () => {},
      }),
    },
    '@/lib/openai': {
      adaptText: async (caption, prompt, mainPrompt, model, apiKey) => {
        state.adaptCalls.push({ caption, prompt, model });
        return state.adaptHandler(caption, prompt, mainPrompt, model, apiKey);
      },
    },
    '@/lib/publishingText': {
      ensurePublicationTextLimits: async ({ title, content }) => ({
        title: title || '',
        content: content || '',
        shortened: false,
        platform: '',
        platformLabel: '',
      }),
    },
    '@/lib/slideshow': {
      createSlideshowFile: async () => {
        state.slideshowCreateCalls++;
        return {
          filePath: '/tmp/mock-slideshow.mp4',
          fileName: 'slideshow_1.mp4',
          cleanup: async () => {},
        };
      },
    },
    '@/lib/postmypost': {
      getPostMyPostAccounts: async () => state.pmpAccounts,
      uploadMediaUrlsToPostMyPost: async (mediaUrls) => {
        state.uploadOriginalCalls++;
        return mediaUrls.map((_, idx) => 1000 + idx);
      },
      uploadFileToPostMyPost: async () => {
        state.uploadSlideshowCalls++;
        return 9001;
      },
      createPublication: async (payload, token) => {
        state.createPublicationCalls.push(payload);
        return state.createPublicationHandler(payload, token);
      },
    },
    '@/app/actions': {
      getAutoPostedTracker: async () => Array.from(trackerSet),
      addPostToTracker: async (_email, postKey) => {
        trackerSet.add(postKey);
        firestore.setRaw(`users/${email}/cache/autoPosted`, {
          postKeys: Array.from(trackerSet),
        });
      },
    },
  };

  const { GET } = loadTs('src/app/api/cron/autopost/route.ts', mocks);

  async function runCron(secretOverride = cronSecret) {
    const req = new Request(`https://example.test/api/cron/autopost?secret=${secretOverride}`);
    const res = await GET(req);
    const body = res.status === 200 ? await res.json() : await res.text();
    return { status: res.status, body };
  }

  function setSetting(key, value) {
    firestore.setRaw(`users/${email}/settings/${key}`, { value });
  }

  return {
    email,
    projectId,
    firestore,
    trackerSet,
    state,
    runCron,
    setSetting,
  };
}

// ---------------------------------------------------------------------------
// 1. Pure helper unit tests (autopostLogic.ts)
// ---------------------------------------------------------------------------

test('buildPublicationLockId and normalizeAutopostIdentity match publish/route.ts formula 100%', () => {
  const email = 'user@example.com';
  const projectId = 42;
  const accountId = 'acc-99';

  const postWithKey = makePost({ postKey: '  KEY_123  ', postUrl: 'https://ig/p/KEY_123/' });
  assert.equal(autopostLogic.normalizeAutopostIdentity(postWithKey), 'postKey:KEY_123');

  const postWithUrlOnly = makePost({ postKey: '   ', postUrl: '  https://ig/p/ONLY_URL/  ' });
  assert.equal(autopostLogic.normalizeAutopostIdentity(postWithUrlOnly), 'postUrl:https://ig/p/ONLY_URL/');

  const postWithMediaOnly = makePost({
    postKey: '',
    postUrl: '',
    mediaUrls: ['https://cdn/a.jpg', 'https://cdn/b.jpg'],
  });
  const expectedMediaHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(['https://cdn/a.jpg', 'https://cdn/b.jpg']))
    .digest('hex');
  assert.equal(autopostLogic.normalizeAutopostIdentity(postWithMediaOnly), `media:${expectedMediaHash}`);

  // Exact match with publish/route.ts sha256(JSON.stringify([userDataKey, projectId, accountId, postIdentity]))
  const identity = autopostLogic.normalizeAutopostIdentity(postWithKey);
  const expectedLockId = crypto
    .createHash('sha256')
    .update(JSON.stringify([email, projectId, accountId, identity]))
    .digest('hex');
  assert.equal(
    autopostLogic.buildPublicationLockId(email, projectId, ` ${accountId} `, identity),
    expectedLockId
  );
});

test('10-minute grace boundary for computeBaselinePostKeys (before / exact / after)', () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const graceBoundary = enabledAt - autopostLogic.AUTOPOST_ENABLE_BOUNDARY_GRACE_MS;

  const before = makePost({ postKey: 'BEFORE_1MS', takenAt: (graceBoundary - 1) / 1000 });
  const exact = makePost({ postKey: 'EXACT', takenAt: graceBoundary / 1000 });
  const after = makePost({ postKey: 'AFTER_1MS', takenAt: (graceBoundary + 1) / 1000 });

  const baseline = autopostLogic.computeBaselinePostKeys([before, exact, after, before], enabledAt);
  assert.deepEqual(baseline, ['BEFORE_1MS']);
});

test('7-day Trial lookback boundary for isPostEligible (before / exact / after)', () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const lookbackBoundary = enabledAt - autopostLogic.TRIAL_RELEASE_LOOKBACK_MS;

  const tooOld = makePost({ postKey: 'OLD_1MS', takenAt: (lookbackBoundary - 1) / 1000 });
  const exactEdge = makePost({ postKey: 'EXACT_7D', takenAt: lookbackBoundary / 1000 });
  const insideWindow = makePost({ postKey: 'INSIDE_1MS', takenAt: (lookbackBoundary + 1) / 1000 });

  const emptyBaseline = new Set();
  assert.equal(autopostLogic.isPostEligible(tooOld, enabledAt, [], emptyBaseline), false);
  assert.equal(autopostLogic.isPostEligible(exactEdge, enabledAt, [], emptyBaseline), true);
  assert.equal(autopostLogic.isPostEligible(insideWindow, enabledAt, [], emptyBaseline), true);

  // If present in baseline, pre-enable posts inside 7d window are NOT eligible
  const withBaseline = new Set(['EXACT_7D', 'INSIDE_1MS']);
  assert.equal(autopostLogic.isPostEligible(exactEdge, enabledAt, [], withBaseline), false);
  assert.equal(autopostLogic.isPostEligible(insideWindow, enabledAt, [], withBaseline), false);

  // Already tracked via shortcode or instagramMediaId is never eligible
  const trackedByMediaId = makePost({
    postKey: 'NEW_KEY',
    shortcode: 'NEW_SC',
    instagramMediaId: 'IG_999',
    takenAt: (enabledAt + 1000) / 1000,
  });
  assert.equal(autopostLogic.isPostEligible(trackedByMediaId, enabledAt, ['IG_999'], emptyBaseline), false);
});

test('comparePostsByTakenAt sorts oldest-to-newest with deterministic shortcode tie-break', () => {
  const posts = [
    makePost({ shortcode: 'SC_C', takenAt: 2000 }),
    makePost({ shortcode: 'SC_B', takenAt: 1000 }),
    makePost({ shortcode: 'SC_A', takenAt: 1000 }),
    makePost({ shortcode: 'SC_0', takenAt: 500 }),
  ];

  posts.sort(autopostLogic.comparePostsByTakenAt);
  assert.deepEqual(
    posts.map((p) => p.shortcode),
    ['SC_0', 'SC_A', 'SC_B', 'SC_C']
  );
});

test('isPublicationLockActive enforces permanent published guard and 15m stale pending reclamation', () => {
  const nowMs = Date.UTC(2026, 4, 10, 12, 0, 0);
  const staleMs = autopostLogic.STALE_PENDING_LOCK_MS;
  assert.equal(staleMs, 15 * MINUTE_MS);

  // Published locks are ALWAYS active even days later or without timestamps
  assert.equal(
    autopostLogic.isPublicationLockActive({ status: 'published', updatedAtMs: nowMs - 30 * DAY_MS }, nowMs),
    true
  );
  assert.equal(autopostLogic.isPublicationLockActive({ status: 'published' }, nowMs), true);

  // Failed, missing status, null, or undefined are never active
  assert.equal(autopostLogic.isPublicationLockActive(null, nowMs), false);
  assert.equal(autopostLogic.isPublicationLockActive(undefined, nowMs), false);
  assert.equal(autopostLogic.isPublicationLockActive({ status: 'failed', updatedAtMs: nowMs }, nowMs), false);
  assert.equal(autopostLogic.isPublicationLockActive({ updatedAtMs: nowMs }, nowMs), false);

  // Fresh pending locks (< 15m) stay active
  assert.equal(
    autopostLogic.isPublicationLockActive({ status: 'pending', updatedAtMs: nowMs - staleMs + 1 }, nowMs),
    true
  );
  assert.equal(
    autopostLogic.isPublicationLockActive({ status: 'pending', updatedAt: new Date(nowMs - 5 * MINUTE_MS) }, nowMs),
    true
  );
  // Missing/unhydrated timestamp on pending lock stays active safely
  assert.equal(
    autopostLogic.isPublicationLockActive({ status: 'pending', updatedAt: 'SERVER_TIMESTAMP' }, nowMs),
    true
  );

  // Stale pending locks (>= 15m) across Firestore Timestamp, _seconds, Date, updatedAtMs, and createdAt are reclaimable
  assert.equal(
    autopostLogic.isPublicationLockActive({ status: 'pending', updatedAtMs: nowMs - staleMs }, nowMs),
    false
  );
  assert.equal(
    autopostLogic.isPublicationLockActive(
      {
        status: 'pending',
        updatedAt: { toMillis: () => nowMs - staleMs - 1000 },
      },
      nowMs
    ),
    false
  );
  assert.equal(
    autopostLogic.isPublicationLockActive(
      {
        status: 'pending',
        updatedAt: 'SERVER_TIMESTAMP',
        updatedAtMs: nowMs - 20 * MINUTE_MS,
      },
      nowMs
    ),
    false
  );
  assert.equal(
    autopostLogic.isPublicationLockActive(
      {
        status: 'pending',
        updatedAt: { _seconds: Math.floor((nowMs - staleMs) / 1000), _nanoseconds: 0 },
      },
      nowMs
    ),
    false
  );
  assert.equal(
    autopostLogic.isPublicationLockActive(
      {
        status: 'pending',
        createdAt: { seconds: Math.floor((nowMs - 16 * MINUTE_MS) / 1000) },
      },
      nowMs
    ),
    false
  );
});

// ---------------------------------------------------------------------------
// 2. Cron route end-to-end tests
// ---------------------------------------------------------------------------

test('unauthorized secret returns 401 with zero external calls', async () => {
  const harness = setupAutopostHarness();
  const res = await harness.runCron('wrong-secret');
  assert.equal(res.status, 401);
  assert.equal(harness.state.apifyCalls, 0);
  assert.equal(harness.state.createPublicationCalls.length, 0);
});

test('disabled autopost makes 0 calls to Apify, OpenAI, and PostMyPost', async () => {
  const harness = setupAutopostHarness({
    settings: { AUTO_POST_ENABLED: 'false' },
  });

  const res = await harness.runCron();
  assert.equal(res.status, 200);
  assert.equal(harness.state.apifyCalls, 0);
  assert.equal(harness.state.adaptCalls.length, 0);
  assert.equal(harness.state.createPublicationCalls.length, 0);
  assert.equal(res.body.publishedPosts, 0);
  assert.equal(res.body.publishedAccounts, 0);
});

test('first enable creates baseline, skips old/pinned posts, and publishes fresh post >= enabledAt', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const pinnedOld = makePost({
    shortcode: 'PINNED_OLD',
    takenAt: (enabledAt - 3 * DAY_MS) / 1000,
  });
  const oldPost = makePost({
    shortcode: 'OLD_1H',
    takenAt: (enabledAt - HOUR_MS) / 1000,
  });
  const freshPost = makePost({
    shortcode: 'FRESH_1',
    takenAt: (enabledAt + 2 * MINUTE_MS) / 1000,
  });

  const harness = setupAutopostHarness({
    enabledAt,
    apifyHandler: async () => ({ posts: [pinnedOld, freshPost, oldPost] }),
  });

  const res = await harness.runCron();
  assert.equal(res.status, 200);
  assert.equal(res.body.publishedPosts, 1);
  assert.equal(res.body.publishedAccounts, 2);
  assert.equal(res.body.failedAccounts, 0);
  assert.equal(res.body.skippedDuplicates, 0);

  // Baseline saved with old posts only
  const baselineDoc = harness.firestore.getRaw(`users/${harness.email}/cache/autoPostBaseline`);
  assert.equal(baselineDoc.enabledAt, enabledAt);
  assert.deepEqual(baselineDoc.postKeys.sort(), ['OLD_1H', 'PINNED_OLD']);

  // Only FRESH_1 was published (once per account)
  assert.equal(harness.state.createPublicationCalls.length, 2);
  assert.ok(harness.state.createPublicationCalls.every((p) => p.details[0].content.includes('FRESH_1')));
  assert.equal(harness.trackerSet.has('FRESH_1'), true);
  assert.equal(harness.trackerSet.has('PINNED_OLD'), false);
  assert.equal(harness.trackerSet.has('OLD_1H'), false);
});

test('pause and re-enable does not re-send already published posts or mass-backfill pause-period posts', async () => {
  const t1 = Date.UTC(2026, 4, 10, 12, 0, 0);
  const post1 = makePost({ shortcode: 'P1', takenAt: (t1 + 5 * MINUTE_MS) / 1000 });
  const postPause = makePost({ shortcode: 'P_PAUSE', takenAt: (t1 + 2 * HOUR_MS) / 1000 });
  const t2 = t1 + 4 * HOUR_MS;
  const postAfterReenable = makePost({ shortcode: 'P_NEW', takenAt: (t2 + MINUTE_MS) / 1000 });

  let feed = [post1];
  const harness = setupAutopostHarness({
    enabledAt: t1,
    apifyHandler: async () => ({ posts: feed }),
  });

  // Cycle 1: active at T1 -> publishes P1
  const r1 = await harness.runCron();
  assert.equal(r1.body.publishedPosts, 1);
  assert.equal(harness.state.createPublicationCalls.length, 2);

  // Pause autopost
  harness.setSetting('AUTO_POST_ENABLED', 'false');
  feed = [postPause, post1];
  const rPaused = await harness.runCron();
  assert.equal(rPaused.body.publishedPosts, 0);
  assert.equal(harness.state.apifyCalls, 1); // Apify NOT called while paused

  // Re-enable at T2 with new watermark
  harness.setSetting('AUTO_POST_ENABLED', 'true');
  harness.setSetting('AUTO_POST_WATERMARK_AT', String(t2));
  feed = [postAfterReenable, postPause, post1];

  const r2 = await harness.runCron();
  assert.equal(r2.body.publishedPosts, 1);
  assert.equal(r2.body.publishedAccounts, 2);
  // Total 4 calls: 2 for P1, 2 for P_NEW; P_PAUSE must NOT be published
  assert.equal(harness.state.createPublicationCalls.length, 4);
  const publishedTexts = harness.state.createPublicationCalls.map((p) => p.details[0].content);
  assert.equal(publishedTexts.filter((t) => t.includes('P1')).length, 2);
  assert.equal(publishedTexts.filter((t) => t.includes('P_PAUSE')).length, 0);
  assert.equal(publishedTexts.filter((t) => t.includes('P_NEW')).length, 2);
});

test('scheduled Instagram post: 0 sends before release, 1 per network after release, 0 on next cycle', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const oldExisting = makePost({ shortcode: 'OLD_BASE', takenAt: (enabledAt - 2 * HOUR_MS) / 1000 });
  const scheduledPost = makePost({ shortcode: 'SCHED_1', takenAt: (enabledAt + 3 * HOUR_MS) / 1000 });

  let feed = [oldExisting];
  const harness = setupAutopostHarness({
    enabledAt,
    apifyHandler: async () => ({ posts: feed }),
  });

  // Before release
  const before = await harness.runCron();
  assert.equal(before.body.publishedPosts, 0);
  assert.equal(harness.state.createPublicationCalls.length, 0);

  // After public release in Instagram feed
  feed = [scheduledPost, oldExisting];
  const after = await harness.runCron();
  assert.equal(after.body.publishedPosts, 1);
  assert.equal(after.body.publishedAccounts, 2);
  assert.equal(harness.state.createPublicationCalls.length, 2);

  // Subsequent cycle
  const next = await harness.runCron();
  assert.equal(next.body.publishedPosts, 0);
  assert.equal(next.body.publishedAccounts, 0);
  assert.equal(harness.state.createPublicationCalls.length, 2);
});

test('Trial Reel released with old takenAt within 7 days below a newer normal post is caught once', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const basePost = makePost({ shortcode: 'BASE_1', takenAt: (enabledAt - 2 * HOUR_MS) / 1000 });
  const newerNormal = makePost({ shortcode: 'NORMAL_NEW', takenAt: (enabledAt + HOUR_MS) / 1000 });
  const trialReel = makePost({
    shortcode: 'TRIAL_REEL_1',
    takenAt: (enabledAt - 2 * DAY_MS) / 1000,
    mediaUrls: ['https://cdn.example.com/trial.mp4'],
  });

  let feed = [basePost];
  const harness = setupAutopostHarness({
    enabledAt,
    apifyHandler: async () => ({ posts: feed }),
  });

  // Poll 1: Trial Reel absent -> baseline created with BASE_1 only
  const p1 = await harness.runCron();
  assert.equal(p1.body.publishedPosts, 0);

  // Poll 2: Newer normal post appears -> published once
  feed = [newerNormal, basePost];
  const p2 = await harness.runCron();
  assert.equal(p2.body.publishedPosts, 1);
  assert.equal(harness.state.createPublicationCalls.length, 2);

  // Poll 3: Trial Reel opens publicly with older timestamp sitting BELOW newerNormal
  feed = [newerNormal, trialReel, basePost];
  const p3 = await harness.runCron();
  assert.equal(p3.body.publishedPosts, 1);
  assert.equal(p3.body.publishedAccounts, 2);
  assert.equal(harness.state.createPublicationCalls.length, 4);
  const trialCalls = harness.state.createPublicationCalls.slice(2);
  assert.ok(trialCalls.every((p) => p.details[0].content.includes('TRIAL_REEL_1')));

  // Poll 4: Same feed -> 0 duplicates
  const p4 = await harness.runCron();
  assert.equal(p4.body.publishedPosts, 0);
  assert.equal(harness.state.createPublicationCalls.length, 4);
});

test('multiple new posts with equal takenAt and pinned old post are published deterministically oldest-to-newest', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const pinnedOld = makePost({ shortcode: 'PINNED', takenAt: (enabledAt - 5 * DAY_MS) / 1000 });
  const postOldest = makePost({ shortcode: 'SC_0', takenAt: (enabledAt + 10 * MINUTE_MS) / 1000 });
  const postTieB = makePost({ shortcode: 'SC_B', takenAt: (enabledAt + 20 * MINUTE_MS) / 1000 });
  const postTieA = makePost({ shortcode: 'SC_A', takenAt: (enabledAt + 20 * MINUTE_MS) / 1000 });

  const harness = setupAutopostHarness({
    enabledAt,
    networks: [
      {
        _docId: 'net-tg',
        name: 'Telegram',
        platform: 'telegram',
        accountId: 'acc-tg',
        enabled: true,
        model: 'gpt-4o-mini',
        prompt: 'TG',
      },
    ],
    pmpAccounts: [{ id: 'acc-tg', name: 'Telegram', channel_id: 6 }],
    // Intentionally unordered feed with pinned old post at index 0
    apifyHandler: async () => ({ posts: [pinnedOld, postTieB, postTieA, postOldest] }),
  });

  const res = await harness.runCron();
  assert.equal(res.body.publishedPosts, 3);
  assert.equal(res.body.publishedAccounts, 3);
  assert.deepEqual(
    harness.state.createPublicationCalls.map((p) => p.details[0].content),
    ['Caption for SC_0 [TG]', 'Caption for SC_A [TG]', 'Caption for SC_B [TG]']
  );
});

test('two overlapping concurrent cron runs publish each (account, post) only once via publicationLocks', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const freshPost = makePost({ shortcode: 'CONCURRENT_1', takenAt: (enabledAt + MINUTE_MS) / 1000 });

  const harness = setupAutopostHarness({
    enabledAt,
    apifyHandler: async () => ({ posts: [freshPost] }),
    createPublicationHandler: async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { id: 'pub-concurrent' };
    },
  });

  const [res1, res2] = await Promise.all([harness.runCron(), harness.runCron()]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);

  // Exactly 2 publications total (1 for TG, 1 for VK), NOT 4!
  assert.equal(harness.state.createPublicationCalls.length, 2);
  assert.equal(res1.body.publishedAccounts + res2.body.publishedAccounts, 2);
  assert.equal(res1.body.publishedPosts + res2.body.publishedPosts, 1);
  assert.equal(res1.body.skippedDuplicates + res2.body.skippedDuplicates, 2);
  assert.equal(harness.trackerSet.has('CONCURRENT_1'), true);
});

test('manual publish lock already published for Account A makes cron skip A and still publish to B', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const post = makePost({ shortcode: 'MANUAL_A', takenAt: (enabledAt + MINUTE_MS) / 1000 });

  const harness = setupAutopostHarness({
    enabledAt,
    apifyHandler: async () => ({ posts: [post] }),
  });

  // Pre-seed publicationLock using exact publish/route.ts formula for acc-tg
  const postIdentity = `postKey:${post.postKey}`;
  const manualLockId = crypto
    .createHash('sha256')
    .update(JSON.stringify([harness.email, harness.projectId, 'acc-tg', postIdentity]))
    .digest('hex');

  harness.firestore.setRaw(`users/${harness.email}/publicationLocks/${manualLockId}`, {
    accountId: 'acc-tg',
    networkName: 'Telegram',
    status: 'published',
    postIdentity,
    postKey: post.postKey,
    publicationId: 'manual-pub-777',
  });

  const res = await harness.runCron();
  assert.equal(res.status, 200);
  assert.equal(res.body.publishedPosts, 1);
  assert.equal(res.body.publishedAccounts, 1);
  assert.equal(res.body.failedAccounts, 0);
  assert.equal(res.body.skippedDuplicates, 1);

  // Only VK (acc-vk) was adapted and published
  assert.equal(harness.state.adaptCalls.length, 1);
  assert.equal(harness.state.adaptCalls[0].prompt, 'Adapt for VK');
  assert.equal(harness.state.createPublicationCalls.length, 1);
  assert.deepEqual(harness.state.createPublicationCalls[0].account_ids, ['acc-vk']);

  // Post is now tracked because A was already published and B succeeded
  assert.equal(harness.trackerSet.has('MANUAL_A'), true);
});

test('partial failure (A succeeds, B fails, C filtered out, D disabled) and recovery on next cycle without duplicate to A', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  // Video carousel (2 mp4 files): matches default filters, does NOT match ['single_video']
  const post = makePost({
    shortcode: 'PARTIAL_1',
    takenAt: (enabledAt + MINUTE_MS) / 1000,
    mediaUrls: ['https://cdn.example.com/clip1.mp4', 'https://cdn.example.com/clip2.mp4'],
  });

  let failAccountB = true;

  const harness = setupAutopostHarness({
    enabledAt,
    networks: [
      {
        _docId: 'net-a',
        name: 'Telegram A',
        platform: 'telegram',
        accountId: 'acc-a',
        enabled: true,
        model: 'gpt-4o-mini',
        prompt: 'Prompt A',
        status: 'idle',
        errorMsg: '',
      },
      {
        _docId: 'net-b',
        name: 'VK B',
        platform: 'vkontakte',
        accountId: 'acc-b',
        enabled: true,
        model: 'gpt-4o-mini',
        prompt: 'Prompt B',
        status: 'idle',
        errorMsg: '',
      },
      {
        _docId: 'net-c',
        // Renamed card resolved via pmpChannelId: 9 (TikTok) and filtered to only single_video
        name: 'My Blog',
        accountId: 'acc-c',
        enabled: true,
        model: 'gpt-4o-mini',
        prompt: 'Prompt C',
        status: 'idle',
        errorMsg: '',
        publishingSettings: {
          contentFilter: ['single_video'],
        },
      },
      {
        _docId: 'net-d',
        name: 'Pinterest D',
        platform: 'pinterest',
        accountId: 'acc-d',
        enabled: false,
        model: 'gpt-4o-mini',
        prompt: 'Prompt D',
        status: 'idle',
        errorMsg: '',
      },
    ],
    pmpAccounts: [
      { id: 'acc-a', name: 'Telegram A', channel_id: 6 },
      { id: 'acc-b', name: 'VK B', channel_id: 2 },
      { id: 'acc-c', name: 'My Blog', channel_id: 9 },
      { id: 'acc-d', name: 'Pinterest D', channel_id: 7 },
    ],
    apifyHandler: async () => ({ posts: [post] }),
    createPublicationHandler: async (payload) => {
      if (payload.account_ids[0] === 'acc-b' && failAccountB) {
        throw new Error('PostMyPost 502 upstream failure');
      }
      return { id: `pub-${payload.account_ids[0]}` };
    },
  });

  // --- Cycle 1: A succeeds, B fails, C skipped by filter, D disabled ---
  const r1 = await harness.runCron();
  assert.equal(r1.status, 200);
  assert.equal(r1.body.publishedPosts, 1);
  assert.equal(r1.body.publishedAccounts, 1);
  assert.equal(r1.body.failedAccounts, 1);
  assert.equal(r1.body.skippedDuplicates, 0);

  // OpenAI was called ONLY for A and B (NOT for filtered C, NOT for disabled D!)
  assert.deepEqual(
    harness.state.adaptCalls.map((c) => c.prompt),
    ['Prompt A', 'Prompt B']
  );

  // Media uploaded only ONCE and shared between A and B
  assert.equal(harness.state.uploadOriginalCalls, 1);

  // Check locks
  const postIdentity = autopostLogic.normalizeAutopostIdentity(post);
  const lockAId = autopostLogic.buildPublicationLockId(harness.email, harness.projectId, 'acc-a', postIdentity);
  const lockBId = autopostLogic.buildPublicationLockId(harness.email, harness.projectId, 'acc-b', postIdentity);
  const lockCId = autopostLogic.buildPublicationLockId(harness.email, harness.projectId, 'acc-c', postIdentity);

  const lockA = harness.firestore.getRaw(`users/${harness.email}/publicationLocks/${lockAId}`);
  const lockB = harness.firestore.getRaw(`users/${harness.email}/publicationLocks/${lockBId}`);
  const lockC = harness.firestore.getRaw(`users/${harness.email}/publicationLocks/${lockCId}`);

  assert.equal(lockA.status, 'published');
  assert.equal(lockA.publicationId, 'pub-acc-a');
  assert.equal(lockB.status, 'failed');
  assert.match(lockB.failureReason, /502 upstream failure/);
  assert.equal(lockC, undefined);

  // Dashboard status docs: A = success, B = error, C & D untouched (still idle)
  const docA = harness.firestore.getRaw(`users/${harness.email}/socialNetworks/net-a`);
  const docB = harness.firestore.getRaw(`users/${harness.email}/socialNetworks/net-b`);
  const docC = harness.firestore.getRaw(`users/${harness.email}/socialNetworks/net-c`);
  const docD = harness.firestore.getRaw(`users/${harness.email}/socialNetworks/net-d`);

  assert.equal(docA.status, 'success');
  assert.equal(docA.errorMsg, '');
  assert.equal(docB.status, 'error');
  assert.match(docB.errorMsg, /502 upstream failure/);
  assert.equal(docC.status, 'idle');
  assert.equal(docD.status, 'idle');

  // Post MUST NOT be added to autoPosted tracker while B failed
  assert.equal(harness.trackerSet.has('PARTIAL_1'), false);

  // --- Cycle 2: Fix B and retry -> A skipped via publicationLocks, B succeeds, tracker updated ---
  failAccountB = false;
  const r2 = await harness.runCron();
  assert.equal(r2.status, 200);
  assert.equal(r2.body.publishedPosts, 1);
  assert.equal(r2.body.publishedAccounts, 1);
  assert.equal(r2.body.failedAccounts, 0);
  assert.equal(r2.body.skippedDuplicates, 1);

  // Only B was adapted and published in Cycle 2 (no duplicate to A!)
  assert.deepEqual(
    harness.state.adaptCalls.map((c) => c.prompt),
    ['Prompt A', 'Prompt B', 'Prompt B']
  );
  assert.deepEqual(
    harness.state.createPublicationCalls.map((p) => p.account_ids[0]),
    ['acc-a', 'acc-b', 'acc-b']
  );

  // Lock B and doc B are now published/success
  const lockBAfter = harness.firestore.getRaw(`users/${harness.email}/publicationLocks/${lockBId}`);
  const docBAfter = harness.firestore.getRaw(`users/${harness.email}/socialNetworks/net-b`);
  assert.equal(lockBAfter.status, 'published');
  assert.equal(docBAfter.status, 'success');
  assert.equal(docBAfter.errorMsg, '');

  // Now post IS added to autoPosted tracker!
  assert.equal(harness.trackerSet.has('PARTIAL_1'), true);

  // --- Cycle 3: Post is tracked -> 0 calls ---
  const r3 = await harness.runCron();
  assert.equal(r3.body.publishedPosts, 0);
  assert.equal(r3.body.publishedAccounts, 0);
  assert.equal(harness.state.createPublicationCalls.length, 3);
});

test('when all active networks skip post via contentFilter, OpenAI is not called and post is tracked with 0 publishedPosts', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const photoPost = makePost({
    shortcode: 'PHOTO_SKIPPED',
    takenAt: (enabledAt + MINUTE_MS) / 1000,
    mediaUrls: ['https://cdn.example.com/only-photo.jpg'],
  });

  const harness = setupAutopostHarness({
    enabledAt,
    networks: [
      {
        _docId: 'net-reels-only',
        name: 'Reels Only',
        platform: 'youtube',
        accountId: 'acc-yt',
        enabled: true,
        model: 'gpt-4o-mini',
        prompt: 'YT',
        publishingSettings: { contentFilter: 'only_reels' },
      },
    ],
    pmpAccounts: [{ id: 'acc-yt', name: 'Reels Only', channel_id: 16 }],
    apifyHandler: async () => ({ posts: [photoPost] }),
  });

  const res = await harness.runCron();
  assert.equal(res.status, 200);
  assert.equal(res.body.publishedPosts, 0);
  assert.equal(res.body.publishedAccounts, 0);
  assert.equal(harness.state.adaptCalls.length, 0);
  assert.equal(harness.state.uploadOriginalCalls, 0);
  assert.equal(harness.state.createPublicationCalls.length, 0);
  assert.equal(harness.trackerSet.has('PHOTO_SKIPPED'), true);
});

test('Apify error and empty response do not write baseline or tracker; recovery picks up post cleanly', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const oldPost = makePost({ shortcode: 'OLD_BEFORE', takenAt: (enabledAt - 2 * HOUR_MS) / 1000 });
  const newPost = makePost({ shortcode: 'NEW_AFTER', takenAt: (enabledAt + 5 * MINUTE_MS) / 1000 });

  let mode = 'error';
  const harness = setupAutopostHarness({
    enabledAt,
    apifyHandler: async () => {
      if (mode === 'error') throw new Error('Apify 503 service unavailable');
      if (mode === 'empty') return { posts: [] };
      return { posts: [newPost, oldPost] };
    },
  });

  // Cycle 1: Apify error -> no baseline, no tracker, 0 publications
  const r1 = await harness.runCron();
  assert.equal(r1.status, 200);
  assert.equal(r1.body.publishedPosts, 0);
  assert.equal(harness.firestore.getRaw(`users/${harness.email}/cache/autoPostBaseline`), undefined);
  assert.equal(harness.trackerSet.size, 0);

  // Cycle 2: Apify empty response -> still no baseline, no tracker, 0 publications
  mode = 'empty';
  const r2 = await harness.runCron();
  assert.equal(r2.status, 200);
  assert.equal(r2.body.publishedPosts, 0);
  assert.equal(harness.firestore.getRaw(`users/${harness.email}/cache/autoPostBaseline`), undefined);
  assert.equal(harness.trackerSet.size, 0);

  // Cycle 3: Apify recovers -> oldPost goes to baseline (NOT sent), newPost IS published!
  mode = 'ok';
  const r3 = await harness.runCron();
  assert.equal(r3.status, 200);
  assert.equal(r3.body.publishedPosts, 1);
  assert.equal(r3.body.publishedAccounts, 2);
  assert.equal(harness.state.createPublicationCalls.length, 2);
  assert.ok(harness.state.createPublicationCalls.every((p) => p.details[0].content.includes('NEW_AFTER')));
  assert.equal(harness.trackerSet.has('NEW_AFTER'), true);
  assert.equal(harness.trackerSet.has('OLD_BEFORE'), false);
});

test('switching INSTAGRAM_URL with existing autoPostBaseline captures fresh baseline (0 old posts published) and publishes subsequent new post', async t => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const oldAccBase = makePost({
    shortcode: 'OLD_ACC_BASE',
    username: 'old_creator',
    takenAt: (enabledAt - 2 * HOUR_MS) / 1000,
  });
  const newAccOld2d = makePost({
    shortcode: 'NEW_ACC_OLD_2D',
    username: 'new_creator',
    takenAt: (enabledAt - 2 * DAY_MS) / 1000,
  });
  const newAccOld1h = makePost({
    shortcode: 'NEW_ACC_OLD_1H',
    username: 'new_creator',
    takenAt: (enabledAt - HOUR_MS) / 1000,
  });
  const newAccFresh = makePost({
    shortcode: 'NEW_ACC_FRESH',
    username: 'new_creator',
    takenAt: (enabledAt + 5 * MINUTE_MS) / 1000,
  });

  let currentFeed = [oldAccBase];
  const logs = [];
  t.mock.method(console, 'log', (...args) => {
    logs.push(args.map(String).join(' '));
  });

  const harness = setupAutopostHarness({
    enabledAt,
    settings: {
      INSTAGRAM_URL: 'https://www.instagram.com/old_creator/',
    },
    apifyHandler: async () => ({ posts: currentFeed }),
  });

  // Cycle 1: Old account creates baseline bound to old_creator
  const r1 = await harness.runCron();
  assert.equal(r1.status, 200);
  assert.equal(r1.body.publishedPosts, 0);
  const firstBaseline = harness.firestore.getRaw(`users/${harness.email}/cache/autoPostBaseline`);
  assert.equal(firstBaseline.enabledAt, enabledAt);
  assert.equal(firstBaseline.instagramSource, 'old_creator');
  assert.deepEqual(firstBaseline.postKeys, ['OLD_ACC_BASE']);

  // Switch INSTAGRAM_URL to new_creator (even without changing enabledAt watermark)
  harness.setSetting('INSTAGRAM_URL', 'https://www.instagram.com/new_creator/');
  currentFeed = [newAccOld1h, newAccOld2d];

  // Cycle 2: Mismatching instagramSource forces fresh baseline capture (created: true), 0 old posts published
  const r2 = await harness.runCron();
  assert.equal(r2.status, 200);
  assert.equal(r2.body.publishedPosts, 0);
  assert.equal(r2.body.publishedAccounts, 0);
  assert.equal(harness.state.createPublicationCalls.length, 0);

  const secondBaseline = harness.firestore.getRaw(`users/${harness.email}/cache/autoPostBaseline`);
  assert.equal(secondBaseline.enabledAt, enabledAt);
  assert.equal(secondBaseline.instagramSource, 'new_creator');
  assert.deepEqual([...secondBaseline.postKeys].sort(), ['NEW_ACC_OLD_1H', 'NEW_ACC_OLD_2D']);
  assert.ok(
    logs.some((line) => line.includes('baseline=2 created')),
    'Expected fresh baseline creation log on source switch'
  );

  // Cycle 3: Subsequent new post on new_creator DOES publish!
  currentFeed = [newAccFresh, newAccOld1h, newAccOld2d];
  const r3 = await harness.runCron();
  assert.equal(r3.status, 200);
  assert.equal(r3.body.publishedPosts, 1);
  assert.equal(r3.body.publishedAccounts, 2);
  assert.equal(harness.state.createPublicationCalls.length, 2);
  assert.ok(harness.state.createPublicationCalls.every((p) => p.details[0].content.includes('NEW_ACC_FRESH')));
  assert.equal(harness.trackerSet.has('NEW_ACC_FRESH'), true);
  assert.equal(harness.trackerSet.has('NEW_ACC_OLD_1H'), false);
  assert.equal(harness.trackerSet.has('NEW_ACC_OLD_2D'), false);
});

test('switching INSTAGRAM_URL with watermark reset skips posts between old and new watermarks and publishes subsequent post', async t => {
  const t1 = Date.UTC(2026, 4, 10, 12, 0, 0);
  const oldAccPost = makePost({
    shortcode: 'OLD_SRC_1',
    username: 'source_one',
    takenAt: (t1 + 5 * MINUTE_MS) / 1000,
  });
  const t2 = t1 + 4 * HOUR_MS;
  const newAccPreSwitchPost = makePost({
    shortcode: 'NEW_SRC_PRE_SWITCH',
    username: 'source_two',
    takenAt: (t1 + 2 * HOUR_MS) / 1000,
  });
  const newAccPostSwitchPost = makePost({
    shortcode: 'NEW_SRC_AFTER_SWITCH',
    username: 'source_two',
    takenAt: (t2 + 5 * MINUTE_MS) / 1000,
  });

  let currentFeed = [oldAccPost];
  const logs = [];
  t.mock.method(console, 'log', (...args) => {
    logs.push(args.map(String).join(' '));
  });

  const harness = setupAutopostHarness({
    enabledAt: t1,
    settings: {
      INSTAGRAM_URL: 'https://www.instagram.com/source_one/',
    },
    apifyHandler: async () => ({ posts: currentFeed }),
  });

  // Cycle 1: Old account publishes OLD_SRC_1
  const r1 = await harness.runCron();
  assert.equal(r1.body.publishedPosts, 1);
  assert.equal(harness.state.createPublicationCalls.length, 2);

  // Switch INSTAGRAM_URL and watermark at T2 (as saveUserSetting does)
  harness.setSetting('INSTAGRAM_URL', 'https://www.instagram.com/source_two/');
  harness.setSetting('AUTO_POST_WATERMARK_AT', String(t2));
  harness.setSetting('AUTO_POST_ENABLED_AT', String(t2));
  harness.setSetting('AUTO_POST_ENABLED_SINCE', String(t2));
  currentFeed = [newAccPreSwitchPost];

  // Cycle 2: Captures fresh baseline for source_two; pre-switch post (even > t1) is NOT published
  const r2 = await harness.runCron();
  assert.equal(r2.body.publishedPosts, 0);
  assert.equal(harness.state.createPublicationCalls.length, 2);
  const baselineDoc = harness.firestore.getRaw(`users/${harness.email}/cache/autoPostBaseline`);
  assert.equal(baselineDoc.enabledAt, t2);
  assert.equal(baselineDoc.instagramSource, 'source_two');
  assert.deepEqual(baselineDoc.postKeys, ['NEW_SRC_PRE_SWITCH']);
  assert.ok(logs.some((line) => line.includes('baseline=1 created')));

  // Cycle 3: New post after switch on source_two publishes once per network
  currentFeed = [newAccPostSwitchPost, newAccPreSwitchPost];
  const r3 = await harness.runCron();
  assert.equal(r3.body.publishedPosts, 1);
  assert.equal(r3.body.publishedAccounts, 2);
  assert.equal(harness.state.createPublicationCalls.length, 4);
  const recentCalls = harness.state.createPublicationCalls.slice(2);
  assert.ok(recentCalls.every((p) => p.details[0].content.includes('NEW_SRC_AFTER_SWITCH')));
});

test('legacy autoPostBaseline without instagramSource remains backwards-compatible', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const oldBasePost = makePost({
    shortcode: 'LEGACY_BASE_1',
    takenAt: (enabledAt - 2 * HOUR_MS) / 1000,
  });
  const freshPost = makePost({
    shortcode: 'LEGACY_FRESH_1',
    takenAt: (enabledAt + 5 * MINUTE_MS) / 1000,
  });

  const harness = setupAutopostHarness({
    enabledAt,
    apifyHandler: async () => ({ posts: [freshPost, oldBasePost] }),
  });

  // Pre-seed legacy baseline doc without instagramSource
  harness.firestore.setRaw(`users/${harness.email}/cache/autoPostBaseline`, {
    enabledAt,
    postKeys: ['LEGACY_BASE_1'],
    createdAt: enabledAt - HOUR_MS,
    updatedAt: enabledAt - HOUR_MS,
  });

  const res = await harness.runCron();
  assert.equal(res.status, 200);
  assert.equal(res.body.publishedPosts, 1);
  assert.equal(res.body.publishedAccounts, 2);
  assert.equal(harness.state.createPublicationCalls.length, 2);
  assert.ok(harness.state.createPublicationCalls.every((p) => p.details[0].content.includes('LEGACY_FRESH_1')));
  assert.equal(harness.trackerSet.has('LEGACY_BASE_1'), false);
});

test('cron and manual publish reclaim stale pending publicationLocks (>= 15m) while skipping fresh pending locks', async () => {
  const enabledAt = Date.UTC(2026, 4, 10, 12, 0, 0);
  const post = makePost({ shortcode: 'STALE_LOCK_1', takenAt: (enabledAt + MINUTE_MS) / 1000 });
  const harness = setupAutopostHarness({
    enabledAt,
    apifyHandler: async () => ({ posts: [post] }),
  });

  const postIdentity = autopostLogic.normalizeAutopostIdentity(post);
  const staleLockId = autopostLogic.buildPublicationLockId(harness.email, harness.projectId, 'acc-tg', postIdentity);
  const freshLockId = autopostLogic.buildPublicationLockId(harness.email, harness.projectId, 'acc-vk', postIdentity);

  // acc-tg has a stale pending lock from a crashed container (16 minutes old)
  harness.firestore.setRaw(`users/${harness.email}/publicationLocks/${staleLockId}`, {
    accountId: 'acc-tg',
    networkName: 'Telegram',
    status: 'pending',
    updatedAt: { toMillis: () => Date.now() - 16 * MINUTE_MS },
  });
  // acc-vk has a fresh pending lock from an in-flight container (2 minutes old)
  harness.firestore.setRaw(`users/${harness.email}/publicationLocks/${freshLockId}`, {
    accountId: 'acc-vk',
    networkName: 'VK',
    status: 'pending',
    updatedAt: 'SERVER_TIMESTAMP',
    updatedAtMs: Date.now() - 2 * MINUTE_MS,
  });

  const cronRes = await harness.runCron();
  assert.equal(cronRes.status, 200);
  assert.equal(cronRes.body.publishedPosts, 1);
  assert.equal(cronRes.body.publishedAccounts, 1);
  assert.equal(cronRes.body.skippedDuplicates, 1);
  assert.deepEqual(harness.state.createPublicationCalls.map((p) => p.account_ids[0]), ['acc-tg']);
  assert.equal(harness.trackerSet.has('STALE_LOCK_1'), false);

  const reclaimedLock = harness.firestore.getRaw(`users/${harness.email}/publicationLocks/${staleLockId}`);
  assert.equal(reclaimedLock.status, 'published');
  assert.equal(typeof reclaimedLock.updatedAtMs, 'number');

  // Now verify /api/postmypost/publish also reclaims stale pending locks and respects active ones
  const publishCalls = [];
  const { POST } = loadTs('src/app/api/postmypost/publish/route.ts', {
    'next/server': { NextResponse: MockNextResponse },
    '@/auth': { auth: async () => ({ user: { email: harness.email, id: harness.email } }) },
    '@/app/actions': {
      getUserSettings: async () => ({
        POSTMYPOST_TOKEN: 'pmp-token',
        POSTMYPOST_PROJECT_ID: String(harness.projectId),
      }),
    },
    '@/lib/firebase-admin': { firestore: harness.firestore },
    'firebase-admin/firestore': {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
    },
    '@/lib/autopostLogic': autopostLogic,
    '@/lib/publishingRules': publishingRules,
    '@/lib/publishingText': {
      getPublicationTextLimitViolation: () => null,
    },
    '@/lib/instagram': {
      prepareInstagramMediaForPublish: async ({ mediaUrls }) => ({
        mediaUrls: [...mediaUrls],
        localFilesByIndex: new Map(),
        cleanup: async () => {},
      }),
    },
    '@/lib/slideshow': {
      createSlideshowFile: async () => ({
        filePath: '/tmp/mock-slideshow.mp4',
        fileName: 'slideshow_1.mp4',
        cleanup: async () => {},
      }),
    },
    '@/lib/postmypost': {
      getPostMyPostAccounts: async () => harness.state.pmpAccounts,
      uploadMediaUrlsToPostMyPost: async (urls) => urls.map((_, idx) => 2000 + idx),
      uploadFileToPostMyPost: async () => 9002,
      createPublication: async (payload) => {
        publishCalls.push(payload);
        return { id: 'manual-reclaimed-pub' };
      },
    },
  });

  // Age acc-vk lock past 15 minutes while acc-tg stays published
  harness.firestore.setRaw(`users/${harness.email}/publicationLocks/${freshLockId}`, {
    accountId: 'acc-vk',
    networkName: 'VK',
    status: 'pending',
    updatedAtMs: Date.now() - 16 * MINUTE_MS,
  });

  const req = new Request('https://example.test/api/postmypost/publish', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      postKey: post.postKey,
      postUrl: post.postUrl,
      mediaUrls: post.mediaUrls,
      originalCaption: post.caption,
      networks: [
        { accountId: 'acc-tg', name: 'Telegram', platform: 'telegram', adaptedText: 'TG text' },
        { accountId: 'acc-vk', name: 'VK', platform: 'vkontakte', adaptedText: 'VK text' },
      ],
    }),
  });

  const publishRes = await POST(req);
  assert.equal(publishRes.status, 200);
  const publishBody = await publishRes.json();
  assert.equal(publishCalls.length, 1);
  assert.deepEqual(publishCalls[0].account_ids, ['acc-vk']);
  assert.deepEqual(publishBody.publishedAccounts, [{ accountId: 'acc-vk', networkName: 'VK' }]);
  assert.deepEqual(publishBody.skippedDuplicates, [
    { accountId: 'acc-tg', networkName: 'Telegram', status: 'published' },
  ]);
  const vkLockAfter = harness.firestore.getRaw(`users/${harness.email}/publicationLocks/${freshLockId}`);
  assert.equal(vkLockAfter.status, 'published');
  assert.equal(typeof vkLockAfter.updatedAtMs, 'number');
});
