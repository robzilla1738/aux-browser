import Accelerate
import AudioToolbox
import AVFoundation
import CoreAudio
import CoreMedia
import Speech

/// Measure quiet in audio time. A slow partial transcript is not a pause in speech.
struct LiveEndpoint {
    enum Change { case began, ended }

    let onset: TimeInterval
    let shortSilence: TimeInterval
    let longSilence: TimeInterval
    let longSpeechThreshold: TimeInterval
    let maxZcrHz: Float
    let onsetHangover: TimeInterval

    private var voiced: TimeInterval = 0
    private var onsetDrop: TimeInterval = 0
    private var utteranceVoiced: TimeInterval = 0
    private var quiet: TimeInterval = 0
    private var floor: Float = 0.0005
    private var noiseWindowDuration: TimeInterval = 0
    private var noiseWindowMin: Float = .greatestFiniteMagnitude
    private(set) var speaking = false

    init(
        onset: TimeInterval = 0.08,
        shortSilence: TimeInterval = 0.48,
        longSilence: TimeInterval = 0.72,
        longSpeechThreshold: TimeInterval = 1.5,
        maxZcrHz: Float = 7_500,
        onsetHangover: TimeInterval = 0.04
    ) {
        self.onset = onset
        self.shortSilence = shortSilence
        self.longSilence = longSilence
        self.longSpeechThreshold = longSpeechThreshold
        self.maxZcrHz = maxZcrHz
        self.onsetHangover = onsetHangover
    }

    static func zeroCrossingRate(_ samples: UnsafePointer<Float>, count: Int, stride: Int = 1, dcOffset: Float = 0) -> Float {
        guard count > 1 else { return 0 }
        var crossings = 0
        var prevSign = 0
        var idx = 0
        for _ in 0..<count {
            let sample = samples[idx] - dcOffset
            idx += stride
            if sample > 0 {
                if prevSign < 0 { crossings += 1 }
                prevSign = 1
            } else if sample < 0 {
                if prevSign > 0 { crossings += 1 }
                prevSign = -1
            }
        }
        return Float(crossings) / Float(count - 1)
    }

    /// Computes DC-removed AC RMS and zero-crossing rate from the strongest input channel so
    /// multi-channel USB interfaces (e.g. mic on input 2) and DC-biased mics trigger reliably.
    static func analyze(_ buffer: AVAudioPCMBuffer) -> (rms: Float, zcr: Float) {
        let frameCount = Int(buffer.frameLength)
        let channels = Int(buffer.format.channelCount)
        guard frameCount > 0, channels > 0, let channelData = buffer.floatChannelData else { return (0, 0) }
        let stride = Int(buffer.stride)
        let isInterleaved = buffer.format.isInterleaved

        var bestRms: Float = 0
        var bestMean: Float = 0
        var bestPtr = channelData[0]

        for ch in 0..<channels {
            let ptr = isInterleaved ? channelData[0].advanced(by: ch) : channelData[ch]
            var mean: Float = 0
            var meanSq: Float = 0
            vDSP_meanv(ptr, vDSP_Stride(stride), &mean, vDSP_Length(frameCount))
            vDSP_measqv(ptr, vDSP_Stride(stride), &meanSq, vDSP_Length(frameCount))
            let acRms = sqrt(max(0, meanSq - mean * mean))
            if acRms >= bestRms {
                bestRms = acRms
                bestMean = mean
                bestPtr = ptr
            }
        }
        let zcr = zeroCrossingRate(bestPtr, count: frameCount, stride: stride, dcOffset: bestMean)
        return (bestRms, zcr)
    }

    /// Maps raw RMS onto 0...1 for the native HUD waveform (-56 dBFS quiet room to -14 dBFS speech).
    static func normalizedLevel(rms: Float) -> Float {
        guard rms > 1e-5 else { return 0 }
        let db = 20 * log10(rms)
        return min(1, max(0, (db + 56) / 42))
    }

    mutating func observe(rms: Float, duration: TimeInterval, zcr: Float = 0.1, sampleRate: Double = 48_000) -> Change? {
        let zcrHz = zcr * Float(max(1, sampleRate)) * 0.5
        let threshold = max(0.002, floor * (speaking ? 2 : 4))
        if rms > threshold && zcrHz < maxZcrHz {
            quiet = 0
            onsetDrop = 0
            voiced += duration
            if speaking {
                utteranceVoiced += duration
                adaptFloorWhileSpeaking(rms: rms, duration: duration)
            } else if voiced + 1e-9 >= onset {
                speaking = true
                utteranceVoiced = voiced
                noiseWindowDuration = 0
                noiseWindowMin = .greatestFiniteMagnitude
                return .began
            }
        } else {
            if !speaking {
                if rms <= threshold {
                    let rate = rms < floor ? min(1, duration * 2.0) : min(1, duration * 0.8)
                    floor = min(0.05, max(0.0001, floor + (rms - floor) * Float(rate)))
                }
                if voiced > 0 {
                    onsetDrop += duration
                    if onsetDrop + 1e-9 >= onsetHangover {
                        voiced = 0
                        onsetDrop = 0
                    }
                }
            } else {
                voiced = 0
                onsetDrop = 0
                quiet += duration
                adaptFloorWhileSpeaking(rms: rms, duration: duration)
                let silenceLimit = utteranceVoiced < longSpeechThreshold ? shortSilence : longSilence
                if quiet + 1e-9 >= silenceLimit {
                    speaking = false
                    utteranceVoiced = 0
                    quiet = 0
                    noiseWindowDuration = 0
                    noiseWindowMin = .greatestFiniteMagnitude
                    return .ended
                }
            }
        }
        return nil
    }

