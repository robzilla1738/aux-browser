import AVFoundation
import CoreGraphics
import CoreMedia
import Foundation
import Testing
@testable import AuxComputerUse

@Test func liveDisplayHasNoCommandEntryField() throws {
    for state in ["ready", "working", "done", "error"] {
        let line: JSON = ["command": "live", "state": state, "text": "Hello, κόσμε"]
        let status = try #require(LiveStatus(line))
        #expect(status.state.rawValue == state)
        #expect(status.text == "Hello, κόσμε")
        for key in ["event", "submit", "microphone", "bundleId", "pid"] {
            var extra = line
            extra[key] = true
            #expect(LiveStatus(extra) == nil)
        }
    }
    #expect(LiveStatus(["command": "live", "state": "ready", "text": ""]) != nil)
    #expect(LiveStatus(["command": "live", "state": "working"]) == nil)
    #expect(LiveStatus(["command": "live", "state": "submit", "text": "stop"]) == nil)
    #expect(LiveStatus(["command": "live", "state": "ready", "text": 42]) == nil)
    #expect(LiveStatus(["command": "invoke", "state": "ready", "text": "stop"]) == nil)
}

@Test func liveDoubleEscapeUsesOnlyDistinctPressesCloseTogether() {
    var escape = LiveEscape()
    func press(at time: TimeInterval) -> Bool { escape.isStop(at: time) }
    #expect(!press(at: 0))
    #expect(!press(at: 0))
    #expect(!press(at: 1))
    #expect(!press(at: 1.501))
    #expect(press(at: 1.75))
}

@Test func liveEndpointWaitsForQuietAudioEvenIfTranscriptionStalls() {
    var endpoint = LiveEndpoint()
    func listen(_ rms: Float, for seconds: TimeInterval) -> LiveEndpoint.Change? {
        endpoint.observe(rms: rms, duration: seconds)
    }

    #expect(listen(0, for: 12) == nil)
    #expect(listen(0.04, for: 0.02) == nil)
    #expect(listen(0, for: 0.3) == nil)
    #expect(listen(0.04, for: 0.1) == .began)
    #expect(listen(0.04, for: 2) == nil)
    #expect(listen(0.0001, for: 0.55) == nil)
    #expect(listen(0.04, for: 0.2) == nil)
    #expect(listen(0.0001, for: 0.65) == nil)
    #expect(listen(0.0001, for: 0.1) == .ended)
    #expect(listen(0.0001, for: 5) == nil)
}

@Test func liveEndpointImmediatelyRearmsForCorrections() {
    var endpoint = LiveEndpoint()
    var edges: [LiveEndpoint.Change] = []
    for _ in 0..<3 {
        for rms: Float in [0.01, 0.01, 0.01, 0.0001, 0.0001, 0, 0, 0, 0, 0] {
            if let edge = endpoint.observe(rms: rms, duration: 0.1) { edges.append(edge) }
        }
    }
    #expect(edges == [.began, .ended, .began, .ended, .began, .ended])
}

@Test func liveInterruptAppliesOnceToPendingWorkAndLeavesIdleContextAlone() {
    var work = LiveWork()
    func interrupt() -> Bool { work.interrupt() }
    #expect(!interrupt())
    work.submitted()
    work.receive(.done)
    #expect(interrupt())
    #expect(!interrupt())
    work.submitted()
    work.receive(.working)
    work.receive(.done)
    #expect(!interrupt())
    work.submitted()
    work.receive(.ready)
    #expect(!interrupt())
}

@Test func liveStyleUsesWholeSpokenCommandsAndOnlyKnownSwatches() {
    var style = LiveStyle()
    let blue = style.apply("Change the Slipstream background color to blue.")
    #expect(blue && style.paper == .blue)
    let text = style.apply("Make the overlay text purple")
    #expect(text && style.ink == .purple)
    let fast = style.apply("Speed up the mouse!")
    #expect(fast && style.motion == .instant)
    for unrelated in ["make it blue", "set the text to purple then save", "type change the overlay text to teal"] {
        let handled = style.apply(unrelated)
        #expect(!handled)
    }
}

@Test func liveTakeoverIgnoresAuxAndJitterAndYieldsOnlyOncePerRequest() {
    var takeover = LiveTakeover()
    takeover.arm(at: .zero)
    func moved(_ x: CGFloat, physical: Bool = true) -> Bool {
        takeover.moved(to: CGPoint(x: x, y: 0), physical: physical)
    }
    #expect(!moved(40, physical: false))
    #expect(!moved(2))
    #expect(moved(6))
    #expect(!moved(20))
}

