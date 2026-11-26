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
const platformTextLimits = load('src/lib/platformTextLimits.ts');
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

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node?.props?.children !== undefined) return textOf(node.props.children);
  return '';
}

function harness(language = 'en', { deferWrites = false, initialNetworks, quotas = null } = {}) {
  const state = [];
  const memo = [];
  const effects = [];
  const reads = [];
  const adaptations = [];
  const saves = [];
  const networkSaves = [];
  const writes = [];
  const words = translations[language].dashboard;
  const networks = initialNetworks ?? ['VK', 'Telegram'].map(name => ({ name, enabled: true, prompt: `Prompt for ${name}` }));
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
    '@/lib/platformTextLimits': platformTextLimits,
    '@/components/LanguageProvider': { useLanguage: () => ({ language,
      t: (section, path) => path.split('.').reduce((object, key) => object?.[key], translations[language][section]) || path,
    }) },
    '@/app/actions': new Proxy({ getUserSettings: () => {
      const read = deferred(); reads.push(read); return read.promise;
    }, getQuotas: async () => (typeof quotas === 'function' ? quotas() : quotas), adaptPostText: async (...args) => {
      adaptations.push(args); return { title: 'Fixture title', text: 'Adapted text' };
    }, saveSocialNetwork: async (...args) => { networkSaves.push(args); }, saveUserSetting: async (...args) => {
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
    words, buttons, assertLocked, adaptBoth, saves, networkSaves, writes };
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
    const integrations = ['OPENAI_MODEL', 'OPENAI_API_KEY', 'APIFY_TOKEN',
      'POSTMYPOST_TOKEN', 'POSTMYPOST_PROJECT_ID', 'INSTAGRAM_URL'];
    assert.ok(!Object.hasOwn(fields, 'RAPIDAPI_KEY'));
    assert.deepEqual(Object.keys(fields), integrations);
    assert.deepEqual(labels, integrations.map(key => fields[key].label));
    assert.ok(!textOf(tree).includes('RapidAPI'));
  }
});

