import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { localizeCliReleaseNoteLine } from './cli-release-notes.mjs';
import { localizeCliDiagnostic, localizeCliNativeHelp } from './cli-native-help.mjs';

// Plain-text /changelog prints Markdown. JSON and streamed prompts keep the
// native path, including when slash command expansion is disabled.
function isChangelogPrint(args, valueFlags) {
  let prompt, output = 'text', input = 'text', slashDisabled = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('-') || arg === '--') return false;
    const equal = arg.indexOf('=');
    const flag = equal < 0 ? arg : arg.slice(0,equal);
    const inline = equal < 0 ? undefined : arg.slice(equal + 1);
    if (flag === '--disable-slash-commands') slashDisabled = !['0','f','F','false','False','FALSE'].includes(inline);
    if (['-p','--print','--prompt','--output-format','--input-format'].includes(flag)) {
      const value = inline ?? args[++index];
      if (flag === '--output-format') output = value;
      else if (flag === '--input-format') input = value;
      else prompt = value;
    } else if (inline === undefined && valueFlags.has(flag)) {
      index++;
    }
  }
  return !slashDisabled && input === 'text' && output === 'text' && prompt === '/changelog';
}

const outputFormatFlag = /^--?output-format(?:=([\s\S]*))?$/;
const jsonFlag = /^--?json(?:=([\s\S]*))?$/;

function usageMachineOutput(args, index, format) {
  let json = false;
  for (; index < args.length && args[index].startsWith('-') && args[index] !== '--'; index++) {
    const output = outputFormatFlag.exec(args[index]);
    if (output) {
      format = output[1] ?? args[++index];
      continue;
    }
    const shorthand = jsonFlag.exec(args[index]);
    if (shorthand) json = shorthand[1] === undefined || /^(?:1|t|T|true|TRUE|True)$/.test(shorthand[1]);
  }
  // --json is shorthand for JSON when no explicit format was selected.
  return format === 'json' || (json ? !format : format === 'stream-json');
}

// Native commands with structured output keep the official executable and both streams.
export function cliOutputCommand(args, valueFlags = new Set()) {
  if (isChangelogPrint(args, valueFlags)) return {command:'changelog', action:'markdown'};
  let index = 0;
  let format;
  while (index < args.length && args[index].startsWith('-')) {
    if (args[index] === '--' || /^(?:-p|--print|--prompt|-i|--prompt-interactive)(?:=|$)/.test(args[index])) return null;
    const output = outputFormatFlag.exec(args[index]);
    if (output) format = output[1] ?? args[++index];
    else if (valueFlags.has(args[index])) index++;
    index++;
  }
  const [name, action] = args.slice(index, index + 2);
  const command = name === 'agent' ? 'agents' : name;
  if (command === 'usage') return {command, machineOutput:usageMachineOutput(args, index + 1, format)};
  if (command === 'plugin' || command === 'plugins') {
    if (['list', 'validate'].includes(action) && args.slice(index + 2).some(arg => arg === '--json' || arg === '-json')) {
      return {command:'plugin', action, machineOutput:true};
    }
    return {command:'plugin', action};
  }
  if (command === 'remote-control' && action === 'serve') return null;
  return ['acp', 'mic-serve', 'conversations', 'mcp', 'remote-control', 'models', 'agents', 'changelog', 'update', 'install']
    .includes(command) ? {command, action} : null;
}

function messageLookup(dictionary, group) {
  const prefix = 'cli-command:' + group + ':';
  const exact = new Map(), templates = [];
  for (const [key, text] of Object.entries(dictionary.strings ?? dictionary)) {
    if (!key.startsWith(prefix) || typeof text !== 'string') continue;
    const source = key.slice(prefix.length);
    const pieces = source.split(/\{\d+\}/);
    if (pieces.length === 1) exact.set(source, text);
    else {
      const pattern = pieces.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.*?)');
      templates.push({ specificity:pieces.join('').length, pattern:new RegExp('^' + pattern + '$', 'u'), text });
    }
  }
  // Try more specific formats before a nested value can absorb their suffix.
  templates.sort((a, b) => b.specificity - a.specificity);
  return source => {
    if (exact.has(source)) return exact.get(source);
    for (const { pattern, text } of templates) {
      const match = pattern.exec(source);
      if (match) return text.replace(/\{(\d+)\}/g, (slot, index) => match[index] ?? slot);
    }
    return source;
  };
}

