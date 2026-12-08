// Serialized into the managed Electron main process by backend-launch.mjs.
export async function configureDesktopUpdates(load, isManaged) {
  const electron = load('electron');
  const { app } = electron;
  await app.whenReady();
  if (!isManaged()) return;
  const { dirname, join } = load('path');
  const fs = load('fs');
  const bundle = dirname(dirname(dirname(app.getPath('exe'))));
  try {
    fs.accessSync(bundle, fs.constants.W_OK);
    fs.accessSync(dirname(bundle), fs.constants.W_OK);
    return;
  } catch (error) {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error;
  }
  const appRequire = load('module').createRequire(join(app.getAppPath(), 'package.json'));
  const { autoUpdater: updater } = appRequire('electron-updater');
  // A reconnect reuses the updater and any installation already requested by
  // the user. Its staged download must remain installable after helper exit.
  const key = Symbol.for('AntigravityChineseHelper.manualUpdateInstall');
  if (updater[key]) return;
  const native = electron.autoUpdater;
  const quitAndInstall = updater.quitAndInstall.bind(updater);
  const checkForUpdates = updater.checkForUpdates.bind(updater);
  let deferred = false;
  let installing = false;
  let checking;

  updater.prependListener('update-downloaded', () => {
    // MacUpdater reads this flag immediately after emitting the event, once
    // the local ZIP is ready but before Squirrel asks for administrator access.
    updater.autoInstallOnAppQuit = false;
    deferred = true;
  });
  // Another completed download would replace the local URL Squirrel is using.
  updater.checkForUpdates = (...args) => {
    if (installing) return Promise.resolve(null);
    const result = checkForUpdates(...args);
    const download = result.then(check => check?.downloadPromise).catch(() => {});
    const finished = Promise.all([checking, download]);
    checking = finished;
    finished.then(() => { if (checking === finished) checking = null; });
    return result;
  };
  updater.quitAndInstall = (...args) => {
    if (installing) return;
    if (!deferred) return quitAndInstall(...args);
    installing = true;
    const cancel = () => {
      installing = false;
      native.off('update-downloaded', ready);
      native.off('update-not-available', cancel);
      native.off('error', cancel);
    };
    const ready = () => {
      native.off('update-not-available', cancel);
      // MacUpdater's own listener has now recorded the native download.
      // Keep its install/relaunch behavior and let an error release this attempt.
      try { quitAndInstall(...args); } catch (error) { cancel(); updater.emit('error', error); }
    };
    const begin = () => {
      native.once('error', cancel);
      native.once('update-not-available', cancel);
      native.once('update-downloaded', ready);
      try { native.checkForUpdates(); } catch (error) { cancel(); updater.emit('error', error); }
    };
    if (checking) return checking.then(begin);
    begin();
  };
  updater[key] = true;
}
