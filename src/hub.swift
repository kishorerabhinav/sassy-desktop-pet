// Sassy's notification hub: everything that wants your attention, in one dream circle around the pet.
// Sources (all read-only, all local to this Mac):
//   - macOS Notification Center database (needs Full Disk Access): Slack, Outlook, Teams, anything
//   - Tableau extract refresh tracker status files (~/.config/tableau-empty-extract/status_*.json)
//   - Claude sessions from the hook files (~/.claude-pet/sessions/*.json): waiting / done / error
// While Sassy runs she also closes the tracker's own ProgressPanel card: the refresh shows inside her circle instead.
import AppKit
import SQLite3

final class NotificationHub {
    let ncDB = (home as NSString).appendingPathComponent("Library/Group Containers/group.com.apple.usernoted/db2/db")
    let tableauDir = (home as NSString).appendingPathComponent(".config/tableau-empty-extract")
    let progressPanel = (home as NSString).appendingPathComponent(".config/tableau-empty-extract/bin/ProgressPanel")
    let dismissedPath = (home as NSString).appendingPathComponent(".claude-pet/dismissed.json")
    /// notifications Sassy posts herself (and the old osascript ones) are already shown by the pet
    let skipApps: Set<String> = ["com.abkr.sassy-pet", "com.apple.scripteditor2"]
    var dismissed: [String: Double] = [:]
    var macAccess = true
    private var iconCache: [String: String] = [:]
    private var nameCache: [String: String] = [:]

    init() {
        if let d = FileManager.default.contents(atPath: dismissedPath),
           let o = try? JSONSerialization.jsonObject(with: d) as? [String: Double] { dismissed = o }
    }

    func dismiss(_ ids: [String]) {
        let now = Date().timeIntervalSince1970
        ids.forEach { dismissed[$0] = now }
        dismissed = dismissed.filter { now - $0.value < 3 * 86400 }   // forget after 3 days
        if let d = try? JSONSerialization.data(withJSONObject: dismissed) { try? d.write(to: URL(fileURLWithPath: dismissedPath)) }
    }

    /// All current items, newest first. Each is a plain dictionary for the page.
    func collect(ownSession: String?) -> [[String: Any]] {
        var items = macNotifications() + tableauRefreshes() + claudeSessions(ownSession: ownSession)
        items = items.filter { dismissed[$0["id"] as! String] == nil }
        items.sort { (($0["ts"] as? Double) ?? 0) > (($1["ts"] as? Double) ?? 0) }
        return items
    }

