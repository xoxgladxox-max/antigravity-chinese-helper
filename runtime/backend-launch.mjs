import { spawn, execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { CdpClient } from './cdp.mjs';
import { configureDesktopUpdates } from './desktop-update.mjs';
import { installDesktopNativeUi } from './desktop-native-ui.mjs';
import { installDesktopNativeMenus } from './desktop-native-menu.mjs';
import { installDesktopNativeDialogs } from './desktop-native-dialogs.mjs';

const adapterKey = '__antigravityChineseBackendAdapter';
const adapterSource = 'antigravity-chinese-helper://backend-launch';
const exec = promisify(execFile);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  // Startup/attachment can fail before the caller receives the session handle.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

async function inspectorPorts(pid, signal) {
  let stdout;
  try {
    ({ stdout } = await exec('/usr/sbin/lsof', [
      '-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn',
    ], { signal, maxBuffer: 128 * 1024 }));
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    // lsof uses exit 1 when this newly spawned PID has no listening socket yet.
    if (error.code === 1 && !error.stderr?.trim()) return [];
    throw new Error('Could not inspect application listening sockets', { cause: error });
  }
  const ports = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^n127\.0\.0\.1:(\d+)$/.exec(line);
    const port = match && Number(match[1]);
    if (port > 0 && port <= 65535) ports.add(port);
  }
  return [...ports];
}

async function inspectorAtPort(port, signal) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal, redirect: 'error' });
  if (!response.ok) { await response.body?.cancel(); return null; }
  const targets = await response.json();
  if (!Array.isArray(targets)) return null;
  for (const target of targets) {
    if (target.type !== 'node' || typeof target.webSocketDebuggerUrl !== 'string') continue;
    let url;
    try { url = new URL(target.webSocketDebuggerUrl); } catch { continue; }
    if (url.protocol === 'ws:' && url.hostname === '127.0.0.1' && url.port === String(port) &&
        !url.username && !url.password && !url.search && !url.hash && /^\/[a-zA-Z0-9-]+$/.test(url.pathname)) {
      return url.href;
    }
  }
  return null;
}

// open -W stays alive with the bundle but has a different PID. Only this
// launch has the marker, even if another copy of Desktop starts concurrently.
async function launchedBundlePid(marker, executable, signal) {
  try {
    const { stdout } = await exec('/usr/bin/pgrep', ['-f', marker], { signal });
    const pids = stdout.trim().split(/\s+/).join(',');
    const result = await exec('/bin/ps', ['-p', pids, '-o', 'pid=,comm='], { signal });
    for (const line of result.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (match?.[2] === executable) return Number(match[1]);
    }
  } catch (error) {
    if (error.code !== 1 || error.stderr?.trim()) throw error;
  }
  return null;
}

async function waitForInspector(child, timeoutMs, locatePid) {
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = new Error('Main inspector startup timed out');
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(() => controller.abort(timeout), timeoutMs);
  const onError = error => controller.abort(error);
  const onExit = () => controller.abort(new Error('Application exited before its main inspector opened'));
  child.once('error', onError);
  child.once('exit', onExit);
  try {
    let pid;
    while (!signal.aborted) {
      // A failed spawn has no PID; keep its error listener until Node reports it.
      pid ??= locatePid ? await locatePid(signal) : child.pid;
      if (Number.isInteger(pid) && pid > 0) {
        for (const port of await inspectorPorts(pid, signal)) {
          const remaining = Math.ceil(deadline - performance.now());
          if (remaining <= 0) throw timeout;
          try {
            // One unrelated listener must not consume the whole startup budget.
            const probe = AbortSignal.any([signal, AbortSignal.timeout(Math.min(500, remaining))]);
            const url = await inspectorAtPort(port, probe);
            signal.throwIfAborted();
            if (url) return {pid, url};
          } catch (error) {
            if (signal.aborted) throw signal.reason;
            // The owned process may also expose Chromium CDP or its host bridge.
            // Only a validated Node inspector endpoint is accepted.
          }
        }
      }
      await delay(100, undefined, { signal });
    }
    throw signal.reason;
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(timer);
    child.off('error', onError);
    child.off('exit', onExit);
  }
}

