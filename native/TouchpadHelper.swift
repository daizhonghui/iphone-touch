// TouchpadHelper —— 被控端原生能力进程
//
// 通过 stdin/stdout 以「一行一个 JSON」的方式和 Node 服务通信：
//   Node 写入 {"id":1,"cmd":"move","dx":12,"dy":-3}
//   helper 回复 {"id":1,"ok":true,...}
//
// 能力来源：
//   - 鼠标注入：CoreGraphics CGEvent / CGWarpMouseCursorPosition
//   - 应用枚举：NSWorkspace.runningApplications + NSRunningApplication.icon
//   - 窗口激活：NSRunningApplication.activate + Accessibility(AXUIElement) 提升窗口
//   - 权限检测：AXIsProcessTrustedWithOptions
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - 输出

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          let line = String(data: data, encoding: .utf8) else { return }
    print(line)
    fflush(stdout)
}

func emitError(id: Int?, _ message: String) {
    var payload: [String: Any] = ["ok": false, "error": message]
    if let id = id { payload["id"] = id }
    emit(payload)
}

/// 组装回包，避免把 nil 写进 JSON（JSONSerialization 会直接失败）。
func reply(_ id: Int?, _ fields: [String: Any] = [:]) -> [String: Any] {
    var payload = fields
    if let id = id { payload["id"] = id }
    return payload
}

/// 只有带 id 的请求才回包。手机端高频输入（move/scroll）不带 id，
/// 避免 helper 每秒往 Node 回几十行无意义的 ack。
func ack(_ id: Int?, _ fields: [String: Any] = [:]) {
    guard let id = id else { return }
    var payload = fields
    if payload["ok"] == nil { payload["ok"] = true }
    emit(reply(id, payload))
}

// MARK: - 权限

/// 能不能把事件投递进系统。
/// helper 是 node 的子进程，TCC 按 responsible process（宿主 App / 终端）判定，
/// 所以子进程自己 AXIsProcessTrusted() 经常返回 false，但注入其实完全正常。
/// CGPreflightPostEventAccess 才是「事件投递权限」的权威查询，二者取或。
func postEventAccess() -> Bool {
    if #available(macOS 10.15, *) { return CGPreflightPostEventAccess() }
    return AXIsProcessTrusted()
}

/// 亲测「事件投递」是否被系统放行。
/// 注意不能用 CGWarpMouseCursorPosition 来判断：warp 不需要任何权限，
/// 之前用它做探测会把「只能硬移光标、但点击全被拦」误判成可用。
/// 这里投递一个真实的 mouseMoved 事件，光标真的跟着动才算可用（探测完 warp 复位）。
var probeCache: (value: Bool, at: TimeInterval) = (false, 0)

func probeInjection() -> Bool {
    guard heldButton == .none else { return false } // 正在拖拽时不要动光标
    let before = cursorLocation()
    let bounds = displayUnion()
    // 朝屏幕内部挪：光标贴在屏幕边缘时，往外挪会被系统夹住，导致「其实有权限却探测失败」
    let horizontal: CGFloat = before.x > bounds.midX ? -10 : 10
    let vertical: CGFloat = before.y > bounds.midY ? -10 : 10
    let attempts: [(CGFloat, CGFloat)] = [(horizontal, vertical), (horizontal, 0), (0, vertical),
                                          (-horizontal, 0), (0, -vertical)]

    for (dx, dy) in attempts {
        let target = CGPoint(x: before.x + dx, y: before.y + dy)
        if abs(target.x - before.x) < 4 && abs(target.y - before.y) < 4 { continue } // 这个方向没空间
        if let event = CGEvent(mouseEventSource: eventSource,
                               mouseType: .mouseMoved,
                               mouseCursorPosition: target,
                               mouseButton: .left) {
            event.setIntegerValueField(.mouseEventDeltaX, value: Int64(dx))
            event.setIntegerValueField(.mouseEventDeltaY, value: Int64(dy))
            event.post(tap: .cghidEventTap)
        }
        usleep(12_000)
        let after = cursorLocation()
        let moved = abs(after.x - before.x) >= 3 || abs(after.y - before.y) >= 3
        if moved {
            CGWarpMouseCursorPosition(before) // 只用于复位，warp 不需要权限
            return true
        }
    }
    return false
}