@Test func instantLiveCursorAndExactAppLookup() {
    #expect(LiveStyle().motion == .instant)
    let url = URL(fileURLWithPath: "/Applications/Météo.app")
    let match = { (name: String) in LiveApplications.matches(name, url: url, localizedName: "Weather", bundleId: "com.example.weather") }
    #expect(match("weather"))
    #expect(match(" Météo.app "))
    #expect(match("com.example.weather"))
    #expect(!match("Weath"))
    #expect(!match("Weather and exit"))
    #expect(!match("/Applications/Météo.app"))
    #expect(!match(""))
}

@Test func slipstreamRequiresAnOnScreenWindowFromTheExactProcess() {
    var entry: JSON = [kCGWindowOwnerPID as String: NSNumber(value: 42), kCGWindowLayer as String: 0,
                       kCGWindowIsOnscreen as String: true,
                       kCGWindowBounds as String: CGRect(x: 10, y: 20, width: 320, height: 400).dictionaryRepresentation]
    #expect(LiveApplications.visible(entry, pid: 42))
    #expect(!LiveApplications.visible(entry, pid: 43))
    entry[kCGWindowLayer as String] = 25
    #expect(!LiveApplications.visible(entry, pid: 42))
    entry[kCGWindowLayer as String] = 0
    entry[kCGWindowIsOnscreen as String] = false
    #expect(!LiveApplications.visible(entry, pid: 42))
    entry[kCGWindowIsOnscreen as String] = nil
    #expect(!LiveApplications.visible(entry, pid: 42))
}

@Test func liveEndpointRejectsHighZcrClacksWithoutRaisingNoiseFloor() {
    let impulse: [Float] = (0..<64).map { $0 % 2 == 0 ? 0.5 : -0.5 }
    let impulseZcr = impulse.withUnsafeBufferPointer {
        LiveEndpoint.zeroCrossingRate($0.baseAddress!, count: $0.count)
    }
    #expect(impulseZcr > 0.9)

    let speech: [Float] = (0..<480).map { sin(Float($0) * 2 * .pi * 250 / 48_000) * 0.2 }
    let speechZcr = speech.withUnsafeBufferPointer {
        LiveEndpoint.zeroCrossingRate($0.baseAddress!, count: $0.count)
    }
    #expect(speechZcr < 0.05)

    let silence = [Float](repeating: 0, count: 64)
    let silenceZcr = silence.withUnsafeBufferPointer {
        LiveEndpoint.zeroCrossingRate($0.baseAddress!, count: $0.count)
    }
    #expect(silenceZcr == 0)

    var endpoint = LiveEndpoint()
    // Repeated loud keyboard clacks (high ZCR) never start speech or inflate the noise floor.
    for _ in 0..<6 {
        #expect(endpoint.observe(rms: 0.12, duration: 0.04, zcr: 0.65) == nil)
    }
    #expect(!endpoint.speaking)
    // Quiet speech right after keystrokes still opens cleanly after 0.08s onset sustain.
    #expect(endpoint.observe(rms: 0.015, duration: 0.06, zcr: 0.10) == nil)
    #expect(endpoint.observe(rms: 0.015, duration: 0.03, zcr: 0.10) == .began)
    #expect(endpoint.speaking)
}

@Test func liveEndpointUsesAdaptiveFastSilenceForShortVsLongUtterances() {
    var shortCmd = LiveEndpoint()
    // Short command (<1.5s voiced) holds past 0.40s and ends at 0.48s quiet.
    #expect(shortCmd.observe(rms: 0.03, duration: 0.08) == .began)
    #expect(shortCmd.observe(rms: 0.03, duration: 0.72) == nil)
    #expect(shortCmd.observe(rms: 0.0001, duration: 0.40) == nil)
    #expect(shortCmd.observe(rms: 0.0001, duration: 0.08) == .ended)

    var longCmd = LiveEndpoint()
    // Longer utterance (>=1.5s voiced) holds past 0.60s and ends at 0.72s quiet.
    #expect(longCmd.observe(rms: 0.03, duration: 0.08) == .began)
    #expect(longCmd.observe(rms: 0.03, duration: 1.60) == nil)
    #expect(longCmd.observe(rms: 0.0001, duration: 0.60) == nil)
    #expect(longCmd.observe(rms: 0.0001, duration: 0.12) == .ended)

    // Custom timings via init work deterministically.
    var custom = LiveEndpoint(onset: 0.05, shortSilence: 0.20, longSilence: 0.50, longSpeechThreshold: 1.0, maxZcrHz: 8_400)
    #expect(custom.observe(rms: 0.03, duration: 0.05, zcr: 0.36, sampleRate: 48_000) == nil)
    #expect(custom.observe(rms: 0.03, duration: 0.05, zcr: 0.20, sampleRate: 48_000) == .began)
    #expect(custom.observe(rms: 0.0001, duration: 0.20) == .ended)
}

