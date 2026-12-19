import AuxRemote
import Foundation
import Testing
@testable import Aux

/// Code's inbox: which shelf a chat sits on, how rows from several Macs merge, and when a swipe commits.
@MainActor
struct InboxTests {
    private let mac = RemoteHost(id: "h1", deviceName: "MacBook Pro", lastSeenAt: .now)
    private let studio = RemoteHost(id: "h2", deviceName: "Studio Mac", lastSeenAt: .now)

    private func chat(_ id: String, minutesAgo: Double = 1, status: RemoteSessionStatus = .idle, _ edit: (inout RemoteSession) -> Void = { _ in }) -> RemoteSession {
        var chat = RemoteSession(id: id, title: id, status: status, updatedAt: .now - minutesAgo * 60)
        edit(&chat)
        return chat
    }

    @Test func shelvesTakeEachChatOnceInPriorityOrder() {
        let rows = [
            chat("settled") { $0.settledAt = .now; $0.needsYouReason = "pr-ready" },
            chat("snoozed") { $0.snoozedUntil = .now + 3_600; $0.pinned = true },
            chat("needs") { $0.needsYouReason = "question"; $0.pinned = true },
            chat("working", status: .running) { $0.pinned = true },
            chat("pinned") { $0.pinned = true; $0.groupID = "g1" },
            chat("grouped") { $0.groupID = "g1"; $0.groupName = "Launch" },
            chat("recent"),
        ].map { InboxRow(session: $0, host: mac) }
        let shelves = InboxShelves(rows)
        #expect(shelves.needsYou.map(\.session.id) == ["needs"])
        #expect(shelves.working.map(\.session.id) == ["working"])
        #expect(shelves.pinned.map(\.session.id) == ["pinned"])
        #expect(shelves.groups.map(\.name) == ["Launch"])
        #expect(shelves.groups.first?.rows.map(\.session.id) == ["grouped"])
        #expect(shelves.recent.map(\.session.id) == ["recent"])
        #expect(shelves.snoozed.map(\.session.id) == ["snoozed"])
        #expect(shelves.settled.map(\.session.id) == ["settled"])
        #expect(shelves.open.count == 5)
    }

    @Test func shelvesListTheLatestFirstAndHonorTheMacsNeedsYou() {
        let rows = [chat("old", minutesAgo: 90), chat("new", minutesAgo: 2), chat("flagged", minutesAgo: 30)]
            .map { InboxRow(session: $0, host: mac) }
        let shelves = InboxShelves(rows, needsYou: [InboxRow.id(host: "h1", session: "flagged")])
        #expect(shelves.needsYou.map(\.session.id) == ["flagged"])
        #expect(shelves.recent.map(\.session.id) == ["new", "old"])
    }

    @Test func unreadRepliesLeadRecentBeforeThePreviewCutoffAndReturnToDateOrderWhenRead() {
        let recent = (1...24).map { minute in
            InboxRow(session: chat("new-\(minute)", minutesAgo: Double(minute)), host: mac)
        }
        var reply = InboxRow(session: chat("reply", minutesAgo: 240) { $0.unread = true }, host: studio)
        let earlier = InboxRow(session: chat("earlier", minutesAgo: 480) { $0.unread = true }, host: mac)
        let pin = InboxRow(session: chat("pin") { $0.pinned = true }, host: mac)
        let shelves = InboxShelves(recent + [earlier, reply, pin])
        #expect(shelves.open.prefix(4).map(\.id) == [pin.id, reply.id, earlier.id, recent[0].id])
        reply.session.unread = false
        let updated = InboxShelves(recent + [reply, earlier])
        #expect(updated.recent.first == earlier)
        #expect(updated.recent.last == reply)
    }

    @Test func groupAndRowTiesAreIndependentOfFeedOrder() {
        let instant = Date.now
        let same = chat("same") { $0.updatedAt = instant; $0.unread = true }
        let first = InboxRow(session: same, host: mac)
        let second = InboxRow(session: same, host: studio)
        let groups = ["g2", "g1"].map { id in
            InboxRow(session: chat(id) {
                $0.updatedAt = instant
                $0.unread = true
                $0.groupID = id
                $0.groupName = "Launch"
            }, host: mac)
        }
        let read = InboxRow(session: chat("latest") { $0.updatedAt = instant + 60; $0.groupID = "g0" }, host: mac)
        let rows = [second, first, read] + groups
        let shelves = InboxShelves(rows)
        #expect(shelves == InboxShelves(Array(rows.reversed())))
        #expect(shelves.groups.map(\.id) == ["g1", "g2", "g0"])
        #expect(shelves.recent == [first, second])
    }