/// 以实际能力为准：AX 或事件投递权限任一为真就可用；
/// 两者都为假时再做一次真实探测，并把结果缓存 20 秒（避免每次轮询都抖一下光标）
func accessibilityTrusted() -> Bool {
    if AXIsProcessTrusted() || postEventAccess() { return true }
    let now = Date().timeIntervalSince1970
    // 探测会轻微动一下光标（10px 再复位），所以「能用」的结论长期缓存；
    // 「不能用」只缓存 3 秒，保证刚授权完/刚离开屏幕边缘就恢复，不会一直挂着提示
    if now - probeCache.at < (probeCache.value ? 86_400 : 3) { return probeCache.value }
    let capable = probeInjection()
    probeCache = (capable, now)
    return capable
}

func requestAccessibility(prompt: Bool) {
    let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
    let options = [key: prompt] as CFDictionary
    _ = AXIsProcessTrustedWithOptions(options)
    if #available(macOS 10.15, *) { _ = CGRequestPostEventAccess() }
}

// MARK: - 屏幕

/// 所有活动屏幕的并集（CoreGraphics 全局坐标，原点在主屏左上角）
var cachedDisplayUnion: CGRect = .null
var displayUnionStamp: TimeInterval = 0

func displayUnion() -> CGRect {
    let now = Date().timeIntervalSince1970
    if !cachedDisplayUnion.isNull && now - displayUnionStamp < 5 { return cachedDisplayUnion }

    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else {
        return CGDisplayBounds(CGMainDisplayID())
    }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else {
        return CGDisplayBounds(CGMainDisplayID())
    }
    var union = CGRect.null
    for id in ids { union = union.union(CGDisplayBounds(id)) }
    cachedDisplayUnion = union
    displayUnionStamp = now
    return union
}

func cursorLocation() -> CGPoint {
    return CGEvent(source: nil)?.location ?? .zero
}

// MARK: - 鼠标注入

let eventSource = CGEventSource(stateID: .hidSystemState)
/// 点击用「会话合成」事件源：把合成事件伪装成硬件状态（.hidSystemState）时，
/// 部分系统版本会把左键按下直接丢掉（右键不受影响），换成会话源就正常了
let clickSource = CGEventSource(stateID: .combinedSessionState)

/// 亚像素余量：手机端的位移是浮点，累积到 1 像素以上才真正发事件，
/// 否则低速滑动会被取整成 0 而完全失效。
var pendingDX: CGFloat = 0
var pendingDY: CGFloat = 0

enum HeldButton: String {
    case none, left, right, middle

    var cgButton: CGMouseButton {
        switch self {
        case .right: return .right
        case .middle: return .center
        default: return .left
        }
    }

    var downType: CGEventType {
        switch self {
        case .right: return .rightMouseDown
        case .middle: return .otherMouseDown
        default: return .leftMouseDown
        }
    }

    var upType: CGEventType {
        switch self {
        case .right: return .rightMouseUp
        case .middle: return .otherMouseUp
        default: return .leftMouseUp
        }
    }

    var dragType: CGEventType {
        switch self {
        case .right: return .rightMouseDragged
        case .middle: return .otherMouseDragged
        default: return .leftMouseDragged
        }
    }
}

var heldButton: HeldButton = .none

func clampToScreen(_ point: CGPoint) -> CGPoint {
    let bounds = displayUnion().insetBy(dx: 0.5, dy: 0.5)
    if bounds.isNull || bounds.isEmpty { return point }
    return CGPoint(x: min(max(point.x, bounds.minX), bounds.maxX),
                   y: min(max(point.y, bounds.minY), bounds.maxY))
}

