// Mouse and keyboard input as native events. Understands the subset of cliclick's commands that
// desktop.py uses, but works where cliclick's key presses are ignored (e.g. Return in some address
// bars) and paces events itself instead of 20 ms or more after each one.
// input [--dry-run] [--to pid:window[:web][:shared]] [-w ms-between-characters] command...
//   m:x,y move  c/dc/tc/rc:x,y click  dd/dm/du:x,y drag  s:dx,dy,x,y scroll  w:ms wait
//   kd:cmd,shift  ku:cmd,shift  kp:return  t:text  off: / key: (with --to) stop treating the window as active / only make it get the keys
// --to sends everything to one window of one app, which may be behind others. The pointer, the app in
//   front and its keyboard stay with the person using the computer. web: the app is built on Chromium.
//   shared: others type in other windows of this app, so make sure keys arrive in this one.
// input --watch [pid]   report that a person is using the mouse or keyboard (never which key or where),
//   ignoring input sent by programs and input to the app with that pid. Prints move | click | scroll | key | stop,
//   and for the last three the pid of the app that got it. "hold <pid> ..." on stdin: those apps are worked on in the
//   background, so if one puts itself in front without the person doing anything, the one before goes back there.
import AppKit
import Carbon.HIToolbox
import CoreGraphics
import Foundation

let KEYS: [String: Int] = [
  "return": 36, "tab": 48, "space": 49, "delete": 51, "esc": 53, "fwd-delete": 117, "home": 115, "end": 119,
  "page-up": 116, "page-down": 121, "arrow-left": 123, "arrow-right": 124, "arrow-down": 125, "arrow-up": 126,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109,
  "f11": 103, "f12": 111, "f13": 105, "f14": 107, "f15": 113, "f16": 106,
]
let MODS: [String: (Int, CGEventFlags)] = [
  "cmd": (55, .maskCommand), "shift": (56, .maskShift), "alt": (58, .maskAlternate), "ctrl": (59, .maskControl), "fn": (63, .maskSecondaryFn),
]

