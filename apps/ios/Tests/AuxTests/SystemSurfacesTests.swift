import AuxCore
import AuxRemote
import Foundation
import Testing
@testable import Aux

@MainActor
struct SystemSurfacesTests {
    private func suspension(_ json: JSONValue) throws -> RemoteSuspension {
        try #require(RemoteSuspension(json: json))
    }

    @Test func anApprovalAlertOffersTheStandingAllowItsCardOffers() throws {
        let aux = try suspension(["id": "a", "kind": "approval", "toolCallId": "t1", "request": ["scope": ["type": "network", "url": "https://x.co"]]])
        #expect(Notifier.Category.remoteApproval(aux, chatMode: nil) == .remoteApprovalAlways)
        let once = try suspension(["id": "b", "kind": "approval", "toolCallId": "t2",
                                   "request": ["canGrant": false, "scope": ["type": "network", "url": "https://x.co"]]])
        #expect(Notifier.Category.remoteApproval(once, chatMode: nil) == .remoteApproval)
        let bash = try suspension(["id": "c", "kind": "approval", "toolCallId": "t3", "request": ["scope": [
            "type": "tool", "tool": "Bash", "args": ["auxApproval": ["options": ["once", "always-for-this-chat", "decline", "cancel"]]],
        ]]])
        #expect(Notifier.Category.remoteApproval(bash, chatMode: nil) == .remoteApprovalChat)
        let edit = try suspension(["id": "d", "kind": "approval", "toolCallId": "t4", "request": ["scope": [
            "type": "tool", "tool": "Edit", "args": ["auxApproval": ["kind": "write", "options": ["once", "always-for-this-chat", "decline"]]],
        ]]])
        #expect(Notifier.Category.remoteApproval(edit, chatMode: nil) == .remoteApprovalFile)
        let onlyOnce = try suspension(["id": "e", "kind": "approval", "toolCallId": "t5", "request": ["scope": [
            "type": "tool", "tool": "Bash", "args": ["auxApproval": ["options": ["once", "decline"]]],
        ]]])
        #expect(Notifier.Category.remoteApproval(onlyOnce, chatMode: nil) == .remoteApproval)
        let refused = try suspension(["id": "f", "kind": "approval", "toolCallId": "t6",
                                      "request": ["refusal": "Not from a phone", "scope": ["type": "network", "url": "https://x.co"]]])
        #expect(Notifier.Category.remoteApproval(refused, chatMode: nil) == .question)
    }