// Initial launch supplies lexical require; reconnect runs in the global context.
// This function must remain self-contained: its source runs inside Electron.
function installSpawnAdapter(config, pausedChild, configureUpdates, installNativeUi, installMenus, installDialogs) {
  const load = typeof require === 'function' ? require : process.mainModule?.require.bind(process.mainModule);
  if (!load) throw new Error('Main-process CommonJS loader is unavailable');
  const childProcess = load('child_process');
  const { StringDecoder } = load('string_decoder');
  const previous = globalThis[config.key];
  const sequence = previous?.sequence ?? 0;
  const pending = previous?.pending ?? null;
  const previousSourceURL = previous?.sourceURL;
  previous?.uninstall();
  const original = childProcess.spawn;
  const state = { owner: config.owner, sourceURL: config.sourceURL, sequence, pending, active: true };
  const waiting = new Set();
  // This is the same readiness line used by the original languageServer.js.
  const portPattern = /listening on \w+ port at (\d+) for HTTP(S)?\b/i;
  // A partial line needs a real following character to establish the word
  // boundary. A temporary end-of-chunk must not turn "HTTPX" into "HTTP".
  const partialPortPattern = /listening on \w+ port at (\d+) for HTTP(S)?\b./i;
  function watchBackendReady(child, childSequence) {
    let finished = false;
    const subscriptions = [];
    const cleanup = () => {
      finished = true;
      for (const [stream, listener] of subscriptions) stream.off('data', listener);
      child.off('exit', cleanup);
      child.off('close', cleanup);
      waiting.delete(cleanup);
    };
    function helperBackendReady() {
      if (finished) return;
      cleanup();
      if (!state.active || child.exitCode !== null || child.signalCode !== null) return;
      state.pending = { pid: child.pid, sequence: childSequence, stage: 'ready' };
      // The Go server has reached its own ready log, so native startup has run.
      // This listener runs before the original pipe/readline listeners receive
      // this exact chunk. Await instrumentation before they consume its port.
      debugger;
    }
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      const decoder = new StringDecoder('utf8');
      let tail = '', lineMatched = false;
      const onData = chunk => {
        if (finished || !state.active) return;
        const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
        const lines = (tail + text).split(/[\r\n]/);
        for (let index = 0; index < lines.length - 1; index++) {
          if (lineMatched || portPattern.test(lines[index])) { helperBackendReady(); return; }
          lineMatched = false;
        }
        const partial = lines[lines.length - 1];
        lineMatched ||= partialPortPattern.test(partial);
        // Keep a bounded fragment per stream. Remember an already-confirmed
        // match separately if a very long line extends past the retained tail.
        tail = partial.slice(-8192);
      };
      subscriptions.push([stream, onData]);
      stream.prependListener('data', onData);
    }
    waiting.add(cleanup);
    child.once('exit', cleanup);
    child.once('close', cleanup);
    // Do not add an 'error' listener: native spawn errors retain their original
    // handling, including an unhandled error when the app did not handle it.
    state.pending = { pid: child.pid, sequence: childSequence, stage: 'starting' };
  }
  function helperBackendSpawn(command, args, options) {
    if (!state.active || command !== config.officialBackendPath ||
        !Array.isArray(args) || !args.includes('--standalone')) {
      return original.apply(this, arguments);
    }
    const child = original.call(this, config.helperBackendPath, [...args, ...config.backendArgs], options);
    // A failed native spawn has no PID. Preserve its ordinary error lifecycle.
    if (!child.pid) return child;
    watchBackendReady(child, ++state.sequence);
    return child;
  }
  state.uninstall = () => {
    state.active = false;
    for (const cleanup of waiting) cleanup();
    if (childProcess.spawn === helperBackendSpawn) childProcess.spawn = original;
    if (globalThis[config.key] === state) delete globalThis[config.key];
    try { state.nativeUi?.uninstall(); }
    catch (error) { console.warn('[Desktop] 无法恢复原生菜单与对话框文字', error.message); }
  };
  childProcess.spawn = helperBackendSpawn;
  globalThis[config.key] = state;
  if (process.platform === 'darwin' && process.versions.electron && process.env.ELECTRON_OZONE_PLATFORM_HINT !== 'headless') {
    configureUpdates(load, () => state.active).catch(error => console.warn('[Desktop] 更新安装继续使用官方设置', error.message));
    try { state.nativeUi = installNativeUi(load('electron'), config.nativeUiDictionary, installMenus, installDialogs); }
    catch (error) { console.warn('[Desktop] 无法加载原生菜单与对话框翻译', error.message); }
  }
  const waitingForReady = pausedChild?.pid && previousSourceURL === config.pausedSourceURL && pausedChild.pid === pending?.pid;
  if (waitingForReady) watchBackendReady(pausedChild, ++state.sequence);
  return { sequence, previousSourceURL, waitingForReady: Boolean(waitingForReady) };
}

