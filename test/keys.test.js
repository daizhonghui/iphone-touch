'use strict';

// 快捷键映射（纯函数）—— 在 macOS 上也能跑
const test = require('node:test');
const assert = require('node:assert/strict');
const keys = require('../server/win32/keys');

test('cmd 映射到 Win 键，修饰键按固定顺序排列', () => {
  const parsed = keys.parseCombo('shift+cmd+z');
  assert.ok(parsed);
  assert.equal(parsed.translated, 'shift+cmd+z');
  // ctrl → shift → alt → win 的固定顺序：shift 在 win 之前
  assert.deepEqual(parsed.keys.map((key) => key.vk), [keys.VK.SHIFT, keys.VK.LWIN, 0x5a]);
});

test('macOS 快捷键条上的组合键在 Windows 上换成等价功能键', () => {
  const cases = {
    'cmd+tab': 'alt+tab',
    'cmd+space': 'win+s',
    'cmd+q': 'alt+f4',
    'cmd+w': 'ctrl+w',
    'cmd+z': 'ctrl+z',
  };
  for (const [input, expected] of Object.entries(cases)) {
    const parsed = keys.parseCombo(input);
    assert.ok(parsed, `${input} 应能解析`);
    assert.equal(parsed.translated, expected, `${input} → ${expected}`);
  }
});

test('快捷键条上剩下的每颗键在 Windows 上都能解析出主键', () => {
  const bar = ['return', 'escape', 'cmd+w', 'cmd+z', 'left', 'up', 'down', 'right',
    'volumedown', 'volumeup', 'mute', 'playpause', 'prevtrack', 'nexttrack', 'screenshot', 'lock'];
  for (const combo of bar) {
    const parsed = keys.parseCombo(combo);
    assert.ok(parsed, `${combo} 应能解析`);
    assert.equal(parsed.keys[parsed.keys.length - 1].modifier, false, `${combo} 的末位应是主键`);
  }
});

test('常用按键映射正确', () => {
  const expectations = {
    return: 0x0d,
    enter: 0x0d,
    escape: 0x1b,
    tab: 0x09,
    space: 0x20,
    delete: 0x08, // macOS 的 delete = 退格
    backspace: 0x08,
    forwarddelete: 0x2e,
    left: 0x25,
    up: 0x26,
    right: 0x27,
    down: 0x28,
    f1: 0x70,
    f12: 0x7b,
    a: 0x41,
    z: 0x5a,
    '0': 0x30,
    '9': 0x39,
  };
  for (const [name, vk] of Object.entries(expectations)) {
    assert.equal(keys.keyToVk(name), vk, `${name} 应该是 0x${vk.toString(16)}`);
  }
});

test('方向键与编辑键带扩展键标记', () => {
  const parsed = keys.parseCombo('left');
  assert.equal(parsed.keys[0].extended, true);
  const tab = keys.parseCombo('cmd+tab');
  assert.equal(tab.keys[tab.keys.length - 1].extended, false);
});

test('无法识别的组合键返回 null', () => {
  assert.equal(keys.parseCombo(''), null);
  assert.equal(keys.parseCombo('cmd+nonsense'), null);
  assert.equal(keys.parseCombo('hyper+a'), null);
});

test('大小写与空格不影响解析', () => {
  const parsed = keys.parseCombo('  Cmd + Shift + T ');
  assert.ok(parsed);
  assert.deepEqual(parsed.keys.map((key) => key.vk), [keys.VK.SHIFT, keys.VK.LWIN, 0x54]);
});

test('音量/静音/播放/上一首/下一首映射到多媒体虚拟键', () => {
  const expectations = {
    volumeup: 0xaf,
    volumedown: 0xae,
    mute: 0xad,
    playpause: 0xb3,
    prevtrack: 0xb1,
    nexttrack: 0xb0,
  };
  for (const [combo, vk] of Object.entries(expectations)) {
    const parsed = keys.parseCombo(combo);
    assert.ok(parsed, `${combo} 应能解析`);
    assert.equal(parsed.keys.length, 1, `${combo} 是单键`);
    assert.equal(parsed.keys[0].vk, vk);
    assert.equal(parsed.keys[0].extended, true, '多媒体键需要扩展键标记');
  }
});

test('截屏与锁屏翻译成 Windows 的等价快捷键', () => {
  const shot = keys.parseCombo('screenshot');
  assert.equal(shot.translated, 'win+shift+s');
  assert.deepEqual(shot.keys.map((key) => key.vk), [keys.VK.SHIFT, keys.VK.LWIN, 0x53]);

  const lock = keys.parseCombo('lock');
  assert.equal(lock.translated, 'win+l');
  assert.deepEqual(lock.keys.map((key) => key.vk), [keys.VK.LWIN, 0x4c]);
});

test('退格在 Windows 映射成 VK_BACK（0x08）', () => {
  const backspace = keys.parseCombo('backspace');
  assert.equal(backspace.keys.length, 1);
  assert.equal(backspace.keys[0].vk, keys.VK.BACK);
  // macOS 的 delete 也是退格，别名要指向同一个键
  assert.equal(keys.parseCombo('delete').keys[0].vk, keys.VK.BACK);
});

test('三指手势翻译成 Windows 的任务视图与虚拟桌面切换', () => {
  const mission = keys.parseCombo('mission-control');
  assert.equal(mission.translated, 'win+tab');
  assert.deepEqual(mission.keys.map((key) => key.vk), [keys.VK.LWIN, keys.VK.TAB]);

  const expose = keys.parseCombo('app-expose');
  assert.equal(expose.translated, 'win+tab');

  const left = keys.parseCombo('space-left');
  assert.equal(left.translated, 'win+ctrl+left');
  // ctrl 在 win 之前按下，方向键需要扩展键标记
  assert.deepEqual(left.keys.map((key) => key.vk), [keys.VK.CONTROL, keys.VK.LWIN, keys.VK.LEFT]);
  assert.equal(left.keys[left.keys.length - 1].extended, true);

  const right = keys.parseCombo('space-right');
  assert.equal(right.translated, 'win+ctrl+right');
  assert.deepEqual(right.keys.map((key) => key.vk), [keys.VK.CONTROL, keys.VK.LWIN, keys.VK.RIGHT]);
});
