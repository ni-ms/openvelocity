// Live view of one window for picture in picture: small pictures whenever it changes, one base64 JPEG a line.
// live <window id> <width>   Another window id on stdin switches to it. Ends when stdin closes.
// A program of its own, because macOS serves only one capture at a time per program, and the agent takes
// its screenshots with `capture` meanwhile.
import CoreImage
import Foundation
import ImageIO
import ScreenCaptureKit

func fail(_ message: String) -> Never { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1) }
let args = CommandLine.arguments
guard #available(macOS 14.0, *) else { fail("needs macOS 14") }
guard args.count == 3, let first = UInt32(args[1]), let width = Int(args[2]) else { fail("usage: live window width") }
_ = CGMainDisplayID() // connects this process to the window server, which ScreenCaptureKit needs
signal(SIGPIPE, SIG_DFL)

@available(macOS 14.0, *)
final class Live: NSObject, SCStreamOutput, SCStreamDelegate {
  let queue = DispatchQueue(label: "live"), context = CIContext()
  let width: Int
  var stream: SCStream?, shown: UInt32 = 0
  init(width: Int) { self.width = width }

  /// A window that was only just opened may not be known yet, so the caller tries again until this is true.
  func show(_ id: UInt32) async -> Bool {
    if let stream { self.stream = nil; try? await stream.stopCapture() }
    guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false),
          let window = content.windows.first(where: { $0.windowID == id }), window.frame.width > 1 else { return false }
    let config = SCStreamConfiguration()
    config.width = width; config.height = max(1, Int(CGFloat(width) * window.frame.height / window.frame.width))
    config.minimumFrameInterval = CMTime(value: 1, timescale: 5)
    config.showsCursor = false
    config.ignoreShadowsSingleWindow = true
    let next = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: config, delegate: self)
    do { try next.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue); try await next.startCapture() } catch { return false }
    stream = next
    return true
  }
  func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
    guard let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
          info[.status] as? Int == SCFrameStatus.complete.rawValue, let buffer = sample.imageBuffer,
          let jpeg = context.jpegRepresentation(of: CIImage(cvImageBuffer: buffer), colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!,
            options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.6]) else { return }
    FileHandle.standardOutput.write(jpeg.base64EncodedData() + Data([10]))
  }
  func stream(_ stream: SCStream, didStopWithError error: Error) { self.stream = nil; shown = 0 } // the loop below starts it again
}

let lock = NSLock()
nonisolated(unsafe) var wanted = first
// Read on a thread of its own, so closing stdin always ends this program, whatever a capture is waiting for.
Thread.detachNewThread {
  while let line = readLine() { if let next = UInt32(line) { lock.lock(); wanted = next; lock.unlock() } }
  exit(0)
}
let live = Live(width: width)
Task {
  while true {
    let id = lock.withLock { wanted }
    if live.shown != id { live.shown = await live.show(id) ? id : 0 }
    try? await Task.sleep(nanoseconds: 300_000_000)
  }
}
RunLoop.main.run()
