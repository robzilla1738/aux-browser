import Accelerate
import AVFoundation

/// The daemon owns the Voice settings and credentials. The helper needs only a capture mode
/// and locale. A reply is usable once, for an outstanding request from this microphone.
struct LiveVoice {
    enum Mode: String { case system, local, cli = "local-cli", custom }
    let id: UUID
    let mode: Mode
    let language: String

    init?(_ line: JSON) {
        guard line.count == 4, line["command"] as? String == "liveVoice",
              let id = (line["id"] as? String).flatMap(UUID.init(uuidString:)),
              let mode = (line["mode"] as? String).flatMap(Mode.init(rawValue:)),
              let language = line["language"] as? String, language.count <= 16 else { return nil }
        self.id = id
        self.mode = mode
        self.language = language
    }
}

struct LiveTranscript {
    let id: UUID
    let text: String
    let failed: Bool

    init?(_ line: JSON) {
        guard line.count == 4, line["command"] as? String == "liveTranscript",
              let id = (line["id"] as? String).flatMap(UUID.init(uuidString:)),
              let text = line["text"] as? String, let failed = line["failed"] as? Bool else { return nil }
        self.id = id
        self.text = text
        self.failed = failed
    }
}

struct LiveVoiceRequests {
    struct Completed {
        let reply: LiveTranscript
        let target: JSON
    }

    private(set) var microphone: UUID?
    private(set) var activeUtterance: UUID?
    private(set) var pending: [UUID] = []
    private(set) var results: [UUID: LiveTranscript] = [:]
    private(set) var targets: [UUID: JSON] = [:]
    var hasPending: Bool { !targets.isEmpty }
    // A brief reorder window is needed only when later speech finishes first.
    // Never time out a recording or reject a slow transcription for its age.
    static let reorderWindow: TimeInterval = 0.35
    var blockedHead: UUID? { results.isEmpty ? nil : pending.first }

    mutating func start() -> UUID {
        interrupt()
        let id = UUID()
        microphone = id
        return id
    }

    mutating func request(target: JSON = [:]) -> UUID {
        let id = UUID()
        pending.append(id)
        targets[id] = target
        return id
    }

    /// Reuses one utterance ID across >14s continuation chunks until the final chunk arrives,
    /// so long spoken prompts transcribe as a single command rather than splitting in two.
    mutating func utterance(target: JSON = [:], isFinal: Bool) -> (id: UUID, created: Bool) {
        if let current = activeUtterance {
            if isFinal { activeUtterance = nil }
            return (current, false)
        }
        let id = request(target: target)
        if !isFinal { activeUtterance = id }
        return (id, true)
    }

    mutating func updateTarget(_ target: JSON, for id: UUID) {
        guard targets[id] != nil else { return }
        targets[id] = target
    }

    /// Records a transcript for an outstanding utterance and drains any consecutive
    /// head utterances that are ready to deliver in original spoken order.
    mutating func receive(_ reply: LiveTranscript) -> (accepted: Bool, ready: [Completed]) {
        guard microphone != nil, let target = targets[reply.id], results[reply.id] == nil else {
            return (false, [])
        }
        // A delayed response can arrive after another command went ahead.
        // The original target survives the gap. Neither a repeat nor a stale
        // reply from a cancelled microphone can consume it again.
        guard pending.contains(reply.id) else {
            targets.removeValue(forKey: reply.id)
            return (true, [Completed(reply: reply, target: target)])
        }
        results[reply.id] = reply
        return (true, drain())
    }

    /// Advance past missing responses only if this exact gap is still open.
    /// Requests skipped here remain outstanding in targets until completion.
    mutating func releaseGap(at head: UUID) -> [Completed] {
        guard blockedHead == head, let firstReady = pending.firstIndex(where: { results[$0] != nil }) else { return [] }
        pending.removeFirst(firstReady)
        return drain()
    }

    private mutating func drain() -> [Completed] {
        var ready: [Completed] = []
        while let head = pending.first, let completed = results.removeValue(forKey: head) {
            pending.removeFirst()
            let target = targets.removeValue(forKey: head) ?? [:]
            ready.append(Completed(reply: completed, target: target))
        }
        return ready
    }

    mutating func consume(_ reply: LiveTranscript) -> Bool {
        receive(reply).accepted
    }

    mutating func interrupt() {
        activeUtterance = nil
        pending.removeAll()
        results.removeAll()
        targets.removeAll()
    }

    mutating func stop() {
        microphone = nil
        interrupt()
    }
}

