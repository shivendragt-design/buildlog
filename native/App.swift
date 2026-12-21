import AppKit
import UniformTypeIdentifiers
import WebKit

private let scheme = "buildlog"

/** How the window looks, as the backend worked it out from the theme. */
struct Look {
  var theme = "system", base = "system", light = "#ffffff", dark = "#161719"
  var lights = CGPoint(x: 16, y: 18)
  var prefs: [String: Any] = [:]
  init() {}
  init(_ o: [String: Any]) {
    theme = o["theme"] as? String ?? theme
    base = o["base"] as? String ?? base
    light = o["light"] as? String ?? light
    dark = o["dark"] as? String ?? dark
    prefs = o["prefs"] as? [String: Any] ?? [:]
    if let p = o["lights"] as? [String: Double] { lights = CGPoint(x: p["x"] ?? 16, y: p["y"] ?? 18) }
  }
  var appearance: NSAppearance? { base == "dark" ? NSAppearance(named: .darkAqua) : base == "light" ? NSAppearance(named: .aqua) : nil }
  static func color(_ hex: String) -> NSColor {
    let n = Int(hex.dropFirst(), radix: 16) ?? 0xffffff
    return NSColor(srgbRed: CGFloat(n >> 16 & 255) / 255, green: CGFloat(n >> 8 & 255) / 255, blue: CGFloat(n & 255) / 255, alpha: 1)
  }
  var color: NSColor {
    let (light, dark) = (Look.color(light), Look.color(dark))
    return NSColor(name: nil) { $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light }
  }
}

/// The page's files, from the app's own Resources. Nothing else can be loaded.
private final class Pages: NSObject, WKURLSchemeHandler {
  private let root = Bundle.main.resourceURL!.appendingPathComponent("renderer").standardizedFileURL
  private let types = ["html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8", "woff2": "font/woff2", "png": "image/png", "svg": "image/svg+xml"]

  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    let url = task.request.url!
    let file = root.appendingPathComponent(url.path).standardizedFileURL
    guard file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file, options: .mappedIfSafe) else { return task.didFailWithError(URLError(.fileDoesNotExist)) }
    task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": types[file.pathExtension] ?? "application/octet-stream", "Content-Length": String(data.count)])!)
    task.didReceive(data)
    task.didFinish()
  }
  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