function translateMcpTable(header, line) {
  // Go's tabwriter pads by rune count. Read status at the positions established
  // by the header, so a command or server name containing 'enabled' stays intact.
  const chars = Array.from(line);
  const status = chars.slice(header.status, header.command).join('').trimEnd();
  if (status !== 'enabled' && status !== 'disabled') return line;
  const state = status === 'enabled' ? '已启用' : '已停用';
  return chars.slice(0, header.status).join('') + state + ' '.repeat(Math.max(1, header.command - header.status - 6)) +
    chars.slice(header.command).join('');
}

function conversationColumn(value, width) {
  const count = value.replace(/\p{Script=Han}/gu, '  ').length;
  return value + ' '.repeat(Math.max(1, width - count));
}

const componentNames = {skill:'技能', agent:'智能体', rule:'规则', hook:'钩子', 'MCP server':'MCP 服务器', mcpServer:'MCP 服务器', sidecar:'Sidecar'};

export function commandLineTranslator(command, action, dictionary) {
  const lookup = messageLookup(dictionary, command), common = messageLookup(dictionary, 'common');
  const strings = dictionary.strings ?? dictionary;
  const finding = command === 'plugin' && action === 'validate' ? messageLookup(dictionary, 'plugin-finding') : null;
  let table;
  return (line, stderr) => {
    if (!stderr && command === 'changelog') return localizeCliReleaseNoteLine(line, {markdown:action === 'markdown'});
    if (stderr && line.startsWith('Error: ')) {
      const reason = line.slice(7);
      const translated = common(lookup(reason));
      return translated === reason
        ? localizeCliDiagnostic(line, dictionary) ?? '错误：' + reason
        : '错误：' + translated;
    }
    if (!stderr && command === 'usage') {
      const columns = line.split('\t');
      if (columns.length !== 4) return line;
      const [group, period, remaining, reset] = columns;
      return [strings['cli-usage:' + group] ?? group, strings['cli-usage:' + period] ?? period, remaining, reset].join('\t');
    }
    if (!stderr && command === 'mcp' && action === 'list') {
      if (/^NAME +TYPE +STATUS +COMMAND\/URL$/.test(line)) {
        table = { status:line.indexOf('STATUS'), command:line.indexOf('COMMAND/URL') };
        return line.replace('NAME', '名称').replace('TYPE', '类型').replace('STATUS', '状态  ').replace('COMMAND/URL', '命令/URL');
      }
      if (table) return translateMcpTable(table, line);
    }
    if (!stderr && command === 'conversations') {
      if (/^ *ID +SIZE +MODIFIED +(?:(?:STATUS|ROLE) +)?TITLE$/.test(line)) {
        const state = line.search(/STATUS|ROLE/);
        table = state < 0 ? null : {state, title:line.lastIndexOf('TITLE')};
        return line.replace(/(?:SIZE|MODIFIED|STATUS|ROLE|TITLE)( +|$)/g, (column, space) => {
          const key = 'column:' + column.trimEnd();
          const text = lookup(key);
          return text === key ? column : space ? conversationColumn(text, column.length) : text;
        });
      }
      if (!line) table = null;
      if (table) {
        const chars = Array.from(line);
        const key = 'state:' + chars.slice(table.state, table.title).join('').trimEnd();
        const text = lookup(key);
        if (text !== key) return chars.slice(0, table.state).join('') +
          conversationColumn(text, table.title - table.state) + chars.slice(table.title).join('');
      }
    }
    if (command === 'update' && !stderr) {
      const status = /^(\S+ )(.+)$/.exec(line);
      if (status && !/\w/.test(status[1])) return status[1] + lookup(status[2]);
    }
    if (finding && !stderr) {
      const issue = /^( +[✗⚠·] .+?: )(.+)$/.exec(line);
      if (issue) return issue[1] + finding(issue[2]);
    }
    if (!stderr && command === 'plugin' && action === 'list') {
      if (line.startsWith('    Components: ')) {
        const counts = line.slice(16).split(', ').map(item => {
          const match = /^(\d+) (skill|agent|rule|hook|MCP server|sidecar)s?$/.exec(item);
          return match ? componentNames[match[2]] + ' ' + match[1] : item;
        });
        return lookup('    Components: ' + counts.join('、'));
      }
      const row = /^(- .+) \((enabled|disabled)(, .*)?\)$/.exec(line);
      if (row) return row[1] + '（' + (row[2] === 'enabled' ? '已启用' : '已停用') + (row[3] ?? '') + '）';
    }
    if (!stderr && command === 'plugin' && ['install', 'import'].includes(action)) {
      const component = /^( +✔ )(skills|agents|rules|hooks|MCP servers|mcpServers|sidecars) +: (\d+) installed(.*)$/.exec(line);
      if (component) return component[1] + componentNames[component[2].slice(0,-1)] + '：已安装 ' + component[3] + component[4];
    }
    return common(lookup(line));
  };
}

