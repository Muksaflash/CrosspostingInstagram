import assert from 'node:assert/strict';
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

const openaiModels = loadTs('src/lib/openaiModels.ts');
const limitsLib = loadTs('src/lib/platformTextLimits.ts');

function createPublishingTextHarness(shortenImpl) {
  const shortenCalls = [];
  const publishingText = loadTs('src/lib/publishingText.ts', {
    '@/lib/openaiModels': openaiModels,
    '@/lib/platformTextLimits': limitsLib,
    '@/lib/openai': {
      shortenContentToLimits: async (req) => {
        shortenCalls.push(req);
        return shortenImpl(req);
      },
    },
  });
  return { publishingText, shortenCalls };
}

function hasLoneSurrogate(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test('YouTube enforces 5000 UTF-8 bytes (Cyrillic + emoji) and 100 char title at normal, boundary, and boundary+1', async () => {
  const net = { pmpChannelId: 16, name: 'Video Channel' };
  const limits = limitsLib.getPlatformTextLimits(net);
  assert.equal(limits.platform, 'youtube');
  assert.equal(limits.contentMax, 5000);
  assert.equal(limits.contentUnit, 'utf8Bytes');
  assert.equal(limits.titleMax, 100);

  // 2498 * 2 bytes (Cyrillic) + 1 * 4 bytes (emoji) = 5000 UTF-8 bytes
  const exactContent = `${'а'.repeat(2498)}🔥`;
  const overContent = `${exactContent}a`;
  const exactTitle = 'Заголовок '.padEnd(100, 'я');
  const overTitle = `${exactTitle}!`;

  assert.equal(limitsLib.measureTextLength(exactContent, 'utf8Bytes'), 5000);
  assert.equal(limitsLib.measureTextLength(overContent, 'utf8Bytes'), 5001);
  assert.equal(limitsLib.getTextOverflow('Короткий текст 🔥', 'Короткий заголовок', limits), null);
  assert.equal(limitsLib.getTextOverflow(exactContent, exactTitle, limits), null);

  const overflow = limitsLib.getTextOverflow(overContent, overTitle, limits);
  assert.deepEqual(overflow, {
    contentLength: 5001,
    contentMax: 5000,
    contentUnit: 'utf8Bytes',
    titleLength: 101,
    titleMax: 100,
    titleUnit: 'characters',
  });

  const enforced = limitsLib.enforceTextLimits(overContent, overTitle, limits);
  assert.equal(limitsLib.getTextOverflow(enforced.content, enforced.title, limits), null);
  assert.ok(Buffer.byteLength(enforced.content, 'utf8') <= 5000);
  assert.ok(Array.from(enforced.title).length <= 100);

  const { publishingText } = createPublishingTextHarness(async () => ({
    title: 'Короткое название',
    text: 'Короткое описание',
  }));
  const noViolation = await publishingText.ensurePublicationTextLimits({
    network: net,
    title: exactTitle,
    content: exactContent,
    openAiKey: 'sk-test-key',
  });
  assert.equal(noViolation.shortened, false);
  assert.equal(noViolation.content, exactContent);
  assert.equal(noViolation.title, exactTitle);
});

test('TikTok enforces 2200 UTF-16 code units with surrogate-pair emoji without splitting surrogates', () => {
  const net = { pmpChannelId: 9, name: 'Renamed Account' };
  const limits = limitsLib.getPlatformTextLimits(net);
  assert.equal(limits.platform, 'tiktok');
  assert.equal(limits.contentMax, 2200);
  assert.equal(limits.contentUnit, 'utf16');

  const normal = 'Short caption 🚀 #fyp';
  const exact = '🔥'.repeat(1100);
  const over = `${'a'.repeat(2199)}🔥`; // 2201 UTF-16 code units

  assert.equal(exact.length, 2200);
  assert.equal(over.length, 2201);
  assert.equal(limitsLib.getTextOverflow(normal, '', limits), null);
  assert.equal(limitsLib.getTextOverflow(exact, '', limits), null);

  const overflow = limitsLib.getTextOverflow(over, '', limits);
  assert.equal(overflow?.contentLength, 2201);
  assert.equal(overflow?.contentMax, 2200);
  assert.equal(overflow?.contentUnit, 'utf16');

  const enforced = limitsLib.enforceTextLimits(over, '', limits);
  assert.equal(limitsLib.getTextOverflow(enforced.content, '', limits), null);
  assert.ok(enforced.content.length <= 2200);
  assert.equal(hasLoneSurrogate(enforced.content), false);
});

test('Threads, Pinterest, Telegram, VK, LinkedIn, Reddit, and X enforce exact character boundaries', () => {
  const cases = [
    { name: 'Threads', net: { pmpChannelId: 17, name: 'Th' }, contentMax: 500 },
    { name: 'Pinterest', net: { pmpChannelId: 7, name: 'Pin' }, contentMax: 500, titleMax: 100 },
    { name: 'Telegram', net: { pmpChannelId: 6, name: 'TG' }, contentMax: 1024 },
    { name: 'VK', net: { pmpChannelId: 2, name: 'VK' }, contentMax: 16000 },
    { name: 'LinkedIn', net: { pmpChannelId: 8, name: 'LI' }, contentMax: 3000 },
    { name: 'Reddit', net: { pmpChannelId: 14, name: 'RD' }, contentMax: 40000, titleMax: 300 },
    { name: 'X', net: { platform: 'twitter', name: 'X' }, contentMax: 280 },
  ];

  for (const item of cases) {
    const limits = limitsLib.getPlatformTextLimits(item.net);
    assert.ok(limits, `Expected limits for ${item.name}`);

    const normalContent = 'Normal post text';
    const exactContent = 'x'.repeat(item.contentMax);
    const overContent = 'x'.repeat(item.contentMax + 1);
    const normalTitle = item.titleMax ? 'Normal title' : '';
    const exactTitle = item.titleMax ? 't'.repeat(item.titleMax) : '';
    const overTitle = item.titleMax ? 't'.repeat(item.titleMax + 1) : '';

    assert.equal(limitsLib.getTextOverflow(normalContent, normalTitle, limits), null);
    assert.equal(limitsLib.getTextOverflow(exactContent, exactTitle, limits), null);

    const overflow = limitsLib.getTextOverflow(overContent, overTitle, limits);
    assert.equal(overflow?.contentLength, item.contentMax + 1);
    assert.equal(overflow?.contentMax, item.contentMax);
    if (item.titleMax) {
      assert.equal(overflow?.titleLength, item.titleMax + 1);
      assert.equal(overflow?.titleMax, item.titleMax);
    }

    const enforced = limitsLib.enforceTextLimits(overContent, overTitle, limits);
    assert.equal(limitsLib.getTextOverflow(enforced.content, enforced.title, limits), null);
    assert.ok(Array.from(enforced.content).length <= item.contentMax);
    if (item.titleMax) {
      assert.ok(Array.from(enforced.title).length <= item.titleMax);
    }
  }
});

test('hashtags, emojis, and URLs trim cleanly without exceeding platform limits', async () => {
  const { publishingText } = createPublishingTextHarness(async () => ({
    title: 'Should not be called',
    text: 'Should not be called',
  }));

  const richText = [
    'Check out our new studio update 🚀✨🔥 with full behind-the-scenes breakdown and lighting setup notes.',
    'Read more at https://example.com/articles/lighting-setup-2026?utm_source=instagram&utm_medium=crosspost',
    'More notes here for extra length so we cross the limit cleanly without breaking words or surrogates.',
    '#photography #lighting #behindthescenes #studio #creativeprocess #reels #instagram #automation',
  ].join(' ');

  for (const net of [
    { platform: 'twitter', name: 'X' },
    { pmpChannelId: 17, name: 'Threads' },
    { pmpChannelId: 6, name: 'Telegram' },
    { pmpChannelId: 9, name: 'TikTok' },
    { pmpChannelId: 16, name: 'YouTube' },
  ]) {
    const limits = limitsLib.getPlatformTextLimits(net);
    const repeatCount = limits.platform === 'youtube' ? 600 : limits.platform === 'tiktok' ? 350 : 120;
    const expanded = `${richText} ${'🔥 #tag '.repeat(repeatCount)}`;
    const enforced = limitsLib.enforceTextLimits(expanded, 'Title 🔥 #test', limits);
    assert.equal(limitsLib.getTextOverflow(enforced.content, enforced.title, limits), null);
    assert.equal(hasLoneSurrogate(enforced.content), false);

    const result = await publishingText.ensurePublicationTextLimits({
      network: net,
      title: 'Title 🔥 #test',
      content: expanded,
    });
    assert.equal(result.shortened, true);
    assert.equal(publishingText.getPublicationTextLimitViolation({
      network: net,
      title: result.title,
      content: result.content,
    }), null);
    assert.equal(hasLoneSurrogate(result.content), false);
  }
});

test('ensurePublicationTextLimits passes exact model to shortenContentToLimits and falls back deterministically when needed', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});

  // 1. Exact selected model + deterministic clamp if OpenAI response is still slightly over limit
  {
    const { publishingText, shortenCalls } = createPublishingTextHarness(async () => ({
      title: 'T'.repeat(108),
      text: 'A'.repeat(515),
    }));

    const result = await publishingText.ensurePublicationTextLimits({
      network: { pmpChannelId: 7, name: 'My Pin Board' },
      title: 'Initial Title '.repeat(12),
      content: 'Long Pinterest description '.repeat(30),
      openAiKey: 'sk-fixture-key',
      model: 'gpt-6.1-sol',
    });

    assert.equal(shortenCalls.length, 1);
    assert.equal(shortenCalls[0].model, 'gpt-6.1-sol');
    assert.equal(shortenCalls[0].platformLabel, 'Pinterest');
    assert.equal(shortenCalls[0].titleLimit, '100 characters');
    assert.equal(shortenCalls[0].contentLimit, '500 characters');
    assert.equal(result.shortened, true);
    assert.ok(Array.from(result.title).length <= 100);
    assert.ok(Array.from(result.content).length <= 500);
    assert.equal(publishingText.getPublicationTextLimitViolation({
      network: { pmpChannelId: 7 },
      title: result.title,
      content: result.content,
    }), null);
  }

  // 2. Missing OpenAI key -> deterministic fallback without calling shortenContentToLimits
  {
    const { publishingText, shortenCalls } = createPublishingTextHarness(async () => {
      assert.fail('shortenContentToLimits must not be called without openAiKey');
    });

    const result = await publishingText.ensurePublicationTextLimits({
      network: { platform: 'twitter', name: 'X' },
      title: '',
      content: 'Word '.repeat(80),
      openAiKey: '',
      model: 'gpt-5.4-thinking',
    });

    assert.equal(shortenCalls.length, 0);
    assert.equal(result.shortened, true);
    assert.ok(Array.from(result.content).length <= 280);
  }

  // 3. OpenAI error -> deterministic fallback
  {
    const { publishingText, shortenCalls } = createPublishingTextHarness(async () => {
      throw new Error('Mock OpenAI 500');
    });

    const result = await publishingText.ensurePublicationTextLimits({
      network: { pmpChannelId: 17, name: 'Threads' },
      title: '',
      content: 'Sentence one. '.repeat(60),
      openAiKey: 'sk-fixture-key',
      model: 'gpt-5.4-thinking',
    });

    assert.equal(shortenCalls.length, 1);
    assert.equal(shortenCalls[0].model, 'gpt-5.4-thinking');
    assert.equal(result.shortened, true);
    assert.ok(Array.from(result.content).length <= 500);
  }

  // 4. Default model used when model is omitted
  {
    const { publishingText, shortenCalls } = createPublishingTextHarness(async () => ({
      title: '',
      text: 'Shortened text',
    }));

    await publishingText.ensurePublicationTextLimits({
      network: { pmpChannelId: 6, name: 'Telegram' },
      title: '',
      content: 'z'.repeat(1100),
      openAiKey: 'sk-fixture-key',
    });

    assert.equal(shortenCalls.length, 1);
    assert.equal(shortenCalls[0].model, openaiModels.DEFAULT_OPENAI_MODEL);
    assert.equal(shortenCalls[0].contentLimit, '1024 characters');
  }
});