/// Only Voice engines which consume audio need PCM. Keep a short ring-buffered lead-in while idle
/// to preserve initial consonants, mix active multi-channel inputs to mono 16 kHz PCM, and emit
/// continuation chunks at 14 s so long utterances stay one command while staying well under 1 MiB.
final class LiveClip {
    struct Chunk: Equatable {
        let data: Data
        let isFinal: Bool
    }

    static let defaultPreRollBytes = 9_600
    static let defaultMaxBytes = 448_000

    private let converter: AVAudioConverter
    private let format: AVAudioFormat
    private let monoFormat: AVAudioFormat?
    private let maxBytes: Int
    private let preRollCapacity: Int
    private var preRoll: [UInt8]
    private var preRollHead = 0
    private var preRollCount = 0
    private var samples = Data()
    private var recording = false
    private var rolledOver = false

    init?(_ input: AVAudioFormat, maxBytes: Int = defaultMaxBytes, preRollBytes: Int = defaultPreRollBytes) {
        guard maxBytes >= 2, preRollBytes >= 0,
              let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: false) else {
            return nil
        }
        let mono: AVAudioFormat?
        let sourceFormat: AVAudioFormat
        if input.channelCount > 1 && input.commonFormat == .pcmFormatFloat32,
           let builtMono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: input.sampleRate, channels: 1, interleaved: false) {
            mono = builtMono
            sourceFormat = builtMono
        } else {
            mono = nil
            sourceFormat = input
        }
        guard let converter = AVAudioConverter(from: sourceFormat, to: format) else { return nil }
        self.format = format
        self.monoFormat = mono
        self.converter = converter
        self.maxBytes = maxBytes
        self.preRollCapacity = preRollBytes
        self.preRoll = [UInt8](repeating: 0, count: preRollBytes)
    }

    func append(_ buffer: AVAudioPCMBuffer, edge: LiveEndpoint.Change?) throws -> Data? {
        guard let chunk = try appendChunk(buffer, edge: edge), !chunk.data.isEmpty else { return nil }
        return chunk.data
    }

    func appendChunk(_ buffer: AVAudioPCMBuffer, edge: LiveEndpoint.Change?) throws -> Chunk? {
        let source: AVAudioPCMBuffer
        if let monoFormat {
            guard let mixed = Self.downmixActiveChannels(buffer, into: monoFormat) else { throw Failure.conversion }
            source = mixed
        } else {
            source = buffer
        }
        let size = ceil(Double(source.frameLength) * format.sampleRate / source.format.sampleRate)
        guard let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(size) + 128) else {
            throw Failure.conversion
        }
        var supplied = false
        let result = converter.convert(to: converted, error: nil) { _, state in
            if supplied { state.pointee = .noDataNow; return nil }
            supplied = true
            state.pointee = .haveData
            return source
        }
        guard result != .error, let pcm = converted.int16ChannelData else { throw Failure.conversion }
        let byteCount = Int(converted.frameLength) * 2
        let raw = UnsafeBufferPointer(start: UnsafeRawPointer(pcm[0]).assumingMemoryBound(to: UInt8.self), count: byteCount)

        switch edge {
        case .began:
            recording = true
            rolledOver = false
            drainPreRoll()
            if let flushed = appendRecording(raw) {
                rolledOver = true
                return Chunk(data: flushed, isFinal: false)
            }
            return nil
        case .ended:
            if recording {
                recording = false
                let hadRollover = rolledOver
                rolledOver = false
                if byteCount > 0 { samples.append(raw) }
                let clip = samples
                samples = Data()
                if !clip.isEmpty || hadRollover {
                    return Chunk(data: clip, isFinal: true)
                }
                return nil
            }
            pushPreRoll(raw)
            return nil
        case nil:
            if recording {
                if let flushed = appendRecording(raw) {
                    rolledOver = true
                    return Chunk(data: flushed, isFinal: false)
                }
                return nil
            }
            pushPreRoll(raw)
            return nil
        }
    }

    /// Clear both the current clip and any pre-roll on an explicit interrupt.
    func discard() {
        _ = flushOnReset()
        preRollHead = 0
        preRollCount = 0
        converter.reset()
    }

    /// Flushes an in-progress utterance on audio hardware reset so spoken words are not lost.
    func flushOnReset() -> Chunk? {
        guard recording || rolledOver else { return nil }
        let clip = samples
        let hadRollover = rolledOver
        recording = false
        rolledOver = false
        samples = Data()
        return (!clip.isEmpty || hadRollover) ? Chunk(data: clip, isFinal: true) : nil
    }

    /// Mixes active input channels to mono without diluting a single-input USB interface (e.g. ch 2 of 8)
    /// against dead silent channels.
    private static func downmixActiveChannels(_ buffer: AVAudioPCMBuffer, into monoFormat: AVAudioFormat) -> AVAudioPCMBuffer? {
        let frameCount = Int(buffer.frameLength)
        let channels = Int(buffer.format.channelCount)
        guard frameCount > 0, channels > 0, let channelData = buffer.floatChannelData,
              let out = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: buffer.frameLength),
              let dst = out.floatChannelData?[0] else { return nil }
        out.frameLength = buffer.frameLength

        let stride = Int(buffer.stride)
        let isInterleaved = buffer.format.isInterleaved
        var maxRms: Float = 0
        for ch in 0..<channels {
            let ptr = isInterleaved ? channelData[0].advanced(by: ch) : channelData[ch]
            var rms: Float = 0
            vDSP_rmsqv(ptr, vDSP_Stride(stride), &rms, vDSP_Length(frameCount))
            if rms > maxRms { maxRms = rms }
        }

        let cutoff = maxRms * 0.1
        var activeCount = 0
        for ch in 0..<channels {
            let ptr = isInterleaved ? channelData[0].advanced(by: ch) : channelData[ch]
            var rms: Float = 0
            vDSP_rmsqv(ptr, vDSP_Stride(stride), &rms, vDSP_Length(frameCount))
            if maxRms == 0 || rms >= cutoff { activeCount += 1 }
        }
        var scale = 1.0 / Float(max(1, activeCount))
        vDSP_vclr(dst, 1, vDSP_Length(frameCount))
        for ch in 0..<channels {
            let ptr = isInterleaved ? channelData[0].advanced(by: ch) : channelData[ch]
            var rms: Float = 0
            if maxRms > 0 {
                vDSP_rmsqv(ptr, vDSP_Stride(stride), &rms, vDSP_Length(frameCount))
                if rms < cutoff { continue }
            }
            if stride == 1 {
                vDSP_vsma(ptr, 1, &scale, dst, 1, dst, 1, vDSP_Length(frameCount))
            } else {
                var idx = 0
                for frame in 0..<frameCount {
                    dst[frame] += ptr[idx] * scale
                    idx += stride
                }
            }
        }
        return out
    }

    private func appendRecording(_ raw: UnsafeBufferPointer<UInt8>) -> Data? {
        var flushed: Data?
        if !samples.isEmpty && samples.count + raw.count > maxBytes {
            flushed = samples
            samples = Data()
        }
        if !raw.isEmpty { samples.append(raw) }
        if flushed == nil && samples.count >= maxBytes {
            flushed = samples
            samples = Data()
        }
        return flushed
    }

    private func pushPreRoll(_ raw: UnsafeBufferPointer<UInt8>) {
        guard preRollCapacity > 0, let base = raw.baseAddress, raw.count > 0 else { return }
        if raw.count >= preRollCapacity {
            let start = base.advanced(by: raw.count - preRollCapacity)
            preRoll.withUnsafeMutableBufferPointer { dst in
                dst.baseAddress!.update(from: start, count: preRollCapacity)
            }
            preRollHead = 0
            preRollCount = preRollCapacity
            return
        }
        let first = min(raw.count, preRollCapacity - preRollHead)
        preRoll.withUnsafeMutableBufferPointer { dst in
            dst.baseAddress!.advanced(by: preRollHead).update(from: base, count: first)
            let rest = raw.count - first
            if rest > 0 {
                dst.baseAddress!.update(from: base.advanced(by: first), count: rest)
            }
        }
        preRollHead = (preRollHead + raw.count) % preRollCapacity
        preRollCount = min(preRollCapacity, preRollCount + raw.count)
    }

    private func drainPreRoll() {
        guard preRollCount > 0 else { return }
        let start = (preRollHead - preRollCount + preRollCapacity) % preRollCapacity
        let first = min(preRollCount, preRollCapacity - start)
        preRoll.withUnsafeBufferPointer { src in
            samples.append(src.baseAddress!.advanced(by: start), count: first)
            let rest = preRollCount - first
            if rest > 0 {
                samples.append(src.baseAddress!, count: rest)
            }
        }
        preRollHead = 0
        preRollCount = 0
    }

    private enum Failure: Error { case conversion }
}