func moveCursor(dx: Double, dy: Double) {
    pendingDX += CGFloat(dx)
    pendingDY += CGFloat(dy)

    let stepX = pendingDX.rounded()
    let stepY = pendingDY.rounded()
    if stepX == 0 && stepY == 0 { return }
    pendingDX -= stepX
    pendingDY -= stepY

    let target = clampToScreen(CGPoint(x: cursorLocation().x + stepX,
                                       y: cursorLocation().y + stepY))

    // 先硬移动光标（不依赖事件 taps），再补发事件让应用收到移动通知。
    CGWarpMouseCursorPosition(target)

    let type: CGEventType = (heldButton == .none) ? .mouseMoved : heldButton.dragType
    if let event = CGEvent(mouseEventSource: eventSource,
                           mouseType: type,
                           mouseCursorPosition: target,
                           mouseButton: heldButton.cgButton) {
        event.setIntegerValueField(.mouseEventDeltaX, value: Int64(stepX))
        event.setIntegerValueField(.mouseEventDeltaY, value: Int64(stepY))
        event.post(tap: .cghidEventTap)
    }
}

func buttonEvent(_ type: CGEventType, button: HeldButton, clickCount: Int64 = 1) -> CGEvent? {
    let point = cursorLocation()
    guard let event = CGEvent(mouseEventSource: clickSource,
                              mouseType: type,
                              mouseCursorPosition: point,
                              mouseButton: button.cgButton) else { return nil }
    event.setIntegerValueField(.mouseEventClickState, value: clickCount)
    return event
}

func mouseDown(_ button: HeldButton) -> Bool {
    guard let event = buttonEvent(button.downType, button: button) else { return false }
    event.post(tap: .cghidEventTap)
    heldButton = button
    return true
}

func mouseUp(_ button: HeldButton) -> Bool {
    guard let event = buttonEvent(button.upType, button: button) else { return false }
    event.post(tap: .cghidEventTap)
    heldButton = .none
    return true
}

func click(_ button: HeldButton, count: Int, baseState: Int64 = 1) {
    if heldButton != .none { _ = mouseUp(heldButton) }
    let point = cursorLocation()
    // 点击前先补一个「移动」事件：warp 只是硬移光标，部分应用/窗口需要收到移动事件
    // 才会把后续的按下算到自己身上（否则这一下会像「点在空处」）
    if let move = CGEvent(mouseEventSource: clickSource, mouseType: .mouseMoved,
                          mouseCursorPosition: point, mouseButton: .left) {
        move.post(tap: .cghidEventTap)
        usleep(8_000)
    }
    let times = max(count, 1)
    for i in 0..<times {
        // 双击的第二次点击要带 clickState=2，应用（和浏览器）才会当成双击而不是两次单击
        let state = baseState + Int64(i)
        if let down = buttonEvent(button.downType, button: button, clickCount: state) {
            down.post(tap: .cghidEventTap)
        }
        // 按下与抬起之间留一点点间隔：零时长的点击会被个别应用当成抖动丢掉
        usleep(5_000)
        if let up = buttonEvent(button.upType, button: button, clickCount: state) {
            up.post(tap: .cghidEventTap)
        }
        if times > 1 { usleep(30_000) }
    }
    heldButton = .none
}

/// 系统「自然滚动」开关。
/// CGEvent 的滚动量是设备坐标，系统会按这个开关把方向反转一次再交给应用；
/// 手机端传进来的是「内容跟手」语义（手指往哪走内容就往哪走），
/// 所以这里按开关做一次反向补偿，保证两种系统设置下手感都一致。
/// 实测（自然滚动开启）：注入 wheel1=+40 → 应用层 scrollingDeltaY=-40。
func naturalScrollEnabled() -> Bool {
    if let value = CFPreferencesCopyAppValue("com.apple.swipescrolldirection" as CFString,
                                             kCFPreferencesAnyApplication) as? Bool {
        return value
    }
    return true
}

let scrollSign: Double = naturalScrollEnabled() ? -1 : 1

/// 滚动的亚像素余量：CGEvent 的像素滚动只接受整数，
/// 手慢速滑动时每帧不到 1px，不累积就会「推不动 / 一顿一顿」。
var pendingScrollX: CGFloat = 0
var pendingScrollY: CGFloat = 0

