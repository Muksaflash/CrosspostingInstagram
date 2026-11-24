import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Module, createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
function load(path, mocks = {}) {
  const filename = fileURLToPath(new URL(`../${path}`, import.meta.url));
  const mod = new Module(filename);
  mod.filename = filename;
  mod.require = id => {
    if (Object.hasOwn(mocks, id)) return mocks[id];
    if (id === 'react/jsx-runtime' || id === 'lucide-react') return require(id);
    assert.fail(`Unexpected Dashboard dependency: ${id}`);
  };
  mod._compile(ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText, filename);
  return mod.exports;
}

const models = load('src/lib/openaiModels.ts');
const { translations } = load('src/i18n/translations.ts');
const modelSelector = load('src/components/OpenAiModelSelect.tsx', { '@/lib/openaiModels': models }).default;
const prompts = load('src/lib/prompts.ts');
const savedModel = 'gpt-5.4-thinking';
const selectedModel = 'gpt-6-luna';
const post = { caption: 'Fixture caption' };
const placeholder = () => null;
const originalFetch = globalThis.fetch;
let unexpectedRequests = 0;
before(() => {
  globalThis.fetch = async () => { unexpectedRequests++; assert.fail('Unexpected network request'); };
});
after(() => {
  globalThis.fetch = originalFetch;
  assert.equal(unexpectedRequests, 0);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function findNodes(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(child => findNodes(child, predicate));
  if (!node?.props) return [];
  return [...(predicate(node) ? [node] : []), ...findNodes(node.props.children, predicate)];
}

function harness(language = 'en', { deferWrites = false } = {}) {
  const state = [];
  const memo = [];
  const effects = [];
  const reads = [];
  const adaptations = [];
  const saves = [];
  const writes = [];
  const words = translations[language].dashboard;
  const networks = ['VK', 'Telegram'].map(name => ({ name, enabled: true, prompt: `Prompt for ${name}` }));
  let cursor;
  let pendingEffects;
  const react = {
    useState(value) {
      const i = cursor++;
      if (!(i in state)) state[i] = value;
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
    useRef(value) {
      const i = cursor++;
      return state[i] ??= { current: value };
    },
    useCallback(callback) {
      const i = cursor++;
      return memo[i] ??= callback;
    },
    useEffect(callback, dependencies) {
      const i = cursor++;
      if (!effects[i] || dependencies.some((value, j) => !Object.is(value, effects[i][j]))) {
        effects[i] = dependencies;
        pendingEffects.push(callback);
      }
    },
  };
  const unexpected = [];
  const Dashboard = load('src/components/Dashboard.tsx', {
    react, 'next/image': placeholder, 'next-auth/react': {}, 'react-datepicker': { registerLocale: () => {} },
    'react-datepicker/dist/react-datepicker.css': {}, 'date-fns/locale/ru': {}, 'date-fns/locale/en-US': {},
    '@/components/InstagramProbe': placeholder, '@/components/OpenAiModelSelect': modelSelector,
    '@/i18n/translations': { translations }, '@/lib/openaiModels': models, '@/lib/prompts': prompts,
    '@/components/LanguageProvider': { useLanguage: () => ({ language,
      t: (section, path) => path.split('.').reduce((object, key) => object?.[key], translations[language][section]) || path,
    }) },
    '@/app/actions': new Proxy({ getUserSettings: () => {
      const read = deferred(); reads.push(read); return read.promise;
    }, getQuotas: async () => null, adaptPostText: async (...args) => {
      adaptations.push(args); return { title: 'Fixture title', text: 'Adapted text' };
    }, saveSocialNetwork: async () => {}, saveUserSetting: async (...args) => {
      saves.push(args);
      if (deferWrites) {
        const write = deferred(); writes.push(write); await write.promise;
      }
    } }, {
      get(target, key) {
        if (key === '__esModule' || key === 'then') return undefined;
        if (Object.hasOwn(target, key)) return target[key];
        unexpected.push(key);
        assert.fail(`Unexpected Dashboard action: ${String(key)}`);
      },
    }),
  }).default;
  const render = () => {
    cursor = 0;
    pendingEffects = [];
    return Dashboard({ initialNetworks: networks, initialPost: post });
  };
  const buttons = (tree, label) => findNodes(tree, node => node.type === 'button'
    && [node.props.children].flat().includes(label));
  const adaptButtons = tree => [...buttons(tree, words.adaptBtn), ...buttons(tree, words.networkCard.rewrite)];
  const assertLocked = async tree => {
    const controls = adaptButtons(tree);
    assert.equal(controls.length, 3);
    assert.ok(controls.every(control => control.props.disabled));
    for (const button of controls) await button.props.onClick();
    assert.deepEqual(adaptations, [], 'Even calling disabled handlers must not adapt');
    assert.deepEqual(unexpected, []);
  };
  const adaptBoth = async model => {
    const tree = render();
    const [all, single, second] = adaptButtons(tree);
    assert.ok(all && single && second);
    assert.ok(!all.props.disabled && !single.props.disabled && !second.props.disabled);
    await single.props.onClick();
    await all.props.onClick();
    assert.deepEqual(adaptations.map(args => [args[3], args[4].name]), [[model, 'VK'], [model, 'VK'], [model, 'Telegram']]);
    assert.deepEqual(unexpected, []);
  };
  return { render, flushEffects: () => pendingEffects.forEach(effect => effect()), reads,
    words, buttons, assertLocked, adaptBoth, saves, writes };
}

test('both Dashboard adaptation actions wait for delayed gpt-5.4-thinking settings', async () => {
  const app = harness();
  const first = app.render();
  await app.assertLocked(first);
  app.flushEffects();
  assert.equal(app.reads.length, 1);
  await app.assertLocked(app.render());
  app.reads[0].resolve({ OPENAI_MODEL: savedModel });
  await app.reads[0].promise;
  await app.adaptBoth(savedModel);
});

for (const failure of ['null', 'rejection']) {
  test(`settings ${failure} keeps both actions disabled until a successful retry`, async () => {
    const app = harness('ru');
    app.render();
    app.flushEffects();
    const initial = app.reads[0];
    if (failure === 'null') initial.resolve(null);
    else initial.reject(new Error('Fixture read failure'));
    await initial.promise.catch(() => {});
    const failed = app.render();
    assert.equal(findNodes(failed, node => node.props.role === 'alert')[0]?.props.children, app.words.settingsLoad.error);
    await app.assertLocked(failed);
    const [retry] = app.buttons(failed, app.words.settingsLoad.retry);
    const retrying = retry.props.onClick();
    assert.equal(app.reads.length, 2);
    await app.assertLocked(app.render());
    app.reads[1].resolve({ OPENAI_MODEL: savedModel });
    await retrying;
    await app.adaptBoth(savedModel);
  });
}

test('Terra is used only after a successful read without a model', async () => {
  const app = harness();
  app.render();
  app.flushEffects();
  await app.assertLocked(app.render());
  app.reads[0].resolve({});
  await app.reads[0].promise;
  await app.adaptBoth('gpt-6.1-terra');
  assert.deepEqual(app.saves, [], 'Using the default does not persist it');
});

test('both actions use the model explicitly selected in settings', async () => {
  const app = harness();
  const first = app.render();
  app.flushEffects();
  app.buttons(first, app.words.tabs.settings)[0].props.onClick();
  assert.equal(app.reads.length, 1, 'Opening settings during initial load does not duplicate the read');
  app.reads[0].resolve({ OPENAI_MODEL: savedModel });
  await app.reads[0].promise;
  const settings = app.render();
  const [selector] = findNodes(settings, node => node.type === modelSelector);
  assert.equal(selector.props.value, savedModel);
  selector.props.onChange(selectedModel);
  app.buttons(settings, app.words.tabs.dashboard)[0].props.onClick();
  await app.adaptBoth(selectedModel);
  assert.deepEqual(app.saves, [['OPENAI_MODEL', selectedModel]]);
});

async function openModelSettings(app) {
  const first = app.render();
  app.flushEffects();
  app.buttons(first, app.words.tabs.settings)[0].props.onClick();
  app.reads[0].resolve({ OPENAI_MODEL: savedModel });
  await app.reads[0].promise;
  return app.render();
}

const selectorIn = tree => findNodes(tree, node => node.type === modelSelector)[0];
const alertIn = tree => findNodes(tree, node => node.props.role === 'alert')[0]?.props.children;

test('RU and EN settings render only the remaining integration fields', async () => {
  for (const language of ['ru', 'en']) {
    const app = harness(language);
    const tree = await openModelSettings(app);
    const labels = findNodes(tree, node => node.type === 'label').map(node => node.props.children);
    const fields = app.words.settingsText.fields;
    const integrations = ['OPENAI_MODEL', 'OPENAI_API_KEY', 'APIFY_TOKEN', 'RAPIDAPI_KEY',
      'POSTMYPOST_TOKEN', 'POSTMYPOST_PROJECT_ID', 'INSTAGRAM_URL'];
    assert.deepEqual(Object.keys(fields), integrations);
    assert.deepEqual(labels, integrations.map(key => fields[key].label));
  }
});

for (const writeFirst of [false, true]) {
  test(`tab refresh cannot overwrite Luna when the stale read settles ${writeFirst ? 'after' : 'before'} the write`, async () => {
    const app = harness('en', { deferWrites: true });
    const settings = await openModelSettings(app);
    const save = selectorIn(settings).props.onChange(selectedModel);
    const [write] = app.writes;
    app.buttons(app.render(), app.words.tabs.dashboard)[0].props.onClick();
    app.buttons(app.render(), app.words.tabs.settings)[0].props.onClick();
    assert.equal(app.reads.length, 2);
    const [, stale] = app.reads;
    if (writeFirst) {
      write.resolve();
      await save;
    }
    stale.resolve({ OPENAI_MODEL: savedModel });
    await stale.promise;
    const refreshed = app.render();
    assert.equal(selectorIn(refreshed).props.value, selectedModel);
    if (!writeFirst) {
      write.resolve();
      await save;
    }
    assert.equal(selectorIn(app.render()).props.value, selectedModel);
    app.buttons(refreshed, app.words.tabs.dashboard)[0].props.onClick();
    await app.adaptBoth(selectedModel);
  });
}

test('a read started before a newer choice preserves it; a read started after saving can refresh it', async () => {
  const app = harness('en', { deferWrites: true });
  const settings = await openModelSettings(app);
  const changeModel = selectorIn(settings).props.onChange;
  app.buttons(settings, app.words.tabs.dashboard)[0].props.onClick();
  app.buttons(app.render(), app.words.tabs.settings)[0].props.onClick();
  const save = changeModel(selectedModel);
  app.writes[0].resolve();
  await save;
  app.reads[1].resolve({ OPENAI_MODEL: savedModel });
  await app.reads[1].promise;
  assert.equal(selectorIn(app.render()).props.value, selectedModel);
  app.buttons(app.render(), app.words.tabs.dashboard)[0].props.onClick();
  app.buttons(app.render(), app.words.tabs.settings)[0].props.onClick();
  app.reads[2].resolve({ OPENAI_MODEL: 'gpt-6.1-sol' });
  await app.reads[2].promise;
  assert.equal(selectorIn(app.render()).props.value, 'gpt-6.1-sol');
});

test('multiple quick selections serialize writes and preserve the last choice', async () => {
  const app = harness('en', { deferWrites: true });
  const selector = selectorIn(await openModelSettings(app));
  const first = selector.props.onChange('gpt-6.1-sol');
  const superseded = selector.props.onChange('gpt-6.1-terra');
  const last = selector.props.onChange(selectedModel);
  assert.equal(selectorIn(app.render()).props.value, selectedModel);
  assert.deepEqual(app.saves, [['OPENAI_MODEL', 'gpt-6.1-sol']], 'Last write must not start before the first one settles');
  app.writes[0].resolve();
  await Promise.all([first, superseded]);
  assert.deepEqual(app.saves, [['OPENAI_MODEL', 'gpt-6.1-sol'], ['OPENAI_MODEL', selectedModel]]);
  app.writes[1].resolve();
  await last;
  assert.equal(selectorIn(app.render()).props.value, selectedModel);
  app.buttons(app.render(), app.words.tabs.dashboard)[0].props.onClick();
  await app.adaptBoth(selectedModel);
});

test('save failure stays visible across a refresh and can retry the selected model', async () => {
  const app = harness('ru', { deferWrites: true });
  const save = selectorIn(await openModelSettings(app)).props.onChange(selectedModel);
  app.writes[0].reject(new Error('Fixture write failure'));
  await save;
  assert.equal(alertIn(app.render()), app.words.settingsLoad.modelSaveError);
  app.buttons(app.render(), app.words.tabs.dashboard)[0].props.onClick();
  app.buttons(app.render(), app.words.tabs.settings)[0].props.onClick();
  app.reads[1].resolve({ OPENAI_MODEL: savedModel });
  await app.reads[1].promise;
  assert.equal(selectorIn(app.render()).props.value, selectedModel);
  const failed = app.render();
  assert.equal(alertIn(failed), app.words.settingsLoad.modelSaveError);
  const retry = app.buttons(failed, app.words.settingsLoad.retryModelSave)[0].props.onClick();
  await Promise.resolve();
  assert.deepEqual(app.saves, [['OPENAI_MODEL', selectedModel], ['OPENAI_MODEL', selectedModel]]);
  app.writes[1].resolve();
  await retry;
  assert.equal(alertIn(app.render()), undefined);
  app.buttons(app.render(), app.words.tabs.dashboard)[0].props.onClick();
  await app.adaptBoth(selectedModel);
});

test('Firestore write errors reach the caller for model settings without changing other saves', async t => {
  const doc = { get: async () => ({ exists: false }), collection: () => collection };
  const collection = { doc: () => doc };
  const firestore = { collection: () => collection, batch: () => ({
    set() {}, async commit() { throw new Error('Fixture write failure'); },
  }) };
  t.mock.method(console, 'error', () => {});
  const actions = load('src/app/actions.ts', {
    '@/auth': { auth: async () => ({ user: { email: 'fixture@example.invalid' } }) },
    '@/lib/probePublicationGuard': {}, '@/lib/firebase-admin': { firestore },
    'firebase-admin/firestore': { FieldValue: { serverTimestamp: () => 0 } },
    'next/cache': { revalidatePath: () => assert.fail('Failed write must not revalidate') },
    'next/headers': { headers: async () => new Headers() },
  });
  await assert.rejects(actions.saveUserSetting('OPENAI_MODEL', selectedModel), /OPENAI_MODEL_SAVE_FAILED/);
  await actions.saveUserSetting('LANGUAGE', 'ru');
});

test('legacy Cloudinary settings are never returned or rewritten, and Instagram quota is preserved', async () => {
  const retired = ['CLOUD_NAME', 'API_KEY', 'API_SECRET', 'REG_DATE'].map(field => `CLOUDINARY_${field}`);
  const settings = { RAPIDAPI_KEY: 'fixture', POSTMYPOST_PROJECT_ID: '321' };
  const resetEpochMs = new Date(2026, 0, 15).getTime();
  let quotaReads = 0;
  let writes = 0;
  const firestore = {
    collection(name) {
      assert.equal(name, 'users');
      return { doc: () => ({ collection: name => {
        if (name === 'settings') return {
          get: async () => ({ forEach: cb => {
            for (const id of retired) cb({ id, data: () => assert.fail('Legacy value should not be read') });
            for (const [id, value] of Object.entries(settings)) cb({ id, data: () => ({ value }) });
          } }),
          doc: () => { writes++; assert.fail('Legacy setting should not be accessed for a write'); },
        };
        assert.equal(name, 'cache');
        return { doc: id => {
          assert.equal(id, 'instagramQuota');
          return { get: async () => {
            quotaReads++;
            return { exists: true, data: () => ({ limit: 1000, remaining: 42, resetEpochMs }) };
          } };
        } };
      } }) };
    },
  };
  const actions = load('src/app/actions.ts', {
    '@/auth': { auth: async () => ({ user: { email: 'fixture@example.invalid' } }) },
    '@/lib/firebase-admin': { firestore },
    'firebase-admin/firestore': {}, 'next/cache': {}, 'next/headers': {},
  });
  assert.deepEqual(await actions.getUserSettings(), settings);
  for (const key of retired) await assert.rejects(actions.saveUserSetting(key, 'fixture'), /SETTING_REMOVED/);
  assert.equal(writes, 0);
  assert.deepEqual(await actions.getQuotas(), { instagram: { limit: 1000, remaining: 42 }, instagramRefreshDate: '15.01' });
  settings.APIFY_TOKEN = 'fixture';
  assert.deepEqual(await actions.getQuotas(), { instagram: null, instagramRefreshDate: null });
  assert.equal(quotaReads, 1);
});
