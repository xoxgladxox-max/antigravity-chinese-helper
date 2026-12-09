import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { createBackendRuntime, inspectBackendBinary, prepareBackendCopy } from './backend-runtime.mjs';
import { connectBackendApp, launchBackendApp, restoreBackendApp } from './backend-launch.mjs';
import { CdpClient } from './cdp.mjs';
import { installDesktopNativeUi } from './desktop-native-ui.mjs';
import { installDesktopNativeMenus } from './desktop-native-menu.mjs';
import { installDesktopNativeDialogs } from './desktop-native-dialogs.mjs';
import { prepareDesktopTitleCopy } from './desktop-title-copy.mjs';
import { CONTEXT_OVERRIDES_ENABLED } from './context-policy.mjs';

const exec = promisify(execFile);
const desktopDebugArgs = ['--remote-debugging-port=0', '--inspect=127.0.0.1:0'];
const windowsNativeUiKey = '__antigravityChineseNativeUi';

export function resolveAntigravityDataDirectories({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const dirs = [];
  if (env?.ANTIGRAVITY_DATA_DIR) dirs.push(resolve(env.ANTIGRAVITY_DATA_DIR));
  if (platform === 'win32') {
    const roaming = env?.APPDATA || join(home, 'AppData', 'Roaming');
    const local = env?.LOCALAPPDATA || join(home, 'AppData', 'Local');
    for (const root of [roaming, local]) {
      for (const name of ['Antigravity', 'antigravity']) dirs.push(join(root, name));
    }
  } else {
    for (const name of ['Antigravity', 'antigravity']) {
      dirs.push(join(home, 'Library', 'Application Support', name));
    }
  }
  return [...new Set(dirs)];
}

export const antigravityDataDirectories = resolveAntigravityDataDirectories();
const savedMessage = '已保存。正常退出 Antigravity 后，点击“Antigravity 汉化助手”图标启动。';
const runningMessage = '已切到正在运行的 Antigravity，但本次子代理上下文覆盖未启用。请正常退出后，点击“Antigravity 汉化助手”图标重新启动。';
const mainSavedMessage = '主代理上下文已保存，但本次预算适配未启用。请正常退出 Antigravity 后，点击“Antigravity 汉化助手”图标重新启动。';
const mainStoragePrefix = 'antigravityChineseHelper.contextLimit.';
const fallbackTitleMessage = '助手连接窗口后，会为新会话自动改成中文标题。';

function validLimit(tokens) {
  return tokens === null || Number.isSafeInteger(tokens) && tokens > 0 && tokens <= 4294967295;
}

async function pathExists(candidate) {
  if (!candidate) return null;
  try { await access(candidate, constants.F_OK); return await realpath(candidate); }
  catch { return null; }
}

export async function findWindowsAntigravityExecutable({ appPath, env = process.env, home = homedir() } = {}) {
  const explicit = (appPath && appPath !== '/Applications/Antigravity.app' ? appPath : null) || env?.ANTIGRAVITY_APP_PATH;
  if (explicit) {
    const direct = /\.exe$/i.test(explicit) ? await pathExists(explicit) : (await pathExists(join(explicit, 'Antigravity.exe')) ?? await pathExists(explicit));
    if (direct) return direct;
    throw new Error(`未找到指定的 Antigravity 程序：${explicit}`);
  }
  const local = env?.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const candidates = [
    join(local, 'Programs', 'antigravity', 'Antigravity.exe'),
    join(local, 'Programs', 'Antigravity', 'Antigravity.exe'),
    join(local, 'Antigravity', 'Antigravity.exe'),
    env?.ProgramFiles ? join(env.ProgramFiles, 'Antigravity', 'Antigravity.exe') : null,
    env?.['ProgramFiles(x86)'] ? join(env['ProgramFiles(x86)'], 'Antigravity', 'Antigravity.exe') : null,
  ];
  for (const candidate of candidates) {
    const resolved = await pathExists(candidate);
    if (resolved) return resolved;
  }
  try {
    const lookup = '$roots = @("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*","HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*","HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*"); foreach ($r in $roots) { Get-ItemProperty $r -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like "*Antigravity*" } | ForEach-Object { if ($_.InstallLocation) { $p = Join-Path $_.InstallLocation "Antigravity.exe"; if (Test-Path $p) { Write-Output $p; exit 0 } }; if ($_.DisplayIcon) { $i = ($_.DisplayIcon -replace ",\\d+$","").Trim([char]34); if ($i -like "*.exe" -and (Test-Path $i)) { Write-Output $i; exit 0 } } } }';
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', lookup],
      { timeout: 6000, windowsHide: true, maxBuffer: 256 * 1024 });
    const line = stdout.split(/\r?\n/).map(item => item.trim()).find(Boolean);
    const fromRegistry = await pathExists(line);
    if (fromRegistry) return fromRegistry;
  } catch { /* Fall through to user-facing guidance. */ }
  throw new Error('未找到 Antigravity.exe，请确认已安装 Antigravity 或设置环境变量 ANTIGRAVITY_APP_PATH。');
}