func watch(own: pid_t) -> Never {
  final class State { var own: pid_t = 0; var path = 0.0; var since = 0.0; var esc = 0.0; var last = ["": 0.0]
    var front = NSWorkspace.shared.frontmostApplication, before: NSRunningApplication?, uninvited = false, hold: Set<pid_t> = [], asked = 0.0 }
  let state = State(); state.own = own
  setvbuf(stdout, nil, _IOLBF, 0)
  let kinds: [CGEventType] = [.mouseMoved, .leftMouseDragged, .leftMouseDown, .rightMouseDown, .scrollWheel, .keyDown]
  let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly,
    eventsOfInterest: kinds.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }, callback: { _, type, event, info in
      let pass = Unmanaged.passUnretained(event), s = Unmanaged<State>.fromOpaque(info!).takeUnretainedValue()
      guard event.getIntegerValueField(.eventSourceUnixProcessID) == 0 else { return pass } // sent by a program, such as us
      let now = ProcessInfo.processInfo.systemUptime
      func say(_ what: String) { if now - (s.last[what] ?? 0) > 0.25 { s.last[what] = now; print(what) } }
      switch type {
      case .mouseMoved, .leftMouseDragged: // a nudge of the desk is not a takeover
        if now - s.since > 1 { s.since = now; s.path = 0 }
        s.path += hypot(event.getDoubleValueField(.mouseEventDeltaX), event.getDoubleValueField(.mouseEventDeltaY))
        if s.path > 60 { say("move") }
      case .leftMouseDown, .rightMouseDown, .scrollWheel:
        s.uninvited = false; s.asked = now
        let under = pid_t(event.getIntegerValueField(.eventTargetUnixProcessID))
        let p = event.location
        let top = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]])?.first {
          guard let b = $0[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b) else { return false }
          let mine = $0[kCGWindowOwnerPID as String] as? pid_t == s.own
          return r.contains(p) && !(mine && r.width > 1000) // our full-screen overlay lets clicks through
        }?[kCGWindowOwnerPID as String] as? pid_t
        if s.own == 0 || (top != s.own && under != s.own) { say((type == .scrollWheel ? "scroll " : "click ") + "\(top ?? under)") }
      case .keyDown:
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        if code == 53, event.getIntegerValueField(.keyboardEventAutorepeat) == 0 { // Esc twice: stop, wherever it is pressed
          if now - s.esc < 0.6 { s.esc = 0; print("stop"); return pass }
          s.esc = now
        }
        if [36, 76].contains(code) || !event.flags.isDisjoint(with: [.maskCommand, .maskControl]) { s.asked = now }
        let shortcut = event.flags.contains(.maskAlternate) // OpenVelocity's own shortcuts, as listed in app/src-tauri/src/lib.rs
          && (event.flags.contains(.maskControl) ? [46, 45, 17, 1] : [49, 2]).contains(code)
        if !shortcut, s.own == 0 || NSWorkspace.shared.frontmostApplication?.processIdentifier != s.own { say("key \(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0)") }
      default: break
      }
      return pass
    }, userInfo: Unmanaged.passRetained(state).toOpaque())
  guard let tap else { print("unavailable"); exit(3) }
  CFRunLoopAddSource(CFRunLoopGetCurrent(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
  // Leave with the parent: it closes our stdin.
  func giveBack() {
    guard state.uninvited, let front = state.front?.processIdentifier, state.hold.contains(front), let before = state.before, !before.isTerminated else { return }
    state.uninvited = false
    before.activate(options: [])
  }
  let changes = NSWorkspace.shared.notificationCenter
  changes.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { _ in state.uninvited = false; state.asked = ProcessInfo.processInfo.systemUptime }
  changes.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { n in
    guard let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication, app.processIdentifier != state.front?.processIdentifier else { return }
    state.before = state.front; state.front = app
    // A click, Return, a shortcut or going to another desktop just before means the person wanted it. Plain typing does not.
    let click = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .leftMouseUp)
    state.uninvited = click > 1 && ProcessInfo.processInfo.systemUptime - state.asked > 1
    giveBack()
  }
  DispatchQueue.global().async {
    while let line = readLine() { if line.hasPrefix("hold ") { let pids = Set(line.split(separator: " ").compactMap { pid_t($0) }); DispatchQueue.main.async { state.hold = pids; giveBack() } } }
    exit(0)
  }
  Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in if !CGEvent.tapIsEnabled(tap: tap) { CGEvent.tapEnable(tap: tap, enable: true) } }
  print("ready")
  CFRunLoopRun(); exit(0)
}

/// Characters of the current keyboard layout -> key code and the modifiers needed to type them.
func layout() -> [String: (Int, CGEventFlags)] {
  var map: [String: (Int, CGEventFlags)] = [:]
  guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
        let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return map }
  let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
  data.withUnsafeBytes { bytes in
    guard let keys = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return }
    for (state, flags) in [(0, CGEventFlags()), (2, .maskShift), (8, .maskAlternate), (10, [.maskShift, .maskAlternate])] as [(UInt32, CGEventFlags)] {
      for code in 0..<128 where !(KEYS.values.contains(code) && code != 49) && !(65...92).contains(code) {
        var dead: UInt32 = 0, length = 0, chars = [UniChar](repeating: 0, count: 4)
        let status = UCKeyTranslate(keys, UInt16(code), UInt16(kUCKeyActionDown), state, UInt32(LMGetKbdType()),
                                    OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, 4, &length, &chars)
        guard status == noErr, length > 0 else { continue }
        let s = String(utf16CodeUnits: chars, count: length)
        if map[s] == nil { map[s] = (code, flags) }
      }
    }
  }
  return map
}

var args = Array(CommandLine.arguments.dropFirst())
if args.first == "--watch" { watch(own: args.count > 1 ? pid_t(args[1]) ?? 0 : 0) }
let dry = args.first == "--dry-run"; if dry { args.removeFirst() }
/// One window of one app, reached without bringing it to the front. macOS has no public way to do this.
/// The calls are looked up when needed, so a system without them reports an error instead of crashing.
/// How they fit together is documented by the open source projects yabai and cua (both MIT).
struct Target {
  typealias Post = @convention(c) (pid_t, CGEvent) -> Void
  typealias SetField = @convention(c) (CGEvent, UInt32, Int64) -> Void
  typealias SetPoint = @convention(c) (CGEvent, CGPoint) -> Void
  typealias Record = @convention(c) (UnsafePointer<ProcessSerialNumber>, UnsafePointer<UInt8>) -> Int32
  typealias Lookup = @convention(c) (pid_t, UnsafeMutablePointer<ProcessSerialNumber>) -> Int32
  let pid: pid_t, window: UInt32, web: Bool, shared: Bool, origin: CGPoint
  let send: Post, field: SetField, place: SetPoint, record: Record, lookup: Lookup