test('main Dashboard omits global Pinterest Link card while Pinterest Advanced Settings modal keeps PIN link input', async () => {
  for (const language of ['ru', 'en']) {
    const app = harness(language, {
      initialNetworks: [{ name: 'Pinterest Main', platform: 'pinterest', pmpChannelId: 7, enabled: true, prompt: 'p' }],
    });
    app.render();
    app.flushEffects();
    app.reads[0].resolve({ OPENAI_MODEL: savedModel, PINTEREST_LINK: 'https://legacy.example/pin' });
    await app.reads[0].promise;

    const dashboardTree = app.render();
    const dashboardText = textOf(dashboardTree);
    assert.ok(!Object.hasOwn(app.words, 'pinterestLink'));
    assert.ok(!dashboardText.includes('Link for Pinterest'));
    assert.ok(!dashboardText.includes('Ссылка для Pinterest'));
    assert.ok(!dashboardText.includes('📌'));
    assert.ok(!dashboardText.includes('https://legacy.example/pin'));
    assert.equal(findNodes(dashboardTree, node => node.type === 'input' && node.props.type === 'url').length, 0);

    const modal = openAdvancedSettings(app, 0);
    const pinterestLabels = findNodes(modal, node => node.type === 'label' && textOf(node) === app.words.modals.pinterestPinLink);
    assert.equal(pinterestLabels.length, 1);
    const pinInputs = findNodes(modal, node => node.type === 'input' && node.props.type === 'url');
    assert.equal(pinInputs.length, 1);
    assert.ok(textOf(modal).includes(app.words.modals.pinterestPinLinkDesc));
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

test('legacy Cloudinary settings are never returned or rewritten, and Instagram + Apify quotas are handled', async t => {
  const retired = ['CLOUD_NAME', 'API_KEY', 'API_SECRET', 'REG_DATE'].map(field => `CLOUDINARY_${field}`);
  const settings = { RAPIDAPI_KEY: 'fixture', POSTMYPOST_PROJECT_ID: '321' };
  const resetEpochMs = new Date(2026, 0, 15).getTime();
  const apifyQuotaFixture = {
    usedUsd: 0.75,
    limitUsd: 5,
    remainingUsd: 4.25,
    pricePerPostUsd: 0.0027,
    estimatedPostsRemaining: 1574,
    estimatedFeedChecksRemaining: 262,
    postsPerFeedCheck: 6,
    estimatedRemainingChecks: 262,
    windowLimit: 6,
    planLabel: 'FREE',
    refreshDate: '01.12',
  };
  let apifyQuotaResult = apifyQuotaFixture;
  let apifyQuotaShouldThrow = false;
  let apifyQuotaCalls = 0;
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
  t.mock.method(console, 'error', () => {});
  const actions = load('src/app/actions.ts', {
    '@/auth': { auth: async () => ({ user: { email: 'fixture@example.invalid' } }) },
    '@/lib/firebase-admin': { firestore },
    '@/lib/apify': {
      getApifyQuota: async token => {
        apifyQuotaCalls++;
        assert.equal(token, 'fixture');
        if (apifyQuotaShouldThrow) throw new Error('Apify quota error');
        return apifyQuotaResult;
      },
    },
    'firebase-admin/firestore': {}, 'next/cache': {}, 'next/headers': {},
  });
  assert.deepEqual(await actions.getUserSettings(), settings);
  for (const key of retired) await assert.rejects(actions.saveUserSetting(key, 'fixture'), /SETTING_REMOVED/);
  assert.equal(writes, 0);
  assert.deepEqual(await actions.getQuotas(), {
    instagram: { limit: 1000, remaining: 42 },
    instagramRefreshDate: '15.01',
    apify: null,
  });
  assert.equal(apifyQuotaCalls, 0);
  settings.APIFY_TOKEN = 'fixture';
  assert.deepEqual(await actions.getQuotas(), {
    instagram: null,
    instagramRefreshDate: null,
    apify: apifyQuotaFixture,
  });
  assert.equal(quotaReads, 1);
  assert.equal(apifyQuotaCalls, 1);

  apifyQuotaShouldThrow = true;
  assert.deepEqual(await actions.getQuotas(), {
    instagram: null,
    instagramRefreshDate: null,
    apify: null,
  });
});

test('saveUserSetting(INSTAGRAM_URL) resets autopost watermarks only when AUTO_POST_ENABLED is true and URL actually changed', async () => {
  const email = 'fixture@example.invalid';
  const store = new Map();
  let revalidatedPaths = [];
  let autoAuditId = 0;

  const makeDocRef = path => ({
    path,
    id: path.split('/').pop(),
    collection: sub => makeCollectionRef(`${path}/${sub}`),
    async get() {
      const data = store.get(path);
      return {
        exists: data !== undefined,
        data: () => (data === undefined ? undefined : structuredClone(data)),
      };
    },
  });

  const makeCollectionRef = prefix => ({
    doc(id) {
      const docId = id ?? `auto-${++autoAuditId}`;
      return makeDocRef(`${prefix}/${docId}`);
    },
  });

  const firestore = {
    collection: name => makeCollectionRef(name),
    batch() {
      const ops = [];
      return {
        set(ref, data) {
          ops.push(() => store.set(ref.path, structuredClone(data)));
        },
        async commit() {
          for (const op of ops) op();
        },
      };
    },
  };

  const actions = load('src/app/actions.ts', {
    '@/auth': { auth: async () => ({ user: { email } }) },
    '@/lib/firebase-admin': { firestore },
    'firebase-admin/firestore': { FieldValue: { serverTimestamp: () => 'SERVER_TS' } },
    'next/cache': { revalidatePath: path => { revalidatedPaths.push(path); } },
    'next/headers': { headers: async () => new Headers() },
  });

  const settingsPrefix = `users/${email}/settings`;
  const getSetting = key => store.get(`${settingsPrefix}/${key}`)?.value;

  // 1. AUTO_POST_ENABLED === 'true' and URL changed -> resets all three watermark fields in the same batch
  store.set(`${settingsPrefix}/INSTAGRAM_URL`, { value: 'https://www.instagram.com/old_account/' });
  store.set(`${settingsPrefix}/AUTO_POST_ENABLED`, { value: 'true' });
  store.set(`${settingsPrefix}/AUTO_POST_WATERMARK_AT`, { value: '1000' });
  store.set(`${settingsPrefix}/AUTO_POST_ENABLED_AT`, { value: '1000' });
  store.set(`${settingsPrefix}/AUTO_POST_ENABLED_SINCE`, { value: '1000' });

  const beforeReset = Date.now();
  await actions.saveUserSetting('INSTAGRAM_URL', 'https://www.instagram.com/new_account/');
  const afterReset = Date.now();

  assert.equal(getSetting('INSTAGRAM_URL'), 'https://www.instagram.com/new_account/');
  for (const key of ['AUTO_POST_WATERMARK_AT', 'AUTO_POST_ENABLED_AT', 'AUTO_POST_ENABLED_SINCE']) {
    const val = Number(getSetting(key));
    assert.ok(val >= beforeReset && val <= afterReset, `Expected ${key} (${val}) within [${beforeReset}, ${afterReset}]`);
  }
  assert.equal(getSetting('AUTO_POST_WATERMARK_AT'), getSetting('AUTO_POST_ENABLED_AT'));
  assert.equal(getSetting('AUTO_POST_WATERMARK_AT'), getSetting('AUTO_POST_ENABLED_SINCE'));
  assert.deepEqual(revalidatedPaths, ['/']);

  const auditEntries = Array.from(store.entries())
    .filter(([path]) => path.startsWith(`users/${email}/settingAudit/`))
    .map(([, data]) => data);
  assert.ok(auditEntries.some(entry => entry.settingKey === 'INSTAGRAM_URL' && entry.autoPostWatermarkReset === true));
  assert.ok(auditEntries.some(entry => entry.action === 'reset_auto_post_watermark_on_source_change'));

  // 2. AUTO_POST_ENABLED === 'true' and URL did NOT change (case/whitespace only) -> does NOT reset
  const fixedWatermark = '1234567890';
  store.set(`${settingsPrefix}/AUTO_POST_WATERMARK_AT`, { value: fixedWatermark });
  store.set(`${settingsPrefix}/AUTO_POST_ENABLED_AT`, { value: fixedWatermark });
  store.set(`${settingsPrefix}/AUTO_POST_ENABLED_SINCE`, { value: fixedWatermark });

  await actions.saveUserSetting('INSTAGRAM_URL', '  https://WWW.INSTAGRAM.COM/new_account/  ');
  assert.equal(getSetting('AUTO_POST_WATERMARK_AT'), fixedWatermark);
  assert.equal(getSetting('AUTO_POST_ENABLED_AT'), fixedWatermark);
  assert.equal(getSetting('AUTO_POST_ENABLED_SINCE'), fixedWatermark);

  // 3. AUTO_POST_ENABLED !== 'true' ('false' or missing) and URL changed -> does NOT reset
  for (const disabledValue of ['false', undefined]) {
    if (disabledValue === undefined) {
      store.delete(`${settingsPrefix}/AUTO_POST_ENABLED`);
    } else {
      store.set(`${settingsPrefix}/AUTO_POST_ENABLED`, { value: disabledValue });
    }
    store.set(`${settingsPrefix}/AUTO_POST_WATERMARK_AT`, { value: fixedWatermark });
    store.set(`${settingsPrefix}/AUTO_POST_ENABLED_AT`, { value: fixedWatermark });
    store.set(`${settingsPrefix}/AUTO_POST_ENABLED_SINCE`, { value: fixedWatermark });

    const nextUrl = disabledValue === 'false'
      ? 'https://www.instagram.com/third_account/'
      : 'https://www.instagram.com/fourth_account/';
    await actions.saveUserSetting('INSTAGRAM_URL', nextUrl);

    assert.equal(getSetting('INSTAGRAM_URL'), nextUrl);
    assert.equal(getSetting('AUTO_POST_WATERMARK_AT'), fixedWatermark);
    assert.equal(getSetting('AUTO_POST_ENABLED_AT'), fixedWatermark);
    assert.equal(getSetting('AUTO_POST_ENABLED_SINCE'), fixedWatermark);
  }
});

function openAdvancedSettings(app, idx = 0) {
  const tree = app.render();
  const gearButtons = findNodes(tree, node => node.type === 'button' && node.props.title === app.words.networkCard.settings);
  assert.ok(gearButtons[idx], `Missing settings button at index ${idx}`);
  gearButtons[idx].props.onClick();
  const expanded = app.render();
  const [advBtn] = findNodes(expanded, node => node.type === 'button' && textOf(node).includes(app.words.networkCard.advancedSettings));
  assert.ok(advBtn, 'Missing advanced settings menu item');
  advBtn.props.onClick();
  return app.render();
}

test('TikTok and Pinterest modal sections resolve via pmpChannelId or name when platform is null', () => {
  const cases = [
    { net: { name: 'Video Channel', platform: null, pmpChannelId: 9, enabled: true, prompt: 'p' }, expectTikTok: true, expectPinterest: false },
    { net: { name: 'My TikTok', platform: null, enabled: true, prompt: 'p' }, expectTikTok: true, expectPinterest: false },
    { net: { name: 'Boards', platform: null, pmpChannelId: 7, enabled: true, prompt: 'p' }, expectTikTok: false, expectPinterest: true },
    { net: { name: 'Pinterest Main', platform: null, enabled: true, prompt: 'p' }, expectTikTok: false, expectPinterest: true },
  ];

  for (const { net, expectTikTok, expectPinterest } of cases) {
    const app = harness('en', { initialNetworks: [net] });
    const modal = openAdvancedSettings(app, 0);
    const tiktokHeadings = findNodes(modal, node => node.type === 'h3' && textOf(node) === app.words.modals.tiktokOptions);
    const pinterestLabels = findNodes(modal, node => node.type === 'label' && textOf(node) === app.words.modals.pinterestPinLink);
    assert.equal(tiktokHeadings.length, expectTikTok ? 1 : 0, `Unexpected TikTok section state for ${net.name}`);
    assert.equal(pinterestLabels.length, expectPinterest ? 1 : 0, `Unexpected Pinterest section state for ${net.name}`);
  }
});

test('video_carousel checkboxes appear in contentFilter and slideshowMode with updated legacy migration', () => {
  for (const language of ['ru', 'en']) {
    const app = harness(language, {
      initialNetworks: [{
        name: 'VK Group',
        platform: null,
        pmpChannelId: 2,
        enabled: true,
        prompt: 'p',
        publishingSettings: { contentFilter: 'exclude_reels', slideshowMode: 'always' },
      }],
    });
    const modal = openAdvancedSettings(app, 0);
    const filterLabel = findNodes(modal, node => node.type === 'label' && textOf(node).includes(app.words.modals.filterVideoCarousel))[0];
    assert.ok(filterLabel, 'Missing video_carousel contentFilter checkbox');
    const filterCheckbox = findNodes(filterLabel, node => node.type === 'input' && node.props.type === 'checkbox')[0];
    assert.equal(filterCheckbox.props.checked, true);

    const slideLabel = findNodes(modal, node => node.type === 'label' && textOf(node).includes(app.words.modals.slideshowVideoCarousel))[0];
    assert.ok(slideLabel, 'Missing video_carousel slideshowMode checkbox');
    const slideCheckbox = findNodes(slideLabel, node => node.type === 'input' && node.props.type === 'checkbox')[0];
    assert.equal(slideCheckbox.props.checked, true);
  }
});

test('publicationType is hidden for Telegram, Pinterest, and TikTok and shown with clear labels for VK and YouTube', () => {
  for (const hiddenNet of [
    { name: 'News Channel', platform: null, pmpChannelId: 6, enabled: true, prompt: 'p' },
    { name: 'Boards', platform: null, pmpChannelId: 7, enabled: true, prompt: 'p' },
    { name: 'Clips', platform: null, pmpChannelId: 9, enabled: true, prompt: 'p' },
  ]) {
    const app = harness('en', { initialNetworks: [hiddenNet] });
    const modal = openAdvancedSettings(app, 0);
    const pubTypeLabels = findNodes(modal, node => node.type === 'label' && textOf(node) === app.words.modals.pubType);
    assert.equal(pubTypeLabels.length, 0, `Expected publicationType to be hidden for ${hiddenNet.name}`);
  }

  for (const language of ['ru', 'en']) {
    const vkApp = harness(language, {
      initialNetworks: [{ name: 'Club', platform: null, pmpChannelId: 2, enabled: true, prompt: 'p', publishingSettings: { publicationType: 4 } }],
    });
    const vkModal = openAdvancedSettings(vkApp, 0);
    const vkLabels = findNodes(vkModal, node => node.type === 'label' && textOf(node) === vkApp.words.modals.pubType);
    assert.equal(vkLabels.length, 1);
    const vkOptions = findNodes(vkModal, node => node.type === 'option').map(textOf);
    assert.ok(vkOptions.includes(vkApp.words.modals.pubTypeVkWall));
    assert.ok(vkOptions.includes(vkApp.words.modals.pubTypeVkClips));

    const ytApp = harness(language, {
      initialNetworks: [{ name: 'Studio', platform: null, pmpChannelId: 16, enabled: true, prompt: 'p' }],
    });
    const ytModal = openAdvancedSettings(ytApp, 0);
    const ytLabels = findNodes(ytModal, node => node.type === 'label' && textOf(node) === ytApp.words.modals.pubType);
    assert.equal(ytLabels.length, 1);
    const ytOptions = findNodes(ytModal, node => node.type === 'option').map(textOf);
    assert.ok(ytOptions.includes(ytApp.words.modals.pubTypeYoutubeVideo));
    assert.ok(ytOptions.includes(ytApp.words.modals.pubTypeYoutubeShorts));
  }
});

test('handleAddNetwork saves pmpChannelId and normalized platform from channel_id and displays resolved platform', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/postmypost/accounts');
    return {
      ok: true,
      json: async () => ({
        data: [
          { id: 'acc-vk', name: 'Club Page', channel_id: 2 },
          { id: 'acc-tt', name: 'Clip Feed', chanel_id: '9' },
        ],
      }),
    };
  });

  const app = harness('ru', { initialNetworks: [] });
  const initialTree = app.render();
  const [openAddBtn] = findNodes(initialTree, node => node.type === 'button' && textOf(node).includes(app.words.socialNetworks.addNetwork));
  await openAddBtn.props.onClick();

  const modalTree = app.render();
  const modalText = textOf(modalTree);
  assert.ok(modalText.includes('vk'), 'Modal should display resolved platform vk');
  assert.ok(modalText.includes('tiktok'), 'Modal should display resolved platform tiktok');
  assert.ok(!modalText.includes('undefined'), 'Modal must not render undefined');

  const addBtns = app.buttons(modalTree, app.words.modals.add);
  assert.equal(addBtns.length, 2);
  addBtns[0].props.onClick();

  assert.equal(app.networkSaves.length, 1);
  assert.equal(app.networkSaves[0][0], 'acc-vk');
  assert.equal(app.networkSaves[0][1].pmpChannelId, 2);
  assert.equal(app.networkSaves[0][1].platform, 'vk');
  assert.ok(!app.networkSaves[0][1].prompt.includes('undefined'));
  assert.ok(app.networkSaves[0][1].prompt.includes('vk'));

  await openAddBtn.props.onClick();
  const modalTreeSecond = app.render();
  app.buttons(modalTreeSecond, app.words.modals.add)[0].props.onClick();

  assert.equal(app.networkSaves.length, 2);
  assert.equal(app.networkSaves[1][0], 'acc-tt');
  assert.equal(app.networkSaves[1][1].pmpChannelId, '9');
  assert.equal(app.networkSaves[1][1].platform, 'tiktok');
  assert.ok(!app.networkSaves[1][1].prompt.includes('undefined'));
  assert.ok(app.networkSaves[1][1].prompt.includes('tiktok'));
});

