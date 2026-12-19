@testable import Aux
import Foundation
import Testing

struct RunAnnouncementsTests {
    private let scope = RunAnnouncements.Scope(chat: "one", target: .mac, account: "account", mac: "mac")
    private let reply = RunAnnouncements.Entry(id: "reply", text: "The checkout fix is complete.")

    @Test func approvalsAndQuestionsAreUrgentWithoutRepeatingEachRender() {
        var announcer = RunAnnouncements()
        var snapshot = RunAnnouncements.Snapshot(scope: scope, running: true)
        #expect(announcer.next(snapshot, mode: .status, now: 0)?.text == "Agent working.")

        snapshot.decision = .init(id: "approve", kind: .approval)
        #expect(announcer.next(snapshot, mode: .status, now: 1) == .init(text: "Approval requested.", urgent: true))
        #expect(announcer.next(snapshot, mode: .status, now: 2) == nil)

        snapshot.decision = .init(id: "question", kind: .question)
        #expect(announcer.next(snapshot, mode: .replies, now: 3) == .init(text: "The agent has a question.", urgent: true))
        snapshot.decision = nil
        #expect(announcer.next(snapshot, mode: .status, now: 4)?.text == "Agent resumed.")
    }

    @Test func aNewIndependentQuestionIsUrgentEvenDuringAnApproval() {
        var announcer = RunAnnouncements()
        var snapshot = RunAnnouncements.Snapshot(scope: scope, running: true, decision: .init(id: "approval", kind: .approval))
        _ = announcer.next(snapshot, mode: .status, now: 0)
        snapshot.independentQuestion = "new-question"
        #expect(announcer.next(snapshot, mode: .status, now: 1) == .init(text: "The agent has a question.", urgent: true))
        #expect(announcer.next(snapshot, mode: .status, now: 2) == nil)
        snapshot.independentQuestion = nil
        #expect(announcer.next(snapshot, mode: .status, now: 3) == nil)
    }

    @Test func completedRepliesAreSpokenOnceAndStatusModeUsesOnlyTheOutcome() {
        var replies = RunAnnouncements()
        var status = RunAnnouncements()
        let working = RunAnnouncements.Snapshot(scope: scope, running: true)
        let finished = RunAnnouncements.Snapshot(scope: scope, running: false, reply: reply)

        _ = replies.next(working, mode: .replies, now: 0)
        _ = status.next(working, mode: .status, now: 0)
        #expect(replies.next(finished, mode: .replies, now: 1) == .init(text: reply.text))
        #expect(replies.next(finished, mode: .replies, now: 2) == nil)
        #expect(status.next(finished, mode: .status, now: 1)?.text == "Agent finished.")
    }

    @Test func toolUpdatesAreOptInRateLimitedAndIsolatedFromOtherChats() {
        var announcer = RunAnnouncements()
        var snapshot = RunAnnouncements.Snapshot(scope: scope, running: true)
        _ = announcer.next(snapshot, mode: .tools, now: 0)
        snapshot.tool = .init(id: "build", text: "Building the project.")
        #expect(announcer.next(snapshot, mode: .tools, now: 2) == nil)
        snapshot.tool = .init(id: "test", text: "Running tests.")
        #expect(announcer.next(snapshot, mode: .tools, now: 8) == .init(text: "Running tests."))
        snapshot.tool = .init(id: "test", text: "Tests finished.")
        #expect(announcer.next(snapshot, mode: .tools, now: 16) == nil)
        snapshot.tool = .init(id: "lint", text: "Checking formatting.")
        #expect(announcer.next(snapshot, mode: .status, now: 17) == nil)

        let other = RunAnnouncements.Scope(chat: "one", target: .mac, account: "account", mac: "other")
        #expect(announcer.next(.init(scope: other, running: false, reply: reply), mode: .replies, now: 20) == nil)
        #expect(announcer.next(nil, mode: .status, now: 21) == nil)
    }

    @Test func stoppingPhoneChatAnnouncesStoppedInsteadOfFinished() {
        var announcer = RunAnnouncements()
        let phone = RunAnnouncements.Scope(chat: "phone-1", target: .phone, account: nil, mac: nil)
        _ = announcer.next(.init(scope: phone, running: true), mode: .status, now: 0)
        let stopped = RunAnnouncements.Snapshot(scope: phone, running: false, outcome: .stopped)
        #expect(announcer.next(stopped, mode: .status, now: 1)?.text == "Agent stopped.")
    }
}
