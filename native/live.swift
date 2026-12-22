// Live view of windows for picture in picture: small pictures whenever one changes, a line for each with the
// window id and a base64 JPEG.
// live <width>   The window ids to show come on stdin, "12 34"; the latest line counts. Ends when stdin closes.
// A program of its own, because macOS serves only one capture at a time per program, and the agent takes
// its screenshots with `capture` meanwhile.
import CoreImage
import Foundation
import ImageIO
import ScreenCaptureKit

func fail(_ message: String) -> Never { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1) }
let args = CommandLine.arguments
guard #available(macOS 14.0, *) else { fail("needs macOS 14") }
guard args.count == 2, let width = Int(args[1]) else { fail("usage: live width") }
_ = CGMainDisplayID() // connects this process to the window server, which ScreenCaptureKit needs
signal(SIGPIPE, SIG_DFL)

let context = CIContext(), output = DispatchQueue(label: "output")

@available(macOS 14.0, *)
final class Live: NSObject, SCStreamOutput, SCStreamDelegate {
  let id: UInt32, size: CGSize, output: DispatchQueue, context: CIContext
  var stream: SCStream?, ended = false

  init(_ window: SCWindow, _ output: DispatchQueue, _ context: CIContext) { id = window.windowID; size = window.frame.size; self.output = output; self.context = context }
  func start(_ window: SCWindow, _ width: Int) async -> Bool {
    let config = SCStreamConfiguration()
    config.width = width; config.height = max(1, Int(CGFloat(width) * size.height / size.width))
    config.minimumFrameInterval = CMTime(value: 1, timescale: 5)
    config.showsCursor = false
    config.ignoreShadowsSingleWindow = true
    let next = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: config, delegate: self)
    do { try next.addStreamOutput(self, type: .screen, sampleHandlerQueue: output); try await next.startCapture() } catch { return false }
    stream = next
    return true
  }
  func stop() async { ended = true; try? await stream?.stopCapture() }
  func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
    guard !ended, let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
          info[.status] as? Int == SCFrameStatus.complete.rawValue, let buffer = sample.imageBuffer,
          let jpeg = context.jpegRepresentation(of: CIImage(cvImageBuffer: buffer), colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!,
            options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.6]) else { return }
    FileHandle.standardOutput.write(Data("\(id) ".utf8) + jpeg.base64EncodedData() + Data([10]))
  }
  func stream(_ stream: SCStream, didStopWithError error: Error) { ended = true } // the loop below starts it again
}

let lock = NSLock()
nonisolated(unsafe) var wanted: [UInt32] = []
// Read on a thread of its own, so closing stdin always ends this program, whatever a capture is waiting for.
Thread.detachNewThread {
  while let line = readLine() { let ids = line.split(separator: " ").compactMap { UInt32($0) }; lock.withLock { wanted = ids } }
  exit(0)
}
Task {
  var shown: [UInt32: Live] = [:]
  while true {
    let ids = lock.withLock { wanted }
    for (id, live) in shown where live.ended || !ids.contains(id) { shown[id] = nil; await live.stop() }
    // One that was only just opened may not be known yet, or was resized: look again every time round.
    let missing = ids.filter { shown[$0] == nil }
    if !missing.isEmpty, let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false) {
      for window in content.windows where missing.contains(window.windowID) && window.frame.width > 1 {
        let live = Live(window, output, context)
        if await live.start(window, width) { shown[window.windowID] = live }
      }
    }
    try? await Task.sleep(nanoseconds: 300_000_000)
  }
}
RunLoop.main.run()