  init?(_ text: String) {
    let parts = text.split(separator: ":")
    guard parts.count >= 2, let pid = pid_t(parts[0]), let window = UInt32(parts[1]),
          let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(window)) as? [[String: Any]])?.first,
          info[kCGWindowOwnerPID as String] as? pid_t == pid, let b = info[kCGWindowBounds as String] as? NSDictionary,
          let frame = CGRect(dictionaryRepresentation: b) else { return nil }
    let lib = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
    func find<T>(_ name: String, _: T.Type) -> T? { (dlsym(lib, name) ?? dlsym(UnsafeMutableRawPointer(bitPattern: -2), name)).map { unsafeBitCast($0, to: T.self) } }
    guard let send = find("SLEventPostToPid", Post.self), let field = find("SLEventSetIntegerValueField", SetField.self),
          let place = find("CGEventSetWindowLocation", SetPoint.self), let record = find("SLPSPostEventRecordTo", Record.self),
          let lookup = find("GetProcessForPID", Lookup.self) else { return nil }
    self.pid = pid; self.window = window; web = parts.contains("web"); shared = parts.contains("shared"); origin = frame.origin
    self.send = send; self.field = field; self.place = place; self.record = record; self.lookup = lookup
  }

  /// Make the window the one that gets keys inside its own app. The app in front is not told anything.
  func focus() {
    var psn = ProcessSerialNumber()
    guard lookup(pid, &psn) == 0 else { return }
    func tell(_ id: UInt32, _ fill: (inout [UInt8]) -> Void) {
      var bytes = [UInt8](repeating: 0, count: 0xf8)
      bytes[0x04] = 0xf8
      withUnsafeBytes(of: id.littleEndian) { for (i, b) in $0.enumerated() { bytes[0x3c + i] = b } }
      fill(&bytes)
      _ = record(&psn, bytes)
    }
    // Another window of the app has to let go first, or it often keeps the keys.
    let holder = keyWindow()
    if holder != 0, holder != window { tell(holder) { $0[0x08] = 0x0d; $0[0x8a] = 0x02 }; usleep(30_000) }
    tell(window) { $0[0x08] = 0x0d; $0[0x8a] = 0x01 }
    if holder != window { usleep(30_000) }
    for kind: UInt8 in [1, 2] { tell(window) { $0[0x08] = kind; $0[0x3a] = 0x10; for i in 0x20..<0x30 { $0[i] = 0xff } } }
    usleep(holder == window ? 20_000 : 50_000)
    guard shared else { return }
    for turn in 0..<60 {
      if keyWindow() == window { return }
      if turn == 25, let own = element() { AXUIElementSetAttributeValue(own, "AXMain" as CFString, kCFBooleanTrue) }
      usleep(10_000)
    }
    fail("The window did not take the keyboard, so nothing was typed. Try again.", 5)
  }
  private func element() -> AXUIElement? {
    var value: AnyObject?
    AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), "AXWindows" as CFString, &value)
    return (value as? [AXUIElement])?.first { var id: UInt32 = 0; return windowOf($0, &id) == .success && id == window }
  }
  /// The window of the app that gets keys now.
  private func keyWindow() -> UInt32 {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    var value: AnyObject?, id: UInt32 = 0
    guard AXUIElementCopyAttributeValue(app, "AXFocusedWindow" as CFString, &value) == .success, let value else { return 0 }
    return windowOf(value as! AXUIElement, &id) == .success ? id : 0
  }
  /// Events wait in the app's queue. Give them time to be handled before someone else changes its key window.
  func finish() {
    guard shared else { return }
    usleep(40_000)
    for _ in 0..<2 { _ = keyWindow(); usleep(20_000) } // answered between events
  }

  /// Work is done: the window should not look active any more.
  func release() {
    var psn = ProcessSerialNumber(), bytes = [UInt8](repeating: 0, count: 0xf8)
    guard lookup(pid, &psn) == 0, NSWorkspace.shared.frontmostApplication?.processIdentifier != pid else { return }
    (bytes[0x04], bytes[0x08], bytes[0x8a]) = (0xf8, 0x0d, 0x02)
    withUnsafeBytes(of: window.littleEndian) { for (i, b) in $0.enumerated() { bytes[0x3c + i] = b } }
    _ = record(&psn, bytes)
  }

  func post(_ e: CGEvent, mouse: Bool, phase: Int64 = 3) {
    if mouse {
      let at = e.location, off = at.x == -1 && at.y == -1
      field(e, 0, phase)
      field(e, 7, web && dragging == nil ? 3 : 0)
      field(e, 58, gesture)
      place(e, off ? at : CGPoint(x: at.x - origin.x, y: at.y - origin.y))
    }
    field(e, 40, Int64(pid))
    for f: UInt32 in [51, 91, 92] { field(e, f, Int64(window)) }
    send(pid, e)
  }
}
let gesture = Int64(DispatchTime.now().uptimeNanoseconds % 1_000_000_000)

