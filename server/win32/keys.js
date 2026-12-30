'use strict';

// 快捷键映射：手机端发的是 macOS 写法的组合键（页面不改），
// 这里翻译成 Windows 虚拟键（VK）。纯函数，不碰任何系统 API，方便跨平台测试。

const VK = {
  BACK: 0x08,
  TAB: 0x09,
  RETURN: 0x0d,
  SHIFT: 0x10,
  CONTROL: 0x11,
  MENU: 0x12,
  PAUSE: 0x13,
  CAPITAL: 0x14,
  ESCAPE: 0x1b,
  SPACE: 0x20,
  PRIOR: 0x21,
  NEXT: 0x22,
  END: 0x23,
  HOME: 0x24,
  LEFT: 0x25,
  UP: 0x26,
  RIGHT: 0x27,
  DOWN: 0x28,
  SNAPSHOT: 0x2c,
  INSERT: 0x2d,
  DELETE: 0x2e,
  LWIN: 0x5b,
  RWIN: 0x5c,
  APPS: 0x5d,
  LSHIFT: 0xa0,
  RSHIFT: 0xa1,
  LCONTROL: 0xa2,
  RCONTROL: 0xa3,
  LMENU: 0xa4,
  RMENU: 0xa5,
  OEM_1: 0xba, // ;
  OEM_PLUS: 0xbb, // =
  OEM_COMMA: 0xbc, // ,
  OEM_MINUS: 0xbd, // -
  OEM_PERIOD: 0xbe, // .
  OEM_2: 0xbf, // /
  OEM_3: 0xc0, // `
  OEM_4: 0xdb, // [
  OEM_5: 0xdc, // \
  OEM_6: 0xdd, // ]
  OEM_7: 0xde, // '
  VOLUME_MUTE: 0xad,
  VOLUME_DOWN: 0xae,
  VOLUME_UP: 0xaf,
  MEDIA_NEXT_TRACK: 0xb0,
  MEDIA_PREV_TRACK: 0xb1,
  MEDIA_PLAY_PAUSE: 0xb3,
};

// 修饰键统一用「通用」虚拟键（VK_SHIFT/VK_CONTROL/VK_MENU），
// 兼容性比 VK_LSHIFT 这类区分左右的值更好；Win 键没有通用值，只能用 VK_LWIN。
const MODIFIERS = {
  cmd: VK.LWIN,
  command: VK.LWIN,
  meta: VK.LWIN,
  win: VK.LWIN,
  super: VK.LWIN,
  ctrl: VK.CONTROL,
  control: VK.CONTROL,
  alt: VK.MENU,
  option: VK.MENU,
  opt: VK.MENU,
  shift: VK.SHIFT,
};

// 修饰键按下的先后顺序（同时按多个时，顺序影响少量应用的识别，按这个固定顺序发）
const MODIFIER_ORDER = ['ctrl', 'shift', 'alt', 'win'];

const NAMED_KEYS = {
  return: VK.RETURN,
  enter: VK.RETURN,
  tab: VK.TAB,
  space: VK.SPACE,
  delete: VK.BACK, // macOS 的 delete 是退格
  backspace: VK.BACK,
  forwarddelete: VK.DELETE,
  backwards: VK.BACK,
  escape: VK.ESCAPE,
  esc: VK.ESCAPE,
  left: VK.LEFT,
  up: VK.UP,
  right: VK.RIGHT,
  down: VK.DOWN,
  home: VK.HOME,
  end: VK.END,
  pageup: VK.PRIOR,
  pagedown: VK.NEXT,
  insert: VK.INSERT,
  capslock: VK.CAPITAL,
  pause: VK.PAUSE,
  printscreen: VK.SNAPSHOT,
  minus: VK.OEM_MINUS,
  equal: VK.OEM_PLUS,
  equals: VK.OEM_PLUS,
  comma: VK.OEM_COMMA,
  period: VK.OEM_PERIOD,
  slash: VK.OEM_2,
  backslash: VK.OEM_5,
  semicolon: VK.OEM_1,
  quote: VK.OEM_7,
  backquote: VK.OEM_3,
  bracketleft: VK.OEM_4,
  bracketright: VK.OEM_6,
  // 手机端的语义化按钮
  volumeup: VK.VOLUME_UP,
  volumedown: VK.VOLUME_DOWN,
  mute: VK.VOLUME_MUTE,
  playpause: VK.MEDIA_PLAY_PAUSE,
  nexttrack: VK.MEDIA_NEXT_TRACK,
  prevtrack: VK.MEDIA_PREV_TRACK,
};

for (let i = 1; i <= 12; i += 1) NAMED_KEYS[`f${i}`] = 0x6f + i;

