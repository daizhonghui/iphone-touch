import AppKit
import ApplicationServices
import Combine
import Foundation

/// 已配对设备（公开 id 来自服务端，界面不接触会话 token）
struct PairedDevice: Identifiable, Equatable {
    let id: String
    let name: String
    let ip: String
    let pairedAt: Date
    let lastSeen: Date
    let connected: Bool
}

/// 正在等待确认的新设备
struct PairRequest: Identifiable, Equatable {
    let id: String
    let name: String
    let ip: String
    let at: Date
}

/// 宿主 App 的进程管家：拉起内置 Node 服务、解析它输出的状态行、
/// 轮询健康检查，并在退出时把服务和原生 helper 一起收掉。
final class ServiceController: ObservableObject {
    enum Phase: Equatable {
        case starting
        case running
        case failed(String)

        var isFailed: Bool {
            if case .failed = self { return true }
            return false
        }
    }

    @Published private(set) var phase: Phase = .starting
    @Published private(set) var pairURL: String?
    @Published private(set) var hostName: String = "Mac"
    /// 原生 helper 的「实际注入能力」：能投递事件就是可用（TCC 对子进程按 responsible process 判定）
    @Published private(set) var trusted = false
    @Published private(set) var pairedDevices = 0
    @Published private(set) var devices: [PairedDevice] = []
    @Published private(set) var pairRequests: [PairRequest] = []

    /// 实际监听端口：默认 8788，被占用时服务会自动往后找，这里跟着它变
    @Published private(set) var port: String

    private var process: Process?
    private var pipe = Pipe()
    private var buffer = ""
    private var pollTimer: Timer?
    private var startupWatchdog: DispatchWorkItem?
    private var logHandle: FileHandle?
    private var stopped = false
    /// 上一次已经弹过提醒的请求 id，避免同一条请求反复抢焦点
    private var announcedRequestId: String?

    init() {
        port = ProcessInfo.processInfo.environment["TOUCHPAD_PORT"] ?? "8788"
        NotificationCenter.default.addObserver(
            forName: NSApplication.willTerminateNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.stop()
        }
    }

    // MARK: - 路径

    private var resourcesURL: URL? { Bundle.main.resourceURL }

    private var nodeURL: URL? { resourcesURL?.appendingPathComponent("bin/node") }

    private var serverEntry: URL? {
        resourcesURL?.appendingPathComponent("app/server/index.js")
    }

