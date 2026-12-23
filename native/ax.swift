// ax: fast, deep accessibility snapshot of an app for the Desktop MCP server.
//   ax [AppName]   (default: frontmost app)
//   ax --background [--window id [--keep]] [AppName | --pid n]   the same for an app that stays behind the others: keeps to
//     window (with --keep even if another of its windows is in use), and keeps a sliver of it uncovered because browsers stop drawing when fully covered
//   ax --pick App "title"  id of that window, without bringing it to the front
//   ax --place pid id x y  put a window (back) somewhere      ax --shortcut pid key mods  use a menu shortcut
//   ax --list pid  its windows: id, title, minimized
//   ax --frontmost   ax --running   ax --browser   ax --raise App "title"
// Prints {"app","windows","truncated","elements":[{path,role,subrole,name,value,center,size}]}
// Chromium-based apps only build their full tree (page content) when an assistive client asks:
// Electron through AXManualAccessibility, browsers through AXEnhancedUserInterface.
import AppKit
import ApplicationServices
import Foundation

let maxElements = 700
let maxDepth = 40
let deadline = Date().addingTimeInterval(2.5)

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}
func str(_ v: AnyObject?) -> String {
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return n.stringValue }
  return ""
}
func point(_ v: AnyObject?) -> CGPoint? {
  guard let v = v, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
  var p = CGPoint.zero
  return AXValueGetValue(v as! AXValue, .cgPoint, &p) ? p : nil
}
func size(_ v: AnyObject?) -> CGSize? {
  guard let v = v, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
  var s = CGSize.zero
  return AXValueGetValue(v as! AXValue, .cgSize, &s) ? s : nil
}

func show(_ object: [String: Any]) -> Never {
  print(String(data: try! JSONSerialization.data(withJSONObject: object), encoding: .utf8)!); exit(0)
}
@_silgen_name("_AXUIElementGetWindow") func axWindowID(_ el: AXUIElement, _ id: UnsafeMutablePointer<UInt32>) -> AXError
func windowID(_ el: AXUIElement) -> UInt32 { var id: UInt32 = 0; return axWindowID(el, &id) == .success ? id : 0 }
func frame(_ w: AXUIElement) -> CGRect? {
  guard let p = point(attr(w, "AXPosition")), let s = size(attr(w, "AXSize")) else { return nil }
  return CGRect(origin: p, size: s)
}
func place(_ w: AXUIElement, _ p: CGPoint) { var p = p; AXUIElementSetAttributeValue(w, "AXPosition" as CFString, AXValueCreate(.cgPoint, &p)!) }

