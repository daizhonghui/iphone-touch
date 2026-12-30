'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const els = {
    dot: $('dot'),
    hostName: $('hostName'),
    statusText: $('statusText'),
    permBanner: $('permBanner'),
    btnGrant: $('btnGrant'),
    btnRetryPerm: $('btnRetryPerm'),
    btnRefresh: $('btnRefresh'),
    btnSettings: $('btnSettings'),
    sheet: $('sheet'),
    btnCloseSheet: $('btnCloseSheet'),
    cursorSpeed: $('cursorSpeed'),
    scrollSpeed: $('scrollSpeed'),
    cursorSpeedVal: $('cursorSpeedVal'),
    scrollSpeedVal: $('scrollSpeedVal'),
    btnResetSettings: $('btnResetSettings'),
    pad: $('pad'),
    padCursor: $('padCursor'),
    keys: $('keys'),
    btnKeysToggle: $('btnKeysToggle'),
    appsWrap: $('appsWrap'),
    appsBody: $('appsBody'),
    btnAppsToggle: $('btnAppsToggle'),
    apps: $('apps'),
    appsCount: $('appsCount'),
    btnText: $('btnText'),
    textSheet: $('textSheet'),
    textInput: $('textInput'),
    btnTextSend: $('btnTextSend'),
    btnTextCancel: $('btnTextCancel'),
    btnCloseText: $('btnCloseText'),
    toast: $('toast'),
  };

  const SESSION_KEY = 'phone-touchpad.session';
  const PAIR_PARAM = 't';
  const LONG_PRESS_MS = 480;
  const TAP_SLOP_PX = 7;
  // 双击：两次轻点的时间/位移窗口（系统默认双击间隔 500ms，这里略紧一点免得误触）
  const DOUBLE_TAP_MS = 300;
  const DOUBLE_TAP_SLOP_PX = 30;
  // 双指轻点出右键：两个手指要几乎同时落下、几乎不动、很快抬起
  const TWO_FINGER_TAP_MS = 320;
  const TWO_FINGER_TAP_SLOP_PX = 14;
  const TWO_FINGER_LAND_MS = 220;
  // 三指手势：三根手指要几乎同时落下，质心位移够大、主方向够明显才触发（防误触）
  const THREE_FINGER_LAND_MS = 250;
  const THREE_FINGER_MIN_PX = 55;
  const THREE_FINGER_DOMINANCE = 1.35;
  // 按住连续触发（退格）：按下先等 REPEAT_DELAY，之后每 REPEAT_INTERVAL 发一次
  const REPEAT_DELAY_MS = 420;
  const REPEAT_INTERVAL_MS = 55;

  // MARK: - WebSocket 连接

  let socket = null;
  let connection = 'idle'; // idle | connecting | connected | denied
  let sessionToken = localStorage.getItem(SESSION_KEY) || '';
  let pairToken = new URLSearchParams(location.search).get(PAIR_PARAM) || '';
  let pairFallbackUsed = false;
  let deniedReason = '';
  let trusted = true;
  let retryDelay = 600;
  let retryTimer = null;
  let pingTimer = null;

  function setStatus(kind, text, host) {
    els.dot.className = `dot ${kind}`;
    els.statusText.textContent = text;
    if (host) els.hostName.textContent = host;
  }

  function connect() {
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(retryTimer);
    connection = 'connecting';
    setStatus('warn', pairToken ? '配对中…' : '正在连接…');

    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/ws`);
    socket = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({
        t: 'hello',
        pairToken,
        sessionToken,
        device: deviceName(),
      }));
    };

    ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      handle(message);
    };

    ws.onclose = (event) => {
      if (socket === ws) socket = null;
      stopPing();
      if (connection === 'denied') return;
      if (event.code === 4002) {
        // 电脑端主动断开：不自动重连，避免刚被踢就立刻连回去
        connection = 'kicked';
        setStatus('warn', '电脑断开了连接');
        toast('电脑断开了连接，点右上角 ⟳ 重新连接');
        return;
      }
      if (event.code === 4003) {
        connection = 'denied';
        sessionToken = '';
        localStorage.removeItem(SESSION_KEY);
        setStatus('bad', '已被电脑移除');
        els.hostName.textContent = '需要重新扫码';
        toast('电脑已移除这台设备，请重新扫码配对');
        return;
      }
      if (event.code === 4001) {
        handleDenied();
        return;
      }
      connection = 'idle';
      setStatus('bad', navigator.onLine ? '已断开，正在重连…' : '网络不可用');
      // 断开时给出唯一真正要排查的外部条件；文案压短，避免把顶栏那行挤成省略号
      els.hostName.textContent = '需与电脑同一 Wi-Fi 或手机热点';
      scheduleRetry();
    };

    ws.onerror = () => {};
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryDelay = Math.min(retryDelay * 1.8, 8000);
      connect();
    }, retryDelay);
  }

  function handleDenied() {
    // 电脑端明确拒绝/移除/超时：不再自动重试，直接告诉用户下一步
    if (deniedReason === 'rejected' || deniedReason === 'pair-timeout' || deniedReason === 'removed') {
      connection = 'denied';
      sessionToken = '';
      localStorage.removeItem(SESSION_KEY);
      if (deniedReason === 'removed') {
        setStatus('bad', '已被电脑移除');
        els.hostName.textContent = '需要重新扫码';
        toast('电脑已移除这台设备，请重新扫码配对');
      } else if (deniedReason === 'rejected') {
        setStatus('bad', '配对被拒绝');
        els.hostName.textContent = '电脑拒绝了配对';
        toast('电脑拒绝了这次配对，请重新扫码再试');
      } else {
        setStatus('bad', '等待确认超时');
        els.hostName.textContent = '电脑没有确认';
        toast('电脑端没有确认这次配对，请重新扫码');
      }
      return;
    }

    // 会话 token 失效但 URL 里还带着没被用掉的配对 token：直接用它再试一次
    if (pairToken && !pairFallbackUsed) {
      pairFallbackUsed = true;
      sessionToken = '';
      localStorage.removeItem(SESSION_KEY);
      connection = 'idle';
      connect();
      return;
    }
    connection = 'denied';
    sessionToken = '';
    localStorage.removeItem(SESSION_KEY);
    setStatus('bad', '配对已失效');
    els.hostName.textContent = '需要重新扫码';
    toast('配对已失效，请重新扫描电脑上的二维码');
  }

  function handle(message) {
    switch (message.t) {
      case 'pending': {
        // 一次性 token 已提交，等用户在电脑上点「允许」
        connection = 'pending';
        setStatus('warn', '等待电脑确认…');
        els.hostName.textContent = message.host ? `${message.host} · 等待确认` : '等待电脑确认';
        toast('已发起配对，请在电脑上点「允许」');
        break;
      }

      case 'ready': {
        connection = 'connected';
        retryDelay = 600;
        deniedReason = '';
        sessionToken = message.sessionToken || sessionToken;
        if (sessionToken) localStorage.setItem(SESSION_KEY, sessionToken);
        pairToken = '';
        pairFallbackUsed = false;
        cleanUrl();
        setStatus('ok', '已连接', `${message.host} · ${message.platform}`);
        // 被控端系统变了就重画快捷键：macOS 显示 ⌘，Windows 显示 Ctrl
        const platform = message.platform || '';
        if (platform !== remotePlatform) {
          remotePlatform = platform;
          renderKeys();
        }
        trusted = Boolean(message.permission && message.permission.trusted);
        renderPermission();
        requestApps();
        startPing();
        break;
      }

      case 'apps':
        renderApps(message.apps || []);
        break;

      case 'activated': {
        const name = message.frontmost && message.frontmost.name;
        toast(message.ok ? `已切到前台${name ? '：' + name : ''}` : '切换失败');
        break;
      }

      case 'texted':
        toast(`已输入 ${message.chars || 0} 个字到电脑`);
        break;

      case 'permission':
        trusted = Boolean(message.trusted);
        renderPermission();
        if (trusted && message.prompted) {
          toast('已获得权限');
          requestApps();
        }
        break;

      case 'denied':
        deniedReason = message.reason || '';
        handleDenied();
        break;

      case 'error':
        toast(message.message || '指令失败');
        break;

      default:
        break;
    }
  }

  function cleanUrl() {
    if (!location.search) return;
    const url = new URL(location.href);
    url.searchParams.delete(PAIR_PARAM);
    const clean = url.pathname + (url.searchParams.toString() ? `?${url.searchParams}` : '');
    history.replaceState(null, '', clean);
  }

  function startPing() {
    stopPing();
    pingTimer = setInterval(() => send({ t: 'ping' }), 20_000);
  }

  function stopPing() {
    clearInterval(pingTimer);
  }

  function send(payload) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(payload));
    return true;
  }

  function requestApps() {
    send({ t: 'apps' });
  }

  function deviceName() {
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua)) return 'iPad';
    if (/Android/.test(ua)) return 'Android';
    return '手机';
  }

  // MARK: - 权限提示

  function renderPermission() {
    els.permBanner.hidden = trusted;
  }

  els.btnGrant.addEventListener('click', () => {
    send({ t: 'requestPermission' });
    toast('已在电脑上打开辅助功能设置');
  });

  els.btnRetryPerm.addEventListener('click', () => {
    send({ t: 'permission' });
  });

  els.btnRefresh.addEventListener('click', () => {
    if (connection !== 'connected') {
      connect();
      return;
    }
    requestApps();
  });

  // MARK: - 手感设置

  const SETTINGS_KEY = 'phone-touchpad.settings';
  const SPEED_MIN = 0.5;
  const SPEED_MAX = 2;
  const SPEED_DEFAULT = 1;

  function clampSpeed(value, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(num * 20) / 20));
  }

  function loadSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      return {
        cursorSpeed: clampSpeed(raw.cursorSpeed, SPEED_DEFAULT),
        scrollSpeed: clampSpeed(raw.scrollSpeed, SPEED_DEFAULT),
      };
    } catch {
      return { cursorSpeed: SPEED_DEFAULT, scrollSpeed: SPEED_DEFAULT };
    }
  }

  const settings = loadSettings();

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // 隐私模式下写不进去也不影响使用
    }
  }

  function syncSettingsUI() {
    const cursor = settings.cursorSpeed.toFixed(2);
    const scroll = settings.scrollSpeed.toFixed(2);
    els.cursorSpeed.value = String(settings.cursorSpeed);
    els.scrollSpeed.value = String(settings.scrollSpeed);
    els.cursorSpeedVal.textContent = `${cursor}×`;
    els.scrollSpeedVal.textContent = `${scroll}×`;
  }

  els.cursorSpeed.addEventListener('input', () => {
    settings.cursorSpeed = clampSpeed(els.cursorSpeed.value, SPEED_DEFAULT);
    els.cursorSpeedVal.textContent = `${settings.cursorSpeed.toFixed(2)}×`;
    saveSettings();
  });

  els.scrollSpeed.addEventListener('input', () => {
    settings.scrollSpeed = clampSpeed(els.scrollSpeed.value, SPEED_DEFAULT);
    els.scrollSpeedVal.textContent = `${settings.scrollSpeed.toFixed(2)}×`;
    saveSettings();
  });

  els.btnResetSettings.addEventListener('click', () => {
    settings.cursorSpeed = SPEED_DEFAULT;
    settings.scrollSpeed = SPEED_DEFAULT;
    saveSettings();
    syncSettingsUI();
    toast('已恢复默认手感');
  });

  function openSheet(el) {
    el.hidden = false;
    requestAnimationFrame(() => el.classList.add('open'));
  }

  function closeSheet(el) {
    el.classList.remove('open');
    setTimeout(() => { el.hidden = true; }, 180);
  }

  els.btnSettings.addEventListener('click', () => {
    syncSettingsUI();
    openSheet(els.sheet);
    // 打开设置时清掉可能还在跑的惯性，避免边调边飘
    stopMomentum();
  });
  els.btnCloseSheet.addEventListener('click', () => closeSheet(els.sheet));
  els.sheet.addEventListener('click', (event) => {
    if (event.target === els.sheet) closeSheet(els.sheet);
  });

  // MARK: - 应用栏折叠

  const APPS_OPEN_KEY = 'phone-touchpad.appsOpen';

  function setAppsOpen(open, persist = true) {
    els.appsWrap.classList.toggle('open', open);
    els.appsBody.hidden = !open;
    els.btnAppsToggle.setAttribute('aria-expanded', String(open));
    if (persist) {
      try {
        localStorage.setItem(APPS_OPEN_KEY, open ? '1' : '0');
      } catch {
        // 隐私模式下写不进去，下次仍按默认收起
      }
    }
  }

  els.btnAppsToggle.addEventListener('click', () => {
    setAppsOpen(els.appsBody.hidden);
    vibrate(6);
  });

  // 正在运行的应用默认收起：只占一行，触控区拿到尽量大的面积
  setAppsOpen(localStorage.getItem(APPS_OPEN_KEY) === '1', false);

  // MARK: - 触控手势

  const pointers = new Map();
  let mode = 'idle'; // idle | pending | move | drag | scroll
  let longPressTimer = null;
  let startPoint = null;
  let lastPoint = null;
  let lastCentroid = null;
  let lastTap = null;   // 上一次单指轻点：{ at, x, y }（双击判定用）
  let twoFinger = null; // 双指手势候选：{ at, x, y, drift }（右键判定用）
  let threeGesture = null; // 三指手势：{ x, y, fired }（质心起点与是否已触发）
  let firstDownAt = 0;  // 本手势第一根手指落下的时刻

  // 逐帧累积的原始手指位移
  const moveAcc = { x: 0, y: 0 };
  let moveRaf = 0;
  let speedEma = 0;   // 平滑后的逐帧速度（px/帧，已折算到 60fps）
  let lastMoveAt = 0;

  const scrollAcc = { x: 0, y: 0 };
  let scrollRaf = 0;
  let scrollGesture = false;        // 双指手势是否仍在进行（一指先抬起也算）
  let scrollBegan = false;          // 是否已经发过 phase=begin
  const scrollVelocity = { x: 0, y: 0 }; // px/ms，用于松手后的惯性
  let lastScrollAt = 0;
  let momentumRaf = 0;

  // 加速曲线：慢速（<1）便于点小按钮/选文字，快速按幂次放大到 3 倍多。
  // 曲线在「单帧 38px（约 2300px/s）」处到达最高档，正好是一挥划过整屏的手速。
  const GAIN_SLOW = 0.82;
  const GAIN_FAST = 3.3;
  const SPEED_FULL_FRAME = 38;
  const CURVE_EXP = 1.6;
  const SPEED_EMA = 0.45; // 速度平滑系数（越大跟手越紧、加速越快到位）

  // 惯性：线性减速，滑行距离与甩动速度大致成平方关系（v²/2a），
  // 比指数衰减更接近系统触控板：轻推只滑一点点，快甩才滑得远。
  const MOMENTUM_MIN = 0.15;     // px/ms，低于此速度不触发惯性
  const MOMENTUM_MAX_V = 2.2;    // px/ms，甩动速度上限
  const MOMENTUM_DECEL = 0.003;  // px/ms²，减速度
  const MOMENTUM_MAX_MS = 1500;

  function centroid() {
    let x = 0;
    let y = 0;
    for (const point of pointers.values()) {
      x += point.x;
      y += point.y;
    }
    return { x: x / pointers.size, y: y / pointers.size };
  }

  function padBase() {
    const rect = els.pad.getBoundingClientRect();
    return rect;
  }

  function moveCursorVisual(x, y) {
    const rect = padBase();
    els.padCursor.style.left = `${x - rect.left}px`;
    els.padCursor.style.top = `${y - rect.top}px`;
  }

  /**
   * 触控区的按下/回弹（纯 CSS 过渡，纯视觉）：
   * 轻点按下时压一点，抬起带轻微过冲弹回；连点两下自然就是连着两次。
   * 只切 class，不影响手势判定，也不参与点击的发送时机（单击仍是抬起即发）。
   */
  function pressPad(on) {
    els.pad.classList.toggle('pressed', on);
  }

  /**
   * 光标：按帧累积位移，再按「平滑后的速度」套加速曲线。
   * 用 EMA 而不是单帧速度，是为了避免采样抖动让倍率突然跳变（手感发飘/顿挫）；
   * 速度换算到 60fps 再比较，掉帧时才不会误判成「甩得很快」。
   */
  function flushMove() {
    moveRaf = 0;
    const dx = moveAcc.x;
    const dy = moveAcc.y;
    moveAcc.x = 0;
    moveAcc.y = 0;

    const distance = Math.hypot(dx, dy);
    if (distance === 0) return;

    const now = performance.now();
    const dt = lastMoveAt ? Math.min(Math.max(now - lastMoveAt, 8), 48) : 16.7;
    // 停手超过 90ms 视为新的一笔：从慢速档重新起步，避免「一停下再接上」就窜出去
    if (lastMoveAt && now - lastMoveAt > 90) speedEma = 0;
    lastMoveAt = now;

    speedEma += (distance * (16.7 / dt) - speedEma) * SPEED_EMA;
    const normalized = Math.min(speedEma / SPEED_FULL_FRAME, 1);
    const gain = (GAIN_SLOW + (GAIN_FAST - GAIN_SLOW) * Math.pow(normalized, CURVE_EXP))
      * settings.cursorSpeed;
    send({ t: 'move', dx: round2(dx * gain), dy: round2(dy * gain) });
  }

  function queueMove(dx, dy) {
    moveAcc.x += dx;
    moveAcc.y += dy;
    if (!moveRaf) moveRaf = requestAnimationFrame(flushMove);
  }

  function flushScroll() {
    scrollRaf = 0;
    const dx = scrollAcc.x;
    const dy = scrollAcc.y;
    scrollAcc.x = 0;
    scrollAcc.y = 0;
    if (!dx && !dy) return;

    const phase = scrollBegan ? 'move' : 'begin';
    scrollBegan = true;
    send({ t: 'scroll', dx: round2(dx), dy: round2(dy), phase });
  }

  function queueScroll(dx, dy) {
    scrollAcc.x += dx;
    scrollAcc.y += dy;
    if (!scrollRaf) scrollRaf = requestAnimationFrame(flushScroll);
  }

  /** 双指离开屏幕：补一个 end 相位，并按末速度启动惯性 */
  function finishScrollGesture(allowMomentum = true) {
    if (!scrollGesture) return;
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    const dx = scrollAcc.x;
    const dy = scrollAcc.y;
    scrollAcc.x = 0;
    scrollAcc.y = 0;
    if (dx || dy) {
      send({ t: 'scroll', dx: round2(dx), dy: round2(dy), phase: scrollBegan ? 'move' : 'begin' });
      scrollBegan = true;
    }
    if (scrollBegan) send({ t: 'scroll', dx: 0, dy: 0, phase: 'end' });

    scrollGesture = false;
    scrollBegan = false;
    if (allowMomentum) {
      startMomentum();
    } else {
      scrollVelocity.x = 0;
      scrollVelocity.y = 0;
    }
  }

  function startMomentum() {
    let speed = Math.hypot(scrollVelocity.x, scrollVelocity.y);
    const dirX = scrollVelocity.x;
    const dirY = scrollVelocity.y;
    scrollVelocity.x = 0;
    scrollVelocity.y = 0;
    if (speed < MOMENTUM_MIN || speed === 0) return;

    const scale = settings.scrollSpeed;
    speed = Math.min(speed, MOMENTUM_MAX_V) * scale;
    const unitX = dirX / Math.hypot(dirX, dirY);
    const unitY = dirY / Math.hypot(dirX, dirY);

    stopMomentum(false);
    const startedAt = performance.now();
    let previous = startedAt;
    let velocity = speed;
    let first = true;

    const step = (now) => {
      const dt = Math.min(now - previous, 40);
      previous = now;
      if (dt > 0) {
        velocity -= MOMENTUM_DECEL * dt;
        if (velocity <= 0.02 || now - startedAt > MOMENTUM_MAX_MS) {
          send({ t: 'scroll', dx: 0, dy: 0, phase: 'momentum-end' });
          momentumRaf = 0;
          return;
        }
        const distance = velocity * dt;
        send({
          t: 'scroll',
          dx: round2(unitX * distance),
          dy: round2(unitY * distance),
          phase: first ? 'momentum-begin' : 'momentum',
        });
        first = false;
      }
      momentumRaf = requestAnimationFrame(step);
    };

    momentumRaf = requestAnimationFrame(step);
  }

  /** 新触摸或调整设置时立刻刹停惯性 */
  function stopMomentum(notify = true) {
    if (!momentumRaf) return;
    cancelAnimationFrame(momentumRaf);
    momentumRaf = 0;
    if (notify) send({ t: 'scroll', dx: 0, dy: 0, phase: 'momentum-end' });
  }

  function clearLongPress() {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }

  function armLongPress() {
    clearLongPress();
    longPressTimer = setTimeout(() => {
      if (mode !== 'pending' || pointers.size !== 1) return;
      mode = 'drag';
      lastTap = null; // 长按拖拽之后不再算双击
      els.pad.classList.add('dragging');
      pressPad(false); // 长按进了拖拽，离开按压态
      send({ t: 'down', button: 'left' });
      vibrate(12);
    }, LONG_PRESS_MS);
  }

  /**
   * 单指轻点：默认左键单击；与上一次轻点在时间和位置上足够近时，
   * 第二次带 clickState=2 发出去，让系统（和各应用）识别成双击。
   * 反馈走触控区的回弹动效（纯视觉），不做震动。
   */
  function registerTap(x, y) {
    const now = performance.now();
    const last = lastTap;
    const isDouble = last
      && now - last.at <= DOUBLE_TAP_MS
      && Math.hypot(x - last.x, y - last.y) <= DOUBLE_TAP_SLOP_PX;

    if (isDouble) {
      send({ t: 'click', count: 1, state: 2 });
      lastTap = null;
    } else {
      send({ t: 'click', count: 1 });
      lastTap = { at: now, x, y };
    }
  }

  // 三指手势 → 语义化组合键：被控端各自翻译成系统动作
  // （macOS 用调度中心的默认快捷键，Windows 用任务视图 / 虚拟桌面）
  const THREE_ACTIONS = {
    'mission-control': '调度中心',
    'app-expose': '窗口视图',
    'space-left': '上一个桌面',
    'space-right': '下一个桌面',
  };

  function triggerThreeFinger(action) {
    send({ t: 'key', combo: action });
    toast(THREE_ACTIONS[action] || '三指手势');
  }

  function onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // 已经进入单指拖动/长按拖拽时，忽略后续手指，避免中途变成滚动
    if (mode === 'move' || mode === 'drag') return;
    if (pointers.size >= 3) return;

    const now = performance.now();

    // 第三根手指：只有「三指几乎同时落下、而且还没开始滚动」才升级为三指手势；
    // 补得太晚或已经在滚了，就当没这根手指（也不把它算进质心，避免滚动被拽歪）
    if (pointers.size === 2) {
      const quick = mode === 'scroll' && !scrollBegan && now - firstDownAt <= THREE_FINGER_LAND_MS;
      if (!quick) return;

      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      els.pad.setPointerCapture(event.pointerId);
      const center = centroid();
      mode = 'three';
      scrollGesture = false;
      scrollAcc.x = 0;
      scrollAcc.y = 0;
      twoFinger = null; // 三指之后不再判右键
      lastTap = null;
      lastCentroid = null;
      threeGesture = { x: center.x, y: center.y, fired: false };
      pressPad(false);
      event.preventDefault();
      return;
    }

    stopMomentum();

    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    els.pad.setPointerCapture(event.pointerId);
    els.pad.classList.add('touching', 'used');
    moveCursorVisual(event.clientX, event.clientY);

    if (pointers.size === 1) {
      mode = 'pending';
      startPoint = { x: event.clientX, y: event.clientY };
      lastPoint = { ...startPoint };
      firstDownAt = performance.now();
      speedEma = 0;
      lastMoveAt = 0;
      armLongPress();
      pressPad(true);
    } else {
      const now = performance.now();
      mode = 'scroll';
      scrollGesture = true;
      scrollBegan = false;
      scrollVelocity.x = 0;
      scrollVelocity.y = 0;
      lastScrollAt = now;
      lastCentroid = centroid();
      twoFinger = {
        at: now,
        x: lastCentroid.x,
        y: lastCentroid.y,
        drift: 0,
        // 两根手指几乎同时落下才算「双指轻点」候选；慢慢补第二根手指是在滚动
        bothQuick: now - firstDownAt <= TWO_FINGER_LAND_MS,
      };
      clearLongPress();
      lastTap = null; // 双指手势之后不再当作双击的第二次轻点
      pressPad(false); // 双指进滚动，不保留单指的按压态
    }
    event.preventDefault();
  }

  function onPointerMove(event) {
    const tracked = pointers.get(event.pointerId);
    if (!tracked) return;
    tracked.x = event.clientX;
    tracked.y = event.clientY;
    moveCursorVisual(event.clientX, event.clientY);

    if (mode === 'three' && pointers.size >= 3) {
      // 三指：超过阈值后只触发一次，继续拖着也不会连发
      if (threeGesture && !threeGesture.fired) {
        const center = centroid();
        const dx = center.x - threeGesture.x;
        const dy = center.y - threeGesture.y;
        const ax = Math.abs(dx);
        const ay = Math.abs(dy);
        if (ay >= THREE_FINGER_MIN_PX && ay >= ax * THREE_FINGER_DOMINANCE) {
          threeGesture.fired = true;
          triggerThreeFinger(dy < 0 ? 'mission-control' : 'app-expose');
        } else if (ax >= THREE_FINGER_MIN_PX && ax >= ay * THREE_FINGER_DOMINANCE) {
          threeGesture.fired = true;
          triggerThreeFinger(dx < 0 ? 'space-left' : 'space-right');
        }
      }
      return;
    }

    if (mode === 'scroll' && pointers.size >= 2) {
      const center = centroid();
      if (lastCentroid) {
        const dx = center.x - lastCentroid.x;
        const dy = center.y - lastCentroid.y;
        const now = performance.now();
        const dt = Math.max(now - lastScrollAt, 8);
        lastScrollAt = now;
        // 平滑估速，供松手后的惯性使用
        scrollVelocity.x += (dx / dt - scrollVelocity.x) * 0.3;
        scrollVelocity.y += (dy / dt - scrollVelocity.y) * 0.3;
        if (twoFinger) {
          twoFinger.drift = Math.max(
            twoFinger.drift,
            Math.hypot(center.x - twoFinger.x, center.y - twoFinger.y),
          );
        }
        queueScroll(dx * settings.scrollSpeed, dy * settings.scrollSpeed);
      }
      lastCentroid = center;
      return;
    }

    if (pointers.size !== 1) return;

    if (mode === 'pending') {
      const drift = Math.hypot(event.clientX - startPoint.x, event.clientY - startPoint.y);
      if (drift > TAP_SLOP_PX) {
        mode = 'move';
        clearLongPress();
        pressPad(false); // 变成移动/拖拽就不再是「按一下」的态
      }
    }

    if (mode === 'move' || mode === 'drag') {
      queueMove(event.clientX - lastPoint.x, event.clientY - lastPoint.y);
      lastPoint = { x: event.clientX, y: event.clientY };
    }
  }

  function onPointerUp(event) {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    clearLongPress();

    if (pointers.size > 0) {
      // 一指先抬起，剩下的手指不再当作滚动，等全部离开
      if (mode === 'scroll') {
        mode = 'idle';
        lastCentroid = null;
      }
      return;
    }

    const wasScroll = scrollGesture;
    const now = performance.now();
    // 双指轻点＝右键：几乎不动、很快抬起
    const rightTap = wasScroll && twoFinger
      && now - twoFinger.at <= TWO_FINGER_TAP_MS
      && twoFinger.drift <= TWO_FINGER_TAP_SLOP_PX
      && twoFinger.bothQuick;

    if (mode === 'pending') {
      registerTap(startPoint.x, startPoint.y);
    } else if (mode === 'drag') {
      send({ t: 'up', button: 'left' });
      els.pad.classList.remove('dragging');
    }

    mode = 'idle';
    startPoint = null;
    lastPoint = null;
    lastCentroid = null;
    twoFinger = null;
    threeGesture = null;
    els.pad.classList.remove('touching', 'dragging');
    pressPad(false); // 抬起回弹（轻点/双击各弹一次）

    if (rightTap) {
      send({ t: 'click', button: 'right', count: 1 });
      vibrate(12);
      finishScrollGesture(false); // 收尾但不带惯性
    } else {
      finishScrollGesture(true);
    }
  }

  els.pad.addEventListener('pointerdown', onPointerDown);
  els.pad.addEventListener('pointermove', onPointerMove);
  els.pad.addEventListener('pointerup', onPointerUp);
  els.pad.addEventListener('pointercancel', onPointerUp);
  els.pad.addEventListener('dragstart', (event) => event.preventDefault());

  // 长按弹菜单：触控区、快捷键条、应用栏这些操作控件都不允许出现浏览器自带的
  // 「搜一搜 / 翻译 / 拷贝」菜单（iOS Safari 的 callout、Android Chrome 的上下文菜单、
  // 微信/QQ 内置 WebView 的长按菜单都走这个事件）。文字输入框要保留长按选中/粘贴，放行。
  document.addEventListener('contextmenu', (event) => {
    const target = event.target;
    if (target instanceof Element && target.closest('textarea, input')) return;
    event.preventDefault();
  });

  // MARK: - 文字输入

  // 唯一入口：触控区右下角的键盘按钮 → 面板里用手机键盘（含中文输入法 / 键盘听写）输入
  // → 「输入到电脑」把文字直接打到电脑光标位置。
  function sendText(text) {
    const value = String(text || '').trim();
    if (!value) return false;
    if (!send({ t: 'text', text: value })) {
      toast('还没连上电脑，文字没发出去');
      return false;
    }
    return true;
  }

  function openTextSheet() {
    els.textInput.value = '';
    openSheet(els.textSheet);
    // 自动聚焦，手机键盘（含 🎤 听写键）会直接弹出来
    setTimeout(() => els.textInput.focus(), 220);
  }

  function closeTextSheet() {
    els.textInput.blur();
    closeSheet(els.textSheet);
  }

  els.btnText.addEventListener('click', () => {
    vibrate(8);
    openTextSheet();
  });

  els.btnTextSend.addEventListener('click', () => {
    if (!sendText(els.textInput.value)) {
      toast('还没有文字：先在输入框里输入');
      els.textInput.focus();
      return;
    }
    els.textInput.value = '';
    closeTextSheet();
  });

  // 电脑端按下回车时直接发送（iOS 数字键盘没有回车，仍走按钮）
  els.textInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      els.btnTextSend.click();
    }
  });

  [els.btnTextCancel, els.btnCloseText].forEach((button) => {
    button.addEventListener('click', closeTextSheet);
  });
  els.textSheet.addEventListener('click', (event) => {
    if (event.target === els.textSheet) closeTextSheet();
  });

  function round2(value) {
    return Math.round(value * 100) / 100;
  }

  function vibrate(ms) {
    if (navigator.vibrate) navigator.vibrate(ms);
  }

  // MARK: - 快捷键

  // 高频键在最左（一屏可见），后面依次是方向、媒体、系统；默认一行铺开，
  // 放不下就横向滑动；点右侧按钮展开成两行（同组两两成列），状态记在手机本地。
  // label / hint 是 macOS 上的写法，被控端是 Windows 时用 win 里的覆盖项。
  const KEYS = [
    // 常用
    { label: '⏎', hint: '回车', combo: 'return', group: 0 },
    { label: 'esc', hint: 'Esc', combo: 'escape', group: 0 },
    // 退格：按住会连续触发（长按重复由 makeKeyButton 处理）
    { label: '⌫', hint: '退格', combo: 'backspace', group: 0, repeat: true },
    { label: '⌘W', hint: '关窗口', combo: 'cmd+w', group: 0, win: { label: 'Ctrl+W' } },
    { label: '⌘Z', hint: '撤销', combo: 'cmd+z', group: 0, win: { label: 'Ctrl+Z' } },
    // 方向键
    { label: '←', hint: '左', combo: 'left', group: 1 },
    { label: '↑', hint: '上', combo: 'up', group: 1 },
    { label: '↓', hint: '下', combo: 'down', group: 1 },
    { label: '→', hint: '右', combo: 'right', group: 1 },
    // 音量与播放
    { label: '音量−', hint: '调小', combo: 'volumedown', group: 2 },
    { label: '音量+', hint: '调大', combo: 'volumeup', group: 2 },
    { label: '静音', hint: 'mute', combo: 'mute', group: 2 },
    { label: '⏯', hint: '播放/暂停', combo: 'playpause', group: 2 },
    { label: '⏮', hint: '上一首', combo: 'prevtrack', group: 2 },
    { label: '⏭', hint: '下一首', combo: 'nexttrack', group: 2 },
    // 系统
    { label: '截屏', hint: '⇧⌘3', combo: 'screenshot', group: 3, win: { hint: 'Win+⇧+S' } },
    { label: '锁屏', hint: '⌃⌘Q', combo: 'lock', group: 3, win: { hint: 'Win+L' } },
  ];

  const KEYS_EXPANDED_KEY = 'phone-touchpad.keysExpanded';
  // 被控端系统（ready 里的 platform）：决定修饰键显示成 ⌘ 还是 Ctrl
  let remotePlatform = '';
  let keysExpanded = localStorage.getItem(KEYS_EXPANDED_KEY) === '1';

  function isWindowsRemote() {
    return /windows/i.test(remotePlatform);
  }

  /** 按键在手机上的显示文字：Windows 被控端用覆盖项，其余沿用 macOS 写法 */
  function keyLabels(key) {
    const variant = isWindowsRemote() ? key.win : null;
    if (!variant) return { label: key.label, hint: key.hint };
    return { label: variant.label || key.label, hint: variant.hint || key.hint };
  }

  // 当前正在「按住重复」的按键停表函数：切后台 / 失焦时统一停掉，避免粘键
  let stopActiveRepeat = () => {};
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopActiveRepeat(); });
  window.addEventListener('blur', () => stopActiveRepeat());

  function makeKeyButton(key) {
    const button = document.createElement('button');
    const { label, hint } = keyLabels(key);
    button.type = 'button';
    button.className = 'key';
    button.dataset.combo = key.combo;
    button.innerHTML = `<span>${label}</span><small>${hint}</small>`;

    if (key.repeat) {
      // 按住连续发送：按下立即发一次，停 REPEAT_DELAY_MS 后按 REPEAT_MS 连发；
      // 抬起 / 划出 / 取消 / 切后台都立刻停表，绝不留下一直发送的“粘键”
      let delayTimer = null;
      let repeatTimer = null;
      const stopRepeat = () => {
        if (delayTimer !== null) { clearTimeout(delayTimer); delayTimer = null; }
        if (repeatTimer !== null) { clearInterval(repeatTimer); repeatTimer = null; }
        button.classList.remove('holding');
      };
      button.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        event.preventDefault();
        stopRepeat();
        button.classList.add('holding');
        send({ t: 'key', combo: key.combo });
        delayTimer = setTimeout(() => {
          repeatTimer = setInterval(() => send({ t: 'key', combo: key.combo }), REPEAT_INTERVAL_MS);
        }, REPEAT_DELAY_MS);
      });
      for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
        button.addEventListener(type, stopRepeat);
      }
      stopActiveRepeat = stopRepeat;
      return button;
    }

    button.addEventListener('click', () => {
      send({ t: 'key', combo: key.combo });
      vibrate(8);
    });
    return button;
  }

  function makeDivider() {    const divider = document.createElement('span');
    divider.className = 'keyDivider';
    divider.setAttribute('aria-hidden', 'true');
    return divider;
  }

  function renderKeys() {
    const scrollLeft = els.keys.scrollLeft;
    const fragment = document.createDocumentFragment();
    const groups = new Map();
    for (const key of KEYS) {
      if (!groups.has(key.group)) groups.set(key.group, []);
      groups.get(key.group).push(key);
    }

    let first = true;
    for (const list of groups.values()) {
      if (!first) fragment.append(makeDivider());
      first = false;

      if (!keysExpanded) {
        // 一行：所有键平铺，放不下就横向滑动
        for (const key of list) fragment.append(makeKeyButton(key));
        continue;
      }

      // 两行：每组两两成列，列高固定两行，整条仍横向滑动
      for (let i = 0; i < list.length; i += 2) {
        const column = document.createElement('div');
        column.className = 'keyCol';
        column.append(makeKeyButton(list[i]));
        if (list[i + 1]) column.append(makeKeyButton(list[i + 1]));
        fragment.append(column);
      }
    }

    els.keys.replaceChildren(fragment);
    els.keys.scrollLeft = scrollLeft;
  }

  function setKeysExpanded(expanded, persist = true) {
    keysExpanded = Boolean(expanded);
    renderKeys();
    els.btnKeysToggle.setAttribute('aria-expanded', String(keysExpanded));
    els.btnKeysToggle.setAttribute('aria-label', keysExpanded ? '收起快捷键' : '展开快捷键');
    els.btnKeysToggle.title = keysExpanded ? '收起成一行' : '展开成两行';
    if (persist) {
      try {
        localStorage.setItem(KEYS_EXPANDED_KEY, keysExpanded ? '1' : '0');
      } catch {
        // 隐私模式下写不进去，下次仍按默认一行
      }
    }
  }

  els.btnKeysToggle.addEventListener('click', () => {
    setKeysExpanded(!keysExpanded);
    vibrate(6);
  });

  // MARK: - 应用列表

  let appsCache = [];

  function renderApps(apps) {
    appsCache = apps;
    els.appsCount.textContent = apps.length ? `${apps.length} 个` : '';

    if (apps.length === 0) {
      els.apps.replaceChildren(emptyNode('没有检测到可切换的应用'));
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const app of apps) {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = `app-tile${app.active ? ' current' : ''}`;
      tile.title = app.bundleId || app.name;

      if (app.icon) {
        const img = document.createElement('img');
        img.src = app.icon;
        img.alt = '';
        img.decoding = 'async';
        tile.append(img);
      } else {
        const box = document.createElement('div');
        box.className = 'app-icon-fallback';
        box.style.cssText = 'width:40px;height:40px;border-radius:9px;display:flex;align-items:center;justify-content:center;background:#1f2a36;font-size:16px;';
        box.textContent = (app.name || '?').slice(0, 1).toUpperCase();
        tile.append(box);
      }

      const label = document.createElement('span');
      label.textContent = app.name;
      tile.append(label);

      tile.addEventListener('click', () => {
        send({ t: 'activate', pid: app.pid });
        vibrate(10);
        setCurrentTile(app.pid);
      });

      fragment.append(tile);
    }
    els.apps.replaceChildren(fragment);
  }

  function setCurrentTile(pid) {
    const tiles = els.apps.querySelectorAll('.app-tile');
    let index = 0;
    for (const app of appsCache) {
      const tile = tiles[index++];
      if (!tile) break;
      tile.classList.toggle('current', app.pid === pid);
    }
  }

  function emptyNode(text) {
    const div = document.createElement('div');
    div.className = 'empty';
    div.textContent = text;
    return div;
  }

  // MARK: - Toast

  let toastTimer = null;

  function toast(text) {
    els.toast.textContent = text;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 1800);
  }

  // MARK: - 生命周期

  window.addEventListener('online', () => {
    retryDelay = 600;
    if (connection !== 'connected') connect();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && connection !== 'connected') {
      retryDelay = 600;
      connect();
    }
  });

  // 阻止 iOS 双指缩放页面（否则双指滚动会变成缩放）
  document.addEventListener('gesturestart', (event) => event.preventDefault());
  document.addEventListener('dblclick', (event) => event.preventDefault(), { passive: false });

  setKeysExpanded(keysExpanded, false);
  syncSettingsUI();
  connect();
})();