/// 滚动相位：让系统把这串事件识别成「触控板手势」而不是滚轮，
/// 惯性相位则告诉应用这段是松手后的减速滑动（滚动条、弹性回弹表现才对）。
/// 对应 kCGScrollPhase：1=began 2=changed 4=ended；kCGMomentumScrollPhase：1=begin 2=continue 3=end。
private func applyScrollPhase(_ phase: String?, to event: CGEvent) {
    guard let phase else { return }
    switch phase {
    case "begin":
        event.setIntegerValueField(.scrollWheelEventScrollPhase, value: 1)
    case "move":
        event.setIntegerValueField(.scrollWheelEventScrollPhase, value: 2)
    case "end":
        event.setIntegerValueField(.scrollWheelEventScrollPhase, value: 4)
    case "momentum-begin":
        event.setIntegerValueField(.scrollWheelEventMomentumPhase, value: 1)
    case "momentum":
        event.setIntegerValueField(.scrollWheelEventMomentumPhase, value: 2)
    case "momentum-end":
        event.setIntegerValueField(.scrollWheelEventMomentumPhase, value: 3)
    default:
        break
    }
}

private func postScrollEvent(_ dx: Int32, _ dy: Int32, phase: String?) {
    guard let event = CGEvent(scrollWheelEvent2Source: eventSource,
                              units: .pixel,
                              wheelCount: 2,
                              wheel1: Int32((Double(dy) * scrollSign).rounded()),
                              wheel2: Int32((Double(dx) * scrollSign).rounded()),
                              wheel3: 0) else { return }
    applyScrollPhase(phase, to: event)
    event.post(tap: .cghidEventTap)
}

func scroll(dx: Double, dy: Double, phase: String?) {
    // 收尾相位（end / momentum-end）只发相位标记，不把余量带过去，
    // 否则松手时会多滚 1px，滚动条会出现「回弹一下」的观感。
    if phase == "end" || phase == "momentum-end" {
        pendingScrollX = 0
        pendingScrollY = 0
        postScrollEvent(0, 0, phase: phase)
        return
    }

    pendingScrollX += CGFloat(dx)
    pendingScrollY += CGFloat(dy)

    let stepX = pendingScrollX.rounded()
    let stepY = pendingScrollY.rounded()
    if stepX == 0 && stepY == 0 && phase == nil { return }
    pendingScrollX -= stepX
    pendingScrollY -= stepY

    postScrollEvent(Int32(stepX), Int32(stepY), phase: phase)
}

// MARK: - 键盘

let keyCodes: [String: CGKeyCode] = [
    "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05,
    "z": 0x06, "x": 0x07, "c": 0x08, "v": 0x09, "b": 0x0B, "q": 0x0C,
    "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10, "t": 0x11, "o": 0x1F,
    "u": 0x20, "i": 0x22, "p": 0x23, "l": 0x25, "j": 0x26, "k": 0x28,
    "n": 0x2D, "m": 0x2E,
    "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15, "5": 0x17,
    "6": 0x16, "7": 0x1A, "8": 0x1C, "9": 0x19, "0": 0x1D,
    "-": 0x1B, "=": 0x18, "[": 0x21, "]": 0x1E, "\\": 0x2A,
    ";": 0x29, "'": 0x27, ",": 0x2B, ".": 0x2F, "/": 0x2C, "`": 0x32,
    "return": 0x24, "enter": 0x24, "tab": 0x30, "space": 0x31,
    "delete": 0x33, "backspace": 0x33, "forwarddelete": 0x75,
    "escape": 0x35, "esc": 0x35,
    "left": 0x7B, "right": 0x7C, "down": 0x7D, "up": 0x7E,
    "home": 0x73, "end": 0x77, "pageup": 0x74, "pagedown": 0x79,
    "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76, "f5": 0x60, "f6": 0x61,
    "f7": 0x62, "f8": 0x64, "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F,
]

