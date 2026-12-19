@testable import Aux
import AVFoundation
import Foundation
import Speech
import Testing

@MainActor
struct DictationTests {
    @Test func theProjectSpellingIsPassedDirectlyToAppleSpeech() {
        let request = SFSpeechAudioBufferRecognitionRequest()
        let terms = DictationVocabulary.normalize(["  Tailscale Serve ", "", "tailscale serve", "Aux daemon", "URLSession"])
        #expect(terms == ["Tailscale Serve", "Aux daemon", "URLSession"])
        #expect(DictationVocabulary.isTerm(String(repeating: "a", count: 80)))
        #expect(!DictationVocabulary.isTerm(String(repeating: "a", count: 81)))
        #expect(!DictationVocabulary.isTerm("a\nb"))

        VoiceInput.configure(request, vocabulary: terms, taskHint: .dictation)
        #expect(request.contextualStrings == terms)
        #expect(request.taskHint == .dictation)
    }

    @Test func anExistingDraftKeepsItsTextAndWhitespaceWhenDictationIsAdded() {
        #expect(DictatedChatDraft(before: "").appending("Check the Aux daemon.") == "Check the Aux daemon.")
        #expect(DictatedChatDraft(before: "Plan a fix.").appending("Check Tailscale.") == "Plan a fix. Check Tailscale.")
        #expect(DictatedChatDraft(before: "Plan:\n").appending("Use getAux.") == "Plan:\nUse getAux.")
    }

    @Test func localTermsFromOneProjectDoNotAppearInAnother() throws {
        let suite = "org.example.aux.DictationTests.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = DictationVocabulary(defaults: defaults)
        let aux = DictationVocabulary.Scope.mac(account: "account", host: "mac", project: "aux")
        let other = DictationVocabulary.Scope.mac(account: "account", host: "mac", project: "other")
        let secondMac = DictationVocabulary.Scope.mac(account: "account", host: "mac2", project: "aux")
        store.save(["Aux daemon"], in: aux)

        let reopened = DictationVocabulary(defaults: defaults)
        #expect(reopened.words(in: aux) == ["Aux daemon"])
        #expect(reopened.words(in: other).isEmpty)
        #expect(reopened.words(in: secondMac).isEmpty)
        #expect(reopened.words(in: .space("aux")).isEmpty)
    }

    @Test func voiceFinishWaitsForFinalPunctuatedResultAndFallsBackAfterGrace() async {
        let voice = VoiceInput()
        voice.finalGrace = .milliseconds(120)
        var endedInput = false
        var delivered: [String] = []

        voice.beginTestingSession(onEndInput: { endedInput = true }) { text in
            delivered.append(text)
        }
        voice.receiveRecognitionResult(text: "check geist font", isFinal: false)
        voice.finish()
        #expect(endedInput)
        #expect(delivered.isEmpty)
        // Final punctuated + vocabulary pass arrives during the grace window.
        voice.receiveRecognitionResult(text: "Check Geist font.", isFinal: true)
        #expect(delivered == ["Check Geist font."])
        #expect(!voice.isActive)

        // When no final result arrives, the grace timer still delivers the partial transcript cleanly.
        delivered.removeAll()
        voice.finalGrace = .milliseconds(40)
        voice.beginTestingSession(onEndInput: {}) { text in
            delivered.append(text)
        }
        voice.receiveRecognitionResult(text: "Fallback phrase", isFinal: false)
        voice.finish()
        #expect(delivered.isEmpty)
        try? await Task.sleep(for: .milliseconds(90))
        #expect(delivered == ["Fallback phrase"])
        #expect(!voice.isActive)
    }

    @Test func voiceEnforcesMaxDurationHandlesInterruptionsRoutesAndDismissesErrors() async {
        #expect(VoiceInput.longest <= .seconds(60))

        let voice = VoiceInput()
        voice.finalGrace = .milliseconds(20)
        voice.maxDuration = .milliseconds(50)
        var delivered: [String] = []
        voice.beginTestingSession { delivered.append($0) }
        voice.receiveRecognitionResult(text: "Long note", isFinal: false)
        try? await Task.sleep(for: .milliseconds(120))
        #expect(delivered == ["Long note"])
        #expect(!voice.isActive)

        // Interruption preserves captured transcript and stops listening.
        delivered.removeAll()
        voice.maxDuration = .seconds(10)
        voice.beginTestingSession { delivered.append($0) }
        voice.receiveRecognitionResult(text: "Before call", isFinal: false)
        NotificationCenter.default.post(
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue]
        )
        try? await Task.sleep(for: .milliseconds(60))
        #expect(delivered == ["Before call"])
        #expect(!voice.isActive)

        // Benign route changes keep listening; oldDeviceUnavailable finishes cleanly.
        delivered.removeAll()
        voice.beginTestingSession { delivered.append($0) }
        voice.receiveRecognitionResult(text: "AirPods active", isFinal: false)
        voice.handleAudioRouteChange(.newDeviceAvailable)
        #expect(voice.isActive)
        voice.handleAudioRouteChange(.oldDeviceUnavailable)
        #expect(delivered == ["AirPods active"])
        #expect(!voice.isActive)

        // Error state clears via dismissError().
        voice.setUnavailableForTesting("Microphone unavailable.")
        if case .unavailable = voice.state {
        } else {
            Issue.record("Expected unavailable state")
        }
        voice.dismissError()
        #expect(voice.state == .idle)
    }

    @Test func dictationVocabularyHandlesMergeOverflowWithoutSilentTruncation() {
        #expect(DictationVocabulary.maxWords == 100)
        #expect(DictationVocabulary.legacyMacMaxWords == 50)
        #expect(DictationVocabulary.wordLimit(syncingToMac: false, supports100: false) == 100)
        #expect(DictationVocabulary.wordLimit(syncingToMac: false, supports100: true) == 100)
        #expect(DictationVocabulary.wordLimit(syncingToMac: true, supports100: false) == 50)
        #expect(DictationVocabulary.wordLimit(syncingToMac: true, supports100: true) == 100)

        let terms = (1...112).map { "Term\($0)" }
        #expect(DictationVocabulary.overflowCount(in: terms) == 12)
        #expect(DictationVocabulary.overflowCount(in: Array(terms.prefix(100))) == 0)
        #expect(DictationVocabulary.overflowCount(in: Array(terms.prefix(62)), limit: DictationVocabulary.legacyMacMaxWords) == 12)

        let trimmed = DictationVocabulary.trimmedToLimit(terms)
        #expect(trimmed.count == DictationVocabulary.maxWords)
        #expect(trimmed.first == "Term1")
        #expect(trimmed.last == "Term100")

        let legacyTrimmed = DictationVocabulary.trimmedToLimit(terms, limit: DictationVocabulary.legacyMacMaxWords)
        #expect(legacyTrimmed.count == 50)
        #expect(legacyTrimmed.last == "Term50")

        let app = AppModel()
        let scope = DictationVocabulary.Scope.space(app.activeSpace.id)
        let prior = app.dictationVocabulary.words(in: scope)
        defer { app.dictationVocabulary.save(prior, in: scope) }
        app.dictationVocabulary.save(terms, in: scope)
        app.agent.newChat(target: .phone)
        // Local Space uses the 100-word limit, and Apple Speech receives all merged terms without silently dropping extras.
        #expect(app.vocabularyWordLimit(in: scope) == 100)
        #expect(app.chatVocabularyWords.count == 112)
    }
}