test('handleSuggestPrompt resolves platform via pmpChannelId when platform is null', () => {
  const app = harness('ru', {
    initialNetworks: [{ name: 'Brand Club', platform: null, pmpChannelId: 2, enabled: true, prompt: '' }],
  });
  const tree = app.render();
  const [gearBtn] = findNodes(tree, node => node.type === 'button' && node.props.title === app.words.networkCard.settings);
  gearBtn.props.onClick();
  const expanded = app.render();
  const [suggestBtn] = findNodes(expanded, node => node.type === 'button' && textOf(node).includes(app.words.networkCard.suggestPrompt));
  suggestBtn.props.onClick();
  assert.equal(app.networkSaves.length, 1);
  assert.equal(app.networkSaves[0][1].prompt, prompts.defaultPrompts.ru.vkontakte);
});

test('network card renders platform label above editable account name input', () => {
  const app = harness('ru', {
    initialNetworks: [
      { _docId: 'acc-1', accountId: 'acc-1', name: 'my_channel_name', platform: null, pmpChannelId: 16, enabled: true, prompt: 'p' },
      { _docId: 'acc-2', accountId: 'acc-2', name: 'Brand Board', platform: 'pinterest', pmpChannelId: 7, enabled: true, prompt: 'p' },
    ],
  });
  const tree = app.render();
  const text = textOf(tree);
  assert.ok(text.includes('YouTube'), 'Expected YouTube platform label on card');
  assert.ok(text.includes('Pinterest'), 'Expected Pinterest platform label on card');

  const renameInputs = findNodes(tree, node => node.type === 'input' && node.props.title === app.words.networkCard.renameNetwork);
  assert.equal(renameInputs.length, 2);
  assert.equal(renameInputs[0].props.value, 'my_channel_name');
  assert.ok(String(renameInputs[0].props.className).includes('text-sm'));

  renameInputs[0].props.onChange({ target: { value: 'Renamed Studio' } });
  renameInputs[0].props.onBlur();
  assert.equal(app.networkSaves.length, 1);
  assert.equal(app.networkSaves[0][1].name, 'Renamed Studio');
});

