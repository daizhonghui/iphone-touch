'use strict';

// Windows 外壳的渲染逻辑：只负责把主进程推过来的状态画出来。
// 设备列表里的相对时间（「刚刚 / 3 分钟前」）由主进程算好，这里不重复实现。
const $ = (id) => document.getElementById(id);

const els = {
  dot: $('dot'),
  hostName: $('hostName'),
  statusText: $('statusText'),
  version: $('version'),
  qr: $('qr'),
  qrPlaceholder: $('qrPlaceholder'),
  pairUrl: $('pairUrl'),
  listenUrl: $('listenUrl'),
  deviceCount: $('deviceCount'),
  trustState: $('trustState'),
  platform: $('platform'),
  pendingCard: $('pendingCard'),
  pendingList: $('pendingList'),
  deviceList: $('deviceList'),
  pairedHint: $('pairedHint'),
  deviceEmpty: $('deviceEmpty'),
  notice: $('notice'),
  firewall: $('firewall'),
  errorBanner: $('errorBanner'),
  errorText: $('errorText'),
  log: $('log'),
  btnCopy: $('btnCopy'),
  btnOpen: $('btnOpen'),
  btnFirewall: $('btnFirewall'),
  btnRetry: $('btnRetry'),
  btnLogDir: $('btnLogDir'),
};

let lastLogLength = -1;

function text(className, value) {
  const node = document.createElement('div');
  node.className = className;
  node.textContent = value;
  return node;
}

function button(label, action, id, style) {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  if (style) node.className = style;
  node.dataset.action = action;
  node.dataset.id = id;
  return node;
}

/** 新设备请求：一台一行，两个按钮 */
function renderPending(list) {
  els.pendingCard.hidden = !list.length;
  els.pendingList.replaceChildren(...list.map((item) => {
    const row = document.createElement('li');
    row.className = 'row pending';

    const who = document.createElement('div');
    who.className = 'who';
    who.append(
      text('name', item.name),
      text('meta', `${item.ip || '未知地址'} · ${item.atLabel || '刚刚'}`),
    );

    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.append(
      button('拒绝', 'reject', item.id),
      button('允许', 'approve', item.id, 'primary'),
    );

    row.append(who, actions);
    return row;
  }));
}

/** 已配对设备：在线小绿点 + 断开/移除 */
function renderDevices(list) {
  els.pairedHint.textContent = `${list.length} 台`;
  els.deviceEmpty.hidden = list.length > 0;

  els.deviceList.replaceChildren(...list.map((item) => {
    const row = document.createElement('li');
    row.className = 'row';

    const live = document.createElement('span');
    live.className = `live ${item.connected ? 'on' : ''}`;
    live.title = item.connected ? '在线' : '离线';

    const who = document.createElement('div');
    who.className = 'who';
    who.append(
      text('name', item.name),
      text('meta', `${item.ip || '未知地址'} · ${item.connected ? '在线' : `最近活跃 ${item.seenLabel || '未知'}`}`),
    );

    const actions = document.createElement('div');
    actions.className = 'actions';
    const off = button('断开', 'disconnect', item.id);
    off.disabled = !item.connected;
    actions.append(off, button('移除', 'remove', item.id, 'danger'));

    row.append(live, who, actions);
    return row;
  }));
}

function render(state) {
  if (!state) return;

  const running = state.phase === 'running';
  const failed = state.phase === 'failed';

  els.dot.className = `dot ${failed ? 'bad' : running ? 'ok' : 'warn'}`;
  els.hostName.textContent = state.host || '正在启动服务…';
  els.statusText.textContent = failed
    ? '服务未运行'
    : running
      ? `监听中 · ${state.listeningURL || ''}`
      : '正在启动服务…';
  els.version.textContent = state.version ? `v${state.version}` : '';

  // 二维码
  if (state.qr) {
    els.qr.src = state.qr;
    els.qr.hidden = false;
    els.qrPlaceholder.hidden = true;
  } else {
    els.qr.hidden = true;
    els.qrPlaceholder.hidden = false;
    els.qrPlaceholder.textContent = failed ? '服务未运行' : '二维码生成中…';
  }

  els.pairUrl.textContent = state.pairURL || '—';
  els.listenUrl.textContent = state.listeningURL || '—';
  els.deviceCount.textContent = String(state.devices || 0);
  // Windows 没有「辅助功能授权」，只有 UIPI 会拦注入，这里显示注入层是否就绪
  els.trustState.textContent = state.trusted ? '就绪' : '受限';
  els.platform.textContent = 'Windows';

  renderPending(state.pending || []);
  renderDevices(state.paired || []);

  els.notice.hidden = !state.notice;
  els.notice.textContent = state.notice || '';

  els.btnCopy.disabled = !state.pairURL;
  els.btnOpen.disabled = !running;

  // 手机连不上时最常见的原因就是防火墙，服务运行中且还没有手机连过才提示
  els.firewall.hidden = !(running && (state.devices || 0) === 0);

  els.errorBanner.hidden = !failed;
  els.errorText.textContent = state.message || '';

  const logText = (state.log || []).join('\n');
  if (state.log && state.log.length !== lastLogLength) {
    lastLogLength = state.log.length;
    const pinned = els.log.scrollTop + els.log.clientHeight >= els.log.scrollHeight - 24;
    els.log.textContent = logText;
    if (pinned) els.log.scrollTop = els.log.scrollHeight;
  }
}

// 设备行的按钮用事件委托，避免每次重绘都重新绑一堆监听
function bindRowActions(list) {
  list.addEventListener('click', (event) => {
    const target = event.target.closest('button[data-action]');
    if (!target) return;
    const { action, id } = target.dataset;
    if (!id) return;
    if (action === 'remove' && !window.confirm('移除后这台手机必须重新扫码才能连接，确定移除？')) return;
    target.disabled = true;
    const call = window.touchpad[action];
    if (!call) return;
    // 成功时下一次轮询会把整行换掉；失败时要把按钮恢复，否则这一行会一直点不动
    Promise.resolve(call(id)).catch(() => {}).then(() => {
      if (target.isConnected) target.disabled = false;
    });
  });
}

els.btnCopy.addEventListener('click', () => window.touchpad.copyPairUrl());
els.btnOpen.addEventListener('click', () => window.touchpad.openPage());
els.btnFirewall.addEventListener('click', () => window.touchpad.openFirewall());
els.btnRetry.addEventListener('click', () => window.touchpad.restart());
els.btnLogDir.addEventListener('click', () => window.touchpad.openLogs());
bindRowActions(els.pendingList);
bindRowActions(els.deviceList);

window.touchpad.onState(render);

// 首帧：主进程可能已经推送过状态，这里主动取一次快照
Promise.resolve(window.touchpad.snapshot()).then(render).catch(() => {});
