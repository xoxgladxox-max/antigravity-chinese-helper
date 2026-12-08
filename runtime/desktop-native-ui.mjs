// This entry point and its installers run in the helper-owned Electron main process.
export function installDesktopNativeUi(electron, dictionary, installMenus, installDialogs) {
  const translate = key => Object.hasOwn(dictionary, key) && typeof dictionary[key] === 'string' ? dictionary[key] : undefined;
  const menus = installMenus(electron, translate);
  let restoreDialogs;
  try { restoreDialogs = installDialogs(electron.dialog, translate); }
  catch (error) { menus.restore(); throw error; }
  let active = true;
  // The inspector can install before app.ready, or reconnect to an already
  // running app. Reuse its current menus when they're ready to be drawn.
  electron.app.whenReady().then(() => { if (active) menus.refresh(); })
    .catch(error => console.warn('[Desktop] 无法刷新原生菜单', error.message));
  return {
    refresh(next) {
      dictionary = next;
      menus.refresh();
    },
    uninstall() {
      active = false;
      try { restoreDialogs(); }
      finally { menus.restore(); }
    },
  };
}