test('QuotaWidget renders Apify collapsed badge and expanded details in RU and EN without breaking RapidAPI', async () => {
  const apifyQuota = {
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
  };

  const renderQuotaWidget = tree => {
    const [node] = findNodes(tree, el => typeof el.type === 'function' && el.type.name === 'QuotaWidget');
    assert.ok(node, 'Missing QuotaWidget element');
    return node.type(node.props);
  };

  for (const language of ['en', 'ru']) {
    const app = harness(language, {
      quotas: { instagram: null, instagramRefreshDate: null, apify: apifyQuota },
    });
    const beforeLoad = renderQuotaWidget(app.render());
    assert.equal(beforeLoad, null);

    app.flushEffects();
    await new Promise(resolve => setTimeout(resolve, 0));

    const collapsed = renderQuotaWidget(app.render());
    const collapsedText = textOf(collapsed);
    assert.ok(collapsedText.includes(app.words.limitsAndQuotas));
    if (language === 'ru') {
      assert.ok(collapsedText.includes('Apify: По ссылке ~1 851 · Автопостинг / «Последний» ~308 ($5.00)'));
    } else {
      assert.ok(collapsedText.includes('Apify: By link ~1,851 · Autopost / "Fetch Latest" ~308 ($5.00)'));
    }

    const [toggleHeader] = findNodes(
      collapsed,
      node => typeof node.props.onClick === 'function' && textOf(node).includes(app.words.limitsAndQuotas)
    );
    assert.ok(toggleHeader, 'Missing QuotaWidget toggle header');
    toggleHeader.props.onClick();

    const expanded = renderQuotaWidget(app.render());
    const expandedText = textOf(expanded);
    assert.ok(expandedText.includes('Apify (Instagram)'));
    if (language === 'ru') {
      assert.ok(expandedText.includes('По ссылке: ~1 851 (1 пост)'));
      assert.ok(expandedText.includes('Автопостинг / «Последний»: ~308 (по 6 постов)'));
      assert.ok(expandedText.includes('Кредиты: $5.00 / $5.00 осталось (использовано $0.00)'));
    } else {
      assert.ok(expandedText.includes('By link: ~1,851 (1 post)'));
      assert.ok(expandedText.includes('Autopost / "Fetch Latest": ~308 (6 posts)'));
      assert.ok(expandedText.includes('Credits: $5.00 / $5.00 remaining ($0.00 used)'));
    }
    assert.ok(expandedText.includes('$5.00 / $5.00'));
    assert.ok(expandedText.includes('$0.0027/'));
    assert.ok(expandedText.includes(`${app.words.willUpdate} 01.12`));
  }

  // Verify windowLimit drives the rendered count dynamically (never hardcoded to 6 in UI)
  const customWindowApp = harness('en', {
    quotas: {
      instagram: null,
      instagramRefreshDate: null,
      apify: { ...apifyQuota, windowLimit: 8, estimatedRemainingChecks: 231, postsPerFeedCheck: 8, estimatedFeedChecksRemaining: 231 },
    },
  });
  customWindowApp.render();
  customWindowApp.flushEffects();
  await new Promise(resolve => setTimeout(resolve, 0));
  const customCollapsed = renderQuotaWidget(customWindowApp.render());
  assert.ok(textOf(customCollapsed).includes('~231 ($5.00)'));
  findNodes(customCollapsed, node => typeof node.props.onClick === 'function' && textOf(node).includes(customWindowApp.words.limitsAndQuotas))[0].props.onClick();
  const customExpanded = renderQuotaWidget(customWindowApp.render());
  assert.ok(textOf(customExpanded).includes('Autopost / "Fetch Latest": ~231 (8 posts)'));

  const rapidApp = harness('en', {
    quotas: { instagram: { limit: 1000, remaining: 42 }, instagramRefreshDate: '15.01', apify: null },
  });
  rapidApp.render();
  rapidApp.flushEffects();
  await new Promise(resolve => setTimeout(resolve, 0));
  const rapidCollapsed = renderQuotaWidget(rapidApp.render());
  assert.ok(textOf(rapidCollapsed).includes('Insta: 958 / 1000'));
  assert.ok(!textOf(rapidCollapsed).includes('Apify:'));
});