async function validateBackendOptions({ enabled, officialBackendPath, helperBackendPath, backendArgs, onBackendSpawn }) {
  if (enabled !== true) throw new Error('Backend adaptation must be explicitly enabled');
  if (typeof onBackendSpawn !== 'function') throw new TypeError('onBackendSpawn is required');
  for (const path of [officialBackendPath, helperBackendPath]) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new TypeError('Executable paths must be absolute');
    await access(path, constants.X_OK);
  }
  if (helperBackendPath === officialBackendPath) throw new Error('Use a helper-owned backend copy');
  if (!Array.isArray(backendArgs) || backendArgs.some(arg => typeof arg !== 'string')) {
    throw new TypeError('Backend arguments must be an array of strings');
  }
}

function createBackendController({
  child = null, appPid, officialBackendPath, helperBackendPath, backendArgs,
  onBackendSpawn, onStateChange, timeoutMs, nativeUiDictionary,
}) {
  const firstBackend = deferred();
  const firstPause = deferred();
  const initialized = deferred();
  const owner = randomUUID();
  const sourceURL = `${adapterSource}/${owner}`;
  const scripts = new Map();
  let client, inspectorUrl, pause = null, attachment = null;
  let active = true, installed = false, handlingSpawns = false, waitingForInitialPause = false, restorePromise;
  let verifiedTarget = false, identityRejected = false;
  let status = { phase: 'starting', appPid, backendPid: null, sequence: 0, error: null };
  const transition = next => {
    status = { ...status, ...next };
    onStateChange?.({ ...status }, session);
  };
  const finishApplication = phase => {
    if (status.phase === 'exited' || status.phase === phase) return;
    active = false;
    installed = false;
    pause = null;
    attachment?.abort();
    const error = new Error('Antigravity 已结束执行');
    firstBackend.reject(error);
    firstPause.reject(error);
    // 先释放退出屏障，再通知所有者清理；退出中的 JS 上下文不能再恢复或重连。
    client?.close();
    transition({ phase, error: null });
  };

  const fail = error => {
    if (!active || status.phase === 'failed') return;
    firstBackend.reject(error);
    firstPause.reject(error);
    transition({ phase: 'failed', error: error.message });
  };
  const evaluate = async (expression, frame) => {
    const result = frame
      ? await client.call('Debugger.evaluateOnCallFrame', { callFrameId: frame.callFrameId, expression, returnByValue: true })
      : await client.call('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error('Main-process adapter evaluation failed');
    return result.result?.value;
  };
  const resume = async ownedPause => {
    if (pause !== ownedPause) return;
    await client.call('Debugger.resume');
    if (pause === ownedPause) pause = null;
  };
  const attachBackend = async (pending, ownedPause = null) => {
    attachment?.abort();
    const controller = new AbortController();
    attachment = controller;
    transition({ phase: 'attaching', backendPid: pending.pid, sequence: pending.sequence, error: null });
    try {
      await onBackendSpawn(pending.pid, {
        signal: controller.signal, sequence: pending.sequence, stage: pending.stage ?? 'spawn', appPid, inspectorUrl,
      });
      if (!active || attachment !== controller || controller.signal.aborted || ownedPause && pause !== ownedPause) return;
      if (ownedPause) await resume(ownedPause);
      if (!active || attachment !== controller || controller.signal.aborted) return;
      if (status.sequence === pending.sequence && !pause) transition({ phase: 'running', error: null });
      firstBackend.resolve(pending.pid);
    } catch (error) {
      if (active && attachment === controller && !controller.signal.aborted) throw error;
    } finally {
      if (attachment === controller) attachment = null;
    }
  };
  const readPending = async ownedPause => {
    const state = await evaluate(`(() => {const s = globalThis[${JSON.stringify(adapterKey)}]; return s && {owner:s.owner,pending:s.pending};})()`, ownedPause.frame);
    if (!active || pause !== ownedPause) return;
    if (state?.owner !== owner) throw new Error('Backend adapter is now managed by another connection');
    const pending = state.pending;
    if (!Number.isInteger(pending?.pid) || pending.pid <= 0 || !Number.isInteger(pending.sequence)) throw new Error('Backend spawn pause did not contain a child PID');
    return pending;
  };
  const handleBackendPause = async ownedPause => {
    const pending = await readPending(ownedPause);
    if (!pending) return;
    if (pending.sequence <= status.sequence) throw new Error('Backend spawn sequence did not advance');
    await attachBackend(pending, ownedPause);
  };
  const watchClient = () => {
    const watched = client;
    client.on('NodeRuntime.waitingForDisconnect', () => {
      if (client === watched) finishApplication('exiting');
    });
    client.on('Debugger.scriptParsed', event => scripts.set(event.scriptId, event.url));
    client.on('Debugger.resumed', () => { pause = null; });
    client.on('Debugger.paused', event => {
      const frame = event.callFrames?.[0];
      if (!frame) return;
      const source = frame.url || scripts.get(frame.location.scriptId);
      const owned = waitingForInitialPause || source === sourceURL && ['helperBackendReady', 'helperBackendSpawn'].includes(frame.functionName);
      pause = { frame, source, owned };
      if (waitingForInitialPause) firstPause.resolve(pause);
      else if (owned && active && handlingSpawns) void handleBackendPause(pause).catch(fail);
    });
    client.on('close', () => {
      if (client !== watched) return;
      attachment?.abort();
      if (active) fail(new Error('Main inspector disconnected; backend adaptation is no longer managed'));
    });
  };
  const connectMain = async () => {
    verifiedTarget = false;
    client = await CdpClient.connect(inspectorUrl, timeoutMs);
    pause = null;
    scripts.clear();
    watchClient();
    await client.call('Runtime.enable');
    if (!waitingForInitialPause && await evaluate('process.pid') !== appPid) {
      identityRejected = true;
      const error = new Error('Saved inspector does not belong to the expected application PID');
      fail(error);
      client.close();
      throw error;
    }
    verifiedTarget = !waitingForInitialPause;
    await client.call('Debugger.enable');
    await client.call('NodeRuntime.notifyWhenWaitingForDisconnect', { enabled: true });
  };
  const install = async (frame, legacyPause = null) => {
    const config = { key: adapterKey, owner, sourceURL, officialBackendPath, helperBackendPath, backendArgs, nativeUiDictionary,
      pausedSourceURL: legacyPause?.source };
    const childExpression = legacyPause ? 'child' : 'undefined';
    const callbacks = [configureDesktopUpdates, installDesktopNativeUi, installDesktopNativeMenus, installDesktopNativeDialogs];
    const expression = `(${installSpawnAdapter.toString()})(${JSON.stringify(config)},${childExpression},${callbacks.map(callback => callback.toString()).join(',')})\n//# sourceURL=${sourceURL}`;
    const state = await evaluate(expression, frame);
    if (!Number.isInteger(state?.sequence)) throw new Error('Backend adapter was not installed');
    installed = true;
    if (config.nativeUiDictionary !== nativeUiDictionary) {
      void session.refreshNativeUi(nativeUiDictionary).catch(error => console.warn('[Desktop] 无法刷新原生菜单', error.message));
    }
    transition({ sequence: state.sequence });
    return state;
  };

  const session = {
    get process() { return child?.pid === appPid ? child : null; },
    get appPid() { return appPid; },
    get inspectorUrl() { return inspectorUrl; },
    ready: firstBackend.promise,
    getStatus: () => ({ ...status }),
    getConnectionInfo: () => ({ appPid, inspectorUrl, backendPid: status.backendPid }),
    async refreshNativeUi(dictionary) {
      nativeUiDictionary = dictionary;
      if (!active || !installed || !client?.connected) return;
      await evaluate(`(() => {
        const state = globalThis[${JSON.stringify(adapterKey)}];
        if (state?.owner === ${JSON.stringify(owner)}) state.nativeUi?.refresh(${JSON.stringify(dictionary)});
      })()`);
    },
    restore() {
      if (status.phase === 'exiting' || status.phase === 'exited') return Promise.resolve();
      if (restorePromise) return restorePromise;
      active = false;
      attachment?.abort();
      firstBackend.reject(new Error('Backend adapter was restored before becoming ready'));
      restorePromise = (async () => {
        // 初始化先取得暂停点或已安装连接，清理复用这次资源交接。
        await initialized.promise;
        if (status.phase === 'exiting' || status.phase === 'exited') return;
        if (identityRejected || !verifiedTarget && !child) {
          client?.close();
          throw new Error('Cannot restore an unverified main process');
        }
        if (child && (child.exitCode !== null || child.signalCode !== null)) return;
        if (!client?.connected) {
          if (!inspectorUrl) throw new Error('Main inspector is unavailable; startup cannot be released');
          // A dropped inspector connection must not turn into a false successful
          // restore while its in-memory wrapper is still replacing processes.
          await connectMain();
        }
        if (status.phase === 'exiting' || status.phase === 'exited') return;
        if (client?.connected) {
          const result = installed ? await evaluate(`(() => {
            const state = globalThis[${JSON.stringify(adapterKey)}];
            if (!state) return 'absent';
            if (state.owner !== ${JSON.stringify(owner)}) return 'replaced';
            state.uninstall(); return 'removed';
          })()`) : 'absent';
          installed = false;
          // An earlier controller must not uninstall or resume its successor.
          if (result !== 'replaced') {
            if (pause?.owned) await resume(pause);
            if (!pause) {
              await client.call('Debugger.disable');
              await client.call('Runtime.runIfWaitingForDebugger');
            }
          }
        }
        // Swift Process.terminate() signals the helper runner's process group.
        // The app has its own group; these handles must not hold the runner open
        // after the adapter is restored while the independent app keeps running.
        if (status.phase !== 'exiting' && status.phase !== 'exited') transition({ phase: 'restored', error: null });
      })().catch(error => {
        if (status.phase === 'exiting' || status.phase === 'exited') return;
        transition({ phase: 'failed', error: `Adapter restore failed: ${error.message}` });
        restorePromise = undefined;
        throw error;
      }).finally(() => { client?.close(); child?.unref(); });
      return restorePromise;
    },
  };
  child?.once('exit', () => finishApplication('exited'));

  return {
    async initialize(endpoint, backendPid = null) {
      transition({ phase: 'starting' });
      try {
        const target = await endpoint;
        appPid = target.pid;
        inspectorUrl = target.url;
        status.appPid = appPid;
        waitingForInitialPause = backendPid === null;
        await connectMain();
        if (status.phase === 'exiting' || status.phase === 'exited') throw new Error('Antigravity 已结束执行');
        if (waitingForInitialPause) {
          await client.call('Runtime.runIfWaitingForDebugger');
          const timer = setTimeout(() => firstPause.reject(new Error('Initial main-process pause timed out')), timeoutMs);
          let initial;
          try { initial = await firstPause.promise; } finally { clearTimeout(timer); }
          if (status.phase === 'exiting' || status.phase === 'exited') throw new Error('Antigravity 已结束执行');
          if (await evaluate('process.pid', initial.frame) !== appPid) throw new Error('Main inspector application PID changed');
          verifiedTarget = true;
          if (!active) throw new Error('子代理上下文启动已取消');
          await install(initial.frame);
          initialized.resolve();
          if (!active) throw new Error('子代理上下文启动已取消');
          waitingForInitialPause = false;
          handlingSpawns = true;
          transition({ phase: 'waiting-for-backend' });
          await resume(initial);
        } else {
          // An old helper can have disappeared while its wrapper was paused.
          // Preserve that owned PID across replacement and finish its attachment.
          const legacyPause = pause?.frame.functionName === 'helperBackendSpawn' && pause.source?.startsWith(adapterSource) ? pause : null;
          const state = await install(legacyPause?.frame, legacyPause);
          if (pause && pause.source === state.previousSourceURL && ['helperBackendReady', 'helperBackendSpawn'].includes(pause.frame.functionName)) pause.owned = true;
          initialized.resolve();
          if (!active) throw new Error('子代理上下文连接已取消');
          handlingSpawns = true;
          const ownedPause = pause?.owned ? pause : null;
          if (state.waitingForReady && ownedPause) {
            transition({ phase: 'waiting-for-backend', backendPid });
            await resume(ownedPause);
          } else {
            const pending = ownedPause ? await readPending(ownedPause) : { pid: backendPid, sequence: state.sequence, stage: 'reconnect' };
            if (pending) await attachBackend(pending, ownedPause);
          }
          await session.ready;
        }
        return session;
      } catch (error) {
        fail(error);
        // Preserve access to recovery without ending any application process.
        error.session = session;
        throw error;
      } finally { initialized.resolve(); }
    },
  };
}

/**
 * Launch a NEW app only after the caller confirms that no instance is running.
 * onBackendSpawn(pid, {signal, sequence, appPid, inspectorUrl}) must install the
 * native adapter before resolving and honor cancellation. For a new backend,
 * Electron pauses before consuming the LS's own ready line, after native startup.
 *
 * 返回 ready（首次连接）、getConnectionInfo、getStatus 和 restore。
 * onStateChange 统一报告连接、故障和应用退出；正常退出先释放 Inspector。
 * 活应用上的失败保留暂停点供 restore 恢复；原生注入的清理由调用方负责。
 */
export async function launchBackendApp({
  enabled, appExecutable, appBundlePath, officialBackendPath, helperBackendPath,
  appArgs = [], backendArgs = [], env = process.env,
  onBackendSpawn, onStateChange, timeoutMs = 15000, nativeUiDictionary = {},
}) {
  await validateBackendOptions({ enabled, officialBackendPath, helperBackendPath, backendArgs, onBackendSpawn });
  if (typeof appExecutable !== 'string' || !isAbsolute(appExecutable)) throw new TypeError('Application executable must be absolute');
  await access(appExecutable, constants.X_OK);
  if (!Array.isArray(appArgs) || appArgs.some(arg => typeof arg !== 'string')) throw new TypeError('Application arguments must be an array of strings');
  if (appArgs.some(arg => /^--(?:inspect|debug)(?:-|=|$)/.test(arg))) throw new Error('Main inspector arguments are managed by the launcher');
  const args = ['--inspect-brk=127.0.0.1:0', ...appArgs];
  const marker = appBundlePath && randomUUID();
  const child = spawn(appBundlePath ? '/usr/bin/open' : appExecutable,
    appBundlePath ? ['-n', '-W', '-a', appBundlePath, '--args', ...args, `--antigravity-helper-launch=${marker}`] : args, {
    // The app outlives this helper. Its console must never retain a pipe whose
    // reader disappears when the helper exits, causing an unhandled EPIPE.
    stdio: 'ignore', env, detached: true,
  });
  const controller = createBackendController({ child, appPid: appBundlePath ? null : child.pid ?? null, officialBackendPath,
    helperBackendPath, backendArgs, onBackendSpawn, onStateChange, timeoutMs, nativeUiDictionary });
  return controller.initialize(waitForInspector(child, timeoutMs,
    appBundlePath ? signal => launchedBundlePid(marker, appExecutable, signal) : null));
}

/**
 * Reconnect only to a caller-validated receipt for its previously authorized app
 * and helper-owned backend. The caller checks current executable paths; this
 * module verifies the inspector's PID before installing anything. No process is
 * started, stopped or deliberately paused. The current backend is reattached
 * before this returns; subsequent backend spawns reuse the same debugger gate.
 * process is null; appPid/inspectorUrl/getConnectionInfo support receipt storage.
 */
export async function connectBackendApp({
  enabled, inspectorUrl, appPid, backendPid, officialBackendPath, helperBackendPath,
  backendArgs = [], onBackendSpawn, onStateChange, timeoutMs = 15000, nativeUiDictionary = {},
}) {
  await validateBackendOptions({ enabled, officialBackendPath, helperBackendPath, backendArgs, onBackendSpawn });
  if (!Number.isInteger(appPid) || appPid <= 0 || !Number.isInteger(backendPid) || backendPid <= 0) {
    throw new TypeError('Saved application and backend PIDs are required');
  }
  if (typeof inspectorUrl !== 'string' || !/^ws:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9-]+$/.test(inspectorUrl)) {
    throw new TypeError('Saved main inspector must be a loopback WebSocket URL');
  }
  const controller = createBackendController({ appPid, officialBackendPath, helperBackendPath,
    backendArgs, onBackendSpawn, onStateChange, timeoutMs, nativeUiDictionary });
  return controller.initialize({pid: appPid, url: inspectorUrl}, backendPid);
}

