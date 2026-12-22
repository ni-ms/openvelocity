// ov-listen: always-on microphone for OpenVelocity live mode. Prints one JSON object per line.
//   --engine apple : Apple Speech (on-device when supported) -> {"type":"partial"|"final","text":...}
//                    On macOS 26 a final also has "second": the same sound read by Apple's newer recognizer.
//   --engine vad   : voice-activity detection only -> {"type":"utterance","path":"/tmp/....wav"} for cloud STT
//   --simulate-microphone : for tests, reads {"t":seconds,"db":n} and {"t":seconds,"text":s} lines
//   --play file.wav : for tests, hears this recording instead of the microphone, then exits
// Reads lines from stdin: `reset` forgets the current sentence, `words ["a","b"]` sets names to listen for.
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
let language = args.firstIndex(of: "--locale").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? Locale.current.identifier
// Seconds of quiet that end an utterance (--silence N; the engine passes its config value).
let silence: Double = args.firstIndex(of: "--silence").flatMap { $0 + 1 < args.count ? Double(args[$0 + 1]) : nil } ?? 1.5

let playing = args.firstIndex(of: "--play").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }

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

// ---------- A second reading ----------
// Apple's newer recognizer mishears other things than the one below, but takes no names to listen for.
// It reads each finished turn once more, so that whoever interprets the sentence can compare the two.
protocol Reader: Sendable { func read(_ sound: Sound) async -> String }
struct Sound: @unchecked Sendable { let buffers: [AVAudioPCMBuffer] }

#if compiler(>=6.2)
@available(macOS 26.0, *)
struct NewerReader: Reader {
  let locale: Locale

  /// Nil when this Mac or language has none. macOS downloads the language once if it is missing.
  static func make() async -> NewerReader? {
    guard SpeechTranscriber.isAvailable, let found = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: language)) else { return nil }
    let reader = NewerReader(locale: found)
    do { if let missing = try await AssetInventory.assetInstallationRequest(supporting: [reader.module()]) { try await missing.downloadAndInstall() } }
    catch { return nil }
    return reader
  }
  private func module() -> SpeechTranscriber { SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: []) }

  func read(_ sound: Sound) async -> String {
    let module = module()
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]), let input = joined(sound.buffers, as: format) else { return "" }
    do {
      let analyzer = SpeechAnalyzer(modules: [module])
      let (stream, feed) = AsyncStream<AnalyzerInput>.makeStream()
      feed.yield(AnalyzerInput(buffer: input)); feed.finish()
      try await analyzer.start(inputSequence: stream)
      try await analyzer.finalizeAndFinishThroughEndOfInput()
      var text = ""
      for try await part in module.results where part.isFinal { text += String(part.text.characters) }
      return text.trimmingCharacters(in: .whitespacesAndNewlines)
    } catch { return "" }
  }
}
#endif

func newerReader() async -> Reader? {
  #if compiler(>=6.2)
  if #available(macOS 26.0, *) { return await NewerReader.make() }
  #endif
  return nil
}

/// The first channel of all buffers as one, in another format.
func joined(_ buffers: [AVAudioPCMBuffer], as format: AVAudioFormat) -> AVAudioPCMBuffer? {
  guard let rate = buffers.first?.format.sampleRate, let mono = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1) else { return nil }
  let same = buffers.filter { $0.format.sampleRate == rate && $0.floatChannelData != nil }
  let length = same.reduce(0) { $0 + Int($1.frameLength) }
  guard length > 0, let all = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: AVAudioFrameCount(length)), let to = all.floatChannelData?[0] else { return nil }
  for b in same {
    let from = b.floatChannelData![0], at = Int(all.frameLength)
    for i in 0..<Int(b.frameLength) { to[at + i] = from[i * b.stride] }
    all.frameLength += b.frameLength
  }
  guard let converter = AVAudioConverter(from: mono, to: format),
        let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(Double(length) * format.sampleRate / rate) + 4096) else { return nil }
  var given = false
  let status = converter.convert(to: out, error: nil) { _, state in
    if given { state.pointee = .endOfStream; return nil }
    given = true; state.pointee = .haveData
    return all
  }
  return status == .error || out.frameLength == 0 ? nil : out
}

// ---------- Apple Speech ----------
// Each turn gets its own recognition task. A generation number makes late callbacks from finished or
// cancelled tasks harmless. When a turn ends, the recognizer gets a moment to settle its last words;
// sound from that moment is kept and given to the next task, so nothing said in between is lost.
final class AppleListener: @unchecked Sendable { // everything not under the lock stays on the main thread
  let recognizer: SFSpeechRecognizer
  private let lock = NSLock() // request, waiting, held, sound and speaking are also used by the audio thread
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var waiting = false
  private var held: [AVAudioPCMBuffer] = []
  private var sound: [AVAudioPCMBuffer] = [] // this turn, for the second reading
  private var soundLength = 0.0
  private var speaking = false
  private var words: [String] = []
  private var reader: Reader?
  private var second = "", firstDone = false, secondDone = false
  private var task: SFSpeechRecognitionTask?
  private var gen = 0
  private var turn = Turn()
  private var timer: Timer?