    /// Minimum-statistics noise adaptation: real speech drops to room floor between syllables,
    /// while steady fan/HVAC noise keeps the 1.5 s minimum elevated so `speaking` never locks on.
    private mutating func adaptFloorWhileSpeaking(rms: Float, duration: TimeInterval) {
        noiseWindowMin = min(noiseWindowMin, rms)
        noiseWindowDuration += duration
        guard noiseWindowDuration + 1e-9 >= 1.5 else { return }
        if noiseWindowMin > floor * 1.5 {
            floor = min(0.05, floor + (noiseWindowMin - floor) * 0.35)
        }
        noiseWindowDuration = 0
        noiseWindowMin = .greatestFiniteMagnitude
    }
}

/// Tracks monotonic async setup generations and self-triggered device-switch suppression so
/// stale setup callbacks can never double-install audio taps and preferred-mic switching cannot loop.
struct LiveConfigRecoveryGuard {
    private(set) var generation: UInt64 = 0
    private var suppressUntil: TimeInterval = 0

    @discardableResult
    mutating func advanceGeneration() -> UInt64 {
        generation &+= 1
        return generation
    }

    func isCurrent(_ candidate: UInt64) -> Bool {
        candidate == generation
    }

    mutating func suppressConfigChanges(for seconds: TimeInterval, at now: TimeInterval) {
        suppressUntil = max(suppressUntil, now + max(0, seconds))
    }

    /// Suppresses delayed self-triggered CoreAudio config notifications while the engine is already
    /// running, while still recovering immediately if a real hardware disconnect stops the engine.
    func shouldHandleConfigChange(at now: TimeInterval, engineRunning: Bool) -> Bool {
        if !engineRunning { return true }
        return now >= suppressUntil
    }
}

/// Selects a local non-Bluetooth mic only when the system default is Bluetooth HFP/LE, avoiding
/// AirPods A2DP-to-HFP degradation while preserving any explicit USB or built-in default mic.
private enum LiveAudioDevice {
    @discardableResult
    static func applyPreferredInput(to engine: AVAudioEngine) -> Bool {
        guard let deviceID = preferredNonBluetoothInput(),
              let unit = engine.inputNode.audioUnit else { return false }
        var current = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        if AudioUnitGetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &current, &size) == noErr,
           current == deviceID {
            return false
        }
        var id = deviceID
        return AudioUnitSetProperty(
            unit,
            kAudioOutputUnitProperty_CurrentDevice,
            kAudioUnitScope_Global,
            0,
            &id,
            UInt32(MemoryLayout<AudioDeviceID>.size)
        ) == noErr
    }

    static func preferredNonBluetoothInput() -> AudioDeviceID? {
        guard let defaultID = defaultInputDevice(),
              isBluetooth(transportType(of: defaultID)) else { return nil }
        var best: (id: AudioDeviceID, rank: Int)?
        for device in allDevices() where device != defaultID {
            guard isAlive(device), hasInputChannels(device) else { continue }
            let transport = transportType(of: device)
            let rank: Int
            switch transport {
            case kAudioDeviceTransportTypeUSB: rank = 3
            case kAudioDeviceTransportTypeBuiltIn: rank = 2
            case kAudioDeviceTransportTypeThunderbolt, kAudioDeviceTransportTypePCI, kAudioDeviceTransportTypeAggregate: rank = 1
            default: continue
            }
            if best == nil || rank > best!.rank {
                best = (device, rank)
            }
        }
        return best?.id
    }

    private static func defaultInputDevice() -> AudioDeviceID? {
        var deviceID = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &deviceID)
        return status == noErr && deviceID != kAudioObjectUnknown ? deviceID : nil
    }

    private static func allDevices() -> [AudioDeviceID] {
        var size: UInt32 = 0
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr,
              size > 0 else { return [] }
        let count = Int(size) / MemoryLayout<AudioDeviceID>.size
        var devices = [AudioDeviceID](repeating: 0, count: count)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &devices) == noErr else {
            return []
        }
        return devices
    }

    private static func transportType(of deviceID: AudioDeviceID) -> UInt32 {
        var value: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyTransportType,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        return AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &value) == noErr ? value : 0
    }

    private static func isBluetooth(_ transport: UInt32) -> Bool {
        transport == kAudioDeviceTransportTypeBluetooth || transport == kAudioDeviceTransportTypeBluetoothLE
    }

    private static func isAlive(_ deviceID: AudioDeviceID) -> Bool {
        var alive: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsAlive,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        return AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &alive) == noErr && alive != 0
    }

    private static func hasInputChannels(_ deviceID: AudioDeviceID) -> Bool {
        var size: UInt32 = 0
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamConfiguration,
            mScope: kAudioObjectPropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        guard AudioObjectGetPropertyDataSize(deviceID, &addr, 0, nil, &size) == noErr,
              size >= UInt32(MemoryLayout<AudioBufferList>.size) else { return false }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { raw.deallocate() }
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, raw) == noErr else { return false }
        let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
        return list.contains { $0.mNumberChannels > 0 }
    }
}

/// Tracks one active SFSpeechRecognizer utterance alongside up to `maxFinalizing` in-flight
/// finalizing utterances so speaking utterance #2 never cancels utterance #1.
struct LiveSpeechPool<Token: AnyObject> {
    struct Entry {
        let id: UUID
        let token: Token
        var bestPartial = ""
    }