/// The parts of `areas` that none of `covers` hides.
func uncovered(_ areas: [CGRect], by covers: [CGRect]) -> [CGRect] {
  covers.reduce(areas) { left, c in
    left.flatMap { a -> [CGRect] in
      let i = a.intersection(c)
      if i.isNull || i.isEmpty { return [a] }
      return [CGRect(x: a.minX, y: a.minY, width: a.width, height: i.minY - a.minY), CGRect(x: a.minX, y: i.maxY, width: a.width, height: a.maxY - i.maxY),
              CGRect(x: a.minX, y: i.minY, width: i.minX - a.minX, height: i.height), CGRect(x: i.maxX, y: i.minY, width: a.maxX - i.maxX, height: i.height)]
        .filter { $0.width >= 1 && $0.height >= 1 }
    }
  }
}
/// Windows in front of this one, front to back. nil if it is not on the screen (minimized, or on another desktop).
func covers(of id: UInt32) -> [CGRect]? {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
        let at = list.firstIndex(where: { $0[kCGWindowNumber as String] as? UInt32 == id }) else { return nil }
  return list[..<at].compactMap { w in
    guard let layer = w[kCGWindowLayer as String] as? Int, (0..<20).contains(layer), (w[kCGWindowAlpha as String] as? Double ?? 1) > 0.9,
          let b = w[kCGWindowBounds as String] as? NSDictionary else { return nil }
    return CGRect(dictionaryRepresentation: b)
  }
}
/// Screens without their menu bars, with y growing downward like window positions.
func desks() -> [CGRect] {
  let height = NSScreen.screens.first?.frame.height ?? 0
  return NSScreen.screens.map { s in
    let menu = s.frame.maxY - s.visibleFrame.maxY
    return CGRect(x: s.frame.minX, y: height - s.frame.maxY + menu, width: s.frame.width, height: s.frame.height - menu)
  }
}
/// Browsers stop drawing a window that is covered completely, so its picture would be out of date. Move it
/// the shortest way to where a sliver of it is not covered. It is behind other windows, so nobody notices.
/// Returns whether the picture can be trusted.
func keepDrawing(_ w: AXUIElement, _ at: CGRect, _ above: [CGRect]) -> Bool {
  let sliver: CGFloat = 12, desks = desks()
  let seen = uncovered(desks.map { $0.intersection(at) }.filter { !$0.isNull && !$0.isEmpty }, by: above)
  if seen.contains(where: { min($0.width, $0.height) >= 4 }) { return true }
  let spots = uncovered(desks, by: above).filter { min($0.width, $0.height) >= 6 }.map { gap -> CGPoint in
    let mx = min(sliver, gap.width), my = min(sliver, gap.height)
    return CGPoint(x: min(max(at.minX, gap.minX + mx - at.width), gap.maxX - mx), y: min(max(at.minY, gap.minY + my - at.height), gap.maxY - my))
  }.filter { p in desks.contains { p.y >= $0.minY && p.y < $0.maxY } } // the title bar has to stay on a screen
  guard let to = spots.min(by: { hypot($0.x - at.minX, $0.y - at.minY) < hypot($1.x - at.minX, $1.y - at.minY) }) else { return false }
  place(w, to)
  usleep(250_000) // it has to notice, and draw
  return frame(w).map { abs($0.minX - to.x) < 3 && abs($0.minY - to.y) < 3 } ?? false
}

