// Sassy — a Saint Bernard desktop pet that is also a full Claude Code chat.
// Talks to the installed `claude` CLI over its stream-json protocol (same skills,
// MCP servers, CLAUDE.md and memory as the terminal). No dependencies.
import AppKit
import WebKit
import Carbon.HIToolbox
import UserNotifications

let home = NSHomeDirectory()
let statusDir = (home as NSString).appendingPathComponent(".claude-pet/sessions")
let answersDir = (home as NSString).appendingPathComponent(".claude-pet/answers")
let alivePath = (home as NSString).appendingPathComponent(".claude-pet/alive")
let replyHoldDir = (home as NSString).appendingPathComponent(".claude-pet/replyhold")
let repliesDir = (home as NSString).appendingPathComponent(".claude-pet/replies")
// Folder-wide "Reply from Sassy" flag; must match dir_flag() in sassy-hook.py.
func replyHoldDirFlag(_ cwd: String) -> String {
    // per Unicode scalar, like Python's re on a str
    let enc = String(String.UnicodeScalarView(cwd.unicodeScalars.map {
        (("a"..."z").contains($0) || ("A"..."Z").contains($0) || ("0"..."9").contains($0)) ? $0 : "-" }))
    return "\(replyHoldDir)/dir-\(enc)"
}

// MARK: - Login-shell environment (GUI apps don't inherit ~/.zshrc: PATH, CA bundle, proxies…)
enum ShellEnv {
    static var env: [String: String] = ProcessInfo.processInfo.environment
    static var ready = false
    static var waiters: [() -> Void] = []

    static func load() {
        DispatchQueue.global(qos: .userInitiated).async {
            var e = ProcessInfo.processInfo.environment
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/zsh")
            p.arguments = ["-lic", "printf '__SASSY_ENV__'; /usr/bin/env -0"]
            let pipe = Pipe()
            p.standardOutput = pipe
            p.standardError = FileHandle.nullDevice
            p.standardInput = FileHandle.nullDevice
            if (try? p.run()) != nil {
                DispatchQueue.global().asyncAfter(deadline: .now() + 10) { if p.isRunning { p.terminate() } }
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                p.waitUntilExit()
                if let s = String(data: data, encoding: .utf8), let r = s.range(of: "__SASSY_ENV__") {
                    for item in s[r.upperBound...].split(separator: "\0") {
                        if let eq = item.firstIndex(of: "=") {
                            e[String(item[..<eq])] = String(item[item.index(after: eq)...])
                        }
                    }
                }
            }
            for k in ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "TERM_PROGRAM", "TERM_SESSION_ID"] {
                e.removeValue(forKey: k)
            }
            var parts = (e["PATH"] ?? "").split(separator: ":").map(String.init)
            for x in ["\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] where !parts.contains(x) {
                parts.append(x)
            }
            e["PATH"] = parts.joined(separator: ":")
            e["__CFBundleIdentifier"] = Bundle.main.bundleIdentifier ?? "com.sassy.pet"
            DispatchQueue.main.async {
                env = e
                ready = true
                let w = waiters
                waiters = []
                w.forEach { $0() }
            }
        }
    }

    static func whenReady(_ f: @escaping () -> Void) { if ready { f() } else { waiters.append(f) } }

    static func which(_ name: String) -> String? {
        for dir in (env["PATH"] ?? "").split(separator: ":") {
            let p = "\(dir)/\(name)"
            if FileManager.default.isExecutableFile(atPath: p) { return p }
        }
        let fallback = "\(home)/.local/bin/\(name)"
        return FileManager.default.isExecutableFile(atPath: fallback) ? fallback : nil
    }
}

// MARK: - One `claude -p` stream-json process
final class ClaudeSession {
    private var proc: Process?
    private var inH: FileHandle?
    private var buf = Data()
    private var errTail = Data()
    private var gen = 0
    private var stopping = false
    private var counter = 0
    var onLine: ((String, [String: Any]) -> Void)?
    var onExit: ((Int32, String, Bool) -> Void)?
    var isRunning: Bool { proc?.isRunning == true }

    func start(claude: String, cwd: String, extra: [String], env: [String: String]) throws {
        stop()
        gen += 1
        let myGen = gen
        let p = Process()
        p.executableURL = URL(fileURLWithPath: claude)
        p.arguments = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                       "--include-partial-messages", "--permission-prompts", "host",
                       "--permission-prompt-tool", "stdio"] + extra
        p.currentDirectoryURL = URL(fileURLWithPath: cwd)
        p.environment = env
        let i = Pipe(), o = Pipe(), e = Pipe()
        p.standardInput = i
        p.standardOutput = o
        p.standardError = e
        buf = Data()
        errTail = Data()
        stopping = false
        o.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData
            if d.isEmpty { h.readabilityHandler = nil; return }
            DispatchQueue.main.async { self?.consume(d, myGen) }
        }
        e.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData
            if d.isEmpty { h.readabilityHandler = nil; return }
            DispatchQueue.main.async {
                guard let s = self, s.gen == myGen else { return }
                s.errTail.append(d)
                if s.errTail.count > 6000 { s.errTail = Data(s.errTail.suffix(6000)) }
            }
        }
        p.terminationHandler = { [weak self] pr in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                guard let s = self, s.gen == myGen else { return }
                let err = String(data: s.errTail, encoding: .utf8) ?? ""
                s.proc = nil
                s.inH = nil
                s.onExit?(pr.terminationStatus, err, s.stopping)
            }
        }
        try p.run()
        proc = p
        inH = i.fileHandleForWriting
    }

    private func consume(_ d: Data, _ g: Int) {
        guard g == gen else { return }
        buf.append(d)
        while let nl = buf.firstIndex(of: 0x0A) {
            let lineData = buf.subdata(in: buf.startIndex..<nl)
            buf.removeSubrange(buf.startIndex...nl)
            guard let line = String(data: lineData, encoding: .utf8), !line.isEmpty,
                  let obj = (try? JSONSerialization.jsonObject(with: lineData)) as? [String: Any] else { continue }
            onLine?(line, obj)
        }
    }

    @discardableResult
    func write(_ obj: [String: Any]) -> Bool {
        guard let h = inH, var data = try? JSONSerialization.data(withJSONObject: obj) else { return false }
        data.append(0x0A)
        do { try h.write(contentsOf: data); return true } catch { return false }
    }

    func sendUser(_ content: Any) {
        write(["type": "user", "message": ["role": "user", "content": content]])
    }

    @discardableResult
    func control(_ request: [String: Any]) -> String {
        counter += 1
        let id = "sassy-\(counter)"
        write(["type": "control_request", "request_id": id, "request": request])
        return id
    }

    func respond(_ requestId: String, _ response: [String: Any]) {
        write(["type": "control_response",
               "response": ["subtype": "success", "request_id": requestId, "response": response]])
    }

    func respondError(_ requestId: String, _ msg: String) {
        write(["type": "control_response",
               "response": ["subtype": "error", "request_id": requestId, "error": msg]])
    }

    func stop() {
        guard let p = proc else { return }
        stopping = true
        try? inH?.close()
        inH = nil
        if p.isRunning { p.terminate() }
        proc = nil
        gen += 1
    }
}

// MARK: - Transparent click/drag layer over the pet
final class DragView: NSView {
    var onClick: (() -> Void)?
    var onRightClick: ((NSEvent) -> Void)?
    var onDragEnd: (() -> Void)?
    var onHover: ((Bool) -> Void)?
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach { removeTrackingArea($0) }
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func mouseEntered(with e: NSEvent) { onHover?(true) }
    override func mouseExited(with e: NSEvent) { onHover?(false) }
    private var startMouse = NSPoint.zero, startOrigin = NSPoint.zero, moved = false
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with e: NSEvent) {
        startMouse = NSEvent.mouseLocation
        startOrigin = window?.frame.origin ?? .zero
        moved = false
    }
    override func mouseDragged(with e: NSEvent) {
        let p = NSEvent.mouseLocation
        let dx = p.x - startMouse.x, dy = p.y - startMouse.y
        if abs(dx) + abs(dy) > 3 { moved = true }
        if moved { window?.setFrameOrigin(NSPoint(x: startOrigin.x + dx, y: startOrigin.y + dy)) }
    }
    override func mouseUp(with e: NSEvent) { if moved { onDragEnd?() } else { onClick?() } }
    override func rightMouseDown(with e: NSEvent) { onRightClick?(e) }
    /// Areas (in this view's coordinates) where the web page handles the mouse: the dream hub cards, the count badge.
    var passRects: [NSRect] = []
    override func hitTest(_ point: NSPoint) -> NSView? {
        let p = convert(point, from: superview)
        if passRects.contains(where: { $0.contains(p) }) { return nil }
        return super.hitTest(point)
    }
}

