// ov-listen: always-on microphone for OpenVelocity live mode. Prints one JSON object per line.
//   --engine apple : Apple Speech (on-device when supported) -> {"type":"partial"|"final","text":...}
//   --engine vad   : voice-activity detection only -> {"type":"utterance","path":"/tmp/....wav"} for cloud STT
//   --simulate-microphone : for tests, reads {"t":seconds,"db":n} and {"t":seconds,"text":s} lines
// Also: {"type":"ready"}, {"type":"level","db":-40}, {"type":"error","message":...}
import AVFoundation
import Foundation
import Speech

setvbuf(stdout, nil, _IOLBF, 0)
func emit(_ o: [String: Any]) {
  if let d = try? JSONSerialization.data(withJSONObject: o), let s = String(data: d, encoding: .utf8) { print(s) }
}
func fail(_ m: String) -> Never { emit(["type": "error", "message": m]); exit(1) }

let args = CommandLine.arguments
let engineName = args.firstIndex(of: "--engine").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "apple"
let locale = args.firstIndex(of: "--locale").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? Locale.current.identifier
// Seconds of quiet that end an utterance (--silence N; the engine passes its config value).
let silence: Double = args.firstIndex(of: "--silence").flatMap { $0 + 1 < args.count ? Double(args[$0 + 1]) : nil } ?? 1.5

let audio = AVAudioEngine()

func micPermission(_ done: @escaping (Bool) -> Void) {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized: done(true)
  case .notDetermined: AVCaptureDevice.requestAccess(for: .audio, completionHandler: done)
  default: done(false)
  }
}

func rmsDb(_ buf: AVAudioPCMBuffer) -> Float {
  guard let ch = buf.floatChannelData?[0] else { return -160 }
  let n = Int(buf.frameLength); if n == 0 { return -160 }
  var sum: Float = 0
  for i in 0..<n { sum += ch[i] * ch[i] }
  return 20 * log10(max(sqrt(sum / Float(n)), 1e-8))
}

// ---------- Has the person finished? ----------
// Transcription arrives late and in bursts, so text that stops changing does not mean silence. A turn
// ends when the room has been quiet for a while and the text has settled too.
struct Turn {
  private(set) var text = ""
  private var earlier = "" // what the recognizer had before it started its text over
  private var changed = 0.0, loud = 0.0
  private var floor: Float = -50
  var all: String { [earlier, text].filter { !$0.isEmpty }.joined(separator: " ") }

  mutating func sound(_ db: Float, at t: Double) {
    if db > max(floor + 10, -50) { loud = t } else { floor = floor * 0.97 + db * 0.03 }
  }
  mutating func heard(_ new: String, at t: Double) {
    guard new != text, !new.isEmpty else { return }
    // After a pause the recognizer may begin again from nothing. Keep what it had.
    let first = { (s: String) in s.lowercased().split(separator: " ").prefix(2).joined(separator: " ") }
    if new.count * 2 < text.count, first(new) != first(text) { earlier = all }
    text = new; changed = t
  }
  func ended(at t: Double, silence: Double) -> Bool {
    guard !all.isEmpty else { return false }
    let still = t - changed
    return (still > silence && t - loud > silence) || still > silence * 3 // steady noise must not keep it open forever
  }
  mutating func clear() { text = ""; earlier = "" }
}

// ---------- Apple Speech ----------
// Each turn gets its own recognition task. A generation number makes late callbacks from finished or
// cancelled tasks harmless. When a turn ends, the recognizer gets a moment to settle its last words;
// sound from that moment is kept and given to the next task, so nothing said in between is lost.
final class AppleListener {
  let recognizer: SFSpeechRecognizer
  private let lock = NSLock() // request, waiting and held are also used by the audio thread
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var waiting = false
  private var held: [AVAudioPCMBuffer] = []
  private var task: SFSpeechRecognitionTask?
  private var gen = 0
  private var turn = Turn()
  private var timer: Timer?

  init() {
    guard let r = SFSpeechRecognizer(locale: Locale(identifier: locale)) ?? SFSpeechRecognizer() else { fail("speech recognition unavailable for \(locale)") }
    recognizer = r
  }