  init() {
    guard let r = SFSpeechRecognizer(locale: Locale(identifier: language)) ?? SFSpeechRecognizer() else { fail("speech recognition unavailable for \(language)") }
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
    req.contextualStrings = words
    if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
    second = ""; firstDone = false; secondDone = false
    lock.lock()
    held.forEach { req.append($0) }
    sound = held; soundLength = held.reduce(0) { $0 + seconds($1) }
    held = []; waiting = false; speaking = false; request = req
    lock.unlock()
    task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self = self, my == self.gen else { return } // stale task: ignore
        if let r = result {
          let before = self.turn.all
          self.turn.heard(r.bestTranscription.formattedString, at: now())
          if self.turn.all != before { emit(["type": "partial", "text": self.turn.all]) }
          self.lock.lock(); self.speaking = !self.turn.all.isEmpty; self.lock.unlock()
        }
        // Apple also ends a task after about a minute or on "no speech": keep what was heard and go on.
        guard error != nil || result?.isFinal == true else { return }
        self.firstDone = true
        if self.waiting { self.deliverWhenRead() } else if self.turn.all.isEmpty { self.begin() } else { self.finish() }
      }
    }
  }

  private func finish() {
    let my = gen
    lock.lock()
    waiting = true
    let req = request, heard = Sound(buffers: soundLength > longest ? [] : sound)
    sound = []
    lock.unlock()
    req?.endAudio()
    if let reader = reader, !heard.buffers.isEmpty {
      Task.detached {
        let text = await reader.read(heard)
        DispatchQueue.main.async { if my == self.gen { self.second = text; self.secondDone = true; self.deliverWhenRead() } }
      }
    } else { secondDone = true }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { if my == self.gen { self.firstDone = true; self.deliverWhenRead() } }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { if my == self.gen { self.deliver() } } // go on without the second reading
    deliverWhenRead()
  }

  private func deliverWhenRead() { if firstDone && secondDone { deliver() } }

  private func deliver() {
    let said = turn.all.trimmingCharacters(in: .whitespacesAndNewlines)
    if !said.isEmpty { emit(["type": "final", "text": said, "second": second]) }
    begin()
  }

  func reset() {
    lock.lock(); held = []; lock.unlock()
    begin()
    emit(["type": "reset"])
  }

  /// Names to listen for, from the next turn on. If nobody has spoken yet, from now on.
  func expect(_ new: [String]) {
    guard new != words else { return }
    words = new
    guard gen > 0, turn.all.isEmpty else { return }
    lock.lock()
    let idle = !waiting
    if idle { held = sound }
    lock.unlock()
    if idle { begin() }
  }

  private func hear(_ buf: AVAudioPCMBuffer) {
    let db = rmsDb(buf)
    lock.lock()
    if let c = copy(buf) {
      if waiting { held.append(c) } else if soundLength <= longest || !speaking {
        sound.append(c); soundLength += seconds(c)
        // Before anyone speaks only the last moments matter: text comes a little after the voice.
        while !speaking, soundLength > 3, sound.count > 1 { soundLength -= seconds(sound.removeFirst()) }
      }
    }
    if !waiting { request?.append(buf) }
    lock.unlock()
    DispatchQueue.main.async { self.turn.sound(db, at: now()) }
  }

  private func startAudio() {
    let input = audio.inputNode
    input.removeTap(onBus: 0)
    input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { buf, _ in
      self.hear(buf)
    }
    audio.prepare()
    do { try audio.start() } catch { fail("microphone failed: \(error.localizedDescription)") }
  }

  func start() {
    Task.detached {
      let found = await newerReader()
      DispatchQueue.main.async { self.reader = found; if playing != nil { self.listen() } }
    }
    if playing != nil { return }
    SFSpeechRecognizer.requestAuthorization { status in
      guard status == .authorized else { fail("Speech Recognition permission denied. Allow it in System Settings -> Privacy & Security -> Speech Recognition.") }
      DispatchQueue.main.async {
        self.startAudio()
        self.listen()
        // Headphones plugged in / mic switched: the audio engine stops, so restart it.
        NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: audio, queue: .main) { _ in
          audio.stop(); self.startAudio(); self.deliver()
        }
      }
    }
  }

  private func listen() {
    begin()
    emit(["type": "ready", "canReset": true, "engine": "apple", "onDevice": recognizer.supportsOnDeviceRecognition])
    timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
      if !self.waiting, self.turn.ended(at: now(), silence: silence) { self.finish() }
    }
    if let file = playing { Thread.detachNewThread { self.play(file) } }
  }

  /// A recording at the speed it was spoken, then silence until everything in it was understood.
  private func play(_ path: String) {
    guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: path)) else { fail("cannot read \(path)") }
    let size: AVAudioFrameCount = 1024, pace = Double(size) / file.processingFormat.sampleRate
    let quiet = Int((silence + 3) / pace), start = now()
    var sent = 0, after = 0
    while after < quiet {
      guard let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: size) else { break }
      if file.framePosition < file.length { try? file.read(into: buf, frameCount: size) }
      if buf.frameLength == 0 { buf.frameLength = size; after += 1 } // new buffers are silent
      hear(buf)
      sent += 1
      Thread.sleep(forTimeInterval: max(0, start + Double(sent) * pace - now()))
    }
    exit(0)
  }
}

/// Turns longer than this (seconds) get no second reading.
let longest = 60.0
func seconds(_ buf: AVAudioPCMBuffer) -> Double { Double(buf.frameLength) / buf.format.sampleRate }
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
if playing != nil { let a = AppleListener(); keep = a; a.start() } else { micPermission { ok in
  guard ok else { fail("Microphone permission denied. Allow it in System Settings -> Privacy & Security -> Microphone.") }
  DispatchQueue.main.async {
    if engineName == "vad" { let v = VadListener(); keep = v; v.start() }
    else { let a = AppleListener(); keep = a; a.start() }
  }
} }
// Exit when the engine closes our stdin.
DispatchQueue.global().async {
  while let line = readLine() {
    if line.hasPrefix("words "), let list = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String] {
      DispatchQueue.main.async { (keep as? AppleListener)?.expect(list) }
    }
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
