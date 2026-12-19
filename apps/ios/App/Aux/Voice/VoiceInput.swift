import AVFoundation
import Speech
import SwiftUI

/// Speech to text for the search panel and the agent's composer. Listens until the speaker
/// pauses, then hands over what they said.
@MainActor
@Observable
final class VoiceInput {
    enum State: Equatable {
        case idle, starting, listening
        case unavailable(String)
    }

    private(set) var state: State = .idle
    private(set) var transcript = ""
    /// Loudness from 0 to 1, for the waveform.
    private(set) var level: Float = 0

    var isActive: Bool { state == .starting || state == .listening }

    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private var request: SFSpeechRecognitionRequest?
    @ObservationIgnored private var recognition: SFSpeechRecognitionTask?
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var maxDurationTimer: Task<Void, Never>?
    @ObservationIgnored private var graceTimer: Task<Void, Never>?
    @ObservationIgnored private var finishing = false
    @ObservationIgnored private var endRecognitionInput: (() -> Void)?
    @ObservationIgnored private var onFinish: ((String) -> Void)?
    @ObservationIgnored private var recording = UUID()
    @ObservationIgnored private var hasAudioSession = false
    @ObservationIgnored private let observers = NotificationObserverBag()

    /// How long a pause ends the turn once something's been said (3 s leaves room to think; 1.4 s sent people's
    /// messages mid-thought), how long to wait for a first word, and the hard cap before Apple Speech's ~60 s limit.
    private static let pause: Duration = .seconds(3)
    private static let firstWord: Duration = .seconds(7)
    static let longest: Duration = .seconds(58)
    static let defaultFinalGrace: Duration = .milliseconds(450)

    var finalGrace: Duration = VoiceInput.defaultFinalGrace
    var maxDuration: Duration = VoiceInput.longest

    func toggle(onFinish: @escaping (String) -> Void) {
        if isActive { finish() } else { start(onFinish: onFinish) }
    }

    func start(vocabulary: [String] = [], taskHint: SFSpeechRecognitionTaskHint = .search, onFinish: @escaping (String) -> Void) {
        guard !isActive else { return }
        let recording = UUID()
        self.recording = recording
        self.onFinish = onFinish
        transcript = ""
        level = 0
        state = .starting
        Haptics.open()
        #if DEBUG
        if let words = ProcessInfo.processInfo.environment["AUX_VOICE_TEXT"]?.split(whereSeparator: \.isWhitespace), !words.isEmpty {
            simulate(words, recording: recording)
            return
        }
        #endif
        Task {
            let authorized = await Self.authorize()
            guard self.recording == recording else { return }
            guard authorized else {
                fail("Aux needs Microphone and Speech Recognition. Turn them on in Settings › Apps › Aux.")
                return
            }
            // Siri, Shortcuts and controls open Aux listening; the mic only opens once the app is in front.
            for _ in 0..<40 where UIApplication.shared.applicationState != .active {
                try? await Task.sleep(for: .milliseconds(50))
            }
            guard self.recording == recording, state == .starting else { return }
            guard let recognizer = SFSpeechRecognizer() ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
                  recognizer.isAvailable
            else {
                fail("Speech recognition isn't available right now. Check your connection and try again.")
                return
            }
            do {
                try begin(with: recognizer, vocabulary: vocabulary, taskHint: taskHint, recording: recording)
                state = .listening
                Haptics.tick()
                wait(Self.firstWord)
                scheduleMaxDuration(for: recording)
            } catch {
                fail("Couldn't start listening. \(error.localizedDescription)")
            }
        }
    }

    /// Stops listening, gives Apple Speech a brief window to deliver its final punctuated/vocabulary result,
    /// then hands over what was heard.
    func finish() {
        guard isActive else { return }
        if finishing {
            completeFinish()
            return
        }
        guard let endInput = endRecognitionInput else {
            completeFinish()
            return
        }
        finishing = true
        timer?.cancel()
        timer = nil
        maxDurationTimer?.cancel()
        maxDurationTimer = nil
        stopAudioCapture()
        endInput()
        let activeRecording = recording
        graceTimer?.cancel()
        graceTimer = Task { [weak self] in
            let grace = self?.finalGrace ?? Self.defaultFinalGrace
            try? await Task.sleep(for: grace)
            guard !Task.isCancelled, let self, self.recording == activeRecording else { return }
            self.completeFinish()
        }
    }