function installWindowsNativeUiInMain(key, dictionary, installNativeUi, installMenus, installDialogs) {
  const load = typeof require === 'function' ? require : process.mainModule?.require.bind(process.mainModule);
  if (!load || !process.versions?.electron) return false;
  try { globalThis[key]?.uninstall?.(); } catch {}
  globalThis[key] = installNativeUi(load('electron'), dictionary, installMenus, installDialogs);
  return true;
}

function createWindowsBackendManager({ appPath, onChange, nativeUiDictionary = {}, env = process.env, home = homedir() }) {
  let disposed = false, error = null, pending = Promise.resolve();
  let dictionary = nativeUiDictionary;
  let inspectorClient = null, inspectorPid = null;
  const getStatus = () => ({
    nativeChineseTitles: false,
    contextOverridesEnabled: false,
    targetTokens: null,
    active: false,
    nativeReady: Boolean(inspectorClient?.connected),
    mainOverrides: false,
    error,
    mainMessage: '',
    message: '使用子代理默认上下文',
  });
  function publish({ error: nextError = error } = {}) {
    error = nextError;
    if (!disposed) {
      try { onChange?.(getStatus())?.catch?.(() => {}); } catch {}
    }
    return getStatus();
  }
  async function findGuiProcessPid() {
    const { stdout } = await exec('tasklist.exe', ['/FO', 'CSV', '/NH', '/FI', 'IMAGENAME eq Antigravity.exe'],
      { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 });
    if (!stdout.split(/\r?\n/).some(line => /^"Antigravity\.exe",/i.test(line.trim()))) return null;
    try {
      const checkCmd = '$procs = @(Get-CimInstance Win32_Process -Filter "Name=\'Antigravity.exe\'" -ErrorAction SilentlyContinue); if ($procs.Count -eq 0) { Write-Output "NONE"; exit 0 }; $gui = $procs | Where-Object { $c = $_.CommandLine; -not [string]::IsNullOrWhiteSpace($c) -and $c -notmatch "sidecar_sdk" -and $c -notmatch "--type=" } | Select-Object -First 1; if ($gui) { Write-Output $gui.ProcessId } else { Write-Output "NON_GUI" }';
      const { stdout: psOut } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', checkCmd],
        { timeout: 5000, windowsHide: true, maxBuffer: 256 * 1024 });
      const marker = psOut.trim().toUpperCase();
      if (/^\d+$/.test(marker)) return Number(marker);
      if (marker === 'GUI') return -1;
      if (marker === 'NON_GUI' || marker === 'NONE') return null;
    } catch { /* Fall back to tasklist result when CIM is unavailable. */ }
    return -1;
  }
  async function isRunning() {
    return (await findGuiProcessPid()) !== null;
  }
  async function findListeningPorts(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return [];
    try {
      const { stdout } = await exec('netstat.exe', ['-ano', '-p', 'TCP'],
        { timeout: 5000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
      const ports = new Set();
      const targetPid = String(pid);
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 5 || parts[3] !== 'LISTENING' || parts[4] !== targetPid) continue;
        const match = /^127\.0\.0\.1:(\d+)$/.exec(parts[1]);
        const port = match && Number(match[1]);
        if (port > 0 && port <= 65535) ports.add(port);
      }
      return [...ports];
    } catch {
      return [];
    }
  }
  async function probeNodeInspector(port) {
    if (typeof fetch !== 'function') return null;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(500),
        redirect: 'error',
      });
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
    } catch {}
    return null;
  }
  async function evaluateMain(client, expression) {
    const result = await client.call('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error('Windows main-process native UI evaluation failed');
    return result.result?.value;
  }
  async function ensureNativeUiConnected({ pidHint = null, waitMs = 0 } = {}) {
    if (disposed || typeof CdpClient !== 'function') return false;
    if (inspectorClient?.connected) return true;
    const deadline = Date.now() + waitMs;
    while (!disposed) {
      const pid = pidHint && pidHint > 0 ? pidHint : await findGuiProcessPid().catch(() => null);
      if (Number.isInteger(pid) && pid > 0) {
        for (const port of await findListeningPorts(pid)) {
          const url = await probeNodeInspector(port);
          if (!url) continue;
          let client;
          try {
            client = await CdpClient.connect(url, 5000);
            await client.call('Runtime.enable');
            const remotePid = await evaluateMain(client, 'process.pid');
            if (remotePid !== pid) { client.close(); continue; }
            const expr = `(${installWindowsNativeUiInMain.toString()})(${JSON.stringify(windowsNativeUiKey)},${JSON.stringify(dictionary)},${installDesktopNativeUi.toString()},${installDesktopNativeMenus.toString()},${installDesktopNativeDialogs.toString()})`;
            const installed = await evaluateMain(client, expr);
            if (!installed) { client.close(); return false; }
            inspectorClient = client;
            inspectorPid = pid;
            client.on('close', () => {
              if (inspectorClient === client) {
                inspectorClient = null;
                inspectorPid = null;
                publish();
              }
            });
            publish();
            return true;
          } catch {
            client?.close();
          }
        }
      }
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return false;
  }
  async function syncNativeUi(nextDictionary) {
    if (nextDictionary) dictionary = nextDictionary;
    if (disposed) return getStatus();
    if (inspectorClient?.connected) {
      try {
        await evaluateMain(inspectorClient, `globalThis[${JSON.stringify(windowsNativeUiKey)}]?.refresh?.(${JSON.stringify(dictionary)})`);
        return getStatus();
      } catch {
        inspectorClient.close();
        inspectorClient = null;
        inspectorPid = null;
      }
    }
    await ensureNativeUiConnected();
    return getStatus();
  }
  async function focusExistingWindow() {
    try {
      const focusScript = [
        'Add-Type -Name WinApi -Namespace Agh -MemberDefinition "[DllImport(\\"user32.dll\\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); [DllImport(\\"user32.dll\\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\\"user32.dll\\")] public static extern bool IsIconic(IntPtr hWnd);" -ErrorAction SilentlyContinue',
        '$p = Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1',
        'if ($p) { if ([Agh.WinApi]::IsIconic($p.MainWindowHandle)) { [Agh.WinApi]::ShowWindowAsync($p.MainWindowHandle, 9) | Out-Null }; [Agh.WinApi]::SetForegroundWindow($p.MainWindowHandle) | Out-Null } else { (New-Object -ComObject WScript.Shell).AppActivate("Antigravity") | Out-Null }',
      ].join('; ');
      await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', focusScript],
        { timeout: 5000, windowsHide: true });
    } catch { /* Focusing is best effort when minimized to tray. */ }
  }
  function serial(action) {
    const result = pending.then(action);
    pending = result.catch(() => {});
    return result;
  }
  const ready = serial(async () => {
    publish({ error: null });
    await ensureNativeUiConnected();
    return getStatus();
  });
  return {
    ready,
    getStatus,
    mainSettingsChanged: () => serial(async () => getStatus()),
    refresh: () => serial(async () => syncNativeUi()),
    refreshNativeUi: next => serial(async () => syncNativeUi(next)),
    setLimit: () => serial(async () => getStatus()),
    launch() {
      return serial(async () => {
        if (disposed) return { launched: false, message: '汉化助手已退出' };
        try {
          if (await isRunning()) {
            await focusExistingWindow();
            await ensureNativeUiConnected();
            publish({ error: null });
            return { launched: false, message: fallbackTitleMessage };
          }
          const executable = await findWindowsAntigravityExecutable({ appPath, env, home });
          const cleanEnv = { ...env };
          delete cleanEnv.ELECTRON_RUN_AS_NODE;
          delete cleanEnv.ELECTRON_NO_ATTACH_CONSOLE;
          const spawnedPid = await new Promise((yes, no) => {
            const child = spawn(executable, desktopDebugArgs, {
              detached: true,
              stdio: 'ignore',
              windowsHide: false,
              cwd: resolve(executable, '..'),
              env: cleanEnv,
            });
            child.once('error', no);
            child.once('spawn', () => {
              const pid = child.pid ?? null;
              child.unref();
              yes(pid);
            });
          });
          publish({ error: null });
          void serial(() => ensureNativeUiConnected({ pidHint: spawnedPid, waitMs: 10000 }));
          return { launched: true, message: '' };
        } catch (failure) {
          publish({ error: failure.message });
          return { launched: false, message: failure.message };
        }
      });
    },
    dispose() {
      disposed = true;
      const client = inspectorClient;
      inspectorClient = null;
      inspectorPid = null;
      if (!client?.connected) return Promise.resolve(getStatus());
      return evaluateMain(client, `(() => { globalThis[${JSON.stringify(windowsNativeUiKey)}]?.uninstall?.(); delete globalThis[${JSON.stringify(windowsNativeUiKey)}]; })()`)
        .catch(() => {})
        .finally(() => client.close())
        .then(() => getStatus());
    },
  };
}

