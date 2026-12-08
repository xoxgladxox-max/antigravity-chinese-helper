import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { configureDesktopUpdates } from '../runtime/desktop-update.mjs';

function fixture(readOnly) {
  const appPath = '/Applications/Antigravity.app';
  const archive = path.join(appPath, 'Contents/Resources/app.asar');
  const native = new EventEmitter(), updater = new EventEmitter();
  const calls = { checks:0, nativeChecks:0, installs:0 };
  let downloadPromise;
  native.checkForUpdates = () => { calls.nativeChecks++; };
  updater.checkForUpdates = async () => { calls.checks++; return {downloadPromise}; };
  updater.quitAndInstall = () => { calls.installs++; };
  updater.autoInstallOnAppQuit = true;
  const modules = {
    electron:{app:{whenReady:async () => {}, getPath:() => path.join(appPath, 'Contents/MacOS/Antigravity'),
      getAppPath:() => archive}, autoUpdater:native},
    path, fs:{constants:{W_OK:2}, accessSync(file) {
      if (file === readOnly) throw Object.assign(new Error('permission denied'), {code:'EACCES'});
    }},
    module:{createRequire(file) {
      assert.equal(file, path.join(archive, 'package.json'));
      return name => { assert.equal(name, 'electron-updater'); return {autoUpdater:updater}; };
    }},
  };
  return {native, updater, calls, install:() => configureDesktopUpdates(name => modules[name], () => true),
    setDownload(promise) { downloadPromise = promise; }};
}

test('a staged privileged GUI update waits for a click, coalesces clicks, and can retry after cancellation', async () => {
  const {native, updater, calls, install} = fixture('/Applications/Antigravity.app');
  await install();
  await install(); // The helper can reconnect while this Desktop remains open.
  updater.emit('update-downloaded');
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(calls.nativeChecks, 0);
  updater.quitAndInstall();
  updater.quitAndInstall();
  assert.equal(calls.nativeChecks, 1);
  assert.equal(await updater.checkForUpdates(), null);
  native.emit('error', new Error('user canceled authorization'));
  assert.equal(native.listenerCount('update-downloaded'), 0);
  await updater.checkForUpdates();
  await updater.quitAndInstall();
  native.emit('update-downloaded');
  assert.deepEqual(calls, {checks:1, nativeChecks:2, installs:1});
});

test('manual installation waits for an ongoing background download to finish replacing the native feed', async () => {
  const {native, updater, calls, install, setDownload} = fixture('/Applications');
  await install();
  updater.emit('update-downloaded');
  const download = Promise.withResolvers();
  setDownload(download.promise);
  const result = await updater.checkForUpdates();
  assert.equal(result.downloadPromise, download.promise);
  setDownload(undefined);
  await updater.checkForUpdates(); // A later check can finish before that ZIP is ready.
  const manual = updater.quitAndInstall();
  updater.quitAndInstall();
  assert.equal(calls.nativeChecks, 0);
  updater.emit('update-downloaded');
  download.resolve();
  await manual;
  native.emit('update-downloaded');
  assert.deepEqual(calls, {checks:2, nativeChecks:1, installs:1});
});

test('writable installations retain their official updater', async () => {
  const {updater, install} = fixture(null);
  const quitAndInstall = updater.quitAndInstall;
  await install();
  assert.equal(updater.quitAndInstall, quitAndInstall);
  assert.equal(updater.listenerCount('update-downloaded'), 0);
});