    @Test func projectSearchKeepsMessageMatchesAndUsesLiveUnreadState() {
        let newer = InboxRow(session: chat("new") { $0.projectID = "p1" }, host: mac)
        var old = InboxRow(session: chat("old", minutesAgo: 90) { $0.projectID = "p1" }, host: mac)
        let other = InboxRow(session: chat("other") { $0.projectID = "p2"; $0.unread = true }, host: mac)
        let result = InboxSearchResult(rows: [newer, old, other])
        old.session.unread = true
        #expect(result.displayedRows(live: [old], projectID: "p1") == [old, newer])
        #expect(result.displayedRows(live: [old], projectID: nil) == [other, old, newer])
    }

    @Test func drawerStartsInClearInboxMarginAndLeavesCardSwipesAlone() {
        for width: CGFloat in [375, 440, 844] {
            let gutter = Layout.inboxGutter(in: width)
            #expect(gutter >= 32)
            #expect(width - 2 * gutter <= Layout.panel)
            #expect(DrawerPan.isLeadingEdge(x: gutter - 1, width: width, isRTL: false, edgeWidth: gutter))
            #expect(!DrawerPan.isLeadingEdge(x: gutter, width: width, isRTL: false, edgeWidth: gutter))
            #expect(DrawerPan.isLeadingEdge(x: width - gutter + 1, width: width, isRTL: true, edgeWidth: gutter))
            #expect(!DrawerPan.isLeadingEdge(x: width - gutter, width: width, isRTL: true, edgeWidth: gutter))
        }
    }

    @Test func rowsMergeEveryMacKeepingTheSameChatIDApart() {
        let rows = RemoteStore.inboxRows(
            current: mac,
            chats: [chat("a"), chat("a"), chat("child") { $0.parentID = "a" }, chat("gone") { $0.archivedAt = .now }],
            others: [(studio, [chat("a"), chat("b")])]
        )
        #expect(rows.map(\.id) == ["h1/a", "h2/a", "h2/b"])
        #expect(Set(rows.map(\.id)).count == rows.count)
    }

    @Test func searchMatchesTitlesAndLastReplies() {
        let rows = [
            chat("Sign-in flow"),
            chat("Other") { $0.previewText = "Fixed the sign-in redirect." },
            chat("Unrelated"),
        ].map { InboxRow(session: $0, host: mac) }
        #expect(RemoteStore.matching(rows, term: "sign-in").map(\.session.id) == ["Sign-in flow", "Other"])
    }

    @Test func localSessionFiltersCombineSourceSearchAndStableOrdering() {
        var older = RemoteNativeSession(key: "claude:1", tool: "claude", title: "Workflow", folder: "/Work/Aux", lastActive: .now - 60, turns: 6)
        let newer = RemoteNativeSession(key: "codex:1", tool: "codex", title: "Release", folder: "/Work/Aux", lastActive: .now, turns: 2)
        older.tokens = 0
        let rows = [older, newer]
        #expect(SessionListFilter().matching(rows) == [newer, older])
        #expect(SessionListFilter(source: "claude", query: "work/aux").matching(rows) == [older])
        #expect(SessionListFilter(source: "codex", query: "workflow").matching(rows).isEmpty)
        #expect(SessionListFilter(query: "Claude Code").matching(rows) == [older])
        #expect(SessionListFilter(order: .turns).matching(rows) == rows)
        #expect(SessionListFilter(order: .tokens).matching(rows) == rows)
        #expect(SessionListFilter(order: .oldest).matching(rows) == rows)
    }

    @Test func readDaysAndUnreadStayDistinctBeforeAndAfterShowAll() {
        let calendar = Calendar.current
        let now = calendar.startOfDay(for: .now) + 3600
        let rows = (0...24).map { days -> InboxRow in
            let date = calendar.date(byAdding: .day, value: -days, to: now)!
            let session = RemoteSession(id: "r\(days)", title: "Chat", unread: days == 24, updatedAt: date)
            return InboxRow(session: session, host: mac)
        }
        let shelves = InboxShelves(rows)
        let grouped = shelves.recentGroups(byDay: true, showAll: false, now: now)
        #expect(grouped.map(\.name) == ["Unread", "Today", "Yesterday", "Previous 7 days", "Earlier"])
        #expect(grouped.first?.rows.first?.id == "h1/r24")
        #expect(grouped.flatMap(\.rows).count == InboxShelves.previewCount)
        #expect(shelves.recentGroups(byDay: true, showAll: true, now: now).flatMap(\.rows) == shelves.recent)
        #expect(shelves.recentGroups(byDay: false, showAll: true, now: now).first?.rows == shelves.recent)
    }

