import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

const runnerUrl = new URL('../runtime/runner.mjs', import.meta.url);
const runnerSource = readFileSync(runnerUrl, 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/^#!.*\n/, '')
  .replace(/^import .*;\n/gm, '')
  .replaceAll('import.meta.url', JSON.stringify(runnerUrl.href))
  .split('\nmain().catch(')[0];

function page() {
  const context = vm.createContext({
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    electronNative: { getZoomLevel() {} }, nativeStorage: { getItems() {} },
    installs: 0, uninstalls: 0,
  });
  vm.runInContext('globalThis.top = globalThis', context);
  return context;
}

async function fixture(preparePage) {
  const files = {
    source: `(dictionary, options) => {
      const VERSION = 'fixture-1';
      installs++;
      return { version: VERSION, dictionary, contextOverridesEnabled:options.contextOverridesEnabled, history: new Map([[1, 'cached']]),
        fallbackTitles:options.fallbackTitles,
        setFallbackTitles(enabled) { this.fallbackTitles = enabled; },
        refresh(next) { this.dictionary = next; },
        uninstall() { uninstalls++; }
      };
    }`,
    dictionary: '{"strings":{"Hello":"你好"}}', sourceMtime: 1, dictionaryMtime: 1,
  };
  const current = page(), scripts = new Map();
  preparePage?.(current);
  let scriptId = 0;
  const client = {
    connected: true,
    async call(method, params) {
      if (method === 'Runtime.evaluate') return { result: { value: vm.runInContext(params.expression, current) } };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        const identifier = String(++scriptId);
        scripts.set(identifier, params.source);
        return { identifier };
      }
      if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
        assert.equal(scripts.delete(params.identifier), true);
        return {};
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    },
  };
  const context = vm.createContext({
    CONTEXT_OVERRIDES_ENABLED:false,
    dirname, join, fileURLToPath, homedir: () => '/mock-home',
    process: { env: {}, pid: 123 },
    readFile: async path => path.endsWith('renderer.js') ? files.source : files.dictionary,
    stat: async path => ({ mtimeMs: path.endsWith('renderer.js') ? files.sourceMtime : files.dictionaryMtime }),
    writeFile: async () => {},
  });
  const runner = vm.runInContext(runnerSource + `\n({
    reload, sessions, install,
    changeBackend(nativeChineseTitles) {
      backend = {getStatus:() => ({nativeChineseTitles})};
      return publishBackendStatus();
    },
    async initialize() { bundle = await loadBundle(); }
  })`, context);
  await runner.initialize();
  const session = { client, kind:'app', scriptId: null, operation: Promise.resolve(), closing: false };
  runner.sessions.set('window', session);
  await runner.install(session);
  return { files, current, scripts, session, reload: runner.reload, ensure: () => runner.install(session),
    changeBackend:runner.changeBackend };
}

test('当前主窗口和下次导航都按实际后端选择标题模式', async () => {
  const f = await fixture();
  const helper = f.current.__antigravityChineseHelper;
  assert.equal(helper.fallbackTitles, false, '后端尚未确认');
  for (const native of [false, null, false, true]) {
    await f.changeBackend(native);
    assert.strictEqual(f.current.__antigravityChineseHelper, helper);
    assert.equal(helper.fallbackTitles, native === false);
    assert.equal(f.scripts.size, 1);
    const nextPage = page();
    vm.runInContext([...f.scripts.values()][0], nextPage);
    assert.equal(nextPage.__antigravityChineseHelper.fallbackTitles, native === false);
  }
  assert.equal(f.current.installs, 1);
});

test('disabled startup replaces a leftover legacy helper and removes its send hook', async () => {
  let restored = false, bridgeDisposed = false;
  const send = request => request;
  const client = { sendUserCascadeMessage: request => send({...request, maxTokens:900000}) };
  const f = await fixture(current => {
    current.__antigravityChineseHelper = {version:'legacy', contextOverridesEnabled:false, uninstall() {
      restored = true; client.sendUserCascadeMessage = send;
    }};
    current.__antigravitySubagentContext = {dispose() {
      bridgeDisposed = true; delete current.__antigravitySubagentContext;
    }};
  });
  assert.equal(restored, true);
  assert.equal(bridgeDisposed, true);
  assert.strictEqual(client.sendUserCascadeMessage, send);
  assert.deepEqual(client.sendUserCascadeMessage({message:'native'}), {message:'native'});
  const helper = f.current.__antigravityChineseHelper;
  assert.equal(helper.contextOverridesEnabled, false);
  await f.ensure();
  assert.strictEqual(f.current.__antigravityChineseHelper, helper, 'matching policy keeps the current helper');
  assert.equal(f.current.installs, 1);
});

