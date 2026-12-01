import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { cliOutputCommand, commandLineTranslator } from '../runtime/cli-command-output.mjs';
import { localizeCliNativeHelp } from '../runtime/cli-native-help.mjs';

const dictionary = JSON.parse(readFileSync(new URL('../runtime/translations.json', import.meta.url)));
test('administrative output keeps JSON, prompts, endpoints and commands intact', () => {
  for (const args of [['plugins','validate','--json'], ['plugin','list','--json'], ['plugin','validate','-json'], ['plugins','list','-json']]) {
    assert.deepEqual(cliOutputCommand(args), {command:'plugin', action:args[1], machineOutput:true});
  }
  for (const args of [['acp'], ['-p','mcp'],
    ['remote-control','serve'], ['--print','plugin list']]) assert.equal(cliOutputCommand(args), null);
  assert.deepEqual(cliOutputCommand(['--model', 'dummy', 'mcp', 'list'], new Set(['--model'])), {command:'mcp', action:'list'});
  assert.deepEqual(cliOutputCommand(['agent']), {command:'agents', action:undefined});
  assert.deepEqual(cliOutputCommand(['remote-control','typo']), {command:'remote-control', action:'typo'});
  const mcp = commandLineTranslator('mcp', 'list', dictionary);
  const header = 'NAME        TYPE   STATUS    COMMAND/URL';
  assert.match(mcp(header, false), /名称.*类型.*状态.*命令\/URL/);
  assert.equal(mcp('my enabled  stdio  disabled  echo enabled disabled', false), 'my enabled  stdio  已停用    echo enabled disabled');
  const plugin = commandLineTranslator('plugin','list',dictionary);
  assert.equal(plugin('- My (enabled) (disabled, 1.0)', false), '- My (enabled)（已停用, 1.0）');
  assert.equal(plugin('    Source:     enabled', false), '    来源：enabled');
  const pluginImport = commandLineTranslator('plugin','import',dictionary);
  assert.equal(pluginImport('          ✔ mcpServers  : 1 installed (echo)', false), '          ✔ MCP 服务器：已安装 1 (echo)');
});
test('plugin validation renders the diagnostic and retains the exact path and invalid value', () => {
  const validate = commandLineTranslator('plugin', 'validate', dictionary);
  assert.equal(validate('  ✗ plugin.json: a b is not a directory', false), '  ✗ plugin.json: a b 不是目录');
  assert.equal(validate('Error: validation failed: 1 error, 0 warnings', true), '错误：校验失败：1 个错误，0 条警告');
  assert.equal(validate('  ✗ plugin.json: (line 2:9): invalid value for string field name: 42. The loader skips this plugin', false),
    '  ✗ plugin.json: 第 2 行第 9 列的字符串字段 name 包含无效值 42。加载器将跳过此插件');
  assert.equal(validate('  ⚠ plugin.json: logo file "missing.svg" doesn\'t exist, so the plugin shows a generic icon and the Marketplace build fails', false),
    '  ⚠ plugin.json: 找不到 logo 文件 "missing.svg"，插件将显示通用图标，市场构建也会失败');
  assert.equal(localizeCliNativeHelp('Usage: agy plugin <command>\nError: missing plugin command\n', dictionary, validate),
    '用法：agy plugin <command>\n错误：缺少插件子命令\n');
});

test('plain-text changelog print translates Markdown while structured output and prompts follow the native path', () => {
  const flags = new Set(['--model','-p','--print','--prompt','--output-format','--input-format']);
  for (const args of [['-p','/changelog'], ['--print=/changelog','--output-format=text'],
    ['--model','example','--prompt','/changelog']]) {
    assert.deepEqual(cliOutputCommand(args,flags), {command:'changelog',action:'markdown'});
  }
  for (const args of [['-p','/changelog','--output-format','json'],
    ['-p','/changelog','--input-format','stream-json'], ['-p','/changelog','--disable-slash-commands'],
    ['-p','/changelog details']]) {
    assert.equal(cliOutputCommand(args,flags), null);
  }
  const translate = commandLineTranslator('changelog','markdown',dictionary);
  assert.equal(translate('# Antigravity CLI Changelog',false), '# Antigravity CLI 更新说明');
  const notes = JSON.parse(readFileSync(new URL('../runtime/cli-release-notes.zh-CN.json',import.meta.url)));
  const [original,translated] = Object.entries(notes)[0];
  assert.equal(translate('- ' + original,false), '- ' + translated);
});

test('conversation output keeps IDs and titles and localizes the table and diagnostics', () => {
  assert.deepEqual(cliOutputCommand(['conversations','list']), {command:'conversations', action:'list'});
  const translate = commandLineTranslator('conversations','list',dictionary);
  assert.equal(translate('ID                                    SIZE    MODIFIED          STATUS  TITLE',false),
    'ID                                    大小    修改时间          状态    标题');
  assert.equal(translate('00000000-0000-4000-8000-000000000000  8.0 KB  1970-01-01 08:01  idle    idle',false),
    '00000000-0000-4000-8000-000000000000  8.0 KB  1970-01-01 08:01  空闲    idle');
  assert.equal(translate('Error: invalid --sort "bo gus" (want size or age)',true),
    '错误：--sort 的值 "bo gus" 无效，可选 size 或 age');
});

test('conversation confirmation is displayed before the command reads an answer', {timeout:5000}, async (t) => {
  const runner = new URL('../runtime/cli-command-output.mjs',import.meta.url);
  const command = `process.stdout.write('Proceed to delete 2 conversation(s)? ');
    setImmediate(() => process.stdout.write('[y/N]: '));
    process.stdin.on('data', input => process.exit(input.toString() === 'n\\n' ? 3 : 4));`;
  const program = `import {runCliOutputCommand} from ${JSON.stringify(runner.href)};
    const dictionary = JSON.parse(process.argv[1]);
    process.exitCode = await runCliOutputCommand(process.execPath, ['-e', process.argv[2]],
      {command:'conversations',action:'clean'}, dictionary);`;
  const prompt = 'Proceed to delete 2 conversation(s)? [y/N]: ';
  const strings = {['cli-command:conversations:' + prompt]: '确认删除 2 个对话？[y/N]：'};
  const child = spawn(process.execPath,['--input-type=module','-e',program,'--',JSON.stringify(strings),command],{stdio:'pipe'});
  t.after(() => child.kill());
  const exited = once(child,'close');
  child.stdout.setEncoding('utf8');
  let out = '';
  for await (const chunk of child.stdout) {
    out += chunk;
    if (out.endsWith('[y/N]：')) child.stdin.end('n\n');
  }
  assert.deepEqual(await exited,[3,null]);
  assert.equal(out,'确认删除 2 个对话？[y/N]：');
});