/** Remove a saved helper wrapper without installing or attaching any adapter. */
export async function restoreBackendApp({ inspectorUrl, appPid, timeoutMs = 15000 }) {
  if (!Number.isInteger(appPid) || appPid <= 0) throw new TypeError('Saved application PID is required');
  if (typeof inspectorUrl !== 'string' || !/^ws:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9-]+$/.test(inspectorUrl)) {
    throw new TypeError('Saved main inspector must be a loopback WebSocket URL');
  }
  const client = await CdpClient.connect(inspectorUrl, timeoutMs);
  const call = (method, params = {}) => client.call(method, params, timeoutMs);
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error('Main-process adapter restoration failed');
    return result.result?.value;
  };
  try {
    await call('Runtime.enable');
    if (await evaluate('process.pid') !== appPid) {
      throw new Error('Saved inspector does not belong to the expected application PID');
    }
    const state = await evaluate(`(() => {
      const state = globalThis[${JSON.stringify(adapterKey)}];
      if (!state) return {wrapper:'absent'};
      if (typeof state.sourceURL !== 'string' || !state.sourceURL.startsWith(${JSON.stringify(`${adapterSource}/`)}) ||
          typeof state.uninstall !== 'function') return {wrapper:'foreign'};
      return {wrapper:'helper', sourceURL:state.sourceURL};
    })()`);
    if (state.wrapper !== 'helper') return { restored: false, resumed: false, wrapper: state.wrapper };

    const scripts = new Map();
    let pause = null;
    client.on('Debugger.scriptParsed', event => scripts.set(event.scriptId, event.url));
    client.on('Debugger.paused', event => {
      const frame = event.callFrames?.[0];
      if (frame) pause = { source: frame.url || scripts.get(frame.location.scriptId), name: frame.functionName };
    });
    client.on('Debugger.resumed', () => { pause = null; });
    await call('Debugger.enable');
    const wrapper = await evaluate(`(() => {
      const state = globalThis[${JSON.stringify(adapterKey)}];
      if (!state) return 'absent';
      if (state.sourceURL !== ${JSON.stringify(state.sourceURL)} || typeof state.uninstall !== 'function') return 'foreign';
      state.uninstall(); return 'removed';
    })()`);
    const resumed = wrapper === 'removed' && pause?.source === state.sourceURL &&
      ['helperBackendReady', 'helperBackendSpawn'].includes(pause.name);
    if (resumed) await call('Debugger.resume');
    // This connection created no startup barrier. Disabling the debugger or
    // running a foreign pause would alter state belonging to another client.
    return { restored: wrapper === 'removed', resumed: Boolean(resumed), wrapper };
  } finally { client.close(); }
}
