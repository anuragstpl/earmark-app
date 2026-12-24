import AVFoundation
import Foundation

struct RecMark: Codable {
  var ms: Int64
  var label: String
}

struct RecStatus: Encodable {
  let state: String
  let id: String?
  let name: String?
  let startedAt: Int64?
  let sampleRate: Int?
  let skipSilence: Bool?
  let ms: Int64
  let level: Int
  let skipping: Bool
  let bytes: Int64
  let bookmarks: [RecMark]
  var finished: String? = nil
  var empty: Bool? = nil
  var error: String? = nil
  var background: Bool? = nil
}

struct RecLevel: Encodable {
  let ms: Int64
  let level: Int
  let db: Int
  let kept: Bool
  let skipping: Bool
  let bytes: Int64
  let state: String
}

struct RecResult: Encodable {
  let id: String
  let durationMs: Int64
  let empty: Bool
  var error: String? = nil
}

struct RecConfig {
  let dir: String
  let id: String
  let name: String
  let startedAt: Int64
  let quality: String
  let skipSilence: Bool
  let silenceLevel: Int
}

/// The iPhone recorder: microphone → AVAudioEngine → AAC `.m4a`, with the same side files
/// as on Android (`.wave` loudness bytes, `.meta.json`, `.marks.json`, and `.done.json`
/// when finished). The app's "audio" background mode keeps it recording with the screen off.
final class Recorder {
  static let shared = Recorder()

  var onLevel: ((RecLevel) -> Void)?
  var onState: ((RecStatus) -> Void)?

  private(set) var state = "idle"
  private(set) var config: RecConfig?
  private var engine: AVAudioEngine?
  private var file: AVAudioFile?
  private var wave: FileHandle?
  private var marks: [RecMark] = []
  private var paused = false
  private var skipping = false
  private var quietMs = 0
  private var keptFrames: Int64 = 0
  private var rate: Double = 48000
  private var lastLevel = 0
  private var chunkCount = 0
  private var pending: [Float] = []
  private let queue = DispatchQueue(label: "earmark.recorder")

  var recordedMs: Int64 { rate > 0 ? keptFrames * 1000 / Int64(rate) : 0 }

  func status() -> RecStatus {
    let c = state == "idle" ? nil : config
    return RecStatus(
      state: state, id: c?.id, name: c?.name, startedAt: c?.startedAt,
      sampleRate: c == nil ? nil : Int(rate), skipSilence: c?.skipSilence,
      ms: recordedMs, level: lastLevel, skipping: skipping, bytes: fileBytes(), bookmarks: marks)
  }

  private func fileBytes() -> Int64 {
    guard let c = config else { return 0 }
    let p = (c.dir as NSString).appendingPathComponent("\(c.id).m4a")
    return ((try? FileManager.default.attributesOfItem(atPath: p))?[.size] as? NSNumber)?.int64Value ?? 0
  }

  private func path(_ ext: String) -> URL {
    let c = config!
    return URL(fileURLWithPath: c.dir).appendingPathComponent("\(c.id).\(ext)")
  }

  private func writeJSON<T: Encodable>(_ value: T, _ ext: String) {
    if let data = try? JSONEncoder().encode(value) { try? data.write(to: path(ext), options: .atomic) }
  }

