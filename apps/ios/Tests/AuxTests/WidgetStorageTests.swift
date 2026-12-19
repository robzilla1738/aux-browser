import AuxRemote
import Testing
import UIKit
@testable import Aux

@MainActor
struct WidgetStorageTests {
    @Test func concurrentSavesCoalesceAndMergeOnlyNonOverlappingKeys() async throws {
        var saved = WidgetSnapshot(version: 1, values: ["a": "old", "b": "old", "delete": "x"])
        var attempts = 0
        var suspended = true
        let store = WidgetStorage { request in
            guard let request else { return saved }
            attempts += 1
            try await settle { !suspended }
            guard request.version == saved.version else { throw RemoteError(code: "CONFLICT", message: "Changed") }
            saved = WidgetSnapshot(version: saved.version + 1, values: request.values)
            return saved
        }
        store.refresh()
        try await settle { !store.working }
        store.edit(["a": "1", "b": "old", "delete": "x"])
        try await settle { attempts == 1 }
        store.edit(["a": "2", "b": "old", "delete": "x"])
        store.edit(["a": "3", "b": "old"])
        saved = WidgetSnapshot(version: 2, values: ["a": "old", "b": "mac", "delete": "x"])
        suspended = false
        try await settle { !store.working }
        #expect(store.conflicts.isEmpty)
        #expect(attempts == 2)
        #expect(saved.values == ["a": "3", "b": "mac"])
        #expect(store.draft == saved.values)
    }

    @Test func sameFieldCollisionKeepsDraftAndRequiresAnExplicitChoice() async throws {
        var server = WidgetSnapshot(version: 0, values: [:])
        let store = WidgetStorage { change in
            guard let change else { return server }
            guard change.version == server.version else { throw RemoteError(code: "CONFLICT", message: "Changed") }
            server = WidgetSnapshot(version: server.version + 1, values: change.values)
            return server
        }
        store.refresh()
        try await settle { !store.working }
        server = WidgetSnapshot(version: 1, values: ["note": "Mac"])
        store.edit(["note": "phone", "other": "x"])
        try await settle { !store.working }
        #expect(store.conflicts == ["note"])
        #expect(store.draft["note"] == "phone")
        #expect(server.values == ["note": "Mac"])
        store.resolve(keepMine: false)
        try await settle { !store.working }
        #expect(server.values == ["note": "Mac", "other": "x"])
        server = WidgetSnapshot(version: 3, values: ["other": "x"])
        store.edit(["note": "changed", "other": "x"])
        try await settle { !store.working }
        #expect(store.conflicts == ["note"])
        store.resolve(keepMine: true)
        try await settle { !store.working }
        #expect(server.values["note"] == "changed")
    }

    @Test func interruptedChangeRetainsTheDraftForRetry() async throws {
        var firstAttempt = true
        var saved = WidgetSnapshot(version: 1, values: ["a": "old"])
        let store = WidgetStorage { request in
            guard let request else { return saved }
            if firstAttempt {
                firstAttempt = false
                throw RemoteError(code: "HOST_OFFLINE", message: "Offline")
            }
            saved = WidgetSnapshot(version: 2, values: request.values)
            return saved
        }
        store.refresh()
        try await settle { !store.working }
        store.edit(["a": "edited"])
        try await settle { !store.working }
        #expect(store.problem != nil)
        #expect(store.draft["a"] == "edited")
        store.refresh()
        try await settle { !store.working }
        #expect(store.problem == nil)
        #expect(saved.values["a"] == "edited")
        #expect(WidgetSnapshot.values(["a": 12]) == nil)
        #expect(WidgetSnapshot.values(["a": "", "b": "  "]) == ["a": "", "b": "  "])
    }

    @Test func aRealOfflineFrameUsesItsOwnStorageAndReceivesMacChanges() async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let container = UIView(frame: CGRect(x: 0, y: 0, width: 390, height: 460))
        window.addSubview(container)
        window.isHidden = false
        let frame = McpAppWebView.Frame()
        defer { frame.close(); window.isHidden = true }
        var messages: [JSONValue] = []
        frame.receive = { _, message in messages.append(message) }
        let literal = "</script><script>throw Error('not data')</script>"
        let html = WidgetDocument.html("""
            <script>
            const storage = window.localStorage;
            addEventListener('storage', event => {
              if (event.key === 'note') parent.postMessage({jsonrpc:'2.0',method:'test-change',
                params:[event.oldValue,event.newValue,event.storageArea===storage,storage.note]},'*');
            });
            widgetStorage.setItem('note', storage.note + ' ok');
            </script>
            """, values: ["note": literal])
        frame.open(html, in: container)
        try await settle { messages.count >= 2 }
        #expect(messages[0]["method"] == "aux-widget-storage-ready-v1")
        #expect(messages[1]["method"] == "aux-widget-storage-v1")
        #expect(messages[1]["params"]?["note"]?.string == literal + " ok")
        frame.send(["type": "aux-widget-storage-update-v1", "values": ["note": "remote"]])
        try await settle { messages.count >= 3 }
        #expect(messages[2]["method"] == "test-change")
        #expect(messages[2]["params"] == [.string(literal + " ok"), "remote", true, "remote"])
    }
}
