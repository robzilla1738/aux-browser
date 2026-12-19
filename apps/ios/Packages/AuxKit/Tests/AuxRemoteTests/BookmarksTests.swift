import Foundation
import Testing
@testable import AuxRemote

struct BookmarksTests {
    private static let homeID = "00000000-0000-4000-8000-000000000001"
    private static let workID = "00000000-0000-4000-8000-000000000002"
    private static let folderID = "10000000-0000-4000-8000-000000000001"
    private static let bm1ID = "20000000-0000-4000-8000-000000000001"
    private static let bm2ID = "20000000-0000-4000-8000-000000000002"
    private static let bm3ID = "20000000-0000-4000-8000-000000000003"

    @Test func macBookmarksUsesNativeProcedureWhenSupported() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/remoteControl.status":
                .init(body: ["result": ["status": "connected", "capabilities": ["protocolVersion": 1, "features": ["bookmarks-sync-v1"]]]])
            case "/remote/hosts/h1/trpc/remoteControl.bookmarks":
                .init(body: ["result": [
                    "exportRevision": 12,
                    "spaces": [
                        [
                            "id": .string(Self.homeID),
                            "name": "Personal",
                            "icon": "🏠",
                            "isolated": false,
                            "sync": true,
                            "complete": true,
                            "bookmarkHome": true,
                            "bookmarks": [
                                "bar": [
                                    ["id": .string(Self.bm1ID), "kind": "url", "root": "bar", "parentId": .null, "title": "Aux", "url": "https://withaux.com/"],
                                    ["id": "bad", "kind": "url", "root": "bar", "parentId": .null, "title": "Local", "url": "file:///etc/passwd"],
                                ],
                                "other": [
                                    ["id": .string(Self.folderID), "kind": "folder", "root": "other", "parentId": .null, "title": "Reading", "children": [
                                        ["id": .string(Self.bm2ID), "kind": "url", "root": "other", "parentId": .string(Self.folderID), "title": "Swift", "url": "https://swift.org/"],
                                    ]],
                                ],
                            ],
                        ],
                        [
                            "id": .string(Self.workID),
                            "name": "Work",
                            "icon": "💼",
                            "isolated": true,
                            "sync": true,
                            "complete": true,
                            "bookmarkHome": false,
                            "bookmarks": [
                                "space": [
                                    ["id": .string(Self.bm3ID), "kind": "url", "root": "space", "parentId": .null, "title": "Linear", "url": "https://linear.app/"],
                                ],
                            ],
                        ],
                    ],
                ]])
            default:
                .init(status: 404, body: ["error": .string("unexpected \(request.path)"), "code": "NOT_FOUND"])
            }
        }

        let snapshot = try await fake.client.macBookmarks(host: "h1")
        #expect(snapshot.exportRevision == 12)
        #expect(snapshot.canWrite)
        #expect(snapshot.spaces.count == 2)
        #expect(snapshot.totalBookmarkCount == 3)

        // Home Space has both `bar` and `other`: `bar` is flattened and `other` is exposed as a top-level virtual folder.
        let home = snapshot.spaces[0]
        #expect(home.bar.map(\.id) == [Self.bm1ID])
        #expect(home.displayEntries.count == 2)
        if case .node(let barNode) = home.displayEntries[0] {
            #expect(barNode.id == Self.bm1ID)
            #expect(barNode.isEditable)
        } else {
            Issue.record("expected bar node first")
        }
        if case .rootFolder(let root, let children) = home.displayEntries[1] {
            #expect(root == .other)
            #expect(children.map(\.id) == [Self.folderID])
        } else {
            Issue.record("expected Other Bookmarks virtual folder second")
        }

        // Flattened search items carry Space + folder breadcrumbs.
        let items = snapshot.allItems
        #expect(items.map(\.title) == ["Aux", "Swift", "Linear"])
        #expect(items[0].locationLabel == "Personal")
        #expect(items[1].locationLabel == "Personal · Other Bookmarks / Reading")
        #expect(items[2].locationLabel == "Work")

        // Non-home Space with a single root flattens directly with no extra wrapper folder.
        #expect(snapshot.spaces[1].displayEntries.count == 1)
    }

    @Test func macBookmarksFallsBackReadOnlyToSpacesExportOnOlderMacs() async throws {
        let spacesJSON = """
        {
          "format": "aux.spaces",
          "version": 1,
          "exportedAt": "2026-12-07T12:00:00.000Z",
          "app": { "name": "Aux", "version": "770" },
          "spaces": [
            {
              "id": "\(Self.homeID)",
              "name": "Personal",
              "icon": "",
              "isolated": false,
              "theme": null,
              "mode": "system",
              "sync": true,
              "pinned": [],
              "tabs": [],
              "bookmarks": {
                "bar": [
                  { "type": "url", "title": "Docs", "url": "https://docs.withaux.com/" },
                  { "type": "folder", "title": "Tools", "children": [
                    { "type": "url", "title": "GitHub", "url": "https://github.com/" }
                  ]}
                ]
              },
              "complete": true
            }
          ]
        }
        """
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/remoteControl.status":
                .init(body: ["result": ["status": "connected", "capabilities": ["protocolVersion": 1, "features": ["chat-search-v1"]]]])
            case "/remote/hosts/h1/trpc/spaces.export":
                .init(body: ["result": ["fileName": "Aux Spaces.auxspaces", "mimeType": "application/json", "text": .string(spacesJSON)]])
            default:
                .init(status: 403, body: ["error": "Procedure is not allowlisted", "code": "FORBIDDEN"])
            }
        }

        let snapshot = try await fake.client.macBookmarks(host: "h1")
        #expect(!snapshot.canWrite)
        #expect(snapshot.spaces.count == 1)
        #expect(snapshot.totalBookmarkCount == 2)
        #expect(snapshot.allItems.allSatisfy { !$0.isEditable })
        #expect(snapshot.allItems.map(\.locationLabel) == ["Personal", "Personal · Tools"])
        // Never attempted to call `remoteControl.bookmarks` when the feature wasn't advertised.
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/remoteControl.bookmarks").isEmpty)
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/spaces.export").first?.body == ["spaceIds": [], "format": "spaces"])
    }

    @Test func macBookmarksWriteActionsSendExpectedPayloadsAndValidateSchemes() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/remoteControl.status":
                .init(body: ["result": ["status": "connected", "capabilities": ["protocolVersion": 1, "features": ["bookmarks-sync-v1"]]]])
            case "/remote/hosts/h1/trpc/remoteControl.bookmarks":
                .init(body: ["result": ["exportRevision": 2, "id": .string(request.body["id"]?.string ?? Self.bm1ID), "removed": true]])
            default:
                .init(status: 404, body: ["error": "unexpected", "code": "NOT_FOUND"])
            }
        }

        let added = try await fake.client.addMacBookmark(
            host: "h1",
            id: Self.bm1ID,
            spaceID: Self.workID,
            root: .space,
            parentID: Self.folderID,
            title: "Docs",
            url: URL(string: "https://docs.example.com/")!
        )
        #expect(added == RemoteBookmarkWriteResult(id: Self.bm1ID, deferred: false))
        let addReq = try #require(fake.requests(to: "/remote/hosts/h1/trpc/remoteControl.bookmarks").first)
        #expect(addReq.body == [
            "action": "add",
            "id": .string(Self.bm1ID),
            "spaceId": .string(Self.workID),
            "root": "space",
            "parentId": .string(Self.folderID),
            "kind": "url",
            "title": "Docs",
            "url": "https://docs.example.com/",
        ])

        let folderResult = try await fake.client.addMacBookmarkFolder(host: "h1", id: Self.folderID, spaceID: Self.homeID, root: .other, title: "Reading")
        #expect(folderResult == RemoteBookmarkWriteResult(id: Self.folderID, deferred: false))
        let renameResult = try await fake.client.renameMacBookmark(host: "h1", id: Self.bm1ID, title: "Updated Docs")
        #expect(renameResult == RemoteBookmarkWriteResult(id: Self.bm1ID, deferred: false))
        let removeResult = try await fake.client.removeMacBookmark(host: "h1", id: Self.bm1ID)
        #expect(removeResult == RemoteBookmarkWriteResult(id: Self.bm1ID, deferred: false))

        let bookmarkRequests = fake.requests(to: "/remote/hosts/h1/trpc/remoteControl.bookmarks")
        #expect(bookmarkRequests.count == 4)
        #expect(bookmarkRequests[1].body["kind"] == "folder")
        #expect(bookmarkRequests[1].body["root"] == "other")
        #expect(bookmarkRequests[2].body == ["action": "update", "id": .string(Self.bm1ID), "title": "Updated Docs"])
        #expect(bookmarkRequests[3].body == ["action": "remove", "id": .string(Self.bm1ID)])

        // Non-web schemes are refused locally before sending any request.
        await #expect(throws: RemoteError.self) {
            try await fake.client.addMacBookmark(host: "h1", spaceID: Self.homeID, title: "Bad", url: URL(string: "javascript:alert(1)")!)
        }
        #expect(fake.requests(to: "/remote/hosts/h1/trpc/remoteControl.bookmarks").count == 4)

        // Read-deadline classification and retry policy for bookmarks RPCs.
        #expect(RemoteControl.isReadCall("remoteControl.bookmarks", input: ["action": "list"]))
        #expect(!RemoteControl.isReadCall("remoteControl.bookmarks", input: ["action": "add"]))
        let disconnect = RemoteError(code: "HOST_DISCONNECTED", message: "disconnected")
        #expect(RemoteControl.shouldRetry("remoteControl.bookmarks", input: ["action": "list"], error: disconnect, attempt: 1))
        #expect(RemoteControl.shouldRetry("remoteControl.bookmarks", input: ["action": "add", "id": .string(Self.bm1ID)], error: disconnect, attempt: 1))
        #expect(!RemoteControl.shouldRetry("remoteControl.bookmarks", input: ["action": "add"], error: disconnect, attempt: 1))
        #expect(RemoteControl.shouldRetry("remoteControl.bookmarks", input: ["action": "update", "id": .string(Self.bm1ID)], error: disconnect, attempt: 1))
        #expect(RemoteControl.shouldRetry("remoteControl.bookmarks", input: ["action": "remove", "id": .string(Self.bm1ID)], error: disconnect, attempt: 1))
        #expect(RemoteControl.shouldRetry("spaces.export", input: ["spaceIds": [], "format": "spaces"], error: disconnect, attempt: 1))
    }

    @Test func macBookmarksWriteActionsSurfaceDeferredFlagForUnloadedSpaces() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { request in
            switch request.path {
            case "/remote/hosts/h1/trpc/remoteControl.status":
                .init(body: ["result": ["status": "connected", "capabilities": ["protocolVersion": 1, "features": ["bookmarks-sync-v1"]]]])
            case "/remote/hosts/h1/trpc/remoteControl.bookmarks":
                .init(body: ["result": ["exportRevision": 3, "id": .string(request.body["id"]?.string ?? Self.bm1ID), "deferred": true]])
            default:
                .init(status: 404, body: ["error": "unexpected", "code": "NOT_FOUND"])
            }
        }

        let added = try await fake.client.addMacBookmark(
            host: "h1", id: Self.bm1ID, spaceID: Self.workID, title: "Docs", url: URL(string: "https://docs.example.com/")!
        )
        #expect(added == RemoteBookmarkWriteResult(id: Self.bm1ID, deferred: true))
        let folder = try await fake.client.addMacBookmarkFolder(host: "h1", id: Self.folderID, spaceID: Self.workID, title: "Specs")
        #expect(folder.deferred)
        let renamed = try await fake.client.renameMacBookmark(host: "h1", id: Self.bm1ID, title: "Renamed")
        #expect(renamed.deferred)
        let removed = try await fake.client.removeMacBookmark(host: "h1", id: Self.bm1ID)
        #expect(removed.deferred)
    }
}