/// 系统多媒体键（NX_KEYTYPE_*）：音量、静音、播放/暂停、上一首/下一首。
/// 这些不是普通虚拟键，只能通过 subtype=8 的 systemDefined 事件发出去。
let mediaKeyTypes: [String: Int32] = [
    "volumeup": 0,   // NX_KEYTYPE_SOUND_UP
    "volumedown": 1, // NX_KEYTYPE_SOUND_DOWN
    "mute": 7,       // NX_KEYTYPE_MUTE
    "playpause": 16, // NX_KEYTYPE_PLAY
    "nexttrack": 17, // NX_KEYTYPE_NEXT
    "prevtrack": 18, // NX_KEYTYPE_PREVIOUS
]

func postMediaKey(_ type: Int32) {
    // data1 高 16 位是键类型，低 16 位 0xa00=按下、0xb00=抬起
    func post(_ down: Bool) {
        let flags: Int = down ? 0xa00 : 0xb00
        let data1 = (Int(type) << 16) | flags
        guard let event = NSEvent.otherEvent(
            with: .systemDefined,
            location: .zero,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: 0,
            context: nil,
            subtype: 8,
            data1: data1,
            data2: -1
        ) else { return }
        event.cgEvent?.post(tap: .cghidEventTap)
    }
    post(true)
    usleep(30_000)
    post(false)
}

func sendKey(combo: String, source: CGEventSource? = nil) -> Bool {
    let parts = combo.lowercased()
        .split(separator: "+")
        .map { $0.trimmingCharacters(in: .whitespaces) }
    guard let keyName = parts.last else { return false }

    // 手机端的语义化按钮：截屏 / 锁屏 / 多媒体键，翻译成系统真正认的按键
    if parts.count == 1 {
        if let media = mediaKeyTypes[keyName] {
            postMediaKey(media)
            return true
        }
        switch keyName {
        case "screenshot": return sendKey(combo: "cmd+shift+3", source: source)
        case "lock": return sendKey(combo: "ctrl+cmd+q", source: source)
        // 三指手势：调度中心 / 当前应用窗口视图 / 左右切换桌面，
        // 都走 macOS 默认快捷键（系统设置 → 键盘 → 键盘快捷键 → 调度中心）
        case "mission-control": return sendKey(combo: "ctrl+up", source: source)
        case "app-expose": return sendKey(combo: "ctrl+down", source: source)
        case "space-left": return sendKey(combo: "ctrl+left", source: source)
        case "space-right": return sendKey(combo: "ctrl+right", source: source)
        default: break
        }
    }

    guard let keyCode = keyCodes[keyName] else { return false }

    var flags: CGEventFlags = []
    for modifier in parts.dropLast() {
        switch modifier {
        case "cmd", "command", "meta": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        case "fn": flags.insert(.maskSecondaryFn)
        default: break
        }
    }

    let keySource = source ?? eventSource
    guard let down = CGEvent(keyboardEventSource: keySource, virtualKey: keyCode, keyDown: true),
          let up = CGEvent(keyboardEventSource: keySource, virtualKey: keyCode, keyDown: false) else {
        return false
    }
    // 修饰键必须挂在事件本身上，否则系统不会把它当成组合键。
    down.flags = flags
    up.flags = flags
    down.post(tap: .cghidEventTap)
    usleep(12_000)
    up.post(tap: .cghidEventTap)
    return true
}

/// 直接把一段文字（含中文）打进当前焦点位置。
/// 走 CGEvent 的 Unicode 字符串通道，不经过输入法，所以「语音识别结果」会原样落到光标处；
/// 每段最多 16 个 UTF-16 单元，且按字符分片（避免拆开代理对/组合字符）。
///
/// 两个必须的细节（实测 Chrome）：
///   1. 每次都用独立的私有事件源，共用 hidSystemState 时，前面注入的按键会让
///      随后的纯 Unicode 事件被当成「同一个键重复」而丢掉；
///   2. keyUp 不要再挂 Unicode 字符串，只留 keyDown 携带，否则会被重复插入。
func typeText(_ text: String) {
    guard !text.isEmpty else { return }
    let source = CGEventSource(stateID: .privateState) ?? eventSource

    func post(_ units: [UniChar]) {
        guard !units.isEmpty else { return }
        units.withUnsafeBufferPointer { buffer in
            guard let base = buffer.baseAddress else { return }
            if let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true) {
                down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: base)
                down.post(tap: .cghidEventTap)
            }
            if let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) {
                up.post(tap: .cghidEventTap)
            }
        }
        usleep(4_000)
    }

    var chunk: [UniChar] = []
    for character in text {
        let units = Array(String(character).utf16)
        if chunk.count + units.count > 16 {
            post(chunk)
            chunk.removeAll(keepingCapacity: true)
        }
        chunk.append(contentsOf: units)
    }
    post(chunk)
}