test('Add Network modal and Advanced Settings modal do not include backdrop-blur classes', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/postmypost/accounts');
    return { ok: true, json: async () => ({ data: [{ id: 'acc-1', name: 'Club Page', channel_id: 2 }] }) };
  });

  const app = harness('ru', {
    initialNetworks: [{ name: 'My TikTok', platform: 'tiktok', pmpChannelId: 9, enabled: true, prompt: 'p' }],
  });

  const initialTree = app.render();
  const [openAddBtn] = findNodes(initialTree, node => node.type === 'button' && textOf(node).includes(app.words.socialNetworks.addNetwork));
  await openAddBtn.props.onClick();

  const addModalTree = app.render();
  const addModalBackdrops = findNodes(
    addModalTree,
    node => node.type === 'div' && String(node.props.className).includes('fixed inset-0')
  );
  assert.equal(addModalBackdrops.length, 1);
  assert.ok(String(addModalBackdrops[0].props.className).includes('bg-black/50'));
  assert.equal(
    findNodes(addModalBackdrops[0], node => String(node.props.className).includes('backdrop-blur')).length,
    0,
    'Add Network modal must not use backdrop-blur'
  );

  const [closeAddBtn] = findNodes(addModalBackdrops[0], node => node.type === 'button' && !textOf(node));
  closeAddBtn.props.onClick();

  const advModalTree = openAdvancedSettings(app, 0);
  const advModalBackdrops = findNodes(
    advModalTree,
    node => node.type === 'div' && String(node.props.className).includes('fixed inset-0')
  );
  assert.equal(advModalBackdrops.length, 1);
  assert.ok(String(advModalBackdrops[0].props.className).includes('bg-black/50'));
  assert.equal(
    findNodes(advModalBackdrops[0], node => String(node.props.className).includes('backdrop-blur')).length,
    0,
    'Advanced Settings modal must not use backdrop-blur'
  );
});