@Test func liveEndpointNormalizesZcrBySampleRateSoAirPodsFricativesPass() {
    // 16 kHz AirPods wideband HFP: a 5 kHz /s/ fricative has raw ZCR = 0.625 (5,000 Hz < 7,500 Hz).
    var wideband = LiveEndpoint()
    #expect(wideband.observe(rms: 0.02, duration: 0.08, zcr: 0.625, sampleRate: 16_000) == .began)
    #expect(wideband.speaking)

    // 8 kHz AirPods narrowband HFP: Nyquist is 4 kHz, so even raw ZCR = 0.85 (3,400 Hz) must pass.
    var narrowband = LiveEndpoint()
    #expect(narrowband.observe(rms: 0.02, duration: 0.08, zcr: 0.85, sampleRate: 8_000) == .began)
    #expect(narrowband.speaking)

    // 48 kHz built-in mic: raw ZCR = 0.65 (15,600 Hz) is a sharp keyboard clack and must reject.
    var desktop = LiveEndpoint()
    #expect(desktop.observe(rms: 0.10, duration: 0.08, zcr: 0.65, sampleRate: 48_000) == nil)
    #expect(!desktop.speaking)
}

@Test func liveEndpointSurvivesBriefOnsetDipAndAdaptsToSteadyRoomNoise() {
    // 1-frame consonant dip (20ms < 40ms hangover) during onset must not zero accumulated onset time.
    var onset = LiveEndpoint()
    #expect(onset.observe(rms: 0.02, duration: 0.04) == nil)
    #expect(onset.observe(rms: 0.0002, duration: 0.02) == nil)
    #expect(onset.observe(rms: 0.02, duration: 0.04) == .began)

    // Steady HVAC/fan noise rising above 0.002 adapts floor upward via minimum-statistics so speaking unlocks.
    var hvac = LiveEndpoint()
    var sawBegan = false
    var sawEnded = false
    for _ in 0..<80 {
        switch hvac.observe(rms: 0.008, duration: 0.1, zcr: 0.12) {
        case .began: sawBegan = true
        case .ended: sawEnded = true
        case nil: break
        }
    }
    #expect(sawBegan)
    #expect(sawEnded)
    #expect(!hvac.speaking)
    // Real speech above the new HVAC baseline still triggers cleanly.
    #expect(hvac.observe(rms: 0.04, duration: 0.08, zcr: 0.08) == .began)
}

@Test func liveEndpointAnalyzeHandlesMultiChannelAndDcBias() throws {
    let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
    let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 480))
    buffer.frameLength = 480
    // Channel 0 is dead silent with a DC bias; channel 1 has a 400 Hz speech-band sine wave + DC offset.
    let ch0 = buffer.floatChannelData![0]
    let ch1 = buffer.floatChannelData![1]
    for i in 0..<480 {
        ch0[i] = 0.05 // pure DC bias -> AC RMS must be ~0
        ch1[i] = 0.15 + sin(Float(i) * 2 * .pi * 400 / 48_000) * 0.08
    }
    let stats = LiveEndpoint.analyze(buffer)
    #expect(stats.rms > 0.05 && stats.rms < 0.07) // 0.08 / sqrt(2) ~= 0.0566
    #expect(stats.zcr > 0.01 && stats.zcr < 0.03) // ~400 Hz at 48 kHz -> ~0.0167
    #expect(LiveEndpoint.normalizedLevel(rms: 0) == 0)
    #expect(LiveEndpoint.normalizedLevel(rms: stats.rms) > 0.5)
}

@Test func liveFormattingRendersInlineStylesStripsCitationsAndMeasuresHeight() {
    let raw = "<citation refs=\"1\">Use **Spaces** or `aux login`.\n\n- First item\n- Second item with **bold** and `code`</citation>"
    let attr = LiveFormatting.attributed(raw, color: .labelColor, codeBackground: .systemGray)
    let plain = attr.string
    #expect(!plain.contains("<citation"))
    #expect(!plain.contains("**"))
    #expect(!plain.contains("`"))
    #expect(plain.contains("Use Spaces or aux login."))
    #expect(plain.contains("•\tFirst item"))
    #expect(plain.contains("•\tSecond item with bold and code"))

    // Verify exact layout height grows cleanly for narrow vs wide containers and never returns zero.
    let wideHeight = LiveFormatting.measureHeight(of: attr, width: 364)
    let narrowHeight = LiveFormatting.measureHeight(of: attr, width: 140)
    #expect(wideHeight > 30)
    #expect(narrowHeight > wideHeight)

    // Unclosed markdown delimiters stay literal instead of dropping characters.
    let literal = LiveFormatting.attributed("2 * 3 = 6 and `unclosed", color: .labelColor, codeBackground: .systemGray)
    #expect(literal.string == "2 * 3 = 6 and `unclosed")

    // UTF-16 truncation keeps surrogate pairs intact and respects JS string.length limits.
    let emoji = String(repeating: "🚀", count: 10) // 20 UTF-16 code units
    let truncated = LiveFormatting.truncateUtf16(emoji, maxUnits: 5)
    #expect(truncated == "🚀🚀")
    #expect(truncated.utf16.count <= 5)
}

