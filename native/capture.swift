// Screenshot of one display without the windows of one app. The agent must not see OpenVelocity's own
// panel and reply box: it would take them for part of the app it is working in.
// capture <display id> <pid to leave out> <width> <height> <file.jpg|file.png>
// capture --window <window id> <most pixels wide> <file>   one window, even behind others, with its open menus.
//   Prints the part of the screen it shows as x y width height.
import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

func fail(_ message: String) -> Never { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1) }

let args = CommandLine.arguments
guard #available(macOS 14.0, *) else { fail("needs macOS 14") }
_ = CGMainDisplayID() // connects this process to the window server, which ScreenCaptureKit needs

func write(_ image: CGImage, _ path: String) {
  let type = path.hasSuffix(".jpg") ? UTType.jpeg : UTType.png
  guard let file = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, type.identifier as CFString, 1, nil) else { fail("cannot write the image") }
  CGImageDestinationAddImage(file, image, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
  guard CGImageDestinationFinalize(file) else { fail("cannot write the image") }
}
@available(macOS 14.0, *)
func scale(at rect: CGRect, _ displays: [SCDisplay]) -> CGFloat {
  let id = displays.first { $0.frame.intersects(rect) }?.displayID ?? CGMainDisplayID()
  guard let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 else { return 1 }
  return CGFloat(mode.pixelWidth) / CGFloat(mode.width)
}

@available(macOS 14.0, *)
func captureWindow(_ id: UInt32, _ most: Int, _ path: String) async throws {
  let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
  guard let window = content.windows.first(where: { $0.windowID == id }) else { fail("the window is gone") }
  // Menus, sheets and pop-overs are windows of their own, in front of this one.
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  let above = list.firstIndex { $0[kCGWindowNumber as String] as? UInt32 == id }.map { Set(list[..<$0].compactMap { $0[kCGWindowNumber as String] as? UInt32 }) } ?? []
  let extras = content.windows.filter { w in
    above.contains(w.windowID) && w.frame.width * w.frame.height <= window.frame.width * window.frame.height && w.owningApplication?.processID == window.owningApplication?.processID && w.frame.width > 20 && w.frame.height > 10
      && (w.windowLayer == 0 ? window.frame.contains(w.frame) && w.frame != window.frame : ![24, 25].contains(w.windowLayer) && w.frame.intersects(window.frame.insetBy(dx: -40, dy: -40)))
  }
  let config = SCStreamConfiguration()
  config.showsCursor = false
  config.captureResolution = .best
  config.ignoreShadowsSingleWindow = true
  var rect = window.frame, filter = SCContentFilter(desktopIndependentWindow: window)
  if !extras.isEmpty, let display = content.displays.max(by: { a, b in
    let x = a.frame.intersection(window.frame), y = b.frame.intersection(window.frame); return x.width * x.height < y.width * y.height }) {
    rect = extras.reduce(rect) { $0.union($1.frame) }.intersection(display.frame)
    filter = SCContentFilter(display: display, including: [window] + extras)
    config.sourceRect = rect.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
  }
  rect = rect.integral
  let zoom = min(scale(at: rect, content.displays), CGFloat(most) / rect.width)
  config.width = max(1, Int(rect.width * zoom)); config.height = max(1, Int(rect.height * zoom))
  write(try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config), path)
  print(Int(rect.minX), Int(rect.minY), Int(rect.width), Int(rect.height), config.width, config.height)
}

if args.count == 5, args[1] == "--window", let id = UInt32(args[2]), let most = Int(args[3]) {
  Task { do { try await captureWindow(id, most, args[4]); exit(0) } catch { fail(error.localizedDescription) } }
  RunLoop.main.run()
}
guard args.count == 6, let id = UInt32(args[1]), let pid = Int32(args[2]), let width = Int(args[3]), let height = Int(args[4]) else {
  fail("usage: capture display pid width height file")
}

Task {
  do {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == id }) else { fail("no such display") }
    let own = content.windows.filter { $0.owningApplication?.processID == pid }
    let config = SCStreamConfiguration()
    config.width = width; config.height = height
    config.showsCursor = false
    config.captureResolution = .best
    let image = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: display, excludingWindows: own), configuration: config)
    write(image, args[5])
    exit(0)
  } catch { fail(error.localizedDescription) }
}
RunLoop.main.run()