if CommandLine.arguments.dropFirst().first == "--browser" {
  let app = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://example.com")!)
  show(["browser": app.map { $0.deletingPathExtension().lastPathComponent } ?? ""])
}
if CommandLine.arguments.dropFirst().first == "--frontmost" {
  let name = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
  let data = try! JSONSerialization.data(withJSONObject: ["frontmost": name])
  print(String(data: data, encoding: .utf8)!); exit(0)
}
if CommandLine.arguments.dropFirst().first == "--running" {
  let names = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.compactMap { $0.localizedName }
  let data = try! JSONSerialization.data(withJSONObject: ["running": names])
  print(String(data: data, encoding: .utf8)!); exit(0)
}
guard AXIsProcessTrusted() else {
  print(#"{"error":"Accessibility permission is not granted to this app"}"#); exit(2)
}
var argv = Array(CommandLine.arguments.dropFirst())
// --exclude-pid N: never read this app (OpenVelocity's own windows); read the app behind it instead.
var excludePid: pid_t = -1
if let i = argv.firstIndex(of: "--exclude-pid"), i + 1 < argv.count { excludePid = pid_t(argv[i + 1]) ?? -1; argv.removeSubrange(i...(i + 1)) }
if argv.first == "--place", argv.count == 5, let pid = pid_t(argv[1]), let x = Double(argv[3]), let y = Double(argv[4]) {
  let list = attr(AXUIElementCreateApplication(pid), "AXWindows") as? [AXUIElement] ?? []
  if let w = list.first(where: { "\(windowID($0))" == argv[2] }) { place(w, CGPoint(x: x, y: y)) }
  show(["placed": true])
}
if argv.first == "--list", argv.count == 2, let pid = pid_t(argv[1]) {
  let list = attr(AXUIElementCreateApplication(pid), "AXWindows") as? [AXUIElement] ?? []
  show(["windows": list.map { ["id": windowID($0), "title": str(attr($0, "AXTitle")), "minimized": attr($0, "AXMinimized") as? Bool ?? false] as [String: Any] }])
}
if argv.first == "--shortcut", argv.count == 4, let pid = pid_t(argv[1]) {
  // An app that is not in front ignores shortcuts, but its menu works. 0 is cmd alone; shift 1, alt 2, ctrl 4, no cmd 8.
  let mods = Set(argv[3].split(separator: ",").map(String.init))
  let flags = (mods.contains("shift") ? 1 : 0) + (mods.contains("alt") ? 2 : 0) + (mods.contains("ctrl") ? 4 : 0) + (mods.contains("cmd") ? 0 : 8)
  func find(_ el: AXUIElement, _ depth: Int) -> AXUIElement? {
    for item in attr(el, "AXChildren") as? [AXUIElement] ?? [] {
      if str(attr(item, "AXMenuItemCmdChar")).lowercased() == argv[2].lowercased(), attr(item, "AXMenuItemCmdModifiers") as? Int == flags { return item }
      if depth < 4, let hit = find(item, depth + 1) { return hit }
    }
    return nil
  }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 1.0)
  guard let bar = attr(app, "AXMenuBar"), let item = find(bar as! AXUIElement, 0) else { show(["used": false]) }
  show(["used": AXUIElementPerformAction(item, "AXPress" as CFString) == .success])
}
let background = argv.first == "--background"; if background { argv.removeFirst() }
var keepTo: UInt32 = 0
if let i = argv.firstIndex(of: "--window"), i + 1 < argv.count { keepTo = UInt32(argv[i + 1]) ?? 0; argv.removeSubrange(i...(i + 1)) }
let keep = argv.contains("--keep"); argv.removeAll { $0 == "--keep" }
let pickMode = argv.first == "--pick"; if pickMode { argv.removeFirst() }
let raiseMode = argv.first == "--raise"
if raiseMode { argv.removeFirst() }
let want = argv.first
let running = NSWorkspace.shared.runningApplications
/** The app owning the top-most normal window that isn't excluded (front-to-back window order). */
func appBehind(_ skip: pid_t) -> NSRunningApplication? {
  guard let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
  for w in infos where (w[kCGWindowLayer as String] as? Int) == 0 {
    if let pid = w[kCGWindowOwnerPID as String] as? pid_t, pid != skip, pid != getpid(), let a = NSRunningApplication(processIdentifier: pid), a.activationPolicy == .regular { return a }
  }
  return nil
}
var skippedSelf = false
var chosen = NSWorkspace.shared.frontmostApplication
if want == "--pid", argv.count > 1, let pid = pid_t(argv[1]) { chosen = NSRunningApplication(processIdentifier: pid) }
else if let n = want { chosen = running.first { $0.localizedName?.caseInsensitiveCompare(n) == .orderedSame } }
if want == nil, let f = chosen, f.processIdentifier == excludePid { chosen = appBehind(excludePid); skippedSelf = true }
guard let target = chosen else {
  print(#"{"error":"no such app"}"#); exit(1)
}
let app = AXUIElementCreateApplication(target.processIdentifier)
AXUIElementSetMessagingTimeout(app, 1.0)

/// Recognised by the renderer process every Chromium build ships, not by name. Other apps can misbehave with this mode.
func usesChromium(_ app: NSRunningApplication) -> Bool {
  guard let frameworks = app.bundleURL?.appendingPathComponent("Contents/Frameworks") else { return false }
  let files = FileManager.default
  for f in (try? files.contentsOfDirectory(at: frameworks, includingPropertiesForKeys: nil)) ?? [] where f.pathExtension == "framework" {
    let helpers = (try? files.contentsOfDirectory(atPath: f.appendingPathComponent("Versions/Current/Helpers").path)) ?? []
    if helpers.contains(where: { $0.hasSuffix("Helper (Renderer).app") }) { return true }
  }
  return false
}

// Ask Chromium/Electron apps to expose their full tree; give them a moment the first time.
if (attr(app, "AXManualAccessibility") as? Bool) != true {
  if AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success { usleep(350_000) }
  // Browsers switch it on about two seconds after the request, so later snapshots include the page.
  else if usesChromium(target), (attr(app, "AXEnhancedUserInterface") as? Bool) == false {
    AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
  }
}

let clickable = try! NSRegularExpression(pattern: "Button|MenuItem|CheckBox|RadioButton|PopUpButton|TextField|TextArea|Link|Tab|Row|ComboBox|Slider|Cell|MenuButton|SearchField|Incrementor|DisclosureTriangle")
var out: [[String: Any]] = []
var truncated = false
var loading = false
var view: CGRect? = nil // the window being read: content scrolled out of it cannot be clicked or seen
let wanted = ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXValue", "AXPosition", "AXSize", "AXChildren", "AXHelp", "AXSelected", "AXEnabled"] as CFArray

func walk(_ el: AXUIElement, _ depth: Int, _ path: String, insidePage: Bool = false) {
  if out.count >= maxElements || Date() > deadline { truncated = true; return }
  if depth > maxDepth { truncated = true; return }
  var values: CFArray?
  guard AXUIElementCopyMultipleAttributeValues(el, wanted, AXCopyMultipleAttributeOptions(rawValue: 0), &values) == .success,
        let vals = values as? [AnyObject], vals.count == CFArrayGetCount(wanted) else { truncated = true; return }
  func ok(_ i: Int) -> AnyObject? { let v = vals[i]; return CFGetTypeID(v) == AXValueGetTypeID() && AXValueGetType(v as! AXValue) == .axError ? nil : v }
  let role = str(ok(0)), sub = str(ok(1))
  var name = str(ok(2)); if name.isEmpty { name = str(ok(3)) }; if name.isEmpty { name = str(ok(8)) }
  let value = String(str(ok(4)).prefix(120))
  // Embedded frames can stay empty permanently. Only an empty top-level page implies a pending load.
  let page = role == "AXWebArea"
  if page, (attr(el, "AXElementBusy") as? Bool) == true || (attr(el, "AXLoaded") as? Bool) == false
    || (!insidePage && (ok(7) as? [AXUIElement])?.isEmpty == true) { loading = true }
  if let p = point(ok(5)), let s = size(ok(6)), s.width > 1, s.height > 1, view.map({ $0.intersects(CGRect(origin: p, size: s)) }) ?? true {
    let isClickable = clickable.firstMatch(in: role, range: NSRange(role.startIndex..., in: role)) != nil
    if !name.isEmpty || !value.isEmpty || isClickable {
      var item: [String: Any] = ["path": path, "role": role, "subrole": sub, "name": String(name.prefix(120)), "value": value,
                                "center": [Int(p.x + s.width / 2), Int(p.y + s.height / 2)], "size": [Int(s.width), Int(s.height)]]
      if let selected = ok(9) as? Bool { item["selected"] = selected }
      if let enabled = ok(10) as? Bool { item["enabled"] = enabled }
      out.append(item)
    }
  }
  if let kids = ok(7) as? [AXUIElement] {
    if kids.count > 200 { truncated = true }
    for (i, k) in kids.prefix(200).enumerated() { walk(k, depth + 1, "\(path)/\(i)", insidePage: insidePage || page) }
  }
}

let windows = (attr(app, "AXWindows") as? [AXUIElement]) ?? []

// --raise App "title part": bring that window of the app to the front (and the app with it). --pick only finds it.
if raiseMode || pickMode {
  let part = (argv.count > 1 ? argv[1] : "").lowercased()
  guard let w = windows.first(where: { part.isEmpty || str(attr($0, "AXTitle")).lowercased().contains(part) }) else {
    print(#"{"error":"no window of that app has that title"}"#); exit(1)
  }
  if (attr(w, "AXMinimized") as? Bool) == true { AXUIElementSetAttributeValue(w, "AXMinimized" as CFString, kCFBooleanFalse) }
  if pickMode { show(["window": windowID(w), "title": str(attr(w, "AXTitle"))]) }
  AXUIElementPerformAction(w, "AXRaise" as CFString)
  AXUIElementSetAttributeValue(w, "AXMain" as CFString, kCFBooleanTrue)
  target.activate()
  let data = try! JSONSerialization.data(withJSONObject: ["raised": str(attr(w, "AXTitle"))])
  print(String(data: data, encoding: .utf8)!); exit(0)
}

// Every window of the app: title, focused/main/minimized, and where it is.
let focusedWin = attr(app, "AXFocusedWindow").map { $0 as! AXUIElement }
let windowList: [[String: Any]] = windows.map { w in
  var d: [String: Any] = ["id": windowID(w), "title": str(attr(w, "AXTitle")), "focused": focusedWin.map { CFEqual($0, w) } ?? false,
                          "main": (attr(w, "AXMain") as? Bool) ?? false, "minimized": (attr(w, "AXMinimized") as? Bool) ?? false]
  if let p = point(attr(w, "AXPosition")), let s = size(attr(w, "AXSize")) { d["center"] = [Int(p.x + s.width / 2), Int(p.y + s.height / 2)]; d["size"] = [Int(s.width), Int(s.height)] }
  return d
}
// Where typing goes right now (for the on-screen cursor).
var focusPoint: [Int]? = nil
if let fe = attr(app, "AXFocusedUIElement"), let p = point(attr(fe as! AXUIElement, "AXPosition")), let s = size(attr(fe as! AXUIElement, "AXSize")), s.width > 1 {
  focusPoint = [Int(p.x + min(s.width, 40)), Int(p.y + s.height / 2)]
}
// Keep the list for switching windows. Only the foreground window's controls
// are actionable or evidence of a change in the current view.
var ordered = windows
if let f = attr(app, "AXFocusedWindow") { let fw = f as! AXUIElement; ordered.removeAll { CFEqual($0, fw) }; ordered.insert(fw, at: 0) }
// Behind the others, its focused window is the one last worked in. While the person uses this app themselves,
// that may be theirs: keep to the window we had.
if background, keepTo != 0, keep || NSWorkspace.shared.frontmostApplication?.processIdentifier == target.processIdentifier,
   let i = ordered.firstIndex(where: { windowID($0) == keepTo }) { ordered.insert(ordered.remove(at: i), at: 0) }
var extra: [String: Any] = ["pid": target.processIdentifier]
if let w = ordered.first, let f = frame(w) {
  let id = windowID(w)
  extra["window"] = id
  extra["frame"] = [f.minX, f.minY, f.width, f.height]
  if background {
    let above = covers(of: id)
    let fresh = above.map { keepDrawing(w, f, $0) } ?? false
    let now = frame(w) ?? f
    if now.origin != f.origin { extra["moved"] = [f.minX, f.minY] }
    if !fresh { extra["stale"] = true }
    extra["frame"] = [now.minX, now.minY, now.width, now.height]
    extra["web"] = usesChromium(target)
    extra["covers"] = (above ?? desks()).map { [$0.minX, $0.minY, $0.width, $0.height] }
  }
}
if let w = ordered.first {
  if let p = point(attr(w, "AXPosition")), let s = size(attr(w, "AXSize")) { view = CGRect(origin: p, size: s) }
  walk(w, 0, "w0")
}

var result: [String: Any] = ["app": target.localizedName ?? "", "windows": windows.count, "windowList": windowList, "truncated": truncated, "loading": loading, "elements": out]
if let f = focusPoint { result["focus"] = f }
result.merge(extra) { old, _ in old }
if skippedSelf { result["skippedSelf"] = true }
let data = try! JSONSerialization.data(withJSONObject: result)
print(String(data: data, encoding: .utf8)!)