@Test func liveStyleUsesAdaptiveSemanticErrorColorOnGlass() {
    let glass = LiveStyle()
    #expect(glass.errorTextColor == .systemRed)
    var pearl = LiveStyle()
    pearl.paper = .pearl
    #expect(pearl.errorTextColor != .systemRed)
}

@Test func liveConfigRecoveryGuardRejectsStaleGenerationsAndSelfTriggeredDeviceLoops() {
    var guardState = LiveConfigRecoveryGuard()
    let first = guardState.advanceGeneration()
    #expect(guardState.isCurrent(first))

    // Advancing generation on recovery/teardown invalidates any in-flight async setup callback.
    let second = guardState.advanceGeneration()
    #expect(!guardState.isCurrent(first))
    #expect(guardState.isCurrent(second))

    // Self-triggered device switch suppresses delayed notifications while engine is running...
    guardState.suppressConfigChanges(for: 0.6, at: 10.0)
    #expect(!guardState.shouldHandleConfigChange(at: 10.15, engineRunning: true))
    #expect(!guardState.shouldHandleConfigChange(at: 10.59, engineRunning: true))
    // ...but still recovers immediately if a real hardware disconnect stops the engine...
    #expect(guardState.shouldHandleConfigChange(at: 10.15, engineRunning: false))
    // ...and handles normal notifications again once the suppression window elapses.
    #expect(guardState.shouldHandleConfigChange(at: 10.60, engineRunning: true))
}

@Test func liveClipRollsOverAtFourteenSecondsKeepingBase64WellUnderOneMiB() throws {
    let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
    let clip = try #require(LiveClip(format))
    let audio = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 320))
    audio.frameLength = 320 // 20 ms = 640 bytes at 16 kHz mono Int16
    audio.floatChannelData![0].update(repeating: 0.2, count: 320)

    // Fill ring pre-roll beyond 9,600 bytes while idle.
    for _ in 0..<40 {
        #expect(try clip.append(audio, edge: nil) == nil)
    }

    var flushed: [Data] = []
    if let chunk = try clip.append(audio, edge: .began) { flushed.append(chunk) }
    // 750 * 20 ms = 15 seconds of continuous speech must roll over at <= 448,000 bytes.
    for _ in 0..<750 {
        if let chunk = try clip.append(audio, edge: nil) { flushed.append(chunk) }
    }
    #expect(flushed.count == 1)
    let first = try #require(flushed.first)
    #expect(first.count <= LiveClip.defaultMaxBytes)
    #expect(first.count >= LiveClip.defaultMaxBytes - 640)
    #expect(first.base64EncodedString().utf8.count < 650_000)

    // Ending speech flushes only the remaining tail after rollover.
    let tail = try #require(try clip.append(audio, edge: .ended))
    #expect(tail.count > 0 && tail.count < 100_000)
}

@Test func liveVoiceRequestsDeliverConcurrentUtterancesInSpokenOrderWithTargets() throws {
    var queue = LiveVoiceRequests()
    _ = queue.start()

    let id1 = queue.request(target: ["bundleId": "com.apple.Notes", "pid": 101])
    let id2 = queue.request(target: ["bundleId": "com.apple.Safari", "pid": 202])
    let id3 = queue.request(target: ["bundleId": "dev.aux.browser", "pid": 303])
    queue.updateTarget(["bundleId": "com.apple.Notes", "pid": 101, "windowId": 41], for: id1)

    func transcript(_ id: UUID, _ text: String) throws -> LiveTranscript {
        try #require(LiveTranscript(["command": "liveTranscript", "id": id.uuidString, "text": text, "failed": false]))
    }

    // Utterance #2 finishes before #1: accepted and buffered until #1 completes.
    let second = queue.receive(try transcript(id2, "scroll down"))
    #expect(second.accepted)
    #expect(second.ready.isEmpty)
    // Duplicate reply for #2 is rejected.
    #expect(!queue.receive(try transcript(id2, "duplicate")).accepted)

    // Utterance #1 finishes: drains #1 then #2 in exact spoken order with preserved targets.
    let first = queue.receive(try transcript(id1, "bold this"))
    #expect(first.accepted)
    #expect(first.ready.count == 2)
    #expect(first.ready[0].reply.text == "bold this")
    #expect(first.ready[0].target["windowId"] as? Int == 41)
    #expect(first.ready[1].reply.text == "scroll down")
    #expect(first.ready[1].target["bundleId"] as? String == "com.apple.Safari")

    // Utterance #3 remains pending and delivers cleanly.
    #expect(queue.hasPending)
    let third = queue.receive(try transcript(id3, "open settings"))
    #expect(third.accepted && third.ready.count == 1)
    #expect(third.ready[0].reply.text == "open settings")
    #expect(!queue.hasPending)

    // Explicit interrupt clears all pending utterances.
    let abandoned = queue.request(target: [:])
    queue.interrupt()
    #expect(!queue.hasPending)
    #expect(!queue.receive(try transcript(abandoned, "stale")).accepted)
}