test('TikTok advanced settings render Russian labels in ru mode and English labels in en mode', () => {
  const tikTokNetwork = {
    name: 'My TikTok',
    platform: 'tiktok',
    pmpChannelId: 9,
    enabled: true,
    prompt: 'p',
  };

  const ruApp = harness('ru', { initialNetworks: [tikTokNetwork] });
  const ruModal = openAdvancedSettings(ruApp, 0);
  const ruText = textOf(ruModal);
  assert.ok(ruText.includes('Приватность'));
  assert.ok(ruText.includes('Разрешить комментарии'));
  assert.ok(ruText.includes('Разрешить дуэт'));
  assert.ok(ruText.includes('Разрешить сшивание (Stitch)'));

  const ruSelectOptions = findNodes(ruModal, node => node.type === 'option');
  const ruPrivacyOptions = ruSelectOptions.filter(opt => ['1', '2', '3'].includes(String(opt.props.value)));
  assert.deepEqual(
    ruPrivacyOptions.map(opt => [opt.props.value, textOf(opt)]),
    [
      ['1', ruApp.words.modals.tiktokPrivacyPublic],
      ['2', ruApp.words.modals.tiktokPrivacyFriends],
      ['3', ruApp.words.modals.tiktokPrivacyPrivate],
    ]
  );

  for (const rawEnglish of [
    'Privacy Status',
    'Allow Comment',
    'Allow Duet',
    'Allow Stitch',
    'Allow comments',
    'Allow duet',
    'Allow stitch',
    'Public',
    'Friends',
    'Private',
  ]) {
    assert.ok(!ruText.includes(rawEnglish), `Unexpected raw English string "${rawEnglish}" in ru mode`);
  }

  const enApp = harness('en', { initialNetworks: [tikTokNetwork] });
  const enModal = openAdvancedSettings(enApp, 0);
  const enText = textOf(enModal);
  assert.ok(enText.includes('Privacy Status'));
  assert.ok(enText.includes('Allow comments'));
  assert.ok(enText.includes('Allow duet'));
  assert.ok(enText.includes('Allow stitch'));

  const enPrivacyOptions = findNodes(enModal, node => node.type === 'option')
    .filter(opt => ['1', '2', '3'].includes(String(opt.props.value)));
  assert.deepEqual(
    enPrivacyOptions.map(opt => [opt.props.value, textOf(opt)]),
    [
      ['1', 'Public'],
      ['2', 'Friends'],
      ['3', 'Private'],
    ]
  );

  for (const russianString of ['Приватность', 'Разрешить комментарии', 'Разрешить дуэт', 'Разрешить сшивание (Stitch)']) {
    assert.ok(!enText.includes(russianString), `Unexpected Russian string "${russianString}" in en mode`);
  }
});