    let maxFinalizing: Int
    private(set) var active: Entry?
    private(set) var finalizing: [Entry] = []

    init(maxFinalizing: Int = 3) {
        self.maxFinalizing = maxFinalizing
    }

    @discardableResult
    mutating func activate(_ token: Token) -> Entry {
        let entry = Entry(id: UUID(), token: token)
        active = entry
        return entry
    }

    mutating func rotate(next nextToken: Token) -> (moved: Entry?, evicted: Entry?, next: Entry) {
        let moved = active
        var evicted: Entry?
        if let moved {
            if finalizing.count >= maxFinalizing {
                evicted = finalizing.removeFirst()
            }
            finalizing.append(moved)
        }
        let next = Entry(id: UUID(), token: nextToken)
        active = next
        return (moved, evicted, next)
    }

    @discardableResult
    mutating func recordPartial(_ text: String, for id: UUID) -> Bool {
        if active?.id == id {
            active?.bestPartial = text
            return true
        }
        if let index = finalizing.firstIndex(where: { $0.id == id }) {
            finalizing[index].bestPartial = text
        }
        return false
    }

    mutating func remove(_ id: UUID) -> (entry: Entry, wasActive: Bool)? {
        if let current = active, current.id == id {
            active = nil
            return (current, true)
        }
        if let index = finalizing.firstIndex(where: { $0.id == id }) {
            return (finalizing.remove(at: index), false)
        }
        return nil
    }

    mutating func clear() -> [Entry] {
        var all = finalizing
        if let active { all.append(active) }
        active = nil
        finalizing.removeAll()
        return all
    }
}

/// The clip stream is serial. Legacy recognition has a distinct request per
/// utterance. SpeechAnalyzer instead timestamps results on one audio timeline.
enum LiveUtterance: Hashable {
    case clip
    case legacy(ObjectIdentifier)
    case analyzer(UUID)
}

struct LiveSpeechTimeline {
    private struct Span {
        let id = LiveUtterance.analyzer(UUID())
        let start: CMTime
        var end: CMTime?
    }
    private var spans: [Span] = []

    mutating func begin(at time: CMTime) -> LiveUtterance {
        spans.removeAll { span in
            guard let end = span.end else { return false }
            return time.seconds - end.seconds > 15
        }
        let span = Span(start: time)
        spans.append(span)
        return span.id
    }

    mutating func end(at time: CMTime) {
        if !spans.isEmpty { spans[spans.count - 1].end = time }
    }

    /// A final can extend into the next phrase or start before the acoustic
    /// detector fired. Choose the utterance containing the most of its audio.
    func identity(for range: CMTimeRange) -> LiveUtterance? {
        var longest: TimeInterval = 0
        var match: LiveUtterance?
        for span in spans {
            let overlap = min(range.end.seconds, span.end?.seconds ?? .infinity) - max(range.start.seconds, span.start.seconds)
            if overlap > longest {
                match = span.id
                longest = overlap
            }
        }
        return match
    }
}

/// Tracks volatile SpeechAnalyzer hypotheses against final results so trailing silence
/// trimming on finalization never causes duplicate command emission.
struct LiveVolatileTracker {
    private struct Hypothesis {
        let text: String
        let range: CMTimeRange
    }

    private var partial: Hypothesis?
    private var finalizing: [Hypothesis] = []
    private var deliveredFallbacks: [CMTimeRange] = []
    private var discardedThrough: CMTime?

    private func discarded(_ range: CMTimeRange) -> Bool {
        guard let discardedThrough else { return false }
        return CMTimeCompare(range.start, discardedThrough) < 0
    }

    @discardableResult
    mutating func recordVolatile(_ value: String, range: CMTimeRange) -> Bool {
        guard !discarded(range), !deliveredFallbacks.contains(where: { $0.intersects(range) }) else { return false }
        let next = Hypothesis(text: value, range: range)
        if let idx = finalizing.firstIndex(where: { $0.range.intersects(range) }) {
            finalizing[idx] = next
        } else {
            partial = next
        }
        return true
    }

    /// Fence the just-ended phrase before the next partial can overwrite it
    /// while SpeechAnalyzer asynchronously finalizes the previous phrase.
    mutating func markBoundary(through endTime: CMTime) {
        guard let partial, CMTimeCompare(partial.range.end, endTime) <= 0 else { return }
        finalizing.append(partial)
        self.partial = nil
    }

    @discardableResult
    mutating func recordFinal(range: CMTimeRange) -> Bool {
        guard !discarded(range) else { return false }
        if let partial, partial.range.intersects(range) { self.partial = nil }
        finalizing.removeAll { $0.range.intersects(range) }
        let repeated = deliveredFallbacks.contains { $0.intersects(range) }
        // Final results advance on the analyzer timeline. A repeated phrase
        // in a later time range is an independent command.
        deliveredFallbacks.removeAll { CMTimeCompare($0.end, range.start) <= 0 }
        return !repeated
    }

    mutating func takeFallback(through endTime: CMTime) -> (text: String, range: CMTimeRange)? {
        markBoundary(through: endTime)
        guard let index = finalizing.firstIndex(where: { CMTimeCompare($0.range.end, endTime) <= 0 }) else { return nil }
        let fallback = finalizing.remove(at: index)
        deliveredFallbacks.append(fallback.range)
        return (fallback.text, fallback.range)
    }

    mutating func discard(through time: CMTime) {
        clear()
        discardedThrough = time
    }

    mutating func clear() {
        partial = nil
        finalizing.removeAll()
        deliveredFallbacks.removeAll()
        discardedThrough = nil
    }
}