@_silgen_name("_AXUIElementGetWindow") func windowOf(_ el: AXUIElement, _ id: UnsafeMutablePointer<UInt32>) -> AXError

var target: Target? = nil
if args.first == "--to", args.count > 1 {
  target = Target(args[1])
  if target == nil { FileHandle.standardError.write(Data("This window cannot be used in the background.\n".utf8)); exit(4) }
  args.removeFirst(2)
}
var charDelay = 8
if args.first == "-w", args.count > 1 { charDelay = max(1, Int(args[1]) ?? 8); args.removeFirst(2) }

let source = CGEventSource(stateID: .hidSystemState)
var held: CGEventFlags = [], heldNames: [String] = [], dragging: CGPoint? = nil
let map = layout()

func fail(_ message: String, _ code: Int32 = 2) -> Never {
  release()
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!); exit(code)
}
func pause(_ ms: Int) { if !dry { usleep(UInt32(ms * 1000)) } }
func post(_ event: CGEvent?, _ flags: CGEventFlags, _ note: String) {
  if dry { print(note, "flags=\(flags.rawValue)"); return }
  guard let event else { fail("could not create an input event") }
  event.flags = flags
  if let target { target.post(event, mouse: note.hasPrefix("mouse"), phase: event.type == .mouseMoved ? 2 : 3) } else { event.post(tap: .cghidEventTap) }
}
/// Get a window in the background ready for a click at p.
func approach(_ p: CGPoint) {
  guard let target, !dry else { return }
  target.focus()
  mouse(.mouseMoved, p); usleep(15_000)
  guard target.web else { return }
  // Chromium ignores a first click that no earlier one announced. This one is outside every window.
  for (type, phase) in [(CGEventType.leftMouseDown, 1), (.leftMouseUp, 2)] {
    guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: CGPoint(x: -1, y: -1), mouseButton: .left) else { continue }
    e.setIntegerValueField(.mouseEventClickState, value: 1)
    target.post(e, mouse: true, phase: Int64(phase))
    usleep(1000)
  }
  usleep(100_000)
}
func key(_ code: Int, _ flags: CGEventFlags, text: String? = nil) {
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down)
    if let text { let u = Array(text.utf16); e?.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u) }
    post(e, flags, "key \(code) \(down ? "down" : "up")\(text.map { " " + $0 } ?? "")")
    // Fast literal text already has an inter-character delay. Leave shortcuts, Tab and Return alone.
    pause(text != nil && charDelay <= 2 ? 1 : (down ? 6 : 2))
  }
}
func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton = .left, clicks: Int64 = 0) {
  let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button)
  if clicks > 0 { e?.setIntegerValueField(.mouseEventClickState, value: clicks) }
  post(e, held, "mouse \(type.rawValue) \(p.x),\(p.y) \(clicks)")
}
func release() {
  if let p = dragging { dragging = nil; mouse(.leftMouseUp, p, clicks: 1) }
  for name in heldNames.reversed() { modifier(name, down: false) }
}
func modifier(_ name: String, down: Bool) {
  guard let (code, flag) = MODS[name] else { fail("unknown modifier \(name)") }
  if down { held.insert(flag); heldNames.append(name) } else { held.remove(flag); heldNames.removeAll { $0 == name } }
  post(CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down), held, "modifier \(name) \(down ? "down" : "up")")
  pause(8)
}
func point(_ s: String) -> CGPoint {
  let v = s.split(separator: ",").compactMap { Double($0) }
  guard v.count == 2 else { fail("expected x,y but got \(s)") }
  return CGPoint(x: v[0], y: v[1])
}