@Test func liveTasksAndLiveDodgeValidateStrictProtocolShapes() throws {
    let validTasks: JSON = [
        "command": "liveTasks",
        "tasks": [
            ["id": "t1", "label": "Summarize page", "state": "working", "text": "Reading…"],
            ["id": "t2", "label": "Watch Submit", "state": "watching", "text": "Waiting for button"],
            ["id": "t3", "label": "Open Notes", "state": "done", "text": "Switched to Notes"],
            ["id": "t4", "label": "Export CSV", "state": "error", "text": "Permission denied"],
        ],
    ]
    let parsed = try #require(LiveTasks(validTasks))
    #expect(parsed.tasks.count == 4)
    #expect(parsed.activeCount == 2)
    #expect(parsed.hasWorking)
    #expect(parsed.showsStack)

    // Empty and single-task lists parse validly and keep the multi-task stack collapsed.
    let empty = try #require(LiveTasks(["command": "liveTasks", "tasks": []]))
    #expect(!empty.showsStack && empty.activeCount == 0)
    let single = try #require(LiveTasks([
        "command": "liveTasks",
        "tasks": [["id": "t1", "label": "Only task", "state": "working", "text": ""]],
    ]))
    #expect(!single.showsStack && single.activeCount == 1)

    // Cap of 16 passes; 17 fails.
    let sixteen = (0..<16).map { ["id": "t\($0)", "label": "Task", "state": "working", "text": ""] as JSON }
    #expect(LiveTasks(["command": "liveTasks", "tasks": sixteen]) != nil)
    let seventeen = (0..<17).map { ["id": "t\($0)", "label": "Task", "state": "working", "text": ""] as JSON }
    #expect(LiveTasks(["command": "liveTasks", "tasks": seventeen]) == nil)

    // Strict key, type, enum, and length checks.
    #expect(LiveTasks(["command": "liveTasks", "tasks": [], "extra": true]) == nil)
    #expect(LiveTasks(["command": "liveTasks", "tasks": "nope"]) == nil)
    #expect(LiveTasks(["command": "liveTasks", "tasks": [["id": "", "label": "x", "state": "working", "text": ""]]]) == nil)
    #expect(LiveTasks(["command": "liveTasks", "tasks": [["id": String(repeating: "a", count: 65), "label": "x", "state": "working", "text": ""]]]) == nil)
    #expect(LiveTasks(["command": "liveTasks", "tasks": [["id": "t1", "label": String(repeating: "a", count: 161), "state": "working", "text": ""]]]) == nil)
    #expect(LiveTasks(["command": "liveTasks", "tasks": [["id": "t1", "label": "x", "state": "working", "text": String(repeating: "a", count: 4097)]]]) == nil)
    #expect(LiveTasks(["command": "liveTasks", "tasks": [["id": "t1", "label": "x", "state": "paused", "text": ""]]]) == nil)
    #expect(LiveTasks(["command": "liveTasks", "tasks": [["id": "t1", "label": "x", "state": "working", "text": "", "extra": 1]]]) == nil)

    // LiveDodge accepts only real booleans (rejects 1/0/"true" even via JSONSerialization).
    let dodgeOn = try #require(LiveDodge(["command": "liveDodge", "hide": true]))
    let dodgeOff = try #require(LiveDodge(["command": "liveDodge", "hide": false]))
    #expect(dodgeOn.hide)
    #expect(!dodgeOff.hide)
    #expect(LiveDodge(["command": "liveDodge", "hide": 1]) == nil)
    #expect(LiveDodge(["command": "liveDodge", "hide": 0]) == nil)
    #expect(LiveDodge(["command": "liveDodge", "hide": "true"]) == nil)
    #expect(LiveDodge(["command": "liveDodge", "hide": true, "extra": false]) == nil)

    let jsonTrue = try #require(try JSONSerialization.jsonObject(with: Data(#"{"command":"liveDodge","hide":true}"#.utf8)) as? JSON)
    let jsonOne = try #require(try JSONSerialization.jsonObject(with: Data(#"{"command":"liveDodge","hide":1}"#.utf8)) as? JSON)
    #expect(LiveDodge(jsonTrue)?.hide == true)
    #expect(LiveDodge(jsonOne) == nil)
}