    // MARK: macOS Notification Center
    func macNotifications() -> [[String: Any]] {
        var db: OpaquePointer?
        let uri = "file:\(ncDB.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ncDB)?mode=ro"
        guard sqlite3_open_v2(uri, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, nil) == SQLITE_OK else {
            sqlite3_close(db); macAccess = false; return []
        }
        defer { sqlite3_close(db) }
        let since = Date().timeIntervalSinceReferenceDate - 86400
        let sql = "select r.rec_id, a.identifier, r.data, r.delivered_date from record r join app a on a.app_id = r.app_id " +
                  "where r.delivered_date > \(since) and a.identifier not in (\(skipApps.map { "'\($0)'" }.joined(separator: ","))) " +
                  "order by r.delivered_date desc limit 80"
        var st: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &st, nil) == SQLITE_OK else { macAccess = false; return [] }
        defer { sqlite3_finalize(st) }
        macAccess = true
        var out: [[String: Any]] = []
        while sqlite3_step(st) == SQLITE_ROW {
            let rec = sqlite3_column_int64(st, 0)
            let bundle = sqlite3_column_text(st, 1).map { String(cString: $0) } ?? ""
            if skipApps.contains(bundle) { continue }
            var title = "", sub = "", body = ""
            if let blob = sqlite3_column_blob(st, 2) {
                let data = Data(bytes: blob, count: Int(sqlite3_column_bytes(st, 2)))
                if let pl = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
                   let req = pl["req"] as? [String: Any] {
                    title = req["titl"] as? String ?? ""; sub = req["subt"] as? String ?? ""; body = req["body"] as? String ?? ""
                }
            }
            let ts = sqlite3_column_double(st, 3) + Date.timeIntervalBetween1970AndReferenceDate
            out.append(["id": "mac:\(rec)", "kind": "mac", "bundle": bundle, "app": appName(bundle), "icon": appIcon(bundle),
                        "title": title, "sub": sub, "body": String(body.prefix(220)), "ts": ts])
        }
        return out
    }

    func appName(_ b: String) -> String {
        if let n = nameCache[b] { return n }
        var n = b.components(separatedBy: ".").last ?? b
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: b) {
            n = FileManager.default.displayName(atPath: url.path).replacingOccurrences(of: ".app", with: "")
        }
        nameCache[b] = n; return n
    }

    func appIcon(_ b: String) -> String {
        if let i = iconCache[b] { return i }
        var s = ""
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: b) {
            let img = NSWorkspace.shared.icon(forFile: url.path)
            let r = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 48, pixelsHigh: 48, bitsPerSample: 8, samplesPerPixel: 4,
                                     hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: r)
            img.draw(in: NSRect(x: 0, y: 0, width: 48, height: 48))
            NSGraphicsContext.restoreGraphicsState()
            if let png = r.representation(using: .png, properties: [:]) { s = "data:image/png;base64," + png.base64EncodedString() }
        }
        iconCache[b] = s; return s
    }

    // MARK: Tableau refresh tracker
    func tableauRefreshes() -> [[String: Any]] {
        let fm = FileManager.default
        let now = Date().timeIntervalSince1970
        var out: [[String: Any]] = []
        for f in (try? fm.contentsOfDirectory(atPath: tableauDir)) ?? [] where f.hasPrefix("status_") && f.hasSuffix(".json") {
            let p = "\(tableauDir)/\(f)"
            guard let attrs = try? fm.attributesOfItem(atPath: p), let m = (attrs[.modificationDate] as? Date)?.timeIntervalSince1970,
                  now - m < 86400, let d = fm.contents(atPath: p),
                  var o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { continue }
            let state = o["state"] as? String ?? "running"
            let lastPoll = (o["last_poll_epoch"] as? Double) ?? m
            if state == "running" && now - lastPoll > 6 * 3600 { continue }       // abandoned tracker
            let key = f.replacingOccurrences(of: ".json", with: "")
            o["id"] = "tab:\(key):\(state)"       // finishing makes it a new, unread item
            o["kind"] = "tableau"
            o["ts"] = state == "running" ? ((o["start_epoch"] as? Double) ?? m) : m
            o["stale"] = state == "running" && now - lastPoll > 300
            out.append(o)
        }
        return out
    }

    /// Close the tracker's own floating card: Sassy shows the refresh instead (only while she's running).
    func closeTrackerCards() {
        for app in NSWorkspace.shared.runningApplications where app.executableURL?.path == progressPanel {
            app.terminate()
        }
        // a bare binary may not register as an NSRunningApplication: fall back to its process
        let t = Process()
        t.executableURL = URL(fileURLWithPath: "/usr/bin/pkill")
        t.arguments = ["-f", progressPanel]
        try? t.run()
    }

    // MARK: Claude sessions
    func claudeSessions(ownSession: String?) -> [[String: Any]] {
        let fm = FileManager.default
        let now = Date().timeIntervalSince1970
        var out: [[String: Any]] = []
        for f in (try? fm.contentsOfDirectory(atPath: statusDir)) ?? [] where f.hasSuffix(".json") {
            guard let d = fm.contents(atPath: "\(statusDir)/\(f)"),
                  let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
                  (o["own"] as? Bool) != true else { continue }
            let sid = o["session_id"] as? String ?? f
            if sid == ownSession { continue }
            let state = o["state"] as? String ?? ""
            let ts = (o["ts"] as? Double) ?? 0
            guard ["waiting", "done", "error"].contains(state), now - ts < 12 * 3600 else { continue }
            let cwd: String = (o["cwd"] as? String) ?? ""
            let folder: String = (cwd as NSString).lastPathComponent
            let reply: String = (o["reply"] as? String) ?? ""
            let text: String = (o["text"] as? String) ?? ""
            let body: String = String((reply.isEmpty ? text : reply).prefix(220))
            var item: [String: Any] = ["id": "cl:\(sid):\(state):\(Int(ts))", "kind": "claude", "sid": sid, "state": state]
            item["title"] = "Claude · " + (folder.isEmpty ? "session" : folder)
            item["body"] = body
            item["app"] = (o["app"] as? String) ?? ""
            item["ts"] = ts
            out.append(item)
        }
        return out
    }
}
