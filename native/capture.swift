// Screenshot of one display without the windows of one app. The agent must not see OpenVelocity's own
// panel and reply box: it would take them for part of the app it is working in.
// capture <display id> <pid to leave out> <width> <height> <file.jpg|file.png>
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

func fail(_ message: String) -> Never { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1) }

let args = CommandLine.arguments
guard #available(macOS 14.0, *) else { fail("needs macOS 14") }
guard args.count == 6, let id = UInt32(args[1]), let pid = Int32(args[2]), let width = Int(args[3]), let height = Int(args[4]) else {
  fail("usage: capture display pid width height file")
}
_ = CGMainDisplayID() // connects this process to the window server, which ScreenCaptureKit needs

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
    let type = args[5].hasSuffix(".jpg") ? UTType.jpeg : UTType.png
    guard let file = CGImageDestinationCreateWithURL(URL(fileURLWithPath: args[5]) as CFURL, type.identifier as CFString, 1, nil) else { fail("cannot write the image") }
    CGImageDestinationAddImage(file, image, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
    guard CGImageDestinationFinalize(file) else { fail("cannot write the image") }
    exit(0)
  } catch { fail(error.localizedDescription) }
}
RunLoop.main.run()
