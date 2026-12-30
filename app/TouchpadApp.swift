import AppKit
import CoreImage
import SwiftUI

// MARK: - 配色

private enum Theme {
    static let background = Color(red: 0.043, green: 0.059, blue: 0.078)
    static let panel = Color(red: 0.078, green: 0.106, blue: 0.141)
    static let panelAlt = Color(red: 0.106, green: 0.141, blue: 0.184)
    static let line = Color(red: 0.141, green: 0.188, blue: 0.239)
    static let text = Color(red: 0.910, green: 0.933, blue: 0.965)
    static let muted = Color(red: 0.498, green: 0.561, blue: 0.639)
    static let accent = Color(red: 0.302, green: 0.831, blue: 0.675)
    static let warn = Color(red: 1.0, green: 0.706, blue: 0.329)
    static let danger = Color(red: 1.0, green: 0.420, blue: 0.420)
}

// MARK: - 应用入口

@main
struct PhoneTouchApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var service = ServiceController()

    var body: some Scene {
        WindowGroup("手机触控板") {
            ContentView()
                .environmentObject(service)
                .frame(width: 420)
                .task { service.start() }
        }
        .windowResizability(.contentSize)
        .commands {
            CommandGroup(replacing: .newItem) {}
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // 不在启动时抢焦点：窗口压在别人上面时，手机端的单击会点在窗口上，看起来像「点了没反应」。
        // 只有出现新的配对请求时才主动把窗口拉到最前（见 ServiceController.announceIfNeeded）。
    }
}

// MARK: - 主界面

struct ContentView: View {
    @EnvironmentObject private var service: ServiceController

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header

            if case let .failed(message) = service.phase {
                failureCard(message)
            }

            if !service.permissionOK && !service.phase.isFailed {
                permissionCard
            }

            if !service.pairRequests.isEmpty {
                pairRequestCard
            }

            if let url = service.pairURL {
                qrCard(url: url)
            } else {
                placeholderCard
            }

            deviceCard