private extension CMTimeRange {
    func intersects(_ other: CMTimeRange) -> Bool {
        CMTimeCompare(end, other.start) > 0 && CMTimeCompare(other.end, start) > 0
    }
}

@available(macOS 26, *)
private final class SpeechAnalyzerSession: @unchecked Sendable {
    private let analyzer: SpeechAnalyzer
    private let transcriber: SpeechTranscriber
    private let continuation: AsyncStream<AnalyzerInput>.Continuation
    private let format: AVAudioFormat
    private let converter: AVAudioConverter?
    private var samplesFed: Int64 = 0
    private var resultsTask: Task<Void, Never>?
    private let lock = NSLock()
    private var volatile = LiveVolatileTracker()
    private var timeline = LiveSpeechTimeline()
    private var active = true

    private init(
        analyzer: SpeechAnalyzer,
        transcriber: SpeechTranscriber,
        continuation: AsyncStream<AnalyzerInput>.Continuation,
        format: AVAudioFormat,
        converter: AVAudioConverter?
    ) {
        self.analyzer = analyzer
        self.transcriber = transcriber
        self.continuation = continuation
        self.format = format
        self.converter = converter
    }

    static func create(
        desiredLocale: Locale,
        inputFormat: AVAudioFormat,
        emit: @escaping (LiveSpeech.Event) -> Void
    ) async -> SpeechAnalyzerSession? {
        guard SpeechTranscriber.isAvailable else { return nil }
        let installed = await SpeechTranscriber.installedLocales
        let candidates = desiredLocale.identifier(.bcp47) == "en-US"
            ? [desiredLocale]
            : [desiredLocale, Locale(identifier: "en-US")]
        var chosen: Locale?
        for candidate in candidates {
            guard let supported = await SpeechTranscriber.supportedLocale(equivalentTo: candidate) else { continue }
            let isInstalled = installed.contains(supported) ||
                installed.contains { $0.identifier(.bcp47) == supported.identifier(.bcp47) }
            if isInstalled {
                chosen = supported
                break
            }
        }
        guard let supported = chosen else { return nil }

        let transcriber = SpeechTranscriber(
            locale: supported,
            transcriptionOptions: [],
            reportingOptions: [.volatileResults, .fastResults],
            attributeOptions: []
        )
        let preferredFormat = await SpeechAnalyzer.bestAvailableAudioFormat(
            compatibleWith: [transcriber],
            considering: inputFormat
        )
        let fallbackFormat = preferredFormat == nil
            ? await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber])
            : nil
        guard let targetFormat = preferredFormat ?? fallbackFormat else { return nil }

        let converter: AVAudioConverter?
        if inputFormat == targetFormat {
            converter = nil
        } else {
            guard let built = AVAudioConverter(from: inputFormat, to: targetFormat) else { return nil }
            converter = built
        }

        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        let analyzer = SpeechAnalyzer(
            modules: [transcriber],
            options: SpeechAnalyzer.Options(priority: .userInitiated, modelRetention: .whileInUse)
        )
        do {
            try await analyzer.prepareToAnalyze(in: targetFormat)
            try await analyzer.start(inputSequence: stream)
        } catch {
            continuation.finish()
            await analyzer.cancelAndFinishNow()
            return nil
        }

        let session = SpeechAnalyzerSession(
            analyzer: analyzer,
            transcriber: transcriber,
            continuation: continuation,
            format: targetFormat,
            converter: converter
        )
        session.startReadingResults(emit: emit)
        return session
    }

    /// Runs strictly on `LiveSpeech.audioQueue`.
    func feed(_ buffer: AVAudioPCMBuffer) {
        let output: AVAudioPCMBuffer
        if let converter {
            let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate)) + 128
            guard let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
            var supplied = false
            let status = converter.convert(to: converted, error: nil) { _, state in
                if supplied { state.pointee = .noDataNow; return nil }
                supplied = true
                state.pointee = .haveData
                return buffer
            }
            guard status != .error, converted.frameLength > 0 else { return }
            output = converted
        } else {
            output = buffer
        }
        samplesFed += Int64(output.frameLength)
        continuation.yield(AnalyzerInput(buffer: output))
    }

    var currentTime: CMTime {
        CMTime(value: samplesFed, timescale: CMTimeScale(max(1, Int32(format.sampleRate.rounded()))))
    }

    func begin() -> LiveUtterance {
        lock.withLock { timeline.begin(at: currentTime) }
    }

    func interrupt() {
        let boundary = currentTime
        lock.withLock {
            timeline = LiveSpeechTimeline()
            volatile.discard(through: boundary)
        }
        Task { try? await analyzer.finalize(through: boundary) }
    }

    func finalize(through endTime: CMTime, emit: @escaping (LiveSpeech.Event) -> Void) {
        lock.withLock {
            timeline.end(at: endTime)
            volatile.markBoundary(through: endTime)
        }
        Task { [weak self] in
            guard let self else { return }
            try? await self.analyzer.finalize(through: endTime)
            // Let the results AsyncSequence deliver any final result produced by finalize(through:).
            try? await Task.sleep(nanoseconds: 80_000_000)
            self.lock.withLock {
                guard self.active else { return }
                // A later finalize can finish first. Deliver every ready
                // phrase through this boundary, in timeline order.
                while let fallback = self.volatile.takeFallback(through: endTime) {
                    emit(.command(fallback.text, self.timeline.identity(for: fallback.range)))
                }
            }
        }
    }

    private func startReadingResults(emit: @escaping (LiveSpeech.Event) -> Void) {
        resultsTask = Task { [weak self] in
            guard let self else { return }
            do {
                for try await result in self.transcriber.results {
                    guard !Task.isCancelled else { break }
                    let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                    self.lock.withLock {
                        guard self.active, !text.isEmpty else { return }
                        if result.isFinal {
                            if self.volatile.recordFinal(range: result.range) {
                                emit(.command(text, self.timeline.identity(for: result.range)))
                            }
                        } else if self.volatile.recordVolatile(text, range: result.range) {
                            emit(.activity(self.timeline.identity(for: result.range)))
                        }
                    }
                }
            } catch {
                let stillActive = self.lock.withLock { self.active }
                if stillActive && !Task.isCancelled {
                    emit(.error("Speech unavailable"))
                }
            }
        }
    }

    func cancel() {
        lock.withLock {
            active = false
            volatile.clear()
        }
        continuation.finish()
        resultsTask?.cancel()
        resultsTask = nil
        let analyzer = self.analyzer
        Task { await analyzer.cancelAndFinishNow() }
    }
}