test('dictionary reload preserves the live helper and updates the next-document script', async () => {
  const f = await fixture();
  const helper = f.current.__antigravityChineseHelper;
  assert.equal(helper.contextOverridesEnabled, false);
  assert.equal(f.current.__antigravitySubagentContext, undefined, 'disabled customization installs no writable bridge');
  const history = helper.history;
  f.files.dictionary = '{"strings":{"Hello":"您好"}}';
  f.files.dictionaryMtime++;
  await f.reload();

  assert.strictEqual(f.current.__antigravityChineseHelper, helper);
  assert.strictEqual(helper.history, history);
  assert.equal(history.get(1), 'cached');
  assert.equal(helper.dictionary.strings.Hello, '您好');
  assert.equal(f.current.installs, 1);
  assert.equal(f.current.uninstalls, 0);
  assert.equal(f.scripts.size, 1);

  const navigated = page();
  vm.runInContext([...f.scripts.values()][0], navigated);
  assert.equal(navigated.__antigravityChineseHelper.dictionary.strings.Hello, '您好');
});

test('renderer source changes replace the helper and manual dictionary reload stays lightweight', async () => {
  const f = await fixture();
  const previous = f.current.__antigravityChineseHelper;
  f.files.source = f.files.source.replace('fixture-1', 'fixture-2');
  f.files.sourceMtime++;
  await f.reload();
  const replacement = f.current.__antigravityChineseHelper;
  assert.notStrictEqual(replacement, previous);
  assert.equal(replacement.version, 'fixture-2');
  assert.equal(f.current.installs, 2);
  assert.equal(f.current.uninstalls, 1);
  await f.reload();
  assert.strictEqual(f.current.__antigravityChineseHelper, replacement);
  assert.equal(f.current.uninstalls, 1);
  assert.equal(f.scripts.size, 1);

  // Changing renderer code without bumping VERSION still hot-replaces an ensured window via sourceHash.
  f.files.source = f.files.source + ' /* patched without touching VERSION */';
  f.files.sourceMtime++;
  await f.reload();
  assert.equal(f.current.installs, 3);
  assert.equal(f.current.uninstalls, 2);

  // Even an ensure() call against an older helper sharing the same VERSION replaces it when sourceHash differs.
  f.current.__antigravityChineseHelper = {version:'fixture-2', contextOverridesEnabled:false, sourceHash:'stale',
    setFallbackTitles() {}, uninstall() { f.current.uninstalls++; }};
  await f.ensure();
  assert.equal(f.current.installs, 4);
  assert.equal(f.current.uninstalls, 3);
});

test('an invalid dictionary leaves both the current helper and navigation script intact', async () => {
  const f = await fixture();
  const previous = f.current.__antigravityChineseHelper;
  const script = [...f.scripts.entries()][0];
  f.files.dictionary = '{"strings":';
  f.files.dictionaryMtime++;
  await assert.rejects(f.reload(), { name: 'SyntaxError' });
  assert.strictEqual(f.current.__antigravityChineseHelper, previous);
  assert.deepEqual([...f.scripts.entries()], [script]);
  assert.equal(f.current.uninstalls, 0);
});

test('an http://127.0.0.1 main window installs or keeps the helper just like https', async () => {
  const f = await fixture(current => { current.location.protocol = 'http:'; });
  assert.ok(f.current.__antigravityChineseHelper, 'current http main window receives the helper');
  const navigated = page();
  navigated.location.protocol = 'http:';
  vm.runInContext([...f.scripts.values()][0], navigated);
  assert.ok(navigated.__antigravityChineseHelper, 'next http document receives the helper');
});