  func start(_ cfg: RecConfig) -> String? {
    if state != "idle" { return "busy" }
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth])
      try session.setActive(true)
    } catch {
      return "The microphone isn't available"
    }
    try? FileManager.default.createDirectory(atPath: cfg.dir, withIntermediateDirectories: true)
    config = cfg
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let hw = input.outputFormat(forBus: 0)
    guard hw.sampleRate > 0 else { config = nil; return "The microphone isn't available" }
    rate = hw.sampleRate
    let bitrate = cfg.quality == "voice" ? 48000 : (cfg.quality == "standard" ? 96000 : 128000)
    let settings: [String: Any] = [
      AVFormatIDKey: kAudioFormatMPEG4AAC,
      AVSampleRateKey: rate,
      AVNumberOfChannelsKey: 1,
      AVEncoderBitRateKey: bitrate,
    ]
    guard let mono = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1) else {
      config = nil
      return "This phone can't record at that quality"
    }
    do {
      file = try AVAudioFile(forWriting: path("m4a"), settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
    } catch {
      config = nil
      return "Couldn't create the recording file"
    }
    FileManager.default.createFile(atPath: path("wave").path, contents: nil)
    wave = try? FileHandle(forWritingTo: path("wave"))
    struct Meta: Encodable { let name: String; let startedAt: Int64 }
    writeJSON(Meta(name: cfg.name, startedAt: cfg.startedAt), "meta.json")
    marks = []
    paused = false
    skipping = false
    quietMs = 0
    keptFrames = 0
    chunkCount = 0
    pending = []
    input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(rate / 10), format: mono) { [weak self] buf, _ in
      self?.queue.async { self?.take(buf, mono) }
    }
    do {
      try engine.start()
    } catch {
      input.removeTap(onBus: 0)
      file = nil
      config = nil
      return "The microphone isn't available"
    }
    self.engine = engine
    state = "recording"
    NotificationCenter.default.addObserver(self, selector: #selector(interrupted(_:)), name: AVAudioSession.interruptionNotification, object: nil)
    onState?(status())
    return nil
  }

  @objc private func interrupted(_ note: Notification) {
    guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
      let type = AVAudioSession.InterruptionType(rawValue: raw)
    else { return }
    if type == .began { pause() } else { try? engine?.start() }
  }

  /// Splits what the microphone delivers into 50 ms pieces and keeps the ones that count.
  private func take(_ buf: AVAudioPCMBuffer, _ format: AVAudioFormat) {
    guard state != "idle", let data = buf.floatChannelData?[0] else { return }
    pending.append(contentsOf: UnsafeBufferPointer(start: data, count: Int(buf.frameLength)))
    let chunk = Int(rate / 20)
    while pending.count >= chunk {
      let piece = Array(pending[0..<chunk])
      pending.removeFirst(chunk)
      var peak: Float = 0
      for s in piece { peak = max(peak, abs(s)) }
      let db = peak <= 0 ? -90.0 : 20.0 * log10(Double(peak))
      let level = Int(max(0, min(1, (db + 60) / 60)) * 255)
      lastLevel = level
      chunkCount += 1
      var keep = !paused
      if keep && config!.skipSilence {
        if level >= config!.silenceLevel * 255 / 100 {
          quietMs = 0
          skipping = false
        } else {
          quietMs += 50
          if quietMs > 1500 { skipping = true }
        }
        keep = !skipping
      }
      if keep, let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(chunk)) {
        out.frameLength = AVAudioFrameCount(chunk)
        piece.withUnsafeBufferPointer { p in out.floatChannelData![0].update(from: p.baseAddress!, count: chunk) }
        try? file?.write(from: out)
        keptFrames += Int64(chunk)
        wave?.write(Data([UInt8(level)]))
      }
      if chunkCount % 2 == 0 {
        let ev = RecLevel(ms: recordedMs, level: level, db: Int(db.rounded()), kept: keep, skipping: skipping, bytes: fileBytes(), state: state)
        DispatchQueue.main.async { self.onLevel?(ev) }
      }
    }
  }

  func pause() {
    guard state == "recording" else { return }
    paused = true
    state = "paused"
    onState?(status())
  }

  func resume() {
    guard state == "paused" else { return }
    if engine?.isRunning == false { try? engine?.start() }
    paused = false
    state = "recording"
    onState?(status())
  }

  func bookmark() -> Bool {
    guard state != "idle" else { return false }
    marks.append(RecMark(ms: recordedMs, label: ""))
    writeJSON(marks, "marks.json")
    onState?(status())
    return true
  }

  func label(_ index: Int, _ text: String) {
    guard marks.indices.contains(index) else { return }
    marks[index].label = text
    writeJSON(marks, "marks.json")
  }

  func stop(_ done: @escaping (RecResult) -> Void) {
    guard state != "idle", let cfg = config else {
      done(RecResult(id: config?.id ?? "", durationMs: 0, empty: true))
      return
    }
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
    NotificationCenter.default.removeObserver(self, name: AVAudioSession.interruptionNotification, object: nil)
    queue.async {
      self.file = nil  // closes and finishes the .m4a
      try? self.wave?.close()
      self.wave = nil
      let duration = self.recordedMs
      let empty = self.keptFrames == 0
      if empty {
        for ext in ["m4a", "wave", "meta.json", "marks.json"] { try? FileManager.default.removeItem(at: self.path(ext)) }
      } else {
        struct Done: Encodable {
          let name: String
          let startedAt: Int64
          let durationMs: Int64
          let sampleRate: Int
          let file: String
          let bookmarks: [RecMark]
        }
        self.writeJSON(
          Done(name: cfg.name, startedAt: cfg.startedAt, durationMs: duration, sampleRate: Int(self.rate), file: "\(cfg.id).m4a", bookmarks: self.marks),
          "done.json")
      }
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
      DispatchQueue.main.async {
        self.state = "idle"
        self.paused = false
        let result = RecResult(id: cfg.id, durationMs: duration, empty: empty)
        done(result)
        var s = self.status()
        s.finished = cfg.id
        s.empty = empty
        self.onState?(s)
      }
    }
  }

  /// Saves the part of a recording between two times as a new .m4a.
  func trim(src: String, dest: String, startMs: Int64, endMs: Int64, done: @escaping (Int64?, String?) -> Void) {
    let asset = AVURLAsset(url: URL(fileURLWithPath: src))
    guard let export = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetAppleM4A) else {
      done(nil, "Couldn't trim that recording")
      return
    }
    try? FileManager.default.removeItem(atPath: dest)
    export.outputURL = URL(fileURLWithPath: dest)
    export.outputFileType = .m4a
    export.timeRange = CMTimeRange(
      start: CMTime(value: startMs, timescale: 1000),
      end: CMTime(value: endMs, timescale: 1000))
    export.exportAsynchronously {
      if export.status == .completed {
        done(endMs - startMs, nil)
      } else {
        done(nil, export.error?.localizedDescription ?? "Couldn't trim that recording")
      }
    }
  }
}
