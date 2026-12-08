import assert from 'node:assert/strict';
import test from 'node:test';
import { installDesktopNativeDialogs } from '../runtime/desktop-native-dialogs.mjs';

const labels = {
  'Confirm Quit':'确认退出', 'Are you sure you want to quit?':'确定要退出吗？',
  'There may be agents or background tasks running.':'可能有智能体或后台任务仍在运行。',
  Cancel:'取消', Quit:'退出', 'Select Download Folder':'选择下载文件夹',
  'Choose a Passkey':'选择通行密钥', 'Sign in to {value}':'登录 {value}',
  'Select a passkey account to continue:':'选择要使用通行密钥登录的账号。',
  'SSH: {value}':'SSH：{value}', 'Trust {value}?':'信任主机 {value} 吗？', Yes:'是', No:'否',
};

function fixture() {
  const calls = [];
  const response = Promise.resolve({response:1, checkboxChecked:false});
  function original(...args) { calls.push({receiver:this,args}); return response; }
  const dialog = {showOpenDialog:original, showMessageBox:original, showErrorBox:original};
  // Exercise the same serialization boundary used by Electron's main process.
  const install = Function(`return (${installDesktopNativeDialogs.toString()})`)();
  const restore = install(dialog, key => labels[key.slice('desktop-native:'.length)]);
  return {calls, dialog, original, response, restore};
}

test('native quit and folder dialogs retain call shapes, options and response identity', () => {
  const {calls, dialog, original, response, restore} = fixture();
  const parent = {};
  const quit = Object.freeze({
    type:'question', title:'Confirm Quit', message:'Are you sure you want to quit?',
    detail:'There may be agents or background tasks running.', defaultId:1, cancelId:0,
    buttons:Object.freeze(['Cancel','Quit']),
  });
  assert.equal(dialog.showMessageBox(parent,quit),response);
  assert.deepEqual(calls.at(-1),{receiver:dialog,args:[parent,{
    ...quit,title:'确认退出',message:'确定要退出吗？',detail:'可能有智能体或后台任务仍在运行。',buttons:['取消','退出'],
  }]});

  const properties = ['openDirectory','createDirectory'];
  const folder = {title:'Select Download Folder',properties,defaultPath:'/tmp/Cancel'};
  dialog.showOpenDialog(folder);
  assert.deepEqual(calls.at(-1).args,[{...folder,title:'选择下载文件夹'}]);
  assert.equal(calls.at(-1).args[0].properties,properties);
  dialog.showMessageBox(parent,{...quit,cancelId:undefined});
  assert.deepEqual(calls.at(-1).args[1].buttons,['Cancel','退出']);

  const unrelated = {type:'warning',title:'Confirm Quit',message:'Document-specific warning',buttons:['Cancel']};
  dialog.showMessageBox(unrelated);
  assert.equal(calls.at(-1).args[0],unrelated);
  restore();
  assert.equal(dialog.showMessageBox,original);
  assert.equal(dialog.showOpenDialog,original);
});

test('passkey and SSH dialogs keep account and hostname text plus the native choice indices', () => {
  const {calls,dialog} = fixture();
  const parent = {};
  const host = 'my-{value}-$&-host';
  const passkey = {
    type:'question',title:'Choose a Passkey',message:`Sign in to ${host}`,
    detail:'Select a passkey account to continue:',buttons:['Cancel','Quit','Cancel'],defaultId:0,cancelId:2,
  };
  dialog.showMessageBox(parent,passkey);
  assert.deepEqual(calls.at(-1).args[1],{...passkey,title:'选择通行密钥',message:`登录 ${host}`,
    detail:'选择要使用通行密钥登录的账号。',buttons:['Cancel','Quit','取消']});

  const signal = new AbortController().signal;
  const ssh = {
    type:'question',title:`SSH: ${host}`,message:`Trust ${host}?`,detail:'Are you sure you want to quit?',
    buttons:['Yes','No'],defaultId:1,cancelId:1,signal,
  };
  dialog.showMessageBox(parent,ssh);
  assert.deepEqual(calls.at(-1).args[1],{...ssh,title:`SSH：${host}`,message:`信任主机 ${host} 吗？`,buttons:['是','否']});
  assert.equal(calls.at(-1).args[1].signal,signal);
});