// MARK: - 应用与窗口

var iconCache: [String: String] = [:]

func iconBase64(for app: NSRunningApplication, size: CGFloat = 72) -> String? {
    let cacheKey = "\(app.bundleIdentifier ?? "pid")@\(Int(size)):\(app.processIdentifier)"
    if let cached = iconCache[cacheKey] { return cached }
    guard let image = app.icon else { return nil }

    let target = NSSize(width: size, height: size)
    let canvas = NSImage(size: target)
    canvas.lockFocus()
    NSGraphicsContext.current?.imageInterpolation = .high
    image.draw(in: NSRect(origin: .zero, size: target),
               from: NSRect(origin: .zero, size: image.size),
               operation: .sourceOver,
               fraction: 1.0)
    canvas.unlockFocus()

    guard let tiff = canvas.tiffRepresentation,
          let rep = NSBitmapImageRep(data: tiff),
          let png = rep.representation(using: .png, properties: [:]) else { return nil }
    let encoded = png.base64EncodedString()
    iconCache[cacheKey] = encoded
    return encoded
}

func listApps() -> [[String: Any]] {
    let apps = NSWorkspace.shared.runningApplications.filter {
        $0.activationPolicy == .regular && !$0.isTerminated
    }

    var result: [[String: Any]] = []
    for app in apps {
        var item: [String: Any] = [
            "pid": Int(app.processIdentifier),
            "name": app.localizedName ?? "未知应用",
            "active": app.isActive,
            "hidden": app.isHidden,
        ]
        if let bundleId = app.bundleIdentifier { item["bundleId"] = bundleId }
        if let icon = iconBase64(for: app) { item["icon"] = icon }
        result.append(item)
    }
    // 前台应用排最前，其余按名称排序，保证手机端刷新时列表不跳动。
    result.sort { a, b in
        let aActive = a["active"] as? Bool ?? false
        let bActive = b["active"] as? Bool ?? false
        if aActive != bActive { return aActive }
        return (a["name"] as? String ?? "") < (b["name"] as? String ?? "")
    }
    return result
}

/// 用 Accessibility 把应用的窗口提上来（含取消最小化）。
/// 没授辅助功能权限时静默跳过，activate 仍然有效。
func raiseWindows(pid: pid_t) {
    guard AXIsProcessTrusted() else { return }
    let appElement = AXUIElementCreateApplication(pid)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &value) == .success,
          let windows = value as? [AXUIElement] else { return }

    for window in windows {
        var minimized: CFTypeRef?
        if AXUIElementCopyAttributeValue(window, kAXMinimizedAttribute as CFString, &minimized) == .success,
           let isMinimized = minimized as? Bool, isMinimized {
            AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
    }
    if let first = windows.first {
        AXUIElementPerformAction(first, kAXRaiseAction as CFString)
    }
}

func waitForFrontmost(pid: pid_t, timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return true }
        usleep(50_000)
    }
    return NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
}