    /// The service sends a Mac's alert a category only if the phone declared it at /register, so the phone declares
    /// exactly the ones it registers with iOS that a Mac's alert can name (out/switch-briefs/ios-register-categories.md).
    @Test func thePhoneDeclaresOnlyTheAlertCategoriesItRegisters() {
        let declared = Notifier.Category.fromMac.map(\.rawValue)
        #expect(declared == ["aux.remote.approval", "aux.remote.approval.chat", "aux.remote.approval.file", "aux.remote.approval.always",
                             "aux.question", "aux.question.reply", "aux.confirmation", "aux.task"])
        // Every category is registered, so what's declared is always registered.
        #expect(Set(Notifier.categories.map(\.identifier)) == Set(Notifier.Category.allCases.map(\.rawValue)))
        #expect(Set(declared).isSubset(of: Notifier.categories.map(\.identifier)))
        #expect(declared.count <= 32 && declared.allSatisfy { $0.count <= 64 && $0.range(of: #"^aux(\.[a-z0-9-]+)+$"#, options: .regularExpression) != nil })
    }

    @Test func aRepliedAnswerPicksAnOptionByNumberOrLabelElseIsTyped() throws {
        let question = try suspension(["id": "q", "kind": "ask-user-question", "toolCallId": "t1", "request": ["questions": [
            ["header": "Database", "question": "Which database?", "options": [["label": "Postgres"], ["label": "SQLite"]]],
        ]]])
        #expect(question.alertAnswer("2") == .answersWithEvidence([.init(header: "Database", answer: "SQLite", selectedIndices: [1])]))
        #expect(question.alertAnswer(" postgres ") == .answersWithEvidence([.init(header: "Database", answer: "Postgres", selectedIndices: [0])]))
        #expect(question.alertAnswer("3") == .answersWithEvidence([.init(header: "Database", answer: "3", selectedIndices: [])]))
        #expect(question.alertAnswer("MySQL, please") == .answersWithEvidence([.init(header: "Database", answer: "MySQL, please", selectedIndices: [])]))
        #expect(question.alertAnswer("   ") == nil)
        #expect(Notifier.questionInfo(question)["choices"] == "Postgres\u{1F}SQLite")
    }

    @Test func severalQuestionsNeedTheCard() throws {
        let questions = try suspension(["id": "q", "kind": "ask-user-question", "toolCallId": "t1", "request": ["questions": [
            ["header": "A", "question": "First?", "options": [["label": "Yes"]]],
            ["header": "B", "question": "Second?", "options": [["label": "No"]]],
        ]]])
        #expect(questions.alertAnswer("Yes") == nil)
        #expect(Notifier.questionInfo(questions)["choices"] == nil)
        let approval = try suspension(["id": "a", "kind": "approval", "toolCallId": "t1", "request": ["scope": ["type": "network", "url": "https://x.co"]]])
        #expect(approval.alertAnswer("yes") == nil)
    }

    @Test func macLinksNameAChatOrAProjectAndOldLinksStillOpenCode() throws {
        let chat = try #require(AuxDeepLink.macChat(host: "6F1C2D3E-0000-4000-8000-000000000001", chat: "s-42"))
        #expect(chat.absoluteString == "aux://mac/6F1C2D3E-0000-4000-8000-000000000001/chat/s-42")
        #expect(MacLink(chat) == .chat(host: "6F1C2D3E-0000-4000-8000-000000000001", id: "s-42"))
        #expect(MacLink(try #require(URL(string: "aux://mac/h1/project/p9"))) == .project(host: "h1", id: "p9"))
        #expect(MacLink(try #require(URL(string: "aux://mac"))) == nil)
        #expect(MacLink(try #require(URL(string: "aux://mac/h1/tab/x"))) == nil)
        #expect(MacLink(try #require(URL(string: "aux://chat/h1/chat/x"))) == nil)
    }

    @Test func aPushStartedActivityOpensItsChatAndOneStartedHereItsReceipt() throws {
        let receipt = UUID()
        let pushed = AgentRunActivity(receipt: receipt, source: .mac, host: "h1", chat: "s1", provider: "codex")
        #expect(pushed.url.absoluteString == "aux://mac/h1/chat/s1")
        #expect(AgentRunActivity(receipt: receipt).url.absoluteString == "aux://activity?id=\(receipt.uuidString)")
        // The Mac's start payload: dates in seconds since 2001, as ActivityKit decodes them.
        let json = Data(#"{"receipt":"\#(receipt.uuidString)","source":"mac","startedAt":786000000,"host":"h1","chat":"s1","provider":"claude-code"}"#.utf8)
        let decoded = try JSONDecoder().decode(AgentRunActivity.self, from: json)
        #expect(decoded.chat == "s1" && decoded.provider == "claude-code" && decoded.chatTitle == nil)
        #expect(decoded.startedAt == Date(timeIntervalSinceReferenceDate: 786_000_000))
    }

    @Test func widgetTimesReadAsTheInboxCountsThem() {
        let now = Date.now
        #expect(MacChatsWidgetView.since(now - 20, now: now) == "now")
        #expect(MacChatsWidgetView.since(now - 240, now: now) == "4m")
        #expect(MacChatsWidgetView.since(now - 7300, now: now) == "2h")
        #expect(MacChatsWidgetView.since(now - 3 * 86_400, now: now) == "3d")
    }

    @Test func theWidgetSnapshotChangesOnlyWithItsChats() {
        let sample = MacChatsSnapshot.sample(now: .now)
        var later = sample
        later.updatedAt = .now + 60
        #expect(sample == later)
        later.working.removeLast()
        #expect(sample != later)
    }

    @Test func homeActionsIncludeBothSpacesPrivateBrowsingAskAndMacChatLinks() throws {
        let spaces = LocalState.initial.spaces
        let recent = [HomeShortcut.Chat(host: "h1", id: "s1", title: "Fix the build")]
        let actions = HomeShortcut.actions(spaces: spaces, activeID: spaces[1].id, recent: recent, order: [])
        let items = actions.compactMap(\.item)
        #expect(items.map(\.localizedTitle) == ["New “Personal” Tab", "New “Work” Tab", "New Private Tab", "Ask Aux", "Fix the build"])
        #expect(items.compactMap { $0.userInfo?["url"] as? String } == [
            "aux://new-tab?space=local-personal", "aux://new-tab?space=local-work", "aux://new-tab?private=1",
            "aux://chat", "aux://mac/h1/chat/s1",
        ])
        #expect(Set(items.map(\.type)).count == items.count)
    }

    @Test func moreSpacesKeepTheCurrentTabAndPickerFirstWhileAllSpacesRemainAvailable() throws {
        let id = "a+b & c?x=1"
        let spaces = LocalState.initial.spaces + [LinkSpace(id: id, name: "Travel")]
        let actions = HomeShortcut.actions(spaces: spaces, activeID: id, recent: [], order: [])
        #expect(actions.map(\.title) == ["New “Travel” Tab", "New Tab in Space…", "New Private Tab", "Ask Aux", "New “Personal” Tab", "New “Work” Tab"])
        let url = try #require(actions.first?.url)
        #expect(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems == [URLQueryItem(name: "space", value: id)])
        #expect(actions[1].url == AuxDeepLink.make("new-tab", ["choose": "1"]))
    }

    @Test func quickActionOrderSurvivesRenameAndMacDisconnectionWithoutPersistingChatTitles() throws {
        var settings = try JSONDecoder().decode(AppSettings.self, from: Data("{}".utf8))
        #expect(settings.homeShortcutOrder.isEmpty)
        let recent = [HomeShortcut.Chat(host: "h1", id: "s1", title: "Fix the build")]
        var spaces = [LinkSpace(id: "work", name: "Work")]
        let original = HomeShortcut.actions(spaces: spaces, activeID: "work", recent: recent, order: [])
        settings.homeShortcutOrder = [original.last!.id, "stale", "chat.new", "chat.new", original.first!.id]
        let stored = try JSONEncoder().encode(settings)
        #expect(!String(decoding: stored, as: UTF8.self).contains("Fix the build"))
        let restored = try JSONDecoder().decode(AppSettings.self, from: stored)
        spaces[0].name = "Studio"
        let online = HomeShortcut.actions(spaces: spaces, activeID: "work", recent: recent, order: restored.homeShortcutOrder)
        #expect(online.map(\.title) == ["Fix the build", "Ask Aux", "New “Studio” Tab", "New Private Tab"])
        let offline = HomeShortcut.actions(spaces: spaces, activeID: "work", recent: [], order: restored.homeShortcutOrder)
        #expect(offline.map(\.title) == ["Ask Aux", "New “Studio” Tab", "New Private Tab"])
        let options = HomeShortcut.actions(spaces: spaces, activeID: "work", recent: [], order: restored.homeShortcutOrder, forSettings: true)
        #expect(options.compactMap(\.item).count == offline.count)
        #expect(options.first?.id == original.last?.id)
    }
}