/// A single microphone tap survives across utterances. Audio DSP and resampling run off the main
/// thread on a dedicated serial queue; recognition either streams continuously via SpeechAnalyzer
/// (macOS 26+) or overlaps SFSpeechRecognizer tasks without cancelling in-flight utterances.
final class LiveSpeech: @unchecked Sendable {
    enum Event {
        case listening
        case began(LiveUtterance)
        case ended
        case activity(LiveUtterance?)
        case level(Float)
        case command(String, LiveUtterance?)
        case audio(Data, isFinal: Bool)
        case error(String)
    }

    private final class RecognitionSlot {
        let request: SFSpeechAudioBufferRecognitionRequest
        var identity: LiveUtterance { .legacy(ObjectIdentifier(request)) }
        var task: SFSpeechRecognitionTask?
        var timeout: DispatchWorkItem?
        init(request: SFSpeechAudioBufferRecognitionRequest) { self.request = request }
    }

    private enum AudioTarget {
        case none
        case clip(LiveClip)
        case legacySpeech(SFSpeechAudioBufferRecognitionRequest)
        case analyzer(AnyObject) // SpeechAnalyzerSession on macOS 26+
    }

    static let finalizeTimeout: TimeInterval = 2.5
    private static let levelInterval: TimeInterval = 0.05 // ~20 Hz waveform updates

    private let engine = AVAudioEngine()
    private let audioQueue = DispatchQueue(label: "dev.aux.slipstream.audio", qos: .userInteractive)

    // Owned exclusively by `audioQueue`.
    private var audioActive = false
    private var audioTarget: AudioTarget = .none
    private var endpoint = LiveEndpoint()
    private var lastLevelAt: TimeInterval = 0

    // Owned exclusively by `DispatchQueue.main`.
    private var activeVoice: LiveVoice?
    private var recognizer: SFSpeechRecognizer?
    private var pool = LiveSpeechPool<RecognitionSlot>(maxFinalizing: 3)
    private var setupTask: Task<Void, Never>?
    private var analyzerSession: AnyObject?
    private var engineRunning = false
    private var observerInstalled = false
    private var reconfiguring = false
    private var reconfigureWork: DispatchWorkItem?
    private var recoveryGuard = LiveConfigRecoveryGuard()
    private var cancelled = false
    private var emit: (Event) -> Void = { _ in }

