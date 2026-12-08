import Foundation

@main
struct RunnerStatusTests {
    struct Failure: Error, CustomStringConvertible {
        let description: String
    }

    static func main() throws {
        let cases: [(name: String, json: String, translation: String)] = [
            (
                "汉化错误保留原始提示",
                #"{"status":"error","translatedWindows":1,"lastError":"词库重新加载失败","subagentContext":{"targetTokens":64000,"active":true,"error":null,"message":""}}"#,
                "汉化遇到问题：词库重新加载失败"
            ),
            (
                "显示汉化窗口数",
                #"{"status":"running","translatedWindows":2,"lastError":null,"subagentContext":{"targetTokens":null,"active":false,"error":null,"message":"使用子代理默认上下文"}}"#,
                "已汉化 2 个窗口"
            ),
            (
                "等待窗口时忽略旧预算提醒",
                #"{"status":"waiting","translatedWindows":0,"lastError":null,"subagentContext":{"targetTokens":64000,"active":false,"error":null,"message":"已保存。正常退出 Antigravity 后，点击“Antigravity 汉化助手”图标启动。"}}"#,
                "运行中 · 等待 Antigravity 窗口"
            ),
            (
                "已连接但没有主窗口",
                #"{"status":"running","translatedWindows":0,"lastError":null,"subagentContext":{"targetTokens":64000,"active":true,"error":null,"message":""}}"#,
                "运行中 · 等待 Antigravity 窗口"
            ),
            (
                "旧预算错误不影响汉化状态",
                #"{"status":"running","translatedWindows":1,"lastError":null,"subagentContext":{"targetTokens":64000,"active":false,"error":"助手后端已断开","message":"已保存"}}"#,
                "已汉化 1 个窗口"
            ),
            (
                "无需预算状态即可读取汉化状态",
                #"{"status":"waiting","translatedWindows":0,"lastError":null}"#,
                "运行中 · 等待 Antigravity 窗口"
            ),
            (
                "停止后显示汉化已停止",
                #"{"status":"stopped","translatedWindows":0,"lastError":null,"subagentContext":{"targetTokens":64000,"active":false,"error":null,"message":"已保存"}}"#,
                "汉化助手已停止"
            ),
            (
                "兼容忽略旧预算字段的残缺负载",
                #"{"status":"running","translatedWindows":1,"lastError":null,"subagentContext":{"targetTokens":64000}}"#,
                "已汉化 1 个窗口"
            ),
        ]

        let decoder = JSONDecoder()
        for test in cases {
            let value = try decoder.decode(RunnerStatus.self, from: Data(test.json.utf8))
            guard value.menuTitle == test.translation else {
                throw Failure(description: "\(test.name)：得到 \(value.menuTitle)")
            }
            guard value.nativeChineseTitles == nil else {
                throw Failure(description: "旧版 runner 未报告标题状态时不能当作官方后端")
            }
        }

        let titleModes = [
            ("true", "waiting-for-app", 0, "会话标题 · 直接生成中文"),
            ("false", "connected", 1, "会话标题 · 由主窗口自动改为中文"),
            ("false", "connected", 0, "会话标题 · 等待主窗口连接"),
            ("null", "connected", 1, "会话标题 · 等待确认后端状态"),
        ]
        for (native, state, windows, expected) in titleModes {
            let json = #"{"status":"running","state":"\#(state)","translatedWindows":\#(windows),"nativeChineseTitles":\#(native)}"#
            let value = try decoder.decode(RunnerStatus.self, from: Data(json.utf8))
            guard value.titleModeDescription == expected else {
                throw Failure(description: "标题模式应显示“\(expected)”")
            }
        }
        let invalidStatuses = [
            #"{"state":"running","windows":2,"message":"旧格式错误"}"#,
            #"{"status":"running","lastError":null}"#,
            #"{"translatedWindows":1,"lastError":null}"#,
        ]
        for json in invalidStatuses {
            do {
                _ = try decoder.decode(RunnerStatus.self, from: Data(json.utf8))
                throw Failure(description: "缺少 runner 必填字段时不能补默认状态")
            } catch is DecodingError {
                // 汉化状态仍遵守 runner 的必填字段契约。
            }
        }

        try checkManualRestartMenu(decoder: decoder)
        try checkDesktopLifetime()
        print("RunnerStatus：\(cases.count) 个汉化状态场景、\(titleModes.count) 个标题模式、\(invalidStatuses.count) 个必填字段及桌面手动重启检查通过")
    }

    static func checkManualRestartMenu(decoder: JSONDecoder) throws {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        func date(_ offset: TimeInterval) -> Date { start.addingTimeInterval(offset) }
        func status(at offset: TimeInterval, state: String = "waiting-for-app", windows: Int = 0) throws -> RunnerStatus {
            let value: [String: Any] = [
                "status": state == "connected" ? "running" : "waiting",
                "state": state,
                "translatedWindows": windows,
                "discoveredAt": formatter.string(from: date(offset)),
            ]
            return try decoder.decode(RunnerStatus.self, from: JSONSerialization.data(withJSONObject: value))
        }

        let waiting = try status(at: 8)
        guard waiting.canOfferManualRestart(since: start, now: date(9)),
              !waiting.canOfferManualRestart(since: date(12), now: date(13)),
              !waiting.canOfferManualRestart(since: start, now: date(20)) else {
            throw Failure(description: "只有当前 Desktop 的近期探测才应提供重启菜单")
        }
        for (state, windows) in [("connected", 1), ("waiting-for-window", 0), ("waiting-for-app", 1)] {
            let value = try status(at: 8, state: state, windows: windows)
            guard !value.canOfferManualRestart(since: start, now: date(8)) else {
                throw Failure(description: "已汉化或已连接接口的 Desktop 应继续等待窗口")
            }
        }
    }

    static func checkDesktopLifetime() throws {
        let child = Process()
        let input = Pipe()
        child.executableURL = URL(fileURLWithPath: "/bin/sh")
        child.arguments = ["-c", "read line"]
        child.standardInput = input
        let beforeLaunch = Date()
        try child.run()
        defer {
            input.fileHandleForWriting.closeFile()
            child.waitUntilExit()
        }
        let pid = child.processIdentifier
        guard let launched = AntigravityRun.launchDate(of: pid),
              (beforeLaunch...Date()).contains(launched),
              !AntigravityRun.hasExited(pid: pid, launchedAt: launched) else {
            throw Failure(description: "应能读取未经 LaunchServices 启动的进程的启动时间")
        }
        input.fileHandleForWriting.write(Data("\n".utf8))
        child.waitUntilExit()
        guard AntigravityRun.hasExited(pid: pid, launchedAt: launched) else {
            throw Failure(description: "只有原进程退出后才允许手动重新启动 Desktop")
        }
    }
}
