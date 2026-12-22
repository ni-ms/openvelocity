// ax: fast, deep accessibility snapshot of an app for the Desktop MCP server.
//   ax [AppName]   (default: frontmost app)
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
if let n = want { chosen = running.first { $0.localizedName?.caseInsensitiveCompare(n) == .orderedSame } }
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

func walk(_ el: AXUIElement, _ depth: Int, _ path: String) {
  if out.count >= maxElements || Date() > deadline { truncated = true; return }
  if depth > maxDepth { truncated = true; return }
  var values: CFArray?
  guard AXUIElementCopyMultipleAttributeValues(el, wanted, AXCopyMultipleAttributeOptions(rawValue: 0), &values) == .success,
        let vals = values as? [AnyObject], vals.count == CFArrayGetCount(wanted) else { truncated = true; return }
  func ok(_ i: Int) -> AnyObject? { let v = vals[i]; return CFGetTypeID(v) == AXValueGetTypeID() && AXValueGetType(v as! AXValue) == .axError ? nil : v }
  let role = str(ok(0)), sub = str(ok(1))
  var name = str(ok(2)); if name.isEmpty { name = str(ok(3)) }; if name.isEmpty { name = str(ok(8)) }
  let value = String(str(ok(4)).prefix(120))
  if role == "AXWebArea", (attr(el, "AXElementBusy") as? Bool) == true || (attr(el, "AXLoaded") as? Bool) == false { loading = true }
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
    for (i, k) in kids.prefix(200).enumerated() { walk(k, depth + 1, "\(path)/\(i)") }
  }
}

let windows = (attr(app, "AXWindows") as? [AXUIElement]) ?? []

// --raise App "title part": bring that window of the app to the front (and the app with it).
if raiseMode {
  let part = (argv.count > 1 ? argv[1] : "").lowercased()
  guard let w = windows.first(where: { part.isEmpty || str(attr($0, "AXTitle")).lowercased().contains(part) }) else {
    print(#"{"error":"no window of that app has that title"}"#); exit(1)
  }
  if (attr(w, "AXMinimized") as? Bool) == true { AXUIElementSetAttributeValue(w, "AXMinimized" as CFString, kCFBooleanFalse) }
  AXUIElementPerformAction(w, "AXRaise" as CFString)
  AXUIElementSetAttributeValue(w, "AXMain" as CFString, kCFBooleanTrue)
  target.activate()
  let data = try! JSONSerialization.data(withJSONObject: ["raised": str(attr(w, "AXTitle"))])
  print(String(data: data, encoding: .utf8)!); exit(0)
}

// Every window of the app: title, focused/main/minimized, and where it is.
let focusedWin = attr(app, "AXFocusedWindow").map { $0 as! AXUIElement }
let windowList: [[String: Any]] = windows.map { w in
  var d: [String: Any] = ["title": str(attr(w, "AXTitle")), "focused": focusedWin.map { CFEqual($0, w) } ?? false,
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
if let w = ordered.first {
  if let p = point(attr(w, "AXPosition")), let s = size(attr(w, "AXSize")) { view = CGRect(origin: p, size: s) }
  walk(w, 0, "w0")
}

var result: [String: Any] = ["app": target.localizedName ?? "", "windows": windows.count, "windowList": windowList, "truncated": truncated, "loading": loading, "elements": out]
if let f = focusPoint { result["focus"] = f }
if skippedSelf { result["skippedSelf"] = true }
let data = try! JSONSerialization.data(withJSONObject: result)
print(String(data: data, encoding: .utf8)!)