// Never leave a button or modifier stuck down if we are stopped half way.
var watchers: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT, SIGHUP] {
  signal(sig, SIG_IGN)
  let w = DispatchSource.makeSignalSource(signal: sig, queue: .global())
  w.setEventHandler { release(); exit(1) }
  w.resume(); watchers.append(w)
}

if let target, !dry, args.contains(where: { $0.hasPrefix("kd:") || $0.hasPrefix("kp:") || $0.hasPrefix("t:") }) { target.focus() }
for arg in args {
  guard let colon = arg.firstIndex(of: ":") else { fail("unknown command \(arg)") }
  let op = String(arg[..<colon]), value = String(arg[arg.index(after: colon)...])
  switch op {
  case "w": pause(Int(value) ?? 0)
  case "off": target?.release()
  case "key": target?.focus()
  case "m": mouse(dragging == nil ? .mouseMoved : .leftMouseDragged, point(value)); if dragging != nil { dragging = point(value) }; pause(8)
  case "c", "dc", "tc", "rc":
    let p = point(value), right = op == "rc"
    approach(p)
    for n in 1...(op == "dc" ? 2 : op == "tc" ? 3 : 1) {
      mouse(right ? .rightMouseDown : .leftMouseDown, p, right ? .right : .left, clicks: Int64(n)); pause(20)
      mouse(right ? .rightMouseUp : .leftMouseUp, p, right ? .right : .left, clicks: Int64(n)); pause(20)
    }
  case "s":
    let v = value.split(separator: ",").compactMap { Double($0) }
    guard v.count == 4 else { fail("expected dx,dy,x,y") }
    let p = CGPoint(x: v[2], y: v[3])
    if let target, !dry { target.focus(); mouse(.mouseMoved, p); usleep(15_000) }
    var dx = v[0], dy = v[1]
    while dx != 0 || dy != 0 { // small steps, like a wheel
      let x = max(-60, min(60, dx)), y = max(-60, min(60, dy)); dx -= x; dy -= y
      let e = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: Int32(y), wheel2: Int32(x), wheel3: 0)
      e?.location = p
      post(e, held, "mouse scroll \(x),\(y)"); pause(12)
    }
  case "dd": approach(point(value)); dragging = point(value); mouse(.leftMouseDown, dragging!, clicks: 1); pause(target == nil ? 20 : 30)
  case "dm":
    let from = dragging, to = point(value)
    dragging = to
    mouse(.leftMouseDragged, to, clicks: target == nil ? 0 : 1)
    // About 125 points a second, like a real mouse. Apps in the background react later and merge moves that
    // come too fast, so give them time at corners.
    pause(target == nil ? 8 : from.map { hypot($0.x - to.x, $0.y - to.y) > 20 } ?? true ? 32 : 12)
  case "du": let p = point(value); mouse(.leftMouseUp, p, clicks: 1); dragging = nil; pause(8)
  case "kd": for m in value.split(separator: ",") { modifier(String(m), down: true) }
  case "ku": for m in value.split(separator: ",").reversed() { modifier(String(m), down: false) }
  case "kp":
    guard let code = KEYS[value] else { fail("unknown key \(value)") }
    // Real keyboards mark arrows and navigation/function keys like this; some apps check it.
    let extra: CGEventFlags = (123...126).contains(code) ? [.maskNumericPad, .maskSecondaryFn] : code > 95 ? .maskSecondaryFn : []
    key(code, held.union(extra)); pause(12)
  case "t":
    for c in value {
      let s = String(c)
      if held.isEmpty {
        let hit = map[s]
        key(hit?.0 ?? 0, hit?.1 ?? [], text: s); pause(charDelay)
      } else if let hit = map[s] ?? map[s.lowercased()] { key(hit.0, held.union(hit.1)); pause(charDelay) } // shortcut
      else { fail("no key for \(s)") }
    }
  default: fail("unknown command \(op)")
  }
}
release()
target?.finish()