            footer
        }
        .padding(20)
        .frame(width: 420)
        .background(Theme.background)
        .preferredColorScheme(.dark)
    }

    // MARK: 顶部状态

    private var header: some View {
        HStack(spacing: 10) {
            Image(systemName: "hand.point.up.left.fill")
                .font(.system(size: 20, weight: .semibold))
                .foregroundStyle(Theme.accent)

            VStack(alignment: .leading, spacing: 2) {
                Text("手机触控板")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Theme.text)
                Text(statusText)
                    .font(.system(size: 12))
                    .foregroundStyle(Theme.muted)
            }

            Spacer()

            Circle()
                .fill(statusColor)
                .frame(width: 9, height: 9)
                .shadow(color: statusColor.opacity(0.8), radius: 5)

            Button {
                service.restart()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 12, weight: .semibold))
            }
            .buttonStyle(.plain)
            .foregroundStyle(Theme.muted)
            .help("重启服务")
            .handCursor()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(Theme.panel, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
    }

    private var statusText: String {
        switch service.phase {
        case .starting:
            return "正在启动服务…"
        case .failed:
            return "服务未运行"
        case .running:
            // 只报端口，不把局域网 IP 摊在标题上
            return "\(service.hostName) · 已连接 \(service.pairedDevices) 台手机 · 端口 \(service.port)"
        }
    }

    private var statusColor: Color {
        switch service.phase {
        case .starting: return Theme.warn
        case .failed: return Theme.danger
        case .running: return Theme.accent
        }
    }

    // MARK: 权限引导

    private var permissionCard: some View {
        HStack(spacing: 10) {
            Label("需要辅助功能授权", systemImage: "exclamationmark.triangle.fill")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(Theme.warn)

            Spacer(minLength: 8)

            Button("去授权") { service.grantAccessibility() }
                .buttonStyle(PillButtonStyle(kind: .primary))
                .handCursor()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.warn.opacity(0.35), lineWidth: 1))
    }

    // MARK: 配对确认

    private var pairRequestCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("有新设备请求连接", systemImage: "lock.shield.fill")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(Theme.warn)

            ForEach(service.pairRequests) { request in
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text(request.name)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(Theme.text)
                        Text(request.ip)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(Theme.muted)
                        Spacer()
                        Text(relative(request.at))
                            .font(.system(size: 10.5))
                            .foregroundStyle(Theme.muted)
                    }

                    Text("首次连接需要你确认：只有点「允许」，这台手机才会被记住。")
                        .font(.system(size: 11))
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)

                    HStack(spacing: 8) {
                        Button("允许") { service.approve(request.id) }
                            .buttonStyle(PillButtonStyle(kind: .primary))
                            .handCursor()
                        Button("拒绝") { service.reject(request.id) }
                            .buttonStyle(PillButtonStyle(kind: .ghost))
                            .handCursor()
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.panelAlt, in: RoundedRectangle(cornerRadius: 10))
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.warn.opacity(0.35), lineWidth: 1))
    }

    // MARK: 已配对设备

    private var deviceCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Label("已配对设备", systemImage: "iphone.gen3")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.text)
                Spacer()
                Text("\(service.devices.count) 台")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(Theme.muted)
            }

            if service.devices.isEmpty {
                Text("还没有设备：手机扫码后在这里点「允许」。")
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.muted)
                    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
            } else {
                ScrollView(.vertical) {
                    VStack(spacing: 6) {
                        ForEach(service.devices) { device in
                            deviceRow(device)
                        }
                    }
                    .padding(.vertical, 2)
                    .padding(.trailing, 2)
                }
                // 给下限而不是只给上限：窗口内容变多时列表不会被压扁；
                // 上限保证设备多了以后内部滚动，而不是把窗口撑高
                .frame(minHeight: 100, maxHeight: 170)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.panel, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
    }

    private func deviceRow(_ device: PairedDevice) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Circle()
                .fill(device.connected ? Theme.accent : Theme.muted.opacity(0.4))
                .frame(width: 7, height: 7)

            VStack(alignment: .leading, spacing: 3) {
                Text(device.name)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                // 只显示相对时间；IP 不进界面（服务端日志里保留了）
                Text(relative(device.lastSeen))
                    .font(.system(size: 10))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }
            // 两行文字必须按内容取高，不能被外层压扁（之前出现下半行被裁掉就是这个原因）
            .fixedSize(horizontal: false, vertical: true)
            .layoutPriority(1)

            Spacer(minLength: 6)

            if device.connected {
                rowButton("断开", systemImage: "bolt.slash", tint: Theme.muted) {
                    service.disconnect(device.id)
                }
            }
            rowButton("移除", systemImage: "trash", tint: Theme.danger) {
                service.remove(device.id)
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.panelAlt, in: RoundedRectangle(cornerRadius: 9))
        .overlay(RoundedRectangle(cornerRadius: 9).stroke(Theme.line.opacity(0.7), lineWidth: 1))
    }

    private func rowButton(_ title: String, systemImage: String, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 3) {
                Image(systemName: systemImage).font(.system(size: 9.5, weight: .semibold))
                Text(title).font(.system(size: 10.5, weight: .medium))
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(tint.opacity(0.14), in: Capsule())
            .foregroundStyle(tint)
        }
        .buttonStyle(.plain)
        .handCursor()
        .help(title == "移除" ? "移除后这台手机需要重新扫码配对" : "断开当前连接（保留配对记录）")
    }

    /// 「最近活跃」的人话版本
    private func relative(_ date: Date) -> String {
        let seconds = max(0, Date().timeIntervalSince(date))
        if seconds < 45 { return "刚刚活跃" }
        if seconds < 3600 { return "\(Int(seconds / 60)) 分钟前" }
        if seconds < 86_400 { return "\(Int(seconds / 3600)) 小时前" }
        return "\(Int(seconds / 86_400)) 天前"
    }

    // MARK: 二维码

    private func qrCard(url: String) -> some View {
        VStack(spacing: 12) {
            if let image = QRCodeRenderer.image(for: url) {
                Image(nsImage: image)
                    .interpolation(.none)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 232, height: 232)
                    .padding(14)
                    .background(Color.white, in: RoundedRectangle(cornerRadius: 14))
            }

            // 只提一条真正需要用户确认的外部条件，保持克制
            Text("手机与电脑需在同一个 Wi-Fi，或让电脑连手机热点")
                .font(.system(size: 11))
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
        }
        .padding(14)
        .frame(maxWidth: .infinity)
        .background(Theme.panel, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
    }

    private var placeholderCard: some View {
        VStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text("正在生成配对二维码…")
                .font(.system(size: 12))
                .foregroundStyle(Theme.muted)
        }
        .frame(maxWidth: .infinity)
        .frame(height: 309)
        .background(Theme.panel, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
    }

    // MARK: 失败提示

    private func failureCard(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("服务启动失败", systemImage: "xmark.octagon.fill")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(Theme.danger)
            Text(message)
                .font(.system(size: 11.5))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            Button("重试") { service.restart() }
                .buttonStyle(PillButtonStyle(kind: .primary))
                .handCursor()
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.danger.opacity(0.35), lineWidth: 1))
    }

    // MARK: 底部说明

    private var footer: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("手机连到与这台 Mac 相同的 Wi-Fi，扫码即可使用", systemImage: "wifi")
            Label("新手机首次连接需要在这里点「允许」；二维码一次性的，用过自动换新", systemImage: "lock.shield")
        }
        .font(.system(size: 11))
        .foregroundStyle(Theme.muted)
        .labelStyle(FooterLabelStyle())
    }
}

// MARK: - 小组件

extension View {
    /// macOS 上按钮默认是箭头光标；鼠标悬浮到可点击元素时换成小手指针。
    func handCursor() -> some View { modifier(HandCursorModifier()) }
}

private struct HandCursorModifier: ViewModifier {
    func body(content: Content) -> some View {
        content.onHover { inside in
            if inside {
                NSCursor.pointingHand.set()
            } else {
                NSCursor.arrow.set()
            }
        }
    }
}

private struct FooterLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6) {
            configuration.icon.frame(width: 14)
            configuration.title
        }
    }
}

struct PillButtonStyle: ButtonStyle {
    enum Kind { case primary, ghost }
    let kind: Kind

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12, weight: .semibold))
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(background(pressed: configuration.isPressed), in: Capsule())
            .foregroundStyle(kind == .primary ? Theme.background : Theme.text)
            .overlay {
                if kind == .ghost {
                    Capsule().stroke(Theme.line, lineWidth: 1)
                }
            }
    }

    private func background(pressed: Bool) -> Color {
        switch kind {
        case .primary: return pressed ? Theme.accent.opacity(0.75) : Theme.accent
        case .ghost: return pressed ? Theme.panelAlt : Color.clear
        }
    }
}

// MARK: - 二维码渲染

enum QRCodeRenderer {
    private static let context = CIContext()

    static func image(for string: String) -> NSImage? {
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(string.data(using: .utf8), forKey: "inputMessage")
        filter.setValue("H", forKey: "inputCorrectionLevel")
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)),
              let cgImage = context.createCGImage(output, from: output.extent) else { return nil }
        return NSImage(cgImage: cgImage, size: NSSize(width: cgImage.width, height: cgImage.height))
    }
}