/// 把应用切到前台。activate 是异步生效的，从后台进程发起还可能被系统忽略，
/// 所以这里叠加 AX 置前台 + 轮询确认，最后用 LaunchServices 兜底。
func activateApp(pid: pid_t) -> Bool {
    guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
    if app.isHidden { app.unhide() }

    if AXIsProcessTrusted() {
        let element = AXUIElementCreateApplication(pid)
        AXUIElementSetAttributeValue(element, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    }
    _ = app.activate(options: [.activateAllWindows])
    raiseWindows(pid: pid)

    if waitForFrontmost(pid: pid, timeout: 0.9) { return true }

    if let url = app.bundleURL {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        var finished = false
        NSWorkspace.shared.openApplication(at: url, configuration: configuration) { _, _ in
            finished = true
        }
        let deadline = Date().addingTimeInterval(1.5)
        while !finished && Date() < deadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
    }
    return waitForFrontmost(pid: pid, timeout: 0.8)
}

func frontmostApp() -> [String: Any]? {
    guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
    return [
        "pid": Int(app.processIdentifier),
        "name": app.localizedName ?? "",
        "bundleId": app.bundleIdentifier ?? "",
    ]
}

func status() -> [String: Any] {
    let bounds = displayUnion()
    let cursor = cursorLocation()
    var payload: [String: Any] = [
        "trusted": accessibilityTrusted(),
        // 两个原始值都给出来，界面可以解释「为什么判定为可用/不可用」
        "axTrusted": AXIsProcessTrusted(),
        "postAccess": postEventAccess(),
        "displays": [
            "x": bounds.origin.x, "y": bounds.origin.y,
            "width": bounds.width, "height": bounds.height,
        ],
        "cursor": ["x": cursor.x, "y": cursor.y],
        "heldButton": heldButton.rawValue,
    ]
    if let front = frontmostApp() { payload["frontmost"] = front }
    return payload
}

// MARK: - 主循环

emit(["event": "ready", "pid": Int(getpid()), "trusted": accessibilityTrusted()])

while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }

    guard let data = trimmed.data(using: .utf8),
          let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        emitError(id: nil, "invalid json")
        continue
    }

    let id = message["id"] as? Int
    let cmd = message["cmd"] as? String ?? ""

    switch cmd {
    case "status":
        emit(reply(id, status().merging(["ok": true]) { _, new in new }))

    case "permission":
        emit(reply(id, ["ok": true, "trusted": accessibilityTrusted(),
                        "axTrusted": AXIsProcessTrusted(), "postAccess": postEventAccess()]))

    case "requestPermission":
        requestAccessibility(prompt: true)
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
        emit(reply(id, ["ok": true, "trusted": accessibilityTrusted()]))

    case "move":
        moveCursor(dx: (message["dx"] as? Double) ?? 0, dy: (message["dy"] as? Double) ?? 0)
        ack(id)

    case "scroll":
        scroll(dx: (message["dx"] as? Double) ?? 0,
               dy: (message["dy"] as? Double) ?? 0,
               phase: message["phase"] as? String)
        ack(id)

    case "click":
        let button = HeldButton(rawValue: message["button"] as? String ?? "left") ?? .left
        let count = (message["count"] as? Int) ?? 1
        let state = (message["state"] as? Int) ?? 1
        click(button, count: count, baseState: Int64(max(state, 1)))
        ack(id)

    case "text":
        let text = message["text"] as? String ?? ""
        typeText(text)
        ack(id, ["ok": true, "chars": text.count])

    case "down":
        let button = HeldButton(rawValue: message["button"] as? String ?? "left") ?? .left
        ack(id, ["ok": mouseDown(button)])

    case "up":
        let button = HeldButton(rawValue: message["button"] as? String ?? "left") ?? .left
        ack(id, ["ok": mouseUp(button)])

    case "key":
        let combo = message["combo"] as? String ?? ""
        let ok = sendKey(combo: combo)
        if ok {
            ack(id)
        } else {
            emitError(id: id, "unknown key combo: \(combo)")
        }

    case "apps":
        emit(reply(id, ["ok": true, "apps": listApps()]))

    case "activate":
        let pid = pid_t((message["pid"] as? Int) ?? 0)
        let ok = activateApp(pid: pid)
        var payload = reply(id, ["ok": ok])
        if let front = frontmostApp() { payload["frontmost"] = front }
        emit(payload)

    case "ping":
        emit(reply(id, ["ok": true, "pong": true]))

    default:
        emitError(id: id, "unknown command: \(cmd)")
    }
}