    private func completeFinish() {
        guard isActive else { return }
        let heard = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        let handler = onFinish
        stop()
        state = .idle
        if heard.isEmpty {
            Haptics.close()
        } else {
            Haptics.success()
            handler?(heard)
        }
    }

    /// Stops listening and drops what was heard.
    func cancel() {
        guard isActive else { return }
        stop()
        transcript = ""
        state = .idle
    }

    func dismissError() {
        if case .unavailable = state { state = .idle }
    }

    func handleAudioInterruption() {
        guard isActive else { return }
        finish()
    }

    func handleAudioRouteChange(_ reason: AVAudioSession.RouteChangeReason) {
        guard isActive else { return }
        switch reason {
        case .oldDeviceUnavailable, .categoryChange, .override, .noSuitableRouteForCategory:
            finish()
        default:
            break
        }
    }

    func handleAudioConfigurationChange() {
        guard isActive else { return }
        finish()
    }

    #if DEBUG
    func beginTestingSession(onEndInput: (() -> Void)? = nil, onFinish: @escaping (String) -> Void) {
        stop()
        let recording = UUID()
        self.recording = recording
        self.onFinish = onFinish
        self.endRecognitionInput = onEndInput
        transcript = ""
        level = 0
        state = .listening
        observeAudioSession(recording: recording, engine: nil)
        scheduleMaxDuration(for: recording)
    }

    func receiveRecognitionResult(text: String?, isFinal: Bool, failed: Bool = false) {
        heard(text, done: isFinal, failed: failed)
    }

    func setUnavailableForTesting(_ message: String) {
        fail(message)
    }

    private func simulate(_ words: [Substring], recording: UUID) {
        state = .listening
        wait(Self.firstWord)
        scheduleMaxDuration(for: recording)
        Task { [weak self] in
            for count in 1...words.count {
                try? await Task.sleep(for: .milliseconds(220))
                guard let self, self.recording == recording else { return }
                self.level = 0.6
                self.heard(words.prefix(count).joined(separator: " "), done: false, failed: false)
            }
            if self?.recording == recording { self?.level = 0 }
        }
    }
    #endif