@Test func liveSpeechPoolOverlapsUpToThreeFinalizingUtterancesWithoutCancelling() throws {
    final class DummyToken { let tag: String; init(_ tag: String) { self.tag = tag } }
    var pool = LiveSpeechPool<DummyToken>(maxFinalizing: 3)

    let u1 = pool.activate(DummyToken("u1"))
    let u1Preview = pool.recordPartial("open notes", for: u1.id)
    #expect(u1Preview)

    // Utterance #1 ends -> moves to finalizing while #2 immediately starts active.
    let r1 = pool.rotate(next: DummyToken("u2"))
    #expect(r1.moved?.id == u1.id)
    #expect(r1.evicted == nil)
    #expect(pool.finalizing.count == 1)
    #expect(pool.active?.id == r1.next.id)

    // Partial on finalizing u1 updates its bestPartial without claiming to be active preview.
    let stalePreview = pool.recordPartial("open notes app", for: u1.id)
    let activePreview = pool.recordPartial("scroll down", for: r1.next.id)
    #expect(!stalePreview)
    #expect(activePreview)
    #expect(pool.finalizing.first?.bestPartial == "open notes app")

    // Add u3 and u4 so finalizing reaches capacity 3; rotating a 4th evicts u1 cleanly.
    let r2 = pool.rotate(next: DummyToken("u3"))
    _ = pool.recordPartial("third", for: r2.next.id)
    let r3 = pool.rotate(next: DummyToken("u4"))
    _ = pool.recordPartial("fourth", for: r3.next.id)
    #expect(pool.finalizing.count == 3)

    let r4 = pool.rotate(next: DummyToken("u5"))
    #expect(r4.evicted?.id == u1.id)
    #expect(r4.evicted?.bestPartial == "open notes app")
    #expect(pool.finalizing.count == 3)

    // Removing a finalizing utterance leaves the active utterance intact.
    let removedEntry = pool.remove(r1.next.id)
    let removed = try #require(removedEntry)
    #expect(!removed.wasActive && removed.entry.bestPartial == "scroll down")
    #expect(pool.active?.id == r4.next.id)
}

@Test func liveApplicationsCachesBundlesAndInvalidatesOnDirectoryMtimeChange() throws {
    let files = FileManager.default
    let dir = files.temporaryDirectory.appendingPathComponent("aux-live-apps-\(UUID().uuidString)")
    try files.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? files.removeItem(at: dir); LiveApplications.clearCache() }

    func createStubApp(name: String, bundleId: String) throws {
        let app = dir.appendingPathComponent("\(name).app")
        let macos = app.appendingPathComponent("Contents/MacOS")
        try files.createDirectory(at: macos, withIntermediateDirectories: true)
        let exec = macos.appendingPathComponent(name)
        try Data("#!/bin/sh\n".utf8).write(to: exec)
        try files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exec.path)
        let plist: [String: Any] = [
            "CFBundleIdentifier": bundleId,
            "CFBundleExecutable": name,
            "CFBundleName": name,
        ]
        let plistData = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        try plistData.write(to: app.appendingPathComponent("Contents/Info.plist"))
    }

    LiveApplications.clearCache()
    try createStubApp(name: "AlphaTool", bundleId: "dev.aux.test.alpha")
    let first = LiveApplications.installedCandidates("AlphaTool", roots: [dir.path])
    #expect(first.count == 1)
    #expect(first[0]["bundleId"] as? String == "dev.aux.test.alpha")

    // Warm cache hit returns the exact bundle.
    let second = LiveApplications.installedCandidates("alphatool", roots: [dir.path])
    #expect(second.count == 1)
    #expect(second[0]["bundleId"] as? String == "dev.aux.test.alpha")
    #expect(LiveApplications.installedCandidates("BetaTool", roots: [dir.path]).isEmpty)

    // Adding a new app updates directory mtime (advance explicitly in case filesystem timestamp is coarse).
    try createStubApp(name: "BetaTool", bundleId: "dev.aux.test.beta")
    let future = Date().addingTimeInterval(2)
    try files.setAttributes([.modificationDate: future], ofItemAtPath: dir.path)

    let foundBeta = LiveApplications.installedCandidates("BetaTool", roots: [dir.path])
    #expect(foundBeta.count == 1)
    #expect(foundBeta[0]["bundleId"] as? String == "dev.aux.test.beta")
}

