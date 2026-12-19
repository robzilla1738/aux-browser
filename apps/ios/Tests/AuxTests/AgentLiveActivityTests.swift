@testable import Aux
import AuxCore
import Foundation
import Testing

@MainActor
struct AgentLiveActivityTests {
    @Test func liveActivitiesAndChatTitlesStartOffForExistingUsers() throws {
        let existing = try JSONDecoder().decode(AppSettings.self, from: Data(#"{"onboarded":true}"#.utf8))
        #expect(existing.onboarded)
        #expect(!existing.liveActivities)
        #expect(!existing.liveActivityChatTitles)
    }

    @Test func theDefaultActivityPayloadDoesNotIncludeAChatOrTitle() throws {
        let target = AgentLiveActivities.Destination.mac(account: "account-id", host: "private-mac", chat: "secret-chat-id")
        let reading = AgentLiveActivities.Reading(destination: target, title: "Private Project", phase: .waiting)
        let payload = AgentRunActivity.ContentState(phase: reading.phase)
        let attributes = AgentRunActivity(receipt: UUID(), chatTitle: reading.activityTitle(showTitle: false))
        let serialized = try [JSONEncoder().encode(payload), JSONEncoder().encode(attributes)].map { String(decoding: $0, as: UTF8.self) }.joined()
        #expect(payload.phase == .waiting)
        #expect(attributes.chatTitle == nil)
        #expect(!serialized.contains("account-id"))
        #expect(!serialized.contains("private-mac"))
        #expect(!serialized.contains("secret-chat-id"))
        #expect(!serialized.contains("Private Project"))
        #expect(reading.activityTitle(showTitle: true) == "Private Project")

        #expect(attributes.url.scheme == "aux")
        #expect(attributes.url.host() == "activity")
        #expect(!attributes.url.absoluteString.contains("secret-chat-id"))
    }

    @Test func aPhaseOnlyPushPreservesTheOptedInTitleWhileTheChatIsActive() throws {
        let startedAt = Date(timeIntervalSince1970: 1_800_000_000)
        let attributes = AgentRunActivity(receipt: UUID(), chatTitle: "Private Project", source: .mac, startedAt: startedAt)
        let bytes = Data(#"{"phase":"waiting"}"#.utf8)
        let content = try JSONDecoder().decode(AgentRunActivity.ContentState.self, from: bytes)
        #expect(content.phase == .waiting && content.chatTitle == nil)
        #expect(attributes.visibleTitle(for: content, isStale: false) == "Private Project")
        #expect(attributes.elapsedStart(for: content, isStale: false) == startedAt)
        #expect(attributes.elapsedStart(for: content, isStale: true) == nil)
        #expect(attributes.visibleTitle(for: content, isStale: true) == nil)
        #expect(attributes.visibleTitle(for: .init(phase: .finished), isStale: false) == nil)
        #expect(attributes.elapsedStart(for: .init(phase: .finished), isStale: false) == nil)
    }

    @Test func twoMacsCanReportTheSameChatIDIndependently() {
        let laptop = AgentLiveActivities.Destination.mac(account: "account", host: "laptop", chat: "shared")
        let studio = AgentLiveActivities.Destination.mac(account: "account", host: "studio", chat: "shared")
        let running = AgentLiveActivities.Reading(destination: laptop, title: "Review the checkout", phase: .working)
        let waiting = AgentLiveActivities.Reading(destination: studio, title: "Accessibility review", phase: .waiting)
        let finished = AgentLiveActivities.Reading(destination: laptop, title: "Review the checkout", phase: .finished)
        let input = AgentLiveActivities.Input(enabled: true, foreground: true, showTitle: true, selected: finished,
                                             followed: [running, waiting])
        let reordered = AgentLiveActivities.Input(enabled: true, foreground: true, showTitle: true, selected: finished,
                                                 followed: [waiting, running])
        #expect(input == reordered)
        #expect(input.readingsByDestination[laptop]?.phase == .finished)
        #expect(input.readingsByDestination[studio]?.phase == .waiting)
    }

    @Test func anOlderActivityDecodesItsOriginalReceiptAndTitle() throws {
        let receipt = UUID()
        let attributes = try JSONDecoder().decode(AgentRunActivity.self, from: Data(#"{"receipt":"\#(receipt.uuidString)"}"#.utf8))
        let previous = try JSONDecoder().decode(AgentRunActivity.ContentState.self, from: Data(#"{"phase":"working","chatTitle":"Existing chat"}"#.utf8))
        #expect(attributes.receipt == receipt)
        #expect(attributes.visibleTitle(for: previous, isStale: false) == "Existing chat")
    }

    @Test func anUnknownActivityReceiptCannotOpenAnyChat() throws {
        let suite = "org.example.aux.AgentLiveActivityTests.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        #expect(AgentLiveActivities(defaults: defaults).destination(for: UUID()) == nil)
    }

    @Test func phoneLiveActivityTracksPendingApprovalAndStableStart() {
        let model = AppModel()
        model.settings.liveActivities = true
        model.agent.target = .phone
        model.agent.chatID = "phone-chat-1"
        model.agent.isRunning = true
        model.agent.messages = [
            DisplayMessage(role: .assistant, text: "", approval: LinkApproval(id: "ap1", title: "Place order", detail: "example.com")),
        ]

        let first = model.liveActivityInput(foreground: true).selected
        #expect(first?.phase == .waiting)
        #expect(first?.startedAt != nil)

        let second = model.liveActivityInput(foreground: true).selected
        #expect(second?.startedAt == first?.startedAt, "BRW-13: phone startedAt stays stable across refreshes")
    }

    @Test func liveActivityStartReplacementOnlyTriggersWhenMissing() {
        let t1 = Date(timeIntervalSince1970: 1_800_000_000)
        let t2 = Date(timeIntervalSince1970: 1_800_000_005)
        #expect(AgentLiveActivities.shouldReplaceForStart(existing: nil, incoming: t1))
        #expect(!AgentLiveActivities.shouldReplaceForStart(existing: t1, incoming: t2))
        #expect(!AgentLiveActivities.shouldReplaceForStart(existing: t1, incoming: nil))
    }

    @Test func notifierHonorsMacAndLocalNotificationPreferences() {
        let model = AppModel()
        let notifier = Notifier()
        notifier.app = model

        model.settings.macNotificationKinds.insert(.approval)
        #expect(notifier.isEnabled(.remoteApproval))
        model.settings.macNotificationKinds.remove(.approval)
        #expect(!notifier.isEnabled(.remoteApproval))

        model.settings.localNotificationKinds.insert(.needsAttention)
        #expect(notifier.isEnabled(.approval))
        #expect(notifier.isEnabled(.question))
        model.settings.localNotificationKinds.remove(.needsAttention)
        #expect(!notifier.isEnabled(.approval))
        #expect(!notifier.isEnabled(.question))
    }
}