    private func begin(with recognizer: SFSpeechRecognizer, vocabulary: [String], taskHint: SFSpeechRecognitionTaskHint, recording: UUID) throws {
        #if DEBUG
        if let path = ProcessInfo.processInfo.environment["AUX_VOICE_FILE"] {
            let url = path.hasPrefix("/") ? URL(fileURLWithPath: path) : URL.documentsDirectory.appending(path: path)
            let request = SFSpeechURLRecognitionRequest(url: url)
            Self.configure(request, vocabulary: vocabulary, taskHint: taskHint)
            self.request = request
            recognition = recognizer.recognitionTask(with: request, resultHandler: Self.results { [weak self] text, done, failed in
                guard self?.recording == recording else { return }
                self?.heard(text, done: done, failed: failed)
            })
            endRecognitionInput = { [weak self] in
                self?.recognition?.finish()
            }
            return
        }
        #endif
        #if targetEnvironment(simulator)
        // The simulator's audio server can time out opening the Mac's mic, which aborts the app.
        throw CocoaError(.featureUnsupported, userInfo: [NSLocalizedDescriptionKey: "The simulator has no microphone."])
        #else
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .measurement, options: [.duckOthers, .defaultToSpeaker, .allowBluetoothHFP])
        try session.setAllowHapticsAndSystemSoundsDuringRecording(true)
        try session.setActive(true, options: .notifyOthersOnDeactivation)
        hasAudioSession = true
        guard session.isInputAvailable else {
            throw CocoaError(.featureUnsupported, userInfo: [NSLocalizedDescriptionKey: "No microphone was found."])
        }

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw CocoaError(.featureUnsupported, userInfo: [NSLocalizedDescriptionKey: "No microphone was found."])
        }
        let request = SFSpeechAudioBufferRecognitionRequest()
        Self.configure(request, vocabulary: vocabulary, taskHint: taskHint)
        input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.tap(feeding: request) { [weak self] level in
            if self?.recording == recording { self?.level = level }
        })
        self.engine = engine
        engine.prepare()
        try engine.start()
        self.request = request
        observeAudioSession(recording: recording, engine: engine)
        recognition = recognizer.recognitionTask(with: request, resultHandler: Self.results { [weak self] text, done, failed in
            guard self?.recording == recording else { return }
            self?.heard(text, done: done, failed: failed)
        })
        endRecognitionInput = { [weak self] in
            (self?.request as? SFSpeechAudioBufferRecognitionRequest)?.endAudio()
            self?.recognition?.finish()
        }
        #endif
    }

    private func observeAudioSession(recording: UUID, engine: AVAudioEngine?) {
        observers.removeAll()
        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()

        observers.add(center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: nil) { [weak self] note in
            let rawType = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            Task { @MainActor [weak self] in
                guard let self, self.recording == recording, let rawType,
                      let type = AVAudioSession.InterruptionType(rawValue: rawType), type == .began else { return }
                self.handleAudioInterruption()
            }
        })

        observers.add(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: nil) { [weak self] note in
            let rawReason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            Task { @MainActor [weak self] in
                guard let self, self.recording == recording, let rawReason,
                      let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason) else { return }
                self.handleAudioRouteChange(reason)
            }
        })

        if let engine {
            observers.add(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, self.recording == recording else { return }
                    self.handleAudioConfigurationChange()
                }
            })
        }
    }

    static func configure(_ request: SFSpeechRecognitionRequest, vocabulary: [String], taskHint: SFSpeechRecognitionTaskHint) {
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        request.taskHint = taskHint
        request.contextualStrings = vocabulary
    }

    private func heard(_ text: String?, done: Bool, failed: Bool) {
        guard isActive else { return }
        if let text, !text.isEmpty, text != transcript {
            transcript = text
            if !finishing {
                wait(Self.pause)
            }
        }
        guard done else { return }
        if finishing {
            completeFinish()
        } else if failed, transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            fail("Couldn't understand that. Check your connection and try again.")
        } else {
            completeFinish()
        }
    }

    /// Ends the turn after `delay` unless more speech arrives first.
    private func wait(_ delay: Duration) {
        timer?.cancel()
        let activeRecording = recording
        timer = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self, self.recording == activeRecording else { return }
            self.finish()
        }
    }

    /// Ends the turn cleanly before Apple Speech's ~60 s hard cutoff so partial text is finalized rather than lost to an error.
    private func scheduleMaxDuration(for recording: UUID) {
        maxDurationTimer?.cancel()
        let limit = maxDuration
        maxDurationTimer = Task { [weak self] in
            try? await Task.sleep(for: limit)
            guard !Task.isCancelled, let self, self.recording == recording else { return }
            self.finish()
        }
    }

    private func stopAudioCapture() {
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        engine = nil
        level = 0
    }

    private func stop() {
        recording = UUID()
        onFinish = nil
        finishing = false
        endRecognitionInput = nil
        timer?.cancel()
        timer = nil
        maxDurationTimer?.cancel()
        maxDurationTimer = nil
        graceTimer?.cancel()
        graceTimer = nil
        observers.removeAll()
        stopAudioCapture()
        (request as? SFSpeechAudioBufferRecognitionRequest)?.endAudio()
        recognition?.cancel()
        recognition = nil
        request = nil
        if hasAudioSession {
            hasAudioSession = false
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private func fail(_ message: String) {
        stop()
        state = .unavailable(message)
        Haptics.error()
    }

    // The audio tap and recognizer call back on their own threads, so these closures are built
    // outside the main actor and hop back to it.

    private nonisolated static func authorize() async -> Bool {
        let speech = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0 == .authorized) }
        }
        guard speech else { return false }
        #if DEBUG
        if ProcessInfo.processInfo.environment["AUX_VOICE_FILE"] != nil { return true }
        #endif
        return await AVAudioApplication.requestRecordPermission()
    }

    private nonisolated static func tap(feeding request: SFSpeechAudioBufferRecognitionRequest, level: @escaping @MainActor (Float) -> Void) -> AVAudioNodeTapBlock {
        nonisolated(unsafe) let request = request
        var last = Date.distantPast
        return { buffer, _ in
            request.append(buffer)
            let now = Date()
            guard now.timeIntervalSince(last) > 0.05, let samples = buffer.floatChannelData?[0] else { return }
            last = now
            let count = Int(buffer.frameLength)
            guard count > 0 else { return }
            var sum: Float = 0
            for index in 0..<count { sum += samples[index] * samples[index] }
            let decibels = 20 * log10(max(sqrt(sum / Float(count)), 0.000_01))
            let value = max(0, min(1, (decibels + 50) / 40))
            Task { @MainActor in level(value) }
        }
    }

    private nonisolated static func results(_ deliver: @escaping @MainActor (String?, Bool, Bool) -> Void) -> (SFSpeechRecognitionResult?, Error?) -> Void {
        { result, error in
            let text = result?.bestTranscription.formattedString
            let done = result?.isFinal == true || error != nil
            let failed = error != nil
            Task { @MainActor in deliver(text, done, failed) }
        }
    }
}

