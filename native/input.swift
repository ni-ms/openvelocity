// Mouse and keyboard input as native events. Understands the subset of cliclick's commands that
// desktop.py uses, but works where cliclick's key presses are ignored (e.g. Return in some address
// bars) and paces events itself instead of 20 ms or more after each one.
// input [--dry-run] [-w ms-between-characters] command...
//   m:x,y move  c/dc/tc/rc:x,y click  dd/dm/du:x,y drag  w:ms wait
//   kd:cmd,shift  ku:cmd,shift  kp:return  t:text
// input --watch [pid]   report that a person is using the mouse or keyboard (never which key or where),
//   ignoring input sent by programs and input to the app with that pid. Prints move | click | scroll | key | stop.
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
  final class State { var own: pid_t = 0; var path = 0.0; var since = 0.0; var esc = 0.0; var last = ["": 0.0] }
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
        let under = pid_t(event.getIntegerValueField(.eventTargetUnixProcessID))
        let p = event.location
        let top = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]])?.first {
          guard let b = $0[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b) else { return false }
          let mine = $0[kCGWindowOwnerPID as String] as? pid_t == s.own
          return r.contains(p) && !(mine && r.width > 1000) // our full-screen overlay lets clicks through
        }?[kCGWindowOwnerPID as String] as? pid_t
        if s.own == 0 || (top != s.own && under != s.own) { say(type == .scrollWheel ? "scroll" : "click") }
      case .keyDown:
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        if code == 53, event.getIntegerValueField(.keyboardEventAutorepeat) == 0 { // Esc twice: stop, wherever it is pressed
          if now - s.esc < 0.6 { s.esc = 0; print("stop"); return pass }
          s.esc = now
        }
        let shortcut = event.flags.contains(.maskAlternate) // OpenVelocity's own shortcuts, as listed in app/src-tauri/src/lib.rs
          && (event.flags.contains(.maskControl) ? [46, 45, 17, 1] : [49, 2]).contains(code)
        if !shortcut, s.own == 0 || NSWorkspace.shared.frontmostApplication?.processIdentifier != s.own { say("key") }
      default: break
      }
      return pass
    }, userInfo: Unmanaged.passRetained(state).toOpaque())
  guard let tap else { print("unavailable"); exit(3) }
  CFRunLoopAddSource(CFRunLoopGetCurrent(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
  // Leave with the parent: it closes our stdin.
  DispatchQueue.global().async { while readLine() != nil {}; exit(0) }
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
var charDelay = 8
if args.first == "-w", args.count > 1 { charDelay = max(1, Int(args[1]) ?? 8); args.removeFirst(2) }

let source = CGEventSource(stateID: .hidSystemState)
var held: CGEventFlags = [], heldNames: [String] = [], dragging: CGPoint? = nil
let map = layout()

func fail(_ message: String) -> Never {
  release()
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!); exit(2)
}
func pause(_ ms: Int) { if !dry { usleep(UInt32(ms * 1000)) } }
func post(_ event: CGEvent?, _ flags: CGEventFlags, _ note: String) {
  if dry { print(note, "flags=\(flags.rawValue)"); return }
  guard let event else { fail("could not create an input event") }
  event.flags = flags
  event.post(tap: .cghidEventTap)
}
func key(_ code: Int, _ flags: CGEventFlags, text: String? = nil) {
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down)
    if let text { let u = Array(text.utf16); e?.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u) }
    post(e, flags, "key \(code) \(down ? "down" : "up")\(text.map { " " + $0 } ?? "")")
    pause(down ? 6 : 2)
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

for arg in args {
  guard let colon = arg.firstIndex(of: ":") else { fail("unknown command \(arg)") }
  let op = String(arg[..<colon]), value = String(arg[arg.index(after: colon)...])
  switch op {
  case "w": pause(Int(value) ?? 0)
  case "m": mouse(dragging == nil ? .mouseMoved : .leftMouseDragged, point(value)); if dragging != nil { dragging = point(value) }; pause(8)
  case "c", "dc", "tc", "rc":
    let p = point(value), right = op == "rc"
    for n in 1...(op == "dc" ? 2 : op == "tc" ? 3 : 1) {
      mouse(right ? .rightMouseDown : .leftMouseDown, p, right ? .right : .left, clicks: Int64(n)); pause(20)
      mouse(right ? .rightMouseUp : .leftMouseUp, p, right ? .right : .left, clicks: Int64(n)); pause(20)
    }
  case "dd": dragging = point(value); mouse(.leftMouseDown, dragging!, clicks: 1); pause(20)
  case "dm": dragging = point(value); mouse(.leftMouseDragged, dragging!); pause(8) // about 125 points a second, like a real mouse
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
