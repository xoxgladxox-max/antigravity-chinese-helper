// This function also runs in the helper-managed Electron main process.
export function installDesktopNativeDialogs(dialog, translate) {
  const restore = [];
  const translated = source => {
    const key = 'desktop-native:' + source;
    const value = translate(key);
    return typeof value === 'string' && value !== key ? value : undefined;
  };
  const fixed = source => typeof source === 'string' ? translated(source) ?? source : source;
  function formatted(source, pattern, template) {
    const match = typeof source === 'string' && pattern.exec(source);
    return match ? translated(template)?.replace('{value}', () => match[1]) ?? source : source;
  }
  function update(options, fields) {
    return Object.keys(fields).some(key => fields[key] !== options[key])
      ? { ...options, ...fields } : options;
  }
  function buttons(options, cancelOnly = false) {
    const original = options.buttons;
    if (!Array.isArray(original)) return original;
    if (cancelOnly && (options.cancelId !== original.length - 1 || original[options.cancelId] !== 'Cancel')) return original;
    // Without cancelId, Electron finds the Cancel or No button by its text.
    const implicitCancel = options.cancelId == null && original.length > 1
      ? original.findIndex(label => typeof label === 'string' && /^(?:cancel|no)$/i.test(label)) : -1;
    const labels = original.map((label, index) => index !== implicitCancel && (!cancelOnly || index === options.cancelId)
      ? fixed(label) : label);
    return labels.some((label, index) => label !== original[index]) ? labels : original;
  }

  function openOptions(options) {
    const { title, properties } = options;
    if (!Array.isArray(properties)) return options;
    const directoryPicker = ['Open workspace', 'Open workspaces', 'Select Download Folder'].includes(title) &&
      properties.includes('openDirectory');
    const configPicker = title === 'Choose an SSH config file' && properties.includes('openFile');
    return directoryPicker || configPicker ? update(options, {title:fixed(title)}) : options;
  }

  const sshPrompts = [
    [/^Trust (.+)\?$/s, 'Trust {value}?'],
    [/^Connect to (.+) anyway\?$/s, 'Connect to {value} anyway?'],
    [/^Add (.+) to ssh-agent\?$/s, 'Add {value} to ssh-agent?'],
    [/^Question from (.+)$/s, 'Question from {value}'],
  ];
  function translateOne(value, patterns) {
    for (const [pattern, key] of patterns) {
      const text = formatted(value, pattern, key);
      if (text !== value) return text;
    }
    return fixed(value);
  }
  function connectionDetail(detail) {
    // The native formatter puts supplied certificate data after the summary
    // and its blank-line separator. Only translate the generated preamble.
    const lines = detail.split('\n');
    const separator = lines.indexOf('');
    if (separator < 0) return lines.map(fixed).join('\n');
    const end = separator + 2; // Include the generated certificate heading.
    return [...lines.slice(0, end).map(fixed), ...lines.slice(end)].join('\n');
  }
  function messageOptions(options) {
    const { title, type, message, detail } = options;
    switch (title) {
      case 'Confirm Quit':
        if (type !== 'question' || message !== 'Are you sure you want to quit?') break;
        return update(options, {title:fixed(title), message:fixed(message), detail:fixed(detail), buttons:buttons(options)});
      case 'Check for Updates':
        if (type !== 'info' || message !== 'No updates available') break;
        return update(options, {title:fixed(title), message:fixed(message), buttons:buttons(options)});
      case 'Choose a Passkey':
        if (type !== 'question' || detail !== 'Select a passkey account to continue:') break;
        return update(options, {title:fixed(title), detail:fixed(detail), buttons:buttons(options, true),
          message:message === 'Sign in to this site' ? fixed(message) : formatted(message, /^Sign in to (.+)$/s, 'Sign in to {value}')});
      case 'Connect a device': {
        if (type !== 'question' || !['Select a device:', 'No compatible devices found.'].includes(detail)) break;
        const kinds = ['HID device', 'USB device', 'serial port'].map(kind =>
          [new RegExp('^(.+) wants to connect to a '+kind+'$', 's'), '{value} wants to connect to a '+kind]);
        return update(options, {title:fixed(title), message:translateOne(message, kinds), detail:fixed(detail), buttons:buttons(options, true)});
      }
      case 'Connection info':
        if (!['info', 'warning'].includes(type) || typeof detail !== 'string') break;
        return update(options, {title:fixed(title), message:message === 'This page' ? fixed(message) : message, buttons:buttons(options),
          detail:connectionDetail(detail)});
      case 'Stop SSH server': {
        if (!['warning', 'info'].includes(type)) break;
        const patterns = [
          [/^Stop the Antigravity server on (.+)\?$/s, 'Stop the Antigravity server on {value}?'],
          [/^Not connected to (.+)$/s, 'Not connected to {value}'],
        ];
        return update(options, {title:fixed(title), message:translateOne(message, patterns), detail:fixed(detail), buttons:buttons(options)});
      }
      case 'Choose another SSH config file': {
        if (type !== 'warning') break;
        const patterns = [
          [/^(.+) isn't an SSH config file$/s, "{value} isn't an SSH config file"],
          [/^(.+) is saved in a way ssh can't read$/s, "{value} is saved in a way ssh can't read"],
          [/^(.+) can't be the SSH config file$/s, "{value} can't be the SSH config file"],
        ];
        return update(options, {title:fixed(title), message:translateOne(message, patterns), detail:fixed(detail), buttons:buttons(options)});
      }
      case 'Sign-in failed':
      case 'Could not stop the SSH server': {
        if (type !== 'error' || typeof detail !== 'string') break;
        const diagnostics = /^Error code: ([^\n]+)\nLogs: (.+)$/s.exec(detail);
        const template = diagnostics && translated('Error code: {code}\nLogs: {path}');
        return update(options, {title:fixed(title), detail:template
          ? template.replace(/\{(code|path)\}/g, (_, name) => diagnostics[name === 'code' ? 1 : 2])
          : detail});
      }
      default:
        if (typeof title === 'string' && title.startsWith('SSH: ') && Array.isArray(options.buttons) &&
            ((type === 'question' && options.buttons.join('\n') === 'Yes\nNo') ||
              (type === 'info' && options.buttons.join('\n') === 'Cancel'))) {
          // The detail is the raw OpenSSH or host text. Only localize the
          // generated heading and buttons, keeping the default and cancel IDs.
          return update(options, {title:formatted(title, /^SSH: (.+)$/s, 'SSH: {value}'),
            message:translateOne(message, sshPrompts), buttons:buttons(options)});
        }
    }
    return options;
  }

  function wrap(name, project) {
    const descriptor = Object.getOwnPropertyDescriptor(dialog, name);
    if (!descriptor?.writable || typeof descriptor.value !== 'function') return;
    const original = descriptor.value;
    const wrapper = function (...args) {
      return Reflect.apply(original, this, project(args));
    };
    dialog[name] = wrapper;
    restore.push(() => {
      if (dialog[name] === wrapper) dialog[name] = original;
    });
  }
  function projectLast(args, project) {
    const last = args.length - 1;
    const options = args[last];
    if (options && typeof options === 'object' && !Array.isArray(options)) args[last] = project(options);
    return args;
  }
  wrap('showMessageBox', args => projectLast(args, messageOptions));
  wrap('showOpenDialog', args => projectLast(args, openOptions));
  wrap('showErrorBox', args => {
    const [title, message] = args;
    if (title === 'Binary not found' && typeof message === 'string') {
      args[0] = fixed(title);
      args[1] = formatted(message, /^language_server binary not found at:\n(.+)\n\nPlease build set a valid location\.$/s,
        'language_server binary not found at:\n{value}\n\nPlease build set a valid location.');
    } else if (title === 'Startup failed') {
      args[0] = fixed(title);
    }
    return args;
  });
  return () => { for (const undo of restore) undo(); };
}