async function forwardOutput(input, output, translate, stderr, dictionary, showConfirmation = false) {
  input.setEncoding('utf8');
  await pipeline(input, async function* (source) {
    let pending = '', help = '';
    for await (const chunk of source) {
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end).replace(/\r$/, '');
        pending = pending.slice(end + 1);
        if (stderr && (help || /^Usage(?: of |: )/.test(line))) help += line + '\n';
        else yield translate(line, stderr) + '\n';
      }
      // agy writes its confirmation without a newline, then waits on stdin.
      if (showConfirmation && pending.endsWith(' [y/N]: ')) {
        yield translate(pending, stderr);
        pending = '';
      }
    }
    const tail = pending.replace(/\r$/, '');
    if (help) yield localizeCliNativeHelp(help + tail, dictionary, translate);
    else if (tail) yield translate(tail, stderr);
  }, output, {end:false});
}

export async function runCliOutputCommand(binaryPath, args, {command, action, machineOutput}, dictionary) {
  // Keep ACP JSON-RPC and identifier lists native. The microphone service
  // writes its human-readable status to stderr and streams audio separately.
  const diagnosticsOnly = ['acp', 'mic-serve', 'agents', 'models'].includes(command);
  const confirms = command === 'conversations' && ['clean', 'compact'].includes(action);
  const env = ['acp','install','update','remote-control','mic-serve'].includes(command) ? process.env : {...process.env, AGY_CLI_DISABLE_AUTO_UPDATE:'true'};
  // Conversation confirmation checks terminal availability on stdin.
  const stdio = machineOutput ? 'inherit' : ['inherit', diagnosticsOnly ? 'inherit' : 'pipe', 'pipe'];
  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath);
  const child = spawn(binaryPath, args, {env, stdio, ...(useShell ? {shell:true} : {})});
  const term = () => child.kill('SIGTERM'), hup = () => child.kill('SIGHUP');
  process.on('SIGTERM', term);
  if (process.platform !== 'win32') process.on('SIGHUP', hup);
  try {
    const exit = new Promise((resolve,reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
    });
    if (machineOutput) return await exit;
    const translate = commandLineTranslator(command, action, dictionary);
    const [code] = await Promise.all([exit,
      child.stdout && forwardOutput(child.stdout, process.stdout, translate, false, dictionary, confirms),
      forwardOutput(child.stderr, process.stderr, translate, true, dictionary)]);
    return code;
  } catch (error) {
    if (error.code !== 'EPIPE') throw error;
    child.kill('SIGPIPE');
    return 141;
  } finally {
    process.off('SIGTERM', term);
    if (process.platform !== 'win32') process.off('SIGHUP', hup);
  }
}