  /// Listen for a new turn, starting with anything said since the last one ended.
  private func begin() {
    gen += 1
    let my = gen
    task?.cancel()
    turn.clear()
    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
    lock.lock()
    held.forEach { req.append($0) }
    held = []; waiting = false; request = req
    lock.unlock()
    task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self = self, my == self.gen else { return } // stale task: ignore
        if let r = result {
          let before = self.turn.all
          self.turn.heard(r.bestTranscription.formattedString, at: now())
          if self.turn.all != before { emit(["type": "partial", "text": self.turn.all]) }
        }
        // Apple also ends a task after about a minute or on "no speech": keep what was heard and go on.
        if error != nil || result?.isFinal == true { self.deliver() }
      }
    }
  }

  private func finish() {
    let my = gen
    lock.lock()
    waiting = true
    let req = request
    lock.unlock()
    req?.endAudio()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { if my == self.gen { self.deliver() } }
  }

  private func deliver() {
    let said = turn.all.trimmingCharacters(in: .whitespacesAndNewlines)
    if !said.isEmpty { emit(["type": "final", "text": said]) }
    begin()
  }

  func reset() {
    lock.lock(); held = []; lock.unlock()
    begin()
    emit(["type": "reset"])
  }

  private func startAudio() {
    let input = audio.inputNode
    input.removeTap(onBus: 0)
    input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { buf, _ in
      let db = rmsDb(buf)
      self.lock.lock()
      if self.waiting { if let c = copy(buf) { self.held.append(c) } } else { self.request?.append(buf) }
      self.lock.unlock()
      DispatchQueue.main.async { self.turn.sound(db, at: now()) }
    }
    audio.prepare()
    do { try audio.start() } catch { fail("microphone failed: \(error.localizedDescription)") }
  }

  func start() {
    SFSpeechRecognizer.requestAuthorization { status in
      guard status == .authorized else { fail("Speech Recognition permission denied. Allow it in System Settings -> Privacy & Security -> Speech Recognition.") }
      DispatchQueue.main.async {
        self.startAudio()
        self.begin()
        emit(["type": "ready", "canReset": true, "engine": "apple", "onDevice": self.recognizer.supportsOnDeviceRecognition])
        self.timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
          if !self.waiting, self.turn.ended(at: now(), silence: silence) { self.finish() }
        }
        // Headphones plugged in / mic switched: the audio engine stops, so restart it.
        NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: audio, queue: .main) { _ in
          audio.stop(); self.startAudio(); self.deliver()
        }
      }
    }
  }
}

func now() -> Double { ProcessInfo.processInfo.systemUptime }
func copy(_ buf: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
  guard let c = AVAudioPCMBuffer(pcmFormat: buf.format, frameCapacity: buf.frameLength), let from = buf.floatChannelData, let to = c.floatChannelData else { return nil }
  c.frameLength = buf.frameLength
  for ch in 0..<(buf.format.isInterleaved ? 1 : Int(buf.format.channelCount)) {
    memcpy(to[ch], from[ch], Int(buf.frameLength) * buf.stride * MemoryLayout<Float>.size)
  }
  return c
}

if args.contains("--simulate-microphone") {
  var turn = Turn(), clock = 0.0
  while let line = readLine() {
    guard let o = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any], let t = o["t"] as? Double else { continue }
    while clock < t { // the same check the timer makes, up to this event
      clock = min(clock + 0.1, t)
      if turn.ended(at: clock, silence: silence) { emit(["type": "final", "text": turn.all, "t": (clock * 10).rounded() / 10]); turn.clear() }
    }
    if let db = o["db"] as? Double { turn.sound(Float(db), at: t) }
    if let text = o["text"] as? String { turn.heard(text, at: t) }
  }
  exit(0)
}

// ---------- VAD -> WAV files for cloud STT ----------
final class VadListener {
  var file: AVAudioFile?
  var path = ""
  var speaking = false
  var lastLoud = Date()
  var started = Date()
  var noiseFloor: Float = -50
  private let recordingLock = NSLock()

  func reset() {
    recordingLock.lock()
    defer { recordingLock.unlock() }
    if speaking {
      speaking = false
      file = nil
      try? FileManager.default.removeItem(atPath: path)
    }
    emit(["type": "reset"])
  }

  func start() {
    let input = audio.inputNode
    let fmt = input.outputFormat(forBus: 0)
    input.installTap(onBus: 0, bufferSize: 2048, format: fmt) { buf, _ in
      self.recordingLock.lock()
      defer { self.recordingLock.unlock() }
      let db = rmsDb(buf)
      let loud = db > max(self.noiseFloor + 12, -45)
      if !self.speaking { self.noiseFloor = self.noiseFloor * 0.98 + db * 0.02 }
      if loud {
        self.lastLoud = Date()
        if !self.speaking {
          self.speaking = true; self.started = Date()
          self.path = NSTemporaryDirectory() + "ov-utt-\(Int(Date().timeIntervalSince1970 * 1000)).wav"
          var settings = fmt.settings; settings[AVFormatIDKey] = kAudioFormatLinearPCM
          self.file = try? AVAudioFile(forWriting: URL(fileURLWithPath: self.path), settings: settings)
          emit(["type": "partial", "text": "..."])
        }
      }
      if self.speaking {
        try? self.file?.write(from: buf)
        if Date().timeIntervalSince(self.lastLoud) > silence {
          self.speaking = false; self.file = nil
          if Date().timeIntervalSince(self.started) > 0.5 { emit(["type": "utterance", "path": self.path]) }
          else { try? FileManager.default.removeItem(atPath: self.path) }
        }
      }
    }
    do { try audio.start() } catch { fail("microphone failed: \(error.localizedDescription)") }
    emit(["type": "ready", "canReset": true, "engine": "vad"])
  }
}

var keep: AnyObject?
micPermission { ok in
  guard ok else { fail("Microphone permission denied. Allow it in System Settings -> Privacy & Security -> Microphone.") }
  DispatchQueue.main.async {
    if engineName == "vad" { let v = VadListener(); keep = v; v.start() }
    else { let a = AppleListener(); keep = a; a.start() }
  }
}
// Exit when the engine closes our stdin.
DispatchQueue.global().async {
  while let line = readLine() {
    if line == "reset" {
      DispatchQueue.main.async {
        if let vad = keep as? VadListener { vad.reset() }
        else {
          (keep as? AppleListener)?.reset()
        }
      }
    }
  }
  exit(0)
}
RunLoop.main.run()