private final class NotificationObserverBag: @unchecked Sendable {
    private var tokens: [NSObjectProtocol] = []

    func add(_ token: NSObjectProtocol) {
        tokens.append(token)
    }

    func removeAll() {
        let current = tokens
        tokens.removeAll()
        for token in current {
            NotificationCenter.default.removeObserver(token)
        }
    }

    deinit {
        for token in tokens {
            NotificationCenter.default.removeObserver(token)
        }
    }
}

/// The mic button: a microphone at rest, live bars while listening.
struct VoiceButton: View {
    let voice: VoiceInput
    var size: CGFloat = 34
    var minimumHitSize: CGFloat = 0
    var action: () -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            ZStack {
                if voice.isActive {
                    VoiceBars(level: voice.level, color: palette.onAccent)
                        .frame(width: size * 0.5, height: size * 0.42)
                        .frame(width: size, height: size)
                        .background(palette.accentColor, in: .circle)
                        .motionTransition(.scale(scale: 0.6).combined(with: .opacity))
                } else {
                    Image(systemName: "mic.fill")
                        .font(.system(size: size * 0.44, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: size, height: size)
                        // The agent orb's plain disc, so the two sit side by side as a pair.
                        .background(palette.ink.opacity(palette.isDark ? 0.12 : 0.08), in: .circle)
                        .motionTransition(.scale(scale: 0.6).combined(with: .opacity))
                }
            }
            .frame(minWidth: minimumHitSize, minHeight: minimumHitSize)
            .contentShape(.circle)
        }
        .buttonStyle(.pressable)
        .pointerHighlight(in: .circle)
        .animation(Motion.bouncy, value: voice.isActive)
        .accessibilityLabel(voice.isActive ? "Stop listening" : "Speak")
    }
}

/// Four bars that follow the speaker's voice.
struct VoiceBars: View {
    var level: Float
    var color: Color
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        // Thirty steps a second keeps up with the mic level; ProMotion's 120 only costs more.
        // Under Reduce Motion the idle wobble stops and the bars follow the voice level alone.
        TimelineView(.animation(minimumInterval: 1 / 30, paused: scenePhase != .active || reduceMotion)) { context in
            let time = context.date.timeIntervalSinceReferenceDate
            HStack(alignment: .center, spacing: 2.5) {
                ForEach(0..<4, id: \.self) { index in
                    let wobble = (sin((reduceMotion ? 0 : time * 7) + Double(index) * 1.3) + 1) / 2
                    let height = 0.22 + 0.78 * min(1, Double(level) * (0.55 + 0.45 * wobble) + 0.12 * wobble)
                    Capsule()
                        .fill(color)
                        .frame(maxHeight: .infinity)
                        .scaleEffect(y: height)
                }
            }
        }
        .animation(.easeOut(duration: 0.12), value: level)
    }
}