@Test func liveVolatileTrackerClearsOnTrimmedFinalAndPreservesNextUtterance() {
    func time(_ seconds: Double) -> CMTime { CMTime(seconds: seconds, preferredTimescale: 1000) }
    func range(_ start: Double, _ end: Double) -> CMTimeRange {
        CMTimeRange(start: time(start), end: time(end))
    }

    var tracker = LiveVolatileTracker()
    // Trailing silence trimmed on finalization (range.end < volatile.end) must clear volatile -> no duplicate fallback.
    tracker.recordVolatile("open notes", range: range(1.0, 2.5))
    tracker.recordFinal(range: range(1.0, 2.15))
    let duplicate = tracker.takeFallback(through: time(2.6))
    #expect(duplicate == nil)

    // Utterance #1 final arriving after utterance #2 volatile began must NOT wipe utterance #2.
    tracker.recordVolatile("scroll down", range: range(3.0, 3.8))
    tracker.recordFinal(range: range(1.0, 2.2))
    let premature = tracker.takeFallback(through: time(2.5))
    #expect(premature == nil)
    let fallback = tracker.takeFallback(through: time(3.9))
    #expect(fallback?.text == "scroll down")
    let secondFallback = tracker.takeFallback(through: time(4.0))
    #expect(secondFallback == nil)
}

@Test func liveSpokenTargetsPairDroppedDelayedAndCancelledUtterancesByAudioIdentity() {
    var targets = LiveSpokenTargets<String>()
    let a = LiveUtterance.analyzer(UUID()), b = LiveUtterance.analyzer(UUID())
    _ = targets.began(a, capture: "Notes", at: 10)
    targets.end(at: 10.5)
    _ = targets.began(b, capture: "Finder", at: 13)
    #expect(targets.take(b, consume: true) == "Finder")
    targets.end(at: 13.5)
    #expect(targets.take(a, consume: true) == "Notes")
    #expect(targets.take(b, consume: true) == nil)

    _ = targets.began(a, capture: "Cough", at: 20)
    targets.end(at: 20.5)
    _ = targets.began(.clip, capture: "Calendar", at: 22)
    #expect(targets.take(.clip, consume: false) == "Calendar")
    targets.end(at: 45)
    #expect(targets.take(.clip, consume: true) == "Calendar")
    #expect(targets.began(b, capture: "Mail", at: 47) == ["Cough"])
    targets.clear()
    #expect(targets.take(b, consume: true) == nil)
}

@Test func liveAnalyzerCorrelatesFinalizedRangesEvenWhenAnOnsetHadNoWords() {
    func time(_ second: Double) -> CMTime { CMTime(seconds: second, preferredTimescale: 1000) }
    var timeline = LiveSpeechTimeline()
    let first = timeline.begin(at: time(0))
    timeline.end(at: time(0.5))
    let second = timeline.begin(at: time(3))
    #expect(timeline.identity(for: CMTimeRange(start: time(2.95), end: time(3.4))) == second)
    timeline.end(at: time(4))
    _ = timeline.begin(at: time(4.1))
    #expect(timeline.identity(for: CMTimeRange(start: time(3.2), end: time(4.2))) == second)
    #expect(timeline.identity(for: CMTimeRange(start: time(0), end: time(0.4))) == first)
    #expect(timeline.identity(for: CMTimeRange(start: time(1), end: time(1.8))) == nil)
}

@Test func liveQueueMakesProgressAcrossGapsWithoutLosingLateUtterances() throws {
    var queue = LiveVoiceRequests()
    let mic = queue.start()
    func reply(_ id: UUID, _ text: String) throws -> LiveTranscript {
        try #require(LiveTranscript(["command": "liveTranscript", "id": id.uuidString, "text": text, "failed": false]))
    }

    let first = queue.request(target: ["pid": 10])
    let second = queue.request(target: ["pid": 20])
    let third = queue.request(target: ["pid": 30])
    let fourth = queue.request(target: ["pid": 40])
    #expect(queue.receive(try reply(second, "Next track")).ready.isEmpty)
    #expect(queue.receive(try reply(fourth, "Next track")).ready.isEmpty)
    #expect(queue.blockedHead == first)
    let released = queue.releaseGap(at: first)
    #expect(released.map { $0.reply.id } == [second])
    #expect(released.first?.target["pid"] as? Int == 20)
    #expect(queue.blockedHead == third)
    #expect(queue.releaseGap(at: first).isEmpty)
    #expect(queue.releaseGap(at: third).map { $0.reply.id } == [fourth])
    #expect(queue.blockedHead == nil)

    let fifth = queue.request()
    #expect(queue.receive(try reply(fifth, "Next track")).ready.count == 1)
    queue.updateTarget(["pid": 10, "windowId": 14], for: first)
    let late = queue.receive(try reply(first, "Open Notes"))
    #expect(late.ready.first?.target["windowId"] as? Int == 14)
    #expect(!queue.receive(try reply(first, "duplicate")).accepted)
    #expect(queue.hasPending)
    queue.interrupt()
    #expect(queue.microphone == mic)
    #expect(!queue.receive(try reply(third, "stale")).accepted)
    #expect(!queue.hasPending)
    let next = queue.request()
    #expect(queue.receive(try reply(next, "Open Mail")).ready.count == 1)
}