// 需要 KEYEVENTF_EXTENDEDKEY 的键：方向键/编辑键区/右 Ctrl、Alt/Win 键、多媒体键
const EXTENDED = new Set([
  VK.LEFT, VK.UP, VK.RIGHT, VK.DOWN,
  VK.PRIOR, VK.NEXT, VK.END, VK.HOME, VK.INSERT, VK.DELETE,
  VK.LWIN, VK.RWIN, VK.APPS, VK.SNAPSHOT,
  VK.VOLUME_MUTE, VK.VOLUME_DOWN, VK.VOLUME_UP,
  VK.MEDIA_NEXT_TRACK, VK.MEDIA_PREV_TRACK, VK.MEDIA_PLAY_PAUSE,
]);

/**
 * 手机端快捷键条是照 macOS 写的，Windows 上换成功能等价的组合键。
 * 页面和协议都不动，翻译只发生在被控端的这一层。
 */
const COMBO_ALIASES = {
  'cmd+tab': 'alt+tab', // 任务切换
  'cmd+space': 'win+s', // 打开搜索（对应聚焦搜索）
  'cmd+q': 'alt+f4', // 退出/关闭前台窗口
  'cmd+w': 'ctrl+w', // 关闭标签页/窗口
  'cmd+z': 'ctrl+z', // 撤销
  'cmd+backtick': 'alt+tab',
  'screenshot': 'win+shift+s', // 截图工具（对应 macOS ⇧⌘3）
  'lock': 'win+l', // 锁屏（对应 macOS ⌃⌘Q）
  // 三指手势：macOS 用「调度中心」的默认快捷键，Windows 用等价功能
  'mission-control': 'win+tab', // 任务视图（对应 Mission Control）
  'app-expose': 'win+tab', // Windows 没有 App Exposé，最接近的是任务视图
  'space-left': 'win+ctrl+left', // 虚拟桌面：向左
  'space-right': 'win+ctrl+right', // 虚拟桌面：向右
};

function charKey(name) {
  if (name.length === 1) {
    const code = name.charCodeAt(0);
    if (code >= 97 && code <= 122) return code - 32; // a-z → VK_A..VK_Z
    if (code >= 48 && code <= 57) return code; // 0-9 与 VK 同值
  }
  return null;
}

/** 单个键名 → VK；不认识的返回 null */
function keyToVk(name) {
  if (!name) return null;
  if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, name)) return NAMED_KEYS[name];
  return charKey(name);
}

/** 把 "cmd+shift+tab" 之类的写法规范化为小写、去空格、按固定顺序排列修饰键 */
function normalize(combo) {
  const parts = String(combo || '')
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';
  return parts.join('+');
}

/**
 * 解析组合键。
 * @returns {{combo:string, translated:string, keys:Array<{vk:number, extended:boolean}>}|null}
 *   combo: 规范化后的原始写法；translated: 实际发到 Windows 的写法；
 *   keys: 依次要按下的键（先修饰键，后主键），末位是主键。
 */
function parseCombo(rawCombo) {
  const source = normalize(rawCombo);
  if (!source) return null;
  const translated = COMBO_ALIASES[source] || source;

  const parts = translated.split('+').filter(Boolean);
  const main = parts.pop();
  const vk = keyToVk(main);
  if (vk == null) return null;

  const heldModifiers = [];
  for (const part of parts) {
    const modifierVk = MODIFIERS[part];
    if (modifierVk == null) return null;
    if (!heldModifiers.includes(modifierVk)) heldModifiers.push(modifierVk);
  }
  // 修饰键按固定顺序，避免 "shift+cmd" 与 "cmd+shift" 表现不一致
  heldModifiers.sort((a, b) => rankOf(a) - rankOf(b));

  return {
    combo: source,
    translated,
    keys: [
      ...heldModifiers.map((modifierVk) => ({ vk: modifierVk, extended: EXTENDED.has(modifierVk), modifier: true })),
      { vk, extended: EXTENDED.has(vk), modifier: false },
    ],
  };
}

function rankOf(vk) {
  const index = MODIFIER_ORDER.indexOf(vkName(vk));
  return index < 0 ? MODIFIER_ORDER.length : index;
}

function vkName(vk) {
  switch (vk) {
    case VK.CONTROL:
    case VK.LCONTROL:
      return 'ctrl';
    case VK.SHIFT:
    case VK.LSHIFT:
      return 'shift';
    case VK.MENU:
    case VK.LMENU:
      return 'alt';
    case VK.LWIN:
      return 'win';
    default:
      return '';
  }
}

module.exports = { VK, MODIFIERS, EXTENDED, COMBO_ALIASES, keyToVk, parseCombo, normalize };
