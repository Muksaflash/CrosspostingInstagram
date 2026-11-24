import assert from 'node:assert/strict';
import { before, after, afterEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { Module, createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = fileURLToPath(new URL('../', import.meta.url));
function load(relative, mocks = {}) {
  const filename = path.join(root, relative);
  const output = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const mod = new Module(filename);
  mod.filename = filename;
  mod.require = id => {
    if (Object.hasOwn(mocks, id)) return mocks[id];
    if (id === 'react/jsx-runtime') return require(id);
    assert.fail(`Unexpected model-test dependency: ${id}`);
  };
  mod._compile(output, filename);
  return mod.exports;
}

const catalog = load('src/lib/openaiModels.ts');
const modelMocks = { '@/lib/openaiModels': catalog };
const ai = load('src/lib/openai.ts', modelMocks);
const limits = load('src/lib/platformTextLimits.ts');
const publishing = load('src/lib/publishingText.ts', { ...modelMocks,
  '@/lib/openai': ai, '@/lib/platformTextLimits': limits });
const Select = load('src/components/OpenAiModelSelect.tsx', modelMocks).default;
const { translations } = load('src/i18n/translations.ts');
const apiKey = 'sk-fixture-not-a-real-key';
const requests = [];
let reply;
let violations = 0;
const transports = [[http, 'request'], [http, 'get'], [https, 'request'], [https, 'get'],
  [net, 'connect'], [net, 'createConnection'], [tls, 'connect']];
const originals = transports.map(([transport, name]) => transport[name]);
const originalFetch = globalThis.fetch;
before(() => {
  const blocked = () => { violations++; throw new Error('UNEXPECTED_NETWORK'); };
  transports.forEach(([transport, name]) => { transport[name] = blocked; });
  syncBuiltinESMExports();
  globalThis.fetch = async (url, options) => {
    if (url !== 'https://api.openai.com/v1/chat/completions'
      || options?.method !== 'POST' || options?.headers?.Authorization !== `Bearer ${apiKey}`) return blocked();
    const payload = JSON.parse(options.body);
    requests.push({ payload, signal: options.signal });
    if (reply) return reply(payload);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ title: 'Useful fixture title', text: 'Adapted fixture text' }) } }] });
  };
});
afterEach(() => {
  requests.length = 0;
  reply = undefined;
  assert.equal(violations, 0, 'Unexpected requests fail even when caught by application code');
});
after(() => {
  globalThis.fetch = originalFetch;
  transports.forEach(([transport, name], index) => { transport[name] = originals[index]; });
  syncBuiltinESMExports();
});

const cases = [
  [undefined, 'gpt-6.1-terra', 'none'],
  ['', 'gpt-6.1-terra', 'none'],
  ['gpt-6.1-terra', 'gpt-6.1-terra', 'none'],
  ['gpt-6-luna', 'gpt-6-luna', 'none'],
  ['gpt-6.1-sol', 'gpt-6.1-sol', 'medium'],
  ['gpt-5.4', 'gpt-5.4', 'none'],
  ['gpt-5.4-thinking', 'gpt-5.4', 'medium'],
  ['gpt-5.2', 'gpt-5.2', 'none'],
  ['gpt-5.2-thinking', 'gpt-5.2', 'medium'],
  ['gpt-5', 'gpt-5', undefined],
  ['gpt-5-mini', 'gpt-5-mini', undefined],
  ['gpt-5-nano', 'gpt-5-nano', undefined],
  ['custom-thinking-snapshot', 'custom-thinking-snapshot', undefined],
];
for (const [selected, model, effort] of cases) {
  test(`adaptation, title and shortening preserve ${String(selected)} and compatible parameters`, async () => {
    const signal = new AbortController().signal;
    const adapted = await ai.adaptText('Original', 'Network prompt', 'Main prompt', selected, apiKey, signal);
    assert.equal(adapted.text, 'Adapted fixture text');
    assert.equal(adapted.title, 'Useful fixture title');
    assert.equal(requests.length, 2, 'No added calls for model selection');
    assert.match(requests[0].payload.messages[1].content, /Main prompt\n\nNetwork prompt/);
    assert.match(requests[1].payload.messages[0].content, /Generate one meaningful/);
    await ai.shortenContentToLimits({ title: adapted.title, text: adapted.text,
      platformLabel: 'VK', model: selected, apiKey, signal });
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.equal(request.payload.model, model);
      assert.equal(request.payload.reasoning_effort, effort);
      assert.equal(request.payload.temperature, effort === 'none' ? 1 : undefined);
      assert.equal(Object.hasOwn(request.payload, 'temperature'), effort === 'none');
      assert.deepEqual(request.payload.response_format, { type: 'json_object' });
      assert.equal(request.signal, signal);
      assert.equal('tools' in request.payload, false);
    }
  });
}

test('model/access error does not retry or silently switch models', async () => {
  reply = () => Response.json({ error: { message: 'model_not_found' } }, { status: 404 });
  await assert.rejects(ai.adaptText('Original', 'Prompt', '', 'gpt-6.1-terra', apiKey), /404/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].payload.model, 'gpt-6.1-terra');
});

test('title error retains existing fallback without another model or retry', async () => {
  reply = () => requests.length === 1
    ? Response.json({ choices: [{ message: { content: '{"title":"Original draft title","text":"Prepared text"}' } }] })
    : Response.json({ error: 'fixture failure' }, { status: 500 });
  assert.equal((await ai.adaptText('Original', 'Prompt', '', 'gpt-6.1-sol', apiKey)).title, 'Original draft title');
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => request.payload.model === 'gpt-6.1-sol'));
});

test('publication shortening uses the centralized default only for a missing selection', async () => {
  for (const selected of [undefined, 'gpt-5.4-thinking']) {
    const result = await publishing.ensurePublicationTextLimits({ network: { name: 'Pinterest', platform: 'pinterest' },
      title: 'Title', content: 'x'.repeat(650), openAiKey: apiKey, model: selected });
    assert.equal(result.content, 'Adapted fixture text');
  }
  assert.equal(requests.length, 2);
  assert.equal(requests[0].payload.model, 'gpt-6.1-terra');
  assert.equal(requests[1].payload.model, 'gpt-5.4');
  assert.equal(requests[1].payload.reasoning_effort, 'medium');
});

for (const language of ['ru', 'en']) {
  test(`${language} model selector preserves new, legacy and custom saved choices in both themes`, () => {
    const labels = translations[language].dashboard.settingsText.models;
    assert.deepEqual(Object.keys(labels).sort(), catalog.OPENAI_MODEL_PRESETS.map(preset => preset.id).sort());
    for (const [value] of cases) {
      for (const theme of ['light', 'dark']) {
        let saved;
        const element = Select({ value, labels, onChange: choice => { saved = choice; },
          className: `${theme} bg-white dark:bg-zinc-900` });
        const html = renderToStaticMarkup(element);
        assert.equal(saved, undefined, 'Rendering must not migrate saved settings');
        const selected = html.match(/<option value="([^"]*)" selected=""/g);
        assert.equal(selected?.length, 1);
        assert.ok(selected[0].includes(`value="${value || 'gpt-6.1-terra'}"`));
        assert.ok(html.includes(labels['gpt-6.1-terra']));
        assert.ok(html.includes('dark:bg-zinc-900'));
        element.props.onChange({ target: { value: 'gpt-6-luna' } });
        assert.equal(saved, 'gpt-6-luna');
      }
    }
  });
}