    func start(_ voice: LiveVoice, _ emit: @escaping (Event) -> Void) {
        self.emit = emit
        self.activeVoice = voice
        let gen = recoveryGuard.advanceGeneration()

        let proceed = { [weak self] in
            guard let self, !self.cancelled, self.recoveryGuard.isCurrent(gen) else { return }
            self.applyPreferredInputWithSuppression()
            guard voice.mode == .system else {
                return self.startClipCapture(generation: gen)
            }
            if #available(macOS 26, *) {
                self.startSpeechAnalyzerOrFallback(voice, generation: gen)
            } else {
                self.startLegacySpeech(voice, generation: gen)
            }
        }

        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            proceed()
        case .denied, .restricted:
            emit(.error("Allow Microphone in System Settings › Privacy & Security › Microphone"))
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] approved in
                DispatchQueue.main.async {
                    guard let self, !self.cancelled, self.recoveryGuard.isCurrent(gen) else { return }
                    guard approved else {
                        return self.emit(.error("Allow Microphone in System Settings › Privacy & Security › Microphone"))
                    }
                    proceed()
                }
            }
        @unknown default:
            emit(.error("Microphone permission unavailable"))
        }
    }

    private func applyPreferredInputWithSuppression() {
        if LiveAudioDevice.applyPreferredInput(to: engine) {
            recoveryGuard.suppressConfigChanges(for: 0.6, at: ProcessInfo.processInfo.systemUptime)
        }
    }

    // A queued callback from before Escape must not execute after it.
    private let eventLock = NSLock()
    private var eventGeneration: UInt64 = 0

    private func emitMain(_ event: Event) {
        let generation = eventLock.withLock { eventGeneration }
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.cancelled,
                  self.eventLock.withLock({ self.eventGeneration == generation }) else { return }
            self.emit(event)
        }
    }

    /// Interrupt one utterance without releasing the audio tap, changing
    /// Voice settings or waiting for a new microphone handshake.
    func interrupt() {
        guard !cancelled, engineRunning else { return }
        let next: SFSpeechAudioBufferRecognitionRequest? = audioQueue.sync {
            endpoint = LiveEndpoint()
            var next: SFSpeechAudioBufferRecognitionRequest?
            switch audioTarget {
            case .clip(let clip): clip.discard()
            case .legacySpeech:
                let request = newRequest()
                audioTarget = .legacySpeech(request)
                next = request
            case .analyzer(let session):
                if #available(macOS 26, *) { (session as? SpeechAnalyzerSession)?.interrupt() }
            case .none: break
            }
            eventLock.withLock { eventGeneration &+= 1 }
            return next
        }
        guard let next else { return }
        for entry in pool.clear() {
            entry.token.timeout?.cancel()
            entry.token.task?.cancel()
        }
        startRecognitionTask(for: pool.activate(RecognitionSlot(request: next)))
    }

    private func newRequest() -> SFSpeechAudioBufferRecognitionRequest {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        return request
    }

    private func startClipCapture(generation gen: UInt64) {
        guard !cancelled, recoveryGuard.isCurrent(gen) else { return }
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { return emit(.error("No microphone")) }
        guard let clip = LiveClip(format) else { return emit(.error("Mic format unavailable")) }
        _ = startEngine(format: format, target: .clip(clip), generation: gen)
    }

    @available(macOS 26, *)
    private func startSpeechAnalyzerOrFallback(_ voice: LiveVoice, generation gen: UInt64) {
        guard !cancelled, recoveryGuard.isCurrent(gen) else { return }
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { return emit(.error("No microphone")) }
        let desiredLocale = voice.language.isEmpty || voice.language == "auto"
            ? Locale.current
            : Locale(identifier: voice.language)
        setupTask?.cancel()
        setupTask = Task { [weak self] in
            guard let self else { return }
            let session = await SpeechAnalyzerSession.create(
                desiredLocale: desiredLocale,
                inputFormat: format,
                emit: { [weak self] event in self?.emitMain(event) }
            )
            DispatchQueue.main.async { [weak self] in
                guard let self else {
                    session?.cancel()
                    return
                }
                guard !self.cancelled, self.recoveryGuard.isCurrent(gen) else {
                    session?.cancel()
                    return
                }
                guard let session else {
                    self.startLegacySpeech(voice, generation: gen)
                    return
                }
                self.analyzerSession = session
                if !self.startEngine(format: format, target: .analyzer(session), generation: gen) {
                    session.cancel()
                    self.analyzerSession = nil
                }
            }
        }
    }

    private func startLegacySpeech(_ voice: LiveVoice, generation gen: UInt64) {
        guard !cancelled, recoveryGuard.isCurrent(gen) else { return }
        let locale = voice.language
        let primary = locale.isEmpty || locale == "auto"
            ? SFSpeechRecognizer()
            : SFSpeechRecognizer(locale: Locale(identifier: locale))
        let chosen: SFSpeechRecognizer?
        if let primary, primary.supportsOnDeviceRecognition {
            chosen = primary
        } else if let fallback = SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
                  fallback.supportsOnDeviceRecognition {
            chosen = fallback
        } else {
            chosen = nil
        }
        guard let selected = chosen else {
            return emit(.error("No offline speech · Check Settings › Voice"))
        }
        recognizer = selected

        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized:
            listenLegacy(generation: gen)
        case .denied, .restricted:
            emit(.error("Allow Speech Recognition in System Settings › Privacy & Security › Speech Recognition"))
        case .notDetermined:
            SFSpeechRecognizer.requestAuthorization { [weak self] permission in
                DispatchQueue.main.async {
                    guard let self, !self.cancelled, self.recoveryGuard.isCurrent(gen) else { return }
                    guard permission == .authorized else {
                        return self.emit(.error("Allow Speech Recognition in System Settings › Privacy & Security › Speech Recognition"))
                    }
                    self.listenLegacy(generation: gen)
                }
            }
        @unknown default:
            emit(.error("Speech recognition permission unavailable"))
        }
    }

    private func listenLegacy(generation gen: UInt64) {
        guard !cancelled, recoveryGuard.isCurrent(gen) else { return }
        guard recognizer?.isAvailable != false else { return emit(.error("Speech unavailable")) }
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { return emit(.error("No microphone")) }
        let request = newRequest()
        let entry = pool.activate(RecognitionSlot(request: request))
        guard startEngine(format: format, target: .legacySpeech(request), generation: gen) else {
            _ = pool.clear()
            return
        }
        startRecognitionTask(for: entry)
    }

    @discardableResult
    private func startEngine(format: AVAudioFormat, target: AudioTarget, generation gen: UInt64) -> Bool {
        guard !cancelled, recoveryGuard.isCurrent(gen) else { return false }
        let node = engine.inputNode
        // Defensively clear any existing tap before installing a new one to prevent double-tap NSException.
        if engineRunning {
            engineRunning = false
            node.removeTap(onBus: 0)
            engine.stop()
        }
        audioQueue.sync {
            self.endpoint = LiveEndpoint()
            self.audioTarget = target
            self.audioActive = true
            self.lastLevelAt = 0
        }
        node.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            // Tap storage can be reused as soon as this callback returns; copy off main thread.
            guard let self, let copy = buffer.copy() as? AVAudioPCMBuffer else { return }
            self.audioQueue.async { self.processAudio(copy) }
        }
        do {
            try engine.start()
        } catch {
            node.removeTap(onBus: 0)
            audioQueue.async {
                self.audioActive = false
                self.audioTarget = .none
            }
            emit(.error("Mic unavailable"))
            return false
        }
        engineRunning = true
        if !observerInstalled {
            observerInstalled = true
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(inputChanged),
                name: .AVAudioEngineConfigurationChange,
                object: engine
            )
        }
        emit(.listening)
        return true
    }

    @objc private func inputChanged() {
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.cancelled, self.activeVoice != nil else { return }
            let now = ProcessInfo.processInfo.systemUptime
            guard self.recoveryGuard.shouldHandleConfigChange(at: now, engineRunning: self.engine.isRunning) else {
                return
            }
            self.reconfigureWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                self?.recoverAudioEngine(attempt: 0)
            }
            self.reconfigureWork = work
            // Debounce rapid CoreAudio device switches (e.g. Bluetooth / display audio handoff).
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
        }
    }

    private func recoverAudioEngine(attempt: Int) {
        guard !cancelled, let voice = activeVoice else { return }
        if reconfiguring && attempt == 0 { return }
        reconfiguring = true

        let gen = teardownActivePipeline(flushClip: attempt == 0)
        engine.reset()
        applyPreferredInputWithSuppression()

        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            if attempt < 2 {
                let retry = DispatchWorkItem { [weak self] in
                    guard let self, !self.cancelled, self.recoveryGuard.isCurrent(gen) else { return }
                    self.recoverAudioEngine(attempt: attempt + 1)
                }
                reconfigureWork = retry
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: retry)
                return
            }
            reconfiguring = false
            emit(.error("No microphone available"))
            return
        }

        reconfiguring = false
        guard voice.mode == .system else {
            startClipCapture(generation: gen)
            return
        }
        if #available(macOS 26, *) {
            startSpeechAnalyzerOrFallback(voice, generation: gen)
        } else if recognizer != nil {
            listenLegacy(generation: gen)
        } else {
            startLegacySpeech(voice, generation: gen)
        }
    }

    @discardableResult
    private func teardownActivePipeline(flushClip: Bool) -> UInt64 {
        let gen = recoveryGuard.advanceGeneration()
        if observerInstalled {
            observerInstalled = false
            NotificationCenter.default.removeObserver(self, name: .AVAudioEngineConfigurationChange, object: engine)
        }
        setupTask?.cancel()
        setupTask = nil
        if engineRunning {
            engineRunning = false
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        var flushed: LiveClip.Chunk?
        var wasSpeaking = false
        audioQueue.sync {
            wasSpeaking = self.endpoint.speaking
            if flushClip, case .clip(let clip) = self.audioTarget {
                flushed = clip.flushOnReset()
            }
            self.audioActive = false
            self.audioTarget = .none
            self.endpoint = LiveEndpoint()
            self.lastLevelAt = 0
        }
        if #available(macOS 26, *), let session = analyzerSession as? SpeechAnalyzerSession {
            session.cancel()
        }
        analyzerSession = nil
        for entry in pool.clear() {
            entry.token.timeout?.cancel()
            entry.token.task?.cancel()
            if !entry.bestPartial.isEmpty { emit(.command(entry.bestPartial, entry.token.identity)) }
        }
        if wasSpeaking {
            emit(.level(0))
            emit(.ended)
        }
        if let flushed {
            emit(.audio(flushed.data, isFinal: flushed.isFinal))
        }
        return gen
    }

    /// Runs exclusively on `audioQueue`.
    private func processAudio(_ buffer: AVAudioPCMBuffer) {
        guard audioActive, buffer.frameLength > 0 else { return }
        let frameCount = Int(buffer.frameLength)
        let sampleRate = buffer.format.sampleRate
        let (rms, zcr) = LiveEndpoint.analyze(buffer)
        let edge = endpoint.observe(rms: rms, duration: Double(frameCount) / sampleRate, zcr: zcr, sampleRate: sampleRate)

        let now = ProcessInfo.processInfo.systemUptime
        if edge == .ended {
            lastLevelAt = now
            emitMain(.level(0))
        } else if now - lastLevelAt >= Self.levelInterval {
            lastLevelAt = now
            emitMain(.level(LiveEndpoint.normalizedLevel(rms: rms)))
        }

        switch audioTarget {
        case .none:
            return
        case .clip(let clip):
            if edge == .began { emitMain(.began(.clip)) }
            if edge == .ended { emitMain(.ended) }
            do {
                if let chunk = try clip.appendChunk(buffer, edge: edge) {
                    emitMain(.audio(chunk.data, isFinal: chunk.isFinal))
                }
            } catch {
                // Format mismatch mid-stream: stop processing stale buffers and trigger one seamless recovery.
                audioActive = false
                DispatchQueue.main.async { [weak self] in self?.recoverAudioEngine(attempt: 0) }
            }
        case .legacySpeech(let request):
            request.append(buffer)
            switch edge {
            case .began:
                emitMain(.began(.legacy(ObjectIdentifier(request))))
            case .ended:
                let next = newRequest()
                audioTarget = .legacySpeech(next)
                request.endAudio()
                emitMain(.ended)
                DispatchQueue.main.async { [weak self] in
                    self?.rotateLegacyRecognition(ending: request, next: next)
                }
            case nil:
                break
            }
        case .analyzer(let rawSession):
            if #available(macOS 26, *), let session = rawSession as? SpeechAnalyzerSession {
                if edge == .began { emitMain(.began(session.begin())) }
                session.feed(buffer)
                if edge == .ended {
                    let endTime = session.currentTime
                    emitMain(.ended)
                    session.finalize(through: endTime, emit: { [weak self] event in self?.emitMain(event) })
                }
            }
        }
    }

    private func rotateLegacyRecognition(ending request: SFSpeechAudioBufferRecognitionRequest,
                                         next nextRequest: SFSpeechAudioBufferRecognitionRequest) {
        guard !cancelled else { return }
        if pool.active?.token.request === request {
            let outcome = pool.rotate(next: RecognitionSlot(request: nextRequest))
            if let evicted = outcome.evicted {
                evicted.token.timeout?.cancel()
                evicted.token.task?.cancel()
                if !evicted.bestPartial.isEmpty { emit(.command(evicted.bestPartial, evicted.token.identity)) }
            }
            if let moved = outcome.moved {
                scheduleFinalizeTimeout(for: moved)
            }
            startRecognitionTask(for: outcome.next)
        } else if pool.active == nil {
            let entry = pool.activate(RecognitionSlot(request: nextRequest))
            startRecognitionTask(for: entry)
        }
    }

    private func scheduleFinalizeTimeout(for entry: LiveSpeechPool<RecognitionSlot>.Entry) {
        let id = entry.id
        let item = DispatchWorkItem { [weak self] in
            guard let self, !self.cancelled, let removed = self.pool.remove(id) else { return }
            removed.entry.token.task?.cancel()
            if !removed.entry.bestPartial.isEmpty {
                self.emit(.command(removed.entry.bestPartial, removed.entry.token.identity))
            }
        }
        entry.token.timeout = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.finalizeTimeout, execute: item)
    }

    private func startRecognitionTask(for entry: LiveSpeechPool<RecognitionSlot>.Entry) {
        let id = entry.id
        let request = entry.token.request
        entry.token.task = recognizer?.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                self?.handleLegacyResult(id: id, result: result, error: error)
            }
        }
    }

    private func handleLegacyResult(id: UUID, result: SFSpeechRecognitionResult?, error: Error?) {
        guard !cancelled else { return }
        let isTracked = pool.active?.id == id || pool.finalizing.contains { $0.id == id }
        guard isTracked else { return }

        let text = result?.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if result?.isFinal == true {
            guard let removed = pool.remove(id) else { return }
            removed.entry.token.timeout?.cancel()
            let completed = text.isEmpty ? removed.entry.bestPartial : text
            if !completed.isEmpty { emit(.command(completed, removed.entry.token.identity)) }
            if removed.wasActive {
                replaceActiveLegacyRequest(replacing: removed.entry.token.request, resetEndpoint: true)
                if text.isEmpty { emit(.listening) }
            }
            return
        }

        if let error {
            guard let removed = pool.remove(id) else { return }
            removed.entry.token.timeout?.cancel()
            let fault = error as NSError
            if fault.domain == "kAFAssistantErrorDomain" && fault.code == 1110 {
                // Speech can report silence while finalizing a short request.
                if !removed.entry.bestPartial.isEmpty { emit(.command(removed.entry.bestPartial, removed.entry.token.identity)) }
                if removed.wasActive {
                    replaceActiveLegacyRequest(replacing: removed.entry.token.request, resetEndpoint: false)
                    if pool.finalizing.isEmpty { emit(.listening) }
                }
                return
            }
            if !removed.wasActive {
                if !removed.entry.bestPartial.isEmpty { emit(.command(removed.entry.bestPartial, removed.entry.token.identity)) }
                return
            }
            let dictation = (fault.domain == "kLSRErrorDomain" && fault.code == 201)
                || (fault.domain == "kAFAssistantErrorDomain" && fault.code == 1101)
            emit(.error(dictation ? "Check Keyboard › Dictation" : "Speech unavailable"))
            return
        }

        let isActive = pool.recordPartial(text, for: id)
        if isActive && !text.isEmpty {
            emit(.activity(pool.active?.token.identity))
        }
    }

    private func replaceActiveLegacyRequest(replacing oldRequest: SFSpeechAudioBufferRecognitionRequest,
                                            resetEndpoint: Bool) {
        var ended = false
        let next: SFSpeechAudioBufferRecognitionRequest? = audioQueue.sync {
            guard self.audioActive else { return nil }
            guard case .legacySpeech(let current) = self.audioTarget, current === oldRequest else {
                // audioQueue already rotated on .ended and queued rotateLegacyRecognition.
                return nil
            }
            let replacement = self.newRequest()
            self.audioTarget = .legacySpeech(replacement)
            if resetEndpoint {
                ended = self.endpoint.speaking
                self.endpoint = LiveEndpoint()
            }
            return replacement
        }
        guard let next else { return }
        // A recognizer can finalize before the acoustic endpoint. Balance
        // the onset here because the replacement starts with a quiet detector.
        if ended { emit(.ended) }
        let entry = pool.activate(RecognitionSlot(request: next))
        startRecognitionTask(for: entry)
    }

    func cancel() {
        cancelled = true
        recoveryGuard.advanceGeneration()
        activeVoice = nil
        reconfigureWork?.cancel()
        reconfigureWork = nil
        observerInstalled = false
        NotificationCenter.default.removeObserver(self)
        setupTask?.cancel()
        setupTask = nil
        if engineRunning {
            engineRunning = false
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        // Drain any in-flight audio buffer processing before tearing down sessions or tasks.
        audioQueue.sync {
            self.audioActive = false
            self.audioTarget = .none
        }
        if #available(macOS 26, *), let session = analyzerSession as? SpeechAnalyzerSession {
            session.cancel()
        }
        analyzerSession = nil
        for entry in pool.clear() {
            entry.token.timeout?.cancel()
            entry.token.task?.cancel()
        }
    }
}