test('Dashboard tooltips, prompt badges, and QuotaWidget refresh title respect RU and EN languages', async () => {
  const apifyQuota = {
    usedUsd: 0.5,
    limitUsd: 5,
    remainingUsd: 4.5,
    pricePerPostUsd: 0.0027,
    estimatedPostsRemaining: 1666,
    estimatedFeedChecksRemaining: 277,
    postsPerFeedCheck: 6,
    estimatedRemainingChecks: 277,
    windowLimit: 6,
    planLabel: 'FREE',
    refreshDate: '01.12',
  };

  for (const language of ['ru', 'en']) {
    const app = harness(language, {
      quotas: { instagram: null, instagramRefreshDate: null, apify: apifyQuota },
    });
    const initialTree = app.render();
    app.flushEffects();
    app.reads[0].resolve({
      OPENAI_MODEL: savedModel,
      CUSTOM_PROMPTS: JSON.stringify({ telegram: 'Custom telegram prompt' }),
    });
    await app.reads[0].promise;
    await new Promise(resolve => setTimeout(resolve, 0));

    const dashboardTree = app.render();
    assert.ok(
      findNodes(dashboardTree, node => node.type === 'button' && node.props.title === app.words.fetchPostTitle).length === 1
    );
    assert.ok(
      findNodes(dashboardTree, node => node.type === 'input' && node.props.title === app.words.networkCard.renameNetwork).length === 2
    );

    const [quotaNode] = findNodes(dashboardTree, el => typeof el.type === 'function' && el.type.name === 'QuotaWidget');
    const quotaTree = quotaNode.type(quotaNode.props);
    assert.ok(
      findNodes(quotaTree, node => node.type === 'button' && node.props.title === app.words.refreshQuotas).length === 1
    );

    app.buttons(dashboardTree, app.words.tabs.settings)[0].props.onClick();
    app.reads[1].resolve({
      OPENAI_MODEL: savedModel,
      CUSTOM_PROMPTS: JSON.stringify({ telegram: 'Custom telegram prompt' }),
    });
    await app.reads[1].promise;
    const settingsTree = app.render();
    app.buttons(settingsTree, app.words.settingsText.tabs.prompts)[0].props.onClick();
    const promptsTree = app.render();
    const promptsText = textOf(promptsTree);
    assert.ok(promptsText.includes(app.words.settingsText.customBadge));
    assert.ok(promptsText.includes(app.words.settingsText.resetToDefault));
    if (language === 'ru') {
      assert.ok(!promptsText.includes('Reset to default'));
      assert.ok(!promptsText.includes('Custom'));
    }
  }
});