/** Manage the desktop backend selected at cold start and its lifetime. */
export function createBackendManager({ stateDir, runtimeDir, appPath = '/Applications/Antigravity.app', appStoragePath, onChange,
  contextOverridesEnabled = CONTEXT_OVERRIDES_ENABLED, nativeUiDictionary = {}, platform = process.platform, env = process.env, home = homedir() }) {
  if (platform === 'win32') {
    return createWindowsBackendManager({ appPath, onChange, nativeUiDictionary, env, home });
  }
  const directory = resolve(stateDir);
  const settingsPath = join(directory, 'backend-context.json');
  const receiptPath = join(directory, 'backend-session.json');
  const mainSettingsPaths = appStoragePath ? [resolve(appStoragePath)]
    : antigravityDataDirectories.map(path => join(path, 'app_storage.json'));
  const machExecutablePath = join(runtimeDir, '..', 'Antigravity汉化助手.app', 'Contents', 'MacOS', 'AntigravityBackendMach');
  const appExecutable = join(appPath, 'Contents', 'MacOS', 'Antigravity');
  const officialBackendPath = join(appPath, 'Contents', 'Resources', 'bin', 'language_server');
  const titleBackendPath = join(directory, 'desktop-title', 'language_server');
  let targetTokens = null, owner = null, disposed = false, disposal;
  let pending = Promise.resolve();
  let error = null;
  let mainOverrides = false, mainSettingsError = null;
  let observedBackend = null;

  const getStatus = () => {
    const native = owner?.runtime?.getStatus();
    const managed = !disposed && owner && !owner.appGone && !owner.ending;
    const phase = owner?.session?.getStatus().phase;
    const running = managed && phase === 'running';
    // Desktop can display its setup wizard before it starts the language server.
    const nativeChineseTitles = disposed ? null : managed ? (running ? !owner.runtime : null) : observedBackend?.localized ?? null;
    const nativeReady = contextOverridesEnabled && Boolean(running && native?.attached && !native.disposed && !native.lastError);
    const active = targetTokens !== null && nativeReady;
    return { nativeChineseTitles, contextOverridesEnabled, targetTokens, active, nativeReady, mainOverrides, error: error ?? mainSettingsError,
      mainMessage: mainSettingsError ?? (mainOverrides && !nativeReady ? mainSavedMessage : ''),
      message: targetTokens === null ? '使用子代理默认上下文' : active ? '' : savedMessage };
  };
  function publish({ error: nextError = error } = {}) {
    error = nextError;
    if (!disposed) {
      // A closing renderer must not turn a committed setting into a failed save.
      try { onChange?.(getStatus())?.catch?.(() => {}); } catch {}
    }
    return getStatus();
  }
  async function readJson(path) {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function refreshMainSettings() {
    if (!contextOverridesEnabled) { mainOverrides = false; mainSettingsError = null; return true; }
    try {
      let present = false;
      for (const path of mainSettingsPaths) {
        let contents;
        try { contents = await readFile(path, 'utf8'); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        const items = contents.trim() ? JSON.parse(contents) : {};
        if (!items || typeof items !== 'object' || Array.isArray(items)) throw new Error('Invalid nativeStorage object');
        present = Object.entries(items).some(([key, value]) => key.startsWith(mainStoragePrefix) && validLimit(Number(value)));
        break;
      }
      mainOverrides = present;
      mainSettingsError = null;
      return true;
    } catch {
      // The shared file can contain other native preferences. Report the
      // boundary failure without returning its JSON or a parser's excerpt.
      mainSettingsError = '无法读取 Antigravity 的主代理上下文设置，请检查本地存储后重试。';
      return false;
    }
  }
  async function writeJson(path, value) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = await mkdtemp(join(directory, '.backend-write-'));
    try {
      const file = join(temporary, 'value.json');
      await writeFile(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
      await rename(file, path);
    } finally { await rm(temporary, { recursive: true, force: true }).catch(() => {}); }
  }
  async function processes() {
    const { stdout } = await exec('/bin/ps', ['-xo', 'pid=,ppid=,comm='], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
    const result = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      if (match) result.set(Number(match[1]), {parent:Number(match[2]), path:match[3].trim()});
    }
    return result;
  }
  // The inspector receipt can be absent or stale across helper restarts.
  // The desktop's running child still determines which title prompt it uses.
  function identifyTitles(current) {
    let found = null;
    for (const [pid, child] of current) {
      if (current.get(child.parent)?.path !== appExecutable) continue;
      if (child.path !== officialBackendPath && child.path !== titleBackendPath) continue;
      if (found) return null;
      found = {appPid:child.parent, backendPid:pid, localized:child.path === titleBackendPath};
    }
    return found;
  }
  function updateObservedTitles(next) {
    const changed = observedBackend?.localized !== next?.localized;
    observedBackend = next;
    return changed ? publish() : getStatus();
  }
  function alive(pid) {
    try { process.kill(pid, 0); return true; }
    catch { return false; }
  }
  async function observeTitles(verifyDesktop = false) {
    if (!verifyDesktop && observedBackend?.appPid &&
        alive(observedBackend.appPid) && alive(observedBackend.backendPid)) return getStatus();
    try { return updateObservedTitles(identifyTitles(await processes())); }
    catch { return updateObservedTitles(null); }
  }
  async function appEnvironment() {
    const { stdout } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(appPath, 'Contents', 'Info.plist')],
      { timeout: 5000, maxBuffer: 1024 * 1024 });
    const environment = JSON.parse(stdout).LSEnvironment ?? {};
    return { ...process.env, ...environment };
  }
  async function inspectReceipt(receipt) {
    if (!receipt || !Number.isSafeInteger(receipt.appPid) || receipt.appPid <= 0 ||
        !Number.isSafeInteger(receipt.backendPid) || receipt.backendPid <= 0) return null;
    let inspector;
    try { inspector = new URL(receipt.inspectorUrl); } catch { return null; }
    if (inspector.protocol !== 'ws:' || inspector.hostname !== '127.0.0.1' || !inspector.port) return null;
    const [app, official, helper, backendFolder, current] = await Promise.all([
      realpath(appExecutable), realpath(officialBackendPath), realpath(receipt.helperBackendPath),
      realpath(join(directory, receipt.purpose === 'titles' ? 'desktop-title' : 'backend')), processes(),
    ]);
    const ownedPath = relative(backendFolder, helper).split(sep);
    const expectedCopy = receipt.purpose === 'titles' ? ownedPath.length === 1 && ownedPath[0] === 'language_server'
      : ownedPath.length === 2 && /^\d+$/.test(ownedPath[0]) && ownedPath[1] === 'language_server';
    if (!expectedCopy || receipt.officialBackendPath !== official || helper === official) return null;
    const backendProcess = current.get(receipt.backendPid);
    const appMatches = current.get(receipt.appPid)?.path === app, backendMatches = backendProcess?.path === helper;
    const matches = appMatches && backendMatches &&
      (receipt.purpose !== 'titles' || backendProcess.parent === receipt.appPid);
    return { appPid: receipt.appPid, backendPid: receipt.backendPid, appExecutable: app, helperBackendPath: helper,
      appMatches, backendMatches, matches };
  }

  async function reapOrphanedBackend(owned) {
    if (!owned) return;
    const appPid = owned.session?.appPid ?? owned.appPid;
    if (!Number.isSafeInteger(appPid) || appPid <= 0) return;
    const current = await processes();
    if (current.get(appPid)?.path === owned.appExecutable) return;
    owned.appGone = true;
    if (owned.backendGone || !Number.isSafeInteger(owned.backendPid) || owned.backendPid <= 0) return;
    if (current.get(owned.backendPid)?.path === owned.helperBackendPath) {
      // Once its App has exited, only this recorded helper copy is ours to reap.
      try { process.kill(owned.backendPid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    // A missing or reused PID also means the original native target has gone.
    owned.backendGone = true;
  }

  function endOwner(owned, failure = null, session = null) {
    if (!owned) return Promise.resolve(null);
    if (owner !== owned) return Promise.resolve(null);
    if (session) owned.session = session;
    const phase = owned.session?.getStatus().phase;
    if (phase === 'exiting' || phase === 'exited') failure = null;
    // 回收必须先于等待原生清理启动，否则残留后台与 dispose 会互相等待。
    const reaping = reapOrphanedBackend(owned).then(() => null, error => error);
    if (!owned.ending) {
      owned.ending = Promise.resolve().then(async () => {
        let cleanupError = null;
        try {
          if (!owned.session && owned.opening) {
            try { owned.session = await owned.opening; }
            catch (error) { owned.session = error.session ?? null; }
          }
          const reapError = await reaping;
          if (reapError) throw reapError;
          const currentPhase = owned.session?.getStatus().phase;
          // Exit already closed Inspector. Restore only a still-live App.
          if (!owned.appGone && currentPhase !== 'exiting' && currentPhase !== 'exited') {
            try { await owned.session?.restore(); } catch (error) { cleanupError = error; }
          }
          await reapOrphanedBackend(owned);
          // 写入失败已由启动路径报告；这里只等待落盘结束，保证 receipt 写删顺序。
          if (owned.receiptWrite) await owned.receiptWrite.catch(() => {});
        } catch (error) { cleanupError ??= error; }
        try { await owned.runtime?.dispose(); }
        catch (error) {
          // An executor can lose the target while its App exit is being handled.
          if (!owned.appGone || !owned.backendGone) cleanupError ??= error;
        }
        return { failure, cleanupError };
      });
      publish({ error: failure?.message ?? null });
    } else if (phase === 'exiting' || phase === 'exited') publish({ error: null });
    owned.ending = owned.ending.then(async ({ failure, cleanupError }) => {
      try {
        if (owner !== owned) return { failure, cleanupError };
        const reapError = await reaping;
        if (reapError) throw reapError;
        // 进程资源已消失后，旧的恢复/卸载失败不再阻止新会话；文件删除错误仍按本次结果报告。
        if (owned.appGone && owned.backendGone) cleanupError = null;
        if (owner === owned && owned.appGone) await rm(receiptPath, { force: true });
      } catch (error) { cleanupError ??= error; }
      if (owner === owned) {
        const phase = owned.session?.getStatus().phase;
        const original = owned.appGone || phase === 'exiting' || phase === 'exited' ? null : failure?.message;
        publish({ error: cleanupError ? `${original ? `${original}；` : ''}恢复正常执行失败：${cleanupError.message}` : original ?? null });
        if (owned.appGone && !cleanupError) owner = null;
      }
      return { failure, cleanupError };
    });
    return owned.ending.then(result => result.cleanupError);
  }
  function createOwner(helperBackendPath, executable, layout, appPid = null, backendPid = null, receipt = null) {
    observedBackend = null;
    const owned = { session: null, opening: null, receiptWrite: null, receipt, ending: null, appPid, backendPid,
      appExecutable: executable, helperBackendPath };
    if (layout) owned.runtime = createBackendRuntime({ machExecutablePath,
      expectedBinaryPath: helperBackendPath, layout, targetTokens,
      async onInstallation({ pid, descriptor }) {
        if (disposed || owner !== owned || owned.ending || owned.backendPid !== pid) throw new Error('子代理上下文连接已取消');
        owned.receipt = { ...owned.receipt, nativeDescriptor: descriptor };
        owned.receiptWrite = writeJson(receiptPath, owned.receipt);
        await owned.receiptWrite;
      },
      onChange() { if (owner === owned) publish(); } });
    owner = owned;
    return owned;
  }
  function callbacks(owned, official, helper) {
    return {
      async onBackendSpawn(pid, { signal, appPid, inspectorUrl }) {
        if (disposed || owner !== owned || owned.ending || signal.aborted) throw new Error('子代理上下文连接已取消');
        owned.appPid = appPid;
        owned.backendPid = pid;
        // The receipt locates the native installation; its description and live
        // branches remain the authority when another helper reconnects.
        const nativeDescriptor = owned.receipt?.backendPid === pid ? owned.receipt.nativeDescriptor : undefined;
        owned.receipt = { appPid, backendPid: pid, inspectorUrl, officialBackendPath: official, helperBackendPath: helper,
          ...(owned.runtime ? {} : {purpose:'titles'}),
          ...(nativeDescriptor === undefined ? {} : { nativeDescriptor }) };
        owned.receiptWrite = writeJson(receiptPath, owned.receipt);
        await owned.receiptWrite;
        if (!owned.runtime) return;
        if (disposed || owner !== owned || owned.ending || signal.aborted) throw new Error('子代理上下文连接已取消');
        const result = await owned.runtime.attach(pid, { descriptor: nativeDescriptor });
        if (disposed || owner !== owned || owned.ending || signal.aborted) throw new Error('子代理上下文连接已取消');
        if (!result.attached || result.lastError) throw new Error(result.lastError || '未能连接助手的后端副本');
      },
      onStateChange(status, session) {
        if (owner !== owned) return;
        owned.session = session;
        if (status.phase === 'failed' || status.phase === 'exiting' || status.phase === 'exited' || status.phase === 'restored') {
          void endOwner(owned, status.error ? new Error(status.error) : null);
        } else publish();
      },
    };
  }
  async function removeSavedBudget(receipt, candidate) {
    let failure;
    try {
      if (candidate.appMatches) await restoreBackendApp({ appPid:receipt.appPid, inspectorUrl:receipt.inspectorUrl });
    }
    catch (error) { failure = error; }
    // Removal validates the saved descriptor in the live helper copy. It never
    // adopts, prepares or installs a budget hook while the feature is disabled.
    try {
      if (candidate.backendMatches) {
        let descriptor = receipt.nativeDescriptor;
        if (!descriptor) {
          const layout = await inspectBackendBinary(candidate.helperBackendPath);
          const { stdout } = await exec(machExecutablePath, ['inspect', String(receipt.backendPid), candidate.helperBackendPath,
            ...['reset', 'observe', 'final', 'consume'].map(name => String(layout.sites[name].rva))],
            { timeout:15000, killSignal:'SIGKILL', maxBuffer:1024 * 1024 });
          descriptor = JSON.parse(stdout).descriptor;
        }
        if (descriptor) await exec(machExecutablePath, ['remove', String(receipt.backendPid), candidate.helperBackendPath, String(descriptor)],
          { timeout:15000, killSignal:'SIGKILL', maxBuffer:1024 * 1024 });
      }
    } catch (error) {
      if (!error.stderr?.includes('TARGET_EXITED')) failure ??= error;
    }
    await reapOrphanedBackend(candidate);
    if (failure && !(candidate.appGone && candidate.backendGone)) throw failure;
    await rm(receiptPath, { force:true });
  }
  async function initialize() {
    try {
      if (contextOverridesEnabled) {
        const saved = await readJson(settingsPath);
        if (saved && !validLimit(saved.targetTokens)) throw new Error('已保存的子代理上下文设置无效');
        targetTokens = saved?.targetTokens ?? null;
      }
      if (!await refreshMainSettings()) return publish();
      publish({ error: null });
      const receipt = await readJson(receiptPath);
      if (!receipt || disposed) return getStatus();
      let candidate;
      try { candidate = await inspectReceipt(receipt); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const titleCopy = receipt.purpose === 'titles';
      if (!contextOverridesEnabled && !titleCopy && candidate) {
        await removeSavedBudget(receipt, candidate);
        return publish({error:null});
      }
      if (!candidate?.matches) {
        await reapOrphanedBackend(candidate);
        await rm(receiptPath, { force: true });
        return getStatus();
      }
      const { helperBackendPath: helper, appExecutable: executable } = candidate;
      const layout = titleCopy ? null : await inspectBackendBinary(helper);
      if (disposed) return getStatus();
      const owned = createOwner(helper, executable, layout, receipt.appPid, receipt.backendPid, receipt);
      try {
        owned.opening = connectBackendApp({ enabled: true, ...receipt, helperBackendPath: helper, nativeUiDictionary,
          ...callbacks(owned, receipt.officialBackendPath, helper) });
        const session = await owned.opening;
        owned.session = session;
        if (disposed || owned.ending) { await endOwner(owned); return getStatus(); }
        await session.ready;
        if (!disposed && owner === owned && !owned.ending) publish({ error: null });
      } catch (error) {
        await endOwner(owned, error, error.session);
      }
    } catch (error) { publish({ error: error.message }); }
    return getStatus();
  }
  const ready = initialize().then(status => !disposed && !owner ? observeTitles() : status);
  function serial(action) {
    const result = pending.then(async () => { await ready; return action(); });
    pending = result.catch(() => {});
    return result;
  }

  return {
    ready,
    getStatus,
    async refreshNativeUi(dictionary) {
      nativeUiDictionary = dictionary;
      if (!disposed && !owner?.ending) await owner?.session?.refreshNativeUi(dictionary);
    },
    mainSettingsChanged() {
      return serial(async () => {
        if (disposed || !contextOverridesEnabled) return getStatus();
        const refreshed = await refreshMainSettings();
        if (!refreshed) { publish(); throw new Error(mainSettingsError); }
        return publish();
      });
    },
    refresh({hasDesktopWindow = true, verifyDesktop = false} = {}) {
      return serial(async () => {
        const owned = owner;
        if (disposed) return getStatus();
        if (!owned) return hasDesktopWindow ? observeTitles(verifyDesktop) : updateObservedTitles(null);
        if (owned.ending) {
          await reapOrphanedBackend(owned);
          if (owned.appGone) await endOwner(owned);
          return hasDesktopWindow ? observeTitles(verifyDesktop) : updateObservedTitles(null);
        }
        const gate = owned.session.getStatus();
        if (gate.phase === 'failed' || gate.phase === 'exiting' || gate.phase === 'exited' || gate.phase === 'restored') {
          void endOwner(owned, gate.error ? new Error(gate.error) : null);
          return getStatus();
        }
        if (gate.phase !== 'running' || !owned.runtime?.getStatus().attached) return getStatus();
        try {
          const native = await owned.runtime.status();
          if (native.lastError) throw new Error(native.lastError);
          return publish();
        } catch (error) {
          void endOwner(owned, error);
          return getStatus();
        }
      });
    },
    setLimit(tokens) {
      return serial(async () => {
        if (disposed || !contextOverridesEnabled) return getStatus();
        if (!validLimit(tokens)) return publish({ error: '子代理上下文上限必须为正整数 token，或恢复默认' });
        const previous = targetTokens, owned = owner && !owner.ending ? owner : null;
        try {
          if (owned?.runtime) {
            const applied = await owned.runtime.setLimit(tokens);
            if (applied.lastError) throw new Error(applied.lastError);
          }
          await writeJson(settingsPath, { targetTokens: tokens });
          targetTokens = tokens;
          return publish({ error: null });
        } catch (error) {
          if (owned?.runtime && owner === owned && !owned.ending) {
            try { await owned.runtime.setLimit(previous); }
            catch (rollback) { await endOwner(owned, new Error(`${error.message}；恢复原设置失败：${rollback.message}`)); return getStatus(); }
          }
          return publish({ error: `保存失败，原设置已保留：${error.message}` });
        }
      });
    },
    launch() {
      // Refresh may be waiting on an old native dispose inside the serial queue.
      // Reap outside that queue so a new launch can release it after the App exits.
      const orphanCleanup = disposed ? Promise.resolve(null)
        : reapOrphanedBackend(owner).then(() => null, error => error);
      return serial(async () => {
        if (disposed) return { launched: false, message: '汉化助手已退出' };
        try {
          const orphanError = await orphanCleanup;
          if (orphanError) throw orphanError;
          if (!await refreshMainSettings()) {
            publish();
            return { launched: false, message: mainSettingsError };
          }
          const executable = await realpath(appExecutable);
          const current = await processes();
          const running = [...current.values()].some(item => item.path === executable);
          if (owner?.session?.getStatus().phase === 'exiting' && !owner.appGone) {
            return { launched: false, message: 'Antigravity 正在退出，请退出完成后再启动。' };
          }
          if (running) {
            if (!owner || owner.ending) updateObservedTitles(identifyTitles(current));
            await exec('/usr/bin/open', [appPath], { timeout: 10000 });
            const status = getStatus();
            if (!contextOverridesEnabled && status.nativeChineseTitles === false) return { launched:false, message:fallbackTitleMessage };
            return { launched: false, message: status.mainMessage || (targetTokens === null || status.active ? '' : runningMessage) };
          }
          if (disposed) return { launched: false, message: '汉化助手已退出' };
          const cleanupError = await endOwner(owner);
          if (cleanupError) throw cleanupError;
          if (disposed) return { launched: false, message: '汉化助手已退出' };
          if (contextOverridesEnabled && targetTokens === null && !mainOverrides) {
            await exec('/usr/bin/open', ['-a', appPath, '--args', ...desktopDebugArgs], { timeout: 10000 });
            publish({ error: null });
            return { launched: true, message: '' };
          }
          const official = await realpath(officialBackendPath);
          let prepared;
          if (contextOverridesEnabled) {
            await access(machExecutablePath, constants.X_OK);
            prepared = await prepareBackendCopy({ officialBackendPath: official, stateDir: directory });
          } else {
            try {
              prepared = await prepareDesktopTitleCopy({ officialBackendPath: official, stateDir: directory });
            } catch (error) {
              if (disposed) return { launched: false, message: '汉化助手已退出' };
              const message = `原生中文标题未启用（${error.message}）。${fallbackTitleMessage}`;
              await exec('/usr/bin/open', ['-a', appPath, '--args', ...desktopDebugArgs], { timeout: 10000 });
              observedBackend = {localized:false};
              publish({error:message});
              return { launched:true, message };
            }
          }
          const helper = prepared.binaryPath;
          const environment = await appEnvironment();
          if (disposed) return { launched: false, message: '汉化助手已退出' };
          const owned = createOwner(helper, executable, prepared.layout);
          try {
            owned.opening = launchBackendApp({ enabled: true, appExecutable: executable, appBundlePath: appPath,
              officialBackendPath: official, helperBackendPath: helper, appArgs: desktopDebugArgs, env: environment, nativeUiDictionary,
              ...callbacks(owned, official, helper) });
            const session = await owned.opening;
            owned.session = session;
            if (disposed || owned.ending) {
              await endOwner(owned);
              return { launched: false, message: getStatus().error || (disposed ? '汉化助手已退出' : 'Antigravity 正在退出或连接已结束。') };
            }
            // The official first-run wizard can stay open indefinitely. The app
            // has already launched; its running event will report title readiness.
            if (owned.runtime) await session.ready;
            if (disposed || owner !== owned || owned.ending) {
              await endOwner(owned);
              return { launched: false, message: getStatus().error || 'Antigravity 正在退出或连接已结束。' };
            }
            publish({ error: null });
            return { launched: true, message: '' };
          } catch (error) {
            await endOwner(owned, error, error.session);
            return { launched: false, message: getStatus().error || (disposed ? '汉化助手已退出' : 'Antigravity 正在退出或连接已结束。') };
          }
        } catch (error) {
          publish({ error: error.message });
          return { launched: false, message: error.message };
        }
      });
    },
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      // Do not queue restore behind launch.ready: an owned spawn pause may be
      // precisely what is keeping that promise pending.
      const interruption = endOwner(owner);
      disposal = (async () => {
        const failure = await interruption;
        await ready;
        await pending;
        const laterFailure = await endOwner(owner);
        publish({ error: (failure ?? laterFailure)?.message ?? null });
        return getStatus();
      })();
      return disposal;
    },
  };
}