/// Passes the page's calls on without keeping the window alive.
private final class Messages: NSObject, WKScriptMessageHandlerWithReply {
  weak var app: App?
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler reply: @escaping (Any?, String?) -> Void) {
    guard message.frameInfo.isMainFrame, let app, message.webView === app.page, let body = message.body as? [Any], let channel = body.first as? String else { return reply(nil, "Not allowed") }
    app.received(channel, body.count > 1 ? body[1] as? String ?? "[]" : "[]", reply)
  }
}

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, NSMenuItemValidation {
  private let environment = ProcessInfo.processInfo.environment
  private let dataDir: String
  private let resources = Bundle.main.resourceURL!
  private var window: NSWindow?
  private(set) var page: WKWebView?
  private var look = Look()
  private var backend: Engine!
  private var sync: Engine?
  private var replies: [Int: (Any?, String?) -> Void] = [:]
  private var request = 0
  private var loaded = false
  private var early: [String] = []
  private var quitting = false
  private let messages = Messages()
  private var watching: NSKeyValueObservation?
  private var statusBar: StatusBar?
  private var devURL: URL? { environment["BUILDLOG_DEV_URL"].flatMap(URL.init(string:)) }

  override init() {
    dataDir = environment["BUILDLOG_DATA_DIR"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0).path }
      ?? NSHomeDirectory() + "/Library/Application Support/Buildlog"
    super.init()
    messages.app = self
  }

  // MARK: The backend

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.mainMenu = menu()
    if environment["BUILDLOG_CHECK"] == nil {
      statusBar = StatusBar(open: { [unowned self] in
        NSApp.activate(ignoringOtherApps: true)
        _ = applicationShouldHandleReopen(NSApp, hasVisibleWindows: false)
      }, refresh: { [unowned self] in backend.post { self.backend.call("__refreshLimits") } })
    }
    backend = Engine(name: "main", script: resources.appendingPathComponent("main/index.js")) { [unowned self] engine in
      engine.define("dataDir") { [dataDir] c in c.make(dataDir) }
      engine.define("send") { [unowned self] c in
        let script = "__buildlog(\(json(c.string(0))),\(c.string(1)))"
        DispatchQueue.main.async { self.emit(script) }
        return c.undefined
      }
      engine.define("reply") { [unowned self] c in
        let (id, ok, value) = (c.int(0), c.bool(1), c.string(2))
        DispatchQueue.main.async { self.replies.removeValue(forKey: id)?((ok ? "+" : "-") + value, nil) }
        return c.undefined
      }
      engine.define("ask") { [unowned self] c in
        let (id, what, options) = (c.int(0), c.string(1), parse(c.string(2)) as? [String: Any] ?? [:])
        DispatchQueue.main.async {
          self.asked(what, options) { answer in self.backend.post { self.backend.call("__answered", id, json(answer ?? NSNull())) } }
        }
        return c.undefined
      }
      engine.define("syncStart") { [unowned self] c in
        startSync()
        return c.undefined
      }
      engine.define("syncPost") { [unowned self] c in
        let message = c.string(0)
        sync?.post { [weak sync] in sync?.call("__message", message) }
        return c.undefined
      }
    }
  }

  /// Called on the backend's thread, which is the only one that uses `sync`.
  private func startSync() {
    sync?.stop()
    let engine = Engine(name: "sync", script: resources.appendingPathComponent("main/sync-worker.js")) { [unowned self] engine in
      engine.define("post") { [unowned self] c in
        let message = c.string(0)
        backend.post { self.backend.call("__synced", message) }
        return c.undefined
      }
    }
    let say = engine.failed
    engine.failed = { [unowned self] problem in
      say(problem)
      let message = json(["type": "failed", "message": problem.split(separator: "\n").first.map(String.init) ?? problem])
      backend.post { self.backend.call("__synced", message) }
    }
    sync = engine
  }

  /// From the page. What the page may reach is decided by `handle` in src/main/index.ts, apart from these few.
  func received(_ channel: String, _ args: String, _ reply: @escaping (Any?, String?) -> Void) {
    switch channel {
    case "window-drag":
      reply(nil, nil)
      if let window, let event = NSApp.currentEvent, NSEvent.pressedMouseButtons & 1 == 1 { window.performDrag(with: event) }
    case "window-zoom":
      reply(nil, nil)
      let action = UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") ?? "Maximize"
      if action == "Minimize" { window?.performMiniaturize(nil) } else if action != "None" { window?.performZoom(nil) }
    case "copy":
      let text = (parse(args) as? [Any])?.first as? String ?? ""
      NSPasteboard.general.clearContents()
      reply(NSPasteboard.general.setString(text, forType: .string) ? "+" : "-The text could not be copied.", nil)
    case "picture" where environment["BUILDLOG_CHECK"] != nil:
      picture((parse(args) as? [Any])?.first as? String ?? "") { reply("+", nil) }
    case "lights" where environment["BUILDLOG_CHECK"] != nil:
      // Where the window's buttons are, measured from its top left corner.
      let buttons = [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].compactMap { window?.standardWindowButton($0) }
      reply("+" + json(buttons.map { button -> [CGFloat] in
        let at = button.convert(button.bounds, to: nil)
        return [at.minX, window!.frame.height - at.maxY, at.width]
      }), nil)
    case "close" where environment["BUILDLOG_CHECK"] != nil:
      // Closes the window as its button does, and opens it again after a while, as a click in the Dock does.
      reply("+", nil)
      window?.performClose(nil)
      let seconds = ((parse(args) as? [Any])?.first as? Double) ?? 0
      DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [self] in
        print("CLOSED \(page == nil)")
        fflush(stdout)
        _ = applicationShouldHandleReopen(NSApp, hasVisibleWindows: false)
      }
    default:
      request += 1
      let id = request
      replies[id] = reply
      backend.post { [backend] in backend!.call("__request", id, channel, args) }
    }
  }

  private func emit(_ script: String) {
    guard let page else { return }
    if loaded { page.evaluateJavaScript(script) } else { early.append(script) }
  }

  private func asked(_ what: String, _ options: [String: Any], _ answer: @escaping (Any?) -> Void) {
    switch what {
    case "window":
      look = Look(options)
      openWindow()
      answer(nil)
    case "look":
      look = Look(options)
      applyLook()
      answer(nil)
    case "limits":
      statusBar?.update(options)
      answer(nil)
    case "reveal":
      NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: options["path"] as? String ?? "/")])
      answer(nil)
    case "choose-folder":
      let panel = NSOpenPanel()
      panel.title = options["title"] as? String ?? ""
      panel.message = options["message"] as? String ?? ""
      panel.canChooseFiles = false
      panel.canChooseDirectories = true
      panel.showsHiddenFiles = options["hidden"] as? Bool ?? false
      panel.canCreateDirectories = options["create"] as? Bool ?? false
      show(panel) { answer($0 == .OK ? panel.url?.path : nil) }
    case "save-file":
      let panel = NSSavePanel()
      panel.title = options["title"] as? String ?? ""
      panel.nameFieldStringValue = options["name"] as? String ?? ""
      panel.directoryURL = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
      panel.allowedContentTypes = [UTType(filenameExtension: options["type"] as? String ?? "md") ?? .plainText]
      panel.canCreateDirectories = true
      show(panel) { answer($0 == .OK ? panel.url?.path : nil) }
    default: answer(nil)
    }
  }
  private func show(_ panel: NSSavePanel, _ done: @escaping (NSApplication.ModalResponse) -> Void) {
    if let window { panel.beginSheetModal(for: window, completionHandler: done) } else { panel.begin(completionHandler: done) }
  }

  // MARK: The window

  private func openWindow() {
    if let window { return window.makeKeyAndOrderFront(nil) }
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 840), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: true)
    window.title = "Buildlog"
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.isReleasedWhenClosed = false
    window.tabbingMode = .disallowed
    window.contentMinSize = NSSize(width: 420, height: 480)
    window.collectionBehavior = [.fullScreenPrimary]
    window.delegate = self
    window.center()
    self.window = window

    let settings = WKWebViewConfiguration()
    // The page keeps nothing itself. Everything that lasts is in Buildlog's own database.
    settings.websiteDataStore = .nonPersistent()
    settings.setURLSchemeHandler(Pages(), forURLScheme: scheme)
    settings.userContentController.addScriptMessageHandler(messages, contentWorld: .page, name: "buildlog")
    let bridge = (try? String(contentsOf: resources.appendingPathComponent("main/bridge.js"), encoding: .utf8)) ?? ""
    settings.userContentController.addUserScript(WKUserScript(source: "window.__prefs = \(json(look.prefs));\n" + bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    settings.preferences.javaScriptCanOpenWindowsAutomatically = true
    settings.preferences.isElementFullscreenEnabled = false
    if #available(macOS 14.0, *) { settings.allowsInlinePredictions = false }

    let page = WKWebView(frame: window.contentView!.bounds, configuration: settings)
    page.autoresizingMask = [.width, .height]
    page.navigationDelegate = self
    page.uiDelegate = self
    page.allowsBackForwardNavigationGestures = false
    page.allowsMagnification = false
    if devURL != nil, #available(macOS 13.3, *) { page.isInspectable = true }
    if environment["BUILDLOG_CHECK"] != nil || environment["BUILDLOG_BACKGROUND"] == "1" {
      // A check runs behind other windows, and has to behave as if it were in front.
      let visible = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
      if page.responds(to: visible) { unsafeBitCast(page.method(for: visible), to: (@convention(c) (AnyObject, Selector, Bool) -> Void).self)(page, visible, false) }
    }
    window.contentView!.addSubview(page)
    window.initialFirstResponder = page
    self.page = page
    loaded = false
    early = []
    applyLook()
    // The buttons are put back where macOS wants them whenever their bar is laid out again.
    watching = window.standardWindowButton(.closeButton)?.superview?.observe(\.frame) { [weak self] _, _ in self?.placeLights() }

    var address = URLComponents(url: devURL ?? URL(string: "\(scheme)://app/index.html")!, resolvingAgainstBaseURL: false)!
    address.queryItems = [URLQueryItem(name: "theme", value: look.theme)]
    page.load(URLRequest(url: address.url!))
  }

  private func applyLook() {
    NSApp.appearance = look.appearance
    window?.backgroundColor = look.color
    page?.underPageBackgroundColor = look.color
    placeLights()
  }

  private func placeLights() {
    guard let window, !window.styleMask.contains(.fullScreen), let close = window.standardWindowButton(.closeButton), let bar = close.superview?.superview else { return }
    let buttons = [close, window.standardWindowButton(.miniaturizeButton), window.standardWindowButton(.zoomButton)].compactMap { $0 }
    let gap = buttons.count > 1 ? buttons[1].frame.minX - close.frame.minX : 20
    let height = close.frame.height + 2 * look.lights.y
    let frame = NSRect(x: bar.frame.minX, y: window.frame.height - height, width: bar.frame.width, height: height)
    if bar.frame != frame { bar.frame = frame }
    for (i, button) in buttons.enumerated() {
      let origin = NSPoint(x: look.lights.x + CGFloat(i) * gap, y: look.lights.y)
      if button.frame.origin != origin { button.setFrameOrigin(origin) }
    }
  }
  func windowDidResize(_ notification: Notification) { placeLights() }
  func windowDidBecomeKey(_ notification: Notification) { placeLights() }
  func windowDidExitFullScreen(_ notification: Notification) { placeLights() }

  /// The page saves what was just typed when it is told it is closing. Its message arrives before the answer to this.
  private func settle(_ done: @escaping () -> Void) {
    guard let page, loaded else { return done() }
    var waiting = true
    let once = { if waiting { waiting = false; done() } }
    page.evaluateJavaScript("window.dispatchEvent(new Event('beforeunload')); 0") { _, _ in once() }
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { once() }
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    settle { sender.close() }
    return false
  }
  func windowWillClose(_ notification: Notification) {
    watching = nil
    page?.stopLoading()
    page?.removeFromSuperview()
    page?.configuration.userContentController.removeAllScriptMessageHandlers()
    page = nil
    window?.delegate = nil
    window = nil
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    loaded = true
    for script in early { webView.evaluateJavaScript(script) }
    early = []
    if window?.isVisible == false {
      if environment["BUILDLOG_BACKGROUND"] == "1" { window?.orderBack(nil) } else {
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
      }
    }
    placeLights()
    selfCheck()
  }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    loaded = false
    webView.reload()
  }

  /// Transcripts are untrusted text. Links open in the browser; the window itself never navigates.
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let url = action.request.url
    let own = action.targetFrame?.isMainFrame == true && (url?.scheme == scheme || (devURL != nil && url?.host == devURL!.host && url?.port == devURL!.port)) && action.navigationType != .linkActivated
    if action.targetFrame == nil { browse(url) }
    decisionHandler(own ? .allow : .cancel)
  }
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    browse(action.request.url)
    return nil
  }
  private func browse(_ url: URL?) {
    if let url, ["http", "https"].contains(url.scheme?.lowercased()) { NSWorkspace.shared.open(url) }
  }

  // MARK: The app

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
    if let window { window.isMiniaturized ? window.deminiaturize(nil) : window.makeKeyAndOrderFront(nil) } else if backend != nil { openWindow() }
    return false
  }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
  func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    if quitting { return .terminateLater }
    quitting = true
    backend.post { [self] in
      let busy = Int(backend.context.objectForKeyedSubscript("__busy")?.call(withArguments: [])?.toInt32() ?? 0)
      DispatchQueue.main.async { self.quit(busy) }
    }
    return .terminateLater
  }
  private func quit(_ busy: Int) {
    if busy > 0 {
      // Quitting ends Claude's work mid-way, so it is never done by accident.
      let alert = NSAlert()
      alert.alertStyle = .warning
      alert.messageText = busy == 1 ? "Claude is still working in a session" : "Claude is still working in \(busy) sessions"
      alert.informativeText = "Quitting stops it. What it has done so far is kept, and you can continue later."
      alert.addButton(withTitle: "Quit and stop Claude")
      alert.addButton(withTitle: "Cancel").keyEquivalent = "\u{1b}"
      if alert.runModal() != .alertFirstButtonReturn {
        quitting = false
        return NSApp.reply(toApplicationShouldTerminate: false)
      }
    }
    settle { [self] in
      backend.post { [self] in
        backend.call("__quit")
        DispatchQueue.main.async { NSApp.reply(toApplicationShouldTerminate: true) }
      }
    }
  }

  // MARK: The menu

  private func menu() -> NSMenu {
    func item(_ title: String, _ action: Selector?, _ key: String = "", _ flags: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
      let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
      item.keyEquivalentModifierMask = flags
      item.target = target
      return item
    }
    func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
      let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
      holder.submenu = NSMenu(title: title)
      items.forEach { holder.submenu!.addItem($0) }
      return holder
    }
    let services = menu("Services", [])
    NSApp.servicesMenu = services.submenu
    let windows = menu("Window", [
      item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), item("Zoom", #selector(NSWindow.performZoom(_:))), .separator(), item("Bring All to Front", #selector(NSApplication.arrangeInFront(_:))),
    ])
    NSApp.windowsMenu = windows.submenu
    let main = NSMenu()
    for entry in [
      menu("Buildlog", [
        item("About Buildlog", #selector(NSApplication.orderFrontStandardAboutPanel(_:))), .separator(), services, .separator(),
        item("Hide Buildlog", #selector(NSApplication.hide(_:)), "h"), item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]), item("Show All", #selector(NSApplication.unhideAllApplications(_:))), .separator(),
        item("Quit Buildlog", #selector(NSApplication.terminate(_:)), "q"),
      ]),
      menu("File", [item("Close Window", #selector(NSWindow.performClose(_:)), "w")]),
      menu("Edit", [
        item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "z", [.command, .shift]), .separator(),
        item("Cut", #selector(NSText.cut(_:)), "x"), item("Copy", #selector(NSText.copy(_:)), "c"), item("Paste", #selector(NSText.paste(_:)), "v"),
        item("Paste and Match Style", #selector(NSTextView.pasteAsPlainText(_:)), "v", [.command, .option, .shift]), item("Delete", #selector(NSText.delete(_:))), item("Select All", #selector(NSText.selectAll(_:)), "a"),
      ]),
      menu("View", (devURL == nil ? [] : [item("Reload", #selector(reload), "r", target: self), .separator()]) + [
        item("Actual Size", #selector(actualSize), "0", target: self), item("Zoom In", #selector(zoomIn), "+", target: self), item("Zoom Out", #selector(zoomOut), "-", target: self), .separator(),
        item("Toggle Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]),
      ]),
      windows,
    ] { main.addItem(entry) }
    return main
  }
  func validateMenuItem(_ item: NSMenuItem) -> Bool { page != nil }
  @objc private func reload() { page?.reload() }
  @objc private func actualSize() { page?.pageZoom = 1 }
  // The same steps as before: each is a fifth larger or smaller, taken by halves.
  @objc private func zoomIn() { if let page { page.pageZoom = min(5, page.pageZoom * pow(1.2, 0.5)) } }
  @objc private func zoomOut() { if let page { page.pageZoom = max(0.25, page.pageZoom / pow(1.2, 0.5)) } }

  // MARK: Checks

  /// For scripts/check-app.mjs: runs a script in the page, prints what it returns, and saves a picture of the page.
  private func selfCheck() {
    guard let path = environment["BUILDLOG_CHECK"], let script = try? String(contentsOfFile: path, encoding: .utf8), let page else { return }
    page.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { [weak self] result in
      switch result {
      case .success(let value): print("CHECK \(json(value))")
      case .failure(let error): print("CHECK-FAILED \((error as NSError).userInfo)")
      }
      fflush(stdout)
      if self?.environment["BUILDLOG_CHECK_QUIT"] == "1" { NSApp.terminate(nil) }
    }
  }
  private func picture(_ path: String, _ done: @escaping () -> Void) {
    page?.takeSnapshot(with: nil) { image, _ in
      if let tiff = image?.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) { try? png.write(to: URL(fileURLWithPath: path)) }
      done()
    }
  }
}
