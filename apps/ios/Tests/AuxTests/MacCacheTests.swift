import AuxRemote
import Foundation
import Testing
@testable import Aux

struct MacCacheTests {
    private let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
    private var file: URL { folder.appending(path: "MacCache.sqlite") }

    private static func page(turns: Int, messages: Int = 4) throws -> RemoteHistoryPage {
        let rows: [JSONValue] = (0..<turns).map { turn in
            let activity: [JSONValue] = (0..<messages).map { index in
                ["role": "assistant", "content": [["type": "text", "text": .string(String(repeating: "Step \(index). ", count: 20))]],
                 "timestamp": .number(Double(turn * 1000 + index))]
            }
            return ["id": .string("t\(turn)"), "ordinal": .number(Double(turn)), "status": "completed",
                    "input": ["role": "user", "content": .string("Question \(turn)"), "timestamp": .number(Double(turn * 1000))],
                    "activityMessages": .array(activity),
                    "finalMessage": ["role": "assistant", "content": .string("Answer \(turn)"), "timestamp": .number(Double(turn * 1000 + 999))]]
        }
        return try RemoteHistoryPage(json: ["transcriptRevision": 3, "nextCursor": 2, "turns": .array(rows)])
    }

    @Test func aRelaunchDrawsOnlyThatAccountsMacRows() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        let cache = MacCache(file: file)
        let session = RemoteSession(id: "first", title: "Release notes", previewText: String(repeating: "a", count: 1000))
        var privateChat = RemoteSession(id: "private", title: "Private")
        privateChat.incognito = true
        await cache.saveChats([session, privateChat], account: "account", host: "mac-a")
        await cache.saveChats([.init(id: "second", title: "Tests")], account: "account", host: "mac-b")
        let reopened = MacCache(file: file)
        let rows = await reopened.chats(account: "account", host: "mac-a")
        #expect(rows.map(\.id) == ["first"], "a private chat is never written down")
        #expect(rows.first?.previewText?.count == 600)
        #expect(await reopened.chats(account: "other", host: "mac-a").isEmpty)
        #expect(await reopened.chat("second", account: "account", host: "mac-b")?.title == "Tests")
        await reopened.clear(host: "mac-b")
        #expect(await reopened.chats(account: "account", host: "mac-b").isEmpty)
        await reopened.clear(account: "account")
        #expect(await MacCache(file: file).chats(account: "account", host: "mac-a").isEmpty)
    }

    @Test(arguments: [String?.some("mac"), nil])
    func theListReadAheadStaysCurrent(picked: String?) async {
        defer { try? FileManager.default.removeItem(at: folder) }
        // Another Mac's list, kept for the one list across Macs, can be the one saved last.
        await MacCache(file: file).saveChats([RemoteSession(id: "last", title: "Last")], account: "account", host: "mac")
        await MacCache(file: file).saveChats([RemoteSession(id: "older", title: "Older")], account: "account", host: "other")
        let cache = MacCache(file: file)
        await cache.prefetch(host: picked)
        // What was read ahead is what a read finds, and a save or a clear after it is what the next read finds.
        #expect(await cache.chats(account: "account", host: "mac").map(\.id) == ["last"])
        #expect(await cache.chats(account: "account", host: "other").map(\.id) == ["older"])
        await cache.saveChats([RemoteSession(id: "newer", title: "Newer")], account: "account", host: "mac")
        #expect(await cache.chats(account: "account", host: "mac").map(\.id) == ["newer"])
        await cache.clear(host: "mac")
        #expect(await cache.chats(account: "account", host: "mac").isEmpty)
    }

    @Test func catchUpPersistsTheSettledWindowAndPagingBoundary() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        var window = RemoteHistoryWindow()
        window.refresh(try Self.page(turns: 8))
        let tail = try RemoteHistoryPage(json: ["transcriptRevision": 3, "nextCursor": 7, "turns": [
            ["id": "t7", "ordinal": 7, "status": "completed", "bodyVersion": 20],
            ["id": "t8", "ordinal": 8, "status": "completed", "finalMessage": ["role": "assistant", "content": "Last answer"]]
        ]])
        #expect(window.continues(with: tail))
        window.refresh(tail)
        let page = try #require(window.settledOpening(rows: [.init(id: "answer", role: "assistant")]))
        #expect(page.olderCursor == 1 && page.turns.count == 8)
        #expect(page.turns[6].bodyVersion == 20)
        let opening = MacChatOpening(record: RemoteSession(id: "chat", title: "Latest"), page: page, history: [], rows: [], rewind: nil)
        await MacCache(file: file).saveOpening(opening, account: "a", host: "m")
        let read = try #require(await MacCache(file: file).opening(of: "chat", account: "a", host: "m"))
        #expect(read.page == page)
        #expect(read.page?.turns.last?.id == "t8")
        #expect(read.page?.messageRows?.first?.id == "answer")
    }

    @Test func anOpenedChatComesBackAsTheMacSentIt() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let cache = MacCache(file: file)
        let opening = MacChatOpening(record: RemoteSession(id: "chat", title: "Fix the build"), page: try Self.page(turns: 3), history: [],
                                     rows: [RemoteMessageRow(id: "12", role: "user")], rewind: RemoteRewindBoundary(messageID: "12", turnID: "t1"))
        await cache.saveOpening(opening, account: "account", host: "mac")
        let kept = try #require(await MacCache(file: file).opening(of: "chat", account: "account", host: "mac"))
        #expect(kept.page == opening.page && kept.history == opening.history && kept.rows == opening.rows && kept.rewind == opening.rewind)
        // The record is kept as a list row is; the Mac's own record replaces it on open.
        #expect(kept.record.id == "chat" && kept.record.title == "Fix the build")
        #expect(await cache.opening(of: "chat", account: "account", host: "other") == nil)

        var hidden = opening
        hidden.record.incognito = true
        await cache.setOpenChat(.init(host: "mac", chat: "chat"), account: "account")
        await cache.saveChats([hidden.record], account: "account", host: "mac")
        await cache.saveOpening(opening, account: "account", host: "mac")
        #expect(await cache.openChat(account: "account") == nil)
        #expect(await cache.opening(of: "chat", account: "account", host: "mac") == nil)
        await cache.saveOpening(hidden, account: "account", host: "mac")
        #expect(await cache.opening(of: "chat", account: "account", host: "mac") == nil, "a chat that became private is dropped")
    }

    @Test func theLeastRecentlyOpenedChatsGoFirst() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let cache = MacCache(file: file)
        for index in 0...MacCache.keptChats {
            await cache.saveOpening(MacChatOpening(record: RemoteSession(id: "c\(index)", title: nil), page: nil, history: [], rows: []),
                                    account: "account", host: "mac")
        }
        #expect(await cache.opening(of: "c0", account: "account", host: "mac") == nil)
        #expect(await cache.opening(of: "c\(MacCache.keptChats)", account: "account", host: "mac") != nil)
    }

    @Test func theChatLeftOpenAndTheCatalogComeBack() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        let cache = MacCache(file: file)
        let catalog = MacCache.Catalog(projects: [RemoteProject(id: "p", name: "Aux")],
                                       models: [RemoteModel(id: "opus", name: "Claude Opus", provider: "anthropic", thinkingLevels: ["medium"])],
                                       features: ["chatResync"])
        await cache.saveCatalog(catalog, account: "account", host: "mac")
        await cache.setOpenChat(.init(host: "mac", chat: "chat"), account: "account")
        let reopened = MacCache(file: file)
        #expect(await reopened.catalog(account: "account", host: "mac") == catalog)
        #expect(await reopened.openChat(account: "account") == .init(host: "mac", chat: "chat"))
        await reopened.setOpenChat(nil, account: "account")
        #expect(await reopened.openChat(account: "account") == nil)
        await reopened.setOpenChat(.init(host: "mac", chat: "chat"), account: "account")
        await reopened.clear(host: "mac")
        #expect(await reopened.openChat(account: "account") == nil)
        #expect(await reopened.catalog(account: "account", host: "mac") == nil)
    }

    /// The launch budget the speed harness holds the app to rests on this read: a full list and a long chat off disk.
    @Test func aFullListAndALongChatReadWellInsideTheLaunchBudget() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let writer = MacCache(file: file)
        let rows = (0..<200).map { RemoteSession(id: "c\($0)", title: "Chat \($0)", previewText: String(repeating: "word ", count: 120)) }
        await writer.saveChats(rows, account: "account", host: "mac")
        await writer.saveOpening(MacChatOpening(record: rows[0], page: try Self.page(turns: 8, messages: 40), history: [], rows: []),
                                 account: "account", host: "mac")
        let reader = MacCache(file: file)
        let clock = ContinuousClock()
        var list: [RemoteSession] = []
        var opening: MacChatOpening?
        let took = await clock.measure {
            list = await reader.chats(account: "account", host: "mac")
            opening = await reader.opening(of: "c0", account: "account", host: "mac")
        }
        #expect(list.count == 200 && opening?.page?.turns.count == 8)
        #expect(took < .milliseconds(250), "read in \(took)")
    }

    @Test func forgettingADeletedChatClearsOnlyThatChatAndBlocksLateResurrection() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let cache = MacCache(file: file)
        let doomed = RemoteSession(id: "doomed", title: "Gone")
        let survivor = RemoteSession(id: "survivor", title: "Keep me")
        let otherHostSameID = RemoteSession(id: "doomed", title: "Other Mac")
        await cache.saveChats([doomed, survivor], account: "account", host: "mac-a")
        await cache.saveChats([otherHostSameID], account: "account", host: "mac-b")
        let doomedOpening = MacChatOpening(record: doomed, page: try Self.page(turns: 1), history: [], rows: [])
        let survivorOpening = MacChatOpening(record: survivor, page: try Self.page(turns: 1), history: [], rows: [])
        let otherHostOpening = MacChatOpening(record: otherHostSameID, page: try Self.page(turns: 1), history: [], rows: [])
        await cache.saveOpening(doomedOpening, account: "account", host: "mac-a")
        await cache.saveOpening(survivorOpening, account: "account", host: "mac-a")
        await cache.saveOpening(otherHostOpening, account: "account", host: "mac-b")
        await cache.setOpenChat(.init(host: "mac-a", chat: "doomed"), account: "account")

        await cache.forget(chat: "doomed", account: "account", host: "mac-a")

        #expect(await cache.opening(of: "doomed", account: "account", host: "mac-a") == nil)
        #expect(await cache.chats(account: "account", host: "mac-a").map(\.id) == ["survivor"])
        #expect(await cache.openChat(account: "account") == nil)
        // Other chats and other hosts remain cached offline.
        #expect(await cache.opening(of: "survivor", account: "account", host: "mac-a") != nil)
        #expect(await cache.opening(of: "doomed", account: "account", host: "mac-b") != nil)

        // Late in-flight writes from before the deletion cannot resurrect the deleted chat.
        await cache.saveOpening(doomedOpening, account: "account", host: "mac-a")
        await cache.saveChats([doomed, survivor], account: "account", host: "mac-a")
        await cache.setOpenChat(.init(host: "mac-a", chat: "doomed"), account: "account")
        #expect(await cache.opening(of: "doomed", account: "account", host: "mac-a") == nil)
        #expect(await cache.chats(account: "account", host: "mac-a").map(\.id) == ["survivor"])
        #expect(await cache.openChat(account: "account") == nil)

        let active = MacCache.OpenChat(host: "mac-b", chat: "doomed")
        await cache.setOpenChat(active, account: "account")
        await cache.setOpenChat(.init(host: "mac-a", chat: "doomed"), account: "account")
        #expect(await cache.openChat(account: "account") == active)

        // Reopening the database from disk still has the deletion applied and survivor intact.
        let reopened = MacCache(file: file)
        #expect(await reopened.opening(of: "doomed", account: "account", host: "mac-a") == nil)
        #expect(await reopened.chats(account: "account", host: "mac-a").map(\.id) == ["survivor"])
        #expect(await reopened.openChat(account: "account") == active)
        #expect(await reopened.opening(of: "survivor", account: "account", host: "mac-a") != nil)
    }
}