@Test func liveCancelledGapCannotReleaseNewCommandsOrAnOldMic() throws {
    var queue = LiveVoiceRequests()
    let firstMic = queue.start()
    func failure(_ id: UUID) throws -> LiveTranscript {
        try #require(LiveTranscript(["command": "liveTranscript", "id": id.uuidString, "text": "Retry", "failed": true]))
    }
    let old = queue.request()
    let later = queue.request()
    #expect(queue.receive(try failure(later)).ready.isEmpty)
    #expect(queue.blockedHead == old)
    #expect(queue.start() != firstMic)
    let current = queue.request()
    #expect(queue.releaseGap(at: old).isEmpty)
    #expect(!queue.receive(try failure(old)).accepted)
    #expect(queue.receive(try failure(current)).ready.first?.reply.failed == true)
    #expect(!queue.hasPending)
}

@Test func liveAnalyzerPreservesFastFollowupsAndIgnoresOnlyTheSameAudioTwice() {
    func time(_ second: Double) -> CMTime { CMTime(seconds: second, preferredTimescale: 1000) }
    func range(_ start: Double, _ end: Double) -> CMTimeRange {
        CMTimeRange(start: time(start), end: time(end))
    }
    var tracker = LiveVolatileTracker()
    func finish(_ range: CMTimeRange) -> Bool { tracker.recordFinal(range: range) }
    tracker.recordVolatile("Open Notes", range: range(0, 1))
    tracker.markBoundary(through: time(1.3))
    tracker.recordVolatile("Next track", range: range(1.4, 2.2))
    #expect(tracker.takeFallback(through: time(1.3))?.text == "Open Notes")
    #expect(!finish(range(0, 0.9)))
    #expect(tracker.takeFallback(through: time(2.5))?.text == "Next track")
    #expect(finish(range(2.6, 3.1)))
    tracker.recordVolatile("Next track", range: range(3.2, 4.3))
    tracker.discard(through: time(4.5))
    #expect(!finish(range(3.2, 4.2)))
    let late = tracker.recordVolatile("late", range: range(3.2, 4.3))
    #expect(!late)
    #expect(tracker.takeFallback(through: time(4.5)) == nil)
    #expect(finish(range(4.5, 5.1)))
}

@Test func liveTransientStatusDoesNotOpenTheAnswerDrawer() {
    #expect(LiveStatus.isCalmWorkingStatus("Asking Aux…"))
    #expect(LiveStatus.isCalmWorkingStatus("Asking Aux..."))
    #expect(!LiveStatus.isCalmWorkingStatus("Here is the answer"))
}

@Test func liveVerifiedSwitchReopensOnlyWhenNeededAndChecksTheOriginalProcess() {
    #expect(LiveApplications.verifySwitch(pid: 51, visible: { _ in true }, reopen: { Issue.record("already visible"); return nil }))
    var reads = 0
    let switched = LiveApplications.verifySwitch(pid: 51, visible: { _ in reads += 1; return reads == 2 }, reopen: { 51 })
    #expect(switched && reads == 2)
    #expect(!LiveApplications.verifySwitch(pid: 51, visible: { _ in false }, reopen: { 51 }))
    #expect(!LiveApplications.verifySwitch(pid: 51, visible: { _ in false }, reopen: { 52 }))
}

@Test func liveWatchIsActiveAndBriefAnswersGetBriefDwell() throws {
    let watch = try #require(LiveTaskItem(["id": "w1", "label": "Keep clicking", "state": "watching", "text": "Watching button"]))
    #expect(LiveTasks(tasks: [watch]).hasWorking)
    #expect(LiveStatus.isCalmWorkingStatus("Watching button"))
    let brief = LiveStatus.readingTime("Bryce Canyon National Park", error: false, scrolling: false)
    #expect(brief <= 4)
    #expect(LiveStatus.readingTime("Check the app window", error: true, scrolling: false) > brief)
    #expect(LiveStatus.readingTime(String(repeating: "Words ", count: 120), error: false, scrolling: true) > 18)
}