    static var supportDirectory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        return base.appendingPathComponent("PhoneTouchpad", isDirectory: true)
    }

    // MARK: - 生命周期

    func start() {
        guard process == nil else { return }
        stopped = false
        phase = .starting

        guard let nodeURL, let serverEntry,
              FileManager.default.isExecutableFile(atPath: nodeURL.path),
              FileManager.default.fileExists(atPath: serverEntry.path) else {
            phase = .failed("应用内置的服务文件不完整，请重新安装。")
            return
        }

        let support = Self.supportDirectory
        try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        openLog(at: support.appendingPathComponent("server.log"))

        let task = Process()
        task.executableURL = nodeURL
        task.arguments = [serverEntry.path]
        task.currentDirectoryURL = serverEntry.deletingLastPathComponent()

        var environment = ProcessInfo.processInfo.environment
        environment["PORT"] = port
        environment["HOST"] = "0.0.0.0"
        environment["TOUCHPAD_DATA_DIR"] = support.path
        // 让服务知道自己的父进程是谁：App 被强杀时服务会自己退出，不留孤儿进程
        environment["TOUCHPAD_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        environment["PATH"] = environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        task.environment = environment

        pipe = Pipe()
        task.standardOutput = pipe
        task.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty, let text = String(data: data, encoding: .utf8) else { return }
            DispatchQueue.main.async { self?.ingest(text) }
        }

        task.terminationHandler = { [weak self] finished in
            DispatchQueue.main.async {
                guard let self, !self.stopped else { return }
                self.process = nil
                self.stopPolling()
                let base = Int(self.port) ?? 8788
                self.phase = .failed("服务进程已退出（code \(finished.terminationStatus)）。"
                    + "服务会自动尝试 \(base)~\(base + 9) 之间的空闲端口，全部失败才会停在这里。")
            }
        }

        do {
            try task.run()
            process = task
        } catch {
            phase = .failed("无法启动内置服务：\(error.localizedDescription)")
            return
        }

        startPolling()
        scheduleStartupWatchdog()
    }

    func stop() {
        stopped = true
        stopPolling()
        startupWatchdog?.cancel()
        pipe.fileHandleForReading.readabilityHandler = nil
        if let process, process.isRunning {
            process.terminate() // SIGTERM，服务会自己关掉 helper
        }
        process = nil
        logHandle?.closeFile()
        logHandle = nil
    }

    func restart() {
        stop()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            self?.start()
        }
    }

    // MARK: - 状态行解析

    private func ingest(_ text: String) {
        appendLog(text)
        buffer += text
        while let newline = buffer.firstIndex(of: "\n") {
            let line = String(buffer[buffer.startIndex..<newline])
            buffer = String(buffer[buffer.index(after: newline)...])
            handle(line: line)
        }
    }

    private func handle(line: String) {
        let prefix = "[touchpad] "
        guard line.hasPrefix(prefix) else { return }
        let parts = line.dropFirst(prefix.count).split(separator: " ", maxSplits: 1).map(String.init)
        guard parts.count == 2 else { return }

        switch parts[0] {
        case "listening":
            // 服务可能因端口占用回退到 8789/8790…，从这里拿到真实端口，后面的轮询都跟着走
            if let value = parts.dropFirst().first, let actual = URL(string: value)?.port {
                port = String(actual)
            }
            if phase == .starting { phase = .running }
        case "pair":
            pairURL = parts[1]
        case "trusted":
            trusted = (parts[1] == "true")
        case "devices":
            pairedDevices = Int(parts[1]) ?? 0
        case "host":
            hostName = parts[1]
        case "paired":
            pairedDevices = Int(parts[1]) ?? pairedDevices
        default:
            break
        }
    }

    // MARK: - 健康检查轮询

    private func startPolling() {
        stopPolling()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            self?.pollHealth()
        }
        pollHealth()
    }

    private func stopPolling() {
        pollTimer?.invalidate()
        pollTimer = nil
    }

    private func pollHealth() {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/health") else { return }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        URLSession.shared.dataTask(with: request) { [weak self] data, _, _ in
            guard let data,
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
            DispatchQueue.main.async {
                guard let self else { return }
                self.pairedDevices = object["pairedDevices"] as? Int ?? 0
                self.trusted = object["trusted"] as? Bool ?? false
                if let host = object["host"] as? String, !host.isEmpty { self.hostName = host }
                if self.phase == .starting { self.phase = .running }
            }
        }.resume()
        pollDevices()
    }

    // MARK: - 设备列表与配对确认

    private func pollDevices() {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/devices") else { return }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        URLSession.shared.dataTask(with: request) { [weak self] data, _, _ in
            guard let data,
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }

            let date = { (value: Any?) -> Date in
                let ms = (value as? Double) ?? Double(value as? Int ?? 0)
                return Date(timeIntervalSince1970: ms / 1000)
            }

            let devices = (object["devices"] as? [[String: Any]] ?? []).compactMap { item -> PairedDevice? in
                guard let id = item["id"] as? String else { return nil }
                return PairedDevice(
                    id: id,
                    name: item["name"] as? String ?? "手机",
                    ip: item["ip"] as? String ?? "",
                    pairedAt: date(item["pairedAt"]),
                    lastSeen: date(item["lastSeen"]),
                    connected: item["connected"] as? Bool ?? false
                )
            }

            let requests = (object["pending"] as? [[String: Any]] ?? []).compactMap { item -> PairRequest? in
                guard let id = item["id"] as? String else { return nil }
                return PairRequest(
                    id: id,
                    name: item["name"] as? String ?? "手机",
                    ip: item["ip"] as? String ?? "",
                    at: date(item["at"])
                )
            }

            DispatchQueue.main.async {
                guard let self else { return }
                self.devices = devices
                self.pairRequests = requests
                self.pairedDevices = devices.count
                self.announceIfNeeded(requests)
            }
        }.resume()
    }

    /// 有新手机在等确认时把窗口拉到前面：否则用户可能一直没看到，手机端只能干等到超时
    private func announceIfNeeded(_ requests: [PairRequest]) {
        guard let latest = requests.last, latest.id != announcedRequestId else { return }
        announcedRequestId = latest.id
        NSApp.activate(ignoringOtherApps: true)
        NSSound.beep()
    }

    func approve(_ id: String) { post(action: "approve", id: id) }
    func reject(_ id: String) { post(action: "reject", id: id) }
    func disconnect(_ id: String) { post(action: "disconnect", id: id) }
    func remove(_ id: String) { post(action: "remove", id: id) }

    private func post(action: String, id: String) {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/devices/\(action)") else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["id": id])
        request.timeoutInterval = 3
        URLSession.shared.dataTask(with: request) { [weak self] _, _, _ in
            DispatchQueue.main.async {
                self?.pollDevices()
                self?.pollHealthOnly()
            }
        }.resume()
    }

    /// 只刷新健康数据（设备操作后立刻反映在线数量），不重复拉设备列表
    private func pollHealthOnly() {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/health") else { return }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        URLSession.shared.dataTask(with: request) { [weak self] data, _, _ in
            guard let data,
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
            DispatchQueue.main.async {
                guard let self else { return }
                self.trusted = object["trusted"] as? Bool ?? self.trusted
                if let host = object["host"] as? String, !host.isEmpty { self.hostName = host }
            }
        }.resume()
    }

    private func scheduleStartupWatchdog() {
        startupWatchdog?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.phase == .starting else { return }
            self.phase = .failed("服务 15 秒内没有就绪，请点「重试」。")
        }
        startupWatchdog = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: work)
    }

    // MARK: - 权限

    /// 只以「实际能不能注入」为准：能注入就完全不提示
    var permissionOK: Bool { trusted }

    /// 唯一入口（去授权 = 清理失效记录 + 重新发起授权 + 打开设置）：
    /// ad-hoc 重签名会让旧记录失效（列表里勾着却不生效），所以先 tccutil 清掉再重新登记。
    func grantAccessibility() {
        for client in ["com.phonetouchpad.app", "touchpad-helper"] {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/tccutil")
            proc.arguments = ["reset", "Accessibility", client]
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
            guard (try? proc.run()) != nil else { continue }
            proc.waitUntilExit()
        }

        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
        pollSoon()
    }

    /// 授权后不用手动刷新：轮询到「能注入」时卡片自己消失
    private func pollSoon() {
        for delay in [0.4, 1.2, 2.4, 4.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.pollHealth()
            }
        }
    }

    // MARK: - 杂项

    private func openLog(at url: URL) {
        logHandle?.closeFile()
        if !FileManager.default.fileExists(atPath: url.path) {
            FileManager.default.createFile(atPath: url.path, contents: nil)
        }
        logHandle = try? FileHandle(forWritingTo: url)
        logHandle?.seekToEndOfFile()
    }

    private func appendLog(_ text: String) {
        guard let logHandle, let data = text.data(using: .utf8) else { return }
        logHandle.write(data)
    }
}
