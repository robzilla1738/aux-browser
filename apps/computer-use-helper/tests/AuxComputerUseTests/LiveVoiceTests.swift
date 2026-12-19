import AVFoundation
import Testing
@testable import AuxComputerUse

@Test func liveTranscriptsMustMatchOneOutstandingMicrophoneUtterance() throws {
    var pending = LiveVoiceRequests()
    let mic = pending.start()
    func consume(_ reply: LiveTranscript) -> Bool { pending.consume(reply) }
    func reply(_ id: UUID) throws -> LiveTranscript {
        try #require(LiveTranscript(["command": "liveTranscript", "id": id.uuidString,
                                     "text": "Click blue", "failed": false]))
    }
    let previous = try reply(pending.request())
    pending.interrupt()
    let correction = try reply(pending.request())
    #expect(!consume(previous))
    #expect(consume(correction))
    #expect(!consume(correction))
    let late = try reply(pending.request())
    pending.stop()
    let next = pending.start()
    #expect(mic != next)
    #expect(!consume(late))
    #expect(LiveVoice(["command": "liveVoice", "id": mic.uuidString, "mode": "custom", "language": "en"]) != nil)
    #expect(LiveVoice(["command": "liveVoice", "id": mic.uuidString, "mode": "custom", "language": "", "url": "unexpected"]) == nil)
    #expect(LiveTranscript(["command": "liveTranscript", "id": "invalid", "text": "scroll", "failed": false]) == nil)
}

@Test func liveVoiceConvertsTwoPhrasesAndKeepsOnlyAShortLeadIn() throws {
    let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
    let clip = try #require(LiveClip(format))
    let audio = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 960))
    audio.frameLength = 960
    func append(_ value: Float, _ edge: LiveEndpoint.Change? = nil) throws -> Data? {
        for channel in 0...1 {
            audio.floatChannelData![channel].update(repeating: value, count: 960)
        }
        return try clip.append(audio, edge: edge)
    }
    for _ in 0..<2 {
        for _ in 0..<120 { _ = try append(0) }
        _ = try append(0.25, .began)
        for _ in 0..<49 { _ = try append(0.25) }
        let result = try #require(try append(0, .ended))
        #expect((41_500...42_500).contains(result.count))
        #expect(result.contains { $0 != 0 })
    }
}

@Test func liveClipContinuationChunksKeepOneUtteranceIdAcrossRollover() throws {
    let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
    let clip = try #require(LiveClip(format, maxBytes: 1_280, preRollBytes: 0))
    let audio = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 320))
    audio.frameLength = 320 // 640 bytes per buffer
    audio.floatChannelData![0].update(repeating: 0.25, count: 320)

    var requests = LiveVoiceRequests()
    _ = requests.start()

    // First buffer starts recording; second fills 1,280 bytes and emits a non-final continuation chunk.
    #expect(try clip.appendChunk(audio, edge: .began) == nil)
    let firstChunk = try #require(try clip.appendChunk(audio, edge: nil))
    #expect(!firstChunk.isFinal)
    #expect(firstChunk.data.count == 1_280)

    let firstUtterance = requests.utterance(target: ["bundleId": "com.apple.Notes"], isFinal: firstChunk.isFinal)
    #expect(firstUtterance.created)
    #expect(requests.activeUtterance == firstUtterance.id)

    // Ending right after rollover emits isFinal == true and reuses the EXACT same utterance ID.
    let finalChunk = try #require(try clip.appendChunk(audio, edge: .ended))
    #expect(finalChunk.isFinal)
    let finalUtterance = requests.utterance(target: [:], isFinal: finalChunk.isFinal)
    #expect(!finalUtterance.created)
    #expect(finalUtterance.id == firstUtterance.id)
    #expect(requests.activeUtterance == nil)
    #expect(requests.pending == [firstUtterance.id])

    // Flush-on-reset after a rollover emits an empty final chunk so the daemon still finalizes.
    #expect(try clip.appendChunk(audio, edge: .began) == nil)
    let secondRollover = try #require(try clip.appendChunk(audio, edge: nil))
    #expect(!secondRollover.isFinal)
    let resetFinal = try #require(clip.flushOnReset())
    #expect(resetFinal.isFinal && resetFinal.data.isEmpty)

    // Reply for the single combined utterance drains cleanly with original target.
    let reply = try #require(LiveTranscript([
        "command": "liveTranscript",
        "id": firstUtterance.id.uuidString,
        "text": "summarize this whole document",
        "failed": false,
    ]))
    let received = requests.receive(reply)
    #expect(received.accepted && received.ready.count == 1)
    #expect(received.ready[0].target["bundleId"] as? String == "com.apple.Notes")
}

@Test func liveClipDownmixesMultiChannelUsbInterfaceWithoutDilutingActiveChannel() throws {
    let layout = try #require(AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 4))
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000, interleaved: false, channelLayout: layout)
    let clip = try #require(LiveClip(format, maxBytes: 448_000, preRollBytes: 0))
    let audio = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 960))
    audio.frameLength = 960
    // Only channel 2 carries speech; channels 0, 1, 3 are silent USB inputs.
    for ch in 0..<4 {
        audio.floatChannelData![ch].update(repeating: 0, count: 960)
    }
    for i in 0..<960 {
        audio.floatChannelData![2][i] = sin(Float(i) * 2 * .pi * 440 / 48_000) * 0.5
    }
    _ = try clip.appendChunk(audio, edge: .began)
    let finished = try #require(try clip.appendChunk(audio, edge: .ended))
    let peak = finished.data.withUnsafeBytes { raw -> Int16 in
        raw.bindMemory(to: Int16.self).reduce(0) { max($0, $1 == .min ? .max : abs($1)) }
    }
    // 0.5 full-scale ~= 16,384; without active-channel selection, 4ch average would dilute to ~4,096.
    #expect(peak > 12_000)
}

@Test func liveInterruptDiscardsOnlyAudioBeforeTheNextPhrase() throws {
    let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
    let clip = try #require(LiveClip(format))
    let audio = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 320))
    audio.frameLength = 320
    audio.floatChannelData![0].update(repeating: 0.25, count: 320)
    _ = try clip.appendChunk(audio, edge: nil)
    _ = try clip.appendChunk(audio, edge: .began)
    clip.discard()
    #expect(clip.flushOnReset() == nil)
    _ = try clip.appendChunk(audio, edge: .began)
    let fresh = try #require(try clip.appendChunk(audio, edge: .ended))
    #expect(fresh.isFinal)
    #expect(fresh.data.count == 1280)
}