    @Test func selectingSearchMatchesPreservesSearchAndDropsHiddenTargets() {
        let inbox = InboxState()
        let rows = [chat("a"), chat("b")].map { InboxRow(session: $0, host: mac) }
        inbox.beginSearch()
        inbox.query = "matching text"
        inbox.updateListed(rows)
        inbox.beginSelecting(rows[1])
        inbox.toggle(rows[0])
        #expect(inbox.searching && inbox.selectedRows == rows)
        inbox.updateListed([rows[1]])
        #expect(inbox.selection == [rows[1].id])
        #expect(inbox.selectedRows == [rows[1]])
        inbox.endSelecting()
        #expect(inbox.searching && inbox.query == "matching text")
    }

    @Test func completedChatsKeepTheirDotWithoutRequestingApproval() {
        let done = chat("done") { $0.needsYouReason = "done"; $0.unread = true }
        let shelves = InboxShelves([InboxRow(session: done, host: mac)])
        #expect(shelves.needsYou.isEmpty && shelves.recent.first?.session.unread == true)
        let snapshot = RemoteLifecycleSnapshot(json: ["needsYouCount": 2, "needsYou": [
            ["sessionId": "done", "reason": "done"], ["sessionId": "q", "reason": "answer"],
        ]])
        #expect(snapshot.needsYouCount == 1)
        #expect(snapshot.needsYou.first?.reason == .answer)
        #expect(InboxStatus(chat("q") { $0.needsYouReason = "answer" })?.label == "Needs answer")
    }

    @Test func aSwipeCommitsPastItsActionsAndMostOfTheRow() {
        // Two actions on a 390pt row: past max(128 + 44, 58% of 390).
        #expect(InboxSwipeGeometry.commitDistance(actions: 2, rowWidth: 390) == 390 * 0.58)
        // On a narrow row the actions decide.
        #expect(InboxSwipeGeometry.commitDistance(actions: 2, rowWidth: 200) == 172)
        #expect(InboxSwipeGeometry.outcome(distance: 240, velocity: 0, actions: 2, rowWidth: 390) == .commit)
        #expect(InboxSwipeGeometry.outcome(distance: 70, velocity: 0, actions: 2, rowWidth: 390) == .reveal)
        #expect(InboxSwipeGeometry.outcome(distance: 20, velocity: 600, actions: 2, rowWidth: 390) == .reveal)
        #expect(InboxSwipeGeometry.outcome(distance: 120, velocity: -400, actions: 2, rowWidth: 390) == .close)
        #expect(InboxSwipeGeometry.outcome(distance: 30, velocity: 0, actions: 2, rowWidth: 390) == .close)
        #expect(InboxSwipeGeometry.outcome(distance: 300, velocity: 0, actions: 0, rowWidth: 390) == .close)
    }

    @Test func statusTimesReadShort() {
        let now = Date.now
        #expect(InboxStatus.elapsed(since: now - 30, now: now) == nil)
        #expect(InboxStatus.elapsed(since: now - 3 * 60, now: now) == "3m")
        #expect(InboxStatus.elapsed(since: now - 65 * 60, now: now) == "1h 5m")
        #expect(InboxStatus.elapsed(since: now - 120 * 60, now: now) == "2h")
        #expect(InboxStatus.elapsed(since: now - 50 * 3_600, now: now) == "2d")
    }

    @Test func statusSaysWhatTheChatWaitsOn() {
        let working = InboxStatus(chat("w", status: .running) { $0.latestRunAt = .now - 7 * 60 })
        #expect(working?.isWorking == true)
        #expect(working?.text(now: .now) == "Working 7m")
        #expect(InboxStatus(chat("q") { $0.needsYouReason = "question" })?.tone == .attention)
        #expect(InboxStatus(chat("f", status: .errored))?.tone == .failure)
        #expect(InboxStatus(chat("rest")) == nil)
    }

    @Test func snoozeTomorrowMeansNineInTheMorning() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Chicago")!
        let evening = calendar.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 21, minute: 30))!
        let wake = InboxSnoozeTime.tomorrow.date(from: evening, calendar: calendar)
        #expect(calendar.dateComponents([.day, .hour, .minute], from: wake) == DateComponents(day: 10, hour: 9, minute: 0))
        #expect(InboxSnoozeTime.hour.date(from: evening) == evening + 3_600)
    }

    @Test func voiceFillsTheFieldAfterWhatWasTyped() {
        #expect(TextComposer<ComposerLeadingIcon>.combineVoiceDraft(prefix: "Fix ", heard: " the login ") == "Fix the login")
        #expect(TextComposer<ComposerLeadingIcon>.combineVoiceDraft(prefix: "", heard: "hello") == "hello")
    }
}