final class ChatWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
    /// Fires when the chat is shown or hidden, so the pet can shrink while it's open.
    var onShown: ((Bool) -> Void)?
    override func makeKeyAndOrderFront(_ sender: Any?) { super.makeKeyAndOrderFront(sender); onShown?(true) }
    override func orderOut(_ sender: Any?) { super.orderOut(sender); onShown?(false) }
}

func jsLit(_ s: String) -> String {
    let d = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
    let arr = String(data: d, encoding: .utf8) ?? "[\"\"]"
    return String(arr.dropFirst().dropLast())
}

func jsonString(_ o: Any) -> String {
    guard let d = try? JSONSerialization.data(withJSONObject: o) else { return "{}" }
    return String(data: d, encoding: .utf8) ?? "{}"
}

// MARK: - Happy puppy woof, synthesized (original sound, no samples): "arf! arf! yip!"
enum Woof {
    static let rate = 44100.0

    /// One bark: pitch contour f0 (Hz) at start/peak/end, run through puppy-sized vocal formants.
    static func bark(_ dur: Double, f0a: Double, f0b: Double, f0c: Double, f1: Double, f2: Double, gain: Double,
                      vibHz: Double = 28, vibDepth: Double = 0.025, sustain: Bool = false, breath: Double = 0.35) -> [Double] {
        let n = Int(dur * rate)
        var out = [Double](repeating: 0, count: n)
        var phase = 0.0, hp = 0.0, lastNoise = 0.0
        var rng = SystemRandomNumberGenerator()
        for i in 0..<n {
            let t = Double(i) / rate, x = t / dur
            // rise quickly to the peak pitch, then fall (a happy, bouncy "arf")
            let f0 = x < 0.3 ? f0a + (f0b - f0a) * (x / 0.3) : f0b + (f0c - f0b) * ((x - 0.3) / 0.7)
            let vib = 1 + vibDepth * sin(2 * .pi * vibHz * t)
            phase += 2 * .pi * f0 * vib / rate
            var s = 0.0
            for k in 1...14 {
                let f = Double(k) * f0
                if f > 9000 { break }
                let w = exp(-pow((f - f1) / 420, 2)) + 0.65 * exp(-pow((f - f2) / 650, 2)) + 0.12 / Double(k)
                s += w * sin(Double(k) * phase)
            }
            // breathy onset: high-passed noise burst
            let r = Double.random(in: -1...1, using: &rng)
            hp = 0.85 * (hp + r - lastNoise)
            lastNoise = r
            let noiseEnv = exp(-t / 0.018)
            let env = sustain
                ? min(1, t / 0.04) * pow(sin(.pi * min(1, x)), 0.6)
                : min(1, t / 0.006) * pow(max(0, 1 - x), 1.6) * (0.6 + 0.4 * sin(.pi * min(1, x * 1.4)))
            out[i] = gain * (env * s + breath * noiseEnv * hp)
        }
        return out
    }

    static func makeWav() -> Data {
        var buf = [Double](repeating: 0, count: Int(0.78 * rate))
        func put(_ b: [Double], at sec: Double) {
            let o = Int(sec * rate)
            for (i, v) in b.enumerated() where o + i < buf.count { buf[o + i] += v }
        }
        put(bark(0.13, f0a: 620, f0b: 980, f0c: 560, f1: 1250, f2: 2700, gain: 1.0), at: 0.0)
        put(bark(0.12, f0a: 700, f0b: 1080, f0c: 640, f1: 1350, f2: 2850, gain: 0.95), at: 0.19)
        // happy rising yip at the end
        put(bark(0.21, f0a: 820, f0b: 1500, f0c: 1350, f1: 1700, f2: 3200, gain: 0.7), at: 0.42)
        return encode(&buf)
    }

    /// Sad puppy: a long falling whimper "awoooo…", a shaky sob, then a soft sigh.
    static func makeWhimperWav() -> Data {
        var buf = [Double](repeating: 0, count: Int(1.25 * rate))
        func put(_ b: [Double], at sec: Double) {
            let o = Int(sec * rate)
            for (i, v) in b.enumerated() where o + i < buf.count { buf[o + i] += v }
        }
        put(bark(0.55, f0a: 1050, f0b: 1180, f0c: 640, f1: 1100, f2: 2500, gain: 0.8,
                 vibHz: 6.5, vibDepth: 0.05, sustain: true, breath: 0.12), at: 0.0)
        put(bark(0.32, f0a: 900, f0b: 960, f0c: 560, f1: 1000, f2: 2300, gain: 0.6,
                 vibHz: 9, vibDepth: 0.07, sustain: true, breath: 0.1), at: 0.6)
        put(bark(0.18, f0a: 520, f0b: 540, f0c: 400, f1: 800, f2: 2000, gain: 0.35,
                 vibHz: 5, vibDepth: 0.02, sustain: true, breath: 0.5), at: 1.02)
        return encode(&buf)
    }

    /// Patient puppy: a big yawn "hrraaawww…", a closing "mm", then a tiny squeak.
    static func makeYawnWav() -> Data {
        var buf = [Double](repeating: 0, count: Int(1.55 * rate))
        func put(_ b: [Double], at sec: Double) {
            let o = Int(sec * rate)
            for (i, v) in b.enumerated() where o + i < buf.count { buf[o + i] += v }
        }
        put(bark(1.0, f0a: 560, f0b: 900, f0c: 330, f1: 1000, f2: 2200, gain: 0.75,
                 vibHz: 4, vibDepth: 0.03, sustain: true, breath: 0.3), at: 0.0)
        put(bark(0.3, f0a: 340, f0b: 350, f0c: 290, f1: 520, f2: 1500, gain: 0.3,
                 vibHz: 3, vibDepth: 0.01, sustain: true, breath: 0.15), at: 0.9)
        put(bark(0.13, f0a: 1300, f0b: 1750, f0c: 1600, f1: 1700, f2: 3300, gain: 0.45), at: 1.33)
        return encode(&buf)
    }

    static func encode(_ buf: inout [Double]) -> Data {
        // a touch of room so it doesn't sound dry
        let d = Int(0.045 * rate)
        for i in stride(from: buf.count - 1, through: d, by: -1) { buf[i] += 0.18 * buf[i - d] }
        let peak = buf.map { abs($0) }.max() ?? 1
        let pcm = buf.map { Int16(max(-1, min(1, $0 / peak * 0.85)) * 32767) }
        var data = Data()
        func u32(_ v: UInt32) { var x = v.littleEndian; data.append(Data(bytes: &x, count: 4)) }
        func u16(_ v: UInt16) { var x = v.littleEndian; data.append(Data(bytes: &x, count: 2)) }
        let bytes = UInt32(pcm.count * 2)
        data.append(contentsOf: Array("RIFF".utf8)); u32(36 + bytes)
        data.append(contentsOf: Array("WAVEfmt ".utf8)); u32(16); u16(1); u16(1); u32(44100); u32(88200); u16(2); u16(16)
        data.append(contentsOf: Array("data".utf8)); u32(bytes)
        pcm.forEach { u16(UInt16(bitPattern: $0)) }
        return data
    }
}

func describeTool(_ name: String, _ input: [String: Any]) -> String {
    func base(_ k: String) -> String { ((input[k] as? String) ?? "").split(separator: "/").last.map(String.init) ?? "" }
    switch name {
    case "Bash":
        let c = ((input["command"] as? String) ?? "").split(separator: "\n").first.map(String.init) ?? ""
        return "Running: " + (c.count > 30 ? String(c.prefix(30)) + "…" : c)
    case "Edit", "MultiEdit", "NotebookEdit": return "Editing \(base("file_path"))"
    case "Write": return "Writing \(base("file_path"))"
    case "Read": return "Reading \(base("file_path"))"
    case "Grep", "Glob": return "Sniffing around…"
    case "WebFetch", "WebSearch": return "Fetching from the web"
    case "Task", "Agent": return "Sending a helper pup"
    case "TodoWrite": return "Updating the to-do list"
    case "Skill": return "Using skill \((input["skill"] as? String) ?? "")"
    default:
        if name.hasPrefix("mcp__") {
            let parts = name.split(separator: "_", omittingEmptySubsequences: true)
            return "Using \(parts.count > 1 ? String(parts[1]) : name)"
        }
        return "Using \(name)"
    }
}

