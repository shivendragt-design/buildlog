import AppKit

/// The three plan-limit rings from the sidebar, in the menu bar: the outer ring is the week, the inner ring and the
/// number beside it are the last 5 hours. Clicking shows each agent's numbers and when they reset.
final class StatusBar: NSObject, NSMenuDelegate {
  private struct Limit { let used: Double; let resets: Date? }
  private struct Provider { let id: String; let name: String; let light: NSColor; let dark: NSColor }

  /// The same colours as --provider-* in src/renderer/src/index.css.
  private static let providers = [
    Provider(id: "claude", name: "Claude", light: rgb("#d97757"), dark: rgb("#e08263")),
    Provider(id: "chatgpt", name: "Codex", light: rgb("#4285f4"), dark: rgb("#6098f7")),
    Provider(id: "antigravity", name: "Antigravity", light: rgb("#047857"), dark: rgb("#34d399")),
  ]
  private static let high = 0.8
  private static let ring: CGFloat = 16
  private static let font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium)
  private static let bold = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .bold)

  private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  private var active: [Provider] = []
  private var known: [String: (at: Date?, limits: [String: Limit])] = [:]
  private var timer: Timer?
  private let open: () -> Void
  private let refresh: () -> Void

  init(open: @escaping () -> Void, refresh: @escaping () -> Void) {
    self.open = open
    self.refresh = refresh
    super.init()
    let menu = NSMenu()
    menu.delegate = self
    item.menu = menu
    item.button?.imagePosition = .imageOnly
    draw()
    // A window that has reset no longer holds its old number, so look again every minute.
    timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in self?.draw() }
  }

  /// `ProviderLimits` from src/shared/usage.ts: times are in milliseconds.
  func update(_ all: [String: Any]) {
    active = Self.providers.filter { all.keys.contains($0.id) }
    known = [:]
    for (id, value) in all {
      guard let one = value as? [String: Any], let list = one["limits"] as? [[String: Any]] else { continue }
      var limits: [String: Limit] = [:]
      for l in list {
        guard let key = l["id"] as? String, let used = (l["used"] as? NSNumber)?.doubleValue else { continue }
        limits[key] = Limit(used: used, resets: (l["resets"] as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue / 1000) })
      }
      known[id] = ((one["at"] as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue / 1000) }, limits)
    }
    draw()
  }

  /// What is used of one window, or nil when it is not known. After its reset it starts again from nothing.
  private func used(_ id: String, _ window: String) -> Double? {
    guard let limit = known[id]?.limits[window] else { return nil }
    if let resets = limit.resets, resets <= Date() { return 0 }
    return limit.used
  }

  private static func percent(_ used: Double?) -> String { used.map { "\(Int(($0 * 100).rounded()))%" } ?? "–" }

  // MARK: The icon

  private func draw() {
    item.isVisible = !active.isEmpty
    guard !active.isEmpty else { return }
    let values = active.map { p in (p, used(p.id, "five_hour"), used(p.id, "seven_day")) }
    let gap: CGFloat = 3, space: CGFloat = 7
    let texts = values.map { _, hours, _ in Self.percent(hours).replacingOccurrences(of: "%", with: "") }
    let widths = zip(values, texts).map { value, text in
      (text as NSString).size(withAttributes: [.font: (value.1 ?? 0) >= Self.high ? Self.bold : Self.font]).width.rounded(.up)
    }
    let width = zip(values, widths).reduce(CGFloat(0)) { sum, pair in sum + Self.ring + gap + pair.1 } + space * CGFloat(values.count - 1)
    let height: CGFloat = 18
    let image = NSImage(size: NSSize(width: width, height: height), flipped: false) { _ in
      // Drawn when shown, so the colours follow the menu bar's light or dark look.
      let dark = NSAppearance.currentDrawing().bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
      var x: CGFloat = 0
      for (i, (provider, hours, week)) in values.enumerated() {
        let color = dark ? provider.dark : provider.light
        let center = NSPoint(x: x + Self.ring / 2, y: height / 2)
        Self.arc(center, radius: 7, used: week, color: color, line: 2)
        Self.arc(center, radius: 3.8, used: hours, color: color, line: 2)
        x += Self.ring + gap
        let strong = (hours ?? 0) >= Self.high
        let text = NSAttributedString(string: texts[i], attributes: [
          .font: strong ? Self.bold : Self.font,
          .foregroundColor: hours == nil ? NSColor.tertiaryLabelColor : strong ? NSColor.labelColor : NSColor.secondaryLabelColor,
        ])
        let size = text.size()
        text.draw(at: NSPoint(x: x, y: (height - size.height) / 2))
        x += widths[i] + space
      }
      return true
    }
    item.button?.image = image
    item.button?.toolTip = active.map { p in "\(p.name): 5 hours \(Self.percent(used(p.id, "five_hour"))), week \(Self.percent(used(p.id, "seven_day")))" }.joined(separator: "\n")
    item.button?.setAccessibilityLabel("Plan limits used. " + (item.button?.toolTip ?? ""))
  }

  /// A faint full circle, and over it the part that is used, starting at the top and going clockwise.
  private static func arc(_ center: NSPoint, radius: CGFloat, used: Double?, color: NSColor, line: CGFloat) {
    let track = NSBezierPath()
    track.appendArc(withCenter: center, radius: radius, startAngle: 0, endAngle: 360)
    track.lineWidth = line
    color.withAlphaComponent(0.28).setStroke()
    track.stroke()
    guard let used, used > 0 else { return }
    let part = NSBezierPath()
    part.appendArc(withCenter: center, radius: radius, startAngle: 90, endAngle: 90 - 360 * CGFloat(min(1, max(0.01, used))), clockwise: true)
    part.lineWidth = line
    part.lineCapStyle = .round
    color.setStroke()
    part.stroke()
  }

  // MARK: The menu

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    for (i, provider) in active.enumerated() {
      if i > 0 { menu.addItem(.separator()) }
      let title = NSMenuItem(title: provider.name, action: nil, keyEquivalent: "")
      title.attributedTitle = NSAttributedString(string: provider.name, attributes: [.font: NSFont.boldSystemFont(ofSize: NSFont.systemFontSize)])
      title.image = dot(provider)
      menu.addItem(title)
      guard let one = known[provider.id], !one.limits.isEmpty else {
        menu.addItem(line("No limits yet. Check that its command line tool is signed in."))
        continue
      }
      for (window, name) in [("five_hour", "5 hours"), ("seven_day", "Week")] {
        menu.addItem(line("\(name)\t\(Self.percent(used(provider.id, window)))\t\(reset(one.limits[window]))"))
      }
      if let at = one.at { menu.addItem(line("Updated \(Self.ago(at))", faint: true)) }
    }
    menu.addItem(.separator())
    menu.addItem(action("Refresh Now", #selector(refreshNow), "r"))
    menu.addItem(action("Open Buildlog", #selector(openApp), "o"))
    menu.addItem(.separator())
    let quit = NSMenuItem(title: "Quit Buildlog", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    menu.addItem(quit)
  }

  private func dot(_ provider: Provider) -> NSImage {
    NSImage(size: NSSize(width: 10, height: 10), flipped: false) { rect in
      let dark = NSAppearance.currentDrawing().bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
      (dark ? provider.dark : provider.light).setFill()
      NSBezierPath(ovalIn: rect.insetBy(dx: 1, dy: 1)).fill()
      return true
    }
  }

  private func line(_ text: String, faint: Bool = false) -> NSMenuItem {
    let item = NSMenuItem(title: text, action: nil, keyEquivalent: "")
    let style = NSMutableParagraphStyle()
    style.tabStops = [NSTextTab(textAlignment: .right, location: 110), NSTextTab(textAlignment: .left, location: 125)]
    item.attributedTitle = NSAttributedString(string: text, attributes: [
      .font: NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize, weight: .regular),
      .foregroundColor: faint ? NSColor.secondaryLabelColor : NSColor.labelColor, .paragraphStyle: style,
    ])
    item.isEnabled = false
    return item
  }

  private func action(_ title: String, _ selector: Selector, _ key: String) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: selector, keyEquivalent: key)
    item.target = self
    return item
  }

  private func reset(_ limit: Limit?) -> String {
    guard let limit else { return "Not known" }
    guard let resets = limit.resets else { return "" }
    if resets <= Date() { return "Has reset" }
    let minutes = Int(resets.timeIntervalSinceNow / 60)
    if minutes < 60 { return "Resets in \(max(1, minutes)) min" }
    if minutes < 24 * 60 { return "Resets in \(minutes / 60) h \(minutes % 60) min" }
    let format = DateFormatter()
    format.setLocalizedDateFormatFromTemplate("EEE j:mm")
    return "Resets \(format.string(from: resets))"
  }

  private static func ago(_ date: Date) -> String {
    let seconds = Int(-date.timeIntervalSinceNow)
    if seconds < 60 { return "just now" }
    if seconds < 3600 { return "\(seconds / 60) min ago" }
    if seconds < 86400 { return "\(seconds / 3600) h ago" }
    return "\(seconds / 86400) d ago"
  }

  @objc private func refreshNow() { refresh() }
  @objc private func openApp() { open() }
}

private func rgb(_ hex: String) -> NSColor {
  let n = Int(hex.dropFirst(), radix: 16) ?? 0
  return NSColor(srgbRed: CGFloat(n >> 16 & 255) / 255, green: CGFloat(n >> 8 & 255) / 255, blue: CGFloat(n & 255) / 255, alpha: 1)
}
