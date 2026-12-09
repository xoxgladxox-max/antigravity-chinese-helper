// This function is serialized into the helper-owned Electron main process.
export function installDesktopNativeMenus({app, Menu}, translate) {
  const prototype = Menu?.prototype;
  const original = prototype?._getLabelForCommandId;
  const originalPopup = prototype?.popup;
  if (typeof original !== 'function') return { refresh() {}, restore() {} };

  const menus = new WeakMap();
  function remember(menu, scope) {
    if (!menu || menus.has(menu)) return;
    menus.set(menu, scope);
    for (const item of menu.items ?? []) remember(item.submenu, scope);
  }
  function menuScope(menu) {
    const known = menus.get(menu);
    if (known) return known;
    let scope;
    if (menu === Menu.getApplicationMenu()) scope = 'application';
    else if (app.isReady() && menu === app.dock?.getMenu()) scope = 'dock';
    else if (menu.items?.some(item => item.id === 'running-agents')) scope = 'tray';
    if (scope) remember(menu, scope);
    return scope;
  }

  function copy(key) {
    return translate('desktop-native:menu:' + key);
  }
  function labelForCommand(id) {
    const label = original.call(this, id);
    const scope = menuScope(this);
    if (!scope || !label) return label;
    if (scope === 'context') {
      const item = this.commandsMap?.[id];
      if (item?.type === 'checkbox' && typeof item.id === 'string' && item.id.startsWith('group-')) return label;
      return copy(label) ?? translate(label) ?? label;
    }
    if (scope === 'tray') {
      const item = this.commandsMap?.[id];
      if (item?.id === 'running-agents') {
        const count = /^(\d+) agents? running$/.exec(label)?.[1];
        if (count !== undefined) return copy('{count} agents running')?.replace('{count}', () => count) ?? label;
      }
      // Computer-use row labels are agent/app names followed by a native
      // status. Keep the names verbatim and localize just the status.
      if (item?.enabled === false || item?.submenu) {
        const marker = label.lastIndexOf(' · ');
        if (marker >= 0) {
          const status = copy('computer-status:' + label.slice(marker + 3));
          return status ? label.slice(0, marker + 3) + status : label;
        }
      }
    }
    const applicationName = app.getName();
    for (const prefix of ['About', 'Hide', 'Quit', 'Open']) {
      if (label === `${prefix} ${applicationName}`) {
        return copy(prefix + ' {app}')?.replace('{app}', () => applicationName) ?? label;
      }
    }
    // Electron asks for the title at render time. MenuItem.label remains the
    // official value, including the updater's label-to-action lookup.
    return copy(label) ?? label;
  }
  function popupMenu(...args) {
    remember(this, 'context');
    return originalPopup.apply(this, args);
  }
  prototype._getLabelForCommandId = labelForCommand;
  if (typeof originalPopup === 'function') prototype.popup = popupMenu;

  function refresh() {
    if (!app.isReady()) return;
    const appMenu = Menu.getApplicationMenu();
    const dockMenu = app.dock?.getMenu();
    if (appMenu) {
      remember(appMenu, 'application');
      Menu.setApplicationMenu(appMenu);
    }
    if (dockMenu) {
      remember(dockMenu, 'dock');
      app.dock.setMenu(dockMenu);
    }
  }
  return {
    refresh,
    restore() {
      if (prototype._getLabelForCommandId === labelForCommand) prototype._getLabelForCommandId = original;
      if (typeof originalPopup === 'function' && prototype.popup === popupMenu) prototype.popup = originalPopup;
      refresh();
    },
  };
}