// MARK: - App
final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, NSWindowDelegate, UNUserNotificationCenterDelegate {
    var petWin: NSPanel!
    var petWeb: WKWebView!
    var chatWin: ChatWindow!
    var chatWeb: WKWebView!
    let session = ClaudeSession()
    let d = UserDefaults.standard
    var chatReady = false
    var pendingJS: [String] = []
    var sessionId: String?
    var resumeNext: String?
    var interrupted = false
    var ownState = "idle", ownText = "", ownTS = Date()
    var shownKey = ""
    var resetWork: DispatchWorkItem?
    var notifiedWaiting = Set<String>()
    var hotKeyRef: EventHotKeyRef?
    var selftest: (prompt: String, report: String)?
    var sessionsShown = false
    var lastSessionsPush = ""

    var cwd: String {
        get { d.string(forKey: "cwd") ?? home }
        set { d.set(newValue, forKey: "cwd") }
    }
    var mode: String {
        get { d.string(forKey: "mode") ?? "auto" }   // same default as the terminal: only risky actions ask
        set { d.set(newValue, forKey: "mode") }
    }
    var model: String? {
        get { d.string(forKey: "model") }
        set { d.set(newValue, forKey: "model") }
    }
    var scale: CGFloat {
        get { d.object(forKey: "scale") == nil ? 1 : CGFloat(d.double(forKey: "scale")) }
        set { d.set(Double(newValue), forKey: "scale") }
    }
    var muted: Bool {
        get { d.bool(forKey: "muted") }
        set { d.set(newValue, forKey: "muted") }
    }

    func applicationDidFinishLaunching(_ n: Notification) {
        signal(SIGPIPE, SIG_IGN)
        try? FileManager.default.createDirectory(atPath: statusDir, withIntermediateDirectories: true)
        // re-synthesize both sounds with the current tuning
        try? Woof.makeWav().write(to: URL(fileURLWithPath: "\(home)/.claude-pet/sassy-woof.wav"))
        try? Woof.makeWhimperWav().write(to: URL(fileURLWithPath: "\(home)/.claude-pet/sassy-whimper.wav"))
        try? Woof.makeYawnWav().write(to: URL(fileURLWithPath: "\(home)/.claude-pet/sassy-yawn.wav"))
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--selftest"), args.count > i + 3 {
            cwd = args[i + 1]
            selftest = (args[i + 2], args[i + 3])
            d.removeObject(forKey: "mode")
        }
        setupMenu()
        buildPet()
        buildChat()
        ShellEnv.load()
        session.onLine = { [weak self] line, obj in self?.handleLine(line, obj) }
        session.onExit = { [weak self] code, err, intentional in self?.handleExit(code, err, intentional) }
        Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in self?.refreshPet() }
        Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in self?.hubTick() }
        registerHotKey()
        setupNotifications()
        if selftest != nil { showChat() }
    }

    // MARK: menus
    func setupMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit Sassy", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        let editItem = NSMenuItem()
        main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        let winItem = NSMenuItem()
        main.addItem(winItem)
        let win = NSMenu(title: "Window")
        win.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winItem.submenu = win
        NSApp.mainMenu = main
    }

    func petMenu() -> NSMenu {
        let m = NSMenu()
        @discardableResult func item(_ t: String, _ s: Selector, _ k: String = "") -> NSMenuItem {
            let i = NSMenuItem(title: t, action: s, keyEquivalent: k)
            i.target = self
            m.addItem(i)
            return i
        }
        item("Open Chat  (⌃⌥Space)", #selector(menuOpenChat))
        item("New Chat", #selector(menuNewChat))
        item("Continue Last Chat in Folder", #selector(menuContinue))
        item("Choose Folder…  (\((cwd as NSString).lastPathComponent))", #selector(menuPickFolder))
        m.addItem(.separator())
        let sizeItem = NSMenuItem(title: "Size", action: nil, keyEquivalent: "")
        let sm = NSMenu()
        for (t, v) in [("Small", 0.75), ("Medium", 1.0), ("Large", 1.35)] {
            let i = NSMenuItem(title: t, action: #selector(menuSize(_:)), keyEquivalent: "")
            i.target = self
            i.representedObject = v
            i.state = abs(Double(scale) - v) < 0.01 ? .on : .off
            sm.addItem(i)
        }
        sizeItem.submenu = sm
        m.addItem(sizeItem)
        item(muted ? "Turn Notifications On" : "Mute Notifications", #selector(menuMute))
        item(woofOff ? "Turn Puppy Sounds On" : "Mute Puppy Sounds", #selector(menuWoofToggle))
        item("Play Happy Woof", #selector(menuWoofPreview))
        item("Play Sad Whimper", #selector(menuWhimperPreview))
        item("Play Sleepy Yawn", #selector(menuYawnPreview))
        let hooked = hooksInstalled()
        let h = NSMenuItem(title: hooked ? "Terminal sessions: tracked ✓" : "Terminal sessions: not tracked (hooks not installed)",
                           action: nil, keyEquivalent: "")
        h.isEnabled = false
        m.addItem(h)
        m.addItem(.separator())
        item("Quit Sassy", #selector(NSApplication.terminate(_:)))
        return m
    }

    func hooksInstalled() -> Bool {
        let p = "\(home)/.claude/settings.json"
        return ((try? String(contentsOfFile: p, encoding: .utf8)) ?? "").contains("sassy-hook.py")
    }

    @objc func menuOpenChat() { showChat() }
    @objc func menuNewChat() { showChat(); newChat() }
    @objc func menuContinue() { showChat(); continueLast() }
    @objc func menuPickFolder() { showChat(); pickFolder() }
    @objc func menuMute() { muted.toggle() }
    @objc func menuSize(_ s: NSMenuItem) {
        scale = CGFloat((s.representedObject as? Double) ?? 1)
        applyScale()
    }

    // MARK: pet window
    func buildPet() {
        let size = NSSize(width: 190 * scale, height: 260 * scale)
        var origin = NSPoint(x: d.double(forKey: "petX"), y: d.double(forKey: "petY"))
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        if d.object(forKey: "petX") == nil || !NSScreen.screens.contains(where: { $0.frame.insetBy(dx: -20, dy: -20).contains(origin) }) {
            origin = NSPoint(x: screen.maxX - size.width - 24, y: screen.minY + 24)
        }
        petWin = NSPanel(contentRect: NSRect(origin: origin, size: size),
                         styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        petWin.isOpaque = false
        petWin.backgroundColor = .clear
        petWin.hasShadow = false
        petWin.level = .floating
        petWin.hidesOnDeactivate = false
        petWin.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(self, name: "bridge")
        petWeb = WKWebView(frame: NSRect(origin: .zero, size: size), configuration: cfg)
        petWeb.setValue(false, forKey: "drawsBackground")
        petWeb.autoresizingMask = [.width, .height]
        let content = NSView(frame: NSRect(origin: .zero, size: size))
        content.addSubview(petWeb)
        let drag = DragView(frame: content.bounds)
        dragView = drag
        drag.autoresizingMask = [.width, .height]
        drag.onClick = { [weak self] in self?.petClicked() }
        drag.onDragEnd = { [weak self] in self?.savePetPos() }
        drag.onHover = { [weak self] on in self?.petWeb.evaluateJavaScript("window.pet && pet.hover(\(on))") }
        drag.onRightClick = { [weak self] e in
            guard let s = self else { return }
            NSMenu.popUpContextMenu(s.petMenu(), with: e, for: drag)
        }
        content.addSubview(drag)
        petWin.contentView = content
        if let url = Bundle.main.url(forResource: "pet", withExtension: "html") {
            petWeb.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }
        petWin.orderFrontRegardless()
    }

    func savePetPos() {
        // the pet box's own position, so an open hub never shifts where she lives
        d.set(Double(petWin.frame.origin.x + petOffset.x), forKey: "petX")
        d.set(Double(petWin.frame.origin.y + petOffset.y), forKey: "petY")
    }

    /// Pet is drawn at half size while the chat window is open.
    var petMini = false
    var effScale: CGFloat { petMini ? scale * 0.5 : scale }

    // MARK: dream hub
    let hub = NotificationHub()
    var hubOpen = false
    var hubKey = ""
    var hubSeen: Set<String> = []
    var hubFirstTick = true
    /// The pet box's place inside the window (points, from the window's bottom-left). Zero unless the hub is open.
    var petOffset = NSPoint.zero
    var dragView: DragView?
    let hubSize = NSSize(width: 380, height: 430)

    func hubTick() {
        hub.closeTrackerCards()
        let items = hub.collect(ownSession: sessionId)
        // a refresh that just started opens the dream, like the tracker card used to
        let fresh = items.filter { ($0["kind"] as? String) == "tableau" && ($0["state"] as? String) == "running" && !hubSeen.contains($0["id"] as! String) }
        items.forEach { hubSeen.insert($0["id"] as! String) }
        if !hubFirstTick && !fresh.isEmpty && !hubOpen && !petMini { setHub(true) }
        hubFirstTick = false
        let payload = jsonString(["items": items, "macAccess": hub.macAccess, "now": Date().timeIntervalSince1970])
        let key = jsonString(["i": items.map { [$0["id"] ?? "", $0["phase"] ?? "", $0["last_poll_epoch"] ?? "", $0["current"] ?? ""] }, "m": hub.macAccess])
        // running refreshes tick their elapsed time in the page itself, so only push on real changes
        if key == hubKey { return }
        hubKey = key
        petWeb.evaluateJavaScript("window.pet && pet.hubData && pet.hubData(\(jsLit(payload)))")
    }

    func setHub(_ open: Bool) {
        guard hubOpen != open, petWin != nil else { return }
        if open && petMini { return }
        hubOpen = open
        applyScale(anchorRight: false)
    }

    func hubCommand(_ cmd: String, _ body: [String: Any]) {
        switch cmd {
        case "hubToggle": setHub(!hubOpen)
        case "hubDismiss":
            hub.dismiss((body["ids"] as? [String]) ?? [])
            hubKey = ""; hubTick()
        case "hubOpen":
            guard let id = body["id"] as? String else { return }
            let kind = body["kind"] as? String ?? ""
            if kind == "mac", let b = body["bundle"] as? String, let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: b) {
                NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
            } else if kind == "claude", let sid = body["sid"] as? String {
                setHub(false)
                showChat()
                js("sassy.showSessions(true, \(jsLit(sid)))")
            }
            hub.dismiss([id]); hubKey = ""; hubTick()
        case "hit":
            let s = effScale, h = (hubOpen ? hubSize.height : 260)
            dragView?.passRects = ((body["rects"] as? [[Double]]) ?? []).compactMap { r in
                r.count == 4 ? NSRect(x: r[0] * s, y: (h - r[1] - r[3]) * s, width: r[2] * s, height: r[3] * s) : nil
            }
        case "openFDA":
            if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles") { NSWorkspace.shared.open(u) }
        default: break
        }
    }

    func setPetMini(_ on: Bool) {
        guard petMini != on, petWin != nil else { return }
        if on && hubOpen { hubOpen = false }
        petMini = on
        applyScale()
        petWeb.evaluateJavaScript("window.pet && pet.mini && pet.mini(\(on))")
    }

    /// Lays out the pet window. The pet box (190x260) stays put on screen; with the hub open the window grows
    /// around it to 380x480 (kept on screen) and the page is told where the pet box sits inside it.
    func applyScale(anchorRight: Bool = true) {
        let s = effScale
        let f = petWin.frame
        let oldBoxW = f.width == 0 ? 0 : (petOffset == .zero && !hubOpen ? f.width : 190 * s)
        var box = NSPoint(x: f.minX + petOffset.x, y: f.minY + petOffset.y)          // pet box bottom-left on screen
        if anchorRight && oldBoxW > 0 { box.x = box.x + oldBoxW - 190 * s }      // scale / mini changes keep its right edge
        var frame = NSRect(x: box.x, y: box.y, width: 190 * s, height: 260 * s)
        if hubOpen {
            let scr = (petWin.screen ?? NSScreen.main)?.visibleFrame ?? frame
            var x = box.x - (hubSize.width - 190) / 2 * s, y = box.y
            x = min(max(x, scr.minX), scr.maxX - hubSize.width * s)
            y = min(max(y, scr.minY), scr.maxY - hubSize.height * s)
            frame = NSRect(x: x, y: y, width: hubSize.width * s, height: hubSize.height * s)
        }
        petOffset = NSPoint(x: box.x - frame.minX, y: box.y - frame.minY)
        petWin.setFrame(frame, display: true)
        let left = petOffset.x / s, top = frame.height / s - 260 - petOffset.y / s
        petWeb.evaluateJavaScript("pet.scale(\(s)); window.pet && pet.layout && pet.layout(\(hubOpen), \(left), \(top))")
        savePetPos()
    }

    func petClicked() {
        if hubOpen { setHub(false); return }
        // A terminal / desktop session is the busiest one: show its live feed in the Terminal panel.
        if let top = topStatus(), top.id != "own", ["waiting", "working", "done", "error"].contains(top.state) {
            if chatWin.isVisible && chatWin.isKeyWindow && sessionsShown { chatWin.orderOut(nil); return }
            showChat()
            js("sassy.showSessions(true, \(jsLit(top.id)))")
            return
        }
        toggleChat()
    }

    func activateApp(_ bundle: String?) {
        guard let b = bundle, !b.isEmpty, b != Bundle.main.bundleIdentifier,
              let running = NSRunningApplication.runningApplications(withBundleIdentifier: b).first else { return }
        running.activate()
    }

    // MARK: chat window
    func buildChat() {
        chatWin = ChatWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 680),
                             styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                             backing: .buffered, defer: false)
        chatWin.titlebarAppearsTransparent = true
        chatWin.titleVisibility = .hidden
        chatWin.isReleasedWhenClosed = false
        chatWin.minSize = NSSize(width: 360, height: 420)
        chatWin.delegate = self
        chatWin.onShown = { [weak self] on in self?.setPetMini(on) }
        chatWin.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        if d.bool(forKey: "pinned") { chatWin.level = .floating }
        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(self, name: "bridge")
        chatWeb = WKWebView(frame: chatWin.contentView!.bounds, configuration: cfg)
        chatWeb.autoresizingMask = [.width, .height]
        chatWin.contentView = chatWeb
        if !chatWin.setFrameUsingName("SassyChat") {
            let pf = petWin.frame
            let scr = petWin.screen?.visibleFrame ?? NSScreen.main!.visibleFrame
            var x = pf.minX - 480 - 8
            if x < scr.minX { x = min(pf.maxX + 8, scr.maxX - 480) }
            chatWin.setFrame(NSRect(x: x, y: max(scr.minY, pf.minY), width: 480, height: min(680, scr.height)), display: false)
        }
        chatWin.setFrameAutosaveName("SassyChat")
        if let url = Bundle.main.url(forResource: "chat", withExtension: "html") {
            chatWeb.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }
    }

    func showChat() {
        NSApp.activate(ignoringOtherApps: true)
        chatWin.makeKeyAndOrderFront(nil)
        chatWeb.evaluateJavaScript("window.sassy && sassy.focus()")
    }

    func toggleChat() {
        if chatWin.isVisible && chatWin.isKeyWindow { chatWin.orderOut(nil) } else { showChat() }
    }

    func windowWillClose(_ n: Notification) { if (n.object as? NSWindow) === chatWin { setPetMini(false) } }
    func windowDidMiniaturize(_ n: Notification) { if (n.object as? NSWindow) === chatWin { setPetMini(false) } }
    func windowDidDeminiaturize(_ n: Notification) { if (n.object as? NSWindow) === chatWin { setPetMini(true) } }

    func windowDidBecomeKey(_ n: Notification) {
        if ownState == "done" { setOwn("idle", "") }
    }

    // MARK: JS bridge
    func js(_ code: String) {
        if chatReady { chatWeb.evaluateJavaScript(code) } else { pendingJS.append(code) }
    }

    func toChat(_ obj: [String: Any]) { js("sassy.recv(\(jsLit(jsonString(obj))))") }
    func note(_ text: String, _ level: String = "info") { toChat(["type": "sassy", "kind": "note", "text": text, "level": level]) }

    func pushMeta(clear: Bool = false) {
        var m: [String: Any] = ["type": "sassy", "kind": "meta", "cwd": cwd, "folder": (cwd as NSString).lastPathComponent,
                                "home": home, "mode": mode, "running": session.isRunning, "clear": clear,
                                "pinned": d.bool(forKey: "pinned"), "hooks": hooksInstalled()]
        if let model = model { m["model"] = model }
        if let s = sessionId { m["sessionId"] = s }
        if let t = selftest { m["selftest"] = t.prompt }
        toChat(m)
        chatWin.title = "Sassy — \((cwd as NSString).lastPathComponent)"
    }

    func userContentController(_ uc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else { return }
        if message.webView === petWeb {
            if cmd == "ready" { shownKey = ""; hubKey = ""; petWeb.evaluateJavaScript("pet.mini && pet.mini(\(petMini))"); applyScale(anchorRight: false); refreshPet(); hubTick() }
            else { hubCommand(cmd, body) }
            return
        }
        switch cmd {
        case "ready":
            chatReady = true
            let q = pendingJS
            pendingJS = []
            q.forEach { chatWeb.evaluateJavaScript($0) }
            pushMeta()
        case "send":
            let text = (body["text"] as? String) ?? ""
            var content: Any = text
            if let imgs = body["images"] as? [[String: Any]], !imgs.isEmpty {
                var blocks: [[String: Any]] = imgs.map {
                    ["type": "image", "source": ["type": "base64", "media_type": $0["media_type"] ?? "image/png", "data": $0["data"] ?? ""]]
                }
                if !text.isEmpty { blocks.append(["type": "text", "text": text]) }
                content = blocks
            }
            interrupted = false
            setOwn("working", "Thinking…")
            ensureSession { [weak self] in self?.session.sendUser(content) }
        case "permission":
            guard let rid = body["requestId"] as? String else { return }
            var resp: [String: Any]
            if (body["allow"] as? Bool) == true {
                resp = ["behavior": "allow", "updatedInput": body["updatedInput"] ?? [String: Any]()]
                if let up = body["updatedPermissions"] as? [Any], !up.isEmpty { resp["updatedPermissions"] = up }
            } else {
                let msg = (body["message"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "The user denied this. Don't do it; ask what they want instead."
                resp = ["behavior": "deny", "message": msg]
            }
            session.respond(rid, resp)
            setOwn("working", "On it…")
        case "interrupt":
            interrupted = true
            if session.isRunning { session.control(["subtype": "interrupt"]) }
        case "setMode":
            mode = (body["value"] as? String) ?? "default"
            if session.isRunning { session.control(["subtype": "set_permission_mode", "mode": mode]) }
        case "setModel":
            let v = (body["value"] as? String) ?? ""
            model = v.isEmpty ? nil : v
            if session.isRunning { session.control(["subtype": "set_model", "model": v.isEmpty ? "default" : v]) }
        case "newChat": newChat()
        case "continueLast": continueLast()
        case "pickFolder": pickFolder()
        case "openTerminal": openInTerminal()
        case "togglePin":
            let p = !d.bool(forKey: "pinned")
            d.set(p, forKey: "pinned")
            chatWin.level = p ? .floating : .normal
            pushMeta()
        case "openURL":
            if let s = body["url"] as? String, let u = URL(string: s) { NSWorkspace.shared.open(u) }
        case "revealPath":
            if let s = body["path"] as? String { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: s)]) }
        case "sessionsShown":
            sessionsShown = (body["on"] as? Bool) == true
        case "extContinue":
            // Pick a terminal conversation up in Sassy's own chat (same session, full history).
            guard let sid = body["sid"] as? String, sid.range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) != nil,
                  let dir = body["cwd"] as? String, FileManager.default.fileExists(atPath: dir) else { return }
            continueSession(sid, in: dir)
        case "extFocus":
            activateApp(body["app"] as? String)
        case "extHold":
            // "Reply from Sassy" toggle: the Stop hook holds the turn open only while this flag exists.
            // scope "dir" = every session in that folder, remembered across sessions and restarts.
            let flag: String
            if (body["scope"] as? String) == "dir" {
                guard let cwd = body["cwd"] as? String, !cwd.isEmpty else { return }
                flag = replyHoldDirFlag(cwd)
            } else {
                guard let sid = body["sid"] as? String, sid.range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) != nil else { return }
                flag = "\(replyHoldDir)/\(sid)"
            }
            if (body["on"] as? Bool) == true {
                try? FileManager.default.createDirectory(atPath: replyHoldDir, withIntermediateDirectories: true)
                FileManager.default.createFile(atPath: flag, contents: nil)
            } else {
                try? FileManager.default.removeItem(atPath: flag)
            }
            pushSessions()
        case "extReply":
            // A reply typed in Sassy for a held terminal session: the waiting Stop hook hands it to Claude.
            guard let sid = body["sid"] as? String, sid.range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) != nil,
                  let text = body["text"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            try? FileManager.default.createDirectory(atPath: repliesDir, withIntermediateDirectories: true)
            let final = "\(repliesDir)/\(sid).json", tmp = final + ".tmp"
            if let data = try? JSONSerialization.data(withJSONObject: ["text": text]) {
                try? data.write(to: URL(fileURLWithPath: tmp))
                try? FileManager.default.removeItem(atPath: final)
                try? FileManager.default.moveItem(atPath: tmp, toPath: final)
            }
        case "extAttach":
            // Attachments for a terminal reply: they travel as absolute paths Claude reads with its Read tool.
            guard let sid = body["sid"] as? String, sid.range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) != nil else { return }
            attachForReply(sid, kind: body["kind"] as? String ?? "files")
        case "extAnswer":
            // Answer a terminal session's permission prompt: the waiting hook picks this file up.
            guard let sid = body["sid"] as? String, let pid = body["pid"] as? String,
                  sid.range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) != nil,
                  pid.range(of: "^p[0-9]+$", options: .regularExpression) != nil else { return }
            var ans: [String: Any] = ["behavior": body["behavior"] as? String ?? "terminal"]
            if let up = body["updatedPermissions"] as? [Any], !up.isEmpty { ans["updatedPermissions"] = up }
            if let m = body["message"] as? String, !m.isEmpty { ans["message"] = m }
            if let ui = body["updatedInput"] as? [String: Any] { ans["updatedInput"] = ui }
            try? FileManager.default.createDirectory(atPath: answersDir, withIntermediateDirectories: true)
            let final = "\(answersDir)/\(sid).\(pid).json", tmp = final + ".tmp"
            if let data = try? JSONSerialization.data(withJSONObject: ans) {
                try? data.write(to: URL(fileURLWithPath: tmp))
                try? FileManager.default.moveItem(atPath: tmp, toPath: final)
            }
        case "selftestReport":
            if let t = selftest, let text = body["text"] as? String {
                try? text.write(toFile: t.report, atomically: true, encoding: .utf8)
            }
        default: break
        }
    }

    // MARK: session control
    func ensureSession(_ then: @escaping () -> Void) {
        if session.isRunning { then(); return }
        ShellEnv.whenReady { [weak self] in
            guard let s = self else { return }
            if s.session.isRunning { then(); return }
            var resume: String? = nil
            if let r = s.resumeNext { resume = r; s.resumeNext = nil }
            if s.startSession(resume: resume) { then() }
        }
    }

    @discardableResult
    func startSession(resume: String?) -> Bool {
        guard let claude = ShellEnv.which("claude") else {
            note("Couldn't find the `claude` CLI on your PATH (looked in ~/.local/bin too).", "error")
            setOwn("error", "Can't find claude")
            return false
        }
        var extra: [String] = []
        if mode != "default" { extra += ["--permission-mode", mode == "default" ? "manual" : mode] }
        if let m = model { extra += ["--model", m] }
        if let r = resume { extra += ["--resume", r] }
        do {
            var env = ShellEnv.env
            env["SASSY_CHILD"] = "1"   // our own chat: the hook must not route its prompts back to us
            try session.start(claude: claude, cwd: cwd, extra: extra, env: env)
        } catch {
            note("Couldn't start claude: \(error.localizedDescription)", "error")
            return false
        }
        session.control(["subtype": "initialize"])
        pushMeta()
        return true
    }

    func newChat() {
        session.stop()
        sessionId = nil
        resumeNext = nil
        setOwn("idle", "")
        pushMeta(clear: true)
    }

    func projectDir() -> String {
        let enc = cwd.replacingOccurrences(of: "[^A-Za-z0-9]", with: "-", options: .regularExpression)
        return "\(home)/.claude/projects/\(enc)"
    }

    func continueLast() {
        let dir = projectDir()
        let fm = FileManager.default
        let files = ((try? fm.contentsOfDirectory(atPath: dir)) ?? []).filter { $0.hasSuffix(".jsonl") }
        let newest = files.max { a, b in
            let da = (try? fm.attributesOfItem(atPath: "\(dir)/\(a)")[.modificationDate] as? Date) ?? .distantPast
            let db = (try? fm.attributesOfItem(atPath: "\(dir)/\(b)")[.modificationDate] as? Date) ?? .distantPast
            return da < db
        }
        guard let f = newest else {
            note("No earlier conversation found for this folder, so this is a new chat.")
            return
        }
        let sid = String(f.dropLast(6))
        session.stop()
        sessionId = sid
        pushMeta(clear: true)
        replay("\(dir)/\(f)")
        ShellEnv.whenReady { [weak self] in self?.startSession(resume: sid) }
    }

    func replay(_ path: String) {
        guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { return }
        var lines: [String] = []
        for l in text.split(separator: "\n") {
            guard let data = l.data(using: .utf8),
                  let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let t = o["type"] as? String, t == "user" || t == "assistant",
                  (o["isMeta"] as? Bool) != true, (o["isSidechain"] as? Bool) != true else { continue }
            lines.append(String(l))
        }
        toChat(["type": "sassy", "kind": "replay_start", "count": lines.count])
        for l in lines.suffix(400) { js("sassy.recv(\(jsLit(l)))") }
        toChat(["type": "sassy", "kind": "replay_end"])
    }

    func continueSession(_ sid: String, in dir: String) {
        session.stop()
        cwd = dir
        let path = "\(projectDir())/\(sid).jsonl"
        guard FileManager.default.fileExists(atPath: path) else {
            note("Couldn't find that conversation's history, so this is a new chat in \((dir as NSString).lastPathComponent).", "warn")
            sessionId = nil; resumeNext = nil; pushMeta(clear: true); return
        }
        sessionId = sid
        resumeNext = nil
        setOwn("idle", "")
        pushMeta(clear: true)
        replay(path)
        note("Continuing your terminal conversation here. Close it in the terminal so the two don't both reply.")
        ShellEnv.whenReady { [weak self] in self?.startSession(resume: sid) }
    }

    // MARK: attachments for terminal replies (files / new screenshot / latest screenshot)
    let attachDir = (home as NSString).appendingPathComponent(".claude-pet/attachments")
    func attachForReply(_ sid: String, kind: String) {
        let send: ([String]) -> Void = { [weak self] paths in
            guard let me = self else { return }
            let files = paths.map { p -> [String: Any] in
                var f: [String: Any] = ["path": p, "name": (p as NSString).lastPathComponent]
                if let t = me.thumbData(p) { f["thumb"] = t }
                return f
            }
            me.toChat(["type": "sassy", "kind": "extAttached", "sid": sid, "files": files])
        }
        let fail: (String) -> Void = { [weak self] m in self?.toChat(["type": "sassy", "kind": "extAttachErr", "sid": sid, "text": m]) }
        switch kind {
        case "latest":
            if let p = latestScreenshot() { send([p]) } else { fail("No screenshot found in \(screenshotDirs().map { ($0 as NSString).abbreviatingWithTildeInPath }.joined(separator: " or ")).") }
        case "shot":
            let fm = FileManager.default
            try? fm.createDirectory(atPath: attachDir, withIntermediateDirectories: true)
            // tidy: shots older than a week
            for f in (try? fm.contentsOfDirectory(atPath: attachDir)) ?? [] {
                let p = "\(attachDir)/\(f)"
                if let d = (try? fm.attributesOfItem(atPath: p))?[.modificationDate] as? Date, Date().timeIntervalSince(d) > 7 * 86400 { try? fm.removeItem(atPath: p) }
            }
            let df = DateFormatter(); df.dateFormat = "yyyyMMdd_HHmmss"
            let out = "\(attachDir)/sassy-shot-\(df.string(from: Date())).png"
            let wasVisible = chatWin.isVisible
            chatWin.orderOut(nil)   // step aside so the region can be anywhere
            let pr = Process()
            pr.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            pr.arguments = ["-i", "-x", out]   // drag a region, Space for a window, Esc cancels
            pr.terminationHandler = { _ in
                DispatchQueue.main.async { [weak self] in
                    guard let me = self else { return }
                    if wasVisible { NSApp.activate(ignoringOtherApps: true); me.chatWin.makeKeyAndOrderFront(nil) }
                    if fm.fileExists(atPath: out) { send([out]) } else { fail("Screenshot cancelled. (If nothing was captured, allow Sassy under System Settings › Privacy & Security › Screen Recording.)") }
                }
            }
            do { try pr.run() } catch { if wasVisible { chatWin.makeKeyAndOrderFront(nil) }; fail("Couldn't start screencapture: \(error.localizedDescription)") }
        default:
            let p = NSOpenPanel()
            p.canChooseFiles = true
            p.canChooseDirectories = true
            p.allowsMultipleSelection = true
            p.prompt = "Attach"
            p.message = "Claude in the terminal gets these as file paths and reads them."
            NSApp.activate(ignoringOtherApps: true)
            if p.runModal() == .OK, !p.urls.isEmpty { send(p.urls.map { $0.path }) }
        }
    }

    // Where macOS saves screenshots (Settings in the Screenshot app), plus the Desktop default.
    func screenshotDirs() -> [String] {
        var dirs: [String] = []
        if let loc = UserDefaults(suiteName: "com.apple.screencapture")?.string(forKey: "location"), !loc.isEmpty {
            dirs.append((loc as NSString).expandingTildeInPath)
        }
        let desk = (home as NSString).appendingPathComponent("Desktop")
        if !dirs.contains(desk) { dirs.append(desk) }
        return dirs
    }
    func latestScreenshot() -> String? {
        let fm = FileManager.default
        let exts: Set<String> = ["png", "jpg", "jpeg", "heic", "tiff", "gif"]
        var best: (String, Date)?
        for dir in screenshotDirs() {
            for f in (try? fm.contentsOfDirectory(atPath: dir)) ?? [] {
                let low = f.lowercased()
                guard low.hasPrefix("screenshot") || low.hasPrefix("screen shot") || low.hasPrefix("cleanshot"),
                      exts.contains((low as NSString).pathExtension) else { continue }
                let p = "\(dir)/\(f)"
                guard let a = try? fm.attributesOfItem(atPath: p), let d = (a[.creationDate] ?? a[.modificationDate]) as? Date else { continue }
                if best == nil || d > best!.1 { best = (p, d) }
            }
        }
        // a fresh Sassy shot counts too
        for f in (try? fm.contentsOfDirectory(atPath: attachDir)) ?? [] where f.hasPrefix("sassy-shot-") {
            let p = "\(attachDir)/\(f)"
            if let d = (try? fm.attributesOfItem(atPath: p))?[.creationDate] as? Date, best == nil || d > best!.1 { best = (p, d) }
        }
        return best?.0
    }
    // Small PNG thumbnail (data URL) for image attachments; nil for other files.
    func thumbData(_ path: String) -> String? {
        let ext = (path as NSString).pathExtension.lowercased()
        guard ["png", "jpg", "jpeg", "heic", "tiff", "gif", "webp", "bmp"].contains(ext),
              let img = NSImage(contentsOfFile: path), img.size.height > 0 else { return nil }
        let h: CGFloat = 92, w = max(1, min(240, img.size.width * h / img.size.height))
        let out = NSImage(size: NSSize(width: w, height: h))
        out.lockFocus()
        img.draw(in: NSRect(x: 0, y: 0, width: w, height: h), from: .zero, operation: .copy, fraction: 1)
        out.unlockFocus()
        guard let tiff = out.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return nil }
        return "data:image/png;base64," + png.base64EncodedString()
    }

    func pickFolder() {
        let p = NSOpenPanel()
        p.canChooseDirectories = true
        p.canChooseFiles = false
        p.allowsMultipleSelection = false
        p.directoryURL = URL(fileURLWithPath: cwd)
        p.prompt = "Use This Folder"
        NSApp.activate(ignoringOtherApps: true)
        if p.runModal() == .OK, let u = p.url, u.path != cwd {
            session.stop()
            sessionId = nil
            resumeNext = nil
            cwd = u.path
            setOwn("idle", "")
            pushMeta(clear: true)
        }
    }

    func openInTerminal() {
        let sid = sessionId
        session.stop()
        resumeNext = sid
        let q: (String) -> String = { "'" + $0.replacingOccurrences(of: "'", with: "'\\''") + "'" }
        let cmd = "cd \(q(cwd)) && claude" + (sid.map { " --resume \($0)" } ?? "")
        let script = "tell application \"Terminal\"\nactivate\ndo script \"\(cmd.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\""))\"\nend tell"
        runOsa(script)
        note("Opened this conversation in Terminal. If you send another message here, Sassy picks it up again with everything you did there.")
        pushMeta()
    }

    func runOsa(_ script: String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        p.arguments = ["-e", script]
        try? p.run()
    }

    // Native notifications, posted as Sassy (osascript ones belong to Script Editor, which opened on click).
    var notifAllowed = false
    func setupNotifications() {
        let c = UNUserNotificationCenter.current()
        c.delegate = self
        c.requestAuthorization(options: [.alert, .sound]) { [weak self] ok, err in
            DispatchQueue.main.async { self?.notifAllowed = ok }
            let line = "\(Date()) notifications allowed=\(ok) error=\(err?.localizedDescription ?? "none")\n"
            try? line.write(toFile: "\(home)/.claude-pet/notifications.log", atomically: true, encoding: .utf8)
        }
    }

    /// session: a terminal session id (opens its tab on click), or nil for Sassy's own chat.
    func notify(_ text: String, sound: Bool = true, session: String? = nil) {
        guard !muted else { return }
        let n = UNMutableNotificationContent()
        n.title = "Sassy 🐶"
        n.body = text
        if sound { n.sound = .default }
        if let s = session { n.userInfo = ["session": s] }
        // Not allowed (or ad-hoc signing refused): nothing is shown; the pet's bubble and sounds still work.
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: n, trigger: nil))
    }

    func userNotificationCenter(_ c: UNUserNotificationCenter, willPresent n: UNNotification,
                                withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .sound])
    }

    func userNotificationCenter(_ c: UNUserNotificationCenter, didReceive r: UNNotificationResponse,
                                withCompletionHandler done: @escaping () -> Void) {
        let sid = r.notification.request.content.userInfo["session"] as? String
        DispatchQueue.main.async { [weak self] in
            guard let me = self else { return }
            me.showChat()
            if let s = sid { me.js("sassy.showSessions(true, \(jsLit(s)))") } else { me.js("sassy.showSessions(false)") }
        }
        done()
    }

    // Plays ~/.claude-pet/done.(wav|mp3|m4a|aiff|caf) if you add one, else Sassy's synthesized puppy woof.
    var woofOff: Bool {
        get { d.bool(forKey: "woofOff") }
        set { d.set(newValue, forKey: "woofOff") }
    }
    var playingWoof: NSSound?
    var woofedKeys = Set<String>()
    var lastWoof = Date.distantPast

    func woof(force: Bool = false) { playSound(custom: "done", builtIn: "sassy-woof.wav", make: Woof.makeWav, force: force) }
    func whimper(force: Bool = false) { playSound(custom: "fail", builtIn: "sassy-whimper.wav", make: Woof.makeWhimperWav, force: force) }
    func yawn(force: Bool = false) {
        playSound(custom: "long", builtIn: "sassy-yawn.wav", make: Woof.makeYawnWav, force: force)
        petWeb.evaluateJavaScript("window.pet && pet.yawn()")
    }

    // ~/.claude-pet/<custom>.(wav|mp3|m4a|aiff|caf) overrides the synthesized sound.
    func playSound(custom: String, builtIn: String, make: () -> Data, force: Bool) {
        guard force || (!woofOff && Date().timeIntervalSince(lastWoof) > 2) else { return }
        lastWoof = Date()
        let dir = "\(home)/.claude-pet"
        var path: String? = nil
        for ext in ["wav", "mp3", "m4a", "aiff", "caf"] where FileManager.default.fileExists(atPath: "\(dir)/\(custom).\(ext)") {
            path = "\(dir)/\(custom).\(ext)"
            break
        }
        if path == nil {
            let p = "\(dir)/\(builtIn)"
            if !FileManager.default.fileExists(atPath: p) { try? make().write(to: URL(fileURLWithPath: p)) }
            path = p
        }
        playingWoof?.stop()
        playingWoof = NSSound(contentsOfFile: path!, byReference: false)
        playingWoof?.play()
    }

    @objc func menuWoofToggle() { woofOff.toggle() }
    @objc func menuWoofPreview() { woof(force: true) }
    @objc func menuWhimperPreview() { whimper(force: true) }
    @objc func menuYawnPreview() { yawn(force: true) }

    // MARK: stream handling
    func handleLine(_ line: String, _ o: [String: Any]) {
        let type = o["type"] as? String ?? ""
        let chatActive = chatWin.isKeyWindow && NSApp.isActive
        switch type {
        case "stream_event":
            if let ev = o["event"] as? [String: Any], (ev["type"] as? String) == "content_block_delta",
               let dlt = ev["delta"] as? [String: Any] {
                if (dlt["type"] as? String) == "thinking_delta", ownState != "waiting" { setOwn("working", "Thinking…") }
            }
        case "system":
            if (o["subtype"] as? String) == "init", let sid = o["session_id"] as? String { sessionId = sid }
        case "assistant":
            if o["parent_tool_use_id"] is String { break }
            if let msg = o["message"] as? [String: Any], let content = msg["content"] as? [[String: Any]] {
                for c in content {
                    if (c["type"] as? String) == "tool_use" {
                        setOwn("working", describeTool(c["name"] as? String ?? "", c["input"] as? [String: Any] ?? [:]))
                    } else if (c["type"] as? String) == "text", ownState != "waiting" {
                        setOwn("working", "Writing…")
                    }
                }
            }
        case "control_request":
            let rid = o["request_id"] as? String ?? ""
            let req = o["request"] as? [String: Any] ?? [:]
            if (req["subtype"] as? String) == "can_use_tool" {
                let tool = req["tool_name"] as? String ?? ""
                let t: String
                switch tool {
                case "AskUserQuestion": t = "Woof! I have a question"
                case "ExitPlanMode": t = "Woof! Plan ready to review"
                default: t = "Woof! OK to use \(req["display_name"] as? String ?? tool)?"
                }
                setOwn("waiting", t)
                if !chatActive { notify(t.replacingOccurrences(of: "Woof! ", with: "")) }
            } else {
                session.respondError(rid, "Sassy can't handle \(req["subtype"] ?? "this request") yet")
            }
        case "control_cancel_request":
            setOwn("working", "On it…")
        case "result":
            let sub = o["subtype"] as? String ?? ""
            let isErr = (o["is_error"] as? Bool) == true || sub != "success"
            if interrupted {
                setOwn("stopped", "Stopped!")
                interrupted = false
            } else if isErr {
                setOwn("error", "Hmm, something went wrong")
                whimper()
            } else {
                setOwn("done", "All done!")
                let ms = (o["duration_ms"] as? Double) ?? 0
                woof()
                if !chatActive && ms > 15000 { notify("All done in \((cwd as NSString).lastPathComponent)", sound: woofOff) }
            }
        default: break
        }
        js("sassy.recv(\(jsLit(line)))")
    }

    func handleExit(_ code: Int32, _ err: String, _ intentional: Bool) {
        if !intentional {
            resumeNext = sessionId
            toChat(["type": "sassy", "kind": "exit", "code": Int(code), "stderr": String(err.suffix(1500))])
            if code != 0 { setOwn("error", "Claude stopped"); whimper() } else { setOwn("idle", "") }
        }
        pushMeta()
    }

    // MARK: pet status (this chat + terminal/desktop sessions via hooks)
    struct Status { var state: String; var text: String; var app: String?; var ts: Date; var id: String; var since: Date? = nil }
    // Long tasks: yawn at 1 min, then every 3 min, at most 3 times per task.
    var ownWorkStart: Date?
    // Every finished task gets a short celebration, even when other sessions are busier.
    var celebrateUntil = Date.distantPast
    var celebrateText = ""
    func celebrate(_ text: String) {
        celebrateUntil = Date().addingTimeInterval(3)
        celebrateText = text
    }
    var yawnCounts: [String: Int] = [:]
    static func yawnDue(_ elapsed: TimeInterval, _ done: Int) -> Bool { done < 3 && elapsed >= 60 + Double(done) * 180 }
    static func stillOn(_ elapsed: TimeInterval) -> String { "Still on it… \(Int(elapsed / 60))m" }
    static let prio = ["waiting": 4, "error": 3, "working": 2, "done": 1, "stopped": 1, "idle": 0]
    // Which working pose to show, from the activity text.
    static func variantFor(_ t: String) -> String {
        if t.hasPrefix("Reading") { return "reading" }
        if t.hasPrefix("Sniffing") || t.hasPrefix("Fetching") { return "sniffing" }
        if t.hasPrefix("Thinking") || t.isEmpty { return "thinking" }
        return "typing"
    }

    func setOwn(_ s: String, _ t: String) {
        if s == "working" || s == "waiting" {
            if ownWorkStart == nil { ownWorkStart = Date(); yawnCounts["own"] = 0 }
        } else {
            ownWorkStart = nil
        }
        if s == "done" && ownState != "done" { celebrate(t) }
        ownState = s
        ownText = t
        ownTS = Date()
        resetWork?.cancel()
        if s == "done" || s == "error" || s == "stopped" || (s == "idle" && !t.isEmpty) {
            let w = DispatchWorkItem { [weak self] in
                guard let me = self, me.ownState == s else { return }
                me.ownState = "idle"
                me.ownText = ""
                me.refreshPet()
            }
            resetWork = w
            DispatchQueue.main.asyncAfter(deadline: .now() + (s == "error" ? 25 : s == "stopped" ? 3 : 12), execute: w)
        }
        refreshPet()
    }

    func externalStatuses() -> [Status] {
        let fm = FileManager.default
        var out: [Status] = []
        let now = Date()
        for f in (try? fm.contentsOfDirectory(atPath: statusDir)) ?? [] where f.hasSuffix(".json") {
            let p = "\(statusDir)/\(f)"
            guard let data = fm.contents(atPath: p),
                  let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
            let id = o["session_id"] as? String ?? f
            let ts = Date(timeIntervalSince1970: (o["ts"] as? Double) ?? 0)
            let age = now.timeIntervalSince(ts)
            if age > 86400 { try? fm.removeItem(atPath: p); continue }
            if id == sessionId || (o["own"] as? Bool) == true { continue }
            let state = o["state"] as? String ?? "idle"
            let limit: Double = ["waiting": 3600, "working": 900, "error": 60, "done": 12][state] ?? 0
            if age > limit { continue }
            let since = (o["since"] as? Double).map { Date(timeIntervalSince1970: $0) }
            out.append(Status(state: state, text: o["text"] as? String ?? "", app: o["app"] as? String, ts: ts, id: id, since: since))
        }
        return out
    }

    func topStatus() -> Status? {
        var all = externalStatuses()
        all.append(Status(state: ownState, text: ownText, app: Bundle.main.bundleIdentifier, ts: ownTS, id: "own", since: ownWorkStart))
        return all.max { a, b in
            let pa = Self.prio[a.state] ?? 0, pb = Self.prio[b.state] ?? 0
            return pa != pb ? pa < pb : a.ts < b.ts
        }
    }

    // Every terminal / Claude.app session from the hook files, for the chat window's Terminal panel.
    func pushSessions() {
        let fm = FileManager.default
        var list: [[String: Any]] = []
        let now = Date().timeIntervalSince1970
        for f in (try? fm.contentsOfDirectory(atPath: statusDir)) ?? [] where f.hasSuffix(".json") {
            guard let data = fm.contents(atPath: "\(statusDir)/\(f)"),
                  let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  (o["own"] as? Bool) != true, (o["session_id"] as? String) != sessionId else { continue }
            let ts = (o["ts"] as? Double) ?? 0
            let st = o["state"] as? String ?? ""
            // a "working" file that went quiet for 15 min is most likely a closed terminal
            if now - ts > 12 * 3600 || (st == "working" && now - ts > 900) { continue }
            var o2 = o
            if let sid = o["session_id"] as? String { o2["hold"] = fm.fileExists(atPath: "\(replyHoldDir)/\(sid)") }
            if let cwd = o["cwd"] as? String, !cwd.isEmpty { o2["holdDir"] = fm.fileExists(atPath: replyHoldDirFlag(cwd)) }
            list.append(o2)
        }
        list.sort { (($0["ts"] as? Double) ?? 0) > (($1["ts"] as? Double) ?? 0) }
        let s = jsonString(["type": "sassy", "kind": "sessions", "list": list, "now": now])
        // "now" changes each tick; compare without it
        let key = jsonString(["l": list])
        if key == lastSessionsPush { return }
        lastSessionsPush = key
        js("sassy.recv(\(jsLit(s)))")
    }

    func refreshPet() {
        // heartbeat: the PermissionRequest hook only waits for an answer while Sassy is running
        if !FileManager.default.createFile(atPath: alivePath, contents: nil) {
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: alivePath)
        }
        pushSessions()
        let ext = externalStatuses()
        for s in ext where s.state == "waiting" && !notifiedWaiting.contains(s.id + "\(s.ts.timeIntervalSince1970)") {
            notifiedWaiting.insert(s.id + "\(s.ts.timeIntervalSince1970)")
            notify(s.text.isEmpty ? "A Claude session needs you" : s.text.replacingOccurrences(of: "Woof! ", with: ""), session: s.id)
        }
        // Terminal / Claude.app sessions finishing a task get a woof too.
        for s in ext where s.state == "done" || s.state == "error" {
            let k = s.id + "\(s.ts.timeIntervalSince1970)"
            if !woofedKeys.contains(k) {
                woofedKeys.insert(k)
                if s.state == "done" { woof(); celebrate(s.text) } else { whimper() }
            }
        }
        // Long-running tasks (not while waiting on you): sleepy yawn on schedule.
        let now = Date()
        var working = ext.filter { $0.state == "working" && $0.since != nil }
        if ownState == "working", let st = ownWorkStart {
            working.append(Status(state: "working", text: ownText, app: nil, ts: ownTS, id: "own", since: st))
        }
        for w in working {
            let key = w.id == "own" ? "own" : w.id + "\(w.since!.timeIntervalSince1970)"
            let n = yawnCounts[key] ?? 0
            if Self.yawnDue(now.timeIntervalSince(w.since!), n) { yawnCounts[key] = n + 1; yawn() }
        }
        guard var top = topStatus() else { return }
        // Celebrate for 3s unless someone is waiting on you (that stays most urgent).
        if now < celebrateUntil && top.state != "waiting" {
            top = Status(state: "done", text: celebrateText, app: nil, ts: now, id: "celebrate")
        }
        var text = top.text
        var variant = top.state == "working" ? Self.variantFor(top.text) : ""
        if top.state == "working", let st = top.since, now.timeIntervalSince(st) >= 60 {
            text = Self.stillOn(now.timeIntervalSince(st))
            variant = "tired"
        }
        let busy = ext.filter { $0.state == "working" || $0.state == "waiting" }.count + (ownState == "working" || ownState == "waiting" ? 1 : 0)
        if busy > 1 && (top.state == "working" || top.state == "waiting") { text += "  (+\(busy - 1))" }
        let key = top.state + "|" + variant + "|" + text
        if key == shownKey { return }
        shownKey = key
        petWeb.evaluateJavaScript("window.pet && pet.set(\(jsLit(top.state)), \(jsLit(text)), \(jsLit(variant)))")
    }

    // MARK: global hotkey ⌃⌥Space
    func registerHotKey() {
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
            DispatchQueue.main.async { (NSApp.delegate as? AppDelegate)?.toggleChat() }
            return noErr
        }, 1, &spec, nil, nil)
        let id = EventHotKeyID(signature: OSType(0x4252_4E49), id: 1)
        RegisterEventHotKey(UInt32(kVK_Space), UInt32(controlKey | optionKey), id, GetApplicationEventTarget(), 0, &hotKeyRef)
    }

    func applicationWillTerminate(_ n: Notification) { session.stop() }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
