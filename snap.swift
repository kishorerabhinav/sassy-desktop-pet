import AppKit
import WebKit
let args = CommandLine.arguments
let app = NSApplication.shared
let win = NSWindow(contentRect: NSRect(x: -3000, y: 0, width: 840, height: 780), styleMask: [.borderless], backing: .buffered, defer: false)
let wv = WKWebView(frame: win.contentView!.bounds)
win.contentView = wv
win.orderFront(nil)
wv.loadFileURL(URL(fileURLWithPath: args[1]), allowingReadAccessTo: URL(fileURLWithPath: "/"))
DispatchQueue.main.asyncAfter(deadline: .now() + Double(args[3])!) {
    wv.takeSnapshot(with: nil) { img, err in
        if let img = img, let t = img.tiffRepresentation, let r = NSBitmapImageRep(data: t), let png = r.representation(using: .png, properties: [:]) {
            try? png.write(to: URL(fileURLWithPath: args[2]))
        } else { print("snapshot failed", err as Any) }
        exit(0)
    }
}
app.run()
